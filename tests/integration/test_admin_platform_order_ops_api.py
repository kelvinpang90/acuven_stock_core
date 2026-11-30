"""后台的待处理重试、映射补上后继续处理与关闭待处理单（契约 §8.6 第 2 条、§5.10“后台的人工操作”，
0.22）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_session_api），
真实登录取得会话 cookie 与 CSRF 令牌。数据用 platform_fixtures 建：本租户（连接为人工模式）与
别的租户各一个 create_world，管理员账号建在本租户里；测试结束时在 finally 里 purge_tenant
删掉两个租户的全部行。各操作的情形表由 test_platform_events_manual_ops 覆盖，这里经接口各挑一条。
"""

from collections.abc import Iterator
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, update

from app.domain.ids import new_id
from app.models.inventory import LedgerEntry, StockBalance
from app.models.platform_ops import PlatformOpsLog
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_listing,
    add_sku,
    create_world,
    purge_tenant,
    set_allocation,
)
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_platform_orders_api import (
    T2,
    Setup,
    SignedIn,
    _rows,
    created,
    data_of,
    inbox,
    insert_order,
    new_item,
    new_key,
    new_order_id,
    register,
    security_events,
    stored_order,
)
from tests.integration.test_admin_session_api import (
    BASE_URL,
    logged_in,
    login,
    production_app,
    with_cookie,
)
from tests.integration.test_api_auth import error_of

PLATFORM_ORDERS = "/api/v1/admin/platform-orders"
OPERATIONS = ("retry", "resume", "close")


def operation_path(platform_order_row_id: str, operation: str) -> str:
    return f"{PLATFORM_ORDERS}/{platform_order_row_id}/{operation}"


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


# --- 造数据 ---


def map_item(engine: Engine, world: PlatformWorld, item_id: str, stock_balance: int) -> str:
    """给平台商品 ID 挂上新 SKU 与有配额的配额行；返回 sku_id。"""
    sku_id = add_sku(engine, world.tenant_id)
    add_listing(engine, world, sku_id, item_id)
    set_allocation(engine, world, sku_id, quota=10, stock_balance=stock_balance)
    return sku_id


def set_stock(engine: Engine, world: PlatformWorld, sku_id: str, stock_balance: int) -> None:
    """直接改余额行的 stock_balance（补货，不写流水）。"""
    with engine.begin() as db:
        db.execute(
            update(StockBalance)
            .where(StockBalance.tenant_id == world.tenant_id, StockBalance.sku_id == sku_id)
            .values(stock_balance=stock_balance)
        )


def short_order(client, engine: Engine, world: PlatformWorld, admin) -> tuple[str, str]:
    """经接口登记、待发货因库存不足进 held 的订单（2 件，可用 1 件）；
    返回 (platform_order_row_id, sku_id)。
    """
    item_id = new_item()
    sku_id = map_item(engine, world, item_id, stock_balance=1)
    order_id = new_order_id()
    placed = register(client, admin, world.channel_id, order_id, "created", created(item_id))
    payload = {"platform_time": T2}
    ready = register(client, admin, world.channel_id, order_id, "ready_to_ship", payload)
    assert (ready["result"], ready["result_code"]) == ("held", "INSUFFICIENT_STOCK")
    return placed["platform_order"]["platform_order_row_id"], sku_id


def unmapped_order(
    client, world: PlatformWorld, admin, item_id: str, *, ready: bool = False
) -> str:
    """经接口登记、找不到平台商品而 held 的订单；ready 为真时再登记待发货。"""
    order_id = new_order_id()
    placed = register(client, admin, world.channel_id, order_id, "created", created(item_id))
    assert (placed["result"], placed["result_code"]) == ("held", "unmapped")
    if ready:
        payload = {"platform_time": T2}
        again = register(client, admin, world.channel_id, order_id, "ready_to_ship", payload)
        assert (again["result"], again["result_code"]) == ("held", "unmapped")
    return placed["platform_order"]["platform_order_row_id"]


def unpaid_order(client, engine: Engine, world: PlatformWorld, admin) -> str:
    item_id = new_item()
    map_item(engine, world, item_id, stock_balance=20)
    placed = register(client, admin, world.channel_id, new_order_id(), "created", created(item_id))
    assert placed["platform_order"]["stage"] == "unpaid"
    return placed["platform_order"]["platform_order_row_id"]


# --- 请求与观察 ---


def operate(client, admin: SignedIn, row_id: str, operation: str, key: str | None = None):
    return client.post(operation_path(row_id, operation), headers=admin.headers(key or new_key()))


def ledger_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, LedgerEntry, LedgerEntry.tenant_id == world.tenant_id)


def ops_log_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def assert_admin_actor(rows: list[dict], admin: SignedIn) -> None:
    assert rows
    for row in rows:
        assert row["credential_id"] == admin.account.credential_id
        assert row["actor_ref"] == admin.account.account_id
        assert row["actor_role"] == "stock_admin"


def manual_event(engine: Engine, world: PlatformWorld, event_row_id: str) -> dict:
    [row] = [row for row in inbox(engine, world) if row["event_row_id"] == event_row_id]
    return row


def state_conflict(response) -> dict:
    error = error_of(response, 409)
    assert error["code"] == "STATE_CONFLICT"
    return error["details"]


# --- 各操作 ---


def test_retry_after_restocking_commits_the_order(client, engine, setup, admin):
    world = setup.world
    row_id, sku_id = short_order(client, engine, world, admin)
    set_stock(engine, world, sku_id, 20)

    response = operate(client, admin, row_id, "retry")
    data = data_of(response)
    assert "Idempotency-Replayed" not in response.headers
    assert set(data) == {"event_row_id", "result", "result_code", "platform_order"}
    assert (data["result"], data["result_code"]) == ("applied", None)
    order = data["platform_order"]
    assert (order["stage"], order["attention"]) == ("committed", None)
    assert order == stored_order(engine, row_id)

    event = manual_event(engine, world, data["event_row_id"])
    assert (event["source"], event["action"], event["payload"]) == ("manual", "ready_to_ship", {})
    assert event["credential_id"] == admin.account.credential_id
    entries = ledger_of(engine, world)
    assert sorted(entry["entry_type"] for entry in entries) == ["RESERVE", "SALE_COMMIT"]
    assert_admin_actor(entries, admin)


def test_resume_after_mapping_goes_on_to_committed(client, engine, setup, admin):
    world = setup.world
    item_id = new_item()
    row_id = unmapped_order(client, world, admin, item_id, ready=True)
    sku_id = map_item(engine, world, item_id, stock_balance=20)

    data = data_of(operate(client, admin, row_id, "resume"))
    assert (data["result"], data["result_code"]) == ("applied", None)
    order = data["platform_order"]
    assert (order["stage"], order["attention"]) == ("committed", None)
    assert order == stored_order(engine, row_id)
    [line] = order["lines"]
    assert line["sku_id"] == sku_id

    event = manual_event(engine, world, data["event_row_id"])
    assert (event["source"], event["action"]) == ("manual", "created")
    entries = ledger_of(engine, world)
    assert sorted(entry["entry_type"] for entry in entries) == ["RESERVE", "SALE_COMMIT"]
    assert_admin_actor(entries, admin)


def test_close_cancels_the_held_order(client, engine, setup, admin):
    world = setup.world
    row_id, _ = short_order(client, engine, world, admin)

    data = data_of(operate(client, admin, row_id, "close"))
    assert (data["result"], data["result_code"]) == ("applied", None)
    order = data["platform_order"]
    assert order["stage"] == "cancelled"
    assert order == stored_order(engine, row_id)

    event = manual_event(engine, world, data["event_row_id"])
    assert (event["source"], event["action"], event["payload"]) == ("manual", "cancelled", {})
    logs = ops_log_of(engine, world)
    [log] = logs
    assert log["action"] == "held_order_closed"
    assert (log["object_type"], log["object_id"]) == ("platform_order", row_id)
    assert_admin_actor(logs, admin)


# --- 同一提交键 ---


def test_the_same_key_replays_and_another_order_conflicts(client, engine, setup, admin):
    world = setup.world
    row_id, sku_id = short_order(client, engine, world, admin)
    other_row_id, _ = short_order(client, engine, world, admin)
    set_stock(engine, world, sku_id, 20)
    key = new_key()

    data = data_of(operate(client, admin, row_id, "retry", key))
    stored, entries = inbox(engine, world), ledger_of(engine, world)

    again = operate(client, admin, row_id, "retry", key)
    assert data_of(again) == data
    assert again.headers["Idempotency-Replayed"] == "true"
    assert inbox(engine, world) == stored
    assert ledger_of(engine, world) == entries

    conflict = operate(client, admin, other_row_id, "retry", key)
    error = error_of(conflict, 409)
    assert error["code"] == "IDEMPOTENCY_CONFLICT"
    assert inbox(engine, world) == stored
    [event] = security_events(engine, conflict)
    assert event["event_type"] == "idempotency_conflict"
    assert event["details"] == {"operation": "retry"}
    assert event["actor_ref"] == admin.account.account_id
    assert event["credential_id"] == admin.account.credential_id
    assert stored_order(engine, other_row_id)["stage"] == "held"


# --- 检查顺序 ---


def test_refusals_write_nothing(client, engine, setup, admin):
    world, other = setup.world, setup.other
    row_id, _ = short_order(client, engine, world, admin)
    stored = inbox(engine, world)
    for operation in OPERATIONS:
        path = operation_path(row_id, operation)
        no_session = client.post(path, headers={"Idempotency-Key": new_key()})
        assert no_session.status_code == 401
        bad_csrf = client.post(
            path,
            headers=with_cookie(admin.token, **{"X-CSRF-Token": "x", "Idempotency-Key": new_key()}),
        )
        assert bad_csrf.status_code == 403
        no_key = client.post(path, headers=with_cookie(admin.token, **{"X-CSRF-Token": admin.csrf}))
        assert error_of(no_key, 400)["code"] == "INVALID_REQUEST"
        with_body = client.post(path, json={"x": 1}, headers=admin.headers(new_key()))
        assert error_of(with_body, 422)["code"] == "INVALID_REQUEST"
        malformed = operate(client, admin, "pfo-1", operation)
        error = error_of(malformed, 422)
        assert error["code"] == "INVALID_REQUEST"
        assert error["details"] == {"parameter": "platform_order_row_id"}
    assert inbox(engine, world) == stored
    assert stored_order(engine, row_id)["stage"] == "held"

    foreign_id = insert_order(engine, other)
    for operation in OPERATIONS:
        foreign = operate(client, admin, foreign_id, operation)
        assert error_of(foreign, 404)["code"] == "PLATFORM_ORDER_NOT_FOUND"
        [event] = security_events(engine, foreign)
        assert event["event_type"] == "cross_tenant"
        assert event["actor_ref"] == admin.account.account_id
        assert event["details"] == {"object_type": "platform_order", "id": foreign_id}

        missing = operate(client, admin, new_id("pfo"), operation)
        assert security_events(engine, missing) == []
        foreign_body, missing_body = foreign.json(), missing.json()
        del foreign_body["request_id"], missing_body["request_id"]
        assert foreign_body == missing_body
    assert inbox(engine, world) == stored
    assert inbox(engine, other) == []


def test_state_conflicts_have_the_executor_details(client, engine, setup, admin):
    world = setup.world
    unmapped = unmapped_order(client, world, admin, new_item(), ready=True)
    unpaid = unpaid_order(client, engine, world, admin)
    stored = inbox(engine, world)

    details = state_conflict(operate(client, admin, unmapped, "retry"))
    assert details == {"reason": "not_retryable", "stage": "held", "attention": "unmapped"}
    details = state_conflict(operate(client, admin, unmapped, "resume"))
    assert details == {"reason": "still_unmapped", "platform_line_ids": ["L-1"]}
    details = state_conflict(operate(client, admin, unpaid, "close"))
    assert details == {"reason": "not_held", "stage": "unpaid", "attention": None}
    assert inbox(engine, world) == stored


# --- 后台开关 ---


def test_the_paths_do_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        row_id = new_id("pfo")
        headers = {"Idempotency-Key": f"backoffice:platform-order:{uuid4().hex}"}
        responses = [
            client.post(operation_path(row_id, operation), headers=headers)
            for operation in OPERATIONS
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
