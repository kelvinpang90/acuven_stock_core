"""后台的平台运营操作：记人工核对与人工核对列表（契约 §8.6 第 2 条的运营操作、§3.2 的
manual_checks 与人工核对逾期规则，Q-99，0.22）。

只在后台开关为真时由 create_app 挂上；检查顺序与执行器见 app/api/admin_executor.py。

记人工核对（POST）：③–⑤ require_admin_write，⑥ 请求体，⑦ 角色（stock_operator 与
stock_admin，断言 stock_admin），⑧ 预检，⑨ 经 run_admin 调 app/services/manual_checks.py 的
record_manual_check（operation 为 manual_checks.create，上下文的入口与池为空）。
⑧ 用本请求的连接普通读（读完结束事务），不合格的都在这里拒绝、什么也不写、没有幂等记录：
入口不存在 404 NOT_FOUND，属于别的租户经 admin_not_found 记 cross_tenant、对外相同；
不是 platform 入口或不是 active 422；checked_from 不早于 checked_until 422；
两个时间早于 2000-01-01T00:00:00Z 422（同 §5.9 的下限）；checked_until 晚于数据库当前时间
422（§3.2；数据库时间只往前走，命令体不再判）。

请求模型同 /v1 的请求模型：多出来的键或值为 null 都 422。channel_id 按后台 ID 形状校验；
两个时间是带时区的 RFC 3339（同 occurred_at 的格式），转成 UTC 微秒；
found_discrepancy 为布尔；note 可省略，给了就去首尾空白后 1 到 500 个字符、不含控制字符。

列表（GET）只要求已登录的管理员、不要求角色。channel_id 必填，入口的判定同上，
但 inactive 的 platform 入口也可以列；按 checked_until 倒序、再按 manual_check_id 倒序，
分页照后台列表规则（app/services/admin_queries.py），游标为 checked_until 的 RFC 3339
微秒 Z 文本加竖线再加 manual_check_id：两段都要合格，时间同样不早于 2000-01-01T00:00:00Z，
否则 422。响应另带 overdue（这个入口的人工核对是否逾期）。
"""

import logging
from collections.abc import Callable, Sequence
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response
from pydantic import ValidationInfo, field_validator
from sqlalchemy import Connection, text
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
from app.api.errors import NOT_FOUND, ApiError, invalid_request, ok
from app.api.requests import (
    ParsedBody,
    RequestBody,
    discard_connection,
    json_body,
    request_connection,
    unavailable,
)
from app.domain.catalog import ACTIVE, AFTER, LIMIT, InvalidField, InvalidParameter, parse_limit
from app.domain.channels import PLATFORM
from app.domain.reconciliation import WINDOW_MIN
from app.domain.requests import STOCK_ADMIN, STOCK_OPERATOR
from app.domain.stock import normalize_note, parse_occurred_at
from app.services import admin_queries
from app.services.admin_queries import (
    MANUAL_CHECK_CURSOR_SEPARATOR,
    ChannelEntry,
    is_admin_id,
)
from app.services.manual_checks import (
    CHANNEL,
    MANUAL_CHECKS_CREATE,
    ManualCheckBody,
    manual_check_representation,
    record_manual_check,
)

MANUAL_CHECKS_PATH = "/api/v1/admin/manual-checks"

CHANNEL_ID = "channel_id"
CHECKED_FROM = "checked_from"
CHECKED_UNTIL = "checked_until"
NOTE = "note"
LIST_PARAMETERS = (CHANNEL_ID, AFTER, LIMIT)

_log = logging.getLogger("app.api")

router = APIRouter()

CurrentAdmin = Annotated[AdminPrincipal, Depends(require_admin)]
AdminWriteAccess = Annotated[AdminWrite, Depends(require_admin_write)]
StockRole = Annotated[str, Depends(assert_role({STOCK_OPERATOR, STOCK_ADMIN}))]


# --- 请求体 ---


class ManualCheckCreation(RequestBody):
    """记一次人工核对；note 可省略，不能为 null。"""

    channel_id: str
    checked_from: str
    checked_until: str
    found_discrepancy: bool
    note: str | None = None

    @field_validator(CHANNEL_ID)
    @classmethod
    def check_channel_id(cls, value: str) -> str:
        if not is_admin_id(value):
            raise InvalidField(CHANNEL_ID)
        return value

    @field_validator(CHECKED_FROM, CHECKED_UNTIL)
    @classmethod
    def check_time(cls, value: str, info: ValidationInfo) -> str:
        try:
            parse_occurred_at(value)
        except InvalidField:
            raise InvalidField(info.field_name) from None
        return value

    @field_validator(NOTE, mode="before")
    @classmethod
    def reject_null_note(cls, value: Any) -> Any:
        # 省略时取默认值、不经校验；只有显式的 null 走到这里。
        if value is None:
            raise InvalidField(NOTE)
        return value

    @field_validator(NOTE)
    @classmethod
    def check_note(cls, value: str | None) -> str | None:
        return normalize_note(value)


creation_body = json_body(ManualCheckCreation)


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
            "database error during an admin platform ops read (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        discard_connection(request)
        raise unavailable() from None


def _database_now(connection: Connection) -> datetime:
    return connection.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()


def _platform_channel(
    request: Request,
    principal: AdminPrincipal,
    channel_id: str,
    entry: ChannelEntry | None,
    *,
    active_only: bool,
) -> None:
    """⑧ 入口：不存在 404 NOT_FOUND，属于别的租户另记 cross_tenant、对外相同；
    不是 platform 入口 422，active_only 时不是 active 也 422。
    """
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


def _invalid_time(field: str, message: str) -> ApiError:
    return invalid_request(message, {"field": field})


# --- 记人工核对 ---


def _prechecked(
    request: Request, principal: AdminPrincipal, model: ManualCheckCreation
) -> ManualCheckBody:
    """⑧ 预检：入口与两个时间；合格时返回交给命令体的正文（时间为 UTC 微秒）。"""
    channel_id = model.channel_id
    entry, now = _read(
        request,
        lambda connection: (
            admin_queries.read_channel_entry(connection, channel_id),
            _database_now(connection),
        ),
    )
    _platform_channel(request, principal, channel_id, entry, active_only=True)
    checked_from = parse_occurred_at(model.checked_from)
    checked_until = parse_occurred_at(model.checked_until)
    if checked_from >= checked_until:
        raise _invalid_time(CHECKED_FROM, "checked_from must be earlier than checked_until")
    for field, value in ((CHECKED_FROM, checked_from), (CHECKED_UNTIL, checked_until)):
        if value < WINDOW_MIN:
            raise _invalid_time(field, f"{field} is earlier than 2000-01-01T00:00:00Z")
    if checked_until > now:
        raise _invalid_time(CHECKED_UNTIL, "checked_until is later than the current time")
    return ManualCheckBody(
        channel_id=channel_id,
        checked_from=checked_from,
        checked_until=checked_until,
        found_discrepancy=model.found_discrepancy,
        note=model.note,
    )


@router.post(MANUAL_CHECKS_PATH)
def create_manual_check(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[ManualCheckCreation], Depends(creation_body)],
    role: StockRole,
) -> Response:
    """记下 201；同一提交键同内容再交原样重放（带 Idempotency-Replayed）。"""
    principal = write.principal
    command_body = _prechecked(request, principal, body.model)
    context = admin_context(
        request,
        principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=None,
        pool_id=None,
    )
    return run_admin(
        request,
        context,
        MANUAL_CHECKS_CREATE,
        lambda execution: record_manual_check(execution, command_body),
        body=body,
    )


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


def _parse_cursor(value: str | None) -> tuple[datetime, str] | None:
    """after：checked_until 的 RFC 3339 文本加竖线再加 manual_check_id；不带为 None。"""
    if value is None:
        return None
    parts = value.split(MANUAL_CHECK_CURSOR_SEPARATOR)
    if len(parts) != 2:
        raise _invalid_parameter(AFTER)
    timestamp, manual_check_id = parts
    try:
        checked_until = parse_occurred_at(timestamp)
    except InvalidField:
        raise _invalid_parameter(AFTER) from None
    if checked_until < WINDOW_MIN or not is_admin_id(manual_check_id):
        raise _invalid_parameter(AFTER)
    return checked_until, manual_check_id


# --- 读接口 ---


@router.get(MANUAL_CHECKS_PATH)
def list_manual_checks(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """这个入口的人工核对，按 checked_until、manual_check_id 倒序分页；有第 limit+1 条时
    next_cursor 为这一页最后一条的游标文本，否则为 null。overdue 为人工核对是否逾期。
    """
    values = _parameters(request, LIST_PARAMETERS)
    channel_id = values.get(CHANNEL_ID)
    if channel_id is None or not is_admin_id(channel_id):
        raise _invalid_parameter(CHANNEL_ID)
    after = _parse_cursor(values.get(AFTER))
    try:
        limit = parse_limit(values.get(LIMIT))
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None
    entry = _read(
        request, lambda connection: admin_queries.read_channel_entry(connection, channel_id)
    )
    _platform_channel(request, principal, channel_id, entry, active_only=False)
    tenant_id = principal.tenant_id
    checks = _read(
        request,
        lambda connection: admin_queries.read_manual_checks(
            connection, tenant_id, channel_id, after, limit
        ),
    )
    items = [manual_check_representation(check) for check in checks.page.items]
    data = {"items": items, "next_cursor": checks.page.next_cursor, "overdue": checks.overdue}
    return ok(request, data)
