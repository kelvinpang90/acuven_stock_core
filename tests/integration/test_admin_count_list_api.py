"""后台按池列出盘点单（ADMIN_FRONTEND 第 9 节 G8）：GET /api/v1/admin/counts 不带 count_ref
时的列表，以及带 count_ref 时的按引用查照旧。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上，真实登录取得会话 cookie 与 CSRF 令牌
（夹具与请求的写法同 test_admin_counts_api）。数据用 platform_fixtures 建：本租户与别的租户
各一个 create_world；盘点单经后台开单接口建。
测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from app.services.security_events import CROSS_TENANT
from tests.integration.platform_fixtures import add_sku, create_world, purge_tenant
from tests.integration.test_admin_counts_api import (
    COUNT_KEYS,
    COUNTS,
    count_path,
    counted,
    open_count,
    submit,
)
from tests.integration.test_admin_session_api import BASE_URL, production_app
from tests.integration.test_admin_stock_api import (
    Setup,
    SignedIn,
    data_of,
    event_types,
    get,
    new_ref,
    post,
    sign_in,
)
from tests.integration.test_api_auth import error_of

PAGE_KEYS = {"items", "next_cursor"}


# --- 夹具 ---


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
    return sign_in(client, engine, setup.world.tenant_id)


@pytest.fixture
def other_admin(client: TestClient, engine: Engine, setup: Setup) -> SignedIn:
    return sign_in(client, engine, setup.other.tenant_id)


def listed(client: TestClient, admin: SignedIn, query: str) -> dict:
    page = data_of(get(client, admin, f"{COUNTS}?{query}"))
    assert set(page) == PAGE_KEYS
    return page


def ids_of(page: dict) -> list[str]:
    return [item["count_id"] for item in page["items"]]


def newest_first(count_ids) -> list[str]:
    return sorted(count_ids, reverse=True)


# --- 列表 ---


def test_lists_the_pools_counts_newest_first(client, engine, setup, admin, other_admin):
    world, other = setup.world, setup.other
    sku_id = add_sku(engine, world.tenant_id)
    first = open_count(client, admin, world)["count_id"]
    cancelled = open_count(client, admin, world)["count_id"]
    data_of(post(client, admin, count_path(cancelled, "cancel")))
    counted_id = open_count(client, admin, world)["count_id"]
    data_of(submit(client, admin, counted_id, [counted(sku_id, 3)]))
    open_count(client, other_admin, other)

    page = listed(client, admin, f"pool_id={world.pool_id}")
    assert page["next_cursor"] is None
    assert ids_of(page) == newest_first([first, cancelled, counted_id])
    for item in page["items"]:
        assert set(item) == COUNT_KEYS
        assert item == data_of(get(client, admin, count_path(item["count_id"])))
    [with_lines] = [item for item in page["items"] if item["count_id"] == counted_id]
    assert [line["sku_id"] for line in with_lines["lines"]] == [sku_id]


def test_the_status_filters_the_list(client, engine, setup, admin):
    world = setup.world
    first = open_count(client, admin, world)["count_id"]
    second = open_count(client, admin, world)["count_id"]
    cancelled = open_count(client, admin, world)["count_id"]
    data_of(post(client, admin, count_path(cancelled, "cancel")))

    base = f"pool_id={world.pool_id}"
    opened = listed(client, admin, f"{base}&status=open")
    assert ids_of(opened) == newest_first([first, second])
    assert {item["status"] for item in opened["items"]} == {"open"}
    assert ids_of(listed(client, admin, f"{base}&status=cancelled")) == [cancelled]
    assert listed(client, admin, f"{base}&status=confirmed") == {"items": [], "next_cursor": None}


def test_pages_with_limit_two(client, engine, setup, admin):
    world = setup.world
    count_ids = newest_first(open_count(client, admin, world)["count_id"] for _ in range(4))
    base = f"pool_id={world.pool_id}&limit=2"

    page = listed(client, admin, base)
    assert ids_of(page) == count_ids[:2]
    assert page["next_cursor"] == count_ids[1]
    # 剩下恰好 2 条：没有第 limit+1 条，next_cursor 为 null。
    page = listed(client, admin, f"{base}&after={page['next_cursor']}")
    assert ids_of(page) == count_ids[2:]
    assert page["next_cursor"] is None

    page = listed(client, admin, f"{base}&after={count_ids[2]}")
    assert (ids_of(page), page["next_cursor"]) == (count_ids[3:], None)
    page = listed(client, admin, f"pool_id={world.pool_id}&limit=3&after={count_ids[0]}")
    assert (ids_of(page), page["next_cursor"]) == (count_ids[1:], None)


def test_invalid_list_parameters_are_422(client, engine, setup, admin):
    pool = f"pool_id={setup.world.pool_id}"
    for query, parameter in (
        ("", "pool_id"),
        ("status=open", "pool_id"),
        (f"{pool}&status=bad", "status"),
        (f"{pool}&status=OPEN", "status"),
        (f"{pool}&after=bad", "after"),
        (f"{pool}&limit=0", "limit"),
        (f"{pool}&limit=101", "limit"),
        (f"{pool}&limit=x", "limit"),
        (f"{pool}&status=open&status=open", "status"),
        (f"{pool}&{pool}", "pool_id"),
    ):
        path = f"{COUNTS}?{query}" if query else COUNTS
        error = error_of(get(client, admin, path), 422)
        assert error["code"] == "INVALID_REQUEST", query
        assert error["details"] == {"parameter": parameter}, query
    unknown = error_of(get(client, admin, f"{COUNTS}?{pool}&x=1"), 422)
    assert unknown["code"] == "INVALID_REQUEST"


def test_another_tenants_pool_looks_missing(client, engine, setup, admin, other_admin):
    other = setup.other
    open_count(client, other_admin, other)

    response = get(client, admin, f"{COUNTS}?pool_id={other.pool_id}")
    error = error_of(response, 404)
    assert error["code"] == "POOL_NOT_FOUND"
    assert event_types(engine, response) == [CROSS_TENANT]
    missing = get(client, admin, f"{COUNTS}?pool_id=pool_missing")
    assert error_of(missing, 404) == error
    body, missing_body = response.json(), missing.json()
    assert body["request_id"] != missing_body["request_id"]
    del body["request_id"], missing_body["request_id"]
    assert body == missing_body


# --- 按引用查照旧 ---


def test_the_ref_lookup_is_unchanged(client, engine, setup, admin):
    world = setup.world
    opened = open_count(client, admin, world)
    base = f"{COUNTS}?pool_id={world.pool_id}&count_ref={opened['count_ref']}"
    assert data_of(get(client, admin, base)) == {"counts": [opened]}
    missing = get(client, admin, f"{COUNTS}?pool_id={world.pool_id}&count_ref={new_ref()}")
    assert data_of(missing) == {"counts": []}

    for extra in ("status=open", f"after={opened['count_id']}", "limit=2"):
        error = error_of(get(client, admin, f"{base}&{extra}"), 422)
        assert error["code"] == "INVALID_REQUEST", extra


# --- 登录与后台开关 ---


def test_the_list_needs_a_session(client, setup):
    assert client.get(f"{COUNTS}?pool_id={setup.world.pool_id}").status_code == 401


def test_the_list_is_404_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        assert client.get(f"{COUNTS}?pool_id=pool_x").status_code == 404
        assert client.get(f"{COUNTS}?pool_id=pool_x&status=open&limit=2").status_code == 404
    finally:
        app.state.engine.dispose()
