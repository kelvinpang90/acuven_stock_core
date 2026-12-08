"""平台连接的服务（docs/PLATFORM_CHANNELS.md 第 2、8 节；契约 0.22 §3.2、§8.6 第 2、3、4 条）。

授权（CORE-TASK-127）：
- start_authorization：给 run_admin 用的命令体，写一行 platform_oauth_states（只存
  oauth_state_id 与 state 的摘要），返回 oauth_state_id 与 expires_at；不改连接、不写运营日志。
- authorize_redirect：只读，判发起授权的会话能不能跳到平台授权页，能时给出地址。
- complete_authorization：授权回调。先用短事务作废 state，事务外换令牌，
  拿到令牌立即用另一笔短事务存下并写一条 connection_authorized。
- disconnect_connection：给 run_admin 用的命令体，清空令牌、作废未完成的授权，
  写一条 connection_disconnected；不去平台撤销授权。

作业：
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

平台只经 app/platforms/base.py 的协议调用，且都在数据库事务之外（设计第 10 节）。
日志与告警里不带令牌、授权码、state 与平台返回的原文，异常只经 describe_error 记类名与错误码。
"""

import logging
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime
from secrets import token_bytes
from typing import Any

from sqlalchemy import (
    Connection,
    DateTime,
    Engine,
    and_,
    exists,
    insert,
    literal_column,
    select,
    text,
    update,
)
from sqlalchemy.exc import SQLAlchemyError

from app.api.errors import ApiError
from app.domain.channels import PLATFORM
from app.domain.ids import new_id
from app.domain.periodic import SKIPPED
from app.domain.platform_auth import (
    ACTIVE,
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
from app.domain.requests import STOCK_ADMIN
from app.domain.service_auth import SYSTEM
from app.models.admin_auth import AdminAccount, AdminSession
from app.models.catalog import NOW
from app.models.inventory import SalesChannel
from app.models.platform_ops import (
    NOT_CONNECTED,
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
    RateLimited,
    Rejected,
    TokenGrant,
    Unknown,
    describe_error,
)
from app.services import platform_alerts
from app.services.admin_auth import utc_now
from app.services.idempotency import CommandResult, Execution
from app.services.platform_config import PlatformSecrets
from app.services.stock import format_timestamp  # 同 app/api/catalog.py 的时间格式

AUTH_FAILED = "auth_failed"
REVOKED = "revoked"
FAILED_STATUSES = (AUTH_FAILED, REVOKED)

CONNECTION_STATUS_CHANGED = "connection_status_changed"
CONNECTION_AUTHORIZED = "connection_authorized"
CONNECTION_DISCONNECTED = "connection_disconnected"
CHANNEL = "channel"

OAUTH_STATE_ID_PREFIX = "oas"
STATE_CONFLICT = "STATE_CONFLICT"
CHANNEL_NOT_ACTIVE = "channel_not_active"

# authorize_redirect 的结果（另有 platform_auth 的 STATE_USED、STATE_EXPIRED）。
REDIRECT_OK = "ok"
REDIRECT_NOT_FOUND = "not_found"
TOKEN_KEY_MISSING = "token_key_missing"
ADAPTER_MISSING = "adapter_missing"

# complete_authorization 的结果。
AUTHORIZED = "authorized"
FAILED = "failed"
EXPIRED = "expired"

# 一次清理最多删的授权 state 行数。
PURGE_BATCH_SIZE = 1000

_DB_NOW = literal_column("CURRENT_TIMESTAMP(6)", DateTime())
_REFRESH_BEFORE = literal_column(
    f"(CURRENT_TIMESTAMP(6) + INTERVAL {int(REFRESH_AHEAD.total_seconds())} SECOND)", DateTime()
)
_STATE_EXPIRES = literal_column(
    f"(CURRENT_TIMESTAMP(6) + INTERVAL {int(STATE_TTL.total_seconds())} SECOND)", DateTime()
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
    """每个令牌各用一个新 nonce 加密。"""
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


# --- 发起授权 ---


def _db_now(connection: Connection) -> datetime:
    return connection.execute(select(_DB_NOW)).scalar_one()


def _state_conflict(message: str, reason: str) -> ApiError:
    return ApiError(409, STATE_CONFLICT, message, details={"reason": reason})


def start_authorization(
    execution: Execution, *, channel_id: str, key: bytes, admin_session_id: int | str
) -> CommandResult:
    """发起授权（platform_connections.authorize 的命令体）：201，oauth_state_id 与 expires_at。

    在执行器已开的事务里运行；channel_id 来自接口的路径参数，主密钥与适配器已由接口判过。
    FOR SHARE 读入口行，不再是本租户 active 的 platform 入口时（预检之后被停用的竞态）
    409 STATE_CONFLICT（channel_not_active）。只存 oauth_state_id 与 state 的摘要，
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
        raise _state_conflict("the channel is not an active platform channel", CHANNEL_NOT_ACTIVE)
    oauth_state_id = new_id(OAUTH_STATE_ID_PREFIX)
    connection.execute(
        insert(PlatformOAuthState).values(
            oauth_state_id=oauth_state_id,
            state_hash=state_hash(derive_state(key, oauth_state_id)),
            tenant_id=context.tenant_id,
            channel_id=channel_id,
            platform=channel.platform,
            credential_id=context.credential_id,
            admin_session_id=str(admin_session_id),
            created_at=NOW,
            expires_at=_STATE_EXPIRES,
        )
    )
    expires_at = connection.execute(
        select(PlatformOAuthState.expires_at).where(
            PlatformOAuthState.oauth_state_id == oauth_state_id
        )
    ).scalar_one()
    data = {"oauth_state_id": oauth_state_id, "expires_at": format_timestamp(expires_at)}
    return CommandResult(data, 201)


@dataclass(frozen=True)
class Redirect:
    """authorize_redirect 的结果；url 只在 outcome 为 ok 时有值，repr 不带它（里面有 state）。"""

    outcome: str
    url: str | None = field(default=None, repr=False)


def authorize_redirect(
    connection: Connection,
    adapters: Mapping[str, PlatformAdapter],
    key: bytes | None,
    *,
    tenant_id: str,
    admin_session_id: int | str,
    oauth_state_id: str,
) -> Redirect:
    """跳到平台授权页之前的判断，按先后只给第一个结果：

    not_found（这一行不存在、属于别的租户，或不是发起授权的那个会话）、used、expired、
    token_key_missing、adapter_missing，否则 ok 与平台授权页的地址。
    只读，不提交；不改 state 行。
    """
    row = connection.execute(
        select(
            PlatformOAuthState.tenant_id,
            PlatformOAuthState.platform,
            PlatformOAuthState.admin_session_id,
            PlatformOAuthState.expires_at,
            PlatformOAuthState.used_at,
        ).where(PlatformOAuthState.oauth_state_id == oauth_state_id)
    ).first()
    if row is None or row.tenant_id != tenant_id or row.admin_session_id != str(admin_session_id):
        return Redirect(REDIRECT_NOT_FOUND)
    checked = check_state(row, platform=row.platform, now=_db_now(connection))
    if checked in (STATE_USED, STATE_EXPIRED):
        return Redirect(checked)
    if key is None:
        return Redirect(TOKEN_KEY_MISSING)
    adapter = adapters.get(row.platform)
    if adapter is None:
        return Redirect(ADAPTER_MISSING)
    return Redirect(REDIRECT_OK, adapter.authorize_url(derive_state(key, oauth_state_id)))


# --- 授权回调 ---


@dataclass(frozen=True)
class _Pending:
    """回调第 1 步认下、可以去换令牌的授权。"""

    oauth_state_id: str
    tenant_id: str
    channel_id: str
    platform: str
    platform_shop_id: str | None
    credential_id: str  # 发起授权的管理员主体
    account_id: str  # 这个会话的管理员账号 ID
    created_at: datetime


@dataclass(frozen=True)
class _Refused:
    """回调第 1 步就定下的结果，连同只给进程日志的原因。"""

    outcome: str
    reason: str


def _session_account(connection: Connection, tenant_id: str, admin_session_id: str) -> str | None:
    """按会话 ID 只读查：未撤销、未过期、账号未停用时返回管理员账号 ID，否则 None。

    有效条件同 app/services/admin_auth.py 的 resolve_session；会话时间由应用以 UTC 整秒写，
    同样用 utc_now() 比。
    """
    if not (admin_session_id.isascii() and admin_session_id.isdigit()):
        return None
    row = connection.execute(
        select(
            AdminSession.expires_at,
            AdminSession.revoked_at,
            AdminAccount.admin_account_id,
            AdminAccount.disabled_at,
        )
        .join(
            AdminAccount,
            and_(
                AdminAccount.tenant_id == AdminSession.tenant_id,
                AdminAccount.admin_account_id == AdminSession.admin_account_id,
            ),
        )
        .where(AdminSession.id == int(admin_session_id), AdminSession.tenant_id == tenant_id)
    ).first()
    if row is None or row.revoked_at is not None or row.disabled_at is not None:
        return None
    if not row.expires_at > utc_now():
        return None
    return row.admin_account_id


def _claim_state(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    key: bytes | None,
    *,
    platform: str,
    code: str | None,
    state: str,
) -> _Pending | _Refused:
    """第 1 步：短事务按摘要 FOR UPDATE 读 state 行，没用过的不论结果都设上 used_at。"""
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
        now = _db_now(connection)
        if row is not None and row.used_at is None:
            connection.execute(
                update(PlatformOAuthState)
                .where(PlatformOAuthState.oauth_state_id == row.oauth_state_id)
                .values(used_at=NOW)
            )
        checked = check_state(row, platform=platform, now=now)
        if checked == STATE_EXPIRED:
            return _Refused(EXPIRED, "state expired")
        if checked != STATE_OK:
            return _Refused(FAILED, f"state {checked}")
        account_id = _session_account(connection, row.tenant_id, row.admin_session_id)
        if account_id is None:
            return _Refused(FAILED, "admin session no longer valid")
        if code is None:
            return _Refused(FAILED, "no authorization code")
        if key is None:
            return _Refused(FAILED, "token key is not configured")
        if platform not in adapters:
            return _Refused(FAILED, f"no adapter for {platform}")
        platform_shop_id = connection.execute(
            select(SalesChannel.platform_shop_id).where(
                SalesChannel.tenant_id == row.tenant_id,
                SalesChannel.channel_id == row.channel_id,
            )
        ).scalar_one_or_none()
    return _Pending(
        oauth_state_id=row.oauth_state_id,
        tenant_id=row.tenant_id,
        channel_id=row.channel_id,
        platform=row.platform,
        platform_shop_id=platform_shop_id,
        credential_id=row.credential_id,
        account_id=account_id,
        created_at=row.created_at,
    )


def _disconnected_since(connection: Connection, pending: _Pending) -> bool:
    """发起授权之后这个入口被断开过（有 connection_disconnected 的日志）。"""
    statement = select(
        exists().where(
            PlatformOpsLog.tenant_id == pending.tenant_id,
            PlatformOpsLog.action == CONNECTION_DISCONNECTED,
            PlatformOpsLog.object_type == CHANNEL,
            PlatformOpsLog.object_id == pending.channel_id,
            PlatformOpsLog.created_at >= pending.created_at,
        )
    )
    return bool(connection.execute(statement).scalar())


def _store_authorization(
    engine: Engine,
    key: bytes,
    pending: _Pending,
    grant: TokenGrant,
    capabilities: dict[str, str],
    request_id: str | None,
) -> str | None:
    """第 3 步：单独的短事务存下令牌并写 connection_authorized；不存时返回原因，存下为 None。

    先 FOR UPDATE 入口行、再连接行。入口已不是 active 的 platform 入口（或平台、店铺已变），
    或发起授权之后被断开过时什么也不写。
    """
    tenant_id, channel_id = pending.tenant_id, pending.channel_id
    access = _seal(key, tenant_id, channel_id, grant.access_token, ACCESS)
    refresh = _seal(key, tenant_id, channel_id, grant.refresh_token, REFRESH)
    with engine.begin() as connection:
        channel = connection.execute(
            select(
                SalesChannel.kind,
                SalesChannel.status,
                SalesChannel.platform,
                SalesChannel.platform_shop_id,
            )
            .where(SalesChannel.tenant_id == tenant_id, SalesChannel.channel_id == channel_id)
            .with_for_update()
        ).first()
        row = _lock_connection(connection, tenant_id, channel_id)
        if (
            channel is None
            or row is None
            or channel.kind != PLATFORM
            or channel.status != ACTIVE
            or channel.platform != pending.platform
            or channel.platform_shop_id != grant.shop_id
        ):
            return "channel no longer active"
        if _disconnected_since(connection, pending):
            return "disconnected after the authorization started"
        connection.execute(
            update(PlatformConnection)
            .where(*_connection_where(tenant_id, channel_id))
            .values(
                access_token_ciphertext=access,
                access_token_expires_at=grant.access_expires_at,
                refresh_token_ciphertext=refresh,
                refresh_token_expires_at=grant.refresh_expires_at,
                status=ACTIVE,
                capabilities=capabilities,
                last_refreshed_at=NOW,
                updated_at=NOW,
            )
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
                action=CONNECTION_AUTHORIZED,
                object_type=CHANNEL,
                object_id=channel_id,
                before=before,
                after=before | {"status": ACTIVE, "capabilities": capabilities},
                reason=None,
                credential_id=pending.credential_id,
                actor_ref=pending.account_id,
                actor_role=STOCK_ADMIN,
                request_id=request_id,
            )
        )
    return None


def complete_authorization(
    engine: Engine,
    adapters: Mapping[str, PlatformAdapter],
    secrets: PlatformSecrets,
    *,
    platform: str,
    code: str | None,
    state: str,
    extra: Mapping[str, str],
    request_id: str | None,
) -> str:
    """授权回调：返回 authorized、failed 或 expired（只给回调跳转用）。

    第 1 步短事务作废 state 并判 state、会话、code、主密钥与适配器；第 2 步在事务外
    换令牌，判店铺与能力矩阵；第 3 步立即用单独的短事务存下令牌（契约 §8.6 第 4 条）。
    失败都不改连接；进程日志只记原因，不记 code、state 与令牌。
    """
    key = secrets.token_key
    claimed = _claim_state(engine, adapters, key, platform=platform, code=code, state=state)
    if isinstance(claimed, _Refused):
        _log.info("oauth callback for %s %s: %s", platform, claimed.outcome, claimed.reason)
        return claimed.outcome
    pending = claimed
    where = f"{pending.tenant_id}/{pending.channel_id}"
    try:
        grant = adapters[platform].exchange_code(code, extra)
    except PlatformError as exc:
        _log.warning("oauth callback %s failed: %s", where, describe_error(exc))
        return FAILED
    if grant.shop_id != pending.platform_shop_id:
        _log.warning("oauth callback %s failed: shop id mismatch", where)
        return FAILED
    try:
        capabilities = normalize_capabilities(dict(grant.capabilities))
    except (TypeError, ValueError) as exc:
        name = type(exc).__name__
        _log.warning("oauth callback %s failed: invalid capabilities (%s)", where, name)
        return FAILED
    refused = _store_authorization(engine, key, pending, grant, capabilities, request_id)
    if refused is not None:
        _log.warning("oauth callback %s failed: %s, tokens dropped", where, refused)
        return FAILED
    _log.info("oauth callback %s authorized", where)
    return AUTHORIZED


# --- 断开 ---


@dataclass(frozen=True)
class DisconnectBody:
    """接口校验过的正文；channel_id 来自路径参数。"""

    channel_id: str
    reason: str | None


def disconnect_connection(execution: Execution, body: DisconnectBody) -> CommandResult:
    """断开（platform_connections.disconnect 的命令体）：200 与断开后的 channel_id、status、
    mode、capabilities。

    在执行器已开的事务里 FOR UPDATE 连接行（inactive 的入口也可以断开）；已是 not_connected
    时 409 STATE_CONFLICT（not_connected）。清空令牌与到期时间、status 改为 not_connected、
    capabilities 改为空对象，mode 不变；这个入口没用过的授权 state 都作废；写一条
    connection_disconnected，操作主体列取上下文。不去平台撤销授权。
    """
    connection = execution.connection
    context = execution.context
    channel_id = body.channel_id
    row = _lock_connection(connection, context.tenant_id, channel_id)
    if row is None or row.status == NOT_CONNECTED:
        raise _state_conflict("the channel is not connected", NOT_CONNECTED)
    connection.execute(
        update(PlatformConnection)
        .where(*_connection_where(context.tenant_id, channel_id))
        .values(
            access_token_ciphertext=None,
            access_token_expires_at=None,
            refresh_token_ciphertext=None,
            refresh_token_expires_at=None,
            status=NOT_CONNECTED,
            capabilities={},
            updated_at=NOW,
        )
    )
    connection.execute(
        update(PlatformOAuthState)
        .where(
            PlatformOAuthState.tenant_id == context.tenant_id,
            PlatformOAuthState.channel_id == channel_id,
            PlatformOAuthState.used_at.is_(None),
        )
        .values(used_at=NOW)
    )
    before = {
        "channel_id": channel_id,
        "status": row.status,
        "mode": row.mode,
        "capabilities": row.capabilities,
    }
    after = before | {"status": NOT_CONNECTED, "capabilities": {}}
    actor = context.actor
    connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=context.tenant_id,
            action=CONNECTION_DISCONNECTED,
            object_type=CHANNEL,
            object_id=channel_id,
            before=before,
            after=after,
            reason=body.reason,
            credential_id=context.credential_id,
            actor_ref=None if actor is None else actor.ref,
            actor_role=None if actor is None else actor.role,
            request_id=context.request_id,
        )
    )
    return CommandResult(after)
