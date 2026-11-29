"""后台的盘点接口与提交实数前的收件箱检查，以及余额、流水、池与不变量自查的读接口
（契约 §8.6 第 2 条、§6.6、§6.8、§4.4、§8.3 的 INBOX_NOT_DRAINED，0.22；
PLATFORM_CHANNELS 第 6.3 节）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上，真实登录取得会话 cookie 与 CSRF 令牌
（夹具与请求的写法同 test_admin_stock_api）。数据用 platform_fixtures 建：本租户与别的租户
各一个 create_world；收件箱的事件、平台订单与第二个池直接插行。
测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

from collections.abc import Iterator
from datetime import datetime
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, insert, select, update

from app.domain.ids import new_id
from app.models.inventory import (
    IdempotencyRecord,
    LedgerEntry,
    Location,
    SalesChannel,
    StockCount,
    StockCountLine,
    StockPool,
)
from app.models.platform import PlatformEvent, PlatformOrder, PlatformOrderLine
from app.services.security_events import CROSS_TENANT
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_listing,
    add_sku,
    create_world,
    purge_tenant,
    set_allocation,
)
from tests.integration.test_admin_session_api import BASE_URL, production_app
from tests.integration.test_admin_stock_api import (
    RECEIPTS,
    STOCK_ADMIN,
    Setup,
    SignedIn,
    assert_by_admin,
    data_of,
    event_types,
    get,
    line,
    new_key,
    new_ref,
    post,
    receipt_body,
    sign_in,
)
from tests.integration.test_api_auth import error_of

ADMIN = "/api/v1/admin"
COUNTS = f"{ADMIN}/counts"
BALANCES = f"{ADMIN}/balances"
LEDGER = f"{ADMIN}/ledger"
INVARIANTS = f"{ADMIN}/ops/invariants"
REASON = "cycle_count"
RECEIVED_AT = datetime(2026, 11, 27, 8, 0)

COUNT_KEYS = {
    "count_id",
    "count_ref",
    "pool_id",
    "status",
    "note",
    "created_at",
    "confirmed_at",
    "reason_code",
    "confirm_note",
    "cancelled_at",
    "lines",
}
BALANCE_KEYS = {
    "sku_id",
    "stock_balance",
    "reserved",
    "unavailable",
    "paid_pending_dispatch",
    "available",
    "balance_version",
    "merged_into_sku_id",
}
POOL_KEYS = {"pool_id", "location_id", "name", "status", "went_live_at", "created_at"}
INVARIANT_KEYS = {"checked_at", "ok", "violation_count", "violations"}


def count_path(count_id: str, action: str | None = None) -> str:
    path = f"{COUNTS}/{count_id}"
    return path if action is None else f"{path}/{action}"


def pool_path(pool_id: str) -> str:
    return f"{ADMIN}/pools/{pool_id}"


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
    return sign_in(client, engine, setup.world.tenant_id)


@pytest.fixture
def other_admin(client: TestClient, engine: Engine, setup: Setup) -> SignedIn:
    return sign_in(client, engine, setup.other.tenant_id)


# --- 造数据 ---


def counted(sku_id: str, shelf: int, unsellable: int = 0) -> dict:
    return {"sku_id": sku_id, "shelf_count": shelf, "unsellable_count": unsellable}


def open_count(client: TestClient, admin: SignedIn, world: PlatformWorld) -> dict:
    body = {"pool_id": world.pool_id, "count_ref": new_ref()}
    return data_of(post(client, admin, COUNTS, body), 201)


def submit(client: TestClient, admin: SignedIn, count_id: str, skus: list, key: str | None = None):
    return post(client, admin, count_path(count_id, "submit"), {"skus": skus}, key)


def add_order(
    engine: Engine, world: PlatformWorld, sku_id: str | None, channel_id: str | None = None
) -> str:
    """这个入口上一个 unpaid 的平台订单，一行挂在 sku_id 上，提交；返回 platform_order_id。"""
    platform_order_id = f"order-{uuid4().hex}"
    row_id = new_id("por")
    with engine.begin() as db:
        db.execute(
            insert(PlatformOrder).values(
                platform_order_row_id=row_id,
                tenant_id=world.tenant_id,
                channel_id=channel_id or world.channel_id,
                platform_order_id=platform_order_id,
                order_ref=platform_order_id,
            )
        )
        db.execute(
            insert(PlatformOrderLine).values(
                tenant_id=world.tenant_id,
                platform_order_row_id=row_id,
                platform_line_id="L1",
                platform_item_id="item-ordered",
                platform_model_id="-",
                sku_id=sku_id,
                quantity=1,
            )
        )
    return platform_order_id


def add_event(
    engine: Engine,
    world: PlatformWorld,
    platform_order_id: str,
    *,
    action: str = "ready_to_ship",
    payload: dict | None = None,
    channel_id: str | None = None,
    applied: bool = False,
) -> None:
    """收件箱里这个订单的一个 webhook 事件（默认未处理），提交。"""
    with engine.begin() as db:
        db.execute(
            insert(PlatformEvent).values(
                event_row_id=new_id("pev"),
                tenant_id=world.tenant_id,
                channel_id=channel_id or world.channel_id,
                platform_order_id=platform_order_id,
                platform_line_id="",
                action=action,
                event_key=f"evt-{uuid4().hex}",
                source="webhook",
                payload=payload or {},
                received_at=RECEIVED_AT,
                applied_at=RECEIVED_AT if applied else None,
                result="applied" if applied else None,
                credential_id=world.system_credential_id,
            )
        )


def created_payload(platform_item_id: str) -> dict:
    ordered = {
        "platform_line_id": "L1",
        "platform_item_id": platform_item_id,
        "platform_model_id": "-",
        "quantity": 1,
    }
    return {"lines": [ordered]}


def add_second_pool(engine: Engine, world: PlatformWorld) -> str:
    """同一个租户的第二个池（initializing）与它的一个 platform 入口，提交；返回 channel_id。"""
    location_id, pool_id, channel_id = new_id("loc"), new_id("pool"), new_id("chan")
    with engine.begin() as db:
        db.execute(
            insert(Location).values(
                location_id=location_id, tenant_id=world.tenant_id, name="Annex", status="active"
            )
        )
        db.execute(
            insert(StockPool).values(
                pool_id=pool_id,
                tenant_id=world.tenant_id,
                location_id=location_id,
                name="Annex",
                status="initializing",
            )
        )
        db.execute(
            insert(SalesChannel).values(
                channel_id=channel_id,
                tenant_id=world.tenant_id,
                pool_id=pool_id,
                name="Annex shop",
                status="active",
                kind="platform",
                platform="shopee",
                platform_shop_id="shop-annex",
            )
        )
    return channel_id


# --- 观察 ---


def _rows(engine: Engine, table, *where) -> list[dict]:
    statement = select(*table.__table__.columns).where(*where)
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def stored_count(engine: Engine, count_id: str) -> dict:
    [row] = _rows(engine, StockCount, StockCount.count_id == count_id)
    return row


def count_lines(engine: Engine, count_id: str) -> list[dict]:
    return _rows(engine, StockCountLine, StockCountLine.count_id == count_id)


def entries(engine: Engine, tenant_id: str) -> list[dict]:
    return _rows(engine, LedgerEntry, LedgerEntry.tenant_id == tenant_id)


def records_of(engine: Engine, key: str) -> list[dict]:
    return _rows(engine, IdempotencyRecord, IdempotencyRecord.idempotency_key == key)


# --- 盘点 ---


def test_open_submit_and_confirm_record_the_admin(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)

    opened = open_count(client, admin, world)
    assert set(opened) == COUNT_KEYS
    assert (opened["pool_id"], opened["status"], opened["lines"]) == (world.pool_id, "open", [])
    count_id = opened["count_id"]
    row = stored_count(engine, count_id)
    assert row["channel_id"] == world.backoffice_channel_id
    assert row["credential_id"] == admin.account.credential_id
    assert row["actor_ref"] == admin.account.account_id

    key = new_key()
    response = submit(client, admin, count_id, [counted(sku_id, 3)], key)
    submitted = data_of(response)
    [counted_line] = submitted["lines"]
    assert counted_line["sku_id"] == sku_id
    assert (counted_line["shelf_count"], counted_line["d_shelf"]) == (3, 3)
    replay = submit(client, admin, count_id, [counted(sku_id, 3)], key)
    assert replay.headers["Idempotency-Replayed"] == "true"
    assert replay.json() == response.json()

    assert data_of(get(client, admin, count_path(count_id))) == submitted
    ref = opened["count_ref"]
    listed = get(client, admin, f"{COUNTS}?pool_id={world.pool_id}&count_ref={ref}")
    assert data_of(listed) == {"counts": [submitted]}

    body = {"reason_code": REASON, "note": "north aisle"}
    confirmed = data_of(post(client, admin, count_path(count_id, "confirm"), body))
    assert (confirmed["status"], confirmed["reason_code"]) == ("confirmed", REASON)
    [entry] = entries(engine, world.tenant_id)
    assert entry["entry_type"] == "COUNT_ADJUSTMENT"
    assert (entry["sku_id"], entry["stock_balance_delta"]) == (sku_id, 3)
    assert entry["entry_id"] == confirmed["lines"][0]["entry_id"]
    assert_by_admin(entry, world, admin)
    assert entry["actor_role"] == STOCK_ADMIN
    row = stored_count(engine, count_id)
    assert row["confirmed_credential_id"] == admin.account.credential_id
    assert row["confirmed_actor_ref"] == admin.account.account_id


def test_cancel_records_the_admin(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    count_id = open_count(client, admin, world)["count_id"]
    data_of(submit(client, admin, count_id, [counted(sku_id, 1)]))

    cancelled = data_of(post(client, admin, count_path(count_id, "cancel")))
    assert (cancelled["status"], cancelled["lines"]) == ("cancelled", [])
    row = stored_count(engine, count_id)
    assert row["status"] == "cancelled"
    assert row["cancelled_credential_id"] == admin.account.credential_id
    assert row["cancelled_actor_ref"] == admin.account.account_id
    assert count_lines(engine, count_id) == []
    assert entries(engine, world.tenant_id) == []


def test_cancel_with_a_body_is_422(client, engine, setup, admin):
    count_id = open_count(client, admin, setup.world)["count_id"]
    response = post(client, admin, count_path(count_id, "cancel"), {"x": 1})
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"
    assert stored_count(engine, count_id)["status"] == "open"


def test_confirming_a_cancelled_count_is_rejected_as_in_v1(client, engine, setup, admin):
    count_id = open_count(client, admin, setup.world)["count_id"]
    data_of(post(client, admin, count_path(count_id, "cancel")))
    response = post(client, admin, count_path(count_id, "confirm"), {"reason_code": REASON})
    error = error_of(response, 409)
    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"status": "cancelled"}


def test_the_ref_list_needs_the_pool_id(client, engine, setup, admin):
    world = setup.world
    opened = open_count(client, admin, world)
    ref = opened["count_ref"]
    for query, parameter in (
        (f"count_ref={ref}", "pool_id"),
        (f"pool_id={world.pool_id}", "count_ref"),
        (f"pool_id={world.pool_id}&count_ref=bad ref", "count_ref"),
        (f"pool_id={world.pool_id}&pool_id={world.pool_id}&count_ref={ref}", "pool_id"),
    ):
        error = error_of(get(client, admin, f"{COUNTS}?{query}"), 422)
        assert error["code"] == "INVALID_REQUEST", query
        assert error["details"] == {"parameter": parameter}, query
    unknown = get(client, admin, f"{COUNTS}?pool_id={world.pool_id}&count_ref={ref}&x=1")
    assert error_of(unknown, 422)["code"] == "INVALID_REQUEST"

    missing = get(client, admin, f"{COUNTS}?pool_id={world.pool_id}&count_ref={new_ref()}")
    assert data_of(missing) == {"counts": []}


def test_another_tenants_count_looks_missing(client, engine, setup, admin, other_admin):
    world, other = setup.world, setup.other
    sku_id = add_sku(engine, world.tenant_id)
    count_id = open_count(client, other_admin, other)["count_id"]

    viewed = get(client, admin, count_path(count_id))
    missing = get(client, admin, count_path("cnt_missing"))
    assert error_of(viewed, 404) == error_of(missing, 404)
    assert error_of(viewed, 404)["code"] == "COUNT_NOT_FOUND"
    assert event_types(engine, viewed) == [CROSS_TENANT]

    for action, body in (
        ("submit", {"skus": [counted(sku_id, 1)]}),
        ("confirm", {"reason_code": REASON}),
        ("cancel", None),
    ):
        response = post(client, admin, count_path(count_id, action), body)
        assert error_of(response, 404)["code"] == "COUNT_NOT_FOUND", action
        assert event_types(engine, response) == [CROSS_TENANT], action
    assert stored_count(engine, count_id)["status"] == "open"
    assert count_lines(engine, count_id) == []

    opened = post(client, admin, COUNTS, {"pool_id": other.pool_id, "count_ref": new_ref()})
    assert error_of(opened, 404)["code"] == "POOL_NOT_FOUND"
    assert event_types(engine, opened) == [CROSS_TENANT]
    listed = get(client, admin, f"{COUNTS}?pool_id={other.pool_id}&count_ref={new_ref()}")
    assert error_of(listed, 404)["code"] == "POOL_NOT_FOUND"


# --- 提交实数前的收件箱检查 ---


def assert_held_back(client, engine, admin, count_id: str, skus: list, sku_ids: list) -> None:
    """提交得 409 INBOX_NOT_DRAINED：盘点单没有变化，也没有幂等记录。"""
    before = stored_count(engine, count_id), count_lines(engine, count_id)
    key = new_key()
    error = error_of(submit(client, admin, count_id, skus, key), 409)
    assert error["code"] == "INBOX_NOT_DRAINED"
    assert error["details"] == {"sku_ids": sku_ids}
    assert (stored_count(engine, count_id), count_lines(engine, count_id)) == before
    assert records_of(engine, key) == []


def test_an_unprocessed_event_on_an_existing_order_holds_the_submission(
    client, engine, setup, admin
):
    world = setup.world
    first, second, untouched = (add_sku(engine, world.tenant_id) for _ in range(3))
    count_id = open_count(client, admin, world)["count_id"]
    add_event(engine, world, add_order(engine, world, second))
    add_event(engine, world, add_order(engine, world, first))

    skus = [counted(second, 2), counted(first, 1), counted(untouched, 4)]
    assert_held_back(client, engine, admin, count_id, skus, sorted([first, second]))


def test_an_event_without_its_order_is_resolved_through_the_listing(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    add_listing(engine, world, sku_id, "item-1")
    count_id = open_count(client, admin, world)["count_id"]
    add_event(
        engine, world, f"order-{uuid4().hex}", action="created", payload=created_payload("item-1")
    )

    assert_held_back(client, engine, admin, count_id, [counted(sku_id, 1)], [sku_id])


def test_an_event_on_an_inactive_platform_channel_still_holds(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    count_id = open_count(client, admin, world)["count_id"]
    add_event(engine, world, add_order(engine, world, sku_id))
    with engine.begin() as db:
        channel = SalesChannel.channel_id == world.channel_id
        db.execute(update(SalesChannel).where(channel).values(status="inactive"))

    assert_held_back(client, engine, admin, count_id, [counted(sku_id, 1)], [sku_id])


def test_other_events_do_not_hold_the_submission(client, engine, setup, admin):
    world = setup.world
    sku_id, other_sku = add_sku(engine, world.tenant_id), add_sku(engine, world.tenant_id)
    count_id = open_count(client, admin, world)["count_id"]
    # 已处理的事件。
    add_event(engine, world, add_order(engine, world, sku_id), applied=True)
    # 涉及别的 SKU 的事件：已有订单的与经平台商品解析的。
    add_event(engine, world, add_order(engine, world, other_sku))
    add_listing(engine, world, other_sku, "item-other")
    add_event(
        engine,
        world,
        f"order-{uuid4().hex}",
        action="created",
        payload=created_payload("item-other"),
    )
    # 平台商品已停用，解析不到。
    add_listing(engine, world, sku_id, "item-old", status="inactive")
    add_event(
        engine, world, f"order-{uuid4().hex}", action="created", payload=created_payload("item-old")
    )
    # 别的池的入口上的事件。
    annex = add_second_pool(engine, world)
    add_event(engine, world, add_order(engine, world, sku_id, annex), channel_id=annex)

    data = data_of(submit(client, admin, count_id, [counted(sku_id, 2)]))
    assert [submitted["sku_id"] for submitted in data["lines"]] == [sku_id]
    assert len(count_lines(engine, count_id)) == 1


def test_the_inbox_check_comes_after_the_body_and_the_count(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    count_id = open_count(client, admin, world)["count_id"]
    add_event(engine, world, add_order(engine, world, sku_id))

    invalid = submit(client, admin, count_id, [counted(sku_id, -1)])
    assert error_of(invalid, 422)["code"] == "INVALID_REQUEST"
    missing = submit(client, admin, "cnt_missing", [counted(sku_id, 1)])
    assert error_of(missing, 404)["code"] == "COUNT_NOT_FOUND"


# --- 余额、流水与池 ---


def test_balances_have_the_v1_shape(client, engine, setup, admin):
    world = setup.world
    sku_id, unseen = add_sku(engine, world.tenant_id), add_sku(engine, world.tenant_id)
    data_of(post(client, admin, RECEIPTS, receipt_body(world, [line(sku_id, 4)])), 201)

    response = get(client, admin, f"{BALANCES}?pool_id={world.pool_id}&sku_ids={unseen},{sku_id}")
    balances = data_of(response)["balances"]
    assert [balance["sku_id"] for balance in balances] == sorted([sku_id, unseen])
    for balance in balances:
        assert set(balance) == BALANCE_KEYS
    [booked] = [balance for balance in balances if balance["sku_id"] == sku_id]
    assert (booked["stock_balance"], booked["available"], booked["balance_version"]) == (4, 4, 1)

    error = error_of(get(client, admin, f"{BALANCES}?pool_id={world.pool_id}"), 422)
    assert error["details"] == {"parameter": "sku_ids"}


def test_ledger_pages_with_the_v1_cursor(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    first = data_of(post(client, admin, RECEIPTS, receipt_body(world, [line(sku_id, 2)])), 201)
    second = data_of(post(client, admin, RECEIPTS, receipt_body(world, [line(sku_id, 3)])), 201)
    base = f"{LEDGER}?pool_id={world.pool_id}&sku_id={sku_id}"

    page = data_of(get(client, admin, f"{base}&limit=1"))
    assert set(page) == {"entries", "next_cursor"}
    assert [entry["entry_id"] for entry in page["entries"]] == [first["lines"][0]["entry_id"]]
    cursor = page["next_cursor"]
    assert cursor is not None
    page = data_of(get(client, admin, f"{base}&limit=1&after={cursor}"))
    assert [entry["entry_id"] for entry in page["entries"]] == [second["lines"][0]["entry_id"]]
    last = page["next_cursor"]
    page = data_of(get(client, admin, f"{base}&after={last}"))
    assert page == {"entries": [], "next_cursor": last}

    missing = get(client, admin, f"{LEDGER}?pool_id={world.pool_id}&sku_id=sku_missing")
    assert error_of(missing, 404)["code"] == "SKU_NOT_FOUND"
    invalid = get(client, admin, f"{base}&limit=0")
    assert error_of(invalid, 422)["details"] == {"parameter": "limit"}


def test_pool_has_the_v1_shape(client, engine, setup, admin):
    world = setup.world
    data = data_of(get(client, admin, pool_path(world.pool_id)))
    assert set(data) == POOL_KEYS
    assert (data["pool_id"], data["status"]) == (world.pool_id, "live")
    assert data["went_live_at"] is not None


def test_another_tenants_pool_and_sku_look_missing(client, engine, setup, admin):
    world, other = setup.world, setup.other
    sku_id = add_sku(engine, world.tenant_id)
    other_sku = add_sku(engine, other.tenant_id)
    for path in (
        pool_path(other.pool_id),
        f"{BALANCES}?pool_id={other.pool_id}&sku_ids={sku_id}",
        f"{LEDGER}?pool_id={other.pool_id}&sku_id={sku_id}",
    ):
        response = get(client, admin, path)
        assert error_of(response, 404)["code"] == "POOL_NOT_FOUND", path
        assert event_types(engine, response) == [CROSS_TENANT], path
    missing = get(client, admin, pool_path("pool_missing"))
    assert error_of(missing, 404) == error_of(get(client, admin, pool_path(other.pool_id)), 404)

    response = get(client, admin, f"{LEDGER}?pool_id={world.pool_id}&sku_id={other_sku}")
    assert error_of(response, 404)["code"] == "SKU_NOT_FOUND"
    assert event_types(engine, response) == [CROSS_TENANT]


# --- 不变量自查 ---


def test_invariants_cover_only_the_admins_tenant(client, engine, setup, admin):
    world, other = setup.world, setup.other
    sku_id = add_sku(engine, world.tenant_id)
    other_sku = add_sku(engine, other.tenant_id)
    # 余额行直接写数、不写流水：两个租户各一项违反。
    set_allocation(engine, world, sku_id, stock_balance=5)
    set_allocation(engine, other, other_sku, stock_balance=5)

    data = data_of(get(client, admin, INVARIANTS))
    assert set(data) == INVARIANT_KEYS
    assert data["ok"] is False
    assert data["violation_count"] == len(data["violations"]) > 0
    assert {violation["pool_id"] for violation in data["violations"]} == {world.pool_id}
    assert {violation["sku_id"] for violation in data["violations"]} == {sku_id}

    error = error_of(get(client, admin, f"{INVARIANTS}?x=1"), 422)
    assert error["code"] == "INVALID_REQUEST"


def test_invariants_are_ok_for_a_clean_tenant(client, engine, setup, admin):
    data = data_of(get(client, admin, INVARIANTS))
    assert (data["ok"], data["violation_count"], data["violations"]) == (True, 0, [])


# --- 登录与后台开关 ---


def test_the_reads_need_a_session(client, setup):
    world = setup.world
    for path in (
        INVARIANTS,
        pool_path(world.pool_id),
        f"{BALANCES}?pool_id={world.pool_id}&sku_ids=sku_x",
        f"{COUNTS}/cnt_x",
    ):
        assert client.get(path).status_code == 401, path


def test_the_paths_are_404_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        for method, path in (
            ("POST", COUNTS),
            ("GET", COUNTS),
            ("GET", count_path("cnt_x")),
            ("POST", count_path("cnt_x", "submit")),
            ("POST", count_path("cnt_x", "confirm")),
            ("POST", count_path("cnt_x", "cancel")),
            ("GET", BALANCES),
            ("GET", LEDGER),
            ("GET", pool_path("pool_x")),
            ("GET", INVARIANTS),
        ):
            response = client.request(method, path, json={})
            assert response.status_code == 404, (method, path)
    finally:
        app.state.engine.dispose()
