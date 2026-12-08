"""补拉不碰数据库的规则（docs/PLATFORM_CHANNELS.md 第 3 节、6.2 第 5 条、第 10 节，契约 §5.10）。

订单快照拆成通用动作、丢掉接管点之前的动作、算补拉区间。调平台、写收件箱与推游标
由补拉作业做（CORE-TASK-118）；单据 ID 拼进 event_key 由 record_auto_event 做。
时间都是不带时区的 UTC datetime。
"""

from collections.abc import Iterable
from datetime import datetime, timedelta
from typing import NamedTuple

from app.domain.platform_events import (
    CANCELLED,
    CANCELLED_TOTAL,
    CREATED,
    LINES,
    PACKAGE_ID,
    PLATFORM_ITEM_ID,
    PLATFORM_LINE_ID,
    PLATFORM_MODEL_ID,
    PLATFORM_TIME,
    QUANTITY,
    READY_TO_SHIP,
    REFUND_ID,
    RETURN_REQUESTED,
    SHIPPED,
    parse_payload,
    parse_platform_time,
)
from app.platforms.base import Cancellation, OrderSnapshot, Package

# 游标与接管点都没有时向前补拉的长度：人工核对的逾期上限（契约 §3.2；补的）。
DEFAULT_LOOKBACK = timedelta(hours=12)
# 终点留的余量，免得拉到平台还没写完的更新（补的）。
DEFAULT_LAG = timedelta(minutes=1)
# 一轮最长的区间，剩下的下一轮再拉（设计第 3 节）。
DEFAULT_MAX_SPAN = timedelta(hours=24)


class PulledEvent(NamedTuple):
    platform_line_id: str  # 补拉拆出的动作都是订单级，行在 payload 里，为空串
    action: str
    event_key: str  # 平台记录的这个状态的时间
    payload: dict


def _naive(value, field: str) -> datetime:
    if not isinstance(value, datetime) or value.tzinfo is not None:
        raise ValueError(f"{field} must be a naive UTC datetime")
    return value


def format_platform_time(value: datetime) -> str:
    """YYYY-MM-DDTHH:MM:SS.ffffffZ（RFC 3339，固定 6 位小数秒）。"""
    value = _naive(value, PLATFORM_TIME)
    return (
        f"{value.year:04d}-{value.month:02d}-{value.day:02d}"
        f"T{value.hour:02d}:{value.minute:02d}:{value.second:02d}.{value.microsecond:06d}Z"
    )


def _event(action: str, platform_time: datetime, payload: dict) -> PulledEvent:
    """补上平台时间，用 parse_payload 校验；不合格是适配器的缺陷，抛 ValueError。"""
    text = format_platform_time(platform_time)
    payload = {**payload, PLATFORM_TIME: text}
    parse_payload(action, payload)
    return PulledEvent("", action, text, payload)


def _cancelled(cancellation: Cancellation) -> PulledEvent:
    with_quantity = cancellation.refund_id is not None
    lines = []
    for line in cancellation.lines:
        item = {PLATFORM_LINE_ID: line.platform_line_id, CANCELLED_TOTAL: line.cancelled_total}
        if with_quantity:
            item[QUANTITY] = line.quantity
        lines.append(item)
    payload: dict = {LINES: lines}
    if with_quantity:
        payload[REFUND_ID] = cancellation.refund_id
    return _event(CANCELLED, cancellation.platform_time, payload)


def _shipped(package: Package) -> PulledEvent:
    lines = [
        {PLATFORM_LINE_ID: line.platform_line_id, QUANTITY: line.quantity} for line in package.lines
    ]
    return _event(SHIPPED, package.platform_time, {PACKAGE_ID: package.package_id, LINES: lines})


def snapshot_events(snapshot: OrderSnapshot) -> list[PulledEvent]:
    """按快照当前的状态拆出的动作：created、ready_to_ship、每次取消、每个包裹、return_requested。

    快照缺某个状态的时间时这个动作不拆（没有稳定的 event_key，下一次补拉再看）。
    拆出的 payload 不合格或时间带时区时抛 ValueError（调用方记日志、跳过这个订单）。
    """
    events = []
    if snapshot.created_at is not None:
        lines = [
            {
                PLATFORM_LINE_ID: line.platform_line_id,
                PLATFORM_ITEM_ID: line.platform_item_id,
                PLATFORM_MODEL_ID: line.platform_model_id,
                QUANTITY: line.quantity,
            }
            for line in snapshot.lines
        ]
        events.append(_event(CREATED, snapshot.created_at, {LINES: lines}))
    if snapshot.ready_to_ship_at is not None:
        events.append(_event(READY_TO_SHIP, snapshot.ready_to_ship_at, {}))
    events.extend(_cancelled(cancellation) for cancellation in snapshot.cancellations)
    events.extend(_shipped(package) for package in snapshot.packages)
    if snapshot.return_requested_at is not None:
        events.append(_event(RETURN_REQUESTED, snapshot.return_requested_at, {}))
    return events


def drop_before_takeover(
    events: Iterable[PulledEvent], takeover_at: datetime | None
) -> list[PulledEvent]:
    """丢掉平台时间早于接管点的动作，等于的与没有平台时间的保留；接管点为空时原样返回。"""
    events = list(events)
    if takeover_at is None:
        return events
    takeover_at = _naive(takeover_at, "takeover_at")
    return [
        event
        for event in events
        if PLATFORM_TIME not in event.payload
        or parse_platform_time(event.payload[PLATFORM_TIME]) >= takeover_at
    ]


def pull_window(
    cursor: datetime | None,
    takeover_at: datetime | None,
    now: datetime,
    *,
    lag: timedelta = DEFAULT_LAG,
    max_span: timedelta = DEFAULT_MAX_SPAN,
) -> tuple[datetime, datetime, bool] | None:
    """补拉区间 (起点, 终点, truncated)，左闭右开；起点不早于终点时为 None。

    起点为 cursor，没有取 takeover_at，都没有取 now 减 12 小时；终点为 now 减 lag，
    长于 max_span 时截到起点加 max_span、truncated 为真。
    """
    now = _naive(now, "now")
    if cursor is not None:
        cursor = _naive(cursor, "cursor")
    if takeover_at is not None:
        takeover_at = _naive(takeover_at, "takeover_at")
    if cursor is not None:
        start = cursor
    elif takeover_at is not None:
        start = takeover_at
    else:
        start = now - DEFAULT_LOOKBACK
    if not isinstance(lag, timedelta) or lag < timedelta(0):
        raise ValueError("lag must be a non-negative timedelta")
    if not isinstance(max_span, timedelta) or max_span <= timedelta(0):
        raise ValueError("max_span must be a positive timedelta")
    end = now - lag
    if start >= end:
        return None
    if end - start > max_span:
        return start, start + max_span, True
    return start, end, False
