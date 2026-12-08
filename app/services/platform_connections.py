"""平台连接的作业服务（docs/PLATFORM_CHANNELS.md 第 2、8 节；契约 0.22 §3.2、§8.6 第 4 条）。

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
日志与告警里不带令牌与平台返回的原文，异常只经 describe_error 记类名与错误码。
"""

import logging
from collections.abc import Mapping
from dataclasses import dataclass
from secrets import token_bytes
from typing import Any

from sqlalchemy import (
    Connection,
    DateTime,
    Engine,
    and_,
    insert,
    literal_column,
    select,
    text,
    update,
)
from sqlalchemy.exc import SQLAlchemyError

from app.domain.periodic import SKIPPED
from app.domain.platform_auth import (
    ACTIVE,
    AVAILABLE,
    CAPABILITIES,
    REFRESH_AHEAD,
    TOKEN_REFRESH_JOB,
    job_lock_name,
    normalize_capabilities,
)
from app.domain.platform_cipher import (
    ACCESS,
    NONCE_BYTES,
    REFRESH,
    TokenDecryptError,
    decrypt_token,
    encrypt_token,
)
from app.domain.service_auth import SYSTEM
from app.models.catalog import NOW
from app.models.inventory import SalesChannel
from app.models.platform_ops import PlatformConnection, PlatformOpsLog
from app.models.service_auth import Credential
from app.platforms.base import (
    AuthFailed,
    AuthRevoked,
    PlatformAdapter,
    RateLimited,
    Rejected,
    TokenGrant,
    Unknown,
    describe_error,
)
from app.services import platform_alerts
from app.services.platform_config import PlatformSecrets

AUTH_FAILED = "auth_failed"
REVOKED = "revoked"
FAILED_STATUSES = (AUTH_FAILED, REVOKED)

CONNECTION_STATUS_CHANGED = "connection_status_changed"
CHANNEL = "channel"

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


def _encrypt(key: bytes, due: _Due, token: str, kind: str) -> bytes:
    return encrypt_token(
        key,
        token_bytes(NONCE_BYTES),
        token,
        tenant_id=due.tenant_id,
        channel_id=due.channel_id,
        kind=kind,
    )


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
