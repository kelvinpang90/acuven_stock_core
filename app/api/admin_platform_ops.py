"""后台的平台运营操作：记人工核对与人工核对列表（契约 §8.6 第 2 条的运营操作、§3.2 的
manual_checks 与人工核对逾期规则，Q-99，0.22），
以及告警列表与确认、继续销售或停售的决定、手动发起对账与对账记录
（§8.6 第 2 条的运营操作与自查页、§3.2 的 platform_alerts、reconciliation_runs
与 platform_ops_log，CORE-TASK-125）。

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

告警列表（GET alerts?acked=&after=&limit=）只要求登录：
acked 取 true 或 false（不带为 false），其余值 422；按 created_at、alert_id 倒序，
游标为 created_at 的同样文本加竖线再加 alert_id，判法同人工核对列表的游标。
确认告警（POST alerts/{alert_id}/ack）：正文为空对象，角色同记人工核对，
经 run_admin（platform_alerts.ack）调 app/services/platform_alerts.py 的
acknowledge_alert；⑧ alert_id 不是后台 ID 形状 422，不存在 404 NOT_FOUND，
属于别的租户经 admin_not_found。

继续销售或停售的决定（POST incident-decisions）：正文 decision
（continue_selling 或 stop_selling）、channel_id（可省略，不能为 null）与 reason
（必填，规则同断开连接），角色同上，经 run_admin（platform_ops.incident_decision）
调 record_incident_decision。⑧ 给了 channel_id 时判法同断开连接：不存在 404，
别的租户另记 cross_tenant，不是 platform 入口 422，inactive 的也可以。

手动发起对账（POST reconciliations）：正文为空对象，角色 stock_admin，
经 run_admin（platform_ops.reconcile）调 app/services/platform_reconcile.py 的
request_reconciliation；202。
对账记录（GET reconciliations?after=&limit=）只要求登录：按 started_at、run_id 倒序，
游标为 started_at 的同样文本加竖线再加 run_id。

运营日志（GET platform-ops-log?action=&after=&limit=，CORE-TASK-163）只要求登录：
本租户的 platform_ops_log，按主键 id 倒序，游标为 id 的十进制文本（判法同配额变更记录）；
action 可省略，给了须是 OPS_ACTIONS 之一，否则 422。不输出 tenant_id 与 credential_id；
前后值照契约 3.2 只有各动作白名单里的键，原样输出。

设上与解除自动写平台暂停（POST write-pause/set 与 write-pause/clear，CORE-TASK-151）：
正文只有 reason（必填，规则同断开连接），角色 stock_admin，经 run_admin
（platform_ops.write_pause_set 与 platform_ops.write_pause_clear）调
app/services/platform_write_pause.py 的命令体；200。
读当前状态（GET write-pause）只要求登录；这个租户没有这一行时 paused 为假、其余为 null。
这几个写接口的上下文的入口与池都为空。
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
from app.api.catalog import format_timestamp
from app.api.errors import NOT_FOUND, ApiError, invalid_request, ok
from app.api.requests import (
    ParsedBody,
    RequestBody,
    discard_connection,
    json_body,
    request_connection,
    unavailable,
)
from app.domain.catalog import (
    ACTIVE,
    AFTER,
    LIMIT,
    InvalidField,
    InvalidParameter,
    normalize_reason,
    parse_cursor,
    parse_limit,
)
from app.domain.channels import PLATFORM
from app.domain.reconciliation import WINDOW_MIN
from app.domain.requests import STOCK_ADMIN, STOCK_OPERATOR
from app.domain.stock import normalize_note, parse_occurred_at
from app.models.platform_ops import OPS_ACTIONS
from app.services import admin_queries
from app.services.admin_queries import (
    MANUAL_CHECK_CURSOR_SEPARATOR,
    ChannelEntry,
    OpsLogRecord,
    ReconciliationRecord,
    is_admin_id,
)
from app.services.idempotency import CommandResult, Execution
from app.services.manual_checks import (
    CHANNEL,
    MANUAL_CHECKS_CREATE,
    ManualCheckBody,
    manual_check_representation,
    record_manual_check,
)
from app.services.platform_alerts import (
    ALERT,
    ALERTS_ACK,
    DECISIONS,
    INCIDENT_DECISIONS_CREATE,
    IncidentDecisionBody,
    acknowledge_alert,
    alert_representation,
    record_incident_decision,
)
from app.services.platform_reconcile import RECONCILE_OPERATION, request_reconciliation
from app.services.platform_write_pause import (
    WRITE_PAUSE_CLEAR,
    WRITE_PAUSE_SET,
    WritePauseBody,
    clear_write_pause,
    set_write_pause,
    write_pause_representation,
)

MANUAL_CHECKS_PATH = "/api/v1/admin/manual-checks"
ALERTS_PATH = "/api/v1/admin/alerts"
ALERT_ACK_PATH = ALERTS_PATH + "/{alert_id}/ack"
INCIDENT_DECISIONS_PATH = "/api/v1/admin/incident-decisions"
RECONCILIATIONS_PATH = "/api/v1/admin/reconciliations"
OPS_LOG_PATH = "/api/v1/admin/platform-ops-log"
WRITE_PAUSE_PATH = "/api/v1/admin/write-pause"
WRITE_PAUSE_SET_PATH = WRITE_PAUSE_PATH + "/set"
WRITE_PAUSE_CLEAR_PATH = WRITE_PAUSE_PATH + "/clear"

CHANNEL_ID = "channel_id"
CHECKED_FROM = "checked_from"
CHECKED_UNTIL = "checked_until"
NOTE = "note"
ALERT_ID = "alert_id"
ACKED = "acked"
DECISION = "decision"
REASON = "reason"
ACTION = "action"
LIST_PARAMETERS = (CHANNEL_ID, AFTER, LIMIT)
ALERT_LIST_PARAMETERS = (ACKED, AFTER, LIMIT)
RECONCILIATION_LIST_PARAMETERS = (AFTER, LIMIT)
OPS_LOG_LIST_PARAMETERS = (ACTION, AFTER, LIMIT)
# acked 的两个取值。
BOOLEANS = {"true": True, "false": False}

_log = logging.getLogger("app.api")

router = APIRouter()

CurrentAdmin = Annotated[AdminPrincipal, Depends(require_admin)]
AdminWriteAccess = Annotated[AdminWrite, Depends(require_admin_write)]
StockRole = Annotated[str, Depends(assert_role({STOCK_OPERATOR, STOCK_ADMIN}))]
AdminRole = Annotated[str, Depends(assert_role({STOCK_ADMIN}))]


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


class EmptyRequest(RequestBody):
    """确认告警与手动发起对账的正文：空对象，有键 422。"""


class IncidentDecisionRequest(RequestBody):
    """继续销售或停售的决定；channel_id 可省略，不能为 null。"""

    decision: str
    channel_id: str | None = None
    reason: str

    @field_validator(DECISION)
    @classmethod
    def check_decision(cls, value: str) -> str:
        if value not in DECISIONS:
            raise InvalidField(DECISION)
        return value

    @field_validator(CHANNEL_ID, mode="before")
    @classmethod
    def reject_null_channel_id(cls, value: Any) -> Any:
        # 省略时取默认值、不经校验；只有显式的 null 走到这里。
        if value is None:
            raise InvalidField(CHANNEL_ID)
        return value

    @field_validator(CHANNEL_ID)
    @classmethod
    def check_channel_id(cls, value: str | None) -> str | None:
        if not is_admin_id(value):
            raise InvalidField(CHANNEL_ID)
        return value

    @field_validator(REASON)
    @classmethod
    def check_reason(cls, value: str) -> str:
        return normalize_reason(value)


class WritePauseRequest(RequestBody):
    """设上或解除自动写平台暂停：只有 reason。"""

    reason: str

    @field_validator(REASON)
    @classmethod
    def check_reason(cls, value: str) -> str:
        return normalize_reason(value)


creation_body = json_body(ManualCheckCreation)
empty_body = json_body(EmptyRequest)
decision_body = json_body(IncidentDecisionRequest)
write_pause_body = json_body(WritePauseRequest)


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
    """after：排序时间（人工核对的 checked_until、告警的 created_at、对账的 started_at）的
    RFC 3339 文本加竖线再加 ID；不带为 None。
    """
    if value is None:
        return None
    parts = value.split(MANUAL_CHECK_CURSOR_SEPARATOR)
    if len(parts) != 2:
        raise _invalid_parameter(AFTER)
    timestamp, object_id = parts
    try:
        at = parse_occurred_at(timestamp)
    except InvalidField:
        raise _invalid_parameter(AFTER) from None
    if at < WINDOW_MIN or not is_admin_id(object_id):
        raise _invalid_parameter(AFTER)
    return at, object_id


def _parse_limit(value: str | None) -> int:
    try:
        return parse_limit(value)
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None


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
    limit = _parse_limit(values.get(LIMIT))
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


# --- 告警 ---


@router.get(ALERTS_PATH)
def list_alerts(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """本租户未确认（默认）或已确认的告警，按 created_at、alert_id 倒序分页；
    有第 limit+1 条时 next_cursor 为这一页最后一条的游标文本，否则为 null。
    """
    values = _parameters(request, ALERT_LIST_PARAMETERS)
    acked_value = values.get(ACKED, "false")
    if acked_value not in BOOLEANS:
        raise _invalid_parameter(ACKED)
    acked = BOOLEANS[acked_value]
    after = _parse_cursor(values.get(AFTER))
    limit = _parse_limit(values.get(LIMIT))
    tenant_id = principal.tenant_id
    page = _read(
        request,
        lambda connection: admin_queries.read_alerts(connection, tenant_id, acked, after, limit),
    )
    items = [alert_representation(alert) for alert in page.items]
    return ok(request, {"items": items, "next_cursor": page.next_cursor})


@router.post(ALERT_ACK_PATH)
def acknowledge(
    request: Request,
    alert_id: str,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[EmptyRequest], Depends(empty_body)],
    role: StockRole,
) -> Response:
    """确认 200；已确认 409 STATE_CONFLICT（命令体判出）；重放同记人工核对。"""
    principal = write.principal
    if not is_admin_id(alert_id):
        raise _invalid_parameter(ALERT_ID)
    owner = _read(request, lambda connection: admin_queries.alert_owner(connection, alert_id))
    if owner is None:
        raise ApiError(404, NOT_FOUND, f"{ALERT} not found")
    if owner != principal.tenant_id:
        raise admin_not_found(
            request, principal, object_type=ALERT, object_id=alert_id, code=NOT_FOUND
        )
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
        ALERTS_ACK,
        lambda execution: acknowledge_alert(execution, alert_id),
        body=body,
    )


# --- 继续销售或停售的决定 ---


@router.post(INCIDENT_DECISIONS_PATH)
def create_incident_decision(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[IncidentDecisionRequest], Depends(decision_body)],
    role: StockRole,
) -> Response:
    """记下 201；只写一条运营日志；重放同记人工核对。"""
    principal = write.principal
    model = body.model
    channel_id = model.channel_id
    if channel_id is not None:
        entry = _read(
            request, lambda connection: admin_queries.read_channel_entry(connection, channel_id)
        )
        _platform_channel(request, principal, channel_id, entry, active_only=False)
    command_body = IncidentDecisionBody(
        decision=model.decision, channel_id=channel_id, reason=model.reason
    )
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
        INCIDENT_DECISIONS_CREATE,
        lambda execution: record_incident_decision(execution, command_body),
        body=body,
    )


# --- 对账 ---


def _reconciliation_representation(run: ReconciliationRecord) -> dict[str, Any]:
    return {
        "run_id": run.run_id,
        "trigger": run.trigger,
        "actor_ref": run.actor_ref,
        "started_at": format_timestamp(run.started_at),
        "finished_at": None if run.finished_at is None else format_timestamp(run.finished_at),
        "discrepancy_count": run.discrepancy_count,
    }


@router.post(RECONCILIATIONS_PATH)
def start_reconciliation(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[EmptyRequest], Depends(empty_body)],
    role: AdminRole,
) -> Response:
    """发起 202（作业在一分钟内执行）；已有未完成的 409 STATE_CONFLICT；
    重放同记人工核对。
    """
    context = admin_context(
        request,
        write.principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=None,
        pool_id=None,
    )
    return run_admin(request, context, RECONCILE_OPERATION, request_reconciliation, body=body)


@router.get(RECONCILIATIONS_PATH)
def list_reconciliations(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """本租户的对账，按 started_at、run_id 倒序分页；next_cursor 同告警列表。"""
    values = _parameters(request, RECONCILIATION_LIST_PARAMETERS)
    after = _parse_cursor(values.get(AFTER))
    limit = _parse_limit(values.get(LIMIT))
    tenant_id = principal.tenant_id
    page = _read(
        request,
        lambda connection: admin_queries.read_reconciliations(connection, tenant_id, after, limit),
    )
    items = [_reconciliation_representation(run) for run in page.items]
    return ok(request, {"items": items, "next_cursor": page.next_cursor})


# --- 运营日志 ---


def _ops_log_representation(entry: OpsLogRecord) -> dict[str, Any]:
    """前后值原样输出（为空为 null）；不含 tenant_id 与 credential_id。"""
    return {
        "id": entry.id,
        "action": entry.action,
        "object_type": entry.object_type,
        "object_id": entry.object_id,
        "before": entry.before,
        "after": entry.after,
        "reason": entry.reason,
        "actor_ref": entry.actor_ref,
        "actor_role": entry.actor_role,
        "request_id": entry.request_id,
        "created_at": format_timestamp(entry.created_at),
    }


@router.get(OPS_LOG_PATH)
def list_ops_log(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """本租户的运营日志，按 id 倒序（最新在前）分页；游标为 id 的十进制文本，
    next_cursor 同告警列表。
    """
    values = _parameters(request, OPS_LOG_LIST_PARAMETERS)
    action = values.get(ACTION)
    if action is not None and action not in OPS_ACTIONS:
        raise _invalid_parameter(ACTION)
    try:
        after = parse_cursor(values.get(AFTER))
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None
    limit = _parse_limit(values.get(LIMIT))
    tenant_id = principal.tenant_id
    page = _read(
        request,
        lambda connection: admin_queries.read_ops_log(connection, tenant_id, action, after, limit),
    )
    items = [_ops_log_representation(entry) for entry in page.items]
    return ok(request, {"items": items, "next_cursor": page.next_cursor})


# --- 自动写平台暂停 ---


def _change_write_pause(
    request: Request,
    write: AdminWrite,
    body: ParsedBody[WritePauseRequest],
    role: str,
    operation: str,
    command: Callable[[Execution, WritePauseBody], CommandResult],
) -> Response:
    """设上与解除共用：上下文的入口与池为空。"""
    command_body = WritePauseBody(reason=body.model.reason)
    context = admin_context(
        request,
        write.principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=None,
        pool_id=None,
    )
    return run_admin(
        request,
        context,
        operation,
        lambda execution: command(execution, command_body),
        body=body,
    )


@router.post(WRITE_PAUSE_SET_PATH)
def pause_writes(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[WritePauseRequest], Depends(write_pause_body)],
    role: AdminRole,
) -> Response:
    """设上 200；已设上 409 STATE_CONFLICT（命令体判出）；重放同记人工核对。"""
    return _change_write_pause(request, write, body, role, WRITE_PAUSE_SET, set_write_pause)


@router.post(WRITE_PAUSE_CLEAR_PATH)
def resume_writes(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[WritePauseRequest], Depends(write_pause_body)],
    role: AdminRole,
) -> Response:
    """解除 200；未设上 409 STATE_CONFLICT（命令体判出）；重放同记人工核对。"""
    return _change_write_pause(request, write, body, role, WRITE_PAUSE_CLEAR, clear_write_pause)


@router.get(WRITE_PAUSE_PATH)
def get_write_pause(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """本租户写入暂停的当前状态；不收查询参数。"""
    _parameters(request, ())
    tenant_id = principal.tenant_id
    pause = _read(request, lambda connection: admin_queries.read_write_pause(connection, tenant_id))
    return ok(request, write_pause_representation(pause))
