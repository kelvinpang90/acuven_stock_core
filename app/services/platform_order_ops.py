"""清除已确认平台订单的待处理标记与记已知差异（契约 0.23 §3.2 的 platform_order_lines 的
known_discrepancy 与说明、platform_ops_log 的 attention_cleared 与 known_discrepancy_marked，
§5.10 第 6 步已确认之后被拒的后台处理，docs/PLATFORM_CHANNELS.md 第 6.2 节第 4 条，
CORE-TASK-153），以及平台订单的表示（CORE-TASK-106 的详情与列表共用）。

两个后台命令体：接口在 app/api/admin_platform_orders.py，经 run_admin 调
（read_committed 为真），在执行器已开的事务里用 execution.connection 运行，操作主体列取上下文；
正文已由接口校验。这两种操作不是平台事件：不写收件箱、不经平台事件执行器、不取订单的命名锁
（只改一行平台订单与至多一行订单行，行锁已与平台事件执行器的事务串行）。

- clear_attention（platform_orders.clear_attention）：FOR UPDATE 这一行平台订单；
  stage 不是 committed 409 STATE_CONFLICT（{"reason": "not_committed", "stage"}）
  （held 单的 attention 由重试、继续处理与关闭解开）；attention 为空 409
  （{"reason": "no_attention"}）；否则 attention 与 attention_code 一起清空，
  写一条 attention_cleared（前后值为 platform_order_row_id、attention、attention_code）。
- mark_known_discrepancy（platform_orders.mark_known_discrepancy）：先 FOR UPDATE 平台订单、
  再 FOR UPDATE 这一行订单行；按先后只报第一个：stage 不是 committed 409 not_committed；
  没有这一行 404 NOT_FOUND（{"platform_line_id"}）；已记 409 {"reason": "already_marked"}
  （只记一次，不改说明、不撤销）；否则 known_discrepancy 为真、说明为 note，
  写一条 known_discrepancy_marked（前后值为 platform_order_row_id、platform_line_id、
  known_discrepancy），reason 为 note。

都不改阶段、件数、配额、pending 与 Core 的账；清除标记不确认告警，记已知差异不改 attention。
都返回 200 与这个平台订单的表示，在同一事务里读出（read_committed 下等到行锁之后读到的
是最新已提交的各行与各事件）。
"""

from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import insert, select, update

from app.api.errors import NOT_FOUND, ApiError
from app.domain.requests import Actor
from app.models.catalog import NOW
from app.models.platform import PlatformOrder, PlatformOrderLine
from app.models.platform_ops import PlatformOpsLog
from app.services import admin_queries
from app.services.admin_queries import (
    PlatformEventRecord,
    PlatformOrderDetail,
    PlatformOrderLineRecord,
    PlatformOrderRecord,
)
from app.services.idempotency import CommandResult, Execution
from app.services.stock import format_timestamp  # 同 app/api/catalog.py 的时间格式

# 操作类型（§7.1）。
CLEAR_ATTENTION = "platform_orders.clear_attention"
MARK_KNOWN_DISCREPANCY = "platform_orders.mark_known_discrepancy"

# 运营日志的 action 与 object_type（§3.2）。
ATTENTION_CLEARED = "attention_cleared"
KNOWN_DISCREPANCY_MARKED = "known_discrepancy_marked"
PLATFORM_ORDER = "platform_order"

PLATFORM_ORDER_NOT_FOUND = "PLATFORM_ORDER_NOT_FOUND"
STATE_CONFLICT = "STATE_CONFLICT"
COMMITTED = "committed"
NOT_COMMITTED = "not_committed"
NO_ATTENTION = "no_attention"
ALREADY_MARKED = "already_marked"

PLATFORM_ORDER_ROW_ID = "platform_order_row_id"
PLATFORM_LINE_ID = "platform_line_id"
ATTENTION = "attention"
ATTENTION_CODE = "attention_code"
KNOWN_DISCREPANCY = "known_discrepancy"


@dataclass(frozen=True)
class ClearAttentionBody:
    """接口校验过的正文：去首尾空白后的 reason。"""

    reason: str


@dataclass(frozen=True)
class KnownDiscrepancyBody:
    """接口校验过的正文：platform_line_id 与去首尾空白后的 note。"""

    platform_line_id: str
    note: str


# --- 表示 ---


def _optional_timestamp(value: datetime | None) -> str | None:
    return None if value is None else format_timestamp(value)


def order_summary(order: PlatformOrderRecord) -> dict[str, Any]:
    """列表的一项：平台订单的表示去掉 lines 与 events。"""
    return {
        "platform_order_row_id": order.platform_order_row_id,
        "channel_id": order.channel_id,
        "platform_order_id": order.platform_order_id,
        "order_ref": order.order_ref,
        "stage": order.stage,
        "attention": order.attention,
        "attention_code": order.attention_code,
        "ready_at": _optional_timestamp(order.ready_at),
        "created_at": format_timestamp(order.created_at),
        "updated_at": format_timestamp(order.updated_at),
    }


def _line(line: PlatformOrderLineRecord) -> dict[str, Any]:
    return {
        "tenant_id": line.tenant_id,
        "platform_order_row_id": line.platform_order_row_id,
        "platform_line_id": line.platform_line_id,
        "platform_item_id": line.platform_item_id,
        "platform_model_id": line.platform_model_id,
        "sku_id": line.sku_id,
        "quantity": line.quantity,
        "cancelled_qty": line.cancelled_qty,
        "quota_taken": line.quota_taken,
        "quota_returned": line.quota_returned,
        "line_ref": line.line_ref,
        "known_discrepancy": line.known_discrepancy,
    }


def _event(event: PlatformEventRecord) -> dict[str, Any]:
    return {
        "event_row_id": event.event_row_id,
        "action": event.action,
        "source": event.source,
        "event_key": event.event_key,
        "payload": event.payload,
        "received_at": format_timestamp(event.received_at),
        "applied_at": _optional_timestamp(event.applied_at),
        "result": event.result,
        "result_code": event.result_code,
        "corrects_event_row_id": event.corrects_event_row_id,
    }


def order_representation(detail: PlatformOrderDetail) -> dict[str, Any]:
    """平台订单的表示：订单的列，lines 按 platform_line_id 升序（不含已知差异的说明），
    events 按 received_at、event_row_id 升序。不读库。
    """
    return order_summary(detail.order) | {
        "lines": [_line(line) for line in detail.lines],
        "events": [_event(event) for event in detail.events],
    }


# --- 命令体 ---


def _actor(execution: Execution) -> Actor:
    """后台执行器总带操作者（账号 ID 与断言的角色）。"""
    actor = execution.context.actor
    if actor is None:
        raise RuntimeError("a platform order command needs the actor")
    return actor


def _locked_order(execution: Execution, platform_order_row_id: str):
    """FOR UPDATE 本租户的这一行平台订单；stage 不是 committed 409 not_committed。"""
    row = execution.connection.execute(
        select(PlatformOrder.stage, PlatformOrder.attention, PlatformOrder.attention_code)
        .where(
            PlatformOrder.tenant_id == execution.context.tenant_id,
            PlatformOrder.platform_order_row_id == platform_order_row_id,
        )
        .with_for_update()
    ).first()
    # 平台订单不删，接口已判过存在与租户；这里只是兜底。
    if row is None:
        raise ApiError(404, PLATFORM_ORDER_NOT_FOUND, f"{PLATFORM_ORDER} not found")
    if row.stage != COMMITTED:
        details = {"reason": NOT_COMMITTED, "stage": row.stage}
        raise ApiError(409, STATE_CONFLICT, "the platform order is not committed", details=details)
    return row


def _log(
    execution: Execution,
    action: str,
    platform_order_row_id: str,
    before: dict[str, Any],
    after: dict[str, Any],
    reason: str,
) -> None:
    context = execution.context
    actor = _actor(execution)
    execution.connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=context.tenant_id,
            action=action,
            object_type=PLATFORM_ORDER,
            object_id=platform_order_row_id,
            before=before,
            after=after,
            reason=reason,
            credential_id=context.credential_id,
            actor_ref=actor.ref,
            actor_role=actor.role,
            request_id=context.request_id,
        )
    )


def _result(execution: Execution, platform_order_row_id: str) -> CommandResult:
    # 同一事务里普通读，看得到本命令的写入。
    detail, _owner = admin_queries.platform_order_detail(
        execution.connection, execution.context.tenant_id, platform_order_row_id
    )
    if detail is None:
        raise RuntimeError("the locked platform order is gone")
    return CommandResult(order_representation(detail), 200)


def clear_attention(
    execution: Execution, platform_order_row_id: str, body: ClearAttentionBody
) -> CommandResult:
    """清除已确认订单的待处理标记（platform_orders.clear_attention）：200 与平台订单的表示。"""
    row = _locked_order(execution, platform_order_row_id)
    if row.attention is None:
        details = {"reason": NO_ATTENTION}
        raise ApiError(409, STATE_CONFLICT, "the platform order has no attention", details=details)
    execution.connection.execute(
        update(PlatformOrder)
        .where(
            PlatformOrder.tenant_id == execution.context.tenant_id,
            PlatformOrder.platform_order_row_id == platform_order_row_id,
        )
        .values(attention=None, attention_code=None, updated_at=NOW)
    )
    before = {
        PLATFORM_ORDER_ROW_ID: platform_order_row_id,
        ATTENTION: row.attention,
        ATTENTION_CODE: row.attention_code,
    }
    after = before | {ATTENTION: None, ATTENTION_CODE: None}
    _log(execution, ATTENTION_CLEARED, platform_order_row_id, before, after, body.reason)
    return _result(execution, platform_order_row_id)


def mark_known_discrepancy(
    execution: Execution, platform_order_row_id: str, body: KnownDiscrepancyBody
) -> CommandResult:
    """在已确认订单的一行记已知差异（platform_orders.mark_known_discrepancy）：
    200 与平台订单的表示。
    """
    _locked_order(execution, platform_order_row_id)
    where = (
        PlatformOrderLine.tenant_id == execution.context.tenant_id,
        PlatformOrderLine.platform_order_row_id == platform_order_row_id,
        PlatformOrderLine.platform_line_id == body.platform_line_id,
    )
    line = execution.connection.execute(
        select(PlatformOrderLine.known_discrepancy).where(*where).with_for_update()
    ).first()
    if line is None:
        details = {PLATFORM_LINE_ID: body.platform_line_id}
        raise ApiError(404, NOT_FOUND, "platform order line not found", details=details)
    if line.known_discrepancy:
        details = {"reason": ALREADY_MARKED}
        raise ApiError(
            409, STATE_CONFLICT, "the line already has a known discrepancy", details=details
        )
    execution.connection.execute(
        update(PlatformOrderLine)
        .where(*where)
        .values(known_discrepancy=True, known_discrepancy_note=body.note)
    )
    before = {
        PLATFORM_ORDER_ROW_ID: platform_order_row_id,
        PLATFORM_LINE_ID: body.platform_line_id,
        KNOWN_DISCREPANCY: False,
    }
    after = before | {KNOWN_DISCREPANCY: True}
    _log(execution, KNOWN_DISCREPANCY_MARKED, platform_order_row_id, before, after, body.note)
    return _result(execution, platform_order_row_id)
