"""公网的平台授权回调与两个平台作业的接入（契约 0.22 §8.6 第 3、4、5 条，
docs/PLATFORM_CHANNELS.md 第 2 节）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_connections_api），
应用的适配器换成 app/platforms/mock.py 的模拟平台（shopee、shop-1），主密钥换成测试的。
授权先经后台的发起授权接口发起（真实登录的管理员），回调用模拟平台发的 code 与
derive_state 算出的 state，不带会话 cookie。模拟平台的 exchange_code 换成记下参数的包装。
客户端不跟随跳转：303 的 Location 原样检查。
"""

import logging
from collections.abc import Iterator, Mapping
from urllib.parse import urlencode

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine
from sqlalchemy.exc import OperationalError

from app.domain.platform_auth import derive_state
from app.platforms.base import TokenGrant
from app.platforms.mock import MockPlatform
from tests.integration.platform_fixtures import (
    SHOPEE,
    TIKTOK_SHOP,
    create_world,
    purge_tenant,
)
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_connections_api import (
    KEY,
    NOT_CONNECTED,
    SECRETS,
    SHOP_ID,
    WEBHOOK_SECRET,
    assert_back,
    connection_row,
    expire_state,
    ops_log,
    sign_in,
    started,
    state_rows,
)
from tests.integration.test_admin_platform_orders_api import Setup, SignedIn
from tests.integration.test_admin_session_api import BASE_URL, production_app
from tests.integration.test_api_auth import error_of

TOKEN_REFRESH = "platform-token-refresh"
STATE_PURGE = "platform-oauth-state-purge"
INBOX = "platform-inbox"
ORDER_PULL = "platform-order-pull"
PUBLISH = "platform-publish"
READBACK = "platform-readback"
RECONCILE = "platform-reconcile"
ALERT_NOTIFY = "platform-alert-notify"
LOGIN_ATTEMPT_PURGE = "admin-login-attempt-purge"
BASE_TASKS = ["reservation-expiry", "security-event-purge"]


def callback_path(platform: str) -> str:
    return f"/api/v1/platforms/{platform}/oauth/callback"


# --- 夹具 ---


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


class Exchanges:
    """记下模拟平台每次 exchange_code 收到的 code 与 extra，再交给原方法。"""

    def __init__(self, mock: MockPlatform):
        self.calls: list[tuple[str, dict[str, str]]] = []
        self._exchange = mock.exchange_code

    def __call__(self, code: str, extra: Mapping[str, str]) -> TokenGrant:
        self.calls.append((code, dict(extra)))
        return self._exchange(code, extra)


@pytest.fixture
def mock() -> MockPlatform:
    return MockPlatform(SHOPEE, SHOP_ID, WEBHOOK_SECRET)


@pytest.fixture
def exchanges(mock: MockPlatform) -> Exchanges:
    spy = Exchanges(mock)
    mock.exchange_code = spy
    return spy


@pytest.fixture
def client(engine: Engine, mock: MockPlatform, exchanges: Exchanges) -> Iterator[TestClient]:
    app = production_app(engine, admin_enabled=True)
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


@pytest.fixture
def admin(client: TestClient, engine: Engine, setup: Setup) -> SignedIn:
    account = World(engine, tenant_id=setup.world.tenant_id).account()
    token, csrf = sign_in(client, engine, setup.world.tenant_id, account.username)
    return SignedIn(account, token, csrf)


# --- 请求 ---


def call_back(client: TestClient, query: list[tuple[str, str]], platform: str = SHOPEE):
    """不带 cookie 回调；查询参数按给的先后拼。"""
    client.cookies.clear()
    return client.get(f"{callback_path(platform)}?{urlencode(query)}")


def start(client: TestClient, admin: SignedIn, setup: Setup) -> tuple[str, str]:
    """经后台接口发起一次授权；返回 oauth_state_id 与 state 原文。"""
    oauth_state_id = started(client, admin, setup.world)["oauth_state_id"]
    return oauth_state_id, derive_state(KEY, oauth_state_id)


def used_at(engine: Engine, setup: Setup, oauth_state_id: str):
    return state_rows(engine, setup.world)[oauth_state_id]["used_at"]


def assert_hidden(response, *secrets: str) -> None:
    """响应头（含 Location）与正文里都没有这些值。"""
    headers = "\n".join(f"{name}: {value}" for name, value in response.headers.items())
    for secret in secrets:
        assert secret not in headers
        assert secret not in response.text


def process_log(caplog: pytest.LogCaptureFixture) -> str:
    """Core 自己的进程日志（app.* 日志器，含访问日志与异常文本）。

    测试客户端（httpx）自己会记完整的请求 URL，不算进程日志。
    """
    records = [record for record in caplog.records if record.name.startswith("app")]
    return "\n".join(caplog.handler.format(record) for record in records)


# --- 授权成功 ---


def test_the_callback_authorizes_the_connection(
    client, engine, setup, admin, mock, exchanges, caplog
):
    caplog.set_level(logging.DEBUG)
    world = setup.world
    oauth_state_id, state = start(client, admin, setup)
    code = mock.issue_code()

    response = call_back(client, [("code", code), ("state", state), ("shop_id", SHOP_ID)])

    assert_back(response, "authorized")
    assert_hidden(response, code, state, SHOP_ID)
    assert exchanges.calls == [(code, {"shop_id": SHOP_ID})]
    row = connection_row(engine, world, world.channel_id)
    assert row["status"] == "active"
    assert row["access_token_ciphertext"] is not None
    assert used_at(engine, setup, oauth_state_id) is not None
    [log] = ops_log(engine, world)
    assert log["action"] == "connection_authorized"
    assert (log["actor_ref"], log["actor_role"]) == (admin.account.account_id, "stock_admin")
    assert log["request_id"] == response.headers["X-Request-ID"]
    # 进程日志（含访问日志）只有平台与结果，没有 code 与 state。
    logged = process_log(caplog)
    assert "oauth callback shopee: authorized" in logged
    assert callback_path(SHOPEE) in logged
    assert code not in logged
    assert state not in logged

    # 用过的 state 再来一次：failed，不再换令牌。
    again = call_back(client, [("code", mock.issue_code()), ("state", state)])
    assert_back(again, "failed")
    assert len(exchanges.calls) == 1
    assert len(ops_log(engine, world)) == 1


def test_extra_goes_to_the_platform_as_given(client, engine, setup, admin, mock, exchanges):
    _, state = start(client, admin, setup)
    code = mock.issue_code()
    names = [f"p{index}" for index in range(1, 11)]
    query = [
        ("shop_id", SHOP_ID),
        ("big", "x" * 513),
        ("y" * 513, "v"),
        ("state", state),
        ("error", ""),
        ("shop_id", "other-shop"),
        ("code", code),
    ]
    query.extend((name, f"value-{name}") for name in names)

    response = call_back(client, query)

    assert_back(response, "authorized")
    # 前 10 个不同的参数名，同名只取第一个；超长的名或值整个丢掉、不计数。
    expected = {"shop_id": SHOP_ID, "error": ""} | {name: f"value-{name}" for name in names[:8]}
    assert exchanges.calls == [(code, expected)]
    assert list(exchanges.calls[0][1]) == list(expected)
    assert_hidden(response, code, state, SHOP_ID, "value-p1", "x" * 513)


# --- 不跳到 authorized 的 ---


def test_a_missing_or_bad_state_fails_without_touching_any_row(
    client, engine, setup, admin, mock, exchanges
):
    oauth_state_id, state = start(client, admin, setup)
    code = mock.issue_code()

    for query in (
        [("code", code)],
        [("code", code), ("state", "")],
        [("code", code), ("state", "s" * 513)],
        [("code", code), ("state", state), ("state", state)],
    ):
        response = call_back(client, query)
        assert_back(response, "failed")
        assert_hidden(response, code, state)

    assert used_at(engine, setup, oauth_state_id) is None
    assert exchanges.calls == []
    # state 没作废：照常还能用。
    assert_back(call_back(client, [("code", code), ("state", state)]), "authorized")


def test_an_expired_state_redirects_with_expired(client, engine, setup, admin, mock, exchanges):
    oauth_state_id, state = start(client, admin, setup)
    expire_state(engine, oauth_state_id)
    code = mock.issue_code()

    response = call_back(client, [("code", code), ("state", state)])

    assert_back(response, "expired")
    assert_hidden(response, code, state)
    assert used_at(engine, setup, oauth_state_id) is not None
    assert exchanges.calls == []
    assert connection_row(engine, setup.world, setup.world.channel_id)["status"] == NOT_CONNECTED


def test_other_platform_paths_do_not_exist(client, engine, setup, admin, mock):
    oauth_state_id, state = start(client, admin, setup)
    code = mock.issue_code()

    for platform in ("lazada", "Shopee", "mock"):
        response = call_back(client, [("code", code), ("state", state)], platform)
        assert error_of(response, 404)["code"] == "NOT_FOUND"
        assert_hidden(response, code, state)

    assert used_at(engine, setup, oauth_state_id) is None


def test_a_state_issued_for_another_platform_fails(client, engine, setup, admin, mock, exchanges):
    oauth_state_id, state = start(client, admin, setup)
    code = mock.issue_code()

    response = call_back(client, [("code", code), ("state", state)], TIKTOK_SHOP)

    assert_back(response, "failed")
    assert_hidden(response, code, state)
    assert used_at(engine, setup, oauth_state_id) is not None
    assert exchanges.calls == []


@pytest.mark.parametrize(
    "codes",
    [[], ["code-a", "code-b"], [""], ["c" * 513]],
    ids=["missing", "twice", "empty", "too-long"],
)
def test_an_unusable_code_fails_and_spends_the_state(
    client, engine, setup, admin, exchanges, codes
):
    oauth_state_id, state = start(client, admin, setup)

    response = call_back(client, [("state", state)] + [("code", code) for code in codes])

    assert_back(response, "failed")
    assert_hidden(response, state, *[code for code in codes if code])
    assert used_at(engine, setup, oauth_state_id) is not None
    assert exchanges.calls == []
    assert connection_row(engine, setup.world, setup.world.channel_id)["status"] == NOT_CONNECTED


def test_a_database_error_is_unavailable_without_a_redirect(
    client, setup, admin, mock, monkeypatch, caplog
):
    caplog.set_level(logging.DEBUG)
    _, state = start(client, admin, setup)
    code = mock.issue_code()

    def broken(*args, **kwargs):
        raise OperationalError("SELECT 1", {}, Exception("simulated"))

    monkeypatch.setattr("app.api.platforms.complete_authorization", broken)
    response = call_back(client, [("code", code), ("state", state)])

    assert error_of(response, 503)["code"] == "UNAVAILABLE"
    assert "location" not in response.headers
    assert_hidden(response, code, state)
    logged = process_log(caplog)
    assert "oauth callback shopee: database error" in logged
    assert code not in logged and state not in logged


# --- 后台开关与作业 ---


def ready_tasks(client: TestClient) -> list[dict]:
    """就绪检查的 periodic.tasks（按名字升序）。"""
    response = client.get("/readyz")
    assert response.status_code == 200
    return response.json()["periodic"]["tasks"]


def task_names(client: TestClient) -> list[str]:
    return [task["name"] for task in ready_tasks(client)]


def test_the_switch_on_lists_the_platform_jobs_and_runs_them_with_the_app(engine):
    app = production_app(engine, admin_enabled=True)
    try:
        client = TestClient(app, base_url=BASE_URL)
        # 收件箱与补拉两个作业由 CORE-TASK-119 挂上，发布与读回由 CORE-TASK-122 挂上，
        # 对账与告警推送由 CORE-TASK-125 挂上（另见 test_platform_jobs），
        # 登录尝试清理由 CORE-TASK-167 挂上（另见 test_admin_login_attempts_purge）。
        expected = sorted(
            [
                *BASE_TASKS,
                TOKEN_REFRESH,
                STATE_PURGE,
                INBOX,
                ORDER_PULL,
                PUBLISH,
                READBACK,
                RECONCILE,
                ALERT_NOTIFY,
                LOGIN_ATTEMPT_PURGE,
            ]
        )
        assert task_names(client) == expected
        # 与现有任务一起启动、一起停止（首次等 60 秒，测试里不会自己跑）。
        with client:
            running = ready_tasks(client)
            assert [task["name"] for task in running] == expected
            assert all(task["alive"] is True for task in running)
        stopped = ready_tasks(client)
        assert [task["name"] for task in stopped] == expected
        assert all(task["alive"] is False for task in stopped)
    finally:
        app.state.engine.dispose()


def test_the_switch_off_has_no_platform_jobs_and_no_callback(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL, follow_redirects=False)
        assert task_names(client) == BASE_TASKS
        query = urlencode({"code": "c", "state": "s"})
        for platform in (SHOPEE, TIKTOK_SHOP):
            response = client.get(f"{callback_path(platform)}?{query}")
            assert error_of(response, 404)["code"] == "NOT_FOUND"
    finally:
        app.state.engine.dispose()
