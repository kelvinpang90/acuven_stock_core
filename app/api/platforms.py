"""公网的平台接口：授权回调与 webhook（契约 0.22 §8.6 第 3、5 条，docs/PLATFORM_CHANNELS.md
第 2 节工作包 P4a 的回调部分、第 3 节工作包 P4c 的接口部分）。

只在后台开关为真时由 create_app 挂上。不要求登录：会话 cookie 是 SameSite=Strict，不随平台的
跳转带来；发起授权的会话由 app/services/platform_connections.py 按 state 行上的会话 ID 查。
适配器取 app.state.platform_adapters，主密钥取 app.state.platform_secrets，都在请求时读。

回调（GET /api/v1/platforms/{platform}/oauth/callback）：platform 只收 shopee、tiktok_shop，
其余 404。查询参数：
- state 恰好一个、1 到 512 个字符，否则直接 failed、不进服务（这时没有可作废的行）；
- code 恰好一个、1 到 512 个字符时传给服务，缺、多于一个或超长时传 None
  （服务得 failed、作废 state）；
- 其余作为 extra：按查询串里的先后取前 10 个不同的参数名，同名的只取第一个值；名或第一个值
  超过 512 个字符的，这个参数名整个丢掉、不计入 10 个。
调 complete_authorization，一律 303 到 /admin/connections?oauth=<authorized、failed 或 expired>，
带 Cache-Control: no-store 与 Referrer-Policy: no-referrer；响应里没有 code、state 与 extra。
数据库不可用 503、不跳转（state 可能已作废，管理员重新发起授权即可）。
进程日志只记平台与结果，不记查询串。

webhook（POST /api/v1/platforms/{platform}/webhook）：platform 同样只收 shopee、tiktok_shop，
其余 404；不查 CSRF。请求体超过 128 KiB 由 RequestMiddleware 回 413（同后台的上限）。
原始字节与请求头原样交给 handle_webhook，不先按 JSON 解析（验签用原文）。
not_found 404、rejected 401，ignored、acknowledged、accepted 都回 200 {"status": "ok"}
（平台要求的应答形状随真实适配器的任务再定）；数据库错误 503。响应不回显请求的内容，
进程日志只记平台与结果，不记请求头与正文。
"""

import logging
from urllib.parse import urlencode

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy.exc import SQLAlchemyError
from starlette.concurrency import run_in_threadpool

from app.api.admin_connections import CONNECTIONS_PAGE, OAUTH, REDIRECT_HEADERS
from app.api.auth import UNAUTHORIZED
from app.api.errors import NOT_FOUND, ApiError
from app.api.requests import unavailable
from app.domain.channels import PLATFORMS
from app.services import platform_intake
from app.services.platform_connections import FAILED, complete_authorization

CALLBACK_PATH = "/api/v1/platforms/{platform}/oauth/callback"
WEBHOOK_PATH = "/api/v1/platforms/{platform}/webhook"

CODE = "code"
STATE = "state"
MAX_PARAMETER_LENGTH = 512
MAX_EXTRA_PARAMETERS = 10

_log = logging.getLogger("app.api")

router = APIRouter()


def _single(items: list[tuple[str, str]], name: str) -> str | None:
    """恰好一个、1 到 512 个字符时为它的值，否则 None。"""
    values = [value for key, value in items if key == name]
    if len(values) != 1 or not 1 <= len(values[0]) <= MAX_PARAMETER_LENGTH:
        return None
    return values[0]


def _extra(items: list[tuple[str, str]]) -> dict[str, str]:
    """code、state 之外按先后的前 10 个参数名，各取第一个值；名或值超长的整个丢掉、不计数。"""
    extra: dict[str, str] = {}
    seen: set[str] = set()
    for name, value in items:
        if name in (CODE, STATE) or name in seen:
            continue
        seen.add(name)
        if len(name) > MAX_PARAMETER_LENGTH or len(value) > MAX_PARAMETER_LENGTH:
            continue
        extra[name] = value
        if len(extra) == MAX_EXTRA_PARAMETERS:
            break
    return extra


def _back(outcome: str) -> Response:
    location = f"{CONNECTIONS_PAGE}?{urlencode({OAUTH: outcome})}"
    return Response(status_code=303, headers={"Location": location, **REDIRECT_HEADERS})


@router.get(CALLBACK_PATH)
def oauth_callback(request: Request, platform: str) -> Response:
    """303 回连接页，带 oauth=authorized、failed 或 expired；数据库不可用 503。"""
    if platform not in PLATFORMS:
        raise ApiError(404, NOT_FOUND, "no such route")
    request_id = request.state.request_id
    items = request.query_params.multi_items()
    state = _single(items, STATE)
    if state is None:
        _log.info("oauth callback %s: %s (request_id=%s)", platform, FAILED, request_id)
        return _back(FAILED)
    try:
        outcome = complete_authorization(
            request.app.state.engine,
            request.app.state.platform_adapters,
            request.app.state.platform_secrets,
            platform=platform,
            code=_single(items, CODE),
            state=state,
            extra=_extra(items),
            request_id=request_id,
        )
    except SQLAlchemyError as exc:
        # 只记类名：不带语句参数。
        _log.warning(
            "oauth callback %s: database error %s (request_id=%s)",
            platform,
            type(exc).__name__,
            request_id,
        )
        raise unavailable() from None
    _log.info("oauth callback %s: %s (request_id=%s)", platform, outcome, request_id)
    return _back(outcome)


@router.post(WEBHOOK_PATH)
async def webhook(request: Request, platform: str) -> Response:
    """200 {"status": "ok"}；没有适配器 404，验签不过 401，数据库不可用 503。"""
    if platform not in PLATFORMS:
        raise ApiError(404, NOT_FOUND, "no such route")
    request_id = request.state.request_id
    # RequestMiddleware 已整个读进内存（超过上限时已回 413）。
    body = await request.body()
    try:
        outcome = await run_in_threadpool(
            platform_intake.handle_webhook,
            request.app.state.engine,
            request.app.state.platform_adapters,
            platform,
            request.headers,
            body,
        )
    except SQLAlchemyError as exc:
        # 只记类名：不带语句参数。
        _log.warning(
            "webhook %s: database error %s (request_id=%s)",
            platform,
            type(exc).__name__,
            request_id,
        )
        raise unavailable() from None
    _log.info("webhook %s: %s (request_id=%s)", platform, outcome, request_id)
    if outcome == platform_intake.NOT_FOUND:
        raise ApiError(404, NOT_FOUND, "no such route")
    if outcome == platform_intake.REJECTED:
        raise ApiError(401, UNAUTHORIZED, "invalid signature")
    return JSONResponse({"status": "ok"})
