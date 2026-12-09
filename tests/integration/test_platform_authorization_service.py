"""平台授权的服务：发起授权、跳转到平台授权页、回调换令牌并立即存下、断开连接
（docs/PLATFORM_CHANNELS.md 第 2 节；契约 0.22 §3.2、§8.6 第 2、3、4 条）。

平台用 app/platforms/mock.py 的模拟平台；租户由 platform_fixtures 建（连接为 auto、
not_connected），管理员账号与会话直接插行。两个命令体用测试自己组的 Execution 在一笔事务里跑，
抛 ApiError 时整笔回滚（同后台执行器）。每个测试结束时删掉自己的租户。
"""

import hashlib
import json
import logging
from collections.abc import Callable, Iterator
from dataclasses import dataclass, replace
from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import Engine, insert, select, text, update

from app.api.errors import ApiError
from app.domain.ids import new_id
from app.domain.platform_auth import (
    AVAILABLE,
    CAPABILITIES,
    STATE_TTL,
    derive_state,
    state_hash,
)
from app.domain.platform_cipher import ACCESS, REFRESH, decrypt_token
from app.domain.requests import STOCK_ADMIN, Actor
from app.models.admin_auth import AdminAccount, AdminSession
from app.models.inventory import SalesChannel
from app.models.platform_ops import PlatformConnection, PlatformOAuthState, PlatformOpsLog
from app.platforms.base import EXCHANGE_CODE, Rejected, TokenGrant
from app.platforms.mock import MockPlatform
from app.services.admin_auth import utc_now
from app.services.command_context import CommandContext
from app.services.idempotency import Execution
from app.services.platform_config import UNCONFIGURED, PlatformSecrets
from app.services.platform_connections import (
    AuthorizeRedirect,
    DisconnectBody,
    authorize_redirect,
    complete_authorization,
    disconnect_connection,
    start_authorization,
)
from tests.integration.platform_fixtures import (
    SHOPEE,
    TIKTOK_SHOP,
    PlatformWorld,
    add_admin,
    create_world,
    purge_tenant,
    store_tokens,
)

KEY = bytes(range(32))
SECRETS = PlatformSecrets(token_key=KEY)
WEBHOOK_SECRET = b"webhook-secret"
NOT_CONNECTED = "not_connected"
ALL_AVAILABLE = {name: AVAILABLE for name in CAPABILITIES}
LOG_KEYS = {"channel_id", "status", "mode", "capabilities"}
DIGEST = "0" * 64


# --- 夹具与辅助 ---


@dataclass(frozen=True)
class Admin:
    credential_id: str
    account_id: str
    session_id: int


@pytest.fixture
def world(migrated_engine: Engine) -> Iterator[PlatformWorld]:
    created = create_world(migrated_engine, connection_status=NOT_CONNECTED)
    try:
        yield created
    finally:
        purge_tenant(migrated_engine, created.tenant_id)


@pytest.fixture
def mock(world: PlatformWorld) -> MockPlatform:
    return MockPlatform(world.platform, world.platform_shop_id, WEBHOOK_SECRET)


def add_session(engine: Engine, world: PlatformWorld) -> Admin:
    """这个租户的一个管理员账号（连同 admin 主体）与它的一个有效会话，提交。"""
    credential_id = add_admin(engine, world)
    account_id = new_id("adm")
    now = utc_now()
    with engine.begin() as db:
        db.execute(
            insert(AdminAccount).values(
                admin_account_id=account_id,
                tenant_id=world.tenant_id,
                credential_id=credential_id,
                username=f"admin{uuid4().hex[:20]}",
                password_hash="not-a-real-hash",
                created_at=now,
                password_updated_at=now,
            )
        )
        inserted = db.execute(
            insert(AdminSession).values(
                tenant_id=world.tenant_id,
                admin_account_id=account_id,
                token_hash=hashlib.sha256(uuid4().hex.encode()).hexdigest(),
                created_at=now,
                expires_at=now + timedelta(hours=12),
            )
        )
        session_id = inserted.inserted_primary_key[0]
    return Admin(credential_id, account_id, session_id)


@pytest.fixture
def admin(migrated_engine: Engine, world: PlatformWorld) -> Admin:
    return add_session(migrated_engine, world)


def run_command(engine: Engine, world: PlatformWorld, admin: Admin, command: Callable):
    """在一笔事务里跑命令体；抛异常时回滚。"""
    context = CommandContext(
        tenant_id=world.tenant_id,
        channel_id=None,
        pool_id=None,
        credential_id=admin.credential_id,
        actor=Actor(admin.account_id, STOCK_ADMIN),
        request_id=new_id("req"),
        idempotency_key=f"test:{uuid4().hex}",
        reservation_ttl_seconds=None,
    )
    with engine.begin() as db:
        return command(Execution(context, db, "platform_connections.test", DIGEST))


def start(engine: Engine, world: PlatformWorld, admin: Admin, channel_id: str | None = None):
    return run_command(
        engine,
        world,
        admin,
        lambda execution: start_authorization(
            execution,
            channel_id=channel_id or world.channel_id,
            key=KEY,
            admin_session_id=admin.session_id,
        ),
    )


def started(engine: Engine, world: PlatformWorld, admin: Admin) -> tuple[str, str]:
    """发起一次授权；返回 oauth_state_id 与 state 原文。"""
    oauth_state_id = start(engine, world, admin).data["oauth_state_id"]
    return oauth_state_id, derive_state(KEY, oauth_state_id)


def disconnect(engine: Engine, world: PlatformWorld, admin: Admin, reason: str = "rotate"):
    body = DisconnectBody(channel_id=world.channel_id, reason=reason)

    def command(execution: Execution):
        return disconnect_connection(execution, body)

    return run_command(engine, world, admin, command)


def connect(engine: Engine, world: PlatformWorld, mock: MockPlatform) -> None:
    """把模拟平台当前的两个令牌直接存进 world 的连接（active）。"""
    store_tokens(
        engine,
        world,
        KEY,
        access_token=mock.current_access_token,
        refresh_token=mock.current_refresh_token,
        expires_in=timedelta(hours=2),
    )


def callback(
    engine: Engine,
    adapters,
    *,
    state: str,
    code: str | None,
    platform: str = SHOPEE,
    secrets: PlatformSecrets = SECRETS,
    request_id: str = "req-callback",
) -> str:
    """回调 world 的平台（shopee）；extra 为空。"""
    return complete_authorization(
        engine,
        adapters,
        secrets,
        platform=platform,
        code=code,
        state=state,
        extra={},
        request_id=request_id,
    )


def redirect(
    engine: Engine,
    world: PlatformWorld,
    admin: Admin,
    oauth_state_id: str,
    adapters,
    *,
    key: bytes | None = KEY,
    tenant_id: str | None = None,
    session_id: int | None = None,
) -> AuthorizeRedirect:
    with engine.connect() as db:
        return authorize_redirect(
            db,
            adapters,
            key,
            tenant_id=tenant_id or world.tenant_id,
            admin_session_id=admin.session_id if session_id is None else session_id,
            oauth_state_id=oauth_state_id,
        )


def connection_row(engine: Engine, world: PlatformWorld) -> dict:
    statement = select(*PlatformConnection.__table__.columns).where(
        PlatformConnection.tenant_id == world.tenant_id,
        PlatformConnection.channel_id == world.channel_id,
    )
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def state_rows(engine: Engine, world: PlatformWorld) -> dict[str, dict]:
    statement = select(*PlatformOAuthState.__table__.columns).where(
        PlatformOAuthState.tenant_id == world.tenant_id
    )
    with engine.connect() as db:
        return {row["oauth_state_id"]: dict(row) for row in db.execute(statement).mappings()}


def ops_log(engine: Engine, world: PlatformWorld) -> list[dict]:
    statement = (
        select(*PlatformOpsLog.__table__.columns)
        .where(PlatformOpsLog.tenant_id == world.tenant_id)
        .order_by(PlatformOpsLog.id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def actions(engine: Engine, world: PlatformWorld) -> list[str]:
    return [log["action"] for log in ops_log(engine, world)]


def set_state(engine: Engine, oauth_state_id: str, **values) -> None:
    with engine.begin() as db:
        db.execute(
            update(PlatformOAuthState)
            .where(PlatformOAuthState.oauth_state_id == oauth_state_id)
            .values(**values)
        )


def expire_state(engine: Engine, oauth_state_id: str) -> None:
    with engine.begin() as db:
        db.execute(
            text(
                "UPDATE platform_oauth_states"
                " SET created_at = CURRENT_TIMESTAMP(6) - INTERVAL 20 MINUTE,"
                " expires_at = CURRENT_TIMESTAMP(6) - INTERVAL 10 MINUTE"
                " WHERE oauth_state_id = :id"
            ),
            {"id": oauth_state_id},
        )


def deactivate(engine: Engine, world: PlatformWorld) -> None:
    with engine.begin() as db:
        db.execute(
            update(SalesChannel)
            .where(
                SalesChannel.tenant_id == world.tenant_id,
                SalesChannel.channel_id == world.channel_id,
            )
            .values(status="inactive")
        )


def decrypted(world: PlatformWorld, blob: bytes, kind: str) -> str:
    return decrypt_token(
        KEY, blob, tenant_id=world.tenant_id, channel_id=world.channel_id, kind=kind
    )


class Wrapped:
    """模拟平台的替身：exchange_code 的结果交给 after 改写（after 里也可以先改库），
    其余属性转给模拟平台。
    """

    def __init__(self, inner: MockPlatform, after: Callable[[TokenGrant], TokenGrant]) -> None:
        self.inner = inner
        self.platform = inner.platform
        self.after = after

    def exchange_code(self, code, extra) -> TokenGrant:
        return self.after(self.inner.exchange_code(code, extra))

    def __getattr__(self, name: str):
        return getattr(self.inner, name)


def assert_used(engine: Engine, world: PlatformWorld, oauth_state_id: str) -> None:
    assert state_rows(engine, world)[oauth_state_id]["used_at"] is not None


# --- 发起授权 ---


def test_start_stores_only_the_id_and_the_hash(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin
):
    before = connection_row(migrated_engine, world)

    result = start(migrated_engine, world, admin)

    assert result.status == 201
    assert set(result.data) == {"oauth_state_id", "expires_at"}
    oauth_state_id = result.data["oauth_state_id"]
    assert oauth_state_id.startswith("oas_")
    state = derive_state(KEY, oauth_state_id)
    [row] = state_rows(migrated_engine, world).values()
    assert row["oauth_state_id"] == oauth_state_id
    assert row["state_hash"] == state_hash(state)
    assert row["channel_id"] == world.channel_id
    assert row["platform"] == world.platform
    assert row["credential_id"] == admin.credential_id
    assert row["admin_session_id"] == str(admin.session_id)
    assert row["expires_at"] - row["created_at"] == STATE_TTL
    assert row["used_at"] is None
    assert result.data["expires_at"] == row["expires_at"].isoformat(timespec="microseconds") + "Z"
    assert state not in json.dumps(result.data)
    assert all(state not in str(value) for value in row.values())
    assert connection_row(migrated_engine, world) == before
    assert ops_log(migrated_engine, world) == []


def test_start_on_a_channel_deactivated_meanwhile_is_a_state_conflict(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin
):
    deactivate(migrated_engine, world)

    with pytest.raises(ApiError) as caught:
        start(migrated_engine, world, admin)

    assert caught.value.status == 409
    assert caught.value.code == "STATE_CONFLICT"
    assert caught.value.details == {"reason": "channel_not_active"}
    assert state_rows(migrated_engine, world) == {}


def test_start_on_the_backoffice_channel_is_a_state_conflict(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin
):
    with pytest.raises(ApiError) as caught:
        start(migrated_engine, world, admin, channel_id=world.backoffice_channel_id)

    assert caught.value.details == {"reason": "channel_not_active"}
    assert state_rows(migrated_engine, world) == {}


# --- 跳转到平台授权页 ---


def test_redirect_for_the_starting_session_gives_the_authorize_url(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)

    result = redirect(migrated_engine, world, admin, oauth_state_id, {world.platform: mock})

    assert result.result == "ok"
    assert result.url == mock.authorize_url(state)
    assert f"state={state}" in result.url
    assert state not in repr(result)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is None


def test_redirect_for_another_session_is_not_found(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = started(migrated_engine, world, admin)
    other = add_session(migrated_engine, world)

    result = redirect(migrated_engine, world, other, oauth_state_id, {world.platform: mock})

    assert result == AuthorizeRedirect("not_found")


def test_redirect_for_another_tenant_is_not_found(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = started(migrated_engine, world, admin)
    other_world = create_world(migrated_engine)
    try:
        result = redirect(
            migrated_engine,
            world,
            admin,
            oauth_state_id,
            {world.platform: mock},
            tenant_id=other_world.tenant_id,
        )
    finally:
        purge_tenant(migrated_engine, other_world.tenant_id)

    assert result == AuthorizeRedirect("not_found")


def test_redirect_for_an_unknown_state_id_is_not_found(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    result = redirect(migrated_engine, world, admin, new_id("oas"), {world.platform: mock})

    assert result == AuthorizeRedirect("not_found")


def test_redirect_for_an_expired_state_is_expired(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = started(migrated_engine, world, admin)
    expire_state(migrated_engine, oauth_state_id)

    result = redirect(migrated_engine, world, admin, oauth_state_id, {world.platform: mock})

    assert result == AuthorizeRedirect("expired")
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is None


def test_redirect_for_a_used_state_is_used(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = started(migrated_engine, world, admin)
    set_state(migrated_engine, oauth_state_id, used_at=text("CURRENT_TIMESTAMP(6)"))

    result = redirect(migrated_engine, world, admin, oauth_state_id, {world.platform: mock})

    assert result == AuthorizeRedirect("used")


def test_redirect_without_the_key_or_the_adapter(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = started(migrated_engine, world, admin)
    adapters = {world.platform: mock}

    no_key = redirect(migrated_engine, world, admin, oauth_state_id, adapters, key=None)
    no_adapter = redirect(migrated_engine, world, admin, oauth_state_id, {TIKTOK_SHOP: mock})

    assert no_key == AuthorizeRedirect("token_key_missing")
    assert no_adapter == AuthorizeRedirect("adapter_missing")
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is None


# --- 回调成功 ---


def test_callback_stores_the_tokens_and_logs_the_authorization(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    code = mock.issue_code()

    result = callback(
        migrated_engine, {world.platform: mock}, state=state, code=code, request_id="req-cb-1"
    )

    assert result == "authorized"
    row = connection_row(migrated_engine, world)
    assert row["status"] == "active"
    assert row["mode"] == "auto"
    assert row["capabilities"] == ALL_AVAILABLE
    assert decrypted(world, row["access_token_ciphertext"], ACCESS) == mock.current_access_token
    assert decrypted(world, row["refresh_token_ciphertext"], REFRESH) == mock.current_refresh_token
    assert row["access_token_expires_at"] is not None
    assert row["refresh_token_expires_at"] is not None
    assert row["last_refreshed_at"] is not None
    assert_used(migrated_engine, world, oauth_state_id)

    [log] = ops_log(migrated_engine, world)
    assert log["action"] == "connection_authorized"
    assert log["object_type"] == "channel"
    assert log["object_id"] == world.channel_id
    assert set(log["before"]) == set(log["after"]) == LOG_KEYS
    assert log["before"] == {
        "channel_id": world.channel_id,
        "status": NOT_CONNECTED,
        "mode": "auto",
        "capabilities": {},
    }
    assert log["after"] == {
        "channel_id": world.channel_id,
        "status": "active",
        "mode": "auto",
        "capabilities": ALL_AVAILABLE,
    }
    assert log["reason"] is None
    assert log["credential_id"] == admin.credential_id
    assert log["actor_ref"] == admin.account_id
    assert log["actor_role"] == STOCK_ADMIN
    assert log["request_id"] == "req-cb-1"
    shown = json.dumps([log["before"], log["after"]])
    for secret in (mock.current_access_token, mock.current_refresh_token, code, state):
        assert secret not in shown


def test_callback_twice_with_one_state_fails_the_second_time(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    _, state = started(migrated_engine, world, admin)
    adapters = {world.platform: mock}
    assert callback(migrated_engine, adapters, state=state, code=mock.issue_code()) == "authorized"
    after_first = connection_row(migrated_engine, world)

    assert callback(migrated_engine, adapters, state=state, code=mock.issue_code()) == "failed"

    assert connection_row(migrated_engine, world) == after_first
    assert len(ops_log(migrated_engine, world)) == 1


# --- 回调失败 ---


def assert_unchanged(engine: Engine, world: PlatformWorld, before: dict) -> None:
    assert connection_row(engine, world) == before
    assert ops_log(engine, world) == []


def test_callback_with_an_unknown_state_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = started(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    result = callback(
        migrated_engine, {world.platform: mock}, state="not-a-state", code=mock.issue_code()
    )

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is None
    assert mock.requests == []


def test_callback_with_a_used_state_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    set_state(migrated_engine, oauth_state_id, used_at=text("CURRENT_TIMESTAMP(6)"))
    used_at = state_rows(migrated_engine, world)[oauth_state_id]["used_at"]
    before = connection_row(migrated_engine, world)

    result = callback(migrated_engine, {world.platform: mock}, state=state, code=mock.issue_code())

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] == used_at
    assert mock.requests == []


def test_callback_with_an_expired_state_is_expired(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    expire_state(migrated_engine, oauth_state_id)
    before = connection_row(migrated_engine, world)

    result = callback(migrated_engine, {world.platform: mock}, state=state, code=mock.issue_code())

    assert result == "expired"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)
    assert mock.requests == []


def test_callback_with_an_expired_state_and_no_code_is_expired(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    expire_state(migrated_engine, oauth_state_id)
    before = connection_row(migrated_engine, world)

    result = callback(migrated_engine, {world.platform: mock}, state=state, code=None)

    assert result == "expired"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)


def test_callback_on_another_platform_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    tiktok = MockPlatform(TIKTOK_SHOP, world.platform_shop_id, WEBHOOK_SECRET)
    before = connection_row(migrated_engine, world)

    result = callback(
        migrated_engine,
        {world.platform: mock, TIKTOK_SHOP: tiktok},
        state=state,
        code=tiktok.issue_code(),
        platform=TIKTOK_SHOP,
    )

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)
    assert tiktok.requests == []


def test_callback_after_the_session_was_revoked_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    with migrated_engine.begin() as db:
        db.execute(
            update(AdminSession)
            .where(AdminSession.id == admin.session_id)
            .values(revoked_at=utc_now())
        )
    before = connection_row(migrated_engine, world)

    result = callback(migrated_engine, {world.platform: mock}, state=state, code=mock.issue_code())

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)
    assert mock.requests == []


def test_callback_after_the_session_expired_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    now = utc_now()
    with migrated_engine.begin() as db:
        db.execute(
            update(AdminSession)
            .where(AdminSession.id == admin.session_id)
            .values(created_at=now - timedelta(hours=13), expires_at=now - timedelta(hours=1))
        )
    before = connection_row(migrated_engine, world)

    result = callback(migrated_engine, {world.platform: mock}, state=state, code=mock.issue_code())

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)


def test_callback_after_the_account_was_disabled_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    with migrated_engine.begin() as db:
        db.execute(
            update(AdminAccount)
            .where(AdminAccount.admin_account_id == admin.account_id)
            .values(disabled_at=utc_now())
        )
    before = connection_row(migrated_engine, world)

    result = callback(migrated_engine, {world.platform: mock}, state=state, code=mock.issue_code())

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)


def test_callback_without_a_code_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    result = callback(migrated_engine, {world.platform: mock}, state=state, code=None)

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)
    assert mock.requests == []


def test_callback_without_the_adapter_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    result = callback(migrated_engine, {}, state=state, code=mock.issue_code())

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)


def test_callback_without_the_token_key_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    result = callback(
        migrated_engine,
        {world.platform: mock},
        state=state,
        code=mock.issue_code(),
        secrets=UNCONFIGURED,
    )

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)
    assert mock.requests == []


def test_callback_when_the_platform_rejects_the_code_fails(
    migrated_engine: Engine,
    world: PlatformWorld,
    admin: Admin,
    mock: MockPlatform,
    caplog: pytest.LogCaptureFixture,
):
    caplog.set_level(logging.INFO, logger="app.api.platform_connections")
    oauth_state_id, state = started(migrated_engine, world, admin)
    mock.queue(EXCHANGE_CODE, Rejected)
    code = mock.issue_code()
    before = connection_row(migrated_engine, world)

    result = callback(migrated_engine, {world.platform: mock}, state=state, code=code)

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)
    assert len(mock.requests) == 1
    messages = [record.getMessage() for record in caplog.records]
    assert any("Rejected(code=mock_rejected)" in message for message in messages)
    assert not any(code in message or state in message for message in messages)


def test_callback_for_another_shop_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    other_shop = MockPlatform(world.platform, "another-shop", WEBHOOK_SECRET)
    before = connection_row(migrated_engine, world)

    result = callback(
        migrated_engine, {world.platform: other_shop}, state=state, code=other_shop.issue_code()
    )

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)
    assert len(other_shop.requests) == 1


def test_callback_with_invalid_capabilities_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    wrapped = Wrapped(mock, lambda grant: replace(grant, capabilities={"bogus": AVAILABLE}))
    before = connection_row(migrated_engine, world)

    result = callback(
        migrated_engine, {world.platform: wrapped}, state=state, code=mock.issue_code()
    )

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)


def test_callback_after_the_channel_was_deactivated_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    deactivate(migrated_engine, world)
    before = connection_row(migrated_engine, world)

    result = callback(migrated_engine, {world.platform: mock}, state=state, code=mock.issue_code())

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)


def test_callback_when_the_channel_is_deactivated_during_the_exchange_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    def deactivate_first(grant: TokenGrant) -> TokenGrant:
        deactivate(migrated_engine, world)
        return grant

    wrapped = Wrapped(mock, deactivate_first)
    result = callback(
        migrated_engine, {world.platform: wrapped}, state=state, code=mock.issue_code()
    )

    assert result == "failed"
    assert_unchanged(migrated_engine, world, before)
    assert_used(migrated_engine, world, oauth_state_id)


# --- 断开 ---


def test_disconnect_clears_the_tokens_and_voids_unused_states(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    connect(migrated_engine, world, mock)
    pending_id, _ = started(migrated_engine, world, admin)
    used_id, _ = started(migrated_engine, world, admin)
    set_state(migrated_engine, used_id, used_at=text("CURRENT_TIMESTAMP(6) - INTERVAL 1 MINUTE"))
    used_at = state_rows(migrated_engine, world)[used_id]["used_at"]

    result = disconnect(migrated_engine, world, admin, reason="rotate credentials")

    row = connection_row(migrated_engine, world)
    assert row["status"] == NOT_CONNECTED
    assert row["mode"] == "auto"
    assert row["capabilities"] == {}
    for column in (
        "access_token_ciphertext",
        "access_token_expires_at",
        "refresh_token_ciphertext",
        "refresh_token_expires_at",
    ):
        assert row[column] is None
    states = state_rows(migrated_engine, world)
    assert states[pending_id]["used_at"] is not None
    assert states[used_id]["used_at"] == used_at
    assert result.status == 200
    assert result.data == {
        "channel_id": world.channel_id,
        "status": NOT_CONNECTED,
        "mode": "auto",
        "capabilities": {},
    }

    [log] = ops_log(migrated_engine, world)
    assert log["action"] == "connection_disconnected"
    assert log["object_type"] == "channel"
    assert log["object_id"] == world.channel_id
    assert set(log["before"]) == set(log["after"]) == LOG_KEYS
    assert log["before"]["status"] == "active"
    assert log["before"]["capabilities"] == ALL_AVAILABLE
    assert log["after"] == result.data
    assert log["reason"] == "rotate credentials"
    assert log["credential_id"] == admin.credential_id
    assert log["actor_ref"] == admin.account_id
    assert log["actor_role"] == STOCK_ADMIN
    assert log["request_id"] is not None


def test_disconnect_works_on_an_inactive_channel(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    connect(migrated_engine, world, mock)
    deactivate(migrated_engine, world)

    disconnect(migrated_engine, world, admin)

    row = connection_row(migrated_engine, world)
    assert row["status"] == NOT_CONNECTED
    assert row["access_token_ciphertext"] is None
    assert row["refresh_token_ciphertext"] is None
    [log] = ops_log(migrated_engine, world)
    assert log["action"] == "connection_disconnected"


def test_disconnect_twice_is_a_state_conflict(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    _, state = started(migrated_engine, world, admin)
    result = callback(migrated_engine, {world.platform: mock}, state=state, code=mock.issue_code())
    assert result == "authorized"
    disconnect(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    with pytest.raises(ApiError) as caught:
        disconnect(migrated_engine, world, admin)

    assert caught.value.status == 409
    assert caught.value.code == "STATE_CONFLICT"
    assert caught.value.details == {"reason": "not_connected"}
    assert connection_row(migrated_engine, world) == before
    assert actions(migrated_engine, world) == ["connection_authorized", "connection_disconnected"]


def test_callback_after_a_disconnect_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    connect(migrated_engine, world, mock)
    oauth_state_id, state = started(migrated_engine, world, admin)
    disconnect(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    result = callback(migrated_engine, {world.platform: mock}, state=state, code=mock.issue_code())

    assert result == "failed"
    assert connection_row(migrated_engine, world) == before
    assert actions(migrated_engine, world) == ["connection_disconnected"]
    assert_used(migrated_engine, world, oauth_state_id)
    assert mock.requests == []


def test_callback_when_disconnected_during_the_exchange_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    connect(migrated_engine, world, mock)
    _, state = started(migrated_engine, world, admin)

    def disconnect_first(grant: TokenGrant) -> TokenGrant:
        disconnect(migrated_engine, world, admin)
        return grant

    wrapped = Wrapped(mock, disconnect_first)
    result = callback(
        migrated_engine, {world.platform: wrapped}, state=state, code=mock.issue_code()
    )

    assert result == "failed"
    row = connection_row(migrated_engine, world)
    assert row["status"] == NOT_CONNECTED
    assert row["access_token_ciphertext"] is None
    assert actions(migrated_engine, world) == ["connection_disconnected"]
