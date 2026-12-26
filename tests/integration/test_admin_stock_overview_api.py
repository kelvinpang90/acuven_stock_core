"""库存总览的 as_of、sku_ids，以及每个 platform 入口的最近一次发布、最近一次读回与待核对的
原因和时间（契约 §3.1、§3.2、§6.8 余额的 sku_ids 规则、§8.6 第 2 条，0.23）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上，真实登录取得会话 cookie。
数据用 platform_fixtures 建：本租户与别的租户各一个 create_world，管理员账号建在本租户里；
platform_publishes 的行在测试里直接插入，created_at 由测试给定。
测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

import re
from collections.abc import Iterator
from datetime import datetime

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, insert, select, text, update

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.models.platform import ChannelAllocation, SkuListing
from app.models.platform_ops import PUBLISH, READBACK, PlatformPublish
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_listing,
    add_platform_channel,
    add_sku,
    create_world,
    purge_tenant,
    relink_listing,
    set_allocation,
)
from tests.integration.test_admin_allocations_api import (
    Setup,
    SignedIn,
    data_of,
    events,
    get,
    invalid_parameter,
    overview_path,
)
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_session_api import BASE_URL, logged_in, login, production_app
from tests.integration.test_api_auth import error_of

AS_OF_PATTERN = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z")


# --- 夹具与造数据 ---


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def client(engine: Engine) -> Iterator[TestClient]:
    app = production_app(engine, admin_enabled=True)
    try:
        yield TestClient(app, base_url=BASE_URL)
    finally:
        app.state.engine.dispose()


@pytest.fixture
def setup(engine: Engine) -> Iterator[Setup]:
    tenant_ids: list[str] = []
    try:
        world = create_world(engine)
        tenant_ids.append(world.tenant_id)
        other = create_world(engine)
        tenant_ids.append(other.tenant_id)
        yield Setup(world, other)
    finally:
        for tenant_id in tenant_ids:
            purge_tenant(engine, tenant_id)


@pytest.fixture
def admin(client: TestClient, engine: Engine, setup: Setup) -> SignedIn:
    """本租户的新管理员，经登录接口真实登录；账号、会话与登录尝试随租户 purge。"""
    accounts = World(engine, tenant_id=setup.world.tenant_id)
    account = accounts.account()
    body, token = logged_in(login(client, accounts.source(), account.username))
    return SignedIn(account, token, body["csrf_token"])


def database_now(engine: Engine) -> datetime:
    with engine.connect() as db:
        return db.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()


def three_skus(engine: Engine, setup: Setup) -> list[str]:
    """本租户池里三个有余额行的 SKU（各量不同；另有一个 platform 入口），按 sku_id 升序。"""
    world = setup.world
    tiktok = add_platform_channel(engine, world, mode="manual")
    skus = [add_sku(engine, world.tenant_id) for _ in range(3)]
    for n, sku in enumerate(skus):
        set_allocation(engine, world, sku, quota=n + 1, stock_balance=10 * (n + 1), safety_stock=n)
        set_allocation(engine, world, sku, quota=n, channel_id=tiktok, manual_confirmed_quota=n)
    return sorted(skus)


def as_of_of(data: dict) -> datetime:
    """data 的 as_of：RFC 3339 微秒 Z 文本，返回不带时区的 UTC 时间。"""
    value = data["as_of"]
    assert isinstance(value, str)
    assert AS_OF_PATTERN.fullmatch(value), value
    parsed = datetime.fromisoformat(value.removesuffix("Z"))
    assert format_timestamp(parsed) == value
    return parsed


# --- as_of ---


def test_every_page_carries_the_database_time_it_was_read_at(client, engine, setup, admin):
    path = overview_path(setup.world.pool_id)
    skus = three_skus(engine, setup)

    before = database_now(engine)
    first = data_of(get(client, admin, path, limit=2))
    second = data_of(get(client, admin, path, limit=2, after=first["next_cursor"]))
    named = data_of(get(client, admin, path, sku_ids=",".join(skus)))
    after = database_now(engine)

    assert [item["sku_id"] for item in first["items"]] == skus[:2]
    assert first["next_cursor"] == skus[1]
    assert [item["sku_id"] for item in second["items"]] == skus[2:]
    assert second["next_cursor"] is None
    assert [item["sku_id"] for item in named["items"]] == skus
    assert named["next_cursor"] is None
    for data in (first, second, named):
        assert set(data) == {"items", "next_cursor", "as_of"}
        assert before <= as_of_of(data) <= after


# --- sku_ids ---


def test_sku_ids_lists_only_the_named_skus_that_have_a_balance(client, engine, setup, admin):
    world, other = setup.world, setup.other
    path = overview_path(world.pool_id)
    first, middle, last = three_skus(engine, setup)
    without_balance = add_sku(engine, world.tenant_id)
    foreign = add_sku(engine, other.tenant_id)
    set_allocation(engine, other, foreign, quota=1, stock_balance=5)
    missing = new_id("sku")

    full = data_of(get(client, admin, path))
    by_sku = {item["sku_id"]: item for item in full["items"]}
    assert sorted(by_sku) == [first, middle, last]

    # 参数里的顺序不影响结果：按 sku_id 升序。
    named = [last, without_balance, foreign, missing, first]
    response = get(client, admin, path, sku_ids=",".join(named))
    data = data_of(response)
    assert data["items"] == [by_sku[first], by_sku[last]]
    assert data["next_cursor"] is None
    assert events(engine, response) == []

    # 100 个正好是上限，一次读完。
    hundred = [middle, *(new_id("sku") for _ in range(99))]
    response = get(client, admin, path, sku_ids=",".join(hundred))
    data = data_of(response)
    assert data["items"] == [by_sku[middle]]
    assert data["next_cursor"] is None
    assert events(engine, response) == []

    # 都没有余额行：空列表。
    response = get(client, admin, path, sku_ids=",".join([without_balance, foreign, missing]))
    data = data_of(response)
    assert (data["items"], data["next_cursor"]) == ([], None)
    assert events(engine, response) == []


def test_bad_sku_ids_are_422(client, engine, setup, admin):
    path = overview_path(setup.world.pool_id)
    sku, another = add_sku(engine, setup.world.tenant_id), add_sku(engine, setup.world.tenant_id)
    bad = (
        "",
        f"{sku},",
        f"{sku},,{another}",
        f"{sku},{sku}",
        ",".join(new_id("sku") for _ in range(101)),
        "sku-1",
        f"{sku},not-an-id",
        f"{sku},{'sku_' + '0' * 25}",
        f"{sku}, {another}",
    )
    for value in bad:
        response = get(client, admin, path, sku_ids=value)
        invalid_parameter(response, "sku_ids")
        assert events(engine, response) == []

    # 带 sku_ids 时不分页：不能同带 after 或 limit。
    invalid_parameter(get(client, admin, path, sku_ids=sku, after=another), "after")
    invalid_parameter(get(client, admin, path, sku_ids=sku, limit=10), "limit")
    response = get(client, admin, path, sku_ids=sku, sku_ids_extra="1")
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"

    # pool_id 的形状先判。
    invalid_parameter(get(client, admin, overview_path("not-an-id"), sku_ids=""), "pool_id")


def test_a_foreign_pool_with_sku_ids_is_still_404(client, engine, setup, admin):
    other = setup.other
    foreign = add_sku(engine, other.tenant_id)
    set_allocation(engine, other, foreign, stock_balance=5)

    response = get(client, admin, overview_path(other.pool_id), sku_ids=foreign)
    assert error_of(response, 404)["code"] == "POOL_NOT_FOUND"
    [event] = events(engine, response)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "pool", "id": other.pool_id}


# --- 最近一次发布与读回 ---


T1 = datetime(2026, 12, 1, 8, 0, 0, 100000)
T2 = datetime(2026, 12, 2, 8, 0, 0, 200000)
T3 = datetime(2026, 12, 3, 8, 0, 0, 300000)
T4 = datetime(2026, 12, 4, 8, 0, 0, 400000)
T5 = datetime(2026, 12, 5, 8, 0, 0, 500000)


def add_publish(
    engine: Engine,
    world: PlatformWorld,
    sku_id: str,
    listing_id: str,
    kind: str,
    result: str,
    created_at: datetime,
    *,
    target: int = 5,
    platform: int | None = 5,
    error_code: str | None = None,
    channel_id: str | None = None,
    publish_id: str | None = None,
) -> str:
    """直接插入一行 platform_publishes，提交；返回 publish_id。

    channel_id 没带时插在 world 的 platform 入口上。
    """
    publish_id = publish_id or new_id("pub")
    with engine.begin() as db:
        db.execute(
            insert(PlatformPublish).values(
                publish_id=publish_id,
                tenant_id=world.tenant_id,
                channel_id=channel_id or world.channel_id,
                sku_id=sku_id,
                listing_id=listing_id,
                kind=kind,
                target_quantity=target,
                platform_quantity=platform,
                result=result,
                error_code=error_code,
                created_at=created_at,
            )
        )
    return publish_id


def unlink_listing(engine: Engine, world: PlatformWorld, listing_id: str) -> None:
    """直接解除这条平台商品：状态改为 inactive，提交。不做解除命令的判定。"""
    with engine.begin() as db:
        db.execute(
            update(SkuListing)
            .where(SkuListing.tenant_id == world.tenant_id, SkuListing.listing_id == listing_id)
            .values(status="inactive")
        )


def publish_of(
    target: int, platform: int | None, result: str, error_code: str | None, at: datetime
) -> dict:
    return {
        "target_quantity": target,
        "platform_quantity": platform,
        "result": result,
        "error_code": error_code,
        "published_at": format_timestamp(at),
    }


def read_of(platform: int, target: int, result: str, at: datetime) -> dict:
    return {
        "platform_quantity": platform,
        "target_quantity": target,
        "result": result,
        "read_at": format_timestamp(at),
    }


def entry_of(data: dict, sku_id: str, channel_id: str) -> dict:
    [item] = [item for item in data["items"] if item["sku_id"] == sku_id]
    [entry] = [entry for entry in item["channels"] if entry["channel_id"] == channel_id]
    return entry


def latest_of(data: dict, sku_id: str, channel_id: str) -> tuple:
    entry = entry_of(data, sku_id, channel_id)
    return entry["last_publish"], entry["last_read"]


def test_without_an_active_listing_or_any_record_both_are_null(client, engine, setup, admin):
    world = setup.world
    shopee = world.channel_id
    tiktok = add_platform_channel(engine, world)
    unlisted, quiet = (add_sku(engine, world.tenant_id) for _ in range(2))
    for sku in (unlisted, quiet):
        set_allocation(engine, world, sku, quota=1, stock_balance=5)
    # unlisted：只有一条已停用的平台商品，它上面的记录不算。
    inactive = add_listing(engine, world, unlisted, "item-1", status="inactive")
    add_publish(engine, world, unlisted, inactive, PUBLISH, "confirmed", T1)
    add_publish(engine, world, unlisted, inactive, READBACK, "matched", T2)
    # quiet：有 active 的平台商品，没有任何记录。
    add_listing(engine, world, quiet, "item-2")

    data = data_of(get(client, admin, overview_path(world.pool_id)))
    for sku in (unlisted, quiet):
        for channel_id in (shopee, tiktok):
            entry = entry_of(data, sku, channel_id)
            assert entry["last_publish"] is None
            assert entry["last_read"] is None


def test_the_latest_record_of_each_kind_is_shown(client, engine, setup, admin):
    world = setup.world
    shopee = world.channel_id
    tiktok = add_platform_channel(engine, world)
    sku, neighbor = (add_sku(engine, world.tenant_id) for _ in range(2))
    for each in (sku, neighbor):
        set_allocation(engine, world, each, quota=5, stock_balance=20)
    listing = add_listing(engine, world, sku, "item-1")
    tiktok_listing = add_listing(engine, world, sku, "item-2", channel_id=tiktok)
    neighbor_listing = add_listing(engine, world, neighbor, "item-3")

    # publish：created_at 最新的是 T3 的两条，取 publish_id 较大的（先插较大的那条）。
    low, high = sorted(new_id("pub") for _ in range(2))
    add_publish(engine, world, sku, listing, PUBLISH, "confirmed", T1, target=4, platform=4)
    add_publish(
        engine,
        world,
        sku,
        listing,
        PUBLISH,
        "failed",
        T3,
        target=8,
        platform=None,
        error_code="item_not_found",
        publish_id=high,
    )
    add_publish(
        engine, world, sku, listing, PUBLISH, "confirmed", T3, target=7, platform=7, publish_id=low
    )
    # readback：最新的是 T4 的 failed（没有读数，跳过）；之前 T2 的两条取 publish_id 较大的。
    low, high = sorted(new_id("pub") for _ in range(2))
    add_publish(engine, world, sku, listing, READBACK, "matched", T1, target=4, platform=4)
    add_publish(
        engine,
        world,
        sku,
        listing,
        READBACK,
        "mismatched",
        T2,
        target=6,
        platform=3,
        publish_id=high,
    )
    add_publish(
        engine, world, sku, listing, READBACK, "matched", T2, target=6, platform=6, publish_id=low
    )
    add_publish(
        engine,
        world,
        sku,
        listing,
        READBACK,
        "failed",
        T4,
        target=6,
        platform=None,
        error_code="stock_missing",
    )
    # 另一个入口与另一个 SKU 各自的记录（都比上面的新）不串到这一项。
    add_publish(
        engine,
        world,
        sku,
        tiktok_listing,
        PUBLISH,
        "platform_controlled",
        T5,
        target=2,
        platform=None,
        channel_id=tiktok,
    )
    add_publish(engine, world, neighbor, neighbor_listing, PUBLISH, "unknown", T5, platform=None)
    add_publish(engine, world, neighbor, neighbor_listing, READBACK, "matched", T5, target=9)

    data = data_of(get(client, admin, overview_path(world.pool_id)))
    assert latest_of(data, sku, shopee) == (
        publish_of(8, None, "failed", "item_not_found", T3),
        read_of(3, 6, "mismatched", T2),
    )
    assert latest_of(data, sku, tiktok) == (
        publish_of(2, None, "platform_controlled", None, T5),
        None,
    )
    assert latest_of(data, neighbor, shopee) == (
        publish_of(5, None, "unknown", None, T5),
        read_of(5, 9, "matched", T5),
    )
    assert latest_of(data, neighbor, tiktok) == (None, None)

    # 只有 failed 的读回：没有读数，last_read 为 null。
    add_publish(
        engine, world, sku, tiktok_listing, READBACK, "failed", T5, platform=None, channel_id=tiktok
    )
    data = data_of(get(client, admin, overview_path(world.pool_id)))
    assert entry_of(data, sku, tiktok)["last_read"] is None


def test_relinking_shows_only_the_current_listing(client, engine, setup, admin):
    world = setup.world
    shopee = world.channel_id
    moved, receiver = (add_sku(engine, world.tenant_id) for _ in range(2))
    for sku in (moved, receiver):
        set_allocation(engine, world, sku, quota=1, stock_balance=5)
    path = overview_path(world.pool_id)
    original = add_listing(engine, world, moved, "item-1")
    add_publish(engine, world, moved, original, PUBLISH, "confirmed", T1, target=1, platform=1)
    add_publish(engine, world, moved, original, READBACK, "matched", T1, target=1, platform=1)

    data = data_of(get(client, admin, path))
    assert latest_of(data, moved, shopee) == (
        publish_of(1, 1, "confirmed", None, T1),
        read_of(1, 1, "matched", T1),
    )

    # 原平台商品改挂给 receiver：moved 没有 active 平台商品；它的旧记录也不出现在 receiver 那一行。
    relink_listing(engine, world, original, receiver)
    data = data_of(get(client, admin, path))
    assert latest_of(data, moved, shopee) == (None, None)
    assert latest_of(data, receiver, shopee) == (None, None)

    # 两边各有新记录：各自只取自己当前平台商品的行（旧行的 created_at 更早或更晚都不算）。
    replacement = add_listing(engine, world, moved, "item-2")
    add_publish(engine, world, moved, replacement, PUBLISH, "confirmed", T2, target=2, platform=2)
    add_publish(engine, world, moved, original, PUBLISH, "confirmed", T5, target=9, platform=9)
    add_publish(engine, world, receiver, original, PUBLISH, "unsupported", T3, target=3)
    add_publish(engine, world, receiver, original, READBACK, "mismatched", T3, target=3, platform=0)
    data = data_of(get(client, admin, path))
    assert latest_of(data, moved, shopee) == (publish_of(2, 2, "confirmed", None, T2), None)
    assert latest_of(data, receiver, shopee) == (
        publish_of(3, 5, "unsupported", None, T3),
        read_of(0, 3, "mismatched", T3),
    )

    # 解除 moved 的平台商品：两项回到 null。
    unlink_listing(engine, world, replacement)
    data = data_of(get(client, admin, path))
    assert latest_of(data, moved, shopee) == (None, None)
    assert latest_of(data, receiver, shopee)[0] == publish_of(3, 5, "unsupported", None, T3)


def test_review_reason_and_since_come_from_the_allocation_row(client, engine, setup, admin):
    world = setup.world
    shopee = world.channel_id
    tiktok = add_platform_channel(engine, world)
    held, clear = (add_sku(engine, world.tenant_id) for _ in range(2))
    for sku in (held, clear):
        set_allocation(engine, world, sku, quota=1, stock_balance=5)
    since = datetime(2026, 12, 6, 1, 2, 3, 456789)
    where = (
        ChannelAllocation.tenant_id == world.tenant_id,
        ChannelAllocation.channel_id == shopee,
        ChannelAllocation.sku_id == held,
    )
    with engine.begin() as db:
        db.execute(
            update(ChannelAllocation)
            .where(*where)
            .values(review_hold=True, review_reason="readback_mismatch", review_since=since)
        )
    with engine.connect() as db:
        row = db.execute(
            select(ChannelAllocation.review_reason, ChannelAllocation.review_since).where(*where)
        ).one()

    data = data_of(get(client, admin, overview_path(world.pool_id)))
    entry = entry_of(data, held, shopee)
    assert entry["review_hold"] is True
    assert (entry["review_reason"], entry["review_since"]) == (
        row.review_reason,
        format_timestamp(row.review_since),
    )
    assert entry["review_since"] == "2026-12-06T01:02:03.456789Z"
    # 没设上的与没有配额行的（tiktok 入口上都没有配额行）为 null。
    for sku, channel_id in ((clear, shopee), (held, tiktok), (clear, tiktok)):
        entry = entry_of(data, sku, channel_id)
        assert (entry["review_reason"], entry["review_since"]) == (None, None)


def test_sku_ids_and_paging_give_the_same_item(client, engine, setup, admin):
    world = setup.world
    tiktok = add_platform_channel(engine, world)
    path = overview_path(world.pool_id)
    skus = sorted(add_sku(engine, world.tenant_id) for _ in range(3))
    for n, sku in enumerate(skus):
        set_allocation(engine, world, sku, quota=n, stock_balance=10, review_hold=(n == 1))
        listing = add_listing(engine, world, sku, f"item-{n}")
        add_publish(engine, world, sku, listing, PUBLISH, "confirmed", T1, target=n, platform=n)
        add_publish(engine, world, sku, listing, READBACK, "matched", T2, target=n, platform=n)
        other = add_listing(engine, world, sku, f"item-t{n}", channel_id=tiktok)
        add_publish(
            engine, world, sku, other, PUBLISH, "failed", T3, platform=None, channel_id=tiktok
        )

    paged = []
    after = None
    while True:
        params = {"limit": 1} if after is None else {"limit": 1, "after": after}
        data = data_of(get(client, admin, path, **params))
        paged.extend(data["items"])
        after = data["next_cursor"]
        if after is None:
            break
    assert [item["sku_id"] for item in paged] == skus

    named = data_of(get(client, admin, path, sku_ids=",".join(skus)))
    assert named["items"] == paged
    for item in paged:
        single = data_of(get(client, admin, path, sku_ids=item["sku_id"]))
        assert single["items"] == [item]
    assert entry_of(named, skus[1], world.channel_id)["last_read"] == read_of(1, 1, "matched", T2)


def test_the_overview_path_is_404_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        response = client.get(overview_path(new_id("pool")), params={"sku_ids": new_id("sku")})
    finally:
        app.state.engine.dispose()
    assert error_of(response, 404)["code"] == "NOT_FOUND"
