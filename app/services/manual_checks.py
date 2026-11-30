"""记人工核对（契约 §3.2 的 manual_checks、platform_ops_log 与人工核对逾期规则，Q-99；
§8.6 第 2 条的运营操作，0.22）。

命令只给后台用；接口在 app/api/admin_platform_ops.py，
经后台执行器 run_admin 调这里的命令体：

    run_admin(
        request,
        context,  # 入口与池为 None
        MANUAL_CHECKS_CREATE,
        lambda execution: record_manual_check(execution, body),
        body=parsed_body,
    )

命令体在执行器已开的事务里、用 execution.connection 运行，自己不开、不提交、不回滚事务。
正文已由接口校验并预检过：入口是本租户 active 的 platform 入口，checked_from 早于
checked_until，两个时间不早于 2000-01-01T00:00:00Z，checked_until 不晚于数据库当前时间
（数据库时间只往前走，命令体不再判）。

事务里 FOR SHARE 读这个入口行，防它在预检之后被删改；
不再是本租户 active 的 platform 入口时（预检之后被停用的竞态）409 STATE_CONFLICT，
details 为 {"reason": "channel_not_active"}。
之后写一行 manual_checks（mck 前缀）与一条 manual_check_recorded 运营日志（object_type 为
channel，before 为空，after 为 channel_id、checked_from、checked_until 与
found_discrepancy，reason 为空），操作主体列都取上下文，与幂等记录同一事务；
201 与人工核对的表示。
"""

from dataclasses import dataclass, fields
from datetime import datetime
from typing import Any

from sqlalchemy import Connection, insert, select

from app.api.errors import ApiError
from app.domain.catalog import ACTIVE
from app.domain.channels import PLATFORM
from app.domain.ids import new_id
from app.domain.requests import Actor
from app.models.inventory import SalesChannel
from app.models.platform_ops import ManualCheck, PlatformOpsLog
from app.services.idempotency import CommandResult, Execution
from app.services.stock import format_timestamp  # 同 app/api/catalog.py 的时间格式

# 操作类型（§7.1）。
MANUAL_CHECKS_CREATE = "manual_checks.create"

MANUAL_CHECK_ID_PREFIX = "mck"
MANUAL_CHECK_RECORDED = "manual_check_recorded"
CHANNEL = "channel"

STATE_CONFLICT = "STATE_CONFLICT"
CHANNEL_NOT_ACTIVE = "channel_not_active"


# --- 正文与读出的行 ---


@dataclass(frozen=True)
class ManualCheckBody:
    """接口校验过的正文；时间是 UTC、不带时区的 datetime（微秒精度）。"""

    channel_id: str
    checked_from: datetime
    checked_until: datetime
    found_discrepancy: bool
    note: str | None


@dataclass(frozen=True)
class ManualCheckRecord:
    """manual_checks 的一行（表示要用的列）。"""

    manual_check_id: str
    channel_id: str
    checked_from: datetime
    checked_until: datetime
    found_discrepancy: bool
    note: str | None
    actor_ref: str | None
    actor_role: str | None
    created_at: datetime


MANUAL_CHECK_COLUMNS = tuple(
    getattr(ManualCheck, field.name) for field in fields(ManualCheckRecord)
)


def manual_check_record(row) -> ManualCheckRecord:
    """一行读出的映射换成记录；found_discrepancy 在 MySQL 里是 TINYINT，转成布尔。"""
    values = dict(row)
    values["found_discrepancy"] = bool(values["found_discrepancy"])
    return ManualCheckRecord(**values)


def manual_check_representation(check: ManualCheckRecord) -> dict[str, Any]:
    """人工核对的表示：键固定且都出现。不读库。"""
    return {
        "manual_check_id": check.manual_check_id,
        "channel_id": check.channel_id,
        "checked_from": format_timestamp(check.checked_from),
        "checked_until": format_timestamp(check.checked_until),
        "found_discrepancy": check.found_discrepancy,
        "note": check.note,
        "actor_ref": check.actor_ref,
        "actor_role": check.actor_role,
        "created_at": format_timestamp(check.created_at),
    }


def read_manual_check(
    connection: Connection, tenant_id: str, manual_check_id: str
) -> ManualCheckRecord | None:
    """普通读按租户读一次人工核对；不存在或属于别的租户为 None。"""
    statement = select(*MANUAL_CHECK_COLUMNS).where(
        ManualCheck.tenant_id == tenant_id, ManualCheck.manual_check_id == manual_check_id
    )
    row = connection.execute(statement).mappings().first()
    return None if row is None else manual_check_record(row)


# --- 命令体 ---


def _actor(execution: Execution) -> Actor:
    """后台执行器总带操作者（账号 ID 与断言的角色）。"""
    actor = execution.context.actor
    if actor is None:
        raise RuntimeError("a manual check needs the actor")
    return actor


def _share_channel(execution: Execution, channel_id: str):
    """FOR SHARE 读本租户的这个入口行；不存在或属于别的租户为 None。"""
    statement = (
        select(SalesChannel.kind, SalesChannel.status)
        .where(
            SalesChannel.tenant_id == execution.context.tenant_id,
            SalesChannel.channel_id == channel_id,
        )
        .with_for_update(read=True)
    )
    return execution.connection.execute(statement).first()


def record_manual_check(execution: Execution, body: ManualCheckBody) -> CommandResult:
    """记一次人工核对（manual_checks.create）：201 与这一行的表示。"""
    channel = _share_channel(execution, body.channel_id)
    if channel is None or channel.kind != PLATFORM or channel.status != ACTIVE:
        details = {"reason": CHANNEL_NOT_ACTIVE}
        raise ApiError(
            409, STATE_CONFLICT, "the channel is not an active platform channel", details=details
        )

    connection = execution.connection
    context = execution.context
    actor = _actor(execution)
    operator = {
        "credential_id": context.credential_id,
        "actor_ref": actor.ref,
        "actor_role": actor.role,
        "request_id": context.request_id,
    }
    manual_check_id = new_id(MANUAL_CHECK_ID_PREFIX)
    connection.execute(
        insert(ManualCheck).values(
            manual_check_id=manual_check_id,
            tenant_id=context.tenant_id,
            channel_id=body.channel_id,
            checked_from=body.checked_from,
            checked_until=body.checked_until,
            found_discrepancy=body.found_discrepancy,
            note=body.note,
            **operator,
        )
    )
    connection.execute(
        insert(PlatformOpsLog).values(
            tenant_id=context.tenant_id,
            action=MANUAL_CHECK_RECORDED,
            object_type=CHANNEL,
            object_id=body.channel_id,
            before=None,
            after={
                "channel_id": body.channel_id,
                "checked_from": format_timestamp(body.checked_from),
                "checked_until": format_timestamp(body.checked_until),
                "found_discrepancy": body.found_discrepancy,
            },
            reason=None,
            **operator,
        )
    )
    # 同一事务里普通读，看得到本命令的写入（created_at 取数据库默认值）。
    check = read_manual_check(connection, context.tenant_id, manual_check_id)
    return CommandResult(manual_check_representation(check), 201)
