"""收件箱处理、补拉、库存发布与读回四个作业的接入（契约 0.22 §8.6 第 4 条，
docs/PLATFORM_CHANNELS.md 第 3、4 节工作包 P4c、P4d 的作业部分），
以及对账与告警推送两个作业的接入（第 7、8 节工作包 P4e，CORE-TASK-125）。

就绪检查用后台开关为真、为假的生产应用（照 test_platform_callback_api）；两个 Runner 的一轮
在真 MySQL 上直接调，平台用 app/platforms/mock.py 的模拟适配器。造数与观察借
test_platform_intake、test_platform_pull 的辅助函数；每个测试建自己的租户，结束时 purge_tenant。
"""

from collections.abc import Callable, Iterator
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from app.config import Settings
from app.domain.environment import DEMO
from app.services.platform_intake import ACCEPTED, InboxRunner
from app.services.platform_pull import PullRunner
from tests.integration import test_platform_intake as intake
from tests.integration import test_platform_pull as pull
from tests.integration.platform_fixtures import (
    PlatformWorld,
    create_world,
    purge_tenant,
    set_takeover,
)
from tests.integration.test_admin_session_api import BASE_URL, production_app
from tests.integration.test_platform_callback_api import BASE_TASKS, ready_tasks, task_names

INBOX = "platform-inbox"
ORDER_PULL = "platform-order-pull"
PUBLISH = "platform-publish"
READBACK = "platform-readback"
RECONCILE = "platform-reconcile"
ALERT_NOTIFY = "platform-alert-notify"
OTHER_PLATFORM_JOBS = ["platform-oauth-state-purge", "platform-token-refresh"]
# 后台开关为真时另有的非平台作业（CORE-TASK-167）。
ADMIN_JOBS = ["admin-login-attempt-purge"]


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


# --- 后台开关与就绪检查 ---


def test_the_switch_on_lists_the_jobs_and_runs_them_with_the_app(engine):
    app = production_app(engine, admin_enabled=True)
    try:
        client = TestClient(app, base_url=BASE_URL)
        jobs = [INBOX, ORDER_PULL, PUBLISH, READBACK]
        expected = sorted(
            [*BASE_TASKS, *OTHER_PLATFORM_JOBS, *ADMIN_JOBS, *jobs, RECONCILE, ALERT_NOTIFY]
        )
        # 没进入 lifespan 时也列出（alive 为 false）。
        assert task_names(client) == expected
        # 与现有任务一起启动、一起停止（首次等 60 秒，测试里不会自己跑）。
        with client:
            running = {task["name"]: task for task in ready_tasks(client)}
            assert sorted(running) == expected
            assert all(running[name]["alive"] is True for name in jobs)
        stopped = {task["name"]: task for task in ready_tasks(client)}
        assert sorted(stopped) == expected
        assert all(stopped[name]["alive"] is False for name in jobs)
    finally:
        app.state.engine.dispose()


def test_the_switch_off_does_not_list_them(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        names = task_names(client)
        assert names == BASE_TASKS
        for name in (INBOX, ORDER_PULL, PUBLISH, READBACK):
            assert name not in names
    finally:
        app.state.engine.dispose()


def test_the_switch_on_lists_the_reconcile_and_alert_jobs_and_runs_them_with_the_app(engine):
    app = production_app(engine, admin_enabled=True)
    try:
        client = TestClient(app, base_url=BASE_URL)
        jobs = [RECONCILE, ALERT_NOTIFY]
        names = task_names(client)
        assert all(name in names for name in jobs)
        # 与现有任务一起启动、并行停止（首次等 60 秒，测试里不会自己跑）。
        with client:
            running = {task["name"]: task for task in ready_tasks(client)}
            assert all(running[name]["alive"] is True for name in jobs)
        stopped = {task["name"]: task for task in ready_tasks(client)}
        assert all(stopped[name]["alive"] is False for name in jobs)
    finally:
        app.state.engine.dispose()


def test_the_switch_off_does_not_list_the_reconcile_and_alert_jobs(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        names = task_names(client)
        assert names == BASE_TASKS
        assert RECONCILE not in names and ALERT_NOTIFY not in names
    finally:
        app.state.engine.dispose()


# --- 一轮的冒烟 ---


def test_an_inbox_round_processes_a_webhook_order(engine, world):
    item_id = intake.mapped_item(engine, world, quota=10, stock_balance=20)
    order_id = intake.new_order_id()
    batch = [
        intake.event(order_id, "created", intake.created(item_id)),
        intake.event(order_id, "ready_to_ship", intake.timed(intake.at(9))),
    ]
    assert intake.webhook(engine, world, batch) == ACCEPTED

    InboxRunner().run_round(engine, Settings(env=DEMO, reservation_ttl_seconds=intake.TTL))

    assert intake.order_row(engine, world, order_id)["stage"] == "committed"
    rows = intake.events_of(engine, world, order_id)
    assert {(row["action"], row["result"]) for row in rows} == {
        ("created", "applied"),
        ("ready_to_ship", "applied"),
    }


def test_an_order_pull_round_writes_pulled_events(engine, world):
    platform = pull.platform_of(world)
    pull.connect(engine, world, platform)
    now = pull.db_now(engine)
    set_takeover(engine, world, now - 2 * pull.HOUR)
    order_id = pull.new_order_id()
    platform.set_order(pull.snapshot(world, order_id, now - pull.HOUR, ready_at=now - pull.HOUR))

    PullRunner().run_round(engine, {world.platform: platform}, pull.SECRETS)

    assert pull.actions(engine, world, order_id) == ["ready_to_ship"]
    assert {row["source"] for row in pull.events_of(engine, world, order_id)} == {"pull"}
    assert pull.connection_row(engine, world)["pull_cursor"] is not None
