"""平台授权的服务：发起授权、跳转到平台授权页、回调换令牌、断开连接
（docs/PLATFORM_CHANNELS.md 第 2 节；契约 0.22 §3.2、§8.6 第 2、3、4 条）。

平台用 app/platforms/mock.py 的模拟平台；租户由 platform_fixtures 建，连接起初为未连接。
管理员账号与会话直接插行。两个命令体照后台执行器的样子在一笔事务里跑：成功提交，
抛 ApiError 回滚。每个测试结束时删掉自己的租户。
"""

import hashlib
import json
from collections.abc import Callable, Iterator
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from secrets import token_hex
from urllib.parse import parse_qs, urlsplit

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
from tests.integration.platform_fixtures import (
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
ALL_AVAILABLE = {name: AVAILABLE for name in CAPABILITIES}
LOG_KEYS = {"channel_id", "status", "mode", "capabilities"}
AUTHORIZE = "platform_connections.authorize"
DISCONNECT = "platform_connections.disconnect"
DIGEST = "0" * 64


# --- 夹具与辅助 ---


@dataclass(frozen=True)
class Admin:
    credential_id: str
    account_id: str
    session_id: int


@pytest.fixture
def world(migrated_engine: Engine) -> Iterator[PlatformWorld]:
    created = create_world(migrated_engine, connection_status="not_connected")
    try:
        yield created
    finally:
        purge_tenant(migrated_engine, created.tenant_id)


@pytest.fixture
def mock(world: PlatformWorld) -> MockPlatform:
    return MockPlatform(world.platform, world.platform_shop_id, WEBHOOK_SECRET)


def _utcnow() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None, microsecond=0)


def new_session(engine: Engine, world: PlatformWorld, account_id: str) -> int:
    now = _utcnow()
    with engine.begin() as db:
        inserted = db.execute(
            insert(AdminSession).values(
                tenant_id=world.tenant_id,
                admin_account_id=account_id,
                token_hash=hashlib.sha256(token_hex(16).encode()).hexdigest(),
                created_at=now - timedelta(minutes=1),
                expires_at=now + timedelta(hours=12),
            )
        )
    return inserted.inserted_primary_key[0]


@pytest.fixture
def admin(migrated_engine: Engine, world: PlatformWorld) -> Admin:
    credential_id = add_admin(migrated_engine, world)
    account_id = new_id("adm")
    now = _utcnow()
    with migrated_engine.begin() as db:
        db.execute(
            insert(AdminAccount).values(
                admin_account_id=account_id,
                tenant_id=world.tenant_id,
                credential_id=credential_id,
                username=f"adm{token_hex(8)}",
                password_hash="unused",
                created_at=now,
                password_updated_at=now,
            )
        )
    return Admin(credential_id, account_id, new_session(migrated_engine, world, account_id))


class Wrapped:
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


def context(world: PlatformWorld, admin: Admin) -> CommandContext:
    """后台执行器的命令上下文：入口与池为空，操作者为管理员账号与 stock_admin。"""
    return CommandContext(
        tenant_id=world.tenant_id,
        channel_id=None,
        pool_id=None,
        credential_id=admin.credential_id,
        actor=Actor(admin.account_id, STOCK_ADMIN),
        request_id=new_id("req"),
        idempotency_key=new_id("key"),
        reservation_ttl_seconds=None,
    )


def run(
    engine: Engine,
    world: PlatformWorld,
    admin: Admin,
    operation: str,
    command: Callable[[Execution], CommandResult],
) -> CommandResult:
    """在一笔事务里跑命令体：成功提交，抛出时回滚。"""
    with engine.begin() as db:
        return command(Execution(context(world, admin), db, operation, DIGEST))


def start(
    engine: Engine, world: PlatformWorld, admin: Admin, channel_id: str | None = None
) -> CommandResult:
    return run(
        engine,
        world,
        admin,
        AUTHORIZE,
        lambda execution: start_authorization(
            execution,
            channel_id=channel_id or world.channel_id,
            key=KEY,
            admin_session_id=admin.session_id,
        ),
    )


def disconnect(
    engine: Engine, world: PlatformWorld, admin: Admin, reason: str | None = "shop closed"
) -> CommandResult:
    body = DisconnectBody(channel_id=world.channel_id, reason=reason)
    return run(
        engine, world, admin, DISCONNECT, lambda execution: disconnect_connection(execution, body)
    )


def callback(
    engine: Engine,
    adapters,
    *,
    state: str,
    code: str | None,
    platform: str,
    secrets: PlatformSecrets = SECRETS,
    request_id: str = "req-callback",
) -> str:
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


def redirect(engine: Engine, adapters, key, *, tenant_id: str, session_id, oauth_state_id: str):
    with engine.connect() as db:
        return authorize_redirect(
            db,
            adapters,
            key,
            tenant_id=tenant_id,
            admin_session_id=session_id,
            oauth_state_id=oauth_state_id,
        )


def connection_row(engine: Engine, world: PlatformWorld) -> dict:
    statement = select(*PlatformConnection.__table__.columns).where(
        PlatformConnection.tenant_id == world.tenant_id,
        PlatformConnection.channel_id == world.channel_id,
    )
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def state_row(engine: Engine, oauth_state_id: str) -> dict:
    statement = select(*PlatformOAuthState.__table__.columns).where(
        PlatformOAuthState.oauth_state_id == oauth_state_id
    )
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def state_rows(engine: Engine, world: PlatformWorld) -> list[dict]:
    statement = select(*PlatformOAuthState.__table__.columns).where(
        PlatformOAuthState.tenant_id == world.tenant_id
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def ops_log(engine: Engine, world: PlatformWorld) -> list[dict]:
    statement = (
        select(*PlatformOpsLog.__table__.columns)
        .where(PlatformOpsLog.tenant_id == world.tenant_id)
        .order_by(PlatformOpsLog.id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def set_state(engine: Engine, oauth_state_id: str, **values) -> None:
    with engine.begin() as db:
        db.execute(
            update(PlatformOAuthState)
            .where(PlatformOAuthState.oauth_state_id == oauth_state_id)
            .values(**values)
        )


def expire_state(engine: Engine, oauth_state_id: str) -> None:
    """把 state 行改成已过期（created_at 一并往前挪，满足 expires_at > created_at）。"""
    set_state(
        engine,
        oauth_state_id,
        created_at=text("CURRENT_TIMESTAMP(6) - INTERVAL 20 MINUTE"),
        expires_at=text("CURRENT_TIMESTAMP(6) - INTERVAL 10 MINUTE"),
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


def decrypted(world: PlatformWorld, blob: bytes, kind: str) -> str:
    return decrypt_token(
        KEY, blob, tenant_id=world.tenant_id, channel_id=world.channel_id, kind=kind
    )


def begun(engine: Engine, world: PlatformWorld, admin: Admin) -> tuple[str, str]:
    """发起一次授权，返回 (oauth_state_id, state 原文)。"""
    oauth_state_id = start(engine, world, admin).data["oauth_state_id"]
    return oauth_state_id, derive_state(KEY, oauth_state_id)


# --- 发起授权 ---


def test_start_authorization_stores_only_the_id_and_the_hash(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin
):
    before = connection_row(migrated_engine, world)
    result = start(migrated_engine, world, admin)

    assert result.status == 201
    assert set(result.data) == {"oauth_state_id", "expires_at"}
    oauth_state_id = result.data["oauth_state_id"]
    assert oauth_state_id.startswith("oas_")
    state = derive_state(KEY, oauth_state_id)
    assert state not in json.dumps(result.data)

    row = state_row(migrated_engine, oauth_state_id)
    assert row["state_hash"] == state_hash(state)
    assert state not in json.dumps(row, default=str)
    assert row["tenant_id"] == world.tenant_id
    assert row["channel_id"] == world.channel_id
    assert row["platform"] == world.platform
    assert row["credential_id"] == admin.credential_id
    assert row["admin_session_id"] == str(admin.session_id)
    assert row["expires_at"] - row["created_at"] == STATE_TTL
    assert result.data["expires_at"] == row["expires_at"].isoformat(timespec="microseconds") + "Z"
    assert row["used_at"] is None

    assert connection_row(migrated_engine, world) == before
    assert ops_log(migrated_engine, world) == []


@pytest.mark.parametrize("which", ["inactive", "backoffice"])
def test_start_authorization_needs_an_active_platform_channel(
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
    assert state_rows(migrated_engine, world) == []


# --- 跳转到平台授权页 ---


def test_redirect_gives_the_starting_session_the_authorize_url(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = begun(migrated_engine, world, admin)

    result = redirect(
        migrated_engine,
        {world.platform: mock},
        KEY,
        tenant_id=world.tenant_id,
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )

    assert result.result == "ok"
    assert parse_qs(urlsplit(result.url).query)["state"] == [state]
    assert state not in repr(result)
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is None


def test_redirect_refuses_another_session(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = begun(migrated_engine, world, admin)
    other_session = new_session(migrated_engine, world, admin.account_id)

    result = redirect(
        migrated_engine,
        {world.platform: mock},
        KEY,
        tenant_id=world.tenant_id,
        session_id=other_session,
        oauth_state_id=oauth_state_id,
    )

    assert result.result == "not_found"
    assert result.url is None


def test_redirect_refuses_another_tenant(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = begun(migrated_engine, world, admin)

    result = redirect(
        migrated_engine,
        {world.platform: mock},
        KEY,
        tenant_id=new_id("ten"),
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )

    assert result.result == "not_found"


def test_redirect_refuses_an_unknown_state_row(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    result = redirect(
        migrated_engine,
        {world.platform: mock},
        KEY,
        tenant_id=world.tenant_id,
        session_id=admin.session_id,
        oauth_state_id=new_id("oas"),
    )

    assert result.result == "not_found"


def test_redirect_refuses_an_expired_state(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = begun(migrated_engine, world, admin)
    expire_state(migrated_engine, oauth_state_id)

    result = redirect(
        migrated_engine,
        {world.platform: mock},
        KEY,
        tenant_id=world.tenant_id,
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )

    assert result.result == "expired"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is None


def test_redirect_refuses_a_used_state(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = begun(migrated_engine, world, admin)
    set_state(migrated_engine, oauth_state_id, used_at=text("CURRENT_TIMESTAMP(6)"))

    result = redirect(
        migrated_engine,
        {world.platform: mock},
        KEY,
        tenant_id=world.tenant_id,
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )

    assert result.result == "used"


def test_redirect_refuses_without_the_token_key(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = begun(migrated_engine, world, admin)

    result = redirect(
        migrated_engine,
        {world.platform: mock},
        None,
        tenant_id=world.tenant_id,
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )

    assert result.result == "token_key_missing"


def test_redirect_refuses_without_an_adapter(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, _ = begun(migrated_engine, world, admin)

    result = redirect(
        migrated_engine,
        {TIKTOK_SHOP: MockPlatform(TIKTOK_SHOP, "shop-2", WEBHOOK_SECRET)},
        KEY,
        tenant_id=world.tenant_id,
        session_id=admin.session_id,
        oauth_state_id=oauth_state_id,
    )

    assert result.result == "adapter_missing"
    assert result.url is None


# --- 授权回调：成功 ---


def test_callback_stores_the_tokens_and_logs_the_authorization(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    code = mock.issue_code()

    outcome = callback(
        migrated_engine,
        {world.platform: mock},
        state=state,
        code=code,
        platform=world.platform,
        request_id="req-ok",
    )

    assert outcome == "authorized"
    row = connection_row(migrated_engine, world)
    assert row["status"] == "active"
    assert row["mode"] == "auto"
    assert row["capabilities"] == ALL_AVAILABLE
    assert decrypted(world, row["access_token_ciphertext"], ACCESS) == mock.current_access_token
    assert decrypted(world, row["refresh_token_ciphertext"], REFRESH) == mock.current_refresh_token
    assert row["access_token_expires_at"] is not None
    assert row["refresh_token_expires_at"] is not None
    assert row["last_refreshed_at"] is not None
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is not None

    [log] = ops_log(migrated_engine, world)
    assert log["action"] == "connection_authorized"
    assert log["object_type"] == "channel"
    assert log["object_id"] == world.channel_id
    assert set(log["before"]) == LOG_KEYS
    assert set(log["after"]) == LOG_KEYS
    assert log["before"]["status"] == "not_connected"
    assert log["after"]["status"] == "active"
    assert log["before"]["mode"] == log["after"]["mode"] == "auto"
    assert log["after"]["capabilities"] == ALL_AVAILABLE
    assert log["credential_id"] == admin.credential_id
    assert log["actor_ref"] == admin.account_id
    assert log["actor_role"] == "stock_admin"
    assert log["request_id"] == "req-ok"
    shown = json.dumps(log, default=str)
    for secret in (mock.current_access_token, mock.current_refresh_token, code, state):
        assert secret not in shown


def test_the_same_state_twice_fails_the_second_time(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    _, state = begun(migrated_engine, world, admin)
    adapters = {world.platform: mock}
    first = callback(
        migrated_engine, adapters, state=state, code=mock.issue_code(), platform=world.platform
    )
    after_first = connection_row(migrated_engine, world)

    second = callback(
        migrated_engine, adapters, state=state, code=mock.issue_code(), platform=world.platform
    )

    assert (first, second) == ("authorized", "failed")
    assert connection_row(migrated_engine, world) == after_first
    assert len(ops_log(migrated_engine, world)) == 1


# --- 授权回调：失败都不改连接 ---


def assert_unchanged(engine: Engine, world: PlatformWorld, before: dict) -> None:
    assert connection_row(engine, world) == before
    assert ops_log(engine, world) == []


def test_callback_with_an_unknown_state_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: mock},
        state=derive_state(KEY, new_id("oas")),
        code=mock.issue_code(),
        platform=world.platform,
    )

    assert outcome == "failed"
    assert_unchanged(migrated_engine, world, before)


def test_callback_with_a_used_state_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    set_state(migrated_engine, oauth_state_id, used_at=text("CURRENT_TIMESTAMP(6)"))
    used_at = state_row(migrated_engine, oauth_state_id)["used_at"]
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: mock},
        state=state,
        code=mock.issue_code(),
        platform=world.platform,
    )

    assert outcome == "failed"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] == used_at
    assert_unchanged(migrated_engine, world, before)


@pytest.mark.parametrize("with_code", [True, False])
def test_callback_with_an_expired_state_is_expired(
    migrated_engine: Engine,
    world: PlatformWorld,
    admin: Admin,
    mock: MockPlatform,
    with_code: bool,
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    expire_state(migrated_engine, oauth_state_id)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: mock},
        state=state,
        code=mock.issue_code() if with_code else None,
        platform=world.platform,
    )

    assert outcome == "expired"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is not None
    assert_unchanged(migrated_engine, world, before)


def test_callback_for_another_platform_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    other = MockPlatform(TIKTOK_SHOP, world.platform_shop_id, WEBHOOK_SECRET)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: mock, TIKTOK_SHOP: other},
        state=state,
        code=other.issue_code(),
        platform=TIKTOK_SHOP,
    )

    assert outcome == "failed"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is not None
    assert_unchanged(migrated_engine, world, before)


def test_callback_after_the_session_was_revoked_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    with migrated_engine.begin() as db:
        db.execute(
            update(AdminSession)
            .where(AdminSession.id == admin.session_id)
            .values(revoked_at=_utcnow())
        )
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: mock},
        state=state,
        code=mock.issue_code(),
        platform=world.platform,
    )

    assert outcome == "failed"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is not None
    assert_unchanged(migrated_engine, world, before)


def test_callback_without_a_code_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine, {world.platform: mock}, state=state, code=None, platform=world.platform
    )

    assert outcome == "failed"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is not None
    assert mock.requests == []
    assert_unchanged(migrated_engine, world, before)


def test_callback_without_an_adapter_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine, {}, state=state, code=mock.issue_code(), platform=world.platform
    )

    assert outcome == "failed"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is not None
    assert_unchanged(migrated_engine, world, before)


def test_callback_without_the_token_key_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: mock},
        state=state,
        code=mock.issue_code(),
        platform=world.platform,
        secrets=UNCONFIGURED,
    )

    assert outcome == "failed"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is not None
    assert mock.requests == []
    assert_unchanged(migrated_engine, world, before)


def test_callback_fails_when_the_platform_rejects_the_code(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    mock.queue(EXCHANGE_CODE, Rejected)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: mock},
        state=state,
        code=mock.issue_code(),
        platform=world.platform,
    )

    assert outcome == "failed"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is not None
    assert_unchanged(migrated_engine, world, before)


def test_callback_fails_when_the_shop_id_differs(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    other_shop = MockPlatform(world.platform, "shop-other", WEBHOOK_SECRET)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: other_shop},
        state=state,
        code=other_shop.issue_code(),
        platform=world.platform,
    )

    assert outcome == "failed"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is not None
    assert_unchanged(migrated_engine, world, before)


def test_callback_fails_on_invalid_capabilities(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    adapter = Wrapped(mock, lambda grant: replace(grant, capabilities={"teleport": AVAILABLE}))
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: adapter},
        state=state,
        code=mock.issue_code(),
        platform=world.platform,
    )

    assert outcome == "failed"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is not None
    assert_unchanged(migrated_engine, world, before)


def test_callback_fails_when_the_channel_was_deactivated_after_starting(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    oauth_state_id, state = begun(migrated_engine, world, admin)
    set_channel_status(migrated_engine, world, "inactive")
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: mock},
        state=state,
        code=mock.issue_code(),
        platform=world.platform,
    )

    assert outcome == "failed"
    assert state_row(migrated_engine, oauth_state_id)["used_at"] is not None
    assert_unchanged(migrated_engine, world, before)


# --- 断开 ---


def test_disconnect_clears_the_tokens_and_voids_pending_states(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    _, state = begun(migrated_engine, world, admin)
    adapters = {world.platform: mock}
    outcome = callback(
        migrated_engine, adapters, state=state, code=mock.issue_code(), platform=world.platform
    )
    assert outcome == "authorized"
    pending, _ = begun(migrated_engine, world, admin)

    result = disconnect(migrated_engine, world, admin, reason="shop closed")

    assert result.status == 200
    row = connection_row(migrated_engine, world)
    assert row["status"] == "not_connected"
    assert row["mode"] == "auto"
    assert row["capabilities"] == {}
    for column in (
        "access_token_ciphertext",
        "access_token_expires_at",
        "refresh_token_ciphertext",
        "refresh_token_expires_at",
    ):
        assert row[column] is None
    assert state_row(migrated_engine, pending)["used_at"] is not None
    assert all(state["used_at"] is not None for state in state_rows(migrated_engine, world))

    log = ops_log(migrated_engine, world)[-1]
    assert log["action"] == "connection_disconnected"
    assert log["object_type"] == "channel"
    assert log["object_id"] == world.channel_id
    assert set(log["before"]) == LOG_KEYS
    assert set(log["after"]) == LOG_KEYS
    assert log["before"]["status"] == "active"
    assert log["after"]["status"] == "not_connected"
    assert log["after"]["mode"] == "auto"
    assert log["after"]["capabilities"] == {}
    assert log["reason"] == "shop closed"
    assert log["credential_id"] == admin.credential_id
    assert log["actor_ref"] == admin.account_id
    assert log["actor_role"] == "stock_admin"
    assert log["request_id"] is not None
    assert len(ops_log(migrated_engine, world)) == 2


def test_an_inactive_channel_can_be_disconnected(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    store_tokens(
        migrated_engine,
        world,
        KEY,
        access_token=mock.current_access_token,
        refresh_token=mock.current_refresh_token,
        expires_in=timedelta(hours=1),
    )
    set_channel_status(migrated_engine, world, "inactive")

    disconnect(migrated_engine, world, admin)

    row = connection_row(migrated_engine, world)
    assert row["status"] == "not_connected"
    assert row["access_token_ciphertext"] is None
    assert row["refresh_token_ciphertext"] is None
    [log] = ops_log(migrated_engine, world)
    assert log["action"] == "connection_disconnected"


def test_disconnecting_twice_is_a_state_conflict(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    store_tokens(
        migrated_engine,
        world,
        KEY,
        access_token=mock.current_access_token,
        refresh_token=mock.current_refresh_token,
        expires_in=timedelta(hours=1),
    )
    disconnect(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    with pytest.raises(ApiError) as caught:
        disconnect(migrated_engine, world, admin)

    assert caught.value.status == 409
    assert caught.value.code == "STATE_CONFLICT"
    assert caught.value.details == {"reason": "not_connected"}
    assert connection_row(migrated_engine, world) == before
    assert len(ops_log(migrated_engine, world)) == 1


def test_callback_after_disconnecting_fails(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    store_tokens(
        migrated_engine,
        world,
        KEY,
        access_token=mock.current_access_token,
        refresh_token=mock.current_refresh_token,
        expires_in=timedelta(hours=1),
    )
    _, state = begun(migrated_engine, world, admin)
    disconnect(migrated_engine, world, admin)
    before = connection_row(migrated_engine, world)

    outcome = callback(
        migrated_engine,
        {world.platform: mock},
        state=state,
        code=mock.issue_code(),
        platform=world.platform,
    )

    assert outcome == "failed"
    assert connection_row(migrated_engine, world) == before
    actions = [log["action"] for log in ops_log(migrated_engine, world)]
    assert actions == ["connection_disconnected"]


def test_disconnecting_while_the_code_is_exchanged_drops_the_tokens(
    migrated_engine: Engine, world: PlatformWorld, admin: Admin, mock: MockPlatform
):
    """回调已认领 state、正在换令牌时被断开：换回的令牌不存。"""
    store_tokens(
        migrated_engine,
        world,
        KEY,
        access_token=mock.current_access_token,
        refresh_token=mock.current_refresh_token,
        expires_in=timedelta(hours=1),
    )
    _, state = begun(migrated_engine, world, admin)

    def disconnect_meanwhile(grant: TokenGrant) -> TokenGrant:
        disconnect(migrated_engine, world, admin)
        return grant

    adapter = Wrapped(mock, disconnect_meanwhile)
    outcome = callback(
        migrated_engine,
        {world.platform: adapter},
        state=state,
        code=mock.issue_code(),
        platform=world.platform,
    )

    assert outcome == "failed"
    row = connection_row(migrated_engine, world)
    assert row["status"] == "not_connected"
    assert row["access_token_ciphertext"] is None
    assert row["refresh_token_ciphertext"] is None
    actions = [log["action"] for log in ops_log(migrated_engine, world)]
    assert actions == ["connection_disconnected"]
