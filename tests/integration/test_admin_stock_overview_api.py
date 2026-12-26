"""库存总览的 as_of 与 sku_ids（契约 §3.1、§6.8 余额的 sku_ids 规则，0.23）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上，真实登录取得会话 cookie。
数据用 platform_fixtures 建：本租户与别的租户各一个 create_world，管理员账号建在本租户里；
测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

import re
from collections.abc import Iterator
from datetime import datetime

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from tests.integration.platform_fixtures import (
    add_platform_channel,
    add_sku,
    create_world,
    purge_tenant,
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
