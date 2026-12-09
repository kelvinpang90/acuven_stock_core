"""库存发布的服务（app/services/platform_publish.py）：先补拉、再按配额写平台绝对值，
逐个 SKU 记结果，失败退避，遵守写入暂停与待核对（docs/PLATFORM_CHANNELS.md 第 4、5 节；
契约 0.22 §3.1、§3.2）。

在真 MySQL 上跑，平台用 app/platforms/mock.py 的模拟适配器。连接在 10 分钟前切到自动，
对账、配额与目录变更都直接造数或经已有的服务。退避的等待靠把 platform_publishes 的
created_at 往前挪模拟。每个测试建自己的租户，结束时在 finally 里 purge_tenant。
"""

from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime, timedelta
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
from sqlalchemy import Engine, select, text

from app.config import Settings
from app.domain.ids import new_id
from app.domain.periodic import SKIPPED
from app.domain.platform_auth import PUBLISH_JOB, job_lock_name
from app.domain.platform_events import order_lock_name
from app.domain.platform_pull import format_platform_time
from app.domain.requests import STOCK_ADMIN, Actor
from app.models.platform import ChannelAllocation, PoolAllocation
from app.models.platform_ops import PlatformAlert, PlatformConnection, PlatformPublish
from app.platforms.base import (
    PLATFORM_CONTROLLED,
    UNSUPPORTED,
    WRITE_STOCK,
    AuthRevoked,
    OrderLine,
    OrderSnapshot,
    RateLimited,
    Rejected,
    Unknown,
)
from app.platforms.mock import MockPlatform
from app.services import platform_events
from app.services.allocations import (
    ALLOCATIONS_UPDATE,
    prepare_allocation_rows,
    update_allocations,
)
from app.services.command_context import CommandContext
from app.services.idempotency import Execution
from app.services.platform_config import PlatformSecrets
from app.services.platform_events import process_order, record_auto_event
from app.services.platform_publish import PublishRunner
from app.services.platform_pull import PULLED, pull_channel
from tests.integration.conftest import TEST_DATABASE_URL
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_admin,
    add_listing,
    add_reconciliation_run,
    add_sku,
    clear_review_hold,
    create_world,
    purge_tenant,
    relink_listing,
    set_allocation,
    set_write_pause,
    store_tokens,
    update_connection,
)

KEY = bytes(range(32))
SECRETS = PlatformSecrets(token_key=KEY)
WEBHOOK_SECRET = b"mock-webhook-secret"
TTL = 900
STOCK_PATH = "/api/product/stock"


def ago(seconds: int):
    """数据库时间减 seconds 秒的 SQL 表达式。"""
    return text(f"CURRENT_TIMESTAMP(6) - INTERVAL {int(seconds)} SECOND")


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def world(engine: Engine) -> Iterator[PlatformWorld]:
    built = create_world(engine, platform_shop_id=f"shop-{uuid4().hex[:12]}")
    try:
        yield built
    finally:
        purge_tenant(engine, built.tenant_id)


@pytest.fixture
def platform(engine: Engine, world: PlatformWorld) -> MockPlatform:
    """world 的模拟平台：两个令牌存进连接（active，五项能力都可用），连接在 10 分钟前切到自动。"""
    mock = MockPlatform(world.platform, world.platform_shop_id, WEBHOOK_SECRET)
    store_tokens(
        engine,
        world,
        KEY,
        access_token=mock.current_access_token,
        refresh_token=mock.current_refresh_token,
        expires_in=timedelta(hours=4),
    )
    update_connection(engine, world, mode_changed_at=ago(10 * 60))
    return mock


# --- 造数、动作与观察 ---


@dataclass(frozen=True)
class Listed:
    sku_id: str
    listing_id: str
    item_id: str


def listed(
    engine: Engine,
    world: PlatformWorld,
    platform: MockPlatform,
    *,
    quota: int,
    stock: int = 0,
    **values,
) -> Listed:
    """一个 SKU、它在 world 的 platform 入口上的平台商品（没有规格）与配额行，
    平台上同一规格的展示量为 stock。余额为 quota 加 10，values 交给 set_allocation。
    """
    sku_id = add_sku(engine, world.tenant_id)
    item_id = f"item-{uuid4().hex[:12]}"
    listing_id = add_listing(engine, world, sku_id, item_id)
    platform.set_model(item_id, None, stock=stock)
    set_allocation(engine, world, sku_id, quota=quota, stock_balance=quota + 10, **values)
    return Listed(sku_id, listing_id, item_id)


def run(engine: Engine, world: PlatformWorld, platform: MockPlatform) -> str | None:
    settings = Settings(env="demo", git_sha="c" * 40, database_url=TEST_DATABASE_URL)
    return PublishRunner().run_round(
        engine, {world.platform: platform}, SECRETS, settings, database=engine.url.database
    )


def db_now(engine: Engine) -> datetime:
    with engine.connect() as db:
        return db.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()


def writes(platform: MockPlatform) -> list[tuple[str, int]]:
    """模拟平台收到的各次写库存：(平台商品 ID, 写的件数)。"""
    return [(write.item_id, write.quantity) for write in platform.writes]


def stock_reads(platform: MockPlatform) -> int:
    return sum(
        1
        for request in platform.requests
        if request.method == "GET" and urlsplit(request.url).path == STOCK_PATH
    )


def publishes(engine: Engine, world: PlatformWorld, kind: str = "publish") -> list[dict]:
    """这个租户 kind 为 kind 的 platform_publishes 行（写入后读回另记 readback 行）。"""
    table = PlatformPublish.__table__
    statement = (
        select(*table.columns)
        .where(PlatformPublish.tenant_id == world.tenant_id, PlatformPublish.kind == kind)
        .order_by(PlatformPublish.created_at, PlatformPublish.publish_id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def outcome(row: dict) -> tuple:
    return (
        row["kind"],
        row["result"],
        row["target_quantity"],
        row["platform_quantity"],
        row["error_code"],
    )


def alerts(engine: Engine, world: PlatformWorld) -> list[tuple]:
    statement = (
        select(
            PlatformAlert.kind, PlatformAlert.channel_id, PlatformAlert.sku_id, PlatformAlert.detail
        )
        .where(PlatformAlert.tenant_id == world.tenant_id)
        .order_by(PlatformAlert.created_at, PlatformAlert.alert_id)
    )
    with engine.connect() as db:
        return [tuple(row) for row in db.execute(statement)]


def quota_of(engine: Engine, world: PlatformWorld, sku_id: str) -> int:
    statement = select(ChannelAllocation.quota).where(
        ChannelAllocation.tenant_id == world.tenant_id,
        ChannelAllocation.channel_id == world.channel_id,
        ChannelAllocation.sku_id == sku_id,
    )
    with engine.connect() as db:
        return db.execute(statement).scalar_one()


def age_publishes(engine: Engine, world: PlatformWorld, seconds: int) -> None:
    """把这个租户全部 publish 的 created_at 往前挪 seconds 秒（模拟等了这么久）。"""
    with engine.begin() as db:
        db.execute(
            text(
                "UPDATE platform_publishes"
                " SET created_at = created_at - INTERVAL :seconds SECOND"
                " WHERE tenant_id = :tenant_id"
            ),
            {"seconds": seconds, "tenant_id": world.tenant_id},
        )


def new_order_id() -> str:
    return f"2612{uuid4().hex[:10].upper()}"


def sell(
    engine: Engine, world: PlatformWorld, platform: MockPlatform, item: Listed, quantity: int
) -> str:
    """平台上新卖出 quantity 件：一张 30 秒前下单的新订单，平台自己扣掉展示量；返回订单号。

    要晚于上一轮补拉推到的游标（数据库时间减 1 分钟），否则补拉拉不到它。
    """
    at = db_now(engine) - timedelta(seconds=30)
    order_id = new_order_id()
    platform.set_order(
        OrderSnapshot(
            platform_order_id=order_id,
            shop_id=world.platform_shop_id,
            updated_at=at,
            created_at=at,
            ready_to_ship_at=None,
            return_requested_at=None,
            lines=(OrderLine("L-1", item.item_id, "-", quantity, 0),),
        )
    )
    platform.set_stock(item.item_id, None, platform.stock(item.item_id, None) - quantity)
    return order_id


def change_quota(engine: Engine, world: PlatformWorld, sku_id: str, quota: int) -> None:
    """经改配额的服务（allocations.update 的命令体）把这个入口的 Q 改成 quota，提交。"""
    admin_id = add_admin(engine, world)
    with engine.connect() as db:
        version = db.execute(
            select(PoolAllocation.version).where(
                PoolAllocation.tenant_id == world.tenant_id,
                PoolAllocation.pool_id == world.pool_id,
                PoolAllocation.sku_id == sku_id,
            )
        ).scalar_one()
        db.rollback()
        body = {
            "pool_id": world.pool_id,
            "sku_id": sku_id,
            "expected_version": version,
            "quotas": [
                {
                    "channel_id": world.channel_id,
                    "expected_quota": quota_of(engine, world, sku_id),
                    "quota": quota,
                }
            ],
            "reason": "rebalance",
        }
        context = CommandContext(
            tenant_id=world.tenant_id,
            channel_id=None,
            pool_id=None,
            credential_id=admin_id,
            actor=Actor("admin-1", STOCK_ADMIN),
            request_id=new_id("req"),
            idempotency_key=None,
            reservation_ttl_seconds=None,
        )
        prepare_allocation_rows(world.tenant_id, world.pool_id, sku_id)(db)
        with db.begin():
            update_allocations(Execution(context, db, ALLOCATIONS_UPDATE, "0" * 64), body)


def hold_lock(engine: Engine, name: str):
    """在另一个连接上取命名锁；返回这个连接（用完 release）。"""
    holder = engine.connect()
    acquired = holder.execute(text("SELECT GET_LOCK(:name, 0)"), {"name": name}).scalar()
    holder.rollback()
    assert acquired == 1
    return holder


def release(holder, name: str) -> None:
    holder.execute(text("SELECT RELEASE_LOCK(:name)"), {"name": name})
    holder.rollback()
    holder.close()


# --- 什么时候写 ---


def test_writes_wait_for_a_reconciliation_then_follow_the_triggers(engine, world, platform):
    item = listed(engine, world, platform, quota=5, stock=9)
    # 对账在切到自动之前跑完、或之后开始而还没跑完：都不写。
    add_reconciliation_run(engine, world, started_at=ago(20 * 60))
    add_reconciliation_run(engine, world, finished=False)
    assert run(engine, world, platform) is None
    assert platform.writes == []
    assert publishes(engine, world) == []

    # 切到自动之后跑完一次对账：第一次写入当前 Q。
    add_reconciliation_run(engine, world)
    run(engine, world, platform)
    assert writes(platform) == [(item.item_id, 5)]
    [row] = publishes(engine, world)
    assert outcome(row) == ("publish", "confirmed", 5, 5, None)
    assert row["channel_id"] == world.channel_id
    assert (row["sku_id"], row["listing_id"]) == (item.sku_id, item.listing_id)
    assert platform.stock(item.item_id, None) == 5

    # 没有新的触发：不再写。
    run(engine, world, platform)
    assert len(platform.writes) == 1

    # 平台卖出一件，经补拉处理、Q 减 1；平台自己扣了展示量，Core 不再写。
    order_id = sell(engine, world, platform, item, 1)
    adapters = {world.platform: platform}
    pulled = pull_channel(engine, adapters, SECRETS, world.tenant_id, world.channel_id, to_now=True)
    assert pulled == PULLED
    result = process_order(
        engine, world.tenant_id, world.channel_id, order_id, reservation_ttl_seconds=TTL
    )
    assert result.reason is None
    assert quota_of(engine, world, item.sku_id) == 4
    run(engine, world, platform)
    assert len(platform.writes) == 1
    assert platform.stock(item.item_id, None) == 4

    # 改了配额之后写新值，只写一次。
    change_quota(engine, world, item.sku_id, 7)
    run(engine, world, platform)
    run(engine, world, platform)
    # 写给平台的都是绝对值（Q 本身），不是增减。
    assert writes(platform) == [(item.item_id, 5), (item.item_id, 7)]
    assert {write.model_id for write in platform.writes} == {"-"}
    assert platform.stock(item.item_id, None) == 7
    assert [outcome(row) for row in publishes(engine, world)] == [
        ("publish", "confirmed", 5, 5, None),
        ("publish", "confirmed", 7, 7, None),
    ]


def test_relinking_a_listing_writes_once(engine, world, platform):
    old = listed(engine, world, platform, quota=0, stock=3)
    target_sku = add_sku(engine, world.tenant_id)
    set_allocation(engine, world, target_sku, quota=3, stock_balance=13)
    add_reconciliation_run(engine, world)
    run(engine, world, platform)
    assert writes(platform) == [(old.item_id, 0)]

    # 同一条平台商品改挂到 target_sku（沿用 listing_id）：写 target_sku 的 Q 一次。
    relink_listing(engine, world, old.listing_id, target_sku)
    run(engine, world, platform)
    run(engine, world, platform)
    assert writes(platform) == [(old.item_id, 0), (old.item_id, 3)]
    last = publishes(engine, world)[-1]
    assert (last["sku_id"], last["listing_id"]) == (target_sku, old.listing_id)
    assert outcome(last) == ("publish", "confirmed", 3, 3, None)


def test_clearing_a_review_hold_writes_once(engine, world, platform):
    item = listed(engine, world, platform, quota=5, stock=5)
    add_reconciliation_run(engine, world)
    run(engine, world, platform)
    assert writes(platform) == [(item.item_id, 5)]

    # 恢复了 Q 而平台没有自动加回，读回设上了待核对：不写。
    set_allocation(engine, world, item.sku_id, quota=6, review_hold=True)
    run(engine, world, platform)
    assert len(platform.writes) == 1

    # 只改掉标记、没有 review_hold_cleared 日志：没有触发。
    clear_review_hold(engine, world, item.sku_id, log=False)
    run(engine, world, platform)
    assert len(platform.writes) == 1

    # 管理员核对后解除（记日志）：按解除时的 Q 写一次。
    set_allocation(engine, world, item.sku_id, quota=6, review_hold=True)
    clear_review_hold(engine, world, item.sku_id)
    run(engine, world, platform)
    run(engine, world, platform)
    assert writes(platform) == [(item.item_id, 5), (item.item_id, 6)]


# --- 发布前先补拉 ---


def test_a_new_platform_order_is_processed_before_the_write(engine, world, platform):
    item = listed(engine, world, platform, quota=5, stock=5)
    add_reconciliation_run(engine, world)
    sell(engine, world, platform, item, 2)

    run(engine, world, platform)
    assert quota_of(engine, world, item.sku_id) == 3
    assert writes(platform) == [(item.item_id, 3)]
    [row] = publishes(engine, world)
    assert outcome(row) == ("publish", "confirmed", 3, 3, None)


def test_a_partial_pull_skips_the_channel_for_the_round(engine, world, platform):
    item = listed(engine, world, platform, quota=5)
    add_reconciliation_run(engine, world)
    # 游标在 30 小时前：一轮只拉 24 小时，partial。
    update_connection(engine, world, pull_cursor=ago(30 * 3600))

    run(engine, world, platform)
    assert platform.writes == []
    assert publishes(engine, world) == []

    # 下一轮从游标拉到当前时刻，照常写。
    run(engine, world, platform)
    assert writes(platform) == [(item.item_id, 5)]


def test_an_order_locked_elsewhere_skips_the_channel_for_the_round(
    engine, world, platform, monkeypatch
):
    item = listed(engine, world, platform, quota=5)
    add_reconciliation_run(engine, world)
    order_id = new_order_id()
    payload = {
        "lines": [
            {
                "platform_line_id": "L-1",
                "platform_item_id": item.item_id,
                "platform_model_id": "-",
                "quantity": 1,
            }
        ],
        "platform_time": format_platform_time(db_now(engine)),
    }
    assert record_auto_event(
        engine,
        world.tenant_id,
        world.channel_id,
        order_id,
        "",
        "created",
        f"evt-{uuid4().hex}",
        "webhook",
        payload,
    )
    monkeypatch.setattr(platform_events, "ORDER_LOCK_WAIT_SECONDS", 0)
    name = order_lock_name(engine.url.database, world.tenant_id, world.channel_id, order_id)

    holder = hold_lock(engine, name)
    try:
        run(engine, world, platform)
        assert platform.writes == []
        assert publishes(engine, world) == []
        assert quota_of(engine, world, item.sku_id) == 5
    finally:
        release(holder, name)

    # 锁放开之后：先处理完这张订单，再写处理之后的 Q。
    run(engine, world, platform)
    assert quota_of(engine, world, item.sku_id) == 4
    assert writes(platform) == [(item.item_id, 4)]


# --- 写入暂停与待核对 ---


def test_a_write_pause_skips_the_whole_tenant(engine, world, platform):
    item = listed(engine, world, platform, quota=5)
    add_reconciliation_run(engine, world)
    set_write_pause(engine, world, True)

    run(engine, world, platform)
    assert platform.requests == []
    assert publishes(engine, world) == []

    set_write_pause(engine, world, False)
    run(engine, world, platform)
    assert writes(platform) == [(item.item_id, 5)]


def test_a_review_hold_skips_only_that_sku(engine, world, platform):
    held = listed(engine, world, platform, quota=5, review_hold=True)
    free = listed(engine, world, platform, quota=6)
    add_reconciliation_run(engine, world)

    run(engine, world, platform)
    assert writes(platform) == [(free.item_id, 6)]
    assert [row["sku_id"] for row in publishes(engine, world)] == [free.sku_id]
    assert platform.stock(held.item_id, None) == 0


# --- 结果与退避 ---


def test_rejected_writes_back_off_and_alert_once(engine, world, platform):
    item = listed(engine, world, platform, quota=5)
    add_reconciliation_run(engine, world)
    for _ in range(4):
        platform.queue(WRITE_STOCK, Rejected)

    run(engine, world, platform)
    assert len(platform.writes) == 1
    [row] = publishes(engine, world)
    assert outcome(row) == ("publish", "failed", 5, None, "mock_rejected")

    # 第 n 次失败之后等 1、2、4 分钟。
    for minutes in (1, 2, 4):
        written = len(platform.writes)
        if written < 3:
            assert alerts(engine, world) == []
        age_publishes(engine, world, minutes * 60 - 15)
        run(engine, world, platform)
        assert len(platform.writes) == written
        age_publishes(engine, world, 30)
        run(engine, world, platform)
        assert len(platform.writes) == written + 1

    rows = publishes(engine, world)
    assert [row["result"] for row in rows] == ["failed"] * 4
    # 连续 3 条失败记一条告警，第 4 条不重复。
    assert alerts(engine, world) == [
        (
            "publish_failed",
            world.channel_id,
            item.sku_id,
            {"result": "failed", "error_code": "mock_rejected"},
        )
    ]

    # 退避过去、平台不再拒绝：写成，之后没有新的触发就不再写。
    age_publishes(engine, world, 8 * 60 + 15)
    run(engine, world, platform)
    run(engine, world, platform)
    assert writes(platform) == [(item.item_id, 5)] * 5
    assert outcome(publishes(engine, world)[-1]) == ("publish", "confirmed", 5, 5, None)
    assert len(alerts(engine, world)) == 1


def test_an_unknown_result_is_read_back(engine, world, platform):
    same = listed(engine, world, platform, quota=5, stock=5)
    other = listed(engine, world, platform, quota=5, stock=2)
    add_reconciliation_run(engine, world)
    platform.queue(WRITE_STOCK, Unknown)
    platform.queue(WRITE_STOCK, Unknown)

    run(engine, world, platform)
    assert len(platform.writes) == 2
    # 两个结果未知各读回一次，写完之后对 confirmed 的那一个再读回比对一次。
    assert stock_reads(platform) == 3
    rows = {row["sku_id"]: row for row in publishes(engine, world)}
    # 读回等于写的值：confirmed；不等：unknown，记读到的值。
    assert outcome(rows[same.sku_id]) == ("publish", "confirmed", 5, 5, None)
    assert outcome(rows[other.sku_id]) == ("publish", "unknown", 5, 2, "Unknown")
    [checked] = publishes(engine, world, "readback")
    assert checked["sku_id"] == same.sku_id
    assert outcome(checked) == ("readback", "matched", 5, 5, None)

    # 已落定的不再写；结果未知的在退避中。
    run(engine, world, platform)
    assert len(platform.writes) == 2


def test_unsupported_and_platform_controlled_are_not_rewritten(engine, world, platform):
    unsupported = listed(engine, world, platform, quota=5)
    controlled = listed(engine, world, platform, quota=6)
    platform.set_write_outcome(unsupported.item_id, None, UNSUPPORTED)
    platform.set_write_outcome(controlled.item_id, None, PLATFORM_CONTROLLED)
    add_reconciliation_run(engine, world)

    run(engine, world, platform)
    rows = {row["sku_id"]: row for row in publishes(engine, world)}
    assert outcome(rows[unsupported.sku_id]) == ("publish", "unsupported", 5, 5, None)
    assert outcome(rows[controlled.sku_id]) == ("publish", "platform_controlled", 6, 6, None)

    run(engine, world, platform)
    assert len(platform.writes) == 2
    assert len(publishes(engine, world)) == 2


def test_rate_limiting_stops_the_channel_for_the_round(engine, world, platform):
    first, second = sorted(
        (listed(engine, world, platform, quota=5), listed(engine, world, platform, quota=6)),
        key=lambda item: item.sku_id,
    )
    add_reconciliation_run(engine, world)
    platform.queue(WRITE_STOCK, RateLimited)

    run(engine, world, platform)
    assert writes(platform) == [(first.item_id, 5)]
    [row] = publishes(engine, world)
    assert row["sku_id"] == first.sku_id
    assert outcome(row) == ("publish", "unknown", 5, None, "mock_rate_limited")

    # 下一轮：第一个在退避中，第二个照写。
    run(engine, world, platform)
    assert writes(platform) == [(first.item_id, 5), (second.item_id, 6)]


def test_a_revoked_authorization_marks_the_connection(engine, world, platform):
    first, second = sorted(
        (listed(engine, world, platform, quota=5), listed(engine, world, platform, quota=6)),
        key=lambda item: item.sku_id,
    )
    add_reconciliation_run(engine, world)
    platform.queue(WRITE_STOCK, AuthRevoked)

    run(engine, world, platform)
    assert writes(platform) == [(first.item_id, 5)]
    assert publishes(engine, world) == []
    statement = select(PlatformConnection.status).where(
        PlatformConnection.tenant_id == world.tenant_id,
        PlatformConnection.channel_id == world.channel_id,
    )
    with engine.connect() as db:
        assert db.execute(statement).scalar_one() == "revoked"
    assert [alert[:2] for alert in alerts(engine, world)] == [("auth_failed", world.channel_id)]

    # 连接不再 active：之后不写。
    run(engine, world, platform)
    assert len(platform.writes) == 1
    assert platform.stock(second.item_id, None) == 0


# --- 作业锁 ---


def test_a_held_job_lock_skips_the_round(engine, world, platform):
    item = listed(engine, world, platform, quota=5)
    add_reconciliation_run(engine, world)
    name = job_lock_name(engine.url.database, PUBLISH_JOB)

    holder = hold_lock(engine, name)
    try:
        assert run(engine, world, platform) == SKIPPED
        assert platform.requests == []
        assert publishes(engine, world) == []
    finally:
        release(holder, name)

    assert run(engine, world, platform) is None
    assert writes(platform) == [(item.item_id, 5)]
