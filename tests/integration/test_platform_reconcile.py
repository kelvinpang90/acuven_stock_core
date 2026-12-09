"""对账（app/services/platform_reconcile.py 的 execute_run 与 ReconcileRunner）：补拉核对未结订单、
读回平台库存、查超额与不变量自查，差异记告警、订单差异设上待核对，不自动修
（docs/PLATFORM_CHANNELS.md 第 5、7 节；契约 0.22 §3.1、§3.2、§4.4）。

在真 MySQL 上跑，平台用 app/platforms/mock.py 的模拟适配器。订单照补拉的写法（snapshot_events、
record_auto_event、process_order）先进 Core；快照的平台时间在 2 小时前，游标在 30 秒前，
对账时的补拉拉不到它们，只靠逐单 read_order 核对。余额经 receive_stock 照流水加，
不变量自查对得上。每个测试建自己的租户，结束时 purge_tenant。

作业的一轮按 tenant_id 升序找租户：库里可能有别的租户排在前面，跑到一轮什么也不做为止再看。
"""

from collections.abc import Iterator
from dataclasses import replace
from datetime import timedelta
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
from sqlalchemy import Engine, delete, func, select, update

from app.config import Settings
from app.domain.invariants import CHANNEL_PENDING_VS_ORDERS
from app.domain.periodic import SKIPPED
from app.domain.platform_auth import RECONCILE_JOB, job_lock_name
from app.domain.platform_pull import snapshot_events
from app.models.catalog import NOW
from app.models.platform import ChannelAllocation, PlatformEvent, PlatformOrder, PlatformOrderLine
from app.models.platform_ops import PlatformAlert, PlatformOpsLog, ReconciliationRun
from app.platforms.base import (
    READ_ORDER,
    Cancellation,
    CancellationLine,
    OrderLine,
    OrderSnapshot,
    Unknown,
)
from app.platforms.mock import MockPlatform
from app.services.platform_events import process_order, record_auto_event
from app.services.platform_publish import PublishRunner
from app.services.platform_reconcile import ReconcileRunner, execute_run
from tests.integration.conftest import TEST_DATABASE_URL
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_admin,
    add_listing,
    add_reconciliation_run,
    add_sku,
    clear_review_hold,
    create_world,
    purge_tenant,
    receive_stock,
    set_allocation,
    set_write_pause,
    store_tokens,
    update_connection,
)
from tests.integration.test_platform_publish import (
    KEY,
    SECRETS,
    WEBHOOK_SECRET,
    ago,
    db_now,
    hold_lock,
    release,
)

TTL = 900
ORDER_PATH = "/api/orders/detail"
# 跑到一轮什么也不做为止最多跑的轮数。
MAX_ROUNDS = 50


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def world(engine: Engine) -> Iterator[PlatformWorld]:
    built = create_world(engine, platform_shop_id=f"shop-{uuid4().hex[:12]}")
    try:
        yield built
    finally:
        purge_tenant(engine, built.tenant_id)


@pytest.fixture
def platform(engine: Engine, world: PlatformWorld) -> MockPlatform:
    """world 的模拟平台：令牌存进连接（active，五项能力都可用），连接在 10 分钟前切到自动，
    游标在 30 秒前。
    """
    mock = MockPlatform(world.platform, world.platform_shop_id, WEBHOOK_SECRET)
    store_tokens(
        engine,
        world,
        KEY,
        access_token=mock.current_access_token,
        refresh_token=mock.current_refresh_token,
        expires_in=timedelta(hours=4),
    )
    update_connection(engine, world, mode_changed_at=ago(10 * 60), pull_cursor=ago(30))
    return mock


# --- 造数 ---


def settings() -> Settings:
    return Settings(env="demo", git_sha="c" * 40, database_url=TEST_DATABASE_URL)


def stocked_sku(engine: Engine, world: PlatformWorld, *, quota: int, stock: int, **values) -> str:
    """一个 SKU 与它在 world 的 platform 入口的配额行，余额照流水加 stock 件；返回 sku_id。"""
    sku_id = add_sku(engine, world.tenant_id)
    set_allocation(engine, world, sku_id, quota=quota, **values)
    if stock:
        receive_stock(engine, world, sku_id, stock)
    return sku_id


def mapped_sku(engine: Engine, world: PlatformWorld, *, quota: int = 5, stock: int = 10):
    """stocked_sku 再挂一条平台商品；返回 (sku_id, platform_item_id)。"""
    sku_id = stocked_sku(engine, world, quota=quota, stock=stock)
    item_id = f"item-{uuid4().hex[:12]}"
    add_listing(engine, world, sku_id, item_id)
    return sku_id, item_id


def new_order_id() -> str:
    return f"2612{uuid4().hex[:10].upper()}"


def snapshot(
    engine: Engine, world: PlatformWorld, item_id: str, quantity: int, **values
) -> OrderSnapshot:
    """2 小时前下单的一个订单、一行 L-1；values 覆盖别的字段。"""
    at = db_now(engine) - timedelta(hours=2)
    fields = {
        "platform_order_id": new_order_id(),
        "shop_id": world.platform_shop_id,
        "updated_at": at,
        "created_at": at,
        "ready_to_ship_at": None,
        "return_requested_at": None,
        "lines": (OrderLine("L-1", item_id, "-", quantity, 0),),
    }
    return OrderSnapshot(**(fields | values))


def record(engine: Engine, world: PlatformWorld, order: OrderSnapshot) -> None:
    """照补拉把快照的动作写进收件箱（不处理）。"""
    for event in snapshot_events(order):
        assert record_auto_event(
            engine,
            world.tenant_id,
            world.channel_id,
            order.platform_order_id,
            event.platform_line_id,
            event.action,
            event.event_key,
            "pull",
            event.payload,
        )


def process(engine: Engine, world: PlatformWorld, order_id: str) -> None:
    result = process_order(
        engine, world.tenant_id, world.channel_id, order_id, reservation_ttl_seconds=TTL
    )
    assert result.reason is None


def deliver(engine: Engine, world: PlatformWorld, order: OrderSnapshot) -> None:
    """照补拉写进收件箱并处理完。"""
    record(engine, world, order)
    process(engine, world, order.platform_order_id)


def request_run(engine: Engine, world: PlatformWorld) -> str:
    """管理员请求的一行 manual 对账（还没跑），提交；返回 run_id。"""
    admin_id = add_admin(engine, world)
    return add_reconciliation_run(
        engine, world, finished=False, trigger="manual", credential_id=admin_id
    )


def reconcile(engine: Engine, world: PlatformWorld, platform: MockPlatform) -> int | None:
    """插一行 manual 对账并直接执行；返回差异数。"""
    run_id = request_run(engine, world)
    return execute_run(engine, {world.platform: platform}, SECRETS, run_id, settings=settings())


def reconcile_round(engine: Engine, runner: ReconcileRunner, platform: MockPlatform):
    return runner.run_round(
        engine,
        {platform.platform: platform},
        SECRETS,
        database=engine.url.database,
        settings=settings(),
    )


def all_runs(engine: Engine) -> tuple[int, int]:
    """全库的对账行数与跑完的行数。"""
    statement = select(func.count(), func.count(ReconciliationRun.finished_at))
    with engine.connect() as db:
        return tuple(db.execute(statement).one())


def settle(engine: Engine, runner: ReconcileRunner, platform: MockPlatform) -> None:
    """一轮一轮地跑，直到一轮既不插行、也没跑完哪一行。"""
    for _ in range(MAX_ROUNDS):
        before = all_runs(engine)
        assert reconcile_round(engine, runner, platform) is None
        if all_runs(engine) == before:
            return
    raise AssertionError("reconcile rounds did not settle")


# --- 观察 ---


def runs_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    table = ReconciliationRun.__table__
    statement = (
        select(*table.columns)
        .where(ReconciliationRun.tenant_id == world.tenant_id)
        .order_by(ReconciliationRun.started_at, ReconciliationRun.run_id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def alerts(engine: Engine, world: PlatformWorld) -> list[tuple]:
    """(kind, channel_id, sku_id, platform_order_row_id, detail)，按记下的先后。"""
    statement = (
        select(
            PlatformAlert.kind,
            PlatformAlert.channel_id,
            PlatformAlert.sku_id,
            PlatformAlert.platform_order_row_id,
            PlatformAlert.detail,
        )
        .where(PlatformAlert.tenant_id == world.tenant_id)
        .order_by(PlatformAlert.created_at, PlatformAlert.alert_id)
    )
    with engine.connect() as db:
        return [tuple(row) for row in db.execute(statement)]


def row_id_of(engine: Engine, world: PlatformWorld, order_id: str) -> str:
    statement = select(PlatformOrder.platform_order_row_id).where(
        PlatformOrder.tenant_id == world.tenant_id,
        PlatformOrder.channel_id == world.channel_id,
        PlatformOrder.platform_order_id == order_id,
    )
    with engine.connect() as db:
        return db.execute(statement).scalar_one()


def stage_of(engine: Engine, world: PlatformWorld, order_id: str) -> str:
    statement = select(PlatformOrder.stage).where(
        PlatformOrder.tenant_id == world.tenant_id,
        PlatformOrder.platform_order_id == order_id,
    )
    with engine.connect() as db:
        return db.execute(statement).scalar_one()


def cancelled_of(engine: Engine, world: PlatformWorld, order_id: str) -> int:
    statement = select(PlatformOrderLine.cancelled_qty).where(
        PlatformOrderLine.tenant_id == world.tenant_id,
        PlatformOrderLine.platform_order_row_id == row_id_of(engine, world, order_id),
    )
    with engine.connect() as db:
        return db.execute(statement).scalar_one()


def hold_of(engine: Engine, world: PlatformWorld, sku_id: str) -> tuple:
    """这个 SKU 在 world 的 platform 入口的 (review_hold, 原因)。"""
    statement = select(ChannelAllocation.review_hold, ChannelAllocation.review_reason).where(
        ChannelAllocation.tenant_id == world.tenant_id,
        ChannelAllocation.channel_id == world.channel_id,
        ChannelAllocation.sku_id == sku_id,
    )
    with engine.connect() as db:
        held, reason = db.execute(statement).one()
    return bool(held), reason


def hold_logs(engine: Engine, world: PlatformWorld) -> list[str]:
    """review_hold_set 运营日志的 object_id（sku_id），按写入顺序。"""
    statement = (
        select(PlatformOpsLog.object_id)
        .where(
            PlatformOpsLog.tenant_id == world.tenant_id,
            PlatformOpsLog.action == "review_hold_set",
        )
        .order_by(PlatformOpsLog.id)
    )
    with engine.connect() as db:
        return list(db.execute(statement).scalars())


def order_reads(platform: MockPlatform) -> int:
    """模拟平台收到的 read_order 次数。"""
    return sum(1 for request in platform.requests if urlsplit(request.url).path == ORDER_PATH)


# --- 定时的一轮 ---


def test_a_consistent_tenant_gets_one_scheduled_run_a_day(engine, world, platform):
    _sku_id, item_id = mapped_sku(engine, world)
    order = snapshot(engine, world, item_id, 2)
    deliver(engine, world, order)
    platform.set_order(order)
    runner = ReconcileRunner()

    settle(engine, runner, platform)
    [run] = runs_of(engine, world)
    assert run["run_id"].startswith("rcn_")
    assert (run["trigger"], run["credential_id"]) == ("scheduled", None)
    assert run["finished_at"] is not None
    assert run["discrepancy_count"] == 0
    assert alerts(engine, world) == []
    # 未结的订单逐单读过平台。
    assert order_reads(platform) == 1

    # 24 小时之内不再插入。
    settle(engine, runner, platform)
    assert len(runs_of(engine, world)) == 1


def test_a_manual_request_runs_while_writes_are_paused(engine, world, platform):
    set_write_pause(engine, world, True)
    run_id = request_run(engine, world)
    runner = ReconcileRunner()

    # 下一轮执行 manual 行；写入暂停设上时不插 scheduled 行。
    settle(engine, runner, platform)
    [run] = runs_of(engine, world)
    assert (run["run_id"], run["trigger"]) == (run_id, "manual")
    assert (run["finished_at"] is not None, run["discrepancy_count"]) == (True, 0)

    # 解除写入暂停之后才有定时的。
    set_write_pause(engine, world, False)
    settle(engine, runner, platform)
    assert [run["trigger"] for run in runs_of(engine, world)] == ["manual", "scheduled"]


def test_a_held_job_lock_skips_the_round(engine, world, platform):
    calls = len(platform.requests)
    name = job_lock_name(engine.url.database, RECONCILE_JOB)
    holder = hold_lock(engine, name)
    try:
        assert reconcile_round(engine, ReconcileRunner(), platform) == SKIPPED
    finally:
        release(holder, name)
    assert runs_of(engine, world) == []
    assert len(platform.requests) == calls


# --- 平台订单 ---


def test_order_differences_are_alerted_and_held_once(engine, world, platform):
    # A：平台上多了一次取消，收件箱漏了（写进去之后直接删掉）。
    sku_a, item_a = mapped_sku(engine, world)
    order_a = snapshot(engine, world, item_a, 2)
    cancelled_at = order_a.created_at + timedelta(minutes=5)
    order_a = replace(
        order_a,
        updated_at=cancelled_at,
        lines=(OrderLine("L-1", item_a, "-", 2, 1),),
        cancellations=(Cancellation(None, cancelled_at, (CancellationLine("L-1", 1, 1),)),),
    )
    record(engine, world, order_a)
    with engine.begin() as db:
        db.execute(
            delete(PlatformEvent).where(
                PlatformEvent.tenant_id == world.tenant_id,
                PlatformEvent.platform_order_id == order_a.platform_order_id,
                PlatformEvent.action == "cancelled",
            )
        )
    process(engine, world, order_a.platform_order_id)
    assert cancelled_of(engine, world, order_a.platform_order_id) == 0
    platform.set_order(order_a)

    # B：平台上没有这个订单。
    sku_b, item_b = mapped_sku(engine, world)
    order_b = snapshot(engine, world, item_b, 1)
    deliver(engine, world, order_b)

    # C：unpaid 订单 Core 的 cancelled_qty 被直接改大（pending 一并改，不变量照样对得上）。
    sku_c, item_c = mapped_sku(engine, world)
    order_c = snapshot(engine, world, item_c, 2)
    deliver(engine, world, order_c)
    platform.set_order(order_c)
    row_c = row_id_of(engine, world, order_c.platform_order_id)
    with engine.begin() as db:
        db.execute(
            update(PlatformOrderLine)
            .where(
                PlatformOrderLine.tenant_id == world.tenant_id,
                PlatformOrderLine.platform_order_row_id == row_c,
            )
            .values(cancelled_qty=1)
        )
        db.execute(
            update(ChannelAllocation)
            .where(
                ChannelAllocation.tenant_id == world.tenant_id,
                ChannelAllocation.channel_id == world.channel_id,
                ChannelAllocation.sku_id == sku_c,
            )
            .values(pending=ChannelAllocation.pending - 1)
        )

    # D：committed 之后有一次退款取消：平台的 cancelled_total 为 1，Core 不记 cancelled_qty。
    sku_d, item_d = mapped_sku(engine, world)
    order_d = snapshot(engine, world, item_d, 3)
    ready_at = order_d.created_at + timedelta(minutes=1)
    refunded_at = order_d.created_at + timedelta(minutes=2)
    order_d = replace(
        order_d,
        updated_at=refunded_at,
        ready_to_ship_at=ready_at,
        lines=(OrderLine("L-1", item_d, "-", 3, 1),),
        cancellations=(Cancellation("RF-1", refunded_at, (CancellationLine("L-1", 1, 1),)),),
    )
    deliver(engine, world, order_d)
    platform.set_order(order_d)
    assert stage_of(engine, world, order_d.platform_order_id) == "committed"
    assert cancelled_of(engine, world, order_d.platform_order_id) == 0

    assert reconcile(engine, world, platform) == 2

    # A 补拉后处理掉，不算差异。
    assert cancelled_of(engine, world, order_a.platform_order_id) == 1
    row_b = row_id_of(engine, world, order_b.platform_order_id)
    expected = [
        ("reconcile_discrepancy", world.channel_id, None, row_b, {"code": "missing_on_platform"}),
        ("reconcile_discrepancy", world.channel_id, None, row_c, {"code": "cancelled_mismatch"}),
    ]
    assert sorted(alerts(engine, world), key=str) == sorted(expected, key=str)
    assert hold_of(engine, world, sku_b) == (True, "reconcile_discrepancy")
    assert hold_of(engine, world, sku_c) == (True, "reconcile_discrepancy")
    assert hold_of(engine, world, sku_a) == (False, None)
    assert hold_of(engine, world, sku_d) == (False, None)
    assert sorted(hold_logs(engine, world)) == sorted([sku_b, sku_c])
    # 差异不自动修：阶段与数量不动。
    assert stage_of(engine, world, order_b.platform_order_id) == "unpaid"
    assert cancelled_of(engine, world, order_c.platform_order_id) == 1

    # 再对账一次：照样计数，不再告警、不再设待核对。
    assert reconcile(engine, world, platform) == 2
    assert len(alerts(engine, world)) == 2
    assert len(hold_logs(engine, world)) == 2

    # 管理员确认了告警、解除了待核对：同样的差异不每天重设。
    admin_id = add_admin(engine, world)
    with engine.begin() as db:
        db.execute(
            update(PlatformAlert)
            .where(PlatformAlert.tenant_id == world.tenant_id)
            .values(acked_at=NOW, acked_credential_id=admin_id)
        )
    clear_review_hold(engine, world, sku_b)
    clear_review_hold(engine, world, sku_c)
    assert reconcile(engine, world, platform) == 2
    assert len(alerts(engine, world)) == 2
    assert hold_of(engine, world, sku_b) == (False, None)
    assert hold_of(engine, world, sku_c) == (False, None)


def test_an_unknown_order_read_is_not_a_discrepancy(engine, world, platform):
    sku_id, item_id = mapped_sku(engine, world)
    order = snapshot(engine, world, item_id, 2)
    deliver(engine, world, order)
    platform.set_order(order)
    platform.queue(READ_ORDER, Unknown)

    assert reconcile(engine, world, platform) == 0
    assert order_reads(platform) == 1
    assert alerts(engine, world) == []
    assert hold_of(engine, world, sku_id) == (False, None)


# --- 平台库存、配额约束与自查 ---


def test_a_platform_stock_difference_is_counted_and_held(engine, world, platform):
    sku_id, item_id = mapped_sku(engine, world, quota=5, stock=15)
    platform.set_model(item_id, None, stock=0)
    add_reconciliation_run(engine, world)
    PublishRunner().run_round(
        engine, {world.platform: platform}, SECRETS, settings(), database=engine.url.database
    )
    assert platform.stock(item_id, None) == 5

    # 有人在卖家后台把显示量改成 8。
    platform.set_stock(item_id, None, 8)
    assert reconcile(engine, world, platform) == 1
    assert hold_of(engine, world, sku_id) == (True, "readback_mismatch")
    assert [alert[0] for alert in alerts(engine, world)] == ["readback_mismatch"]
    # 不用 Q 覆盖平台。
    assert platform.stock(item_id, None) == 8


def test_an_over_allocated_sku_is_alerted_without_a_hold(engine, world, platform):
    # F = 5 − 2 − 10 − 0 = −7。
    sku_id = stocked_sku(engine, world, quota=10, stock=5)

    assert reconcile(engine, world, platform) == 1
    assert alerts(engine, world) == [("over_allocated", None, sku_id, None, {"unallocated": -7})]
    assert hold_of(engine, world, sku_id) == (False, None)
    assert hold_logs(engine, world) == []


def test_an_invariant_violation_is_alerted(engine, world, platform):
    # 直接改 pending：配额行上有 3 件已售未扣，却没有平台订单（自查第 6 项）。
    stocked_sku(engine, world, quota=0, stock=10, pending=3)

    assert reconcile(engine, world, platform) == 1
    detail = {
        "violation_count": 1,
        "checks": [CHANNEL_PENDING_VS_ORDERS],
        "truncated": False,
    }
    assert alerts(engine, world) == [("invariant_violation", None, None, None, detail)]


def test_a_manual_channel_is_not_read_but_checked(engine):
    world = create_world(
        engine,
        platform_shop_id=f"shop-{uuid4().hex[:12]}",
        mode="manual",
        connection_status="not_connected",
    )
    try:
        platform = MockPlatform(world.platform, world.platform_shop_id, WEBHOOK_SECRET)
        calls = len(platform.requests)
        # F = 5 − 2 − 10 − 1 = −8；pending 1 而没有平台订单。
        sku_id = stocked_sku(engine, world, quota=10, stock=5, pending=1)

        assert reconcile(engine, world, platform) == 2
        assert len(platform.requests) == calls
        assert [alert[:3] for alert in alerts(engine, world)] == [
            ("over_allocated", None, sku_id),
            ("invariant_violation", None, None),
        ]
        [run] = runs_of(engine, world)
        assert (run["finished_at"] is not None, run["discrepancy_count"]) == (True, 2)
    finally:
        purge_tenant(engine, world.tenant_id)
