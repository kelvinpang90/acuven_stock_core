import ast
import dataclasses
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

from app.domain import platform_pull
from app.domain.platform_events import (
    CANCELLED,
    CREATED,
    READY_TO_SHIP,
    RETURN_REQUESTED,
    SHIPPED,
    parse_payload,
)
from app.domain.platform_pull import (
    PulledEvent,
    drop_before_takeover,
    format_platform_time,
    pull_window,
    snapshot_events,
)
from app.platforms.base import (
    NO_MODEL,
    Cancellation,
    CancellationLine,
    OrderLine,
    OrderSnapshot,
    Package,
    PackageLine,
)

CREATED_AT = datetime(2026, 12, 1, 9, 0, 0)
READY_AT = datetime(2026, 12, 1, 9, 5, 0, 120000)
CANCELLED_AT = datetime(2026, 12, 1, 9, 10, 0)
SHIPPED_AT_1 = datetime(2026, 12, 2, 8, 0, 0)
SHIPPED_AT_2 = datetime(2026, 12, 2, 8, 30, 0, 1)
RETURN_AT = datetime(2026, 12, 5, 12, 0, 0)


def snapshot(**changes) -> OrderSnapshot:
    """已下单、待发货、第 2 行取消 1 件（带 refund_id）、两个包裹、有退货申请。"""
    base = OrderSnapshot(
        platform_order_id="2612010ABCD",
        shop_id="123456",
        updated_at=RETURN_AT,
        created_at=CREATED_AT,
        ready_to_ship_at=READY_AT,
        return_requested_at=RETURN_AT,
        lines=(
            OrderLine("p1", "item-1", NO_MODEL, 2, 0),
            OrderLine("p2", "item-2", "model-2", 3, 1),
        ),
        cancellations=(Cancellation("R-1", CANCELLED_AT, (CancellationLine("p2", 1, 1),)),),
        packages=(
            Package("PKG-1", SHIPPED_AT_1, (PackageLine("p1", 2),)),
            Package("PKG-2", SHIPPED_AT_2, (PackageLine("p2", 2),)),
        ),
    )
    return dataclasses.replace(base, **changes)


def by_action(events, action):
    return [event for event in events if event.action == action]


class ImportsTest(unittest.TestCase):
    def test_module_has_no_io_imports(self):
        source = Path(platform_pull.__file__).read_text(encoding="utf-8")
        imported = set()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                imported.update(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                imported.add(node.module or "")
        stdlib = {"collections.abc", "datetime", "typing"}
        others = {name for name in imported if name not in stdlib}
        self.assertTrue(
            all(name.startswith("app.domain") or name == "app.platforms.base" for name in others),
            others,
        )
        self.assertFalse(any(name.startswith("app.api") for name in imported))


class FormatTest(unittest.TestCase):
    def test_microseconds_and_z(self):
        self.assertEqual(format_platform_time(READY_AT), "2026-12-01T09:05:00.120000Z")
        self.assertEqual(format_platform_time(CREATED_AT), "2026-12-01T09:00:00.000000Z")

    def test_aware_rejected(self):
        with self.assertRaises(ValueError):
            format_platform_time(CREATED_AT.replace(tzinfo=UTC))


class SnapshotEventsTest(unittest.TestCase):
    def test_full_snapshot(self):
        events = snapshot_events(snapshot())
        self.assertEqual(
            [event.action for event in events],
            [CREATED, READY_TO_SHIP, CANCELLED, SHIPPED, SHIPPED, RETURN_REQUESTED],
        )
        times = [CREATED_AT, READY_AT, CANCELLED_AT, SHIPPED_AT_1, SHIPPED_AT_2, RETURN_AT]
        for event, time in zip(events, times, strict=True):
            self.assertIsInstance(event, tuple)
            self.assertEqual(event.platform_line_id, "")
            self.assertEqual(event.event_key, format_platform_time(time))
            self.assertEqual(event.payload["platform_time"], event.event_key)
            parsed = parse_payload(event.action, event.payload)
            self.assertEqual(parsed.platform_time, time)

    def test_payload_shapes(self):
        events = snapshot_events(snapshot())
        created, ready, cancelled, shipped_1, shipped_2, requested = events
        self.assertEqual(
            created.payload["lines"],
            [
                {
                    "platform_line_id": "p1",
                    "platform_item_id": "item-1",
                    "platform_model_id": NO_MODEL,
                    "quantity": 2,
                },
                {
                    "platform_line_id": "p2",
                    "platform_item_id": "item-2",
                    "platform_model_id": "model-2",
                    "quantity": 3,
                },
            ],
        )
        self.assertEqual(ready.payload, {"platform_time": ready.event_key})
        self.assertEqual(requested.payload, {"platform_time": requested.event_key})
        self.assertEqual(shipped_1.payload["package_id"], "PKG-1")
        self.assertEqual(shipped_1.payload["lines"], [{"platform_line_id": "p1", "quantity": 2}])
        self.assertEqual(shipped_2.payload["package_id"], "PKG-2")
        self.assertEqual(shipped_2.payload["lines"], [{"platform_line_id": "p2", "quantity": 2}])
        self.assertEqual(cancelled.payload["refund_id"], "R-1")

    def test_same_result_twice(self):
        self.assertEqual(snapshot_events(snapshot()), snapshot_events(snapshot()))

    def test_missing_ready_time_skips_only_that_action(self):
        events = snapshot_events(snapshot(ready_to_ship_at=None))
        self.assertEqual(by_action(events, READY_TO_SHIP), [])
        self.assertEqual(len(events), 5)

    def test_missing_created_and_return_times(self):
        events = snapshot_events(snapshot(created_at=None, return_requested_at=None))
        self.assertEqual(
            [event.action for event in events], [READY_TO_SHIP, CANCELLED, SHIPPED, SHIPPED]
        )

    def test_cancellation_with_refund_id(self):
        [event] = by_action(snapshot_events(snapshot()), CANCELLED)
        self.assertEqual(
            event.payload,
            {
                "refund_id": "R-1",
                "lines": [{"platform_line_id": "p2", "cancelled_total": 1, "quantity": 1}],
                "platform_time": format_platform_time(CANCELLED_AT),
            },
        )
        parsed = parse_payload(CANCELLED, event.payload)
        self.assertEqual(parsed.lines[0].quantity, 1)

    def test_cancellation_without_refund_id(self):
        cancellation = Cancellation(
            None,
            CANCELLED_AT,
            (CancellationLine("p1", 2, 2), CancellationLine("p2", 1, 1)),
        )
        [event] = by_action(snapshot_events(snapshot(cancellations=(cancellation,))), CANCELLED)
        self.assertEqual(
            event.payload,
            {
                "lines": [
                    {"platform_line_id": "p1", "cancelled_total": 2},
                    {"platform_line_id": "p2", "cancelled_total": 1},
                ],
                "platform_time": format_platform_time(CANCELLED_AT),
            },
        )
        parsed = parse_payload(CANCELLED, event.payload)
        self.assertIsNone(parsed.refund_id)
        self.assertTrue(all(line.quantity is None for line in parsed.lines))

    def test_each_cancellation_one_event(self):
        second = Cancellation("R-2", RETURN_AT, (CancellationLine("p2", 1, 2),))
        events = snapshot_events(snapshot(cancellations=snapshot().cancellations + (second,)))
        cancelled = by_action(events, CANCELLED)
        self.assertEqual([event.payload["refund_id"] for event in cancelled], ["R-1", "R-2"])

    def test_invalid_payload_rejected(self):
        cases = {
            "created quantity 0": snapshot(lines=(OrderLine("p1", "item-1", NO_MODEL, 0, 0),)),
            "created without lines": snapshot(lines=()),
            "package without lines": snapshot(packages=(Package("PKG-1", SHIPPED_AT_1, ()),)),
            "refund quantity 0": snapshot(
                cancellations=(Cancellation("R-1", CANCELLED_AT, (CancellationLine("p2", 0, 1),)),)
            ),
            "empty package id": snapshot(
                packages=(Package("", SHIPPED_AT_1, (PackageLine("p1", 1),)),)
            ),
            "year out of range": snapshot(created_at=datetime(9999, 1, 1)),
            "aware time": snapshot(ready_to_ship_at=READY_AT.replace(tzinfo=UTC)),
        }
        for name, case in cases.items():
            with self.subTest(name), self.assertRaises(ValueError):
                snapshot_events(case)


def event_at(time: datetime) -> PulledEvent:
    text = format_platform_time(time)
    return PulledEvent("", READY_TO_SHIP, text, {"platform_time": text})


class DropBeforeTakeoverTest(unittest.TestCase):
    def test_none_returns_as_is(self):
        events = snapshot_events(snapshot())
        self.assertEqual(drop_before_takeover(events, None), events)

    def test_earlier_dropped_equal_kept(self):
        takeover = datetime(2026, 12, 1, 9, 5, 0, 120000)
        early = event_at(takeover - timedelta(microseconds=1))
        equal = event_at(takeover)
        late = event_at(takeover + timedelta(seconds=1))
        self.assertEqual(drop_before_takeover([early, equal, late], takeover), [equal, late])

    def test_snapshot_events(self):
        events = snapshot_events(snapshot())
        kept = drop_before_takeover(events, SHIPPED_AT_1)
        self.assertEqual([event.action for event in kept], [SHIPPED, SHIPPED, RETURN_REQUESTED])

    def test_aware_takeover_rejected(self):
        with self.assertRaises(ValueError):
            drop_before_takeover([], CREATED_AT.replace(tzinfo=UTC))


NOW = datetime(2026, 12, 8, 12, 0, 0)
MINUTE = timedelta(minutes=1)


class PullWindowTest(unittest.TestCase):
    def test_cursor_first(self):
        cursor = NOW - timedelta(hours=1)
        takeover = NOW - timedelta(hours=2)
        self.assertEqual(pull_window(cursor, takeover, NOW), (cursor, NOW - MINUTE, False))

    def test_takeover_when_no_cursor(self):
        takeover = NOW - timedelta(hours=2)
        self.assertEqual(pull_window(None, takeover, NOW), (takeover, NOW - MINUTE, False))

    def test_both_empty_twelve_hours_back(self):
        self.assertEqual(
            pull_window(None, None, NOW), (NOW - timedelta(hours=12), NOW - MINUTE, False)
        )

    def test_zero_lag_ends_at_now(self):
        cursor = NOW - timedelta(hours=1)
        self.assertEqual(pull_window(cursor, None, NOW, lag=timedelta(0)), (cursor, NOW, False))

    def test_truncated_by_max_span(self):
        cursor = NOW - timedelta(days=3)
        self.assertEqual(
            pull_window(cursor, None, NOW), (cursor, cursor + timedelta(hours=24), True)
        )
        self.assertEqual(
            pull_window(cursor, None, NOW, max_span=timedelta(hours=1)),
            (cursor, cursor + timedelta(hours=1), True),
        )

    def test_exactly_max_span_not_truncated(self):
        cursor = NOW - MINUTE - timedelta(hours=24)
        self.assertEqual(pull_window(cursor, None, NOW), (cursor, NOW - MINUTE, False))

    def test_start_not_before_end_is_none(self):
        self.assertIsNone(pull_window(NOW - MINUTE, None, NOW))
        self.assertIsNone(pull_window(NOW, None, NOW))
        self.assertIsNone(pull_window(None, NOW + MINUTE, NOW, lag=timedelta(0)))

    def test_aware_rejected(self):
        aware = NOW.replace(tzinfo=UTC)
        cases = {
            "now": (None, None, aware),
            "cursor": (aware, None, NOW),
            "takeover_at": (None, aware, NOW),
            "takeover_at with cursor": (NOW - timedelta(hours=1), aware, NOW),
        }
        for name, args in cases.items():
            with self.subTest(name), self.assertRaises(ValueError):
                pull_window(*args)

    def test_invalid_lag_and_span(self):
        with self.assertRaises(ValueError):
            pull_window(None, None, NOW, lag=-MINUTE)
        with self.assertRaises(ValueError):
            pull_window(None, None, NOW, max_span=timedelta(0))


if __name__ == "__main__":
    unittest.main()
