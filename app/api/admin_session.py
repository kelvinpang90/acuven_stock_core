"""后台管理员的登录、取当前会话与退出，及后台接口共用的依赖。

见 docs/ADMIN_AUTH.md 第 5 节。只在后台开关为真时由 create_app 挂上（契约 6.1）。
响应用 {"detail": …} 的形状（契约 §8.6 第 2 条），本模块给出的响应都带
Cache-Control: no-store；处理中数据库出错 503 database_unreachable，不含异常内容。

数据库连接：get_connection 返回本请求唯一的连接（request_connection），
请求结束由中间件归还；依赖与 GET、DELETE 查完库就在它上面回滚、结束读事务，
之后的后台接口照旧用同一个连接。登录接口在线程池里自己从 app.state.engine
取连接、用完归还。

查库与 scrypt 都不在事件循环线程上跑：依赖与 GET、DELETE 是普通 def
（FastAPI 放进线程池）；登录接口显式放进线程池，同时最多两个 authenticate。

验证码（4.7、5.5）：存放是模块级的 CAPTCHA_STORE，只在事件循环线程里读写；
登录在交给 authenticate 之前核对，取验证码的接口在线程池里画图（同时最多一个）。
编号、答案与图片不进日志与异常消息。
"""

import base64
import ipaddress
import json
import logging
import time
from dataclasses import dataclass
from datetime import datetime
from functools import partial
from typing import Annotated

import anyio
import anyio.to_thread
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy import Connection, Engine
from sqlalchemy.exc import SQLAlchemyError

from app.api.errors import ApiError
from app.api.requests import invalidate_connection, request_connection
from app.domain.login_captcha import CaptchaStore, new_code
from app.domain.login_throttle import normalize_source, source_key
from app.services.admin_auth import (
    CAPTCHA_OUTCOMES,
    INVALID_CREDENTIALS,
    LOCKED,
    SESSION_LIFETIME,
    SUCCESS,
    ActiveSession,
    LoginResult,
    authenticate,
    csrf_token_for,
    csrf_token_matches,
    resolve_session,
    revoke_session,
    utc_now,
)
from app.services.captcha_image import render

SESSION_PATH = "/api/v1/admin/session"
CAPTCHA_PATH = SESSION_PATH + "/captcha"
# 5.2：__Host- 前缀要求 Secure、Path=/、不带 Domain。
SESSION_COOKIE = "__Host-core_admin_session"
SESSION_MAX_AGE = int(SESSION_LIFETIME.total_seconds())
CSRF_HEADER = "X-CSRF-Token"
REAL_IP_HEADER = "x-real-ip"
UNKNOWN_SOURCE = "unknown"

MAX_LOGIN_BODY_BYTES = 4096
USERNAME_LENGTH = (1, 64)
PASSWORD_LENGTH = (1, 256)
CAPTCHA_ID_LENGTH = (1, 64)
CAPTCHA_ANSWER_LENGTH = (1, 16)
MAX_LOGINS_IN_PROGRESS = 10
# 同时最多两个 authenticate 在线程里运行（5.1 第 6 步）；
# 其余在事件循环里等，不占线程、连接与行锁。
LOGIN_LIMITER = anyio.CapacityLimiter(2)
# 进行中的登录（已过第 5 步、还没回答的）；只在事件循环线程里加减，不需要锁。
logins_in_progress = 0

MAX_CAPTCHAS_IN_PROGRESS = 10
# 同时最多一张验证码图片在线程里画（5.5 第 2 步）。
CAPTCHA_LIMITER = anyio.CapacityLimiter(1)
# 正在生成的验证码（与登录的计数分开）；只在事件循环线程里加减，不需要锁。
captchas_in_progress = 0
# 进程内存里的验证码；时间用 time.monotonic()。
CAPTCHA_STORE = CaptchaStore()
PNG_DATA_PREFIX = "data:image/png;base64,"

NO_STORE = {"Cache-Control": "no-store"}

# detail
CROSS_SITE_REQUEST = "cross_site_request"
UNSUPPORTED_MEDIA_TYPE = "unsupported_media_type"
INVALID_REQUEST = "invalid_request"
LOGIN_BUSY = "login_busy"
LOGIN_LOCKED = "login_locked"
INVALID_CREDENTIALS_CAPTCHA_REQUIRED = "invalid_credentials_captcha_required"
NOT_AUTHENTICATED = "not_authenticated"
CSRF_FAILED = "csrf_failed"
DATABASE_UNREACHABLE = "database_unreachable"

_log = logging.getLogger("app.api")

router = APIRouter()


@dataclass(frozen=True)
class AdminPrincipal:
    """已登录的管理员：操作主体是 credential_id，actor_ref 是 account_id（5.4）。"""

    account_id: str
    username: str
    session_id: int
    tenant_id: str
    credential_id: str


@dataclass(frozen=True)
class _Current:
    """解析出的有效会话与 cookie 里的令牌原文（CSRF 令牌由它重算）。"""

    session: ActiveSession
    token: str


def _detail(status: int, detail: str) -> JSONResponse:
    return JSONResponse({"detail": detail}, status, NO_STORE)


def _reject(status: int, detail: str) -> HTTPException:
    return HTTPException(status, detail, headers=NO_STORE)


def _format_expires_at(value: datetime) -> str:
    # 库里本就是整秒，原样格式化。
    return value.strftime("%Y-%m-%dT%H:%M:%SZ")


def _session_body(username: str, expires_at: datetime, token: str) -> dict[str, str]:
    return {
        "username": username,
        "expires_at": _format_expires_at(expires_at),
        "csrf_token": csrf_token_for(token),
    }


def _set_cookie(response: Response, token: str, max_age: int) -> None:
    response.set_cookie(
        SESSION_COOKIE,
        token,
        max_age=max_age,
        path="/",
        secure=True,
        httponly=True,
        samesite="Strict",
    )


# --- 依赖（5.4） ---


def get_connection(request: Request) -> Connection:
    """本请求唯一的连接；取不到时 503 database_unreachable（detail 形状）。"""
    try:
        return request_connection(request)
    except (ApiError, SQLAlchemyError):
        raise _reject(503, DATABASE_UNREACHABLE) from None


def _current_session(request: Request) -> _Current:
    """先看 cookie，再查库；查完就回滚、结束读事务。"""
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        raise _reject(401, NOT_AUTHENTICATED)
    connection = get_connection(request)
    try:
        session = resolve_session(connection, token=token, now=utc_now())
        connection.rollback()
    except SQLAlchemyError:
        _log.warning(
            "database error resolving an admin session (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        invalidate_connection(request)
        raise _reject(503, DATABASE_UNREACHABLE) from None
    if session is None:
        raise _reject(401, NOT_AUTHENTICATED)
    return _Current(session, token)


CurrentSession = Annotated[_Current, Depends(_current_session)]


def require_admin(current: CurrentSession) -> AdminPrincipal:
    """须为已登录管理员：会话无效 401 not_authenticated。"""
    session = current.session
    return AdminPrincipal(
        account_id=session.account_id,
        username=session.username,
        session_id=session.session_id,
        tenant_id=session.tenant_id,
        credential_id=session.credential_id,
    )


def require_admin_csrf(
    request: Request,
    current: CurrentSession,
    principal: Annotated[AdminPrincipal, Depends(require_admin)],
) -> AdminPrincipal:
    """先做 require_admin，再校验 X-CSRF-Token，不符 403 csrf_failed。

    之后改数据的后台接口都用它。
    """
    if not csrf_token_matches(current.token, request.headers.get(CSRF_HEADER)):
        raise _reject(403, CSRF_FAILED)
    return principal


# --- 登录（5.1） ---


def login_source(request: Request) -> str:
    """5.3：X-Real-IP 恰好一个且是合法地址时用它，否则用连接对端地址。

    再没有时用 unknown。不读 X-Forwarded-For。
    """
    values = request.headers.getlist(REAL_IP_HEADER)
    if len(values) == 1:
        try:
            ipaddress.ip_address(values[0])
        except ValueError:
            pass
        else:
            return values[0]
    client = request.client
    if client is not None and client.host:
        return client.host
    return UNKNOWN_SOURCE


def _media_type(value: str | None) -> str:
    return (value or "").split(";")[0].strip().lower()


async def _read_login_body(request: Request) -> bytes | None:
    """第 4 步：Content-Length 或实际读到的字节超过上限时返回 None。"""
    length = request.headers.get("content-length")
    if length is not None and length.isdigit() and int(length) > MAX_LOGIN_BODY_BYTES:
        return None
    # 逐块读，超过即停。
    chunks = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > MAX_LOGIN_BODY_BYTES:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


def _within(value: object, bounds: tuple[int, int]) -> bool:
    return isinstance(value, str) and bounds[0] <= len(value) <= bounds[1]


@dataclass(frozen=True)
class _LoginRequest:
    """合格的登录请求体；没带验证码时 captcha_id 与 captcha_answer 都为 None。"""

    username: str
    password: str
    captcha_id: str | None
    captcha_answer: str | None


def _parse_login(body: bytes) -> _LoginRequest | None:
    """第 5 步：不合格返回 None；多出来的字段忽略。

    captcha_id 与 captcha_answer 两个都没有就是没带验证码；只有一个、不是字符串或长度不对
    都不合格。
    """
    try:
        parsed = json.loads(body.decode("utf-8"))
    except (ValueError, RecursionError):
        return None
    if not isinstance(parsed, dict):
        return None
    username, password = parsed.get("username"), parsed.get("password")
    if not _within(username, USERNAME_LENGTH) or not _within(password, PASSWORD_LENGTH):
        return None
    if "captcha_id" not in parsed and "captcha_answer" not in parsed:
        return _LoginRequest(username, password, None, None)
    captcha_id, captcha_answer = parsed.get("captcha_id"), parsed.get("captcha_answer")
    if not _within(captcha_id, CAPTCHA_ID_LENGTH):
        return None
    if not _within(captcha_answer, CAPTCHA_ANSWER_LENGTH):
        return None
    return _LoginRequest(username, password, captcha_id, captcha_answer)


def _authenticate(
    engine: Engine, source: str, username: str, password: str, captcha: str
) -> LoginResult:
    with engine.connect() as connection:
        return authenticate(
            connection,
            source=source,
            username=username,
            password=password,
            captcha=captcha,
            now=utc_now(),
        )


def _revoke_previous(engine: Engine, token: str, new_session_id: int | None) -> None:
    """第 7 步：请求带来的旧会话仍有效、且不是刚建的新会话时撤销它。"""
    with engine.connect() as connection:
        previous = resolve_session(connection, token=token, now=utc_now())
        connection.rollback()
        if previous is not None and previous.session_id != new_session_id:
            revoke_session(connection, session_id=previous.session_id, now=utc_now())


async def _login(request: Request, submitted: _LoginRequest) -> Response:
    engine: Engine = request.app.state.engine
    source = login_source(request)
    # 在事件循环里核对：不论对错这张都用掉了（4.7）。
    captcha = CAPTCHA_STORE.take(submitted.captcha_id, submitted.captcha_answer, time.monotonic())
    login_call = partial(
        _authenticate, engine, source, submitted.username, submitted.password, captcha
    )
    try:
        result = await anyio.to_thread.run_sync(login_call, limiter=LOGIN_LIMITER)
    except SQLAlchemyError:
        _log.warning(
            "database error during admin login (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        return _detail(503, DATABASE_UNREACHABLE)
    if result.outcome == LOCKED:
        return _detail(429, LOGIN_LOCKED)
    if result.outcome in CAPTCHA_OUTCOMES.values():
        # detail 就是 outcome：captcha_required、captcha_invalid、captcha_expired。
        return _detail(403, result.outcome)
    if result.outcome == INVALID_CREDENTIALS and result.captcha_required:
        return _detail(401, INVALID_CREDENTIALS_CAPTCHA_REQUIRED)
    if result.outcome != SUCCESS:
        return _detail(401, INVALID_CREDENTIALS)

    previous = request.cookies.get(SESSION_COOKIE)
    if previous:
        try:
            await anyio.to_thread.run_sync(
                partial(_revoke_previous, engine, previous, result.session_id)
            )
        except SQLAlchemyError:
            # 不改变回答：新会话已建，照样设新 cookie；旧会话留到自然到期。
            _log.warning(
                "revoking the previous admin session failed (request_id=%s)",
                request.state.request_id,
                exc_info=True,
            )
    body = _session_body(result.username, result.expires_at, result.token)
    response = JSONResponse(body, 200, NO_STORE)
    _set_cookie(response, result.token, SESSION_MAX_AGE)
    return response


def _reject_cross_site_or_media_type(request: Request) -> Response | None:
    """5.1 第 2、3 步：跨站 403，媒体类型不是 application/json 415；都过了为 None。"""
    if request.headers.get("sec-fetch-site", "").strip().lower() == "cross-site":
        return _detail(403, CROSS_SITE_REQUEST)
    if _media_type(request.headers.get("content-type")) != "application/json":
        return _detail(415, UNSUPPORTED_MEDIA_TYPE)
    return None


@router.post(SESSION_PATH)
async def login(request: Request) -> Response:
    """按 5.1 第 2–7 步判定；前四步的拒绝都不写登录尝试。"""
    global logins_in_progress
    rejected = _reject_cross_site_or_media_type(request)
    if rejected is not None:
        return rejected
    body = await _read_login_body(request)
    # 不用框架默认的 422：它会把提交的值（含密码）放进响应。
    if body is None:
        return _detail(422, INVALID_REQUEST)
    submitted = _parse_login(body)
    if submitted is None:
        return _detail(422, INVALID_REQUEST)
    # 回答 login_busy 时还没核对验证码，带来的那张没有用掉。
    if logins_in_progress >= MAX_LOGINS_IN_PROGRESS:
        return _detail(503, LOGIN_BUSY)
    logins_in_progress += 1
    try:
        return await _login(request, submitted)
    finally:
        logins_in_progress -= 1


# --- 取验证码（5.5） ---


@router.post(CAPTCHA_PATH)
async def new_captcha(request: Request) -> Response:
    """出一张验证码：不解析请求体、不查数据库，也不说这个来源现在要不要验证码。"""
    global captchas_in_progress
    rejected = _reject_cross_site_or_media_type(request)
    if rejected is not None:
        return rejected
    if captchas_in_progress >= MAX_CAPTCHAS_IN_PROGRESS:
        return _detail(503, LOGIN_BUSY)
    captchas_in_progress += 1
    try:
        code = new_code()
        png = await anyio.to_thread.run_sync(render, code, limiter=CAPTCHA_LIMITER)
        # 画完回到事件循环里再放进存放。
        key = source_key(normalize_source(login_source(request)))
        captcha_id = CAPTCHA_STORE.add(key, code, time.monotonic())
    finally:
        captchas_in_progress -= 1
    image = PNG_DATA_PREFIX + base64.b64encode(png).decode("ascii")
    return JSONResponse({"captcha_id": captcha_id, "image": image}, 200, NO_STORE)


# --- 当前会话与退出 ---


@router.get(SESSION_PATH)
def current_session(current: CurrentSession) -> Response:
    session = current.session
    body = _session_body(session.username, session.expires_at, current.token)
    return JSONResponse(body, 200, NO_STORE)


@router.delete(SESSION_PATH, status_code=204)
def logout(
    request: Request, principal: Annotated[AdminPrincipal, Depends(require_admin_csrf)]
) -> Response:
    """撤销会话，以同名同属性、Max-Age=0 清除 cookie。"""
    connection = get_connection(request)
    try:
        revoke_session(connection, session_id=principal.session_id, now=utc_now())
    except SQLAlchemyError:
        _log.warning(
            "database error revoking an admin session (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        invalidate_connection(request)
        raise _reject(503, DATABASE_UNREACHABLE) from None
    response = Response(status_code=204, headers=NO_STORE)
    _set_cookie(response, "", 0)
    return response
