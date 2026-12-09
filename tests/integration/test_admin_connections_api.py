"""后台的平台连接：连接列表、发起授权、跳转到平台授权页与断开（契约 0.22 §8.6 第 2 条的连接页，
docs/PLATFORM_CHANNELS.md 第 2 节）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_session_api），
真实登录取得会话 cookie 与 CSRF 令牌。应用的适配器换成 app/platforms/mock.py 的模拟平台
（shopee、shop-1），主密钥换成测试的；个别测试临时改 app.state 模拟未配置。
数据用 platform_fixtures 建：本租户（连接为 auto、not_connected）与别的租户各一个 create_world，
管理员账号建在本租户里；测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
客户端不跟随跳转：303 的 Location 原样检查。
"""

import logging
from collections.abc import Iterator
from datetime import datetime, timedelta
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, insert, select, text, update

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.domain.platform_auth import CAPABILITIES, derive_state, state_hash
from app.models.admin_auth import AdminSession
from app.models.platform import PlatformEvent
from app.models.platform_ops import PlatformConnection, PlatformOAuthState, PlatformOpsLog
from app.platforms.mock import MockPlatform
from app.services.platform_config import UNCONFIGURED, PlatformSecrets
from tests.integration.platform_fixtures import (
    SHOPEE,
    PlatformWorld,
    add_platform_channel,
    create_world,
    purge_tenant,
    store_tokens,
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
REDIRECT = CONNECTIONS + "/authorize-redirect"
CONNECTIONS_PAGE = "/admin/connections"
KEY = bytes(range(32))
SECRETS = PlatformSecrets(token_key=KEY)
WEBHOOK_SECRET = b"webhook-secret"
SHOP_ID = "shop-1"
NOT_CONNECTED = "not_connected"
ALL_UNAVAILABLE = {name: "unavailable" for name in CAPABILITIES}
T0 = datetime(2026, 11, 27, 8, 0, 0, 123456)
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


def authorize_path(channel_id: str) -> str:
    return f"{CONNECTIONS}/{channel_id}/authorize"


def disconnect_path(channel_id: str) -> str:
    return f"{CONNECTIONS}/{channel_id}/disconnect"


# --- 夹具 ---


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def mock() -> MockPlatform:
    return MockPlatform(SHOPEE, SHOP_ID, WEBHOOK_SECRET)


@pytest.fixture
def client(engine: Engine, mock: MockPlatform) -> Iterator[TestClient]:
    app = production_app(engine, admin_enabled=True)
    # 开关为真时 create_app 设为 build_adapters 的结果（V1 为空字典）；换成模拟平台与测试的主密钥。
    assert app.state.platform_adapters == {}
    app.state.platform_adapters = {SHOPEE: mock}
    app.state.platform_secrets = SECRETS
    try:
        yield TestClient(app, base_url=BASE_URL, follow_redirects=False)
    finally:
        app.state.engine.dispose()


@pytest.fixture
def setup(engine: Engine) -> Iterator[Setup]:
    tenant_ids: list[str] = []
    try:
        world = create_world(engine, platform_shop_id=SHOP_ID, connection_status=NOT_CONNECTED)
        tenant_ids.append(world.tenant_id)
        other = create_world(engine)
        tenant_ids.append(other.tenant_id)
        yield Setup(world, other)
    finally:
        for tenant_id in tenant_ids:
            purge_tenant(engine, tenant_id)


def sign_in(client: TestClient, engine: Engine, tenant_id: str, username: str) -> tuple[str, str]:
    """经登录接口登录一次（每次一个新会话）；返回会话令牌与 CSRF 令牌。"""
    source = World(engine, tenant_id=tenant_id).source()
    body, token = logged_in(login(client, source, username))
    client.cookies.clear()
    return token, body["csrf_token"]


@pytest.fixture
def admin(client: TestClient, engine: Engine, setup: Setup) -> SignedIn:
    """本租户的新管理员，经登录接口真实登录；账号、会话与登录尝试随租户 purge。"""
    account = World(engine, tenant_id=setup.world.tenant_id).account()
    token, csrf = sign_in(client, engine, setup.world.tenant_id, account.username)
    return SignedIn(account, token, csrf)


# --- 请求 ---


def new_key() -> str:
    return f"backoffice:connection:{uuid4().hex}"


def authorize(
    client: TestClient,
    admin: SignedIn,
    channel_id: str,
    body: object = None,
    key: str | None = None,
):
    body = {} if body is None else body
    headers = admin.headers(key or new_key())
    return client.post(authorize_path(channel_id), json=body, headers=headers)


def started(client: TestClient, admin: SignedIn, world: PlatformWorld) -> dict:
    """经接口发起一次授权；返回 201 的 data。"""
    return data_of(authorize(client, admin, world.channel_id), 201)


def disconnect(
    client: TestClient,
    admin: SignedIn,
    channel_id: str,
    body: object = None,
    key: str | None = None,
):
    body = {"reason": "rotate credentials"} if body is None else body
    path = disconnect_path(channel_id)
    return client.post(path, json=body, headers=admin.headers(key or new_key()))


def jump(client: TestClient, token: str, oauth_state_id: str):
    query = urlencode({"oauth_state_id": oauth_state_id})
    return client.get(f"{REDIRECT}?{query}", headers=with_cookie(token))


def listed(client: TestClient, admin: SignedIn) -> list[dict]:
    response = client.get(CONNECTIONS, headers=with_cookie(admin.token))
    data = data_of(response)
    assert set(data) == {"items"}
    return data["items"]


# --- 造数据与观察 ---


def set_connection(engine: Engine, world: PlatformWorld, channel_id: str, **values) -> None:
    with engine.begin() as db:
        db.execute(
            update(PlatformConnection)
            .where(
                PlatformConnection.tenant_id == world.tenant_id,
                PlatformConnection.channel_id == channel_id,
            )
            .values(**values)
        )


def connection_row(engine: Engine, world: PlatformWorld, channel_id: str) -> dict:
    [row] = _rows(
        engine,
        PlatformConnection,
        PlatformConnection.tenant_id == world.tenant_id,
        PlatformConnection.channel_id == channel_id,
    )
    return row


def connect(engine: Engine, world: PlatformWorld, mock: MockPlatform, channel_id: str) -> None:
    """把模拟平台当前的两个令牌直接存进这个入口的连接（active，五项能力都可用）。"""
    store_tokens(
        engine,
        world,
        KEY,
        access_token=mock.current_access_token,
        refresh_token=mock.current_refresh_token,
        expires_in=timedelta(hours=2),
        channel_id=channel_id,
    )


def add_event(
    engine: Engine, world: PlatformWorld, channel_id: str, received_at: datetime, *, applied: bool
) -> None:
    """直接插入一个 webhook 来源的收件箱事件；applied 时记为已处理。"""
    with engine.begin() as db:
        db.execute(
            insert(PlatformEvent).values(
                event_row_id=new_id("pev"),
                tenant_id=world.tenant_id,
                channel_id=channel_id,
                platform_order_id=f"order-{uuid4().hex[:12]}",
                platform_line_id="",
                action="created",
                event_key=uuid4().hex,
                source="webhook",
                payload={},
                received_at=received_at,
                applied_at=received_at + timedelta(seconds=1) if applied else None,
                result="applied" if applied else None,
                credential_id=world.system_credential_id,
            )
        )


def state_rows(engine: Engine, world: PlatformWorld) -> dict[str, dict]:
    rows = _rows(engine, PlatformOAuthState, PlatformOAuthState.tenant_id == world.tenant_id)
    return {row["oauth_state_id"]: row for row in rows}


def set_state(engine: Engine, oauth_state_id: str, **values) -> None:
    with engine.begin() as db:
        db.execute(
            update(PlatformOAuthState)
            .where(PlatformOAuthState.oauth_state_id == oauth_state_id)
            .values(**values)
        )


def expire_state(engine: Engine, oauth_state_id: str) -> None:
    with engine.begin() as db:
        db.execute(
            text(
                "UPDATE platform_oauth_states"
                " SET created_at = CURRENT_TIMESTAMP(6) - INTERVAL 20 MINUTE,"
                " expires_at = CURRENT_TIMESTAMP(6) - INTERVAL 10 MINUTE"
                " WHERE oauth_state_id = :id"
            ),
            {"id": oauth_state_id},
        )


def session_ids(engine: Engine, admin: SignedIn) -> list[int]:
    statement = select(AdminSession.id).where(
        AdminSession.admin_account_id == admin.account.account_id
    )
    with engine.connect() as db:
        return list(db.execute(statement).scalars())


def ops_log(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def assert_redirect(response, location: str) -> None:
    """303 到 location，带不缓存与不发 Referer 两个头，没有正文。"""
    assert response.status_code == 303, response.text
    assert response.headers["location"] == location
    assert response.headers.get_list("cache-control") == ["no-store"]
    assert response.headers["referrer-policy"] == "no-referrer"
    assert response.content == b""


def assert_back(response, outcome: str) -> None:
    assert_redirect(response, f"{CONNECTIONS_PAGE}?oauth={outcome}")


# --- 列表 ---


def test_the_list_shows_every_platform_connection_without_tokens(
    client, engine, setup, admin, mock
):
    world, other = setup.world, setup.other
    connect(engine, world, mock, world.channel_id)
    capabilities = {"write_stock": "available", "read_orders": "available", "webhook": "pending"}
    set_connection(
        engine,
        world,
        world.channel_id,
        capabilities=capabilities,
        mode_changed_at=T0 - timedelta(days=1),
        takeover_at=T0,
        refresh_token_expires_at=T0 + timedelta(days=30),
        last_refreshed_at=T0 + timedelta(hours=1),
        last_synced_at=T0 + timedelta(hours=2),
        pull_cursor=T0 + timedelta(hours=3),
    )
    inactive_id = add_platform_channel(
        engine, world, mode="manual", connection_status=NOT_CONNECTED, status="inactive"
    )
    # 未处理两条（最早的是 T0 + 1 分钟），已处理一条不算；别的租户的不算。
    add_event(engine, world, world.channel_id, T0 + timedelta(minutes=5), applied=False)
    add_event(engine, world, world.channel_id, T0 + timedelta(minutes=1), applied=False)
    add_event(engine, world, world.channel_id, T0 - timedelta(hours=1), applied=True)
    add_event(engine, other, other.channel_id, T0 - timedelta(hours=2), applied=False)

    items = listed(client, admin)

    stored = connection_row(engine, world, world.channel_id)
    connected = {
        "channel_id": world.channel_id,
        "platform": SHOPEE,
        "platform_shop_id": SHOP_ID,
        "channel_status": "active",
        "mode": "auto",
        "mode_changed_at": format_timestamp(T0 - timedelta(days=1)),
        "takeover_at": format_timestamp(T0),
        "status": "active",
        "app_profile": "self_seller",
        "capabilities": ALL_UNAVAILABLE | capabilities,
        "auto_sync": True,
        "has_token": True,
        "access_expires_at": format_timestamp(stored["access_token_expires_at"]),
        "refresh_expires_at": format_timestamp(T0 + timedelta(days=30)),
        "last_refreshed_at": format_timestamp(T0 + timedelta(hours=1)),
        "last_synced_at": format_timestamp(T0 + timedelta(hours=2)),
        "pull_cursor": format_timestamp(T0 + timedelta(hours=3)),
        "inbox_backlog": 2,
        "oldest_pending_received_at": format_timestamp(T0 + timedelta(minutes=1)),
    }
    inactive_row = connection_row(engine, world, inactive_id)
    inactive = {
        "channel_id": inactive_id,
        "platform": "tiktok_shop",
        "platform_shop_id": "shop-2",
        "channel_status": "inactive",
        "mode": "manual",
        "mode_changed_at": format_timestamp(inactive_row["mode_changed_at"]),
        "takeover_at": None,
        "status": NOT_CONNECTED,
        "app_profile": "self_seller",
        "capabilities": ALL_UNAVAILABLE,
        "auto_sync": False,
        "has_token": False,
        "access_expires_at": None,
        "refresh_expires_at": None,
        "last_refreshed_at": None,
        "last_synced_at": None,
        "pull_cursor": None,
        "inbox_backlog": 0,
        "oldest_pending_received_at": None,
    }
    # 只有本租户的 platform 入口（backoffice 入口与别的租户的都不出现），按 channel_id 升序。
    assert items == sorted([connected, inactive], key=lambda item: item["channel_id"])
    assert all(set(item) == CONNECTION_KEYS for item in items)
    response = client.get(CONNECTIONS, headers=with_cookie(admin.token))
    for secret in (mock.current_access_token, mock.current_refresh_token, "ciphertext"):
        assert secret not in response.text


def test_the_list_auto_sync_needs_writing_and_reading_orders(client, engine, setup, admin, mock):
    world = setup.world
    connect(engine, world, mock, world.channel_id)
    set_connection(engine, world, world.channel_id, capabilities={"write_stock": "available"})
    [item] = listed(client, admin)
    assert item["auto_sync"] is False
    assert item["inbox_backlog"] == 0
    assert item["oldest_pending_received_at"] is None


def test_the_list_needs_a_session_and_takes_no_parameters(client, engine, setup, admin):
    assert client.get(CONNECTIONS).status_code == 401
    response = client.get(CONNECTIONS, params={"limit": "1"}, headers=with_cookie(admin.token))
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"


# --- 发起授权 ---


def test_authorize_stores_only_the_hash_and_replays(client, engine, setup, admin):
    world = setup.world
    before = connection_row(engine, world, world.channel_id)
    key = new_key()

    response = authorize(client, admin, world.channel_id, key=key)

    data = data_of(response, 201)
    assert "Idempotency-Replayed" not in response.headers
    assert set(data) == {"oauth_state_id", "expires_at", "redirect_path"}
    oauth_state_id = data["oauth_state_id"]
    assert oauth_state_id.startswith("oas_")
    assert data["redirect_path"] == f"{REDIRECT}?oauth_state_id={oauth_state_id}"
    state = derive_state(KEY, oauth_state_id)
    [row] = state_rows(engine, world).values()
    assert row["oauth_state_id"] == oauth_state_id
    assert row["state_hash"] == state_hash(state)
    assert row["channel_id"] == world.channel_id
    assert row["credential_id"] == admin.account.credential_id
    assert [int(row["admin_session_id"])] == session_ids(engine, admin)
    assert row["used_at"] is None
    assert data["expires_at"] == format_timestamp(row["expires_at"])
    # 库里、响应与幂等记录里都没有 state 原文。
    assert state not in response.text
    assert all(state not in str(value) for value in row.values())
    records = idempotency_records(engine, world)
    assert len(records) == 1
    assert state not in repr(records)
    assert connection_row(engine, world, world.channel_id) == before
    assert ops_log(engine, world) == []

    again = authorize(client, admin, world.channel_id, key=key)
    assert again.status_code == 201
    assert again.headers["Idempotency-Replayed"] == "true"
    assert again.json()["data"] == data
    assert list(state_rows(engine, world)) == [oauth_state_id]
    assert len(idempotency_records(engine, world)) == 1


def test_authorize_refusals_write_nothing(client, engine, setup, admin):
    world, other = setup.world, setup.other
    path = authorize_path(world.channel_id)

    no_session = client.post(path, json={}, headers={"Idempotency-Key": new_key()})
    assert no_session.status_code == 401
    bad_csrf = client.post(
        path,
        json={},
        headers=with_cookie(admin.token, **{"X-CSRF-Token": "x", "Idempotency-Key": new_key()}),
    )
    assert bad_csrf.status_code == 403
    no_key = client.post(
        path, json={}, headers=with_cookie(admin.token, **{"X-CSRF-Token": admin.csrf})
    )
    assert error_of(no_key, 400)["code"] == "INVALID_REQUEST"
    with_keys = authorize(client, admin, world.channel_id, body={"channel_id": world.channel_id})
    assert error_of(with_keys, 422)["code"] == "INVALID_REQUEST"
    bad_id = authorize(client, admin, "not-an-id")
    assert error_of(bad_id, 422)["details"] == {"parameter": "channel_id"}

    missing = authorize(client, admin, new_id("chan"))
    assert error_of(missing, 404)["code"] == "NOT_FOUND"
    assert security_events(engine, missing) == []
    foreign = authorize(client, admin, other.channel_id)
    assert error_of(foreign, 404)["code"] == "NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "channel", "id": other.channel_id}
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body

    backoffice = authorize(client, admin, world.backoffice_channel_id)
    error = error_of(backoffice, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"channel_id": world.backoffice_channel_id}
    inactive_id = add_platform_channel(engine, world, platform=SHOPEE, status="inactive")
    inactive = authorize(client, admin, inactive_id)
    assert error_of(inactive, 422)["details"] == {"channel_id": inactive_id}

    client.app.state.platform_secrets = UNCONFIGURED
    try:
        no_token_key = authorize(client, admin, world.channel_id)
    finally:
        client.app.state.platform_secrets = SECRETS
    error = error_of(no_token_key, 503)
    assert error["code"] == "UNAVAILABLE"
    assert error["details"] == {"reason": "token_key_missing"}

    # 模拟平台只有 shopee：tiktok_shop 的入口没有适配器。
    tiktok_id = add_platform_channel(engine, world)
    no_adapter = authorize(client, admin, tiktok_id)
    error = error_of(no_adapter, 503)
    assert error["code"] == "UNAVAILABLE"
    assert error["details"] == {"reason": "adapter_missing"}

    assert state_rows(engine, world) == {} and state_rows(engine, other) == {}
    assert idempotency_records(engine, world) == []


# --- 跳转到平台授权页 ---


def test_the_redirect_sends_the_starting_session_to_the_platform(
    client, engine, setup, admin, mock, caplog
):
    caplog.set_level(logging.INFO, logger="app.api")
    world = setup.world
    data = started(client, admin, world)
    oauth_state_id = data["oauth_state_id"]

    response = client.get(data["redirect_path"], headers=with_cookie(admin.token))

    location = response.headers["location"]
    [state] = parse_qs(urlsplit(location).query)["state"]
    assert location == mock.authorize_url(state)
    assert_redirect(response, location)
    row = state_rows(engine, world)[oauth_state_id]
    assert state_hash(state) == row["state_hash"]
    assert row["used_at"] is None
    messages = [record.getMessage() for record in caplog.records]
    assert any("authorize redirect: ok" in message for message in messages)
    assert not any(state in message for message in messages)


def test_the_redirect_falls_back_to_the_connections_page(client, engine, setup, admin):
    world = setup.world

    def start() -> str:
        return started(client, admin, world)["oauth_state_id"]

    pending, used, expired = start(), start(), start()
    set_state(engine, used, used_at=text("CURRENT_TIMESTAMP(6) - INTERVAL 1 MINUTE"))
    expire_state(engine, expired)
    before = {key: row["used_at"] for key, row in state_rows(engine, world).items()}
    another_token, _ = sign_in(client, engine, world.tenant_id, admin.account.username)

    assert_back(jump(client, another_token, pending), "failed")
    assert_back(jump(client, admin.token, new_id("oas")), "failed")
    assert_back(jump(client, admin.token, used), "failed")
    assert_back(jump(client, admin.token, expired), "expired")
    client.app.state.platform_secrets = UNCONFIGURED
    try:
        assert_back(jump(client, admin.token, pending), "failed")
    finally:
        client.app.state.platform_secrets = SECRETS
    adapters = client.app.state.platform_adapters
    client.app.state.platform_adapters = {}
    try:
        assert_back(jump(client, admin.token, pending), "failed")
    finally:
        client.app.state.platform_adapters = adapters

    after = {key: row["used_at"] for key, row in state_rows(engine, world).items()}
    assert after == before
    assert before[pending] is None and before[expired] is None


def test_the_redirect_needs_a_session_and_one_valid_id(client, engine, setup, admin):
    oauth_state_id = started(client, admin, setup.world)["oauth_state_id"]

    no_session = client.get(f"{REDIRECT}?{urlencode({'oauth_state_id': oauth_state_id})}")
    assert no_session.status_code == 401

    headers = with_cookie(admin.token)
    for query in (
        "",
        "?oauth_state_id=not-an-id",
        f"?oauth_state_id={oauth_state_id}&oauth_state_id={oauth_state_id}",
        f"?oauth_state_id={oauth_state_id}&next=x",
    ):
        response = client.get(f"{REDIRECT}{query}", headers=headers)
        assert error_of(response, 422)["code"] == "INVALID_REQUEST", query
    assert state_rows(engine, setup.world)[oauth_state_id]["used_at"] is None


# --- 断开 ---


def test_disconnect_returns_the_connection_and_replays(client, engine, setup, admin, mock):
    world = setup.world
    connect(engine, world, mock, world.channel_id)
    pending = started(client, admin, world)["oauth_state_id"]
    key = new_key()

    response = disconnect(client, admin, world.channel_id, key=key)

    data = data_of(response)
    assert set(data) == CONNECTION_KEYS
    assert data["status"] == NOT_CONNECTED
    assert data["has_token"] is False
    assert data["capabilities"] == ALL_UNAVAILABLE
    assert data["auto_sync"] is False
    assert data["access_expires_at"] is None
    [item] = listed(client, admin)
    assert data == item
    row = connection_row(engine, world, world.channel_id)
    assert row["access_token_ciphertext"] is None and row["refresh_token_ciphertext"] is None
    assert state_rows(engine, world)[pending]["used_at"] is not None
    [log] = ops_log(engine, world)
    assert log["action"] == "connection_disconnected"
    assert log["reason"] == "rotate credentials"
    assert log["credential_id"] == admin.account.credential_id
    assert (log["actor_ref"], log["actor_role"]) == (admin.account.account_id, "stock_admin")
    assert log["request_id"] == response.headers["X-Request-ID"]

    again = disconnect(client, admin, world.channel_id, key=key)
    assert again.status_code == 200
    assert again.headers["Idempotency-Replayed"] == "true"
    assert again.json()["data"] == data
    assert len(ops_log(engine, world)) == 1

    twice = disconnect(client, admin, world.channel_id)
    error = error_of(twice, 409)
    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"reason": "not_connected"}
    assert len(ops_log(engine, world)) == 1


def test_disconnect_works_on_an_inactive_channel_without_the_key(
    client, engine, setup, admin, mock
):
    world = setup.world
    inactive_id = add_platform_channel(engine, world, platform=SHOPEE, status="inactive")
    connect(engine, world, mock, inactive_id)
    client.app.state.platform_secrets = UNCONFIGURED
    client.app.state.platform_adapters = {}

    data = data_of(disconnect(client, admin, inactive_id))

    assert data["channel_id"] == inactive_id
    assert data["channel_status"] == "inactive"
    assert (data["status"], data["has_token"]) == (NOT_CONNECTED, False)
    row = connection_row(engine, world, inactive_id)
    assert row["status"] == NOT_CONNECTED
    assert row["access_token_ciphertext"] is None and row["refresh_token_ciphertext"] is None
    [log] = ops_log(engine, world)
    assert (log["action"], log["object_id"]) == ("connection_disconnected", inactive_id)


def test_disconnect_refusals_write_nothing(client, engine, setup, admin, mock):
    world, other = setup.world, setup.other
    connect(engine, world, mock, world.channel_id)
    before = connection_row(engine, world, world.channel_id)

    assert disconnect(client, admin, "not-an-id").status_code == 422
    missing = disconnect(client, admin, new_id("chan"))
    assert error_of(missing, 404)["code"] == "NOT_FOUND"
    foreign = disconnect(client, admin, other.channel_id)
    assert error_of(foreign, 404)["code"] == "NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["details"] == {"object_type": "channel", "id": other.channel_id}
    backoffice = disconnect(client, admin, world.backoffice_channel_id)
    assert error_of(backoffice, 422)["details"] == {"channel_id": world.backoffice_channel_id}
    for body in ({}, {"reason": "   "}, {"reason": None}, {"reason": "x", "extra": 1}):
        response = disconnect(client, admin, world.channel_id, body=body)
        assert error_of(response, 422)["code"] == "INVALID_REQUEST", body

    assert connection_row(engine, world, world.channel_id) == before
    assert ops_log(engine, world) == [] and ops_log(engine, other) == []
    assert idempotency_records(engine, world) == []


# --- 后台开关 ---


def test_the_paths_do_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        assert app.state.platform_adapters == {}
        client = TestClient(app, base_url=BASE_URL, follow_redirects=False)
        channel_id = new_id("chan")
        headers = {"Idempotency-Key": new_key()}
        responses = [
            client.get(CONNECTIONS),
            client.post(authorize_path(channel_id), json={}, headers=headers),
            client.get(REDIRECT, params={"oauth_state_id": new_id("oas")}),
            client.post(disconnect_path(channel_id), json={"reason": "x"}, headers=headers),
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
