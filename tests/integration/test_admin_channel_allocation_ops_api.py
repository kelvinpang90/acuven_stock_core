"""后台的解除读回待核对（契约 0.23 §3.2 的 channel_allocations.review_hold 三列与
platform_ops_log 的 review_hold_cleared，§3.1 的锁序，§8.6 第 2 条，§10 第 3 条的角色表；
docs/PLATFORM_CHANNELS.md 第 4、5 节；CORE-TASK-152）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_write_pause_api），
真实登录取得会话 cookie 与 CSRF 令牌。数据用 platform_fixtures 建：本租户的连接为自动模式
（解除之后跑一轮发布用模拟适配器，做法照 test_platform_publish），别的租户为人工模式；
待核对直接用 set_allocation 设上（review_since 为 CONFIRMED_AT）。
测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

from collections.abc import Iterator
from datetime import timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.models.platform import AllocationChange, ChannelAllocation
from app.models.platform_ops import PlatformOpsLog
from app.platforms.mock import MockPlatform
from tests.integration.platform_fixtures import (
    CONFIRMED_AT,
    PlatformWorld,
    add_platform_channel,
    add_reconciliation_run,
    add_sku,
    create_world,
    purge_tenant,
    set_allocation,
    store_tokens,
    update_connection,
)
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_platform_orders_api import (
    Setup,
    SignedIn,
    _rows,
    data_of,
    idempotency_records,
    security_events,
)
from tests.integration.test_admin_session_api import (
    BASE_URL,
    logged_in,
    login,
    production_app,
    with_cookie,
)
from tests.integration.test_api_auth import error_of
from tests.integration.test_platform_publish import KEY, WEBHOOK_SECRET, ago, listed, run, writes

CLEAR_REVIEW_HOLD = "/api/v1/admin/channel-allocations/clear-review-hold"
ALLOCATION_KEYS = {
    "channel_id",
    "sku_id",
    "quota",
    "pending",
    "review_hold",
    "review_reason",
    "review_since",
    "manual_confirmed_quota",
    "manual_confirmed_at",
}
# set_allocation 设上待核对时的原因与时间。
HELD_REASON = "readback mismatch"
HELD_SINCE = format_timestamp(CONFIRMED_AT)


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
        world = create_world(engine, platform_shop_id=f"shop-{uuid4().hex[:12]}")
        tenant_ids.append(world.tenant_id)
        other = create_world(engine, mode="manual", platform_shop_id=f"shop-{uuid4().hex[:12]}")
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


@pytest.fixture
def platform(engine: Engine, setup: Setup) -> MockPlatform:
    """本租户的模拟平台：令牌存进连接（active，五项能力都可用），连接在 10 分钟前切到自动。"""
    world = setup.world
    mock = MockPlatform(world.platform, world.platform_shop_id, WEBHOOK_SECRET)
    store_tokens(
        engine,
        world,
        KEY,
        access_token=mock.current_access_token,
        refresh_token=mock.current_refresh_token,
        expires_in=timedelta(hours=4),
    )
    update_connection(engine, world, mode_changed_at=ago(10 * 60))
    return mock


# --- 请求与观察 ---


def new_key() -> str:
    return f"backoffice:clear-review-hold:{uuid4().hex}"


def body_of(channel_id: str, sku_id: str, **extra) -> dict:
    body = {
        "channel_id": channel_id,
        "sku_id": sku_id,
        "expected_review_since": HELD_SINCE,
        "reason": "checked on the platform",
    }
    return body | extra


def post(client: TestClient, admin: SignedIn, body: object, key: str | None = None):
    return client.post(CLEAR_REVIEW_HOLD, json=body, headers=admin.headers(key or new_key()))


def held_sku(engine: Engine, world: PlatformWorld, channel_id: str | None = None, **values) -> str:
    """一个新 SKU，它在这个入口（默认 world 的 platform 入口）的配额行设上了待核对。"""
    sku_id = add_sku(engine, world.tenant_id)
    set_allocation(engine, world, sku_id, channel_id=channel_id, review_hold=True, **values)
    return sku_id


def allocation_of(
    engine: Engine, world: PlatformWorld, sku_id: str, channel_id: str | None = None
) -> dict:
    [row] = _rows(
        engine,
        ChannelAllocation,
        ChannelAllocation.tenant_id == world.tenant_id,
        ChannelAllocation.channel_id == (channel_id or world.channel_id),
        ChannelAllocation.sku_id == sku_id,
    )
    return row


def ops_log_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def allocation_changes_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, AllocationChange, AllocationChange.tenant_id == world.tenant_id)


def at_plus_eight(value) -> str:
    """同一时刻写成 +08:00 的 RFC 3339：接口要换算成 UTC。"""
    return (value + timedelta(hours=8)).isoformat(timespec="microseconds") + "+08:00"


def invalid_field(response, field: str) -> None:
    error = error_of(response, 422)
    assert error["code"] == "INVALID_REQUEST"
    assert error["details"] == {"field": field}


def state_conflict(response) -> dict:
    error = error_of(response, 409)
    assert error["code"] == "STATE_CONFLICT"
    return error["details"]


# --- 解除 ---


def test_clearing_a_hold_empties_it_and_the_next_round_writes_the_quota(
    client, engine, setup, admin, platform
):
    world = setup.world
    item = listed(engine, world, platform, quota=5, stock=5)
    add_reconciliation_run(engine, world)
    run(engine, world, platform)
    assert writes(platform) == [(item.item_id, 5)]

    # 恢复了 Q 而平台没有自动加回，读回设上了待核对：发布不写。
    set_allocation(engine, world, item.sku_id, quota=6, review_hold=True)
    run(engine, world, platform)
    assert len(platform.writes) == 1
    changes_before = allocation_changes_of(engine, world)
    held = allocation_of(engine, world, item.sku_id)

    key = new_key()
    body = body_of(world.channel_id, item.sku_id, reason="  matched by hand  ")
    response = post(client, admin, body, key)
    data = data_of(response)
    assert "Idempotency-Replayed" not in response.headers
    assert data == {
        "channel_id": world.channel_id,
        "sku_id": item.sku_id,
        "quota": 6,
        "pending": 0,
        "review_hold": False,
        "review_reason": None,
        "review_since": None,
        "manual_confirmed_quota": None,
        "manual_confirmed_at": None,
    }

    row = allocation_of(engine, world, item.sku_id)
    assert not row["review_hold"]
    assert row["review_reason"] is None
    assert row["review_since"] is None
    assert (row["quota"], row["pending"]) == (held["quota"], held["pending"]) == (6, 0)
    assert allocation_changes_of(engine, world) == changes_before

    [log] = ops_log_of(engine, world)
    assert log["action"] == "review_hold_cleared"
    assert (log["object_type"], log["object_id"]) == ("sku", item.sku_id)
    four = {"channel_id": world.channel_id, "sku_id": item.sku_id}
    assert log["before"] == four | {"review_hold": True, "review_reason": HELD_REASON}
    assert log["after"] == four | {"review_hold": False, "review_reason": None}
    assert log["reason"] == "matched by hand"
    assert log["credential_id"] == admin.account.credential_id
    assert (log["actor_ref"], log["actor_role"]) == (admin.account.account_id, "stock_admin")
    assert log["request_id"] == response.headers["X-Request-ID"]
    assert len(idempotency_records(engine, world)) == 1

    # 同一提交键同内容再交：原响应，不多写日志。
    again = post(client, admin, body, key)
    assert again.status_code == 200
    assert again.headers["Idempotency-Replayed"] == "true"
    assert again.json() == response.json()
    assert len(ops_log_of(engine, world)) == 1

    # 解除之后的一轮按当前的 Q 写一次，之后不再写。
    run(engine, world, platform)
    run(engine, world, platform)
    assert writes(platform) == [(item.item_id, 5), (item.item_id, 6)]
    assert platform.stock(item.item_id, None) == 6


def test_an_inactive_platform_channel_can_be_cleared(client, engine, setup, admin):
    world = setup.world
    inactive_id = add_platform_channel(engine, world, status="inactive")
    sku_id = held_sku(engine, world, inactive_id, quota=2, manual_confirmed_quota=2)

    # 同一时刻写成 +08:00 也算相同。
    body = body_of(inactive_id, sku_id, expected_review_since=at_plus_eight(CONFIRMED_AT))
    data = data_of(post(client, admin, body))
    assert set(data) == ALLOCATION_KEYS
    assert (data["channel_id"], data["quota"], data["review_hold"]) == (inactive_id, 2, False)
    assert data["manual_confirmed_quota"] == 2
    assert data["manual_confirmed_at"] == format_timestamp(CONFIRMED_AT)
    assert not allocation_of(engine, world, sku_id, inactive_id)["review_hold"]
    [log] = ops_log_of(engine, world)
    assert log["after"]["channel_id"] == inactive_id


# --- 409 ---


def test_a_sku_that_is_not_on_hold_is_409(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    body = body_of(world.channel_id, sku_id)
    not_on_hold = {"reason": "not_on_hold"}

    # 没有配额行。
    assert state_conflict(post(client, admin, body)) == not_on_hold

    # 有配额行、没设上。
    set_allocation(engine, world, sku_id, quota=3)
    before = allocation_of(engine, world, sku_id)
    assert state_conflict(post(client, admin, body)) == not_on_hold
    assert allocation_of(engine, world, sku_id) == before
    assert ops_log_of(engine, world) == []


def test_a_hold_set_again_since_it_was_read_is_409(client, engine, setup, admin):
    world = setup.world
    sku_id = held_sku(engine, world, quota=4)
    before = allocation_of(engine, world, sku_id)

    seen = format_timestamp(CONFIRMED_AT - timedelta(microseconds=1))
    details = state_conflict(
        post(client, admin, body_of(world.channel_id, sku_id, expected_review_since=seen))
    )
    assert details == {"reason": "review_changed", "review_since": HELD_SINCE}
    assert allocation_of(engine, world, sku_id) == before
    assert ops_log_of(engine, world) == []

    # 带当前值再交就能解除。
    data = data_of(post(client, admin, body_of(world.channel_id, sku_id)))
    assert data["review_hold"] is False


# --- 预检 ---


def test_the_precheck_rejects_channels_and_skus(client, engine, setup, admin):
    world, other = setup.world, setup.other
    sku_id = held_sku(engine, world)
    other_sku = add_sku(engine, other.tenant_id)
    set_allocation(engine, other, other_sku, review_hold=True)

    missing = post(client, admin, body_of(new_id("chan"), sku_id))
    assert error_of(missing, 404)["code"] == "NOT_FOUND"
    assert security_events(engine, missing) == []

    foreign = post(client, admin, body_of(other.channel_id, sku_id))
    assert error_of(foreign, 404)["code"] == "NOT_FOUND"
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "channel", "id": other.channel_id}
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body

    backoffice = post(client, admin, body_of(world.backoffice_channel_id, sku_id))
    assert error_of(backoffice, 422)["code"] == "INVALID_REQUEST"
    assert security_events(engine, backoffice) == []

    missing_sku = post(client, admin, body_of(world.channel_id, new_id("sku")))
    assert error_of(missing_sku, 404)["code"] == "SKU_NOT_FOUND"
    assert security_events(engine, missing_sku) == []

    foreign_sku = post(client, admin, body_of(world.channel_id, other_sku))
    assert error_of(foreign_sku, 404)["code"] == "SKU_NOT_FOUND"
    [event] = security_events(engine, foreign_sku)
    assert event["event_type"] == "cross_tenant"
    assert event["details"] == {"object_type": "sku", "id": other_sku}
    foreign_body, missing_body = foreign_sku.json(), missing_sku.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body

    invalid_field(post(client, admin, body_of("x", sku_id)), "channel_id")
    invalid_field(post(client, admin, body_of(world.channel_id, "SKU-1")), "sku_id")

    assert allocation_of(engine, world, sku_id)["review_hold"]
    assert allocation_of(engine, other, other_sku)["review_hold"]
    assert ops_log_of(engine, world) == []
    assert ops_log_of(engine, other) == []
    assert idempotency_records(engine, world) == []


def test_rejected_requests_change_nothing(client, engine, setup, admin):
    world = setup.world
    sku_id = held_sku(engine, world)
    body = body_of(world.channel_id, sku_id)

    no_session = client.post(CLEAR_REVIEW_HOLD, json=body, headers={"Idempotency-Key": new_key()})
    assert no_session.status_code == 401
    bad_csrf = client.post(
        CLEAR_REVIEW_HOLD,
        json=body,
        headers=with_cookie(admin.token, **{"X-CSRF-Token": "x", "Idempotency-Key": new_key()}),
    )
    assert bad_csrf.status_code == 403
    no_key = client.post(
        CLEAR_REVIEW_HOLD,
        json=body,
        headers=with_cookie(admin.token, **{"X-CSRF-Token": admin.csrf}),
    )
    assert error_of(no_key, 400)["code"] == "INVALID_REQUEST"

    for bad in (
        body | {"review_hold": False},
        body | {"channel_id": None},
        body | {"sku_id": None},
        body | {"expected_review_since": None},
        body | {"reason": None},
        body | {"reason": "   "},
        body | {"reason": "a" * 501},
        {key: value for key, value in body.items() if key != "reason"},
        {key: value for key, value in body.items() if key != "expected_review_since"},
    ):
        error = error_of(post(client, admin, bad), 422)
        assert error["code"] == "INVALID_REQUEST"
    for since in ("2026-11-26T08:00:00", "yesterday"):
        bad = body | {"expected_review_since": since}
        invalid_field(post(client, admin, bad), "expected_review_since")

    assert allocation_of(engine, world, sku_id)["review_hold"]
    assert ops_log_of(engine, world) == []
    assert idempotency_records(engine, world) == []


# --- 后台开关 ---


def test_the_path_does_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        response = client.post(
            CLEAR_REVIEW_HOLD,
            json=body_of(new_id("chan"), new_id("sku")),
            headers={"Idempotency-Key": new_key()},
        )
    finally:
        app.state.engine.dispose()
    assert error_of(response, 404)["code"] == "NOT_FOUND"
