"""平台事件执行器（契约 §5.10，§3.1 下单扣配额、取消加回与恢复条件）。

§5.10 的存放、处理顺序第 1–8 步（含第 4 步落后、越过阶段的三种情形）与
“每个动作调哪个命令体”的全部各行：created、ready_to_ship、扣数之前与已确认之后的 cancelled、
shipped、return_requested、return_received。
调 Core 命令体的动作（建 Execution、派生正文、保存点）在 app/services/platform_commands.py，
由这里分派。只有函数，不挂作业、不挂接口（由以后的任务接）：
- record_auto_event：webhook 与补拉把一个事件写进收件箱；
- orders_with_pending_events：找有未处理事件的订单，供作业用；
- process_order：处理一个订单这一轮的事件；
- process_manual_event：后台人工登记一个事件，写收件箱与处理同一个事务（§5.10
  “后台的人工操作”，先后见函数说明）；
- process_held_operation：后台对待处理单的待处理重试、映射补上后继续处理与关闭平台已取消的
  待处理单（§8.6 第 2 条），与人工登记共用锁、去重与事务，不经 classify；
- process_correction：后台对已确认订单上记了 attention 的交运、取消或退货验收提交改正事件
  （§5.10“改正事件”，Q-104），与人工登记共用锁、去重与事务。
规则用 app/domain/platform_events.py 与 app/domain/allocations.py
的纯函数；这里取锁、开事务、读写库。

process_order 的先后：
1. 在没有打开事务的连接上 GET_LOCK(订单锁名, 5)；
   取不到或出错什么也不做，返回 LOCK_BUSY。
2. 取这个订单全部未处理的事件，按 sort_key 排序，
   逐个处理，每个事件一笔事务。轮到 return_received 时这一轮还没处理的事件里有 shipped，
   先依次处理这些 shipped（同乱序的先处理前序，每个事件最多被提前一次），否则退货会因
   尚未记发货被 Core 拒绝。
3. 开事务之前：解析涉及的订单行的 SKU（已有平台订单行取
   已定下的、取这个订单的全部订单行，created 的各行按当前
   active 的平台商品，普通读）；
   用短事务预建余额行、pool_allocations 行与这个池全部
   platform 入口在这些 SKU 上的 channel_allocations 行；
   ready_to_ship 另照确认销售接口的 CommitSkus 算出这些 SKU 的合并去向，
   一并预建余额行（命令体的 prepared 即这个集合）；
   会话设为 READ COMMITTED，再关这些 SKU（ready_to_ship 连同合并去向）上已到期的预留
   （close_due_before_reserving，同 HTTP 执行器的先后）。
   之后调模块级钩子 _between_prepare_and_lock（默认为空）。
4. 开事务，照 §5.10 第 4 步的锁序加锁，用不到的层跳过：
   收件箱行 FOR UPDATE（已处理就提交空事务）
   → 平台订单行 FOR UPDATE
   → created 再按 sku_id 升序 FOR UPDATE 锁这个入口在
     这些 SKU 上的 channel_allocations 行
   → 平台商品 FOR SHARE 重新解析 created 各行的 SKU：
     与第 3 步不同就回滚、从第 3 步重做一次，
     再不同就回滚、这一轮停下（LISTING_CHANGED）。
   然后按阶段判定：ignored 记 ignored、不改任何量（return_requested 总是这样）；
   created 的 apply 建平台订单并扣配额；ready_to_ship 的 apply 见下面的进入待发货；
   unpaid、held 时 cancelled 的 apply 见下面的扣数之前的取消；
   committed 时 shipped、cancelled、return_received 的 apply 见下面的已确认之后；
   attention 写 stage_conflict（见下面的待处理）；
   missing_prior 与 blocked 见下面的乱序。
5、6. 命令体在一个保存点里（app/services/platform_commands.py）。命令抛 RedoCommand：
   回滚整笔事务，从第 3 步重做一次；再抛就回滚、这一轮停下（REDO_AGAIN）。
7. 写收件箱行的 applied_at（数据库时间）与 result，
   与改动一起提交；提交之后写命令登记的安全事件（app/services/security_events.py，
   同 HTTP 执行器；回滚了的不写）。一轮全部处理完、这个订单没有未处理的事件了，
   而 next_pull_at 非空或 pull_attempts 大于 0：用一笔短事务清为空与 0。
   一轮结束时在同一连接上设回隔离级别、
   RELEASE_ALL_LOCKS()，出错就作废这个连接
   （同 app/services/idempotency.py 的 _release_locks）。
8. 数据库错误或程序异常：整笔回滚，收件箱行仍未处理，
   这一轮停下（FAILED）；异常不向外抛，记一行进程日志
   （不含 payload）。

created（§3.1、0.24）：插入平台订单（stage unpaid）与各行；
按 platform_line_id 升序逐行，有 SKU 的行用 take_quota
从这个入口这个 SKU 的 Q 扣走、记 quota_taken，pending 加
这一行的件数；manual_confirmed_quota 非空时同时减去
min(件数, manual_confirmed_quota)，不论入口模式，
不写 platform_ops_log。有行找不到生效平台商品时订单为 held、
attention 为 unmapped，那些行不计 pending、不扣配额，
result 记 held、result_code 记 unmapped。

扣数之前的 cancelled（§3.1，订单 unpaid 或 held）：payload 带 lines 时
每行这次取消 cancelled_total − cancelled_qty 件（不大于 0 即没有新取消），
不带时取消各行全部剩余件数；全部行都没有新取消记 ignored、不改任何量。
有这个订单没有的行（unknown_line），或 cancelled_total 超过 quantity
（cancel_exceeds_remaining）时不改任何量、写待处理、result 记 attention；
两者都有记 unknown_line。锁序：平台订单之后锁订单行，
unpaid 时再 池行 FOR SHARE → 余额行 → pool_allocations 行
→ 这个池全部 platform 入口的 channel_allocations 行（按 sku_id、再按 channel_id）
→ 这个入口在这些 SKU 上的平台商品 FOR SHARE；held 时只锁这个入口的配额行。
每行加 cancelled_qty，有 SKU 的行从 pending 减取消的件数；unpaid 时按 SKU
汇总可加回的件数（add_back），restore_allowed 判过就整份加到 Q、各行
quota_returned 随之增加，不过就整份不加（进 F）；held 时一件也不加回。
各行剩余件数都为 0 时阶段改为 cancelled（attention 不清）。

进入待发货（§5.10、§3.1，订单 unpaid，或 held 而 ready_at 未记过）：
先在保存点之外记 ready_at（payload 的平台时间，没有则用 received_at，截到整秒；
已记过不改），再 FOR UPDATE 锁订单行。有剩余件数大于 0 的行 sku_id 为空：held、
attention unmapped，不调 Core。否则用 assign_line_refs 按 SKU 合并、派生两个命令的正文；
校验不过：held、attention invalid_request、attention_code INVALID_REQUEST，不调 Core。
然后照第 4 步的锁序先锁 池行 FOR SHARE → 这些 SKU 的余额行 FOR UPDATE → 这个入口在
这些 SKU 上的配额行 FOR UPDATE → 平台商品 FOR SHARE（SKU 都按升序），命令体之后再锁的
余额行已持有，SKU 行与商品行排在后面。保存点里预留并确认销售（执行身份同已确认之后）：
- 成功：写各平台行的 line_ref，pending 减各行剩余件数，阶段 committed，result applied，
  attention 不动（unpaid 订单上可能有别的原因，留给后台清除）；
- 业务拒绝：held，attention core_rejected、attention_code 为错误码，pending 不动，result held；
- 带缺陷标记（见 platform_commands）的拒绝：同上，attention 为 defect；
  带缺陷标记的成功（rejudge 成功、按业务引用返回原结果）：照成功，result_code 记 defect，
  attention 写 defect（让人去查的原因，覆盖已有的）、attention_code 为空。

已确认之后（§5.10、§3.1，订单 committed）：自动来源的 shipped、cancelled 先看是不是被改正过的
同一份数据从另一个来源再到（这个订单同一动作、已有改正事件指向它的事件存的 payload，不论那条
改正事件的结果，交给 repeats_corrected）：是就记 ignored、不调 Core、不改订单与订单行；
manual 行不做这一判。然后 FOR UPDATE 锁订单行，按这个先后判，
判出原因的不调 Core、result 记 attention：
- cancelled 带 lines、各行 cancelled_total 都不大于这一行的 cancelled_qty（付款前那次取消
  从另一个来源晚到）：ignored；不带 refund_id：refund_id_missing；带 refund_id 不带 lines
  （订单级，件数里可能含已交运的）：cancel_lines_missing；
- shipped 缺 package_id、return_received 缺 return_id：missing_platform_id（平台给不出稳定的
  ID 时按订单、动作、平台行、件数、时间判断同一动作，V1 先一律进待处理）；
- payload 里有平台行不属于这个订单或没有 line_ref：line_not_committed；
- 引用由 document_ref 派生，正文由 dispatch_body、refund_restock_body、return_receipt_body
  派生：整理后一行不剩记 ignored；校验不过 invalid_request、attention_code INVALID_REQUEST。
然后一个保存点里调发货、退款回库或退货验收（执行身份：自动来源为 system 主体，manual 来源为
收件箱行的 credential_id；操作者由调用方传入，process_order 为空）：
- 新生效：shipped、return_received 不再改别的（退货增量进 F），result applied；cancelled
  在命令之后锁 pool_allocations 行 → 这个池全部 platform 入口在这些 SKU 上的
  channel_allocations 行 → 这个入口在这些 SKU 上的平台商品 FOR SHARE（池行与余额行跳过：
  命令体已锁过余额行，available 从它读；配额行在命令体之后锁才不颠倒“预留行、订单行在
  余额行之前”的锁序），照扣数之前的加回规则把这次退款的件数按平台行 quota_taken −
  quota_returned 封顶、按 SKU 判恢复条件、整份加或不加；已确认之后的取消不记 cancelled_qty、
  不改 pending 与阶段。平台行的 SKU 已被合并时它没有生效平台商品，恢复条件第 2 项不满足，
  不加回，也不读它的余额行；
- 按业务引用返回原结果：ignored，不改 Q 与 pending；
- 业务拒绝：阶段不变、pending 不动，attention core_rejected（带缺陷标记的为 defect）、
  attention_code 为错误码，result attention；
- rejudge 成功：result applied、result_code defect，attention 写 defect；rejudge 按引用
  返回原结果，不改 Q 与 pending、不加回配额。

待处理（本任务与之后的平台事件任务都照此）：收件箱行的 result_code 写
这个事件的 Core 错误码，没有错误码时写原因。让订单进 held 的原因与缺陷总是覆盖
订单上的 attention 与 attention_code（后台照它重试）；其余原因在订单已有
attention 时不覆盖、没有时写上。

乱序（§5.10 第 4 步）：missing_prior 时，这一轮还没处理的事件里有缺的
那个动作就回滚当前事件，先处理排序最前的那一个（不看平台时间），再回到
当前事件；同一轮里每个事件最多被提前一次。没有就回滚，在一笔短事务里把
平台订单的 next_pull_at 设为数据库当前时间（已非空不动，pull_attempts 不动；
补拉、退避与计数由补拉作业做），这一轮停下（MISSING_PRIOR）；平台订单还不存在时
什么也不写，只停下。blocked 时回滚，这一轮停下，不标补拉（BLOCKED）。
"""

import hashlib
import logging
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, replace
from datetime import datetime

from sqlalchemy import (
    Connection,
    Engine,
    Transaction,
    and_,
    func,
    insert,
    or_,
    select,
    text,
    update,
)
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import aliased
from sqlalchemy.sql.expression import Executable

from app.api.errors import INVALID_REQUEST
from app.api.requests import UNAVAILABLE
from app.domain.allocations import (
    MANUAL,
    add_back,
    manual_check_overdue,
    restore_allowed,
    take_quota,
    unallocated,
)
from app.domain.catalog import ACTIVE
from app.domain.channels import PLATFORM
from app.domain.idempotency import IDEMPOTENCY_CONFLICT
from app.domain.ids import new_id
from app.domain.platform_events import (
    ALREADY_CORRECTED,
    ATTENTION_CLEARED,
    CANCELLED,
    COMMITTED,
    CREATED,
    HASH_HEX_LENGTH,
    HELD,
    ID_MAX_LENGTH,
    LINES,
    NOT_COMMITTED,
    NOT_CORRECTABLE,
    PACKAGE_ID,
    READY_TO_SHIP,
    REFUND_ID,
    RETURN_ID,
    RETURN_RECEIVED,
    SHIPPED,
    UNPAID,
    CancelledPayload,
    CreatedLine,
    CreatedPayload,
    LineAssignment,
    ManualEvent,
    Outcome,
    Payload,
    assign_line_refs,
    classify,
    correction_conflict,
    manual_document_lines,
    manual_document_number,
    manual_event_time,
    order_lock_name,
    order_ref,
    parse_payload,
    possible_duplicates,
    repeats_corrected,
    sort_key,
)
from app.domain.requests import Actor
from app.domain.service_auth import SYSTEM
from app.models.catalog import NOW
from app.models.inventory import SalesChannel, StockBalance, StockPool
from app.models.platform import (
    ChannelAllocation,
    PlatformEvent,
    PlatformOrder,
    PlatformOrderLine,
    PoolAllocation,
    SkuListing,
)
from app.models.platform_ops import ManualCheck, PlatformConnection, PlatformOpsLog
from app.models.service_auth import Credential
from app.services.idempotency import RedoCommand
from app.services.platform_commands import (
    DocumentCommand,
    InvalidDerivedBody,
    command_context,
    create_order_document,
    dispatch_command,
    ready_commands,
    refund_restock_command,
    reserve_and_commit,
    return_receipt_command,
)
from app.services.reservations import close_due_before_reserving
from app.services.sale_commits import CommitSkus
from app.services.security_events import SecurityEventRecord, record_security_event
from app.services.stock import lock_balance_rows

# 自动来源（§5.10 存放）；manual 由后台登记，不经 record_auto_event。
WEBHOOK = "webhook"
PULL = "pull"
MANUAL_SOURCE = "manual"
AUTO_SOURCES = (WEBHOOK, PULL)

# 收件箱的 result 与待处理原因。
APPLIED = "applied"
IGNORED = "ignored"
ATTENTION = "attention"
UNMAPPED = "unmapped"
UNKNOWN_LINE = "unknown_line"
CANCEL_EXCEEDS_REMAINING = "cancel_exceeds_remaining"
STAGE_CONFLICT = "stage_conflict"
CORE_REJECTED = "core_rejected"
INVALID_REQUEST_REASON = "invalid_request"
# 已确认之后的动作不调 Core 的原因。
REFUND_ID_MISSING = "refund_id_missing"
CANCEL_LINES_MISSING = "cancel_lines_missing"
MISSING_PLATFORM_ID = "missing_platform_id"
LINE_NOT_COMMITTED = "line_not_committed"
# 引用派生或状态记录有缺陷（§5.10 第 6 步、命令体共用）；成功时也记在 result_code。
DEFECT = "defect"
# stage_conflict 的 Core 错误码。
STATE_CONFLICT = "STATE_CONFLICT"

EVENT_ID_PREFIX = "pev"
ORDER_ID_PREFIX = "pfo"
# 存进 event_key 的单据 ID：补拉用状态时间作 event_key，同一行同一时刻的两个包裹或两次取消
# 否则会撞去重键、后一个被静默丢掉。
DOCUMENT_ID_FIELDS = (PACKAGE_ID, REFUND_ID, RETURN_ID)

# 取订单锁最多等待的秒数（§5.10 第 1 步）；测试可以换成更短的值。
ORDER_LOCK_WAIT_SECONDS = 5
# 第 4 步重新解析的 SKU 与第 3 步不同时最多做几遍第 3、4 步。
RESOLVE_ATTEMPTS = 2
# 命令抛 RedoCommand 时最多做几遍第 3 步起的处理（§5.10 命令体共用）。
REDO_ATTEMPTS = 2

# 这一轮停下的原因。
LOCK_BUSY = "lock_busy"
LISTING_CHANGED = "listing_changed"
MISSING_PRIOR = "missing_prior"  # 缺前序动作、收件箱里也没有：标了补拉（平台订单存在时）
BLOCKED = "blocked"  # 不标补拉
REDO_AGAIN = "redo_again"  # 命令两次要求整个重做
FAILED = "failed"

_NO_REFERENCED_ROW = 1452  # MySQL ER_NO_REFERENCED_ROW_2：外键指向的行不存在
_READ_COMMITTED = "SET SESSION transaction_isolation = 'READ-COMMITTED'"
_DEFAULT_ISOLATION = "SET SESSION transaction_isolation = DEFAULT"

# 第 3 步之后、开事务之前在同一连接上调用（默认为空）；测试用 monkeypatch 设它。
_between_prepare_and_lock: Callable[[Connection], None] | None = None

# 写到 app.api 的子日志器：app/api/requests.py 给 app.api 挂了输出，生产上看得到。
_log = logging.getLogger("app.api.platform_events")


# --- 收件箱写入（§5.10 存放、引用格式第 1 条） ---


def _check_platform_key(value, field: str, *, allow_empty: bool) -> None:
    """平台给的订单号与行号：字符串，不超过 128 个字符；allow_empty 为假时不能是空串。"""
    if not isinstance(value, str) or len(value) > ID_MAX_LENGTH:
        raise ValueError(f"invalid {field}: {value!r}")
    if not allow_empty and not value:
        raise ValueError(f"invalid {field}: {value!r}")


def _hash_key(value: str) -> str:
    return "h" + hashlib.sha256(value.encode("utf-8")).hexdigest()[:HASH_HEX_LENGTH]


def _stored_event_key(event_key: str, payload: Payload) -> str:
    """传入的 event_key，payload 带包裹、退款或退货 ID 时加竖线再加这个 ID；
    整串超过 128 个字符时换成 h 加整串 UTF-8 的 SHA-256 前 32 位。
    """
    stored = event_key
    for field in DOCUMENT_ID_FIELDS:
        document_id = getattr(payload, field, None)
        if document_id is not None:
            stored = f"{event_key}|{document_id}"
            break
    if len(stored) > ID_MAX_LENGTH:
        return _hash_key(stored)
    return stored


def _system_credential(connection: Connection, tenant_id: str, channel_id: str) -> str | None:
    """入口是这个租户 active 的 platform 入口、连接不是人工模式时，
    返回这个租户的 system 主体，否则 None。
    可写而租户没有 system 主体是开通的缺陷，抛 RuntimeError。
    """
    statement = (
        select(SalesChannel.kind, SalesChannel.status, PlatformConnection.mode)
        .select_from(SalesChannel)
        .outerjoin(
            PlatformConnection,
            and_(
                PlatformConnection.tenant_id == SalesChannel.tenant_id,
                PlatformConnection.channel_id == SalesChannel.channel_id,
            ),
        )
        .where(SalesChannel.tenant_id == tenant_id, SalesChannel.channel_id == channel_id)
    )
    channel = connection.execute(statement).first()
    if (
        channel is None
        or channel.kind != PLATFORM
        or channel.status != ACTIVE
        or channel.mode is None
        or channel.mode == MANUAL
    ):
        return None
    return _system_principal(connection, tenant_id)


def _system_principal(connection: Connection, tenant_id: str) -> str:
    """这个租户的 system 主体；没有是开通的缺陷，抛 RuntimeError。"""
    credential_id = connection.execute(
        select(Credential.credential_id)
        .where(Credential.tenant_id == tenant_id, Credential.kind == SYSTEM)
        .order_by(Credential.credential_id)
        .limit(1)
    ).scalar_one_or_none()
    if credential_id is None:
        raise RuntimeError(f"tenant {tenant_id} has no system principal")
    return credential_id


def record_auto_event(
    engine: Engine,
    tenant_id: str,
    channel_id: str,
    platform_order_id: str,
    platform_line_id: str,
    action: str,
    event_key: str,
    source: str,
    payload,
) -> bool:
    """把 webhook 或补拉的一个事件写进收件箱；写了（含重复送达、什么也不改）返回真。

    参数不合规（source 不是 webhook、pull，action 为 return_received，payload 不合格，
    created 带了平台行，订单号为空或超长）是调用方的缺陷，抛 ValueError、不写。
    入口不是这个租户 active 的 platform 入口、或它的连接为人工模式时不写，返回假
    （§5.10 引用格式第 1 条）。数据库错误照常抛出（webhook 据此回 5xx）。
    """
    if source not in AUTO_SOURCES:
        raise ValueError(f"not an automatic event source: {source!r}")
    if action == RETURN_RECEIVED:
        raise ValueError("return_received is only registered from the backoffice")
    parsed = parse_payload(action, payload)
    _check_platform_key(platform_order_id, "platform_order_id", allow_empty=False)
    # 含换行符的订单号取不了订单锁（order_lock_name 拒绝），写进来就永远处理不了。
    if "\n" in platform_order_id:
        raise ValueError(f"invalid platform_order_id: {platform_order_id!r}")
    _check_platform_key(platform_line_id, "platform_line_id", allow_empty=True)
    if action == CREATED and platform_line_id != "":
        raise ValueError("created is an order-level action; platform_line_id must be empty")
    if not isinstance(event_key, str) or not event_key:
        raise ValueError(f"invalid event_key: {event_key!r}")
    stored_key = _stored_event_key(event_key, parsed)

    with engine.connect() as connection:
        credential_id = _system_credential(connection, tenant_id, channel_id)
        # 结束读隐式开的事务：写入在自己的短事务里提交。
        connection.rollback()
        if credential_id is None:
            return False
        table = PlatformEvent.__table__
        statement = mysql_insert(table).values(
            event_row_id=new_id(EVENT_ID_PREFIX),
            tenant_id=tenant_id,
            channel_id=channel_id,
            platform_order_id=platform_order_id,
            platform_line_id=platform_line_id,
            action=action,
            event_key=stored_key,
            source=source,
            payload=payload,
            received_at=NOW,
            credential_id=credential_id,
        )
        # 重复送达撞上去重键时只把 event_row_id 设为自身，即什么也不改（§5.10 存放）。
        statement = statement.on_duplicate_key_update(event_row_id=table.c.event_row_id)
        with connection.begin():
            connection.execute(statement)
    return True


# --- 找有未处理事件的订单 ---


@dataclass(frozen=True)
class PendingOrder:
    tenant_id: str
    channel_id: str
    platform_order_id: str


def orders_with_pending_events(engine: Engine, limit: int) -> list[PendingOrder]:
    """有未处理事件的订单：按各订单最早未处理事件的 received_at 升序、
    再按三列升序取前 limit 个。

    一直处理不掉的订单会排在前面；作业怎样不被它们占满由作业定。
    """
    if type(limit) is not int or limit < 1:
        raise ValueError(f"limit must be a positive integer, got {limit!r}")
    key = (PlatformEvent.tenant_id, PlatformEvent.channel_id, PlatformEvent.platform_order_id)
    statement = (
        select(*key)
        .where(PlatformEvent.applied_at.is_(None))
        .group_by(*key)
        .order_by(func.min(PlatformEvent.received_at), *key)
        .limit(limit)
    )
    with engine.connect() as connection:
        return [PendingOrder(*row) for row in connection.execute(statement)]


# --- 处理一个订单 ---


@dataclass(frozen=True)
class RoundResult:
    """这一轮的结果：写了 applied_at 的事件个数，停在哪个事件（event_row_id）与原因。

    处理完时 stopped_at 与 reason 都为 None；锁忙时 stopped_at 为 None。
    """

    processed: int
    stopped_at: str | None = None
    reason: str | None = None


@dataclass(frozen=True)
class _Order:
    tenant_id: str
    channel_id: str
    platform_order_id: str


@dataclass(frozen=True)
class _Channel:
    pool_id: str
    platform: str | None
    platform_shop_id: str | None


@dataclass(frozen=True)
class _Event:
    event_row_id: str
    action: str
    payload: Payload
    received_at: datetime
    source: str
    credential_id: str  # 自动来源为 system 主体，manual 为登记它的管理员


@dataclass(frozen=True)
class _Prepared:
    """第 3 步的结果：created 各行解析出的 SKU（找不到为 None；
    别的动作为空）与涉及的 SKU；ready_to_ship 另有确认销售要的 CommitSkus。
    """

    skus: Mapping[str, str | None]
    sku_ids: tuple[str, ...]  # 升序
    commit_skus: CommitSkus | None = None


@dataclass
class _Allocation:
    """锁住的 channel_allocations 行，扣配额、取消时就地改。"""

    quota: int
    pending: int
    manual_confirmed_quota: int | None
    review_hold: bool


@dataclass(frozen=True)
class _Line:
    """锁住的平台订单行。"""

    platform_line_id: str
    sku_id: str | None
    quantity: int
    cancelled_qty: int
    quota_taken: int
    quota_returned: int
    line_ref: str | None


@dataclass(frozen=True)
class _RestoreRows:
    """取消加回要用的锁住的行（按 sku_id）。"""

    available: Mapping[str, int]  # 至少有 listed 里的 SKU
    safety_stock: Mapping[str, int]
    # (channel_id, sku_id) → 这个池全部 platform 入口的配额行
    allocations: Mapping[tuple[str, str], _Allocation]
    listed: frozenset[str]  # 这个入口上有 active 平台商品的 SKU


@dataclass(frozen=True)
class _Receiving:
    """恢复条件第 1 项要用的：这个入口的连接与人工核对。"""

    mode: str
    status: str
    manual_overdue: bool


@dataclass(frozen=True)
class _Missing:
    """第 4 步越过了阶段，缺 action 这个前序动作（已回滚）。"""

    action: str


# 第 4 步的结果（不向外）；另有 _Missing 与这一轮停下的原因。
_DONE = "done"  # 写了 applied_at
_ALREADY_APPLIED = "already_applied"  # 收件箱行已处理过，提交了空事务
_RESOLVE_AGAIN = "resolve_again"  # 重新解析的 SKU 与第 3 步不同
_REDO = "redo"  # 命令抛了 RedoCommand，整笔事务已回滚


def _check_ttl(reservation_ttl_seconds) -> None:
    if type(reservation_ttl_seconds) is not int or reservation_ttl_seconds < 1:
        raise ValueError(
            f"reservation_ttl_seconds must be a positive integer, got {reservation_ttl_seconds!r}"
        )


def process_order(
    engine: Engine,
    tenant_id: str,
    channel_id: str,
    platform_order_id: str,
    *,
    reservation_ttl_seconds: int,
) -> RoundResult:
    """处理一个订单这一轮的事件（§5.10 处理顺序）；异常不向外抛。

    预留有效期由调用方传入（以后作业从 Settings 取），执行器不读配置。
    """
    _check_ttl(reservation_ttl_seconds)
    order = _Order(tenant_id, channel_id, platform_order_id)
    name = order_lock_name(engine.url.database or "", tenant_id, channel_id, platform_order_id)
    try:
        connection = engine.connect()
    except SQLAlchemyError:
        _log.warning("connecting for a platform order failed", exc_info=True)
        return RoundResult(0, None, LOCK_BUSY)
    try:
        if not _acquire(connection, name):
            return RoundResult(0, None, LOCK_BUSY)
        return _run_round(connection, order, reservation_ttl_seconds)
    finally:
        _finish(connection)


def _acquire(connection: Connection, name: str) -> bool:
    """GET_LOCK(订单锁名, 等待秒数)：1 取到；0（超时）、NULL 或出错
    都算取不到，什么也不写。
    """
    try:
        acquired = connection.execute(
            text("SELECT GET_LOCK(:name, :timeout)"),
            {"name": name, "timeout": ORDER_LOCK_WAIT_SECONDS},
        ).scalar()
        # 结束这条语句隐式开的事务：之后的读在取到锁之后才建立快照。
        connection.rollback()
    except SQLAlchemyError:
        _log.warning("GET_LOCK on a platform order failed", exc_info=True)
        return False
    return acquired == 1


def _finish(connection: Connection) -> None:
    """设回默认隔离级别、释放命名锁，再放回连接池；连接已作废或出错时作废它、不放回。"""
    if not connection.invalidated:
        try:
            connection.rollback()
            connection.execute(text(_DEFAULT_ISOLATION))
            connection.execute(text("SELECT RELEASE_ALL_LOCKS()"))
            connection.rollback()
        except SQLAlchemyError:
            _log.warning(
                "releasing a platform order failed, discarding the connection", exc_info=True
            )
            try:
                connection.invalidate()
            except SQLAlchemyError:
                _log.warning("invalidating a connection failed", exc_info=True)
    try:
        connection.close()
    except SQLAlchemyError:
        _log.warning("closing a platform order connection failed", exc_info=True)


def _log_failure(order: _Order, event_row_id: str | None, error: BaseException) -> None:
    """一行进程日志：订单、事件、异常类型与 MySQL 错误码，不含 payload 与语句参数。"""
    code = getattr(getattr(error, "orig", None), "args", ())[:1]
    _log.warning(
        "platform event processing failed (tenant_id=%s, channel_id=%s, platform_order_id=%s,"
        " event_row_id=%s): %s%s",
        order.tenant_id,
        order.channel_id,
        order.platform_order_id,
        event_row_id,
        type(error).__name__,
        f" {code[0]}" if code else "",
    )


def _rollback_quietly(connection: Connection) -> None:
    if connection.invalidated:
        return
    try:
        connection.rollback()
    except SQLAlchemyError:
        _log.warning("rolling back failed", exc_info=True)


def _run_round(connection: Connection, order: _Order, ttl_seconds: int) -> RoundResult:
    try:
        channel = _read_channel(connection, order)
        events = _pending_events(connection, order)
        connection.rollback()
    except Exception as error:
        _rollback_quietly(connection)
        _log_failure(order, None, error)
        return RoundResult(0, None, FAILED)

    processed = 0
    queue = list(events)
    promoted: set[str] = set()
    while queue:
        event = queue[0]
        if event.action == RETURN_RECEIVED:
            shipped = [
                other
                for other in queue[1:]
                if other.action == SHIPPED and other.event_row_id not in promoted
            ]
            if shipped:
                # 退货要先记发货：这一轮还没处理的 shipped 依次排到它前面。
                for other in shipped:
                    promoted.add(other.event_row_id)
                    queue.remove(other)
                queue[0:0] = shipped
                continue
        outcome = _process_event(connection, order, channel, event, ttl_seconds)
        if isinstance(outcome, _Missing):
            prior = next(
                (
                    other
                    for other in queue[1:]
                    if other.action == outcome.action and other.event_row_id not in promoted
                ),
                None,
            )
            if prior is not None:
                # 先处理缺的那个动作（不看平台时间），再回到这个事件。
                promoted.add(prior.event_row_id)
                queue.remove(prior)
                queue.insert(0, prior)
                continue
            reason = _request_pull(connection, order, event, outcome.action)
            return RoundResult(processed, event.event_row_id, reason)
        if outcome == _DONE:
            processed += 1
        elif outcome != _ALREADY_APPLIED:
            return RoundResult(processed, event.event_row_id, outcome)
        queue.pop(0)
    try:
        _clear_pull(connection, order)
    except Exception as error:
        _rollback_quietly(connection)
        _log_failure(order, None, error)
        return RoundResult(processed, None, FAILED)
    return RoundResult(processed)


def _request_pull(connection: Connection, order: _Order, event: _Event, missing: str) -> str:
    """缺的前序动作不在收件箱里：短事务把 next_pull_at 设为数据库当前时间
    （已非空就不动，pull_attempts 不动）；平台订单还不存在（缺 created）时什么也不写。
    返回 MISSING_PRIOR，出错为 FAILED。
    """
    if missing == CREATED:
        return MISSING_PRIOR
    try:
        with connection.begin():
            connection.execute(
                update(PlatformOrder)
                .where(*_order_where(order), PlatformOrder.next_pull_at.is_(None))
                .values(next_pull_at=NOW, updated_at=NOW)
            )
    except Exception as error:
        _rollback_quietly(connection)
        _log_failure(order, event.event_row_id, error)
        return FAILED
    return MISSING_PRIOR


def _clear_pull(connection: Connection, order: _Order) -> None:
    """这个订单没有未处理的事件了，而 next_pull_at 非空或 pull_attempts 大于 0：
    短事务清为空与 0（缺的动作补齐、全部处理完）。
    """
    unprocessed = (
        select(PlatformEvent.event_row_id)
        .where(
            PlatformEvent.tenant_id == order.tenant_id,
            PlatformEvent.channel_id == order.channel_id,
            PlatformEvent.platform_order_id == order.platform_order_id,
            PlatformEvent.applied_at.is_(None),
        )
        .exists()
    )
    with connection.begin():
        connection.execute(
            update(PlatformOrder)
            .where(
                *_order_where(order),
                or_(PlatformOrder.next_pull_at.is_not(None), PlatformOrder.pull_attempts > 0),
                ~unprocessed,
            )
            .values(next_pull_at=None, pull_attempts=0, updated_at=NOW)
        )


def _order_where(order: _Order) -> tuple:
    return (
        PlatformOrder.tenant_id == order.tenant_id,
        PlatformOrder.channel_id == order.channel_id,
        PlatformOrder.platform_order_id == order.platform_order_id,
    )


def _read_channel(connection: Connection, order: _Order) -> _Channel:
    """订单的入口；收件箱行的外键保证它在这个租户里，读不到是程序错误。"""
    columns = (SalesChannel.pool_id, SalesChannel.platform, SalesChannel.platform_shop_id)
    statement = select(*columns).where(
        SalesChannel.tenant_id == order.tenant_id,
        SalesChannel.channel_id == order.channel_id,
    )
    row = connection.execute(statement).first()
    if row is None:
        raise RuntimeError(f"channel {order.channel_id} is not in the tenant")
    return _Channel(row.pool_id, row.platform, row.platform_shop_id)


def _pending_events(connection: Connection, order: _Order) -> list[_Event]:
    """第 2 步：这个订单全部未处理的事件，按 sort_key 排好。"""
    statement = select(
        PlatformEvent.event_row_id,
        PlatformEvent.action,
        PlatformEvent.payload,
        PlatformEvent.received_at,
        PlatformEvent.source,
        PlatformEvent.credential_id,
    ).where(
        PlatformEvent.tenant_id == order.tenant_id,
        PlatformEvent.channel_id == order.channel_id,
        PlatformEvent.platform_order_id == order.platform_order_id,
        PlatformEvent.applied_at.is_(None),
    )
    events = [
        _Event(
            event_row_id=row.event_row_id,
            action=row.action,
            payload=parse_payload(row.action, row.payload),
            received_at=row.received_at,
            source=row.source,
            credential_id=row.credential_id,
        )
        for row in connection.execute(statement)
    ]
    return sorted(
        events,
        key=lambda event: sort_key(
            event.payload.platform_time, event.action, event.received_at, event.event_row_id
        ),
    )


def _process_event(
    connection: Connection, order: _Order, channel: _Channel, event: _Event, ttl_seconds: int
) -> str | _Missing:
    """第 3–8 步；返回 _DONE、_ALREADY_APPLIED、_Missing 或这一轮停下的原因。

    重新解析的 SKU 不同与命令要求重做各最多从第 3 步重做一次；
    提交了才写命令登记的安全事件。
    """
    resolved = redone = 0
    while True:
        events: list[SecurityEventRecord] = []
        try:
            prepared = _prepare(connection, order, channel, event)
            hook = _between_prepare_and_lock
            if hook is not None:
                hook(connection)
                # 结束钩子读库时隐式开的事务：第 4 步的事务在这之后才开。
                connection.rollback()
            outcome = _locked(connection, order, channel, event, prepared, ttl_seconds, events)
        except Exception as error:
            _rollback_quietly(connection)
            _log_failure(order, event.event_row_id, error)
            return FAILED
        if outcome == _RESOLVE_AGAIN:
            resolved += 1
            if resolved >= RESOLVE_ATTEMPTS:
                return LISTING_CHANGED
            continue
        if outcome == _REDO:
            redone += 1
            if redone >= REDO_ATTEMPTS:
                return REDO_AGAIN
            continue
        if outcome == _DONE:
            _write_security_events(connection, events)
        return outcome


def _write_security_events(connection: Connection, events: Iterable[SecurityEventRecord]) -> None:
    """事务提交之后在同一连接上写（§7.2，同 HTTP 执行器）；写入失败只记进程日志。"""
    for event in events:
        record_security_event(event, engine=connection.engine, connection=connection)


# --- 第 3 步：开事务之前 ---


def _resolve_listings(
    connection: Connection, order: _Order, lines: Iterable[CreatedLine], *, share: bool
) -> dict[str, str | None]:
    """按当前 active 的平台商品解析各行的 SKU：platform_line_id → sku_id，找不到为 None。

    share 为真时 FOR SHARE 读（第 4 步）；按 (平台商品 ID, 规格 ID) 升序逐个读。
    """
    lines = list(lines)
    keys = sorted({(line.platform_item_id, line.platform_model_id) for line in lines})
    found: dict[tuple[str, str], str | None] = {}
    for item_id, model_id in keys:
        statement = select(SkuListing.sku_id, SkuListing.status).where(
            SkuListing.tenant_id == order.tenant_id,
            SkuListing.channel_id == order.channel_id,
            SkuListing.platform_item_id == item_id,
            SkuListing.platform_model_id == model_id,
        )
        if share:
            statement = statement.with_for_update(read=True)
        row = connection.execute(statement).first()
        # 平台规格在这个入口上唯一（uq_sku_listings_platform_ids）；
        # inactive 的行算找不到。
        active = row is not None and row.status == ACTIVE
        found[(item_id, model_id)] = row.sku_id if active else None
    return {
        line.platform_line_id: found[(line.platform_item_id, line.platform_model_id)]
        for line in lines
    }


def _settled_skus(connection: Connection, order: _Order) -> list[str]:
    """已有平台订单行上已定下的 SKU（升序）。

    取这个订单的全部订单行，不按事件挑（多建配额行无害）。
    """
    statement = (
        select(PlatformOrderLine.sku_id)
        .join(
            PlatformOrder,
            and_(
                PlatformOrder.tenant_id == PlatformOrderLine.tenant_id,
                PlatformOrder.platform_order_row_id == PlatformOrderLine.platform_order_row_id,
            ),
        )
        .where(
            PlatformOrder.tenant_id == order.tenant_id,
            PlatformOrder.channel_id == order.channel_id,
            PlatformOrder.platform_order_id == order.platform_order_id,
            PlatformOrderLine.sku_id.is_not(None),
        )
        .distinct()
    )
    return sorted(connection.execute(statement).scalars())


def _platform_channels(connection: Connection, tenant_id: str, pool_id: str) -> list[str]:
    """这个池全部 platform 入口（不论状态），按 channel_id 升序。"""
    statement = (
        select(SalesChannel.channel_id)
        .where(
            SalesChannel.tenant_id == tenant_id,
            SalesChannel.pool_id == pool_id,
            SalesChannel.kind == PLATFORM,
        )
        .order_by(SalesChannel.channel_id)
    )
    return list(connection.execute(statement).scalars())


def _balance_upsert(tenant_id: str, pool_id: str, sku_id: str) -> Executable:
    """同 app/services/idempotency.py 的余额行预建：只给四列，已有的行不改。"""
    table = StockBalance.__table__
    statement = mysql_insert(table).values(
        balance_id=new_id("bal"), tenant_id=tenant_id, pool_id=pool_id, sku_id=sku_id
    )
    return statement.on_duplicate_key_update(balance_id=table.c.balance_id)


def _pool_allocation_upsert(tenant_id: str, pool_id: str, sku_id: str) -> Executable:
    table = PoolAllocation.__table__
    statement = mysql_insert(table).values(tenant_id=tenant_id, pool_id=pool_id, sku_id=sku_id)
    return statement.on_duplicate_key_update(sku_id=table.c.sku_id)


def _channel_allocation_upsert(
    tenant_id: str, channel_id: str, pool_id: str, sku_id: str
) -> Executable:
    table = ChannelAllocation.__table__
    statement = mysql_insert(table).values(
        tenant_id=tenant_id, channel_id=channel_id, pool_id=pool_id, sku_id=sku_id
    )
    return statement.on_duplicate_key_update(sku_id=table.c.sku_id)


def _upsert(connection: Connection, statement: Executable) -> None:
    """外键失败（1452）只回滚这一条语句、跳过；别的错误照抛。"""
    try:
        connection.execute(statement)
    except IntegrityError as exc:
        if getattr(exc.orig, "args", ())[:1] != (_NO_REFERENCED_ROW,):
            raise


def _prepare(connection: Connection, order: _Order, channel: _Channel, event: _Event) -> _Prepared:
    """第 3 步：解析 SKU，预建余额行与两级配额行，设 READ COMMITTED，关已到期的预留。

    返回时连接上没有打开的事务。
    """
    if event.action == CREATED:
        payload: CreatedPayload = event.payload
        skus = _resolve_listings(connection, order, payload.lines, share=False)
        sku_ids = sorted({sku_id for sku_id in skus.values() if sku_id is not None})
    else:
        skus = {}
        sku_ids = _settled_skus(connection, order)
    return _prebuild(connection, order, channel, skus, sku_ids, ready=event.action == READY_TO_SHIP)


def _prebuild(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    skus: Mapping[str, str | None],
    sku_ids: list[str],
    *,
    ready: bool,
) -> _Prepared:
    """第 3 步解析之后的部分：预建、设 READ COMMITTED、关已到期的预留；ready 为真时
    另照确认销售算合并去向。返回时连接上没有打开的事务。
    """
    commit_skus = None
    balance_ids = sku_ids
    if ready:
        # 确认销售要的 prepared：这些 SKU 及其合并去向（同 HTTP 接口，§5.7）。
        commit_skus = CommitSkus(order.tenant_id, channel.pool_id, sku_ids)
        balance_ids = sorted({sku_id for _pool_id, sku_id in commit_skus.balance_rows(connection)})
    channel_ids = _platform_channels(connection, order.tenant_id, channel.pool_id)
    # 结束读隐式开的事务：预建在自己的短事务里提交。
    connection.rollback()
    if balance_ids:
        tenant_id, pool_id = order.tenant_id, channel.pool_id
        with connection.begin():
            for sku_id in balance_ids:
                _upsert(connection, _balance_upsert(tenant_id, pool_id, sku_id))
            for sku_id in sku_ids:
                _upsert(connection, _pool_allocation_upsert(tenant_id, pool_id, sku_id))
            for sku_id in sku_ids:
                for channel_id in channel_ids:
                    statement = _channel_allocation_upsert(tenant_id, channel_id, pool_id, sku_id)
                    _upsert(connection, statement)
    connection.execute(text(_READ_COMMITTED))
    connection.rollback()
    if balance_ids:
        close_due_before_reserving(connection, order.tenant_id, channel.pool_id, balance_ids)
        connection.rollback()
    return _Prepared(skus, tuple(sku_ids), commit_skus)


# --- 第 4、7 步：事务里 ---


def _locked(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    event: _Event,
    prepared: _Prepared,
    ttl_seconds: int,
    events: list[SecurityEventRecord],
) -> str | _Missing:
    """开事务加锁、判定、改量并写收件箱行；返回 _DONE、_ALREADY_APPLIED、_RESOLVE_AGAIN、
    _REDO、_Missing 或 BLOCKED。只有 _DONE 与 _ALREADY_APPLIED 提交，其余回滚；
    异常时回滚再抛出。命令登记的安全事件放进 events，由调用方在提交之后写。
    """
    transaction = connection.begin()
    try:
        outcome = _decide(connection, order, channel, event, prepared, ttl_seconds, events)
        if outcome in (_DONE, _ALREADY_APPLIED):
            transaction.commit()
        else:
            transaction.rollback()
        return outcome
    except RedoCommand:
        # 回滚整笔事务（含被拒仍保留的写入），这次登记的事件不写；由调用方从第 3 步重做。
        _rollback_transaction(transaction)
        events.clear()
        return _REDO
    except BaseException:
        _rollback_transaction(transaction)
        raise


def _rollback_transaction(transaction: Transaction) -> None:
    if not transaction.is_active:
        return
    try:
        transaction.rollback()
    except SQLAlchemyError:
        _log.warning("rolling back failed", exc_info=True)


def _decide(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    event: _Event,
    prepared: _Prepared,
    ttl_seconds: int,
    events: list[SecurityEventRecord],
    *,
    actor: Actor | None = None,
    no_platform_id: bool = False,
) -> str | _Missing:
    """第 4–7 步的判定与改量。actor 为执行命令的操作者（process_order 为空）；
    no_platform_id 只由后台登记传入（自动路径与 process_order 不传）。
    """
    applied_at = connection.execute(
        select(PlatformEvent.applied_at)
        .where(
            PlatformEvent.tenant_id == order.tenant_id,
            PlatformEvent.event_row_id == event.event_row_id,
        )
        .with_for_update()
    ).scalar_one()
    if applied_at is not None:
        # 处理过了（去重）：提交空事务。
        return _ALREADY_APPLIED

    platform_order = connection.execute(
        select(
            PlatformOrder.platform_order_row_id,
            PlatformOrder.order_ref,
            PlatformOrder.stage,
            PlatformOrder.ready_at,
            PlatformOrder.attention,
        )
        .where(*_order_where(order))
        .with_for_update()
    ).first()
    stage = None if platform_order is None else platform_order.stage
    ready_at_set = platform_order is not None and platform_order.ready_at is not None

    allocations: dict[str, _Allocation] = {}
    if event.action == CREATED and platform_order is None:
        allocations = _lock_allocations(connection, order, prepared.sku_ids)
        skus = _resolve_listings(connection, order, event.payload.lines, share=True)
        if skus != prepared.skus:
            return _RESOLVE_AGAIN

    classification = classify(stage, event.action, ready_at_set)
    if classification.outcome is Outcome.IGNORED:
        _mark_applied(connection, order, event, IGNORED, None)
        return _DONE
    if classification.outcome is Outcome.MISSING_PRIOR:
        return _Missing(classification.missing)
    if classification.outcome is Outcome.BLOCKED:
        return BLOCKED
    if classification.outcome is Outcome.ATTENTION:
        # 与阶段矛盾：阶段不变。
        current = platform_order.attention
        _write_attention(connection, order, current, STAGE_CONFLICT, STATE_CONFLICT, holds=False)
        _mark_applied(connection, order, event, ATTENTION, STATE_CONFLICT)
        return _DONE
    if event.action == CREATED:
        result, result_code = _apply_created(
            connection, order, channel, event.payload, prepared.skus, allocations
        )
        _mark_applied(connection, order, event, result, result_code)
        return _DONE
    if event.action == CANCELLED and stage in (UNPAID, HELD):
        result, result_code = _apply_cancelled(
            connection, order, channel, event.payload, platform_order
        )
        _mark_applied(connection, order, event, result, result_code)
        return _DONE
    if event.action == READY_TO_SHIP:
        result, result_code = _apply_ready(
            connection, order, channel, event, platform_order, prepared, ttl_seconds, actor, events
        )
        _mark_applied(connection, order, event, result, result_code)
        return _DONE
    if stage == COMMITTED and event.action in (SHIPPED, CANCELLED, RETURN_RECEIVED):
        if event.source in AUTO_SOURCES and _repeats_corrected(connection, order, event):
            # 被改正过的同一份数据从另一个来源再到（§5.10“改正事件”）：不调 Core。
            _mark_applied(connection, order, event, IGNORED, None)
            return _DONE
        # process_order 处理 manual 行时操作者为空（后台登记时由后台传入管理员）。
        result, result_code = _apply_after_commit(
            connection,
            order,
            channel,
            event,
            platform_order,
            ttl_seconds,
            actor,
            events,
            no_platform_id=no_platform_id,
        )
        _mark_applied(connection, order, event, result, result_code)
        return _DONE
    raise RuntimeError(f"{event.action} on a {stage} order was classified as apply")


def _repeats_corrected(connection: Connection, order: _Order, event: _Event) -> bool:
    """这一行存的 payload 是不是这个订单同一动作、已被改正的某个事件的同一份数据（在订单锁与
    已开的事务里读；那条改正事件自己的结果不论）。
    """
    stored = connection.execute(
        select(PlatformEvent.payload).where(*_event_row_where(order, event))
    ).scalar_one()
    correction = aliased(PlatformEvent)
    corrected = (
        select(correction.event_row_id)
        .where(
            correction.tenant_id == PlatformEvent.tenant_id,
            correction.corrects_event_row_id == PlatformEvent.event_row_id,
        )
        .exists()
    )
    payloads = connection.execute(
        select(PlatformEvent.payload).where(
            *_order_events_where(order), PlatformEvent.action == event.action, corrected
        )
    ).scalars()
    return repeats_corrected(event.action, stored, list(payloads))


def _hold(connection: Connection, order: _Order, reason: str, code: str | None) -> None:
    """订单设为（或保持）held：让订单进 held 的原因总是覆盖 attention 与 attention_code。"""
    connection.execute(
        update(PlatformOrder)
        .where(*_order_where(order))
        .values(stage=HELD, attention=reason, attention_code=code, updated_at=NOW)
    )


def _write_attention(
    connection: Connection,
    order: _Order,
    current: str | None,
    reason: str,
    code: str | None,
    *,
    holds: bool,
) -> None:
    """写订单的 attention 与 attention_code。

    holds 为真（让订单进 held 的原因：后台要照它重试）时总是覆盖；
    否则订单已有 attention 时不覆盖，原因只留在这个事件的 result_code 里。
    """
    if not holds and current is not None:
        return
    connection.execute(
        update(PlatformOrder)
        .where(*_order_where(order))
        .values(attention=reason, attention_code=code, updated_at=NOW)
    )


def _lock_channel_allocations(
    connection: Connection, tenant_id: str, channel_ids: Iterable[str], sku_ids: Iterable[str]
) -> dict[tuple[str, str], _Allocation]:
    """按 sku_id、再按 channel_id 升序 FOR UPDATE 锁 channel_allocations 行，
    返回 (channel_id, sku_id) → 行。

    行在第 3 步预建过；读不到是程序错误。
    """
    allocations: dict[tuple[str, str], _Allocation] = {}
    channel_ids = sorted(set(channel_ids))
    for sku_id in sorted(set(sku_ids)):
        for channel_id in channel_ids:
            row = connection.execute(
                select(
                    ChannelAllocation.quota,
                    ChannelAllocation.pending,
                    ChannelAllocation.manual_confirmed_quota,
                    ChannelAllocation.review_hold,
                )
                .where(
                    ChannelAllocation.tenant_id == tenant_id,
                    ChannelAllocation.channel_id == channel_id,
                    ChannelAllocation.sku_id == sku_id,
                )
                .with_for_update()
            ).first()
            if row is None:
                raise RuntimeError(
                    f"channel allocation for channel {channel_id} and sku {sku_id}"
                    " was not pre-created"
                )
            allocations[(channel_id, sku_id)] = _Allocation(
                row.quota, row.pending, row.manual_confirmed_quota, bool(row.review_hold)
            )
    return allocations


def _lock_allocations(
    connection: Connection, order: _Order, sku_ids: Iterable[str]
) -> dict[str, _Allocation]:
    """按 sku_id 升序 FOR UPDATE 锁这个入口在这些 SKU 上的 channel_allocations 行。"""
    locked = _lock_channel_allocations(connection, order.tenant_id, (order.channel_id,), sku_ids)
    return {sku_id: allocation for (_channel_id, sku_id), allocation in locked.items()}


def _insert_order(
    connection: Connection,
    order: _Order,
    platform_order_row_id: str,
    ref: str,
    stage: str,
    attention: str | None,
) -> None:
    """写平台订单一行；其余列取数据库默认值。"""
    connection.execute(
        insert(PlatformOrder).values(
            platform_order_row_id=platform_order_row_id,
            tenant_id=order.tenant_id,
            channel_id=order.channel_id,
            platform_order_id=order.platform_order_id,
            order_ref=ref,
            stage=stage,
            attention=attention,
            attention_code=None,
        )
    )


def _apply_created(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    payload: CreatedPayload,
    skus: Mapping[str, str | None],
    allocations: dict[str, _Allocation],
) -> tuple[str, str | None]:
    """建平台订单与各行，按 §3.1 扣配额、加 pending；
    返回收件箱行的 result 与 result_code。
    """
    unmapped = any(skus[line.platform_line_id] is None for line in payload.lines)
    platform_order_row_id = new_id(ORDER_ID_PREFIX)
    _insert_order(
        connection,
        order,
        platform_order_row_id,
        order_ref(channel.platform, channel.platform_shop_id, order.platform_order_id),
        HELD if unmapped else UNPAID,
        UNMAPPED if unmapped else None,
    )

    rows = []
    changed: set[str] = set()
    for line in sorted(payload.lines, key=lambda line: line.platform_line_id):
        sku_id = skus[line.platform_line_id]
        taken = 0
        if sku_id is not None:
            allocation = allocations[sku_id]
            taken, allocation.quota = take_quota(line.quantity, allocation.quota)
            allocation.pending += line.quantity
            # 0.24：卖家后台的显示量随平台卖出自己减，最多减到 0（§3.2）。
            if allocation.manual_confirmed_quota is not None:
                allocation.manual_confirmed_quota -= min(
                    line.quantity, allocation.manual_confirmed_quota
                )
            changed.add(sku_id)
        rows.append(
            {
                "tenant_id": order.tenant_id,
                "platform_order_row_id": platform_order_row_id,
                "platform_line_id": line.platform_line_id,
                "platform_item_id": line.platform_item_id,
                "platform_model_id": line.platform_model_id,
                "sku_id": sku_id,
                "quantity": line.quantity,
                "quota_taken": taken,
            }
        )
    connection.execute(insert(PlatformOrderLine), rows)

    for sku_id in sorted(changed):
        allocation = allocations[sku_id]
        connection.execute(
            update(ChannelAllocation)
            .where(
                ChannelAllocation.tenant_id == order.tenant_id,
                ChannelAllocation.channel_id == order.channel_id,
                ChannelAllocation.sku_id == sku_id,
            )
            .values(
                quota=allocation.quota,
                pending=allocation.pending,
                manual_confirmed_quota=allocation.manual_confirmed_quota,
                updated_at=NOW,
            )
        )
    if unmapped:
        return HELD, UNMAPPED
    return APPLIED, None


def _lock_order_lines(
    connection: Connection, tenant_id: str, platform_order_row_id: str
) -> dict[str, _Line]:
    """FOR UPDATE 锁这个平台订单的全部订单行，按 platform_line_id 升序。"""
    statement = (
        select(
            PlatformOrderLine.platform_line_id,
            PlatformOrderLine.sku_id,
            PlatformOrderLine.quantity,
            PlatformOrderLine.cancelled_qty,
            PlatformOrderLine.quota_taken,
            PlatformOrderLine.quota_returned,
            PlatformOrderLine.line_ref,
        )
        .where(
            PlatformOrderLine.tenant_id == tenant_id,
            PlatformOrderLine.platform_order_row_id == platform_order_row_id,
        )
        .order_by(PlatformOrderLine.platform_line_id)
        .with_for_update()
    )
    return {row.platform_line_id: _Line(*row) for row in connection.execute(statement)}


def _cancel_problem(payload: CancelledPayload, lines: Mapping[str, _Line]) -> str | None:
    """行级取消里有这个订单没有的行（unknown_line，优先）或累计取消超过下单件数
    （cancel_exceeds_remaining）时返回原因，否则 None。
    """
    if payload.lines is None:
        return None
    if any(line.platform_line_id not in lines for line in payload.lines):
        return UNKNOWN_LINE
    if any(line.cancelled_total > lines[line.platform_line_id].quantity for line in payload.lines):
        return CANCEL_EXCEEDS_REMAINING
    return None


def _new_cancellations(payload: CancelledPayload, lines: Mapping[str, _Line]) -> dict[str, int]:
    """各行这次新取消的件数（大于 0 的才列），按 platform_line_id 升序。

    不带 lines 时取消各行全部剩余件数；带 lines 时为 cancelled_total − cancelled_qty。
    """
    wanted: dict[str, int] = {}
    if payload.lines is None:
        wanted = {line_id: line.quantity - line.cancelled_qty for line_id, line in lines.items()}
    else:
        for line in payload.lines:
            already = lines[line.platform_line_id].cancelled_qty
            wanted[line.platform_line_id] = line.cancelled_total - already
    return {line_id: wanted[line_id] for line_id in sorted(wanted) if wanted[line_id] > 0}


def _apply_cancelled(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    payload: CancelledPayload,
    platform_order,
) -> tuple[str, str | None]:
    """扣数之前的取消（§3.1，订单 unpaid 或 held）；返回收件箱行的 result 与 result_code。"""
    lines = _lock_order_lines(connection, order.tenant_id, platform_order.platform_order_row_id)
    problem = _cancel_problem(payload, lines)
    if problem is not None:
        _write_attention(connection, order, platform_order.attention, problem, None, holds=False)
        return ATTENTION, problem
    cancelled = _new_cancellations(payload, lines)
    if not cancelled:
        # 同一次取消从另一个来源又到一次。
        return IGNORED, None

    sku_ids = sorted({lines[line_id].sku_id for line_id in cancelled} - {None})
    restore: _RestoreRows | None = None
    allocations: dict[str, _Allocation] = {}
    if sku_ids and platform_order.stage == UNPAID:
        restore = _lock_restore_rows(connection, order, channel, sku_ids)
        allocations = {
            sku_id: restore.allocations[(order.channel_id, sku_id)] for sku_id in sku_ids
        }
    elif sku_ids:
        # 待处理中的订单（Core 从未扣数）被取消一件也不加回，不用锁判恢复条件的行。
        allocations = _lock_allocations(connection, order, sku_ids)
    for line_id, quantity in cancelled.items():
        sku_id = lines[line_id].sku_id
        if sku_id is not None:
            allocations[sku_id].pending -= quantity
    returned: dict[str, int] = {}
    if restore is not None:
        returned = _quota_returns(connection, order, lines, cancelled, restore)

    for line_id, quantity in cancelled.items():
        line = lines[line_id]
        connection.execute(
            update(PlatformOrderLine)
            .where(
                PlatformOrderLine.tenant_id == order.tenant_id,
                PlatformOrderLine.platform_order_row_id == platform_order.platform_order_row_id,
                PlatformOrderLine.platform_line_id == line_id,
            )
            .values(
                cancelled_qty=line.cancelled_qty + quantity,
                quota_returned=line.quota_returned + returned.get(line_id, 0),
            )
        )
    for sku_id in sku_ids:
        allocation = allocations[sku_id]
        connection.execute(
            update(ChannelAllocation)
            .where(
                ChannelAllocation.tenant_id == order.tenant_id,
                ChannelAllocation.channel_id == order.channel_id,
                ChannelAllocation.sku_id == sku_id,
            )
            .values(quota=allocation.quota, pending=allocation.pending, updated_at=NOW)
        )
    remaining = sum(
        line.quantity - line.cancelled_qty - cancelled.get(line_id, 0)
        for line_id, line in lines.items()
    )
    if remaining == 0:
        # attention 不清：后台照它看得出这单曾卡在哪里。
        statement = update(PlatformOrder).where(*_order_where(order))
        connection.execute(statement.values(stage=CANCELLED, updated_at=NOW))
    return APPLIED, None


def _lock_restore_rows(
    connection: Connection, order: _Order, channel: _Channel, sku_ids: list[str]
) -> _RestoreRows:
    """取消加回的锁序（§3.1、§5.10 第 4 步）：池行 FOR SHARE → 余额行 FOR UPDATE
    → pool_allocations 行 FOR UPDATE → 这个池全部 platform 入口的 channel_allocations 行
    FOR UPDATE → 这个入口在这些 SKU 上的平台商品 FOR SHARE；SKU 都按升序。
    """
    _lock_pool(connection, order, channel)
    balances = lock_balance_rows(connection, order.tenant_id, channel.pool_id, sku_ids)
    safety_stock = _lock_pool_allocations(connection, order, channel, sku_ids)
    channel_ids = _platform_channels(connection, order.tenant_id, channel.pool_id)
    allocations = _lock_channel_allocations(connection, order.tenant_id, channel_ids, sku_ids)
    return _RestoreRows(
        available={sku_id: balances[sku_id].quantities.available for sku_id in sku_ids},
        safety_stock=safety_stock,
        allocations=allocations,
        listed=_lock_listings(connection, order, sku_ids),
    )


def _lock_restore_rows_after_commands(
    connection: Connection, order: _Order, channel: _Channel, sku_ids: list[str]
) -> _RestoreRows:
    """已确认之后取消加回的锁序，在命令体之后：pool_allocations 行 FOR UPDATE → 这个池全部
    platform 入口的 channel_allocations 行 FOR UPDATE → 这个入口在这些 SKU 上的平台商品
    FOR SHARE；SKU 都按升序。

    池行与余额行跳过：命令体已锁过余额行。available 只读有生效平台商品的 SKU 的余额行
    （它们没被合并，正是命令体锁过的订单行 SKU，读的是已持有的行）；平台行的 SKU 已被合并时
    它没有生效平台商品，恢复条件判不过，不读它的余额行。
    """
    safety_stock = _lock_pool_allocations(connection, order, channel, sku_ids)
    channel_ids = _platform_channels(connection, order.tenant_id, channel.pool_id)
    allocations = _lock_channel_allocations(connection, order.tenant_id, channel_ids, sku_ids)
    listed = _lock_listings(connection, order, sku_ids)
    balances = lock_balance_rows(connection, order.tenant_id, channel.pool_id, sorted(listed))
    return _RestoreRows(
        available={sku_id: balance.quantities.available for sku_id, balance in balances.items()},
        safety_stock=safety_stock,
        allocations=allocations,
        listed=listed,
    )


def _lock_pool_allocations(
    connection: Connection, order: _Order, channel: _Channel, sku_ids: list[str]
) -> dict[str, int]:
    """按 sku_id 升序 FOR UPDATE 锁 pool_allocations 行，返回各 SKU 的安全库存。"""
    safety_stock: dict[str, int] = {}
    for sku_id in sorted(set(sku_ids)):
        value = connection.execute(
            select(PoolAllocation.safety_stock)
            .where(
                PoolAllocation.tenant_id == order.tenant_id,
                PoolAllocation.pool_id == channel.pool_id,
                PoolAllocation.sku_id == sku_id,
            )
            .with_for_update()
        ).scalar_one_or_none()
        if value is None:
            raise RuntimeError(f"pool allocation for sku {sku_id} was not pre-created")
        safety_stock[sku_id] = value
    return safety_stock


def _lock_pool(connection: Connection, order: _Order, channel: _Channel) -> None:
    """池行 FOR SHARE；池由入口的外键保证在这个租户里，读不到是程序错误。"""
    pool = connection.execute(
        select(StockPool.pool_id)
        .where(StockPool.tenant_id == order.tenant_id, StockPool.pool_id == channel.pool_id)
        .with_for_update(read=True)
    ).scalar_one_or_none()
    if pool is None:
        raise RuntimeError(f"pool {channel.pool_id} is not in the tenant")


def _lock_listings(connection: Connection, order: _Order, sku_ids: Iterable[str]) -> frozenset[str]:
    """按 sku_id 升序 FOR SHARE 读这个入口在这些 SKU 上的平台商品；
    返回有 active 平台商品的 SKU。
    """
    listed = set()
    for sku_id in sorted(set(sku_ids)):
        statuses = connection.execute(
            select(SkuListing.status)
            .where(
                SkuListing.tenant_id == order.tenant_id,
                SkuListing.channel_id == order.channel_id,
                SkuListing.sku_id == sku_id,
            )
            .order_by(SkuListing.listing_id)
            .with_for_update(read=True)
        ).scalars()
        if ACTIVE in set(statuses):
            listed.add(sku_id)
    return frozenset(listed)


def _receiving(connection: Connection, order: _Order) -> _Receiving | None:
    """这个入口的连接行与人工核对逾期（now 为数据库时间）；没有连接行为 None。"""
    row = connection.execute(
        select(
            PlatformConnection.mode,
            PlatformConnection.status,
            PlatformConnection.mode_changed_at,
        ).where(
            PlatformConnection.tenant_id == order.tenant_id,
            PlatformConnection.channel_id == order.channel_id,
        )
    ).first()
    if row is None:
        return None
    last_checked_until = connection.execute(
        select(func.max(ManualCheck.checked_until)).where(
            ManualCheck.tenant_id == order.tenant_id,
            ManualCheck.channel_id == order.channel_id,
        )
    ).scalar()
    now = connection.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()
    overdue = manual_check_overdue(row.mode, last_checked_until, row.mode_changed_at, now)
    return _Receiving(row.mode, row.status, overdue)


def _quota_returns(
    connection: Connection,
    order: _Order,
    lines: Mapping[str, _Line],
    cancelled: Mapping[str, int],
    restore: _RestoreRows,
) -> dict[str, int]:
    """取消（unpaid 的，或已确认之后的退款）按 SKU 判恢复条件、把能加回的就地加到这个入口的 Q；
    返回各行这次加回的件数（platform_line_id → 件数，0 不列）。

    调用前这个入口的 pending 已减去取消的件数（已确认之后的取消不改 pending）。
    一个 SKU 判不过就整份不加（进 F）；没有生效平台商品的 SKU 先判掉（不读它的 available）。
    """
    per_line: dict[str, int] = {}
    by_sku: dict[str, int] = {}
    for line_id, quantity in cancelled.items():
        line = lines[line_id]
        if line.sku_id is None:
            continue
        amount = add_back(quantity, line.quota_taken, line.quota_returned, True)
        if amount:
            per_line[line_id] = amount
            by_sku[line.sku_id] = by_sku.get(line.sku_id, 0) + amount

    receiving: _Receiving | None = None
    returned: dict[str, int] = {}
    for sku_id in sorted(by_sku):
        total = by_sku[sku_id]
        if sku_id not in restore.listed:
            # 恢复条件第 2 项不满足。
            continue
        if receiving is None:
            receiving = _receiving(connection, order)
            if receiving is None:
                # 连接行缺了（开通的缺陷）：判不了第 1 项，不加回。
                return {}
        rows = [
            allocation
            for (_channel_id, row_sku_id), allocation in restore.allocations.items()
            if row_sku_id == sku_id
        ]
        before = unallocated(
            restore.available[sku_id],
            restore.safety_stock[sku_id],
            [allocation.quota for allocation in rows],
            [allocation.pending for allocation in rows],
        )
        # 按加回之后算：这个入口的 Q 加上 total。
        unallocated_after = before - total
        own = restore.allocations[(order.channel_id, sku_id)]
        allowed = restore_allowed(
            receiving.mode,
            receiving.status,
            receiving.manual_overdue,
            True,  # 有生效平台商品，上面已判过
            own.review_hold,
            unallocated_after,
        )
        if not allowed:
            continue
        own.quota += total
        for line_id, amount in per_line.items():
            if lines[line_id].sku_id == sku_id:
                returned[line_id] = amount
    return returned


def _ready_at(event: _Event) -> datetime:
    """payload 的平台时间，没有则用这个事件的 received_at，截到整秒（§5.10）。"""
    value = event.payload.platform_time or event.received_at
    return value.replace(microsecond=0)


def _apply_ready(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    event: _Event,
    platform_order,
    prepared: _Prepared,
    ttl_seconds: int,
    actor: Actor | None,
    events: list[SecurityEventRecord],
) -> tuple[str, str | None]:
    """进入待发货（§5.10、§3.1，订单 unpaid，或 held 而 ready_at 未记过）；
    返回收件箱行的 result 与 result_code。actor 为执行命令的操作者（process_order 为空）。
    """
    # 写在保存点之外：预留被拒、订单进 held 时也保留，之后重试的确认销售照样用它。
    ready_at = platform_order.ready_at
    if ready_at is None:
        ready_at = _ready_at(event)
        connection.execute(
            update(PlatformOrder)
            .where(*_order_where(order))
            .values(ready_at=ready_at, updated_at=NOW)
        )
    lines = _lock_order_lines(connection, order.tenant_id, platform_order.platform_order_row_id)
    remaining = [
        (line_id, line.sku_id, line.quantity - line.cancelled_qty)
        for line_id, line in lines.items()
    ]
    if any(sku_id is None and quantity > 0 for _line_id, sku_id, quantity in remaining):
        _hold(connection, order, UNMAPPED, None)
        return HELD, UNMAPPED
    assignment = assign_line_refs(remaining)
    try:
        commands = ready_commands(
            platform_order.order_ref, assignment.lines, ready_at.replace(microsecond=0)
        )
    except InvalidDerivedBody:
        _hold(connection, order, INVALID_REQUEST_REASON, INVALID_REQUEST)
        return HELD, INVALID_REQUEST
    if commands is None:
        # 整理之后一行都不剩：不调 Core（§5.10 派生的命令正文）。
        return IGNORED, None
    if prepared.commit_skus is None:
        raise RuntimeError("ready_to_ship was prepared without its commit skus")

    sku_ids = [line.sku_id for line in assignment.lines]
    allocations = _lock_for_commands(connection, order, channel, sku_ids)
    context = command_context(
        tenant_id=order.tenant_id,
        channel_id=order.channel_id,
        pool_id=channel.pool_id,
        credential_id=_event_principal(connection, order, event),
        event_row_id=event.event_row_id,
        reservation_ttl_seconds=ttl_seconds,
        actor=actor,
    )
    outcome = reserve_and_commit(connection, context, prepared.commit_skus, commands)
    events.extend(outcome.events)
    if outcome.rejection is not None:
        # 扣数之前被拒（第 6 步）：件数留在 pending。
        code = outcome.rejection.code
        _hold(connection, order, DEFECT if outcome.defect else CORE_REJECTED, code)
        return HELD, code

    _commit_ready(connection, order, platform_order, assignment, allocations)
    if outcome.defect:
        # 缺陷是让人去查的原因，同进 held 的原因一样覆盖已有的。
        _write_attention(connection, order, platform_order.attention, DEFECT, None, holds=True)
        return APPLIED, DEFECT
    return APPLIED, None


def _lock_for_commands(
    connection: Connection, order: _Order, channel: _Channel, sku_ids: list[str]
) -> dict[str, _Allocation]:
    """调命令体之前照 §5.10 第 4 步的锁序先锁：池行 FOR SHARE → 这些 SKU 的余额行
    FOR UPDATE → 这个入口在这些 SKU 上的配额行 FOR UPDATE → 平台商品 FOR SHARE
    （SKU 都按升序）。命令体之后再锁的余额行已持有，SKU 行与商品行排在平台商品之后。
    """
    _lock_pool(connection, order, channel)
    lock_balance_rows(connection, order.tenant_id, channel.pool_id, sku_ids)
    allocations = _lock_allocations(connection, order, sku_ids)
    _lock_listings(connection, order, sku_ids)
    return allocations


def _commit_ready(
    connection: Connection,
    order: _Order,
    platform_order,
    assignment: LineAssignment,
    allocations: dict[str, _Allocation],
) -> None:
    """预留与确认销售都成功：写各平台行的 line_ref，pending 减各行剩余件数，阶段 committed。"""
    for line_id, line_ref in sorted(assignment.line_refs.items()):
        connection.execute(
            update(PlatformOrderLine)
            .where(
                PlatformOrderLine.tenant_id == order.tenant_id,
                PlatformOrderLine.platform_order_row_id == platform_order.platform_order_row_id,
                PlatformOrderLine.platform_line_id == line_id,
            )
            .values(line_ref=line_ref)
        )
    # 每个 Core 行即一个 SKU，件数是合并到它的各平台行剩余件数之和。
    for line in assignment.lines:
        allocation = allocations[line.sku_id]
        allocation.pending -= line.quantity
        connection.execute(
            update(ChannelAllocation)
            .where(
                ChannelAllocation.tenant_id == order.tenant_id,
                ChannelAllocation.channel_id == order.channel_id,
                ChannelAllocation.sku_id == line.sku_id,
            )
            .values(pending=allocation.pending, updated_at=NOW)
        )
    connection.execute(
        update(PlatformOrder).where(*_order_where(order)).values(stage=COMMITTED, updated_at=NOW)
    )


def _after_commit_problem(
    event: _Event, lines: Mapping[str, _Line], no_platform_id: bool
) -> str | None:
    """已确认之后不调 Core 的原因（按 refund_id_missing、cancel_lines_missing、
    missing_platform_id、line_not_committed 的先后），没有为 None。

    no_platform_id 为真（后台登记勾选“平台没有给 ID”）时缺单据 ID 不算原因，引用用 m<n>。
    """
    payload = event.payload
    if event.action == CANCELLED:
        if payload.refund_id is None and not no_platform_id:
            return REFUND_ID_MISSING
        if payload.lines is None:
            # 订单级：件数里可能含已交运的，契约要求取平台的件数。
            return CANCEL_LINES_MISSING
    elif event.action == SHIPPED and payload.package_id is None and not no_platform_id:
        return MISSING_PLATFORM_ID
    elif event.action == RETURN_RECEIVED and payload.return_id is None and not no_platform_id:
        return MISSING_PLATFORM_ID
    for line in payload.lines:
        platform_line = lines.get(line.platform_line_id)
        if platform_line is None or platform_line.line_ref is None:
            return LINE_NOT_COMMITTED
    return None


def _document_command(
    event: _Event, ref: str, line_refs: Mapping[str, str], manual_number: int | None
) -> DocumentCommand | None:
    if event.action == SHIPPED:
        return dispatch_command(ref, event.payload, line_refs, manual_number=manual_number)
    if event.action == CANCELLED:
        return refund_restock_command(ref, event.payload, line_refs, manual_number=manual_number)
    return return_receipt_command(ref, event.payload, line_refs, manual_number=manual_number)


def _event_principal(connection: Connection, order: _Order, event: _Event) -> str:
    """执行 Core 命令的身份：自动来源为 system 主体，manual 为收件箱行上的 credential_id。"""
    if event.source == MANUAL_SOURCE:
        return event.credential_id
    return _system_principal(connection, order.tenant_id)


def _apply_after_commit(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    event: _Event,
    platform_order,
    ttl_seconds: int,
    actor: Actor | None,
    events: list[SecurityEventRecord],
    *,
    no_platform_id: bool = False,
) -> tuple[str, str | None]:
    """已确认之后的 shipped、cancelled 与 return_received（§5.10、§3.1，订单 committed）；
    返回收件箱行的 result 与 result_code。actor 为执行命令的操作者（process_order 为空）。

    no_platform_id 为真时单据引用为 m<n>：n 为这个订单已生成同种单据的“没有 ID”人工事件数
    加一，在订单锁下数。
    """
    lines = _lock_order_lines(connection, order.tenant_id, platform_order.platform_order_row_id)
    current = platform_order.attention
    payload = event.payload
    if event.action == CANCELLED and payload.lines is not None:
        known = all(line.platform_line_id in lines for line in payload.lines)
        if known and all(
            line.cancelled_total <= lines[line.platform_line_id].cancelled_qty
            for line in payload.lines
        ):
            # 付款前那次取消从另一个来源晚到（已确认之后的取消不记 cancelled_qty）。
            return IGNORED, None
    problem = _after_commit_problem(event, lines, no_platform_id)
    if problem is not None:
        _write_attention(connection, order, current, problem, None, holds=False)
        return ATTENTION, problem

    manual_number = None
    if no_platform_id:
        stored = _manual_events(connection, order, event.action)
        manual_number = manual_document_number(event.action, stored)
    line_refs = {line_id: line.line_ref for line_id, line in lines.items() if line.line_ref}
    try:
        command = _document_command(event, platform_order.order_ref, line_refs, manual_number)
    except InvalidDerivedBody:
        _write_attention(
            connection, order, current, INVALID_REQUEST_REASON, INVALID_REQUEST, holds=False
        )
        return ATTENTION, INVALID_REQUEST
    if command is None:
        # 整理之后一行都不剩：不调 Core（§5.10 派生的命令正文）。
        return IGNORED, None

    context = command_context(
        tenant_id=order.tenant_id,
        channel_id=order.channel_id,
        pool_id=channel.pool_id,
        credential_id=_event_principal(connection, order, event),
        event_row_id=event.event_row_id,
        reservation_ttl_seconds=ttl_seconds,
        actor=actor,
    )
    outcome = create_order_document(connection, context, command)
    events.extend(outcome.events)
    if outcome.rejection is not None:
        # 已确认之后被拒（第 6 步）：阶段不变、pending 不动。
        code = outcome.rejection.code
        if outcome.defect:
            _write_attention(connection, order, current, DEFECT, code, holds=True)
        else:
            _write_attention(connection, order, current, CORE_REJECTED, code, holds=False)
        return ATTENTION, code
    if outcome.defect:
        # rejudge 按业务引用返回原结果：不改 Q 与 pending、不加回配额。
        _write_attention(connection, order, current, DEFECT, None, holds=True)
        return APPLIED, DEFECT
    if outcome.answered_by_reference:
        # 同一单据换了 event_key 再到：不改 Q 与 pending。
        return IGNORED, None
    if event.action == CANCELLED:
        _restore_after_refund(connection, order, channel, platform_order, lines, payload)
    return APPLIED, None


def _restore_after_refund(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    platform_order,
    lines: Mapping[str, _Line],
    payload: CancelledPayload,
) -> None:
    """退款回库新生效之后按恢复条件加回 quota 与 quota_returned（§3.1）。

    件数取平台这次退款取消的件数；cancelled_qty、pending 与阶段不改。
    """
    refunded: dict[str, int] = {}
    for line in sorted(payload.lines, key=lambda line: line.platform_line_id):
        refunded[line.platform_line_id] = line.quantity
    sku_ids = sorted({lines[line_id].sku_id for line_id in refunded} - {None})
    if not sku_ids:
        return
    restore = _lock_restore_rows_after_commands(connection, order, channel, sku_ids)
    returned = _quota_returns(connection, order, lines, refunded, restore)
    for line_id, amount in sorted(returned.items()):
        connection.execute(
            update(PlatformOrderLine)
            .where(
                PlatformOrderLine.tenant_id == order.tenant_id,
                PlatformOrderLine.platform_order_row_id == platform_order.platform_order_row_id,
                PlatformOrderLine.platform_line_id == line_id,
            )
            .values(quota_returned=lines[line_id].quota_returned + amount)
        )
    for sku_id in sorted({lines[line_id].sku_id for line_id in returned}):
        allocation = restore.allocations[(order.channel_id, sku_id)]
        connection.execute(
            update(ChannelAllocation)
            .where(
                ChannelAllocation.tenant_id == order.tenant_id,
                ChannelAllocation.channel_id == order.channel_id,
                ChannelAllocation.sku_id == sku_id,
            )
            .values(quota=allocation.quota, updated_at=NOW)
        )


def _mark_applied(
    connection: Connection, order: _Order, event: _Event, result: str, result_code: str | None
) -> None:
    """第 7 步：applied_at 取数据库时间，与改动同一事务提交。"""
    connection.execute(
        update(PlatformEvent)
        .where(
            PlatformEvent.tenant_id == order.tenant_id,
            PlatformEvent.event_row_id == event.event_row_id,
        )
        .values(applied_at=NOW, result=result, result_code=result_code)
    )


# --- 后台的人工登记（§5.10“后台的人工操作”、引用格式第 3 条） ---


@dataclass(frozen=True)
class ManualResult:
    """人工登记的结果：replayed 为真时是同一提交键已有的那个事件，没有再处理。"""

    replayed: bool
    event_row_id: str
    result: str | None
    result_code: str | None
    platform_order_row_id: str | None


class ManualRejected(Exception):
    """人工登记被拒：什么也没写。status 与 code 照契约的情形表，details 给接口原样返回。"""

    def __init__(self, status: int, code: str, details: dict | None = None):
        super().__init__(f"{status} {code}")
        self.status = status
        self.code = code
        self.details = details or {}


@dataclass(frozen=True)
class _Manual:
    """这次登记：调用方原样给的 payload（存进收件箱）与提交键、摘要、操作主体；
    改正事件另有它改正的事件（别的人工操作为空）。
    """

    payload: dict
    manual_key: str
    request_hash: str
    credential_id: str
    actor: Actor | None
    no_platform_id: bool
    corrects_event_row_id: str | None = None


class _KeyTaken(Exception):
    """插入收件箱行撞上唯一约束（已整笔回滚）；error 为原来的 IntegrityError。"""

    def __init__(self, error: IntegrityError):
        super().__init__("the manual key was taken")
        self.error = error


MANUAL_ACTIONS = (CREATED, READY_TO_SHIP, CANCELLED, SHIPPED, RETURN_RECEIVED)
# 已有自动来源事件的订单上拒绝人工登记的平台动作；退货验收只能后台登记，不受限。
AUTO_RESTRICTED_ACTIONS = (CREATED, READY_TO_SHIP, CANCELLED, SHIPPED)

PLATFORM_ORDER_NOT_FOUND = "PLATFORM_ORDER_NOT_FOUND"
POSSIBLE_DUPLICATE = "POSSIBLE_DUPLICATE"
# STATE_CONFLICT 的 details.reason。
MISSING_PRIOR_ACTION = "missing_prior_action"
AUTO_EVENTS_EXIST = "auto_events_exist"
EVENTS_PENDING = "events_pending"
ORDER_HELD = "order_held"
# 422 的 details.field：勾选“平台没有给 ID”用在了不该用的地方。
NO_PLATFORM_ID = "no_platform_id"

_DUPLICATE_ENTRY = 1062  # MySQL ER_DUP_ENTRY


def process_manual_event(
    engine: Engine,
    *,
    tenant_id: str,
    channel_id: str,
    platform_order_id: str,
    action: str,
    payload,
    manual_key: str,
    request_hash: str,
    credential_id: str,
    actor_ref: str | None,
    actor_role: str | None,
    no_platform_id: bool,
    confirm_possible_duplicate: bool,
    reservation_ttl_seconds: int,
) -> ManualResult:
    """后台人工登记一个平台事件：写收件箱与处理在同一个事务里（§5.10“后台的人工操作”）。

    参数不合规（动作不在 MANUAL_ACTIONS、payload 不合格等）是调用方的缺陷，抛 ValueError。
    被拒时抛 ManualRejected，什么也没写；数据库错误与程序异常整笔回滚后原样抛出。先后：
    1. 在没有打开事务的连接上取订单锁，取不到 503 UNAVAILABLE；
    2. 普通读同一提交键已有的人工事件：摘要相同返回它（replayed），
       不同 409 IDEMPOTENCY_CONFLICT；
    3. 平台订单不存在（created 以外）404；已有自动来源事件 409 auto_events_exist（退货验收
       不受限）；有别的未处理事件 409 events_pending；
    4. classify：missing_prior 409 missing_prior_action，blocked 409 order_held；
    5、6. classify 为 apply 时判单据 ID 与“平台没有给 ID”（422 INVALID_REQUEST）、可能重复
       （409 POSSIBLE_DUPLICATE）；
    7. 照 process_order 的第 3 步预建、关单、READ COMMITTED，开事务写收件箱行并处理这一个事件，
       执行身份为 credential_id、操作者为 actor；同一提交键的并发请求撞上唯一约束时整笔回滚，
       再按第 2 步回答；
    8. 重新解析 SKU 两次都不同、或命令两次要求重做：整笔回滚，503 UNAVAILABLE。
    """
    _check_ttl(reservation_ttl_seconds)
    if action not in MANUAL_ACTIONS:
        raise ValueError(f"not a manually registered action: {action!r}")
    for field, flag in (
        ("no_platform_id", no_platform_id),
        ("confirm_possible_duplicate", confirm_possible_duplicate),
    ):
        if type(flag) is not bool:
            raise ValueError(f"{field} must be a boolean, got {flag!r}")
    parsed = parse_payload(action, payload, manual_no_id=no_platform_id and action == CANCELLED)
    _check_platform_key(platform_order_id, "platform_order_id", allow_empty=False)
    if "\n" in platform_order_id:
        raise ValueError(f"invalid platform_order_id: {platform_order_id!r}")
    for field, value in (
        ("manual_key", manual_key),
        ("request_hash", request_hash),
        ("credential_id", credential_id),
    ):
        if not isinstance(value, str) or not value:
            raise ValueError(f"invalid {field}: {value!r}")
    if (actor_ref is None) != (actor_role is None):
        raise ValueError("actor_ref and actor_role are given together")
    manual = _Manual(
        payload=payload,
        manual_key=manual_key,
        request_hash=request_hash,
        credential_id=credential_id,
        actor=None if actor_ref is None else Actor(actor_ref, actor_role),
        no_platform_id=no_platform_id,
    )
    order = _Order(tenant_id, channel_id, platform_order_id)
    event = _Event(
        event_row_id=new_id(EVENT_ID_PREFIX),
        action=action,
        payload=parsed,
        received_at=None,  # 写入收件箱时取数据库时间
        source=MANUAL_SOURCE,
        credential_id=credential_id,
    )
    name = order_lock_name(engine.url.database or "", tenant_id, channel_id, platform_order_id)
    connection = engine.connect()
    try:
        if not _acquire(connection, name):
            raise ManualRejected(503, UNAVAILABLE)
        return _register(
            connection, order, manual, event, confirm_possible_duplicate, reservation_ttl_seconds
        )
    finally:
        _finish(connection)


def _register(
    connection: Connection,
    order: _Order,
    manual: _Manual,
    event: _Event,
    confirm_possible_duplicate: bool,
    ttl_seconds: int,
) -> ManualResult:
    """第 2–8 步；第 2–6 步是开事务之前的普通读。"""
    replay = _replay(connection, order.tenant_id, manual)
    if replay is not None:
        connection.rollback()
        return replay
    channel = _read_channel(connection, order)
    platform_order = connection.execute(
        select(PlatformOrder.stage, PlatformOrder.ready_at).where(*_order_where(order))
    ).first()
    stage = None if platform_order is None else platform_order.stage
    if platform_order is None and event.action != CREATED:
        raise ManualRejected(404, PLATFORM_ORDER_NOT_FOUND)
    _check_other_events(connection, order, event.action)

    ready_at_set = platform_order is not None and platform_order.ready_at is not None
    classification = classify(stage, event.action, ready_at_set)
    if classification.outcome is Outcome.MISSING_PRIOR:
        raise _missing_prior(classification.missing)
    if classification.outcome is Outcome.BLOCKED:
        raise _order_held()
    if classification.outcome is Outcome.APPLY:
        _check_document_id(connection, order, event, stage, manual.no_platform_id)
        if manual.no_platform_id and not confirm_possible_duplicate:
            _check_possible_duplicates(connection, order, event, manual.payload)
    # 结束读隐式开的事务：之后照 process_order 的第 3 步。
    connection.rollback()
    return _process_manual(connection, order, channel, manual, event, ttl_seconds)


def _replay(connection: Connection, tenant_id: str, manual: _Manual) -> ManualResult | None:
    """同一提交键已有的人工事件：摘要相同返回它，不同抛 409 IDEMPOTENCY_CONFLICT；
    没有为 None。
    """
    row = connection.execute(
        select(
            PlatformEvent.event_row_id,
            PlatformEvent.channel_id,
            PlatformEvent.platform_order_id,
            PlatformEvent.request_hash,
            PlatformEvent.result,
            PlatformEvent.result_code,
        ).where(
            PlatformEvent.tenant_id == tenant_id,
            PlatformEvent.credential_id == manual.credential_id,
            PlatformEvent.manual_key == manual.manual_key,
        )
    ).first()
    if row is None:
        return None
    if row.request_hash != manual.request_hash:
        # 安全事件由调用方记。
        raise ManualRejected(409, IDEMPOTENCY_CONFLICT)
    # 那一行的订单（并发请求时可能不是这次的订单）。
    stored = _Order(tenant_id, row.channel_id, row.platform_order_id)
    platform_order_row_id = connection.execute(
        select(PlatformOrder.platform_order_row_id).where(*_order_where(stored))
    ).scalar_one_or_none()
    return ManualResult(
        replayed=True,
        event_row_id=row.event_row_id,
        result=row.result,
        result_code=row.result_code,
        platform_order_row_id=platform_order_row_id,
    )


def _order_events_where(order: _Order) -> tuple:
    return (
        PlatformEvent.tenant_id == order.tenant_id,
        PlatformEvent.channel_id == order.channel_id,
        PlatformEvent.platform_order_id == order.platform_order_id,
    )


def _check_other_events(connection: Connection, order: _Order, action: str) -> None:
    """已有自动来源事件（只限四种平台动作）409 auto_events_exist；
    有别的未处理事件 409 events_pending（人工事件只处理它自己，先让作业处理完）。
    """
    if action in AUTO_RESTRICTED_ACTIONS:
        auto = connection.execute(
            select(PlatformEvent.event_row_id)
            .where(*_order_events_where(order), PlatformEvent.source.in_(AUTO_SOURCES))
            .limit(1)
        ).first()
        if auto is not None:
            raise _state_conflict(AUTO_EVENTS_EXIST)
    pending = connection.execute(
        select(PlatformEvent.event_row_id)
        .where(*_order_events_where(order), PlatformEvent.applied_at.is_(None))
        .limit(1)
    ).first()
    if pending is not None:
        raise _state_conflict(EVENTS_PENDING)


def _state_conflict(reason: str, **details) -> ManualRejected:
    return ManualRejected(409, STATE_CONFLICT, {"reason": reason, **details})


def _missing_prior(missing: str) -> ManualRejected:
    return _state_conflict(MISSING_PRIOR_ACTION, missing=missing)


def _order_held() -> ManualRejected:
    # 待发货被拒在待处理：先重试（CORE-TASK-107）。
    return _state_conflict(ORDER_HELD)


def _invalid(field: str) -> ManualRejected:
    return ManualRejected(422, INVALID_REQUEST, {"field": field})


def _document_id_field(action: str, stage: str | None) -> str | None:
    """生成 Core 单据的动作要的单据 ID 键；扣数之前的取消与别的动作为 None。"""
    if action == SHIPPED:
        return PACKAGE_ID
    if action == RETURN_RECEIVED:
        return RETURN_ID
    if action == CANCELLED and stage == COMMITTED:
        return REFUND_ID
    return None


def _connection_mode(connection: Connection, order: _Order) -> str | None:
    return connection.execute(
        select(PlatformConnection.mode).where(
            PlatformConnection.tenant_id == order.tenant_id,
            PlatformConnection.channel_id == order.channel_id,
        )
    ).scalar_one_or_none()


def _check_document_id(
    connection: Connection, order: _Order, event: _Event, stage: str | None, no_platform_id: bool
) -> None:
    """第 5 步（只在 classify 为 apply 时）：人工登记必须填平台的单据 ID
    （§5.10 引用格式）；勾选“平台没有给 ID”时不能带 ID，且只用在生成单据的动作上、
    只在人工模式下。
    """
    field = _document_id_field(event.action, stage)
    given = field is not None and getattr(event.payload, field) is not None
    if not no_platform_id:
        if field is not None and not given:
            raise _invalid(field)
        return
    if field is None:
        raise _invalid(NO_PLATFORM_ID)
    if given:
        raise _invalid(field)
    # m 加数字的引用只在人工模式下出现：自动模式下会与之后带平台 ID 的自动事件重复发货。
    if _connection_mode(connection, order) != MANUAL:
        raise _invalid(NO_PLATFORM_ID)


def _manual_events(connection: Connection, order: _Order, action: str) -> list[ManualEvent]:
    """这个订单这个动作的全部人工事件，payload 为存的 JSON（不经 parse_payload）。"""
    statement = select(
        PlatformEvent.event_row_id,
        PlatformEvent.action,
        PlatformEvent.payload,
        PlatformEvent.received_at,
        PlatformEvent.result,
    ).where(
        *_order_events_where(order),
        PlatformEvent.source == MANUAL_SOURCE,
        PlatformEvent.action == action,
    )
    return [
        ManualEvent(
            event_row_id=row.event_row_id,
            action=row.action,
            payload=row.payload,
            received_at=row.received_at,
            applied=row.result == APPLIED,
        )
        for row in connection.execute(statement)
    ]


def _format_time(value: datetime) -> str:
    return f"{value.isoformat()}Z"


def _check_possible_duplicates(
    connection: Connection, order: _Order, event: _Event, payload: dict
) -> None:
    """第 6 步：与已有“没有 ID”的同一动作平台行件数相同、平台时间相差不超过 24 小时，
    409 POSSIBLE_DUPLICATE（这次没有平台时间时用数据库当前时间）。
    """
    lines = manual_document_lines(event.action, payload)
    if lines is None:
        raise RuntimeError(f"{event.action} without a platform id passed the document id check")
    platform_time = event.payload.platform_time
    if platform_time is None:
        platform_time = connection.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()
    stored = _manual_events(connection, order, event.action)
    found = possible_duplicates(event.action, lines, platform_time, stored)
    if found:
        details = [
            {
                "event_row_id": other.event_row_id,
                "platform_time": _format_time(manual_event_time(other)),
            }
            for other in found
        ]
        raise ManualRejected(409, POSSIBLE_DUPLICATE, {"events": details})


def _process_manual(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    manual: _Manual,
    event: _Event,
    ttl_seconds: int,
) -> ManualResult:
    """第 7、8 步：照 process_order 的第 3 步预建，事务里照第 4–7 步处理这一个事件。"""

    def prepare() -> _Prepared:
        return _prepare(connection, order, channel, event)

    def decide(stored: _Event, prepared: _Prepared, events: list[SecurityEventRecord]):
        return _decide(
            connection,
            order,
            channel,
            stored,
            prepared,
            ttl_seconds,
            events,
            actor=manual.actor,
            no_platform_id=manual.no_platform_id,
        )

    return _run_manual(connection, order, manual, event, prepare, decide)


def _run_manual(
    connection: Connection,
    order: _Order,
    manual: _Manual,
    event: _Event,
    prepare: Callable[[], object],
    decide: Callable[[_Event, object, list[SecurityEventRecord]], str | _Missing],
) -> ManualResult:
    """人工路径共用的第 7、8 步：prepare 是开事务之前的第 3 步（返回时连接上没有打开的事务），
    decide 在写了收件箱行的事务里处理它、返回 _DONE 或要回滚的结果。重新解析 SKU 不同与
    命令要求重做各最多从第 3 步重做一次，再不成 503；提交了才写命令登记的安全事件。
    """
    resolved = redone = 0
    while True:
        events: list[SecurityEventRecord] = []
        prepared = prepare()
        hook = _between_prepare_and_lock
        if hook is not None:
            hook(connection)
            connection.rollback()
        try:
            outcome = _manual_locked(connection, order, manual, event, prepared, decide, events)
        except _KeyTaken as taken:
            # 同一提交键的并发请求先提交了（照契约 7.1 第 4 步）。
            replay = _replay(connection, order.tenant_id, manual)
            connection.rollback()
            if replay is None:
                raise taken.error from None
            return replay
        if isinstance(outcome, ManualResult):
            _write_security_events(connection, events)
            return outcome
        if isinstance(outcome, _Missing):
            raise _missing_prior(outcome.action)
        if outcome == BLOCKED:
            raise _order_held()
        if outcome == _RESOLVE_AGAIN:
            resolved += 1
            if resolved >= RESOLVE_ATTEMPTS:
                raise ManualRejected(503, UNAVAILABLE)
            continue
        if outcome == _REDO:
            redone += 1
            if redone >= REDO_ATTEMPTS:
                raise ManualRejected(503, UNAVAILABLE)
            continue
        raise RuntimeError(f"a manual event ended with {outcome!r}")


def _manual_locked(
    connection: Connection,
    order: _Order,
    manual: _Manual,
    event: _Event,
    prepared: object,
    decide: Callable[[_Event, object, list[SecurityEventRecord]], str | _Missing],
    events: list[SecurityEventRecord],
) -> ManualResult | str | _Missing:
    """开事务、写收件箱行、用 decide 处理它；只有处理完（ManualResult）提交，其余回滚。
    撞上唯一约束抛 _KeyTaken，异常（含 decide 抛的 ManualRejected）时回滚再抛出。
    """
    transaction = connection.begin()
    try:
        try:
            connection.execute(
                insert(PlatformEvent).values(
                    event_row_id=event.event_row_id,
                    tenant_id=order.tenant_id,
                    channel_id=order.channel_id,
                    platform_order_id=order.platform_order_id,
                    platform_line_id="",
                    action=event.action,
                    event_key=manual.manual_key,
                    source=MANUAL_SOURCE,
                    payload=manual.payload,
                    manual_key=manual.manual_key,
                    request_hash=manual.request_hash,
                    received_at=NOW,
                    credential_id=manual.credential_id,
                    corrects_event_row_id=manual.corrects_event_row_id,
                )
            )
        except IntegrityError as error:
            if getattr(error.orig, "args", ())[:1] != (_DUPLICATE_ENTRY,):
                raise
            _rollback_transaction(transaction)
            raise _KeyTaken(error) from None
        event_row = _event_row_where(order, event)
        received_at = connection.execute(
            select(PlatformEvent.received_at).where(*event_row)
        ).scalar_one()
        event = replace(event, received_at=received_at)
        outcome = decide(event, prepared, events)
        if outcome != _DONE:
            transaction.rollback()
            return outcome
        recorded = connection.execute(
            select(PlatformEvent.result, PlatformEvent.result_code).where(*event_row)
        ).one()
        platform_order_row_id = connection.execute(
            select(PlatformOrder.platform_order_row_id).where(*_order_where(order))
        ).scalar_one_or_none()
        transaction.commit()
        return ManualResult(
            replayed=False,
            event_row_id=event.event_row_id,
            result=recorded.result,
            result_code=recorded.result_code,
            platform_order_row_id=platform_order_row_id,
        )
    except RedoCommand:
        # 回滚整笔事务（连同收件箱行），这次登记的事件不写；由调用方从第 3 步重做。
        _rollback_transaction(transaction)
        events.clear()
        return _REDO
    except BaseException:
        _rollback_transaction(transaction)
        raise


def _event_row_where(order: _Order, event: _Event) -> tuple:
    return (
        PlatformEvent.tenant_id == order.tenant_id,
        PlatformEvent.event_row_id == event.event_row_id,
    )


# --- 后台对待处理单的操作（§8.6 第 2 条、§5.10“后台的人工操作”、§3.2 held_order_closed） ---


RETRY = "retry"  # 待处理重试
RESUME = "resume"  # 映射补上后继续处理
CLOSE = "close"  # 关闭平台已取消的待处理单
HELD_OPERATIONS = (RETRY, RESUME, CLOSE)
# 收件箱行的 action。
_OPERATION_ACTIONS = {RETRY: READY_TO_SHIP, RESUME: CREATED, CLOSE: CANCELLED}

# STATE_CONFLICT 的 details.reason。
NOT_RETRYABLE = "not_retryable"
NOT_UNMAPPED = "not_unmapped"
NOT_HELD = "not_held"
STILL_UNMAPPED = "still_unmapped"

HELD_ORDER_CLOSED = "held_order_closed"
PLATFORM_ORDER_OBJECT = "platform_order"


def process_held_operation(
    engine: Engine,
    *,
    tenant_id: str,
    platform_order_row_id: str,
    operation: str,
    manual_key: str,
    request_hash: str,
    credential_id: str,
    actor_ref: str | None,
    actor_role: str | None,
    reservation_ttl_seconds: int,
) -> ManualResult:
    """后台对一个平台订单做待处理重试（retry）、映射补上后继续处理（resume）或关闭平台已取消的
    待处理单（close）；写一条 source 为 manual 的收件箱行，与处理同一个事务。

    锁、提交键去重、事务与重做同 process_manual_event（共用 _run_manual），不经 classify、
    不受 auto_events_exist 限制。参数不合规抛 ValueError；被拒抛 ManualRejected，什么也没写；
    数据库错误与程序异常整笔回滚后原样抛出。先后：
    1. 在没有打开事务的连接上普通读平台订单行，不存在（或属于别的租户）404，读完结束事务；
    2. 用它的入口与平台订单号取订单锁，取不到 503 UNAVAILABLE；
    3. 锁下按提交键去重（同 process_manual_event 第 2 步），再读订单：这个订单有别的未处理事件
       409 events_pending——retry 与 resume 不算按当前状态 classify 为 blocked 的（订单离开
       held 之后作业照常处理它们），close 一律算；然后判各操作的前提；
    4. 照第 3 步预建，开事务写收件箱行（action 与 payload 见下），锁住平台订单再判一次前提，
       处理并写 applied_at。
    retry：held、ready_at 已记、attention 不是 unmapped（not_retryable）；收件箱行 ready_to_ship、
    payload 为空对象；照进入待发货再做一次，成功且没有缺陷时清空 attention 与 attention_code。
    resume：held、attention 为 unmapped（not_unmapped）；收件箱行 created、payload 为各行的
    created 形状（quantity 为原件数）。sku_id 为空、剩余件数大于 0 的行按当前 active 的平台商品
    解析，仍有解析不到的 409 still_unmapped；都解析到时写 sku_id、按剩余件数照 created 记账，
    清空 attention 与 attention_code、阶段回到 unpaid；ready_at 已记的再照进入待发货做一次。
    close：held（not_held）；收件箱行 cancelled、payload 为空对象，照扣数之前的取消取消全部
    剩余件数（held 不加回），同一事务写一条 held_order_closed 运营日志。
    """
    _check_ttl(reservation_ttl_seconds)
    if operation not in HELD_OPERATIONS:
        raise ValueError(f"not a held order operation: {operation!r}")
    for field, value in (
        ("platform_order_row_id", platform_order_row_id),
        ("manual_key", manual_key),
        ("request_hash", request_hash),
        ("credential_id", credential_id),
    ):
        if not isinstance(value, str) or not value:
            raise ValueError(f"invalid {field}: {value!r}")
    if (actor_ref is None) != (actor_role is None):
        raise ValueError("actor_ref and actor_role are given together")
    manual = _Manual(
        payload={},  # 锁下按操作定
        manual_key=manual_key,
        request_hash=request_hash,
        credential_id=credential_id,
        actor=None if actor_ref is None else Actor(actor_ref, actor_role),
        no_platform_id=False,
    )
    connection = engine.connect()
    try:
        located = connection.execute(
            select(PlatformOrder.channel_id, PlatformOrder.platform_order_id).where(
                PlatformOrder.tenant_id == tenant_id,
                PlatformOrder.platform_order_row_id == platform_order_row_id,
            )
        ).first()
        # 结束读隐式开的事务：之后的读在取到锁之后才建立快照。
        connection.rollback()
        if located is None:
            raise ManualRejected(404, PLATFORM_ORDER_NOT_FOUND)
        order = _Order(tenant_id, located.channel_id, located.platform_order_id)
        name = order_lock_name(
            engine.url.database or "", tenant_id, order.channel_id, order.platform_order_id
        )
        if not _acquire(connection, name):
            raise ManualRejected(503, UNAVAILABLE)
        return _held_operation(
            connection, order, platform_order_row_id, operation, manual, reservation_ttl_seconds
        )
    finally:
        _finish(connection)


def _held_operation(
    connection: Connection,
    order: _Order,
    platform_order_row_id: str,
    operation: str,
    manual: _Manual,
    ttl_seconds: int,
) -> ManualResult:
    """第 3、4 步；第 3 步是开事务之前的普通读。"""
    replay = _replay(connection, order.tenant_id, manual)
    if replay is not None:
        connection.rollback()
        return replay
    channel = _read_channel(connection, order)
    current = connection.execute(
        select(PlatformOrder.stage, PlatformOrder.ready_at, PlatformOrder.attention).where(
            PlatformOrder.tenant_id == order.tenant_id,
            PlatformOrder.platform_order_row_id == platform_order_row_id,
        )
    ).one()
    ready_at_set = current.ready_at is not None
    _check_unprocessed(
        connection, order, current.stage, ready_at_set, exempt_blocked=operation != CLOSE
    )
    problem = _operation_problem(operation, current.stage, ready_at_set, current.attention)
    if problem is not None:
        raise _state_conflict(problem, stage=current.stage, attention=current.attention)

    payload: dict = {}
    if operation == RESUME:
        lines = _read_lines(connection, order.tenant_id, platform_order_row_id)
        payload = {"lines": [_created_shape(line) for line in lines]}
    action = _OPERATION_ACTIONS[operation]
    event = _Event(
        event_row_id=new_id(EVENT_ID_PREFIX),
        action=action,
        payload=parse_payload(action, payload),
        received_at=None,  # 写入收件箱时取数据库时间
        source=MANUAL_SOURCE,
        credential_id=manual.credential_id,
    )
    manual = replace(manual, payload=payload)
    # 结束读隐式开的事务：之后照 process_order 的第 3 步。
    connection.rollback()

    def prepare():
        if operation == RESUME:
            return _prepare_resume(
                connection, order, channel, platform_order_row_id, ready=ready_at_set
            )
        return _prepare(connection, order, channel, event)

    def decide(stored: _Event, prepared, events: list[SecurityEventRecord]) -> str:
        return _decide_held(
            connection, order, channel, stored, prepared, ttl_seconds, events, operation, manual
        )

    return _run_manual(connection, order, manual, event, prepare, decide)


def _check_unprocessed(
    connection: Connection, order: _Order, stage: str, ready_at_set: bool, *, exempt_blocked: bool
) -> None:
    """这个订单有别的未处理事件 409 events_pending。exempt_blocked 为真时，按当前状态
    classify 为 blocked 的不算（held 订单留着的 shipped、return_received，算进去订单就解不开）。
    """
    actions = connection.execute(
        select(PlatformEvent.action).where(
            *_order_events_where(order), PlatformEvent.applied_at.is_(None)
        )
    ).scalars()
    for action in actions:
        blocked = classify(stage, action, ready_at_set).outcome is Outcome.BLOCKED
        if exempt_blocked and blocked:
            continue
        raise _state_conflict(EVENTS_PENDING)


def _operation_problem(
    operation: str, stage: str, ready_at_set: bool, attention: str | None
) -> str | None:
    """各操作的前提不满足时返回 details.reason，满足为 None。"""
    if operation == RETRY:
        if stage != HELD or not ready_at_set or attention == UNMAPPED:
            return NOT_RETRYABLE
    elif operation == RESUME:
        if stage != HELD or attention != UNMAPPED:
            return NOT_UNMAPPED
    elif stage != HELD:
        return NOT_HELD
    return None


@dataclass(frozen=True)
class _StoredLine:
    """普通读到的平台订单行（继续处理用）。"""

    platform_line_id: str
    platform_item_id: str
    platform_model_id: str
    quantity: int
    cancelled_qty: int
    sku_id: str | None


def _read_lines(
    connection: Connection, tenant_id: str, platform_order_row_id: str
) -> list[_StoredLine]:
    """普通读这个平台订单的全部订单行，按 platform_line_id 升序。"""
    statement = (
        select(
            PlatformOrderLine.platform_line_id,
            PlatformOrderLine.platform_item_id,
            PlatformOrderLine.platform_model_id,
            PlatformOrderLine.quantity,
            PlatformOrderLine.cancelled_qty,
            PlatformOrderLine.sku_id,
        )
        .where(
            PlatformOrderLine.tenant_id == tenant_id,
            PlatformOrderLine.platform_order_row_id == platform_order_row_id,
        )
        .order_by(PlatformOrderLine.platform_line_id)
    )
    return [_StoredLine(*row) for row in connection.execute(statement)]


def _created_shape(line: _StoredLine) -> dict:
    """收件箱行 payload 里的一行：quantity 为原件数（只作去重与审计，记账按剩余件数）。"""
    return {
        "platform_line_id": line.platform_line_id,
        "platform_item_id": line.platform_item_id,
        "platform_model_id": line.platform_model_id,
        "quantity": line.quantity,
    }


@dataclass(frozen=True)
class _ResumePrepared:
    """继续处理的第 3 步：要解析的行（sku_id 为空、剩余件数大于 0，按 platform_line_id 升序）
    与预建的结果（skus 为这些行解析出的 SKU）。
    """

    unmapped: tuple[CreatedLine, ...]
    prepared: _Prepared


def _prepare_resume(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    platform_order_row_id: str,
    *,
    ready: bool,
) -> _ResumePrepared:
    """普通读解析要补映射的行，仍有解析不到的 409 still_unmapped（什么也没写）；
    都解析到时按结果预建（ready 为真时连同确认销售的合并去向）。
    """
    lines = _read_lines(connection, order.tenant_id, platform_order_row_id)
    unmapped = tuple(
        CreatedLine(
            line.platform_line_id, line.platform_item_id, line.platform_model_id, line.quantity
        )
        for line in lines
        if line.sku_id is None and line.quantity - line.cancelled_qty > 0
    )
    skus = _resolve_listings(connection, order, unmapped, share=False)
    missing = sorted(line_id for line_id, sku_id in skus.items() if sku_id is None)
    if missing:
        connection.rollback()
        raise _state_conflict(STILL_UNMAPPED, platform_line_ids=missing)
    settled = {line.sku_id for line in lines if line.sku_id is not None}
    sku_ids = sorted(settled | set(skus.values()))
    prepared = _prebuild(connection, order, channel, skus, sku_ids, ready=ready)
    return _ResumePrepared(unmapped, prepared)


def _decide_held(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    event: _Event,
    prepared,
    ttl_seconds: int,
    events: list[SecurityEventRecord],
    operation: str,
    manual: _Manual,
) -> str:
    """写了收件箱行的事务里：锁平台订单、再判前提、处理并写 applied_at；
    返回 _DONE、_RESOLVE_AGAIN（只有 resume）。命令抛的 RedoCommand 原样抛出。
    """
    platform_order = connection.execute(
        select(
            PlatformOrder.platform_order_row_id,
            PlatformOrder.order_ref,
            PlatformOrder.stage,
            PlatformOrder.ready_at,
            PlatformOrder.attention,
        )
        .where(*_order_where(order))
        .with_for_update()
    ).one()
    stage, attention = platform_order.stage, platform_order.attention
    problem = _operation_problem(operation, stage, platform_order.ready_at is not None, attention)
    if problem is not None:
        # 订单锁下不该变；变了就照开事务之前的判法回答，整笔回滚。
        raise _state_conflict(problem, stage=stage, attention=attention)

    if operation == RETRY:
        outcome = _apply_retry(
            connection, order, channel, event, platform_order, prepared, ttl_seconds, manual, events
        )
    elif operation == RESUME:
        outcome = _apply_resume(
            connection, order, channel, event, platform_order, prepared, ttl_seconds, manual, events
        )
    else:
        outcome = _apply_close(connection, order, channel, event, platform_order, manual)
    if outcome == _RESOLVE_AGAIN:
        return _RESOLVE_AGAIN
    result, result_code = outcome
    _mark_applied(connection, order, event, result, result_code)
    return _DONE


def _clear_attention(connection: Connection, order: _Order) -> None:
    connection.execute(
        update(PlatformOrder)
        .where(*_order_where(order))
        .values(attention=None, attention_code=None, updated_at=NOW)
    )


def _apply_retry(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    event: _Event,
    platform_order,
    prepared: _Prepared,
    ttl_seconds: int,
    manual: _Manual,
    events: list[SecurityEventRecord],
) -> tuple[str, str | None]:
    """待处理重试：照进入待发货再做一次（ready_at 已记、不改）。成功且没有缺陷时清空 attention
    与 attention_code；带缺陷的成功照进入待发货写 defect，被拒照它改写、留在 held。
    """
    actor = manual.actor
    result, result_code = _apply_ready(
        connection, order, channel, event, platform_order, prepared, ttl_seconds, actor, events
    )
    if result == APPLIED and result_code is None:
        _clear_attention(connection, order)
    return result, result_code


def _apply_resume(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    event: _Event,
    platform_order,
    resume: _ResumePrepared,
    ttl_seconds: int,
    manual: _Manual,
    events: list[SecurityEventRecord],
) -> tuple[str, str | None] | str:
    """映射补上后继续处理（§3.1、0.24）：两段要用的行照全局锁序一次取齐——平台订单之后
    订单行 → （ready_at 已记时）池行 FOR SHARE → 预建时的余额行（连同合并去向）→
    pool_allocations 行 → 这个入口的配额行 → 平台商品 FOR SHARE，SKU 都按升序；复核解析与
    预建时不同返回 _RESOLVE_AGAIN。然后给补上映射的行写
    sku_id、按剩余件数扣配额、加 pending、减 manual_confirmed_quota，清空 attention、阶段回到
    unpaid；ready_at 已记的再照进入待发货做一次（它再锁的行都已持有）。
    """
    prepared = resume.prepared
    lines = _lock_order_lines(connection, order.tenant_id, platform_order.platform_order_row_id)
    wanted = sorted(
        line_id
        for line_id, line in lines.items()
        if line.sku_id is None and line.quantity - line.cancelled_qty > 0
    )
    if wanted != sorted(line.platform_line_id for line in resume.unmapped):
        return _RESOLVE_AGAIN
    ready = platform_order.ready_at is not None
    # 剩余件数大于 0 的行的 SKU（补上映射的取解析出的）：待发货要锁、要预留的就是它们。
    sku_ids = sorted(
        {
            line.sku_id or prepared.skus[line_id]
            for line_id, line in lines.items()
            if line.quantity - line.cancelled_qty > 0
        }
    )
    if ready:
        if prepared.commit_skus is None:
            raise RuntimeError("resume with ready_at was prepared without its commit skus")
        # 余额行锁预建时的整个集合（连同合并去向），确认销售之后再锁的余额行都已持有。
        balance_ids = sorted(prepared.commit_skus.prepared | set(sku_ids))
        _lock_pool(connection, order, channel)
        lock_balance_rows(connection, order.tenant_id, channel.pool_id, balance_ids)
        _lock_pool_allocations(connection, order, channel, sku_ids)
    allocations = _lock_allocations(connection, order, sku_ids)
    if _resolve_listings(connection, order, resume.unmapped, share=True) != prepared.skus:
        return _RESOLVE_AGAIN
    if ready:
        _lock_listings(connection, order, sku_ids)

    changed: set[str] = set()
    for line_id in sorted(prepared.skus):
        sku_id = prepared.skus[line_id]
        line = lines[line_id]
        # 之前已取消的件数不扣配额、不计 pending。
        remaining = line.quantity - line.cancelled_qty
        allocation = allocations[sku_id]
        taken, allocation.quota = take_quota(remaining, allocation.quota)
        allocation.pending += remaining
        # 0.24：继续处理补做的新订单同样让卖家后台的显示量减（§3.2）。
        if allocation.manual_confirmed_quota is not None:
            allocation.manual_confirmed_quota -= min(remaining, allocation.manual_confirmed_quota)
        changed.add(sku_id)
        connection.execute(
            update(PlatformOrderLine)
            .where(
                PlatformOrderLine.tenant_id == order.tenant_id,
                PlatformOrderLine.platform_order_row_id == platform_order.platform_order_row_id,
                PlatformOrderLine.platform_line_id == line_id,
            )
            .values(sku_id=sku_id, quota_taken=taken)
        )
    for sku_id in sorted(changed):
        allocation = allocations[sku_id]
        connection.execute(
            update(ChannelAllocation)
            .where(
                ChannelAllocation.tenant_id == order.tenant_id,
                ChannelAllocation.channel_id == order.channel_id,
                ChannelAllocation.sku_id == sku_id,
            )
            .values(
                quota=allocation.quota,
                pending=allocation.pending,
                manual_confirmed_quota=allocation.manual_confirmed_quota,
                updated_at=NOW,
            )
        )
    connection.execute(
        update(PlatformOrder)
        .where(*_order_where(order))
        .values(stage=UNPAID, attention=None, attention_code=None, updated_at=NOW)
    )
    if not ready:
        return APPLIED, None
    actor = manual.actor
    return _apply_ready(
        connection, order, channel, event, platform_order, prepared, ttl_seconds, actor, events
    )


def _apply_close(
    connection: Connection,
    order: _Order,
    channel: _Channel,
    event: _Event,
    platform_order,
    manual: _Manual,
) -> tuple[str, str | None]:
    """关闭平台已取消的待处理单：照扣数之前的取消取消全部剩余件数（held 一件也不加回），
    同一事务写一条 held_order_closed 运营日志（request_id 为收件箱行的 event_row_id）。
    """
    outcome = _apply_cancelled(connection, order, channel, event.payload, platform_order)
    stage = connection.execute(select(PlatformOrder.stage).where(*_order_where(order))).scalar_one()
    row_id = platform_order.platform_order_row_id
    actor = manual.actor
    connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=order.tenant_id,
            action=HELD_ORDER_CLOSED,
            object_type=PLATFORM_ORDER_OBJECT,
            object_id=row_id,
            before={"platform_order_row_id": row_id, "stage": platform_order.stage},
            after={"platform_order_row_id": row_id, "stage": stage},
            reason=None,
            credential_id=manual.credential_id,
            actor_ref=None if actor is None else actor.ref,
            actor_role=None if actor is None else actor.role,
            request_id=event.event_row_id,
        )
    )
    return outcome


# --- 改正事件（§5.10“改正事件”、第 6 步“已确认之后”，Q-104） ---


# 422 的 details.field：payload 不合这个动作的格式（接口层不知道动作，在这里判）。
PAYLOAD_FIELD = "payload"


def process_correction(
    engine: Engine,
    *,
    tenant_id: str,
    platform_order_row_id: str,
    corrects_event_row_id: str,
    payload,
    manual_key: str,
    request_hash: str,
    credential_id: str,
    actor_ref: str | None,
    actor_role: str | None,
    no_platform_id: bool,
    confirm_possible_duplicate: bool,
    reservation_ttl_seconds: int,
) -> ManualResult:
    """后台对一个已确认订单上记了 attention 的交运、取消或退货验收提交改正事件：写一条 source
    为 manual、corrects_event_row_id 指向被改正事件的收件箱行，与处理同一个事务。

    锁、提交键去重、事务与重做同 process_manual_event（共用 _run_manual），不受
    auto_events_exist 限制。参数不合规抛 ValueError；被拒抛 ManualRejected，什么也没写；
    数据库错误与程序异常整笔回滚后原样抛出。先后：
    1. 在没有打开事务的连接上普通读平台订单行，不存在（或属于别的租户）404，读完结束事务；
       再用它的入口与平台订单号取订单锁，取不到 503 UNAVAILABLE；
    2. 锁下按提交键去重（同 process_manual_event 第 2 步）；
    3. 普通读订单与被改正的事件、指向它的改正事件，照 correction_conflict 判前提（409
       not_committed 带 stage、attention_cleared、not_correctable 带 event_row_id、
       already_corrected 带 corrected_by）；这个订单有任何未处理事件 409 events_pending。
       不看被改正的事件当时在哪个阶段处理（扣数之前记了 attention 的取消也能改正）；
    4. 动作取被改正事件的；payload 不合这个动作的格式 422（field payload），cancelled 不带
       lines 422（field lines），单据 ID 与“平台没有给 ID”照已确认的订单判（同人工登记），
       勾选而没确认时判可能重复（409 POSSIBLE_DUPLICATE）；
    5. 照 process_order 的第 3 步预建，开事务写收件箱行，锁住平台订单再判一次 stage 与
       attention（清除待处理标记不取订单锁），不满足时整笔回滚、照第 3 步回答；然后与同一动作的
       人工事件一样处理（_decide）。改正事件不清除订单的 attention 与 attention_code。
    """
    _check_ttl(reservation_ttl_seconds)
    for field, flag in (
        ("no_platform_id", no_platform_id),
        ("confirm_possible_duplicate", confirm_possible_duplicate),
    ):
        if type(flag) is not bool:
            raise ValueError(f"{field} must be a boolean, got {flag!r}")
    for field, value in (
        ("platform_order_row_id", platform_order_row_id),
        ("corrects_event_row_id", corrects_event_row_id),
        ("manual_key", manual_key),
        ("request_hash", request_hash),
        ("credential_id", credential_id),
    ):
        if not isinstance(value, str) or not value:
            raise ValueError(f"invalid {field}: {value!r}")
    if (actor_ref is None) != (actor_role is None):
        raise ValueError("actor_ref and actor_role are given together")
    manual = _Manual(
        payload=payload,
        manual_key=manual_key,
        request_hash=request_hash,
        credential_id=credential_id,
        actor=None if actor_ref is None else Actor(actor_ref, actor_role),
        no_platform_id=no_platform_id,
        corrects_event_row_id=corrects_event_row_id,
    )
    connection = engine.connect()
    try:
        located = connection.execute(
            select(PlatformOrder.channel_id, PlatformOrder.platform_order_id).where(
                PlatformOrder.tenant_id == tenant_id,
                PlatformOrder.platform_order_row_id == platform_order_row_id,
            )
        ).first()
        # 结束读隐式开的事务：之后的读在取到锁之后才建立快照。
        connection.rollback()
        if located is None:
            raise ManualRejected(404, PLATFORM_ORDER_NOT_FOUND)
        order = _Order(tenant_id, located.channel_id, located.platform_order_id)
        name = order_lock_name(
            engine.url.database or "", tenant_id, order.channel_id, order.platform_order_id
        )
        if not _acquire(connection, name):
            raise ManualRejected(503, UNAVAILABLE)
        return _correct(
            connection,
            order,
            platform_order_row_id,
            manual,
            confirm_possible_duplicate,
            reservation_ttl_seconds,
        )
    finally:
        _finish(connection)


def _correct(
    connection: Connection,
    order: _Order,
    platform_order_row_id: str,
    manual: _Manual,
    confirm_possible_duplicate: bool,
    ttl_seconds: int,
) -> ManualResult:
    """第 2–5 步；第 2–4 步是开事务之前的普通读。"""
    replay = _replay(connection, order.tenant_id, manual)
    if replay is not None:
        connection.rollback()
        return replay
    channel = _read_channel(connection, order)
    current = connection.execute(
        select(PlatformOrder.stage, PlatformOrder.ready_at, PlatformOrder.attention).where(
            PlatformOrder.tenant_id == order.tenant_id,
            PlatformOrder.platform_order_row_id == platform_order_row_id,
        )
    ).one()
    action = _check_correctable(connection, order, current.stage, current.attention, manual)
    _check_unprocessed(
        connection, order, current.stage, current.ready_at is not None, exempt_blocked=False
    )
    event = _correction_event(connection, order, action, manual, confirm_possible_duplicate)
    # 结束读隐式开的事务：之后照 process_order 的第 3 步。
    connection.rollback()

    def prepare() -> _Prepared:
        return _prepare(connection, order, channel, event)

    def decide(stored: _Event, prepared: _Prepared, events: list[SecurityEventRecord]):
        locked = connection.execute(
            select(PlatformOrder.stage, PlatformOrder.attention)
            .where(*_order_where(order))
            .with_for_update()
        ).one()
        # 清除待处理标记（CORE-TASK-153）不取订单锁，可能在第 3 步之后把 attention 清空；
        # 变了就照第 3 步回答，整笔回滚。
        if locked.stage != COMMITTED:
            raise _state_conflict(NOT_COMMITTED, stage=locked.stage)
        if not locked.attention:
            raise _state_conflict(ATTENTION_CLEARED)
        return _decide(
            connection,
            order,
            channel,
            stored,
            prepared,
            ttl_seconds,
            events,
            actor=manual.actor,
            no_platform_id=manual.no_platform_id,
        )

    return _run_manual(connection, order, manual, event, prepare, decide)


def _check_correctable(
    connection: Connection, order: _Order, stage: str, attention: str | None, manual: _Manual
) -> str:
    """第 3 步的前提表（events_pending 之外）；满足时返回被改正事件的动作。"""
    target_row_id = manual.corrects_event_row_id
    target = connection.execute(
        select(
            PlatformEvent.channel_id,
            PlatformEvent.platform_order_id,
            PlatformEvent.action,
            PlatformEvent.result,
        ).where(
            PlatformEvent.tenant_id == order.tenant_id,
            PlatformEvent.event_row_id == target_row_id,
        )
    ).first()
    found = (
        target is not None
        and target.channel_id == order.channel_id
        and target.platform_order_id == order.platform_order_id
    )
    corrected_by = connection.execute(
        select(PlatformEvent.event_row_id).where(
            PlatformEvent.tenant_id == order.tenant_id,
            PlatformEvent.corrects_event_row_id == target_row_id,
        )
    ).scalar_one_or_none()
    reason = correction_conflict(
        stage=stage,
        attention=attention,
        target_found=found,
        target_action=target.action if found else None,
        target_result=target.result if found else None,
        corrected_by=corrected_by,
    )
    if reason == NOT_COMMITTED:
        raise _state_conflict(reason, stage=stage)
    if reason == NOT_CORRECTABLE:
        raise _state_conflict(reason, event_row_id=target_row_id)
    if reason == ALREADY_CORRECTED:
        raise _state_conflict(reason, corrected_by=corrected_by)
    if reason is not None:
        raise _state_conflict(reason)
    return target.action


def _correction_event(
    connection: Connection,
    order: _Order,
    action: str,
    manual: _Manual,
    confirm_possible_duplicate: bool,
) -> _Event:
    """第 4 步：按这里的先后判内容，先不满足的那一项定 field；返回要写的事件。"""
    no_platform_id = manual.no_platform_id
    try:
        parsed = parse_payload(
            action, manual.payload, manual_no_id=no_platform_id and action == CANCELLED
        )
    except ValueError:
        raise _invalid(PAYLOAD_FIELD) from None
    if action == CANCELLED and parsed.lines is None:
        # 取消要带各行的件数（§5.10“改正事件”）。
        raise _invalid(LINES)
    event = _Event(
        event_row_id=new_id(EVENT_ID_PREFIX),
        action=action,
        payload=parsed,
        received_at=None,  # 写入收件箱时取数据库时间
        source=MANUAL_SOURCE,
        credential_id=manual.credential_id,
    )
    _check_document_id(connection, order, event, COMMITTED, no_platform_id)
    if no_platform_id and not confirm_possible_duplicate:
        _check_possible_duplicates(connection, order, event, manual.payload)
    return event
