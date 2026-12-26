"""平台事件测试共用的造数与清理（契约 §5.10、§3.1、§2.9、§3.2）。

create_world 直接插行建一个租户：地点、live 的池（切 live 的主体是 system 主体）、
一个 platform 入口（连同连接行与租户的写入暂停行）与一个 backoffice 入口，提交。
SKU、平台商品与配额行由各自的函数另建、提交；连接的加密令牌由 store_tokens 写。
发布要的对账、写入暂停、改挂与解除待核对也由各自的函数直接造数（不经后台命令的判定）。
要过不变量自查的余额用 receive_stock 照流水加（set_allocation 的 stock_balance 不写流水）。

测试结束时在 finally 里 purge_tenant 删掉这个租户的全部行：
池行上 went_live_credential_id 指向 credentials 的外键是 use_alter 的，
与 credentials → sales_channels → stock_pools 成环，按表的先后删不干净，
所以关掉外键检查、逐表按 tenant_id 删。只给测试用。
"""

from dataclasses import dataclass
from datetime import datetime, timedelta
from secrets import token_bytes

from sqlalchemy import Connection, Engine, insert, select, text, update
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.exc import SQLAlchemyError

from app.domain.catalog import LISTING_RELINKED
from app.domain.ids import new_id
from app.domain.platform_auth import AVAILABLE, CAPABILITIES
from app.domain.platform_cipher import ACCESS, NONCE_BYTES, REFRESH, encrypt_token
from app.models.catalog import NOW, CatalogChange, Product, Sku, Tenant
from app.models.inventory import LedgerEntry, Location, SalesChannel, StockBalance, StockPool
from app.models.platform import ChannelAllocation, PlatformOrder, PoolAllocation, SkuListing
from app.models.platform_ops import (
    PlatformConnection,
    PlatformOpsLog,
    PlatformWritePause,
    ReconciliationRun,
)
from app.models.service_auth import Credential

ACTIVE = "active"
AUTO = "auto"
SHOPEE = "shopee"
TIKTOK_SHOP = "tiktok_shop"
WENT_LIVE_AT = datetime(2026, 11, 20, 8, 0)
CONFIRMED_AT = datetime(2026, 11, 26, 8, 0)


@dataclass(frozen=True)
class PlatformWorld:
    tenant_id: str
    pool_id: str
    channel_id: str  # active 的 platform 入口，连接为 auto、active
    backoffice_channel_id: str
    system_credential_id: str
    platform: str
    platform_shop_id: str


def _add_platform_channel(
    db: Connection,
    tenant_id: str,
    pool_id: str,
    *,
    platform: str,
    platform_shop_id: str,
    mode: str,
    connection_status: str,
    status: str,
) -> str:
    channel_id = new_id("chan")
    db.execute(
        insert(SalesChannel).values(
            channel_id=channel_id,
            tenant_id=tenant_id,
            pool_id=pool_id,
            name="Platform shop",
            status=status,
            kind="platform",
            platform=platform,
            platform_shop_id=platform_shop_id,
        )
    )
    db.execute(
        insert(PlatformConnection).values(
            tenant_id=tenant_id, channel_id=channel_id, mode=mode, status=connection_status
        )
    )
    return channel_id


def create_world(
    engine: Engine,
    *,
    platform: str = SHOPEE,
    platform_shop_id: str = "shop-1",
    mode: str = AUTO,
    connection_status: str = ACTIVE,
) -> PlatformWorld:
    """一个租户、它的 system 主体、live 的池、一个 platform 入口
    与一个 backoffice 入口，提交。
    """
    tenant_id, location_id, pool_id = new_id("ten"), new_id("loc"), new_id("pool")
    credential_id = new_id("cred")
    with engine.begin() as db:
        db.execute(insert(Tenant).values(tenant_id=tenant_id, name="Tenant", status=ACTIVE))
        db.execute(
            insert(Location).values(
                location_id=location_id, tenant_id=tenant_id, name="Warehouse", status=ACTIVE
            )
        )
        db.execute(
            insert(Credential).values(
                credential_id=credential_id,
                tenant_id=tenant_id,
                channel_id=None,
                name="platform_events",
                scopes=[],
                kind="system",
                status=ACTIVE,
            )
        )
        db.execute(
            insert(StockPool).values(
                pool_id=pool_id,
                tenant_id=tenant_id,
                location_id=location_id,
                name="Main",
                status="live",
                went_live_at=WENT_LIVE_AT,
                went_live_credential_id=credential_id,
                went_live_actor_ref="admin-1",
                went_live_request_id=new_id("req"),
            )
        )
        channel_id = _add_platform_channel(
            db,
            tenant_id,
            pool_id,
            platform=platform,
            platform_shop_id=platform_shop_id,
            mode=mode,
            connection_status=connection_status,
            status=ACTIVE,
        )
        db.execute(insert(PlatformWritePause).values(tenant_id=tenant_id))
        backoffice_channel_id = new_id("chan")
        db.execute(
            insert(SalesChannel).values(
                channel_id=backoffice_channel_id,
                tenant_id=tenant_id,
                pool_id=pool_id,
                name="Backoffice",
                status=ACTIVE,
                kind="backoffice",
            )
        )
    return PlatformWorld(
        tenant_id=tenant_id,
        pool_id=pool_id,
        channel_id=channel_id,
        backoffice_channel_id=backoffice_channel_id,
        system_credential_id=credential_id,
        platform=platform,
        platform_shop_id=platform_shop_id,
    )


def add_platform_channel(
    engine: Engine,
    world: PlatformWorld,
    *,
    platform: str = TIKTOK_SHOP,
    platform_shop_id: str = "shop-2",
    mode: str = AUTO,
    connection_status: str = ACTIVE,
    status: str = ACTIVE,
) -> str:
    """同一个池上再开一个 platform 入口（连同连接行），提交；返回 channel_id。"""
    with engine.begin() as db:
        return _add_platform_channel(
            db,
            world.tenant_id,
            world.pool_id,
            platform=platform,
            platform_shop_id=platform_shop_id,
            mode=mode,
            connection_status=connection_status,
            status=status,
        )


def store_tokens(
    engine: Engine,
    world: PlatformWorld,
    key: bytes,
    *,
    access_token: str,
    refresh_token: str,
    expires_in: timedelta,
    capabilities: dict[str, str] | None = None,
    channel_id: str | None = None,
) -> bytes:
    """把这个入口（默认 world 的 platform 入口）的连接直接写成 active，
    两个令牌用主密钥加密存下，access 在数据库时间加 expires_in 时到期（可为负，即已到期），
    提交；返回 refresh 密文。capabilities 不给时五项都是 available。
    """
    channel_id = channel_id or world.channel_id
    if capabilities is None:
        capabilities = {name: AVAILABLE for name in CAPABILITIES}

    def sealed(token: str, kind: str) -> bytes:
        return encrypt_token(
            key,
            token_bytes(NONCE_BYTES),
            token,
            tenant_id=world.tenant_id,
            channel_id=channel_id,
            kind=kind,
        )

    refresh = sealed(refresh_token, REFRESH)
    seconds = int(expires_in.total_seconds())
    with engine.begin() as db:
        db.execute(
            update(PlatformConnection)
            .where(
                PlatformConnection.tenant_id == world.tenant_id,
                PlatformConnection.channel_id == channel_id,
            )
            .values(
                status=ACTIVE,
                capabilities=capabilities,
                access_token_ciphertext=sealed(access_token, ACCESS),
                access_token_expires_at=text(
                    "CURRENT_TIMESTAMP(6) + INTERVAL :seconds SECOND"
                ).bindparams(seconds=seconds),
                refresh_token_ciphertext=refresh,
                refresh_token_expires_at=None,
            )
        )
    return refresh


def set_takeover(
    engine: Engine,
    world: PlatformWorld,
    takeover_at: datetime | None,
    channel_id: str | None = None,
) -> None:
    """把这个入口（默认 world 的 platform 入口）连接的接管点直接改成 takeover_at，提交。"""
    with engine.begin() as db:
        db.execute(
            update(PlatformConnection)
            .where(
                PlatformConnection.tenant_id == world.tenant_id,
                PlatformConnection.channel_id == (channel_id or world.channel_id),
            )
            .values(takeover_at=takeover_at)
        )


def update_connection(
    engine: Engine, world: PlatformWorld, *, channel_id: str | None = None, **values
) -> None:
    """把这个入口（默认 world 的 platform 入口）的连接行直接改成 values，提交。

    值可以是 SQL 表达式（如数据库时间加减）。
    """
    with engine.begin() as db:
        db.execute(
            update(PlatformConnection)
            .where(
                PlatformConnection.tenant_id == world.tenant_id,
                PlatformConnection.channel_id == (channel_id or world.channel_id),
            )
            .values(**values)
        )


def add_platform_order(
    engine: Engine,
    world: PlatformWorld,
    platform_order_id: str,
    *,
    next_pull_at=None,
    pull_attempts: int = 0,
    channel_id: str | None = None,
) -> str:
    """直接插一个 unpaid 的平台订单（没有订单行），提交；返回 platform_order_row_id。

    next_pull_at 可以是 SQL 表达式（如数据库时间减 1 分钟）。
    """
    row_id = new_id("pfo")
    with engine.begin() as db:
        db.execute(
            insert(PlatformOrder).values(
                platform_order_row_id=row_id,
                tenant_id=world.tenant_id,
                channel_id=channel_id or world.channel_id,
                platform_order_id=platform_order_id,
                order_ref=platform_order_id,
                next_pull_at=next_pull_at,
                pull_attempts=pull_attempts,
            )
        )
    return row_id


def add_admin(engine: Engine, world: PlatformWorld) -> str:
    """这个租户的一个 admin 主体（后台登记的收件箱行记它），提交；返回 credential_id。"""
    credential_id = new_id("cred")
    with engine.begin() as db:
        db.execute(
            insert(Credential).values(
                credential_id=credential_id,
                tenant_id=world.tenant_id,
                channel_id=None,
                name="backoffice admin",
                scopes=[],
                kind="admin",
                status=ACTIVE,
            )
        )
    return credential_id


def add_sku(engine: Engine, tenant_id: str) -> str:
    """一个 active 的商品连同它唯一的 SKU，提交；返回 sku_id。"""
    product_id, sku_id = new_id("prd"), new_id("sku")
    with engine.begin() as db:
        db.execute(
            insert(Product).values(
                product_id=product_id, tenant_id=tenant_id, name="Tee", status=ACTIVE, version=1
            )
        )
        db.execute(
            insert(Sku).values(
                sku_id=sku_id,
                tenant_id=tenant_id,
                product_id=product_id,
                sku_code=new_id("code"),
                name="Tee",
                status=ACTIVE,
                version=1,
            )
        )
    return sku_id


def add_listing(
    engine: Engine,
    world: PlatformWorld,
    sku_id: str,
    platform_item_id: str,
    platform_model_id: str = "-",
    *,
    status: str = ACTIVE,
    channel_id: str | None = None,
) -> str:
    """一条平台商品（默认挂在 world 的 platform 入口上），提交；返回 listing_id。"""
    listing_id = new_id("lst")
    with engine.begin() as db:
        db.execute(
            insert(SkuListing).values(
                listing_id=listing_id,
                tenant_id=world.tenant_id,
                channel_id=channel_id or world.channel_id,
                platform_item_id=platform_item_id,
                platform_model_id=platform_model_id,
                sku_id=sku_id,
                status=status,
                version=1,
                credential_id=world.system_credential_id,
                actor_ref=None,
                actor_role=None,
                request_id=new_id("req"),
            )
        )
    return listing_id


def set_allocation(
    engine: Engine,
    world: PlatformWorld,
    sku_id: str,
    *,
    quota: int = 0,
    pending: int = 0,
    manual_confirmed_quota: int | None = None,
    channel_id: str | None = None,
    stock_balance: int | None = None,
    safety_stock: int | None = None,
    review_hold: bool = False,
) -> None:
    """建好（或改成）这个 SKU 的余额行、池配额行与这个入口的配额行，提交。

    stock_balance、safety_stock 为 None 时不改（新建取默认值 0 与 2）；
    stock_balance 直接写进余额行（没有预留与不可售时即 available），不写流水。
    """
    channel_id = channel_id or world.channel_id
    balance = StockBalance.__table__
    pool = PoolAllocation.__table__
    channel = ChannelAllocation.__table__
    values = {
        "quota": quota,
        "pending": pending,
        "manual_confirmed_quota": manual_confirmed_quota,
        "manual_confirmed_at": None if manual_confirmed_quota is None else CONFIRMED_AT,
        "review_hold": review_hold,
        "review_reason": "readback mismatch" if review_hold else None,
        "review_since": CONFIRMED_AT if review_hold else None,
    }
    balance_values = {} if stock_balance is None else {"stock_balance": stock_balance}
    pool_values = {} if safety_stock is None else {"safety_stock": safety_stock}
    with engine.begin() as db:
        db.execute(
            mysql_insert(balance)
            .values(
                balance_id=new_id("bal"),
                tenant_id=world.tenant_id,
                pool_id=world.pool_id,
                sku_id=sku_id,
                **balance_values,
            )
            .on_duplicate_key_update(balance_id=balance.c.balance_id, **balance_values)
        )
        db.execute(
            mysql_insert(pool)
            .values(tenant_id=world.tenant_id, pool_id=world.pool_id, sku_id=sku_id, **pool_values)
            .on_duplicate_key_update(sku_id=pool.c.sku_id, **pool_values)
        )
        db.execute(
            mysql_insert(channel)
            .values(
                tenant_id=world.tenant_id,
                channel_id=channel_id,
                pool_id=world.pool_id,
                sku_id=sku_id,
                **values,
            )
            .on_duplicate_key_update(**values)
        )


def receive_stock(engine: Engine, world: PlatformWorld, sku_id: str, quantity: int) -> None:
    """照一条 RECEIPT 流水给这个 SKU 的余额行（须已建，如经 set_allocation）加 quantity 件，
    流水与余额行同一事务改、版本加一，不变量自查第 1 项照样对得上，提交。
    """
    where = (
        StockBalance.tenant_id == world.tenant_id,
        StockBalance.pool_id == world.pool_id,
        StockBalance.sku_id == sku_id,
    )
    with engine.begin() as db:
        row = db.execute(
            select(
                StockBalance.stock_balance,
                StockBalance.reserved,
                StockBalance.unavailable,
                StockBalance.paid_pending_dispatch,
                StockBalance.balance_version,
            )
            .where(*where)
            .with_for_update()
        ).one()
        version = row.balance_version + 1
        db.execute(
            insert(LedgerEntry).values(
                entry_id=new_id("led"),
                tenant_id=world.tenant_id,
                pool_id=world.pool_id,
                sku_id=sku_id,
                entry_type="RECEIPT",
                stock_balance_delta=quantity,
                reserved_delta=0,
                unavailable_delta=0,
                paid_pending_dispatch_delta=0,
                stock_balance_after=row.stock_balance + quantity,
                reserved_after=row.reserved,
                unavailable_after=row.unavailable,
                paid_pending_dispatch_after=row.paid_pending_dispatch,
                balance_version_after=version,
                command_id=new_id("cmd"),
                credential_id=world.system_credential_id,
                occurred_at=NOW,
            )
        )
        db.execute(
            update(StockBalance)
            .where(*where)
            .values(
                stock_balance=row.stock_balance + quantity,
                balance_version=version,
                updated_at=NOW,
            )
        )


def add_reconciliation_run(
    engine: Engine,
    world: PlatformWorld,
    *,
    started_at=NOW,
    finished: bool = True,
    trigger: str = "scheduled",
    credential_id: str | None = None,
) -> str:
    """这个租户的一次对账（默认定时的），提交；返回 run_id。

    started_at 可以是 SQL 表达式（默认数据库时间）；finished 为真时 finished_at 取数据库时间、
    差异数为 0，否则两者为空（还没跑完）。trigger 为 manual 时要给发起的 credential_id。
    """
    run_id = new_id("rec")
    with engine.begin() as db:
        db.execute(
            insert(ReconciliationRun).values(
                run_id=run_id,
                tenant_id=world.tenant_id,
                trigger=trigger,
                credential_id=credential_id,
                started_at=started_at,
                finished_at=NOW if finished else None,
                discrepancy_count=0 if finished else None,
            )
        )
    return run_id


def set_write_pause(engine: Engine, world: PlatformWorld, paused: bool) -> None:
    """直接设上或解除这个租户的自动写平台暂停（设上与解除各记 system 主体），提交。"""
    if paused:
        values = {
            "paused": True,
            "set_credential_id": world.system_credential_id,
            "set_at": NOW,
            "set_reason": "restore",
        }
    else:
        values = {
            "paused": False,
            "cleared_credential_id": world.system_credential_id,
            "cleared_at": NOW,
            "cleared_reason": "checked",
        }
    with engine.begin() as db:
        db.execute(
            update(PlatformWritePause)
            .where(PlatformWritePause.tenant_id == world.tenant_id)
            .values(updated_at=NOW, **values)
        )


def relink_listing(engine: Engine, world: PlatformWorld, listing_id: str, sku_id: str) -> None:
    """把这条平台商品直接改挂到 sku_id：行的 sku_id 改掉、版本加一，并照改挂命令的形状
    追加一条 catalog_changes（object_type listing），提交。不做改挂命令的判定。
    """
    with engine.begin() as db:
        listing = db.execute(
            select(SkuListing.sku_id, SkuListing.version).where(
                SkuListing.tenant_id == world.tenant_id, SkuListing.listing_id == listing_id
            )
        ).one()
        product_id = db.execute(
            select(Sku.product_id).where(Sku.tenant_id == world.tenant_id, Sku.sku_id == sku_id)
        ).scalar_one()
        version = listing.version + 1
        db.execute(
            update(SkuListing)
            .where(SkuListing.tenant_id == world.tenant_id, SkuListing.listing_id == listing_id)
            .values(sku_id=sku_id, version=version, updated_at=NOW)
        )
        db.execute(
            insert(CatalogChange).values(
                tenant_id=world.tenant_id,
                event_type=LISTING_RELINKED,
                object_type="listing",
                object_id=listing_id,
                product_id=product_id,
                version=version,
                changes={"sku_id": {"before": listing.sku_id, "after": sku_id}},
                credential_id=world.system_credential_id,
                actor_ref="admin-1",
                actor_role="catalog_admin",
                reason="relink",
                request_id=new_id("req"),
                idempotency_key=new_id("idem"),
            )
        )


def clear_review_hold(
    engine: Engine,
    world: PlatformWorld,
    sku_id: str,
    *,
    log: bool = True,
    channel_id: str | None = None,
) -> None:
    """直接解除这个 SKU 在这个入口（默认 world 的 platform 入口）的待核对，提交。

    log 为真时同一事务追加一条 review_hold_cleared 运营日志，形状照后台的解除命令
    （CORE-TASK-152）：object_type sku、object_id 为 sku_id，前后值为 channel_id、sku_id、
    review_hold、review_reason 四个键（CORE-TASK-121 按 after 里的 channel_id 找）。
    """
    channel_id = channel_id or world.channel_id
    where = (
        ChannelAllocation.tenant_id == world.tenant_id,
        ChannelAllocation.channel_id == channel_id,
        ChannelAllocation.sku_id == sku_id,
    )
    with engine.begin() as db:
        review_reason = db.execute(
            select(ChannelAllocation.review_reason).where(*where)
        ).scalar_one_or_none()
        db.execute(
            update(ChannelAllocation)
            .where(*where)
            .values(review_hold=False, review_reason=None, review_since=None, updated_at=NOW)
        )
        if log:
            before = {
                "channel_id": channel_id,
                "sku_id": sku_id,
                "review_hold": True,
                "review_reason": review_reason,
            }
            db.execute(
                insert(PlatformOpsLog).values(
                    tenant_id=world.tenant_id,
                    action="review_hold_cleared",
                    object_type="sku",
                    object_id=sku_id,
                    before=before,
                    after=before | {"review_hold": False, "review_reason": None},
                    reason="checked",
                    credential_id=world.system_credential_id,
                    actor_ref=None,
                    actor_role=None,
                    request_id=None,
                )
            )


_TENANT_TABLES = text(
    "SELECT c.TABLE_NAME FROM information_schema.COLUMNS AS c"
    " JOIN information_schema.TABLES AS t"
    " ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME"
    " WHERE c.TABLE_SCHEMA = DATABASE() AND c.COLUMN_NAME = 'tenant_id'"
    " AND t.TABLE_TYPE = 'BASE TABLE'"
    " ORDER BY c.TABLE_NAME"
)


def purge_tenant(engine: Engine, tenant_id: str) -> None:
    """删掉这个租户在所有带 tenant_id 列的表里的行，提交。

    在一个连接上关掉外键检查再删；finally 里设回，设不回就作废这个连接，不放回连接池。
    """
    connection = engine.connect()
    try:
        connection.execute(text("SET SESSION foreign_key_checks = 0"))
        tables = list(connection.execute(_TENANT_TABLES).scalars())
        for table in tables:
            connection.execute(
                text(f"DELETE FROM `{table}` WHERE tenant_id = :tenant_id"),
                {"tenant_id": tenant_id},
            )
        connection.commit()
    finally:
        try:
            connection.rollback()
            connection.execute(text("SET SESSION foreign_key_checks = 1"))
            connection.rollback()
        except SQLAlchemyError:
            connection.invalidate()
        connection.close()
