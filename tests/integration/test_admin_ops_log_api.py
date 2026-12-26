"""后台的运营日志列表（ADMIN_FRONTEND 第 9 节 G9、契约 3.2 的 platform_ops_log，
CORE-TASK-163）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_manual_checks_api），
真实登录取得会话 cookie。数据用 platform_fixtures 建：本租户与别的租户各一个 create_world，
管理员账号建在本租户里；测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
日志行有一条经记人工核对接口写出，其余直接插入（作业写的用租户的 system 主体）。
"""

from collections.abc import Iterator
from datetime import datetime, timedelta
from typing import Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, insert, text

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.models.platform_ops import OPS_ACTIONS, PlatformOpsLog
from tests.integration.platform_fixtures import PlatformWorld, create_world, purge_tenant
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_platform_orders_api import (
    Setup,
    SignedIn,
    _rows,
    data_of,
    get,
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

OPS_LOG = "/api/v1/admin/platform-ops-log"
MANUAL_CHECKS = "/api/v1/admin/manual-checks"
LOG_KEYS = {
    "id",
    "action",
    "object_type",
    "object_id",
    "before",
    "after",
    "reason",
    "actor_ref",
    "actor_role",
    "request_id",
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


# --- 造数据与观察 ---


def database_now(engine: Engine) -> datetime:
    with engine.connect() as db:
        return db.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()


def insert_log(
    engine: Engine,
    world: PlatformWorld,
    action: str,
    *,
    object_type: str | None = None,
    object_id: str | None = None,
    before: dict[str, Any] | None = None,
    after: dict[str, Any] | None = None,
    reason: str | None = None,
    admin: SignedIn | None = None,
) -> int:
    """直接插入一条运营日志；admin 为 None 时照作业写（system 主体、三个主体列为空）。
    返回 id。
    """
    if admin is None:
        actor = {
            "credential_id": world.system_credential_id,
            "actor_ref": None,
            "actor_role": None,
            "request_id": None,
        }
    else:
        actor = {
            "credential_id": admin.account.credential_id,
            "actor_ref": admin.account.account_id,
            "actor_role": "stock_admin",
            "request_id": new_id("req"),
        }
    with engine.begin() as db:
        result = db.execute(
            insert(PlatformOpsLog).values(
                tenant_id=world.tenant_id,
                action=action,
                object_type=object_type,
                object_id=object_id,
                before=before,
                after=after,
                reason=reason,
                **actor,
            )
        )
        return result.inserted_primary_key[0]


def record_manual_check(client: TestClient, engine: Engine, world: PlatformWorld, admin: SignedIn):
    """经记人工核对接口写出一条 manual_check_recorded；返回响应。"""
    now = database_now(engine)
    body = {
        "channel_id": world.channel_id,
        "checked_from": format_timestamp(now - timedelta(hours=2)),
        "checked_until": format_timestamp(now - timedelta(hours=1)),
        "found_discrepancy": False,
    }
    headers = admin.headers(f"backoffice:manual-check:{uuid4().hex}")
    response = client.post(MANUAL_CHECKS, json=body, headers=headers)
    assert response.status_code == 201, response.text
    return response


def log_rows(engine: Engine, world: PlatformWorld) -> dict[int, dict]:
    rows = _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)
    return {row["id"]: row for row in rows}


def expected_item(row: dict) -> dict:
    """库里这一行应有的表示：去掉 tenant_id 与 credential_id，created_at 写成 RFC 3339。"""
    item = {key: value for key, value in row.items() if key in LOG_KEYS}
    item["created_at"] = format_timestamp(row["created_at"])
    return item


def listed(client: TestClient, admin: SignedIn, **params) -> dict:
    return data_of(get(client, admin, OPS_LOG, **params))


def ids_of(data: dict) -> list[int]:
    return [item["id"] for item in data["items"]]


# --- 列表 ---


def test_the_log_is_listed_newest_first_and_paged(client, engine, setup, admin):
    world, other = setup.world, setup.other
    job_id = insert_log(
        engine,
        world,
        "connection_status_changed",
        object_type="channel",
        object_id=world.channel_id,
        before={"status": "active"},
        after={"status": "auth_failed"},
    )
    pause_id = insert_log(
        engine,
        world,
        "write_pause_set",
        object_type="tenant",
        object_id=world.tenant_id,
        before={"paused": False},
        after={"paused": True},
        reason="platform outage",
        admin=admin,
    )
    empty_id = insert_log(engine, world, "alert_acknowledged", admin=admin)
    foreign_id = insert_log(engine, other, "write_pause_set", object_type="tenant")
    response = record_manual_check(client, engine, world, admin)
    rows = log_rows(engine, world)
    [check_id] = [
        row_id for row_id, row in rows.items() if row["action"] == "manual_check_recorded"
    ]
    expected = [check_id, empty_id, pause_id, job_id]
    assert sorted(rows, reverse=True) == expected

    whole = listed(client, admin)
    assert ids_of(whole) == expected
    assert foreign_id not in ids_of(whole)
    assert whole["next_cursor"] is None
    assert all(set(item) == LOG_KEYS for item in whole["items"])
    assert whole["items"] == [expected_item(rows[row_id]) for row_id in expected]

    check_item, empty_item, pause_item, job_item = whole["items"]
    assert check_item["action"] == "manual_check_recorded"
    assert (check_item["object_type"], check_item["object_id"]) == ("channel", world.channel_id)
    assert check_item["before"] is None
    assert check_item["after"]["channel_id"] == world.channel_id
    actor = (check_item["actor_ref"], check_item["actor_role"])
    assert actor == (admin.account.account_id, "stock_admin")
    assert check_item["request_id"] == response.headers["X-Request-ID"]
    assert check_item["created_at"].endswith("Z")
    # 前后值都为空的行输出 null。
    assert (empty_item["before"], empty_item["after"]) == (None, None)
    assert (empty_item["object_type"], empty_item["object_id"]) == (None, None)
    # 写入暂停的 object_id 是本租户自己的租户 ID，照样输出。
    assert (pause_item["object_type"], pause_item["object_id"]) == ("tenant", world.tenant_id)
    assert (pause_item["before"], pause_item["after"]) == ({"paused": False}, {"paused": True})
    assert pause_item["reason"] == "platform outage"
    # 作业写的行三个主体列为空，照常列出。
    assert job_item["action"] == "connection_status_changed"
    assert job_item["actor_ref"] is None and job_item["actor_role"] is None
    assert job_item["request_id"] is None
    assert job_item["after"] == {"status": "auth_failed"}

    first = listed(client, admin, limit="2")
    assert ids_of(first) == expected[:2]
    assert first["next_cursor"] == str(empty_id)
    second = listed(client, admin, limit="2", after=first["next_cursor"])
    assert ids_of(second) == expected[2:]
    # 恰好 limit 条：没有下一页。
    assert second["next_cursor"] is None

    exact = listed(client, admin, limit="4")
    assert ids_of(exact) == expected
    assert exact["next_cursor"] is None

    # 游标不必是列出过的 id：取严格小于它的。
    assert ids_of(listed(client, admin, after=str(pause_id))) == [job_id]
    assert ids_of(listed(client, admin, after=str(job_id))) == []


def test_the_action_filter_lists_only_that_action(client, engine, setup, admin):
    world, other = setup.world, setup.other
    first = insert_log(engine, world, "review_hold_set", object_type="sku", object_id="s1")
    insert_log(engine, world, "alert_acknowledged", admin=admin)
    second = insert_log(engine, world, "review_hold_set", object_type="sku", object_id="s2")
    insert_log(engine, other, "review_hold_set", object_type="sku", object_id="s3")

    data = listed(client, admin, action="review_hold_set")
    assert ids_of(data) == [second, first]
    assert {item["action"] for item in data["items"]} == {"review_hold_set"}
    assert data["next_cursor"] is None

    paged = listed(client, admin, action="review_hold_set", limit="1")
    assert (ids_of(paged), paged["next_cursor"]) == ([second], str(second))
    rest = listed(client, admin, action="review_hold_set", limit="1", after=paged["next_cursor"])
    assert (ids_of(rest), rest["next_cursor"]) == ([first], None)

    for action in OPS_ACTIONS:
        if action not in ("review_hold_set", "alert_acknowledged"):
            assert listed(client, admin, action=action)["items"] == []


def test_the_list_checks_its_parameters(client, engine, setup, admin):
    insert_log(engine, setup.world, "alert_acknowledged")
    for action in ("", "unknown", "REVIEW_HOLD_SET", " review_hold_set"):
        invalid_parameter(get(client, admin, OPS_LOG, action=action), "action")
    for after in ("", "x", "0", "01", "-1", "+1", " 1", "1.0", "9223372036854775808"):
        invalid_parameter(get(client, admin, OPS_LOG, after=after), "after")
    for limit in ("", "0", "101", "01", "x", "-1"):
        invalid_parameter(get(client, admin, OPS_LOG, limit=limit), "limit")

    unknown = get(client, admin, OPS_LOG, object_type="tenant")
    assert error_of(unknown, 422)["code"] == "INVALID_REQUEST"
    headers = with_cookie(admin.token)
    for name, value in (("action", "alert_acknowledged"), ("after", "5"), ("limit", "1")):
        twice = client.get(OPS_LOG, params=[(name, value), (name, value)], headers=headers)
        error = error_of(twice, 422)
        assert error["code"] == "INVALID_REQUEST"
        assert error["details"] == {"parameter": name}


def test_signing_in_is_required(client, setup):
    assert client.get(OPS_LOG).status_code == 401


# --- 后台开关 ---


def test_the_path_does_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        response = client.get(OPS_LOG)
    finally:
        app.state.engine.dispose()
    assert error_of(response, 404)["code"] == "NOT_FOUND"
