"""后台的手动发起对账与对账记录（契约 0.22 §8.6 第 2 条的运营操作与自查页、§3.2 的
reconciliation_runs 与 platform_ops_log 的 reconciliation_started，CORE-TASK-125）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_manual_checks_api），
真实登录取得会话 cookie 与 CSRF 令牌。本租户的连接为人工模式
（对账只做配额约束与自查两步，不读平台）；别的租户另建一个。
测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
对账本身由 ReconcileRunner 的一轮执行，平台用 app/platforms/mock.py 的模拟适配器。
"""

from collections.abc import Iterator
from datetime import datetime, timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, delete, text, update

from app.api.catalog import format_timestamp
from app.config import Settings
from app.models.platform_ops import PlatformOpsLog, PlatformWritePause, ReconciliationRun
from app.platforms.mock import MockPlatform
from app.services.platform_reconcile import ReconcileRunner
from tests.integration.conftest import TEST_DATABASE_URL
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_reconciliation_run,
    create_world,
    purge_tenant,
)
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_platform_orders_api import (
    Setup,
    SignedIn,
    _rows,
    data_of,
    get,
    idempotency_records,
    invalid_parameter,
)
from tests.integration.test_admin_session_api import (
    BASE_URL,
    logged_in,
    login,
    production_app,
    with_cookie,
)
from tests.integration.test_api_auth import error_of
from tests.integration.test_platform_publish import SECRETS, WEBHOOK_SECRET

RECONCILIATIONS = "/api/v1/admin/reconciliations"
RUN_KEYS = {"run_id", "trigger", "actor_ref", "started_at", "finished_at", "discrepancy_count"}
# 跑到这一行跑完为止最多跑的轮数（库里别的租户的行可能先被取到）。
MAX_ROUNDS = 20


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
    return f"backoffice:reconciliation:{uuid4().hex}"


def database_now(engine: Engine) -> datetime:
    with engine.connect() as db:
        return db.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()


def post(client: TestClient, admin: SignedIn, body: object = None, key: str | None = None):
    headers = admin.headers(key or new_key())
    return client.post(RECONCILIATIONS, json={} if body is None else body, headers=headers)


def runs_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(
        engine,
        ReconciliationRun,
        ReconciliationRun.tenant_id == world.tenant_id,
        order_by=(ReconciliationRun.started_at, ReconciliationRun.run_id),
    )


def run_of(engine: Engine, run_id: str) -> dict:
    [run] = _rows(engine, ReconciliationRun, ReconciliationRun.run_id == run_id)
    return run


def ops_log_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def started_minutes_ago(engine: Engine, run_id: str, minutes: int) -> None:
    """把这一行的 started_at 直接改成数据库时间减 minutes 分钟，提交。"""
    started_at = text(f"CURRENT_TIMESTAMP(6) - INTERVAL {int(minutes)} MINUTE")
    with engine.begin() as db:
        db.execute(
            update(ReconciliationRun)
            .where(ReconciliationRun.run_id == run_id)
            .values(started_at=started_at)
        )


def listed(client: TestClient, admin: SignedIn, **params) -> dict:
    return data_of(get(client, admin, RECONCILIATIONS, **params))


def settings() -> Settings:
    return Settings(env="demo", git_sha="c" * 40, database_url=TEST_DATABASE_URL)


# --- 手动发起 ---


def test_a_manual_request_inserts_a_run_and_one_log(client, engine, setup, admin):
    world = setup.world
    key = new_key()

    response = post(client, admin, key=key)
    data = data_of(response, 202)
    assert "Idempotency-Replayed" not in response.headers
    assert set(data) == {"run_id", "started_at"}
    assert data["run_id"].startswith("rcn_")

    [run] = runs_of(engine, world)
    assert run["run_id"] == data["run_id"]
    assert (run["trigger"], run["credential_id"]) == ("manual", admin.account.credential_id)
    assert format_timestamp(run["started_at"]) == data["started_at"]
    assert (run["finished_at"], run["discrepancy_count"]) == (None, None)

    [log] = ops_log_of(engine, world)
    assert log["action"] == "reconciliation_started"
    assert (log["object_type"], log["object_id"]) == ("reconciliation", data["run_id"])
    assert log["before"] is None
    assert log["after"] == {"run_id": data["run_id"], "trigger": "manual"}
    assert log["reason"] is None
    assert log["credential_id"] == admin.account.credential_id
    assert (log["actor_ref"], log["actor_role"]) == (admin.account.account_id, "stock_admin")
    assert log["request_id"] == response.headers["X-Request-ID"]
    assert len(idempotency_records(engine, world)) == 1

    # 同一提交键同内容再交：原响应，不多插行。
    again = post(client, admin, key=key)
    assert again.status_code == 202
    assert again.headers["Idempotency-Replayed"] == "true"
    assert again.json() == response.json()
    assert len(runs_of(engine, world)) == 1
    assert len(ops_log_of(engine, world)) == 1


def test_a_pending_manual_run_blocks_for_15_minutes(client, engine, setup, admin):
    world = setup.world
    first = data_of(post(client, admin), 202)

    blocked = error_of(post(client, admin), 409)
    assert blocked["code"] == "STATE_CONFLICT"
    assert blocked["details"] == {"reason": "reconcile_pending"}
    assert len(runs_of(engine, world)) == 1
    assert len(ops_log_of(engine, world)) == 1

    # 14 分钟前发起、还没跑完的仍然挡。
    started_minutes_ago(engine, first["run_id"], 14)
    assert error_of(post(client, admin), 409)["details"] == {"reason": "reconcile_pending"}

    # 超过 15 分钟还没跑完的不再挡。
    started_minutes_ago(engine, first["run_id"], 16)
    second = data_of(post(client, admin), 202)
    assert second["run_id"] != first["run_id"]
    run_ids = [run["run_id"] for run in runs_of(engine, world)]
    assert run_ids == [first["run_id"], second["run_id"]]
    assert len(ops_log_of(engine, world)) == 2


def test_finished_and_scheduled_runs_do_not_block(client, engine, setup, admin):
    world = setup.world
    add_reconciliation_run(engine, world, finished=False)
    add_reconciliation_run(
        engine, world, trigger="manual", credential_id=admin.account.credential_id
    )
    data_of(post(client, admin), 202)
    assert len(runs_of(engine, world)) == 3


def test_a_tenant_without_a_platform_channel_is_422(client, engine, setup, admin):
    world = setup.world
    # 没有写入暂停行即租户没有平台入口（开通第一个 platform 入口时才建）。
    statement = delete(PlatformWritePause).where(PlatformWritePause.tenant_id == world.tenant_id)
    with engine.begin() as db:
        db.execute(statement)
    error = error_of(post(client, admin), 422)
    assert error["code"] == "INVALID_REQUEST"
    assert runs_of(engine, world) == []
    assert ops_log_of(engine, world) == []


def test_the_runner_executes_the_requested_run(client, engine, setup, admin):
    world = setup.world
    run_id = data_of(post(client, admin), 202)["run_id"]
    platform = MockPlatform(world.platform, world.platform_shop_id, WEBHOOK_SECRET)
    runner = ReconcileRunner()

    for _ in range(MAX_ROUNDS):
        runner.run_round(
            engine,
            {platform.platform: platform},
            SECRETS,
            database=engine.url.database,
            settings=settings(),
        )
        if run_of(engine, run_id)["finished_at"] is not None:
            break
    run = run_of(engine, run_id)
    assert run["finished_at"] is not None
    assert run["discrepancy_count"] == 0

    [item] = [item for item in listed(client, admin)["items"] if item["run_id"] == run_id]
    assert item["finished_at"] == format_timestamp(run["finished_at"])
    assert item["discrepancy_count"] == 0


def test_the_request_and_role_checks(client, engine, setup, admin):
    world = setup.world
    no_session = client.post(RECONCILIATIONS, json={}, headers={"Idempotency-Key": new_key()})
    assert no_session.status_code == 401
    bad_csrf = client.post(
        RECONCILIATIONS,
        json={},
        headers=with_cookie(admin.token, **{"X-CSRF-Token": "x", "Idempotency-Key": new_key()}),
    )
    assert bad_csrf.status_code == 403
    assert error_of(post(client, admin, {"trigger": "manual"}), 422)["code"] == "INVALID_REQUEST"
    assert runs_of(engine, world) == []


# --- 列表 ---


def test_the_list_is_ordered_and_paged_with_actor_refs(client, engine, setup, admin):
    world, other = setup.world, setup.other
    now = database_now(engine)
    scheduled_id = add_reconciliation_run(engine, world, started_at=now - timedelta(hours=2))
    add_reconciliation_run(engine, other, started_at=now - timedelta(hours=1))
    manual = data_of(post(client, admin), 202)

    whole = listed(client, admin)
    assert [item["run_id"] for item in whole["items"]] == [manual["run_id"], scheduled_id]
    assert whole["next_cursor"] is None
    assert all(set(item) == RUN_KEYS for item in whole["items"])
    manual_item, scheduled_item = whole["items"]
    assert manual_item == {
        "run_id": manual["run_id"],
        "trigger": "manual",
        "actor_ref": admin.account.account_id,
        "started_at": manual["started_at"],
        "finished_at": None,
        "discrepancy_count": None,
    }
    assert (scheduled_item["trigger"], scheduled_item["actor_ref"]) == ("scheduled", None)
    assert scheduled_item["started_at"] == format_timestamp(now - timedelta(hours=2))
    assert scheduled_item["finished_at"] is not None
    assert scheduled_item["discrepancy_count"] == 0

    first = listed(client, admin, limit="1")
    assert [item["run_id"] for item in first["items"]] == [manual["run_id"]]
    assert first["next_cursor"] == f"{manual['started_at']}|{manual['run_id']}"
    second = listed(client, admin, limit="1", after=first["next_cursor"])
    assert [item["run_id"] for item in second["items"]] == [scheduled_id]
    assert second["next_cursor"] is None


def test_the_list_checks_its_parameters(client, engine, setup, admin):
    stamp = "2026-11-27T08:00:00.000000Z"
    run_id = add_reconciliation_run(engine, setup.world)
    for after in (
        "x",
        stamp,
        f"{stamp}|not-an-id",
        f"{stamp}|{run_id}|x",
        f"not-a-time|{run_id}",
        f"1999-12-31T23:59:59.000000Z|{run_id}",
    ):
        invalid_parameter(get(client, admin, RECONCILIATIONS, after=after), "after")
    for limit in ("0", "101", "x"):
        invalid_parameter(get(client, admin, RECONCILIATIONS, limit=limit), "limit")
    unknown = get(client, admin, RECONCILIATIONS, acked="true")
    assert error_of(unknown, 422)["code"] == "INVALID_REQUEST"
    assert client.get(RECONCILIATIONS).status_code == 401


# --- 后台开关 ---


def test_the_paths_do_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        responses = [
            client.get(RECONCILIATIONS),
            client.post(RECONCILIATIONS, json={}, headers={"Idempotency-Key": new_key()}),
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
