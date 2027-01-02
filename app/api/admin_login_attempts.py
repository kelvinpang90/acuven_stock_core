"""后台的登录记录列表（docs/ADMIN_AUTH.md 0.5 第 5.6 节，契约 §8.6 第 2 条，CORE-TASK-188）。

只在后台开关为真时由 create_app 挂上。只读：不写库、不记安全事件。

GET login-attempts?outcome=&after=&limit= 只要求已登录的管理员、不要求角色：
本租户的行加 tenant_id 为空的行（认不出账号的），按主键 id 倒序，游标为 id 的十进制文本、
分页照后台列表规则（app/services/admin_queries.py，同运营日志）；各参数最多出现一次，
别的查询参数 422。outcome 可省略，给了须是 OUTCOMES 之一，否则 422。

每项恰好六个键：id、occurred_at、outcome、username（认不出账号为 null）、source_no 与
same_source。来源照 5.3 取（login_source），规范化后算 source_key，只用来在查询里比较；
来源、它的摘要与行里的两个摘要都不进日志、异常消息与响应。
"""

import logging
from collections.abc import Callable, Sequence
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from sqlalchemy import Connection
from sqlalchemy.exc import SQLAlchemyError

from app.api.admin_session import AdminPrincipal, login_source, require_admin
from app.api.catalog import format_timestamp
from app.api.errors import ApiError, invalid_request, ok
from app.api.requests import discard_connection, request_connection, unavailable
from app.domain.catalog import AFTER, LIMIT, InvalidParameter, parse_cursor, parse_limit
from app.domain.login_throttle import normalize_source, source_key
from app.models.admin_auth import OUTCOMES
from app.services import admin_queries
from app.services.admin_queries import LoginAttemptRecord

LOGIN_ATTEMPTS_PATH = "/api/v1/admin/login-attempts"

OUTCOME = "outcome"
LIST_PARAMETERS = (OUTCOME, AFTER, LIMIT)

_log = logging.getLogger("app.api")

router = APIRouter()

CurrentAdmin = Annotated[AdminPrincipal, Depends(require_admin)]


# --- 查库 ---


def _read[T](request: Request, query: Callable[[Connection], T]) -> T:
    """用本请求的连接读，读完回滚结束事务；出错 503。日志只带请求 ID（引擎不带绑定参数）。"""
    connection = request_connection(request)
    try:
        try:
            return query(connection)
        finally:
            connection.rollback()
    except SQLAlchemyError:
        _log.warning(
            "database error during an admin login attempts read (request_id=%s)",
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


def _parse_paging(values: dict[str, str]) -> tuple[int | None, int]:
    try:
        return parse_cursor(values.get(AFTER)), parse_limit(values.get(LIMIT))
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None


# --- 读接口 ---


def _attempt_representation(attempt: LoginAttemptRecord) -> dict[str, Any]:
    return {
        "id": attempt.id,
        "occurred_at": format_timestamp(attempt.occurred_at),
        "outcome": attempt.outcome,
        "username": attempt.username,
        "source_no": attempt.source_no,
        "same_source": attempt.same_source,
    }


@router.get(LOGIN_ATTEMPTS_PATH)
def list_login_attempts(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """本租户与认不出账号的登录尝试，按 id 倒序（最新在前）分页；有第 limit+1 条时
    next_cursor 为这一页最后一条的 id 文本，否则为 null。
    """
    values = _parameters(request, LIST_PARAMETERS)
    outcome = values.get(OUTCOME)
    if outcome is not None and outcome not in OUTCOMES:
        raise _invalid_parameter(OUTCOME)
    after, limit = _parse_paging(values)
    request_source_key = source_key(normalize_source(login_source(request)))
    tenant_id = principal.tenant_id
    page = _read(
        request,
        lambda connection: admin_queries.read_login_attempts(
            connection, tenant_id, request_source_key, outcome, after, limit
        ),
    )
    items = [_attempt_representation(attempt) for attempt in page.items]
    return ok(request, {"items": items, "next_cursor": page.next_cursor})
