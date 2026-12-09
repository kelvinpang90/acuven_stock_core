"""后台切换平台连接的人工与自动模式（docs/PLATFORM_CHANNELS.md 6.2 第 5 条，契约 0.22 §3.2）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_session_api），
真实登录取得会话 cookie 与 CSRF 令牌。切换用不到主密钥与适配器：应用保持开关为真时的默认
（没有适配器），令牌用测试的主密钥直接存进连接。
数据用 platform_fixtures 建：本租户（连接为 manual、active，五项能力可用）与别的租户各一个
create_world，管理员账号建在本租户里；测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

from collections.abc import Iterator
from datetime import timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.models.platform_ops import PlatformConnection, PlatformOpsLog
from tests.integration.platform_fixtures import (
    SHOPEE,
    PlatformWorld,
    add_platform_channel,
    create_world,
    purge_tenant,
    store_tokens,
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

CONNECTIONS = "/api/v1/admin/connections"
KEY = bytes(range(32))
SHOP_ID = "shop-1"
MANUAL = "manual"
AUTO = "auto"
REASON = "take over order sync"
CONNECTION_KEYS = {
    "channel_id",
    "platform",
    "platform_shop_id",
    "channel_status",
    "mode",
    "mode_changed_at",
    "takeover_at",
    "status",
    "app_profile",
    "capabilities",
    "auto_sync",
    "has_token",
    "access_expires_at",
    "refresh_expires_at",
    "last_refreshed_at",
    "last_synced_at",
    "pull_cursor",
    "inbox_backlog",
    "oldest_pending_received_at",
}


def mode_path(channel_id: str) -> str:
    return f"{CONNECTIONS}/{channel_id}/mode"


# --- 夹具 ---


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def client(engine: Engine) -> Iterator[TestClient]:
    app = production_app(engine, admin_enabled=True)
    try:
        yield TestClient(app, base_url=BASE_URL, follow_redirects=False)
    finally:
        app.state.engine.dispose()


@pytest.fixture
def setup(engine: Engine) -> Iterator[Setup]:
    tenant_ids: list[str] = []
    try:
        world = create_world(engine, platform_shop_id=SHOP_ID, mode=MANUAL)
        tenant_ids.append(world.tenant_id)
        connect(engine, world, world.channel_id)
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
    client.cookies.clear()
    return SignedIn(account, token, body["csrf_token"])


# --- 请求 ---


def new_key() -> str:
    return f"backoffice:connection:{uuid4().hex}"


def switch(
    client: TestClient,
    admin: SignedIn,
    channel_id: str,
    mode: str = AUTO,
    *,
    body: object = None,
    key: str | None = None,
):
    body = {"mode": mode, "reason": REASON} if body is None else body
    path = mode_path(channel_id)
    return client.post(path, json=body, headers=admin.headers(key or new_key()))


def listed(client: TestClient, admin: SignedIn) -> list[dict]:
    response = client.get(CONNECTIONS, headers=with_cookie(admin.token))
    return data_of(response)["items"]


# --- 造数据与观察 ---


def connect(engine: Engine, world: PlatformWorld, channel_id: str) -> None:
    """把两个令牌直接存进这个入口的连接（active，五项能力都可用）。"""
    store_tokens(
        engine,
        world,
        KEY,
        access_token="access-token",
        refresh_token="refresh-token",
        expires_in=timedelta(hours=2),
        channel_id=channel_id,
    )


def connection_row(engine: Engine, world: PlatformWorld, channel_id: str) -> dict:
    [row] = _rows(
        engine,
        PlatformConnection,
        PlatformConnection.tenant_id == world.tenant_id,
        PlatformConnection.channel_id == channel_id,
    )
    return row


def ops_log(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def assert_logged(log: dict, admin: SignedIn, channel_id: str, response) -> None:
    assert log["action"] == "connection_mode_changed"
    assert (log["object_type"], log["object_id"]) == ("channel", channel_id)
    assert log["reason"] == REASON
    assert log["credential_id"] == admin.account.credential_id
    assert (log["actor_ref"], log["actor_role"]) == (admin.account.account_id, "stock_admin")
    assert log["request_id"] == response.headers["X-Request-ID"]


# --- 切换 ---


def test_switching_to_auto_and_back_returns_the_connection(client, engine, setup, admin):
    world = setup.world

    response = switch(client, admin, world.channel_id, AUTO)

    data = data_of(response)
    assert set(data) == CONNECTION_KEYS
    assert data["channel_id"] == world.channel_id
    assert data["mode"] == AUTO
    assert data["auto_sync"] is True
    [item] = listed(client, admin)
    assert data == item
    row = connection_row(engine, world, world.channel_id)
    assert row["mode"] == AUTO
    assert data["mode_changed_at"] == format_timestamp(row["mode_changed_at"])
    assert row["takeover_at"] is not None and row["pull_cursor"] is not None
    [log] = ops_log(engine, world)
    assert_logged(log, admin, world.channel_id, response)

    back = switch(client, admin, world.channel_id, MANUAL)

    data = data_of(back)
    assert data["mode"] == MANUAL
    assert data["auto_sync"] is False
    [item] = listed(client, admin)
    assert data == item
    assert connection_row(engine, world, world.channel_id)["mode"] == MANUAL
    logs = ops_log(engine, world)
    assert len(logs) == 2
    [second] = [log for log in logs if log["request_id"] == back.headers["X-Request-ID"]]
    assert_logged(second, admin, world.channel_id, back)


def test_the_same_key_and_body_replay_the_response(client, engine, setup, admin):
    world = setup.world
    key = new_key()

    first = switch(client, admin, world.channel_id, AUTO, key=key)
    data = data_of(first)
    assert "Idempotency-Replayed" not in first.headers

    again = switch(client, admin, world.channel_id, AUTO, key=key)
    assert again.status_code == 200
    assert again.headers["Idempotency-Replayed"] == "true"
    assert again.json()["data"] == data
    assert len(ops_log(engine, world)) == 1
    assert len(idempotency_records(engine, world)) == 1


# --- 命令体的拒绝 ---


def test_an_overdue_manual_check_refuses_auto(client, engine, setup, admin):
    world = setup.world
    update_connection(
        engine, world, mode_changed_at=text("CURRENT_TIMESTAMP(6) - INTERVAL 13 HOUR")
    )
    before = connection_row(engine, world, world.channel_id)

    response = switch(client, admin, world.channel_id, AUTO)

    error = error_of(response, 409)
    assert error["code"] == "MANUAL_CHECK_OVERDUE"
    assert connection_row(engine, world, world.channel_id) == before
    assert ops_log(engine, world) == []


def test_the_same_mode_is_a_state_conflict(client, engine, setup, admin):
    world = setup.world
    before = connection_row(engine, world, world.channel_id)

    response = switch(client, admin, world.channel_id, MANUAL)

    error = error_of(response, 409)
    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"reason": "mode_unchanged"}
    assert connection_row(engine, world, world.channel_id) == before
    assert ops_log(engine, world) == []


# --- 预检 ---


def test_the_channel_checks_write_nothing(client, engine, setup, admin):
    world, other = setup.world, setup.other
    before = connection_row(engine, world, world.channel_id)

    bad_id = switch(client, admin, "not-an-id")
    error = error_of(bad_id, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"parameter": "channel_id"}

    missing = switch(client, admin, new_id("chan"))
    assert error_of(missing, 404)["code"] == "NOT_FOUND"
    assert security_events(engine, missing) == []

    foreign = switch(client, admin, other.channel_id, MANUAL)
    assert error_of(foreign, 404)["code"] == "NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "channel", "id": other.channel_id}
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body

    backoffice = switch(client, admin, world.backoffice_channel_id)
    error = error_of(backoffice, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"channel_id": world.backoffice_channel_id}

    assert connection_row(engine, world, world.channel_id) == before
    assert connection_row(engine, other, other.channel_id)["mode"] == AUTO
    assert ops_log(engine, world) == [] and ops_log(engine, other) == []
    assert idempotency_records(engine, world) == []


def test_auto_needs_an_active_channel_but_manual_does_not(client, engine, setup, admin):
    world = setup.world
    to_auto_id = add_platform_channel(
        engine, world, platform=SHOPEE, mode=MANUAL, status="inactive"
    )
    connect(engine, world, to_auto_id)
    before = connection_row(engine, world, to_auto_id)

    refused = switch(client, admin, to_auto_id, AUTO)

    error = error_of(refused, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"channel_id": to_auto_id}
    assert connection_row(engine, world, to_auto_id) == before
    assert ops_log(engine, world) == []

    to_manual_id = add_platform_channel(
        engine, world, platform_shop_id="shop-3", mode=AUTO, status="inactive"
    )

    response = switch(client, admin, to_manual_id, MANUAL)

    data = data_of(response)
    assert data["channel_id"] == to_manual_id
    assert data["channel_status"] == "inactive"
    assert data["mode"] == MANUAL
    assert connection_row(engine, world, to_manual_id)["mode"] == MANUAL
    [log] = ops_log(engine, world)
    assert_logged(log, admin, to_manual_id, response)


def test_invalid_bodies_are_refused(client, engine, setup, admin):
    world = setup.world
    before = connection_row(engine, world, world.channel_id)
    for body in (
        {"mode": "semi", "reason": REASON},
        {"mode": AUTO, "reason": REASON, "extra": 1},
        {"mode": None, "reason": REASON},
        {"mode": AUTO, "reason": None},
        {"mode": AUTO},
        {"reason": REASON},
        {"mode": AUTO, "reason": "   "},
    ):
        response = switch(client, admin, world.channel_id, body=body)
        assert error_of(response, 422)["code"] == "INVALID_REQUEST", body

    assert connection_row(engine, world, world.channel_id) == before
    assert ops_log(engine, world) == []
    assert idempotency_records(engine, world) == []


def test_a_session_and_the_csrf_token_are_required(client, engine, setup, admin):
    world = setup.world
    path = mode_path(world.channel_id)
    body = {"mode": AUTO, "reason": REASON}

    no_session = client.post(path, json=body, headers={"Idempotency-Key": new_key()})
    assert no_session.status_code == 401
    bad_csrf = client.post(
        path,
        json=body,
        headers=with_cookie(admin.token, **{"X-CSRF-Token": "x", "Idempotency-Key": new_key()}),
    )
    assert bad_csrf.status_code == 403

    assert connection_row(engine, world, world.channel_id)["mode"] == MANUAL
    assert ops_log(engine, world) == []


# --- 后台开关 ---


def test_the_path_does_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL, follow_redirects=False)
        response = client.post(
            mode_path(new_id("chan")),
            json={"mode": AUTO, "reason": REASON},
            headers={"Idempotency-Key": new_key()},
        )
    finally:
        app.state.engine.dispose()
    assert error_of(response, 404)["code"] == "NOT_FOUND"
