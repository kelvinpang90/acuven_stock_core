import ast
import base64
import hashlib
import hmac
import re
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

from app.domain import platform_auth
from app.domain.platform_auth import (
    ALERT_KINDS,
    CAPABILITIES,
    JOB_INTERVALS,
    PLATFORM_JOBS,
    REFRESH_AHEAD,
    STATE_TTL,
    auto_sync_allowed,
    backoff_minutes,
    check_state,
    derive_state,
    job_lock_name,
    normalize_capabilities,
    parse_master_key,
    pull_allowed,
    readback_allowed,
    state_hash,
)

KEY = bytes(range(32))
OTHER_KEY = bytes(range(1, 33))
NOW = datetime(2026, 12, 8, 10, 0, tzinfo=UTC)


class ModuleTest(unittest.TestCase):
    def test_module_imports_only_pure_stdlib_and_domain_modules(self):
        source = Path(platform_auth.__file__).read_text(encoding="utf-8")
        stdlib = set()
        domain = set()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [node.module or ""]
            else:
                continue
            for name in names:
                if name.split(".")[0] == "app":
                    domain.add(name)
                else:
                    stdlib.add(name.split(".")[0])
        allowed = {
            "base64",
            "binascii",
            "collections",
            "dataclasses",
            "datetime",
            "hashlib",
            "hmac",
            "typing",
        }
        self.assertTrue(stdlib <= allowed, stdlib)
        self.assertTrue(all(name.startswith("app.domain.") for name in domain), domain)
        self.assertNotIn("app.domain.platform_cipher", domain)
        self.assertNotIn("cryptography", stdlib)


class MasterKeyTest(unittest.TestCase):
    ENCODED = base64.b64encode(KEY).decode("ascii")

    def test_32_bytes_with_or_without_a_trailing_newline(self):
        self.assertEqual(parse_master_key(self.ENCODED), KEY)
        self.assertEqual(parse_master_key(self.ENCODED + "\n"), KEY)
        self.assertEqual(parse_master_key(self.ENCODED + "\r\n"), KEY)

    def test_empty_or_only_newlines_is_not_configured(self):
        self.assertIsNone(parse_master_key(""))
        self.assertIsNone(parse_master_key("\n"))
        self.assertIsNone(parse_master_key("\r\n"))

    def test_wrong_lengths_and_non_base64_are_rejected_without_the_input(self):
        cases = [
            base64.b64encode(b"k" * 31).decode("ascii"),
            base64.b64encode(b"k" * 33).decode("ascii"),
            "not base64 at all!!",
            self.ENCODED.replace("A", "-"),
            # URL 安全的字母表不是标准 base64。
            base64.urlsafe_b64encode(b"\xff" * 32).decode("ascii"),
            " " + self.ENCODED,
        ]
        for text in cases:
            with self.subTest(text=text), self.assertRaises(ValueError) as caught:
                parse_master_key(text)
            self.assertNotIn(text.strip(), str(caught.exception))
            self.assertIsNone(caught.exception.__cause__)


class StateTest(unittest.TestCase):
    def test_derive_state_is_the_hmac_of_the_row_id(self):
        expected = hmac.new(KEY, b"oauth_state\nabc123", hashlib.sha256).digest()
        state = derive_state(KEY, "abc123")
        self.assertEqual(base64.urlsafe_b64decode(state + "="), expected)

    def test_same_inputs_give_the_same_state(self):
        self.assertEqual(derive_state(KEY, "abc123"), derive_state(KEY, "abc123"))

    def test_another_key_or_row_id_gives_another_state(self):
        state = derive_state(KEY, "abc123")
        self.assertNotEqual(derive_state(OTHER_KEY, "abc123"), state)
        self.assertNotEqual(derive_state(KEY, "abc124"), state)

    def test_state_is_43_url_safe_characters(self):
        for row_id in ("abc123", "01JZZZZZZZZZZZZZZZZZZZZZZZ", "x"):
            state = derive_state(KEY, row_id)
            self.assertEqual(len(state), 43)
            self.assertRegex(state, re.compile(r"\A[A-Za-z0-9_-]{43}\Z"))

    def test_state_hash_is_lowercase_sha256_hex(self):
        state = derive_state(KEY, "abc123")
        self.assertEqual(state_hash(state), hashlib.sha256(state.encode("utf-8")).hexdigest())
        self.assertRegex(state_hash(state), r"\A[0-9a-f]{64}\Z")

    def test_state_ttl_is_10_minutes(self):
        self.assertEqual(STATE_TTL, timedelta(minutes=10))


def state_row(platform="shopee", expires_at=NOW + timedelta(minutes=5), used_at=None):
    return SimpleNamespace(platform=platform, expires_at=expires_at, used_at=used_at)


class CheckStateTest(unittest.TestCase):
    def check(self, row):
        return check_state(row, platform="shopee", now=NOW)

    def test_ok(self):
        self.assertEqual(self.check(state_row()), "ok")

    def test_unknown(self):
        self.assertEqual(self.check(None), "unknown")

    def test_used(self):
        self.assertEqual(self.check(state_row(used_at=NOW - timedelta(minutes=1))), "used")

    def test_expired(self):
        self.assertEqual(self.check(state_row(expires_at=NOW - timedelta(seconds=1))), "expired")

    def test_platform_mismatch(self):
        self.assertEqual(self.check(state_row(platform="tiktok_shop")), "platform_mismatch")

    def test_expired_at_exactly_expires_at(self):
        self.assertEqual(self.check(state_row(expires_at=NOW)), "expired")
        self.assertEqual(self.check(state_row(expires_at=NOW + timedelta(microseconds=1))), "ok")

    def test_used_and_expired_reports_used(self):
        row = state_row(expires_at=NOW - timedelta(minutes=1), used_at=NOW - timedelta(minutes=2))
        self.assertEqual(self.check(row), "used")

    def test_expired_and_mismatched_reports_expired(self):
        row = state_row(platform="tiktok_shop", expires_at=NOW)
        self.assertEqual(self.check(row), "expired")


ALL_AVAILABLE = dict.fromkeys(CAPABILITIES, "available")


class CapabilitiesTest(unittest.TestCase):
    def test_the_five_capabilities(self):
        self.assertEqual(
            CAPABILITIES, ("read_models", "read_stock", "write_stock", "read_orders", "webhook")
        )

    def test_missing_keys_become_unavailable(self):
        self.assertEqual(
            normalize_capabilities({"write_stock": "available", "webhook": "pending"}),
            {
                "read_models": "unavailable",
                "read_stock": "unavailable",
                "write_stock": "available",
                "read_orders": "unavailable",
                "webhook": "pending",
            },
        )
        self.assertEqual(normalize_capabilities({}), dict.fromkeys(CAPABILITIES, "unavailable"))

    def test_returns_a_new_dict(self):
        value = dict(ALL_AVAILABLE)
        normalized = normalize_capabilities(value)
        self.assertEqual(normalized, value)
        self.assertIsNot(normalized, value)
        self.assertEqual(list(normalized), list(CAPABILITIES))

    def test_extra_keys_are_rejected(self):
        with self.assertRaises(ValueError):
            normalize_capabilities({**ALL_AVAILABLE, "write_orders": "available"})

    def test_invalid_values_are_rejected(self):
        for item in ("approved", "Available", "", None, True, 1):
            with self.subTest(item=item), self.assertRaises(ValueError):
                normalize_capabilities({"read_stock": item})

    def test_non_dicts_are_rejected(self):
        for value in (None, [], "read_stock", [("read_stock", "available")]):
            with self.subTest(value=value), self.assertRaises(ValueError):
                normalize_capabilities(value)


def without(capability, value="pending"):
    return {**ALL_AVAILABLE, capability: value}


class AllowedTest(unittest.TestCase):
    def test_auto_sync(self):
        self.assertTrue(auto_sync_allowed("auto", "active", ALL_AVAILABLE))
        self.assertFalse(auto_sync_allowed("manual", "active", ALL_AVAILABLE))
        self.assertFalse(auto_sync_allowed("auto", "auth_failed", ALL_AVAILABLE))
        self.assertFalse(auto_sync_allowed("auto", "active", without("write_stock")))
        self.assertFalse(auto_sync_allowed("auto", "active", without("read_orders")))

    def test_auto_sync_needs_neither_webhook_nor_reads_of_models_or_stock(self):
        capabilities = {"write_stock": "available", "read_orders": "available"}
        self.assertTrue(auto_sync_allowed("auto", "active", normalize_capabilities(capabilities)))

    def test_pull(self):
        self.assertTrue(pull_allowed("auto", "active", ALL_AVAILABLE))
        self.assertFalse(pull_allowed("manual", "active", ALL_AVAILABLE))
        self.assertFalse(pull_allowed("auto", "revoked", ALL_AVAILABLE))
        self.assertFalse(pull_allowed("auto", "active", without("read_orders", "unavailable")))
        self.assertTrue(pull_allowed("auto", "active", without("write_stock", "unavailable")))

    def test_readback(self):
        self.assertTrue(readback_allowed("auto", "active", ALL_AVAILABLE))
        self.assertFalse(readback_allowed("manual", "active", ALL_AVAILABLE))
        self.assertFalse(readback_allowed("auto", "disconnected", ALL_AVAILABLE))
        self.assertFalse(readback_allowed("auto", "active", without("read_stock")))
        self.assertTrue(readback_allowed("auto", "active", without("read_orders")))


class JobsTest(unittest.TestCase):
    def test_platform_jobs(self):
        self.assertEqual(
            PLATFORM_JOBS,
            (
                "platform-token-refresh",
                "platform-oauth-state-purge",
                "platform-inbox",
                "platform-order-pull",
                "platform-publish",
                "platform-readback",
                "platform-reconcile",
                "platform-alert-notify",
            ),
        )

    def test_lock_name_is_the_sha256_of_three_lines(self):
        name = job_lock_name("stock_core_demo", "platform-inbox")
        expected = hashlib.sha256(b"stock_core_demo\nplatform_job\nplatform-inbox").hexdigest()
        self.assertEqual(name, expected)
        self.assertEqual(len(name), 64)
        self.assertEqual(name, job_lock_name("stock_core_demo", "platform-inbox"))

    def test_lock_names_differ_by_database_and_job(self):
        names = {job_lock_name(db, job) for db in ("a", "b") for job in PLATFORM_JOBS}
        self.assertEqual(len(names), 2 * len(PLATFORM_JOBS))

    def test_unknown_job_is_rejected(self):
        for job in ("platform-unknown", "Platform-inbox", "", "platform-inbox\n"):
            with self.subTest(job=job), self.assertRaises(ValueError):
                job_lock_name("stock_core_demo", job)

    def test_invalid_database_is_rejected(self):
        for database in ("", "a\nb", None):
            with self.subTest(database=database), self.assertRaises(ValueError):
                job_lock_name(database, "platform-inbox")


class BackoffTest(unittest.TestCase):
    def test_backoff_doubles_from_one_minute_up_to_sixty(self):
        for attempts, minutes in ((0, 1), (1, 2), (5, 32), (6, 60), (10, 60), (10_000, 60)):
            with self.subTest(attempts=attempts):
                self.assertEqual(backoff_minutes(attempts), minutes)

    def test_negative_attempts_are_rejected(self):
        for attempts in (-1, -10):
            with self.subTest(attempts=attempts), self.assertRaises(ValueError):
                backoff_minutes(attempts)


class ConstantsTest(unittest.TestCase):
    def test_alert_kinds(self):
        self.assertEqual(
            ALERT_KINDS,
            (
                "auth_failed",
                "core_rejected",
                "inbox_stuck",
                "publish_failed",
                "readback_mismatch",
                "over_allocated",
                "reconcile_discrepancy",
                "invariant_violation",
            ),
        )

    def test_job_intervals(self):
        self.assertEqual(
            JOB_INTERVALS,
            {
                "platform-token-refresh": timedelta(minutes=5),
                "platform-oauth-state-purge": timedelta(hours=1),
                "platform-inbox": timedelta(seconds=5),
                "platform-order-pull": timedelta(minutes=2),
                "platform-publish": timedelta(minutes=1),
                "platform-readback": timedelta(minutes=30),
                "platform-reconcile": timedelta(minutes=1),
                "platform-alert-notify": timedelta(seconds=60),
            },
        )
        self.assertEqual(set(JOB_INTERVALS), set(PLATFORM_JOBS))

    def test_refresh_ahead_is_30_minutes(self):
        self.assertEqual(REFRESH_AHEAD, timedelta(minutes=30))


if __name__ == "__main__":
    unittest.main()
