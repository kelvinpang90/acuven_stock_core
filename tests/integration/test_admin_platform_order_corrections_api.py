"""后台的改正事件接口与平台订单详情里事件的 corrects_event_row_id（契约 §5.10“改正事件”、
§8.6 第 2 条，0.26）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_session_api），
真实登录取得会话 cookie 与 CSRF 令牌。数据用 platform_fixtures 建：本租户（连接为自动模式，
另加一个人工模式的入口）与别的租户各一个 create_world，管理员账号建在本租户里；测试结束时在
finally 里 purge_tenant 删掉两个租户的全部行。改正的情形表由 test_platform_events_correction
覆盖，这里经接口各挑一条。
"""

from collections.abc import Iterator
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from app.domain.ids import new_id
from app.models.inventory import LedgerEntry
from app.models.platform import PlatformEvent, PlatformOrder
from app.services.platform_events import RoundResult, process_order, record_auto_event
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_platform_channel,
    create_world,
    purge_tenant,
)
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_platform_orders_api import (
    EVENT_KEYS,
    T2,
    T3,
    Setup,
    SignedIn,
    _rows,
    body_of,
    created,
    data_of,
    inbox,
    insert_order,
    mapped_item,
    new_key,
    new_order_id,
    post,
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
TTL = 900
OVER = "QUANTITY_EXCEEDS_OUTSTANDING"


def corrections_path(platform_order_row_id: str) -> str:
    return f"{PLATFORM_ORDERS}/{platform_order_row_id}/corrections"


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


# --- 造数据 ---


def package(package_id: str | None, quantity: int) -> dict:
    """交运的 payload（L-1 一行）；package_id 为 None 时不带。"""
    payload: dict = {"lines": [{"platform_line_id": "L-1", "quantity": quantity}]}
    if package_id is not None:
        payload["package_id"] = package_id
    return payload | {"platform_time": T3}


def record(engine: Engine, world: PlatformWorld, order_id: str, action: str, payload: dict) -> str:
    """webhook 写一个事件进收件箱，返回它的 event_row_id。"""
    event_key = f"evt-{uuid4().hex}"
    assert record_auto_event(
        engine,
        world.tenant_id,
        world.channel_id,
        order_id,
        "",
        action,
        event_key,
        "webhook",
        payload,
    )
    [row] = _rows(
        engine,
        PlatformEvent,
        PlatformEvent.tenant_id == world.tenant_id,
        PlatformEvent.event_key.startswith(event_key),
    )
    return row["event_row_id"]


def process(engine: Engine, world: PlatformWorld, order_id: str) -> RoundResult:
    return process_order(
        engine, world.tenant_id, world.channel_id, order_id, reservation_ttl_seconds=TTL
    )


def row_id_of(engine: Engine, world: PlatformWorld, order_id: str) -> str:
    [order] = _rows(
        engine,
        PlatformOrder,
        PlatformOrder.tenant_id == world.tenant_id,
        PlatformOrder.channel_id == world.channel_id,
        PlatformOrder.platform_order_id == order_id,
    )
    return order["platform_order_row_id"]


def event_of(engine: Engine, world: PlatformWorld, event_row_id: str) -> dict:
    [row] = [row for row in inbox(engine, world) if row["event_row_id"] == event_row_id]
    return row


def committed_order(engine: Engine, world: PlatformWorld) -> str:
    """webhook 的 created 与 ready_to_ship 处理过、已确认的订单（L-1 两件），返回平台订单号。"""
    order_id = new_order_id()
    record(engine, world, order_id, "created", created(mapped_item(engine, world)))
    record(engine, world, order_id, "ready_to_ship", {"platform_time": T2})
    assert process(engine, world, order_id) == RoundResult(2)
    return order_id


def missing_package(engine: Engine, world: PlatformWorld) -> tuple[str, str]:
    """自动交运缺包裹 ID 记 attention；返回 (platform_order_row_id, 交运的 event_row_id)。"""
    order_id = committed_order(engine, world)
    original = record(engine, world, order_id, "shipped", package(None, 2))
    assert process(engine, world, order_id) == RoundResult(1)
    row = event_of(engine, world, original)
    assert (row["result"], row["result_code"]) == ("attention", "missing_platform_id")
    return row_id_of(engine, world, order_id), original


# --- 请求与观察 ---


def correction(corrects_event_row_id: str, payload: dict, **extra) -> dict:
    return {"corrects_event_row_id": corrects_event_row_id, "payload": payload} | extra


def submit(client, admin: SignedIn, row_id: str, body: object, key: str | None = None):
    headers = admin.headers(key or new_key())
    return client.post(corrections_path(row_id), json=body, headers=headers)


def ledger_of(engine: Engine, world: PlatformWorld, entry_type: str) -> list[dict]:
    return _rows(
        engine,
        LedgerEntry,
        LedgerEntry.tenant_id == world.tenant_id,
        LedgerEntry.entry_type == entry_type,
    )


def state_conflict(response) -> dict:
    error = error_of(response, 409)
    assert error["code"] == "STATE_CONFLICT"
    return error["details"]


# --- 改正 ---


def test_a_missing_package_id_is_corrected(client, engine, setup, admin):
    world = setup.world
    row_id, original = missing_package(engine, world)

    response = submit(client, admin, row_id, correction(original, package("PKG-A", 2)))
    data = data_of(response)
    assert "Idempotency-Replayed" not in response.headers
    assert set(data) == {"event_row_id", "result", "result_code", "platform_order"}
    assert (data["result"], data["result_code"]) == ("applied", None)
    order = data["platform_order"]
    assert order == stored_order(engine, row_id)
    # 改正事件不清除订单的 attention。
    assert (order["stage"], order["attention"]) == ("committed", "missing_platform_id")

    # 每个事件都带 corrects_event_row_id，在最后一个键：改正事件指向原事件，别的为 null。
    events = order["events"]
    assert data["event_row_id"] in [event["event_row_id"] for event in events]
    for event in events:
        assert tuple(event) == EVENT_KEYS
        expected = original if event["event_row_id"] == data["event_row_id"] else None
        assert event["corrects_event_row_id"] == expected
    detail = data_of(client.get(f"{PLATFORM_ORDERS}/{row_id}", headers=with_cookie(admin.token)))
    assert detail == order

    # 收件箱行与流水的操作主体是管理员：主体、账号 ID、断言的 stock_admin。
    row = event_of(engine, world, data["event_row_id"])
    assert (row["source"], row["action"]) == ("manual", "shipped")
    assert row["corrects_event_row_id"] == original
    assert row["credential_id"] == admin.account.credential_id
    [entry] = ledger_of(engine, world, "DISPATCH")
    assert entry["credential_id"] == admin.account.credential_id
    assert entry["actor_ref"] == admin.account.account_id
    assert entry["actor_role"] == "stock_admin"


def test_the_same_key_replays_and_another_order_conflicts(client, engine, setup, admin):
    world = setup.world
    row_id, original = missing_package(engine, world)
    other_row_id, other_original = missing_package(engine, world)
    key = new_key()

    body = correction(original, package("PKG-A", 2))
    data = data_of(submit(client, admin, row_id, body, key))
    stored, entries = inbox(engine, world), ledger_of(engine, world, "DISPATCH")

    again = submit(client, admin, row_id, body, key)
    assert data_of(again) == data
    assert again.headers["Idempotency-Replayed"] == "true"
    assert inbox(engine, world) == stored
    assert ledger_of(engine, world, "DISPATCH") == entries

    other_body = correction(other_original, package("PKG-B", 2))
    conflict = submit(client, admin, other_row_id, other_body, key)
    error = error_of(conflict, 409)
    assert error["code"] == "IDEMPOTENCY_CONFLICT"
    assert inbox(engine, world) == stored
    [event] = security_events(engine, conflict)
    assert event["event_type"] == "idempotency_conflict"
    assert event["details"] == {"operation": "correct"}
    assert event["actor_ref"] == admin.account.account_id
    assert event["credential_id"] == admin.account.credential_id


# --- 检查顺序 ---


def test_refusals_write_nothing(client, engine, setup, admin):
    world, other = setup.world, setup.other
    row_id, original = missing_package(engine, world)
    body = correction(original, package("PKG-A", 2))
    path = corrections_path(row_id)
    stored = inbox(engine, world)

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
    malformed = submit(client, admin, "pfo-1", body)
    error = error_of(malformed, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"parameter": "platform_order_row_id"}
    for change in (
        {"extra": 1},
        {"action": "shipped"},
        {"corrects_event_row_id": "pev-1"},
        {"corrects_event_row_id": ""},
        {"corrects_event_row_id": None},
        {"payload": None},
        {"payload": []},
        {"no_platform_id": None},
        {"confirm_possible_duplicate": "yes"},
    ):
        response = submit(client, admin, row_id, body | change)
        assert error_of(response, 422)["code"] == "INVALID_REQUEST"
    no_target = submit(client, admin, row_id, {"payload": package("PKG-A", 2)})
    assert error_of(no_target, 422)["code"] == "INVALID_REQUEST"
    assert inbox(engine, world) == stored

    foreign_id = insert_order(engine, other)
    foreign = submit(client, admin, foreign_id, body)
    assert error_of(foreign, 404)["code"] == "PLATFORM_ORDER_NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "platform_order", "id": foreign_id}

    missing = submit(client, admin, new_id("pfo"), body)
    assert security_events(engine, missing) == []
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body
    assert inbox(engine, world) == stored
    assert inbox(engine, other) == []


# --- 被拒 ---


def test_rejections_have_the_executor_status_code_and_details(client, engine, setup, admin):
    world = setup.world
    row_id, original = missing_package(engine, world)
    first = data_of(submit(client, admin, row_id, correction(original, package("PKG-A", 2))))
    unpaid_id = new_order_id()
    creation = record(engine, world, unpaid_id, "created", created(mapped_item(engine, world)))
    assert process(engine, world, unpaid_id) == RoundResult(1)
    unpaid_row_id = row_id_of(engine, world, unpaid_id)
    payload_row_id, payload_original = missing_package(engine, world)
    stored = inbox(engine, world)

    # 原事件已被改正。
    again = submit(client, admin, row_id, correction(original, package("PKG-A", 2)))
    details = state_conflict(again)
    assert details == {"reason": "already_corrected", "corrected_by": first["event_row_id"]}
    # 订单还没确认。
    unpaid = submit(client, admin, unpaid_row_id, correction(creation, package("PKG-A", 1)))
    assert state_conflict(unpaid) == {"reason": "not_committed", "stage": "unpaid"}
    # payload 不合被改正事件的动作的格式。
    bad = submit(client, admin, payload_row_id, correction(payload_original, {"package_id": "A"}))
    error = error_of(bad, 422)
    assert (error["code"], error["details"]) == ("INVALID_REQUEST", {"field": "payload"})
    assert inbox(engine, world) == stored


def test_a_possible_duplicate_is_409(client, engine, setup, admin):
    world = setup.world
    channel_id = add_platform_channel(engine, world, mode="manual")
    item_id = mapped_item(engine, world, channel_id=channel_id)
    order_id = new_order_id()

    def register(action: str, payload: dict, **extra) -> dict:
        return data_of(post(client, admin, body_of(channel_id, order_id, action, payload, **extra)))

    placed = register("created", created(item_id))
    row_id = placed["platform_order"]["platform_order_row_id"]
    register("ready_to_ship", {"platform_time": T2})
    first = register("shipped", package(None, 1), no_platform_id=True)
    assert (first["result"], first["result_code"]) == ("applied", None)
    wrong = register("shipped", package("PKG-X", 5))
    assert (wrong["result"], wrong["result_code"]) == ("attention", OVER)
    stored = inbox(engine, world)

    body = correction(wrong["event_row_id"], package(None, 1), no_platform_id=True)
    response = submit(client, admin, row_id, body)
    error = error_of(response, 409)
    assert error["code"] == "POSSIBLE_DUPLICATE"
    duplicate = {"event_row_id": first["event_row_id"], "platform_time": T3}
    assert error["details"] == {"events": [duplicate]}
    assert inbox(engine, world) == stored

    # 确认后照常处理。
    confirmed = submit(client, admin, row_id, body | {"confirm_possible_duplicate": True})
    data = data_of(confirmed)
    assert (data["result"], data["result_code"]) == ("applied", None)
    corrects = {
        event["event_row_id"]: event["corrects_event_row_id"]
        for event in data["platform_order"]["events"]
    }
    assert corrects[data["event_row_id"]] == wrong["event_row_id"]
    assert [value for value in corrects.values() if value is not None] == [wrong["event_row_id"]]


# --- 后台开关 ---


def test_the_path_does_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        headers = {"Idempotency-Key": new_key()}
        response = client.post(corrections_path(new_id("pfo")), json={}, headers=headers)
    finally:
        app.state.engine.dispose()
    assert error_of(response, 404)["code"] == "NOT_FOUND"
