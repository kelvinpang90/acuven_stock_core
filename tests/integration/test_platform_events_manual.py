"""平台事件执行器的人工路径：后台登记（契约 §5.10“后台的人工操作”、引用格式第 3 条，
Q-98、Q-100）。

先取订单锁、同一事务写收件箱并处理，按提交键去重；情形表逐行；“平台没有给 ID”的 m<n> 引用
与可能重复；处理中出错整笔回滚；四个 Core 命令的操作主体是登记的管理员。

在真 MySQL 上跑。每个测试用 platform_fixtures 建自己的租户（连接为人工模式），
结束时在 finally 里 purge_tenant 删掉它的全部行。
"""

import hashlib
import json
from collections.abc import Iterator
from uuid import uuid4

import pytest
from sqlalchemy import Engine, insert, select, text
from sqlalchemy.exc import SQLAlchemyError

from app.domain.ids import new_id
from app.domain.platform_events import order_lock_name, order_ref
from app.models.inventory import LedgerEntry, StockBalance
from app.models.orders import OrderDocument, OrderLine, Reservation
from app.models.platform import (
    ChannelAllocation,
    PlatformEvent,
    PlatformOrder,
    PlatformOrderLine,
)
from app.services import platform_events
from app.services.platform_events import ManualRejected, ManualResult, process_manual_event
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_admin,
    add_listing,
    add_sku,
    create_world,
    purge_tenant,
    set_allocation,
)

TTL = 900
T1 = "2026-11-27T08:00:00Z"
T2 = "2026-11-27T09:00:00Z"
T3 = "2026-11-27T10:00:00Z"
T4 = "2026-11-27T11:00:00Z"
ACTOR_REF = "admin-7"
ACTOR_ROLE = "stock_admin"


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def world(engine: Engine) -> Iterator[PlatformWorld]:
    built = create_world(engine, mode="manual")
    try:
        yield built
    finally:
        purge_tenant(engine, built.tenant_id)


@pytest.fixture
def admin(engine: Engine, world: PlatformWorld) -> str:
    return add_admin(engine, world)


# --- 造数与观察 ---


def new_order_id() -> str:
    return f"2611{uuid4().hex[:10].upper()}"


def new_key() -> str:
    return f"key-{uuid4().hex}"


def line(platform_line_id: str, platform_item_id: str, quantity: int) -> dict:
    return {
        "platform_line_id": platform_line_id,
        "platform_item_id": platform_item_id,
        "platform_model_id": "-",
        "quantity": quantity,
    }


def created(*lines: dict) -> dict:
    return {"lines": list(lines), "platform_time": T1}


def shipped(package_id: str | None, *pairs: tuple[str, int], platform_time: str = T3) -> dict:
    """各项为 (platform_line_id, 这个包裹里的件数)；package_id 为 None 时不带。"""
    lines = [{"platform_line_id": line_id, "quantity": quantity} for line_id, quantity in pairs]
    payload: dict = {"lines": lines, "platform_time": platform_time}
    if package_id is not None:
        payload["package_id"] = package_id
    return payload


def returned(return_id: str, *lines: tuple[str, int, int]) -> dict:
    """各项为 (platform_line_id, 可售件数, 不可售件数)。"""
    return {
        "return_id": return_id,
        "lines": [
            {
                "platform_line_id": line_id,
                "sellable_quantity": sellable,
                "unsellable_quantity": unsellable,
            }
            for line_id, sellable, unsellable in lines
        ],
        "platform_time": T4,
    }


def hash_of(payload: dict) -> str:
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()


def register(
    engine: Engine,
    world: PlatformWorld,
    admin: str,
    order_id: str,
    action: str,
    payload: dict,
    *,
    key: str | None = None,
    request_hash: str | None = None,
    no_platform_id: bool = False,
    confirm: bool = False,
) -> ManualResult:
    return process_manual_event(
        engine,
        tenant_id=world.tenant_id,
        channel_id=world.channel_id,
        platform_order_id=order_id,
        action=action,
        payload=payload,
        manual_key=key or new_key(),
        request_hash=request_hash or hash_of(payload),
        credential_id=admin,
        actor_ref=ACTOR_REF,
        actor_role=ACTOR_ROLE,
        no_platform_id=no_platform_id,
        confirm_possible_duplicate=confirm,
        reservation_ttl_seconds=TTL,
    )


def rejected(engine: Engine, world: PlatformWorld, *args, **kwargs) -> ManualRejected:
    """登记被拒：返回 ManualRejected，并断言什么也没写。"""
    before = everything(engine, world)
    with pytest.raises(ManualRejected) as caught:
        register(engine, world, *args, **kwargs)
    assert everything(engine, world) == before
    return caught.value


def insert_event(
    engine: Engine,
    world: PlatformWorld,
    order_id: str,
    action: str,
    payload: dict,
    *,
    source: str,
    credential_id: str,
    applied: bool,
) -> str:
    """直接插入收件箱一行（applied 为真时记 ignored）；返回 event_row_id。"""
    event_row_id = new_id("pev")
    key = new_key()
    manual = source == "manual"
    with engine.begin() as db:
        db.execute(
            insert(PlatformEvent).values(
                event_row_id=event_row_id,
                tenant_id=world.tenant_id,
                channel_id=world.channel_id,
                platform_order_id=order_id,
                platform_line_id="",
                action=action,
                event_key=key,
                source=source,
                payload=payload,
                manual_key=key if manual else None,
                request_hash=hash_of(payload) if manual else None,
                received_at=text("CURRENT_TIMESTAMP(6)"),
                applied_at=text("CURRENT_TIMESTAMP(6)") if applied else None,
                result="ignored" if applied else None,
                credential_id=credential_id,
            )
        )
    return event_row_id


def _rows(engine: Engine, model, *criteria) -> list[dict]:
    table = model.__table__
    statement = select(*table.columns).where(*criteria).order_by(*table.primary_key.columns)
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def events_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformEvent, PlatformEvent.tenant_id == world.tenant_id)


def event_row(engine: Engine, world: PlatformWorld, event_row_id: str) -> dict:
    [row] = _rows(
        engine,
        PlatformEvent,
        PlatformEvent.tenant_id == world.tenant_id,
        PlatformEvent.event_row_id == event_row_id,
    )
    return row


def platform_order(engine: Engine, world: PlatformWorld, order_id: str) -> dict:
    [row] = _rows(
        engine,
        PlatformOrder,
        PlatformOrder.tenant_id == world.tenant_id,
        PlatformOrder.platform_order_id == order_id,
    )
    return row


def amounts(engine: Engine, world: PlatformWorld, sku_id: str) -> tuple:
    """world 入口上这个 SKU 的 (quota, pending)。"""
    [row] = _rows(
        engine,
        ChannelAllocation,
        ChannelAllocation.tenant_id == world.tenant_id,
        ChannelAllocation.channel_id == world.channel_id,
        ChannelAllocation.sku_id == sku_id,
    )
    return row["quota"], row["pending"]


def balance(engine: Engine, world: PlatformWorld, sku_id: str) -> tuple:
    """stock_balance / reserved / unavailable / paid_pending_dispatch。"""
    [row] = _rows(
        engine,
        StockBalance,
        StockBalance.tenant_id == world.tenant_id,
        StockBalance.sku_id == sku_id,
    )
    return (
        row["stock_balance"],
        row["reserved"],
        row["unavailable"],
        row["paid_pending_dispatch"],
    )


def core_line(engine: Engine, world: PlatformWorld) -> dict:
    [row] = _rows(engine, OrderLine, OrderLine.tenant_id == world.tenant_id)
    return row


def documents_of(engine: Engine, world: PlatformWorld, document_type: str) -> list[dict]:
    return _rows(
        engine,
        OrderDocument,
        OrderDocument.tenant_id == world.tenant_id,
        OrderDocument.document_type == document_type,
    )


def ledger_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, LedgerEntry, LedgerEntry.tenant_id == world.tenant_id)


def everything(engine: Engine, world: PlatformWorld) -> tuple:
    """这个租户的收件箱、平台订单与订单行、配额行、余额行、预留、Core 订单行、单据与流水。"""
    models = (
        PlatformEvent,
        PlatformOrder,
        PlatformOrderLine,
        ChannelAllocation,
        StockBalance,
        Reservation,
        OrderLine,
        OrderDocument,
        LedgerEntry,
    )
    return tuple(_rows(engine, model, model.tenant_id == world.tenant_id) for model in models)


def mapped_sku(engine: Engine, world: PlatformWorld, **values) -> tuple[str, str]:
    """一个 SKU、挂在 world 入口上的平台商品与配额行；返回 (sku_id, platform_item_id)。"""
    sku_id, item_id = add_sku(engine, world.tenant_id), f"item-{uuid4().hex[:12]}"
    add_listing(engine, world, sku_id, item_id)
    set_allocation(engine, world, sku_id, **values)
    return sku_id, item_id


def committed_order(engine: Engine, world: PlatformWorld, admin: str, *lines: dict) -> str:
    """人工登记了 created 与 ready_to_ship、已确认的新订单，返回平台订单号。"""
    order_id = new_order_id()
    register(engine, world, admin, order_id, "created", created(*lines))
    result = register(engine, world, admin, order_id, "ready_to_ship", {"platform_time": T2})
    assert (result.result, result.result_code) == ("applied", None)
    assert platform_order(engine, world, order_id)["stage"] == "committed"
    return order_id


def ref_of(world: PlatformWorld, order_id: str) -> str:
    return order_ref(world.platform, world.platform_shop_id, order_id)


def actor_of(row: dict, prefix: str = "") -> tuple:
    """一行上的操作主体：(credential_id, actor_ref, actor_role)。"""
    return row[f"{prefix}credential_id"], row[f"{prefix}actor_ref"], row[f"{prefix}actor_role"]


def invalid_field(error: ManualRejected) -> str:
    """422 INVALID_REQUEST 的 details.field。"""
    assert (error.status, error.code) == (422, "INVALID_REQUEST")
    return error.details["field"]


# --- §5.10 例子第 1 种，人工登记 ---


def test_registering_created_ready_and_shipped_books_like_example_one(engine, world, admin):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = new_order_id()
    keys = [new_key() for _ in range(3)]

    placed = created(line("L-1", item_id, 2))
    first = register(engine, world, admin, order_id, "created", placed, key=keys[0])
    assert (first.replayed, first.result, first.result_code) == (False, "applied", None)
    order = platform_order(engine, world, order_id)
    assert first.platform_order_row_id == order["platform_order_row_id"]
    assert amounts(engine, world, sku_id) == (8, 2)

    ready = {"platform_time": T2}
    second = register(engine, world, admin, order_id, "ready_to_ship", ready, key=keys[1])
    assert (second.result, second.result_code) == ("applied", None)
    assert amounts(engine, world, sku_id) == (8, 0)
    assert balance(engine, world, sku_id) == (18, 0, 0, 2)
    assert platform_order(engine, world, order_id)["stage"] == "committed"

    package = shipped("PKG-A", ("L-1", 2))
    third = register(engine, world, admin, order_id, "shipped", package, key=keys[2])
    assert (third.result, third.result_code) == ("applied", None)
    assert balance(engine, world, sku_id) == (18, 0, 0, 0)
    assert amounts(engine, world, sku_id) == (8, 0)
    assert core_line(engine, world)["dispatched_qty"] == 2

    # 收件箱三行都是 manual、已处理，提交键既是 manual_key 也是 event_key。
    events = {row["event_row_id"]: row for row in events_of(engine, world)}
    results = (first, second, third)
    assert set(events) == {result.event_row_id for result in results}
    for result, key in zip(results, keys, strict=True):
        row = events[result.event_row_id]
        assert row["source"] == "manual"
        assert row["applied_at"] is not None
        assert row["result"] == "applied"
        assert (row["manual_key"], row["event_key"]) == (key, key)
        assert row["platform_line_id"] == ""
        assert row["credential_id"] == admin
        assert row["received_at"] is not None

    # 四个 Core 命令的操作主体是登记的管理员（不是 system 主体）。
    ref = ref_of(world, order_id)
    principal = (admin, ACTOR_REF, ACTOR_ROLE)
    [reservation] = _rows(engine, Reservation, Reservation.tenant_id == world.tenant_id)
    for prefix in ("", "commit_"):
        assert actor_of(reservation, prefix) == principal
        assert reservation[f"{prefix}request_id"] == second.event_row_id
    [document] = documents_of(engine, world, "dispatch")
    assert document["document_ref"] == f"{ref}:d:PKG-A"
    assert actor_of(document) == principal
    entries = ledger_of(engine, world)
    types = sorted(entry["entry_type"] for entry in entries)
    assert types == ["DISPATCH", "RESERVE", "SALE_COMMIT"]
    for entry in entries:
        assert actor_of(entry) == principal
        assert entry["credential_id"] != world.system_credential_id
    requests = {entry["entry_type"]: entry["request_id"] for entry in entries}
    assert requests == {
        "RESERVE": second.event_row_id,
        "SALE_COMMIT": second.event_row_id,
        "DISPATCH": third.event_row_id,
    }


# --- 同一提交键再交 ---


def test_the_same_key_replays_and_another_body_conflicts(engine, world, admin):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = new_order_id()
    key = new_key()
    payload = created(line("L-1", item_id, 2))
    first = register(engine, world, admin, order_id, "created", payload, key=key)
    before = everything(engine, world)

    again = register(engine, world, admin, order_id, "created", payload, key=key)
    assert again == ManualResult(
        replayed=True,
        event_row_id=first.event_row_id,
        result="applied",
        result_code=None,
        platform_order_row_id=first.platform_order_row_id,
    )
    assert everything(engine, world) == before
    assert amounts(engine, world, sku_id) == (8, 2)

    other = created(line("L-1", item_id, 3))
    error = rejected(engine, world, admin, order_id, "created", other, key=key)
    assert (error.status, error.code) == (409, "IDEMPOTENCY_CONFLICT")


# --- 情形表 ---


def test_a_held_order_lock_is_unavailable(engine, world, admin, monkeypatch):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = new_order_id()
    monkeypatch.setattr(platform_events, "ORDER_LOCK_WAIT_SECONDS", 1)
    name = order_lock_name(engine.url.database or "", world.tenant_id, world.channel_id, order_id)
    other = engine.connect()
    try:
        assert other.execute(text("SELECT GET_LOCK(:name, 0)"), {"name": name}).scalar() == 1
        payload = created(line("L-1", item_id, 2))
        error = rejected(engine, world, admin, order_id, "created", payload)
        assert (error.status, error.code) == (503, "UNAVAILABLE")
    finally:
        other.execute(text("SELECT RELEASE_ALL_LOCKS()"))
        other.close()
    assert events_of(engine, world) == []


def test_a_missing_platform_order_is_not_found(engine, world, admin):
    mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = new_order_id()
    error = rejected(engine, world, admin, order_id, "ready_to_ship", {"platform_time": T2})
    assert (error.status, error.code) == (404, "PLATFORM_ORDER_NOT_FOUND")


def test_shipping_before_ready_to_ship_is_a_missing_prior_action(engine, world, admin):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = new_order_id()
    register(engine, world, admin, order_id, "created", created(line("L-1", item_id, 2)))
    error = rejected(engine, world, admin, order_id, "shipped", shipped("PKG-A", ("L-1", 2)))
    assert (error.status, error.code) == (409, "STATE_CONFLICT")
    assert error.details == {"reason": "missing_prior_action", "missing": "ready_to_ship"}


def test_an_order_with_automatic_events_refuses_platform_actions(engine, world, admin):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = committed_order(engine, world, admin, line("L-1", item_id, 3))
    register(engine, world, admin, order_id, "shipped", shipped("PKG-A", ("L-1", 2)))
    insert_event(
        engine,
        world,
        order_id,
        "ready_to_ship",
        {"platform_time": T2},
        source="webhook",
        credential_id=world.system_credential_id,
        applied=True,
    )

    error = rejected(
        engine, world, admin, order_id, "shipped", shipped("PKG-B", ("L-1", 1), platform_time=T4)
    )
    assert (error.status, error.code) == (409, "STATE_CONFLICT")
    assert error.details == {"reason": "auto_events_exist"}

    # 退货验收只能后台登记，不受这一条限制。
    receipt = returned("RT-1", ("L-1", 1, 0))
    result = register(engine, world, admin, order_id, "return_received", receipt)
    assert (result.result, result.result_code) == ("applied", None)
    assert balance(engine, world, sku_id) == (18, 0, 0, 1)


def test_other_unprocessed_events_are_left_for_the_job(engine, world, admin):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = committed_order(engine, world, admin, line("L-1", item_id, 3))
    insert_event(
        engine,
        world,
        order_id,
        "shipped",
        shipped("PKG-A", ("L-1", 1)),
        source="manual",
        credential_id=admin,
        applied=False,
    )
    error = rejected(
        engine, world, admin, order_id, "shipped", shipped("PKG-B", ("L-1", 1), platform_time=T4)
    )
    assert (error.status, error.code) == (409, "STATE_CONFLICT")
    assert error.details == {"reason": "events_pending"}


def test_shipping_a_held_order_waits_for_the_retry(engine, world, admin):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=0)
    order_id = new_order_id()
    register(engine, world, admin, order_id, "created", created(line("L-1", item_id, 2)))
    ready = register(engine, world, admin, order_id, "ready_to_ship", {"platform_time": T2})
    assert ready.result == "held"
    order = platform_order(engine, world, order_id)
    assert order["stage"] == "held"
    assert order["ready_at"] is not None

    error = rejected(engine, world, admin, order_id, "shipped", shipped("PKG-A", ("L-1", 2)))
    assert (error.status, error.code) == (409, "STATE_CONFLICT")
    assert error.details == {"reason": "order_held"}


# --- 平台没有给 ID ---


def test_dispatches_without_platform_id_are_numbered(engine, world, admin):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = committed_order(engine, world, admin, line("L-1", item_id, 5))
    ref = ref_of(world, order_id)

    first = register(
        engine, world, admin, order_id, "shipped", shipped(None, ("L-1", 1)), no_platform_id=True
    )
    assert (first.result, first.result_code) == ("applied", None)
    # 件数不同：不算可能重复。
    second = register(
        engine,
        world,
        admin,
        order_id,
        "shipped",
        shipped(None, ("L-1", 2), platform_time=T4),
        no_platform_id=True,
    )
    assert (second.result, second.result_code) == ("applied", None)
    refs = [document["document_ref"] for document in documents_of(engine, world, "dispatch")]
    assert sorted(refs) == [f"{ref}:d:m1", f"{ref}:d:m2"]
    assert core_line(engine, world)["dispatched_qty"] == 3
    assert balance(engine, world, sku_id) == (15, 0, 0, 2)
    # 收件箱存的 payload 没带包裹 ID。
    assert "package_id" not in event_row(engine, world, first.event_row_id)["payload"]


def test_a_possible_duplicate_needs_a_confirmation(engine, world, admin):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = committed_order(engine, world, admin, line("L-1", item_id, 5))
    ref = ref_of(world, order_id)
    first = register(
        engine, world, admin, order_id, "shipped", shipped(None, ("L-1", 1)), no_platform_id=True
    )

    # 同一平台行、同样件数，平台时间相差 1 小时。
    again = shipped(None, ("L-1", 1), platform_time=T4)
    error = rejected(engine, world, admin, order_id, "shipped", again, no_platform_id=True)
    assert (error.status, error.code) == (409, "POSSIBLE_DUPLICATE")
    listed = {"event_row_id": first.event_row_id, "platform_time": "2026-11-27T10:00:00Z"}
    assert error.details == {"events": [listed]}

    confirmed = register(
        engine, world, admin, order_id, "shipped", again, no_platform_id=True, confirm=True
    )
    assert (confirmed.result, confirmed.result_code) == ("applied", None)
    refs = [document["document_ref"] for document in documents_of(engine, world, "dispatch")]
    assert sorted(refs) == [f"{ref}:d:m1", f"{ref}:d:m2"]
    assert core_line(engine, world)["dispatched_qty"] == 2


def test_the_platform_id_and_the_no_id_choice_go_one_way(engine, world, admin):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = committed_order(engine, world, admin, line("L-1", item_id, 3))

    # 缺包裹 ID 又没勾选。
    without_id = shipped(None, ("L-1", 1))
    error = rejected(engine, world, admin, order_id, "shipped", without_id)
    assert invalid_field(error) == "package_id"
    # 勾选了又带包裹 ID。
    with_id = shipped("PKG-A", ("L-1", 1))
    error = rejected(engine, world, admin, order_id, "shipped", with_id, no_platform_id=True)
    assert invalid_field(error) == "package_id"
    # 缺退款 ID 的已确认之后的取消先于“过期”判断就被拒。
    cancel = {"lines": [{"platform_line_id": "L-1", "cancelled_total": 0}], "platform_time": T3}
    error = rejected(engine, world, admin, order_id, "cancelled", cancel)
    assert invalid_field(error) == "refund_id"
    # 勾选用在不生成单据的动作上。
    other = new_order_id()
    payload = created(line("L-1", item_id, 1))
    error = rejected(engine, world, admin, other, "created", payload, no_platform_id=True)
    assert invalid_field(error) == "no_platform_id"


def test_no_platform_id_is_refused_in_automatic_mode(engine):
    world = create_world(engine)
    try:
        admin = add_admin(engine, world)
        _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
        order_id = committed_order(engine, world, admin, line("L-1", item_id, 3))
        without_id = shipped(None, ("L-1", 1))
        error = rejected(engine, world, admin, order_id, "shipped", without_id, no_platform_id=True)
        assert invalid_field(error) == "no_platform_id"
    finally:
        purge_tenant(engine, world.tenant_id)


def test_a_refund_without_platform_id_restocks_this_refund_quantity(engine, world, admin):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = committed_order(engine, world, admin, line("L-1", item_id, 3))
    assert balance(engine, world, sku_id) == (17, 0, 0, 3)

    cancel = {
        "lines": [{"platform_line_id": "L-1", "cancelled_total": 1, "quantity": 1}],
        "platform_time": T3,
    }
    result = register(engine, world, admin, order_id, "cancelled", cancel, no_platform_id=True)
    assert (result.result, result.result_code) == ("applied", None)
    assert core_line(engine, world)["refund_restocked_qty"] == 1
    assert balance(engine, world, sku_id) == (18, 0, 0, 2)
    [document] = documents_of(engine, world, "refund_restock")
    assert document["document_ref"] == f"{ref_of(world, order_id)}:r:m1"
    assert actor_of(document) == (admin, ACTOR_REF, ACTOR_ROLE)
    # 已确认之后的取消不记 cancelled_qty、不改阶段。
    order = platform_order(engine, world, order_id)
    assert order["stage"] == "committed"
    [row] = _rows(
        engine,
        PlatformOrderLine,
        PlatformOrderLine.tenant_id == world.tenant_id,
        PlatformOrderLine.platform_order_row_id == order["platform_order_row_id"],
    )
    assert row["cancelled_qty"] == 0


# --- 出错 ---


def test_a_failing_statement_rolls_everything_back(engine, world, admin, monkeypatch):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = new_order_id()
    register(engine, world, admin, order_id, "created", created(line("L-1", item_id, 2)))
    before = everything(engine, world)

    def failing(connection, *args):
        connection.execute(text("SELECT * FROM no_such_table_in_this_test"))

    monkeypatch.setattr(platform_events, "_mark_applied", failing)
    with pytest.raises(SQLAlchemyError):
        register(engine, world, admin, order_id, "ready_to_ship", {"platform_time": T2})
    # 预留、确认销售、流水与收件箱行一起回滚。
    assert everything(engine, world) == before
    assert len(events_of(engine, world)) == 1
    assert amounts(engine, world, sku_id) == (8, 2)
