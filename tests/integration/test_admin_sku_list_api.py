"""后台的 SKU 列表：GET /api/v1/admin/skus 不带查找参数时（ADMIN_FRONTEND 第 9 节 G4）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上，真实登录取得会话 cookie。
本租户与别的租户各一个 platform_fixtures.create_world，管理员账号建在本租户里；
SKU 直接插入，只有一个建余额行。测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

from collections.abc import Iterator
from dataclasses import dataclass

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, update

from app.domain.ids import new_id
from app.models.catalog import Sku
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_sku,
    create_world,
    purge_tenant,
    set_allocation,
)
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_session_api import (
    BASE_URL,
    logged_in,
    login,
    production_app,
    with_cookie,
)
from tests.integration.test_api_auth import error_of

SKUS = "/api/v1/admin/skus"

SKU_KEYS = {
    "sku_id",
    "product_id",
    "sku_code",
    "barcode",
    "name",
    "reference_price",
    "status",
    "product_status",
    "merged_into_sku_id",
    "version",
    "created_at",
    "updated_at",
}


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


@dataclass(frozen=True)
class Setup:
    world: PlatformWorld  # 本租户
    other: PlatformWorld  # 别的租户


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
def token(client: TestClient, engine: Engine, setup: Setup) -> str:
    """本租户的新管理员经登录接口真实登录得到的会话令牌；账号与会话随租户 purge。"""
    accounts = World(engine, tenant_id=setup.world.tenant_id)
    account = accounts.account()
    _, session_token = logged_in(login(client, accounts.source(), account.username))
    return session_token


def deactivate(engine: Engine, sku_id: str) -> None:
    with engine.begin() as db:
        db.execute(update(Sku).where(Sku.sku_id == sku_id).values(status="inactive"))


@dataclass(frozen=True)
class Catalog:
    sku_ids: list[str]  # 本租户的三个 SKU，按 sku_id 升序
    inactive: str  # 其中停用的那个
    foreign: str  # 别的租户的 SKU


@pytest.fixture
def catalog(engine: Engine, setup: Setup) -> Catalog:
    """本租户三个 SKU：一个有余额行，两个没有，其中一个停用；别的租户一个 SKU。"""
    with_balance = add_sku(engine, setup.world.tenant_id)
    set_allocation(engine, setup.world, with_balance, stock_balance=5)
    without_balance = add_sku(engine, setup.world.tenant_id)
    inactive = add_sku(engine, setup.world.tenant_id)
    deactivate(engine, inactive)
    foreign = add_sku(engine, setup.other.tenant_id)
    return Catalog(sorted([with_balance, without_balance, inactive]), inactive, foreign)


# --- 请求与观察 ---


def get(client: TestClient, token: str, path: str = SKUS, **params: object):
    return client.get(path, params=params, headers=with_cookie(token))


def data_of(response, status: int = 200) -> dict:
    assert response.status_code == status, response.text
    body = response.json()
    assert body["request_id"] == response.headers["X-Request-ID"]
    return body["data"]


def invalid_parameter(response, parameter: str) -> None:
    error = error_of(response, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"parameter": parameter}


def invalid_request(response) -> None:
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"


def represented(client: TestClient, token: str, sku_ids: list[str]) -> list[dict]:
    """这些 SKU 经后台按 ID 读接口的表示（同 /v1 的 SKU 读接口）。"""
    return [data_of(get(client, token, f"{SKUS}/{sku_id}")) for sku_id in sku_ids]


# --- 列表 ---


def test_lists_all_skus_of_the_tenant_in_sku_id_order(client, setup, token, catalog):
    expected = represented(client, token, catalog.sku_ids)
    data = data_of(get(client, token))
    assert data == {"items": expected, "next_cursor": None}
    for item in data["items"]:
        assert set(item) == SKU_KEYS
    listed = [item["sku_id"] for item in data["items"]]
    # 没有余额行的照样列出；别的租户的不出现。
    assert listed == catalog.sku_ids
    assert catalog.foreign not in listed


def test_paging_with_limit_2(client, setup, token, catalog):
    expected = represented(client, token, catalog.sku_ids)

    page = data_of(get(client, token, limit=2))
    assert page == {"items": expected[:2], "next_cursor": catalog.sku_ids[1]}
    rest = data_of(get(client, token, limit=2, after=page["next_cursor"]))
    assert rest == {"items": expected[2:], "next_cursor": None}

    # 恰好 limit 条时 next_cursor 为 null。
    assert data_of(get(client, token, limit=3)) == {"items": expected, "next_cursor": None}
    last_two = data_of(get(client, token, limit=2, after=catalog.sku_ids[0]))
    assert last_two == {"items": expected[1:], "next_cursor": None}

    # 游标之后没有记录：空列表。
    after_last = data_of(get(client, token, after=catalog.sku_ids[-1]))
    assert after_last == {"items": [], "next_cursor": None}


def test_filtering_by_status(client, setup, token, catalog):
    active_ids = [sku_id for sku_id in catalog.sku_ids if sku_id != catalog.inactive]
    active = represented(client, token, active_ids)
    [inactive] = represented(client, token, [catalog.inactive])
    assert inactive["status"] == "inactive"

    assert data_of(get(client, token, status="active")) == {"items": active, "next_cursor": None}
    # 恰好 limit 条：next_cursor 为 null。
    assert data_of(get(client, token, status="active", limit=2)) == {
        "items": active,
        "next_cursor": None,
    }
    page = data_of(get(client, token, status="active", limit=1))
    assert page == {"items": active[:1], "next_cursor": active_ids[0]}
    rest = data_of(get(client, token, status="active", limit=1, after=page["next_cursor"]))
    assert rest == {"items": active[1:], "next_cursor": None}

    assert data_of(get(client, token, status="inactive")) == {
        "items": [inactive],
        "next_cursor": None,
    }


def test_a_tenant_without_skus_gets_an_empty_list(client, engine, setup, token):
    add_sku(engine, setup.other.tenant_id)
    assert data_of(get(client, token)) == {"items": [], "next_cursor": None}


def test_bad_list_parameters_are_422(client, setup, token):
    for after in ("x", "", "sku_" + "0" * 25, "SKU_" + "0" * 26, "1"):
        invalid_parameter(get(client, token, after=after), "after")
    for status in ("merged", "", "ACTIVE", "deleted"):
        invalid_parameter(get(client, token, status=status), "status")
    for limit in ("0", "101", "01", "x", ""):
        invalid_parameter(get(client, token, limit=limit), "limit")
    invalid_request(get(client, token, pool_id=setup.world.pool_id))
    invalid_request(get(client, token, object_id=new_id("sku")))
    invalid_request(client.get(f"{SKUS}?limit=1&limit=2", headers=with_cookie(token)))
    invalid_request(client.get(f"{SKUS}?status=active&status=active", headers=with_cookie(token)))


# --- 查找照旧 ---


def test_lookups_are_unchanged(client, setup, token, catalog):
    [sku] = represented(client, token, catalog.sku_ids[:1])
    assert data_of(get(client, token, sku_code=sku["sku_code"])) == {"skus": [sku]}
    ids = f"{sku['sku_id']},{catalog.foreign}"
    assert data_of(get(client, token, ids=ids)) == {"skus": [sku]}
    assert data_of(get(client, token, barcode="no-such-barcode")) == {"skus": []}

    # 查找参数与 after、limit、status 混带：查找的未知参数，422。
    sku_id = sku["sku_id"]
    for lookup in ({"sku_code": sku["sku_code"]}, {"barcode": "123"}, {"ids": sku_id}):
        for extra in ({"after": sku_id}, {"limit": "2"}, {"status": "active"}):
            invalid_request(get(client, token, **lookup, **extra))
    # 查找参数本身的规则照旧。
    invalid_request(get(client, token, sku_code=sku["sku_code"], ids=sku_id))
    invalid_parameter(get(client, token, ids=f"{sku_id},{sku_id}"), "ids")


# --- 登录与后台开关 ---


def test_the_list_requires_a_session(client, setup):
    assert client.get(SKUS).status_code == 401
    assert client.get(SKUS, headers=with_cookie("not-a-session")).status_code == 401


def test_the_list_does_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        responses = [
            client.get(SKUS),
            client.get(SKUS, params={"limit": "2"}),
            client.get(SKUS, params={"status": "active", "after": new_id("sku")}),
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
