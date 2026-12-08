"""平台连接的作业服务：刷新令牌、改连接状态、严重告警与清理授权 state
（docs/PLATFORM_CHANNELS.md 第 2、8 节；契约 0.22 §3.2、§8.6 第 4 条）。

平台用 app/platforms/mock.py 的模拟平台；租户由 platform_fixtures 建，连接直接写成 active、
令牌用测试的主密钥加密。每个测试结束时删掉自己的租户。
"""

import json
import logging
from collections.abc import Callable, Iterator
from dataclasses import replace
from datetime import timedelta

import pytest
from sqlalchemy import Engine, insert, select, text, update

from app.domain.ids import new_id
from app.domain.periodic import SKIPPED
from app.domain.platform_auth import (
    AVAILABLE,
    CAPABILITIES,
    PENDING,
    REFRESH_AHEAD,
    TOKEN_REFRESH_JOB,
    UNAVAILABLE,
    WEBHOOK,
    WRITE_STOCK,
    job_lock_name,
    state_hash,
)
from app.domain.platform_cipher import ACCESS, REFRESH, decrypt_token, encrypt_token
from app.models.catalog import NOW
from app.models.platform_ops import (
    PlatformAlert,
    PlatformConnection,
    PlatformOAuthState,
    PlatformOpsLog,
)
from app.platforms.base import (
    REFRESH_TOKEN,
    AuthFailed,
    AuthRevoked,
    RateLimited,
    Rejected,
    TokenGrant,
    Unknown,
)
from app.platforms.mock import MockPlatform
from app.services import platform_connections
from app.services.platform_alerts import record_alert
from app.services.platform_config import UNCONFIGURED, PlatformSecrets
from app.services.platform_connections import (
    mark_connection_failed,
    purge_oauth_states,
    refresh_tokens,
)
from tests.integration.platform_fixtures import (
    TIKTOK_SHOP,
    PlatformWorld,
    add_admin,
    add_platform_channel,
    add_sku,
    create_world,
    purge_tenant,
    store_tokens,
)

KEY = bytes(range(32))
OTHER_KEY = bytes(range(1, 33))
SECRETS = PlatformSecrets(token_key=KEY)
WEBHOOK_SECRET = b"webhook-secret"
# 早于数据库时间加 REFRESH_AHEAD 即要刷新。
SOON = timedelta(minutes=10)
LATER = REFRESH_AHEAD + timedelta(hours=2)
EXPIRED = timedelta(minutes=-5)
ALL_AVAILABLE = {name: AVAILABLE for name in CAPABILITIES}
LOG_KEYS = {"channel_id", "status", "mode", "capabilities"}


# --- 夹具与辅助 ---


@pytest.fixture
def world(migrated_engine: Engine) -> Iterator[PlatformWorld]:
    created = create_world(migrated_engine)
    try:
        yield created
    finally:
        purge_tenant(migrated_engine, created.tenant_id)


@pytest.fixture
def mock(world: PlatformWorld) -> MockPlatform:
    return MockPlatform(world.platform, world.platform_shop_id, WEBHOOK_SECRET)


class Wrapped:
    """模拟平台的替身：refresh_token 的结果交给 after 改写（after 里也可以先改库），
    其余属性转给模拟平台。
    """

    def __init__(self, inner: MockPlatform, after: Callable[[TokenGrant], TokenGrant]) -> None:
        self.inner = inner
        self.platform = inner.platform
        self.after = after

    def refresh_token(self, shop_id: str, refresh_token: str) -> TokenGrant:
        return self.after(self.inner.refresh_token(shop_id, refresh_token))

    def __getattr__(self, name: str):
        return getattr(self.inner, name)


def connect(
    engine: Engine,
    world: PlatformWorld,
    mock: MockPlatform,
    *,
    expires_in: timedelta = SOON,
    capabilities: dict[str, str] | None = None,
) -> bytes:
    """把模拟平台当前的两个令牌存进 world 的连接；返回 refresh 密文。"""
    return store_tokens(
        engine,
        world,
        KEY,
        access_token=mock.current_access_token,
        refresh_token=mock.current_refresh_token,
        expires_in=expires_in,
        capabilities=capabilities,
    )


def run(engine: Engine, adapters, secrets: PlatformSecrets = SECRETS):
    return refresh_tokens(engine, adapters, secrets, database=engine.url.database)


def connection_row(engine: Engine, world: PlatformWorld, channel_id: str | None = None) -> dict:
    statement = select(*PlatformConnection.__table__.columns).where(
        PlatformConnection.tenant_id == world.tenant_id,
        PlatformConnection.channel_id == (channel_id or world.channel_id),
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


def alerts(engine: Engine, world: PlatformWorld) -> list[dict]:
    statement = (
        select(*PlatformAlert.__table__.columns)
        .where(PlatformAlert.tenant_id == world.tenant_id)
        .order_by(PlatformAlert.created_at, PlatformAlert.alert_id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def decrypted(world: PlatformWorld, blob: bytes, kind: str, channel_id: str | None = None) -> str:
    return decrypt_token(
        KEY, blob, tenant_id=world.tenant_id, channel_id=channel_id or world.channel_id, kind=kind
    )


def db_now(engine: Engine):
    with engine.connect() as db:
        return db.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()


def assert_no_tokens(rows: list, *tokens: str) -> None:
    for row in rows:
        shown = json.dumps(row["detail"])
        assert not any(token in shown for token in tokens)


def assert_failed_once(engine: Engine, world: PlatformWorld, status: str) -> None:
    """连接改成了 status，并且只写了一条 connection_status_changed 与一条 auth_failed 告警。"""
    assert connection_row(engine, world)["status"] == status
    [log] = ops_log(engine, world)
    assert log["action"] == "connection_status_changed"
    assert log["object_type"] == "channel"
    assert log["object_id"] == world.channel_id
    assert set(log["before"]) == LOG_KEYS
    assert set(log["after"]) == LOG_KEYS
    assert log["before"]["status"] == "active"
    assert log["after"]["status"] == status
    assert log["before"]["channel_id"] == log["after"]["channel_id"] == world.channel_id
    assert log["after"]["mode"] == "auto"
    assert log["credential_id"] == world.system_credential_id
    assert log["actor_ref"] is None
    assert log["actor_role"] is None
    assert log["request_id"] is None
    [alert] = alerts(engine, world)
    assert alert["kind"] == "auth_failed"
    assert alert["channel_id"] == world.channel_id
    assert alert["sku_id"] is None
    assert alert["platform_order_row_id"] is None


# --- 刷新成功 ---


def test_a_due_connection_is_refreshed_and_the_new_tokens_are_stored(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform
):
    old_refresh = connect(migrated_engine, world, mock)
    old_access_token, old_refresh_token = mock.current_access_token, mock.current_refresh_token
    before = db_now(migrated_engine)

    assert run(migrated_engine, {world.platform: mock}) is None

    row = connection_row(migrated_engine, world)
    assert row["status"] == "active"
    assert row["refresh_token_ciphertext"] != old_refresh
    access = decrypted(world, row["access_token_ciphertext"], ACCESS)
    refresh = decrypted(world, row["refresh_token_ciphertext"], REFRESH)
    assert access == mock.current_access_token != old_access_token
    assert refresh == mock.current_refresh_token != old_refresh_token
    assert row["access_token_expires_at"] > before + REFRESH_AHEAD
    assert row["refresh_token_expires_at"] is not None
    assert row["last_refreshed_at"] is not None and row["last_refreshed_at"] >= before
    assert row["capabilities"] == ALL_AVAILABLE
    assert [r.url.split("?")[0] for r in mock.requests] == [
        "https://shopee.mock.invalid/api/auth/refresh"
    ]
    assert ops_log(migrated_engine, world) == []
    assert alerts(migrated_engine, world) == []

    # 新的 access 不再快到期：下一轮不再刷新。
    assert run(migrated_engine, {world.platform: mock}) is None
    assert len(mock.requests) == 1


def test_a_connection_not_due_is_left_alone(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform
):
    old_refresh = connect(migrated_engine, world, mock, expires_in=LATER)
    assert run(migrated_engine, {world.platform: mock}) is None
    assert mock.requests == []
    row = connection_row(migrated_engine, world)
    assert row["refresh_token_ciphertext"] == old_refresh
    assert row["last_refreshed_at"] is None


def test_new_tokens_are_saved_before_capabilities_or_status_change(
    migrated_engine: Engine,
    world: PlatformWorld,
    mock: MockPlatform,
    monkeypatch: pytest.MonkeyPatch,
):
    old_refresh = connect(migrated_engine, world, mock)

    def broken(*args, **kwargs) -> None:
        raise RuntimeError("failed after saving the tokens")

    monkeypatch.setattr(platform_connections, "_apply_capabilities", broken)
    with pytest.raises(RuntimeError):
        run(migrated_engine, {world.platform: mock})

    row = connection_row(migrated_engine, world)
    assert row["status"] == "active"
    assert row["refresh_token_ciphertext"] != old_refresh
    assert decrypted(world, row["access_token_ciphertext"], ACCESS) == mock.current_access_token
    assert decrypted(world, row["refresh_token_ciphertext"], REFRESH) == mock.current_refresh_token
    assert row["last_refreshed_at"] is not None
    # 出错之后作业锁已放掉：别的连接立刻取得到。
    name = job_lock_name(migrated_engine.url.database, TOKEN_REFRESH_JOB)
    with migrated_engine.connect() as other:
        assert other.execute(text("SELECT GET_LOCK(:name, 0)"), {"name": name}).scalar() == 1
        other.execute(text("SELECT RELEASE_LOCK(:name)"), {"name": name})


def test_narrowed_capabilities_are_saved_and_the_connection_fails(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform
):
    connect(migrated_engine, world, mock)
    narrowed = ALL_AVAILABLE | {WRITE_STOCK: UNAVAILABLE}
    adapter = Wrapped(mock, lambda grant: replace(grant, capabilities=narrowed))

    run(migrated_engine, {world.platform: adapter})

    row = connection_row(migrated_engine, world)
    assert row["capabilities"] == narrowed
    # 新令牌照样存下了。
    assert decrypted(world, row["refresh_token_ciphertext"], REFRESH) == mock.current_refresh_token
    assert_failed_once(migrated_engine, world, "auth_failed")
    assert_no_tokens(
        alerts(migrated_engine, world), mock.current_access_token, mock.current_refresh_token
    )


def test_widened_capabilities_are_only_saved(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform
):
    connect(migrated_engine, world, mock, capabilities=ALL_AVAILABLE | {WEBHOOK: PENDING})

    run(migrated_engine, {world.platform: mock})

    row = connection_row(migrated_engine, world)
    assert row["status"] == "active"
    assert row["capabilities"] == ALL_AVAILABLE
    assert ops_log(migrated_engine, world) == []
    assert alerts(migrated_engine, world) == []


def test_invalid_capabilities_leave_them_unchanged(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform
):
    connect(migrated_engine, world, mock)
    adapter = Wrapped(mock, lambda grant: replace(grant, capabilities={"bogus": AVAILABLE}))

    run(migrated_engine, {world.platform: adapter})

    row = connection_row(migrated_engine, world)
    assert row["status"] == "active"
    assert row["capabilities"] == ALL_AVAILABLE
    assert decrypted(world, row["refresh_token_ciphertext"], REFRESH) == mock.current_refresh_token
    assert ops_log(migrated_engine, world) == []


# --- 刷新失败 ---


@pytest.mark.parametrize(
    ("error", "status"),
    [(AuthRevoked, "revoked"), (AuthFailed, "auth_failed"), (Rejected, "auth_failed")],
)
def test_refresh_failures_change_the_status_once(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform, error, status
):
    old_refresh = connect(migrated_engine, world, mock)
    mock.queue(REFRESH_TOKEN, error)

    run(migrated_engine, {world.platform: mock})

    assert connection_row(migrated_engine, world)["refresh_token_ciphertext"] == old_refresh
    assert_failed_once(migrated_engine, world, status)
    # 已不是 active：下一轮不再刷新，也不再多写。
    run(migrated_engine, {world.platform: mock})
    assert len(mock.requests) == 1
    assert len(ops_log(migrated_engine, world)) == 1


def test_a_different_shop_id_fails_the_connection(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform
):
    old_refresh = connect(migrated_engine, world, mock)
    adapter = Wrapped(mock, lambda grant: replace(grant, shop_id="another-shop"))

    run(migrated_engine, {world.platform: adapter})

    row = connection_row(migrated_engine, world)
    assert row["refresh_token_ciphertext"] == old_refresh
    assert row["last_refreshed_at"] is None
    assert_failed_once(migrated_engine, world, "auth_failed")


def test_a_refresh_token_that_cannot_be_decrypted_fails_the_connection(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform
):
    connect(migrated_engine, world, mock)
    foreign = encrypt_token(
        OTHER_KEY,
        bytes(12),
        mock.current_refresh_token,
        tenant_id=world.tenant_id,
        channel_id=world.channel_id,
        kind=REFRESH,
    )
    with migrated_engine.begin() as db:
        db.execute(
            update(PlatformConnection)
            .where(
                PlatformConnection.tenant_id == world.tenant_id,
                PlatformConnection.channel_id == world.channel_id,
            )
            .values(refresh_token_ciphertext=foreign)
        )

    run(migrated_engine, {world.platform: mock})

    assert mock.requests == []
    assert_failed_once(migrated_engine, world, "auth_failed")


@pytest.mark.parametrize("error", [Unknown, RateLimited])
def test_an_unknown_result_keeps_the_status_without_an_alert_before_expiry(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform, error
):
    old_refresh = connect(migrated_engine, world, mock)
    mock.queue(REFRESH_TOKEN, error)

    run(migrated_engine, {world.platform: mock})

    row = connection_row(migrated_engine, world)
    assert row["status"] == "active"
    assert row["refresh_token_ciphertext"] == old_refresh
    assert ops_log(migrated_engine, world) == []
    assert alerts(migrated_engine, world) == []


@pytest.mark.parametrize("error", [Unknown, RateLimited])
def test_an_unknown_result_after_expiry_alerts_once(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform, error
):
    old_refresh = connect(migrated_engine, world, mock, expires_in=EXPIRED)
    mock.queue(REFRESH_TOKEN, error)
    mock.queue(REFRESH_TOKEN, error)

    run(migrated_engine, {world.platform: mock})
    run(migrated_engine, {world.platform: mock})

    assert len(mock.requests) == 2
    row = connection_row(migrated_engine, world)
    assert row["status"] == "active"
    assert row["refresh_token_ciphertext"] == old_refresh
    assert ops_log(migrated_engine, world) == []
    [alert] = alerts(migrated_engine, world)
    assert alert["kind"] == "auth_failed"
    assert alert["channel_id"] == world.channel_id
    assert alert["first_sent_at"] is None
    assert alert["last_notified_at"] is None
    assert alert["notify_count"] == 0
    assert_no_tokens([alert], mock.current_access_token, mock.current_refresh_token)


# --- 刷新期间连接变了 ---


def _disconnect(engine: Engine, world: PlatformWorld) -> None:
    with engine.begin() as db:
        db.execute(
            update(PlatformConnection)
            .where(
                PlatformConnection.tenant_id == world.tenant_id,
                PlatformConnection.channel_id == world.channel_id,
            )
            .values(status="not_connected")
        )


def _replace_tokens(engine: Engine, world: PlatformWorld) -> None:
    replaced = encrypt_token(
        KEY,
        bytes(12),
        "replaced-refresh-token",
        tenant_id=world.tenant_id,
        channel_id=world.channel_id,
        kind=REFRESH,
    )
    with engine.begin() as db:
        db.execute(
            update(PlatformConnection)
            .where(
                PlatformConnection.tenant_id == world.tenant_id,
                PlatformConnection.channel_id == world.channel_id,
            )
            .values(refresh_token_ciphertext=replaced)
        )


@pytest.mark.parametrize(
    ("change", "status", "refresh_token"),
    [
        (_disconnect, "not_connected", None),
        (_replace_tokens, "active", "replaced-refresh-token"),
    ],
)
def test_tokens_are_dropped_when_the_connection_changed_meanwhile(
    migrated_engine: Engine,
    world: PlatformWorld,
    mock: MockPlatform,
    change,
    status,
    refresh_token,
):
    old_refresh = connect(migrated_engine, world, mock)
    old_access = connection_row(migrated_engine, world)["access_token_ciphertext"]
    narrowed = ALL_AVAILABLE | {WRITE_STOCK: UNAVAILABLE}

    def after(grant: TokenGrant) -> TokenGrant:
        change(migrated_engine, world)
        # 能力收窄也不会改状态：新令牌没存下，后面什么也不做。
        return replace(grant, capabilities=narrowed)

    run(migrated_engine, {world.platform: Wrapped(mock, after)})

    row = connection_row(migrated_engine, world)
    assert row["status"] == status
    assert row["access_token_ciphertext"] == old_access
    assert row["last_refreshed_at"] is None
    assert row["capabilities"] == ALL_AVAILABLE
    if refresh_token is None:
        assert row["refresh_token_ciphertext"] == old_refresh
    else:
        assert decrypted(world, row["refresh_token_ciphertext"], REFRESH) == refresh_token
    assert ops_log(migrated_engine, world) == []
    assert alerts(migrated_engine, world) == []


# --- 作业锁、适配器与主密钥 ---


def test_a_round_is_skipped_while_another_connection_holds_the_job_lock(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform
):
    old_refresh = connect(migrated_engine, world, mock)
    name = job_lock_name(migrated_engine.url.database, TOKEN_REFRESH_JOB)
    with migrated_engine.connect() as holder:
        assert holder.execute(text("SELECT GET_LOCK(:name, 0)"), {"name": name}).scalar() == 1
        try:
            assert run(migrated_engine, {world.platform: mock}) == SKIPPED
        finally:
            holder.execute(text("SELECT RELEASE_LOCK(:name)"), {"name": name})
            holder.rollback()

    assert mock.requests == []
    assert connection_row(migrated_engine, world)["refresh_token_ciphertext"] == old_refresh
    # 放掉之后照常刷新。
    assert run(migrated_engine, {world.platform: mock}) is None
    assert len(mock.requests) == 1


def test_a_connection_without_an_adapter_is_skipped(
    migrated_engine: Engine,
    world: PlatformWorld,
    mock: MockPlatform,
    caplog: pytest.LogCaptureFixture,
):
    caplog.set_level(logging.INFO, logger="app.api.platform_connections")
    connect(migrated_engine, world, mock)
    tiktok = add_platform_channel(migrated_engine, world, platform=TIKTOK_SHOP)
    tiktok_refresh = store_tokens(
        migrated_engine,
        world,
        KEY,
        access_token="tiktok-access",
        refresh_token="tiktok-refresh",
        expires_in=SOON,
        channel_id=tiktok,
    )

    run(migrated_engine, {world.platform: mock})

    assert len(mock.requests) == 1
    assert connection_row(migrated_engine, world)["last_refreshed_at"] is not None
    row = connection_row(migrated_engine, world, tiktok)
    assert row["status"] == "active"
    assert row["refresh_token_ciphertext"] == tiktok_refresh
    assert row["last_refreshed_at"] is None
    assert any(
        "no adapter" in record.getMessage() and tiktok in record.getMessage()
        for record in caplog.records
    )
    assert ops_log(migrated_engine, world) == []


def test_nothing_is_refreshed_without_the_token_key(
    migrated_engine: Engine,
    world: PlatformWorld,
    mock: MockPlatform,
    caplog: pytest.LogCaptureFixture,
):
    caplog.set_level(logging.INFO, logger="app.api.platform_connections")
    old_refresh = connect(migrated_engine, world, mock)

    assert run(migrated_engine, {world.platform: mock}, UNCONFIGURED) is None

    assert mock.requests == []
    assert connection_row(migrated_engine, world)["refresh_token_ciphertext"] == old_refresh
    assert any("not configured" in record.getMessage() for record in caplog.records)


# --- mark_connection_failed ---


def test_mark_connection_failed_writes_nothing_when_the_refresh_token_changed(
    migrated_engine: Engine, world: PlatformWorld, mock: MockPlatform
):
    refresh = connect(migrated_engine, world, mock)
    with migrated_engine.begin() as db:
        assert not mark_connection_failed(
            db,
            tenant_id=world.tenant_id,
            channel_id=world.channel_id,
            status="auth_failed",
            expected_refresh_ciphertext=refresh + b"x",
        )
    assert connection_row(migrated_engine, world)["status"] == "active"
    assert ops_log(migrated_engine, world) == []
    assert alerts(migrated_engine, world) == []

    # expected 为 None 时不比密文。
    with migrated_engine.begin() as db:
        assert mark_connection_failed(
            db,
            tenant_id=world.tenant_id,
            channel_id=world.channel_id,
            status="revoked",
            expected_refresh_ciphertext=None,
        )
    assert_failed_once(migrated_engine, world, "revoked")

    # 已不是 active：再改什么也不写。
    with migrated_engine.begin() as db:
        assert not mark_connection_failed(
            db,
            tenant_id=world.tenant_id,
            channel_id=world.channel_id,
            status="auth_failed",
            expected_refresh_ciphertext=None,
        )
    assert len(ops_log(migrated_engine, world)) == 1


def test_mark_connection_failed_rejects_other_statuses(
    migrated_engine: Engine, world: PlatformWorld
):
    with pytest.raises(ValueError), migrated_engine.begin() as db:
        mark_connection_failed(
            db,
            tenant_id=world.tenant_id,
            channel_id=world.channel_id,
            status="not_connected",
            expected_refresh_ciphertext=None,
        )
    assert connection_row(migrated_engine, world)["status"] == "active"


# --- record_alert ---


def test_record_alert_does_not_repeat_an_unacknowledged_alert(
    migrated_engine: Engine, world: PlatformWorld
):
    sku_id = add_sku(migrated_engine, world.tenant_id)
    detail = {"sku_id": sku_id, "count": 2, "error_code": "mock_rejected"}
    with migrated_engine.begin() as db:
        first = record_alert(
            db, tenant_id=world.tenant_id, kind="publish_failed", sku_id=sku_id, detail=detail
        )
        again = record_alert(db, tenant_id=world.tenant_id, kind="publish_failed", sku_id=sku_id)
        # 对象不同、kind 不同都是另一个问题。
        with_channel = record_alert(
            db,
            tenant_id=world.tenant_id,
            kind="publish_failed",
            channel_id=world.channel_id,
            sku_id=sku_id,
        )
        other_kind = record_alert(
            db, tenant_id=world.tenant_id, kind="readback_mismatch", sku_id=sku_id
        )
    assert first.startswith("alr_")
    assert again == first
    assert len({first, with_channel, other_kind}) == 3

    rows = {row["alert_id"]: row for row in alerts(migrated_engine, world)}
    assert set(rows) == {first, with_channel, other_kind}
    row = rows[first]
    assert row["kind"] == "publish_failed"
    assert row["detail"] == detail
    assert row["created_at"] is not None
    assert row["first_sent_at"] is None
    assert row["last_notified_at"] is None
    assert row["notify_count"] == 0
    assert row["escalated_at"] is None
    assert row["acked_at"] is None


def test_record_alert_writes_a_new_row_after_acknowledgement(
    migrated_engine: Engine, world: PlatformWorld
):
    with migrated_engine.begin() as db:
        first = record_alert(
            db, tenant_id=world.tenant_id, kind="auth_failed", channel_id=world.channel_id
        )
    with migrated_engine.begin() as db:
        db.execute(
            update(PlatformAlert)
            .where(PlatformAlert.alert_id == first)
            .values(acked_at=NOW, acked_credential_id=world.system_credential_id)
        )
    with migrated_engine.begin() as db:
        second = record_alert(
            db, tenant_id=world.tenant_id, kind="auth_failed", channel_id=world.channel_id
        )
        third = record_alert(
            db, tenant_id=world.tenant_id, kind="auth_failed", channel_id=world.channel_id
        )
    assert second != first
    assert third == second
    assert len(alerts(migrated_engine, world)) == 2


def test_record_alert_rejects_an_unknown_kind(migrated_engine: Engine, world: PlatformWorld):
    with pytest.raises(ValueError), migrated_engine.begin() as db:
        record_alert(db, tenant_id=world.tenant_id, kind="something_else")
    assert alerts(migrated_engine, world) == []


# --- 清理授权 state ---


def test_purge_only_deletes_states_expired_over_one_day(
    migrated_engine: Engine, world: PlatformWorld
):
    admin = add_admin(migrated_engine, world)
    now = db_now(migrated_engine)
    expiries = {
        "old": now - timedelta(days=2),
        "just_over": now - timedelta(days=1, minutes=1),
        "just_under": now - timedelta(days=1) + timedelta(minutes=1),
        "recent": now - timedelta(hours=12),
        "open": now + timedelta(minutes=5),
    }
    ids = {}
    with migrated_engine.begin() as db:
        for label, expires_at in expiries.items():
            oauth_state_id = new_id("ost")
            ids[label] = oauth_state_id
            db.execute(
                insert(PlatformOAuthState).values(
                    oauth_state_id=oauth_state_id,
                    state_hash=state_hash(oauth_state_id),
                    tenant_id=world.tenant_id,
                    channel_id=world.channel_id,
                    platform=world.platform,
                    credential_id=admin,
                    admin_session_id=new_id("ses"),
                    created_at=expires_at - timedelta(minutes=10),
                    expires_at=expires_at,
                )
            )

    assert purge_oauth_states(migrated_engine) >= 2

    with migrated_engine.connect() as db:
        remaining = set(
            db.execute(
                select(PlatformOAuthState.oauth_state_id).where(
                    PlatformOAuthState.tenant_id == world.tenant_id
                )
            ).scalars()
        )
    assert remaining == {ids["just_under"], ids["recent"], ids["open"]}
