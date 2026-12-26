"""后台的规格列表：从平台读一个入口的全部规格，每项带这个入口上挂着的平台商品
（docs/ADMIN_FRONTEND.md 第 9 节 G7，契约 §8.6 第 2 条的平台商品页，
docs/PLATFORM_CHANNELS.md 第 9、10 节）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上，真实登录取得会话 cookie。应用的适配器换成
包了一层的模拟平台（shopee、shop-1）：记下 list_models 收到的每个 ShopAuth，需要时改写平台给的
列表；主密钥换成测试的。数据用 platform_fixtures 建：本租户的连接为 active、两个令牌用主密钥
加密存下，另有别的租户；测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

import logging
from collections.abc import Callable, Iterator
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, delete, update

from app.api.catalog import format_timestamp
from app.domain.ids import new_id
from app.domain.platform_auth import AVAILABLE, CAPABILITIES, READ_MODELS
from app.models.inventory import SalesChannel
from app.models.platform import SkuListing
from app.models.platform_ops import PlatformAlert, PlatformConnection, PlatformOpsLog
from app.platforms.base import (
    LIST_MODELS,
    NO_MODEL,
    AuthFailed,
    AuthRevoked,
    PlatformModel,
    RateLimited,
    Rejected,
    ShopAuth,
    Unknown,
)
from app.platforms.mock import RETRY_AFTER_SECONDS, MockPlatform
from app.services.platform_config import UNCONFIGURED, PlatformSecrets
from tests.integration.platform_fixtures import (
    SHOPEE,
    PlatformWorld,
    add_listing,
    add_platform_channel,
    add_sku,
    create_world,
    purge_tenant,
    store_tokens,
    update_connection,
)
from tests.integration.test_admin_auth_service import World
from tests.integration.test_admin_platform_orders_api import (
    Setup,
    SignedIn,
    _rows,
    data_of,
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

CONNECTIONS = "/api/v1/admin/connections"
KEY = bytes(range(32))
SECRETS = PlatformSecrets(token_key=KEY)
WEBHOOK_SECRET = b"webhook-secret"
SHOP_ID = "shop-1"
ITEM_KEYS = {"platform_item_id", "platform_model_id", "name", "listing"}


def models_path(channel_id: str) -> str:
    return f"{CONNECTIONS}/{channel_id}/models"


class RecordingAdapter:
    """包一层模拟平台：记下 list_models 收到的 ShopAuth；设了 rewrite 时改写给出的列表。"""

    def __init__(self, inner: MockPlatform) -> None:
        self.inner = inner
        self.platform = inner.platform
        self.auths: list[ShopAuth] = []
        self.rewrite: Callable[[list[PlatformModel]], list[PlatformModel]] | None = None

    def list_models(self, auth: ShopAuth) -> list[PlatformModel]:
        self.auths.append(auth)
        models = self.inner.list_models(auth)
        return models if self.rewrite is None else self.rewrite(models)

    def __getattr__(self, name: str):
        return getattr(self.inner, name)


# --- 夹具 ---


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def mock() -> MockPlatform:
    return MockPlatform(SHOPEE, SHOP_ID, WEBHOOK_SECRET)


@pytest.fixture
def adapter(mock: MockPlatform) -> RecordingAdapter:
    return RecordingAdapter(mock)


@pytest.fixture
def client(engine: Engine, adapter: RecordingAdapter) -> Iterator[TestClient]:
    app = production_app(engine, admin_enabled=True)
    app.state.platform_adapters = {SHOPEE: adapter}
    app.state.platform_secrets = SECRETS
    try:
        yield TestClient(app, base_url=BASE_URL, follow_redirects=False)
    finally:
        app.state.engine.dispose()


@pytest.fixture
def setup(engine: Engine, mock: MockPlatform) -> Iterator[Setup]:
    tenant_ids: list[str] = []
    try:
        world = create_world(engine, platform_shop_id=SHOP_ID)
        tenant_ids.append(world.tenant_id)
        other = create_world(engine)
        tenant_ids.append(other.tenant_id)
        connect(engine, world, mock, world.channel_id)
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


# --- 造数据、请求与观察 ---


def connect(engine: Engine, world: PlatformWorld, mock: MockPlatform, channel_id: str) -> None:
    """把模拟平台当前的两个令牌用主密钥加密存进这个入口的连接（active，五项能力都可用）。"""
    store_tokens(
        engine,
        world,
        KEY,
        access_token=mock.current_access_token,
        refresh_token=mock.current_refresh_token,
        expires_in=timedelta(hours=2),
        channel_id=channel_id,
    )


def read_models(client: TestClient, admin: SignedIn, channel_id: str, **params):
    return client.get(models_path(channel_id), params=params, headers=with_cookie(admin.token))


def connection_row(engine: Engine, world: PlatformWorld, channel_id: str) -> dict:
    [row] = _rows(
        engine,
        PlatformConnection,
        PlatformConnection.tenant_id == world.tenant_id,
        PlatformConnection.channel_id == channel_id,
    )
    return row


def ops_log(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformOpsLog, PlatformOpsLog.tenant_id == world.tenant_id)


def alerts(engine: Engine, world: PlatformWorld) -> list[dict]:
    return _rows(engine, PlatformAlert, PlatformAlert.tenant_id == world.tenant_id)


def stored_listing(engine: Engine, listing_id: str) -> dict:
    """库里这条平台商品的表示：照接口的字段直接从表里读出。"""
    [row] = _rows(engine, SkuListing, SkuListing.listing_id == listing_id)
    return {
        "listing_id": row["listing_id"],
        "channel_id": row["channel_id"],
        "platform_item_id": row["platform_item_id"],
        "platform_model_id": row["platform_model_id"],
        "sku_id": row["sku_id"],
        "status": row["status"],
        "version": row["version"],
        "created_at": format_timestamp(row["created_at"]),
        "updated_at": format_timestamp(row["updated_at"]),
    }


def assert_refused(response, status: int, code: str, details: dict | None = None) -> None:
    error = error_of(response, status)
    assert error["code"] == code
    if details is not None:
        assert error["details"] == details


# --- 成功 ---


def test_the_models_come_with_the_listings_of_this_channel(
    client, engine, setup, admin, mock, adapter
):
    world = setup.world
    mock.set_model("item-2", "m-a", name="Blue tee")
    mock.set_model("item-1", "m-b", name="Red tee")
    mock.set_model("item-1", None, name="Plain tee")
    linked = add_listing(engine, world, add_sku(engine, world.tenant_id), "item-1", NO_MODEL)
    unlinked = add_listing(
        engine, world, add_sku(engine, world.tenant_id), "item-1", "m-b", status="inactive"
    )
    # 别的入口上同一对 ID 的平台商品不算。
    elsewhere = add_platform_channel(engine, world)
    other_sku = add_sku(engine, world.tenant_id)
    add_listing(engine, world, other_sku, "item-2", "m-a", channel_id=elsewhere)

    response = read_models(client, admin, world.channel_id)

    data = data_of(response)
    assert set(data) == {"channel_id", "platform", "items"}
    assert (data["channel_id"], data["platform"]) == (world.channel_id, SHOPEE)
    assert data["items"] == [
        {
            "platform_item_id": "item-1",
            "platform_model_id": NO_MODEL,
            "name": "Plain tee",
            "listing": stored_listing(engine, linked),
        },
        {
            "platform_item_id": "item-1",
            "platform_model_id": "m-b",
            "name": "Red tee",
            "listing": stored_listing(engine, unlinked),
        },
        {
            "platform_item_id": "item-2",
            "platform_model_id": "m-a",
            "name": "Blue tee",
            "listing": None,
        },
    ]
    assert data["items"][0]["listing"]["status"] == "active"
    assert data["items"][1]["listing"]["status"] == "inactive"
    # 店铺 ID 是这个入口的，令牌是解回的原文。
    assert adapter.auths == [ShopAuth(SHOP_ID, mock.current_access_token)]
    assert mock.current_access_token not in response.text


def test_the_items_are_sorted_by_code_point_and_the_first_duplicate_wins(
    client, engine, setup, admin, adapter
):
    world = setup.world
    adapter.rewrite = lambda _: [
        PlatformModel("b-item", "m-1", "first"),
        PlatformModel("b-item", "m-2", "second"),
        PlatformModel("B-item", NO_MODEL, "upper"),
        PlatformModel("b-item", "m-1", "duplicate"),
        PlatformModel("a-item", "m-1", "lower"),
    ]

    data = data_of(read_models(client, admin, world.channel_id))

    # 大写字母的码点比小写的小；同一对只留第一条。
    rows = [
        (item["platform_item_id"], item["platform_model_id"], item["name"])
        for item in data["items"]
    ]
    assert rows == [
        ("B-item", NO_MODEL, "upper"),
        ("a-item", "m-1", "lower"),
        ("b-item", "m-1", "first"),
        ("b-item", "m-2", "second"),
    ]
    assert all(set(item) == ITEM_KEYS and item["listing"] is None for item in data["items"])


def test_an_inactive_platform_channel_can_be_read(client, engine, setup, admin, mock, adapter):
    world = setup.world
    with engine.begin() as db:
        db.execute(
            update(SalesChannel)
            .where(
                SalesChannel.tenant_id == world.tenant_id,
                SalesChannel.channel_id == world.channel_id,
            )
            .values(status="inactive")
        )
    mock.set_model("item-1", "m-1", name="Tee")

    data = data_of(read_models(client, admin, world.channel_id))

    assert data["items"] == [
        {"platform_item_id": "item-1", "platform_model_id": "m-1", "name": "Tee", "listing": None}
    ]
    assert adapter.auths == [ShopAuth(SHOP_ID, mock.current_access_token)]


def test_query_parameters_are_refused(client, engine, setup, admin, adapter):
    response = read_models(client, admin, setup.world.channel_id, limit="1")
    assert_refused(response, 422, "INVALID_REQUEST")
    assert adapter.auths == []


# --- 调平台之前的拒绝 ---


def test_the_channel_checks_come_before_the_platform(client, engine, setup, admin, mock, adapter):
    world, other = setup.world, setup.other

    assert client.get(models_path(world.channel_id)).status_code == 401
    bad_id = read_models(client, admin, "not-an-id")
    assert_refused(bad_id, 422, "INVALID_REQUEST", {"parameter": "channel_id"})

    missing = read_models(client, admin, new_id("chan"))
    assert_refused(missing, 404, "NOT_FOUND")
    assert security_events(engine, missing) == []
    foreign = read_models(client, admin, other.channel_id)
    assert_refused(foreign, 404, "NOT_FOUND")
    [event] = security_events(engine, foreign)
    assert event["event_type"] == "cross_tenant"
    assert event["actor_ref"] == admin.account.account_id
    assert event["details"] == {"object_type": "channel", "id": other.channel_id}
    foreign_body, missing_body = foreign.json(), missing.json()
    del foreign_body["request_id"], missing_body["request_id"]
    assert foreign_body == missing_body

    backoffice = read_models(client, admin, world.backoffice_channel_id)
    assert_refused(backoffice, 422, "INVALID_REQUEST", {"channel_id": world.backoffice_channel_id})

    assert adapter.auths == [] and mock.requests == []


@pytest.mark.parametrize("status", ["not_connected", "auth_failed"])
def test_a_connection_that_is_not_active_is_refused(
    client, engine, setup, admin, mock, adapter, status
):
    world = setup.world
    update_connection(engine, world, status=status)

    response = read_models(client, admin, world.channel_id)

    assert_refused(
        response, 409, "STATE_CONFLICT", {"reason": "connection_not_active", "status": status}
    )
    assert adapter.auths == [] and mock.requests == []


def test_a_channel_without_a_connection_row_counts_as_not_connected(
    client, engine, setup, admin, mock, adapter
):
    world = setup.world
    channel_id = add_platform_channel(engine, world, platform=SHOPEE, platform_shop_id="shop-8")
    with engine.begin() as db:
        db.execute(
            delete(PlatformConnection).where(
                PlatformConnection.tenant_id == world.tenant_id,
                PlatformConnection.channel_id == channel_id,
            )
        )

    response = read_models(client, admin, channel_id)

    assert_refused(
        response,
        409,
        "STATE_CONFLICT",
        {"reason": "connection_not_active", "status": "not_connected"},
    )
    assert adapter.auths == [] and mock.requests == []


@pytest.mark.parametrize(
    "capabilities",
    [
        {"read_models": AVAILABLE, "bogus": AVAILABLE},
        {"read_models": "yes"},
        {name: AVAILABLE for name in CAPABILITIES} | {READ_MODELS: "pending"},
        {name: AVAILABLE for name in CAPABILITIES if name != READ_MODELS},
    ],
)
def test_the_connection_must_be_able_to_read_models(
    client, engine, setup, admin, mock, adapter, capabilities
):
    world = setup.world
    update_connection(engine, world, capabilities=capabilities)

    response = read_models(client, admin, world.channel_id)

    assert_refused(response, 409, "STATE_CONFLICT", {"reason": "capability_unavailable"})
    assert adapter.auths == [] and mock.requests == []


def test_the_token_key_and_the_adapter_must_be_configured(
    client, engine, setup, admin, mock, adapter
):
    world = setup.world
    client.app.state.platform_secrets = UNCONFIGURED
    try:
        no_key = read_models(client, admin, world.channel_id)
    finally:
        client.app.state.platform_secrets = SECRETS
    assert_refused(no_key, 503, "UNAVAILABLE", {"reason": "token_key_missing"})

    client.app.state.platform_adapters = {}
    try:
        no_adapter = read_models(client, admin, world.channel_id)
    finally:
        client.app.state.platform_adapters = {SHOPEE: adapter}
    assert_refused(no_adapter, 503, "UNAVAILABLE", {"reason": "adapter_missing"})

    assert adapter.auths == [] and mock.requests == []


def test_an_unreadable_access_token_is_refused(client, engine, setup, admin, mock, adapter):
    world = setup.world
    ciphertext = connection_row(engine, world, world.channel_id)["access_token_ciphertext"]

    update_connection(engine, world, access_token_ciphertext=None)
    empty = read_models(client, admin, world.channel_id)
    assert_refused(empty, 409, "STATE_CONFLICT", {"reason": "token_unreadable"})

    tampered = ciphertext[:-1] + bytes([ciphertext[-1] ^ 0x01])
    update_connection(engine, world, access_token_ciphertext=tampered)
    changed = read_models(client, admin, world.channel_id)
    assert_refused(changed, 409, "STATE_CONFLICT", {"reason": "token_unreadable"})

    assert adapter.auths == [] and mock.requests == []


# --- 平台的失败 ---


@pytest.mark.parametrize(
    ("error", "status", "details"),
    [
        (AuthRevoked, 409, {"reason": "platform_auth_failed"}),
        (AuthFailed, 409, {"reason": "platform_auth_failed"}),
        (
            RateLimited,
            503,
            {"reason": "platform_rate_limited", "retry_after_seconds": RETRY_AFTER_SECONDS},
        ),
        (Unknown, 503, {"reason": "platform_unknown"}),
        (Rejected, 503, {"reason": "platform_rejected", "platform_code": "mock_rejected"}),
    ],
)
def test_platform_failures_change_nothing(
    client, engine, setup, admin, mock, adapter, caplog, error, status, details
):
    caplog.set_level(logging.INFO)
    world = setup.world
    mock.set_model("item-1", "m-1", name="Tee")
    before = connection_row(engine, world, world.channel_id)
    mock.queue(LIST_MODELS, error)

    response = read_models(client, admin, world.channel_id)

    code = "STATE_CONFLICT" if status == 409 else "UNAVAILABLE"
    assert_refused(response, status, code, details)
    assert len(adapter.auths) == 1
    assert connection_row(engine, world, world.channel_id) == before
    assert ops_log(engine, world) == []
    assert alerts(engine, world) == []
    token = mock.current_access_token
    assert token not in response.text
    assert token not in caplog.text
    assert any(
        "list models" in record.getMessage() and error.__name__ in record.getMessage()
        for record in caplog.records
    )


# --- 后台开关 ---


def test_the_path_does_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL, follow_redirects=False)
        response = client.get(models_path(new_id("chan")))
    finally:
        app.state.engine.dispose()
    assert_refused(response, 404, "NOT_FOUND")
