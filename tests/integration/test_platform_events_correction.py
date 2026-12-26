"""平台事件执行器：改正事件与被改正过的数据从另一个来源再到（契约 §5.10“改正事件”、
第 6 步“已确认之后”，Q-104）。

改正交运、退款取消、退货验收与一串改正，扣数之前记了 attention 的取消在确认之后改正，
前提（not_committed、attention_cleared、not_correctable、already_corrected、events_pending，
预建之后被清除待处理标记），内容（payload、单据 ID、cancelled 的 lines、平台没有给 ID 与
可能重复），被改正过的同一份数据经补拉再到记 ignored，同一提交键的去重，订单锁忙时 503。

在真 MySQL 上跑。每个测试用 platform_fixtures 建自己的租户（默认连接为自动模式，
“平台没有给 ID”的用人工模式），结束时在 finally 里 purge_tenant 删掉它的全部行。
为造出已清除待处理标记的订单，直接把 platform_orders 的 attention 与 attention_code 改为空。
"""

from collections.abc import Iterator
from uuid import uuid4

import pytest
from sqlalchemy import Engine, select, text, update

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
from app.services.platform_events import (
    ManualRejected,
    ManualResult,
    RoundResult,
    process_correction,
    process_manual_event,
    process_order,
    record_auto_event,
)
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
OVER = "QUANTITY_EXCEEDS_OUTSTANDING"


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def world(engine: Engine) -> Iterator[PlatformWorld]:
    built = create_world(engine)
    try:
        yield built
    finally:
        purge_tenant(engine, built.tenant_id)


@pytest.fixture
def manual_world(engine: Engine) -> Iterator[PlatformWorld]:
    built = create_world(engine, mode="manual")
    try:
        yield built
    finally:
        purge_tenant(engine, built.tenant_id)


# --- 造数与观察 ---


def new_order_id() -> str:
    return f"2611{uuid4().hex[:10].upper()}"


def new_key() -> str:
    return f"key-{uuid4().hex}"


def new_item_id() -> str:
    return f"item-{uuid4().hex[:12]}"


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


def refunded(refund_id: str, *lines: tuple[str, int, int], platform_time: str = T3) -> dict:
    """各项为 (platform_line_id, cancelled_total, 这次退款的件数)。"""
    return {
        "refund_id": refund_id,
        "lines": [
            {"platform_line_id": line_id, "cancelled_total": total, "quantity": quantity}
            for line_id, total, quantity in lines
        ],
        "platform_time": platform_time,
    }


def returned(return_id: str, *lines: tuple[str, int, int], platform_time: str = T4) -> dict:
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
        "platform_time": platform_time,
    }


def record(
    engine: Engine,
    world: PlatformWorld,
    order_id: str,
    payload: dict,
    *,
    action: str,
    source: str = "webhook",
) -> str:
    """webhook 或补拉写一个事件进收件箱，返回它的 event_row_id。"""
    event_key = f"evt-{uuid4().hex}"
    assert record_auto_event(
        engine, world.tenant_id, world.channel_id, order_id, "", action, event_key, source, payload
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


def register(
    engine: Engine,
    world: PlatformWorld,
    admin: str,
    order_id: str,
    action: str,
    payload: dict,
    *,
    no_platform_id: bool = False,
) -> ManualResult:
    """后台人工登记一个平台事件（造数用）。"""
    return process_manual_event(
        engine,
        tenant_id=world.tenant_id,
        channel_id=world.channel_id,
        platform_order_id=order_id,
        action=action,
        payload=payload,
        manual_key=new_key(),
        request_hash=f"hash-{uuid4().hex}",
        credential_id=admin,
        actor_ref=ACTOR_REF,
        actor_role=ACTOR_ROLE,
        no_platform_id=no_platform_id,
        confirm_possible_duplicate=False,
        reservation_ttl_seconds=TTL,
    )


def correct(
    engine: Engine,
    world: PlatformWorld,
    admin: str,
    order_id: str,
    corrects_event_row_id: str,
    payload: dict,
    *,
    key: str | None = None,
    request_hash: str | None = None,
    no_platform_id: bool = False,
    confirm: bool = False,
    platform_order_row_id: str | None = None,
) -> ManualResult:
    return process_correction(
        engine,
        tenant_id=world.tenant_id,
        platform_order_row_id=platform_order_row_id or row_id_of(engine, world, order_id),
        corrects_event_row_id=corrects_event_row_id,
        payload=payload,
        manual_key=key or new_key(),
        request_hash=request_hash or f"hash-{uuid4().hex}",
        credential_id=admin,
        actor_ref=ACTOR_REF,
        actor_role=ACTOR_ROLE,
        no_platform_id=no_platform_id,
        confirm_possible_duplicate=confirm,
        reservation_ttl_seconds=TTL,
    )


def refused(engine: Engine, world: PlatformWorld, *args, **kwargs) -> ManualRejected:
    """改正被拒：返回 ManualRejected，并断言什么也没写。"""
    before = everything(engine, world)
    with pytest.raises(ManualRejected) as caught:
        correct(engine, world, *args, **kwargs)
    assert everything(engine, world) == before
    return caught.value


def conflict(error: ManualRejected) -> dict:
    """409 STATE_CONFLICT 的 details。"""
    assert (error.status, error.code) == (409, "STATE_CONFLICT")
    return error.details


def invalid(error: ManualRejected) -> str:
    """422 INVALID_REQUEST 的 details.field。"""
    assert (error.status, error.code) == (422, "INVALID_REQUEST")
    return error.details["field"]


def _rows(engine: Engine, model, *criteria) -> list[dict]:
    table = model.__table__
    statement = select(*table.columns).where(*criteria).order_by(*table.primary_key.columns)
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def event_row(engine: Engine, world: PlatformWorld, event_row_id: str) -> dict:
    [row] = _rows(
        engine,
        PlatformEvent,
        PlatformEvent.tenant_id == world.tenant_id,
        PlatformEvent.event_row_id == event_row_id,
    )
    return row


def result_of(engine: Engine, world: PlatformWorld, event_row_id: str) -> tuple:
    row = event_row(engine, world, event_row_id)
    return row["result"], row["result_code"]


def event_id_of(engine: Engine, world: PlatformWorld, order_id: str, action: str) -> str:
    [row] = _rows(
        engine,
        PlatformEvent,
        PlatformEvent.tenant_id == world.tenant_id,
        PlatformEvent.platform_order_id == order_id,
        PlatformEvent.action == action,
    )
    return row["event_row_id"]


def platform_order(engine: Engine, world: PlatformWorld, order_id: str) -> dict:
    [row] = _rows(
        engine,
        PlatformOrder,
        PlatformOrder.tenant_id == world.tenant_id,
        PlatformOrder.platform_order_id == order_id,
    )
    return row


def row_id_of(engine: Engine, world: PlatformWorld, order_id: str) -> str:
    return platform_order(engine, world, order_id)["platform_order_row_id"]


def attention_of(engine: Engine, world: PlatformWorld, order_id: str) -> tuple:
    order = platform_order(engine, world, order_id)
    return order["stage"], order["attention"], order["attention_code"]


def clear_attention(engine: Engine, world: PlatformWorld, order_id: str) -> None:
    """造“已清除待处理标记”：直接把 attention 与 attention_code 改为空。"""
    with engine.begin() as db:
        db.execute(
            update(PlatformOrder)
            .where(
                PlatformOrder.tenant_id == world.tenant_id,
                PlatformOrder.platform_order_id == order_id,
            )
            .values(attention=None, attention_code=None)
        )


def line_amounts(engine: Engine, world: PlatformWorld, order_id: str, line_id: str) -> tuple:
    """(cancelled_qty, quota_taken, quota_returned)。"""
    rows = _rows(
        engine,
        PlatformOrderLine,
        PlatformOrderLine.tenant_id == world.tenant_id,
        PlatformOrderLine.platform_order_row_id == row_id_of(engine, world, order_id),
        PlatformOrderLine.platform_line_id == line_id,
    )
    [row] = rows
    return row["cancelled_qty"], row["quota_taken"], row["quota_returned"]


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


def core_line(engine: Engine, world: PlatformWorld, order_id: str) -> dict:
    """这个平台订单在 Core 的唯一一行订单行（经它的预留找）。"""
    ref = order_ref("shopee", world.platform_shop_id, order_id)
    [reservation] = _rows(
        engine,
        Reservation,
        Reservation.tenant_id == world.tenant_id,
        Reservation.order_ref == ref,
    )
    [row] = _rows(
        engine,
        OrderLine,
        OrderLine.tenant_id == world.tenant_id,
        OrderLine.reservation_id == reservation["reservation_id"],
    )
    return row


def documents_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, OrderDocument, OrderDocument.tenant_id == world.tenant_id)


def ledger_of(engine: Engine, world: PlatformWorld, entry_type: str | None = None) -> list[dict]:
    criteria = [LedgerEntry.tenant_id == world.tenant_id]
    if entry_type is not None:
        criteria.append(LedgerEntry.entry_type == entry_type)
    return _rows(engine, LedgerEntry, *criteria)


def state(engine: Engine, world: PlatformWorld) -> tuple:
    """收件箱之外：平台订单与订单行、配额行、余额行、预留、Core 订单行、单据与流水。"""
    models = (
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


def events_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformEvent, PlatformEvent.tenant_id == world.tenant_id)


def everything(engine: Engine, world: PlatformWorld) -> tuple:
    """这个租户的收件箱与 state 的各表。"""
    return (events_of(engine, world), *state(engine, world))


def mapped_sku(engine: Engine, world: PlatformWorld, **values) -> tuple[str, str]:
    """一个 SKU、挂在 world 入口上的平台商品与配额行；返回 (sku_id, platform_item_id)。"""
    sku_id, item_id = add_sku(engine, world.tenant_id), new_item_id()
    add_listing(engine, world, sku_id, item_id)
    set_allocation(engine, world, sku_id, **values)
    return sku_id, item_id


def committed_order(engine: Engine, world: PlatformWorld, *lines: dict) -> str:
    """webhook 的 created 与 ready_to_ship 处理过、已确认的新订单，返回平台订单号。"""
    order_id = new_order_id()
    record(engine, world, order_id, created(*lines), action="created")
    record(engine, world, order_id, {"platform_time": T2}, action="ready_to_ship")
    assert process(engine, world, order_id) == RoundResult(2)
    assert platform_order(engine, world, order_id)["stage"] == "committed"
    return order_id


def rejected_package(engine: Engine, world: PlatformWorld, order_id: str, payload: dict) -> str:
    """webhook 交运被 Core 以件数超过余量拒绝，返回它的 event_row_id。"""
    original = record(engine, world, order_id, payload, action="shipped")
    assert process(engine, world, order_id) == RoundResult(1)
    assert result_of(engine, world, original) == ("attention", OVER)
    assert attention_of(engine, world, order_id) == ("committed", "core_rejected", OVER)
    return original


def core_calls(monkeypatch) -> list:
    """记下执行器调 Core 单据命令的次数（照常调用）。"""
    real = platform_events.create_order_document
    calls = []

    def spy(connection, context, command):
        calls.append(command)
        return real(connection, context, command)

    monkeypatch.setattr(platform_events, "create_order_document", spy)
    return calls


# --- 改正交运、取消与退货验收 ---


def test_a_package_id_correction_dispatches_and_keeps_the_attention(engine, world):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    original = record(engine, world, order_id, shipped(None, ("L-1", 2)), action="shipped")
    assert process(engine, world, order_id) == RoundResult(1)
    assert result_of(engine, world, original) == ("attention", "missing_platform_id")
    assert attention_of(engine, world, order_id) == ("committed", "missing_platform_id", None)

    key = new_key()
    payload = shipped("PKG-A", ("L-1", 2))
    result = correct(engine, world, admin, order_id, original, payload, key=key)
    assert (result.replayed, result.result, result.result_code) == (False, "applied", None)
    assert result.platform_order_row_id == row_id_of(engine, world, order_id)

    # Core 有对应的发货单与流水，执行身份为管理员、操作者为传入的。
    assert balance(engine, world, sku_id) == (17, 0, 0, 1)
    assert core_line(engine, world, order_id)["dispatched_qty"] == 2
    ref = order_ref("shopee", world.platform_shop_id, order_id)
    [document] = documents_of(engine, world)
    assert (document["document_type"], document["document_ref"]) == ("dispatch", f"{ref}:d:PKG-A")
    assert (document["credential_id"], document["request_id"]) == (admin, result.event_row_id)
    assert (document["actor_ref"], document["actor_role"]) == (ACTOR_REF, ACTOR_ROLE)
    [entry] = ledger_of(engine, world, "DISPATCH")
    assert (entry["source_ref"], entry["request_id"]) == (f"{ref}:d:PKG-A", result.event_row_id)

    row = event_row(engine, world, result.event_row_id)
    assert (row["source"], row["action"], row["platform_line_id"]) == ("manual", "shipped", "")
    assert row["payload"] == payload
    assert (row["event_key"], row["manual_key"]) == (key, key)
    assert row["corrects_event_row_id"] == original
    assert (row["result"], row["result_code"]) == ("applied", None)
    assert row["credential_id"] == admin
    # 改正事件不清除订单的 attention。
    assert attention_of(engine, world, order_id) == ("committed", "missing_platform_id", None)
    assert result_of(engine, world, original) == ("attention", "missing_platform_id")


def test_an_over_quantity_package_is_corrected_with_the_same_package_id(engine, world):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    original = rejected_package(engine, world, order_id, shipped("PKG-A", ("L-1", 4)))
    assert documents_of(engine, world) == []

    # 原事件被拒时没有占用引用：同一个包裹 ID 也能生效。
    result = correct(engine, world, admin, order_id, original, shipped("PKG-A", ("L-1", 2)))
    assert (result.result, result.result_code) == ("applied", None)
    assert balance(engine, world, sku_id) == (17, 0, 0, 1)
    assert core_line(engine, world, order_id)["dispatched_qty"] == 2
    ref = order_ref("shopee", world.platform_shop_id, order_id)
    [document] = documents_of(engine, world)
    assert document["document_ref"] == f"{ref}:d:PKG-A"
    assert attention_of(engine, world, order_id) == ("committed", "core_rejected", OVER)


def test_a_rejected_automatic_refund_is_corrected(engine, world):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    assert amounts(engine, world, sku_id) == (7, 0)
    original = record(engine, world, order_id, refunded("RF-1", ("L-1", 4, 4)), action="cancelled")
    assert process(engine, world, order_id) == RoundResult(1)
    assert result_of(engine, world, original) == ("attention", OVER)
    assert attention_of(engine, world, order_id) == ("committed", "core_rejected", OVER)

    result = correct(engine, world, admin, order_id, original, refunded("RF-1", ("L-1", 1, 1)))
    assert (result.result, result.result_code) == ("applied", None)
    # 退款回库 1 件，Q 照加回规则加回 1。
    assert balance(engine, world, sku_id) == (18, 0, 0, 2)
    assert core_line(engine, world, order_id)["refund_restocked_qty"] == 1
    assert amounts(engine, world, sku_id) == (8, 0)
    assert line_amounts(engine, world, order_id, "L-1") == (0, 3, 1)
    ref = order_ref("shopee", world.platform_shop_id, order_id)
    [document] = documents_of(engine, world)
    assert (document["document_type"], document["document_ref"]) == (
        "refund_restock",
        f"{ref}:r:RF-1",
    )
    assert attention_of(engine, world, order_id) == ("committed", "core_rejected", OVER)
    row = event_row(engine, world, result.event_row_id)
    assert (row["action"], row["corrects_event_row_id"]) == ("cancelled", original)


def test_a_rejected_return_receipt_registered_in_the_backoffice_is_corrected(engine, world):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    record(engine, world, order_id, shipped("PKG-A", ("L-1", 2)), action="shipped")
    assert process(engine, world, order_id) == RoundResult(1)
    assert balance(engine, world, sku_id) == (17, 0, 0, 1)

    # 退货验收只能后台登记：验收 3 件而只交运了 2 件，被 Core 拒绝。
    original = register(
        engine, world, admin, order_id, "return_received", returned("RT-1", ("L-1", 3, 0))
    )
    assert (original.result, original.result_code) == ("attention", OVER)
    assert attention_of(engine, world, order_id) == ("committed", "core_rejected", OVER)

    payload = returned("RT-1", ("L-1", 1, 1))
    result = correct(engine, world, admin, order_id, original.event_row_id, payload)
    assert (result.result, result.result_code) == ("applied", None)
    assert balance(engine, world, sku_id) == (19, 0, 1, 1)
    row = core_line(engine, world, order_id)
    assert (row["returned_sellable_qty"], row["returned_unsellable_qty"]) == (1, 1)
    assert amounts(engine, world, sku_id) == (7, 0)
    ref = order_ref("shopee", world.platform_shop_id, order_id)
    [document] = [doc for doc in documents_of(engine, world) if doc["document_type"] != "dispatch"]
    assert (document["document_type"], document["document_ref"]) == (
        "return_receipt",
        f"{ref}:x:RT-1",
    )
    assert attention_of(engine, world, order_id) == ("committed", "core_rejected", OVER)


def test_a_rejected_correction_can_itself_be_corrected(engine, world):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    # 订单的事件都来自 webhook：改正事件不受 auto_events_exist 限制。
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    original = rejected_package(engine, world, order_id, shipped("PKG-A", ("L-1", 5)))
    clean = (balance(engine, world, sku_id), documents_of(engine, world))

    # 改正事件也被 Core 拒绝：这一行记 attention 与错误码，订单上仍只记第一个原因。
    first = correct(engine, world, admin, order_id, original, shipped("PKG-A", ("L-1", 4)))
    assert (first.result, first.result_code) == ("attention", OVER)
    assert event_row(engine, world, first.event_row_id)["corrects_event_row_id"] == original
    assert attention_of(engine, world, order_id) == ("committed", "core_rejected", OVER)
    assert (balance(engine, world, sku_id), documents_of(engine, world)) == clean

    # 原事件已被改正：再指向它 409 already_corrected，corrected_by 为第一条改正事件。
    error = refused(engine, world, admin, order_id, original, shipped("PKG-A", ("L-1", 2)))
    assert conflict(error) == {"reason": "already_corrected", "corrected_by": first.event_row_id}

    # 指向那条改正事件再改正就能生效。
    second = correct(
        engine, world, admin, order_id, first.event_row_id, shipped("PKG-A", ("L-1", 2))
    )
    assert (second.result, second.result_code) == ("applied", None)
    row = event_row(engine, world, second.event_row_id)
    assert row["corrects_event_row_id"] == first.event_row_id
    assert balance(engine, world, sku_id) == (17, 0, 0, 1)
    assert core_line(engine, world, order_id)["dispatched_qty"] == 2
    assert attention_of(engine, world, order_id) == ("committed", "core_rejected", OVER)


def test_a_cancel_held_before_payment_is_corrected_after_commit(engine, world):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = new_order_id()
    record(engine, world, order_id, created(line("L-1", item_id, 3)), action="created")
    unknown = {"lines": [{"platform_line_id": "L-9", "cancelled_total": 1}], "platform_time": T2}
    original = record(engine, world, order_id, unknown, action="cancelled")
    assert process(engine, world, order_id) == RoundResult(2)
    assert result_of(engine, world, original) == ("attention", "unknown_line")
    assert attention_of(engine, world, order_id) == ("unpaid", "unknown_line", None)

    # 订单确认之前不能改正。
    fix = refunded("RF-1", ("L-1", 1, 1))
    error = refused(engine, world, admin, order_id, original, fix)
    assert conflict(error) == {"reason": "not_committed", "stage": "unpaid"}

    record(engine, world, order_id, {"platform_time": T3}, action="ready_to_ship")
    assert process(engine, world, order_id) == RoundResult(1)
    assert attention_of(engine, world, order_id) == ("committed", "unknown_line", None)
    assert amounts(engine, world, sku_id) == (7, 0)
    assert balance(engine, world, sku_id) == (17, 0, 0, 3)

    # 确认之后照前提表可以改正，照已确认后的取消做退款回库与加回。
    result = correct(engine, world, admin, order_id, original, fix)
    assert (result.result, result.result_code) == ("applied", None)
    assert balance(engine, world, sku_id) == (18, 0, 0, 2)
    assert core_line(engine, world, order_id)["refund_restocked_qty"] == 1
    assert amounts(engine, world, sku_id) == (8, 0)
    assert line_amounts(engine, world, order_id, "L-1") == (0, 3, 1)
    assert attention_of(engine, world, order_id) == ("committed", "unknown_line", None)


# --- 前提 ---


def test_the_preconditions_refuse_and_write_nothing(engine, world):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    applied = record(engine, world, order_id, shipped("PKG-A", ("L-1", 1)), action="shipped")
    assert process(engine, world, order_id) == RoundResult(1)
    assert result_of(engine, world, applied) == ("applied", None)
    rejected = rejected_package(
        engine, world, order_id, shipped("PKG-B", ("L-1", 5), platform_time=T4)
    )
    other_id = committed_order(engine, world, line("L-1", item_id, 1))
    foreign = record(engine, world, other_id, shipped(None, ("L-1", 1)), action="shipped")
    assert process(engine, world, other_id) == RoundResult(1)
    assert result_of(engine, world, foreign) == ("attention", "missing_platform_id")
    creation = event_id_of(engine, world, order_id, "created")
    # 只看动作：把 created 那一行也记成 attention。
    with engine.begin() as db:
        db.execute(
            update(PlatformEvent)
            .where(PlatformEvent.tenant_id == world.tenant_id)
            .where(PlatformEvent.event_row_id == creation)
            .values(result="attention", result_code="unmapped")
        )
    fix = shipped("PKG-B", ("L-1", 2), platform_time=T4)

    # applied 的、别的订单的、created 的与不存在的事件都 not_correctable。
    for target in (applied, foreign, creation, new_id("pev")):
        error = refused(engine, world, admin, order_id, target, fix)
        assert conflict(error) == {"reason": "not_correctable", "event_row_id": target}

    # 订单有未处理的 webhook 事件。
    pending = shipped("PKG-C", ("L-1", 1), platform_time=T4)
    record(engine, world, order_id, pending, action="shipped")
    error = refused(engine, world, admin, order_id, rejected, fix)
    assert conflict(error) == {"reason": "events_pending"}
    assert process(engine, world, order_id) == RoundResult(1)

    # 已清除待处理标记。
    clear_attention(engine, world, order_id)
    error = refused(engine, world, admin, order_id, rejected, fix)
    assert conflict(error) == {"reason": "attention_cleared"}
    assert platform_order(engine, world, order_id)["stage"] == "committed"


def test_an_unpaid_order_is_not_committed(engine, world):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = new_order_id()
    record(engine, world, order_id, created(line("L-1", item_id, 2)), action="created")
    assert process(engine, world, order_id) == RoundResult(1)
    creation = event_id_of(engine, world, order_id, "created")
    error = refused(engine, world, admin, order_id, creation, shipped("PKG-A", ("L-1", 1)))
    assert conflict(error) == {"reason": "not_committed", "stage": "unpaid"}


def test_attention_cleared_after_the_prebuild_rolls_back(engine, world, monkeypatch):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    original = rejected_package(engine, world, order_id, shipped("PKG-A", ("L-1", 4)))
    events_before = events_of(engine, world)
    core_before = (ledger_of(engine, world), documents_of(engine, world))
    balance_before = balance(engine, world, sku_id)

    def clear_elsewhere(connection):
        # 清除待处理标记不取订单锁：第 3 步判过之后、事务里再判之前清空。
        clear_attention(engine, world, order_id)

    monkeypatch.setattr(platform_events, "_between_prepare_and_lock", clear_elsewhere)
    with pytest.raises(ManualRejected) as caught:
        correct(engine, world, admin, order_id, original, shipped("PKG-A", ("L-1", 2)))
    assert conflict(caught.value) == {"reason": "attention_cleared"}
    assert events_of(engine, world) == events_before
    assert (ledger_of(engine, world), documents_of(engine, world)) == core_before
    assert balance(engine, world, sku_id) == balance_before
    assert attention_of(engine, world, order_id) == ("committed", None, None)


# --- 内容 ---


def test_the_payload_is_checked_after_the_preconditions(engine, world):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    package = rejected_package(engine, world, order_id, shipped("PKG-A", ("L-1", 4)))
    refund = record(engine, world, order_id, refunded("RF-1", ("L-1", 4, 4)), action="cancelled")
    assert process(engine, world, order_id) == RoundResult(1)
    assert result_of(engine, world, refund) == ("attention", OVER)

    # 不合这个动作的格式（交运不带 lines；没勾选时取消的行带 quantity 而不带 refund_id）。
    error = refused(engine, world, admin, order_id, package, {"package_id": "PKG-A"})
    assert invalid(error) == "payload"
    no_refund_id = refunded("RF-1", ("L-1", 1, 1))
    del no_refund_id["refund_id"]
    error = refused(engine, world, admin, order_id, refund, no_refund_id)
    assert invalid(error) == "payload"
    # 交运缺包裹 ID。
    error = refused(engine, world, admin, order_id, package, shipped(None, ("L-1", 2)))
    assert invalid(error) == "package_id"
    # 取消不带 lines（带不带 refund_id 都先判 lines）。
    for cancel in ({"refund_id": "RF-1", "platform_time": T3}, {"platform_time": T3}):
        error = refused(engine, world, admin, order_id, refund, cancel)
        assert invalid(error) == "lines"
    # 自动模式下勾选“平台没有给 ID”。
    error = refused(
        engine, world, admin, order_id, package, shipped(None, ("L-1", 2)), no_platform_id=True
    )
    assert invalid(error) == "no_platform_id"
    # 先判状态，再判内容。
    clear_attention(engine, world, order_id)
    error = refused(engine, world, admin, order_id, package, {"package_id": "PKG-A"})
    assert conflict(error) == {"reason": "attention_cleared"}


def test_no_platform_id_in_manual_mode_numbers_and_warns_of_duplicates(engine, manual_world):
    world = manual_world
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = new_order_id()
    register(engine, world, admin, order_id, "created", created(line("L-1", item_id, 3)))
    register(engine, world, admin, order_id, "ready_to_ship", {"platform_time": T2})
    assert platform_order(engine, world, order_id)["stage"] == "committed"
    first = register(
        engine, world, admin, order_id, "shipped", shipped(None, ("L-1", 1)), no_platform_id=True
    )
    assert (first.result, first.result_code) == ("applied", None)
    original = register(engine, world, admin, order_id, "shipped", shipped("PKG-X", ("L-1", 5)))
    assert (original.result, original.result_code) == ("attention", OVER)

    # 勾选时又带了 ID。
    error = refused(
        engine,
        world,
        admin,
        order_id,
        original.event_row_id,
        shipped("PKG-X", ("L-1", 1)),
        no_platform_id=True,
    )
    assert invalid(error) == "package_id"

    # 与已有没 ID 的同一动作件数相同、时间相近：409 POSSIBLE_DUPLICATE。
    fix = shipped(None, ("L-1", 1))
    error = refused(engine, world, admin, order_id, original.event_row_id, fix, no_platform_id=True)
    assert (error.status, error.code) == (409, "POSSIBLE_DUPLICATE")
    assert error.details == {"events": [{"event_row_id": first.event_row_id, "platform_time": T3}]}

    # 确认后照常处理，引用为 m 加数字（改正事件也算这个订单的人工事件）。
    result = correct(
        engine,
        world,
        admin,
        order_id,
        original.event_row_id,
        fix,
        no_platform_id=True,
        confirm=True,
    )
    assert (result.result, result.result_code) == ("applied", None)
    assert core_line(engine, world, order_id)["dispatched_qty"] == 2
    assert balance(engine, world, sku_id) == (17, 0, 0, 1)
    ref = order_ref("shopee", world.platform_shop_id, order_id)
    refs = sorted(document["document_ref"] for document in documents_of(engine, world))
    assert refs == [f"{ref}:d:m1", f"{ref}:d:m2"]
    row = event_row(engine, world, result.event_row_id)
    assert (row["corrects_event_row_id"], row["payload"]) == (original.event_row_id, fix)
    assert attention_of(engine, world, order_id) == ("committed", "core_rejected", OVER)


# --- 被改正过的数据从另一个来源再到 ---


def test_corrected_data_arriving_again_from_a_pull_is_ignored(engine, world, monkeypatch):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    wrong = shipped("PKG-A", ("L-1", 4))
    original = rejected_package(engine, world, order_id, wrong)
    result = correct(engine, world, admin, order_id, original, shipped("PKG-A", ("L-1", 2)))
    assert result.result == "applied"
    before = state(engine, world)

    calls = core_calls(monkeypatch)
    again = record(
        engine, world, order_id, dict(wrong, platform_time=T4), action="shipped", source="pull"
    )
    assert process(engine, world, order_id) == RoundResult(1)
    assert result_of(engine, world, again) == ("ignored", None)
    assert calls == []
    assert state(engine, world) == before


def test_corrected_data_without_a_package_id_is_left_for_the_backoffice(engine, world):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    wrong = shipped(None, ("L-1", 2))
    original = record(engine, world, order_id, wrong, action="shipped")
    assert process(engine, world, order_id) == RoundResult(1)
    result = correct(engine, world, admin, order_id, original, shipped("PKG-A", ("L-1", 2)))
    assert result.result == "applied"
    documents = documents_of(engine, world)

    # 分不出是不是另一个包裹：照常记 attention。
    again = record(
        engine, world, order_id, dict(wrong, platform_time=T4), action="shipped", source="pull"
    )
    assert process(engine, world, order_id) == RoundResult(1)
    assert result_of(engine, world, again) == ("attention", "missing_platform_id")
    assert documents_of(engine, world) == documents
    assert attention_of(engine, world, order_id) == ("committed", "missing_platform_id", None)


def test_other_quantities_after_a_correction_are_processed_as_usual(engine, world, monkeypatch):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    original = rejected_package(engine, world, order_id, shipped("PKG-A", ("L-1", 4)))
    fixed = shipped("PKG-A", ("L-1", 2))
    assert correct(engine, world, admin, order_id, original, fixed).result == "applied"
    before = state(engine, world)

    # 件数与被改正的数据不同：照常调 Core，同一引用同一正文按业务引用返回原结果。
    calls = core_calls(monkeypatch)
    again = record(
        engine, world, order_id, dict(fixed, platform_time=T4), action="shipped", source="pull"
    )
    assert process(engine, world, order_id) == RoundResult(1)
    assert len(calls) == 1
    assert result_of(engine, world, again) == ("ignored", None)
    assert state(engine, world) == before


# --- 去重、锁与参数 ---


def test_the_same_key_is_replayed_and_another_body_conflicts(engine, world):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    original = rejected_package(engine, world, order_id, shipped("PKG-A", ("L-1", 4)))
    key, fixed = new_key(), shipped("PKG-A", ("L-1", 2))
    first = correct(engine, world, admin, order_id, original, fixed, key=key, request_hash="h-1")
    assert (first.replayed, first.result) == (False, "applied")
    before = everything(engine, world)

    again = correct(engine, world, admin, order_id, original, fixed, key=key, request_hash="h-1")
    assert again == ManualResult(
        replayed=True,
        event_row_id=first.event_row_id,
        result="applied",
        result_code=None,
        platform_order_row_id=row_id_of(engine, world, order_id),
    )
    assert everything(engine, world) == before

    other = shipped("PKG-A", ("L-1", 1))
    error = refused(engine, world, admin, order_id, original, other, key=key, request_hash="h-2")
    assert (error.status, error.code) == (409, "IDEMPOTENCY_CONFLICT")


def test_a_held_order_lock_is_unavailable(engine, world, monkeypatch):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    admin = add_admin(engine, world)
    order_id = committed_order(engine, world, line("L-1", item_id, 3))
    original = rejected_package(engine, world, order_id, shipped("PKG-A", ("L-1", 4)))
    monkeypatch.setattr(platform_events, "ORDER_LOCK_WAIT_SECONDS", 1)
    name = order_lock_name(engine.url.database or "", world.tenant_id, world.channel_id, order_id)
    other = engine.connect()
    try:
        assert other.execute(text("SELECT GET_LOCK(:name, 0)"), {"name": name}).scalar() == 1
        error = refused(engine, world, admin, order_id, original, shipped("PKG-A", ("L-1", 2)))
        assert (error.status, error.code) == (503, "UNAVAILABLE")
    finally:
        other.execute(text("SELECT RELEASE_ALL_LOCKS()"))
        other.close()


def test_an_unknown_order_is_not_found(engine, world):
    admin = add_admin(engine, world)
    error = refused(
        engine,
        world,
        admin,
        "unused",
        new_id("pev"),
        shipped("PKG-A", ("L-1", 1)),
        platform_order_row_id=new_id("pfo"),
    )
    assert (error.status, error.code) == (404, "PLATFORM_ORDER_NOT_FOUND")


@pytest.mark.parametrize(
    "overrides",
    [
        {"no_platform_id": 1},
        {"confirm_possible_duplicate": None},
        {"corrects_event_row_id": ""},
        {"manual_key": ""},
        {"actor_role": None},
    ],
)
def test_malformed_arguments_are_a_caller_defect(engine, world, overrides):
    arguments = {
        "tenant_id": world.tenant_id,
        "platform_order_row_id": new_id("pfo"),
        "corrects_event_row_id": new_id("pev"),
        "payload": shipped("PKG-A", ("L-1", 1)),
        "manual_key": new_key(),
        "request_hash": "hash",
        "credential_id": world.system_credential_id,
        "actor_ref": ACTOR_REF,
        "actor_role": ACTOR_ROLE,
        "no_platform_id": False,
        "confirm_possible_duplicate": False,
        "reservation_ttl_seconds": TTL,
    }
    with pytest.raises(ValueError):
        process_correction(engine, **{**arguments, **overrides})
