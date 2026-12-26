"""对账的服务（docs/PLATFORM_CHANNELS.md 第 7 节三项对账、差异进待处理不自动修、恢复后的第一次
对账手动发起，第 5 节对账差异设上待核对；契约 0.22 §3.2 reconciliation_runs、§3.1 F 与超额、
§4.4 不变量自查第 6 项；工作包 P4e 的对账部分）。

- execute_run：执行一行已存在、finished_at 为空的 reconciliation_runs（行由 ReconcileRunner 或
  后台接口 CORE-TASK-125 插入）；调用方已持有对账的作业锁。
- ReconcileRunner.run_round：作业 platform-reconcile 的一轮，一轮只执行一行 run。

一次执行的先后：
1. 平台订单（这个租户满足 pull_allowed、有适配器的入口）：先 pull_channel；之后重新读连接，
   已不满足 pull_allowed（补拉时撤权、令牌失效或切回人工）的入口跳过第 1、2 步；补拉 failed
   或 partial 的照常逐单核对。未结的平台订单（unpaid、held，或 committed 而 Core 订单行还有
   未交运也未退款回库的件数）逐个事务外 read_order：有快照就照补拉写进收件箱再 process_order。
   Unknown、RateLimited、Rejected 记为没核对上（只计数、写日志）；AuthRevoked、AuthFailed 按
   mark_connection_failed 处理并停止这个入口；process_order 锁忙的这次不比。有任一行记了
   known_discrepancy 的订单整单不比。每个订单最多一条差异，取第一个：
   pending_events（received_at 早于 process_order 之前读到的数据库时间的未处理事件）、
   cancelled_mismatch（unpaid、held 时快照某行 cancelled_total 与 cancelled_qty 不等；已确认
   之后的取消在 Core 里不记 cancelled_qty，committed 的不比）、shipped_mismatch（committed 时
   快照各包裹的件数按平台订单行上已存的 sku_id 汇总，与对应 Core 订单行的 dispatched_qty 之和
   不等）、missing_on_platform。这个订单已有 detail.code 相同的 reconcile_discrepancy 告警
   （不论确认与否）时只计数；否则记告警，并把这个订单有 SKU 的各行在这个入口设上待核对
   （原因 reconcile_discrepancy，已设上的不改）。阶段与数量都不动。
2. 平台库存（满足 readback_allowed、有适配器的入口）：对可比的 SKU 调 platform_publish.readback，
   mismatched 的各算一条差异（那里已设上待核对并告警）。
3. 配额约束：一个只读的一致性快照里读每个有配额行的池与 SKU 的 available、S、各入口 Q 与
   pending，F 小于 0 的各算一条差异、记 over_allocated 告警；不设待核对、不写 0、不停售。
4. Core 自查：invariants.check_invariants，有违反时算一条差异、记 invariant_violation 告警。
5. 短事务写 finished_at 与 discrepancy_count。

第 1、2 步合计最多 BUDGET_SECONDS（就绪检查的停转判定是 2 个周期加 300 秒，补的）；到了就停下，
剩下的订单与 SKU 这次不核对（计入没核对上），照常做第 3 到 5 步。程序异常记日志、finished_at
留空、不往外抛。manual 模式的入口不满足 pull_allowed 与 readback_allowed，只做第 3、4 步。

预留有效期由调用方以 settings 传入（处理订单与读回要用，同 PublishRunner）。
平台只在事务外调；日志与告警里不带令牌与平台返回的原文，异常只经 describe_error 记。

request_reconciliation 是后台“手动发起对账”的命令体
（platform_ops.reconcile，CORE-TASK-125）：接口在 app/api/admin_platform_ops.py，
经 run_admin 调，在执行器已开的事务里运行。
先 FOR UPDATE 这个租户的 platform_write_pause 行：同时来的两个请求串行；
没有这一行即租户没有平台入口，422 INVALID_REQUEST。
已有 15 分钟之内发起、还没跑完的 manual 行时 409 STATE_CONFLICT
（{"reason": "reconcile_pending"}；15 分钟还没完成的多半是出错了，不再挡，补的）。
否则插入一行 manual（credential_id 取上下文、started_at 为数据库时间），
并写 reconciliation_started 运营日志；202 与 run_id、started_at。
对账本身由作业 platform-reconcile 在事务外执行（一分钟内取到）。
"""

import logging
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime

from sqlalchemy import (
    Connection,
    DateTime,
    Engine,
    and_,
    insert,
    literal_column,
    or_,
    select,
    text,
    update,
)
from sqlalchemy.exc import SQLAlchemyError

from app.api.errors import ApiError, invalid_request
from app.config import Settings
from app.domain.allocations import unallocated
from app.domain.channels import PLATFORM
from app.domain.ids import new_id
from app.domain.periodic import SKIPPED
from app.domain.platform_auth import RECONCILE_JOB, job_lock_name
from app.domain.platform_events import COMMITTED, HELD, UNPAID
from app.models.catalog import NOW
from app.models.inventory import SalesChannel, StockBalance
from app.models.orders import OrderLine, Reservation
from app.models.platform import (
    ChannelAllocation,
    PlatformEvent,
    PlatformOrder,
    PlatformOrderLine,
    PoolAllocation,
)
from app.models.platform_ops import (
    MANUAL,
    SCHEDULED,
    PlatformAlert,
    PlatformOpsLog,
    PlatformWritePause,
    ReconciliationRun,
)
from app.platforms.base import OrderSnapshot, PlatformAdapter, PlatformError, ShopAuth
from app.services.idempotency import CommandResult, Execution
from app.services.invariants import _begin_snapshot, check_invariants
from app.services.platform_alerts import ALERT_ID_PREFIX, record_alert
from app.services.platform_config import PlatformSecrets
from app.services.platform_connections import _system_principal
from app.services.platform_events import LOCK_BUSY, process_order
from app.services.platform_publish import (
    MATCHED,
    MISMATCHED,
    REVIEW_HOLD_SET,
    SKU,
    _channels,
    _comparable_skus,
    readback,
)
from app.services.platform_pull import (
    PULLED,
    _Channel,
    _channels_statement,
    _platform_failed,
    _read_channel,
    _record_order,
    _shop_auth,
    _split,
    pull_channel,
)
from app.services.stock import format_timestamp  # 同 app/api/catalog.py 的时间格式

RUN_ID_PREFIX = "rcn"
# 操作类型（§7.1）与运营日志的 action、object_type（§3.2）。
RECONCILE_OPERATION = "platform_ops.reconcile"
RECONCILIATION_STARTED = "reconciliation_started"
RECONCILIATION = "reconciliation"
# 这么久之内发起、还没跑完的 manual 行挡住再次发起（秒，补的）。
PENDING_SECONDS = 15 * 60
STATE_CONFLICT = "STATE_CONFLICT"
RECONCILE_PENDING = "reconcile_pending"
# 第 1、2 步合计最多的秒数（补的）。
BUDGET_SECONDS = 4 * 60

# 告警类型；reconcile_discrepancy 也是对账设上待核对的原因。
RECONCILE_DISCREPANCY = "reconcile_discrepancy"
OVER_ALLOCATED = "over_allocated"
INVARIANT_VIOLATION = "invariant_violation"

# 订单差异的代码（告警 detail 的 code），按判定的先后。
PENDING_EVENTS = "pending_events"
CANCELLED_MISMATCH = "cancelled_mismatch"
SHIPPED_MISMATCH = "shipped_mismatch"
MISSING_ON_PLATFORM = "missing_on_platform"
CODE = "code"

# pool_allocations 行还没建时 S 的取值，同列默认值（契约 3.1）。
DEFAULT_SAFETY_STOCK = 2

_DB_NOW = literal_column("CURRENT_TIMESTAMP(6)", DateTime())
_DAY_AGO = literal_column("(CURRENT_TIMESTAMP(6) - INTERVAL 24 HOUR)", DateTime())
_PENDING_SINCE = literal_column(
    f"(CURRENT_TIMESTAMP(6) - INTERVAL {PENDING_SECONDS} SECOND)", DateTime()
)

# 写到 app.api 的子日志器：app/api/requests.py 给 app.api 挂了输出，生产上看得到。
_log = logging.getLogger("app.api.platform_reconcile")


@dataclass
class _Tally:
    """一次执行的差异数与没核对上的个数（后者只写日志）。"""

    tenant_id: str
    deadline: float
    discrepancies: int = 0
    unverified: int = 0

    def out_of_time(self) -> bool:
        return time.monotonic() >= self.deadline


def _db_now(connection: Connection) -> datetime:
    return connection.execute(select(_DB_NOW)).scalar_one()


# --- 第 1 步：平台订单 ---


@dataclass(frozen=True)
class _OpenOrder:
    platform_order_row_id: str
    platform_order_id: str


@dataclass(frozen=True)
class _StoredLine:
    platform_line_id: str
    sku_id: str | None
    cancelled_qty: int
    line_ref: str | None
    known_discrepancy: bool


@dataclass(frozen=True)
class _OrderState:
    """process_order 之后读到的订单：阶段、各平台行、Core 订单行按 line_ref 的累计交运量，
    以及有没有早于处理前的未处理事件。
    """

    stage: str
    lines: tuple[_StoredLine, ...]
    dispatched: Mapping[str, int] = field(default_factory=dict)
    pending_events: bool = False


def _pull_channels(
    engine: Engine, adapters: Mapping[str, PlatformAdapter], tenant_id: str
) -> list[_Channel]:
    """这个租户满足 pull_allowed、有适配器的 active platform 入口，按入口升序。"""
    statement = _channels_statement().where(SalesChannel.tenant_id == tenant_id)
    statement = statement.order_by(SalesChannel.channel_id)
    with engine.connect() as connection:
        channels = [_Channel(*row) for row in connection.execute(statement)]
    return [c for c in channels if c.allowed() and adapters.get(c.platform) is not None]


def _same_reservation():
    """Core 订单行对上它的预留，预留对上这个平台订单（同入口、同 order_ref）。"""
    return and_(
        Reservation.tenant_id == OrderLine.tenant_id,
        Reservation.reservation_id == OrderLine.reservation_id,
    )


def _open_orders(engine: Engine, channel: _Channel) -> list[_OpenOrder]:
    """这个入口未结的平台订单：unpaid、held，或 committed 而 Core 订单行还有
    未交运也未退款回库的件数；按创建时间升序。
    """
    remaining = OrderLine.committed_qty - OrderLine.dispatched_qty - OrderLine.refund_restocked_qty
    undelivered = (
        select(OrderLine.order_line_id)
        .join(Reservation, _same_reservation())
        .where(
            Reservation.tenant_id == PlatformOrder.tenant_id,
            Reservation.channel_id == PlatformOrder.channel_id,
            Reservation.order_ref == PlatformOrder.order_ref,
            remaining > 0,
        )
        .exists()
    )
    statement = (
        select(PlatformOrder.platform_order_row_id, PlatformOrder.platform_order_id)
        .where(
            PlatformOrder.tenant_id == channel.tenant_id,
            PlatformOrder.channel_id == channel.channel_id,
            or_(
                PlatformOrder.stage.in_((UNPAID, HELD)),
                and_(PlatformOrder.stage == COMMITTED, undelivered),
            ),
        )
        .order_by(PlatformOrder.created_at, PlatformOrder.platform_order_row_id)
    )
    with engine.connect() as connection:
        return [_OpenOrder(*row) for row in connection.execute(statement)]


def _order_state(
    engine: Engine, channel: _Channel, order: _OpenOrder, before: datetime
) -> _OrderState | None:
    """普通读处理之后的订单；订单已不在为 None。"""
    tenant_id = channel.tenant_id
    with engine.connect() as connection:
        row = connection.execute(
            select(PlatformOrder.stage, PlatformOrder.order_ref).where(
                PlatformOrder.tenant_id == tenant_id,
                PlatformOrder.platform_order_row_id == order.platform_order_row_id,
            )
        ).first()
        if row is None:
            return None
        lines = tuple(
            _StoredLine(*line)
            for line in connection.execute(
                select(
                    PlatformOrderLine.platform_line_id,
                    PlatformOrderLine.sku_id,
                    PlatformOrderLine.cancelled_qty,
                    PlatformOrderLine.line_ref,
                    PlatformOrderLine.known_discrepancy,
                ).where(
                    PlatformOrderLine.tenant_id == tenant_id,
                    PlatformOrderLine.platform_order_row_id == order.platform_order_row_id,
                )
            )
        )
        dispatched = {
            line_ref: int(quantity)
            for line_ref, quantity in connection.execute(
                select(OrderLine.line_ref, OrderLine.dispatched_qty)
                .join(Reservation, _same_reservation())
                .where(
                    Reservation.tenant_id == tenant_id,
                    Reservation.channel_id == channel.channel_id,
                    Reservation.order_ref == row.order_ref,
                )
            )
        }
        pending = connection.execute(
            select(PlatformEvent.event_row_id)
            .where(
                PlatformEvent.tenant_id == tenant_id,
                PlatformEvent.channel_id == channel.channel_id,
                PlatformEvent.platform_order_id == order.platform_order_id,
                PlatformEvent.applied_at.is_(None),
                PlatformEvent.received_at < before,
            )
            .limit(1)
        ).first()
    return _OrderState(row.stage, lines, dispatched, pending is not None)


def _shipped_differs(state: _OrderState, snapshot: OrderSnapshot) -> bool:
    """快照各包裹的件数按平台行上已存的 sku_id 汇总（找不到行或没有 SKU 的归到 None），
    与这些平台行的 line_ref 指向的 Core 订单行的 dispatched_qty 之和比（CORE-TASK-083：
    同一 SKU 的平台行合并成一个 Core 订单行）。
    """
    sku_by_line = {line.platform_line_id: line.sku_id for line in state.lines}
    on_platform: dict[str | None, int] = {}
    for package in snapshot.packages:
        for item in package.lines:
            sku_id = sku_by_line.get(item.platform_line_id)
            on_platform[sku_id] = on_platform.get(sku_id, 0) + item.quantity
    refs: dict[str, set[str]] = {}
    for line in state.lines:
        if line.sku_id is not None and line.line_ref is not None:
            refs.setdefault(line.sku_id, set()).add(line.line_ref)
    in_core: dict[str | None, int] = {
        sku_id: sum(state.dispatched.get(ref, 0) for ref in line_refs)
        for sku_id, line_refs in refs.items()
    }
    return any(
        on_platform.get(sku_id, 0) != in_core.get(sku_id, 0)
        for sku_id in on_platform.keys() | in_core.keys()
    )


def _difference(state: _OrderState, snapshot: OrderSnapshot | None) -> str | None:
    """这个订单的第一条差异的代码；没有为 None。"""
    if state.pending_events:
        return PENDING_EVENTS
    if snapshot is None:
        return MISSING_ON_PLATFORM
    if state.stage in (UNPAID, HELD):
        cancelled = {line.platform_line_id: line.cancelled_qty for line in state.lines}
        for line in snapshot.lines:
            stored = cancelled.get(line.platform_line_id)
            if stored is not None and line.cancelled_total != stored:
                return CANCELLED_MISMATCH
    if state.stage == COMMITTED and _shipped_differs(state, snapshot):
        return SHIPPED_MISMATCH
    return None


def _set_review_hold(connection: Connection, tenant_id: str, channel_id: str, sku_id: str) -> None:
    """在调用方的事务里 FOR UPDATE 配额行，review_hold 为假时设上待核对（原因
    reconcile_discrepancy），写 review_hold_set 运营日志；已设上的不改。做法同 CORE-TASK-122，
    告警由调用方按订单记。
    """
    where = (
        ChannelAllocation.tenant_id == tenant_id,
        ChannelAllocation.channel_id == channel_id,
        ChannelAllocation.sku_id == sku_id,
    )
    row = connection.execute(
        select(ChannelAllocation.review_hold, ChannelAllocation.review_reason)
        .where(*where)
        .with_for_update()
    ).first()
    if row is None or row.review_hold:
        return
    connection.execute(
        update(ChannelAllocation)
        .where(*where)
        .values(
            review_hold=True,
            review_reason=RECONCILE_DISCREPANCY,
            review_since=NOW,
            updated_at=NOW,
        )
    )
    before = {
        "channel_id": channel_id,
        "sku_id": sku_id,
        "review_hold": False,
        "review_reason": row.review_reason,
    }
    connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=tenant_id,
            action=REVIEW_HOLD_SET,
            object_type=SKU,
            object_id=sku_id,
            before=before,
            after=before | {"review_hold": True, "review_reason": RECONCILE_DISCREPANCY},
            reason=None,
            credential_id=_system_principal(connection, tenant_id),
            actor_ref=None,
            actor_role=None,
            request_id=None,
        )
    )


def _report(engine: Engine, channel: _Channel, order: _OpenOrder, code: str) -> None:
    """短事务：这个订单已有 code 相同的 reconcile_discrepancy 告警（不论确认与否）时什么也不做；
    否则记一条告警（不经 record_alert：它按对象去重，会吞掉同一订单新出现的别种差异），
    并把这个订单有 SKU 的各行在这个入口设上待核对（按 sku_id 升序）。
    """
    tenant_id = channel.tenant_id
    with engine.begin() as connection:
        seen = connection.execute(
            select(PlatformAlert.alert_id)
            .where(
                PlatformAlert.tenant_id == tenant_id,
                PlatformAlert.kind == RECONCILE_DISCREPANCY,
                PlatformAlert.platform_order_row_id == order.platform_order_row_id,
                PlatformAlert.detail[CODE].as_string() == code,
            )
            .limit(1)
        ).first()
        if seen is not None:
            return
        connection.execute(
            insert(PlatformAlert).values(
                alert_id=new_id(ALERT_ID_PREFIX),
                tenant_id=tenant_id,
                kind=RECONCILE_DISCREPANCY,
                channel_id=channel.channel_id,
                sku_id=None,
                platform_order_row_id=order.platform_order_row_id,
                detail={CODE: code},
            )
        )
        sku_ids = connection.execute(
            select(PlatformOrderLine.sku_id)
            .where(
                PlatformOrderLine.tenant_id == tenant_id,
                PlatformOrderLine.platform_order_row_id == order.platform_order_row_id,
                PlatformOrderLine.sku_id.is_not(None),
            )
            .distinct()
            .order_by(PlatformOrderLine.sku_id)
        ).scalars()
        for sku_id in list(sku_ids):
            _set_review_hold(connection, tenant_id, channel.channel_id, sku_id)


def _check_order(
    engine: Engine,
    adapter: PlatformAdapter,
    auth: ShopAuth,
    settings: Settings,
    channel: _Channel,
    order: _OpenOrder,
    tally: _Tally,
) -> bool:
    """核对一个订单；返回假为停止这个入口（授权失效、或写之前发现切换过模式），
    这个订单与余下的由调用方计入没核对上。
    """
    try:
        snapshot = adapter.read_order(auth, order.platform_order_id)
    except PlatformError as exc:
        # 记日志；AuthRevoked、AuthFailed 改连接状态并告警。
        if _platform_failed(engine, channel, exc):
            return False
        tally.unverified += 1
        return True
    if snapshot is not None and snapshot.platform_order_id != order.platform_order_id:
        _log.warning(
            "reconcile %s/%s: snapshot of another order, not verified",
            channel.tenant_id,
            channel.channel_id,
        )
        tally.unverified += 1
        return True
    if snapshot is not None:
        events = _split(channel, snapshot)
        if events is None:
            tally.unverified += 1
            return True
        if not _record_order(engine, channel, order.platform_order_id, events):
            _log.info(
                "reconcile %s/%s stopped: mode changed or channel deactivated meanwhile",
                channel.tenant_id,
                channel.channel_id,
            )
            return False
    with engine.connect() as connection:
        before = _db_now(connection)
    result = process_order(
        engine,
        channel.tenant_id,
        channel.channel_id,
        order.platform_order_id,
        reservation_ttl_seconds=settings.reservation_ttl_seconds,
    )
    if result.reason == LOCK_BUSY:
        _log.info(
            "reconcile %s/%s: an order is being processed elsewhere, not verified",
            channel.tenant_id,
            channel.channel_id,
        )
        tally.unverified += 1
        return True
    state = _order_state(engine, channel, order, before)
    # 管理员已认定的差异整单不比（契约 3.2）。
    if state is None or any(line.known_discrepancy for line in state.lines):
        return True
    code = _difference(state, snapshot)
    if code is None:
        return True
    tally.discrepancies += 1
    _report(engine, channel, order, code)
    return True


def _check_orders(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    secrets: PlatformSecrets,
    settings: Settings,
    channel: _Channel,
    tally: _Tally,
) -> None:
    """第 1 步的一个入口。"""
    pulled = pull_channel(engine, adapters, secrets, channel.tenant_id, channel.channel_id)
    if pulled != PULLED:
        _log.info("reconcile %s/%s: pull was %s", channel.tenant_id, channel.channel_id, pulled)
    with engine.connect() as connection:
        current = _read_channel(connection, channel.tenant_id, channel.channel_id)
    if current is None or not current.allowed():
        _log.info(
            "reconcile %s/%s skipped: connection no longer allows pulling",
            channel.tenant_id,
            channel.channel_id,
        )
        return
    orders = _open_orders(engine, current)
    if not orders:
        return
    adapter = adapters.get(current.platform)
    key = secrets.token_key
    auth = None if adapter is None or key is None else _shop_auth(engine, key, current)
    if auth is None:
        tally.unverified += len(orders)
        return
    for index, order in enumerate(orders):
        if tally.out_of_time():
            _log.info(
                "reconcile %s/%s: out of time, %d orders not verified",
                channel.tenant_id,
                channel.channel_id,
                len(orders) - index,
            )
            tally.unverified += len(orders) - index
            return
        if not _check_order(engine, adapter, auth, settings, current, order, tally):
            tally.unverified += len(orders) - index
            return


# --- 第 2 步：平台库存 ---


def _check_stock(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    secrets: PlatformSecrets,
    settings: Settings,
    tally: _Tally,
) -> None:
    # platform_publish 的入口读法（连同写入暂停）；读回不受写入暂停影响。
    for channel in _channels(engine, SalesChannel.tenant_id == tally.tenant_id):
        if not channel.readable() or channel.platform not in adapters:
            continue
        skus = _comparable_skus(engine, channel)
        if not skus:
            continue
        if tally.out_of_time():
            _log.info(
                "reconcile %s/%s: out of time, %d skus not verified",
                channel.tenant_id,
                channel.channel_id,
                len(skus),
            )
            tally.unverified += len(skus)
            continue
        results = readback(
            engine,
            adapters,
            secrets,
            channel.tenant_id,
            channel.channel_id,
            skus,
            settings=settings,
        )
        for result in results.values():
            if result == MISMATCHED:
                tally.discrepancies += 1
            elif result != MATCHED:
                tally.unverified += 1


# --- 第 3 步：配额约束 ---


def _over_allocations(engine: Engine, tenant_id: str) -> list[tuple[str, str, int]]:
    """一个只读的一致性快照里算每个有配额行的池与 SKU 的 F；返回 F 小于 0 的
    (pool_id, sku_id, F)，按 pool_id、sku_id 升序。
    """
    with engine.connect() as connection:
        try:
            _begin_snapshot(connection)
            allocations = connection.execute(
                select(
                    ChannelAllocation.pool_id,
                    ChannelAllocation.sku_id,
                    ChannelAllocation.quota,
                    ChannelAllocation.pending,
                ).where(ChannelAllocation.tenant_id == tenant_id)
            ).all()
            balances = {
                (row.pool_id, row.sku_id): row.stock_balance - row.reserved - row.unavailable
                for row in connection.execute(
                    select(
                        StockBalance.pool_id,
                        StockBalance.sku_id,
                        StockBalance.stock_balance,
                        StockBalance.reserved,
                        StockBalance.unavailable,
                    ).where(StockBalance.tenant_id == tenant_id)
                )
            }
            safety = {
                (row.pool_id, row.sku_id): row.safety_stock
                for row in connection.execute(
                    select(
                        PoolAllocation.pool_id, PoolAllocation.sku_id, PoolAllocation.safety_stock
                    ).where(PoolAllocation.tenant_id == tenant_id)
                )
            }
        finally:
            connection.rollback()
    grouped: dict[tuple[str, str], list] = {}
    for row in allocations:
        grouped.setdefault((row.pool_id, row.sku_id), []).append(row)
    over = []
    for key in sorted(grouped):
        rows = grouped[key]
        # 配额行有外键指向余额行，余额行总在。
        f = unallocated(
            int(balances[key]),
            safety.get(key, DEFAULT_SAFETY_STOCK),
            [row.quota for row in rows],
            [row.pending for row in rows],
        )
        if f < 0:
            over.append((key[0], key[1], f))
    return over


def _check_allocations(engine: Engine, tally: _Tally) -> None:
    """F 小于 0 的各算一条差异、记 over_allocated（record_alert 去重）；不设待核对。"""
    for _pool_id, sku_id, f in _over_allocations(engine, tally.tenant_id):
        tally.discrepancies += 1
        with engine.begin() as connection:
            record_alert(
                connection,
                tenant_id=tally.tenant_id,
                kind=OVER_ALLOCATED,
                sku_id=sku_id,
                detail={"unallocated": f},
            )


# --- 第 4 步：Core 自查 ---


def _check_invariants(engine: Engine, tally: _Tally) -> None:
    """GET /v1/ops/invariants 的读函数；有违反时算一条差异、记 invariant_violation。"""
    with engine.connect() as connection:
        try:
            report = check_invariants(connection, tally.tenant_id)
        finally:
            connection.rollback()
    if report.violation_count == 0:
        return
    tally.discrepancies += 1
    checks = sorted({violation["check"] for violation in report.violations})
    with engine.begin() as connection:
        record_alert(
            connection,
            tenant_id=tally.tenant_id,
            kind=INVARIANT_VIOLATION,
            detail={
                "violation_count": report.violation_count,
                "checks": checks,
                "truncated": report.violation_count > len(report.violations),
            },
        )


# --- 执行一次 ---


def _execute(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    secrets: PlatformSecrets,
    settings: Settings,
    run_id: str,
) -> int | None:
    with engine.connect() as connection:
        run = connection.execute(
            select(ReconciliationRun.tenant_id, ReconciliationRun.finished_at).where(
                ReconciliationRun.run_id == run_id
            )
        ).first()
    if run is None or run.finished_at is not None:
        _log.info("reconcile run %s skipped: missing or already finished", run_id)
        return None
    tally = _Tally(run.tenant_id, time.monotonic() + BUDGET_SECONDS)

    for channel in _pull_channels(engine, adapters, tally.tenant_id):
        _check_orders(engine, adapters, secrets, settings, channel, tally)
    _check_stock(engine, adapters, secrets, settings, tally)
    _check_allocations(engine, tally)
    _check_invariants(engine, tally)

    with engine.begin() as connection:
        connection.execute(
            update(ReconciliationRun)
            .where(ReconciliationRun.run_id == run_id, ReconciliationRun.finished_at.is_(None))
            .values(finished_at=NOW, discrepancy_count=tally.discrepancies)
        )
    _log.info(
        "reconcile run %s (tenant %s): %d discrepancies, %d not verified",
        run_id,
        tally.tenant_id,
        tally.discrepancies,
        tally.unverified,
    )
    return tally.discrepancies


def execute_run(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    secrets: PlatformSecrets,
    run_id: str,
    *,
    settings: Settings,
) -> int | None:
    """执行这一行 reconciliation_runs，返回差异数；行不在、已跑完或中途出了程序异常为 None
    （异常记日志、finished_at 留空，不往外抛）。调用方已持有对账的作业锁。
    """
    try:
        return _execute(engine, adapters, secrets, settings, run_id)
    except Exception:
        _log.warning("reconcile run %s failed", run_id, exc_info=True)
        return None


# --- 后台：手动发起对账 ---


def request_reconciliation(execution: Execution) -> CommandResult:
    """手动发起对账（platform_ops.reconcile）：插入一行 manual，202 与 run_id、started_at。"""
    connection = execution.connection
    context = execution.context
    actor = context.actor
    if actor is None:
        raise RuntimeError("a reconciliation request needs the actor")
    tenant_id = context.tenant_id
    pause = connection.execute(
        select(PlatformWritePause.tenant_id)
        .where(PlatformWritePause.tenant_id == tenant_id)
        .with_for_update()
    ).first()
    if pause is None:
        raise invalid_request("the tenant has no platform channel")
    pending = connection.execute(
        select(ReconciliationRun.run_id)
        .where(
            ReconciliationRun.tenant_id == tenant_id,
            ReconciliationRun.trigger == MANUAL,
            ReconciliationRun.finished_at.is_(None),
            ReconciliationRun.started_at > _PENDING_SINCE,
        )
        .limit(1)
    ).first()
    if pending is not None:
        details = {"reason": RECONCILE_PENDING}
        raise ApiError(
            409, STATE_CONFLICT, "a manual reconciliation is still pending", details=details
        )
    run_id = new_id(RUN_ID_PREFIX)
    connection.execute(
        insert(ReconciliationRun).values(
            run_id=run_id,
            tenant_id=tenant_id,
            trigger=MANUAL,
            credential_id=context.credential_id,
            started_at=NOW,
        )
    )
    started_at = connection.execute(
        select(ReconciliationRun.started_at).where(ReconciliationRun.run_id == run_id)
    ).scalar_one()
    connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=tenant_id,
            action=RECONCILIATION_STARTED,
            object_type=RECONCILIATION,
            object_id=run_id,
            before=None,
            after={"run_id": run_id, "trigger": MANUAL},
            reason=None,
            credential_id=context.credential_id,
            actor_ref=actor.ref,
            actor_role=actor.role,
            request_id=context.request_id,
        )
    )
    return CommandResult({"run_id": run_id, "started_at": format_timestamp(started_at)}, 202)


# --- 作业 ---


def _requested_run(engine: Engine, tried: set[str]) -> str | None:
    """管理员请求、还没跑完、24 小时之内、本进程还没试过的 manual 行里 started_at 最早的。"""
    statement = select(ReconciliationRun.run_id).where(
        ReconciliationRun.trigger == MANUAL,
        ReconciliationRun.finished_at.is_(None),
        ReconciliationRun.started_at > _DAY_AGO,
    )
    if tried:
        statement = statement.where(ReconciliationRun.run_id.not_in(sorted(tried)))
    statement = statement.order_by(ReconciliationRun.started_at, ReconciliationRun.run_id).limit(1)
    with engine.connect() as connection:
        return connection.execute(statement).scalar_one_or_none()


def _schedule_run(engine: Engine) -> str | None:
    """按 tenant_id 升序找第一个有 platform 入口、24 小时之内没有 scheduled 行、
    写入暂停没设上的租户，插入一行 scheduled（started_at 为数据库时间）；没有为 None。

    写入暂停设上时不跑定时对账：整机恢复之后的第一次对账由管理员手动发起（设计第 7 节）。
    """
    recent = (
        select(ReconciliationRun.run_id)
        .where(
            ReconciliationRun.tenant_id == SalesChannel.tenant_id,
            ReconciliationRun.trigger == SCHEDULED,
            ReconciliationRun.started_at > _DAY_AGO,
        )
        .exists()
    )
    paused = (
        select(PlatformWritePause.tenant_id)
        .where(
            PlatformWritePause.tenant_id == SalesChannel.tenant_id,
            PlatformWritePause.paused.is_(True),
        )
        .exists()
    )
    statement = (
        select(SalesChannel.tenant_id)
        .where(SalesChannel.kind == PLATFORM, ~recent, ~paused)
        .order_by(SalesChannel.tenant_id)
        .limit(1)
    )
    with engine.begin() as connection:
        tenant_id = connection.execute(statement).scalar_one_or_none()
        if tenant_id is None:
            return None
        run_id = new_id(RUN_ID_PREFIX)
        connection.execute(
            insert(ReconciliationRun).values(
                run_id=run_id,
                tenant_id=tenant_id,
                trigger=SCHEDULED,
                credential_id=None,
                started_at=NOW,
            )
        )
    return run_id


def _release(connection: Connection, name: str) -> None:
    """RELEASE_LOCK；出错作废这个连接（会话断开，锁随之释放）。"""
    try:
        connection.execute(text("SELECT RELEASE_LOCK(:name)"), {"name": name})
        connection.rollback()
    except SQLAlchemyError:
        _log.warning("RELEASE_LOCK on the reconcile job failed", exc_info=True)
        connection.invalidate()


class ReconcileRunner:
    """作业 platform-reconcile；一个进程一个对象，记着试过的 manual 行。"""

    def __init__(self) -> None:
        self._tried: set[str] = set()

    def _round(
        self,
        engine: Engine,
        adapters: Mapping[str, PlatformAdapter],
        secrets: PlatformSecrets,
        settings: Settings,
    ) -> None:
        run_id = _requested_run(engine, self._tried)
        if run_id is not None:
            # 出了异常的不反复重试。
            self._tried.add(run_id)
        else:
            run_id = _schedule_run(engine)
        if run_id is not None:
            execute_run(engine, adapters, secrets, run_id, settings=settings)

    def run_round(
        self,
        engine: Engine,
        adapters: Mapping[str, PlatformAdapter],
        secrets: PlatformSecrets,
        *,
        database: str,
        settings: Settings,
    ) -> str | None:
        """一轮只执行一行 run；另一个连接持有作业锁时返回 SKIPPED、不插 run 行。

        作业锁在一个专用连接上取，这个连接不执行别的语句；用完 RELEASE_LOCK，出错作废它。
        契约 8.6 第 4 条只给刷新令牌与发布取锁；对账也取，免得手动与定时的两次同时跑、
        重复设待核对（补的）。
        """
        name = job_lock_name(database, RECONCILE_JOB)
        lock = engine.connect()
        try:
            try:
                acquired = lock.execute(text("SELECT GET_LOCK(:name, 0)"), {"name": name}).scalar()
                # 结束这条语句隐式开的事务。
                lock.rollback()
            except SQLAlchemyError:
                lock.invalidate()
                raise
            if acquired != 1:
                _log.info("reconcile skipped: the job lock is held elsewhere")
                return SKIPPED
            try:
                self._round(engine, adapters, secrets, settings)
            finally:
                _release(lock, name)
        finally:
            lock.close()
        return None
