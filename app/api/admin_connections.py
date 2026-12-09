"""后台的平台连接：连接列表、发起授权、跳转到平台授权页与断开（契约 0.22 §8.6 第 2 条的连接页，
docs/PLATFORM_CHANNELS.md 第 2 节工作包 P4a 的后台接口部分）。授权回调与作业不在这里。

只在后台开关为真时由 create_app 挂上；检查顺序与执行器见 app/api/admin_executor.py。
适配器取 app.state.platform_adapters，主密钥取 app.state.platform_secrets，都在请求时读。

列表（GET）只要求已登录的管理员、不要求角色，不收查询参数：本租户全部 platform 入口
（含 inactive）的连接，按 channel_id 升序、不分页。不出任何令牌（明文与密文），只有 has_token；
capabilities 为 normalize 后的五项，auto_sync 为 auto_sync_allowed；时间为 RFC 3339 微秒 Z。

发起授权（POST {channel_id}/authorize）：③–⑤ require_admin_write，⑥ 正文为空对象（有键 422），
⑦ 角色 stock_admin，⑧ 预检，⑨ 经 run_admin（platform_connections.authorize，上下文的入口与池为空）
调 app/services/platform_connections.py 的 start_authorization。⑧ 用本请求的连接普通读，
不合格的都在这里拒绝、什么也不写：channel_id 不是后台 ID 形状 422，入口不存在 404 NOT_FOUND，
属于别的租户经 admin_not_found 记 cross_tenant、对外相同，不是 platform 入口或不是 active 422，
主密钥未配置 503 UNAVAILABLE（token_key_missing），没有这个平台的适配器 503 UNAVAILABLE
（adapter_missing）。201 的 data 为 oauth_state_id、expires_at 与 redirect_path；redirect_path
在交给 run_admin 的命令里拼好，重放与第一次一字不差。响应里没有 state 原文。

跳转（GET authorize-redirect?oauth_state_id=）：要求登录；oauth_state_id 恰好一个且是后台 ID
形状，别的查询参数都不收，否则 422。调 authorize_redirect（结果的先后由它定，不改 state 行）：
ok 时 303 到平台授权页；其余不回 JSON（整页跳转），303 回 /admin/connections?oauth=<结果>：
expired 为 expired，not_found、used、token_key_missing、adapter_missing 为 failed。
这些 303 都带 Cache-Control: no-store 与 Referrer-Policy: no-referrer。
进程日志只记结果，不记跳转地址（里面有 state）。

断开（POST {channel_id}/disconnect）：检查顺序同发起授权，正文只有 reason（必填，规则同 §2.6），
⑨ 经 run_admin（platform_connections.disconnect）调 disconnect_connection。⑧ 只判格式、不存在、
别的租户与不是 platform 入口（inactive 的也可以断开，不判主密钥与适配器）。200 的 data 为
这个连接在列表里的表示，在命令里、断开之后在同一事务里读出拼好。

切换模式（POST {channel_id}/mode，设计 6.2 第 5 条）：检查顺序同发起授权，正文为 mode（manual 或
auto）与 reason（必填，规则同断开），多出来的键或 null 422；⑨ 经 run_admin
（platform_connections.mode）调 switch_mode。⑧ 判格式、不存在、别的租户与不是 platform 入口；
切到 auto 时入口还须 active，切到 manual 时 inactive 的也可以；不判主密钥与适配器。
200 的 data 为命令体在同一事务里读出的这个连接在列表里的表示；命令体的拒绝原样回。
"""

import logging
from collections.abc import Callable, Mapping, Sequence
from typing import Annotated, Any
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response
from pydantic import field_validator
from sqlalchemy import Connection
from sqlalchemy.exc import SQLAlchemyError

from app.api.admin_executor import (
    AdminWrite,
    admin_context,
    admin_not_found,
    assert_role,
    require_admin_write,
    run_admin,
)
from app.api.admin_session import AdminPrincipal, require_admin
from app.api.catalog import format_timestamp
from app.api.errors import NOT_FOUND, ApiError, invalid_request, ok
from app.api.requests import (
    UNAVAILABLE,
    ParsedBody,
    RequestBody,
    discard_connection,
    json_body,
    request_connection,
    unavailable,
)
from app.domain.catalog import ACTIVE, normalize_reason
from app.domain.channels import PLATFORM
from app.domain.platform_auth import auto_sync_allowed, normalize_capabilities
from app.domain.requests import STOCK_ADMIN
from app.models.platform_ops import AUTO, MODES
from app.platforms.base import PlatformAdapter
from app.services import admin_queries
from app.services.admin_queries import ChannelEntry, ConnectionRecord, is_admin_id
from app.services.idempotency import CommandResult, Execution
from app.services.platform_connections import (
    ADAPTER_MISSING,
    CHANNEL,
    EXPIRED,
    FAILED,
    REDIRECT_OK,
    TOKEN_KEY_MISSING,
    DisconnectBody,
    ModeBody,
    authorize_redirect,
    disconnect_connection,
    start_authorization,
    switch_mode,
)

CONNECTIONS_PATH = "/api/v1/admin/connections"
CONNECTION_PATH = CONNECTIONS_PATH + "/{channel_id}"
AUTHORIZE_PATH = CONNECTION_PATH + "/authorize"
DISCONNECT_PATH = CONNECTION_PATH + "/disconnect"
MODE_PATH = CONNECTION_PATH + "/mode"
AUTHORIZE_REDIRECT_PATH = CONNECTIONS_PATH + "/authorize-redirect"
# 后台的连接页；跳转不成时回到这里，带上 oauth=<结果>。
CONNECTIONS_PAGE = "/admin/connections"

CONNECTIONS_AUTHORIZE = "platform_connections.authorize"
CONNECTIONS_DISCONNECT = "platform_connections.disconnect"
CONNECTIONS_MODE = "platform_connections.mode"

CHANNEL_ID = "channel_id"
MODE = "mode"
OAUTH_STATE_ID = "oauth_state_id"
OAUTH = "oauth"
REASON = "reason"
REDIRECT_PARAMETERS = (OAUTH_STATE_ID,)

# 整页跳转的 303 都带这两个头：不缓存，跳到平台时不带 Referer。
REDIRECT_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}

_log = logging.getLogger("app.api")

router = APIRouter()

CurrentAdmin = Annotated[AdminPrincipal, Depends(require_admin)]
AdminWriteAccess = Annotated[AdminWrite, Depends(require_admin_write)]
AdminRole = Annotated[str, Depends(assert_role({STOCK_ADMIN}))]


# --- 请求体 ---


class AuthorizeRequest(RequestBody):
    """发起授权的正文：空对象，有键 422。"""


class DisconnectRequest(RequestBody):
    """断开的正文：reason 必填，去首尾空白后 1 到 500 个字符、不含控制字符。"""

    reason: str

    @field_validator(REASON)
    @classmethod
    def check_reason(cls, value: str) -> str:
        return normalize_reason(value)


class ModeRequest(RequestBody):
    """切换模式的正文：mode 为 manual 或 auto；reason 规则同断开。"""

    mode: str
    reason: str

    @field_validator(MODE)
    @classmethod
    def check_mode(cls, value: str) -> str:
        if value not in MODES:
            raise ValueError(f"invalid {MODE}")
        return value

    @field_validator(REASON)
    @classmethod
    def check_reason(cls, value: str) -> str:
        return normalize_reason(value)


authorize_body = json_body(AuthorizeRequest)
disconnect_body = json_body(DisconnectRequest)
mode_body = json_body(ModeRequest)


# --- 表示 ---


def _optional_timestamp(value) -> str | None:
    return None if value is None else format_timestamp(value)


def _capabilities(stored: Any) -> dict[str, str]:
    """normalize 后的五项；库里的值不合格时（服务只写合格的值或空对象）五项都按 unavailable。"""
    try:
        return normalize_capabilities(stored)
    except ValueError:
        return normalize_capabilities({})


def connection_representation(record: ConnectionRecord) -> dict[str, Any]:
    """连接的表示：不含令牌，只有 has_token。"""
    capabilities = _capabilities(record.capabilities)
    return {
        "channel_id": record.channel_id,
        "platform": record.platform,
        "platform_shop_id": record.platform_shop_id,
        "channel_status": record.channel_status,
        "mode": record.mode,
        "mode_changed_at": format_timestamp(record.mode_changed_at),
        "takeover_at": _optional_timestamp(record.takeover_at),
        "status": record.status,
        "app_profile": record.app_profile,
        "capabilities": capabilities,
        "auto_sync": auto_sync_allowed(record.mode, record.status, capabilities),
        "has_token": record.has_token,
        "access_expires_at": _optional_timestamp(record.access_expires_at),
        "refresh_expires_at": _optional_timestamp(record.refresh_expires_at),
        "last_refreshed_at": _optional_timestamp(record.last_refreshed_at),
        "last_synced_at": _optional_timestamp(record.last_synced_at),
        "pull_cursor": _optional_timestamp(record.pull_cursor),
        "inbox_backlog": record.inbox_backlog,
        "oldest_pending_received_at": _optional_timestamp(record.oldest_pending_received_at),
    }


def _redirect_path(oauth_state_id: str) -> str:
    return f"{AUTHORIZE_REDIRECT_PATH}?{urlencode({OAUTH_STATE_ID: oauth_state_id})}"


# --- 查库 ---


def _read[T](request: Request, query: Callable[[Connection], T]) -> T:
    """用本请求的连接读，读完回滚结束事务（之后写安全事件要求没有打开的事务）；出错 503。"""
    connection = request_connection(request)
    try:
        try:
            return query(connection)
        finally:
            connection.rollback()
    except SQLAlchemyError:
        _log.warning(
            "database error during an admin connection read (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        discard_connection(request)
        raise unavailable() from None


# --- 查询参数 ---


def _parameters(request: Request, known: Sequence[str]) -> dict[str, str]:
    """各参数最多出现一次，别的查询参数都不收；不回显未知参数的名字与参数值。"""
    items = request.query_params.multi_items()
    names = [name for name, _ in items]
    if any(name not in known for name in names):
        raise invalid_request("unknown query parameter")
    for name in known:
        if names.count(name) > 1:
            raise invalid_request("query parameter given more than once", {"parameter": name})
    return dict(items)


def _invalid_parameter(parameter: str) -> ApiError:
    return invalid_request(f"invalid {parameter} parameter", {"parameter": parameter})


# --- ⑧ 预检 ---


def _platform_channel(
    request: Request, principal: AdminPrincipal, channel_id: str, *, active_only: bool
) -> ChannelEntry:
    """⑧ 入口：形状不对 422；不存在 404 NOT_FOUND，属于别的租户另记 cross_tenant、对外相同；
    不是 platform 入口 422，active_only 时不是 active 也 422。
    """
    if not is_admin_id(channel_id):
        raise _invalid_parameter(CHANNEL_ID)
    entry = _read(
        request, lambda connection: admin_queries.read_channel_entry(connection, channel_id)
    )
    if entry is None:
        raise ApiError(404, NOT_FOUND, f"{CHANNEL} not found")
    if entry.tenant_id != principal.tenant_id:
        raise admin_not_found(
            request, principal, object_type=CHANNEL, object_id=channel_id, code=NOT_FOUND
        )
    if entry.kind != PLATFORM:
        raise invalid_request("channel is not a platform channel", {CHANNEL_ID: channel_id})
    if active_only and entry.status != ACTIVE:
        raise invalid_request("channel is not an active platform channel", {CHANNEL_ID: channel_id})
    return entry


def _not_configured(reason: str, message: str) -> ApiError:
    return ApiError(503, UNAVAILABLE, message, details={"reason": reason})


def _adapters(request: Request) -> Mapping[str, PlatformAdapter]:
    return request.app.state.platform_adapters


def _token_key(request: Request) -> bytes | None:
    return request.app.state.platform_secrets.token_key


# --- 列表 ---


@router.get(CONNECTIONS_PATH)
def list_connections(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """本租户全部 platform 入口的连接，按 channel_id 升序、不分页。"""
    _parameters(request, ())
    tenant_id = principal.tenant_id
    records = _read(
        request, lambda connection: admin_queries.read_connections(connection, tenant_id)
    )
    return ok(request, {"items": [connection_representation(record) for record in records]})


# --- 发起授权 ---


@router.post(AUTHORIZE_PATH)
def authorize(
    request: Request,
    channel_id: str,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[AuthorizeRequest], Depends(authorize_body)],
    role: AdminRole,
) -> Response:
    """发起授权 201；同一提交键同内容再交原样重放（带 Idempotency-Replayed）。"""
    principal = write.principal
    entry = _platform_channel(request, principal, channel_id, active_only=True)
    key = _token_key(request)
    if key is None:
        raise _not_configured(TOKEN_KEY_MISSING, "the platform token key is not configured")
    if entry.platform not in _adapters(request):
        raise _not_configured(ADAPTER_MISSING, "no adapter for the platform")
    session_id = principal.session_id

    def command(execution: Execution) -> CommandResult:
        result = start_authorization(
            execution, channel_id=channel_id, key=key, admin_session_id=session_id
        )
        data = result.data | {"redirect_path": _redirect_path(result.data[OAUTH_STATE_ID])}
        return CommandResult(data, result.status)

    context = admin_context(
        request,
        principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=None,
        pool_id=None,
    )
    return run_admin(request, context, CONNECTIONS_AUTHORIZE, command, body=body)


# --- 跳转到平台授权页 ---


def _see_other(location: str) -> Response:
    return Response(status_code=303, headers={"Location": location, **REDIRECT_HEADERS})


@router.get(AUTHORIZE_REDIRECT_PATH)
def redirect_to_platform(request: Request, principal: CurrentAdmin) -> Response:
    """ok 时 303 到平台授权页；其余 303 回连接页，带 oauth=expired 或 failed。"""
    values = _parameters(request, REDIRECT_PARAMETERS)
    oauth_state_id = values.get(OAUTH_STATE_ID)
    if oauth_state_id is None or not is_admin_id(oauth_state_id):
        raise _invalid_parameter(OAUTH_STATE_ID)
    adapters, key = _adapters(request), _token_key(request)
    tenant_id, session_id = principal.tenant_id, principal.session_id
    result = _read(
        request,
        lambda connection: authorize_redirect(
            connection,
            adapters,
            key,
            tenant_id=tenant_id,
            admin_session_id=session_id,
            oauth_state_id=oauth_state_id,
        ),
    )
    # 只记结果：跳转地址里有 state。
    _log.info("authorize redirect: %s (request_id=%s)", result.result, request.state.request_id)
    if result.result == REDIRECT_OK:
        return _see_other(result.url)
    outcome = EXPIRED if result.result == EXPIRED else FAILED
    return _see_other(f"{CONNECTIONS_PAGE}?{urlencode({OAUTH: outcome})}")


# --- 断开 ---


@router.post(DISCONNECT_PATH)
def disconnect(
    request: Request,
    channel_id: str,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[DisconnectRequest], Depends(disconnect_body)],
    role: AdminRole,
) -> Response:
    """断开 200；已断开 409 STATE_CONFLICT（命令体判出）；重放同发起授权。"""
    principal = write.principal
    _platform_channel(request, principal, channel_id, active_only=False)
    command_body = DisconnectBody(channel_id=channel_id, reason=body.model.reason)
    tenant_id = principal.tenant_id

    def command(execution: Execution) -> CommandResult:
        disconnect_connection(execution, command_body)
        # 同一事务里读断开之后的表示。
        [record] = admin_queries.read_connections(execution.connection, tenant_id, channel_id)
        return CommandResult(connection_representation(record), 200)

    context = admin_context(
        request,
        principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=None,
        pool_id=None,
    )
    return run_admin(request, context, CONNECTIONS_DISCONNECT, command, body=body)


# --- 切换模式 ---


@router.post(MODE_PATH)
def change_mode(
    request: Request,
    channel_id: str,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[ModeRequest], Depends(mode_body)],
    role: AdminRole,
) -> Response:
    """切换模式 200；命令体的拒绝（逾期、mode_unchanged 等）原样回；重放同发起授权。"""
    principal = write.principal
    mode = body.model.mode
    _platform_channel(request, principal, channel_id, active_only=mode == AUTO)
    command_body = ModeBody(channel_id=channel_id, mode=mode, reason=body.model.reason)

    def command(execution: Execution) -> CommandResult:
        return switch_mode(execution, command_body)

    context = admin_context(
        request,
        principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=None,
        pool_id=None,
    )
    return run_admin(request, context, CONNECTIONS_MODE, command, body=body)
