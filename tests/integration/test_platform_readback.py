"""读回比对（app/services/platform_publish.py 的 readback、ReadbackRunner 与写入后读回）：
只比已写过去的 SKU，不同时复核，仍不同才设上待核对并告警（docs/PLATFORM_CHANNELS.md 第 4、5 节；
契约 0.22 §3.2）。

在真 MySQL 上跑，平台用 app/platforms/mock.py 的模拟适配器；造数、发布一轮与观察借
test_platform_publish 的辅助函数。“平台自己改了显示量”用模拟平台的 set_stock，两次读之间改回
与写入之后改掉用包装 read_stock、write_stock 的替身。每个测试建自己的租户，结束时 purge_tenant。
"""

from collections.abc import Iterator, Mapping
from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import Engine, select

from app.config import Settings
from app.models.catalog import NOW
from app.models.platform import ChannelAllocation
from app.models.platform_ops import PlatformOpsLog
from app.platforms.base import READ_STOCK, PlatformAdapter, Rejected
from app.platforms.mock import MockPlatform
from app.services.platform_publish import PublishRunner, ReadbackRunner, readback
from tests.integration.conftest import TEST_DATABASE_URL
from tests.integration.platform_fixtures import (
    TIKTOK_SHOP,
    PlatformWorld,
    add_listing,
    add_platform_channel,
    add_reconciliation_run,
    create_world,
    purge_tenant,
    set_allocation,
    set_write_pause,
    store_tokens,
    update_connection,
)
from tests.integration.test_platform_publish import (
    KEY,
    SECRETS,
    WEBHOOK_SECRET,
    ago,
    alerts,
    change_quota,
    listed,
    outcome,
    publishes,
    quota_of,
    run,
    sell,
    stock_reads,
    writes,
)

MATCHED = "matched"
MISMATCHED = "mismatched"
FAILED = "failed"
SKIPPED = "skipped"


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
    """world 的模拟平台：令牌存进连接（active，五项能力都可用），连接在 10 分钟前切到自动。"""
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


# --- 动作与观察 ---


def settings() -> Settings:
    return Settings(env="demo", git_sha="c" * 40, database_url=TEST_DATABASE_URL)


def check(engine: Engine, world: PlatformWorld, platform: MockPlatform, *skus: str) -> dict:
    """对 world 的 platform 入口上的这些 SKU 调一次 readback。"""
    adapters = {world.platform: platform}
    return readback(
        engine, adapters, SECRETS, world.tenant_id, world.channel_id, skus, settings=settings()
    )


def readbacks(engine: Engine, world: PlatformWorld) -> list[tuple]:
    return [outcome(row) for row in publishes(engine, world, "readback")]


def hold_of(engine: Engine, world: PlatformWorld, sku_id: str, channel_id: str | None = None):
    """这个 SKU 在这个入口（默认 world 的 platform 入口）的 (review_hold, 原因, 时间)。"""
    statement = select(
        ChannelAllocation.review_hold,
        ChannelAllocation.review_reason,
        ChannelAllocation.review_since,
    ).where(
        ChannelAllocation.tenant_id == world.tenant_id,
        ChannelAllocation.channel_id == (channel_id or world.channel_id),
        ChannelAllocation.sku_id == sku_id,
    )
    with engine.connect() as db:
        return tuple(db.execute(statement).one())


def hold_logs(engine: Engine, world: PlatformWorld) -> list[dict]:
    """这个租户的 review_hold_set 运营日志，按写入顺序。"""
    table = PlatformOpsLog.__table__
    statement = (
        select(*table.columns)
        .where(
            PlatformOpsLog.tenant_id == world.tenant_id,
            PlatformOpsLog.action == "review_hold_set",
        )
        .order_by(PlatformOpsLog.id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def publish_round(engine: Engine, adapters: Mapping[str, PlatformAdapter]) -> None:
    PublishRunner().run_round(engine, adapters, SECRETS, settings(), database=engine.url.database)


# --- 比对与设上待核对 ---


def test_a_platform_change_sets_a_review_hold_once(engine, world, platform):
    item = listed(engine, world, platform, quota=5)
    add_reconciliation_run(engine, world)
    run(engine, world, platform)
    assert writes(platform) == [(item.item_id, 5)]

    # 已写过去、读数与 Q 相同：matched，不设待核对。
    assert check(engine, world, platform, item.sku_id) == {item.sku_id: MATCHED}
    assert readbacks(engine, world) == [("readback", MATCHED, 5, 5, None)] * 2
    assert hold_of(engine, world, item.sku_id) == (False, None, None)
    assert alerts(engine, world) == []

    # 有人在卖家后台把显示量改成 8：复核后仍不同。
    platform.set_stock(item.item_id, None, 8)
    assert check(engine, world, platform, item.sku_id) == {item.sku_id: MISMATCHED}
    assert readbacks(engine, world)[-1] == ("readback", MISMATCHED, 5, 8, None)
    held, reason, since = hold_of(engine, world, item.sku_id)
    assert (held, reason) == (True, "readback_mismatch")
    assert since is not None
    [log] = hold_logs(engine, world)
    expected = {"channel_id": world.channel_id, "sku_id": item.sku_id}
    assert (log["object_type"], log["object_id"]) == ("sku", item.sku_id)
    assert log["before"] == expected | {"review_hold": False, "review_reason": None}
    assert log["after"] == expected | {"review_hold": True, "review_reason": "readback_mismatch"}
    assert log["credential_id"] == world.system_credential_id
    assert (log["actor_ref"], log["actor_role"], log["request_id"]) == (None, None, None)
    assert alerts(engine, world) == [
        (
            "readback_mismatch",
            world.channel_id,
            item.sku_id,
            {"quota": 5, "platform_quantity": 8},
        )
    ]

    # 再比对一次：照记一行，不改原来的原因与时间、不再告警；不用 Q 覆盖平台。
    assert check(engine, world, platform, item.sku_id) == {item.sku_id: MISMATCHED}
    assert len(readbacks(engine, world)) == 4
    assert hold_of(engine, world, item.sku_id) == (True, "readback_mismatch", since)
    assert len(hold_logs(engine, world)) == 1
    assert len(alerts(engine, world)) == 1
    assert writes(platform) == [(item.item_id, 5)]
    assert platform.stock(item.item_id, None) == 8
    assert quota_of(engine, world, item.sku_id) == 5


def test_a_difference_gone_on_the_recheck_matches(engine, world, platform, monkeypatch):
    item = listed(engine, world, platform, quota=5)
    add_reconciliation_run(engine, world)
    run(engine, world, platform)
    platform.set_stock(item.item_id, None, 8)

    # 替身：第一次读到 8 之后把平台改回 5。
    read_stock = platform.read_stock
    calls: list[int] = []

    def flapping(auth, models):
        found = read_stock(auth, models)
        calls.append(len(calls))
        if len(calls) == 1:
            platform.set_stock(item.item_id, None, 5)
        return found

    monkeypatch.setattr(platform, "read_stock", flapping)

    assert check(engine, world, platform, item.sku_id) == {item.sku_id: MATCHED}
    assert len(calls) == 2
    # 第一次的不同不记行，只记复核的结果。
    assert readbacks(engine, world) == [("readback", MATCHED, 5, 5, None)] * 2
    assert hold_of(engine, world, item.sku_id) == (False, None, None)
    assert hold_logs(engine, world) == []
    assert alerts(engine, world) == []


# --- 哪些 SKU 拿来比 ---


def test_quotas_not_yet_written_are_not_compared(engine, world, platform):
    item = listed(engine, world, platform, quota=5)
    add_reconciliation_run(engine, world)
    run(engine, world, platform)
    reads = stock_reads(platform)

    # 改了配额还没写过去；新挂上的平台商品还没写过：都不比，不读平台、不记行。
    change_quota(engine, world, item.sku_id, 7)
    fresh = listed(engine, world, platform, quota=3, stock=9)
    skus = (item.sku_id, fresh.sku_id)
    assert check(engine, world, platform, *skus) == dict.fromkeys(skus, SKIPPED)
    assert stock_reads(platform) == reads
    assert len(readbacks(engine, world)) == 1
    assert hold_of(engine, world, fresh.sku_id)[0] is False

    # 发布作业写过去之后照常比。
    run(engine, world, platform)
    assert sorted(writes(platform)[1:]) == sorted([(item.item_id, 7), (fresh.item_id, 3)])
    assert check(engine, world, platform, *skus) == dict.fromkeys(skus, MATCHED)

    # 刚切到自动、在这之后还没写过：不比。
    update_connection(engine, world, mode_changed_at=NOW)
    reads = stock_reads(platform)
    assert check(engine, world, platform, *skus) == dict.fromkeys(skus, SKIPPED)
    assert stock_reads(platform) == reads


def test_a_platform_sale_is_processed_before_comparing(engine, world, platform):
    item = listed(engine, world, platform, quota=5)
    add_reconciliation_run(engine, world)
    run(engine, world, platform)

    # 平台卖出一件、自己扣了展示量：readback 先补拉处理（Q 减 1），再比，得 matched。
    sell(engine, world, platform, item, 1)
    assert check(engine, world, platform, item.sku_id) == {item.sku_id: MATCHED}
    assert quota_of(engine, world, item.sku_id) == 4
    assert readbacks(engine, world)[-1] == ("readback", MATCHED, 4, 4, None)
    assert hold_of(engine, world, item.sku_id)[0] is False

    # 补拉没拉完（游标在 30 小时前，一次只拉 24 小时）：这次不比。
    update_connection(engine, world, pull_cursor=ago(30 * 3600))
    reads = stock_reads(platform)
    assert check(engine, world, platform, item.sku_id) == {item.sku_id: SKIPPED}
    assert stock_reads(platform) == reads
    assert len(readbacks(engine, world)) == 2


def test_a_failed_platform_read_is_recorded_without_a_hold(engine, world, platform):
    item = listed(engine, world, platform, quota=5)
    add_reconciliation_run(engine, world)
    run(engine, world, platform)
    platform.set_stock(item.item_id, None, 8)
    platform.queue(READ_STOCK, Rejected)

    assert check(engine, world, platform, item.sku_id) == {item.sku_id: FAILED}
    assert readbacks(engine, world)[-1] == ("readback", FAILED, 5, None, "mock_rejected")
    assert hold_of(engine, world, item.sku_id) == (False, None, None)
    assert hold_logs(engine, world) == []
    assert alerts(engine, world) == []


# --- 写入后读回 ---


def test_a_mismatch_after_a_write_holds_only_that_channel(engine, world, platform, monkeypatch):
    # 同一个 SKU 另挂在第二个入口（另一个平台）上。
    other_shop = f"shop-{uuid4().hex[:12]}"
    other_channel = add_platform_channel(engine, world, platform_shop_id=other_shop)
    other = MockPlatform(TIKTOK_SHOP, other_shop, WEBHOOK_SECRET)
    store_tokens(
        engine,
        world,
        KEY,
        access_token=other.current_access_token,
        refresh_token=other.current_refresh_token,
        expires_in=timedelta(hours=4),
        channel_id=other_channel,
    )
    update_connection(engine, world, channel_id=other_channel, mode_changed_at=ago(10 * 60))
    item = listed(engine, world, platform, quota=5)
    other_item_id = f"item-{uuid4().hex[:12]}"
    add_listing(engine, world, item.sku_id, other_item_id, channel_id=other_channel)
    other.set_model(other_item_id, None, stock=0)
    set_allocation(engine, world, item.sku_id, quota=4, channel_id=other_channel)
    add_reconciliation_run(engine, world)

    # 替身：第一个平台写成之后自己把显示量改成多 2 件。
    write_stock = platform.write_stock

    def drifting(auth, item_id, model_id, quantity):
        written = write_stock(auth, item_id, model_id, quantity)
        platform.set_stock(item_id, None, quantity + 2)
        return written

    monkeypatch.setattr(platform, "write_stock", drifting)
    adapters = {world.platform: platform, TIKTOK_SHOP: other}

    publish_round(engine, adapters)
    assert writes(platform) == [(item.item_id, 5)]
    assert writes(other) == [(other_item_id, 4)]
    # 这一轮之后：第一个入口已设上待核对，第二个入口读回相同。
    assert hold_of(engine, world, item.sku_id)[:2] == (True, "readback_mismatch")
    assert hold_of(engine, world, item.sku_id, other_channel) == (False, None, None)
    results = {(row["channel_id"], row["result"]) for row in publishes(engine, world, "readback")}
    assert results == {(world.channel_id, MISMATCHED), (other_channel, MATCHED)}
    assert [alert[:3] for alert in alerts(engine, world)] == [
        ("readback_mismatch", world.channel_id, item.sku_id)
    ]

    # 改了配额（两个入口都有触发）：待核对的入口不再写，别的入口照写。
    change_quota(engine, world, item.sku_id, 6)
    publish_round(engine, adapters)
    publish_round(engine, adapters)
    assert writes(platform) == [(item.item_id, 5)]
    assert platform.stock(item.item_id, None) == 7
    assert writes(other) == [(other_item_id, 4), (other_item_id, 4)]


def test_a_write_pause_still_reads_back_but_does_not_write(engine, world, platform):
    item = listed(engine, world, platform, quota=5)
    add_reconciliation_run(engine, world)
    run(engine, world, platform)
    set_write_pause(engine, world, True)
    platform.set_stock(item.item_id, None, 9)

    # 定时读回照常比对并设上待核对。
    ReadbackRunner().run_round(engine, {world.platform: platform}, SECRETS, settings())
    assert readbacks(engine, world)[-1] == ("readback", MISMATCHED, 5, 9, None)
    assert hold_of(engine, world, item.sku_id)[:2] == (True, "readback_mismatch")
    assert len(hold_logs(engine, world)) == 1
    assert [alert[0] for alert in alerts(engine, world)] == ["readback_mismatch"]

    # 发布照样不写平台。
    change_quota(engine, world, item.sku_id, 7)
    run(engine, world, platform)
    assert writes(platform) == [(item.item_id, 5)]
    assert platform.stock(item.item_id, None) == 9
