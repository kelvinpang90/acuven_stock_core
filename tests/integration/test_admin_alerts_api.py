"""后台的告警列表与确认、继续销售或停售的决定（契约 0.22 §8.6 第 2 条的运营操作、§3.2 的
platform_alerts 与 platform_ops_log 的 alert_acknowledged、incident_decision，
CORE-TASK-125）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_manual_checks_api），
真实登录取得会话 cookie 与 CSRF 令牌。数据用 platform_fixtures 建：本租户与别的租户各一个
create_world，管理员账号建在本租户里，告警直接插行；测试结束时在 finally 里 purge_tenant
删掉两个租户的全部行。时间都按数据库当前时间取。
"""

from collections.abc import Iterator
from datetime import datetime, timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, insert, text

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.models.inventory import SalesChannel
from app.models.platform import ChannelAllocation
from app.models.platform_ops import (
    PlatformAlert,
    PlatformConnection,
    PlatformOpsLog,
    PlatformWritePause,
    ReconciliationRun,
)
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_platform_channel,
    add_platform_order,
    add_sku,
    create_world,
    purge_tenant,
    set_allocation,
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

ALERTS = "/api/v1/admin/alerts"
DECISIONS = "/api/v1/admin/incident-decisions"
ALERT_KEYS = {
    "alert_id",
    "kind",
    "channel_id",
    "platform",
    "sku_id",
    "platform_order_row_id",
    "order_ref",
    "detail",
    "created_at",
    "first_sent_at",
    "last_notified_at",
    "notify_count",
    "escalated_at",
    "acked_at",
    "acked_actor_ref",
}
DECISION_KEYS = {"id", "decision", "channel_id", "reason", "actor_ref", "created_at"}


def ack_path(alert_id: str) -> str:
    return f"{ALERTS}/{alert_id}/ack"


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
        world = create_world(engine)
        tenant_ids.append(world.tenant_id)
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


# --- 造数据与观察 ---


def new_key() -> str:
    return f"backoffice:platform-ops:{uuid4().hex}"


def database_now(engine: Engine) -> datetime:
    with engine.connect() as db:
        return db.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()


def insert_alert(
    engine: Engine,
    world: PlatformWorld,
    created_at: datetime,
    *,
    kind: str = "auth_failed",
    acked_at: datetime | None = None,
    platform_order_row_id: str | None = None,
) -> str:
    """直接插一条 world 的 platform 入口上的告警；acked_at 给了就记 system 主体确认。"""
    alert_id = new_id("alr")
    with engine.begin() as db:
        db.execute(
            insert(PlatformAlert).values(
                alert_id=alert_id,
                tenant_id=world.tenant_id,
                kind=kind,
                channel_id=world.channel_id,
                platform_order_row_id=platform_order_row_id,
                detail={"code": "x"},
                created_at=created_at,
                acked_at=acked_at,
                acked_credential_id=None if acked_at is None else world.system_credential_id,
            )
        )
    return alert_id


def alert_row(engine: Engine, alert_id: str) -> dict:
    [row] = _rows(engine, PlatformAlert, PlatformAlert.alert_id == alert_id)
    return row


def ops_log_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def listed(client: TestClient, admin: SignedIn, **params) -> dict:
    return data_of(get(client, admin, ALERTS, **params))


def ids_of(data: dict, key: str = "alert_id") -> list[str]:
    return [item[key] for item in data["items"]]


def ack(client: TestClient, admin: SignedIn, alert_id: str, key: str | None = None):
    return client.post(ack_path(alert_id), json={}, headers=admin.headers(key or new_key()))


def decide(client: TestClient, admin: SignedIn, body: object, key: str | None = None):
    return client.post(DECISIONS, json=body, headers=admin.headers(key or new_key()))


def tenant_state(engine: Engine, world: PlatformWorld) -> dict[str, list[dict]]:
    """决定不该改的各表里这个租户的行。"""
    models = (
        PlatformAlert,
        ReconciliationRun,
        PlatformWritePause,
        PlatformConnection,
        ChannelAllocation,
        SalesChannel,
    )
    return {
        model.__tablename__: _rows(engine, model, model.tenant_id == world.tenant_id)
        for model in models
    }


# --- 列表 ---


def test_the_list_shows_unacked_alerts_by_default_and_acked_on_request(
    client, engine, setup, admin
):
    world, other = setup.world, setup.other
    now = database_now(engine)
    tied = now - timedelta(hours=2)
    order_row_id = add_platform_order(engine, world, f"2612{uuid4().hex[:10].upper()}")
    created = {
        insert_alert(engine, world, now - timedelta(hours=3)): now - timedelta(hours=3),
        insert_alert(engine, world, tied, kind="inbox_stuck"): tied,
        insert_alert(engine, world, tied, platform_order_row_id=order_row_id): tied,
    }
    acked_id = insert_alert(
        engine, world, now - timedelta(hours=1), acked_at=now - timedelta(minutes=30)
    )
    insert_alert(engine, other, now - timedelta(minutes=10))
    insert_alert(engine, other, now - timedelta(minutes=10), acked_at=now)
    expected = sorted(created, key=lambda alert_id: (created[alert_id], alert_id), reverse=True)

    unacked = listed(client, admin)
    assert ids_of(unacked) == expected
    assert unacked["next_cursor"] is None
    assert all(set(item) == ALERT_KEYS for item in unacked["items"])
    assert ids_of(listed(client, admin, acked="false")) == expected

    by_id = {item["alert_id"]: item for item in unacked["items"]}
    with_order = [item for item in unacked["items"] if item["platform_order_row_id"]]
    assert len(with_order) == 1
    shown = with_order[0]
    assert shown["platform_order_row_id"] == order_row_id
    assert shown["order_ref"] is not None
    assert (shown["channel_id"], shown["platform"]) == (world.channel_id, world.platform)
    assert shown["detail"] == {"code": "x"}
    assert shown["created_at"] == format_timestamp(tied)
    assert shown["first_sent_at"] is None and shown["last_notified_at"] is None
    assert shown["notify_count"] == 0
    assert shown["escalated_at"] is None and shown["acked_at"] is None
    assert shown["acked_actor_ref"] is None
    assert acked_id not in by_id

    acked = listed(client, admin, acked="true")
    assert ids_of(acked) == [acked_id]
    [item] = acked["items"]
    assert item["acked_at"] == format_timestamp(now - timedelta(minutes=30))
    # 直接插的确认没有 alert_acknowledged 日志：确认的管理员为空。
    assert item["acked_actor_ref"] is None

    for value in ("yes", "True", "1", ""):
        invalid_parameter(get(client, admin, ALERTS, acked=value), "acked")


def test_the_list_is_paged(client, engine, setup, admin):
    world = setup.world
    now = database_now(engine)
    tied = now - timedelta(hours=2)
    created = {
        insert_alert(engine, world, now - timedelta(hours=3)): now - timedelta(hours=3),
        insert_alert(engine, world, tied): tied,
        insert_alert(engine, world, tied, kind="inbox_stuck"): tied,
    }
    expected = sorted(created, key=lambda alert_id: (created[alert_id], alert_id), reverse=True)

    first = listed(client, admin, limit="2")
    assert ids_of(first) == expected[:2]
    last = first["items"][-1]
    assert first["next_cursor"] == f"{last['created_at']}|{last['alert_id']}"

    second = listed(client, admin, limit="2", after=first["next_cursor"])
    assert ids_of(second) == expected[2:]
    assert second["next_cursor"] is None


def test_the_list_checks_its_parameters(client, engine, setup, admin):
    alert_id = insert_alert(engine, setup.world, database_now(engine) - timedelta(hours=1))
    stamp = "2026-11-27T08:00:00.000000Z"
    for after in (
        "x",
        "|",
        stamp,
        f"{stamp}|not-an-id",
        f"{stamp}|{alert_id}|x",
        f"not-a-time|{alert_id}",
        f"1999-12-31T23:59:59.000000Z|{alert_id}",
    ):
        invalid_parameter(get(client, admin, ALERTS, after=after), "after")
    for limit in ("0", "101", "x"):
        invalid_parameter(get(client, admin, ALERTS, limit=limit), "limit")
    unknown = get(client, admin, ALERTS, channel_id="x")
    assert error_of(unknown, 422)["code"] == "INVALID_REQUEST"
    assert client.get(ALERTS).status_code == 401


# --- 确认 ---


def test_acknowledging_writes_acked_at_and_one_log(client, engine, setup, admin):
    world = setup.world
    alert_id = insert_alert(engine, world, database_now(engine) - timedelta(hours=1))
    key = new_key()

    response = ack(client, admin, alert_id, key)
    data = data_of(response, 200)
    assert set(data) == ALERT_KEYS
    assert data["alert_id"] == alert_id
    assert data["acked_actor_ref"] == admin.account.account_id

    row = alert_row(engine, alert_id)
    assert row["acked_credential_id"] == admin.account.credential_id
    assert row["acked_at"] is not None
    assert data["acked_at"] == format_timestamp(row["acked_at"])

    [log] = ops_log_of(engine, world)
    assert log["action"] == "alert_acknowledged"
    assert (log["object_type"], log["object_id"]) == ("alert", alert_id)
    assert log["before"] is None
    assert log["after"] == {
        "alert_id": alert_id,
        "kind": "auth_failed",
        "acked_at": format_timestamp(row["acked_at"]),
    }
    assert log["credential_id"] == admin.account.credential_id
    assert (log["actor_ref"], log["actor_role"]) == (admin.account.account_id, "stock_admin")
    assert log["request_id"] == response.headers["X-Request-ID"]

    # 同一提交键同内容再交：原响应，不再写。
    again = ack(client, admin, alert_id, key)
    assert again.status_code == 200
    assert again.headers["Idempotency-Replayed"] == "true"
    assert again.json() == response.json()
    assert len(ops_log_of(engine, world)) == 1

    # 换一个提交键再确认：409，不再写。
    error = error_of(ack(client, admin, alert_id), 409)
    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"reason": "already_acked"}
    assert len(ops_log_of(engine, world)) == 1
    assert alert_row(engine, alert_id)["acked_at"] == row["acked_at"]

    # 列表里转到已确认，带上确认的管理员。
    assert ids_of(listed(client, admin)) == []
    [item] = listed(client, admin, acked="true")["items"]
    assert item == data


def test_a_foreign_or_missing_alert_is_not_found(client, engine, setup, admin):
    world, other = setup.world, setup.other
    foreign_id = insert_alert(engine, other, database_now(engine) - timedelta(hours=1))

    missing = ack(client, admin, new_id("alr"))
    assert error_of(missing, 404)["code"] == "NOT_FOUND"
    assert security_events(engine, missing) == []

    foreign = ack(client, admin, foreign_id)
    assert error_of(foreign, 404)["code"] == "NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "alert", "id": foreign_id}
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body

    invalid_parameter(ack(client, admin, "not-an-id"), "alert_id")

    assert alert_row(engine, foreign_id)["acked_at"] is None
    assert ops_log_of(engine, world) == [] and ops_log_of(engine, other) == []
    assert idempotency_records(engine, world) == []


def test_no_session_and_bad_csrf_are_refused(client, engine, setup, admin):
    world = setup.world
    alert_id = insert_alert(engine, world, database_now(engine) - timedelta(hours=1))

    no_cookie = {"Idempotency-Key": new_key()}
    no_session = client.post(ack_path(alert_id), json={}, headers=no_cookie)
    assert no_session.status_code == 401
    bad_csrf = client.post(
        ack_path(alert_id),
        json={},
        headers=with_cookie(admin.token, **{"X-CSRF-Token": "x", "Idempotency-Key": new_key()}),
    )
    assert bad_csrf.status_code == 403
    body = {"decision": "stop_selling", "reason": "core down"}
    no_session_decision = client.post(DECISIONS, json=body, headers=no_cookie)
    assert no_session_decision.status_code == 401
    assert alert_row(engine, alert_id)["acked_at"] is None
    assert ops_log_of(engine, world) == []


def test_the_ack_body_must_be_empty(client, engine, setup, admin):
    world = setup.world
    alert_id = insert_alert(engine, world, database_now(engine) - timedelta(hours=1))
    response = client.post(ack_path(alert_id), json={"x": 1}, headers=admin.headers(new_key()))
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"
    assert alert_row(engine, alert_id)["acked_at"] is None


# --- 继续销售或停售的决定 ---


def test_a_decision_writes_one_log_and_changes_nothing_else(client, engine, setup, admin):
    world = setup.world
    set_allocation(engine, world, add_sku(engine, world.tenant_id), quota=3, stock_balance=5)
    insert_alert(engine, world, database_now(engine) - timedelta(hours=1))
    before = tenant_state(engine, world)
    key = new_key()

    body = {"decision": "continue_selling", "reason": "  core is back soon  "}
    response = decide(client, admin, body, key)
    data = data_of(response, 201)
    assert set(data) == DECISION_KEYS
    assert (data["decision"], data["channel_id"]) == ("continue_selling", None)
    assert data["reason"] == "core is back soon"
    assert data["actor_ref"] == admin.account.account_id

    [log] = ops_log_of(engine, world)
    assert log["id"] == data["id"]
    assert log["action"] == "incident_decision"
    assert (log["object_type"], log["object_id"]) == (None, None)
    assert log["before"] is None
    assert log["after"] == {"decision": "continue_selling", "channel_id": None}
    assert log["reason"] == "core is back soon"
    assert log["credential_id"] == admin.account.credential_id
    assert (log["actor_ref"], log["actor_role"]) == (admin.account.account_id, "stock_admin")
    assert log["request_id"] == response.headers["X-Request-ID"]
    assert format_timestamp(log["created_at"]) == data["created_at"]

    again = decide(client, admin, body, key)
    assert again.status_code == 201
    assert again.headers["Idempotency-Replayed"] == "true"
    assert again.json() == response.json()

    stop = {"decision": "stop_selling", "channel_id": world.channel_id, "reason": "stop"}
    stopped = data_of(decide(client, admin, stop), 201)
    assert (stopped["decision"], stopped["channel_id"]) == ("stop_selling", world.channel_id)
    logs = ops_log_of(engine, world)
    assert len(logs) == 2
    assert (logs[1]["object_type"], logs[1]["object_id"]) == ("channel", world.channel_id)
    assert logs[1]["after"] == {"decision": "stop_selling", "channel_id": world.channel_id}

    assert tenant_state(engine, world) == before


def test_a_decision_channel_must_be_a_tenant_platform_channel(client, engine, setup, admin):
    world, other = setup.world, setup.other

    def body(channel_id: str) -> dict:
        return {"decision": "stop_selling", "channel_id": channel_id, "reason": "stop"}

    missing = decide(client, admin, body(new_id("chan")))
    assert error_of(missing, 404)["code"] == "NOT_FOUND"
    assert security_events(engine, missing) == []

    foreign = decide(client, admin, body(other.channel_id))
    assert error_of(foreign, 404)["code"] == "NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["details"] == {"object_type": "channel", "id": other.channel_id}

    backoffice = decide(client, admin, body(world.backoffice_channel_id))
    error = error_of(backoffice, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"channel_id": world.backoffice_channel_id}

    assert ops_log_of(engine, world) == [] and ops_log_of(engine, other) == []
    assert idempotency_records(engine, world) == []

    # inactive 的 platform 入口也可以，只是一条记录。
    inactive_id = add_platform_channel(engine, world, status="inactive")
    data = data_of(decide(client, admin, body(inactive_id)), 201)
    assert data["channel_id"] == inactive_id


@pytest.mark.parametrize(
    "body",
    [
        {"decision": "pause", "reason": "x"},
        {"decision": None, "reason": "x"},
        {"decision": "", "reason": "x"},
        {"reason": "x"},
        {"decision": "stop_selling"},
        {"decision": "stop_selling", "reason": "   "},
        {"decision": "stop_selling", "reason": "x" * 501},
        {"decision": "stop_selling", "reason": "x", "channel_id": None},
        {"decision": "stop_selling", "reason": "x", "channel_id": "not-an-id"},
        {"decision": "stop_selling", "reason": "x", "extra": 1},
    ],
)
def test_malformed_decisions_are_422(client, engine, setup, admin, body):
    response = decide(client, admin, body)
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"
    assert ops_log_of(engine, setup.world) == []
    assert idempotency_records(engine, setup.world) == []


# --- 后台开关 ---


def test_the_paths_do_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        headers = {"Idempotency-Key": new_key()}
        responses = [
            client.get(ALERTS),
            client.post(ack_path(new_id("alr")), json={}, headers=headers),
            client.post(DECISIONS, json={}, headers=headers),
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
