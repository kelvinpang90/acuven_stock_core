"""收事件的服务（docs/PLATFORM_CHANNELS.md 第 3 节 webhook 与处理、第 8 节严重异常；
契约 0.22 §5.10、§8.6 第 3、4 条，0.25 §5.10 引用格式第 2 条）。

- handle_webhook：验签之后把一批事件写进收件箱（写入调 record_auto_event），
  返回 not_found、rejected、ignored、acknowledged 或 accepted；路由由 CORE-TASK-119 接。
- takeover_cut：一个订单写这一批之前的起丢点，交给 drop_before_takeover；补拉作业
  （CORE-TASK-118）导入同一个函数。
- InboxRunner.run_round：作业 platform-inbox 的一轮。不取作业锁，按订单取锁
  （process_order，契约 §8.6 第 4 条）；处理之后扫被拒与积压，记 core_rejected 与 inbox_stuck 告警。

告警的扫法不靠“这一轮处理了哪些”：发布、对账、后台人工操作里处理的事件，
上一轮中途出错没扫到的，都在下一轮扫到；已有不早于截止点的同一告警（不论确认与否）就不再记，
重扫不重复。截止点：被拒为事件的 applied_at，积压为最新那个积压事件的 received_at 加 15 分钟。
日志与告警里不带 payload。
"""

import logging
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta

from sqlalchemy import Connection, DateTime, Engine, and_, func, literal_column, or_, select

from app.config import Settings
from app.domain.catalog import ACTIVE
from app.domain.channels import PLATFORM
from app.domain.platform_events import HELD, parse_payload
from app.domain.platform_pull import PulledEvent, drop_before_takeover
from app.models.inventory import SalesChannel
from app.models.platform import PlatformEvent, PlatformOrder
from app.models.platform_ops import AUTO, PlatformAlert, PlatformConnection
from app.platforms.base import PlatformAdapter, SignatureInvalid, WebhookEvent
from app.services.platform_alerts import record_alert
from app.services.platform_events import (
    ATTENTION,
    AUTO_SOURCES,
    CANCEL_EXCEEDS_REMAINING,
    CANCEL_LINES_MISSING,
    DEFECT,
    LINE_NOT_COMMITTED,
    MISSING_PLATFORM_ID,
    REFUND_ID_MISSING,
    UNKNOWN_LINE,
    UNMAPPED,
    WEBHOOK,
    PendingOrder,
    orders_with_pending_events,
    process_order,
    record_auto_event,
)

# handle_webhook 的结果；接口依次回 404、401、200、200、200（数据库错误往外抛，接口回 503）。
NOT_FOUND = "not_found"
REJECTED = "rejected"
IGNORED = "ignored"
ACKNOWLEDGED = "acknowledged"
ACCEPTED = "accepted"

# 告警种类（app/domain/platform_auth.py 的 ALERT_KINDS）。
CORE_REJECTED = "core_rejected"
INBOX_STUCK = "inbox_stuck"

# 普通原因：只在后台显示、不推送（CORE-TASK-087 列的原因，V-07）。STATE_CONFLICT 不在表里：
# 已确认之后 Core 拒绝的错误码也可能是它，result_code 区分不了，宁可多报。
ORDINARY_REASONS = (
    UNMAPPED,
    UNKNOWN_LINE,
    CANCEL_EXCEEDS_REMAINING,
    REFUND_ID_MISSING,
    CANCEL_LINES_MISSING,
    MISSING_PLATFORM_ID,
    LINE_NOT_COMMITTED,
)

# 一轮最多处理的订单数。
ORDERS_PER_ROUND = 500
# 被拒告警往回扫的时长。
REJECTED_LOOKBACK = timedelta(hours=24)
# 事件超过这么久仍未处理算积压（设计第 8 节）。
STUCK_AFTER = timedelta(minutes=15)

_REJECTED_SINCE = literal_column(
    f"(CURRENT_TIMESTAMP(6) - INTERVAL {int(REJECTED_LOOKBACK.total_seconds())} SECOND)",
    DateTime(),
)
_STUCK_BEFORE = literal_column(
    f"(CURRENT_TIMESTAMP(6) - INTERVAL {int(STUCK_AFTER.total_seconds())} SECOND)", DateTime()
)

# 写到 app.api 的子日志器：app/api/requests.py 给 app.api 挂了输出，生产上看得到。
_log = logging.getLogger("app.api.platform_intake")


# --- webhook ---


@dataclass(frozen=True)
class _Target:
    tenant_id: str
    channel_id: str
    mode: str | None  # 没有连接行为 None，同人工模式不写
    takeover_at: datetime | None


def _find_channel(connection: Connection, platform: str, shop_id) -> _Target | None:
    """platform 与 platform_shop_id 都相等的 active platform 入口；找不到或多于一个为 None。"""
    if not isinstance(shop_id, str):
        return None
    statement = (
        select(
            SalesChannel.tenant_id,
            SalesChannel.channel_id,
            PlatformConnection.mode,
            PlatformConnection.takeover_at,
        )
        .select_from(SalesChannel)
        .outerjoin(
            PlatformConnection,
            and_(
                PlatformConnection.tenant_id == SalesChannel.tenant_id,
                PlatformConnection.channel_id == SalesChannel.channel_id,
            ),
        )
        .where(
            SalesChannel.kind == PLATFORM,
            SalesChannel.status == ACTIVE,
            SalesChannel.platform == platform,
            SalesChannel.platform_shop_id == shop_id,
        )
        .limit(2)
    )
    rows = connection.execute(statement).all()
    if len(rows) != 1:
        return None
    [row] = rows
    return _Target(row.tenant_id, row.channel_id, row.mode, row.takeover_at)


def takeover_cut(
    conn: Connection,
    tenant_id: str,
    channel_id: str,
    platform_order_id: str,
    takeover_at: datetime | None,
) -> datetime | None:
    """写这一批之前读收件箱，返回这个订单的起丢点（契约 0.25 §5.10 引用格式第 2 条）。

    takeover_at 为空时为空；这个订单没有 webhook 或 pull 来源的事件时为 takeover_at；
    有时取这些事件里最早的平台时间 T（没有平台时间的那条取它的 received_at），
    返回 takeover_at 与 T 中较早的。manual 来源的事件不算。
    """
    if takeover_at is None:
        return None
    columns = (PlatformEvent.action, PlatformEvent.payload, PlatformEvent.received_at)
    statement = select(*columns).where(
        PlatformEvent.tenant_id == tenant_id,
        PlatformEvent.channel_id == channel_id,
        PlatformEvent.platform_order_id == platform_order_id,
        PlatformEvent.source.in_(AUTO_SOURCES),
    )
    earliest = None
    for row in conn.execute(statement):
        platform_time = parse_payload(row.action, row.payload).platform_time
        at = row.received_at if platform_time is None else platform_time
        if earliest is None or at < earliest:
            earliest = at
    if earliest is None:
        return takeover_at
    return min(takeover_at, earliest)


def _record_webhook_event(
    engine: Engine, target: _Target, event: WebhookEvent, cuts: Mapping[str, datetime | None]
) -> None:
    """丢掉平台时间早于起丢点的事件，其余写进收件箱；形状不合格抛 ValueError、不写。"""
    if not isinstance(event.platform_order_id, str):
        raise ValueError("invalid platform_order_id")
    parse_payload(event.action, event.payload)
    pulled = PulledEvent(event.platform_line_id, event.action, event.event_key, event.payload)
    if not drop_before_takeover([pulled], cuts.get(event.platform_order_id)):
        return
    record_auto_event(
        engine,
        target.tenant_id,
        target.channel_id,
        event.platform_order_id,
        event.platform_line_id,
        event.action,
        event.event_key,
        WEBHOOK,
        event.payload,
    )


def handle_webhook(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    platform: str,
    headers: Mapping[str, str],
    body: bytes,
) -> str:
    """一次 webhook（设计第 3 节）：返回 NOT_FOUND、REJECTED、IGNORED、ACKNOWLEDGED 或 ACCEPTED。

    没有这个平台的适配器为 NOT_FOUND；验签不过为 REJECTED，不写。找不到这个店铺的
    active 入口（或多于一个）为 IGNORED，记一行日志、不写；连接不是自动模式为 ACKNOWLEDGED、
    不写。否则先按各订单写这一批之前的起丢点（takeover_cut）丢掉平台时间更早的事件，
    再逐个 record_auto_event；单个事件形状不合格（适配器的缺陷）记一行日志、跳过这一个。
    数据库错误往外抛，不返回 ACCEPTED（接口回 503，平台重发）。
    """
    adapter = adapters.get(platform)
    if adapter is None:
        return NOT_FOUND
    try:
        batch = adapter.parse_webhook(headers, body)
    except SignatureInvalid:
        return REJECTED

    with engine.connect() as connection:
        target = _find_channel(connection, platform, batch.shop_id)
        if target is None:
            _log.info(
                "webhook ignored: no single active channel for platform=%s, shop_id=%r",
                platform,
                batch.shop_id,
            )
            return IGNORED
        if target.mode != AUTO:
            return ACKNOWLEDGED
        order_ids = sorted(
            {
                event.platform_order_id
                for event in batch.events
                if isinstance(event.platform_order_id, str)
            }
        )
        cuts = {
            order_id: takeover_cut(
                connection, target.tenant_id, target.channel_id, order_id, target.takeover_at
            )
            for order_id in order_ids
        }

    for event in batch.events:
        try:
            _record_webhook_event(engine, target, event, cuts)
        except ValueError:
            _log.warning(
                "webhook event skipped: invalid shape (tenant_id=%s, channel_id=%s, action=%r)",
                target.tenant_id,
                target.channel_id,
                event.action,
            )
    return ACCEPTED


# --- 收件箱处理作业 ---


class InboxRunner:
    """作业 platform-inbox；一个进程一个对象，记着上一轮停下的订单。"""

    def __init__(self) -> None:
        # 上一轮没处理完就停下的订单（锁忙、出错、blocked、missing_prior 等）：
        # 下一轮跳过一次、移出（CORE-TASK-086 留给作业定，补的）。
        self._stopped: set[PendingOrder] = set()

    def run_round(self, engine: Engine, settings: Settings) -> None:
        """一轮：逐个订单处理，再扫被拒与积压记告警。不取作业锁，按订单取锁。"""
        pending = orders_with_pending_events(engine, ORDERS_PER_ROUND)
        for order in pending:
            if order in self._stopped:
                self._stopped.discard(order)
                continue
            result = process_order(
                engine,
                order.tenant_id,
                order.channel_id,
                order.platform_order_id,
                reservation_ttl_seconds=settings.reservation_ttl_seconds,
            )
            if result.reason is not None:
                self._stopped.add(order)
        if len(pending) < ORDERS_PER_ROUND:
            # 有未处理事件的订单都在 pending 里：不在的已没有要跳过的事件。
            self._stopped &= set(pending)
        alert_rejections(engine)
        alert_backlog(engine)


def _has_alert(
    connection: Connection, tenant_id: str, kind: str, since: datetime, *objects
) -> bool:
    """已有 created_at 不早于 since 的这种告警（不论确认与否）。"""
    statement = (
        select(PlatformAlert.alert_id)
        .where(
            PlatformAlert.tenant_id == tenant_id,
            PlatformAlert.kind == kind,
            PlatformAlert.created_at >= since,
            *objects,
        )
        .limit(1)
    )
    return connection.execute(statement).first() is not None


def alert_rejections(engine: Engine) -> None:
    """applied_at 在 24 小时之内、Core 拒绝或带缺陷的事件，按订单记 core_rejected。

    held 或 attention 而 result_code 不在 ORDINARY_REASONS 里，或 result_code 为 defect。
    这个订单已有 created_at 不早于这个事件 applied_at 的 core_rejected 告警就跳过。
    """
    statement = (
        select(
            PlatformEvent.tenant_id,
            PlatformEvent.event_row_id,
            PlatformEvent.result_code,
            PlatformEvent.applied_at,
            PlatformOrder.platform_order_row_id,
        )
        .join(
            PlatformOrder,
            and_(
                PlatformOrder.tenant_id == PlatformEvent.tenant_id,
                PlatformOrder.channel_id == PlatformEvent.channel_id,
                PlatformOrder.platform_order_id == PlatformEvent.platform_order_id,
            ),
        )
        .where(
            PlatformEvent.applied_at >= _REJECTED_SINCE,
            or_(
                and_(
                    PlatformEvent.result.in_((HELD, ATTENTION)),
                    PlatformEvent.result_code.not_in(ORDINARY_REASONS),
                ),
                PlatformEvent.result_code == DEFECT,
            ),
        )
        .order_by(PlatformEvent.applied_at, PlatformEvent.event_row_id)
    )
    with engine.connect() as connection:
        rejected = connection.execute(statement).all()
    for event in rejected:
        with engine.begin() as connection:
            if _has_alert(
                connection,
                event.tenant_id,
                CORE_REJECTED,
                event.applied_at,
                PlatformAlert.platform_order_row_id == event.platform_order_row_id,
            ):
                continue
            record_alert(
                connection,
                tenant_id=event.tenant_id,
                kind=CORE_REJECTED,
                platform_order_row_id=event.platform_order_row_id,
                detail={"event_row_id": event.event_row_id, "result_code": event.result_code},
            )


@dataclass
class _Unordered:
    """一个入口上还没有平台订单的积压订单的汇总。"""

    count: int
    oldest: tuple[datetime, str]  # (最早的 received_at, platform_order_id)
    latest: datetime


def alert_backlog(engine: Engine) -> None:
    """received_at 早于数据库时间减 15 分钟仍未处理的事件记 inbox_stuck。

    有平台订单的按订单记；还没有的每个入口汇总记一条（platform_order_row_id 为空）。
    已有 created_at 不早于最新那个积压事件的 received_at 加 15 分钟的同一告警就不再记。
    """
    statement = (
        select(
            PlatformEvent.tenant_id,
            PlatformEvent.channel_id,
            PlatformEvent.platform_order_id,
            PlatformOrder.platform_order_row_id,
            func.min(PlatformEvent.received_at).label("oldest"),
            func.max(PlatformEvent.received_at).label("latest"),
            func.count().label("events"),
        )
        .select_from(PlatformEvent)
        .outerjoin(
            PlatformOrder,
            and_(
                PlatformOrder.tenant_id == PlatformEvent.tenant_id,
                PlatformOrder.channel_id == PlatformEvent.channel_id,
                PlatformOrder.platform_order_id == PlatformEvent.platform_order_id,
            ),
        )
        .where(PlatformEvent.applied_at.is_(None), PlatformEvent.received_at < _STUCK_BEFORE)
        .group_by(
            PlatformEvent.tenant_id,
            PlatformEvent.channel_id,
            PlatformEvent.platform_order_id,
            PlatformOrder.platform_order_row_id,
        )
        .order_by(
            PlatformEvent.tenant_id, PlatformEvent.channel_id, PlatformEvent.platform_order_id
        )
    )
    with engine.connect() as connection:
        stuck = connection.execute(statement).all()

    unordered: dict[tuple[str, str], _Unordered] = {}
    for row in stuck:
        if row.platform_order_row_id is None:
            key = (row.tenant_id, row.channel_id)
            summary = unordered.get(key)
            if summary is None:
                unordered[key] = _Unordered(1, (row.oldest, row.platform_order_id), row.latest)
            else:
                summary.count += 1
                summary.oldest = min(summary.oldest, (row.oldest, row.platform_order_id))
                summary.latest = max(summary.latest, row.latest)
            continue
        with engine.begin() as connection:
            if _has_alert(
                connection,
                row.tenant_id,
                INBOX_STUCK,
                row.latest + STUCK_AFTER,
                PlatformAlert.platform_order_row_id == row.platform_order_row_id,
            ):
                continue
            record_alert(
                connection,
                tenant_id=row.tenant_id,
                kind=INBOX_STUCK,
                platform_order_row_id=row.platform_order_row_id,
                detail={"event_count": row.events},
            )

    for (tenant_id, channel_id), summary in unordered.items():
        with engine.begin() as connection:
            if _has_alert(
                connection,
                tenant_id,
                INBOX_STUCK,
                summary.latest + STUCK_AFTER,
                PlatformAlert.channel_id == channel_id,
                PlatformAlert.platform_order_row_id.is_(None),
            ):
                continue
            record_alert(
                connection,
                tenant_id=tenant_id,
                kind=INBOX_STUCK,
                channel_id=channel_id,
                detail={"order_count": summary.count, "platform_order_id": summary.oldest[1]},
            )
