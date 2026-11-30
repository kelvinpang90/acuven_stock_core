"""后台的记人工核对与人工核对列表（契约 §8.6 第 2 条的运营操作、§3.2 的 manual_checks、
platform_ops_log 与人工核对逾期规则，Q-99，0.22）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_session_api），
真实登录取得会话 cookie 与 CSRF 令牌。数据用 platform_fixtures 建：本租户（连接为人工模式）与
别的租户各一个 create_world，管理员账号建在本租户里；测试结束时在 finally 里 purge_tenant
删掉两个租户的全部行。时间都按数据库当前时间取：checked_until 不晚于它、逾期也按它算。
"""

from collections.abc import Iterator
from datetime import datetime, timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, insert, text, update

from app.api import admin_platform_ops
from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.models.inventory import SalesChannel
from app.models.platform_ops import ManualCheck, PlatformConnection, PlatformOpsLog
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_platform_channel,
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
    security_events,
)
from tests.integration.test_admin_session_api import (
    BASE_URL,
    logged_in,
    login,
    production_app,
)
from tests.integration.test_api_auth import error_of

MANUAL_CHECKS = "/api/v1/admin/manual-checks"
CHECK_KEYS = {
    "manual_check_id",
    "channel_id",
    "checked_from",
    "checked_until",
    "found_discrepancy",
    "note",
    "actor_ref",
    "actor_role",
    "created_at",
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
        world = create_world(engine, mode="manual")
        tenant_ids.append(world.tenant_id)
        other = create_world(engine, mode="manual")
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
    return f"backoffice:manual-check:{uuid4().hex}"


def database_now(engine: Engine) -> datetime:
    with engine.connect() as db:
        return db.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()


def at_plus_eight(value: datetime) -> str:
    """同一时刻写成 +08:00 的 RFC 3339：接口要换算成 UTC。"""
    return (value + timedelta(hours=8)).isoformat(timespec="microseconds") + "+08:00"


def body_of(channel_id: str, checked_from: datetime, checked_until: datetime, **extra) -> dict:
    body = {
        "channel_id": channel_id,
        "checked_from": format_timestamp(checked_from),
        "checked_until": format_timestamp(checked_until),
        "found_discrepancy": False,
    }
    return body | extra


def post(client: TestClient, admin: SignedIn, body: object, key: str | None = None):
    return client.post(MANUAL_CHECKS, json=body, headers=admin.headers(key or new_key()))


def insert_check(
    engine: Engine, world: PlatformWorld, checked_until: datetime, channel_id: str | None = None
) -> str:
    """直接插入一次人工核对（system 主体，checked_from 为一小时之前）；返回 manual_check_id。"""
    manual_check_id = new_id("mck")
    with engine.begin() as db:
        db.execute(
            insert(ManualCheck).values(
                manual_check_id=manual_check_id,
                tenant_id=world.tenant_id,
                channel_id=channel_id or world.channel_id,
                checked_from=checked_until - timedelta(hours=1),
                checked_until=checked_until,
                found_discrepancy=False,
                note=None,
                credential_id=world.system_credential_id,
                actor_ref=None,
                actor_role=None,
                request_id=new_id("req"),
            )
        )
    return manual_check_id


def set_mode_changed_at(engine: Engine, world: PlatformWorld, value: datetime) -> None:
    with engine.begin() as db:
        db.execute(
            update(PlatformConnection)
            .where(
                PlatformConnection.tenant_id == world.tenant_id,
                PlatformConnection.channel_id == world.channel_id,
            )
            .values(mode_changed_at=value)
        )


def checks_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, ManualCheck, ManualCheck.tenant_id == world.tenant_id)


def ops_log_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def listed(client: TestClient, admin: SignedIn, channel_id: str, **params) -> dict:
    return data_of(get(client, admin, MANUAL_CHECKS, channel_id=channel_id, **params))


def overdue(client: TestClient, admin: SignedIn, channel_id: str) -> bool:
    return listed(client, admin, channel_id)["overdue"]


def invalid_field(response, field: str) -> None:
    error = error_of(response, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"field": field}


# --- 记人工核对 ---


def test_recording_a_check_writes_the_row_and_the_ops_log(client, engine, setup, admin):
    world = setup.world
    now = database_now(engine)
    checked_from, checked_until = now - timedelta(hours=3), now - timedelta(hours=1)
    body = {
        "channel_id": world.channel_id,
        "checked_from": at_plus_eight(checked_from),
        "checked_until": at_plus_eight(checked_until),
        "found_discrepancy": True,
        "note": "  two orders differ  ",
    }
    key = new_key()

    response = post(client, admin, body, key)
    data = data_of(response, 201)
    assert "Idempotency-Replayed" not in response.headers
    assert set(data) == CHECK_KEYS
    assert data["manual_check_id"].startswith("mck_")
    assert data["channel_id"] == world.channel_id
    # 带时区的时间换算成 UTC 微秒，表示写成 Z 结尾。
    assert data["checked_from"] == format_timestamp(checked_from)
    assert data["checked_until"] == format_timestamp(checked_until)
    assert data["found_discrepancy"] is True
    assert data["note"] == "two orders differ"
    assert (data["actor_ref"], data["actor_role"]) == (admin.account.account_id, "stock_admin")

    [check] = checks_of(engine, world)
    assert check["manual_check_id"] == data["manual_check_id"]
    assert (check["checked_from"], check["checked_until"]) == (checked_from, checked_until)
    assert bool(check["found_discrepancy"]) is True
    assert check["note"] == "two orders differ"
    assert check["credential_id"] == admin.account.credential_id
    assert (check["actor_ref"], check["actor_role"]) == (admin.account.account_id, "stock_admin")
    assert check["request_id"] == response.headers["X-Request-ID"]
    assert format_timestamp(check["created_at"]) == data["created_at"]

    [log] = ops_log_of(engine, world)
    assert log["action"] == "manual_check_recorded"
    assert (log["object_type"], log["object_id"]) == ("channel", world.channel_id)
    assert log["before"] is None
    assert log["after"] == {
        "channel_id": world.channel_id,
        "checked_from": format_timestamp(checked_from),
        "checked_until": format_timestamp(checked_until),
        "found_discrepancy": True,
    }
    assert log["reason"] is None
    assert log["credential_id"] == admin.account.credential_id
    assert (log["actor_ref"], log["actor_role"]) == (admin.account.account_id, "stock_admin")
    assert log["request_id"] == response.headers["X-Request-ID"]
    assert len(idempotency_records(engine, world)) == 1

    # 同一提交键同内容再交：原响应，不再写。
    again = post(client, admin, body, key)
    assert again.status_code == 201
    assert again.headers["Idempotency-Replayed"] == "true"
    assert again.json() == response.json()
    assert len(checks_of(engine, world)) == 1
    assert len(ops_log_of(engine, world)) == 1


def test_note_may_be_left_out(client, engine, setup, admin):
    world = setup.world
    now = database_now(engine)
    body = body_of(world.channel_id, now - timedelta(hours=2), now - timedelta(minutes=1))
    data = data_of(post(client, admin, body), 201)
    assert (data["note"], data["found_discrepancy"]) == (None, False)
    [check] = checks_of(engine, world)
    assert check["note"] is None


def test_prechecks_refuse_and_write_nothing(client, engine, setup, admin):
    world, other = setup.world, setup.other
    now = database_now(engine)
    earlier, later = now - timedelta(hours=2), now - timedelta(hours=1)

    missing = post(client, admin, body_of(new_id("chan"), earlier, later))
    assert error_of(missing, 404)["code"] == "NOT_FOUND"
    assert security_events(engine, missing) == []

    foreign = post(client, admin, body_of(other.channel_id, earlier, later))
    assert error_of(foreign, 404)["code"] == "NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "channel", "id": other.channel_id}
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body

    backoffice = post(client, admin, body_of(world.backoffice_channel_id, earlier, later))
    error = error_of(backoffice, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"channel_id": world.backoffice_channel_id}

    inactive_id = add_platform_channel(engine, world, status="inactive")
    inactive = post(client, admin, body_of(inactive_id, earlier, later))
    assert error_of(inactive, 422)["details"] == {"channel_id": inactive_id}

    invalid_field(post(client, admin, body_of(world.channel_id, later, earlier)), "checked_from")
    invalid_field(post(client, admin, body_of(world.channel_id, later, later)), "checked_from")
    too_early = datetime(1999, 12, 31, 23, 0)
    early = body_of(world.channel_id, too_early, datetime(2000, 1, 1, 1, 0))
    invalid_field(post(client, admin, early), "checked_from")
    future = body_of(world.channel_id, earlier, now + timedelta(hours=1))
    invalid_field(post(client, admin, future), "checked_until")

    assert checks_of(engine, world) == [] and checks_of(engine, other) == []
    assert ops_log_of(engine, world) == [] and ops_log_of(engine, other) == []
    assert idempotency_records(engine, world) == []


def test_the_body_is_strict(client, engine, setup, admin):
    world = setup.world
    now = database_now(engine)
    good = body_of(world.channel_id, now - timedelta(hours=2), now - timedelta(hours=1))
    bad_bodies = [
        good | {"extra": 1},
        good | {"note": None},
        good | {"note": "   "},
        good | {"note": "x" * 501},
        good | {"note": "a\u0007b"},
        good | {"found_discrepancy": None},
        good | {"found_discrepancy": "true"},
        good | {"checked_until": "2026-11-27T08:00:00"},
        good | {"checked_from": None},
        good | {"channel_id": "not-an-id"},
        {key: value for key, value in good.items() if key != "found_discrepancy"},
    ]
    for body in bad_bodies:
        response = post(client, admin, body)
        assert error_of(response, 422)["code"] == "INVALID_REQUEST", body
    assert checks_of(engine, world) == []
    assert idempotency_records(engine, world) == []


def test_a_channel_deactivated_after_the_precheck_is_a_state_conflict(
    client, engine, setup, admin, monkeypatch
):
    """命令体在事务里 FOR SHARE 重读入口：预检之后被停用的入口 409，什么也不记。"""
    world = setup.world
    now = database_now(engine)
    prechecked = admin_platform_ops._prechecked

    def deactivate_after_precheck(*args, **kwargs):
        result = prechecked(*args, **kwargs)
        with engine.begin() as db:
            db.execute(
                update(SalesChannel)
                .where(SalesChannel.channel_id == world.channel_id)
                .values(status="inactive")
            )
        return result

    monkeypatch.setattr(admin_platform_ops, "_prechecked", deactivate_after_precheck)
    body = body_of(world.channel_id, now - timedelta(hours=2), now - timedelta(hours=1))
    error = error_of(post(client, admin, body), 409)
    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"reason": "channel_not_active"}
    assert checks_of(engine, world) == []
    assert ops_log_of(engine, world) == []


# --- 列表 ---


def test_the_list_is_ordered_and_paged(client, engine, setup, admin):
    world = setup.world
    now = database_now(engine)
    tied = now - timedelta(hours=2)
    ids = {
        insert_check(engine, world, now - timedelta(hours=3)): now - timedelta(hours=3),
        insert_check(engine, world, tied): tied,
        insert_check(engine, world, tied): tied,
    }
    other_channel = add_platform_channel(engine, world)
    insert_check(engine, world, now - timedelta(hours=1), channel_id=other_channel)
    expected = sorted(ids, key=lambda check_id: (ids[check_id], check_id), reverse=True)

    first = listed(client, admin, world.channel_id, limit="2")
    assert [item["manual_check_id"] for item in first["items"]] == expected[:2]
    assert all(set(item) == CHECK_KEYS for item in first["items"])
    last = first["items"][-1]
    assert first["next_cursor"] == f"{last['checked_until']}|{last['manual_check_id']}"

    second = listed(client, admin, world.channel_id, limit="2", after=first["next_cursor"])
    assert [item["manual_check_id"] for item in second["items"]] == expected[2:]
    assert second["next_cursor"] is None

    whole = listed(client, admin, world.channel_id)
    assert [item["manual_check_id"] for item in whole["items"]] == expected
    assert whole["next_cursor"] is None


def test_the_list_checks_its_parameters_and_channel(client, engine, setup, admin):
    world, other = setup.world, setup.other
    check_id = insert_check(engine, world, database_now(engine) - timedelta(hours=1))
    stamp = "2026-11-27T08:00:00.000000Z"

    invalid_parameter(get(client, admin, MANUAL_CHECKS), "channel_id")
    invalid_parameter(get(client, admin, MANUAL_CHECKS, channel_id="not-an-id"), "channel_id")
    for after in (
        "x",
        "|",
        stamp,
        f"{stamp}|not-an-id",
        f"{stamp}|{check_id}|x",
        f"not-a-time|{check_id}",
        f"1999-12-31T23:59:59.000000Z|{check_id}",
    ):
        response = get(client, admin, MANUAL_CHECKS, channel_id=world.channel_id, after=after)
        invalid_parameter(response, "after")
    for limit in ("0", "101", "x"):
        response = get(client, admin, MANUAL_CHECKS, channel_id=world.channel_id, limit=limit)
        invalid_parameter(response, "limit")
    unknown = get(client, admin, MANUAL_CHECKS, channel_id=world.channel_id, pool_id="x")
    assert error_of(unknown, 422)["code"] == "INVALID_REQUEST"

    missing = get(client, admin, MANUAL_CHECKS, channel_id=new_id("chan"))
    assert error_of(missing, 404)["code"] == "NOT_FOUND"
    foreign = get(client, admin, MANUAL_CHECKS, channel_id=other.channel_id)
    assert error_of(foreign, 404)["code"] == "NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["details"] == {"object_type": "channel", "id": other.channel_id}
    backoffice = get(client, admin, MANUAL_CHECKS, channel_id=world.backoffice_channel_id)
    assert error_of(backoffice, 422)["code"] == "INVALID_REQUEST"

    # 停用了的 platform 入口也可以列。
    inactive_id = add_platform_channel(engine, world, status="inactive")
    inactive_check = insert_check(
        engine, world, database_now(engine) - timedelta(hours=1), channel_id=inactive_id
    )
    items = listed(client, admin, inactive_id)["items"]
    assert [item["manual_check_id"] for item in items] == [inactive_check]


# --- 逾期 ---


def test_overdue_follows_the_latest_check(client, engine, setup, admin):
    world = setup.world
    now = database_now(engine)
    set_mode_changed_at(engine, world, now - timedelta(hours=20))
    insert_check(engine, world, now - timedelta(hours=13))
    assert overdue(client, admin, world.channel_id) is True

    later = database_now(engine)
    body = body_of(world.channel_id, later - timedelta(hours=1), later - timedelta(minutes=1))
    data_of(post(client, admin, body), 201)
    assert overdue(client, admin, world.channel_id) is False


def test_overdue_counts_from_the_switch_to_manual(client, engine, setup, admin):
    world = setup.world
    now = database_now(engine)
    # 切到人工之前的核对不算数：从 mode_changed_at 算起。
    insert_check(engine, world, now - timedelta(hours=14))
    set_mode_changed_at(engine, world, now - timedelta(hours=13))
    assert overdue(client, admin, world.channel_id) is True

    set_mode_changed_at(engine, world, now - timedelta(hours=1))
    assert overdue(client, admin, world.channel_id) is False


def test_an_auto_channel_is_never_overdue(client, engine, setup, admin):
    world = setup.world
    auto_channel = add_platform_channel(engine, world, mode="auto")
    with engine.begin() as db:
        db.execute(
            update(PlatformConnection)
            .where(
                PlatformConnection.tenant_id == world.tenant_id,
                PlatformConnection.channel_id == auto_channel,
            )
            .values(mode_changed_at=database_now(engine) - timedelta(days=3))
        )
    data = listed(client, admin, auto_channel)
    assert (data["items"], data["overdue"]) == ([], False)


# --- 后台开关 ---


def test_the_paths_do_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        headers = {"Idempotency-Key": new_key()}
        responses = [
            client.post(MANUAL_CHECKS, json={}, headers=headers),
            client.get(MANUAL_CHECKS, params={"channel_id": new_id("chan")}),
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
