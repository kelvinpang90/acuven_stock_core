"""后台的平台订单：人工登记一个平台事件，待处理重试、映射补上后继续处理与关闭待处理单，
平台订单列表与详情（契约 §8.6 第 2 条人工登记、待处理与审计页，§5.10“后台的人工操作”，0.22）。

只在后台开关为真时由 create_app 挂上；检查顺序见 app/api/admin_executor.py。

人工登记的写接口：③–⑤ require_admin_write，⑥ 请求体，⑦ 角色（stock_operator 与
stock_admin，断言 stock_admin），⑧ 本租户的入口：不存在 404 NOT_FOUND，属于别的租户经
admin_not_found 记 cross_tenant、对外相同，是本租户的但不是 active 的 platform 入口 422；
⑨ 换成平台事件执行器的 process_manual_event（app/services/platform_events.py）：
不经后台执行器、不写幂等记录，提交键作 manual_key（作用域为租户与管理员的主体）。
请求摘要用 /v1 的 request_digest，路径参数为 {"operation": "register"}、正文为请求正文：
manual_key 的作用域不含操作名，操作名放进摘要，同一个键用于别的操作时是冲突而不是重放。
被拒（ManualRejected）按它的状态码、错误码与 details 回 /v1 的错误形状；
IDEMPOTENCY_CONFLICT 时照执行器的写法记一条 idempotency_conflict；其余异常 500。

待处理单的操作（POST {platform_order_row_id}/retry、/resume、/close）：没有请求体（⑥ no_body，
同 /v1），检查顺序与响应同人工登记；⑧ 平台订单行 ID 形状不对 422，不存在 404
PLATFORM_ORDER_NOT_FOUND，属于别的租户经 admin_not_found 记 cross_tenant、对外相同；
⑨ 换成 process_held_operation（对应的 operation）。请求摘要的路径参数为
{"platform_order_row_id", "operation"}、正文为 null：同一个键用于别的订单或别的操作是冲突。

改正事件（POST {platform_order_row_id}/corrections，§5.10“改正事件”，0.26）：检查顺序与
响应同待处理单的操作，但有请求体；⑨ 换成 process_correction。请求摘要的路径参数为
{"platform_order_row_id", "operation": "correct"}、正文为请求正文。corrects_event_row_id
按 is_admin_id 判形状，payload 只要求是 JSON 对象（内容由服务按被改正事件的动作判）。
平台订单的表示里每个事件带 corrects_event_row_id（不是改正事件为 null）。

清除待处理标记与记已知差异（POST {platform_order_row_id}/clear-attention 与
/known-discrepancies，CORE-TASK-153）：不是平台事件，走后台执行器（§8.6 第 2 条）。
③–⑤ 同上，⑥ 请求体（clear-attention 只有 reason；known-discrepancies 为 platform_line_id，
规则同 platform_order_id，与 note；reason 与 note 照 §2.6 的 reason 惯例），⑦ 角色同上，
⑧ 平台订单的判法同待处理单的操作（普通读预检），⑨ 经 run_admin（platform_orders.clear_attention
与 platform_orders.mark_known_discrepancy，上下文的入口与池为空，read_committed 为真）调
app/services/platform_order_ops.py 的命令体；写幂等记录，不写收件箱。200 与平台订单的表示。
平台订单的表示由那个模块拼出（命令体在执行器的事务里要用它）。

请求模型同 /v1 的请求模型：多出来的键或值为 null 都 422。platform_order_id 为 1 到 128 个
字符、不含控制字符；payload 用 parse_payload(action, payload, manual_no_id=no_platform_id)
校验。

读接口只要求已登录的管理员、不要求角色，只读管理员租户的平台订单。
列表的过滤都可选：channel_id 按 ID 形状校验，stage 取四个阶段之一，attention 取 any
（attention 非空）或一个原因值（只判形状，不列封闭集合，不认识的值得空列表）；
按 platform_order_row_id 倒序，分页照后台列表规则（app/services/admin_queries.py）。
详情属于别的租户时经 admin_not_found 记 cross_tenant，对外与不存在相同。
"""

import logging
import re
import unicodedata
from collections.abc import Callable, Sequence
from typing import Annotated, Any, Self

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response
from pydantic import field_validator, model_validator
from sqlalchemy import Connection
from sqlalchemy.exc import SQLAlchemyError

from app.api.admin_executor import (
    AdminWrite,
    admin_context,
    admin_not_found,
    assert_role,
    record_admin_event,
    require_admin_write,
    run_admin,
)
from app.api.admin_session import AdminPrincipal, require_admin
from app.api.errors import INVALID_REQUEST, NOT_FOUND, ApiError, internal_error, invalid_request, ok
from app.api.requests import (
    UNAVAILABLE,
    ParsedBody,
    RequestBody,
    discard_connection,
    json_body,
    no_body,
    request_connection,
    unavailable,
)
from app.domain.catalog import (
    ACTIVE,
    AFTER,
    LIMIT,
    InvalidParameter,
    normalize_reason,
    parse_limit,
)
from app.domain.channels import PLATFORM
from app.domain.idempotency import IDEMPOTENCY_CONFLICT, request_digest
from app.domain.platform_events import (
    CANCELLED,
    COMMITTED,
    HELD,
    ID_MAX_LENGTH,
    UNPAID,
    parse_payload,
)
from app.domain.requests import STOCK_ADMIN, STOCK_OPERATOR
from app.domain.stock import normalize_note
from app.services import admin_queries
from app.services.admin_queries import PlatformOrderDetail, is_admin_id
from app.services.idempotency import IDEMPOTENCY_CONFLICT_EVENT, REPLAYED, CommandResult, Execution
from app.services.platform_events import (
    CLOSE,
    MANUAL_ACTIONS,
    PLATFORM_ORDER_NOT_FOUND,
    POSSIBLE_DUPLICATE,
    RESUME,
    RETRY,
    STATE_CONFLICT,
    ManualRejected,
    ManualResult,
    process_correction,
    process_held_operation,
    process_manual_event,
)
from app.services.platform_order_ops import (
    CLEAR_ATTENTION,
    MARK_KNOWN_DISCREPANCY,
    ClearAttentionBody,
    KnownDiscrepancyBody,
    clear_attention,
    mark_known_discrepancy,
    order_representation,
    order_summary,
)

PLATFORM_ORDERS_PATH = "/api/v1/admin/platform-orders"
PLATFORM_ORDER_PATH = PLATFORM_ORDERS_PATH + "/{platform_order_row_id}"
EVENTS_PATH = PLATFORM_ORDERS_PATH + "/events"

# 请求摘要的路径参数：操作名进摘要（manual_key 的作用域不含它）。
OPERATION = "operation"
REGISTER = "register"
CORRECT = "correct"

CHANNEL = "channel"
PLATFORM_ORDER = "platform_order"
CHANNEL_ID = "channel_id"
PLATFORM_ORDER_ID = "platform_order_id"
PLATFORM_ORDER_ROW_ID = "platform_order_row_id"
CORRECTS_EVENT_ROW_ID = "corrects_event_row_id"
PLATFORM_LINE_ID = "platform_line_id"
REASON = "reason"
NOTE = "note"
ACTION = "action"
STAGE = "stage"
ATTENTION = "attention"
LIST_PARAMETERS = (CHANNEL_ID, STAGE, ATTENTION, AFTER, LIMIT)
STAGES = frozenset({UNPAID, HELD, COMMITTED, CANCELLED})
# 待处理原因的形状：1 到 32 个小写字母或下划线。
_ATTENTION = re.compile(r"[a-z_]{1,32}")

# 人工登记被拒时的 message；没列出的错误码用通用的一句。
_MESSAGES = {
    UNAVAILABLE: "service unavailable",
    IDEMPOTENCY_CONFLICT: "idempotency key was used with different content",
    PLATFORM_ORDER_NOT_FOUND: f"{PLATFORM_ORDER} not found",
    STATE_CONFLICT: "the platform order does not allow this event",
    POSSIBLE_DUPLICATE: "the event may duplicate a registered event",
    INVALID_REQUEST: "invalid request",
}

_log = logging.getLogger("app.api")

router = APIRouter()

CurrentAdmin = Annotated[AdminPrincipal, Depends(require_admin)]
AdminWriteAccess = Annotated[AdminWrite, Depends(require_admin_write)]
StockRole = Annotated[str, Depends(assert_role({STOCK_OPERATOR, STOCK_ADMIN}))]
# 待处理单的操作没有请求体：⑥ 空请求体跳过、非空 422（同 /v1）。
NoBody = Annotated[None, Depends(no_body)]


# --- 请求体 ---


def _is_platform_key(value: str) -> bool:
    """平台给的 ID（platform_order_id、platform_line_id）：1 到 128 个字符、不含控制字符。"""
    return 1 <= len(value) <= ID_MAX_LENGTH and not any(
        unicodedata.category(char) == "Cc" for char in value
    )


class ManualEventRegistration(RequestBody):
    """人工登记一个平台事件；两个勾选项可省略，默认假。"""

    channel_id: str
    platform_order_id: str
    action: str
    payload: dict[str, Any]
    no_platform_id: bool = False
    confirm_possible_duplicate: bool = False

    @field_validator(PLATFORM_ORDER_ID)
    @classmethod
    def check_platform_order_id(cls, value: str) -> str:
        if not _is_platform_key(value):
            raise ValueError(f"invalid {PLATFORM_ORDER_ID}")
        return value

    @field_validator(ACTION)
    @classmethod
    def check_action(cls, value: str) -> str:
        if value not in MANUAL_ACTIONS:
            raise ValueError(f"invalid {ACTION}")
        return value

    @model_validator(mode="after")
    def check_payload(self) -> Self:
        # 不合格抛 ValueError，同字段校验一样 422。
        parse_payload(self.action, self.payload, manual_no_id=self.no_platform_id)
        return self


registration_body = json_body(ManualEventRegistration)


class CorrectionSubmission(RequestBody):
    """改正一个事件；两个勾选项可省略，默认假。payload 的内容由服务按被改正事件的动作判。"""

    corrects_event_row_id: str
    payload: dict[str, Any]
    no_platform_id: bool = False
    confirm_possible_duplicate: bool = False

    @field_validator(CORRECTS_EVENT_ROW_ID)
    @classmethod
    def check_corrects_event_row_id(cls, value: str) -> str:
        if not is_admin_id(value):
            raise ValueError(f"invalid {CORRECTS_EVENT_ROW_ID}")
        return value


correction_body = json_body(CorrectionSubmission)


class ClearAttentionRequest(RequestBody):
    """清除待处理标记：只有 reason。"""

    reason: str

    @field_validator(REASON)
    @classmethod
    def check_reason(cls, value: str) -> str:
        return normalize_reason(value)


class KnownDiscrepancyRequest(RequestBody):
    """记已知差异：订单行与说明。"""

    platform_line_id: str
    note: str

    @field_validator(PLATFORM_LINE_ID)
    @classmethod
    def check_platform_line_id(cls, value: str) -> str:
        if not _is_platform_key(value):
            raise ValueError(f"invalid {PLATFORM_LINE_ID}")
        return value

    @field_validator(NOTE)
    @classmethod
    def check_note(cls, value: str) -> str:
        return normalize_note(value)


clear_attention_body = json_body(ClearAttentionRequest)
known_discrepancy_body = json_body(KnownDiscrepancyRequest)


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
            "database error during an admin platform order read (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        discard_connection(request)
        raise unavailable() from None


def _not_found(object_type: str, code: str) -> ApiError:
    """与 admin_not_found 对外相同的 404。"""
    return ApiError(404, code, f"{object_type} not found")


def _platform_channel(request: Request, principal: AdminPrincipal, channel_id: str) -> None:
    """⑧：入口须是本租户 active 的 platform 入口。"""
    entry = _read(
        request, lambda connection: admin_queries.read_channel_entry(connection, channel_id)
    )
    if entry is None:
        raise _not_found(CHANNEL, NOT_FOUND)
    if entry.tenant_id != principal.tenant_id:
        raise admin_not_found(
            request, principal, object_type=CHANNEL, object_id=channel_id, code=NOT_FOUND
        )
    if entry.kind != PLATFORM or entry.status != ACTIVE:
        raise invalid_request("channel is not an active platform channel", {CHANNEL_ID: channel_id})


def _platform_order(
    request: Request, principal: AdminPrincipal, platform_order_row_id: str
) -> PlatformOrderDetail:
    """本租户的平台订单：ID 形状不对 422；不存在 404 PLATFORM_ORDER_NOT_FOUND，
    属于别的租户另记 cross_tenant，对外相同（§8.3）。
    """
    _require_id(platform_order_row_id, PLATFORM_ORDER_ROW_ID)
    tenant_id = principal.tenant_id
    detail, owner = _read(
        request,
        lambda connection: admin_queries.read_platform_order(
            connection, tenant_id, platform_order_row_id
        ),
    )
    if detail is not None:
        return detail
    if owner is not None:
        raise admin_not_found(
            request,
            principal,
            object_type=PLATFORM_ORDER,
            object_id=platform_order_row_id,
            code=PLATFORM_ORDER_NOT_FOUND,
        )
    raise _not_found(PLATFORM_ORDER, PLATFORM_ORDER_NOT_FOUND)


# --- 人工登记 ---


def _rejection(rejected: ManualRejected) -> ApiError:
    message = _MESSAGES.get(rejected.code, "the event was rejected")
    return ApiError(
        rejected.status,
        rejected.code,
        message,
        retryable=rejected.status == 503,
        details=rejected.details,
    )


def _registered_order(request: Request, tenant_id: str, row_id: str) -> dict[str, Any] | None:
    """登记或操作已提交之后读平台订单的表示；这时出错不能回 503（不是确定未生效），回 500。"""
    connection = request_connection(request)
    try:
        try:
            detail, _owner = admin_queries.read_platform_order(connection, tenant_id, row_id)
        finally:
            connection.rollback()
    except SQLAlchemyError:
        _log.warning(
            "database error reading a registered platform order (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        discard_connection(request)
        raise internal_error() from None
    return None if detail is None else order_representation(detail)


def _manual_response(request: Request, tenant_id: str, result: ManualResult) -> Response:
    """200：event_row_id、result、result_code 与平台订单的表示；重放带 Idempotency-Replayed。"""
    platform_order = None
    if result.platform_order_row_id is not None:
        platform_order = _registered_order(request, tenant_id, result.platform_order_row_id)
    data = {
        "event_row_id": result.event_row_id,
        "result": result.result,
        "result_code": result.result_code,
        "platform_order": platform_order,
    }
    headers = {REPLAYED: "true"} if result.replayed else None
    return ok(request, data, headers=headers)


@router.post(EVENTS_PATH)
def register_event(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[ManualEventRegistration], Depends(registration_body)],
    role: StockRole,
) -> Response:
    """登记并处理 200；同一提交键同内容再交 200 带 Idempotency-Replayed。"""
    model = body.model
    principal = write.principal
    _platform_channel(request, principal, model.channel_id)
    request_hash = request_digest({OPERATION: REGISTER}, body.raw)
    try:
        result = process_manual_event(
            request.app.state.engine,
            tenant_id=principal.tenant_id,
            channel_id=model.channel_id,
            platform_order_id=model.platform_order_id,
            action=model.action,
            payload=model.payload,
            manual_key=write.idempotency_key,
            request_hash=request_hash,
            credential_id=principal.credential_id,
            actor_ref=principal.account_id,
            actor_role=role,
            no_platform_id=model.no_platform_id,
            confirm_possible_duplicate=model.confirm_possible_duplicate,
            reservation_ttl_seconds=request.app.state.reservation_ttl_seconds,
        )
    except ManualRejected as rejected:
        if rejected.code == IDEMPOTENCY_CONFLICT:
            record_admin_event(
                request, principal, IDEMPOTENCY_CONFLICT_EVENT, {OPERATION: REGISTER}
            )
        raise _rejection(rejected) from None
    except Exception:
        _log.exception(
            "registering a platform event failed (request_id=%s)", request.state.request_id
        )
        raise internal_error() from None
    return _manual_response(request, principal.tenant_id, result)


# --- 待处理单的操作 ---


def _held_operation(
    request: Request, write: AdminWrite, platform_order_row_id: str, role: str, operation: str
) -> Response:
    """⑧ 本租户的平台订单，⑨ process_held_operation；结果与被拒同人工登记。"""
    principal = write.principal
    _platform_order(request, principal, platform_order_row_id)
    path = {PLATFORM_ORDER_ROW_ID: platform_order_row_id, OPERATION: operation}
    request_hash = request_digest(path, None)
    try:
        result = process_held_operation(
            request.app.state.engine,
            tenant_id=principal.tenant_id,
            platform_order_row_id=platform_order_row_id,
            operation=operation,
            manual_key=write.idempotency_key,
            request_hash=request_hash,
            credential_id=principal.credential_id,
            actor_ref=principal.account_id,
            actor_role=role,
            reservation_ttl_seconds=request.app.state.reservation_ttl_seconds,
        )
    except ManualRejected as rejected:
        if rejected.code == IDEMPOTENCY_CONFLICT:
            record_admin_event(
                request, principal, IDEMPOTENCY_CONFLICT_EVENT, {OPERATION: operation}
            )
        raise _rejection(rejected) from None
    except Exception:
        _log.exception(
            "a held platform order operation failed (request_id=%s)", request.state.request_id
        )
        raise internal_error() from None
    return _manual_response(request, principal.tenant_id, result)


@router.post(f"{PLATFORM_ORDER_PATH}/{RETRY}")
def retry_platform_order(
    request: Request,
    platform_order_row_id: str,
    write: AdminWriteAccess,
    _: NoBody,
    role: StockRole,
) -> Response:
    """待处理重试 200；同一提交键同内容再交 200 带 Idempotency-Replayed。"""
    return _held_operation(request, write, platform_order_row_id, role, RETRY)


@router.post(f"{PLATFORM_ORDER_PATH}/{RESUME}")
def resume_platform_order(
    request: Request,
    platform_order_row_id: str,
    write: AdminWriteAccess,
    _: NoBody,
    role: StockRole,
) -> Response:
    """映射补上后继续处理 200；重放同上。"""
    return _held_operation(request, write, platform_order_row_id, role, RESUME)


@router.post(f"{PLATFORM_ORDER_PATH}/{CLOSE}")
def close_platform_order(
    request: Request,
    platform_order_row_id: str,
    write: AdminWriteAccess,
    _: NoBody,
    role: StockRole,
) -> Response:
    """关闭平台已取消的待处理单 200；重放同上。"""
    return _held_operation(request, write, platform_order_row_id, role, CLOSE)


# --- 改正事件 ---


@router.post(f"{PLATFORM_ORDER_PATH}/corrections")
def correct_platform_order(
    request: Request,
    platform_order_row_id: str,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[CorrectionSubmission], Depends(correction_body)],
    role: StockRole,
) -> Response:
    """提交改正事件并处理 200；同一提交键同内容再交 200 带 Idempotency-Replayed。"""
    model = body.model
    principal = write.principal
    _platform_order(request, principal, platform_order_row_id)
    path = {PLATFORM_ORDER_ROW_ID: platform_order_row_id, OPERATION: CORRECT}
    request_hash = request_digest(path, body.raw)
    try:
        result = process_correction(
            request.app.state.engine,
            tenant_id=principal.tenant_id,
            platform_order_row_id=platform_order_row_id,
            corrects_event_row_id=model.corrects_event_row_id,
            payload=model.payload,
            manual_key=write.idempotency_key,
            request_hash=request_hash,
            credential_id=principal.credential_id,
            actor_ref=principal.account_id,
            actor_role=role,
            no_platform_id=model.no_platform_id,
            confirm_possible_duplicate=model.confirm_possible_duplicate,
            reservation_ttl_seconds=request.app.state.reservation_ttl_seconds,
        )
    except ManualRejected as rejected:
        if rejected.code == IDEMPOTENCY_CONFLICT:
            record_admin_event(request, principal, IDEMPOTENCY_CONFLICT_EVENT, {OPERATION: CORRECT})
        raise _rejection(rejected) from None
    except Exception:
        _log.exception(
            "correcting a platform event failed (request_id=%s)", request.state.request_id
        )
        raise internal_error() from None
    return _manual_response(request, principal.tenant_id, result)


# --- 清除待处理标记与记已知差异 ---


def _order_operation(
    request: Request,
    write: AdminWrite,
    platform_order_row_id: str,
    body: ParsedBody,
    role: str,
    operation: str,
    command: Callable[[Execution], CommandResult],
) -> Response:
    """⑧ 本租户的平台订单（普通读预检），⑨ 经 run_admin 调命令体：上下文的入口与池为空，
    read_committed 为真（等到行锁之后读到的是最新已提交的）。
    """
    principal = write.principal
    _platform_order(request, principal, platform_order_row_id)
    context = admin_context(
        request,
        principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=None,
        pool_id=None,
    )
    return run_admin(request, context, operation, command, body=body, read_committed=True)


@router.post(f"{PLATFORM_ORDER_PATH}/clear-attention")
def clear_platform_order_attention(
    request: Request,
    platform_order_row_id: str,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[ClearAttentionRequest], Depends(clear_attention_body)],
    role: StockRole,
) -> Response:
    """清除 200；不是已确认或没有标记 409 STATE_CONFLICT（命令体判出）；
    同一提交键同内容再交原样重放（带 Idempotency-Replayed）。
    """
    command_body = ClearAttentionBody(reason=body.model.reason)
    return _order_operation(
        request,
        write,
        platform_order_row_id,
        body,
        role,
        CLEAR_ATTENTION,
        lambda execution: clear_attention(execution, platform_order_row_id, command_body),
    )


@router.post(f"{PLATFORM_ORDER_PATH}/known-discrepancies")
def mark_platform_order_known_discrepancy(
    request: Request,
    platform_order_row_id: str,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[KnownDiscrepancyRequest], Depends(known_discrepancy_body)],
    role: StockRole,
) -> Response:
    """记下 200；不是已确认或已记 409 STATE_CONFLICT，没有这一行 404 NOT_FOUND
    （命令体判出）；重放同清除待处理标记。
    """
    model = body.model
    command_body = KnownDiscrepancyBody(platform_line_id=model.platform_line_id, note=model.note)
    return _order_operation(
        request,
        write,
        platform_order_row_id,
        body,
        role,
        MARK_KNOWN_DISCREPANCY,
        lambda execution: mark_known_discrepancy(execution, platform_order_row_id, command_body),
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


def _require_id(value: str | None, parameter: str) -> None:
    if value is not None and not is_admin_id(value):
        raise _invalid_parameter(parameter)


# --- 读接口 ---


@router.get(PLATFORM_ORDERS_PATH)
def list_platform_orders(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """本租户的平台订单，按 platform_order_row_id 倒序分页；有第 limit+1 条时
    next_cursor 为这一页最后一条的 platform_order_row_id，否则为 null。
    """
    values = _parameters(request, LIST_PARAMETERS)
    channel_id, stage = values.get(CHANNEL_ID), values.get(STAGE)
    attention, after = values.get(ATTENTION), values.get(AFTER)
    _require_id(channel_id, CHANNEL_ID)
    if stage is not None and stage not in STAGES:
        raise _invalid_parameter(STAGE)
    # any 也合这个形状。
    if attention is not None and not _ATTENTION.fullmatch(attention):
        raise _invalid_parameter(ATTENTION)
    _require_id(after, AFTER)
    try:
        limit = parse_limit(values.get(LIMIT))
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None
    tenant_id = principal.tenant_id
    page = _read(
        request,
        lambda connection: admin_queries.read_platform_orders(
            connection, tenant_id, channel_id, stage, attention, after, limit
        ),
    )
    items = [order_summary(order) for order in page.items]
    return ok(request, {"items": items, "next_cursor": page.next_cursor})


@router.get(PLATFORM_ORDER_PATH)
def get_platform_order(
    request: Request, platform_order_row_id: str, principal: CurrentAdmin
) -> JSONResponse:
    """不存在 404 PLATFORM_ORDER_NOT_FOUND；属于别的租户另记 cross_tenant，对外相同（§8.3）。"""
    detail = _platform_order(request, principal, platform_order_row_id)
    return ok(request, order_representation(detail))
