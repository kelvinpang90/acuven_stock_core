"""app/platforms 的单元测试：模拟平台跑合同测试夹具；出站脱敏、异常、模拟平台与 registry。"""

import ast
import hashlib
import hmac
import logging
import sys
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

from app.platforms import base, registry
from app.platforms.base import (
    ACTIONS,
    LIST_MODELS,
    NO_MODEL,
    PLATFORM_CONTROLLED,
    READ_ORDER,
    AuthFailed,
    AuthRevoked,
    OrderLine,
    OrderSnapshot,
    PlatformError,
    RateLimited,
    Rejected,
    ShopAuth,
    SignatureInvalid,
    Unknown,
    WebhookEvent,
    WriteResult,
    describe_call,
    describe_error,
    log_call,
)
from app.platforms.mock import (
    FAILURES,
    SIGNATURE_HEADER,
    MockPlatform,
    MockTransportError,
    StockWrite,
)
from tests.unit.platform_contract import PlatformContractTests

SHOP_ID = "shop-1001"
SECRET = b"mock-webhook-secret"
NOW = datetime(2026, 12, 8, 10, 0)
ORDER_TIME = datetime(2026, 12, 8, 9, 30)
CREATED_LINE = {
    "platform_line_id": "line-1",
    "platform_item_id": "item-1",
    "platform_model_id": NO_MODEL,
    "quantity": 2,
}
CREATED_EVENT = WebhookEvent(
    platform_order_id="order-1",
    platform_line_id="",
    action="created",
    event_key="evt-1",
    payload={"platform_time": "2026-12-08T09:30:00Z", "lines": [CREATED_LINE]},
)
PLATFORMS_DIR = Path(base.__file__).parent
# app/platforms 能 import 的 app 模块：app.domain 里的纯模块与本包的 base。
ALLOWED_APP_MODULES = {"app.domain.platform_auth", "app.platforms.base"}


def snapshot(order_id: str, item_id: str, updated_at: datetime = ORDER_TIME) -> OrderSnapshot:
    return OrderSnapshot(
        platform_order_id=order_id,
        shop_id=SHOP_ID,
        updated_at=updated_at,
        created_at=updated_at,
        ready_to_ship_at=None,
        return_requested_at=None,
        lines=(OrderLine("line-1", item_id, NO_MODEL, 2, 0),),
    )


def imported_modules(path: Path) -> list[str]:
    names = []
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            names.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            names.append("." * node.level + (node.module or ""))
    return names


class MockPlatformContractTest(PlatformContractTests, unittest.TestCase):
    """合同测试夹具对模拟平台；没有规格的商品轮流用 None 与 NO_MODEL 设。"""

    def make_adapter(self):
        self.platform = MockPlatform("shopee", SHOP_ID, SECRET, now=lambda: NOW)
        self.items = 0
        return self.platform

    def shop_auth(self):
        return self.platform.shop_auth()

    def fail_next(self, action, error):
        self.platform.queue(action, error)

    def authorization_code(self):
        return self.platform.issue_code(), {"shop_id": SHOP_ID}

    def refresh_grant(self):
        return SHOP_ID, self.platform.current_refresh_token

    def last_request(self):
        request = self.platform.requests[-1]
        return request.url, request.body

    def signed_webhook(self):
        return self.platform.signed_webhook([CREATED_EVENT])

    def signature_header(self):
        return SIGNATURE_HEADER

    def add_model_without_variant(self):
        self.items += 1
        item_id = f"item-{self.items}"
        model_id = None if self.items % 2 else NO_MODEL
        self.platform.set_model(item_id, model_id, name="no variant", stock=3)
        return item_id

    def add_order_with_item(self, item_id):
        order_id = f"order-{item_id}"
        self.platform.set_order(snapshot(order_id, item_id))
        return order_id


class ModuleTest(unittest.TestCase):
    def test_package_has_only_the_four_modules(self):
        names = {path.name for path in PLATFORMS_DIR.glob("*.py")}
        self.assertEqual(names, {"__init__.py", "base.py", "mock.py", "registry.py"})

    def test_modules_import_only_stdlib_and_pure_domain_modules(self):
        for path in sorted(PLATFORMS_DIR.glob("*.py")):
            for name in imported_modules(path):
                with self.subTest(module=path.name, imported=name):
                    if name.split(".")[0] == "app":
                        self.assertIn(name, ALLOWED_APP_MODULES)
                    else:
                        self.assertIn(name.split(".")[0], sys.stdlib_module_names)

    def test_build_adapters_returns_empty_dict(self):
        self.assertEqual(registry.build_adapters(SimpleNamespace()), {})

    def test_mock_implements_all_nine_actions(self):
        self.assertEqual(len(ACTIONS), 9)
        for action in ACTIONS:
            self.assertTrue(callable(getattr(MockPlatform, action)), action)


class DescribeCallTest(unittest.TestCase):
    def test_keeps_only_method_path_and_status(self):
        url = "https://user:pass@api.example.com:8443/api/v2/items?access_token=SECRET#frag"
        self.assertEqual(describe_call("get", url, 200), "GET /api/v2/items 200")

    def test_no_status(self):
        self.assertEqual(describe_call("POST", "https://h/x?y=1", None), "POST /x no-status")

    def test_host_only_is_root(self):
        self.assertEqual(describe_call("GET", "https://h:1?token=t#f", 500), "GET / 500")

    def test_scheme_relative(self):
        self.assertEqual(describe_call("GET", "//user:pw@h:80/p?q=1", 200), "GET /p 200")

    def test_user_info_without_slashes_is_not_logged(self):
        text = describe_call("GET", "user:secret@h/p?q=1", 200)
        self.assertEqual(text, "GET <unparsed> 200")

    def test_unparsable_url(self):
        text = describe_call("GET", "https://[::1/p?token=t", 200)
        self.assertEqual(text, "GET <unparsed> 200")

    def test_log_call_logs_one_line(self):
        logger = logging.getLogger("tests.unit.test_mock_platform")
        with self.assertLogs(logger, level="DEBUG") as logs:
            log_call(logger, "get", "https://h/p?access_token=t", 429)
        line = "INFO:tests.unit.test_mock_platform:platform call GET /p 429"
        self.assertEqual(logs.output, [line])


class ErrorTest(unittest.TestCase):
    ERRORS = (PlatformError, Rejected, Unknown, AuthRevoked, AuthFailed, SignatureInvalid)

    def test_str_and_repr_have_only_class_and_code(self):
        for error in (*self.ERRORS, RateLimited):
            with self.subTest(error=error.__name__):
                name = error.__name__
                self.assertEqual(str(error("E1")), f"{name}(code=E1)")
                self.assertEqual(repr(error("E1")), f"{name}(code=E1)")
                self.assertEqual(str(error()), name)
                self.assertEqual(error("E1").code, "E1")

    def test_all_are_platform_errors(self):
        for error in (*self.ERRORS, RateLimited):
            self.assertTrue(issubclass(error, PlatformError))

    def test_rate_limited_keeps_retry_after_out_of_str(self):
        error = RateLimited("E2", retry_after_seconds=30)
        self.assertEqual(error.retry_after_seconds, 30)
        self.assertEqual(str(error), "RateLimited(code=E2)")

    def test_describe_error_of_other_exception_is_class_name(self):
        error = ValueError("https://h/p?access_token=secret")
        self.assertEqual(describe_error(error), "ValueError")

    def test_write_result_rejects_unknown_outcome(self):
        with self.assertRaises(ValueError):
            WriteResult(outcome="maybe", confirmed_quantity=None)


class MockPlatformTest(unittest.TestCase):
    def setUp(self):
        self.platform = MockPlatform("tiktok_shop", SHOP_ID, SECRET, now=lambda: NOW, page_size=2)
        self.auth = self.platform.shop_auth()

    def test_none_and_no_model_both_mean_no_variant(self):
        self.platform.set_model("a", None, stock=1)
        self.platform.set_model("b", NO_MODEL, stock=2)
        self.platform.set_model("c", "m1", stock=3)
        with self.assertLogs(level="DEBUG"):
            models = self.platform.list_models(self.auth)
            stock = self.platform.read_stock(self.auth, [("a", NO_MODEL), ("b", NO_MODEL)])
        pairs = [(model.item_id, model.model_id) for model in models]
        self.assertEqual(pairs, [("a", NO_MODEL), ("b", NO_MODEL), ("c", "m1")])
        self.assertEqual(stock, {("a", NO_MODEL): 1, ("b", NO_MODEL): 2})

    def test_none_and_no_model_set_the_same_model(self):
        self.platform.set_model("a", None, name="old", stock=1)
        self.platform.set_model("a", NO_MODEL, name="new", stock=4)
        with self.assertLogs(level="DEBUG"):
            models = self.platform.list_models(self.auth)
        self.assertEqual([(model.model_id, model.name) for model in models], [(NO_MODEL, "new")])
        self.assertEqual(self.platform.stock("a", None), 4)

    def test_writes_are_recorded_with_protocol_model_id(self):
        self.platform.set_model("a", None)
        self.platform.set_model("c", "m1")
        with self.assertLogs(level="DEBUG"):
            self.platform.write_stock(self.auth, "a", NO_MODEL, 5)
            self.platform.write_stock(self.auth, "c", "m1", 6)
        expected = [StockWrite("a", NO_MODEL, 5), StockWrite("c", "m1", 6)]
        self.assertEqual(self.platform.writes, expected)
        self.assertEqual(self.platform.stock("a", NO_MODEL), 5)
        self.assertEqual(self.platform.stock("c", "m1"), 6)

    def test_empty_model_id_does_not_match_item_without_variant(self):
        self.platform.set_model("a", None, stock=1)
        with self.assertLogs(level="DEBUG"):
            self.assertEqual(self.platform.read_stock(self.auth, [("a", "")]), {})
            with self.assertRaises(Rejected):
                self.platform.write_stock(self.auth, "a", "", 2)
        self.assertEqual(self.platform.stock("a", None), 1)
        with self.assertRaises(ValueError):
            self.platform.set_model("b", "")

    def test_write_outcome_does_not_change_stock(self):
        self.platform.set_model("c", "m1", stock=3)
        self.platform.set_write_outcome("c", "m1", PLATFORM_CONTROLLED)
        with self.assertLogs(level="DEBUG"):
            result = self.platform.write_stock(self.auth, "c", "m1", 9)
        expected = WriteResult(outcome=PLATFORM_CONTROLLED, confirmed_quantity=None)
        self.assertEqual(result, expected)
        self.assertEqual(self.platform.stock("c", "m1"), 3)

    def test_queued_results_are_taken_in_order(self):
        self.platform.queue(LIST_MODELS, None)
        self.platform.queue(LIST_MODELS, Rejected)
        with self.assertLogs(level="DEBUG"):
            self.platform.list_models(self.auth)
            with self.assertRaises(Rejected):
                self.platform.list_models(self.auth)
            self.platform.list_models(self.auth)

    def test_queue_accepts_each_failure_and_nothing_else(self):
        expected = {Rejected, Unknown, RateLimited, AuthRevoked, AuthFailed}
        self.assertEqual(set(FAILURES), expected)
        with self.assertRaises(ValueError):
            self.platform.queue(LIST_MODELS, SignatureInvalid)
        with self.assertRaises(ValueError):
            self.platform.queue("authorize_url", Rejected)

    def test_failure_wraps_transport_error_that_has_the_url(self):
        self.platform.queue(READ_ORDER, Unknown)
        with self.assertLogs(level="DEBUG"):
            with self.assertRaises(Unknown) as caught:
                self.platform.read_order(self.auth, "order-1")
        inner = caught.exception.__context__
        self.assertIsInstance(inner, MockTransportError)
        self.assertIn(self.auth.access_token, str(inner))
        self.assertIsNone(caught.exception.__cause__)
        self.assertTrue(caught.exception.__suppress_context__)

    def test_logs_only_method_path_and_status(self):
        with self.assertLogs("app.platforms.mock", level="DEBUG") as logs:
            self.platform.list_models(self.auth)
        line = "INFO:app.platforms.mock:platform call GET /api/product/models 200"
        self.assertEqual(logs.output, [line])
        self.assertIn(self.auth.access_token, self.platform.requests[-1].url)

    def test_invalid_access_token_is_auth_failed(self):
        with self.assertLogs(level="DEBUG"):
            with self.assertRaises(AuthFailed) as caught:
                self.platform.list_models(ShopAuth(shop_id=SHOP_ID, access_token="wrong"))
        self.assertEqual(caught.exception.code, "invalid_access_token")

    def test_code_is_single_use(self):
        code = self.platform.issue_code()
        with self.assertLogs(level="DEBUG"):
            grant = self.platform.exchange_code(code, {"shop_id": SHOP_ID})
            with self.assertRaises(Rejected):
                self.platform.exchange_code(code, {"shop_id": SHOP_ID})
        self.assertEqual(grant.access_expires_at, NOW + timedelta(hours=4))
        self.assertEqual(grant.access_token, self.platform.current_access_token)

    def test_refresh_token_rotates(self):
        old = self.platform.current_refresh_token
        with self.assertLogs(level="DEBUG"):
            grant = self.platform.refresh_token(SHOP_ID, old)
            with self.assertRaises(AuthFailed):
                self.platform.refresh_token(SHOP_ID, old)
            self.platform.list_models(ShopAuth(shop_id=SHOP_ID, access_token=grant.access_token))
        self.assertNotEqual(grant.refresh_token, old)
        self.assertNotIn(grant.access_token, repr(grant))
        self.assertNotIn(grant.refresh_token, repr(grant))
        self.assertNotIn(self.auth.access_token, repr(self.auth))

    def test_pull_orders_pages_and_half_open_window(self):
        for offset in range(3):
            updated_at = ORDER_TIME + timedelta(seconds=offset)
            self.platform.set_order(snapshot(f"order-{offset}", "a", updated_at))
        end = ORDER_TIME + timedelta(seconds=2)
        with self.assertLogs(level="DEBUG"):
            within = self.platform.pull_orders(self.auth, ORDER_TIME, end, None)
            first = self.platform.pull_orders(self.auth, ORDER_TIME, NOW, None)
            second = self.platform.pull_orders(self.auth, ORDER_TIME, NOW, first.next_page_token)
            with self.assertRaises(Rejected):
                self.platform.pull_orders(self.auth, ORDER_TIME, NOW, "not-a-token")
        ids = [order.platform_order_id for order in within.orders]
        self.assertEqual(ids, ["order-0", "order-1"])
        self.assertIsNone(within.next_page_token)
        self.assertEqual(len(first.orders), 2)
        self.assertIsNotNone(first.next_page_token)
        self.assertEqual([order.platform_order_id for order in second.orders], ["order-2"])
        self.assertIsNone(second.next_page_token)

    def test_pull_orders_rejects_aware_times(self):
        with self.assertRaises(ValueError):
            self.platform.pull_orders(self.auth, ORDER_TIME.replace(tzinfo=UTC), NOW, None)

    def test_webhook_is_given_as_is(self):
        headers, body = self.platform.signed_webhook([CREATED_EVENT])
        lower = {key.lower(): value for key, value in headers.items()}
        batch = self.platform.parse_webhook(lower, body)
        self.assertEqual(batch.shop_id, SHOP_ID)
        self.assertEqual(batch.events, (CREATED_EVENT,))

    def test_webhook_with_valid_signature_and_bad_body_is_rejected(self):
        body = b"not json"
        signature = hmac.new(SECRET, body, hashlib.sha256).hexdigest()
        with self.assertRaises(Rejected):
            self.platform.parse_webhook({SIGNATURE_HEADER: signature}, body)

    def test_authorize_url_carries_state_and_callback(self):
        url = self.platform.authorize_url("s1")
        self.assertIn("state=s1", url)
        self.assertIn("%2Fapi%2Fv1%2Fplatforms%2Ftiktok_shop%2Foauth%2Fcallback", url)
