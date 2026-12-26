"""记严重告警（契约 0.22 §3.2 的 platform_alerts，docs/PLATFORM_CHANNELS.md 第 7、8 节）。

record_alert 在调用方的事务里写一行，不开、不提交事务。发送相关的列（first_sent_at、
last_notified_at、notify_count）留空或取默认值，由推送作业（CORE-TASK-124）写。

去重（补的）：同一个 kind、同一组对象（channel_id、sku_id、
platform_order_row_id 三列逐一相等，都为空也算相等）已有未确认的告警时不再写，
返回那一条的 ID；同一个问题不刷屏，重复提醒由推送作业每 15 分钟做。
去重是普通读、不加锁：两个作业同时记同一个问题可能各写一条，只是多一条提醒，接受。

detail 只放 ID、件数与错误码，不放令牌、平台返回的原文与顾客资料；由调用方保证。

notify_round 是作业 platform-alert-notify 的一轮（CORE-TASK-124，设计第 8 节）：
按 created_at、alert_id 升序取未确认、没发出过或上次提醒早于数据库时间减 15 分钟的告警，
至多 limit 条（补的：积压时不把机器人刷到限流），在事务之外逐条发送，成功一条用短事务记一条；
一条失败就结束这一轮的发送（补的：Telegram 多半整个不通，免得一轮的超时拖过关停的截止时间），
下一轮再试。之后把首次发出（没发出过的按 created_at）满 1 小时仍未确认的设上 escalated_at，
即超时待办（补的落法：没发出过的也照 created_at 转，后台才看得到），之后照常每 15 分钟提醒。
sender 为空即 Telegram 未配置：只记一行警告、不发送，照常转超时待办。

后台的两个命令体（CORE-TASK-125，契约 §8.6 第 2 条、§3.2）：
接口在 app/api/admin_platform_ops.py，经后台执行器 run_admin 调，
在执行器已开的事务里用 execution.connection 运行，操作主体列取上下文。
- acknowledge_alert（platform_alerts.ack）：FOR UPDATE 这一行；
  已确认 409 STATE_CONFLICT（{"reason": "already_acked"}），
  否则写 acked_credential_id 与 acked_at（数据库时间）和一条 alert_acknowledged 运营日志
  （object_type alert，after 为 alert_id、kind、acked_at）；200 与这条告警在列表里的表示。
- record_incident_decision（platform_ops.incident_decision）：
  只写一条 incident_decision 运营日志（object_type 为 channel 或为空，
  after 为 decision 与 channel_id），不改别的（设计第 8 节：Core 故障时记下继续销售
  或手动停售的决定）；201 与这条日志的表示。入口由接口预检。
"""

import json
import logging
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol

from sqlalchemy import (
    Connection,
    DateTime,
    Engine,
    and_,
    func,
    insert,
    literal_column,
    or_,
    select,
    update,
)

from app.api.errors import NOT_FOUND, ApiError
from app.domain.ids import new_id
from app.domain.platform_auth import ALERT_KINDS
from app.domain.requests import Actor
from app.models.catalog import NOW
from app.models.inventory import SalesChannel
from app.models.platform import PlatformOrder
from app.models.platform_ops import PlatformAlert, PlatformOpsLog
from app.services.idempotency import CommandResult, Execution
from app.services.stock import format_timestamp  # 同 app/api/catalog.py 的时间格式
from app.services.telegram import TelegramError

ALERT_ID_PREFIX = "alr"
AUTH_FAILED = "auth_failed"

# 操作类型（§7.1）。
ALERTS_ACK = "platform_alerts.ack"
INCIDENT_DECISIONS_CREATE = "platform_ops.incident_decision"

# 运营日志的 action 与 object_type（§3.2）。
ALERT_ACKNOWLEDGED = "alert_acknowledged"
INCIDENT_DECISION = "incident_decision"
ALERT = "alert"
CHANNEL = "channel"

CONTINUE_SELLING = "continue_selling"
STOP_SELLING = "stop_selling"
DECISIONS = (CONTINUE_SELLING, STOP_SELLING)

STATE_CONFLICT = "STATE_CONFLICT"
ALREADY_ACKED = "already_acked"

# 一轮最多推送的条数。
NOTIFY_LIMIT = 20
# 未确认的告警每隔这么久再提醒一次（秒，设计第 8 节）。
REPEAT_SECONDS = 15 * 60
# 首次发出满这么久仍未确认转为超时待办（秒，设计第 8 节）。
ESCALATE_SECONDS = 60 * 60
# 正文的第一行，与巡检那条告警链路区分（设计第 8 节）。
MESSAGE_PREFIX = "Core 平台告警"
MAX_MESSAGE_CHARS = 1000
_ELLIPSIS = "…"
_MISSING = "-"

_REPEAT_BEFORE = literal_column(
    f"(CURRENT_TIMESTAMP(6) - INTERVAL {REPEAT_SECONDS} SECOND)", DateTime()
)
_ESCALATE_BEFORE = literal_column(
    f"(CURRENT_TIMESTAMP(6) - INTERVAL {ESCALATE_SECONDS} SECOND)", DateTime()
)

# 写到 app.api 的子日志器：app/api/requests.py 给 app.api 挂了输出，生产上看得到。
_log = logging.getLogger("app.api.platform_alerts")


class AlertSender(Protocol):
    """发一条消息；失败抛异常（app/services/telegram.py 的 TelegramSender）。"""

    def send(self, text: str) -> None: ...


def record_alert(
    connection: Connection,
    *,
    tenant_id: str,
    kind: str,
    channel_id: str | None = None,
    sku_id: str | None = None,
    platform_order_row_id: str | None = None,
    detail: dict[str, Any] | None = None,
) -> str:
    """记一条告警，返回它的 alert_id；已有同样的未确认告警时不写、返回那一条的 ID。

    kind 不是 ALERT_KINDS 之一、detail 不是对象报 ValueError，什么也不写。
    """
    if kind not in ALERT_KINDS:
        raise ValueError(f"unknown alert kind: {kind!r}")
    if detail is not None and not isinstance(detail, dict):
        raise ValueError("alert detail must be an object")
    existing = connection.execute(
        select(PlatformAlert.alert_id)
        .where(
            PlatformAlert.tenant_id == tenant_id,
            PlatformAlert.kind == kind,
            PlatformAlert.acked_at.is_(None),
            # MySQL 的 <=>：都为空也算相等。
            PlatformAlert.channel_id.is_not_distinct_from(channel_id),
            PlatformAlert.sku_id.is_not_distinct_from(sku_id),
            PlatformAlert.platform_order_row_id.is_not_distinct_from(platform_order_row_id),
        )
        .order_by(PlatformAlert.created_at, PlatformAlert.alert_id)
        .limit(1)
    ).scalar_one_or_none()
    if existing is not None:
        return existing
    alert_id = new_id(ALERT_ID_PREFIX)
    # created_at 取列默认值（数据库时间）。
    connection.execute(
        insert(PlatformAlert).values(
            alert_id=alert_id,
            tenant_id=tenant_id,
            kind=kind,
            channel_id=channel_id,
            sku_id=sku_id,
            platform_order_row_id=platform_order_row_id,
            detail=detail,
        )
    )
    return alert_id


# --- 推送 ---


def _value(value: object) -> str:
    return _MISSING if value is None else str(value)


def format_message(row) -> str:
    """一条告警的正文：第一行固定前缀，之后每行一项；超过 MAX_MESSAGE_CHARS 个字符截断。

    只有 Core 自己的 ID、order_ref 与 detail（ID、件数与错误码）；不含令牌、平台返回的原文
    与顾客资料。
    """
    detail = (
        _MISSING
        if row.detail is None
        else json.dumps(row.detail, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    )
    lines = [
        MESSAGE_PREFIX,
        f"kind: {row.kind}",
        f"channel: {_value(row.platform)} {_value(row.channel_id)}",
        f"sku_id: {_value(row.sku_id)}",
        f"order_ref: {_value(row.order_ref)}",
        f"detail: {detail}",
        f"escalated: {'yes' if row.escalated_at is not None else 'no'}",
        f"alert_id: {row.alert_id}",
    ]
    text = "\n".join(lines)
    if len(text) > MAX_MESSAGE_CHARS:
        text = text[: MAX_MESSAGE_CHARS - len(_ELLIPSIS)] + _ELLIPSIS
    return text


def _due_alerts(engine: Engine, limit: int) -> list:
    """到期的告警：未确认，没发出过或上次提醒满 15 分钟；按 created_at、alert_id 升序。"""
    statement = (
        select(
            PlatformAlert.alert_id,
            PlatformAlert.kind,
            PlatformAlert.channel_id,
            PlatformAlert.sku_id,
            PlatformAlert.detail,
            PlatformAlert.escalated_at,
            SalesChannel.platform,
            PlatformOrder.order_ref,
        )
        .select_from(PlatformAlert)
        .outerjoin(
            SalesChannel,
            and_(
                SalesChannel.tenant_id == PlatformAlert.tenant_id,
                SalesChannel.channel_id == PlatformAlert.channel_id,
            ),
        )
        .outerjoin(
            PlatformOrder,
            and_(
                PlatformOrder.tenant_id == PlatformAlert.tenant_id,
                PlatformOrder.platform_order_row_id == PlatformAlert.platform_order_row_id,
            ),
        )
        .where(
            PlatformAlert.acked_at.is_(None),
            or_(
                PlatformAlert.first_sent_at.is_(None),
                PlatformAlert.last_notified_at < _REPEAT_BEFORE,
            ),
        )
        .order_by(PlatformAlert.created_at, PlatformAlert.alert_id)
        .limit(limit)
    )
    with engine.connect() as connection:
        return list(connection.execute(statement).all())


def _mark_sent(engine: Engine, alert_id: str) -> None:
    with engine.begin() as connection:
        connection.execute(
            update(PlatformAlert)
            .where(PlatformAlert.alert_id == alert_id)
            .values(
                first_sent_at=func.coalesce(PlatformAlert.first_sent_at, NOW),
                last_notified_at=NOW,
                notify_count=PlatformAlert.notify_count + 1,
            )
        )


def _send_due(engine: Engine, sender: AlertSender, limit: int) -> int:
    """逐条发送到期的告警，返回发出的条数；一条失败就不改它、结束这一轮的发送。"""
    sent = 0
    for row in _due_alerts(engine, limit):
        try:
            sender.send(format_message(row))
        except Exception as exc:
            # 别的发送者的异常可能带地址或令牌，只记类名。
            shown = str(exc) if isinstance(exc, TelegramError) else type(exc).__name__
            _log.warning("platform alert not sent, round stopped: %s %s", row.alert_id, shown)
            break
        _mark_sent(engine, row.alert_id)
        sent += 1
    return sent


def _escalate(engine: Engine) -> int:
    """首次发出（没发出过的按 created_at）满 1 小时仍未确认的，设上 escalated_at。"""
    with engine.begin() as connection:
        result = connection.execute(
            update(PlatformAlert)
            .where(
                PlatformAlert.acked_at.is_(None),
                PlatformAlert.escalated_at.is_(None),
                func.coalesce(PlatformAlert.first_sent_at, PlatformAlert.created_at)
                < _ESCALATE_BEFORE,
            )
            .values(escalated_at=NOW)
        )
        return result.rowcount


def notify_round(engine: Engine, sender: AlertSender | None, *, limit: int = NOTIFY_LIMIT) -> None:
    """作业 platform-alert-notify 的一轮：发送到期的告警，再转超时待办。"""
    if sender is None:
        _log.warning("telegram not configured: platform alerts are not sent")
        sent = 0
    else:
        sent = _send_due(engine, sender, limit)
    escalated = _escalate(engine)
    if sent or escalated:
        _log.info("platform alerts notified: %d, escalated: %d", sent, escalated)


# --- 后台：告警的表示 ---


@dataclass(frozen=True)
class AlertRecord:
    """一条告警连同入口的平台、平台订单的 order_ref 与确认的管理员账号 ID。"""

    alert_id: str
    kind: str
    channel_id: str | None
    platform: str | None
    sku_id: str | None
    platform_order_row_id: str | None
    order_ref: str | None
    detail: dict[str, Any] | None
    created_at: datetime
    first_sent_at: datetime | None
    last_notified_at: datetime | None
    notify_count: int
    escalated_at: datetime | None
    acked_at: datetime | None
    acked_actor_ref: str | None


def alerts_statement(tenant_id: str):
    """本租户告警的查询（列同 AlertRecord），调用方再加条件、排序与条数。

    acked_actor_ref 取这条告警的 alert_acknowledged 运营日志的 actor_ref，没有为空。
    """
    acked_actor = (
        select(PlatformOpsLog.actor_ref)
        .where(
            PlatformOpsLog.tenant_id == PlatformAlert.tenant_id,
            PlatformOpsLog.action == ALERT_ACKNOWLEDGED,
            PlatformOpsLog.object_type == ALERT,
            PlatformOpsLog.object_id == PlatformAlert.alert_id,
        )
        .order_by(PlatformOpsLog.id.desc())
        .limit(1)
        .scalar_subquery()
    )
    return (
        select(
            PlatformAlert.alert_id,
            PlatformAlert.kind,
            PlatformAlert.channel_id,
            SalesChannel.platform,
            PlatformAlert.sku_id,
            PlatformAlert.platform_order_row_id,
            PlatformOrder.order_ref,
            PlatformAlert.detail,
            PlatformAlert.created_at,
            PlatformAlert.first_sent_at,
            PlatformAlert.last_notified_at,
            PlatformAlert.notify_count,
            PlatformAlert.escalated_at,
            PlatformAlert.acked_at,
            acked_actor.label("acked_actor_ref"),
        )
        .select_from(PlatformAlert)
        .outerjoin(
            SalesChannel,
            and_(
                SalesChannel.tenant_id == PlatformAlert.tenant_id,
                SalesChannel.channel_id == PlatformAlert.channel_id,
            ),
        )
        .outerjoin(
            PlatformOrder,
            and_(
                PlatformOrder.tenant_id == PlatformAlert.tenant_id,
                PlatformOrder.platform_order_row_id == PlatformAlert.platform_order_row_id,
            ),
        )
        .where(PlatformAlert.tenant_id == tenant_id)
    )


def read_alert(connection: Connection, tenant_id: str, alert_id: str) -> AlertRecord | None:
    """普通读本租户的一条告警；不存在或属于别的租户为 None。"""
    statement = alerts_statement(tenant_id).where(PlatformAlert.alert_id == alert_id)
    row = connection.execute(statement).mappings().first()
    return None if row is None else AlertRecord(**row)


def _optional_timestamp(value: datetime | None) -> str | None:
    return None if value is None else format_timestamp(value)


def alert_representation(alert: AlertRecord) -> dict[str, Any]:
    """告警的表示：键固定且都出现。不读库。"""
    return {
        "alert_id": alert.alert_id,
        "kind": alert.kind,
        "channel_id": alert.channel_id,
        "platform": alert.platform,
        "sku_id": alert.sku_id,
        "platform_order_row_id": alert.platform_order_row_id,
        "order_ref": alert.order_ref,
        "detail": alert.detail,
        "created_at": format_timestamp(alert.created_at),
        "first_sent_at": _optional_timestamp(alert.first_sent_at),
        "last_notified_at": _optional_timestamp(alert.last_notified_at),
        "notify_count": alert.notify_count,
        "escalated_at": _optional_timestamp(alert.escalated_at),
        "acked_at": _optional_timestamp(alert.acked_at),
        "acked_actor_ref": alert.acked_actor_ref,
    }


# --- 后台：命令体 ---


def _actor(execution: Execution) -> Actor:
    """后台执行器总带操作者（账号 ID 与断言的角色）。"""
    actor = execution.context.actor
    if actor is None:
        raise RuntimeError("a platform ops command needs the actor")
    return actor


def _operator(execution: Execution) -> dict[str, Any]:
    """运营日志的操作主体列，都取上下文。"""
    context = execution.context
    actor = _actor(execution)
    return {
        "credential_id": context.credential_id,
        "actor_ref": actor.ref,
        "actor_role": actor.role,
        "request_id": context.request_id,
    }


def acknowledge_alert(execution: Execution, alert_id: str) -> CommandResult:
    """确认一条告警（platform_alerts.ack）：200 与这条告警的表示。"""
    connection = execution.connection
    context = execution.context
    where = (PlatformAlert.tenant_id == context.tenant_id, PlatformAlert.alert_id == alert_id)
    row = connection.execute(
        select(PlatformAlert.kind, PlatformAlert.acked_at).where(*where).with_for_update()
    ).first()
    # 告警不删，接口已判过存在与租户；这里只是兜底。
    if row is None:
        raise ApiError(404, NOT_FOUND, f"{ALERT} not found")
    if row.acked_at is not None:
        details = {"reason": ALREADY_ACKED}
        raise ApiError(409, STATE_CONFLICT, "the alert is already acknowledged", details=details)
    connection.execute(
        update(PlatformAlert)
        .where(*where)
        .values(acked_credential_id=context.credential_id, acked_at=NOW)
    )
    acked_at = connection.execute(select(PlatformAlert.acked_at).where(*where)).scalar_one()
    after = {"alert_id": alert_id, "kind": row.kind, "acked_at": format_timestamp(acked_at)}
    connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=context.tenant_id,
            action=ALERT_ACKNOWLEDGED,
            object_type=ALERT,
            object_id=alert_id,
            before=None,
            after=after,
            reason=None,
            **_operator(execution),
        )
    )
    # 同一事务里普通读，看得到本命令的写入。
    alert = read_alert(connection, context.tenant_id, alert_id)
    return CommandResult(alert_representation(alert), 200)


@dataclass(frozen=True)
class IncidentDecisionBody:
    """接口校验并预检过的正文；channel_id 给了就是本租户的 platform 入口。"""

    decision: str
    channel_id: str | None
    reason: str


def record_incident_decision(execution: Execution, body: IncidentDecisionBody) -> CommandResult:
    """记下继续销售或手动停售的决定（platform_ops.incident_decision）：只写一条运营日志，
    201 与这条日志的 id、decision、channel_id、reason、actor_ref、created_at。
    """
    connection = execution.connection
    context = execution.context
    result = connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=context.tenant_id,
            action=INCIDENT_DECISION,
            object_type=None if body.channel_id is None else CHANNEL,
            object_id=body.channel_id,
            before=None,
            after={"decision": body.decision, "channel_id": body.channel_id},
            reason=body.reason,
            **_operator(execution),
        )
    )
    log_id = result.inserted_primary_key[0]
    row = connection.execute(
        select(PlatformOpsLog.actor_ref, PlatformOpsLog.created_at).where(
            PlatformOpsLog.tenant_id == context.tenant_id, PlatformOpsLog.id == log_id
        )
    ).one()
    data = {
        "id": log_id,
        "decision": body.decision,
        "channel_id": body.channel_id,
        "reason": body.reason,
        "actor_ref": row.actor_ref,
        "created_at": format_timestamp(row.created_at),
    }
    return CommandResult(data, 201)
