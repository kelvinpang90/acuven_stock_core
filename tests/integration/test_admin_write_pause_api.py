"""后台的设上、解除与读自动写平台暂停（契约 0.23 §3.2 的 platform_write_pause 与
platform_ops_log 的 write_pause_set、write_pause_cleared，§8.6 第 2 条，
docs/PLATFORM_CHANNELS.md 第 5 节，CORE-TASK-151）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_reconciliations_api），
真实登录取得会话 cookie 与 CSRF 令牌。本租户的连接为人工模式；别的租户另建一个。
测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

from collections.abc import Iterator
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, delete

from app.api.catalog import format_timestamp
from app.models.platform_ops import PlatformOpsLog, PlatformWritePause
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_reconciliation_run,
    create_world,
    purge_tenant,
    set_write_pause,
)
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_platform_orders_api import (
    Setup,
    SignedIn,
    _rows,
    data_of,
    get,
    idempotency_records,
)
from tests.integration.test_admin_session_api import (
    BASE_URL,
    logged_in,
    login,
    production_app,
    with_cookie,
)
from tests.integration.test_api_auth import error_of

WRITE_PAUSE = "/api/v1/admin/write-pause"
SET = WRITE_PAUSE + "/set"
CLEAR = WRITE_PAUSE + "/clear"
PAUSE_KEYS = {
    "paused",
    "set_actor_ref",
    "set_at",
    "set_reason",
    "cleared_actor_ref",
    "cleared_at",
    "cleared_reason",
}
NOT_PAUSED = dict.fromkeys(PAUSE_KEYS) | {"paused": False}
SET_COLUMNS = ("set_credential_id", "set_at", "set_reason")
CLEARED_COLUMNS = ("cleared_credential_id", "cleared_at", "cleared_reason")
CLEARED_KEYS = ("cleared_actor_ref", "cleared_at", "cleared_reason")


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
    return f"backoffice:write-pause:{uuid4().hex}"


def post(client: TestClient, admin: SignedIn, path: str, body: object, key: str | None = None):
    return client.post(path, json=body, headers=admin.headers(key or new_key()))


def pause_of(engine: Engine, world: PlatformWorld) -> dict:
    [row] = _rows(engine, PlatformWritePause, PlatformWritePause.tenant_id == world.tenant_id)
    return row


def ops_log_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def current(client: TestClient, admin: SignedIn) -> dict:
    return data_of(get(client, admin, WRITE_PAUSE))


def all_none(values: dict, keys: tuple[str, ...]) -> bool:
    return all(values[key] is None for key in keys)


def assert_log(log: dict, admin: SignedIn, response, action: str, paused: bool, reason: str):
    assert log["action"] == action
    assert (log["object_type"], log["object_id"]) == ("tenant", log["tenant_id"])
    assert log["before"] == {"paused": not paused}
    assert log["after"] == {"paused": paused}
    assert log["reason"] == reason
    assert log["credential_id"] == admin.account.credential_id
    assert (log["actor_ref"], log["actor_role"]) == (admin.account.account_id, "stock_admin")
    assert log["request_id"] == response.headers["X-Request-ID"]


# --- 设上 ---


def test_setting_the_pause_writes_the_row_and_one_log(client, engine, setup, admin):
    world = setup.world
    key = new_key()

    response = post(client, admin, SET, {"reason": "  restored from backup  "}, key)
    data = data_of(response)
    assert "Idempotency-Replayed" not in response.headers
    assert set(data) == PAUSE_KEYS

    row = pause_of(engine, world)
    assert row["paused"]
    assert row["set_credential_id"] == admin.account.credential_id
    assert row["set_at"] is not None
    assert row["set_reason"] == "restored from backup"
    assert all_none(row, CLEARED_COLUMNS)
    assert data == {
        "paused": True,
        "set_actor_ref": admin.account.account_id,
        "set_at": format_timestamp(row["set_at"]),
        "set_reason": "restored from backup",
        "cleared_actor_ref": None,
        "cleared_at": None,
        "cleared_reason": None,
    }

    [log] = ops_log_of(engine, world)
    assert log["tenant_id"] == world.tenant_id
    assert_log(log, admin, response, "write_pause_set", True, "restored from backup")
    assert len(idempotency_records(engine, world)) == 1

    # 同一提交键同内容再交：原响应，不多写日志。
    again = post(client, admin, SET, {"reason": "  restored from backup  "}, key)
    assert again.status_code == 200
    assert again.headers["Idempotency-Replayed"] == "true"
    assert again.json() == response.json()
    assert len(ops_log_of(engine, world)) == 1

    # GET 与命令的表示相同；别的租户不受影响。
    assert current(client, admin) == data
    assert not pause_of(engine, setup.other)["paused"]


def test_setting_an_already_set_pause_is_409_and_changes_nothing(client, engine, setup, admin):
    world = setup.world
    data_of(post(client, admin, SET, {"reason": "first"}))
    before = pause_of(engine, world)

    error = error_of(post(client, admin, SET, {"reason": "second"}), 409)
    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"reason": "already_paused"}
    after = pause_of(engine, world)
    for column in ("paused", *SET_COLUMNS, "updated_at"):
        assert after[column] == before[column]
    assert len(ops_log_of(engine, world)) == 1


def test_setting_after_a_clear_empties_the_cleared_columns(client, engine, setup, admin):
    world = setup.world
    data_of(post(client, admin, SET, {"reason": "first"}))
    data_of(post(client, admin, CLEAR, {"reason": "checked"}))
    data = data_of(post(client, admin, SET, {"reason": "again"}))

    row = pause_of(engine, world)
    assert row["paused"]
    assert row["set_reason"] == "again"
    assert all_none(row, CLEARED_COLUMNS)
    assert all_none(data, CLEARED_KEYS)
    actions = [log["action"] for log in ops_log_of(engine, world)]
    assert actions == ["write_pause_set", "write_pause_cleared", "write_pause_set"]


# --- 解除 ---


def test_clearing_ignores_pending_reconciliations(client, engine, setup, admin):
    world = setup.world
    set_data = data_of(post(client, admin, SET, {"reason": "restored"}))
    add_reconciliation_run(
        engine, world, finished=False, trigger="manual", credential_id=admin.account.credential_id
    )
    set_row = pause_of(engine, world)

    response = post(client, admin, CLEAR, {"reason": " differences handled "})
    data = data_of(response)

    row = pause_of(engine, world)
    assert not row["paused"]
    assert row["cleared_credential_id"] == admin.account.credential_id
    assert row["cleared_at"] is not None
    assert row["cleared_reason"] == "differences handled"
    for column in SET_COLUMNS:
        assert row[column] == set_row[column]
    assert data == {
        "paused": False,
        "set_actor_ref": admin.account.account_id,
        "set_at": set_data["set_at"],
        "set_reason": "restored",
        "cleared_actor_ref": admin.account.account_id,
        "cleared_at": format_timestamp(row["cleared_at"]),
        "cleared_reason": "differences handled",
    }

    _set_log, log = ops_log_of(engine, world)
    assert_log(log, admin, response, "write_pause_cleared", False, "differences handled")
    assert current(client, admin) == data


def test_clearing_a_pause_that_is_not_set_is_409(client, engine, setup, admin):
    world = setup.world
    before = pause_of(engine, world)
    error = error_of(post(client, admin, CLEAR, {"reason": "checked"}), 409)
    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"reason": "not_paused"}
    assert pause_of(engine, world) == before
    assert ops_log_of(engine, world) == []


# --- 读当前状态 ---


def test_a_pause_set_by_the_system_principal_has_no_actor_ref(client, engine, setup, admin):
    world = setup.world
    assert current(client, admin) == NOT_PAUSED

    set_write_pause(engine, world, True)
    row = pause_of(engine, world)
    assert row["set_credential_id"] == world.system_credential_id
    data = current(client, admin)
    assert set(data) == PAUSE_KEYS
    assert "credential_id" not in data
    assert data["paused"] is True
    assert data["set_actor_ref"] is None
    assert data["set_at"] == format_timestamp(row["set_at"])
    assert data["set_reason"] == "restore"
    assert all_none(data, CLEARED_KEYS)

    # 管理员解除之后，解除的一方有账号 ID，设上的一方仍为 null。
    cleared = data_of(post(client, admin, CLEAR, {"reason": "checked"}))
    assert cleared["set_actor_ref"] is None
    assert cleared["cleared_actor_ref"] == admin.account.account_id


def test_a_tenant_without_a_platform_channel(client, engine, setup, admin):
    world = setup.world
    # 没有写入暂停行即租户没有平台入口（开通第一个 platform 入口时才建）。
    statement = delete(PlatformWritePause).where(PlatformWritePause.tenant_id == world.tenant_id)
    with engine.begin() as db:
        db.execute(statement)

    assert current(client, admin) == NOT_PAUSED
    for path in (SET, CLEAR):
        error = error_of(post(client, admin, path, {"reason": "restored"}), 422)
        assert error["code"] == "INVALID_REQUEST"
    assert ops_log_of(engine, world) == []
    assert _rows(engine, PlatformWritePause, PlatformWritePause.tenant_id == world.tenant_id) == []


def test_the_read_requires_a_session(client, engine, setup, admin):
    assert client.get(WRITE_PAUSE).status_code == 401
    unknown = get(client, admin, WRITE_PAUSE, after="x")
    assert error_of(unknown, 422)["code"] == "INVALID_REQUEST"


# --- 请求的检查 ---


def test_rejected_requests_change_nothing(client, engine, setup, admin):
    world = setup.world
    before = pause_of(engine, world)
    for path in (SET, CLEAR):
        no_session = client.post(path, json={"reason": "x"}, headers={"Idempotency-Key": new_key()})
        assert no_session.status_code == 401
        bad_csrf = client.post(
            path,
            json={"reason": "x"},
            headers=with_cookie(admin.token, **{"X-CSRF-Token": "x", "Idempotency-Key": new_key()}),
        )
        assert bad_csrf.status_code == 403
        no_key = client.post(
            path,
            json={"reason": "x"},
            headers=with_cookie(admin.token, **{"X-CSRF-Token": admin.csrf}),
        )
        assert error_of(no_key, 400)["code"] == "INVALID_REQUEST"
        for body in (
            {"reason": "x", "paused": True},
            {"reason": "   "},
            {"reason": None},
            {"reason": "a" * 501},
            {"reason": "line\nbreak"},
            {},
        ):
            error = error_of(post(client, admin, path, body), 422)
            assert error["code"] == "INVALID_REQUEST"
    assert pause_of(engine, world) == before
    assert ops_log_of(engine, world) == []
    assert idempotency_records(engine, world) == []


# --- 后台开关 ---


def test_the_paths_do_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        headers = {"Idempotency-Key": new_key()}
        responses = [
            client.get(WRITE_PAUSE),
            client.post(SET, json={"reason": "x"}, headers=headers),
            client.post(CLEAR, json={"reason": "x"}, headers=headers),
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
