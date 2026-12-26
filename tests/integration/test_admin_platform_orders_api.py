"""后台的平台订单：人工登记接口、平台订单列表与详情（契约 §8.6 第 2 条、§5.10“后台的人工操作”，
0.22）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_session_api），
真实登录取得会话 cookie 与 CSRF 令牌。数据用 platform_fixtures 建：本租户（连接为人工模式）与
别的租户各一个 create_world，管理员账号建在本租户里；测试结束时在 finally 里 purge_tenant
删掉两个租户的全部行。登记的情形表由 test_platform_events_manual 覆盖，这里经接口各挑一条。
"""

from collections.abc import Iterator
from dataclasses import dataclass
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, insert, select, text

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.domain.platform_events import order_lock_name, order_ref
from app.models.inventory import IdempotencyRecord, LedgerEntry
from app.models.platform import PlatformEvent, PlatformOrder, PlatformOrderLine
from app.models.service_auth import SecurityEvent
from app.services import platform_events
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_listing,
    add_platform_channel,
    add_sku,
    create_world,
    purge_tenant,
    set_allocation,
)
from tests.integration.test_admin_auth_service import Account, World
from tests.integration.test_admin_session_api import (
    BASE_URL,
    logged_in,
    login,
    production_app,
    with_cookie,
)
from tests.integration.test_api_auth import error_of

PLATFORM_ORDERS = "/api/v1/admin/platform-orders"
EVENTS = PLATFORM_ORDERS + "/events"
T1 = "2026-11-27T08:00:00Z"
T2 = "2026-11-27T09:00:00Z"
T3 = "2026-11-27T10:00:00Z"
SUMMARY_KEYS = {
    "platform_order_row_id",
    "channel_id",
    "platform_order_id",
    "order_ref",
    "stage",
    "attention",
    "attention_code",
    "ready_at",
    "created_at",
    "updated_at",
}
EVENT_KEYS = (
    "event_row_id",
    "action",
    "source",
    "event_key",
    "payload",
    "received_at",
    "applied_at",
    "result",
    "result_code",
    "corrects_event_row_id",
)


def order_path(platform_order_row_id: str) -> str:
    return f"{PLATFORM_ORDERS}/{platform_order_row_id}"


# --- 夹具与造数据 ---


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


@dataclass(frozen=True)
class Setup:
    world: PlatformWorld  # 本租户，连接为人工模式
    other: PlatformWorld  # 别的租户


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


@dataclass(frozen=True)
class SignedIn:
    """真实登录得到的会话令牌与 CSRF 令牌。"""

    account: Account
    token: str
    csrf: str

    def headers(self, key: str) -> dict[str, str]:
        return with_cookie(self.token, **{"X-CSRF-Token": self.csrf, "Idempotency-Key": key})


@pytest.fixture
def admin(client: TestClient, engine: Engine, setup: Setup) -> SignedIn:
    """本租户的新管理员，经登录接口真实登录；账号、会话与登录尝试随租户 purge。"""
    accounts = World(engine, tenant_id=setup.world.tenant_id)
    account = accounts.account()
    body, token = logged_in(login(client, accounts.source(), account.username))
    # 之后的请求各自带 cookie 头；不带的（没有会话）不能从 cookie 罐里带上。
    client.cookies.clear()
    return SignedIn(account, token, body["csrf_token"])


def new_key() -> str:
    return f"backoffice:platform-order:{uuid4().hex}"


def new_order_id() -> str:
    return f"2611{uuid4().hex[:10].upper()}"


def new_item() -> str:
    return f"item-{uuid4().hex[:12]}"


def mapped_item(engine: Engine, world: PlatformWorld, channel_id: str | None = None) -> str:
    """一个 SKU、挂在入口上的平台商品与有配额的配额行；返回 platform_item_id。"""
    sku_id, item_id = add_sku(engine, world.tenant_id), new_item()
    add_listing(engine, world, sku_id, item_id, channel_id=channel_id)
    set_allocation(engine, world, sku_id, quota=10, stock_balance=20, channel_id=channel_id)
    return item_id


def created(item_id: str, quantity: int = 2) -> dict:
    line = {
        "platform_line_id": "L-1",
        "platform_item_id": item_id,
        "platform_model_id": "-",
        "quantity": quantity,
    }
    return {"lines": [line], "platform_time": T1}


def shipped(package_id: str, quantity: int = 2) -> dict:
    lines = [{"platform_line_id": "L-1", "quantity": quantity}]
    return {"package_id": package_id, "lines": lines, "platform_time": T3}


def body_of(channel_id: str, order_id: str, action: str, payload: dict, **extra) -> dict:
    body = {
        "channel_id": channel_id,
        "platform_order_id": order_id,
        "action": action,
        "payload": payload,
    }
    return body | extra


# --- 请求与观察 ---


def post(client: TestClient, admin: SignedIn, body: object, key: str | None = None):
    return client.post(EVENTS, json=body, headers=admin.headers(key or new_key()))


def register(client, admin, channel_id, order_id, action, payload, key=None) -> dict:
    return data_of(post(client, admin, body_of(channel_id, order_id, action, payload), key))


def get(client: TestClient, admin: SignedIn, path: str, **params: object):
    return client.get(path, params=params, headers=with_cookie(admin.token))


def data_of(response, status: int = 200) -> dict:
    assert response.status_code == status, response.text
    body = response.json()
    assert body["request_id"] == response.headers["X-Request-ID"]
    return body["data"]


def invalid_parameter(response, parameter: str) -> None:
    error = error_of(response, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"parameter": parameter}


def security_events(engine: Engine, response) -> list[dict]:
    statement = select(*SecurityEvent.__table__.columns).where(
        SecurityEvent.request_id == response.headers["X-Request-ID"]
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def _rows(engine: Engine, model, *criteria, order_by=None) -> list[dict]:
    table = model.__table__
    order = order_by if order_by is not None else tuple(table.primary_key.columns)
    statement = select(*table.columns).where(*criteria).order_by(*order)
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def inbox(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformEvent, PlatformEvent.tenant_id == world.tenant_id)


def idempotency_records(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, IdempotencyRecord, IdempotencyRecord.tenant_id == world.tenant_id)


def optional_timestamp(value) -> str | None:
    return None if value is None else format_timestamp(value)


def stored_order(engine: Engine, platform_order_row_id: str) -> dict:
    """库里这个平台订单的表示：照接口的字段直接从三张表读出。"""
    [order] = _rows(
        engine, PlatformOrder, PlatformOrder.platform_order_row_id == platform_order_row_id
    )
    lines = _rows(
        engine,
        PlatformOrderLine,
        PlatformOrderLine.tenant_id == order["tenant_id"],
        PlatformOrderLine.platform_order_row_id == platform_order_row_id,
        order_by=(PlatformOrderLine.platform_line_id,),
    )
    events = _rows(
        engine,
        PlatformEvent,
        PlatformEvent.tenant_id == order["tenant_id"],
        PlatformEvent.channel_id == order["channel_id"],
        PlatformEvent.platform_order_id == order["platform_order_id"],
        order_by=(PlatformEvent.received_at, PlatformEvent.event_row_id),
    )
    summary = {key: order[key] for key in SUMMARY_KEYS}
    for key in ("ready_at", "created_at", "updated_at"):
        summary[key] = optional_timestamp(summary[key])
    for line in lines:
        del line["known_discrepancy_note"]
        line["known_discrepancy"] = bool(line["known_discrepancy"])
    shown_events = []
    for event in events:
        shown = {key: event[key] for key in EVENT_KEYS}
        shown["received_at"] = format_timestamp(shown["received_at"])
        shown["applied_at"] = optional_timestamp(shown["applied_at"])
        shown_events.append(shown)
    return summary | {"lines": lines, "events": shown_events}


def insert_order(engine: Engine, world: PlatformWorld) -> str:
    """直接插入一个 unpaid 的平台订单（没有行与事件）；返回 platform_order_row_id。"""
    row_id, order_id = new_id("pfo"), new_order_id()
    with engine.begin() as db:
        db.execute(
            insert(PlatformOrder).values(
                platform_order_row_id=row_id,
                tenant_id=world.tenant_id,
                channel_id=world.channel_id,
                platform_order_id=order_id,
                order_ref=order_ref(world.platform, world.platform_shop_id, order_id),
            )
        )
    return row_id


# --- 人工登记 ---


def test_registering_created_ready_and_shipped(client, engine, setup, admin):
    world = setup.world
    item_id = mapped_item(engine, world)
    order_id = new_order_id()

    placed = register(client, admin, world.channel_id, order_id, "created", created(item_id))
    assert set(placed) == {"event_row_id", "result", "result_code", "platform_order"}
    assert (placed["result"], placed["result_code"]) == ("applied", None)
    order = placed["platform_order"]
    assert order["stage"] == "unpaid"
    assert order == stored_order(engine, order["platform_order_row_id"])
    assert [event["event_row_id"] for event in order["events"]] == [placed["event_row_id"]]

    ready_payload = {"platform_time": T2}
    ready = register(client, admin, world.channel_id, order_id, "ready_to_ship", ready_payload)
    assert (ready["result"], ready["result_code"]) == ("applied", None)
    assert ready["platform_order"]["stage"] == "committed"
    assert ready["platform_order"] == stored_order(engine, order["platform_order_row_id"])

    package = shipped("PKG-A")
    sent = register(client, admin, world.channel_id, order_id, "shipped", package)
    assert (sent["result"], sent["result_code"]) == ("applied", None)
    final = sent["platform_order"]
    assert final == stored_order(engine, order["platform_order_row_id"])
    assert [event["action"] for event in final["events"]] == ["created", "ready_to_ship", "shipped"]
    assert {event["source"] for event in final["events"]} == {"manual"}
    [line] = final["lines"]
    assert line["platform_line_id"] == "L-1"
    assert line["line_ref"] is not None
    assert "known_discrepancy_note" not in line

    # 收件箱行与流水的操作主体是管理员：主体、账号 ID、断言的 stock_admin。
    account = admin.account
    for row in inbox(engine, world):
        assert row["credential_id"] == account.credential_id
    entries = _rows(engine, LedgerEntry, LedgerEntry.tenant_id == world.tenant_id)
    types = sorted(entry["entry_type"] for entry in entries)
    assert types == ["DISPATCH", "RESERVE", "SALE_COMMIT"]
    for entry in entries:
        assert entry["credential_id"] == account.credential_id
        assert entry["actor_ref"] == account.account_id
        assert entry["actor_role"] == "stock_admin"
    # 不经幂等执行器。
    assert idempotency_records(engine, world) == []


def test_the_same_key_replays_and_another_body_conflicts(client, engine, setup, admin):
    world = setup.world
    item_id = mapped_item(engine, world)
    order_id = new_order_id()
    key = new_key()
    body = body_of(world.channel_id, order_id, "created", created(item_id))
    first = post(client, admin, body, key)
    data = data_of(first)
    assert "Idempotency-Replayed" not in first.headers
    stored = inbox(engine, world)

    again = post(client, admin, body, key)
    replayed = data_of(again)
    assert again.headers["Idempotency-Replayed"] == "true"
    assert replayed == data
    assert inbox(engine, world) == stored

    conflict = post(client, admin, body | {"payload": created(item_id, 3)}, key)
    error = error_of(conflict, 409)
    assert error["code"] == "IDEMPOTENCY_CONFLICT"
    assert inbox(engine, world) == stored
    [event] = security_events(engine, conflict)
    assert event["event_type"] == "idempotency_conflict"
    assert event["details"] == {"operation": "register"}
    assert event["actor_ref"] == admin.account.account_id
    assert event["credential_id"] == admin.account.credential_id
    assert idempotency_records(engine, world) == []


# --- 检查顺序 ---


def test_no_session_bad_csrf_and_missing_key_are_refused_first(client, engine, setup, admin):
    world = setup.world
    item_id = mapped_item(engine, world)
    body = body_of(world.channel_id, new_order_id(), "created", created(item_id))

    no_session = client.post(EVENTS, json=body, headers={"Idempotency-Key": new_key()})
    assert no_session.status_code == 401
    bad_csrf = client.post(
        EVENTS,
        json=body,
        headers=with_cookie(admin.token, **{"X-CSRF-Token": "x", "Idempotency-Key": new_key()}),
    )
    assert bad_csrf.status_code == 403
    # 缺提交键先于正文：正文不合格也是 400。
    no_key = client.post(
        EVENTS, json={"extra": 1}, headers=with_cookie(admin.token, **{"X-CSRF-Token": admin.csrf})
    )
    assert error_of(no_key, 400)["code"] == "INVALID_REQUEST"
    assert inbox(engine, world) == []


@pytest.mark.parametrize(
    "change",
    [
        {"payload": {"platform_time": T1}},
        {"payload": None},
        {"payload": []},
        {"action": "return_requested"},
        {"platform_order_id": ""},
        {"platform_order_id": "A\nB"},
        {"platform_order_id": "A\u0007B"},
        {"platform_order_id": "A" * 129},
        {"no_platform_id": None},
        {"confirm_possible_duplicate": "yes"},
        {"channel_id": None},
        {"extra": 1},
    ],
)
def test_malformed_bodies_are_422(client, engine, setup, admin, change):
    world = setup.world
    item_id = mapped_item(engine, world)
    body = body_of(world.channel_id, new_order_id(), "created", created(item_id))
    response = post(client, admin, body | change)
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"
    assert inbox(engine, world) == []


def test_a_foreign_channel_is_not_found(client, engine, setup, admin):
    world, other = setup.world, setup.other
    item_id = mapped_item(engine, world)
    order_id = new_order_id()

    foreign = post(client, admin, body_of(other.channel_id, order_id, "created", created(item_id)))
    error = error_of(foreign, 404)
    assert error["code"] == "NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "channel", "id": other.channel_id}

    missing = post(client, admin, body_of(new_id("chan"), order_id, "created", created(item_id)))
    assert security_events(engine, missing) == []
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body
    assert inbox(engine, world) == []
    assert inbox(engine, other) == []


def test_a_backoffice_channel_is_422(client, engine, setup, admin):
    world = setup.world
    item_id = mapped_item(engine, world)
    body = body_of(world.backoffice_channel_id, new_order_id(), "created", created(item_id))
    response = post(client, admin, body)
    error = error_of(response, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"channel_id": world.backoffice_channel_id}
    assert security_events(engine, response) == []
    assert inbox(engine, world) == []


def test_a_held_order_lock_is_unavailable(client, engine, setup, admin, monkeypatch):
    world = setup.world
    item_id = mapped_item(engine, world)
    order_id = new_order_id()
    monkeypatch.setattr(platform_events, "ORDER_LOCK_WAIT_SECONDS", 1)
    database = client.app.state.engine.url.database or ""
    name = order_lock_name(database, world.tenant_id, world.channel_id, order_id)
    body = body_of(world.channel_id, order_id, "created", created(item_id))
    holder = engine.connect()
    try:
        assert holder.execute(text("SELECT GET_LOCK(:name, 0)"), {"name": name}).scalar() == 1
        response = post(client, admin, body)
        error = error_of(response, 503)
        assert (error["code"], error["details"]) == ("UNAVAILABLE", {})
    finally:
        holder.execute(text("SELECT RELEASE_ALL_LOCKS()"))
        holder.close()
    assert inbox(engine, world) == []


def test_shipping_before_ready_to_ship_is_a_missing_prior_action(client, engine, setup, admin):
    world = setup.world
    item_id = mapped_item(engine, world)
    order_id = new_order_id()
    register(client, admin, world.channel_id, order_id, "created", created(item_id))
    stored = inbox(engine, world)

    response = post(client, admin, body_of(world.channel_id, order_id, "shipped", shipped("PKG-A")))
    error = error_of(response, 409)
    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"reason": "missing_prior_action", "missing": "ready_to_ship"}
    assert inbox(engine, world) == stored


# --- 列表与详情 ---


def test_platform_orders_are_filtered_and_paged(client, engine, setup, admin):
    world = setup.world
    tiktok = add_platform_channel(engine, world, mode="manual")
    shopee = world.channel_id

    def place(channel_id: str, item_id: str) -> tuple[str, str]:
        order_id = new_order_id()
        data = register(client, admin, channel_id, order_id, "created", created(item_id))
        return order_id, data["platform_order"]["platform_order_row_id"]

    _, unpaid = place(shopee, mapped_item(engine, world))
    _, held = place(shopee, new_item())  # 没有平台商品：held、unmapped
    _, held_tiktok = place(tiktok, new_item())
    committed_order, committed = place(shopee, mapped_item(engine, world))
    register(client, admin, shopee, committed_order, "ready_to_ship", {"platform_time": T2})
    cancelled_order, cancelled = place(shopee, mapped_item(engine, world))
    register(client, admin, shopee, cancelled_order, "cancelled", {"platform_time": T2})
    # 别的租户的平台订单不出现。
    insert_order(engine, setup.other)
    stages = {
        unpaid: ("unpaid", None),
        held: ("held", "unmapped"),
        held_tiktok: ("held", "unmapped"),
        committed: ("committed", None),
        cancelled: ("cancelled", None),
    }
    order = sorted(stages, reverse=True)

    data = data_of(get(client, admin, PLATFORM_ORDERS))
    assert [item["platform_order_row_id"] for item in data["items"]] == order
    assert data["next_cursor"] is None
    for item in data["items"]:
        assert set(item) == SUMMARY_KEYS
        assert (item["stage"], item["attention"]) == stages[item["platform_order_row_id"]]
        full = stored_order(engine, item["platform_order_row_id"])
        assert item == {key: full[key] for key in SUMMARY_KEYS}
    by_id = {item["platform_order_row_id"]: item for item in data["items"]}

    def expected(*row_ids: str) -> dict:
        return {"items": [by_id[i] for i in order if i in row_ids], "next_cursor": None}

    assert data_of(get(client, admin, PLATFORM_ORDERS, channel_id=tiktok)) == expected(held_tiktok)
    assert data_of(get(client, admin, PLATFORM_ORDERS, stage="committed")) == expected(committed)
    assert data_of(get(client, admin, PLATFORM_ORDERS, stage="held")) == expected(held, held_tiktok)
    for attention in ("any", "unmapped"):
        response = get(client, admin, PLATFORM_ORDERS, attention=attention)
        assert data_of(response) == expected(held, held_tiktok)
    # 原因只判形状：不认识的值得空列表。
    response = get(client, admin, PLATFORM_ORDERS, attention="no_such_reason")
    assert data_of(response) == expected()
    response = get(client, admin, PLATFORM_ORDERS, channel_id=tiktok, attention="unmapped")
    assert data_of(response) == expected(held_tiktok)

    page = data_of(get(client, admin, PLATFORM_ORDERS, limit=2))
    assert page == {"items": [by_id[i] for i in order[:2]], "next_cursor": order[1]}
    second = data_of(get(client, admin, PLATFORM_ORDERS, limit=2, after=page["next_cursor"]))
    assert second == {"items": [by_id[i] for i in order[2:4]], "next_cursor": order[3]}
    rest = data_of(get(client, admin, PLATFORM_ORDERS, limit=2, after=second["next_cursor"]))
    assert rest == {"items": [by_id[i] for i in order[4:]], "next_cursor": None}

    # 别的租户的入口与不存在的入口：空列表，不记事件。
    for channel_id in (setup.other.channel_id, new_id("chan")):
        response = get(client, admin, PLATFORM_ORDERS, channel_id=channel_id)
        assert data_of(response) == expected()
        assert security_events(engine, response) == []


def test_the_list_rejects_bad_parameters(client, engine, setup, admin):
    invalid_parameter(get(client, admin, PLATFORM_ORDERS, channel_id="chan-1"), "channel_id")
    for stage in ("paid", "UNPAID", ""):
        invalid_parameter(get(client, admin, PLATFORM_ORDERS, stage=stage), "stage")
    for attention in ("Unmapped", "un-mapped", "a" * 33, ""):
        invalid_parameter(get(client, admin, PLATFORM_ORDERS, attention=attention), "attention")
    for after in ("not-an-id", "1", ""):
        invalid_parameter(get(client, admin, PLATFORM_ORDERS, after=after), "after")
    for limit in ("0", "101", "x"):
        invalid_parameter(get(client, admin, PLATFORM_ORDERS, limit=limit), "limit")
    response = get(client, admin, PLATFORM_ORDERS, other="1")
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"


def test_a_platform_order_is_read_with_lines_and_events(client, engine, setup, admin):
    world = setup.world
    item_id = mapped_item(engine, world)
    order_id = new_order_id()
    placed = register(client, admin, world.channel_id, order_id, "created", created(item_id))
    register(client, admin, world.channel_id, order_id, "ready_to_ship", {"platform_time": T2})
    row_id = placed["platform_order"]["platform_order_row_id"]

    detail = data_of(get(client, admin, order_path(row_id)))
    assert set(detail) == SUMMARY_KEYS | {"lines", "events"}
    assert detail == stored_order(engine, row_id)
    assert detail["stage"] == "committed"
    assert detail["ready_at"] is not None
    [line] = detail["lines"]
    assert line["platform_line_id"] == "L-1"
    assert (line["platform_item_id"], line["quantity"]) == (item_id, 2)
    assert line["known_discrepancy"] is False
    assert "known_discrepancy_note" not in line
    assert [event["action"] for event in detail["events"]] == ["created", "ready_to_ship"]
    for event in detail["events"]:
        assert tuple(event) == EVENT_KEYS
        assert (event["source"], event["result"]) == ("manual", "applied")
    assert detail["events"][0]["payload"] == created(item_id)


def test_a_foreign_platform_order_is_not_found(client, engine, setup, admin):
    foreign_id = insert_order(engine, setup.other)
    foreign = get(client, admin, order_path(foreign_id))
    missing = get(client, admin, order_path(new_id("pfo")))
    assert error_of(foreign, 404)["code"] == "PLATFORM_ORDER_NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "platform_order", "id": foreign_id}
    assert security_events(engine, missing) == []

    # 与不存在的响应只差 request_id。
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body

    invalid_parameter(get(client, admin, order_path("pfo-1")), "platform_order_row_id")


# --- 后台开关 ---


def test_the_paths_do_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        responses = [
            client.post(EVENTS, json={}),
            client.get(PLATFORM_ORDERS),
            client.get(order_path(new_id("pfo"))),
        ]
    finally:
        app.state.engine.dispose()
    for response in responses:
        assert error_of(response, 404)["code"] == "NOT_FOUND"
