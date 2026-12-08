"""平台授权的服务：发起授权、跳转到平台授权页、回调换令牌并存下、断开
（docs/PLATFORM_CHANNELS.md 第 2 节；契约 0.22 §3.2、§8.6 第 2、3、4 条）。

平台用 app/platforms/mock.py 的模拟平台；租户由 platform_fixtures 建，platform 入口的连接
为人工模式、未连接。管理员账号与会话直接插行。命令体在测试自己开的事务里调，
同后台执行器（出错回滚整笔事务）。每个测试结束时删掉自己的租户。
"""

import hashlib
import json
import logging
from collections.abc import Callable, Iterator
from dataclasses import dataclass, replace
from datetime import timedelta
from typing import Any
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from sqlalchemy import Engine, insert, select, text, update

from app.api.errors import ApiError
from app.domain.ids import new_id
from app.domain.platform_auth import (
    AVAILABLE,
    CAPABILITIES,
    STATE_TTL,
    WRITE_STOCK,
    derive_state,
    state_hash,
)
from app.domain.platform_cipher import ACCESS, REFRESH, decrypt_token
from app.domain.requests import STOCK_ADMIN, Actor
from app.models.admin_auth import AdminAccount, AdminSession
from app.models.inventory import SalesChannel
from app.models.platform_ops import PlatformConnection, PlatformOAuthState, PlatformOpsLog
from app.platforms.base import EXCHANGE_CODE, Rejected, TokenGrant, Unknown
from app.platforms.mock import MockPlatform
from app.services.admin_auth import utc_now
from app.services.command_context import CommandContext
from app.services.idempotency import CommandResult, Execution
from app.services.platform_config import UNCONFIGURED, PlatformSecrets
from app.services.platform_connections import (
    DisconnectBody,
    authorize_redirect,
    complete_authorization,
    disconnect_connection,
    start_authorization,
)
from app.services.stock import format_timestamp
from tests.integration.platform_fixtures import (
    TIKTOK_SHOP,
    PlatformWorld,
    add_admin,
    add_platform_channel,
    create_world,
    purge_tenant,
    store_tokens,
)

KEY = bytes(range(32))
SECRETS = PlatformSecrets(token_key=KEY)
WEBHOOK_SECRET = b"webhook-secret"
ALL_AVAILABLE = {name: AVAILABLE for name in CAPABILITIES}
LOG_KEYS = {"channel_id", "status", "mode", "capabilities"}
REQUEST_ID = "req-callback-1"


# --- 夹具与辅助 ---


@dataclass(frozen=True)
class Admin:
    credential_id: str
    account_id: str
    session_id: int


def _world(engine: Engine) -> PlatformWorld:
    return create_world(engine, mode="manual", connection_status="not_connected")


@pytest.fixture
def world(migrated_engine: Engine) -> Iterator[PlatformWorld]:
    created = _world(migrated_engine)
    try:
        yield created
    finally:
        purge_tenant(migrated_engine, created.tenant_id)


@pytest.fixture
def other_world(migrated_engine: Engine) -> Iterator[PlatformWorld]:
    created = _world(migrated_engine)
    try:
        yield created
    finally:
        purge_tenant(migrated_engine, created.tenant_id)


def add_session(engine: Engine, world: PlatformWorld, account_id: str) -> int:
    """这个账号的一条有效会话（一小时前建、一小时后到期），提交；返回会话 ID。"""
    now = utc_now()
    with engine.begin() as db:
        inserted = db.execute(
            insert(AdminSession).values(
                tenant_id=world.tenant_id,
                admin_account_id=account_id,
                token_hash=hashlib.sha256(uuid4().bytes).hexdigest(),
                created_at=now - timedelta(hours=1),
                expires_at=now + timedelta(hours=1),
            )
        )
    return inserted.inserted_primary_key[0]


def add_account(engine: Engine, world: PlatformWorld) -> Admin:
    """一个管理员账号（连同它的 admin 主体）与一条有效会话，提交。"""
    credential_id = add_admin(engine, world)
    account_id = new_id("adm")
    now = utc_now()
    with engine.begin() as db:
        db.execute(
            insert(AdminAccount).values(
                admin_account_id=account_id,
                tenant_id=world.tenant_id,
                credential_id=credential_id,
                username=f"u{uuid4().hex[:20]}",
                password_hash="not-a-real-hash",
                created_at=now,
                password_updated_at=now,
            )
        )
    return Admin(credential_id, account_id, add_session(engine, world, account_id))


@pytest.fixture
def admin(migrated_engine: Engine, world: PlatformWorld) -> Admin:
    return add_account(migrated_engine, world)


@pytest.fixture
def mock(world: PlatformWorld) -> MockPlatform:
    return MockPlatform(world.platform, world.platform_shop_id, WEBHOOK_SECRET)


class Exchanging:
    """模拟平台的替身：exchange_code 的结果交给 after 改写（after 里也可以先改库），
    其余属性转给模拟平台。
    """

    def __init__(self, inner: MockPlatform, after: Callable[[TokenGrant], TokenGrant]) -> None:
        self.inner = inner
        self.platform = inner.platform
        self.after = after

    def exchange_code(self, code: str, extra) -> TokenGrant:
        return self.after(self.inner.exchange_code(code, extra))

    def __getattr__(self, name: str):
        return getattr(self.inner, name)


def command_context(world: PlatformWorld, admin: Admin) -> CommandContext:
    """后台执行器给的上下文：入口与池为空，操作者是管理员账号与 stock_admin。"""
    return CommandContext(
        tenant_id=world.tenant_id,
        channel_id=None,
        pool_id=None,
        credential_id=admin.credential_id,
        actor=Actor(admin.account_id, STOCK_ADMIN),
        request_id=new_id("req"),
        idempotency_key=None,
        reservation_ttl_seconds=None,
    )


def run_command(
    engine: Engine,
    context: CommandContext,
    operation: str,
    command: Callable[[Execution], CommandResult],
) -> CommandResult:
    """同后台执行器：在一笔事务里调命令体，出错回滚。"""
    with engine.begin() as db:
        return command(Execution(context, db, operation, "0" * 64))


def start(
    engine: Engine, world: PlatformWorld, admin: Admin, channel_id: str | None = None
) -> CommandResult:
    return run_command(
        engine,
        command_context(world, admin),
        "platform_connections.authorize",
        lambda execution: start_authorization(
            execution,
            channel_id=channel_id or world.channel_id,
            key=KEY,
            admin_session_id=admin.session_id,
        ),
    )


def started(engine: Engine, world: PlatformWorld, admin: Admin) -> tuple[str, str]:
    """发起一次授权；返回 (oauth_state_id, state 原文)。"""
    oauth_state_id = start(engine, world, admin).data["oauth_state_id"]
    return oauth_state_id, derive_state(KEY, oauth_state_id)


def disconnect(
    engine: Engine,
    world: PlatformWorld,
    admin: Admin,
    *,
    reason: str | None = "seller asked",
    channel_id: str | None = None,
    context: CommandContext | None = None,
) -> CommandResult:
    body = DisconnectBody(channel_id=channel_id or world.channel_id, reason=reason)
    return run_command(
        engine,
        context or command_context(world, admin),
        "platform_connections.disconnect",
        lambda execution: disconnect_connection(execution, body),
    )


def callback(
    engine: Engine,
    adapters,
    state: str,
    *,
    code: str | None,
    platform: str = "shopee",
    secrets: PlatformSecrets = SECRETS,
) -> str:
    return complete_authorization(
        engine,
        adapters,
        secrets,
        platform=platform,
        code=code,
        state=state,
        extra={},
        request_id=REQUEST_ID,
    )


def redirect(engine: Engine, world: PlatformWorld, adapters, key, *, session_id, oauth_state_id):
    with engine.connect() as db:
        return authorize_redirect(
            db,
            adapters,
            key,
            tenant_id=world.tenant_id,
            admin_session_id=session_id,
            oauth_state_id=oauth_state_id,
        )


def connection_row(engine: Engine, world: PlatformWorld, channel_id: str | None = None) -> dict:
    statement = select(*PlatformConnection.__table__.columns).where(
        PlatformConnection.tenant_id == world.tenant_id,
        PlatformConnection.channel_id == (channel_id or world.channel_id),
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


def decrypted(world: PlatformWorld, blob: bytes, kind: str, channel_id: str | None = None) -> str:
    return decrypt_token(
        KEY, blob, tenant_id=world.tenant_id, channel_id=channel_id or world.channel_id, kind=kind
    )


def expire(engine: Engine, oauth_state_id: str) -> None:
    """把这一行 state 改成十分钟前就过期了。"""
    with engine.begin() as db:
        db.execute(
            text(
                "UPDATE platform_oauth_states"
                " SET created_at = CURRENT_TIMESTAMP(6) - INTERVAL 20 MINUTE,"
                " expires_at = CURRENT_TIMESTAMP(6) - INTERVAL 10 MINUTE"
                " WHERE oauth_state_id = :oauth_state_id"
            ),
            {"oauth_state_id": oauth_state_id},
        )


def set_channel_status(engine: Engine, world: PlatformWorld, status: str) -> None:
    with engine.begin() as db:
        db.execute(
            update(SalesChannel)
            .where(
                SalesChannel.tenant_id == world.tenant_id,
                SalesChannel.channel_id == world.channel_id,
            )
            .values(status=status)
        )


def set_connection_status(engine: Engine, world: PlatformWorld, status: str) -> None:
    with engine.begin() as db:
        db.execute(
            update(PlatformConnection)
            .where(
                PlatformConnection.tenant_id == world.tenant_id,
                PlatformConnection.channel_id == world.channel_id,
            )
            .values(status=status)
        )


def connect(engine: Engine, world: PlatformWorld, channel_id: str | None = None) -> None:
    """直接把连接写成 active、带两个令牌。"""
    store_tokens(
        engine,
        world,
        KEY,
        access_token="old-access",
        refresh_token="old-refresh",
        expires_in=timedelta(hours=2),
        channel_id=channel_id,
    )


def shown(value: Any) -> str:
    return json.dumps(value, default=str)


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
    assert state not in shown(result.data)

    [row] = state_rows(migrated_engine, world).values()
    assert row["oauth_state_id"] == oauth_state_id
    assert row["state_hash"] == state_hash(state)
    assert state not in shown(row)
    assert row["channel_id"] == world.channel_id
    assert row["platform"] == world.platform
    assert row["credential_id"] == admin.credential_id
    assert row["admin_session_id"] == str(admin.session_id)
    assert row["used_at"] is None
    assert row["expires_at"] - row["created_at"] == STATE_TTL
    assert result.data["expires_at"] == format_timestamp(row["expires_at"])

    assert connection_row(migrated_engine, world) == before
    assert ops_log(migrated_engine, world) == []


@pytest.mark.parametrize("which", ["inactive", "backoffice"])
def test_start_rejects_a_channel_that_is_not_an_active_platform_channel(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, which: str
):
    channel_id = world.channel_id
    if which == "inactive":
        set_channel_status(migrated_engine, world, "inactive")
    else:
        channel_id = world.backoffice_channel_id

    with pytest.raises(ApiError) as caught:
        start(migrated_engine, world, admin, channel_id)

    assert caught.value.status == 409
    assert caught.value.code == "STATE_CONFLICT"
    assert caught.value.details == {"reason": "channel_not_active"}
    assert state_rows(migrated_engine, world) == {}
    assert ops_log(migrated_engine, world) == []


# --- 跳转到平台授权页 ---


def test_redirect_gives_the_initiating_session_the_authorize_url(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)

    result = redirect(
        migrated_engine,
        world,
        {world.platform: mock},
        KEY,
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )

    assert result.outcome == "ok"
    assert parse_qs(urlsplit(result.url).query)["state"] == [state]
    assert result.url == mock.authorize_url(state)
    assert state not in repr(result)
    # 跳转不改 state 行。
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is None


def test_redirect_refuses_another_session_of_the_same_admin(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = started(migrated_engine, world, admin)
    other_session = add_session(migrated_engine, world, admin.account_id)

    result = redirect(
        migrated_engine,
        world,
        {world.platform: mock},
        KEY,
        session_id=other_session,
        oauth_state_id=oauth_state_id,
    )

    assert result.outcome == "not_found"
    assert result.url is None


def test_redirect_refuses_another_tenant(
    migrated_engine: Engine,
    world: PlatformWorld,
    other_world: PlatformWorld,
    admin: Admin,
    mock: MockPlatform,
):
    oauth_state_id, _ = started(migrated_engine, world, admin)

    result = redirect(
        migrated_engine,
        other_world,
        {world.platform: mock},
        KEY,
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )

    assert result.outcome == "not_found"


def test_redirect_refuses_an_unknown_state_id(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    result = redirect(
        migrated_engine,
        world,
        {world.platform: mock},
        KEY,
        session_id=admin.session_id,
        oauth_state_id=new_id("oas"),
    )
    assert result.outcome == "not_found"


def test_redirect_refuses_an_expired_state(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = started(migrated_engine, world, admin)
    expire(migrated_engine, oauth_state_id)

    result = redirect(
        migrated_engine,
        world,
        {world.platform: mock},
        KEY,
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )

    assert result.outcome == "expired"
    assert result.url is None


def test_redirect_refuses_a_used_state(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    assert callback(migrated_engine, {world.platform: mock}, state, code=None) == "failed"

    result = redirect(
        migrated_engine,
        world,
        {world.platform: mock},
        KEY,
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )

    assert result.outcome == "used"


def test_redirect_refuses_without_an_adapter_or_the_token_key(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = started(migrated_engine, world, admin)

    without_adapter = redirect(
        migrated_engine,
        world,
        {TIKTOK_SHOP: mock},
        KEY,
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )
    without_key = redirect(
        migrated_engine,
        world,
        {world.platform: mock},
        None,
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )

    assert without_adapter.outcome == "adapter_missing"
    assert without_key.outcome == "token_key_missing"
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is None


# --- 回调成功 ---


def test_a_callback_stores_the_tokens_and_logs_the_authorization(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    code = mock.issue_code()

    assert callback(migrated_engine, {world.platform: mock}, state, code=code) == "authorized"

    row = connection_row(migrated_engine, world)
    assert row["status"] == "active"
    assert row["mode"] == "manual"
    assert row["capabilities"] == ALL_AVAILABLE
    assert decrypted(world, row["access_token_ciphertext"], ACCESS) == mock.current_access_token
    assert decrypted(world, row["refresh_token_ciphertext"], REFRESH) == mock.current_refresh_token
    assert row["access_token_expires_at"] is not None
    assert row["refresh_token_expires_at"] is not None
    assert row["last_refreshed_at"] is not None
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is not None

    [log] = ops_log(migrated_engine, world)
    assert log["action"] == "connection_authorized"
    assert log["object_type"] == "channel"
    assert log["object_id"] == world.channel_id
    assert set(log["before"]) == LOG_KEYS
    assert set(log["after"]) == LOG_KEYS
    assert log["before"] == {
        "channel_id": world.channel_id,
        "status": "not_connected",
        "mode": "manual",
        "capabilities": {},
    }
    assert log["after"] == {
        "channel_id": world.channel_id,
        "status": "active",
        "mode": "manual",
        "capabilities": ALL_AVAILABLE,
    }
    assert log["reason"] is None
    assert log["credential_id"] == admin.credential_id
    assert log["actor_ref"] == admin.account_id
    assert log["actor_role"] == "stock_admin"
    assert log["request_id"] == REQUEST_ID
    text_of_log = shown(log)
    for secret in (mock.current_access_token, mock.current_refresh_token, code, state):
        assert secret not in text_of_log


def test_the_same_state_called_back_twice_fails_the_second_time(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    _, state = started(migrated_engine, world, admin)
    adapters = {world.platform: mock}
    assert callback(migrated_engine, adapters, state, code=mock.issue_code()) == "authorized"
    after_first = connection_row(migrated_engine, world)

    assert callback(migrated_engine, adapters, state, code=mock.issue_code()) == "failed"

    assert connection_row(migrated_engine, world) == after_first
    assert len(ops_log(migrated_engine, world)) == 1
    assert len(mock.requests) == 1


# --- 回调失败：第 1 步 ---


def assert_unchanged(engine: Engine, world: PlatformWorld, before: dict) -> None:
    assert connection_row(engine, world) == before
    assert ops_log(engine, world) == []


def test_a_callback_with_an_unknown_state_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = started(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine, {world.platform: mock}, "no-such-state", code=mock.issue_code()
    )

    assert outcome == "failed"
    assert mock.requests == []
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is None


def test_a_callback_with_a_used_state_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    adapters = {world.platform: mock}
    assert callback(migrated_engine, adapters, state, code=None) == "failed"
    used_at = state_rows(migrated_engine, world)[oauth_state_id]["used_at"]
    assert used_at is not None
    before = connection_row(migrated_engine, world)

    assert callback(migrated_engine, adapters, state, code=mock.issue_code()) == "failed"

    assert mock.requests == []
    assert_unchanged(migrated_engine, world, before)
    # 已设上的 used_at 不再改。
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] == used_at


@pytest.mark.parametrize("with_code", [True, False])
def test_a_callback_with_an_expired_state_is_expired(
    migrated_engine: Engine,
    world: PlatformWorld,
    admin: Admin,
    mock: MockPlatform,
    with_code: bool,
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    expire(migrated_engine, oauth_state_id)
    before = connection_row(migrated_engine, world)
    code = mock.issue_code() if with_code else None

    assert callback(migrated_engine, {world.platform: mock}, state, code=code) == "expired"

    assert mock.requests == []
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is not None


def test_a_callback_for_another_platform_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    tiktok = MockPlatform(TIKTOK_SHOP, world.platform_shop_id, WEBHOOK_SECRET)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: mock, TIKTOK_SHOP: tiktok},
        state,
        code=tiktok.issue_code(),
        platform=TIKTOK_SHOP,
    )

    assert outcome == "failed"
    assert mock.requests == [] and tiktok.requests == []
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is not None


def _revoke(engine: Engine, admin: Admin) -> None:
    with engine.begin() as db:
        db.execute(
            update(AdminSession)
            .where(AdminSession.id == admin.session_id)
            .values(revoked_at=utc_now())
        )


def _expire_session(engine: Engine, admin: Admin) -> None:
    with engine.begin() as db:
        db.execute(
            update(AdminSession)
            .where(AdminSession.id == admin.session_id)
            .values(expires_at=utc_now() - timedelta(minutes=30))
        )


def _disable_account(engine: Engine, admin: Admin) -> None:
    with engine.begin() as db:
        db.execute(
            update(AdminAccount)
            .where(AdminAccount.admin_account_id == admin.account_id)
            .values(disabled_at=utc_now())
        )


@pytest.mark.parametrize("invalidate", [_revoke, _expire_session, _disable_account])
def test_a_callback_after_the_session_ended_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform, invalidate
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    invalidate(migrated_engine, admin)
    before = connection_row(migrated_engine, world)

    outcome = callback(migrated_engine, {world.platform: mock}, state, code=mock.issue_code())

    assert outcome == "failed"
    assert mock.requests == []
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is not None


def test_a_callback_without_a_code_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    assert callback(migrated_engine, {world.platform: mock}, state, code=None) == "failed"

    assert mock.requests == []
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is not None


def test_a_callback_without_an_adapter_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    assert callback(migrated_engine, {}, state, code=mock.issue_code()) == "failed"

    assert mock.requests == []
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is not None


def test_a_callback_without_the_token_key_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: mock},
        state,
        code=mock.issue_code(),
        secrets=UNCONFIGURED,
    )

    assert outcome == "failed"
    assert mock.requests == []
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is not None


# --- 回调失败：换令牌之后 ---


@pytest.mark.parametrize("error", [Rejected, Unknown])
def test_a_platform_error_on_the_exchange_fails(
    migrated_engine: Engine,
    world: PlatformWorld,
    admin: Admin,
    mock: MockPlatform,
    caplog: pytest.LogCaptureFixture,
    error,
):
    caplog.set_level(logging.INFO, logger="app")
    oauth_state_id, state = started(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)
    mock.queue(EXCHANGE_CODE, error)
    code = mock.issue_code()

    assert callback(migrated_engine, {world.platform: mock}, state, code=code) == "failed"

    assert len(mock.requests) == 1
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is not None
    assert error.__name__ in caplog.text
    assert code not in caplog.text
    assert state not in caplog.text


@pytest.mark.parametrize(
    "change",
    [
        pytest.param(lambda grant: replace(grant, shop_id="another-shop"), id="shop_id"),
        pytest.param(
            lambda grant: replace(grant, capabilities={"bogus": AVAILABLE}), id="capabilities"
        ),
        pytest.param(
            lambda grant: replace(grant, capabilities={WRITE_STOCK: "maybe"}),
            id="capability_value",
        ),
    ],
)
def test_an_unacceptable_grant_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform, change
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: Exchanging(mock, change)},
        state,
        code=mock.issue_code(),
    )

    assert outcome == "failed"
    assert len(mock.requests) == 1
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is not None


def test_a_callback_after_the_channel_was_deactivated_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = started(migrated_engine, world, admin)
    set_channel_status(migrated_engine, world, "inactive")
    before = connection_row(migrated_engine, world)

    outcome = callback(migrated_engine, {world.platform: mock}, state, code=mock.issue_code())

    assert outcome == "failed"
    assert len(mock.requests) == 1
    assert_unchanged(migrated_engine, world, before)
    assert state_rows(migrated_engine, world)[oauth_state_id]["used_at"] is not None


# --- 断开 ---


@pytest.mark.parametrize("status", ["active", "auth_failed", "revoked"])
def test_disconnect_clears_the_tokens_and_voids_open_states(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform, status: str
):
    connect(migrated_engine, world)
    set_connection_status(migrated_engine, world, status)
    used_id, used_state = started(migrated_engine, world, admin)
    assert callback(migrated_engine, {world.platform: mock}, used_state, code=None) == "failed"
    used_at = state_rows(migrated_engine, world)[used_id]["used_at"]
    open_ids = [started(migrated_engine, world, admin)[0] for _ in range(2)]
    context = command_context(world, admin)

    result = disconnect(migrated_engine, world, admin, reason="seller asked", context=context)

    assert result.status == 200
    assert result.data == {
        "channel_id": world.channel_id,
        "status": "not_connected",
        "mode": "manual",
        "capabilities": {},
    }
    row = connection_row(migrated_engine, world)
    assert row["status"] == "not_connected"
    assert row["mode"] == "manual"
    assert row["capabilities"] == {}
    for column in (
        "access_token_ciphertext",
        "access_token_expires_at",
        "refresh_token_ciphertext",
        "refresh_token_expires_at",
    ):
        assert row[column] is None

    states = state_rows(migrated_engine, world)
    assert states[used_id]["used_at"] == used_at
    assert all(states[oauth_state_id]["used_at"] is not None for oauth_state_id in open_ids)

    [log] = ops_log(migrated_engine, world)
    assert log["action"] == "connection_disconnected"
    assert log["object_type"] == "channel"
    assert log["object_id"] == world.channel_id
    assert set(log["before"]) == LOG_KEYS
    assert set(log["after"]) == LOG_KEYS
    assert log["before"] == {
        "channel_id": world.channel_id,
        "status": status,
        "mode": "manual",
        "capabilities": ALL_AVAILABLE,
    }
    assert log["after"] == result.data
    assert log["reason"] == "seller asked"
    assert log["credential_id"] == admin.credential_id
    assert log["actor_ref"] == admin.account_id
    assert log["actor_role"] == "stock_admin"
    assert log["request_id"] == context.request_id
    assert "old-access" not in shown(log) and "old-refresh" not in shown(log)


def test_an_inactive_channel_can_be_disconnected(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin
):
    channel_id = add_platform_channel(migrated_engine, world, status="inactive")
    connect(migrated_engine, world, channel_id)

    disconnect(migrated_engine, world, admin, channel_id=channel_id)

    row = connection_row(migrated_engine, world, channel_id)
    assert row["status"] == "not_connected"
    assert row["access_token_ciphertext"] is None
    assert row["refresh_token_ciphertext"] is None
    [log] = ops_log(migrated_engine, world)
    assert log["action"] == "connection_disconnected"
    assert log["object_id"] == channel_id


def test_disconnecting_twice_is_a_state_conflict(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin
):
    connect(migrated_engine, world)
    disconnect(migrated_engine, world, admin)
    after_first = connection_row(migrated_engine, world)

    with pytest.raises(ApiError) as caught:
        disconnect(migrated_engine, world, admin)

    assert caught.value.status == 409
    assert caught.value.code == "STATE_CONFLICT"
    assert caught.value.details == {"reason": "not_connected"}
    assert connection_row(migrated_engine, world) == after_first
    assert len(ops_log(migrated_engine, world)) == 1


def test_a_callback_after_a_disconnect_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    connect(migrated_engine, world)
    _, state = started(migrated_engine, world, admin)
    disconnect(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    outcome = callback(migrated_engine, {world.platform: mock}, state, code=mock.issue_code())

    assert outcome == "failed"
    assert mock.requests == []
    assert connection_row(migrated_engine, world) == before
    assert [log["action"] for log in ops_log(migrated_engine, world)] == ["connection_disconnected"]


def test_a_disconnect_during_the_exchange_drops_the_new_tokens(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    connect(migrated_engine, world)
    _, state = started(migrated_engine, world, admin)
    after_disconnect: list[dict] = []

    def disconnect_meanwhile(grant: TokenGrant) -> TokenGrant:
        disconnect(migrated_engine, world, admin)
        after_disconnect.append(connection_row(migrated_engine, world))
        return grant

    outcome = callback(
        migrated_engine,
        {world.platform: Exchanging(mock, disconnect_meanwhile)},
        state,
        code=mock.issue_code(),
    )

    assert outcome == "failed"
    row = connection_row(migrated_engine, world)
    assert row == after_disconnect[0]
    assert row["status"] == "not_connected"
    assert row["access_token_ciphertext"] is None
    assert [log["action"] for log in ops_log(migrated_engine, world)] == ["connection_disconnected"]
