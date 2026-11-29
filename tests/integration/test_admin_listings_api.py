"""后台的平台商品接口：挂上、改挂、解除与列表（契约 §8.6 第 2 条平台商品页、§2.9，0.22）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_session_api），
真实登录取得会话 cookie 与 CSRF 令牌。数据用 platform_fixtures 建：本租户与别的租户各一个
create_world（live 的池、一个 auto 的 shopee 入口与一个 backoffice 入口），
管理员账号建在本租户里；测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
判定的细节由 test_listings_service 覆盖，这里经接口各挑一条。
"""

from collections.abc import Iterator
from dataclasses import dataclass
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, select

from app.domain.ids import new_id
from app.models.catalog import CatalogChange
from app.models.platform import SkuListing
from app.models.service_auth import SecurityEvent
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_listing,
    add_platform_channel,
    add_sku,
    create_world,
    purge_tenant,
    set_allocation,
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

LISTINGS = "/api/v1/admin/listings"
RELINK = LISTINGS + "/relink"
UNLINK = LISTINGS + "/unlink"
LISTING_KEYS = {
    "listing_id",
    "channel_id",
    "platform_item_id",
    "platform_model_id",
    "sku_id",
    "status",
    "version",
    "created_at",
    "updated_at",
}


def listing_path(listing_id: str) -> str:
    return f"{LISTINGS}/{listing_id}"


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
    return f"backoffice:listing:{uuid4().hex}"


def new_item() -> str:
    return f"item-{uuid4().hex[:12]}"


def link_body(world: PlatformWorld, sku_id: str, **values: object) -> dict:
    body = {
        "channel_id": world.channel_id,
        "platform_item_id": new_item(),
        "platform_model_id": "-",
        "sku_id": sku_id,
        "reason": "launch",
    }
    return body | values


# --- 请求与观察 ---


def post(client: TestClient, admin: SignedIn, path: str, body: object, key: str | None = None):
    return client.post(path, json=body, headers=admin.headers(key or new_key()))


def get(client: TestClient, admin: SignedIn, path: str, **params: object):
    return client.get(path, params=params, headers=with_cookie(admin.token))


def data_of(response, status: int = 200) -> dict:
    assert response.status_code == status, response.text
    body = response.json()
    assert body["request_id"] == response.headers["X-Request-ID"]
    return body["data"]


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


def changes_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    """本租户的目录变更记录，按 id 升序。"""
    statement = (
        select(*CatalogChange.__table__.columns)
        .where(CatalogChange.tenant_id == world.tenant_id)
        .order_by(CatalogChange.id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def listing_row(engine: Engine, listing_id: str) -> dict:
    statement = select(*SkuListing.__table__.columns).where(SkuListing.listing_id == listing_id)
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def assert_change(change: dict, admin: SignedIn, response, *, event_type: str, listing: dict):
    assert change["event_type"] == event_type
    assert change["object_type"] == "listing"
    assert change["object_id"] == listing["listing_id"]
    assert change["version"] == listing["version"]
    assert change["actor_ref"] == admin.account.account_id
    assert change["actor_role"] == "catalog_admin"
    assert change["credential_id"] == admin.account.credential_id
    assert change["request_id"] == response.headers["X-Request-ID"]


# --- 挂上、改挂与解除 ---


def test_link_relink_and_unlink_write_listing_changes(client, engine, setup, admin):
    world = setup.world
    first, second = add_sku(engine, world.tenant_id), add_sku(engine, world.tenant_id)
    body = link_body(world, first, reason="  launch  ")
    key = new_key()

    response = post(client, admin, LISTINGS, body, key)
    listing = data_of(response, 201)
    assert set(listing) == LISTING_KEYS
    assert listing["listing_id"].startswith("lst_")
    assert (listing["channel_id"], listing["sku_id"]) == (world.channel_id, first)
    assert (listing["status"], listing["version"]) == ("active", 1)
    [change] = changes_of(engine, world)
    assert_change(change, admin, response, event_type="listing_linked", listing=listing)
    assert change["reason"] == "launch"
    row = listing_row(engine, listing["listing_id"])
    assert row["actor_ref"] == admin.account.account_id
    assert row["credential_id"] == admin.account.credential_id
    assert events(engine, response) == []

    # 同一提交键重放得原响应，不再写。
    replay = post(client, admin, LISTINGS, body, key)
    assert replay.status_code == 201
    assert replay.headers["Idempotency-Replayed"] == "true"
    assert replay.json() == response.json()
    assert len(changes_of(engine, world)) == 1

    relink_request = {
        "listing_id": listing["listing_id"],
        "expected_version": 1,
        "sku_id": second,
        "reason": "moved",
    }
    response = post(client, admin, RELINK, relink_request)
    relinked = data_of(response)
    assert (relinked["sku_id"], relinked["status"], relinked["version"]) == (second, "active", 2)
    change = changes_of(engine, world)[-1]
    assert_change(change, admin, response, event_type="listing_relinked", listing=relinked)
    assert change["changes"] == {"sku_id": {"before": first, "after": second}}

    unlink_request = {"listing_id": listing["listing_id"], "expected_version": 2, "reason": "gone"}
    response = post(client, admin, UNLINK, unlink_request)
    unlinked = data_of(response)
    assert (unlinked["sku_id"], unlinked["status"], unlinked["version"]) == (second, "inactive", 3)
    change = changes_of(engine, world)[-1]
    assert_change(change, admin, response, event_type="listing_unlinked", listing=unlinked)
    assert change["changes"] == {"status": {"before": "active", "after": "inactive"}}
    assert len(changes_of(engine, world)) == 3


def test_an_active_platform_model_is_already_linked(client, engine, setup, admin):
    world = setup.world
    sku = add_sku(engine, world.tenant_id)
    item = new_item()
    listing_id = add_listing(engine, world, sku, item)

    other_sku = add_sku(engine, world.tenant_id)
    response = post(client, admin, LISTINGS, link_body(world, other_sku, platform_item_id=item))
    error = error_of(response, 409)
    assert error["code"] == "LISTING_ALREADY_LINKED"
    assert error["details"] == {"listing_id": listing_id, "sku_id": sku}
    assert changes_of(engine, world) == []


def test_a_listing_with_quota_cannot_be_unlinked(client, engine, setup, admin):
    world = setup.world
    sku = add_sku(engine, world.tenant_id)
    listing_id = add_listing(engine, world, sku, new_item())
    set_allocation(engine, world, sku, quota=3, stock_balance=10)

    body = {"listing_id": listing_id, "expected_version": 1, "reason": "gone"}
    error = error_of(post(client, admin, UNLINK, body), 409)
    assert error["code"] == "LISTING_HAS_QUOTA"
    assert error["details"] == {"channel_id": world.channel_id, "sku_id": sku, "quota": 3}
    row = listing_row(engine, listing_id)
    assert (row["status"], row["version"]) == ("active", 1)
    assert changes_of(engine, world) == []


def test_a_stale_version_is_a_version_conflict(client, engine, setup, admin):
    world = setup.world
    first, second = add_sku(engine, world.tenant_id), add_sku(engine, world.tenant_id)
    listing_id = add_listing(engine, world, first, new_item())

    body = {"listing_id": listing_id, "expected_version": 2, "sku_id": second, "reason": "moved"}
    error = error_of(post(client, admin, RELINK, body), 409)
    assert error["code"] == "VERSION_CONFLICT"
    assert error["details"] == {"current_version": 1}
    assert listing_row(engine, listing_id)["sku_id"] == first
    assert changes_of(engine, world) == []


def test_a_foreign_listing_is_not_found(client, engine, setup, admin):
    other = setup.other
    sku = add_sku(engine, other.tenant_id)
    listing_id = add_listing(engine, other, sku, new_item())

    body = {"listing_id": listing_id, "expected_version": 1, "reason": "gone"}
    response = post(client, admin, UNLINK, body)
    error = error_of(response, 404)
    assert error["code"] == "LISTING_NOT_FOUND"
    [event] = events(engine, response)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "listing", "id": listing_id}
    assert listing_row(engine, listing_id)["status"] == "active"
    assert changes_of(engine, other) == []

    missing = post(client, admin, UNLINK, body | {"listing_id": new_id("lst")})
    assert error_of(missing, 404) == error


@pytest.mark.parametrize(
    ("path", "change"),
    [
        (LISTINGS, {"extra": 1}),
        (LISTINGS, {"reason": None}),
        (LISTINGS, {"reason": "   "}),
        (LISTINGS, {"channel_id": "not-an-id"}),
        (LISTINGS, {"sku_id": "sku_" + "u" * 26}),
        (LISTINGS, {"platform_model_id": ""}),
        (LISTINGS, {"platform_item_id": "a" * 65}),
        (LISTINGS, {"platform_model_id": None}),
        (RELINK, {"listing_id": "lst-1"}),
        (RELINK, {"expected_version": 0}),
        (RELINK, {"expected_version": True}),
        (RELINK, {"sku_id": None}),
        (UNLINK, {"listing_id": None}),
        (UNLINK, {"sku_id": "x"}),
    ],
)
def test_malformed_bodies_are_422(client, engine, setup, admin, path, change):
    world = setup.world
    sku = add_sku(engine, world.tenant_id)
    if path == LISTINGS:
        body = link_body(world, sku)
    else:
        listing_id = add_listing(engine, world, sku, new_item())
        body = {"listing_id": listing_id, "expected_version": 1, "reason": "r"}
        if path == RELINK:
            body["sku_id"] = add_sku(engine, world.tenant_id)
    response = post(client, admin, path, body | change)
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"
    assert changes_of(engine, world) == []


@pytest.mark.parametrize("path", [LISTINGS, RELINK, UNLINK])
def test_reason_is_required(client, engine, setup, admin, path):
    world = setup.world
    sku = add_sku(engine, world.tenant_id)
    listing_id = add_listing(engine, world, sku, new_item())
    bodies = {
        LISTINGS: link_body(world, sku, platform_item_id=new_item()),
        RELINK: {"listing_id": listing_id, "expected_version": 1, "sku_id": sku, "reason": "r"},
        UNLINK: {"listing_id": listing_id, "expected_version": 1, "reason": "r"},
    }
    body = bodies[path]
    del body["reason"]
    assert error_of(post(client, admin, path, body), 422)["code"] == "INVALID_REQUEST"


# --- 读 ---


def test_listings_are_filtered_and_paged(client, engine, setup, admin):
    world = setup.world
    tiktok = add_platform_channel(engine, world)
    first, second = add_sku(engine, world.tenant_id), add_sku(engine, world.tenant_id)
    # listing_id → (channel_id, sku_id, status)。
    shopee = world.channel_id
    ids = {
        add_listing(engine, world, first, new_item()): (shopee, first, "active"),
        add_listing(engine, world, second, new_item()): (shopee, second, "active"),
        add_listing(engine, world, first, new_item(), channel_id=tiktok): (tiktok, first, "active"),
    }
    inactive_id = add_listing(engine, world, second, new_item(), status="inactive")
    ids[inactive_id] = (shopee, second, "inactive")
    # 别的租户的平台商品不出现。
    other_sku = add_sku(engine, setup.other.tenant_id)
    add_listing(engine, setup.other, other_sku, new_item())
    order = sorted(ids)

    data = data_of(get(client, admin, LISTINGS))
    assert [item["listing_id"] for item in data["items"]] == order
    assert data["next_cursor"] is None
    for item in data["items"]:
        assert set(item) == LISTING_KEYS
        assert (item["channel_id"], item["sku_id"], item["status"]) == ids[item["listing_id"]]
    by_id = {item["listing_id"]: item for item in data["items"]}

    def expected(predicate) -> list[dict]:
        return [by_id[i] for i in order if predicate(*ids[i])]

    channel = data_of(get(client, admin, LISTINGS, channel_id=tiktok))
    assert channel == {"items": expected(lambda c, s, st: c == tiktok), "next_cursor": None}
    sku = data_of(get(client, admin, LISTINGS, sku_id=second))
    assert sku == {"items": expected(lambda c, s, st: s == second), "next_cursor": None}
    inactive = data_of(get(client, admin, LISTINGS, status="inactive"))
    assert inactive == {"items": expected(lambda c, s, st: st == "inactive"), "next_cursor": None}

    page = data_of(get(client, admin, LISTINGS, limit=3))
    assert page == {"items": [by_id[i] for i in order[:3]], "next_cursor": order[2]}
    rest = data_of(get(client, admin, LISTINGS, limit=3, after=page["next_cursor"]))
    assert rest == {"items": [by_id[i] for i in order[3:]], "next_cursor": None}

    # 别的租户的入口与 SKU：空列表，不是别的租户的数据，不记事件。
    for params in ({"channel_id": setup.other.channel_id}, {"sku_id": other_sku}):
        response = get(client, admin, LISTINGS, **params)
        assert data_of(response) == {"items": [], "next_cursor": None}
        assert events(engine, response) == []


def test_the_list_rejects_bad_parameters(client, engine, setup, admin):
    invalid_parameter(get(client, admin, LISTINGS, channel_id="chan-1"), "channel_id")
    invalid_parameter(get(client, admin, LISTINGS, sku_id="sku_" + "0" * 25), "sku_id")
    for status in ("ACTIVE", "deleted", ""):
        invalid_parameter(get(client, admin, LISTINGS, status=status), "status")
    for after in ("not-an-id", "1", ""):
        invalid_parameter(get(client, admin, LISTINGS, after=after), "after")
    for limit in ("0", "101", "x"):
        invalid_parameter(get(client, admin, LISTINGS, limit=limit), "limit")
    response = get(client, admin, LISTINGS, other="1")
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"


def test_a_single_listing_is_read_in_the_tenant(client, engine, setup, admin):
    world, other = setup.world, setup.other
    listing_id = add_listing(engine, world, add_sku(engine, world.tenant_id), new_item())
    listing = data_of(get(client, admin, listing_path(listing_id)))
    assert set(listing) == LISTING_KEYS
    assert listing["listing_id"] == listing_id

    foreign_id = add_listing(engine, other, add_sku(engine, other.tenant_id), new_item())
    foreign = get(client, admin, listing_path(foreign_id))
    missing = get(client, admin, listing_path(new_id("lst")))
    assert error_of(foreign, 404)["code"] == "LISTING_NOT_FOUND"
    [event] = events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "listing", "id": foreign_id}
    assert events(engine, missing) == []

    # 与不存在的响应只差 request_id。
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body


# --- 后台开关 ---


def test_the_paths_do_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        responses = [
            client.post(LISTINGS, json={}),
            client.post(RELINK, json={}),
            client.post(UNLINK, json={}),
            client.get(LISTINGS),
            client.get(listing_path(new_id("lst"))),
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
