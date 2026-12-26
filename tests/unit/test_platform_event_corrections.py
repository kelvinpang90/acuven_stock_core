import ast
import unittest
from pathlib import Path

from app.domain import platform_events
from app.domain.platform_events import (
    ALREADY_CORRECTED,
    ATTENTION_CLEARED,
    CANCELLED,
    COMMITTED,
    CORRECTABLE_ACTIONS,
    CREATED,
    HELD,
    NOT_COMMITTED,
    NOT_CORRECTABLE,
    READY_TO_SHIP,
    RETURN_RECEIVED,
    SHIPPED,
    UNPAID,
    correction_conflict,
    repeats_corrected,
)

CORRECTION_ROW_ID = "evt_01JD0000000000000000000002"


class ImportsTest(unittest.TestCase):
    def test_module_imports_only_pure_stdlib(self):
        source = Path(platform_events.__file__).read_text(encoding="utf-8")
        imported = set()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                imported.update(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                imported.add(node.module or "")
        pure = {"collections.abc", "dataclasses", "datetime", "enum", "hashlib", "re", "typing"}
        self.assertLessEqual(imported, pure)


class ConstantsTest(unittest.TestCase):
    def test_values(self):
        self.assertEqual(CORRECTABLE_ACTIONS, ("shipped", "cancelled", "return_received"))
        self.assertEqual(NOT_COMMITTED, "not_committed")
        self.assertEqual(ATTENTION_CLEARED, "attention_cleared")
        self.assertEqual(NOT_CORRECTABLE, "not_correctable")
        self.assertEqual(ALREADY_CORRECTED, "already_corrected")


def conflict(**overrides):
    arguments = {
        "stage": COMMITTED,
        "attention": "BUSINESS_REF_CONFLICT",
        "target_found": True,
        "target_action": SHIPPED,
        "target_result": "attention",
        "corrected_by": None,
    }
    arguments.update(overrides)
    return correction_conflict(**arguments)


class CorrectionConflictTest(unittest.TestCase):
    def test_all_met(self):
        self.assertIsNone(conflict())
        for action in CORRECTABLE_ACTIONS:
            self.assertIsNone(conflict(target_action=action))

    def test_not_committed(self):
        for stage in (UNPAID, HELD, CANCELLED):
            self.assertEqual(conflict(stage=stage), NOT_COMMITTED)

    def test_attention_cleared(self):
        self.assertEqual(conflict(attention=None), ATTENTION_CLEARED)
        self.assertEqual(conflict(attention=""), ATTENTION_CLEARED)

    def test_target_not_found(self):
        self.assertEqual(
            conflict(target_found=False, target_action=None, target_result=None),
            NOT_CORRECTABLE,
        )

    def test_already_corrected(self):
        self.assertEqual(conflict(corrected_by=CORRECTION_ROW_ID), ALREADY_CORRECTED)

    def test_target_result_not_attention(self):
        for result in ("applied", "ignored", "held"):
            self.assertEqual(conflict(target_result=result), NOT_CORRECTABLE, result)

    def test_target_action_not_correctable(self):
        for action in (CREATED, READY_TO_SHIP):
            self.assertEqual(conflict(target_action=action), NOT_CORRECTABLE, action)

    def test_first_unmet_wins(self):
        self.assertEqual(
            conflict(
                stage=HELD,
                attention=None,
                target_found=False,
                target_action=None,
                target_result=None,
                corrected_by=CORRECTION_ROW_ID,
            ),
            NOT_COMMITTED,
        )
        self.assertEqual(
            conflict(attention=None, target_result="applied", corrected_by=CORRECTION_ROW_ID),
            ATTENTION_CLEARED,
        )
        self.assertEqual(
            conflict(target_action=CREATED, corrected_by=CORRECTION_ROW_ID),
            NOT_CORRECTABLE,
        )

    def test_unknown_stage(self):
        for stage in ("paid", None, ""):
            with self.assertRaises(ValueError):
                conflict(stage=stage)


SHIPPED_PAYLOAD = {
    "platform_time": "2026-12-01T08:00:00Z",
    "package_id": "PKG1",
    "lines": [
        {"platform_line_id": "A", "quantity": 2},
        {"platform_line_id": "B", "quantity": 1},
    ],
}


def shipped(**overrides):
    payload = {**SHIPPED_PAYLOAD, "lines": [dict(line) for line in SHIPPED_PAYLOAD["lines"]]}
    payload.update(overrides)
    return payload


class RepeatsCorrectedTest(unittest.TestCase):
    def test_shipped_differs_only_in_platform_time(self):
        again = shipped(platform_time="2026-12-02T09:30:00.123Z")
        self.assertTrue(repeats_corrected(SHIPPED, again, [shipped()]))
        without_time = shipped()
        del without_time["platform_time"]
        self.assertTrue(repeats_corrected(SHIPPED, without_time, [shipped()]))
        self.assertTrue(repeats_corrected(SHIPPED, shipped(), [without_time]))

    def test_matches_any_corrected(self):
        other = shipped(package_id="PKG2")
        self.assertTrue(repeats_corrected(SHIPPED, shipped(), [other, shipped()]))

    def test_quantity_differs(self):
        corrected = shipped()
        corrected["lines"][0]["quantity"] = 3
        self.assertFalse(repeats_corrected(SHIPPED, shipped(), [corrected]))

    def test_line_order_differs(self):
        corrected = shipped(lines=list(reversed(SHIPPED_PAYLOAD["lines"])))
        self.assertFalse(repeats_corrected(SHIPPED, shipped(), [corrected]))

    def test_package_id_differs(self):
        self.assertFalse(repeats_corrected(SHIPPED, shipped(), [shipped(package_id="PKG2")]))

    def test_no_document_id(self):
        payload = shipped()
        del payload["package_id"]
        self.assertFalse(repeats_corrected(SHIPPED, payload, [dict(payload)]))
        self.assertFalse(
            repeats_corrected(SHIPPED, shipped(package_id=None), [shipped(package_id=None)])
        )

    def test_corrected_is_manual_no_id_cancel(self):
        manual = {
            "platform_time": "2026-12-01T08:00:00Z",
            "lines": [{"platform_line_id": "A", "cancelled_total": 1, "quantity": 1}],
        }
        self.assertFalse(repeats_corrected(CANCELLED, dict(manual), [manual]))
        self.assertFalse(repeats_corrected(CANCELLED, {**manual, "refund_id": "R1"}, [manual]))

    def test_refund_cancel(self):
        corrected = {
            "platform_time": "2026-12-01T08:00:00Z",
            "refund_id": "R1",
            "lines": [{"platform_line_id": "A", "cancelled_total": 1, "quantity": 1}],
        }
        again = {**corrected, "platform_time": "2026-12-03T00:00:00Z"}
        self.assertTrue(repeats_corrected(CANCELLED, again, [corrected]))

    def test_return_received(self):
        corrected = {
            "return_id": "X1",
            "lines": [{"platform_line_id": "A", "sellable_quantity": 1, "unsellable_quantity": 0}],
        }
        again = {**corrected, "platform_time": "2026-12-03T00:00:00Z"}
        self.assertTrue(repeats_corrected(RETURN_RECEIVED, again, [corrected]))

    def test_other_actions(self):
        created = {
            "lines": [
                {
                    "platform_line_id": "A",
                    "platform_item_id": "I",
                    "platform_model_id": "M",
                    "quantity": 1,
                }
            ]
        }
        self.assertFalse(repeats_corrected(CREATED, created, [dict(created)]))
        status = {"platform_time": "2026-12-01T08:00:00Z"}
        self.assertFalse(repeats_corrected(READY_TO_SHIP, status, [dict(status)]))

    def test_no_corrected(self):
        self.assertFalse(repeats_corrected(SHIPPED, shipped(), []))


if __name__ == "__main__":
    unittest.main()
