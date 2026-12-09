"""公网的平台 webhook（契约 0.22 §8.6 第 3 条，docs/PLATFORM_CHANNELS.md 第 3 节工作包 P4c）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_platform_callback_api），
应用的适配器换成 app/platforms/mock.py 的模拟平台（shopee、各测试自己的店铺 ID）。
请求不带会话 cookie 与 CSRF 头；请求体用模拟平台 signed_webhook 拼的原文。
"""

import logging
from collections.abc import Callable, Iterator
from dataclasses import replace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, create_engine, select

from app.models.platform import PlatformEvent
from app.platforms.base import WebhookEvent
from app.platforms.mock import SIGNATURE_HEADER, MockPlatform
from tests.integration.platform_fixtures import (
    SHOPEE,
    TIKTOK_SHOP,
    PlatformWorld,
    create_world,
    purge_tenant,
)
from tests.integration.test_admin_session_api import BASE_URL, production_app
from tests.integration.test_api_auth import error_of
from tests.integration.test_platform_callback_api import process_log

WEBHOOK_SECRET = b"mock-webhook-secret"
OK = {"status": "ok"}


def webhook_path(platform: str) -> str:
    return f"/api/v1/platforms/{platform}/webhook"


# --- 夹具 ---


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
def mock(world: PlatformWorld) -> MockPlatform:
    return MockPlatform(SHOPEE, world.platform_shop_id, WEBHOOK_SECRET)


@pytest.fixture
def client(engine: Engine, mock: MockPlatform) -> Iterator[TestClient]:
    app = production_app(engine, admin_enabled=True)
    app.state.platform_adapters = {SHOPEE: mock}
    try:
        yield TestClient(app, base_url=BASE_URL)
    finally:
        app.state.engine.dispose()


# --- 造数与观察 ---


def new_order_id() -> str:
    return f"2611{uuid4().hex[:10].upper()}"


def ready_to_ship(order_id: str) -> WebhookEvent:
    return WebhookEvent(
        platform_order_id=order_id,
        platform_line_id="",
        action="ready_to_ship",
        event_key=f"evt-{uuid4().hex}",
        payload={"platform_time": "2026-11-27T09:00:00Z"},
    )


def post(client: TestClient, headers: dict[str, str], body: bytes, platform: str = SHOPEE):
    """不带 cookie、不带 CSRF 头，原文作请求体。"""
    client.cookies.clear()
    return client.post(webhook_path(platform), content=body, headers=headers)


def events_of(engine: Engine, world: PlatformWorld) -> list[dict]:
    statement = (
        select(*PlatformEvent.__table__.columns)
        .where(PlatformEvent.tenant_id == world.tenant_id)
        .order_by(PlatformEvent.event_row_id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def assert_hidden(response, *secrets: str) -> None:
    """响应头与正文里都没有这些值。"""
    headers = "\n".join(f"{name}: {value}" for name, value in response.headers.items())
    for secret in secrets:
        assert secret not in headers
        assert secret not in response.text


# --- 收下 ---


def test_a_signed_webhook_is_accepted_into_the_inbox(client, engine, world, mock, caplog):
    caplog.set_level(logging.DEBUG)
    order_id = new_order_id()
    event = ready_to_ship(order_id)
    headers, body = mock.signed_webhook([event])
    signature = headers[SIGNATURE_HEADER]

    response = post(client, headers, body)

    assert response.status_code == 200
    assert response.json() == OK
    [row] = events_of(engine, world)
    assert (row["platform_order_id"], row["action"], row["source"]) == (
        order_id,
        "ready_to_ship",
        "webhook",
    )
    assert row["event_key"] == event.event_key
    assert row["applied_at"] is None
    assert_hidden(response, signature, order_id, event.event_key, world.platform_shop_id)
    # 进程日志（含访问日志）只有平台与结果，没有签名头与正文。
    logged = process_log(caplog)
    assert "webhook shopee: accepted" in logged
    assert webhook_path(SHOPEE) in logged
    for secret in (signature, body.decode("utf-8"), order_id, event.event_key):
        assert secret not in logged
    assert world.platform_shop_id not in logged

    # 平台重发：照样 200，去重键挡住、不多写。
    again = post(client, headers, body)
    assert again.status_code == 200
    assert again.json() == OK
    assert len(events_of(engine, world)) == 1


def test_a_manual_channel_or_an_unknown_shop_still_gets_ok(client, engine, make_world):
    manual = make_world(mode="manual")
    platform = MockPlatform(SHOPEE, manual.platform_shop_id, WEBHOOK_SECRET)
    client.app.state.platform_adapters = {SHOPEE: platform}
    headers, body = platform.signed_webhook([ready_to_ship(new_order_id())])
    response = post(client, headers, body)
    assert (response.status_code, response.json()) == (200, OK)
    assert events_of(engine, manual) == []

    headers, body = platform.signed_webhook(
        [ready_to_ship(new_order_id())], shop_id=f"shop-{uuid4().hex[:12]}"
    )
    response = post(client, headers, body)
    assert (response.status_code, response.json()) == (200, OK)


# --- 不收的 ---


def test_a_bad_signature_is_unauthorized_and_nothing_is_written(
    client, engine, world, mock, caplog
):
    caplog.set_level(logging.DEBUG)
    order_id = new_order_id()
    _, body = mock.signed_webhook([ready_to_ship(order_id)])
    forged = "0" * 64

    for headers in ({SIGNATURE_HEADER: forged}, {}):
        response = post(client, headers, body)
        assert error_of(response, 401)["code"] == "UNAUTHORIZED"
        assert_hidden(response, order_id, world.platform_shop_id)

    assert events_of(engine, world) == []
    logged = process_log(caplog)
    assert "webhook shopee: rejected" in logged
    assert forged not in logged
    assert order_id not in logged


def test_other_platform_paths_do_not_exist(client, engine, world, mock):
    headers, body = mock.signed_webhook([ready_to_ship(new_order_id())])
    for platform in ("lazada", "Shopee", "mock"):
        response = post(client, headers, body, platform)
        assert error_of(response, 404)["code"] == "NOT_FOUND"
    assert events_of(engine, world) == []


def test_a_platform_without_an_adapter_is_not_found(client, engine, world, mock):
    order_id = new_order_id()
    headers, body = mock.signed_webhook([ready_to_ship(order_id)])

    response = post(client, headers, body, TIKTOK_SHOP)

    assert error_of(response, 404)["code"] == "NOT_FOUND"
    assert_hidden(response, order_id)
    assert events_of(engine, world) == []


def test_a_body_over_128_kib_is_too_large(client, engine, world, mock):
    event = ready_to_ship(new_order_id())
    event = replace(event, payload={**event.payload, "padding": "x" * (128 * 1024)})
    headers, body = mock.signed_webhook([event])
    assert len(body) > 128 * 1024

    response = post(client, headers, body)

    assert error_of(response, 413)["code"] == "REQUEST_TOO_LARGE"
    assert_hidden(response, event.platform_order_id)
    assert events_of(engine, world) == []


def test_an_unavailable_database_is_503(client, engine, world, mock, caplog):
    caplog.set_level(logging.DEBUG)
    order_id = new_order_id()
    headers, body = mock.signed_webhook([ready_to_ship(order_id)])
    signature = headers[SIGNATURE_HEADER]
    working = client.app.state.engine
    broken = create_engine(engine.url.set(database=f"missing_{uuid4().hex[:12]}"))
    client.app.state.engine = broken
    try:
        response = post(client, headers, body)
    finally:
        client.app.state.engine = working
        broken.dispose()

    assert error_of(response, 503)["code"] == "UNAVAILABLE"
    assert_hidden(response, signature, order_id)
    assert events_of(engine, world) == []
    logged = process_log(caplog)
    assert "webhook shopee: database error" in logged
    assert signature not in logged
    assert order_id not in logged


def test_the_switch_off_has_no_webhook(engine, world, mock):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        headers, body = mock.signed_webhook([ready_to_ship(new_order_id())])
        for platform in (SHOPEE, TIKTOK_SHOP):
            response = post(client, headers, body, platform)
            assert error_of(response, 404)["code"] == "NOT_FOUND"
    finally:
        app.state.engine.dispose()
    assert events_of(engine, world) == []
