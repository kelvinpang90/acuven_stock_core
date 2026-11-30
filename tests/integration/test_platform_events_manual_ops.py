"""平台事件执行器：后台对待处理单的操作（契约 §8.6 第 2 条、§5.10“后台的人工操作”、
§3.2 held_order_closed）。

待处理重试、映射补上后继续处理与关闭平台已取消的待处理单：各操作的前提与结果，
未处理事件里被判 blocked 的在重试与继续处理时不算、关闭时算，同一提交键的去重，订单锁忙时 503。

在真 MySQL 上跑。每个测试用 platform_fixtures 建自己的租户（连接为人工模式），
结束时在 finally 里 purge_tenant 删掉它的全部行。
"""

from collections.abc import Iterator
from uuid import uuid4

import pytest
from sqlalchemy import Engine, insert, select, text, update

from app.domain.ids import new_id
from app.domain.platform_events import order_lock_name
from app.models.inventory import LedgerEntry, StockBalance
from app.models.orders import OrderDocument, OrderLine, Reservation
from app.models.platform import (
    ChannelAllocation,
    PlatformEvent,
    PlatformOrder,
    PlatformOrderLine,
)
from app.models.platform_ops import PlatformOpsLog
from app.services import platform_events
from app.services.platform_events import (
    ManualRejected,
    ManualResult,
    RoundResult,
    process_held_operation,
    process_manual_event,
    process_order,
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


def shipped(package_id: str, *pairs: tuple[str, int]) -> dict:
    lines = [{"platform_line_id": line_id, "quantity": quantity} for line_id, quantity in pairs]
    return {"package_id": package_id, "lines": lines, "platform_time": T3}


def register(
    engine: Engine, world: PlatformWorld, admin: str, order_id: str, action: str, payload: dict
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
        no_platform_id=False,
        confirm_possible_duplicate=False,
        reservation_ttl_seconds=TTL,
    )


def operate(
    engine: Engine,
    world: PlatformWorld,
    admin: str,
    platform_order_row_id: str,
    operation: str,
    *,
    key: str | None = None,
    request_hash: str | None = None,
) -> ManualResult:
    return process_held_operation(
        engine,
        tenant_id=world.tenant_id,
        platform_order_row_id=platform_order_row_id,
        operation=operation,
        manual_key=key or new_key(),
        request_hash=request_hash or f"{operation}:{platform_order_row_id}",
        credential_id=admin,
        actor_ref=ACTOR_REF,
        actor_role=ACTOR_ROLE,
        reservation_ttl_seconds=TTL,
    )


def refused(engine: Engine, world: PlatformWorld, *args, **kwargs) -> ManualRejected:
    """操作被拒：返回 ManualRejected，并断言什么也没写。"""
    before = everything(engine, world)
    with pytest.raises(ManualRejected) as caught:
        operate(engine, world, *args, **kwargs)
    assert everything(engine, world) == before
    return caught.value


def conflict(error: ManualRejected) -> dict:
    """409 STATE_CONFLICT 的 details。"""
    assert (error.status, error.code) == (409, "STATE_CONFLICT")
    return error.details


def insert_event(
    engine: Engine,
    world: PlatformWorld,
    order_id: str,
    action: str,
    payload: dict,
    *,
    applied: bool,
) -> str:
    """直接插入收件箱一行 webhook 事件（applied 为真时记 ignored）；返回 event_row_id。"""
    event_row_id = new_id("pev")
    with engine.begin() as db:
        db.execute(
            insert(PlatformEvent).values(
                event_row_id=event_row_id,
                tenant_id=world.tenant_id,
                channel_id=world.channel_id,
                platform_order_id=order_id,
                platform_line_id="",
                action=action,
                event_key=f"evt-{uuid4().hex}",
                source="webhook",
                payload=payload,
                received_at=text("CURRENT_TIMESTAMP(6)"),
                applied_at=text("CURRENT_TIMESTAMP(6)") if applied else None,
                result="ignored" if applied else None,
                credential_id=world.system_credential_id,
            )
        )
    return event_row_id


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


def order_lines(engine: Engine, world: PlatformWorld, order_id: str) -> dict[str, dict]:
    rows = _rows(
        engine,
        PlatformOrderLine,
        PlatformOrderLine.tenant_id == world.tenant_id,
        PlatformOrderLine.platform_order_row_id == row_id_of(engine, world, order_id),
    )
    return {row["platform_line_id"]: row for row in rows}


def allocation(engine: Engine, world: PlatformWorld, sku_id: str) -> dict:
    [row] = _rows(
        engine,
        ChannelAllocation,
        ChannelAllocation.tenant_id == world.tenant_id,
        ChannelAllocation.channel_id == world.channel_id,
        ChannelAllocation.sku_id == sku_id,
    )
    return row


def amounts(engine: Engine, world: PlatformWorld, sku_id: str) -> tuple:
    """world 入口上这个 SKU 的 (quota, pending)。"""
    row = allocation(engine, world, sku_id)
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


def set_stock(engine: Engine, world: PlatformWorld, sku_id: str, stock_balance: int) -> None:
    """直接改余额行的 stock_balance（补货，不写流水）。"""
    with engine.begin() as db:
        db.execute(
            update(StockBalance)
            .where(StockBalance.tenant_id == world.tenant_id, StockBalance.sku_id == sku_id)
            .values(stock_balance=stock_balance)
        )


def reservations_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, Reservation, Reservation.tenant_id == world.tenant_id)


def core_lines_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, OrderLine, OrderLine.tenant_id == world.tenant_id)


def ledger_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, LedgerEntry, LedgerEntry.tenant_id == world.tenant_id)


def core_state(engine: Engine, world: PlatformWorld) -> tuple:
    """Core 一侧：预留、订单行与流水。"""
    return reservations_of(engine, world), core_lines_of(engine, world), ledger_of(engine, world)


def ops_log_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def everything(engine: Engine, world: PlatformWorld) -> tuple:
    """这个租户的收件箱、平台订单与订单行、配额行、余额行、预留、Core 订单行、单据、流水
    与运营日志。
    """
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
        PlatformOpsLog,
    )
    return tuple(_rows(engine, model, model.tenant_id == world.tenant_id) for model in models)


def mapped_sku(engine: Engine, world: PlatformWorld, **values) -> tuple[str, str]:
    """一个 SKU、挂在 world 入口上的平台商品与配额行；返回 (sku_id, platform_item_id)。"""
    sku_id, item_id = add_sku(engine, world.tenant_id), new_item_id()
    add_listing(engine, world, sku_id, item_id)
    set_allocation(engine, world, sku_id, **values)
    return sku_id, item_id


def map_item(engine: Engine, world: PlatformWorld, item_id: str, **values) -> str:
    """给一个还没有平台商品的平台商品 ID 挂上新 SKU 与配额行；返回 sku_id。"""
    sku_id = add_sku(engine, world.tenant_id)
    add_listing(engine, world, sku_id, item_id)
    set_allocation(engine, world, sku_id, **values)
    return sku_id


def short_order(engine: Engine, world: PlatformWorld, admin: str) -> tuple[str, str]:
    """待发货因库存不足进 held 的订单（一行 2 件，可用 1 件）；返回 (平台订单号, sku_id)。"""
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=1)
    order_id = new_order_id()
    register(engine, world, admin, order_id, "created", created(line("L-1", item_id, 2)))
    ready = register(engine, world, admin, order_id, "ready_to_ship", {"platform_time": T2})
    assert (ready.result, ready.result_code) == ("held", "INSUFFICIENT_STOCK")
    assert attention_of(engine, world, order_id) == ("held", "core_rejected", "INSUFFICIENT_STOCK")
    assert amounts(engine, world, sku_id) == (8, 2)
    return order_id, sku_id


def unmapped_order(
    engine: Engine, world: PlatformWorld, admin: str, *lines: dict, ready: bool = False
) -> str:
    """有行找不到平台商品而 held 的订单；ready 为真时再登记待发货（记下 ready_at、仍 held）。"""
    order_id = new_order_id()
    result = register(engine, world, admin, order_id, "created", created(*lines))
    assert (result.result, result.result_code) == ("held", "unmapped")
    if ready:
        result = register(engine, world, admin, order_id, "ready_to_ship", {"platform_time": T2})
        assert (result.result, result.result_code) == ("held", "unmapped")
        assert platform_order(engine, world, order_id)["ready_at"] is not None
    assert attention_of(engine, world, order_id) == ("held", "unmapped", None)
    return order_id


# --- 待处理重试 ---


def test_retry_after_restocking_commits_the_held_order(engine, world, admin):
    order_id, sku_id = short_order(engine, world, admin)
    set_stock(engine, world, sku_id, 20)
    row_id = row_id_of(engine, world, order_id)

    result = operate(engine, world, admin, row_id, "retry")
    assert (result.replayed, result.result, result.result_code) == (False, "applied", None)
    assert result.platform_order_row_id == row_id
    assert attention_of(engine, world, order_id) == ("committed", None, None)
    assert amounts(engine, world, sku_id) == (8, 0)
    assert balance(engine, world, sku_id) == (18, 0, 0, 2)
    [reservation] = reservations_of(engine, world)
    assert reservation["status"] == "committed"
    for prefix in ("", "commit_"):
        assert reservation[f"{prefix}credential_id"] == admin
        assert reservation[f"{prefix}actor_ref"] == ACTOR_REF
        assert reservation[f"{prefix}request_id"] == result.event_row_id
    assert sorted(entry["entry_type"] for entry in ledger_of(engine, world)) == [
        "RESERVE",
        "SALE_COMMIT",
    ]
    assert order_lines(engine, world, order_id)["L-1"]["line_ref"] == "L1"

    # 收件箱多一行 manual 的 ready_to_ship，payload 为空对象，与处理一起提交。
    row = event_row(engine, world, result.event_row_id)
    assert (row["source"], row["action"], row["payload"]) == ("manual", "ready_to_ship", {})
    assert (row["result"], row["result_code"]) == ("applied", None)
    assert row["applied_at"] is not None
    assert row["credential_id"] == admin


def test_retry_still_short_stays_held_with_the_core_code(engine, world, admin):
    order_id, sku_id = short_order(engine, world, admin)
    row_id = row_id_of(engine, world, order_id)

    result = operate(engine, world, admin, row_id, "retry")
    assert (result.result, result.result_code) == ("held", "INSUFFICIENT_STOCK")
    assert attention_of(engine, world, order_id) == ("held", "core_rejected", "INSUFFICIENT_STOCK")
    assert amounts(engine, world, sku_id) == (8, 2)
    assert balance(engine, world, sku_id) == (1, 0, 0, 0)
    assert reservations_of(engine, world) == []
    assert ledger_of(engine, world) == []


def test_retry_refuses_unpaid_and_unmapped_orders(engine, world, admin):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    unpaid = new_order_id()
    register(engine, world, admin, unpaid, "created", created(line("L-1", item_id, 2)))
    error = refused(engine, world, admin, row_id_of(engine, world, unpaid), "retry")
    assert conflict(error) == {"reason": "not_retryable", "stage": "unpaid", "attention": None}

    # held 而 attention 为 unmapped（ready_at 记过也一样）：要先补映射、继续处理。
    unmapped = unmapped_order(engine, world, admin, line("L-1", new_item_id(), 1), ready=True)
    error = refused(engine, world, admin, row_id_of(engine, world, unmapped), "retry")
    assert conflict(error) == {"reason": "not_retryable", "stage": "held", "attention": "unmapped"}


def test_retry_answered_by_reference_is_committed_as_a_defect(engine, world, admin):
    sku_id, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = new_order_id()
    register(engine, world, admin, order_id, "created", created(line("L-1", item_id, 2)))
    register(engine, world, admin, order_id, "ready_to_ship", {"platform_time": T2})
    assert attention_of(engine, world, order_id) == ("committed", None, None)
    booked = core_state(engine, world)
    # 造“状态记录有缺陷”：Core 里已有这个订单，平台订单却在 held、件数回到 pending。
    with engine.begin() as db:
        db.execute(
            update(PlatformOrder)
            .where(PlatformOrder.tenant_id == world.tenant_id)
            .values(stage="held", attention="core_rejected", attention_code="INSUFFICIENT_STOCK")
        )
    set_allocation(engine, world, sku_id, quota=8, pending=2)

    result = operate(engine, world, admin, row_id_of(engine, world, order_id), "retry")
    assert (result.result, result.result_code) == ("applied", "defect")
    assert attention_of(engine, world, order_id) == ("committed", "defect", None)
    assert amounts(engine, world, sku_id) == (8, 0)
    assert balance(engine, world, sku_id) == (18, 0, 0, 2)
    assert core_state(engine, world) == booked


# --- 映射补上后继续处理 ---


def test_resume_maps_the_line_and_returns_to_unpaid(engine, world, admin):
    sku_a, item_a = mapped_sku(engine, world, quota=10, stock_balance=20)
    item_b = new_item_id()
    order_id = unmapped_order(engine, world, admin, line("L-1", item_a, 2), line("L-2", item_b, 3))
    assert amounts(engine, world, sku_a) == (8, 2)
    assert order_lines(engine, world, order_id)["L-2"]["sku_id"] is None
    sku_b = map_item(engine, world, item_b, quota=10, stock_balance=20)

    result = operate(engine, world, admin, row_id_of(engine, world, order_id), "resume")
    assert (result.result, result.result_code) == ("applied", None)
    assert attention_of(engine, world, order_id) == ("unpaid", None, None)
    lines = order_lines(engine, world, order_id)
    assert (lines["L-2"]["sku_id"], lines["L-2"]["quota_taken"]) == (sku_b, 3)
    assert (lines["L-1"]["sku_id"], lines["L-1"]["quota_taken"]) == (sku_a, 2)
    assert amounts(engine, world, sku_b) == (7, 3)
    assert amounts(engine, world, sku_a) == (8, 2)
    assert reservations_of(engine, world) == []

    row = event_row(engine, world, result.event_row_id)
    assert (row["source"], row["action"]) == ("manual", "created")
    assert row["payload"] == {"lines": [line("L-1", item_a, 2), line("L-2", item_b, 3)]}

    # 回到 unpaid 之后，之后的待发货照常。
    ready = register(engine, world, admin, order_id, "ready_to_ship", {"platform_time": T2})
    assert (ready.result, ready.result_code) == ("applied", None)
    assert amounts(engine, world, sku_b) == (7, 0)


def test_resume_with_ready_at_recorded_goes_on_to_committed(engine, world, admin):
    sku_a, item_a = mapped_sku(engine, world, quota=10, stock_balance=20)
    item_b = new_item_id()
    order_id = unmapped_order(
        engine, world, admin, line("L-1", item_a, 2), line("L-2", item_b, 3), ready=True
    )
    sku_b = map_item(engine, world, item_b, quota=10, stock_balance=20)

    result = operate(engine, world, admin, row_id_of(engine, world, order_id), "resume")
    assert (result.result, result.result_code) == ("applied", None)
    assert attention_of(engine, world, order_id) == ("committed", None, None)
    assert amounts(engine, world, sku_a) == (8, 0)
    assert amounts(engine, world, sku_b) == (7, 0)
    assert balance(engine, world, sku_a) == (18, 0, 0, 2)
    assert balance(engine, world, sku_b) == (17, 0, 0, 3)
    [reservation] = reservations_of(engine, world)
    assert reservation["status"] == "committed"
    assert reservation["request_id"] == result.event_row_id
    lines = order_lines(engine, world, order_id)
    assert lines["L-2"]["quota_taken"] == 3
    assert all(row["line_ref"] is not None for row in lines.values())


def test_resume_with_ready_at_recorded_and_short_stock_stays_held(engine, world, admin):
    item_b = new_item_id()
    order_id = unmapped_order(engine, world, admin, line("L-1", item_b, 3), ready=True)
    sku_b = map_item(engine, world, item_b, quota=10, stock_balance=1)

    result = operate(engine, world, admin, row_id_of(engine, world, order_id), "resume")
    assert (result.result, result.result_code) == ("held", "INSUFFICIENT_STOCK")
    assert attention_of(engine, world, order_id) == ("held", "core_rejected", "INSUFFICIENT_STOCK")
    # 补上的映射与 created 的记账留下，件数留在 pending，之后照待处理重试。
    assert order_lines(engine, world, order_id)["L-1"]["sku_id"] == sku_b
    assert amounts(engine, world, sku_b) == (7, 3)
    assert reservations_of(engine, world) == []


def test_resume_with_a_line_still_unmapped_writes_nothing(engine, world, admin):
    _, item_a = mapped_sku(engine, world, quota=10, stock_balance=20)
    item_b, item_c, item_d = new_item_id(), new_item_id(), new_item_id()
    order_id = unmapped_order(
        engine,
        world,
        admin,
        line("L-1", item_a, 1),
        line("L-4", item_d, 1),
        line("L-2", item_b, 1),
        line("L-3", item_c, 1),
    )
    map_item(engine, world, item_c, quota=10, stock_balance=20)

    error = refused(engine, world, admin, row_id_of(engine, world, order_id), "resume")
    assert conflict(error) == {"reason": "still_unmapped", "platform_line_ids": ["L-2", "L-4"]}


def test_resume_when_the_unmapped_line_was_fully_cancelled(engine, world, admin):
    sku_a, item_a = mapped_sku(engine, world, quota=10, stock_balance=20)
    item_b = new_item_id()
    order_id = unmapped_order(engine, world, admin, line("L-1", item_a, 2), line("L-2", item_b, 1))
    cancel = {"lines": [{"platform_line_id": "L-2", "cancelled_total": 1}], "platform_time": T2}
    assert register(engine, world, admin, order_id, "cancelled", cancel).result == "applied"
    assert platform_order(engine, world, order_id)["stage"] == "held"

    # L-2 剩余 0 件：不要求映射，sku_id 留空。
    result = operate(engine, world, admin, row_id_of(engine, world, order_id), "resume")
    assert (result.result, result.result_code) == ("applied", None)
    assert attention_of(engine, world, order_id) == ("unpaid", None, None)
    lines = order_lines(engine, world, order_id)
    assert (lines["L-2"]["sku_id"], lines["L-2"]["quota_taken"]) == (None, 0)
    assert amounts(engine, world, sku_a) == (8, 2)
    payload = event_row(engine, world, result.event_row_id)["payload"]
    assert payload == {"lines": [line("L-1", item_a, 2), line("L-2", item_b, 1)]}


def test_resume_books_the_remaining_quantity_only(engine, world, admin):
    item_b = new_item_id()
    order_id = unmapped_order(engine, world, admin, line("L-1", item_b, 3))
    cancel = {"lines": [{"platform_line_id": "L-1", "cancelled_total": 1}], "platform_time": T2}
    assert register(engine, world, admin, order_id, "cancelled", cancel).result == "applied"
    sku_b = map_item(engine, world, item_b, quota=10, manual_confirmed_quota=5, stock_balance=20)

    result = operate(engine, world, admin, row_id_of(engine, world, order_id), "resume")
    assert (result.result, result.result_code) == ("applied", None)
    # 之前已取消的 1 件不扣配额、不计 pending；卖家后台的显示量按剩余 2 件减（0.24）。
    row = order_lines(engine, world, order_id)["L-1"]
    assert (row["sku_id"], row["cancelled_qty"], row["quota_taken"]) == (sku_b, 1, 2)
    booked = allocation(engine, world, sku_b)
    assert (booked["quota"], booked["pending"], booked["manual_confirmed_quota"]) == (8, 2, 3)
    # 收件箱行记原件数。
    payload = event_row(engine, world, result.event_row_id)["payload"]
    assert payload == {"lines": [line("L-1", item_b, 3)]}


def test_resume_refuses_an_order_that_is_not_unmapped(engine, world, admin):
    order_id, _ = short_order(engine, world, admin)
    error = refused(engine, world, admin, row_id_of(engine, world, order_id), "resume")
    assert conflict(error) == {
        "reason": "not_unmapped",
        "stage": "held",
        "attention": "core_rejected",
    }


# --- 关闭平台已取消的待处理单 ---


def test_close_cancels_the_held_order_without_adding_quota_back(engine, world, admin):
    order_id, sku_id = short_order(engine, world, admin)
    row_id = row_id_of(engine, world, order_id)

    result = operate(engine, world, admin, row_id, "close")
    assert (result.result, result.result_code) == ("applied", None)
    assert platform_order(engine, world, order_id)["stage"] == "cancelled"
    # pending 减去剩余件数；held 的订单一件也不加回。
    assert amounts(engine, world, sku_id) == (8, 0)
    row = order_lines(engine, world, order_id)["L-1"]
    assert (row["cancelled_qty"], row["quota_returned"]) == (2, 0)

    event = event_row(engine, world, result.event_row_id)
    assert (event["source"], event["action"], event["payload"]) == ("manual", "cancelled", {})
    [log] = ops_log_of(engine, world)
    assert log["action"] == "held_order_closed"
    assert (log["object_type"], log["object_id"]) == ("platform_order", row_id)
    assert log["before"] == {"platform_order_row_id": row_id, "stage": "held"}
    assert log["after"] == {"platform_order_row_id": row_id, "stage": "cancelled"}
    assert log["reason"] is None
    assert (log["credential_id"], log["actor_ref"], log["actor_role"]) == (
        admin,
        ACTOR_REF,
        ACTOR_ROLE,
    )
    assert log["request_id"] == result.event_row_id


def test_close_refuses_an_unpaid_order(engine, world, admin):
    _, item_id = mapped_sku(engine, world, quota=10, stock_balance=20)
    order_id = new_order_id()
    register(engine, world, admin, order_id, "created", created(line("L-1", item_id, 2)))
    error = refused(engine, world, admin, row_id_of(engine, world, order_id), "close")
    assert conflict(error) == {"reason": "not_held", "stage": "unpaid", "attention": None}


# --- 未处理事件、自动来源事件 ---


def test_a_blocked_shipped_refuses_close_but_not_retry(engine, world, admin):
    order_id, sku_id = short_order(engine, world, admin)
    row_id = row_id_of(engine, world, order_id)
    # 平台已经发货：作业把它判 blocked 留着。
    shipped_id = insert_event(
        engine, world, order_id, "shipped", shipped("PKG-A", ("L-1", 2)), applied=False
    )
    assert process_order(
        engine, world.tenant_id, world.channel_id, order_id, reservation_ttl_seconds=TTL
    ) == RoundResult(0, shipped_id, "blocked")

    error = refused(engine, world, admin, row_id, "close")
    assert conflict(error) == {"reason": "events_pending"}

    set_stock(engine, world, sku_id, 20)
    result = operate(engine, world, admin, row_id, "retry")
    assert (result.result, result.result_code) == ("applied", None)
    assert attention_of(engine, world, order_id) == ("committed", None, None)
    assert event_row(engine, world, shipped_id)["applied_at"] is None

    # 订单离开 held 之后，作业照常处理那条 shipped。
    assert process_order(
        engine, world.tenant_id, world.channel_id, order_id, reservation_ttl_seconds=TTL
    ) == RoundResult(1)
    assert event_row(engine, world, shipped_id)["result"] == "applied"
    assert [row["dispatched_qty"] for row in core_lines_of(engine, world)] == [2]
    assert balance(engine, world, sku_id) == (18, 0, 0, 0)


def test_other_unprocessed_events_are_pending_for_every_operation(engine, world, admin):
    order_id, _ = short_order(engine, world, admin)
    row_id = row_id_of(engine, world, order_id)
    # held 而 ready_at 已记时 ready_to_ship 判 ignored、不是 blocked：重试也要先等作业。
    insert_event(engine, world, order_id, "ready_to_ship", {"platform_time": T3}, applied=False)
    for operation in ("retry", "close"):
        error = refused(engine, world, admin, row_id, operation)
        assert conflict(error) == {"reason": "events_pending"}


def test_operations_are_allowed_on_orders_with_webhook_events(engine, world, admin):
    item_b = new_item_id()
    unmapped = unmapped_order(engine, world, admin, line("L-1", item_b, 1))
    insert_event(engine, world, unmapped, "created", created(line("L-1", item_b, 1)), applied=True)
    sku_b = map_item(engine, world, item_b, quota=10, stock_balance=20)
    result = operate(engine, world, admin, row_id_of(engine, world, unmapped), "resume")
    assert (result.result, result.result_code) == ("applied", None)
    assert attention_of(engine, world, unmapped) == ("unpaid", None, None)
    assert amounts(engine, world, sku_b) == (9, 1)

    closing, sku_c = short_order(engine, world, admin)
    insert_event(engine, world, closing, "ready_to_ship", {"platform_time": T2}, applied=True)
    result = operate(engine, world, admin, row_id_of(engine, world, closing), "close")
    assert (result.result, result.result_code) == ("applied", None)
    assert platform_order(engine, world, closing)["stage"] == "cancelled"
    assert amounts(engine, world, sku_c) == (8, 0)


# --- 同一提交键、订单锁、订单不存在 ---


def test_the_same_key_replays_and_another_body_conflicts(engine, world, admin):
    order_id, sku_id = short_order(engine, world, admin)
    set_stock(engine, world, sku_id, 20)
    row_id = row_id_of(engine, world, order_id)
    key = new_key()
    first = operate(engine, world, admin, row_id, "retry", key=key, request_hash="hash-1")
    before = everything(engine, world)

    again = operate(engine, world, admin, row_id, "retry", key=key, request_hash="hash-1")
    assert again == ManualResult(
        replayed=True,
        event_row_id=first.event_row_id,
        result="applied",
        result_code=None,
        platform_order_row_id=row_id,
    )
    assert everything(engine, world) == before

    error = refused(engine, world, admin, row_id, "retry", key=key, request_hash="hash-2")
    assert (error.status, error.code) == (409, "IDEMPOTENCY_CONFLICT")


def test_a_held_order_lock_is_unavailable(engine, world, admin, monkeypatch):
    order_id, _ = short_order(engine, world, admin)
    row_id = row_id_of(engine, world, order_id)
    monkeypatch.setattr(platform_events, "ORDER_LOCK_WAIT_SECONDS", 1)
    name = order_lock_name(engine.url.database or "", world.tenant_id, world.channel_id, order_id)
    other = engine.connect()
    try:
        assert other.execute(text("SELECT GET_LOCK(:name, 0)"), {"name": name}).scalar() == 1
        for operation in ("retry", "close"):
            error = refused(engine, world, admin, row_id, operation)
            assert (error.status, error.code) == (503, "UNAVAILABLE")
    finally:
        other.execute(text("SELECT RELEASE_ALL_LOCKS()"))
        other.close()


def test_an_unknown_or_foreign_order_is_not_found(engine, world, admin):
    error = refused(engine, world, admin, new_id("pfo"), "close")
    assert (error.status, error.code) == (404, "PLATFORM_ORDER_NOT_FOUND")

    other = create_world(engine, mode="manual")
    try:
        other_admin = add_admin(engine, other)
        foreign, _ = short_order(engine, other, other_admin)
        error = refused(engine, world, admin, row_id_of(engine, other, foreign), "close")
        assert (error.status, error.code) == (404, "PLATFORM_ORDER_NOT_FOUND")
        assert platform_order(engine, other, foreign)["stage"] == "held"
    finally:
        purge_tenant(engine, other.tenant_id)
