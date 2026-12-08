"""记严重告警（契约 0.22 §3.2 的 platform_alerts，docs/PLATFORM_CHANNELS.md 第 7、8 节）。

record_alert 在调用方的事务里写一行，不开、不提交事务。发送相关的列（first_sent_at、
last_notified_at、notify_count）留空或取默认值，由推送作业（CORE-TASK-124）写。

去重（补的）：同一个 kind、同一组对象（channel_id、sku_id、
platform_order_row_id 三列逐一相等，都为空也算相等）已有未确认的告警时不再写，
返回那一条的 ID；同一个问题不刷屏，重复提醒由推送作业每 15 分钟做。
去重是普通读、不加锁：两个作业同时记同一个问题可能各写一条，只是多一条提醒，接受。

detail 只放 ID、件数与错误码，不放令牌、平台返回的原文与顾客资料；由调用方保证。
"""

from typing import Any

from sqlalchemy import Connection, insert, select

from app.domain.ids import new_id
from app.domain.platform_auth import ALERT_KINDS
from app.models.platform_ops import PlatformAlert

ALERT_ID_PREFIX = "alr"
AUTH_FAILED = "auth_failed"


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
