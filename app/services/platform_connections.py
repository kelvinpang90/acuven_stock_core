"""平台连接的服务（docs/PLATFORM_CHANNELS.md 第 2、8 节；契约 0.22 §3.2、§8.6 第 2、3、4 条）。

- start_authorization：发起授权，给 run_admin 用的命令体。写一行 platform_oauth_states，
  只存 state 的摘要；不改连接、不写运营日志。
- authorize_redirect：发起授权的那个会话跳转到平台授权页的地址（普通读，不改 state 行）。
- complete_authorization：授权回调。第 1 步短事务作废 state 行并判它；第 2 步事务外换令牌；
  第 3 步单独的短事务立即存下令牌、写 connection_authorized 运营日志。
- disconnect_connection：断开，给 run_admin 用的命令体。清空令牌、作废未用的 state，
  写 connection_disconnected 运营日志；不去平台撤销授权。
- mark_connection_failed：作业把连接改为 auth_failed 或 revoked，在调用方的事务里，
  连同一条 connection_status_changed 运营日志与一条 auth_failed 告警；
  补拉、发布、对账也用它。
- refresh_tokens：作业 platform-token-refresh 的一轮。先在一个专用连接上取作业锁，
  取不到返回 SKIPPED（这一轮不算正常结束，app/services/periodic.py）；
  这个连接只取锁与放锁。对 active、access 快到期的连接逐个：解密 refresh 令牌，
  事务外调适配器刷新；拿到新令牌先用单独的短事务存下（刷新令牌常是一次性的），
  再另用一笔事务改能力与状态。两笔事务都先 FOR UPDATE 连接行，只在 status 仍为 active、
  refresh 密文仍是刚才读到的那一份时才写，否则什么也不写（这期间被断开或已有更新的令牌）。
- purge_oauth_states：清理过期满 1 天的授权 state（多留一天供排查，补的）。
- switch_mode：人工与自动之间切换模式，给 run_admin 用的命令体（设计 6.2 第 5 条，契约 0.22
  §3.2）。切到自动时记下接管点、定补拉游标；从自动切到人工时清空这个入口各配额行的人工确认值
  （契约 0.24 §3.2）。写 connection_mode_changed 运营日志。
- list_platform_models：解出 access 令牌、调适配器读店铺的规格列表（后台平台商品页用）。
  不碰数据库，调用方先结束读事务；解不开与平台的异常原样往外抛。不改连接、不写日志与告警。

平台只经 app/platforms/base.py 的协议调用，且都在数据库事务之外（设计第 10 节）。
日志与告警里不带令牌与平台返回的原文，异常只经 describe_error 记类名与错误码。
"""

import logging
from collections.abc import Mapping
from dataclasses import dataclass, field
from secrets import token_bytes
from typing import Any

from sqlalchemy import (
    Connection,
    DateTime,
    Engine,
    and_,
    func,
    insert,
    literal_column,
    select,
    text,
    update,
)
from sqlalchemy.exc import SQLAlchemyError

from app.api.errors import ApiError
from app.domain.allocations import MANUAL_CHECK_OVERDUE, manual_check_overdue
from app.domain.channels import PLATFORM
from app.domain.ids import new_id
from app.domain.periodic import SKIPPED
from app.domain.platform_auth import (
    ACTIVE,
    AUTO,
    AVAILABLE,
    CAPABILITIES,
    REFRESH_AHEAD,
    STATE_EXPIRED,
    STATE_OK,
    STATE_TTL,
    STATE_USED,
    TOKEN_REFRESH_JOB,
    check_state,
    derive_state,
    job_lock_name,
    normalize_capabilities,
    pull_allowed,
    state_hash,
)
from app.domain.platform_cipher import (
    ACCESS,
    NONCE_BYTES,
    REFRESH,
    TokenDecryptError,
    decrypt_token,
    encrypt_token,
)
from app.domain.platform_events import CANCELLED, CREATED, READY_TO_SHIP, SHIPPED
from app.domain.requests import STOCK_ADMIN
from app.domain.service_auth import SYSTEM
from app.models.admin_auth import AdminAccount, AdminSession
from app.models.catalog import NOW
from app.models.inventory import SalesChannel
from app.models.platform import ChannelAllocation, PlatformEvent
from app.models.platform_ops import (
    MANUAL,
    NOT_CONNECTED,
    ManualCheck,
    PlatformConnection,
    PlatformOAuthState,
    PlatformOpsLog,
)
from app.models.service_auth import Credential
from app.platforms.base import (
    AuthFailed,
    AuthRevoked,
    PlatformAdapter,
    PlatformError,
    PlatformModel,
    RateLimited,
    Rejected,
    ShopAuth,
    TokenGrant,
    Unknown,
    describe_error,
)
from app.services import admin_queries, platform_alerts
from app.services.idempotency import CommandResult, Execution
from app.services.platform_config import PlatformSecrets
from app.services.platform_events import MANUAL_SOURCE
from app.services.stock import format_timestamp  # 同 app/api/catalog.py 的时间格式

AUTH_FAILED = "auth_failed"
REVOKED = "revoked"
FAILED_STATUSES = (AUTH_FAILED, REVOKED)

CONNECTION_STATUS_CHANGED = "connection_status_changed"
CONNECTION_AUTHORIZED = "connection_authorized"
CONNECTION_DISCONNECTED = "connection_disconnected"
CONNECTION_MODE_CHANGED = "connection_mode_changed"
CHANNEL = "channel"

OAUTH_STATE_ID_PREFIX = "oas"

STATE_CONFLICT = "STATE_CONFLICT"
# STATE_CONFLICT 的 details.reason。
CHANNEL_NOT_ACTIVE = "channel_not_active"
NOT_CONNECTED_REASON = NOT_CONNECTED
MODE_UNCHANGED = "mode_unchanged"
CAPABILITY_MISSING = "capability_missing"
MANUAL_EVENTS_AFTER_CHECK = "manual_events_after_check"

# 接管点之后有了就要先补一次核对的人工登记动作（契约 5.10 第 3 条的四种；退货验收不算）。
# 后台的待处理重试、继续处理与关闭写的也是这几种，收件箱分不出来，一并算上。
MANUAL_REGISTERED_ACTIONS = (CREATED, READY_TO_SHIP, CANCELLED, SHIPPED)

# authorize_redirect 的结果（另有 STATE_USED、STATE_EXPIRED）。
REDIRECT_OK = STATE_OK
NOT_FOUND = "not_found"
TOKEN_KEY_MISSING = "token_key_missing"
ADAPTER_MISSING = "adapter_missing"

# complete_authorization 的结果。
AUTHORIZED = "authorized"
FAILED = "failed"
EXPIRED = STATE_EXPIRED

# admin_sessions.id 是 BIGINT。
_MAX_SESSION_ID = 2**63 - 1

# 一次清理最多删的授权 state 行数。
PURGE_BATCH_SIZE = 1000

_DB_NOW = literal_column("CURRENT_TIMESTAMP(6)", DateTime())
_REFRESH_BEFORE = literal_column(
    f"(CURRENT_TIMESTAMP(6) + INTERVAL {int(REFRESH_AHEAD.total_seconds())} SECOND)", DateTime()
)
_PURGE_STATES = text(
    "DELETE FROM platform_oauth_states"
    " WHERE expires_at < CURRENT_TIMESTAMP(6) - INTERVAL 1 DAY"
    " ORDER BY expires_at"
    " LIMIT :batch_size"
)

# 写到 app.api 的子日志器：app/api/requests.py 给 app.api 挂了输出、级别 INFO，生产上看得到。
_log = logging.getLogger("app.api.platform_connections")


# --- 改连接状态 ---


def _system_principal(connection: Connection, tenant_id: str) -> str:
    """这个租户的 system 主体；没有是开通的缺陷，抛 RuntimeError。"""
    credential_id = connection.execute(
        select(Credential.credential_id)
        .where(Credential.tenant_id == tenant_id, Credential.kind == SYSTEM)
        .order_by(Credential.credential_id)
        .limit(1)
    ).scalar_one_or_none()
    if credential_id is None:
        raise RuntimeError(f"tenant {tenant_id} has no system principal")
    return credential_id


def _connection_where(tenant_id: str, channel_id: str):
    return (
        PlatformConnection.tenant_id == tenant_id,
        PlatformConnection.channel_id == channel_id,
    )


def _lock_connection(connection: Connection, tenant_id: str, channel_id: str):
    """FOR UPDATE 读连接行；没有为 None。"""
    return connection.execute(
        select(
            PlatformConnection.status,
            PlatformConnection.mode,
            PlatformConnection.capabilities,
            PlatformConnection.refresh_token_ciphertext,
        )
        .where(*_connection_where(tenant_id, channel_id))
        .with_for_update()
    ).first()


def _still_current(row, expected_refresh_ciphertext: bytes | None) -> bool:
    """连接行仍为 active，且 refresh 密文仍是读到的那一份（expected 为 None 时不比）。"""
    if row is None or row.status != ACTIVE:
        return False
    if expected_refresh_ciphertext is None:
        return True
    return row.refresh_token_ciphertext == expected_refresh_ciphertext


def mark_connection_failed(
    connection: Connection,
    *,
    tenant_id: str,
    channel_id: str,
    status: str,
    expected_refresh_ciphertext: bytes | None,
) -> bool:
    """在调用方的事务里把 active 的连接改为 auth_failed 或 revoked，返回是否改了。

    FOR UPDATE 读连接行；仍为 active 且 refresh 密文仍等于 expected（为 None 时不比）才改，
    同一事务写一条 connection_status_changed 运营日志（操作主体为租户的 system 主体）与一条
    auth_failed 告警。否则什么也不写：这期间被断开或重新授权了。
    """
    if status not in FAILED_STATUSES:
        raise ValueError(f"not a failed connection status: {status!r}")
    row = _lock_connection(connection, tenant_id, channel_id)
    if not _still_current(row, expected_refresh_ciphertext):
        return False
    connection.execute(
        update(PlatformConnection)
        .where(*_connection_where(tenant_id, channel_id))
        .values(status=status, updated_at=NOW)
    )
    before = {
        "channel_id": channel_id,
        "status": row.status,
        "mode": row.mode,
        "capabilities": row.capabilities,
    }
    connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=tenant_id,
            action=CONNECTION_STATUS_CHANGED,
            object_type=CHANNEL,
            object_id=channel_id,
            before=before,
            after=before | {"status": status},
            reason=None,
            credential_id=_system_principal(connection, tenant_id),
            actor_ref=None,
            actor_role=None,
            request_id=None,
        )
    )
    platform_alerts.record_alert(
        connection,
        tenant_id=tenant_id,
        kind=platform_alerts.AUTH_FAILED,
        channel_id=channel_id,
    )
    return True


# --- 刷新令牌 ---


@dataclass(frozen=True)
class _Due:
    """一个要刷新的连接，连同读到的 refresh 密文。"""

    tenant_id: str
    channel_id: str
    platform: str
    platform_shop_id: str
    refresh_token_ciphertext: bytes | None
    expired: bool  # 读的时候 access 已经到期


def _due_connections(engine: Engine) -> list[_Due]:
    """普通读 status 为 active、access 到期时间早于数据库时间加 REFRESH_AHEAD 的连接。"""
    statement = (
        select(
            PlatformConnection.tenant_id,
            PlatformConnection.channel_id,
            SalesChannel.platform,
            SalesChannel.platform_shop_id,
            PlatformConnection.refresh_token_ciphertext,
            (PlatformConnection.access_token_expires_at <= _DB_NOW).label("expired"),
        )
        .join(
            SalesChannel,
            and_(
                SalesChannel.tenant_id == PlatformConnection.tenant_id,
                SalesChannel.channel_id == PlatformConnection.channel_id,
            ),
        )
        .where(
            PlatformConnection.status == ACTIVE,
            PlatformConnection.access_token_expires_at < _REFRESH_BEFORE,
        )
        .order_by(PlatformConnection.tenant_id, PlatformConnection.channel_id)
    )
    with engine.connect() as connection:
        rows = connection.execute(statement).all()
    return [
        _Due(
            tenant_id=row.tenant_id,
            channel_id=row.channel_id,
            platform=row.platform,
            platform_shop_id=row.platform_shop_id,
            refresh_token_ciphertext=row.refresh_token_ciphertext,
            expired=bool(row.expired),
        )
        for row in rows
    ]


def _fail(engine: Engine, due: _Due, status: str) -> None:
    with engine.begin() as connection:
        changed = mark_connection_failed(
            connection,
            tenant_id=due.tenant_id,
            channel_id=due.channel_id,
            status=status,
            expected_refresh_ciphertext=due.refresh_token_ciphertext,
        )
    _log.warning(
        "platform connection %s/%s %s (changed=%s)",
        due.tenant_id,
        due.channel_id,
        status,
        changed,
    )


def _seal(key: bytes, tenant_id: str, channel_id: str, token: str, kind: str) -> bytes:
    """每次用一个新 nonce 加密。"""
    return encrypt_token(
        key,
        token_bytes(NONCE_BYTES),
        token,
        tenant_id=tenant_id,
        channel_id=channel_id,
        kind=kind,
    )


def _encrypt(key: bytes, due: _Due, token: str, kind: str) -> bytes:
    return _seal(key, due.tenant_id, due.channel_id, token, kind)


def _store_grant(engine: Engine, key: bytes, due: _Due, grant: TokenGrant) -> bytes | None:
    """单独的短事务存下新令牌、到期时间与 last_refreshed_at，返回新的 refresh 密文；
    连接已不是 active 或 refresh 密文已换时什么也不写，返回 None。
    """
    access = _encrypt(key, due, grant.access_token, ACCESS)
    refresh = _encrypt(key, due, grant.refresh_token, REFRESH)
    with engine.begin() as connection:
        row = _lock_connection(connection, due.tenant_id, due.channel_id)
        if not _still_current(row, due.refresh_token_ciphertext):
            return None
        connection.execute(
            update(PlatformConnection)
            .where(*_connection_where(due.tenant_id, due.channel_id))
            .values(
                access_token_ciphertext=access,
                access_token_expires_at=grant.access_expires_at,
                refresh_token_ciphertext=refresh,
                refresh_token_expires_at=grant.refresh_expires_at,
                last_refreshed_at=NOW,
                updated_at=NOW,
            )
        )
    return refresh


def _narrowed(old: Any, new: dict[str, str]) -> bool:
    """原来 available 的某一项不再是 available（获批 scope 不足，设计第 2 节）。"""
    if not isinstance(old, dict):
        return False
    return any(old.get(key) == AVAILABLE and new[key] != AVAILABLE for key in CAPABILITIES)


def _apply_capabilities(engine: Engine, due: _Due, grant: TokenGrant, refresh: bytes) -> None:
    """另一笔事务存下重新 normalize 的能力；能力收窄时改为 auth_failed 并告警。

    normalize 不合格时能力不变、记日志。
    连接已不是 active 或 refresh 密文已不是刚存下的那一份时什么也不写。
    """
    try:
        capabilities = normalize_capabilities(dict(grant.capabilities))
    except (TypeError, ValueError) as exc:
        _log.warning(
            "platform connection %s/%s: invalid capabilities from refresh (%s)",
            due.tenant_id,
            due.channel_id,
            type(exc).__name__,
        )
        return
    with engine.begin() as connection:
        row = _lock_connection(connection, due.tenant_id, due.channel_id)
        if not _still_current(row, refresh):
            return
        if row.capabilities != capabilities:
            connection.execute(
                update(PlatformConnection)
                .where(*_connection_where(due.tenant_id, due.channel_id))
                .values(capabilities=capabilities, updated_at=NOW)
            )
        if _narrowed(row.capabilities, capabilities):
            mark_connection_failed(
                connection,
                tenant_id=due.tenant_id,
                channel_id=due.channel_id,
                status=AUTH_FAILED,
                expected_refresh_ciphertext=refresh,
            )
            _log.warning(
                "platform connection %s/%s auth_failed: capabilities narrowed",
                due.tenant_id,
                due.channel_id,
            )


def _alert_expired(engine: Engine, due: _Due, error: Exception) -> None:
    """access 已经到期还刷不成：记一条 auth_failed 告警，不改状态（record_alert 去重）。"""
    with engine.begin() as connection:
        platform_alerts.record_alert(
            connection,
            tenant_id=due.tenant_id,
            kind=platform_alerts.AUTH_FAILED,
            channel_id=due.channel_id,
            detail={"error": describe_error(error)},
        )


def _refresh_one(engine: Engine, adapter: PlatformAdapter, key: bytes, due: _Due) -> None:
    try:
        refresh_token = decrypt_token(
            key,
            due.refresh_token_ciphertext,
            tenant_id=due.tenant_id,
            channel_id=due.channel_id,
            kind=REFRESH,
        )
    except TokenDecryptError:
        _log.warning(
            "platform connection %s/%s: refresh token cannot be decrypted",
            due.tenant_id,
            due.channel_id,
        )
        _fail(engine, due, AUTH_FAILED)
        return
    try:
        grant = adapter.refresh_token(due.platform_shop_id, refresh_token)
    except AuthRevoked as exc:
        _log.warning("token refresh %s/%s: %s", due.tenant_id, due.channel_id, describe_error(exc))
        _fail(engine, due, REVOKED)
        return
    except (AuthFailed, Rejected) as exc:
        _log.warning("token refresh %s/%s: %s", due.tenant_id, due.channel_id, describe_error(exc))
        _fail(engine, due, AUTH_FAILED)
        return
    except (Unknown, RateLimited) as exc:
        # 不改状态，下一轮再试。
        _log.warning("token refresh %s/%s: %s", due.tenant_id, due.channel_id, describe_error(exc))
        if due.expired:
            _alert_expired(engine, due, exc)
        return
    if grant.shop_id != due.platform_shop_id:
        _log.warning("token refresh %s/%s: shop id mismatch", due.tenant_id, due.channel_id)
        _fail(engine, due, AUTH_FAILED)
        return
    refresh = _store_grant(engine, key, due, grant)
    if refresh is None:
        _log.info(
            "token refresh %s/%s: connection changed meanwhile, new tokens dropped",
            due.tenant_id,
            due.channel_id,
        )
        return
    _apply_capabilities(engine, due, grant, refresh)


def _refresh_due(engine: Engine, adapters: Mapping[str, PlatformAdapter], key: bytes) -> None:
    for due in _due_connections(engine):
        adapter = adapters.get(due.platform)
        if adapter is None:
            _log.info(
                "token refresh %s/%s skipped: no adapter for %s",
                due.tenant_id,
                due.channel_id,
                due.platform,
            )
            continue
        _refresh_one(engine, adapter, key, due)


def _release(connection: Connection, name: str) -> None:
    """RELEASE_LOCK；出错作废这个连接（会话断开，锁随之释放）。"""
    try:
        connection.execute(text("SELECT RELEASE_LOCK(:name)"), {"name": name})
        connection.rollback()
    except SQLAlchemyError:
        _log.warning("RELEASE_LOCK on the token refresh job failed", exc_info=True)
        connection.invalidate()


def refresh_tokens(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    secrets: PlatformSecrets,
    *,
    database: str,
) -> str | None:
    """作业 platform-token-refresh 的一轮；另一个连接持有作业锁时返回 SKIPPED。

    主密钥未配置时记一行日志、正常结束。作业锁在一个专用连接上取（契约 §8.6 第 4 条），
    这个连接不执行别的语句；用完 RELEASE_LOCK，出错作废它。
    """
    key = secrets.token_key
    if key is None:
        _log.info("token refresh skipped: token key is not configured")
        return None
    name = job_lock_name(database, TOKEN_REFRESH_JOB)
    lock = engine.connect()
    try:
        try:
            acquired = lock.execute(text("SELECT GET_LOCK(:name, 0)"), {"name": name}).scalar()
            # 结束这条语句隐式开的事务。
            lock.rollback()
        except SQLAlchemyError:
            lock.invalidate()
            raise
        if acquired != 1:
            _log.info("token refresh skipped: the job lock is held elsewhere")
            return SKIPPED
        try:
            _refresh_due(engine, adapters, key)
        finally:
            _release(lock, name)
    finally:
        lock.close()
    return None


# --- 清理授权 state ---


def purge_oauth_states(engine: Engine) -> int:
    """删 expires_at 早于数据库时间减 1 天的授权 state，返回删除数。

    一次最多删 PURGE_BATCH_SIZE 行，剩下的下一轮再删。
    """
    with engine.begin() as connection:
        deleted = connection.execute(_PURGE_STATES, {"batch_size": PURGE_BATCH_SIZE}).rowcount
    _log.info("purged %d platform oauth states expired over 1 day", deleted)
    return deleted


# --- 共用 ---


def _db_now(connection: Connection):
    return connection.execute(select(_DB_NOW)).scalar_one()


def _log_values(channel_id: str, status: str, mode: str, capabilities: Any) -> dict[str, Any]:
    """运营日志前后值的四个键；不含令牌、code 与 state。"""
    return {"channel_id": channel_id, "status": status, "mode": mode, "capabilities": capabilities}


def _not_active_conflict() -> ApiError:
    details = {"reason": CHANNEL_NOT_ACTIVE}
    return ApiError(
        409, STATE_CONFLICT, "the channel is not an active platform channel", details=details
    )


# --- 发起授权 ---


def start_authorization(
    execution: Execution, *, channel_id: str, key: bytes, admin_session_id: int | str
) -> CommandResult:
    """发起授权（给 run_admin 用的命令体）：201，data 为 oauth_state_id 与 expires_at。

    接口已预检入口、主密钥与适配器。事务里 FOR SHARE 读入口行，不再是本租户 active 的
    platform 入口时 409 STATE_CONFLICT（channel_not_active）。state 行只存摘要；
    响应与幂等记录里都没有 state 原文。不改连接、不写运营日志。
    """
    connection = execution.connection
    context = execution.context
    channel = connection.execute(
        select(SalesChannel.kind, SalesChannel.status, SalesChannel.platform)
        .where(SalesChannel.tenant_id == context.tenant_id, SalesChannel.channel_id == channel_id)
        .with_for_update(read=True)
    ).first()
    if channel is None or channel.kind != PLATFORM or channel.status != ACTIVE:
        raise _not_active_conflict()
    oauth_state_id = new_id(OAUTH_STATE_ID_PREFIX)
    created_at = _db_now(connection)
    expires_at = created_at + STATE_TTL
    connection.execute(
        insert(PlatformOAuthState).values(
            oauth_state_id=oauth_state_id,
            state_hash=state_hash(derive_state(key, oauth_state_id)),
            tenant_id=context.tenant_id,
            channel_id=channel_id,
            platform=channel.platform,
            credential_id=context.credential_id,
            admin_session_id=str(admin_session_id),
            created_at=created_at,
            expires_at=expires_at,
            used_at=None,
        )
    )
    data = {"oauth_state_id": oauth_state_id, "expires_at": format_timestamp(expires_at)}
    return CommandResult(data, 201)


@dataclass(frozen=True)
class AuthorizeRedirect:
    """authorize_redirect 的结果；url 只在 result 为 ok 时有，里面带 state 原文，不进日志。"""

    result: str
    url: str | None = field(default=None, repr=False)


_REDIRECT_COLUMNS = (
    PlatformOAuthState.tenant_id,
    PlatformOAuthState.platform,
    PlatformOAuthState.admin_session_id,
    PlatformOAuthState.expires_at,
    PlatformOAuthState.used_at,
)


def authorize_redirect(
    connection: Connection,
    adapters: Mapping[str, PlatformAdapter],
    key: bytes | None,
    *,
    tenant_id: str,
    admin_session_id: int | str,
    oauth_state_id: str,
) -> AuthorizeRedirect:
    """发起授权的那个会话跳转到平台授权页：按先后只给第一个结果。

    not_found（不存在、别的租户、不是发起的会话）、used、expired、token_key_missing、
    adapter_missing，否则 ok 与授权页地址。普通读，不改 state 行。
    """
    statement = select(*_REDIRECT_COLUMNS).where(
        PlatformOAuthState.oauth_state_id == oauth_state_id
    )
    row = connection.execute(statement).first()
    if row is None or row.tenant_id != tenant_id or row.admin_session_id != str(admin_session_id):
        return AuthorizeRedirect(NOT_FOUND)
    checked = check_state(row, platform=row.platform, now=_db_now(connection))
    if checked in (STATE_USED, STATE_EXPIRED):
        return AuthorizeRedirect(checked)
    if key is None:
        return AuthorizeRedirect(TOKEN_KEY_MISSING)
    adapter = adapters.get(row.platform)
    if adapter is None:
        return AuthorizeRedirect(ADAPTER_MISSING)
    return AuthorizeRedirect(REDIRECT_OK, adapter.authorize_url(derive_state(key, oauth_state_id)))


# --- 授权回调 ---


@dataclass(frozen=True)
class _Pending:
    """第 1 步判过、要去换令牌的一次授权。"""

    tenant_id: str
    channel_id: str
    platform: str
    platform_shop_id: str
    credential_id: str  # 发起授权的管理员主体
    account_id: str  # 发起授权的会话的管理员账号
    created_at: Any  # state 行的 created_at


def _session_id(stored: str) -> int | None:
    """state 行上存的会话 ID（admin_sessions.id 的十进制）；不合格为 None。"""
    if not stored.isascii() or not stored.isdigit():
        return None
    value = int(stored)
    return value if value <= _MAX_SESSION_ID else None


def _session_account(connection: Connection, tenant_id: str, admin_session_id: str) -> str | None:
    """这个会话仍有效时它的管理员账号 ID，否则 None。

    有效条件照 app/services/admin_auth.py 的 resolve_session：未撤销、未过期、账号未停用；
    这里按会话 ID 查（回调不带会话 cookie），时间取数据库时间。
    """
    session_id = _session_id(admin_session_id)
    if session_id is None:
        return None
    statement = (
        select(AdminAccount.admin_account_id)
        .select_from(AdminSession)
        .join(
            AdminAccount,
            (AdminAccount.tenant_id == AdminSession.tenant_id)
            & (AdminAccount.admin_account_id == AdminSession.admin_account_id),
        )
        .where(
            AdminSession.id == session_id,
            AdminSession.tenant_id == tenant_id,
            AdminSession.revoked_at.is_(None),
            AdminSession.expires_at > _DB_NOW,
            AdminAccount.disabled_at.is_(None),
        )
    )
    return connection.execute(statement).scalar_one_or_none()


def _claim_state(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    key: bytes | None,
    *,
    platform: str,
    code: str | None,
    state: str,
) -> str | _Pending:
    """第 1 步：短事务 FOR UPDATE 读 state 行，没用过的一律作废；返回结果或要换令牌的授权。"""
    with engine.begin() as connection:
        row = connection.execute(
            select(
                PlatformOAuthState.oauth_state_id,
                PlatformOAuthState.tenant_id,
                PlatformOAuthState.channel_id,
                PlatformOAuthState.platform,
                PlatformOAuthState.credential_id,
                PlatformOAuthState.admin_session_id,
                PlatformOAuthState.created_at,
                PlatformOAuthState.expires_at,
                PlatformOAuthState.used_at,
            )
            .where(PlatformOAuthState.state_hash == state_hash(state))
            .with_for_update()
        ).first()
        if row is not None and row.used_at is None:
            connection.execute(
                update(PlatformOAuthState)
                .where(PlatformOAuthState.oauth_state_id == row.oauth_state_id)
                .values(used_at=NOW)
            )
        checked = check_state(row, platform=platform, now=_db_now(connection))
        if checked == STATE_EXPIRED:
            return EXPIRED
        if checked != STATE_OK:
            _log.info("oauth callback %s: state %s", platform, checked)
            return FAILED
        account_id = _session_account(connection, row.tenant_id, row.admin_session_id)
        if account_id is None:
            _log.info("oauth callback %s: admin session no longer valid", platform)
            return FAILED
        if code is None:
            _log.info("oauth callback %s: no usable code", platform)
            return FAILED
        if key is None:
            _log.info("oauth callback %s: token key is not configured", platform)
            return FAILED
        if adapters.get(platform) is None:
            _log.info("oauth callback %s: no adapter", platform)
            return FAILED
        platform_shop_id = connection.execute(
            select(SalesChannel.platform_shop_id).where(
                SalesChannel.tenant_id == row.tenant_id,
                SalesChannel.channel_id == row.channel_id,
            )
        ).scalar_one()
    return _Pending(
        tenant_id=row.tenant_id,
        channel_id=row.channel_id,
        platform=row.platform,
        platform_shop_id=platform_shop_id,
        credential_id=row.credential_id,
        account_id=account_id,
        created_at=row.created_at,
    )


def _disconnected_since(connection: Connection, pending: _Pending) -> bool:
    """这个入口在 state 的 created_at 之后是否有 connection_disconnected 的日志。"""
    found = connection.execute(
        select(PlatformOpsLog.id)
        .where(
            PlatformOpsLog.tenant_id == pending.tenant_id,
            PlatformOpsLog.action == CONNECTION_DISCONNECTED,
            PlatformOpsLog.object_type == CHANNEL,
            PlatformOpsLog.object_id == pending.channel_id,
            PlatformOpsLog.created_at > pending.created_at,
        )
        .limit(1)
    ).first()
    return found is not None


def _store_authorization(
    engine: Engine,
    key: bytes,
    pending: _Pending,
    grant: TokenGrant,
    capabilities: dict[str, str],
    request_id: str,
) -> bool:
    """第 3 步：单独的短事务存下令牌并写 connection_authorized，返回是否存了。

    入口已不是 active 的 platform 入口，或发起授权之后被断开过时什么也不写。
    """
    tenant_id, channel_id = pending.tenant_id, pending.channel_id
    access = _seal(key, tenant_id, channel_id, grant.access_token, ACCESS)
    refresh = _seal(key, tenant_id, channel_id, grant.refresh_token, REFRESH)
    with engine.begin() as connection:
        channel = connection.execute(
            select(SalesChannel.kind, SalesChannel.status)
            .where(SalesChannel.tenant_id == tenant_id, SalesChannel.channel_id == channel_id)
            .with_for_update()
        ).first()
        row = _lock_connection(connection, tenant_id, channel_id)
        if channel is None or channel.kind != PLATFORM or channel.status != ACTIVE or row is None:
            return False
        if _disconnected_since(connection, pending):
            return False
        connection.execute(
            update(PlatformConnection)
            .where(*_connection_where(tenant_id, channel_id))
            .values(
                status=ACTIVE,
                capabilities=capabilities,
                access_token_ciphertext=access,
                access_token_expires_at=grant.access_expires_at,
                refresh_token_ciphertext=refresh,
                refresh_token_expires_at=grant.refresh_expires_at,
                last_refreshed_at=NOW,
                updated_at=NOW,
            )
        )
        connection.execute(
            insert(PlatformOpsLog).values(
                tenant_id=tenant_id,
                action=CONNECTION_AUTHORIZED,
                object_type=CHANNEL,
                object_id=channel_id,
                before=_log_values(channel_id, row.status, row.mode, row.capabilities),
                after=_log_values(channel_id, ACTIVE, row.mode, capabilities),
                reason=None,
                credential_id=pending.credential_id,
                actor_ref=pending.account_id,
                actor_role=STOCK_ADMIN,
                request_id=request_id,
            )
        )
    return True


def complete_authorization(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    secrets: PlatformSecrets,
    *,
    platform: str,
    code: str | None,
    state: str,
    extra: Mapping[str, str],
    request_id: str,
) -> str:
    """授权回调：返回 authorized、failed 或 expired（只给回调跳转用）。

    code 为 None 表示平台带回了 error、用户拒绝授权或接口判 code 不合格。
    平台只在第 2 步、事务外调用；日志里不带 code、state、extra 与令牌。
    """
    key = secrets.token_key
    pending = _claim_state(engine, adapters, key, platform=platform, code=code, state=state)
    if isinstance(pending, str):
        return pending
    try:
        grant = adapters[platform].exchange_code(code, extra)
    except PlatformError as exc:
        _log.warning("oauth callback %s: exchange failed: %s", platform, describe_error(exc))
        return FAILED
    if grant.shop_id != pending.platform_shop_id:
        _log.warning(
            "oauth callback %s/%s: shop id mismatch", pending.tenant_id, pending.channel_id
        )
        return FAILED
    try:
        capabilities = normalize_capabilities(dict(grant.capabilities))
    except (TypeError, ValueError) as exc:
        _log.warning(
            "oauth callback %s/%s: invalid capabilities (%s)",
            pending.tenant_id,
            pending.channel_id,
            type(exc).__name__,
        )
        return FAILED
    if not _store_authorization(engine, key, pending, grant, capabilities, request_id):
        _log.info(
            "oauth callback %s/%s: channel deactivated or disconnected meanwhile, tokens dropped",
            pending.tenant_id,
            pending.channel_id,
        )
        return FAILED
    _log.info("oauth callback %s/%s: authorized", pending.tenant_id, pending.channel_id)
    return AUTHORIZED


# --- 读规格列表 ---


def list_platform_models(
    adapter: PlatformAdapter,
    key: bytes,
    *,
    tenant_id: str,
    channel_id: str,
    platform_shop_id: str,
    access_token_ciphertext: bytes | None,
) -> list[PlatformModel]:
    """店铺在平台上的全部规格，照适配器给的原样返回。

    access 密文为空或解不开抛 TokenDecryptError；平台的异常原样往外抛。不碰数据库：
    调用时连接上没有打开的事务（设计第 10 节）。
    """
    if not access_token_ciphertext:
        raise TokenDecryptError("no access token")
    access_token = decrypt_token(
        key,
        access_token_ciphertext,
        tenant_id=tenant_id,
        channel_id=channel_id,
        kind=ACCESS,
    )
    return adapter.list_models(ShopAuth(platform_shop_id, access_token))


# --- 断开 ---


@dataclass(frozen=True)
class DisconnectBody:
    """接口校验过的正文：channel_id 取路径参数，reason 取正文。"""

    channel_id: str
    reason: str


def disconnect_connection(execution: Execution, body: DisconnectBody) -> CommandResult:
    """断开连接（给 run_admin 用的命令体）：200，data 为断开后的四个键。

    FOR UPDATE 连接行（inactive 的入口也可以断开）；已是 not_connected 时 409 STATE_CONFLICT
    （not_connected）。清空令牌与到期时间、能力改为空对象，mode 不变；这个入口未用的 state
    一并作废；同一事务写 connection_disconnected，操作主体列取上下文。不去平台撤销授权。
    """
    connection = execution.connection
    context = execution.context
    tenant_id, channel_id = context.tenant_id, body.channel_id
    row = _lock_connection(connection, tenant_id, channel_id)
    if row is None or row.status == NOT_CONNECTED:
        details = {"reason": NOT_CONNECTED_REASON}
        raise ApiError(409, STATE_CONFLICT, "the channel is not connected", details=details)
    connection.execute(
        update(PlatformConnection)
        .where(*_connection_where(tenant_id, channel_id))
        .values(
            status=NOT_CONNECTED,
            capabilities={},
            access_token_ciphertext=None,
            access_token_expires_at=None,
            refresh_token_ciphertext=None,
            refresh_token_expires_at=None,
            updated_at=NOW,
        )
    )
    connection.execute(
        update(PlatformOAuthState)
        .where(
            PlatformOAuthState.tenant_id == tenant_id,
            PlatformOAuthState.channel_id == channel_id,
            PlatformOAuthState.used_at.is_(None),
        )
        .values(used_at=NOW)
    )
    after = _log_values(channel_id, NOT_CONNECTED, row.mode, {})
    actor = context.actor
    connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=tenant_id,
            action=CONNECTION_DISCONNECTED,
            object_type=CHANNEL,
            object_id=channel_id,
            before=_log_values(channel_id, row.status, row.mode, row.capabilities),
            after=after,
            reason=body.reason,
            credential_id=context.credential_id,
            actor_ref=None if actor is None else actor.ref,
            actor_role=None if actor is None else actor.role,
            request_id=context.request_id,
        )
    )
    return CommandResult(after, 200)


# --- 切换模式 ---


@dataclass(frozen=True)
class ModeBody:
    """接口校验过的正文：channel_id、目标模式（manual 或 auto）与 reason。"""

    channel_id: str
    mode: str
    reason: str


def _state_conflict(reason: str, message: str) -> ApiError:
    return ApiError(409, STATE_CONFLICT, message, details={"reason": reason})


def _manual_events_after(
    connection: Connection, tenant_id: str, channel_id: str, takeover_at
) -> bool:
    """这个入口有没有 received_at 晚于接管点的人工登记（普通读）。"""
    found = connection.execute(
        select(PlatformEvent.event_row_id)
        .where(
            PlatformEvent.tenant_id == tenant_id,
            PlatformEvent.channel_id == channel_id,
            PlatformEvent.source == MANUAL_SOURCE,
            PlatformEvent.action.in_(MANUAL_REGISTERED_ACTIONS),
            PlatformEvent.received_at > takeover_at,
        )
        .limit(1)
    ).first()
    return found is not None


def _auto_values(connection: Connection, tenant_id: str, channel_id: str, row) -> dict[str, Any]:
    """切到自动：按先后只报第一个不满足的条件；都通过时返回要写的 takeover_at 与 pull_cursor。

    接管点取逾期判定的起点：最近一次核对的 checked_until 与 mode_changed_at 中较晚的
    （切换之前的核对不算数）。这个入口第一次切到自动时游标取接管点；再次切回自动时取原游标与
    这段人工期的开始中较早的（原游标为空取后者），已有自动事件的订单在人工期里的事件才补得上。
    """
    if row.status != ACTIVE:
        raise _state_conflict(NOT_CONNECTED_REASON, "the channel is not connected")
    capabilities = row.capabilities if isinstance(row.capabilities, dict) else {}
    if not pull_allowed(AUTO, row.status, capabilities):
        raise _state_conflict(CAPABILITY_MISSING, "the connection cannot read orders")
    last_checked_until = connection.execute(
        select(func.max(ManualCheck.checked_until)).where(
            ManualCheck.tenant_id == tenant_id, ManualCheck.channel_id == channel_id
        )
    ).scalar_one()
    now = _db_now(connection)
    if manual_check_overdue(MANUAL, last_checked_until, row.mode_changed_at, now):
        raise ApiError(
            409,
            MANUAL_CHECK_OVERDUE,
            "a manual channel is overdue for its manual check",
            details={"channel_id": channel_id},
        )
    takeover_at = row.mode_changed_at
    if last_checked_until is not None and last_checked_until > takeover_at:
        takeover_at = last_checked_until
    # 连接行锁下的普通读，挡不住切换同一刻才提交的人工登记（运行手册：切换前先停止人工登记）。
    if _manual_events_after(connection, tenant_id, channel_id, takeover_at):
        raise _state_conflict(
            MANUAL_EVENTS_AFTER_CHECK, "manual registrations after the last manual check"
        )
    if row.takeover_at is None:
        pull_cursor = takeover_at
    elif row.pull_cursor is None:
        pull_cursor = row.mode_changed_at
    else:
        pull_cursor = min(row.pull_cursor, row.mode_changed_at)
    return {"takeover_at": takeover_at, "pull_cursor": pull_cursor}


def _clear_manual_confirmations(connection: Connection, tenant_id: str, channel_id: str) -> None:
    """这个入口全部配额行按 sku_id 升序 FOR UPDATE（契约 3.1 的锁序），再清空人工确认值。"""
    where = (ChannelAllocation.tenant_id == tenant_id, ChannelAllocation.channel_id == channel_id)
    connection.execute(
        select(ChannelAllocation.sku_id)
        .where(*where)
        .order_by(ChannelAllocation.sku_id)
        .with_for_update()
    ).all()
    connection.execute(
        update(ChannelAllocation)
        .where(*where, ChannelAllocation.manual_confirmed_quota.is_not(None))
        .values(manual_confirmed_quota=None, manual_confirmed_at=None, updated_at=NOW)
    )


def switch_mode(execution: Execution, body: ModeBody) -> CommandResult:
    """切换模式（给 run_admin 用的命令体）：200，data 为这个连接在连接列表里的表示。

    FOR UPDATE 连接行；目标与当前相同 409 STATE_CONFLICT（mode_unchanged）。切到自动的条件与
    接管点见 _auto_values；先切模式，由补拉作业从游标拉起（人工模式下补拉不写收件箱）。
    切到人工任何 status 都可以，takeover_at 与 pull_cursor 不动；从自动切来时清空这个入口各配额行的
    人工确认值（自动期间写到平台的值不经确认，不另记日志）。mode_changed_at 写数据库时间。
    同一事务写 connection_mode_changed，操作主体列取上下文。
    """
    # 连接的表示在接口模块里，它在模块级 import 本模块。
    from app.api.admin_connections import connection_representation

    connection = execution.connection
    context = execution.context
    tenant_id, channel_id = context.tenant_id, body.channel_id
    row = connection.execute(
        select(
            PlatformConnection.status,
            PlatformConnection.mode,
            PlatformConnection.capabilities,
            PlatformConnection.mode_changed_at,
            PlatformConnection.takeover_at,
            PlatformConnection.pull_cursor,
        )
        .where(*_connection_where(tenant_id, channel_id))
        .with_for_update()
    ).first()
    if row is None:
        raise _state_conflict(NOT_CONNECTED_REASON, "the channel is not connected")
    if body.mode == row.mode:
        raise _state_conflict(MODE_UNCHANGED, f"the connection is already in {row.mode} mode")
    values: dict[str, Any] = {"mode": body.mode, "mode_changed_at": NOW, "updated_at": NOW}
    if body.mode == AUTO:
        values |= _auto_values(connection, tenant_id, channel_id, row)
    elif row.mode == AUTO:
        _clear_manual_confirmations(connection, tenant_id, channel_id)
    connection.execute(
        update(PlatformConnection).where(*_connection_where(tenant_id, channel_id)).values(**values)
    )
    actor = context.actor
    connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=tenant_id,
            action=CONNECTION_MODE_CHANGED,
            object_type=CHANNEL,
            object_id=channel_id,
            before=_log_values(channel_id, row.status, row.mode, row.capabilities),
            after=_log_values(channel_id, row.status, body.mode, row.capabilities),
            reason=body.reason,
            credential_id=context.credential_id,
            actor_ref=None if actor is None else actor.ref,
            actor_role=None if actor is None else actor.role,
            request_id=context.request_id,
        )
    )
    [record] = admin_queries.read_connections(connection, tenant_id, channel_id)
    return CommandResult(connection_representation(record), 200)
