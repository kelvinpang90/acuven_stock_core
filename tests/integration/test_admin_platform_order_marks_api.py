"""后台的清除待处理标记与记已知差异（契约 0.23 §3.2、§5.10 第 6 步已确认之后被拒的后台处理、
§8.6 第 2 条，docs/PLATFORM_CHANNELS.md 第 6.2 节第 4 条，CORE-TASK-153）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_session_api），
真实登录取得会话 cookie 与 CSRF 令牌。数据用 platform_fixtures 建：本租户（连接为人工模式）与
别的租户各一个 create_world，管理员账号建在本租户里，订单经人工登记接口做出；测试结束时在
finally 里 purge_tenant 删掉两个租户的全部行。
"""

from collections.abc import Iterator
from dataclasses import dataclass

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from app.domain.ids import new_id
from app.models.inventory import IdempotencyRecord, LedgerEntry, StockBalance
from app.models.platform import ChannelAllocation, PlatformOrder, PlatformOrderLine
from app.models.platform_ops import PlatformOpsLog
from tests.integration.platform_fixtures import PlatformWorld, create_world, purge_tenant
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_platform_order_ops_api import short_order, unpaid_order
from tests.integration.test_admin_platform_orders_api import (
    T2,
    Setup,
    SignedIn,
    _rows,
    created,
    data_of,
    idempotency_records,
    inbox,
    insert_order,
    mapped_item,
    new_key,
    new_order_id,
    register,
    security_events,
    shipped,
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
CLEAR_ATTENTION = "clear-attention"
KNOWN_DISCREPANCIES = "known-discrepancies"
OVER = "QUANTITY_EXCEEDS_OUTSTANDING"
NOTE = "  counted on the shelf: 1 short  "


def mark_path(platform_order_row_id: str, operation: str) -> str:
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


def committed_order(client, engine: Engine, world: PlatformWorld, admin: SignedIn) -> str:
    """经人工登记做出、已确认的订单（L-1 两件）；返回 platform_order_row_id。"""
    item_id = mapped_item(engine, world)
    order_id = new_order_id()
    placed = register(client, admin, world.channel_id, order_id, "created", created(item_id))
    ready = register(
        client, admin, world.channel_id, order_id, "ready_to_ship", {"platform_time": T2}
    )
    assert ready["platform_order"]["stage"] == "committed"
    return placed["platform_order"]["platform_order_row_id"]


def rejected_order(client, engine: Engine, world: PlatformWorld, admin: SignedIn) -> str:
    """已确认、交运超出件数被拒而写了 attention 的订单；返回 platform_order_row_id。"""
    row_id = committed_order(client, engine, world, admin)
    order_id = stored_order(engine, row_id)["platform_order_id"]
    sent = register(client, admin, world.channel_id, order_id, "shipped", shipped("PKG-X", 5))
    assert (sent["result"], sent["result_code"]) == ("attention", OVER)
    order = sent["platform_order"]
    assert (order["stage"], order["attention"] is not None) == ("committed", True)
    return row_id


# --- 请求与观察 ---


@dataclass(frozen=True)
class Books:
    """一个租户的订单行、流水、配额与余额。"""

    lines: list[dict]
    ledger: list[dict]
    allocations: list[dict]
    balances: list[dict]


def books_of(engine: Engine, world: PlatformWorld) -> Books:
    tenant_id = world.tenant_id
    return Books(
        lines=_rows(engine, PlatformOrderLine, PlatformOrderLine.tenant_id == tenant_id),
        ledger=_rows(engine, LedgerEntry, LedgerEntry.tenant_id == tenant_id),
        allocations=_rows(engine, ChannelAllocation, ChannelAllocation.tenant_id == tenant_id),
        balances=_rows(engine, StockBalance, StockBalance.tenant_id == tenant_id),
    )


def orders_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOrder, PlatformOrder.tenant_id == world.tenant_id)


def order_row(engine: Engine, row_id: str) -> dict:
    [row] = _rows(engine, PlatformOrder, PlatformOrder.platform_order_row_id == row_id)
    return row


def ops_log_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def records_of(engine: Engine, world: PlatformWorld, operation: str) -> list[dict]:
    return _rows(
        engine,
        IdempotencyRecord,
        IdempotencyRecord.tenant_id == world.tenant_id,
        IdempotencyRecord.operation == operation,
    )


def clear(client, admin: SignedIn, row_id: str, body: object, key: str | None = None):
    path = mark_path(row_id, CLEAR_ATTENTION)
    return client.post(path, json=body, headers=admin.headers(key or new_key()))


def mark(client, admin: SignedIn, row_id: str, body: object, key: str | None = None):
    path = mark_path(row_id, KNOWN_DISCREPANCIES)
    return client.post(path, json=body, headers=admin.headers(key or new_key()))


def detail_of(client, admin: SignedIn, row_id: str) -> dict:
    return data_of(client.get(f"{PLATFORM_ORDERS}/{row_id}", headers=with_cookie(admin.token)))


def state_conflict(response) -> dict:
    error = error_of(response, 409)
    assert error["code"] == "STATE_CONFLICT"
    return error["details"]


def assert_admin_actor(row: dict, admin: SignedIn) -> None:
    assert row["credential_id"] == admin.account.credential_id
    assert row["actor_ref"] == admin.account.account_id
    assert row["actor_role"] == "stock_admin"


# --- 清除待处理标记 ---


def test_clearing_the_attention_of_a_committed_order(client, engine, setup, admin):
    world = setup.world
    row_id = rejected_order(client, engine, world, admin)
    before = order_row(engine, row_id)
    books, events = books_of(engine, world), inbox(engine, world)

    response = clear(client, admin, row_id, {"reason": "  checked in the seller centre  "})
    data = data_of(response)
    assert "Idempotency-Replayed" not in response.headers
    assert (data["attention"], data["attention_code"]) == (None, None)
    assert data["stage"] == "committed"
    assert data == stored_order(engine, row_id)
    assert data == detail_of(client, admin, row_id)

    after = order_row(engine, row_id)
    assert (after["attention"], after["attention_code"]) == (None, None)
    assert after["stage"] == before["stage"]
    assert books_of(engine, world) == books
    assert inbox(engine, world) == events

    [entry] = ops_log_of(engine, world)
    assert entry["action"] == "attention_cleared"
    assert (entry["object_type"], entry["object_id"]) == ("platform_order", row_id)
    assert entry["before"] == {
        "platform_order_row_id": row_id,
        "attention": before["attention"],
        "attention_code": before["attention_code"],
    }
    assert entry["after"] == {
        "platform_order_row_id": row_id,
        "attention": None,
        "attention_code": None,
    }
    assert entry["reason"] == "checked in the seller centre"
    assert entry["request_id"] == response.headers["X-Request-ID"]
    assert_admin_actor(entry, admin)

    # 用新提交键再清：已没有标记。
    again = clear(client, admin, row_id, {"reason": "again"})
    assert state_conflict(again) == {"reason": "no_attention"}
    assert order_row(engine, row_id) == after
    assert len(ops_log_of(engine, world)) == 1


def test_a_held_order_is_not_cleared(client, engine, setup, admin):
    world = setup.world
    row_id, _sku_id = short_order(client, engine, world, admin)
    before, books = order_row(engine, row_id), books_of(engine, world)

    response = clear(client, admin, row_id, {"reason": "checked"})
    assert state_conflict(response) == {"reason": "not_committed", "stage": "held"}
    assert order_row(engine, row_id) == before
    assert books_of(engine, world) == books
    assert ops_log_of(engine, world) == []


# --- 记已知差异 ---


def test_marking_a_known_discrepancy(client, engine, setup, admin):
    world = setup.world
    row_id = rejected_order(client, engine, world, admin)
    before = order_row(engine, row_id)
    books, events = books_of(engine, world), inbox(engine, world)

    response = mark(client, admin, row_id, {"platform_line_id": "L-1", "note": NOTE})
    data = data_of(response)
    [line] = data["lines"]
    assert line["known_discrepancy"] is True
    assert "known_discrepancy_note" not in line
    assert data == stored_order(engine, row_id)
    assert data == detail_of(client, admin, row_id)

    [stored_line] = _rows(
        engine,
        PlatformOrderLine,
        PlatformOrderLine.tenant_id == world.tenant_id,
        PlatformOrderLine.platform_order_row_id == row_id,
    )
    assert bool(stored_line["known_discrepancy"]) is True
    assert stored_line["known_discrepancy_note"] == NOTE.strip()
    # 只改这一行的两列；订单（含 attention）、流水、配额与余额都不变。
    [old_line] = books.lines
    assert stored_line | {"known_discrepancy": False, "known_discrepancy_note": None} == old_line
    assert order_row(engine, row_id) == before
    after = books_of(engine, world)
    assert (after.ledger, after.allocations, after.balances) == (
        books.ledger,
        books.allocations,
        books.balances,
    )
    assert inbox(engine, world) == events

    [entry] = ops_log_of(engine, world)
    assert entry["action"] == "known_discrepancy_marked"
    assert (entry["object_type"], entry["object_id"]) == ("platform_order", row_id)
    keys = {"platform_order_row_id": row_id, "platform_line_id": "L-1"}
    assert entry["before"] == keys | {"known_discrepancy": False}
    assert entry["after"] == keys | {"known_discrepancy": True}
    assert entry["reason"] == NOTE.strip()
    assert_admin_actor(entry, admin)

    # 同一行用新提交键再记：只记一次，说明不变。
    again = mark(client, admin, row_id, {"platform_line_id": "L-1", "note": "another"})
    assert state_conflict(again) == {"reason": "already_marked"}
    [unchanged] = _rows(
        engine,
        PlatformOrderLine,
        PlatformOrderLine.tenant_id == world.tenant_id,
        PlatformOrderLine.platform_order_row_id == row_id,
    )
    assert unchanged == stored_line
    assert len(ops_log_of(engine, world)) == 1


def test_a_missing_line_and_an_unpaid_order_are_refused(client, engine, setup, admin):
    world = setup.world
    row_id = committed_order(client, engine, world, admin)
    unpaid_row_id = unpaid_order(client, engine, world, admin)
    orders, books = orders_of(engine, world), books_of(engine, world)

    missing = mark(client, admin, row_id, {"platform_line_id": "L-9", "note": "short"})
    error = error_of(missing, 404)
    assert (error["code"], error["details"]) == ("NOT_FOUND", {"platform_line_id": "L-9"})

    unpaid = mark(client, admin, unpaid_row_id, {"platform_line_id": "L-1", "note": "short"})
    assert state_conflict(unpaid) == {"reason": "not_committed", "stage": "unpaid"}

    assert orders_of(engine, world) == orders
    assert books_of(engine, world) == books
    assert ops_log_of(engine, world) == []


# --- 重放 ---


@pytest.mark.parametrize(
    ("operation", "body", "name"),
    [
        (CLEAR_ATTENTION, {"reason": "checked"}, "platform_orders.clear_attention"),
        (
            KNOWN_DISCREPANCIES,
            {"platform_line_id": "L-1", "note": "short"},
            "platform_orders.mark_known_discrepancy",
        ),
    ],
)
def test_the_same_key_replays(client, engine, setup, admin, operation, body, name):
    world = setup.world
    row_id = rejected_order(client, engine, world, admin)
    events = inbox(engine, world)
    key = new_key()
    path = mark_path(row_id, operation)

    first = client.post(path, json=body, headers=admin.headers(key))
    data = data_of(first)
    orders, books = orders_of(engine, world), books_of(engine, world)
    log = ops_log_of(engine, world)

    again = client.post(path, json=body, headers=admin.headers(key))
    # 重放返回存下的原响应（request_id 是第一次的），不能再用 data_of 对照本次的 X-Request-ID
    assert again.status_code == 200
    assert again.json() == first.json()
    assert again.json()["data"] == data
    assert again.headers["Idempotency-Replayed"] == "true"
    [record] = records_of(engine, world, name)
    assert record["idempotency_key"] == key
    assert orders_of(engine, world) == orders
    assert books_of(engine, world) == books
    assert ops_log_of(engine, world) == log
    assert inbox(engine, world) == events


# --- 检查顺序 ---


@pytest.mark.parametrize(
    ("operation", "body", "blank"),
    [
        (CLEAR_ATTENTION, {"reason": "checked"}, {"reason": "   "}),
        (KNOWN_DISCREPANCIES, {"platform_line_id": "L-1", "note": "short"}, {"note": " \t "}),
    ],
)
def test_refusals_write_nothing(client, engine, setup, admin, operation, body, blank):
    world, other = setup.world, setup.other
    row_id = rejected_order(client, engine, world, admin)
    foreign_id = insert_order(engine, other)
    path = mark_path(row_id, operation)
    orders, books = orders_of(engine, world), books_of(engine, world)
    records, log = idempotency_records(engine, world), ops_log_of(engine, world)
    foreign_orders = orders_of(engine, other)

    no_session = client.post(path, json=body, headers={"Idempotency-Key": new_key()})
    assert no_session.status_code == 401
    bad_csrf = client.post(
        path,
        json=body,
        headers=with_cookie(admin.token, **{"X-CSRF-Token": "x", "Idempotency-Key": new_key()}),
    )
    assert bad_csrf.status_code == 403
    no_key = client.post(
        path, json=body, headers=with_cookie(admin.token, **{"X-CSRF-Token": admin.csrf})
    )
    assert error_of(no_key, 400)["code"] == "INVALID_REQUEST"

    malformed = client.post(
        mark_path("pfo-1", operation), json=body, headers=admin.headers(new_key())
    )
    error = error_of(malformed, 422)
    assert (error["code"], error["details"]) == (
        "INVALID_REQUEST",
        {"parameter": "platform_order_row_id"},
    )
    changes = [blank, {"extra": 1}, *({key: None} for key in body)]
    if operation == KNOWN_DISCREPANCIES:
        changes += [{"platform_line_id": ""}, {"platform_line_id": "L\n1"}]
        changes += [{"platform_line_id": "L" * 129}]
    for change in changes:
        response = client.post(path, json=body | change, headers=admin.headers(new_key()))
        assert error_of(response, 422)["code"] == "INVALID_REQUEST", change
    for key in body:
        partial = {name: value for name, value in body.items() if name != key}
        response = client.post(path, json=partial, headers=admin.headers(new_key()))
        assert error_of(response, 422)["code"] == "INVALID_REQUEST"

    foreign = client.post(
        mark_path(foreign_id, operation), json=body, headers=admin.headers(new_key())
    )
    assert error_of(foreign, 404)["code"] == "PLATFORM_ORDER_NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "platform_order", "id": foreign_id}

    missing = client.post(
        mark_path(new_id("pfo"), operation), json=body, headers=admin.headers(new_key())
    )
    assert security_events(engine, missing) == []
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body

    assert orders_of(engine, world) == orders
    assert books_of(engine, world) == books
    assert idempotency_records(engine, world) == records
    assert ops_log_of(engine, world) == log
    assert orders_of(engine, other) == foreign_orders
    assert idempotency_records(engine, other) == []
    assert ops_log_of(engine, other) == []


# --- 后台开关 ---


def test_the_paths_do_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        responses = [
            client.post(
                mark_path(new_id("pfo"), operation),
                json={},
                headers={"Idempotency-Key": new_key()},
            )
            for operation in (CLEAR_ATTENTION, KNOWN_DISCREPANCIES)
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
