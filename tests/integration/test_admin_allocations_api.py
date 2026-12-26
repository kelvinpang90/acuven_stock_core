"""后台的改配额、池列表、库存总览与配额变更记录接口（契约 §8.6 第 2 条、§3.1，0.22，Q-102）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_session_api），
真实登录取得会话 cookie 与 CSRF 令牌。数据用 platform_fixtures 建：本租户与别的租户各一个
create_world（live 的池、一个 auto 的 shopee 入口与一个 backoffice 入口），
管理员账号建在本租户里；测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

from collections.abc import Iterator
from dataclasses import dataclass
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, func, insert, select, update

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.models.catalog import Sku
from app.models.inventory import IdempotencyRecord, SalesChannel, StockBalance
from app.models.platform import AllocationChange, PoolAllocation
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

ALLOCATIONS = "/api/v1/admin/allocations"
POOLS = "/api/v1/admin/pools"
CHANGES = "/api/v1/admin/allocation-changes"
REPRESENTATION_KEYS = {
    "pool_id",
    "sku_id",
    "version",
    "safety_stock",
    "available",
    "unallocated",
    "channels",
}
CHANGE_KEYS = {
    "id",
    "pool_id",
    "sku_id",
    "changes",
    "reason",
    "actor_ref",
    "actor_role",
    "request_id",
    "created_at",
}
# platform_fixtures 的 WENT_LIVE_AT 与 CONFIRMED_AT。
WENT_LIVE_AT_TEXT = "2026-11-20T08:00:00.000000Z"
CONFIRMED_AT_TEXT = "2026-11-26T08:00:00.000000Z"


def overview_path(pool_id: str) -> str:
    return f"{POOLS}/{pool_id}/stock-overview"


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
    return f"backoffice:allocation:{uuid4().hex}"


def new_item() -> str:
    return f"item-{uuid4().hex[:12]}"


def example_one(engine: Engine, world: PlatformWorld) -> tuple[str, str]:
    """契约 §3.1 例子一第 5 步之后：available 22，S = 2，Q[shopee] 8，Q[tiktok] 4，
    两个入口都有生效的平台商品（tiktok 入口为人工模式、未逾期）。
    返回 (sku_id, tiktok 入口)。
    """
    tiktok = add_platform_channel(engine, world, mode="manual")
    sku = add_sku(engine, world.tenant_id)
    set_allocation(engine, world, sku, quota=8, stock_balance=22)
    set_allocation(engine, world, sku, quota=4, channel_id=tiktok)
    add_listing(engine, world, sku, new_item())
    add_listing(engine, world, sku, new_item(), channel_id=tiktok)
    return sku, tiktok


def body_of(world: PlatformWorld, sku_id: str, **values: object) -> dict:
    body = {"pool_id": world.pool_id, "sku_id": sku_id, "expected_version": 0, "reason": "plan"}
    return body | values


def quota(channel_id: str, expected: int, new: int) -> dict:
    return {"channel_id": channel_id, "expected_quota": expected, "quota": new}


# --- 请求与观察 ---


def post(client: TestClient, admin: SignedIn, body: object, key: str | None = None):
    return client.post(ALLOCATIONS, json=body, headers=admin.headers(key or new_key()))


def get(client: TestClient, admin: SignedIn, path: str, **params: object):
    return client.get(path, params=params, headers=with_cookie(admin.token))


def data_of(response) -> dict:
    assert response.status_code == 200, response.text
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


def records(engine: Engine, tenant_ids: list[str]) -> list[dict]:
    statement = select(*IdempotencyRecord.__table__.columns).where(
        IdempotencyRecord.tenant_id.in_(tenant_ids)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def changes_of(engine: Engine, tenant_ids: list[str]) -> list[dict]:
    """这些租户的配额变更，按 id 升序。"""
    statement = (
        select(*AllocationChange.__table__.columns)
        .where(AllocationChange.tenant_id.in_(tenant_ids))
        .order_by(AllocationChange.id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def version_of(engine: Engine, world: PlatformWorld, sku_id: str) -> int | None:
    statement = select(PoolAllocation.version).where(
        PoolAllocation.tenant_id == world.tenant_id,
        PoolAllocation.pool_id == world.pool_id,
        PoolAllocation.sku_id == sku_id,
    )
    with engine.connect() as db:
        return db.execute(statement).scalar_one_or_none()


def rows_for(engine: Engine, sku_id: str) -> int:
    """这个 SKU 在任何池里的余额行与池配额行的条数。"""
    with engine.connect() as db:
        balances = db.execute(
            select(func.count()).select_from(StockBalance).where(StockBalance.sku_id == sku_id)
        ).scalar_one()
        pools = db.execute(
            select(func.count()).select_from(PoolAllocation).where(PoolAllocation.sku_id == sku_id)
        ).scalar_one()
    return balances + pools


def assert_nothing_written(engine: Engine, setup: Setup, sku_id: str) -> None:
    tenant_ids = [setup.world.tenant_id, setup.other.tenant_id]
    assert records(engine, tenant_ids) == []
    assert changes_of(engine, tenant_ids) == []
    assert rows_for(engine, sku_id) == 0


def sku_code_of(engine: Engine, sku_id: str) -> str:
    with engine.connect() as db:
        return db.execute(select(Sku.sku_code).where(Sku.sku_id == sku_id)).scalar_one()


# --- 改配额：契约 §3.1 例子一 ---


def test_example_one_step_six_raises_the_shopee_quota_to_fourteen(client, engine, setup, admin):
    world = setup.world
    sku, tiktok = example_one(engine, world)
    body = body_of(world, sku, quotas=[quota(world.channel_id, 8, 14)], reason="  restock  ")
    key = new_key()
    response = post(client, admin, body, key)

    data = data_of(response)
    assert set(data) == REPRESENTATION_KEYS
    assert (data["pool_id"], data["sku_id"]) == (world.pool_id, sku)
    assert (data["version"], data["safety_stock"], data["available"]) == (1, 2, 22)
    # 22 − 2 − (14 + 4) − 0 = 2。
    assert data["unallocated"] == 2
    quotas = {world.channel_id: 14, tiktok: 4}
    assert data["channels"] == [
        {"channel_id": channel_id, "quota": quotas[channel_id], "pending": 0}
        for channel_id in sorted(quotas)
    ]

    [change] = changes_of(engine, [world.tenant_id])
    assert (change["pool_id"], change["sku_id"]) == (world.pool_id, sku)
    assert change["changes"] == {"quotas": {world.channel_id: {"before": 8, "after": 14}}}
    assert change["reason"] == "restock"
    assert change["actor_ref"] == admin.account.account_id
    assert change["actor_role"] == "stock_admin"
    assert change["credential_id"] == admin.account.credential_id
    assert change["request_id"] == response.headers["X-Request-ID"]
    [record] = records(engine, [world.tenant_id])
    assert record["operation"] == "allocations.update"
    assert record["credential_id"] == admin.account.credential_id
    assert events(engine, response) == []

    # 同一提交键重放得原响应，不再写。
    replay = post(client, admin, body, key)
    assert replay.status_code == 200
    assert replay.headers["Idempotency-Replayed"] == "true"
    assert replay.json() == response.json()
    assert version_of(engine, world, sku) == 1
    assert len(changes_of(engine, [world.tenant_id])) == 1


def test_example_one_step_six_prime_exceeds_the_unallocated(client, engine, setup, admin):
    world = setup.world
    sku, _ = example_one(engine, world)

    response = post(client, admin, body_of(world, sku, quotas=[quota(world.channel_id, 8, 17)]))
    error = error_of(response, 409)
    assert error["code"] == "ALLOCATION_EXCEEDS_UNALLOCATED"
    # 22 − 2 − 21 = −1。
    assert error["details"] == {
        "available": 22,
        "safety_stock": 2,
        "quota_total": 21,
        "pending_total": 0,
        "unallocated": -1,
    }
    assert version_of(engine, world, sku) == 0
    assert changes_of(engine, [world.tenant_id]) == []


# --- 改配额：调执行器之前的拒绝 ---


def test_a_foreign_pool_is_404_and_writes_nothing(client, engine, setup, admin):
    sku = add_sku(engine, setup.world.tenant_id)
    response = post(client, admin, body_of(setup.other, sku, safety_stock=1))

    error = error_of(response, 404)
    assert error["code"] == "POOL_NOT_FOUND"
    [event] = events(engine, response)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "pool", "id": setup.other.pool_id}
    assert_nothing_written(engine, setup, sku)


def test_a_pool_without_a_backoffice_channel_is_422_and_writes_nothing(
    client, engine, setup, admin
):
    world = setup.world
    with engine.begin() as db:
        db.execute(
            update(SalesChannel)
            .where(SalesChannel.channel_id == world.backoffice_channel_id)
            .values(status="inactive")
        )
    sku = add_sku(engine, world.tenant_id)
    response = post(client, admin, body_of(world, sku, safety_stock=1))

    error = error_of(response, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"pool_id": world.pool_id}
    assert events(engine, response) == []
    assert_nothing_written(engine, setup, sku)


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("pool_id", "not-an-id"),
        ("pool_id", None),
        ("pool_id", 7),
        ("pool_id", "pool_" + "0" * 25),
        ("sku_id", "sku_" + "0" * 30),
        ("sku_id", "SKU_" + "0" * 26),
        ("sku_id", "sku_" + "u" * 26),
    ],
)
def test_malformed_ids_are_422_and_write_nothing(client, engine, setup, admin, field, value):
    sku = add_sku(engine, setup.world.tenant_id)
    body = body_of(setup.world, sku, safety_stock=1) | {field: value}
    response = post(client, admin, body)

    error = error_of(response, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"field": field}
    assert events(engine, response) == []
    assert_nothing_written(engine, setup, sku)


def test_the_body_shape_is_judged_by_the_command(client, engine, setup, admin):
    sku = add_sku(engine, setup.world.tenant_id)
    response = post(client, admin, body_of(setup.world, sku, safety_stock=1, extra=1))
    error = error_of(response, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"field": "extra"}
    assert changes_of(engine, [setup.world.tenant_id]) == []


# --- 库存总览 ---


def channel_entry(
    channel_id: str,
    platform: str,
    status: str,
    *,
    quota: int = 0,
    pending: int = 0,
    review_hold: bool = False,
    confirmed: int | None = None,
) -> dict:
    return {
        "channel_id": channel_id,
        "platform": platform,
        "status": status,
        "quota": quota,
        "pending": pending,
        "review_hold": review_hold,
        "manual_confirmed_quota": confirmed,
        "manual_confirmed_at": None if confirmed is None else CONFIRMED_AT_TEXT,
        # set_allocation 设上待核对时的原因与时间；这里的 SKU 都没有平台商品。
        "review_reason": "readback mismatch" if review_hold else None,
        "review_since": CONFIRMED_AT_TEXT if review_hold else None,
        "last_publish": None,
        "last_read": None,
    }


def sorted_channels(*entries: dict) -> list[dict]:
    return sorted(entries, key=lambda entry: entry["channel_id"])


def test_the_stock_overview_lists_every_sku_with_a_balance(client, engine, setup, admin):
    world = setup.world
    shopee = world.channel_id
    # 停用的 platform 入口也列出、计入 F。
    tiktok = add_platform_channel(engine, world, status="inactive")
    full, partial, bare, unlisted = (add_sku(engine, world.tenant_id) for _ in range(4))

    # full：两个入口都有配额行；S = 3，版本 3。
    set_allocation(engine, world, full, quota=5, pending=1, stock_balance=20, safety_stock=3)
    set_allocation(
        engine,
        world,
        full,
        quota=2,
        channel_id=tiktok,
        manual_confirmed_quota=2,
        review_hold=True,
    )
    with engine.begin() as db:
        db.execute(
            update(PoolAllocation)
            .where(PoolAllocation.tenant_id == world.tenant_id, PoolAllocation.sku_id == full)
            .values(version=3)
        )
    # partial：tiktok 入口没有配额行。
    set_allocation(engine, world, partial, quota=4, stock_balance=10)
    # bare：只有余额行、没有 pool_allocations 行；SKU 已停用。
    with engine.begin() as db:
        db.execute(
            insert(StockBalance).values(
                balance_id=new_id("bal"),
                tenant_id=world.tenant_id,
                pool_id=world.pool_id,
                sku_id=bare,
                stock_balance=7,
                reserved=2,
            )
        )
        db.execute(update(Sku).where(Sku.sku_id == bare).values(status="inactive"))
    # unlisted 没有余额行，不出现。

    def quantities(stock_balance: int, reserved: int = 0) -> dict:
        return {
            "stock_balance": stock_balance,
            "reserved": reserved,
            "unavailable": 0,
            "paid_pending_dispatch": 0,
            "available": stock_balance - reserved,
        }

    expected = {
        full: {
            "sku_id": full,
            "sku_code": sku_code_of(engine, full),
            "status": "active",
            **quantities(20),
            "safety_stock": 3,
            "allocation_version": 3,
            # 20 − 3 − (5 + 2) − (1 + 0) = 9。
            "unallocated": 9,
            "channels": sorted_channels(
                channel_entry(shopee, "shopee", "active", quota=5, pending=1),
                channel_entry(
                    tiktok, "tiktok_shop", "inactive", quota=2, review_hold=True, confirmed=2
                ),
            ),
        },
        partial: {
            "sku_id": partial,
            "sku_code": sku_code_of(engine, partial),
            "status": "active",
            **quantities(10),
            "safety_stock": 2,
            "allocation_version": 0,
            # 10 − 2 − 4 − 0 = 4。
            "unallocated": 4,
            "channels": sorted_channels(
                channel_entry(shopee, "shopee", "active", quota=4),
                channel_entry(tiktok, "tiktok_shop", "inactive"),
            ),
        },
        bare: {
            "sku_id": bare,
            "sku_code": sku_code_of(engine, bare),
            "status": "inactive",
            **quantities(7, reserved=2),
            # 没有 pool_allocations 行：契约 §3.1 的默认值。
            "safety_stock": 2,
            "allocation_version": 0,
            # 5 − 2 − 0 − 0 = 3。
            "unallocated": 3,
            "channels": sorted_channels(
                channel_entry(shopee, "shopee", "active"),
                channel_entry(tiktok, "tiktok_shop", "inactive"),
            ),
        },
    }
    order = sorted(expected)
    assert unlisted not in order
    items = [expected[sku_id] for sku_id in order]

    data = data_of(get(client, admin, overview_path(world.pool_id)))
    assert data | {"as_of": None} == {"items": items, "next_cursor": None, "as_of": None}
    # 断言字面量：没有 pool_allocations 行的 SKU。
    [bare_item] = [item for item in data["items"] if item["sku_id"] == bare]
    assert bare_item["safety_stock"] == 2
    assert bare_item["allocation_version"] == 0

    first = data_of(get(client, admin, overview_path(world.pool_id), limit=2))
    assert first | {"as_of": None} == {"items": items[:2], "next_cursor": order[1], "as_of": None}
    second = data_of(
        get(client, admin, overview_path(world.pool_id), limit=2, after=first["next_cursor"])
    )
    assert second | {"as_of": None} == {"items": items[2:], "next_cursor": None, "as_of": None}


def test_the_stock_overview_rejects_bad_parameters_and_foreign_pools(client, engine, setup, admin):
    path = overview_path(setup.world.pool_id)
    for after in ("not-an-id", "sku_" + "0" * 25, "sku_" + "a" * 26, ""):
        invalid_parameter(get(client, admin, path, after=after), "after")
    for limit in ("0", "101", "01", "x"):
        invalid_parameter(get(client, admin, path, limit=limit), "limit")
    invalid_parameter(get(client, admin, overview_path("not-an-id")), "pool_id")
    response = get(client, admin, path, other="1")
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"

    foreign = get(client, admin, overview_path(setup.other.pool_id))
    assert error_of(foreign, 404)["code"] == "POOL_NOT_FOUND"
    [event] = events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["details"] == {"object_type": "pool", "id": setup.other.pool_id}
    missing = get(client, admin, overview_path(new_id("pool")))
    assert error_of(missing, 404)["code"] == "POOL_NOT_FOUND"


# --- 配额变更记录 ---


def change_items(engine: Engine, world: PlatformWorld) -> dict[int, dict]:
    """库里的配额变更按接口的表示，id → 表示。"""
    return {
        change["id"]: {
            "id": change["id"],
            "pool_id": change["pool_id"],
            "sku_id": change["sku_id"],
            "changes": change["changes"],
            "reason": change["reason"],
            "actor_ref": change["actor_ref"],
            "actor_role": change["actor_role"],
            "request_id": change["request_id"],
            "created_at": format_timestamp(change["created_at"]),
        }
        for change in changes_of(engine, [world.tenant_id])
    }


def test_allocation_changes_are_listed_newest_first(client, engine, setup, admin):
    world = setup.world
    first_sku, second_sku = add_sku(engine, world.tenant_id), add_sku(engine, world.tenant_id)
    for sku_id in (first_sku, second_sku):
        set_allocation(engine, world, sku_id, stock_balance=10)
    steps = ((first_sku, 0, 3), (second_sku, 0, 1), (first_sku, 1, 4))
    for sku_id, version, safety_stock in steps:
        body = body_of(world, sku_id, expected_version=version, safety_stock=safety_stock)
        data_of(post(client, admin, body))

    stored = change_items(engine, world)
    oldest, middle, newest = sorted(stored)
    assert stored[oldest]["changes"] == {"safety_stock": {"before": 2, "after": 3}}
    assert stored[newest]["changes"] == {"safety_stock": {"before": 3, "after": 4}}
    assert stored[newest]["actor_ref"] == admin.account.account_id
    assert stored[newest]["actor_role"] == "stock_admin"

    data = data_of(get(client, admin, CHANGES, pool_id=world.pool_id))
    assert data == {"items": [stored[i] for i in (newest, middle, oldest)], "next_cursor": None}
    for item in data["items"]:
        assert set(item) == CHANGE_KEYS
        assert isinstance(item["id"], int)

    # 按 sku_id 过滤；恰好 limit 条时 next_cursor 为 null。
    filtered = data_of(get(client, admin, CHANGES, pool_id=world.pool_id, sku_id=first_sku))
    assert filtered == {"items": [stored[newest], stored[oldest]], "next_cursor": None}
    exact = data_of(get(client, admin, CHANGES, pool_id=world.pool_id, sku_id=first_sku, limit=2))
    assert exact == filtered

    page = data_of(get(client, admin, CHANGES, pool_id=world.pool_id, limit=2))
    assert page == {"items": [stored[newest], stored[middle]], "next_cursor": str(middle)}
    rest = data_of(
        get(client, admin, CHANGES, pool_id=world.pool_id, limit=2, after=page["next_cursor"])
    )
    assert rest == {"items": [stored[oldest]], "next_cursor": None}

    # 不存在或属于别的租户的 SKU：空列表，不报 404、不记事件。
    for sku_id in (new_id("sku"), add_sku(engine, setup.other.tenant_id)):
        response = get(client, admin, CHANGES, pool_id=world.pool_id, sku_id=sku_id)
        assert data_of(response) == {"items": [], "next_cursor": None}
        assert events(engine, response) == []


def test_allocation_changes_reject_bad_parameters_and_foreign_pools(client, engine, setup, admin):
    pool_id = setup.world.pool_id
    invalid_parameter(get(client, admin, CHANGES), "pool_id")
    invalid_parameter(get(client, admin, CHANGES, pool_id="not-an-id"), "pool_id")
    invalid_parameter(get(client, admin, CHANGES, pool_id=pool_id, sku_id="sku-1"), "sku_id")
    for after in ("0", "-1", "01", "x", "sku_" + "0" * 26):
        invalid_parameter(get(client, admin, CHANGES, pool_id=pool_id, after=after), "after")
    for limit in ("0", "101"):
        invalid_parameter(get(client, admin, CHANGES, pool_id=pool_id, limit=limit), "limit")

    foreign = get(client, admin, CHANGES, pool_id=setup.other.pool_id)
    assert error_of(foreign, 404)["code"] == "POOL_NOT_FOUND"
    [event] = events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["details"] == {"object_type": "pool", "id": setup.other.pool_id}


# --- 池列表 ---


def test_the_pool_list_has_only_the_tenants_pools_and_channels(client, engine, setup, admin):
    world = setup.world
    tiktok = add_platform_channel(engine, world, mode="manual", connection_status="not_connected")

    data = data_of(get(client, admin, POOLS))
    channels = sorted_channels(
        {
            "channel_id": world.channel_id,
            "kind": "platform",
            "platform": "shopee",
            "platform_shop_id": "shop-1",
            "status": "active",
            "connection_mode": "auto",
            "connection_status": "active",
        },
        {
            "channel_id": tiktok,
            "kind": "platform",
            "platform": "tiktok_shop",
            "platform_shop_id": "shop-2",
            "status": "active",
            "connection_mode": "manual",
            "connection_status": "not_connected",
        },
        {
            "channel_id": world.backoffice_channel_id,
            "kind": "backoffice",
            "platform": None,
            "platform_shop_id": None,
            "status": "active",
            "connection_mode": None,
            "connection_status": None,
        },
    )
    assert data == {
        "items": [
            {
                "pool_id": world.pool_id,
                "status": "live",
                "went_live_at": WENT_LIVE_AT_TEXT,
                "channels": channels,
            }
        ]
    }


# --- 后台开关 ---


def test_the_paths_do_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        pool_id = new_id("pool")
        responses = [
            client.post(ALLOCATIONS, json={}),
            client.get(POOLS),
            client.get(overview_path(pool_id)),
            client.get(CHANGES, params={"pool_id": pool_id}),
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
