"""平台连接切换模式的命令体 switch_mode（docs/PLATFORM_CHANNELS.md 6.2 第 5 条；契约 0.22 §3.2、
0.24 §3.2，第 10 节第 3 条的角色表）。

在真 MySQL 上跑。接口另由 CORE-TASK-155 做，所以给应用挂一个测试专用的写路由，经后台执行器
run_admin（operation 为 platform_connections.mode）调命令体。命令上下文照
test_platform_authorization_service 的做法：主体是这个租户的 admin 主体，操作者是
(账号 ID, stock_admin)，按幂等键取测试登记的那一份，request_id、方法与路径取本次请求。
租户由 platform_fixtures 建，时间都相对数据库时间取；每个测试结束时在 finally 里 purge_tenant。
"""

from collections.abc import Callable, Iterator
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from typing import Annotated
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
from fastapi import Depends, Request
from fastapi.responses import Response
from fastapi.testclient import TestClient
from sqlalchemy import Engine, insert, select, text

from app.api.admin_executor import run_admin
from app.api.requests import ParsedBody, RequestBody, json_body
from app.config import Settings
from app.domain.ids import new_id
from app.domain.platform_auth import AVAILABLE, CAPABILITIES, READ_ORDERS, UNAVAILABLE
from app.domain.requests import STOCK_ADMIN, Actor
from app.main import create_app
from app.models.platform import ChannelAllocation, PlatformEvent
from app.models.platform_ops import ManualCheck, PlatformConnection, PlatformOpsLog
from app.platforms.base import OrderLine, OrderSnapshot
from app.platforms.mock import MockPlatform
from app.services.command_context import CommandContext
from app.services.platform_config import PlatformSecrets
from app.services.platform_connections import ModeBody, switch_mode
from app.services.platform_pull import PullRunner
from tests.integration.conftest import TEST_DATABASE_URL
from tests.integration.platform_fixtures import (
    CONFIRMED_AT,
    PlatformWorld,
    add_admin,
    add_platform_channel,
    add_platform_order,
    add_sku,
    create_world,
    purge_tenant,
    set_allocation,
    store_tokens,
    update_connection,
)

KEY = bytes(range(32))
SECRETS = PlatformSecrets(token_key=KEY)
WEBHOOK_SECRET = b"mock-webhook-secret"
URL = "/test/connection-mode"
OPERATION = "platform_connections.mode"
MINUTE = timedelta(minutes=1)
HOUR = timedelta(hours=1)
ALL_AVAILABLE = {name: AVAILABLE for name in CAPABILITIES}
LOG_KEYS = {"channel_id", "status", "mode", "capabilities"}
DUE = text("CURRENT_TIMESTAMP(6) - INTERVAL 1 SECOND")

# 测试登记的命令上下文，按幂等键取；每个测试结束时清空。
CONTEXTS: dict[str, CommandContext] = {}


# --- 测试专用路由 ---


class ModeRequest(RequestBody):
    channel_id: str
    mode: str
    reason: str


def _mount(app) -> None:
    parse = json_body(ModeRequest)

    def endpoint(
        request: Request, body: Annotated[ParsedBody[ModeRequest], Depends(parse)]
    ) -> Response:
        registered = CONTEXTS[request.headers["Idempotency-Key"]]
        context = replace(
            registered,
            request_id=request.state.request_id,
            http_method=request.method,
            path=request.scope["path"],
        )
        model = body.model
        command_body = ModeBody(channel_id=model.channel_id, mode=model.mode, reason=model.reason)
        return run_admin(
            request,
            context,
            OPERATION,
            lambda execution: switch_mode(execution, command_body),
            body=body,
        )

    app.add_api_route(URL, endpoint, methods=["POST"])


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def client(engine: Engine) -> Iterator[TestClient]:
    app = create_app(Settings(env="demo", git_sha="c" * 40, database_url=TEST_DATABASE_URL))
    _mount(app)
    try:
        yield TestClient(app)
    finally:
        app.state.engine.dispose()


@pytest.fixture(autouse=True)
def clear_contexts() -> Iterator[None]:
    yield
    CONTEXTS.clear()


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


@dataclass(frozen=True)
class Admin:
    credential_id: str
    account_id: str


def admin_of(engine: Engine, world: PlatformWorld) -> Admin:
    return Admin(add_admin(engine, world), new_id("adm"))


# --- 造数与观察 ---


def platform_of(world: PlatformWorld) -> MockPlatform:
    return MockPlatform(world.platform, world.platform_shop_id, WEBHOOK_SECRET)


def connect(
    engine: Engine,
    world: PlatformWorld,
    platform: MockPlatform,
    capabilities: dict[str, str] | None = None,
) -> None:
    """把模拟平台当前的两个令牌存进 world 的连接（active）。"""
    store_tokens(
        engine,
        world,
        KEY,
        access_token=platform.current_access_token,
        refresh_token=platform.current_refresh_token,
        expires_in=timedelta(hours=4),
        capabilities=capabilities,
    )


def manual_world(engine: Engine, make_world, *, since: timedelta = 3 * HOUR):
    """人工模式、active、五项能力都可用的入口，切到人工的时刻在数据库时间之前 since；
    返回 world、它的管理员与数据库时间。
    """
    world = make_world(mode="manual")
    connect(engine, world, platform_of(world))
    now = db_now(engine)
    update_connection(engine, world, mode_changed_at=now - since)
    return world, admin_of(engine, world), now


def switch(client: TestClient, world: PlatformWorld, admin: Admin, mode: str, reason="handover"):
    key = f"test:{uuid4().hex}"
    CONTEXTS[key] = CommandContext(
        tenant_id=world.tenant_id,
        channel_id=None,
        pool_id=None,
        credential_id=admin.credential_id,
        actor=Actor(admin.account_id, STOCK_ADMIN),
        request_id=new_id("req"),
        idempotency_key=key,
        reservation_ttl_seconds=None,
    )
    body = {"channel_id": world.channel_id, "mode": mode, "reason": reason}
    return client.post(URL, json=body, headers={"Idempotency-Key": key})


def data_of(response) -> dict:
    assert response.status_code == 200, response.text
    return response.json()["data"]


def error_of(response) -> dict:
    assert response.status_code == 409, response.text
    return response.json()["error"]


def db_now(engine: Engine) -> datetime:
    with engine.connect() as db:
        return db.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()


def stamp(value: datetime) -> str:
    return value.isoformat(timespec="microseconds") + "Z"


def add_check(
    engine: Engine, world: PlatformWorld, admin: Admin, checked_from: datetime, until: datetime
) -> None:
    with engine.begin() as db:
        db.execute(
            insert(ManualCheck).values(
                manual_check_id=new_id("mck"),
                tenant_id=world.tenant_id,
                channel_id=world.channel_id,
                checked_from=checked_from,
                checked_until=until,
                found_discrepancy=False,
                note=None,
                credential_id=admin.credential_id,
                actor_ref=admin.account_id,
                actor_role=STOCK_ADMIN,
                request_id=new_id("req"),
            )
        )


def add_manual_event(
    engine: Engine, world: PlatformWorld, admin: Admin, action: str, received_at: datetime
) -> None:
    """一条后台登记的收件箱事件（已处理）。"""
    with engine.begin() as db:
        db.execute(
            insert(PlatformEvent).values(
                event_row_id=new_id("pev"),
                tenant_id=world.tenant_id,
                channel_id=world.channel_id,
                platform_order_id=f"M{uuid4().hex[:10].upper()}",
                platform_line_id="",
                action=action,
                event_key=uuid4().hex,
                source="manual",
                payload={},
                manual_key=uuid4().hex,
                request_hash="0" * 64,
                received_at=received_at,
                applied_at=received_at,
                result="applied",
                credential_id=admin.credential_id,
            )
        )


def connection_row(engine: Engine, world: PlatformWorld) -> dict:
    statement = select(*PlatformConnection.__table__.columns).where(
        PlatformConnection.tenant_id == world.tenant_id,
        PlatformConnection.channel_id == world.channel_id,
    )
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def ops_log(engine: Engine, world: PlatformWorld) -> list[dict]:
    statement = (
        select(*PlatformOpsLog.__table__.columns)
        .where(PlatformOpsLog.tenant_id == world.tenant_id)
        .order_by(PlatformOpsLog.id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def confirmations(engine: Engine, world: PlatformWorld, channel_id: str) -> dict[str, tuple]:
    """这个入口各配额行的 (manual_confirmed_quota, manual_confirmed_at)，按 sku_id。"""
    statement = select(
        ChannelAllocation.sku_id,
        ChannelAllocation.manual_confirmed_quota,
        ChannelAllocation.manual_confirmed_at,
    ).where(
        ChannelAllocation.tenant_id == world.tenant_id,
        ChannelAllocation.channel_id == channel_id,
    )
    with engine.connect() as db:
        return {row.sku_id: (row[1], row[2]) for row in db.execute(statement)}


def order_calls(platform: MockPlatform) -> int:
    """模拟平台收到的读订单调用（按更新时间补拉与逐单补拉）。"""
    paths = [urlsplit(request.url).path for request in platform.requests]
    return sum(1 for path in paths if path.startswith("/api/orders"))


def assert_rejected(engine: Engine, world: PlatformWorld, before: dict) -> None:
    assert connection_row(engine, world) == before
    assert ops_log(engine, world) == []


# --- 切到自动 ---


def test_switching_to_auto_takes_over_at_the_last_check(engine, client, make_world):
    world, admin, now = manual_world(engine, make_world)
    before = connection_row(engine, world)
    checked_until = now - HOUR
    add_check(engine, world, admin, now - 3 * HOUR, checked_until)
    # 核对之前的人工登记与核对之后的退货验收都不挡切换。
    add_manual_event(engine, world, admin, "created", now - 2 * HOUR)
    add_manual_event(engine, world, admin, "return_received", now - 30 * MINUTE)

    data = data_of(switch(client, world, admin, "auto", reason="platform connected"))
    after_switch = db_now(engine)

    row = connection_row(engine, world)
    assert row["mode"] == "auto"
    assert row["takeover_at"] == checked_until
    assert row["pull_cursor"] == row["takeover_at"]
    assert before["mode_changed_at"] < row["mode_changed_at"] <= after_switch
    assert row["status"] == "active"
    assert data["channel_id"] == world.channel_id
    assert data["mode"] == "auto"
    assert data["takeover_at"] == stamp(checked_until)
    assert data["pull_cursor"] == stamp(checked_until)
    assert data["mode_changed_at"] == stamp(row["mode_changed_at"])
    assert data["auto_sync"] is True

    [log] = ops_log(engine, world)
    assert log["action"] == "connection_mode_changed"
    assert log["object_type"] == "channel"
    assert log["object_id"] == world.channel_id
    assert set(log["before"]) == set(log["after"]) == LOG_KEYS
    assert log["before"] == {
        "channel_id": world.channel_id,
        "status": "active",
        "mode": "manual",
        "capabilities": ALL_AVAILABLE,
    }
    assert log["after"] == log["before"] | {"mode": "auto"}
    assert log["reason"] == "platform connected"
    assert log["credential_id"] == admin.credential_id
    assert log["actor_ref"] == admin.account_id
    assert log["actor_role"] == STOCK_ADMIN
    assert log["request_id"] is not None


def test_without_a_check_since_the_switch_the_takeover_is_the_switch_time(
    engine, client, make_world
):
    world, admin, now = manual_world(engine, make_world)
    mode_changed_at = connection_row(engine, world)["mode_changed_at"]
    # 切到人工之前的核对不算数。
    add_check(engine, world, admin, now - 6 * HOUR, now - 5 * HOUR)

    data_of(switch(client, world, admin, "auto"))

    row = connection_row(engine, world)
    assert row["takeover_at"] == mode_changed_at
    assert row["pull_cursor"] == mode_changed_at


def test_an_overdue_check_is_rejected_until_a_check_is_recorded(engine, client, make_world):
    world, admin, now = manual_world(engine, make_world, since=13 * HOUR)
    before = connection_row(engine, world)

    error = error_of(switch(client, world, admin, "auto"))

    assert error["code"] == "MANUAL_CHECK_OVERDUE"
    assert_rejected(engine, world, before)

    checked_until = now - MINUTE
    add_check(engine, world, admin, now - 13 * HOUR, checked_until)
    data_of(switch(client, world, admin, "auto"))
    row = connection_row(engine, world)
    assert row["mode"] == "auto"
    assert row["takeover_at"] == checked_until


def test_a_channel_that_is_not_connected_is_rejected(engine, client, make_world):
    world = make_world(mode="manual", connection_status="not_connected")
    admin = admin_of(engine, world)
    before = connection_row(engine, world)

    error = error_of(switch(client, world, admin, "auto"))

    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"reason": "not_connected"}
    assert_rejected(engine, world, before)


def test_a_connection_that_cannot_read_orders_is_rejected(engine, client, make_world):
    world = make_world(mode="manual")
    connect(engine, world, platform_of(world), {**ALL_AVAILABLE, READ_ORDERS: UNAVAILABLE})
    admin = admin_of(engine, world)
    before = connection_row(engine, world)

    error = error_of(switch(client, world, admin, "auto"))

    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"reason": "capability_missing"}
    assert_rejected(engine, world, before)


def test_manual_registrations_after_the_check_are_rejected_until_checked_again(
    engine, client, make_world
):
    world, admin, now = manual_world(engine, make_world)
    add_check(engine, world, admin, now - 3 * HOUR, now - 2 * HOUR)
    add_manual_event(engine, world, admin, "shipped", now - HOUR)
    before = connection_row(engine, world)

    error = error_of(switch(client, world, admin, "auto"))

    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"reason": "manual_events_after_check"}
    assert_rejected(engine, world, before)

    checked_until = now - MINUTE
    add_check(engine, world, admin, now - 2 * HOUR, checked_until)
    data_of(switch(client, world, admin, "auto"))
    row = connection_row(engine, world)
    assert row["mode"] == "auto"
    assert row["takeover_at"] == checked_until
    assert row["pull_cursor"] == checked_until


def test_switching_to_the_current_mode_is_rejected(engine, client, make_world):
    world = make_world()
    connect(engine, world, platform_of(world))
    admin = admin_of(engine, world)
    before = connection_row(engine, world)

    error = error_of(switch(client, world, admin, "auto"))

    assert error["code"] == "STATE_CONFLICT"
    assert error["details"] == {"reason": "mode_unchanged"}
    assert_rejected(engine, world, before)


# --- 切到人工 ---


def test_switching_to_manual_clears_this_channels_confirmations(engine, client, make_world):
    world = make_world()
    connect(engine, world, platform_of(world))
    now = db_now(engine)
    takeover_at, pull_cursor = now - 5 * HOUR, now - 10 * MINUTE
    update_connection(
        engine, world, status="auth_failed", takeover_at=takeover_at, pull_cursor=pull_cursor
    )
    other = add_platform_channel(engine, world, platform_shop_id=f"shop-{uuid4().hex[:12]}")
    first, second = add_sku(engine, world.tenant_id), add_sku(engine, world.tenant_id)
    for sku_id in (first, second):
        set_allocation(engine, world, sku_id, quota=5, manual_confirmed_quota=3)
        set_allocation(engine, world, sku_id, quota=5, manual_confirmed_quota=4, channel_id=other)
    admin = admin_of(engine, world)
    before = connection_row(engine, world)

    data = data_of(switch(client, world, admin, "manual", reason="platform outage"))

    row = connection_row(engine, world)
    assert row["mode"] == "manual"
    assert row["status"] == "auth_failed"
    assert row["mode_changed_at"] > before["mode_changed_at"]
    assert row["takeover_at"] == takeover_at
    assert row["pull_cursor"] == pull_cursor
    assert data["mode"] == "manual"
    assert data["takeover_at"] == stamp(takeover_at)
    assert data["pull_cursor"] == stamp(pull_cursor)
    assert confirmations(engine, world, world.channel_id) == {
        first: (None, None),
        second: (None, None),
    }
    assert confirmations(engine, world, other) == {
        first: (4, CONFIRMED_AT),
        second: (4, CONFIRMED_AT),
    }
    [log] = ops_log(engine, world)
    assert log["action"] == "connection_mode_changed"
    assert log["before"]["mode"] == "auto"
    assert log["before"]["status"] == "auth_failed"
    assert log["after"] == log["before"] | {"mode": "manual"}
    assert log["reason"] == "platform outage"
    assert log["actor_role"] == STOCK_ADMIN


def test_after_switching_to_manual_the_pull_job_skips_the_channel(engine, client, make_world):
    world = make_world()
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    update_connection(engine, world, takeover_at=now - 2 * HOUR)
    order_id = f"2611{uuid4().hex[:10].upper()}"
    add_platform_order(engine, world, order_id, next_pull_at=DUE)
    platform.set_order(
        OrderSnapshot(
            platform_order_id=order_id,
            shop_id=world.platform_shop_id,
            updated_at=now - HOUR,
            created_at=now - 90 * MINUTE,
            ready_to_ship_at=now - HOUR,
            return_requested_at=None,
            lines=(OrderLine("L-1", "item-1", "-", 2, 0),),
        )
    )
    admin = admin_of(engine, world)

    data_of(switch(client, world, admin, "manual"))
    PullRunner().run_round(engine, {world.platform: platform}, SECRETS)

    assert order_calls(platform) == 0


# --- 切回自动的游标 ---


def test_switching_back_to_auto_rewinds_the_cursor_to_the_manual_period(engine, client, make_world):
    world, admin, now = manual_world(engine, make_world)
    data_of(switch(client, world, admin, "auto"))

    # 原游标早于人工期的开始：取原游标。
    cursor = now - 10 * MINUTE
    update_connection(engine, world, pull_cursor=cursor)
    data_of(switch(client, world, admin, "manual"))
    manual_since = connection_row(engine, world)["mode_changed_at"]
    assert cursor < manual_since
    data_of(switch(client, world, admin, "auto"))
    row = connection_row(engine, world)
    assert row["pull_cursor"] == cursor
    assert row["takeover_at"] == manual_since

    # 人工期的开始早于原游标：取人工期的开始。
    data_of(switch(client, world, admin, "manual"))
    manual_since = db_now(engine) - HOUR
    update_connection(engine, world, mode_changed_at=manual_since)
    assert manual_since < connection_row(engine, world)["pull_cursor"]
    data_of(switch(client, world, admin, "auto"))
    row = connection_row(engine, world)
    assert row["pull_cursor"] == manual_since
    assert row["takeover_at"] == manual_since

    # 原游标为空：取人工期的开始。
    data_of(switch(client, world, admin, "manual"))
    update_connection(engine, world, pull_cursor=None)
    manual_since = connection_row(engine, world)["mode_changed_at"]
    data_of(switch(client, world, admin, "auto"))
    row = connection_row(engine, world)
    assert row["pull_cursor"] == manual_since
    assert row["takeover_at"] == manual_since

    assert [log["after"]["mode"] for log in ops_log(engine, world)] == [
        "auto",
        "manual",
        "auto",
        "manual",
        "auto",
        "manual",
        "auto",
    ]
