"""后台的确认人工配额已生效（契约 0.24 §3.2 的 channel_allocations.manual_confirmed_quota 与
manual_confirmed_at、platform_ops_log 的 manual_quota_confirmed，§8.6 第 2 条，§10 第 3 条的角色表；
docs/PLATFORM_CHANNELS.md 6.2 第 1、3 条；CORE-TASK-154）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_channel_allocation_ops_api），
真实登录取得会话 cookie 与 CSRF 令牌。数据用 platform_fixtures 建：两个租户的连接都为人工模式，
自动模式的入口用 update_connection 直接改；配额行用 set_allocation 建。
测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

from collections.abc import Iterator
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.models.platform import AllocationChange, ChannelAllocation
from app.models.platform_ops import PlatformOpsLog
from tests.integration.platform_fixtures import (
    CONFIRMED_AT,
    PlatformWorld,
    add_sku,
    create_world,
    purge_tenant,
    set_allocation,
    update_connection,
)
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_platform_orders_api import (
    Setup,
    SignedIn,
    _rows,
    data_of,
    idempotency_records,
    security_events,
)
from tests.integration.test_admin_session_api import (
    BASE_URL,
    logged_in,
    login,
    production_app,
    with_cookie,
)
from tests.integration.test_api_auth import error_of

CONFIRM_MANUAL_QUOTA = "/api/v1/admin/channel-allocations/confirm-manual-quota"
ALLOCATION_KEYS = {
    "channel_id",
    "sku_id",
    "quota",
    "pending",
    "review_hold",
    "review_reason",
    "review_since",
    "manual_confirmed_quota",
    "manual_confirmed_at",
}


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
        world = create_world(engine, mode="manual", platform_shop_id=f"shop-{uuid4().hex[:12]}")
        tenant_ids.append(world.tenant_id)
        other = create_world(engine, mode="manual", platform_shop_id=f"shop-{uuid4().hex[:12]}")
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
    client.cookies.clear()
    return SignedIn(account, token, body["csrf_token"])


# --- 请求与观察 ---


def new_key() -> str:
    return f"backoffice:confirm-manual-quota:{uuid4().hex}"


def body_of(channel_id: str, sku_id: str, quantity: object = 5, **extra) -> dict:
    body = {"channel_id": channel_id, "sku_id": sku_id, "manual_confirmed_quota": quantity}
    return body | extra


def post(client: TestClient, admin: SignedIn, body: object, key: str | None = None):
    return client.post(CONFIRM_MANUAL_QUOTA, json=body, headers=admin.headers(key or new_key()))


def allocated_sku(engine: Engine, world: PlatformWorld, **values) -> str:
    """一个新 SKU，它在 world 的 platform 入口上有配额行。"""
    sku_id = add_sku(engine, world.tenant_id)
    set_allocation(engine, world, sku_id, **values)
    return sku_id


def allocation_of(engine: Engine, world: PlatformWorld, sku_id: str) -> dict:
    [row] = _rows(
        engine,
        ChannelAllocation,
        ChannelAllocation.tenant_id == world.tenant_id,
        ChannelAllocation.channel_id == world.channel_id,
        ChannelAllocation.sku_id == sku_id,
    )
    return row


def ops_log_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def allocation_changes_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, AllocationChange, AllocationChange.tenant_id == world.tenant_id)


def invalid_field(response, field: str) -> None:
    error = error_of(response, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"field": field}


def state_conflict(response) -> dict:
    error = error_of(response, 409)
    assert error["code"] == "STATE_CONFLICT"
    return error["details"]


# --- 确认 ---


def test_confirming_the_quota_writes_the_two_columns_and_one_log(client, engine, setup, admin):
    world = setup.world
    sku_id = allocated_sku(engine, world, quota=5, pending=2)
    changes_before = allocation_changes_of(engine, world)

    key = new_key()
    body = body_of(world.channel_id, sku_id, 5)
    response = post(client, admin, body, key)
    data = data_of(response)
    assert "Idempotency-Replayed" not in response.headers
    assert set(data) == ALLOCATION_KEYS

    row = allocation_of(engine, world, sku_id)
    assert (row["quota"], row["pending"], row["review_hold"]) == (5, 2, False)
    assert row["manual_confirmed_quota"] == 5
    assert row["manual_confirmed_at"] is not None
    assert data == {
        "channel_id": world.channel_id,
        "sku_id": sku_id,
        "quota": 5,
        "pending": 2,
        "review_hold": False,
        "review_reason": None,
        "review_since": None,
        "manual_confirmed_quota": 5,
        "manual_confirmed_at": format_timestamp(row["manual_confirmed_at"]),
    }
    assert allocation_changes_of(engine, world) == changes_before

    [log] = ops_log_of(engine, world)
    assert log["action"] == "manual_quota_confirmed"
    assert (log["object_type"], log["object_id"]) == ("sku", sku_id)
    keys = {"channel_id": world.channel_id, "sku_id": sku_id}
    assert log["before"] == keys | {"manual_confirmed_quota": None}
    assert log["after"] == keys | {"manual_confirmed_quota": 5}
    assert log["reason"] is None
    assert log["credential_id"] == admin.account.credential_id
    assert (log["actor_ref"], log["actor_role"]) == (admin.account.account_id, "stock_admin")
    assert log["request_id"] == response.headers["X-Request-ID"]
    assert len(idempotency_records(engine, world)) == 1

    # 同一提交键同内容再交：原响应，不多写日志、不改行。
    again = post(client, admin, body, key)
    assert again.status_code == 200
    assert again.headers["Idempotency-Replayed"] == "true"
    assert again.json() == response.json()
    assert len(ops_log_of(engine, world)) == 1
    assert allocation_of(engine, world, sku_id) == row


def test_a_value_below_the_quota_is_confirmed(client, engine, setup, admin):
    world = setup.world
    sku_id = allocated_sku(engine, world, quota=8, manual_confirmed_quota=8)

    data = data_of(post(client, admin, body_of(world.channel_id, sku_id, 3)))
    assert (data["quota"], data["manual_confirmed_quota"]) == (8, 3)
    row = allocation_of(engine, world, sku_id)
    assert (row["quota"], row["manual_confirmed_quota"]) == (8, 3)
    assert row["manual_confirmed_at"] not in (None, CONFIRMED_AT)
    [log] = ops_log_of(engine, world)
    keys = {"channel_id": world.channel_id, "sku_id": sku_id}
    assert log["before"] == keys | {"manual_confirmed_quota": 8}
    assert log["after"] == keys | {"manual_confirmed_quota": 3}

    # 0 也是可以确认的值。
    data = data_of(post(client, admin, body_of(world.channel_id, sku_id, 0)))
    assert data["manual_confirmed_quota"] == 0
    assert len(ops_log_of(engine, world)) == 2


def test_confirming_the_same_value_again_refreshes_the_time(client, engine, setup, admin):
    world = setup.world
    sku_id = allocated_sku(engine, world, quota=4)
    body = body_of(world.channel_id, sku_id, 4)

    data_of(post(client, admin, body))
    first = allocation_of(engine, world, sku_id)["manual_confirmed_at"]
    data = data_of(post(client, admin, body))
    second = allocation_of(engine, world, sku_id)
    assert second["manual_confirmed_quota"] == 4
    assert second["manual_confirmed_at"] > first
    assert data["manual_confirmed_at"] == format_timestamp(second["manual_confirmed_at"])

    logs = ops_log_of(engine, world)
    assert len(logs) == 2
    keys = {"channel_id": world.channel_id, "sku_id": sku_id}
    assert logs[1]["before"] == keys | {"manual_confirmed_quota": 4}
    assert logs[1]["after"] == keys | {"manual_confirmed_quota": 4}


# --- 409 ---


def test_a_value_above_the_quota_is_409(client, engine, setup, admin):
    world = setup.world
    sku_id = allocated_sku(engine, world, quota=6, manual_confirmed_quota=2)
    before = allocation_of(engine, world, sku_id)

    details = state_conflict(post(client, admin, body_of(world.channel_id, sku_id, 7)))
    assert details == {"reason": "exceeds_quota", "quota": 6}
    assert allocation_of(engine, world, sku_id) == before
    assert ops_log_of(engine, world) == []


def test_an_auto_channel_is_409(client, engine, setup, admin):
    world = setup.world
    sku_id = allocated_sku(engine, world, quota=6)
    update_connection(engine, world, mode="auto")
    before = allocation_of(engine, world, sku_id)

    # 不是人工模式先于大于 quota 报。
    for quantity in (6, 7):
        details = state_conflict(post(client, admin, body_of(world.channel_id, sku_id, quantity)))
        assert details == {"reason": "not_manual"}
    assert allocation_of(engine, world, sku_id) == before
    assert ops_log_of(engine, world) == []


def test_a_sku_without_an_allocation_row_is_409(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)

    details = state_conflict(post(client, admin, body_of(world.channel_id, sku_id, 0)))
    assert details == {"reason": "no_allocation"}
    assert _rows(engine, ChannelAllocation, ChannelAllocation.sku_id == sku_id) == []
    assert ops_log_of(engine, world) == []


# --- 预检 ---


def test_the_precheck_rejects_channels_and_skus(client, engine, setup, admin):
    world, other = setup.world, setup.other
    sku_id = allocated_sku(engine, world, quota=5)
    other_sku = add_sku(engine, other.tenant_id)
    set_allocation(engine, other, other_sku, quota=5)

    missing = post(client, admin, body_of(new_id("chan"), sku_id))
    assert error_of(missing, 404)["code"] == "NOT_FOUND"
    assert security_events(engine, missing) == []

    foreign = post(client, admin, body_of(other.channel_id, sku_id))
    assert error_of(foreign, 404)["code"] == "NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "channel", "id": other.channel_id}
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body

    backoffice = post(client, admin, body_of(world.backoffice_channel_id, sku_id))
    assert error_of(backoffice, 422)["code"] == "INVALID_REQUEST"
    assert security_events(engine, backoffice) == []

    missing_sku = post(client, admin, body_of(world.channel_id, new_id("sku")))
    assert error_of(missing_sku, 404)["code"] == "SKU_NOT_FOUND"
    assert security_events(engine, missing_sku) == []

    foreign_sku = post(client, admin, body_of(world.channel_id, other_sku))
    assert error_of(foreign_sku, 404)["code"] == "SKU_NOT_FOUND"
    [event] = security_events(engine, foreign_sku)
    assert event["event_type"] == "cross_tenant"
    assert event["details"] == {"object_type": "sku", "id": other_sku}
    foreign_body, missing_body = foreign_sku.json(), missing_sku.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body

    invalid_field(post(client, admin, body_of("x", sku_id)), "channel_id")
    invalid_field(post(client, admin, body_of(world.channel_id, "SKU-1")), "sku_id")

    assert allocation_of(engine, world, sku_id)["manual_confirmed_quota"] is None
    assert allocation_of(engine, other, other_sku)["manual_confirmed_quota"] is None
    assert ops_log_of(engine, world) == []
    assert ops_log_of(engine, other) == []
    assert idempotency_records(engine, world) == []


def test_rejected_requests_change_nothing(client, engine, setup, admin):
    world = setup.world
    sku_id = allocated_sku(engine, world, quota=5)
    body = body_of(world.channel_id, sku_id)

    no_session = client.post(
        CONFIRM_MANUAL_QUOTA, json=body, headers={"Idempotency-Key": new_key()}
    )
    assert no_session.status_code == 401
    bad_csrf = client.post(
        CONFIRM_MANUAL_QUOTA,
        json=body,
        headers=with_cookie(admin.token, **{"X-CSRF-Token": "x", "Idempotency-Key": new_key()}),
    )
    assert bad_csrf.status_code == 403
    no_key = client.post(
        CONFIRM_MANUAL_QUOTA,
        json=body,
        headers=with_cookie(admin.token, **{"X-CSRF-Token": admin.csrf}),
    )
    assert error_of(no_key, 400)["code"] == "INVALID_REQUEST"

    for bad in (
        body | {"quota": 5},
        body | {"channel_id": None},
        body | {"sku_id": None},
        body | {"manual_confirmed_quota": None},
        body | {"manual_confirmed_quota": -1},
        body | {"manual_confirmed_quota": 1000001},
        body | {"manual_confirmed_quota": True},
        body | {"manual_confirmed_quota": "5"},
        body | {"manual_confirmed_quota": 5.5},
        {key: value for key, value in body.items() if key != "manual_confirmed_quota"},
    ):
        error = error_of(post(client, admin, bad), 422)
        assert error["code"] == "INVALID_REQUEST"

    row = allocation_of(engine, world, sku_id)
    assert (row["manual_confirmed_quota"], row["manual_confirmed_at"]) == (None, None)
    assert ops_log_of(engine, world) == []
    assert idempotency_records(engine, world) == []


# --- 后台开关 ---


def test_the_path_does_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        response = client.post(
            CONFIRM_MANUAL_QUOTA,
            json=body_of(new_id("chan"), new_id("sku")),
            headers={"Idempotency-Key": new_key()},
        )
    finally:
        app.state.engine.dispose()
    assert error_of(response, 404)["code"] == "NOT_FOUND"
