"""后台的目录接口：商品与 SKU、目录导入与目录变更记录（契约 §8.6 第 2 条、§2.3、§2.6、§2.7）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_allocations_api），
真实登录取得会话 cookie 与 CSRF 令牌。本租户与别的租户各一个 platform_fixtures.create_world，
管理员账号建在本租户里；别的租户的商品、SKU 与平台商品行直接插入。
测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

from collections.abc import Iterator
from dataclasses import dataclass
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, insert, select

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.models.catalog import CatalogChange, Sku
from app.models.inventory import IdempotencyRecord
from app.models.service_auth import SecurityEvent
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_listing,
    add_sku,
    create_world,
    purge_tenant,
)
from tests.integration.test_admin_auth_service import Account, World
from tests.integration.test_admin_session_api import (
    BASE_URL,
    logged_in,
    login,
    production_app,
    with_cookie,
)
from tests.integration.test_api_auth import error_of
from tests.integration.test_production_routes import _api_routes

PRODUCTS = "/api/v1/admin/products"
SKUS = "/api/v1/admin/skus"
IMPORTS = "/api/v1/admin/catalog-imports"
CHANGES = "/api/v1/admin/catalog-changes"
CATALOG_ADMIN = "catalog_admin"

PRODUCT_KEYS = {"product_id", "name", "status", "version", "created_at", "updated_at", "skus"}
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
IMPORT_KEYS = {
    "import_id",
    "status",
    "expires_at",
    "created_at",
    "confirmed_at",
    "rows",
    "summary",
    "result",
}
CHANGE_KEYS = {
    "id",
    "event_type",
    "object_type",
    "object_id",
    "product_id",
    "version",
    "changes",
    "actor_ref",
    "actor_role",
    "reason",
    "import_id",
    "request_id",
    "created_at",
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


@dataclass(frozen=True)
class SignedIn:
    """真实登录得到的会话令牌与 CSRF 令牌。"""

    account: Account
    token: str
    csrf: str

    def headers(self, key: str) -> dict[str, str]:
        return with_cookie(self.token, **{"X-CSRF-Token": self.csrf, "Idempotency-Key": key})


@pytest.fixture
def admin(client: TestClient, engine: Engine, setup: Setup) -> SignedIn:
    """本租户的新管理员，经登录接口真实登录；账号、会话与登录尝试随租户 purge。"""
    accounts = World(engine, tenant_id=setup.world.tenant_id)
    account = accounts.account()
    body, token = logged_in(login(client, accounts.source(), account.username))
    return SignedIn(account, token, body["csrf_token"])


def new_key() -> str:
    return f"backoffice:catalog:{uuid4().hex}"


def new_code() -> str:
    return f"ADM-{uuid4().hex[:12].upper()}"


def product_of(engine: Engine, sku_id: str) -> str:
    with engine.connect() as db:
        return db.execute(select(Sku.product_id).where(Sku.sku_id == sku_id)).scalar_one()


def foreign_change(engine: Engine, other: PlatformWorld) -> str:
    """别的租户的一条目录变更（直接插入）；返回它的商品 ID。"""
    product_id = product_of(engine, add_sku(engine, other.tenant_id))
    with engine.begin() as db:
        db.execute(
            insert(CatalogChange).values(
                tenant_id=other.tenant_id,
                event_type="product_updated",
                object_type="product",
                object_id=product_id,
                product_id=product_id,
                version=2,
                changes={"name": {"before": "Tee", "after": "Polo"}},
                credential_id=other.system_credential_id,
                actor_ref="admin-1",
                actor_role=CATALOG_ADMIN,
                request_id=new_id("req"),
                idempotency_key=new_key(),
            )
        )
    return product_id


# --- 请求与观察 ---


def post(client: TestClient, admin: SignedIn, path: str, body: object = None, key: str = ""):
    headers = admin.headers(key or new_key())
    if body is None:
        return client.post(path, headers=headers)
    return client.post(path, json=body, headers=headers)


def patch(client: TestClient, admin: SignedIn, path: str, body: object, key: str = ""):
    return client.patch(path, json=body, headers=admin.headers(key or new_key()))


def get(client: TestClient, admin: SignedIn, path: str, **params: object):
    return client.get(path, params=params, headers=with_cookie(admin.token))


def data_of(response, status: int = 200) -> dict:
    assert response.status_code == status, response.text
    body = response.json()
    assert body["request_id"] == response.headers["X-Request-ID"]
    return body["data"]


def without_request_id(response) -> dict:
    return {name: value for name, value in response.json().items() if name != "request_id"}


def invalid_parameter(response, parameter: str) -> None:
    error = error_of(response, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"parameter": parameter}


def events(engine: Engine, response) -> list[dict]:
    statement = select(*SecurityEvent.__table__.columns).where(
        SecurityEvent.request_id == response.headers["X-Request-ID"]
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def changes_for(engine: Engine, response) -> list[dict]:
    """这次请求写的目录变更，按 id 升序。"""
    statement = (
        select(*CatalogChange.__table__.columns)
        .where(CatalogChange.request_id == response.headers["X-Request-ID"])
        .order_by(CatalogChange.id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def changes_of(engine: Engine, tenant_id: str) -> list[dict]:
    statement = (
        select(*CatalogChange.__table__.columns)
        .where(CatalogChange.tenant_id == tenant_id)
        .order_by(CatalogChange.id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def record_for(engine: Engine, admin: SignedIn, key: str) -> dict:
    statement = select(*IdempotencyRecord.__table__.columns).where(
        IdempotencyRecord.tenant_id == admin.account.tenant_id,
        IdempotencyRecord.idempotency_key == key,
    )
    with engine.connect() as db:
        [row] = db.execute(statement).mappings().all()
    return dict(row)


def assert_authored(change: dict, admin: SignedIn, response, key: str) -> None:
    """变更记录的凭据、操作者、角色、请求 ID 与幂等键取自管理员与这次提交。"""
    assert change["credential_id"] == admin.account.credential_id
    assert change["actor_ref"] == admin.account.account_id
    assert change["actor_role"] == CATALOG_ADMIN
    assert change["request_id"] == response.headers["X-Request-ID"]
    assert change["idempotency_key"] == key


def new_product(client: TestClient, admin: SignedIn, name: str = "Tee") -> dict:
    body = {"name": name, "skus": [{"sku_code": new_code(), "name": f"{name} S"}]}
    return data_of(post(client, admin, PRODUCTS, body), 201)


def import_row(index: int, product_ref: str) -> dict:
    code = new_code()
    return {
        "external_ref": f"v-{index}",
        "product_ref": product_ref,
        "product_name": f"Product {product_ref}",
        "sku_code": code,
        "sku_name": f"Sku {code}",
    }


# --- 新建 ---


def test_creating_a_product_and_adding_a_sku(client, engine, setup, admin):
    key = new_key()
    code = new_code()
    body = {"name": "Tee", "skus": [{"sku_code": code, "name": "Tee S"}], "reason": "launch"}
    response = post(client, admin, PRODUCTS, body, key)

    product = data_of(response, 201)
    assert set(product) == PRODUCT_KEYS
    assert (product["name"], product["status"]) == ("Tee", "active")
    [sku] = product["skus"]
    assert set(sku) == SKU_KEYS
    assert (sku["sku_code"], sku["product_id"]) == (code, product["product_id"])

    changes = changes_for(engine, response)
    assert sorted(change["event_type"] for change in changes) == ["product_created", "sku_created"]
    for change in changes:
        assert_authored(change, admin, response, key)
        assert change["reason"] == "launch"
    record = record_for(engine, admin, key)
    assert record["operation"] == "products.create"
    assert record["credential_id"] == admin.account.credential_id
    assert events(engine, response) == []

    # 同一提交键重放得原响应，不再写。
    replay = post(client, admin, PRODUCTS, body, key)
    assert replay.status_code == 201
    assert replay.headers["Idempotency-Replayed"] == "true"
    assert replay.json() == response.json()
    assert len(changes_of(engine, setup.world.tenant_id)) == 2

    key = new_key()
    added_code = new_code()
    path = f"{PRODUCTS}/{product['product_id']}/skus"
    added = post(client, admin, path, {"sku_code": added_code, "name": "Tee M"}, key)
    sku = data_of(added, 201)
    assert set(sku) == SKU_KEYS
    assert (sku["sku_code"], sku["product_id"]) == (added_code, product["product_id"])
    [change] = changes_for(engine, added)
    assert change["event_type"] == "sku_created"
    assert change["object_id"] == sku["sku_id"]
    assert_authored(change, admin, added, key)


# --- 修改 ---


def test_updating_a_product_and_a_sku(client, engine, setup, admin):
    product = new_product(client, admin)
    [sku] = product["skus"]

    key = new_key()
    body = {"expected_version": product["version"], "name": "Polo", "reason": "rename"}
    response = patch(client, admin, f"{PRODUCTS}/{product['product_id']}", body, key)
    data = data_of(response)
    assert set(data) == PRODUCT_KEYS
    assert (data["name"], data["version"]) == ("Polo", product["version"] + 1)
    [change] = changes_for(engine, response)
    assert change["event_type"] == "product_updated"
    assert change["changes"] == {"name": {"before": "Tee", "after": "Polo"}}
    assert change["reason"] == "rename"
    assert change["version"] == data["version"]
    assert_authored(change, admin, response, key)

    key = new_key()
    body = {"expected_version": sku["version"], "name": "Polo S"}
    response = patch(client, admin, f"{SKUS}/{sku['sku_id']}", body, key)
    data = data_of(response)
    assert set(data) == SKU_KEYS
    assert (data["name"], data["version"]) == ("Polo S", sku["version"] + 1)
    [change] = changes_for(engine, response)
    assert change["event_type"] == "sku_updated"
    assert change["changes"] == {"name": {"before": "Tee S", "after": "Polo S"}}
    assert_authored(change, admin, response, key)


def test_a_stale_expected_version_is_a_version_conflict(client, engine, setup, admin):
    [sku] = new_product(client, admin)["skus"]
    body = {"expected_version": sku["version"] + 5, "name": "Other"}
    response = patch(client, admin, f"{SKUS}/{sku['sku_id']}", body)

    error = error_of(response, 409)
    assert error["code"] == "VERSION_CONFLICT"
    assert error["details"] == {"current_version": sku["version"]}
    assert changes_for(engine, response) == []


def test_a_foreign_sku_is_404_and_recorded_as_cross_tenant(client, engine, setup, admin):
    foreign = add_sku(engine, setup.other.tenant_id)
    response = patch(client, admin, f"{SKUS}/{foreign}", {"expected_version": 1, "name": "X"})

    error = error_of(response, 404)
    assert error["code"] == "SKU_NOT_FOUND"
    [event] = events(engine, response)
    assert event["event_type"] == "cross_tenant"
    assert event["tenant_id"] == admin.account.tenant_id
    assert event["credential_id"] == admin.account.credential_id
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "sku", "id": foreign}
    assert changes_for(engine, response) == []


# --- 停用与重新启用 ---


def test_deactivating_and_reactivating_a_product_and_a_sku(client, engine, setup, admin):
    product = new_product(client, admin)
    [sku] = product["skus"]
    product_path = f"{PRODUCTS}/{product['product_id']}"
    sku_path = f"{SKUS}/{sku['sku_id']}"
    steps = (
        (f"{sku_path}/deactivate", SKU_KEYS, "inactive", "sku_deactivated"),
        (f"{sku_path}/reactivate", SKU_KEYS, "active", "sku_reactivated"),
        (f"{product_path}/deactivate", PRODUCT_KEYS, "inactive", "product_deactivated"),
        (f"{product_path}/reactivate", PRODUCT_KEYS, "active", "product_reactivated"),
    )
    for path, keys, status, event_type in steps:
        key = new_key()
        response = post(client, admin, path, None, key)
        data = data_of(response)
        assert set(data) == keys
        assert data["status"] == status
        [change] = changes_for(engine, response)
        assert change["event_type"] == event_type
        assert change["changes"]["status"]["after"] == status
        assert change["reason"] is None
        assert_authored(change, admin, response, key)


def test_reactivating_an_active_product_returns_it_unchanged(client, engine, setup, admin):
    product = new_product(client, admin)
    response = post(client, admin, f"{PRODUCTS}/{product['product_id']}/reactivate")
    assert data_of(response) == product
    assert changes_for(engine, response) == []


def test_a_sku_with_an_active_listing_cannot_be_deactivated(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    listing_id = add_listing(engine, world, sku_id, f"item-{uuid4().hex[:12]}")

    response = post(client, admin, f"{SKUS}/{sku_id}/deactivate")
    error = error_of(response, 409)
    assert error["code"] == "SKU_HAS_ACTIVE_LISTINGS"
    assert error["details"] == {"listing_ids": [listing_id]}
    assert changes_for(engine, response) == []
    assert data_of(get(client, admin, f"{SKUS}/{sku_id}"))["status"] == "active"


# --- 读接口 ---


def test_reads_only_see_the_admins_tenant(client, engine, setup, admin):
    product = new_product(client, admin)
    [sku] = product["skus"]
    foreign_sku = add_sku(engine, setup.other.tenant_id)
    foreign_product = product_of(engine, foreign_sku)

    assert data_of(get(client, admin, f"{PRODUCTS}/{product['product_id']}")) == product
    assert data_of(get(client, admin, f"{SKUS}/{sku['sku_id']}")) == sku
    assert data_of(get(client, admin, SKUS, sku_code=sku["sku_code"])) == {"skus": [sku]}
    ids = f"{sku['sku_id']},{foreign_sku}"
    response = get(client, admin, SKUS, ids=ids)
    assert data_of(response) == {"skus": [sku]}
    assert events(engine, response) == []
    assert data_of(get(client, admin, SKUS)) == {"items": [sku], "next_cursor": None}

    cases = (
        (PRODUCTS, "product", foreign_product, new_id("prd"), "PRODUCT_NOT_FOUND"),
        (SKUS, "sku", foreign_sku, new_id("sku"), "SKU_NOT_FOUND"),
    )
    for path, object_type, foreign_id, missing_id, code in cases:
        foreign = get(client, admin, f"{path}/{foreign_id}")
        missing = get(client, admin, f"{path}/{missing_id}")
        assert error_of(foreign, 404)["code"] == code
        assert error_of(missing, 404)["code"] == code
        assert without_request_id(foreign) == without_request_id(missing)
        [event] = events(engine, foreign)
        assert event["event_type"] == "cross_tenant"
        assert event["actor_ref"] == admin.account.account_id
        assert event["details"] == {"object_type": object_type, "id": foreign_id}
        assert events(engine, missing) == []


# --- 目录导入 ---


def test_previewing_viewing_and_confirming_an_import(client, engine, setup, admin):
    rows = [import_row(0, "p-1"), import_row(1, "p-1"), import_row(2, "p-2")]
    key = new_key()
    response = post(client, admin, IMPORTS, {"rows": rows}, key)
    preview = data_of(response, 201)
    assert set(preview) == IMPORT_KEYS
    assert preview["status"] == "previewed"
    assert [row["result"] for row in preview["rows"]] == ["ok"] * 3
    # 预览不写目录。
    assert changes_of(engine, setup.world.tenant_id) == []
    assert record_for(engine, admin, key)["operation"] == "catalog_imports.preview"

    path = f"{IMPORTS}/{preview['import_id']}"
    assert data_of(get(client, admin, path)) == preview

    key = new_key()
    confirmed = post(client, admin, f"{path}/confirm", None, key)
    data = data_of(confirmed)
    assert set(data) == IMPORT_KEYS
    assert data["status"] == "confirmed"
    changes = changes_for(engine, confirmed)
    # 两个商品、三个 SKU。
    expected = ["product_created"] * 2 + ["sku_created"] * 3
    assert sorted(change["event_type"] for change in changes) == expected
    for change in changes:
        assert_authored(change, admin, confirmed, key)
        assert change["import_id"] == preview["import_id"]

    # 已确认过的再确认原样返回。
    again = post(client, admin, f"{path}/confirm")
    assert data_of(again) == data
    assert changes_for(engine, again) == []

    missing = get(client, admin, f"{IMPORTS}/{new_id('imp')}")
    assert error_of(missing, 404)["code"] == "IMPORT_NOT_FOUND"


# --- 目录变更记录 ---


def change_items(engine: Engine, tenant_id: str) -> dict[int, dict]:
    """库里的目录变更按接口的表示，id → 表示。"""
    return {
        change["id"]: {
            "id": change["id"],
            "event_type": change["event_type"],
            "object_type": change["object_type"],
            "object_id": change["object_id"],
            "product_id": change["product_id"],
            "version": change["version"],
            "changes": change["changes"],
            "actor_ref": change["actor_ref"],
            "actor_role": change["actor_role"],
            "reason": change["reason"],
            "import_id": change["import_id"],
            "request_id": change["request_id"],
            "created_at": format_timestamp(change["created_at"]),
        }
        for change in changes_of(engine, tenant_id)
    }


def test_catalog_changes_are_listed_newest_first(client, engine, setup, admin):
    product = new_product(client, admin)
    product_id = product["product_id"]
    body = {"expected_version": product["version"], "name": "Polo"}
    data_of(patch(client, admin, f"{PRODUCTS}/{product_id}", body))
    foreign_product = foreign_change(engine, setup.other)

    stored = change_items(engine, setup.world.tenant_id)
    newest_first = sorted(stored, reverse=True)
    assert len(newest_first) == 3
    items = [stored[i] for i in newest_first]

    data = data_of(get(client, admin, CHANGES))
    assert data == {"items": items, "next_cursor": None}
    for item in data["items"]:
        assert set(item) == CHANGE_KEYS
        assert isinstance(item["id"], int)
        assert item["actor_ref"] == admin.account.account_id
        assert item["actor_role"] == CATALOG_ADMIN

    # 按 object_id 过滤：商品的新建与修改两条；恰好 limit 条时 next_cursor 为 null。
    filtered = data_of(get(client, admin, CHANGES, object_id=product_id))
    assert [item["event_type"] for item in filtered["items"]] == [
        "product_updated",
        "product_created",
    ]
    assert filtered == {
        "items": [item for item in items if item["object_id"] == product_id],
        "next_cursor": None,
    }
    assert data_of(get(client, admin, CHANGES, object_id=product_id, limit=2)) == filtered

    page = data_of(get(client, admin, CHANGES, limit=2))
    assert page == {"items": items[:2], "next_cursor": str(newest_first[1])}
    rest = data_of(get(client, admin, CHANGES, limit=2, after=page["next_cursor"]))
    assert rest == {"items": items[2:], "next_cursor": None}

    # 不存在或属于别的租户的对象：空列表，不报 404、不记事件。
    for object_id in (new_id("prd"), foreign_product):
        response = get(client, admin, CHANGES, object_id=object_id)
        assert data_of(response) == {"items": [], "next_cursor": None}
        assert events(engine, response) == []


def test_catalog_changes_reject_bad_parameters(client, setup, admin):
    for after in ("0", "-1", "01", "x", "", "prd_" + "0" * 26):
        invalid_parameter(get(client, admin, CHANGES, after=after), "after")
    for limit in ("0", "101", "01", "x"):
        invalid_parameter(get(client, admin, CHANGES, limit=limit), "limit")
    for object_id in ("not-an-id", "prd_" + "0" * 25, "PRD_" + "0" * 26, ""):
        invalid_parameter(get(client, admin, CHANGES, object_id=object_id), "object_id")
    response = get(client, admin, CHANGES, pool_id=setup.world.pool_id)
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"


# --- 没有的路径 ---


def test_there_is_no_admin_sku_merge_route(client, setup, admin):
    paths = [path for path, _ in _api_routes(client.app.routes)]
    admin_paths = [path for path in paths if path.startswith("/api/v1/admin/")]
    assert f"{SKUS}/{{sku_id}}" in admin_paths
    assert [path for path in admin_paths if "merge" in path] == []
    response = post(client, admin, "/api/v1/admin/sku-merges", {})
    assert error_of(response, 404)["code"] == "NOT_FOUND"


def test_the_paths_do_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        product, sku, imported = new_id("prd"), new_id("sku"), new_id("imp")
        responses = [
            client.get(f"{PRODUCTS}/{product}"),
            client.post(PRODUCTS, json={}),
            client.post(f"{PRODUCTS}/{product}/skus", json={}),
            client.patch(f"{PRODUCTS}/{product}", json={}),
            client.post(f"{PRODUCTS}/{product}/deactivate"),
            client.post(f"{PRODUCTS}/{product}/reactivate"),
            client.get(f"{SKUS}/{sku}"),
            client.get(SKUS, params={"ids": sku}),
            client.patch(f"{SKUS}/{sku}", json={}),
            client.post(f"{SKUS}/{sku}/deactivate"),
            client.post(f"{SKUS}/{sku}/reactivate"),
            client.post(IMPORTS, json={}),
            client.get(f"{IMPORTS}/{imported}"),
            client.post(f"{IMPORTS}/{imported}/confirm"),
            client.get(CHANGES),
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
