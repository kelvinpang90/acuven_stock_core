"""补拉的服务（docs/PLATFORM_CHANNELS.md 第 3 节补拉、6.2 第 5 条接管点；契约 0.22 §5.10
第 4 步越阶段补拉，0.25 §5.10 引用格式第 2 条）。

- pull_channel：按更新时间补拉一个入口的订单，整个区间写进收件箱之后推游标；返回 pulled、
  partial、not_allowed 或 failed。发布前“补拉到当前时刻”由发布作业以 to_now 为真调它
  （CORE-TASK-121）。
- pull_due_orders：逐单补拉越过阶段的订单（next_pull_at 到期的平台订单，与收件箱里有未处理
  事件、还没有平台订单的订单），按 backoff_minutes 退避。
- PullRunner.run_round：作业 platform-order-pull 的一轮。不取作业锁（契约 §8.6 第 4 条只给
  刷新令牌与发布取锁），重复补拉只会被去重键挡住；挂作业由 CORE-TASK-119 做。

拆动作用 app/domain/platform_pull.py，起丢点用 platform_intake.takeover_cut，写收件箱用
record_auto_event（source 为 pull，每个事件自己一笔短事务、按去重键幂等）。设计第 3 节写的是
游标与写收件箱同一事务；这里先写事件、再用单独的短事务推游标，中途被杀只会重拉一遍（补的）。

切换模式的检测：每个订单写之前普通读连接行，mode 不是 auto、或 mode_changed_at 与开始时读到的
不同就停下。只比游标挡不住从自动切到人工又切回（切回时游标可能恢复成同一个值），开始时读到的
接管点已过时，照它丢会把人工期里登记过的事件再写一遍。

平台只在事务外调；日志里不带令牌、payload 与平台返回的原文，异常只经 describe_error 记。
"""

import logging
from collections.abc import Mapping, MutableMapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, NamedTuple

from sqlalchemy import (
    Connection,
    DateTime,
    Engine,
    and_,
    func,
    literal_column,
    select,
    tuple_,
    update,
)

from app.domain.catalog import ACTIVE
from app.domain.channels import PLATFORM
from app.domain.platform_auth import JOB_INTERVALS, ORDER_PULL_JOB, backoff_minutes, pull_allowed
from app.domain.platform_cipher import ACCESS, TokenDecryptError, decrypt_token
from app.domain.platform_pull import (
    DEFAULT_LAG,
    PulledEvent,
    drop_before_takeover,
    pull_window,
    snapshot_events,
)
from app.models.catalog import NOW
from app.models.inventory import SalesChannel
from app.models.platform import PlatformEvent, PlatformOrder
from app.models.platform_ops import AUTO, PlatformConnection
from app.platforms.base import (
    AuthFailed,
    AuthRevoked,
    OrderSnapshot,
    PlatformAdapter,
    PlatformError,
    ShopAuth,
    describe_error,
)
from app.services.platform_config import PlatformSecrets
from app.services.platform_connections import AUTH_FAILED, REVOKED, mark_connection_failed
from app.services.platform_events import PULL, record_auto_event
from app.services.platform_intake import takeover_cut

# pull_channel 的结果。
PULLED = "pulled"
PARTIAL = "partial"  # 区间被 max_span 截短，没拉到当前时刻
NOT_ALLOWED = "not_allowed"
FAILED = "failed"

# 作业周期（设计第 3 节“周期按平台限流定”，V-08 核实前先定 2 分钟，补的）。
INTERVAL = JOB_INTERVALS[ORDER_PULL_JOB]
# 游标最多推到数据库时间减这么久：to_now 拉到的最后一分钟下一轮再拉一遍，
# 免得漏掉平台晚写进来的更新，重复的被去重键挡住。
CURSOR_LAG = DEFAULT_LAG
# 逐单补拉还没有平台订单的订单时先取的个数，去掉在退避中的再取前 limit 个。
UNORDERED_SCAN = 500
# memo 的上限，超过时删最早记下的（补的）。
MEMO_LIMIT = 10000
# 清理 memo 时一次查的订单数。
_MEMO_BATCH = 500

_DB_NOW = literal_column("CURRENT_TIMESTAMP(6)", DateTime())

# 写到 app.api 的子日志器：app/api/requests.py 给 app.api 挂了输出，生产上看得到。
_log = logging.getLogger("app.api.platform_pull")


# --- 入口与连接 ---


@dataclass(frozen=True)
class _Channel:
    """开始时读到的一个 platform 入口与它的连接。"""

    tenant_id: str
    channel_id: str
    platform: str
    platform_shop_id: str
    mode: str
    status: str
    capabilities: Any
    mode_changed_at: datetime
    takeover_at: datetime | None
    pull_cursor: datetime | None
    access_token_ciphertext: bytes | None
    refresh_token_ciphertext: bytes | None

    def allowed(self) -> bool:
        capabilities = self.capabilities if isinstance(self.capabilities, dict) else {}
        return pull_allowed(self.mode, self.status, capabilities)


_CHANNEL_COLUMNS = (
    SalesChannel.tenant_id,
    SalesChannel.channel_id,
    SalesChannel.platform,
    SalesChannel.platform_shop_id,
    PlatformConnection.mode,
    PlatformConnection.status,
    PlatformConnection.capabilities,
    PlatformConnection.mode_changed_at,
    PlatformConnection.takeover_at,
    PlatformConnection.pull_cursor,
    PlatformConnection.access_token_ciphertext,
    PlatformConnection.refresh_token_ciphertext,
)


def _channels_statement():
    """active 的 platform 入口连同连接行。"""
    return (
        select(*_CHANNEL_COLUMNS)
        .select_from(SalesChannel)
        .join(
            PlatformConnection,
            and_(
                PlatformConnection.tenant_id == SalesChannel.tenant_id,
                PlatformConnection.channel_id == SalesChannel.channel_id,
            ),
        )
        .where(SalesChannel.kind == PLATFORM, SalesChannel.status == ACTIVE)
    )


def _read_channel(connection: Connection, tenant_id: str, channel_id: str) -> _Channel | None:
    statement = _channels_statement().where(
        SalesChannel.tenant_id == tenant_id, SalesChannel.channel_id == channel_id
    )
    row = connection.execute(statement).first()
    return None if row is None else _Channel(*row)


def _allowed_channels(engine: Engine, adapters: Mapping[str, PlatformAdapter]) -> list[_Channel]:
    """满足 pull_allowed、有适配器的 active platform 入口，按租户、入口升序。"""
    statement = _channels_statement().order_by(SalesChannel.tenant_id, SalesChannel.channel_id)
    with engine.connect() as connection:
        channels = [_Channel(*row) for row in connection.execute(statement)]
    return [
        channel
        for channel in channels
        if channel.allowed() and adapters.get(channel.platform) is not None
    ]


def _connection_where(channel: _Channel):
    return (
        PlatformConnection.tenant_id == channel.tenant_id,
        PlatformConnection.channel_id == channel.channel_id,
    )


def _db_now(connection: Connection) -> datetime:
    return connection.execute(select(_DB_NOW)).scalar_one()


def _fail(engine: Engine, channel: _Channel, status: str) -> None:
    """按 mark_connection_failed 改状态并告警；refresh 密文比开始时读到的那一份，
    免得把这期间重新授权的连接标成失败。
    """
    with engine.begin() as connection:
        changed = mark_connection_failed(
            connection,
            tenant_id=channel.tenant_id,
            channel_id=channel.channel_id,
            status=status,
            expected_refresh_ciphertext=channel.refresh_token_ciphertext,
        )
    _log.warning(
        "order pull %s/%s: connection %s (changed=%s)",
        channel.tenant_id,
        channel.channel_id,
        status,
        changed,
    )


def _shop_auth(engine: Engine, key: bytes, channel: _Channel) -> ShopAuth | None:
    """解密 access 令牌；解不开时把连接改为 auth_failed，返回 None。"""
    try:
        access_token = decrypt_token(
            key,
            channel.access_token_ciphertext,
            tenant_id=channel.tenant_id,
            channel_id=channel.channel_id,
            kind=ACCESS,
        )
    except TokenDecryptError:
        _log.warning(
            "order pull %s/%s: access token cannot be decrypted",
            channel.tenant_id,
            channel.channel_id,
        )
        _fail(engine, channel, AUTH_FAILED)
        return None
    return ShopAuth(shop_id=channel.platform_shop_id, access_token=access_token)


def _platform_failed(engine: Engine, channel: _Channel, exc: PlatformError) -> bool:
    """调平台失败：AuthRevoked 与 AuthFailed 改连接状态并告警，返回真；其余只记日志。"""
    _log.warning("order pull %s/%s: %s", channel.tenant_id, channel.channel_id, describe_error(exc))
    if isinstance(exc, AuthRevoked):
        _fail(engine, channel, REVOKED)
        return True
    if isinstance(exc, AuthFailed):
        _fail(engine, channel, AUTH_FAILED)
        return True
    return False


# --- 写一个订单的动作 ---


def _split(channel: _Channel, snapshot: OrderSnapshot) -> list[PulledEvent] | None:
    """拆出快照的动作；拆不开（适配器的缺陷）记日志、返回 None，调用方跳过这个订单。"""
    try:
        if not isinstance(snapshot.platform_order_id, str):
            raise ValueError("invalid platform_order_id")
        return snapshot_events(snapshot)
    except ValueError:
        _log.warning(
            "pulled order skipped: snapshot cannot be split (tenant_id=%s, channel_id=%s)",
            channel.tenant_id,
            channel.channel_id,
        )
        return None


def _order_cut(
    engine: Engine, channel: _Channel, platform_order_id: str
) -> tuple[bool, datetime | None]:
    """写一个订单之前在一笔短事务里普通读连接行：仍为 auto、mode_changed_at 仍是开始时
    读到的值时返回 (真, 这个订单的起丢点)，否则 (假, None)。起丢点按这一次读到的 takeover_at 算。
    """
    statement = select(
        PlatformConnection.mode, PlatformConnection.mode_changed_at, PlatformConnection.takeover_at
    ).where(*_connection_where(channel))
    with engine.connect() as connection:
        row = connection.execute(statement).first()
        if row is None or row.mode != AUTO or row.mode_changed_at != channel.mode_changed_at:
            return False, None
        cut = takeover_cut(
            connection, channel.tenant_id, channel.channel_id, platform_order_id, row.takeover_at
        )
    return True, cut


def _record_order(
    engine: Engine, channel: _Channel, platform_order_id: str, events: list[PulledEvent]
) -> bool:
    """丢掉起丢点之前的动作，其余逐个 record_auto_event；返回假为要停下
    （这期间切换过模式、连接被切回人工或入口停用）。单个事件不合格记日志、跳过这一个。
    """
    still_auto, cut = _order_cut(engine, channel, platform_order_id)
    if not still_auto:
        return False
    for event in drop_before_takeover(events, cut):
        try:
            written = record_auto_event(
                engine,
                channel.tenant_id,
                channel.channel_id,
                platform_order_id,
                event.platform_line_id,
                event.action,
                event.event_key,
                PULL,
                event.payload,
            )
        except ValueError:
            _log.warning(
                "pulled event skipped: invalid shape (tenant_id=%s, channel_id=%s, action=%r)",
                channel.tenant_id,
                channel.channel_id,
                event.action,
            )
            continue
        if not written:
            return False
    return True


def _log_stopped(channel: _Channel) -> None:
    _log.info(
        "order pull %s/%s stopped: mode changed or channel deactivated meanwhile",
        channel.tenant_id,
        channel.channel_id,
    )


# --- 按更新时间补拉 ---


def _advance_cursor(engine: Engine, channel: _Channel, start: datetime, end: datetime) -> bool:
    """整个区间写完之后推游标；返回假为这期间切换过模式（不推）。

    短事务 FOR UPDATE 连接行：mode 仍为 auto、mode_changed_at 与 pull_cursor 都仍是开始时
    读到的值才把 pull_cursor 推到区间终点与数据库时间减 1 分钟中较早的那个，但不早于区间起点
    （即原游标，原游标为空时为接管点或往回 12 小时），last_synced_at 设为数据库时间。
    只是游标被同时运行的另一次补拉推过了时返回真、不推：事件已写，游标由那一次推。
    """
    statement = (
        select(
            PlatformConnection.mode,
            PlatformConnection.mode_changed_at,
            PlatformConnection.pull_cursor,
            _DB_NOW.label("now"),
        )
        .where(*_connection_where(channel))
        .with_for_update()
    )
    with engine.begin() as connection:
        row = connection.execute(statement).first()
        if row is None or row.mode != AUTO or row.mode_changed_at != channel.mode_changed_at:
            return False
        if row.pull_cursor != channel.pull_cursor:
            return True
        cursor = max(min(end, row.now - CURSOR_LAG), start)
        connection.execute(
            update(PlatformConnection)
            .where(*_connection_where(channel))
            .values(pull_cursor=cursor, last_synced_at=NOW, updated_at=NOW)
        )
    return True


def pull_channel(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    secrets: PlatformSecrets,
    tenant_id: str,
    channel_id: str,
    *,
    to_now: bool = False,
) -> str:
    """按更新时间补拉一个入口（设计第 3 节）：返回 PULLED、PARTIAL、NOT_ALLOWED 或 FAILED。

    入口不是 active 的 platform 入口、连接不满足 pull_allowed、没有适配器或主密钥未配置为
    NOT_ALLOWED，不调平台。access 令牌解不开改为 auth_failed、FAILED。区间用 pull_window
    （now 为数据库时间，lag 平常为 1 分钟，to_now 为真时为 0），为 None 时 PULLED。
    分页拉，每个快照拆动作、丢掉起丢点之前的、逐个写收件箱；拆不开的订单记日志、跳过。
    中途切换过模式或入口停用时停下、不推游标、NOT_ALLOWED。整个区间写完再推游标；
    区间被截短时 PARTIAL。AuthRevoked、AuthFailed 改连接状态并告警，其余失败只记日志，
    都不推游标、FAILED，下一轮从原游标重拉。
    """
    with engine.connect() as connection:
        channel = _read_channel(connection, tenant_id, channel_id)
        now = _db_now(connection)
    if channel is None or not channel.allowed():
        return NOT_ALLOWED
    adapter = adapters.get(channel.platform)
    key = secrets.token_key
    if adapter is None or key is None:
        return NOT_ALLOWED
    auth = _shop_auth(engine, key, channel)
    if auth is None:
        return FAILED
    lag = timedelta(0) if to_now else DEFAULT_LAG
    window = pull_window(channel.pull_cursor, channel.takeover_at, now, lag=lag)
    if window is None:
        return PULLED
    start, end, truncated = window

    page_token = None
    while True:
        try:
            page = adapter.pull_orders(auth, start, end, page_token)
        except PlatformError as exc:
            _platform_failed(engine, channel, exc)
            return FAILED
        for snapshot in page.orders:
            events = _split(channel, snapshot)
            if events is None:
                continue
            if not _record_order(engine, channel, snapshot.platform_order_id, events):
                _log_stopped(channel)
                return NOT_ALLOWED
        if page.next_page_token is None:
            break
        page_token = page.next_page_token

    if not _advance_cursor(engine, channel, start, end):
        _log_stopped(channel)
        return NOT_ALLOWED
    return PARTIAL if truncated else PULLED


# --- 逐单补拉 ---


class MemoEntry(NamedTuple):
    """还没有平台订单的订单的退避：已试次数与下次时间（数据库时间）。"""

    attempts: int
    next_at: datetime


# (tenant_id, channel_id, platform_order_id)
MemoKey = tuple[str, str, str]


@dataclass(frozen=True)
class _Due:
    channel: _Channel
    platform_order_id: str
    platform_order_row_id: str | None  # 还没有平台订单为 None，退避记在 memo


def _same_order():
    """收件箱行对上它的平台订单。"""
    return and_(
        PlatformOrder.tenant_id == PlatformEvent.tenant_id,
        PlatformOrder.channel_id == PlatformEvent.channel_id,
        PlatformOrder.platform_order_id == PlatformEvent.platform_order_id,
    )


def _prune_memo(engine: Engine, memo: MutableMapping[MemoKey, MemoEntry]) -> None:
    """从 memo 里删掉已有平台订单、或已没有未处理事件的订单。"""
    keys = list(memo)
    if not keys:
        return
    order_key = tuple_(
        PlatformEvent.tenant_id, PlatformEvent.channel_id, PlatformEvent.platform_order_id
    )
    keep: set[MemoKey] = set()
    with engine.connect() as connection:
        for offset in range(0, len(keys), _MEMO_BATCH):
            statement = (
                select(
                    PlatformEvent.tenant_id,
                    PlatformEvent.channel_id,
                    PlatformEvent.platform_order_id,
                )
                .select_from(PlatformEvent)
                .outerjoin(PlatformOrder, _same_order())
                .where(
                    PlatformEvent.applied_at.is_(None),
                    PlatformOrder.platform_order_row_id.is_(None),
                    order_key.in_(keys[offset : offset + _MEMO_BATCH]),
                )
                .distinct()
            )
            keep.update(tuple(row) for row in connection.execute(statement))
    for key in keys:
        if key not in keep:
            del memo[key]


def _due_orders(
    engine: Engine,
    channels: Mapping[tuple[str, str], _Channel],
    memo: Mapping[MemoKey, MemoEntry],
    limit: int,
) -> list[_Due]:
    """只在这些入口里找：(a) next_pull_at 不晚于数据库时间的平台订单，按 next_pull_at 升序
    至多 limit 个；(b) 收件箱里有未处理事件、还没有平台订单的订单，按最早未处理事件的
    received_at 升序先取至多 UNORDERED_SCAN 个，去掉 memo 里还没到下次时间的，再取前 limit 个。
    """
    pairs = list(channels)
    ordered_statement = (
        select(
            PlatformOrder.tenant_id,
            PlatformOrder.channel_id,
            PlatformOrder.platform_order_id,
            PlatformOrder.platform_order_row_id,
        )
        .where(
            PlatformOrder.next_pull_at <= _DB_NOW,
            tuple_(PlatformOrder.tenant_id, PlatformOrder.channel_id).in_(pairs),
        )
        .order_by(PlatformOrder.next_pull_at, PlatformOrder.platform_order_row_id)
        .limit(limit)
    )
    key = (PlatformEvent.tenant_id, PlatformEvent.channel_id, PlatformEvent.platform_order_id)
    unordered_statement = (
        select(*key)
        .select_from(PlatformEvent)
        .outerjoin(PlatformOrder, _same_order())
        .where(
            PlatformEvent.applied_at.is_(None),
            PlatformOrder.platform_order_row_id.is_(None),
            tuple_(PlatformEvent.tenant_id, PlatformEvent.channel_id).in_(pairs),
        )
        .group_by(*key)
        .order_by(func.min(PlatformEvent.received_at), *key)
        .limit(UNORDERED_SCAN)
    )
    with engine.connect() as connection:
        now = _db_now(connection)
        ordered = connection.execute(ordered_statement).all()
        unordered = connection.execute(unordered_statement).all()

    due = []
    for row in ordered:
        channel = channels[(row.tenant_id, row.channel_id)]
        due.append(_Due(channel, row.platform_order_id, row.platform_order_row_id))
    waiting = []
    for row in unordered:
        entry = memo.get((row.tenant_id, row.channel_id, row.platform_order_id))
        if entry is not None and entry.next_at > now:
            continue
        channel = channels[(row.tenant_id, row.channel_id)]
        waiting.append(_Due(channel, row.platform_order_id, None))
        if len(waiting) == limit:
            break
    return due + waiting


def _remember(engine: Engine, item: _Due, memo: MutableMapping[MemoKey, MemoEntry]) -> None:
    """还没有平台订单的订单的退避记在 memo；超过 MEMO_LIMIT 时删最早记下的。"""
    with engine.connect() as connection:
        now = _db_now(connection)
    key = (item.channel.tenant_id, item.channel.channel_id, item.platform_order_id)
    # 先删再放：最近记的排在最后，超限时先删的是最早记下的。
    previous = memo.pop(key, None)
    attempts = 0 if previous is None else previous.attempts
    memo[key] = MemoEntry(attempts + 1, now + timedelta(minutes=backoff_minutes(attempts)))
    while len(memo) > MEMO_LIMIT:
        del memo[next(iter(memo))]


def _back_off(engine: Engine, item: _Due, memo: MutableMapping[MemoKey, MemoEntry]) -> None:
    """读过一次之后退避。

    平台订单：短事务 FOR UPDATE 它，next_pull_at 仍非空时才把 pull_attempts 加 1、
    next_pull_at 设为数据库时间加 backoff_minutes(加 1 之前的 pull_attempts) 分钟；
    这期间收件箱作业已补齐、清零了的（CORE-TASK-087）不再设回去。
    """
    if item.platform_order_row_id is None:
        _remember(engine, item, memo)
        return
    where = (
        PlatformOrder.tenant_id == item.channel.tenant_id,
        PlatformOrder.platform_order_row_id == item.platform_order_row_id,
    )
    with engine.begin() as connection:
        row = connection.execute(
            select(PlatformOrder.pull_attempts, PlatformOrder.next_pull_at)
            .where(*where)
            .with_for_update()
        ).first()
        if row is None or row.next_pull_at is None:
            return
        minutes = backoff_minutes(row.pull_attempts)
        next_pull_at = literal_column(
            f"(CURRENT_TIMESTAMP(6) + INTERVAL {int(minutes)} MINUTE)", DateTime()
        )
        connection.execute(
            update(PlatformOrder)
            .where(*where)
            .values(pull_attempts=row.pull_attempts + 1, next_pull_at=next_pull_at, updated_at=NOW)
        )


def _pull_order(
    engine: Engine,
    adapter: PlatformAdapter,
    auth: ShopAuth,
    item: _Due,
    memo: MutableMapping[MemoKey, MemoEntry],
) -> bool:
    """逐单补拉一个订单；返回假为停止这个入口这一轮余下的订单。

    事务外 read_order。有快照时拆动作、丢掉起丢点之前的、写收件箱；写之前发现切换过模式
    （或写时连接被切回人工、入口停用）就不写、不退避，返回假。平台上没有这个订单、快照拆不开、
    调平台失败（Unknown、RateLimited、Rejected）都照常退避；AuthRevoked、AuthFailed 改连接状态
    并告警、不退避，返回假。
    """
    channel = item.channel
    try:
        snapshot = adapter.read_order(auth, item.platform_order_id)
    except PlatformError as exc:
        if _platform_failed(engine, channel, exc):
            return False
        _back_off(engine, item, memo)
        return True
    if snapshot is not None and snapshot.platform_order_id != item.platform_order_id:
        _log.warning(
            "pulled order skipped: snapshot of another order (tenant_id=%s, channel_id=%s)",
            channel.tenant_id,
            channel.channel_id,
        )
        snapshot = None
    if snapshot is not None:
        events = _split(channel, snapshot)
        if events is not None:
            if not _record_order(engine, channel, item.platform_order_id, events):
                _log_stopped(channel)
                return False
    _back_off(engine, item, memo)
    return True


def pull_due_orders(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    secrets: PlatformSecrets,
    memo: MutableMapping[MemoKey, MemoEntry],
    *,
    limit: int = 50,
) -> None:
    """逐单补拉越过阶段的订单（契约 §5.10 第 4 步）。

    先从 memo 里删掉已有平台订单或已没有未处理事件的订单；主密钥未配置时记一行日志、结束。
    只在满足 pull_allowed、有适配器的入口里找（_due_orders），逐个 _pull_order；一个入口的
    access 令牌解不开、平台报授权失败、或写之前发现切换过模式时，这个入口这一轮余下的订单
    都跳过，别的入口照常。memo 是作业对象上的内存字典，进程重启后从头算（补的）。
    """
    if type(limit) is not int or limit < 1:
        raise ValueError(f"limit must be a positive integer, got {limit!r}")
    _prune_memo(engine, memo)
    key = secrets.token_key
    if key is None:
        _log.info("order pull by order skipped: token key is not configured")
        return
    channels = {
        (channel.tenant_id, channel.channel_id): channel
        for channel in _allowed_channels(engine, adapters)
    }
    if not channels:
        return
    # 每个入口第一次用到时解密；为 None 的入口这一轮余下的订单跳过。
    auths: dict[tuple[str, str], ShopAuth | None] = {}
    for item in _due_orders(engine, channels, memo, limit):
        channel = item.channel
        pair = (channel.tenant_id, channel.channel_id)
        if pair not in auths:
            auths[pair] = _shop_auth(engine, key, channel)
        auth = auths[pair]
        if auth is None:
            continue
        if not _pull_order(engine, adapters[channel.platform], auth, item, memo):
            auths[pair] = None


# --- 作业 ---


class PullRunner:
    """作业 platform-order-pull；一个进程一个对象，记着还没有平台订单的订单的退避。"""

    def __init__(self) -> None:
        self._memo: dict[MemoKey, MemoEntry] = {}

    def run_round(
        self,
        engine: Engine,
        adapters: Mapping[str, PlatformAdapter],
        secrets: PlatformSecrets,
    ) -> None:
        """一轮：每个租户每个满足 pull_allowed 的 platform 入口 pull_channel，再逐单补拉。
        不取作业锁。
        """
        for channel in _allowed_channels(engine, adapters):
            result = pull_channel(engine, adapters, secrets, channel.tenant_id, channel.channel_id)
            if result != PULLED:
                _log.info("order pull %s/%s: %s", channel.tenant_id, channel.channel_id, result)
        pull_due_orders(engine, adapters, secrets, self._memo)
