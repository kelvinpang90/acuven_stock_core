"""后台的读查询：池列表、库存总览、配额变更记录、平台商品、平台订单、人工核对、平台连接
（连同读规格列表要的连接行与入口的全部平台商品）、
告警、对账记录、运营日志、自动写平台暂停与盘点前的收件箱检查（契约 §8.6 第 2 条、§3.1、§3.2、§2.9、
§5.10、§8.3 的 INBOX_NOT_DRAINED，0.22）、登录记录（docs/ADMIN_AUTH.md 5.6，CORE-TASK-188），
以及之后的后台接口共用的 ID 形状校验与列表分页规则。

ID 形状（is_admin_id）：契约第 1 节的形状，即小写字母前缀、下划线、26 个 Crockford Base32
大写字符，总长不超过 32（app/domain/ids.py 的生成规则），不判前缀是哪种对象。
之后的后台接口里“格式按 ID 形状校验”都指它；/v1 只做相等比较、不判形状。

后台列表的分页（只用于 /api/v1/admin 下的列表；偏离契约 §8.1 的不透明游标，
也不沿用 §2.5 绑定筛选条件的游标）：limit 1 到 100、不带为 100；after 是上一页
next_cursor 的原样文本，即上一页最后一条的排序键，按列表的排序方向取严格在它之后的记录
（升序取大于、倒序取小于）；每次多读一条，有第 limit+1 条时 next_cursor 为这一页
最后一条的排序键文本，否则为 null；游标不绑定筛选条件；after 格式不合格 422（由接口判）。
各列表的排序键与游标文本：
  库存总览：sku_id 升序，游标为 sku_id（带 sku_ids 时不分页，next_cursor 恒为 null）；
  配额变更记录：主键 id 倒序（最新在前），游标为 id 的十进制文本；
  平台商品：listing_id 升序，游标为 listing_id；
  平台订单：platform_order_row_id 倒序（最新在前），游标为 platform_order_row_id；
  人工核对：checked_until 倒序、再按 manual_check_id 倒序，游标为 checked_until 的
  RFC 3339 微秒 Z 文本加竖线再加 manual_check_id；
  盘点单：count_id 倒序（最新在前），游标为 count_id；
  告警：created_at 倒序、再按 alert_id 倒序，游标为 created_at 的同样文本加竖线再加 alert_id；
  对账：started_at 倒序、再按 run_id 倒序，游标为 started_at 的同样文本加竖线再加 run_id；
  运营日志：主键 id 倒序（最新在前），游标为 id 的十进制文本（同配额变更记录）；
  登录记录：主键 id 倒序（最新在前），游标为 id 的十进制文本（同配额变更记录）。

read_* 都按租户过滤（read_channel_entry 与各“所属租户”的查询除外：它们判跨租户；
登录记录另带 tenant_id 为空的行），
不管事务的结束：调用方在自己的连接上读完再结束事务；都是普通读，不加锁。
池列表、库存总览、平台订单详情、人工核对列表与盘点单列表
在一个 REPEATABLE READ、READ ONLY 的读快照里读完
（同 /v1 订单库存查询），
调用时连接上没有打开的事务。池属于本租户与后台入口由调用方先判（backoffice_entry）。
"""

from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, field, fields
from datetime import datetime
from typing import Any

from sqlalchemy import Connection, and_, case, func, or_, select, text, tuple_
from sqlalchemy.orm import aliased

from app.domain.allocations import manual_check_overdue
from app.domain.catalog import ACTIVE
from app.domain.channels import PLATFORM
from app.domain.platform_events import LINES, PLATFORM_ITEM_ID, PLATFORM_MODEL_ID
from app.models.admin_auth import AdminAccount, AdminLoginAttempt
from app.models.catalog import Sku
from app.models.inventory import (
    QUANTITIES,
    SalesChannel,
    StockBalance,
    StockCount,
    StockCountLine,
    StockPool,
)
from app.models.platform import (
    DEFAULT_SAFETY_STOCK,
    AllocationChange,
    ChannelAllocation,
    PlatformEvent,
    PlatformOrder,
    PlatformOrderLine,
    PoolAllocation,
    SkuListing,
)
from app.models.platform_ops import (
    PUBLISH,
    READBACK,
    ManualCheck,
    PlatformAlert,
    PlatformConnection,
    PlatformOpsLog,
    PlatformPublish,
    PlatformWritePause,
    ReconciliationRun,
)
from app.services.allocations import is_valid_id
from app.services.counts import CountLineRecord, CountRecord
from app.services.listings import ListingRecord, listing_owner, read_listing
from app.services.manual_checks import (
    MANUAL_CHECK_COLUMNS,
    ManualCheckRecord,
    manual_check_record,
)
from app.services.platform_alerts import AlertRecord, alerts_statement
from app.services.reservations import database_now
from app.services.stock import format_timestamp

# 没有 pool_allocations 行时的安全库存：同一个列默认值（契约 §3.1，字面量 2）；
# 版本为 0，即行不存在时的 expected_version。
DEFAULT_SAFETY_STOCK_VALUE = int(DEFAULT_SAFETY_STOCK.text)
DEFAULT_ALLOCATION_VERSION = 0

# 只对下一个事务生效：一次读的各部分在同一个读快照里。
_READ_SNAPSHOT = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"


def is_admin_id(value) -> bool:
    """value 是不是合格的后台 ID 形状；与改配额判 pool_id、sku_id 的是同一条规则。"""
    return is_valid_id(value)


def _begin_snapshot(connection: Connection) -> None:
    connection.execute(text(_READ_SNAPSHOT))


# --- 分页 ---


@dataclass(frozen=True)
class Page[T]:
    """一页记录与下一页的游标（没有下一页为 None）。"""

    items: list[T]
    next_cursor: str | None


def _page[T](rows: Sequence[T], limit: int, cursor_of: Callable[[T], str]) -> Page[T]:
    """rows 最多 limit+1 条：有第 limit+1 条时游标为这一页最后一条的排序键文本。"""
    if len(rows) <= limit:
        return Page(list(rows), None)
    items = list(rows[:limit])
    return Page(items, cursor_of(items[-1]))


# --- 池列表 ---


@dataclass(frozen=True)
class ChannelRecord:
    """池的一个入口；connection_mode 与 connection_status 只有 platform 入口才有。"""

    channel_id: str
    kind: str
    platform: str | None
    platform_shop_id: str | None
    status: str
    connection_mode: str | None
    connection_status: str | None


@dataclass(frozen=True)
class AdminPoolRecord:
    pool_id: str
    status: str
    went_live_at: datetime | None
    channels: tuple[ChannelRecord, ...]  # 按 channel_id 升序


def read_admin_pools(connection: Connection, tenant_id: str) -> list[AdminPoolRecord]:
    """本租户的全部池（按 pool_id 升序）与各池的全部入口（按 channel_id 升序）。"""
    _begin_snapshot(connection)
    pools = connection.execute(
        select(StockPool.pool_id, StockPool.status, StockPool.went_live_at)
        .where(StockPool.tenant_id == tenant_id)
        .order_by(StockPool.pool_id)
    ).all()
    rows = connection.execute(
        select(
            SalesChannel.pool_id,
            SalesChannel.channel_id,
            SalesChannel.kind,
            SalesChannel.platform,
            SalesChannel.platform_shop_id,
            SalesChannel.status,
            PlatformConnection.mode.label("connection_mode"),
            PlatformConnection.status.label("connection_status"),
        )
        .select_from(SalesChannel)
        .outerjoin(
            PlatformConnection,
            and_(
                PlatformConnection.tenant_id == SalesChannel.tenant_id,
                PlatformConnection.channel_id == SalesChannel.channel_id,
            ),
        )
        .where(SalesChannel.tenant_id == tenant_id)
        .order_by(SalesChannel.channel_id)
    ).mappings()
    channels: dict[str, list[ChannelRecord]] = {}
    for row in rows:
        platform = row["kind"] == PLATFORM
        channels.setdefault(row["pool_id"], []).append(
            ChannelRecord(
                channel_id=row["channel_id"],
                kind=row["kind"],
                platform=row["platform"],
                platform_shop_id=row["platform_shop_id"],
                status=row["status"],
                connection_mode=row["connection_mode"] if platform else None,
                connection_status=row["connection_status"] if platform else None,
            )
        )
    return [
        AdminPoolRecord(
            pool_id=pool.pool_id,
            status=pool.status,
            went_live_at=pool.went_live_at,
            channels=tuple(channels.get(pool.pool_id, ())),
        )
        for pool in pools
    ]


# --- 库存总览 ---


@dataclass(frozen=True)
class PlatformChannel:
    """池的一个 platform 入口（不论 active 与否）。"""

    channel_id: str
    platform: str | None
    status: str


@dataclass(frozen=True)
class ChannelAllocationRecord:
    """一个 platform 入口在一个 SKU 上的配额行；人工确认的两列同有同无。"""

    quota: int
    pending: int
    review_hold: bool
    manual_confirmed_quota: int | None
    manual_confirmed_at: datetime | None
    review_reason: str | None
    review_since: datetime | None


# 入口在这个 SKU 上还没有配额行。
NO_ALLOCATION = ChannelAllocationRecord(0, 0, False, None, None, None, None)


@dataclass(frozen=True)
class LastPublish:
    """这个入口上这个 SKU 当前 active 的平台商品最近一条 publish（不论结果）。

    published_at 是这一行的 created_at：写之前读 Q 时的数据库时间，不是平台应答的时间。
    """

    target_quantity: int
    platform_quantity: int | None
    result: str
    error_code: str | None
    published_at: datetime


@dataclass(frozen=True)
class LastRead:
    """同一条平台商品最近一条 matched 或 mismatched 的 readback（failed 的没有读数，跳过）。"""

    platform_quantity: int | None
    target_quantity: int
    result: str
    read_at: datetime


@dataclass(frozen=True)
class OverviewRecord:
    """池里有余额行的一个 SKU；没有 pool_allocations 行时 S 与版本取默认值。"""

    sku_id: str
    sku_code: str
    sku_status: str
    stock_balance: int
    reserved: int
    unavailable: int
    paid_pending_dispatch: int
    safety_stock: int
    allocation_version: int
    allocations: Mapping[str, ChannelAllocationRecord]  # channel_id → 配额行
    publishes: Mapping[str, LastPublish]  # channel_id → 最近一次发布
    reads: Mapping[str, LastRead]  # channel_id → 最近一次有读数的读回

    def allocation(self, channel_id: str) -> ChannelAllocationRecord:
        return self.allocations.get(channel_id, NO_ALLOCATION)

    def last_publish(self, channel_id: str) -> LastPublish | None:
        return self.publishes.get(channel_id)

    def last_read(self, channel_id: str) -> LastRead | None:
        return self.reads.get(channel_id)


@dataclass(frozen=True)
class StockOverview:
    channels: tuple[PlatformChannel, ...]  # 这个池全部 platform 入口，按 channel_id 升序
    page: Page[OverviewRecord]
    as_of: datetime  # 读快照里读表之前读到的数据库时间


def _platform_channels(
    connection: Connection, tenant_id: str, pool_id: str
) -> tuple[PlatformChannel, ...]:
    statement = (
        select(SalesChannel.channel_id, SalesChannel.platform, SalesChannel.status)
        .where(
            SalesChannel.tenant_id == tenant_id,
            SalesChannel.pool_id == pool_id,
            SalesChannel.kind == PLATFORM,
        )
        .order_by(SalesChannel.channel_id)
    )
    return tuple(PlatformChannel(**row) for row in connection.execute(statement).mappings())


def _balance_rows(
    connection: Connection,
    tenant_id: str,
    pool_id: str,
    after: str | None,
    limit: int,
    sku_ids: Sequence[str] | None,
) -> list[Mapping[str, Any]]:
    """有余额行的 SKU，按 sku_id 升序、严格在 after 之后，最多 limit+1 条；
    sku_ids 不为 None 时只取其中的。
    """
    statement = (
        select(
            StockBalance.sku_id,
            Sku.sku_code,
            Sku.status.label("sku_status"),
            *(getattr(StockBalance, name) for name in QUANTITIES),
            PoolAllocation.safety_stock,
            PoolAllocation.version,
        )
        .select_from(StockBalance)
        .join(Sku, and_(Sku.tenant_id == StockBalance.tenant_id, Sku.sku_id == StockBalance.sku_id))
        .outerjoin(
            PoolAllocation,
            and_(
                PoolAllocation.tenant_id == StockBalance.tenant_id,
                PoolAllocation.pool_id == StockBalance.pool_id,
                PoolAllocation.sku_id == StockBalance.sku_id,
            ),
        )
        .where(StockBalance.tenant_id == tenant_id, StockBalance.pool_id == pool_id)
    )
    if sku_ids is not None:
        statement = statement.where(StockBalance.sku_id.in_(list(sku_ids)))
    if after is not None:
        statement = statement.where(StockBalance.sku_id > after)
    statement = statement.order_by(StockBalance.sku_id).limit(limit + 1)
    return list(connection.execute(statement).mappings())


def _channel_allocations(
    connection: Connection,
    tenant_id: str,
    pool_id: str,
    channel_ids: Sequence[str],
    sku_ids: Sequence[str],
) -> dict[str, dict[str, ChannelAllocationRecord]]:
    """sku_id → channel_id → 配额行。"""
    if not channel_ids or not sku_ids:
        return {}
    statement = select(
        ChannelAllocation.sku_id,
        ChannelAllocation.channel_id,
        ChannelAllocation.quota,
        ChannelAllocation.pending,
        ChannelAllocation.review_hold,
        ChannelAllocation.manual_confirmed_quota,
        ChannelAllocation.manual_confirmed_at,
        ChannelAllocation.review_reason,
        ChannelAllocation.review_since,
    ).where(
        ChannelAllocation.tenant_id == tenant_id,
        ChannelAllocation.pool_id == pool_id,
        ChannelAllocation.channel_id.in_(list(channel_ids)),
        ChannelAllocation.sku_id.in_(list(sku_ids)),
    )
    result: dict[str, dict[str, ChannelAllocationRecord]] = {}
    for row in connection.execute(statement):
        result.setdefault(row.sku_id, {})[row.channel_id] = ChannelAllocationRecord(
            quota=row.quota,
            pending=row.pending,
            review_hold=bool(row.review_hold),
            manual_confirmed_quota=row.manual_confirmed_quota,
            manual_confirmed_at=row.manual_confirmed_at,
            review_reason=row.review_reason,
            review_since=row.review_since,
        )
    return result


# 有读数的读回结果；failed 的读回没有读数，last_read 跳过它。
_READ_RESULTS = ("matched", "mismatched")
_ROW_RANK = "row_rank"


def _latest_publishes(
    connection: Connection,
    tenant_id: str,
    channel_ids: Sequence[str],
    sku_ids: Sequence[str],
    kind: str,
    results: Sequence[str] | None = None,
) -> dict[str, dict[str, Mapping[str, Any]]]:
    """sku_id → channel_id → 这一种 kind 最新的一行（results 不为 None 时只取其中的结果）。

    只取这个 SKU 在这个入口上当前 active 的平台商品的行：tenant_id、channel_id、sku_id 与
    listing_id 都与它相等（改挂与解除之后旧平台商品的结果不算）；按 (created_at, publish_id)
    倒序取第一条。一条语句读完，窗口函数按 (channel_id, sku_id) 分区，走
    ix_platform_publishes_sku_created_at。
    """
    if not channel_ids or not sku_ids:
        return {}
    # 不用 rank 作列名：它在 MySQL 8 是保留字。
    rank = (
        func.row_number()
        .over(
            partition_by=(PlatformPublish.channel_id, PlatformPublish.sku_id),
            order_by=(PlatformPublish.created_at.desc(), PlatformPublish.publish_id.desc()),
        )
        .label(_ROW_RANK)
    )
    ranked = (
        select(
            PlatformPublish.channel_id,
            PlatformPublish.sku_id,
            PlatformPublish.target_quantity,
            PlatformPublish.platform_quantity,
            PlatformPublish.result,
            PlatformPublish.error_code,
            PlatformPublish.created_at,
            rank,
        )
        .select_from(PlatformPublish)
        .join(
            SkuListing,
            and_(
                SkuListing.tenant_id == PlatformPublish.tenant_id,
                SkuListing.listing_id == PlatformPublish.listing_id,
                SkuListing.channel_id == PlatformPublish.channel_id,
                SkuListing.sku_id == PlatformPublish.sku_id,
                SkuListing.status == ACTIVE,
            ),
        )
        .where(
            PlatformPublish.tenant_id == tenant_id,
            PlatformPublish.channel_id.in_(list(channel_ids)),
            PlatformPublish.sku_id.in_(list(sku_ids)),
            PlatformPublish.kind == kind,
        )
    )
    if results is not None:
        ranked = ranked.where(PlatformPublish.result.in_(list(results)))
    latest = ranked.subquery()
    statement = select(*(column for column in latest.c if column.name != _ROW_RANK)).where(
        latest.c[_ROW_RANK] == 1
    )
    result: dict[str, dict[str, Mapping[str, Any]]] = {}
    for row in connection.execute(statement).mappings():
        result.setdefault(row["sku_id"], {})[row["channel_id"]] = row
    return result


def _last_publishes(
    connection: Connection, tenant_id: str, channel_ids: Sequence[str], sku_ids: Sequence[str]
) -> dict[str, dict[str, LastPublish]]:
    rows = _latest_publishes(connection, tenant_id, channel_ids, sku_ids, PUBLISH)
    return {
        sku_id: {
            channel_id: LastPublish(
                target_quantity=row["target_quantity"],
                platform_quantity=row["platform_quantity"],
                result=row["result"],
                error_code=row["error_code"],
                published_at=row["created_at"],
            )
            for channel_id, row in channels.items()
        }
        for sku_id, channels in rows.items()
    }


def _last_reads(
    connection: Connection, tenant_id: str, channel_ids: Sequence[str], sku_ids: Sequence[str]
) -> dict[str, dict[str, LastRead]]:
    rows = _latest_publishes(connection, tenant_id, channel_ids, sku_ids, READBACK, _READ_RESULTS)
    return {
        sku_id: {
            channel_id: LastRead(
                platform_quantity=row["platform_quantity"],
                target_quantity=row["target_quantity"],
                result=row["result"],
                read_at=row["created_at"],
            )
            for channel_id, row in channels.items()
        }
        for sku_id, channels in rows.items()
    }


def _or_default(value: int | None, default: int) -> int:
    return default if value is None else value


def read_stock_overview(
    connection: Connection,
    tenant_id: str,
    pool_id: str,
    after: str | None,
    limit: int,
    sku_ids: Sequence[str] | None = None,
) -> StockOverview:
    """库存总览的一页：这个池有余额行的 SKU（sku_id 升序）与这个池全部 platform 入口，
    以及读表之前在同一读快照里读到的数据库时间（页面上的数不比它旧）。

    after 是已校验过形状的 sku_id，没带为 None。sku_ids 不为 None 时（已校验、1 到 100 个、
    不与 after 同带）只取其中有余额行的，一次读完、不分页；不存在或属于别的租户的 SKU
    不出现：查询限在本租户的池里。

    每个 SKU 在各 platform 入口上的最近一次发布与最近一次有读数的读回（platform_publishes，
    只取当前 active 的平台商品的行）在同一读快照里用固定条数的查询读，不按 SKU 逐条查。
    """
    _begin_snapshot(connection)
    as_of = database_now(connection)
    if sku_ids is not None:
        limit = len(sku_ids)
    channels = _platform_channels(connection, tenant_id, pool_id)
    rows = _balance_rows(connection, tenant_id, pool_id, after, limit, sku_ids)
    channel_ids = [channel.channel_id for channel in channels]
    # 多读的第 limit+1 条也一起读：条数固定，不影响这一页。
    row_sku_ids = [row["sku_id"] for row in rows]
    allocations = _channel_allocations(connection, tenant_id, pool_id, channel_ids, row_sku_ids)
    publishes = _last_publishes(connection, tenant_id, channel_ids, row_sku_ids)
    reads = _last_reads(connection, tenant_id, channel_ids, row_sku_ids)
    records = [
        OverviewRecord(
            sku_id=row["sku_id"],
            sku_code=row["sku_code"],
            sku_status=row["sku_status"],
            **{name: row[name] for name in QUANTITIES},
            safety_stock=_or_default(row["safety_stock"], DEFAULT_SAFETY_STOCK_VALUE),
            allocation_version=_or_default(row["version"], DEFAULT_ALLOCATION_VERSION),
            allocations=allocations.get(row["sku_id"], {}),
            publishes=publishes.get(row["sku_id"], {}),
            reads=reads.get(row["sku_id"], {}),
        )
        for row in rows
    ]
    return StockOverview(channels, _page(records, limit, lambda record: record.sku_id), as_of)


# --- 配额变更记录 ---


@dataclass(frozen=True)
class AllocationChangeRecord:
    """allocation_changes 的一行，不含 tenant_id 与 credential_id。"""

    id: int
    pool_id: str
    sku_id: str
    changes: dict[str, Any]
    reason: str
    actor_ref: str | None
    actor_role: str | None
    request_id: str
    created_at: datetime


_CHANGE_COLUMNS = (
    AllocationChange.id,
    AllocationChange.pool_id,
    AllocationChange.sku_id,
    AllocationChange.changes,
    AllocationChange.reason,
    AllocationChange.actor_ref,
    AllocationChange.actor_role,
    AllocationChange.request_id,
    AllocationChange.created_at,
)


def read_allocation_changes(
    connection: Connection,
    tenant_id: str,
    pool_id: str,
    sku_id: str | None,
    after: int | None,
    limit: int,
) -> Page[AllocationChangeRecord]:
    """这个池的配额变更，按 id 倒序（最新在前）、严格小于 after。

    sku_id 为 None 时不按 SKU 筛；不存在或属于别的租户的 SKU 得空列表：
    查询限在本租户的池里。
    """
    statement = select(*_CHANGE_COLUMNS).where(
        AllocationChange.tenant_id == tenant_id, AllocationChange.pool_id == pool_id
    )
    if sku_id is not None:
        statement = statement.where(AllocationChange.sku_id == sku_id)
    if after is not None:
        statement = statement.where(AllocationChange.id < after)
    statement = statement.order_by(AllocationChange.id.desc()).limit(limit + 1)
    records = [AllocationChangeRecord(**row) for row in connection.execute(statement).mappings()]
    return _page(records, limit, lambda record: str(record.id))


# --- 平台商品 ---


_LISTING_COLUMNS = tuple(getattr(SkuListing, field.name) for field in fields(ListingRecord))


def read_admin_listing(
    connection: Connection, tenant_id: str, listing_id: str
) -> tuple[ListingRecord | None, str | None]:
    """本租户的这条平台商品（不是本租户的为 None），以及它所属的租户（不存在为 None）。"""
    listing = read_listing(connection, tenant_id, listing_id)
    if listing is not None:
        return listing, tenant_id
    return None, listing_owner(connection, listing_id)


def read_listings(
    connection: Connection,
    tenant_id: str,
    channel_id: str | None,
    sku_id: str | None,
    status: str | None,
    after: str | None,
    limit: int,
) -> Page[ListingRecord]:
    """本租户的平台商品，按 listing_id 升序、严格在 after 之后；过滤为 None 时不按它筛。

    不存在或属于别的租户的入口与 SKU 得空列表：查询限在本租户。
    """
    statement = select(*_LISTING_COLUMNS).where(SkuListing.tenant_id == tenant_id)
    if channel_id is not None:
        statement = statement.where(SkuListing.channel_id == channel_id)
    if sku_id is not None:
        statement = statement.where(SkuListing.sku_id == sku_id)
    if status is not None:
        statement = statement.where(SkuListing.status == status)
    if after is not None:
        statement = statement.where(SkuListing.listing_id > after)
    statement = statement.order_by(SkuListing.listing_id).limit(limit + 1)
    records = [ListingRecord(**row) for row in connection.execute(statement).mappings()]
    return _page(records, limit, lambda record: record.listing_id)


# --- 平台订单 ---


@dataclass(frozen=True)
class ChannelEntry:
    """一个入口所属的租户、种类、状态与平台（不按租户过滤，供接口判跨租户）。"""

    tenant_id: str
    kind: str
    status: str
    platform: str | None = None  # 只有 platform 入口才有


def read_channel_entry(connection: Connection, channel_id: str) -> ChannelEntry | None:
    """这个入口（不存在为 None）；不按租户过滤。"""
    columns = (SalesChannel.tenant_id, SalesChannel.kind, SalesChannel.status)
    row = connection.execute(
        select(*columns, SalesChannel.platform).where(SalesChannel.channel_id == channel_id)
    ).first()
    if row is None:
        return None
    return ChannelEntry(row.tenant_id, row.kind, row.status, row.platform)


# 列表的 attention 取这个值时列出 attention 非空的订单。
ANY_ATTENTION = "any"


@dataclass(frozen=True)
class PlatformOrderRecord:
    """platform_orders 的一行，不含 tenant_id 与补拉的两列。"""

    platform_order_row_id: str
    channel_id: str
    platform_order_id: str
    order_ref: str
    stage: str
    attention: str | None
    attention_code: str | None
    ready_at: datetime | None
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True)
class PlatformOrderLineRecord:
    """platform_order_lines 的一行，不含 known_discrepancy_note。"""

    tenant_id: str
    platform_order_row_id: str
    platform_line_id: str
    platform_item_id: str
    platform_model_id: str
    sku_id: str | None
    quantity: int
    cancelled_qty: int
    quota_taken: int
    quota_returned: int
    line_ref: str | None
    known_discrepancy: bool


@dataclass(frozen=True)
class PlatformEventRecord:
    """收件箱的一行里给后台看的列。"""

    event_row_id: str
    action: str
    source: str
    event_key: str
    payload: dict[str, Any]
    received_at: datetime
    applied_at: datetime | None
    result: str | None
    result_code: str | None
    corrects_event_row_id: str | None  # 改正事件指向被改正的事件，别的为 None


@dataclass(frozen=True)
class PlatformOrderDetail:
    order: PlatformOrderRecord
    lines: tuple[PlatformOrderLineRecord, ...]  # 按 platform_line_id 升序
    events: tuple[PlatformEventRecord, ...]  # 按 received_at、event_row_id 升序


def _columns(model, record: type) -> tuple:
    return tuple(getattr(model, field.name) for field in fields(record))


_KNOWN = "known_discrepancy"
_ORDER_COLUMNS = _columns(PlatformOrder, PlatformOrderRecord)
_ORDER_LINE_COLUMNS = _columns(PlatformOrderLine, PlatformOrderLineRecord)
_EVENT_COLUMNS = _columns(PlatformEvent, PlatformEventRecord)


def read_platform_orders(
    connection: Connection,
    tenant_id: str,
    channel_id: str | None,
    stage: str | None,
    attention: str | None,
    after: str | None,
    limit: int,
) -> Page[PlatformOrderRecord]:
    """本租户的平台订单，按 platform_order_row_id 倒序（最新在前）、严格小于 after；
    过滤为 None 时不按它筛。attention 为 ANY_ATTENTION 时取 attention 非空的，否则按相等筛。

    不存在或属于别的租户的入口得空列表：查询限在本租户。
    """
    statement = select(*_ORDER_COLUMNS).where(PlatformOrder.tenant_id == tenant_id)
    if channel_id is not None:
        statement = statement.where(PlatformOrder.channel_id == channel_id)
    if stage is not None:
        statement = statement.where(PlatformOrder.stage == stage)
    if attention == ANY_ATTENTION:
        statement = statement.where(PlatformOrder.attention.is_not(None))
    elif attention is not None:
        statement = statement.where(PlatformOrder.attention == attention)
    if after is not None:
        statement = statement.where(PlatformOrder.platform_order_row_id < after)
    statement = statement.order_by(PlatformOrder.platform_order_row_id.desc()).limit(limit + 1)
    records = [PlatformOrderRecord(**row) for row in connection.execute(statement).mappings()]
    return _page(records, limit, lambda record: record.platform_order_row_id)


def read_platform_order(
    connection: Connection, tenant_id: str, platform_order_row_id: str
) -> tuple[PlatformOrderDetail | None, str | None]:
    """本租户的这个平台订单连同各行与各事件（不是本租户的为 None），
    以及它所属的租户（不存在为 None）。在一个读快照里读完。
    """
    _begin_snapshot(connection)
    return platform_order_detail(connection, tenant_id, platform_order_row_id)


def platform_order_detail(
    connection: Connection, tenant_id: str, platform_order_row_id: str
) -> tuple[PlatformOrderDetail | None, str | None]:
    """同 read_platform_order，但不设隔离级别：在调用方已开的事务里读
    （清除待处理标记与记已知差异的命令体在执行器的事务里用它读改完之后的表示）。
    """
    row = (
        connection.execute(
            select(*_ORDER_COLUMNS, PlatformOrder.tenant_id).where(
                PlatformOrder.platform_order_row_id == platform_order_row_id
            )
        )
        .mappings()
        .first()
    )
    if row is None:
        return None, None
    if row["tenant_id"] != tenant_id:
        return None, row["tenant_id"]
    order = PlatformOrderRecord(
        **{field.name: row[field.name] for field in fields(PlatformOrderRecord)}
    )
    lines = (
        connection.execute(
            select(*_ORDER_LINE_COLUMNS)
            .where(
                PlatformOrderLine.tenant_id == tenant_id,
                PlatformOrderLine.platform_order_row_id == platform_order_row_id,
            )
            .order_by(PlatformOrderLine.platform_line_id)
        )
        .mappings()
        .all()
    )
    events = (
        connection.execute(
            select(*_EVENT_COLUMNS)
            .where(
                PlatformEvent.tenant_id == tenant_id,
                PlatformEvent.channel_id == order.channel_id,
                PlatformEvent.platform_order_id == order.platform_order_id,
            )
            .order_by(PlatformEvent.received_at, PlatformEvent.event_row_id)
        )
        .mappings()
        .all()
    )
    detail = PlatformOrderDetail(
        order=order,
        lines=tuple(
            PlatformOrderLineRecord(**(dict(line) | {_KNOWN: bool(line[_KNOWN])})) for line in lines
        ),
        events=tuple(PlatformEventRecord(**event) for event in events),
    )
    return detail, tenant_id


# --- 人工核对 ---


# 人工核对列表游标里两段的分隔符。
MANUAL_CHECK_CURSOR_SEPARATOR = "|"


def manual_check_cursor(check: ManualCheckRecord) -> str:
    """checked_until 的 RFC 3339 微秒 Z 文本加竖线再加 manual_check_id。"""
    checked_until = format_timestamp(check.checked_until)
    return f"{checked_until}{MANUAL_CHECK_CURSOR_SEPARATOR}{check.manual_check_id}"


@dataclass(frozen=True)
class ManualCheckList:
    page: Page[ManualCheckRecord]
    overdue: bool


def _manual_check_overdue(connection: Connection, tenant_id: str, channel_id: str) -> bool:
    """按连接行的 mode 与 mode_changed_at、这个入口 checked_until 的最大值与数据库当前时间
    判人工核对逾期（§3.2，Q-99）；没有连接行的入口不算逾期（同改配额的判法）。
    """
    row = connection.execute(
        select(PlatformConnection.mode, PlatformConnection.mode_changed_at).where(
            PlatformConnection.tenant_id == tenant_id,
            PlatformConnection.channel_id == channel_id,
        )
    ).first()
    if row is None:
        return False
    last_checked_until = connection.execute(
        select(func.max(ManualCheck.checked_until)).where(
            ManualCheck.tenant_id == tenant_id, ManualCheck.channel_id == channel_id
        )
    ).scalar_one()
    now = connection.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()
    return manual_check_overdue(row.mode, last_checked_until, row.mode_changed_at, now)


def read_manual_checks(
    connection: Connection,
    tenant_id: str,
    channel_id: str,
    after: tuple[datetime, str] | None,
    limit: int,
) -> ManualCheckList:
    """这个入口的人工核对，按 (checked_until, manual_check_id) 倒序、严格在 after 之后，
    以及这个入口的人工核对是否逾期。在一个读快照里读完。

    入口属于本租户由调用方先判；after 是已校验过的 (checked_until, manual_check_id)。
    """
    _begin_snapshot(connection)
    statement = select(*MANUAL_CHECK_COLUMNS).where(
        ManualCheck.tenant_id == tenant_id, ManualCheck.channel_id == channel_id
    )
    if after is not None:
        checked_until, manual_check_id = after
        statement = statement.where(
            or_(
                ManualCheck.checked_until < checked_until,
                and_(
                    ManualCheck.checked_until == checked_until,
                    ManualCheck.manual_check_id < manual_check_id,
                ),
            )
        )
    order = (ManualCheck.checked_until.desc(), ManualCheck.manual_check_id.desc())
    statement = statement.order_by(*order).limit(limit + 1)
    records = [manual_check_record(row) for row in connection.execute(statement).mappings()]
    overdue = _manual_check_overdue(connection, tenant_id, channel_id)
    return ManualCheckList(_page(records, limit, manual_check_cursor), overdue)


# --- 告警 ---


def timestamp_cursor(at: datetime, object_id: str) -> str:
    """时间的 RFC 3339 微秒 Z 文本加竖线再加 ID（告警与对账列表的游标）。"""
    return f"{format_timestamp(at)}{MANUAL_CHECK_CURSOR_SEPARATOR}{object_id}"


def alert_owner(connection: Connection, alert_id: str) -> str | None:
    """这条告警所属的租户（不存在为 None）；不按租户过滤，供接口判跨租户。"""
    statement = select(PlatformAlert.tenant_id).where(PlatformAlert.alert_id == alert_id)
    return connection.execute(statement).scalar_one_or_none()


def read_alerts(
    connection: Connection,
    tenant_id: str,
    acked: bool,
    after: tuple[datetime, str] | None,
    limit: int,
) -> Page[AlertRecord]:
    """本租户已确认（acked 为真）或未确认的告警，按 (created_at, alert_id) 倒序、
    严格在 after 之后；after 是已校验过的 (created_at, alert_id)。一条语句读完。
    """
    statement = alerts_statement(tenant_id)
    if acked:
        statement = statement.where(PlatformAlert.acked_at.is_not(None))
    else:
        statement = statement.where(PlatformAlert.acked_at.is_(None))
    if after is not None:
        created_at, alert_id = after
        statement = statement.where(
            or_(
                PlatformAlert.created_at < created_at,
                and_(PlatformAlert.created_at == created_at, PlatformAlert.alert_id < alert_id),
            )
        )
    order = (PlatformAlert.created_at.desc(), PlatformAlert.alert_id.desc())
    statement = statement.order_by(*order).limit(limit + 1)
    records = [AlertRecord(**row) for row in connection.execute(statement).mappings()]
    return _page(records, limit, lambda alert: timestamp_cursor(alert.created_at, alert.alert_id))


# --- 对账记录 ---


@dataclass(frozen=True)
class ReconciliationRecord:
    """reconciliation_runs 的一行；actor_ref 取 reconciliation_started 运营日志的，
    定时的为空。
    """

    run_id: str
    trigger: str
    actor_ref: str | None
    started_at: datetime
    finished_at: datetime | None
    discrepancy_count: int | None


def read_reconciliations(
    connection: Connection,
    tenant_id: str,
    after: tuple[datetime, str] | None,
    limit: int,
) -> Page[ReconciliationRecord]:
    """本租户的对账，按 (started_at, run_id) 倒序、严格在 after 之后；
    after 是已校验过的 (started_at, run_id)。一条语句读完。
    """
    # action 与 object_type 同 platform_reconcile 的常量；那里的导入链连到平台连接服务，
    # 而平台连接服务导入本模块，所以这里不导入它。
    actor_ref = (
        select(PlatformOpsLog.actor_ref)
        .where(
            PlatformOpsLog.tenant_id == ReconciliationRun.tenant_id,
            PlatformOpsLog.action == "reconciliation_started",
            PlatformOpsLog.object_type == "reconciliation",
            PlatformOpsLog.object_id == ReconciliationRun.run_id,
        )
        .order_by(PlatformOpsLog.id.desc())
        .limit(1)
        .scalar_subquery()
    )
    statement = select(
        ReconciliationRun.run_id,
        ReconciliationRun.trigger,
        actor_ref.label("actor_ref"),
        ReconciliationRun.started_at,
        ReconciliationRun.finished_at,
        ReconciliationRun.discrepancy_count,
    ).where(ReconciliationRun.tenant_id == tenant_id)
    if after is not None:
        at, run_id = after
        statement = statement.where(
            or_(
                ReconciliationRun.started_at < at,
                and_(ReconciliationRun.started_at == at, ReconciliationRun.run_id < run_id),
            )
        )
    order = (ReconciliationRun.started_at.desc(), ReconciliationRun.run_id.desc())
    statement = statement.order_by(*order).limit(limit + 1)
    records = [ReconciliationRecord(**row) for row in connection.execute(statement).mappings()]
    return _page(records, limit, lambda run: timestamp_cursor(run.started_at, run.run_id))


# --- 运营日志 ---


@dataclass(frozen=True)
class OpsLogRecord:
    """platform_ops_log 的一行，不含 tenant_id 与 credential_id；作业写的行三个主体列为空。"""

    id: int
    action: str
    object_type: str | None
    object_id: str | None
    before: dict[str, Any] | None
    after: dict[str, Any] | None
    reason: str | None
    actor_ref: str | None
    actor_role: str | None
    request_id: str | None
    created_at: datetime


_OPS_LOG_COLUMNS = _columns(PlatformOpsLog, OpsLogRecord)


def read_ops_log(
    connection: Connection,
    tenant_id: str,
    action: str | None,
    after: int | None,
    limit: int,
) -> Page[OpsLogRecord]:
    """本租户的运营日志，按 id 倒序（最新在前）、严格小于 after；action 为 None 时不按它筛。
    一条语句读完，走 ix_platform_ops_log_tenant_id_id。
    """
    statement = select(*_OPS_LOG_COLUMNS).where(PlatformOpsLog.tenant_id == tenant_id)
    if action is not None:
        statement = statement.where(PlatformOpsLog.action == action)
    if after is not None:
        statement = statement.where(PlatformOpsLog.id < after)
    statement = statement.order_by(PlatformOpsLog.id.desc()).limit(limit + 1)
    records = [OpsLogRecord(**row) for row in connection.execute(statement).mappings()]
    return _page(records, limit, lambda record: str(record.id))


# --- 登录记录 ---


@dataclass(frozen=True)
class LoginAttemptRecord:
    """admin_login_attempts 的一行给后台看的列；不含两个摘要、tenant_id 与账号 ID。

    username 是认出的账号的用户名（认不出为 None）；source_no 是同一个 source_key 在全表里
    按 (occurred_at, id) 最早一条的 id；same_source 为这一行的来源是否就是这次请求的来源。
    """

    id: int
    occurred_at: datetime
    outcome: str
    username: str | None
    source_no: int
    same_source: bool


def read_login_attempts(
    connection: Connection,
    tenant_id: str,
    request_source_key: str,
    outcome: str | None,
    after: int | None,
    limit: int,
) -> Page[LoginAttemptRecord]:
    """本租户与 tenant_id 为空的登录尝试，按 id 倒序（最新在前）、严格小于 after；
    outcome 为 None 时不按它筛。request_source_key 是这次请求来源的 source_key。

    一条语句读完：source_no 是相关子查询（不限租户），走
    ix_admin_login_attempts_source_key_occurred_at（二级索引带着主键，同一时间按 id 排）。
    """
    first = aliased(AdminLoginAttempt)
    source_no = (
        select(first.id)
        .where(first.source_key == AdminLoginAttempt.source_key)
        .order_by(first.occurred_at, first.id)
        .limit(1)
        .scalar_subquery()
    )
    same_source = case((AdminLoginAttempt.source_key == request_source_key, 1), else_=0)
    statement = (
        select(
            AdminLoginAttempt.id,
            AdminLoginAttempt.occurred_at,
            AdminLoginAttempt.outcome,
            AdminAccount.username,
            source_no.label("source_no"),
            same_source.label("same_source"),
        )
        .select_from(AdminLoginAttempt)
        .outerjoin(
            AdminAccount,
            and_(
                AdminAccount.tenant_id == AdminLoginAttempt.tenant_id,
                AdminAccount.admin_account_id == AdminLoginAttempt.admin_account_id,
            ),
        )
        .where(or_(AdminLoginAttempt.tenant_id == tenant_id, AdminLoginAttempt.tenant_id.is_(None)))
    )
    if outcome is not None:
        statement = statement.where(AdminLoginAttempt.outcome == outcome)
    if after is not None:
        statement = statement.where(AdminLoginAttempt.id < after)
    statement = statement.order_by(AdminLoginAttempt.id.desc()).limit(limit + 1)
    records = [
        LoginAttemptRecord(**(dict(row) | {"same_source": bool(row["same_source"])}))
        for row in connection.execute(statement).mappings()
    ]
    return _page(records, limit, lambda record: str(record.id))


# --- 自动写平台暂停 ---


@dataclass(frozen=True)
class WritePauseRecord:
    """这个租户的写入暂停；两个 actor_ref 是设上与解除的主体对应的管理员账号 ID，
    主体不是管理员（例如 system 主体）或列为空时为 None。不含 credential_id。
    """

    paused: bool
    set_actor_ref: str | None
    set_at: datetime | None
    set_reason: str | None
    cleared_actor_ref: str | None
    cleared_at: datetime | None
    cleared_reason: str | None


# 这个租户没有写入暂停行（没有 platform 入口）时的表示。
NO_WRITE_PAUSE = WritePauseRecord(False, None, None, None, None, None, None)


def read_write_pause(connection: Connection, tenant_id: str) -> WritePauseRecord:
    """本租户的写入暂停；没有这一行为 NO_WRITE_PAUSE。一条语句读完：
    设上与解除的命令体在执行器的事务里用它读写完之后的表示。
    """
    set_account = aliased(AdminAccount)
    cleared_account = aliased(AdminAccount)
    statement = (
        select(
            PlatformWritePause.paused,
            set_account.admin_account_id.label("set_actor_ref"),
            PlatformWritePause.set_at,
            PlatformWritePause.set_reason,
            cleared_account.admin_account_id.label("cleared_actor_ref"),
            PlatformWritePause.cleared_at,
            PlatformWritePause.cleared_reason,
        )
        .select_from(PlatformWritePause)
        .outerjoin(
            set_account,
            and_(
                set_account.tenant_id == PlatformWritePause.tenant_id,
                set_account.credential_id == PlatformWritePause.set_credential_id,
            ),
        )
        .outerjoin(
            cleared_account,
            and_(
                cleared_account.tenant_id == PlatformWritePause.tenant_id,
                cleared_account.credential_id == PlatformWritePause.cleared_credential_id,
            ),
        )
        .where(PlatformWritePause.tenant_id == tenant_id)
    )
    row = connection.execute(statement).mappings().first()
    if row is None:
        return NO_WRITE_PAUSE
    return WritePauseRecord(**(dict(row) | {"paused": bool(row["paused"])}))


# --- 平台连接 ---


@dataclass(frozen=True)
class ConnectionRecord:
    """一个 platform 入口的连接行连同入口的列与收件箱积压；不含令牌，只有是否存着令牌。"""

    channel_id: str
    platform: str
    platform_shop_id: str
    channel_status: str
    mode: str
    mode_changed_at: datetime
    takeover_at: datetime | None
    status: str
    app_profile: str
    capabilities: Any  # 库里存的原样，由接口 normalize
    has_token: bool
    access_expires_at: datetime | None
    refresh_expires_at: datetime | None
    last_refreshed_at: datetime | None
    last_synced_at: datetime | None
    pull_cursor: datetime | None
    inbox_backlog: int  # 这个入口 applied_at 为空的收件箱事件数
    oldest_pending_received_at: datetime | None  # 其中最早的 received_at


def read_connections(
    connection: Connection, tenant_id: str, channel_id: str | None = None
) -> list[ConnectionRecord]:
    """本租户全部 platform 入口（不论 active 与否）的连接，按 channel_id 升序；
    channel_id 不为 None 时只读这一个入口。

    一条语句读完（积压是同一语句里的分组子查询），不用另开读快照：
    断开命令在执行器的事务里用它读断开之后的表示。令牌列只判是否为空，不读出来。
    """
    backlog = (
        select(
            PlatformEvent.channel_id,
            func.count().label("inbox_backlog"),
            func.min(PlatformEvent.received_at).label("oldest_pending_received_at"),
        )
        .where(PlatformEvent.tenant_id == tenant_id, PlatformEvent.applied_at.is_(None))
        .group_by(PlatformEvent.channel_id)
        .subquery()
    )
    has_token = or_(
        PlatformConnection.access_token_ciphertext.is_not(None),
        PlatformConnection.refresh_token_ciphertext.is_not(None),
    )
    statement = (
        select(
            SalesChannel.channel_id,
            SalesChannel.platform,
            SalesChannel.platform_shop_id,
            SalesChannel.status.label("channel_status"),
            PlatformConnection.mode,
            PlatformConnection.mode_changed_at,
            PlatformConnection.takeover_at,
            PlatformConnection.status,
            PlatformConnection.app_profile,
            PlatformConnection.capabilities,
            case((has_token, 1), else_=0).label("has_token"),
            PlatformConnection.access_token_expires_at.label("access_expires_at"),
            PlatformConnection.refresh_token_expires_at.label("refresh_expires_at"),
            PlatformConnection.last_refreshed_at,
            PlatformConnection.last_synced_at,
            PlatformConnection.pull_cursor,
            func.coalesce(backlog.c.inbox_backlog, 0).label("inbox_backlog"),
            backlog.c.oldest_pending_received_at,
        )
        .select_from(SalesChannel)
        .join(
            PlatformConnection,
            and_(
                PlatformConnection.tenant_id == SalesChannel.tenant_id,
                PlatformConnection.channel_id == SalesChannel.channel_id,
            ),
        )
        .outerjoin(backlog, backlog.c.channel_id == SalesChannel.channel_id)
        .where(SalesChannel.tenant_id == tenant_id, SalesChannel.kind == PLATFORM)
    )
    if channel_id is not None:
        statement = statement.where(SalesChannel.channel_id == channel_id)
    statement = statement.order_by(SalesChannel.channel_id)
    records = []
    for row in connection.execute(statement).mappings():
        values = dict(row)
        values["has_token"] = bool(values["has_token"])
        values["inbox_backlog"] = int(values["inbox_backlog"])
        records.append(ConnectionRecord(**values))
    return records


@dataclass(frozen=True)
class ConnectionAccess:
    """读平台规格列表要的连接行与入口的列；access 密文只交给服务解密，repr 不带它。"""

    platform: str
    platform_shop_id: str
    status: str
    capabilities: Any  # 库里存的原样，由接口 normalize
    access_token_ciphertext: bytes | None = field(repr=False)


def read_connection_access(
    connection: Connection, tenant_id: str, channel_id: str
) -> ConnectionAccess | None:
    """本租户这个 platform 入口的连接行连同入口的平台与店铺 ID；没有连接行为 None。"""
    statement = (
        select(
            SalesChannel.platform,
            SalesChannel.platform_shop_id,
            PlatformConnection.status,
            PlatformConnection.capabilities,
            PlatformConnection.access_token_ciphertext,
        )
        .select_from(SalesChannel)
        .join(
            PlatformConnection,
            and_(
                PlatformConnection.tenant_id == SalesChannel.tenant_id,
                PlatformConnection.channel_id == SalesChannel.channel_id,
            ),
        )
        .where(
            SalesChannel.tenant_id == tenant_id,
            SalesChannel.channel_id == channel_id,
            SalesChannel.kind == PLATFORM,
        )
    )
    row = connection.execute(statement).mappings().first()
    return None if row is None else ConnectionAccess(**row)


def read_channel_listings(
    connection: Connection, tenant_id: str, channel_id: str
) -> list[ListingRecord]:
    """本租户这个入口的全部平台商品（不论 active 与否），按 platform_item_id、
    platform_model_id 升序；这一对在一个入口里唯一。不分页（V1 的 SKU 少于 100 个）。
    """
    statement = (
        select(*_LISTING_COLUMNS)
        .where(SkuListing.tenant_id == tenant_id, SkuListing.channel_id == channel_id)
        .order_by(SkuListing.platform_item_id, SkuListing.platform_model_id)
    )
    return [ListingRecord(**row) for row in connection.execute(statement).mappings()]


# --- 盘点单 ---


@dataclass(frozen=True)
class AdminCountRecord:
    count: CountRecord
    lines: tuple[CountLineRecord, ...]  # 按 sku_id 升序


_COUNT_COLUMNS = _columns(StockCount, CountRecord)
_COUNT_LINE_COLUMNS = _columns(StockCountLine, CountLineRecord)


def read_counts(
    connection: Connection,
    tenant_id: str,
    pool_id: str,
    status: str | None,
    after: str | None,
    limit: int,
) -> Page[AdminCountRecord]:
    """这个池的盘点单连同各自的盘点行，按 count_id 倒序（最新在前）、严格小于 after；
    status 为 None 时不按它筛。在一个读快照里读完。

    池属于本租户由调用方先判；after 是已校验过形状的 count_id，没带为 None。
    """
    _begin_snapshot(connection)
    statement = select(*_COUNT_COLUMNS).where(
        StockCount.tenant_id == tenant_id, StockCount.pool_id == pool_id
    )
    if status is not None:
        statement = statement.where(StockCount.status == status)
    if after is not None:
        statement = statement.where(StockCount.count_id < after)
    statement = statement.order_by(StockCount.count_id.desc()).limit(limit + 1)
    records = [CountRecord(**row) for row in connection.execute(statement).mappings()]
    page = _page(records, limit, lambda record: record.count_id)
    lines: dict[str, list[CountLineRecord]] = {}
    if page.items:
        rows = connection.execute(
            select(StockCountLine.count_id, *_COUNT_LINE_COLUMNS)
            .where(
                StockCountLine.tenant_id == tenant_id,
                StockCountLine.count_id.in_([count.count_id for count in page.items]),
            )
            .order_by(StockCountLine.count_id, StockCountLine.sku_id)
        ).mappings()
        for row in rows:
            values = dict(row)
            count_id = values.pop("count_id")
            lines.setdefault(count_id, []).append(CountLineRecord(**values))
    items = [AdminCountRecord(count, tuple(lines.get(count.count_id, ()))) for count in page.items]
    return Page(items, page.next_cursor)


# --- 盘点前的收件箱检查 ---


def _payload_listing_keys(payload: Any) -> set[tuple[str, str]]:
    """payload 里各行的 (平台商品 ID, 规格 ID)；只有 created 的行带这两项，
    不合格的行与 payload 跳过（处理它时自会进待处理，这里只是提醒）。
    """
    lines = payload.get(LINES) if isinstance(payload, dict) else None
    if not isinstance(lines, list):
        return set()
    keys = set()
    for line in lines:
        if not isinstance(line, dict):
            continue
        item_id, model_id = line.get(PLATFORM_ITEM_ID), line.get(PLATFORM_MODEL_ID)
        if isinstance(item_id, str) and isinstance(model_id, str):
            keys.add((item_id, model_id))
    return keys


def undrained_sku_ids(
    connection: Connection, tenant_id: str, pool_id: str, sku_ids: Collection[str]
) -> list[str]:
    """sku_ids 里涉及这个池收件箱未处理事件的 SKU，升序（PLATFORM_CHANNELS 第 6.3 节）。

    看这个池全部 platform 入口（不论 active 与否）上 applied_at 为空的事件：
    所属平台订单已存在时，看它各行定下的 sku_id；还不存在时，看 payload 各行
    经这个入口 active 的平台商品解析到的 SKU。普通读，不加锁（契约 §8.3：只是提醒）。
    """
    wanted = set(sku_ids)
    channel_ids = [
        channel.channel_id for channel in _platform_channels(connection, tenant_id, pool_id)
    ]
    if not wanted or not channel_ids:
        return []
    unapplied = and_(
        PlatformEvent.tenant_id == tenant_id,
        PlatformEvent.channel_id.in_(channel_ids),
        PlatformEvent.applied_at.is_(None),
    )
    order_matches = and_(
        PlatformOrder.tenant_id == PlatformEvent.tenant_id,
        PlatformOrder.channel_id == PlatformEvent.channel_id,
        PlatformOrder.platform_order_id == PlatformEvent.platform_order_id,
    )
    settled = (
        select(PlatformOrderLine.sku_id)
        .distinct()
        .select_from(PlatformEvent)
        .join(PlatformOrder, order_matches)
        .join(
            PlatformOrderLine,
            and_(
                PlatformOrderLine.tenant_id == PlatformOrder.tenant_id,
                PlatformOrderLine.platform_order_row_id == PlatformOrder.platform_order_row_id,
            ),
        )
        .where(unapplied, PlatformOrderLine.sku_id.in_(list(wanted)))
    )
    found = set(connection.execute(settled).scalars())
    orphans = (
        select(PlatformEvent.channel_id, PlatformEvent.payload)
        .select_from(PlatformEvent)
        .outerjoin(PlatformOrder, order_matches)
        .where(unapplied, PlatformOrder.platform_order_row_id.is_(None))
    )
    keys = {
        (row.channel_id, item_id, model_id)
        for row in connection.execute(orphans)
        for item_id, model_id in _payload_listing_keys(row.payload)
    }
    if keys:
        resolved = (
            select(SkuListing.sku_id)
            .distinct()
            .where(
                SkuListing.tenant_id == tenant_id,
                tuple_(
                    SkuListing.channel_id, SkuListing.platform_item_id, SkuListing.platform_model_id
                ).in_(sorted(keys)),
                SkuListing.status == ACTIVE,
                SkuListing.sku_id.in_(list(wanted)),
            )
        )
        found.update(connection.execute(resolved).scalars())
    return sorted(found)
