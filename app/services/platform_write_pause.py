"""自动写平台暂停的设上与解除（契约 0.23 §3.2 的 platform_write_pause 与 platform_ops_log 的
write_pause_set、write_pause_cleared，§8.6 第 2 条，docs/PLATFORM_CHANNELS.md 第 5 节，
CORE-TASK-151）。

两个后台命令体：接口在 app/api/admin_platform_ops.py，经 run_admin 调，
在执行器已开的事务里用 execution.connection 运行，操作主体列取上下文；正文只有 reason，
已由接口校验。都先 FOR UPDATE 这个租户的 platform_write_pause 行（与手动发起对账锁同一行）；
没有这一行即租户没有 platform 入口，422 INVALID_REQUEST。

- set_write_pause（platform_ops.write_pause_set）：已设上 409 STATE_CONFLICT
  （{"reason": "already_paused"}），什么也不改（设计第 5 节：不改原来的原因、设上的人与时间）；
  否则 paused 改为真，set 三列为操作主体、数据库时间与正文的 reason，cleared 三列清空
  （补的：这一行只表示当前这一轮，历史在 platform_ops_log）。
- clear_write_pause（platform_ops.write_pause_clear）：未设上 409 STATE_CONFLICT
  （{"reason": "not_paused"}）；不判对账跑没跑完（补的：设计第 5 节解除的前提由管理员判断，
  人工模式下没有平台对账可跑，服务硬拦会让暂停解不开）；否则 paused 改为假，
  cleared 三列照写，set 三列保留。

两种都在同一事务里写一条运营日志（object_type tenant、object_id 为 tenant_id，补的；
before 与 after 为 {"paused"}），200 与写完之后读出的这个租户写入暂停的表示。
不改配额、发布记录与别的表：停写由 CORE-TASK-121 读 paused 实现。
"""

from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import insert, select, update

from app.api.errors import ApiError, invalid_request
from app.domain.requests import Actor
from app.models.catalog import NOW
from app.models.platform_ops import PlatformOpsLog, PlatformWritePause
from app.services import admin_queries
from app.services.admin_queries import WritePauseRecord
from app.services.idempotency import CommandResult, Execution
from app.services.stock import format_timestamp  # 同 app/api/catalog.py 的时间格式

# 操作类型（§7.1）。
WRITE_PAUSE_SET = "platform_ops.write_pause_set"
WRITE_PAUSE_CLEAR = "platform_ops.write_pause_clear"

# 运营日志的 action 与 object_type（§3.2）。
WRITE_PAUSE_SET_ACTION = "write_pause_set"
WRITE_PAUSE_CLEARED_ACTION = "write_pause_cleared"
TENANT = "tenant"

STATE_CONFLICT = "STATE_CONFLICT"
ALREADY_PAUSED = "already_paused"
NOT_PAUSED = "not_paused"
PAUSED = "paused"


@dataclass(frozen=True)
class WritePauseBody:
    """接口校验过的正文：去首尾空白后的 reason。"""

    reason: str


def _optional_timestamp(value: datetime | None) -> str | None:
    return None if value is None else format_timestamp(value)


def write_pause_representation(pause: WritePauseRecord) -> dict[str, Any]:
    """写入暂停的表示：键固定且都出现，不输出 credential_id。不读库。"""
    return {
        "paused": pause.paused,
        "set_actor_ref": pause.set_actor_ref,
        "set_at": _optional_timestamp(pause.set_at),
        "set_reason": pause.set_reason,
        "cleared_actor_ref": pause.cleared_actor_ref,
        "cleared_at": _optional_timestamp(pause.cleared_at),
        "cleared_reason": pause.cleared_reason,
    }


def _actor(execution: Execution) -> Actor:
    """后台执行器总带操作者（账号 ID 与断言的角色）。"""
    actor = execution.context.actor
    if actor is None:
        raise RuntimeError("a write pause command needs the actor")
    return actor


def _change(execution: Execution, reason: str, *, paused: bool) -> CommandResult:
    """把 paused 改成给定值；已是这个值时 409，不改、不写日志。"""
    connection = execution.connection
    context = execution.context
    actor = _actor(execution)
    tenant_id = context.tenant_id
    where = PlatformWritePause.tenant_id == tenant_id
    row = connection.execute(
        select(PlatformWritePause.paused).where(where).with_for_update()
    ).first()
    if row is None:
        raise invalid_request("the tenant has no platform channel")
    if bool(row.paused) == paused:
        if paused:
            message, details = "platform writes are already paused", {"reason": ALREADY_PAUSED}
        else:
            message, details = "platform writes are not paused", {"reason": NOT_PAUSED}
        raise ApiError(409, STATE_CONFLICT, message, details=details)
    if paused:
        values = {
            "set_credential_id": context.credential_id,
            "set_at": NOW,
            "set_reason": reason,
            "cleared_credential_id": None,
            "cleared_at": None,
            "cleared_reason": None,
        }
    else:
        values = {
            "cleared_credential_id": context.credential_id,
            "cleared_at": NOW,
            "cleared_reason": reason,
        }
    connection.execute(
        update(PlatformWritePause).where(where).values(paused=paused, updated_at=NOW, **values)
    )
    connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=tenant_id,
            action=WRITE_PAUSE_SET_ACTION if paused else WRITE_PAUSE_CLEARED_ACTION,
            object_type=TENANT,
            object_id=tenant_id,
            before={PAUSED: not paused},
            after={PAUSED: paused},
            reason=reason,
            credential_id=context.credential_id,
            actor_ref=actor.ref,
            actor_role=actor.role,
            request_id=context.request_id,
        )
    )
    # 同一事务里普通读，看得到本命令的写入。
    pause = admin_queries.read_write_pause(connection, tenant_id)
    return CommandResult(write_pause_representation(pause), 200)


def set_write_pause(execution: Execution, body: WritePauseBody) -> CommandResult:
    """设上自动写平台暂停（platform_ops.write_pause_set）：200 与写入暂停的表示。"""
    return _change(execution, body.reason, paused=True)


def clear_write_pause(execution: Execution, body: WritePauseBody) -> CommandResult:
    """解除自动写平台暂停（platform_ops.write_pause_clear）：200 与写入暂停的表示。"""
    return _change(execution, body.reason, paused=False)
