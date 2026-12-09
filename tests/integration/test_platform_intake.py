"""收事件的服务（app/services/platform_intake.py）：webhook 验签后写收件箱、
接管点之前的事件（契约 0.25 §5.10 引用格式第 2 条）、收件箱处理作业的一轮、被拒与积压告警。

在真 MySQL 上跑，平台用 app/platforms/mock.py 的模拟适配器。每个测试建自己的租户
（店铺 ID 各不相同，webhook 按店铺 ID 全库找入口），结束时在 finally 里 purge_tenant。
"""

from collections.abc import Callable, Iterator
from datetime import datetime
from uuid import uuid4

import pytest
from sqlalchemy import Engine, create_engine, insert, select, text, update
from sqlalchemy.exc import SQLAlchemyError

from app.config import Settings
from app.domain.environment import DEMO
from app.domain.ids import new_id
from app.domain.platform_events import order_lock_name
from app.models.platform import PlatformEvent, PlatformOrder
from app.models.platform_ops import PlatformAlert
from app.platforms.base import WebhookEvent
from app.platforms.mock import SIGNATURE_HEADER, MockPlatform
from app.services import platform_events
from app.services.platform_events import process_order, record_auto_event
from app.services.platform_intake import (
    ACCEPTED,
    ACKNOWLEDGED,
    IGNORED,
    NOT_FOUND,
    REJECTED,
    InboxRunner,
    handle_webhook,
)
from tests.integration.platform_fixtures import (
    SHOPEE,
    TIKTOK_SHOP,
    PlatformWorld,
    add_admin,
    add_listing,
    add_sku,
    create_world,
    purge_tenant,
    set_allocation,
    set_takeover,
)

TTL = 900
SECRET = b"mock-webhook-secret"
TAKEOVER_AT = datetime(2026, 11, 27, 9, 0)


def at(hour: int, minute: int = 0) -> str:
    return f"2026-11-27T{hour:02d}:{minute:02d}:00Z"


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def make_world(engine: Engine) -> Iterator[Callable[..., PlatformWorld]]:
    built: list[PlatformWorld] = []

    def make(**values) -> PlatformWorld:
        world = create_world(engine, platform_shop_id=f"shop-{uuid4().hex[:12]}", **values)
        built.append(world)
        return world

    try:
        yield make
    finally:
        for world in built:
            purge_tenant(engine, world.tenant_id)


@pytest.fixture
def world(make_world) -> PlatformWorld:
    return make_world()


@pytest.fixture
def settings() -> Settings:
    return Settings(env=DEMO, reservation_ttl_seconds=TTL)


# --- 造数与观察 ---


def new_order_id() -> str:
    return f"2611{uuid4().hex[:10].upper()}"


def mapped_item(engine: Engine, world: PlatformWorld, **values) -> str:
    """一个 SKU、挂在 world 的 platform 入口上的平台商品与配额行；返回 platform_item_id。"""
    sku_id, item_id = add_sku(engine, world.tenant_id), f"item-{uuid4().hex[:12]}"
    add_listing(engine, world, sku_id, item_id)
    set_allocation(engine, world, sku_id, **values)
    return item_id


def created(item_id: str, quantity: int = 2, platform_time: str = at(8)) -> dict:
    line = {
        "platform_line_id": "L-1",
        "platform_item_id": item_id,
        "platform_model_id": "-",
        "quantity": quantity,
    }
    return {"lines": [line], "platform_time": platform_time}


def timed(platform_time: str | None) -> dict:
    return {} if platform_time is None else {"platform_time": platform_time}


def shipped(platform_time: str = at(10)) -> dict:
    return {
        "package_id": f"pkg-{uuid4().hex[:8]}",
        "lines": [{"platform_line_id": "L-1", "quantity": 1}],
        "platform_time": platform_time,
    }


def event(order_id: str, action: str, payload: dict, event_key: str | None = None) -> WebhookEvent:
    return WebhookEvent(
        platform_order_id=order_id,
        platform_line_id="",
        action=action,
        event_key=event_key or f"evt-{uuid4().hex}",
        payload=payload,
    )


def platform_of(world: PlatformWorld) -> MockPlatform:
    return MockPlatform(SHOPEE, world.platform_shop_id, SECRET)


def webhook(engine: Engine, world: PlatformWorld, events: list[WebhookEvent]) -> str:
    """把这批事件签好名、经模拟适配器送进 handle_webhook。"""
    platform = platform_of(world)
    headers, body = platform.signed_webhook(events)
    return handle_webhook(engine, {SHOPEE: platform}, SHOPEE, headers, body)


def record(engine: Engine, world: PlatformWorld, order_id: str, action: str, payload: dict) -> None:
    assert record_auto_event(
        engine,
        world.tenant_id,
        world.channel_id,
        order_id,
        "",
        action,
        f"evt-{uuid4().hex}",
        "webhook",
        payload,
    )


def events_of(engine: Engine, world: PlatformWorld, order_id: str | None = None) -> list[dict]:
    table = PlatformEvent.__table__
    criteria = [PlatformEvent.tenant_id == world.tenant_id]
    if order_id is not None:
        criteria.append(PlatformEvent.platform_order_id == order_id)
    statement = select(*table.columns).where(*criteria).order_by(PlatformEvent.event_row_id)
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def webhook_actions(engine: Engine, world: PlatformWorld, order_id: str) -> list[str]:
    return sorted(
        row["action"] for row in events_of(engine, world, order_id) if row["source"] == "webhook"
    )


def order_row(engine: Engine, world: PlatformWorld, order_id: str) -> dict:
    statement = select(*PlatformOrder.__table__.columns).where(
        PlatformOrder.tenant_id == world.tenant_id, PlatformOrder.platform_order_id == order_id
    )
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def alerts_of(engine: Engine, world: PlatformWorld, kind: str) -> list[dict]:
    statement = (
        select(*PlatformAlert.__table__.columns)
        .where(PlatformAlert.tenant_id == world.tenant_id, PlatformAlert.kind == kind)
        .order_by(PlatformAlert.created_at, PlatformAlert.alert_id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def age(engine: Engine, world: PlatformWorld, order_id: str, minutes: int) -> None:
    """把这个订单全部事件的 received_at 调早到数据库时间减 minutes 分钟。"""
    with engine.begin() as db:
        db.execute(
            update(PlatformEvent)
            .where(
                PlatformEvent.tenant_id == world.tenant_id,
                PlatformEvent.platform_order_id == order_id,
            )
            .values(received_at=text(f"CURRENT_TIMESTAMP(6) - INTERVAL {int(minutes)} MINUTE"))
        )


def process(engine: Engine, world: PlatformWorld, order_id: str):
    return process_order(
        engine, world.tenant_id, world.channel_id, order_id, reservation_ttl_seconds=TTL
    )


# --- webhook ---


def test_signed_events_of_an_auto_channel_are_written_once(engine, world):
    item_id = mapped_item(engine, world, quota=10, stock_balance=20)
    order_id = new_order_id()
    batch = [
        event(order_id, "created", created(item_id)),
        event(order_id, "ready_to_ship", timed(at(9))),
    ]

    assert webhook(engine, world, batch) == ACCEPTED
    rows = events_of(engine, world, order_id)
    assert sorted(row["action"] for row in rows) == ["created", "ready_to_ship"]
    assert {row["source"] for row in rows} == {"webhook"}
    assert {row["channel_id"] for row in rows} == {world.channel_id}
    assert all(row["applied_at"] is None for row in rows)

    # 平台重发同一批：去重键挡住，不多写。
    assert webhook(engine, world, batch) == ACCEPTED
    assert events_of(engine, world, order_id) == rows


def test_a_bad_signature_is_rejected_and_nothing_is_written(engine, world):
    platform = platform_of(world)
    _, body = platform.signed_webhook([event(new_order_id(), "ready_to_ship", timed(at(9)))])
    for headers in ({SIGNATURE_HEADER: "0" * 64}, {}):
        assert handle_webhook(engine, {SHOPEE: platform}, SHOPEE, headers, body) == REJECTED
    assert events_of(engine, world) == []


def test_a_manual_channel_is_acknowledged_and_nothing_is_written(engine, make_world):
    world = make_world(mode="manual")
    batch = [event(new_order_id(), "ready_to_ship", timed(at(9)))]
    assert webhook(engine, world, batch) == ACKNOWLEDGED
    assert events_of(engine, world) == []


def test_an_unknown_shop_is_ignored(engine, world):
    platform = platform_of(world)
    batch = [event(new_order_id(), "ready_to_ship", timed(at(9)))]
    headers, body = platform.signed_webhook(batch, shop_id=f"shop-{uuid4().hex[:12]}")
    assert handle_webhook(engine, {SHOPEE: platform}, SHOPEE, headers, body) == IGNORED
    # 店铺 ID 对，平台不对：同样找不到。
    headers, body = platform.signed_webhook(batch)
    other = MockPlatform(TIKTOK_SHOP, world.platform_shop_id, SECRET)
    assert handle_webhook(engine, {TIKTOK_SHOP: other}, TIKTOK_SHOP, headers, body) == IGNORED
    assert events_of(engine, world) == []


def test_a_platform_without_an_adapter_is_not_found(engine, world):
    platform = platform_of(world)
    headers, body = platform.signed_webhook([event(new_order_id(), "ready_to_ship", timed(None))])
    assert handle_webhook(engine, {}, SHOPEE, headers, body) == NOT_FOUND
    assert handle_webhook(engine, {SHOPEE: platform}, TIKTOK_SHOP, headers, body) == NOT_FOUND
    assert events_of(engine, world) == []


def test_a_malformed_event_is_skipped_and_the_rest_are_written(engine, world):
    item_id = mapped_item(engine, world, quota=10)
    good, bad = new_order_id(), new_order_id()
    batch = [
        event(good, "created", created(item_id)),
        event(bad, "created", {"platform_time": at(8)}),  # 缺 lines
        event(bad, "shipped", {"lines": "L-1"}),
        event(good, "ready_to_ship", timed(at(9))),
    ]
    assert webhook(engine, world, batch) == ACCEPTED
    assert webhook_actions(engine, world, good) == ["created", "ready_to_ship"]
    assert events_of(engine, world, bad) == []


def test_an_unavailable_database_raises_instead_of_accepting(engine, world):
    batch = [event(new_order_id(), "ready_to_ship", timed(at(9)))]
    broken = create_engine(engine.url.set(database=f"missing_{uuid4().hex[:12]}"))
    try:
        platform = platform_of(world)
        headers, body = platform.signed_webhook(batch)
        with pytest.raises(SQLAlchemyError):
            handle_webhook(broken, {SHOPEE: platform}, SHOPEE, headers, body)
    finally:
        broken.dispose()
    assert events_of(engine, world) == []


# --- 接管点之前的事件（契约 5.10 引用格式第 2 条，0.25） ---


def test_events_before_the_takeover_point_are_dropped(engine, world):
    set_takeover(engine, world, TAKEOVER_AT)
    item_id = mapped_item(engine, world, quota=10)
    order_id = new_order_id()
    batch = [
        event(order_id, "created", created(item_id, platform_time=at(8, 59))),
        event(order_id, "ready_to_ship", timed(at(9))),
        event(order_id, "return_requested", timed(at(10))),
        event(order_id, "cancelled", timed(None)),
    ]
    assert webhook(engine, world, batch) == ACCEPTED
    assert webhook_actions(engine, world, order_id) == [
        "cancelled",
        "ready_to_ship",
        "return_requested",
    ]


def test_an_order_with_automatic_events_drops_only_events_before_both(engine, world):
    item_id = mapped_item(engine, world, quota=10)
    order_id = new_order_id()
    # 写这一批之前已有一条补拉来的自动事件，平台时间 T 为 08:30。
    assert record_auto_event(
        engine,
        world.tenant_id,
        world.channel_id,
        order_id,
        "",
        "ready_to_ship",
        at(8, 30),
        "pull",
        timed(at(8, 30)),
    )
    # 之后还有 manual 的事件，平台时间更早：一条已处理，一条待处理重试（applied_at 为空），
    # 都不算进 T。
    admin = add_admin(engine, world)
    with engine.begin() as db:
        for action, applied_at, result in (
            ("cancelled", datetime(2026, 11, 27, 11, 0), "ignored"),
            ("return_requested", None, None),
        ):
            db.execute(
                insert(PlatformEvent).values(
                    event_row_id=new_id("pev"),
                    tenant_id=world.tenant_id,
                    channel_id=world.channel_id,
                    platform_order_id=order_id,
                    platform_line_id="",
                    action=action,
                    event_key=new_id("key"),
                    source="manual",
                    payload=timed(at(7)),
                    manual_key=new_id("key"),
                    request_hash="0" * 64,
                    received_at=datetime(2026, 11, 27, 11, 0),
                    applied_at=applied_at,
                    result=result,
                    credential_id=admin,
                )
            )
    set_takeover(engine, world, TAKEOVER_AT)

    batch = [
        event(order_id, "created", created(item_id, platform_time=at(8, 45))),
        event(order_id, "cancelled", timed(at(8, 30))),
        event(order_id, "return_requested", timed(at(8, 29))),
    ]
    assert webhook(engine, world, batch) == ACCEPTED
    assert webhook_actions(engine, world, order_id) == ["cancelled", "created"]


def test_an_event_dropped_the_first_time_is_dropped_again(engine, world):
    set_takeover(engine, world, TAKEOVER_AT)
    item_id = mapped_item(engine, world, quota=10)
    order_id = new_order_id()
    batch = [
        event(order_id, "created", created(item_id, platform_time=at(8))),
        event(order_id, "ready_to_ship", timed(at(9, 30))),
    ]
    assert webhook(engine, world, batch) == ACCEPTED
    assert webhook_actions(engine, world, order_id) == ["ready_to_ship"]

    # 现在有了自动事件（T 为 09:30），起丢点仍为接管点：08:00 的 created 照样丢。
    assert webhook(engine, world, batch) == ACCEPTED
    assert webhook_actions(engine, world, order_id) == ["ready_to_ship"]


# --- 收件箱处理作业的一轮 ---


def test_a_round_processes_a_new_order_and_its_ready_to_ship(engine, world, settings):
    item_id = mapped_item(engine, world, quota=10, stock_balance=20)
    order_id = new_order_id()
    batch = [
        event(order_id, "created", created(item_id)),
        event(order_id, "ready_to_ship", timed(at(9))),
    ]
    assert webhook(engine, world, batch) == ACCEPTED

    InboxRunner().run_round(engine, settings)

    assert order_row(engine, world, order_id)["stage"] == "committed"
    rows = events_of(engine, world, order_id)
    assert {(row["action"], row["result"]) for row in rows} == {
        ("created", "applied"),
        ("ready_to_ship", "applied"),
    }


def test_a_busy_order_is_skipped_once_after_it_stopped(engine, world, settings, monkeypatch):
    monkeypatch.setattr(platform_events, "ORDER_LOCK_WAIT_SECONDS", 1)
    item_id = mapped_item(engine, world, quota=10)
    order_id = new_order_id()
    record(engine, world, order_id, "created", created(item_id))
    runner = InboxRunner()

    name = order_lock_name(engine.url.database or "", world.tenant_id, world.channel_id, order_id)
    holder = engine.connect()
    try:
        assert holder.execute(text("SELECT GET_LOCK(:name, 0)"), {"name": name}).scalar() == 1
        # 第一轮：锁忙，停下。
        runner.run_round(engine, settings)
        assert [row["applied_at"] for row in events_of(engine, world, order_id)] == [None]
        holder.execute(text("SELECT RELEASE_LOCK(:name)"), {"name": name})
    finally:
        holder.close()

    # 第二轮：上一轮停下的订单跳过一次。
    runner.run_round(engine, settings)
    assert [row["applied_at"] for row in events_of(engine, world, order_id)] == [None]

    # 第三轮：处理它。
    runner.run_round(engine, settings)
    assert [row["result"] for row in events_of(engine, world, order_id)] == ["applied"]
    assert order_row(engine, world, order_id)["stage"] == "unpaid"


# --- 被拒告警 ---


def test_a_rejected_reservation_is_alerted_once(engine, world, settings):
    item_id = mapped_item(engine, world, quota=10, stock_balance=1)
    order_id = new_order_id()
    batch = [
        event(order_id, "created", created(item_id)),
        event(order_id, "ready_to_ship", timed(at(9))),
    ]
    assert webhook(engine, world, batch) == ACCEPTED
    runner = InboxRunner()

    runner.run_round(engine, settings)
    order = order_row(engine, world, order_id)
    assert (order["stage"], order["attention"]) == ("held", "core_rejected")
    [ready] = [row for row in events_of(engine, world, order_id) if row["action"] != "created"]
    [alert] = alerts_of(engine, world, "core_rejected")
    assert alert["platform_order_row_id"] == order["platform_order_row_id"]
    assert alert["detail"] == {
        "event_row_id": ready["event_row_id"],
        "result_code": "INSUFFICIENT_STOCK",
    }

    runner.run_round(engine, settings)
    assert alerts_of(engine, world, "core_rejected") == [alert]


def test_an_unmapped_order_is_not_alerted(engine, world, settings):
    order_id = new_order_id()
    record(engine, world, order_id, "created", created(f"item-{uuid4().hex[:12]}"))

    InboxRunner().run_round(engine, settings)

    [row] = events_of(engine, world, order_id)
    assert (row["result"], row["result_code"]) == ("held", "unmapped")
    assert alerts_of(engine, world, "core_rejected") == []


def test_a_rejection_processed_outside_the_job_is_alerted_in_the_next_round(
    engine, world, settings
):
    item_id = mapped_item(engine, world, quota=10, stock_balance=1)
    order_id = new_order_id()
    record(engine, world, order_id, "created", created(item_id))
    record(engine, world, order_id, "ready_to_ship", timed(at(9)))
    assert process(engine, world, order_id).reason is None
    assert alerts_of(engine, world, "core_rejected") == []

    InboxRunner().run_round(engine, settings)

    [alert] = alerts_of(engine, world, "core_rejected")
    order = order_row(engine, world, order_id)
    assert alert["platform_order_row_id"] == order["platform_order_row_id"]
    assert alert["detail"]["result_code"] == "INSUFFICIENT_STOCK"


# --- 积压告警 ---


def test_events_pending_over_fifteen_minutes_are_alerted(engine, world, settings):
    item_id = mapped_item(engine, world, quota=10)
    # 有平台订单的：待发货之前先到了发货，停在 missing_prior。
    stuck, fresh = new_order_id(), new_order_id()
    for order_id in (stuck, fresh):
        record(engine, world, order_id, "created", created(item_id, quantity=1))
        assert process(engine, world, order_id).reason is None
        record(engine, world, order_id, "shipped", shipped())
    age(engine, world, stuck, 20)
    # 还没有平台订单的：只到了待发货。
    first, second, recent = new_order_id(), new_order_id(), new_order_id()
    for order_id in (first, second, recent):
        record(engine, world, order_id, "ready_to_ship", timed(at(9)))
    age(engine, world, first, 25)
    age(engine, world, second, 20)
    runner = InboxRunner()

    runner.run_round(engine, settings)

    alerts = alerts_of(engine, world, "inbox_stuck")
    by_order = [alert for alert in alerts if alert["platform_order_row_id"] is not None]
    by_channel = [alert for alert in alerts if alert["platform_order_row_id"] is None]
    [order_alert] = by_order
    stuck_row_id = order_row(engine, world, stuck)["platform_order_row_id"]
    assert order_alert["platform_order_row_id"] == stuck_row_id
    [channel_alert] = by_channel
    assert channel_alert["channel_id"] == world.channel_id
    assert channel_alert["detail"] == {"order_count": 2, "platform_order_id": first}

    # 同一批积压不重报。
    runner.run_round(engine, settings)
    runner.run_round(engine, settings)
    assert alerts_of(engine, world, "inbox_stuck") == alerts
