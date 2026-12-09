"""库存发布的服务（docs/PLATFORM_CHANNELS.md 第 4 节只写绝对值、什么时候写、发布前先补拉、
逐个 SKU 记结果，第 5 节自动写平台暂停与待核对；契约 0.22 §3.1、§3.2，工作包 P4d 的发布部分）。

- PublishRunner.run_round：作业 platform-publish 的一轮。在专用连接上取作业锁，取不到返回
  SKIPPED（用法同 platform_connections.refresh_tokens）；挂作业由 CORE-TASK-122 做。

什么时候写（不建队列表，每轮从现状算出，补的）。对象是“SKU × 入口”上的一条平台商品，前提：
入口的连接 auto_sync_allowed；这个租户已有一次 started_at 晚于入口 mode_changed_at、跑完了的对账
（设计 6.2 第 5 条）；平台商品 active；channel_allocations 行的 review_hold 为假。
“上次落定的发布”是这条平台商品（按 listing_id）最近一条 result 为 confirmed、unsupported 或
platform_controlled 的 publish。平台卖出时自己会扣展示量，所以不拿“Q 与上次写的值不等”当触发；
满足其一就写：
(a) mode_changed_at 之后还没有落定的发布（刚切到自动，或新挂上的平台商品）；
(d) 有晚于上次落定的发布的 catalog_changes（object_type listing，改挂与解除后再挂沿用 listing_id）；
(b) 这个池这个 SKU 有晚于它的 allocation_changes（改配额或安全库存）；
(c) 这个入口这个 SKU 有晚于它的 review_hold_cleared 运营日志（object_type sku、object_id 为
    sku_id、after.channel_id 为这个入口）。
退避：上次落定的发布之后连续 n 条 failed 或 unknown 时，最后一条的 created_at 加
backoff_minutes(n − 1) 分钟之前不写。

一轮的先后：主密钥未配置记一行日志、结束。写入暂停的租户整个跳过（读与补拉由别的作业照常做）。
逐个入口：没有适配器跳过；算出要写的平台商品，没有就跳过；先 pull_channel(to_now 为真)，不是
pulled 就跳过这个入口；再对这个入口有未处理事件的订单（按最早 received_at 升序，至多
ORDERS_PER_CHANNEL 个）逐个 process_order，有锁忙也跳过这个入口（Q 还没定），停在 blocked、
missing_prior 或出错的不挡发布。然后逐个平台商品：短事务 FOR SHARE pool_allocations 行 →
channel_allocations 行 → 平台商品行（等正在改配额、改挂的事务提交），再普通读连接行、写入暂停与
数据库时间，读完即提交，不在持有行锁时调平台；事务外 write_stock 写 Q；短事务追加一行
platform_publishes，created_at 取锁内读到的数据库时间（改配额要先锁这两行，读 Q 之后才开始的
变更时间一定晚于它，仍会触发下一次写）。

结果：WriteResult 照记，platform_quantity 取平台确认的值，没给取写的值；Rejected 记 failed；
Unknown 先读回这一个规格，等于写的值记 confirmed，否则或读失败记 unknown；RateLimited 记
unknown、这个入口这一轮停下；AuthRevoked、AuthFailed 按 mark_connection_failed 改状态并告警、
这个入口这一轮停下。一个“SKU × 入口”最近连续 ALERT_AFTER 条 publish 都是 failed 或 unknown 时
记 publish_failed 告警（record_alert 去重）。

不做：读回比对与设上待核对、挂作业（CORE-TASK-122）；解除写入暂停与待核对的后台操作。
日志与告警里不带令牌与平台返回的原文，异常只经 describe_error 记类名与错误码。
"""

import logging
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import (
    Connection,
    DateTime,
    Engine,
    and_,
    func,
    insert,
    literal_column,
    select,
    text,
)
from sqlalchemy.exc import SQLAlchemyError

from app.config import Settings
from app.domain.allocations import ALLOCATION_MAX
from app.domain.catalog import ACTIVE
from app.domain.channels import PLATFORM
from app.domain.ids import new_id
from app.domain.periodic import SKIPPED
from app.domain.platform_auth import (
    AUTO,
    PUBLISH_JOB,
    auto_sync_allowed,
    backoff_minutes,
    job_lock_name,
)
from app.domain.platform_cipher import ACCESS, TokenDecryptError, decrypt_token
from app.models.catalog import CatalogChange
from app.models.inventory import SalesChannel
from app.models.platform import (
    AllocationChange,
    ChannelAllocation,
    PlatformEvent,
    PoolAllocation,
    SkuListing,
)
from app.models.platform_ops import (
    PUBLISH,
    PlatformConnection,
    PlatformOpsLog,
    PlatformPublish,
    PlatformWritePause,
    ReconciliationRun,
)
from app.platforms.base import (
    CONFIRMED,
    PLATFORM_CONTROLLED,
    UNSUPPORTED,
    AuthFailed,
    AuthRevoked,
    PlatformAdapter,
    PlatformError,
    RateLimited,
    Rejected,
    ShopAuth,
    Unknown,
    describe_error,
)
from app.services.platform_alerts import record_alert
from app.services.platform_config import PlatformSecrets
from app.services.platform_connections import AUTH_FAILED, REVOKED, mark_connection_failed
from app.services.platform_events import LOCK_BUSY, process_order
from app.services.platform_pull import PULLED, pull_channel

# publish 的结果（契约 3.2）。
FAILED = "failed"
UNKNOWN = "unknown"
SETTLED_RESULTS = (CONFIRMED, UNSUPPORTED, PLATFORM_CONTROLLED)
FAILING_RESULTS = (FAILED, UNKNOWN)

PUBLISH_ID_PREFIX = "pub"
PUBLISH_FAILED = "publish_failed"
# 连续这么多条 publish 失败或结果未知就告警（补的）。
ALERT_AFTER = 3
# 发布前一个入口最多处理的有未处理事件的订单数。
ORDERS_PER_CHANNEL = 500

# 触发 (c) 的运营日志与 (d) 的目录变更的对象类型。
REVIEW_HOLD_CLEARED = "review_hold_cleared"
SKU = "sku"
LISTING = "listing"

_DB_NOW = literal_column("CURRENT_TIMESTAMP(6)", DateTime())

# 写到 app.api 的子日志器：app/api/requests.py 给 app.api 挂了输出，生产上看得到。
_log = logging.getLogger("app.api.platform_publish")


# --- 入口与连接 ---


@dataclass(frozen=True)
class _Channel:
    """开始时读到的一个 platform 入口、它的连接与租户的写入暂停。"""

    tenant_id: str
    channel_id: str
    pool_id: str
    platform: str
    platform_shop_id: str
    mode: str
    status: str
    capabilities: Any
    mode_changed_at: datetime
    access_token_ciphertext: bytes | None
    refresh_token_ciphertext: bytes | None
    paused: bool

    def allowed(self) -> bool:
        capabilities = self.capabilities if isinstance(self.capabilities, dict) else {}
        return auto_sync_allowed(self.mode, self.status, capabilities)


def _channels(engine: Engine) -> list[_Channel]:
    """active 的 platform 入口连同连接行与写入暂停，按租户、入口升序；没有暂停行算未暂停。"""
    statement = (
        select(
            SalesChannel.tenant_id,
            SalesChannel.channel_id,
            SalesChannel.pool_id,
            SalesChannel.platform,
            SalesChannel.platform_shop_id,
            PlatformConnection.mode,
            PlatformConnection.status,
            PlatformConnection.capabilities,
            PlatformConnection.mode_changed_at,
            PlatformConnection.access_token_ciphertext,
            PlatformConnection.refresh_token_ciphertext,
            func.coalesce(PlatformWritePause.paused, False),
        )
        .select_from(SalesChannel)
        .join(
            PlatformConnection,
            and_(
                PlatformConnection.tenant_id == SalesChannel.tenant_id,
                PlatformConnection.channel_id == SalesChannel.channel_id,
            ),
        )
        .outerjoin(PlatformWritePause, PlatformWritePause.tenant_id == SalesChannel.tenant_id)
        .where(SalesChannel.kind == PLATFORM, SalesChannel.status == ACTIVE)
        .order_by(SalesChannel.tenant_id, SalesChannel.channel_id)
    )
    with engine.connect() as connection:
        rows = connection.execute(statement).all()
    return [_Channel(*row[:-1], paused=bool(row[-1])) for row in rows]


def _db_now(connection: Connection) -> datetime:
    return connection.execute(select(_DB_NOW)).scalar_one()


def _fail(engine: Engine, channel: _Channel, status: str) -> None:
    """按 mark_connection_failed 改状态并告警；refresh 密文比开始时读到的那一份。"""
    with engine.begin() as connection:
        changed = mark_connection_failed(
            connection,
            tenant_id=channel.tenant_id,
            channel_id=channel.channel_id,
            status=status,
            expected_refresh_ciphertext=channel.refresh_token_ciphertext,
        )
    _log.warning(
        "publish %s/%s: connection %s (changed=%s)",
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
            "publish %s/%s: access token cannot be decrypted", channel.tenant_id, channel.channel_id
        )
        _fail(engine, channel, AUTH_FAILED)
        return None
    return ShopAuth(shop_id=channel.platform_shop_id, access_token=access_token)


# --- 什么时候写 ---


@dataclass(frozen=True)
class _Target:
    """一条要写的平台商品。"""

    sku_id: str
    listing_id: str
    platform_item_id: str
    platform_model_id: str


def _exists(connection: Connection, statement) -> bool:
    return connection.execute(statement.limit(1)).first() is not None


def _reconciled(connection: Connection, channel: _Channel) -> bool:
    """这个租户有一次 started_at 晚于入口 mode_changed_at、跑完了的对账。"""
    return _exists(
        connection,
        select(ReconciliationRun.run_id).where(
            ReconciliationRun.tenant_id == channel.tenant_id,
            ReconciliationRun.started_at > channel.mode_changed_at,
            ReconciliationRun.finished_at.is_not(None),
        ),
    )


def _publishes_of(tenant_id: str, listing_id: str) -> tuple:
    return (
        PlatformPublish.tenant_id == tenant_id,
        PlatformPublish.listing_id == listing_id,
        PlatformPublish.kind == PUBLISH,
    )


def _triggered(
    connection: Connection, channel: _Channel, target: _Target, settled_at: datetime | None
) -> bool:
    """触发 (a)、(d)、(b)、(c) 之一。"""
    if settled_at is None or settled_at <= channel.mode_changed_at:
        return True
    tenant_id = channel.tenant_id
    if _exists(
        connection,
        select(CatalogChange.id).where(
            CatalogChange.tenant_id == tenant_id,
            CatalogChange.object_type == LISTING,
            CatalogChange.object_id == target.listing_id,
            CatalogChange.created_at > settled_at,
        ),
    ):
        return True
    if _exists(
        connection,
        select(AllocationChange.id).where(
            AllocationChange.tenant_id == tenant_id,
            AllocationChange.pool_id == channel.pool_id,
            AllocationChange.sku_id == target.sku_id,
            AllocationChange.created_at > settled_at,
        ),
    ):
        return True
    return _exists(
        connection,
        select(PlatformOpsLog.id).where(
            PlatformOpsLog.tenant_id == tenant_id,
            PlatformOpsLog.action == REVIEW_HOLD_CLEARED,
            PlatformOpsLog.object_type == SKU,
            PlatformOpsLog.object_id == target.sku_id,
            PlatformOpsLog.after["channel_id"].as_string() == channel.channel_id,
            PlatformOpsLog.created_at > settled_at,
        ),
    )


def _due(connection: Connection, channel: _Channel, target: _Target, now: datetime) -> bool:
    """不在退避中、且有触发。"""
    where = _publishes_of(channel.tenant_id, target.listing_id)
    settled_at = connection.execute(
        select(func.max(PlatformPublish.created_at)).where(
            *where, PlatformPublish.result.in_(SETTLED_RESULTS)
        )
    ).scalar_one()
    after = () if settled_at is None else (PlatformPublish.created_at > settled_at,)
    failures = (
        connection.execute(
            select(PlatformPublish.created_at)
            .where(*where, *after, PlatformPublish.result.in_(FAILING_RESULTS))
            .order_by(PlatformPublish.created_at.desc(), PlatformPublish.publish_id.desc())
        )
        .scalars()
        .all()
    )
    if failures:
        wait = timedelta(minutes=backoff_minutes(len(failures) - 1))
        if now < failures[0] + wait:
            return False
    return _triggered(connection, channel, target, settled_at)


def _due_targets(engine: Engine, channel: _Channel) -> list[_Target]:
    """这个入口要写的平台商品，按 sku_id 升序；对账还没跑完时为空（普通读）。"""
    statement = (
        select(
            SkuListing.sku_id,
            SkuListing.listing_id,
            SkuListing.platform_item_id,
            SkuListing.platform_model_id,
        )
        .join(
            ChannelAllocation,
            and_(
                ChannelAllocation.tenant_id == SkuListing.tenant_id,
                ChannelAllocation.channel_id == SkuListing.channel_id,
                ChannelAllocation.sku_id == SkuListing.sku_id,
            ),
        )
        .where(
            SkuListing.tenant_id == channel.tenant_id,
            SkuListing.channel_id == channel.channel_id,
            SkuListing.status == ACTIVE,
            ChannelAllocation.review_hold.is_(False),
        )
        .order_by(SkuListing.sku_id, SkuListing.listing_id)
    )
    with engine.connect() as connection:
        if not _reconciled(connection, channel):
            return []
        now = _db_now(connection)
        targets = [_Target(*row) for row in connection.execute(statement)]
        return [target for target in targets if _due(connection, channel, target, now)]


# --- 发布前先处理完订单 ---


def _settle_orders(engine: Engine, channel: _Channel, settings: Settings) -> bool:
    """逐个处理这个入口有未处理事件的订单；有锁忙返回假（别的路径正在处理，Q 还没定）。"""
    statement = (
        select(PlatformEvent.platform_order_id)
        .where(
            PlatformEvent.tenant_id == channel.tenant_id,
            PlatformEvent.channel_id == channel.channel_id,
            PlatformEvent.applied_at.is_(None),
        )
        .group_by(PlatformEvent.platform_order_id)
        .order_by(func.min(PlatformEvent.received_at), PlatformEvent.platform_order_id)
        .limit(ORDERS_PER_CHANNEL)
    )
    with engine.connect() as connection:
        order_ids = list(connection.execute(statement).scalars())
    for platform_order_id in order_ids:
        result = process_order(
            engine,
            channel.tenant_id,
            channel.channel_id,
            platform_order_id,
            reservation_ttl_seconds=settings.reservation_ttl_seconds,
        )
        if result.reason == LOCK_BUSY:
            _log.info(
                "publish %s/%s skipped: an order is being processed elsewhere",
                channel.tenant_id,
                channel.channel_id,
            )
            return False
    return True


# --- 写一个平台商品 ---

# _publish_one 的结果。
_NEXT = "next"
_STOP = "stop"  # 这个入口这一轮停下
_PAUSED = "paused"  # 租户设上了写入暂停，这个租户这一轮停下


@dataclass(frozen=True)
class _Read:
    """锁内读到的 Q 与数据库时间。"""

    quota: int
    read_at: datetime


def _read_quota(engine: Engine, channel: _Channel, target: _Target) -> _Read | str:
    """短事务：FOR SHARE pool_allocations 行 → channel_allocations 行 → 平台商品行，再普通读
    连接行、写入暂停与数据库时间，读完即提交。

    写入暂停为 _PAUSED；连接不再是开始时那次自动（切换过模式或不再 active）为 _STOP；
    待核对、配额行没有、平台商品不再 active 或已改挂到别的 SKU 为 _NEXT。
    """
    tenant_id, sku_id = channel.tenant_id, target.sku_id
    with engine.begin() as connection:
        connection.execute(
            select(PoolAllocation.sku_id)
            .where(
                PoolAllocation.tenant_id == tenant_id,
                PoolAllocation.pool_id == channel.pool_id,
                PoolAllocation.sku_id == sku_id,
            )
            .with_for_update(read=True)
        ).all()
        allocation = connection.execute(
            select(ChannelAllocation.quota, ChannelAllocation.review_hold)
            .where(
                ChannelAllocation.tenant_id == tenant_id,
                ChannelAllocation.channel_id == channel.channel_id,
                ChannelAllocation.sku_id == sku_id,
            )
            .with_for_update(read=True)
        ).first()
        listing = connection.execute(
            select(SkuListing.sku_id, SkuListing.status)
            .where(SkuListing.tenant_id == tenant_id, SkuListing.listing_id == target.listing_id)
            .with_for_update(read=True)
        ).first()
        state = connection.execute(
            select(
                PlatformConnection.mode,
                PlatformConnection.status,
                PlatformConnection.mode_changed_at,
            ).where(
                PlatformConnection.tenant_id == tenant_id,
                PlatformConnection.channel_id == channel.channel_id,
            )
        ).first()
        paused = connection.execute(
            select(PlatformWritePause.paused).where(PlatformWritePause.tenant_id == tenant_id)
        ).scalar_one_or_none()
        read_at = _db_now(connection)
    if paused:
        return _PAUSED
    if (
        state is None
        or state.mode != AUTO
        or state.status != ACTIVE
        or state.mode_changed_at != channel.mode_changed_at
    ):
        return _STOP
    if allocation is None or allocation.review_hold:
        return _NEXT
    if listing is None or listing.status != ACTIVE or listing.sku_id != sku_id:
        return _NEXT
    return _Read(allocation.quota, read_at)


def _quantity(value) -> int | None:
    """平台给的件数在 platform_quantity 的范围里才用，否则当作没给。"""
    if type(value) is int and 0 <= value <= ALLOCATION_MAX:
        return value
    return None


def _error_code(exc: PlatformError) -> str:
    """平台的错误码；没有时用异常类名（只存这两者之一，不存原文）。"""
    return (exc.code or type(exc).__name__)[:64]


def _alert_failures(
    connection: Connection,
    channel: _Channel,
    target: _Target,
    result: str,
    error_code: str | None,
) -> None:
    """这个“SKU × 入口”最近连续 ALERT_AFTER 条 publish 都失败或结果未知时记 publish_failed。"""
    recent = (
        connection.execute(
            select(PlatformPublish.result)
            .where(
                PlatformPublish.tenant_id == channel.tenant_id,
                PlatformPublish.channel_id == channel.channel_id,
                PlatformPublish.sku_id == target.sku_id,
                PlatformPublish.kind == PUBLISH,
            )
            .order_by(PlatformPublish.created_at.desc(), PlatformPublish.publish_id.desc())
            .limit(ALERT_AFTER)
        )
        .scalars()
        .all()
    )
    if len(recent) < ALERT_AFTER or any(item not in FAILING_RESULTS for item in recent):
        return
    record_alert(
        connection,
        tenant_id=channel.tenant_id,
        kind=PUBLISH_FAILED,
        channel_id=channel.channel_id,
        sku_id=target.sku_id,
        detail={"result": result, "error_code": error_code},
    )


def _record(
    engine: Engine,
    channel: _Channel,
    target: _Target,
    read: _Read,
    result: str,
    platform_quantity: int | None,
    error_code: str | None = None,
) -> None:
    """短事务追加一行 publish（created_at 为锁内读到的数据库时间），失败时判连续失败告警。"""
    with engine.begin() as connection:
        connection.execute(
            insert(PlatformPublish).values(
                publish_id=new_id(PUBLISH_ID_PREFIX),
                tenant_id=channel.tenant_id,
                channel_id=channel.channel_id,
                sku_id=target.sku_id,
                listing_id=target.listing_id,
                kind=PUBLISH,
                target_quantity=read.quota,
                platform_quantity=platform_quantity,
                result=result,
                error_code=error_code,
                created_at=read.read_at,
            )
        )
        if result in FAILING_RESULTS:
            _alert_failures(connection, channel, target, result, error_code)


def _read_back(
    adapter: PlatformAdapter, auth: ShopAuth, target: _Target, quantity: int
) -> tuple[str, int | None]:
    """写的结果未知：读回这一个规格，等于写的值为 confirmed，否则或读失败为 unknown。"""
    model = (target.platform_item_id, target.platform_model_id)
    try:
        stock = adapter.read_stock(auth, [model])
    except PlatformError as exc:
        _log.warning("publish readback of %s failed: %s", target.listing_id, describe_error(exc))
        return UNKNOWN, None
    found = _quantity(stock.get(model))
    if found == quantity:
        return CONFIRMED, found
    return UNKNOWN, found


def _publish_one(
    engine: Engine,
    adapter: PlatformAdapter,
    auth: ShopAuth,
    channel: _Channel,
    target: _Target,
) -> str:
    """读 Q、事务外写平台、记结果；返回 _NEXT、_STOP 或 _PAUSED。"""
    read = _read_quota(engine, channel, target)
    if not isinstance(read, _Read):
        return read
    quantity = read.quota
    try:
        written = adapter.write_stock(
            auth, target.platform_item_id, target.platform_model_id, quantity
        )
    except Rejected as exc:
        _log.warning("publish %s: %s", target.listing_id, describe_error(exc))
        _record(engine, channel, target, read, FAILED, None, _error_code(exc))
        return _NEXT
    except Unknown as exc:
        _log.warning("publish %s: %s", target.listing_id, describe_error(exc))
        result, found = _read_back(adapter, auth, target, quantity)
        error_code = None if result == CONFIRMED else _error_code(exc)
        _record(engine, channel, target, read, result, found, error_code)
        return _NEXT
    except RateLimited as exc:
        # 限流按店铺算：这个入口这一轮停下（补的）。
        _log.warning("publish %s: %s", target.listing_id, describe_error(exc))
        _record(engine, channel, target, read, UNKNOWN, None, _error_code(exc))
        return _STOP
    except AuthRevoked as exc:
        _log.warning("publish %s: %s", target.listing_id, describe_error(exc))
        _fail(engine, channel, REVOKED)
        return _STOP
    except AuthFailed as exc:
        _log.warning("publish %s: %s", target.listing_id, describe_error(exc))
        _fail(engine, channel, AUTH_FAILED)
        return _STOP
    except PlatformError as exc:
        # 协议之外的失败：平台可能做了也可能没做，按结果未知记。
        _log.warning("publish %s: %s", target.listing_id, describe_error(exc))
        _record(engine, channel, target, read, UNKNOWN, None, _error_code(exc))
        return _NEXT
    confirmed = _quantity(written.confirmed_quantity)
    platform_quantity = quantity if confirmed is None else confirmed
    _record(engine, channel, target, read, written.outcome, platform_quantity)
    return _NEXT


# --- 一个入口 ---


def _publish_channel(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    secrets: PlatformSecrets,
    key: bytes,
    settings: Settings,
    channel: _Channel,
) -> bool:
    """发布一个入口；返回假为这个租户设上了写入暂停。"""
    adapter = adapters.get(channel.platform)
    if adapter is None:
        _log.info(
            "publish %s/%s skipped: no adapter for %s",
            channel.tenant_id,
            channel.channel_id,
            channel.platform,
        )
        return True
    targets = _due_targets(engine, channel)
    if not targets:
        return True
    pulled = pull_channel(
        engine, adapters, secrets, channel.tenant_id, channel.channel_id, to_now=True
    )
    if pulled != PULLED:
        _log.info(
            "publish %s/%s skipped: pull to now was %s",
            channel.tenant_id,
            channel.channel_id,
            pulled,
        )
        return True
    if not _settle_orders(engine, channel, settings):
        return True
    auth = _shop_auth(engine, key, channel)
    if auth is None:
        return True
    for target in targets:
        step = _publish_one(engine, adapter, auth, channel, target)
        if step == _PAUSED:
            _log.info("publish %s stopped: platform writes paused", channel.tenant_id)
            return False
        if step == _STOP:
            _log.info("publish %s/%s stopped for this round", channel.tenant_id, channel.channel_id)
            break
    return True


def _publish(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    secrets: PlatformSecrets,
    settings: Settings,
) -> None:
    key = secrets.token_key
    if key is None:
        _log.info("publish skipped: token key is not configured")
        return
    paused: set[str] = set()
    for channel in _channels(engine):
        if channel.tenant_id in paused:
            continue
        if channel.paused:
            _log.info("publish %s skipped: platform writes paused", channel.tenant_id)
            paused.add(channel.tenant_id)
            continue
        if not channel.allowed():
            continue
        if not _publish_channel(engine, adapters, secrets, key, settings, channel):
            paused.add(channel.tenant_id)


# --- 作业 ---


def _release(connection: Connection, name: str) -> None:
    """RELEASE_LOCK；出错作废这个连接（会话断开，锁随之释放）。"""
    try:
        connection.execute(text("SELECT RELEASE_LOCK(:name)"), {"name": name})
        connection.rollback()
    except SQLAlchemyError:
        _log.warning("RELEASE_LOCK on the publish job failed", exc_info=True)
        connection.invalidate()


class PublishRunner:
    """作业 platform-publish；不记状态，每轮从现状算出要写的。"""

    def run_round(
        self,
        engine: Engine,
        adapters: Mapping[str, PlatformAdapter],
        secrets: PlatformSecrets,
        settings: Settings,
        *,
        database: str,
    ) -> str | None:
        """一轮；另一个连接持有作业锁时返回 SKIPPED、不调平台。

        作业锁在一个专用连接上取（契约 §8.6 第 4 条），这个连接不执行别的语句；
        用完 RELEASE_LOCK，出错作废它。
        """
        name = job_lock_name(database, PUBLISH_JOB)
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
                _log.info("publish skipped: the job lock is held elsewhere")
                return SKIPPED
            try:
                _publish(engine, adapters, secrets, settings)
            finally:
                _release(lock, name)
        finally:
            lock.close()
        return None
