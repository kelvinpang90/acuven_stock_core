"""平台适配器的合同测试夹具（docs/PLATFORM_CHANNELS.md 第 9、10、15 节）。

PlatformContractTests 是 unittest 的 mixin：子类同时继承 unittest.TestCase，实现下面的钩子。
tests/unit/test_mock_platform.py 用模拟平台跑它；真实适配器（P4f、P4g）照同一套跑。
本文件名不以 test_ 开头，discover 不单独收它。

覆盖九个动作各自的成功；调平台的七个动作各自的明确失败、结果未知、限流、撤权与令牌失效；
失败时日志（assertLogs 收到的全部）与异常里没有访问令牌、查询串与请求体；验签失败；
写库存是绝对值；没有规格的商品对外的规格 ID 是 NO_MODEL。
"""

import traceback
from collections.abc import Callable
from datetime import datetime, timedelta
from urllib.parse import parse_qs, urlsplit

from app.domain import platform_events
from app.platforms.base import (
    CONFIRMED,
    EXCHANGE_CODE,
    LIST_MODELS,
    NO_MODEL,
    PULL_ORDERS,
    READ_ORDER,
    READ_STOCK,
    REFRESH_TOKEN,
    REMOTE_ACTIONS,
    WRITE_STOCK,
    AuthFailed,
    AuthRevoked,
    OrderPage,
    OrderSnapshot,
    PlatformAdapter,
    PlatformError,
    PlatformModel,
    RateLimited,
    Rejected,
    ShopAuth,
    SignatureInvalid,
    TokenGrant,
    Unknown,
    WebhookBatch,
    WebhookEvent,
    WriteResult,
    describe_error,
)

# 每种失败在用例名里的写法。
FAILURE_KINDS = {
    Rejected: "rejected",
    Unknown: "unknown",
    RateLimited: "rate_limited",
    AuthRevoked: "auth_revoked",
    AuthFailed: "auth_failed",
}

# 失败与成功用例里 pull_orders 的区间，与钩子设的订单无关。
WINDOW_FROM = datetime(2026, 1, 1)
WINDOW_TO = datetime(2026, 1, 2)
STATE = "contract-state-0123456789"
QUANTITY = 7
MISSING_ORDER_ID = "contract-no-such-order"
# 一次拉全部页的上限，防止适配器一直给下一页。
MAX_PAGES = 100


class PlatformContractTests:
    """适配器的合同测试（mixin）。子类继承它与 unittest.TestCase，实现下面的钩子。

    钩子都不经被测的适配器调平台：模拟平台直接改内存，真实适配器的测试换掉 HTTP 传输。
    """

    # ---- 子类给出的钩子 ----

    def make_adapter(self) -> PlatformAdapter:
        """被测的适配器；每个用例的 setUp 建一个新的。"""
        raise NotImplementedError

    def shop_auth(self) -> ShopAuth:
        """make_adapter 之后店铺当前有效的 ShopAuth。"""
        raise NotImplementedError

    def fail_next(self, action: str, error: type[PlatformError]) -> None:
        """让 action 的下一次调用得到 error（FAILURE_KINDS 的键之一）。"""
        raise NotImplementedError

    def authorization_code(self) -> tuple[str, dict[str, str]]:
        """一个平台会接受的 (授权码, 回调查询串里的其余参数)。"""
        raise NotImplementedError

    def refresh_grant(self) -> tuple[str, str]:
        """当前有效的 (shop_id, refresh_token)。"""
        raise NotImplementedError

    def last_request(self) -> tuple[str, str | None]:
        """适配器最近一次出站请求的完整 URL（带查询串）与请求体（没有为 None）。"""
        raise NotImplementedError

    def signed_webhook(self) -> tuple[dict[str, str], bytes]:
        """签名正确、至少带一个事件的 webhook：(请求头, 正文)。"""
        raise NotImplementedError

    def signature_header(self) -> str:
        """签名所在的请求头名。"""
        raise NotImplementedError

    def add_model_without_variant(self) -> str:
        """让平台上有一个没有规格、库存不是 QUANTITY 的商品，返回它的 item_id。"""
        raise NotImplementedError

    def add_order_with_item(self, item_id: str) -> str:
        """让平台上有一个含这个商品的订单，返回 platform_order_id。"""
        raise NotImplementedError

    # ---- 准备 ----

    def setUp(self) -> None:
        super().setUp()
        self.adapter = self.make_adapter()
        self.auth = self.shop_auth()

    def _prepare(self, action: str) -> tuple[Callable[[], object], list[str]]:
        """用合法的参数准备一次 action；返回 (调用, 另外不许出现在日志与异常里的值)。"""
        adapter = self.adapter
        auth = self.auth
        if action == EXCHANGE_CODE:
            code, extra = self.authorization_code()
            return lambda: adapter.exchange_code(code, extra), [code]
        if action == REFRESH_TOKEN:
            shop_id, refresh_token = self.refresh_grant()
            return lambda: adapter.refresh_token(shop_id, refresh_token), [refresh_token]
        if action == LIST_MODELS:
            return lambda: adapter.list_models(auth), []
        if action == READ_STOCK:
            item_id = self.add_model_without_variant()
            return lambda: adapter.read_stock(auth, [(item_id, NO_MODEL)]), []
        if action == WRITE_STOCK:
            item_id = self.add_model_without_variant()
            return lambda: adapter.write_stock(auth, item_id, NO_MODEL, QUANTITY), []
        if action == PULL_ORDERS:
            return lambda: adapter.pull_orders(auth, WINDOW_FROM, WINDOW_TO, None), []
        if action == READ_ORDER:
            order_id = self.add_order_with_item(self.add_model_without_variant())
            return lambda: adapter.read_order(auth, order_id), []
        raise ValueError(f"not a remote action: {action!r}")

    # ---- 断言 ----

    def _assert_redacted(self, texts: list[str], secrets: list[str]) -> None:
        """texts 里没有访问令牌、最近一次请求的查询串与请求体，也没有 secrets。"""
        url, body = self.last_request()
        forbidden = [self.auth.access_token, urlsplit(url).query, body or "", *secrets]
        for text in texts:
            for value in forbidden:
                if value:
                    self.assertNotIn(value, text)

    def _assert_no_query(self, texts: list[str]) -> None:
        for text in texts:
            self.assertNotIn("?", text)

    def _assert_success(self, action: str) -> object:
        call, secrets = self._prepare(action)
        with self.assertLogs(level="DEBUG") as logs:
            result = call()
        if isinstance(result, TokenGrant):
            secrets = [*secrets, result.access_token, result.refresh_token]
        self._assert_redacted([*logs.output, repr(result)], secrets)
        self._assert_no_query(logs.output)
        return result

    def _assert_failure(self, action: str, error: type[PlatformError]) -> None:
        call, secrets = self._prepare(action)
        self.fail_next(action, error)
        with self.assertLogs(level="DEBUG") as logs:
            with self.assertRaises(error) as caught:
                call()
        exc = caught.exception
        self.assertIs(type(exc), error)
        # 底层异常不带 cause 往外传：raise … from None。
        self.assertIsNone(exc.__cause__)
        self.assertTrue(exc.__context__ is None or exc.__suppress_context__)
        self.assertEqual(str(exc), describe_error(exc))
        self.assertEqual(repr(exc), describe_error(exc))
        if isinstance(exc, RateLimited) and exc.retry_after_seconds is not None:
            self.assertGreaterEqual(exc.retry_after_seconds, 0)
        formatted = "".join(traceback.format_exception(exc))
        self._assert_redacted([*logs.output, str(exc), repr(exc), formatted], secrets)
        self._assert_no_query([*logs.output, str(exc)])

    def _assert_grant(self, grant: object) -> None:
        self.assertIsInstance(grant, TokenGrant)
        self.assertTrue(grant.access_token)
        self.assertTrue(grant.refresh_token)
        self.assertEqual(grant.shop_id, self.auth.shop_id)
        self.assertIsNone(grant.access_expires_at.tzinfo)
        if grant.refresh_expires_at is not None:
            self.assertIsNone(grant.refresh_expires_at.tzinfo)
        self.assertNotIn(grant.access_token, repr(grant))
        self.assertNotIn(grant.refresh_token, repr(grant))

    def _assert_signature_invalid(self, headers: dict[str, str], body: bytes) -> None:
        with self.assertRaises(SignatureInvalid) as caught:
            self.adapter.parse_webhook(headers, body)
        self.assertEqual(str(caught.exception), describe_error(caught.exception))

    def _pull_all(self, updated_from: datetime, updated_to: datetime) -> list[OrderSnapshot]:
        orders = []
        page_token = None
        for _ in range(MAX_PAGES):
            page = self.adapter.pull_orders(self.auth, updated_from, updated_to, page_token)
            self.assertIsInstance(page, OrderPage)
            orders.extend(page.orders)
            page_token = page.next_page_token
            if page_token is None:
                return orders
        self.fail(f"pull_orders gave more than {MAX_PAGES} pages")

    def _order_with_item(self) -> tuple[str, str, OrderSnapshot]:
        item_id = self.add_model_without_variant()
        order_id = self.add_order_with_item(item_id)
        snapshot = self.adapter.read_order(self.auth, order_id)
        self.assertIsInstance(snapshot, OrderSnapshot)
        return item_id, order_id, snapshot

    @staticmethod
    def _models_of(snapshot: OrderSnapshot, item_id: str) -> list[str]:
        lines = snapshot.lines
        return [line.platform_model_id for line in lines if line.platform_item_id == item_id]

    # ---- 九个动作的成功 ----

    def test_authorize_url_success(self):
        url = self.adapter.authorize_url(STATE)
        parts = urlsplit(url)
        self.assertEqual(parts.scheme, "https")
        self.assertEqual(parse_qs(parts.query).get("state"), [STATE])

    def test_exchange_code_success(self):
        self._assert_grant(self._assert_success(EXCHANGE_CODE))

    def test_refresh_token_success(self):
        self._assert_grant(self._assert_success(REFRESH_TOKEN))

    def test_list_models_success(self):
        item_id = self.add_model_without_variant()
        models = self._assert_success(LIST_MODELS)
        self.assertIsInstance(models, list)
        for model in models:
            self.assertIsInstance(model, PlatformModel)
        self.assertIn(item_id, [model.item_id for model in models])

    def test_read_stock_success(self):
        stock = self._assert_success(READ_STOCK)
        self.assertIsInstance(stock, dict)
        self.assertEqual(len(stock), 1)
        for (_, model_id), quantity in stock.items():
            self.assertEqual(model_id, NO_MODEL)
            self.assertIs(type(quantity), int)
            self.assertGreaterEqual(quantity, 0)

    def test_write_stock_success(self):
        result = self._assert_success(WRITE_STOCK)
        self.assertIsInstance(result, WriteResult)
        self.assertEqual(result.outcome, CONFIRMED)
        self.assertIn(result.confirmed_quantity, (QUANTITY, None))

    def test_pull_orders_success(self):
        page = self._assert_success(PULL_ORDERS)
        self.assertIsInstance(page, OrderPage)
        self.assertIsInstance(page.orders, tuple)

    def test_read_order_success(self):
        snapshot = self._assert_success(READ_ORDER)
        self.assertIsInstance(snapshot, OrderSnapshot)
        self.assertEqual(snapshot.shop_id, self.auth.shop_id)
        self.assertIsNone(snapshot.updated_at.tzinfo)

    def test_read_order_missing_is_none(self):
        self.assertIsNone(self.adapter.read_order(self.auth, MISSING_ORDER_ID))

    def test_parse_webhook_success(self):
        headers, body = self.signed_webhook()
        batch = self.adapter.parse_webhook(headers, body)
        self.assertIsInstance(batch, WebhookBatch)
        self.assertEqual(batch.shop_id, self.auth.shop_id)
        self.assertTrue(batch.events)
        for event in batch.events:
            self.assertIsInstance(event, WebhookEvent)
            self.assertIn(event.action, platform_events.ACTIONS)
            # 退货收到只由后台登记（CORE-TASK-086）。
            self.assertNotEqual(event.action, platform_events.RETURN_RECEIVED)
            self.assertIsInstance(event.platform_line_id, str)
            self.assertTrue(event.event_key)
            platform_events.parse_payload(event.action, event.payload)

    # ---- 验签 ----

    def test_parse_webhook_rejects_tampered_body(self):
        headers, body = self.signed_webhook()
        self._assert_signature_invalid(headers, body + b" ")

    def test_parse_webhook_rejects_wrong_signature(self):
        headers, body = self.signed_webhook()
        name = self.signature_header().lower()
        forged = dict(headers)
        for key in headers:
            if key.lower() == name:
                forged[key] = "0" * 64
        self.assertNotEqual(forged, headers)
        self._assert_signature_invalid(forged, body)

    def test_parse_webhook_rejects_missing_signature(self):
        headers, body = self.signed_webhook()
        name = self.signature_header().lower()
        stripped = {key: value for key, value in headers.items() if key.lower() != name}
        self.assertLess(len(stripped), len(headers))
        self._assert_signature_invalid(stripped, body)

    # ---- 写库存是绝对值 ----

    def test_write_stock_is_absolute(self):
        item_id = self.add_model_without_variant()
        for _ in range(2):
            result = self.adapter.write_stock(self.auth, item_id, NO_MODEL, QUANTITY)
            self.assertEqual(result.outcome, CONFIRMED)
        stock = self.adapter.read_stock(self.auth, [(item_id, NO_MODEL)])
        self.assertEqual(stock, {(item_id, NO_MODEL): QUANTITY})

    # ---- 没有规格的商品，规格 ID 是 NO_MODEL ----

    def test_list_models_gives_no_model_for_item_without_variant(self):
        item_id = self.add_model_without_variant()
        models = self.adapter.list_models(self.auth)
        found = [model.model_id for model in models if model.item_id == item_id]
        self.assertEqual(found, [NO_MODEL])

    def test_read_stock_keys_item_without_variant_by_no_model(self):
        item_id = self.add_model_without_variant()
        stock = self.adapter.read_stock(self.auth, [(item_id, NO_MODEL)])
        self.assertEqual(list(stock), [(item_id, NO_MODEL)])

    def test_write_stock_with_no_model_writes_item_without_variant(self):
        item_id = self.add_model_without_variant()
        before = self.adapter.read_stock(self.auth, [(item_id, NO_MODEL)])
        self.assertNotEqual(before, {(item_id, NO_MODEL): QUANTITY})
        result = self.adapter.write_stock(self.auth, item_id, NO_MODEL, QUANTITY)
        self.assertEqual(result.outcome, CONFIRMED)
        after = self.adapter.read_stock(self.auth, [(item_id, NO_MODEL)])
        self.assertEqual(after, {(item_id, NO_MODEL): QUANTITY})

    def test_read_order_gives_no_model_for_item_without_variant(self):
        item_id, order_id, snapshot = self._order_with_item()
        self.assertEqual(snapshot.platform_order_id, order_id)
        self.assertEqual(self._models_of(snapshot, item_id), [NO_MODEL])

    def test_pull_orders_gives_no_model_for_item_without_variant(self):
        item_id, order_id, snapshot = self._order_with_item()
        orders = self._pull_all(snapshot.updated_at, snapshot.updated_at + timedelta(seconds=1))
        matching = [order for order in orders if order.platform_order_id == order_id]
        self.assertEqual(len(matching), 1)
        self.assertEqual(self._models_of(matching[0], item_id), [NO_MODEL])

    def test_pull_orders_window_is_half_open(self):
        _, order_id, snapshot = self._order_with_item()
        updated_at = snapshot.updated_at
        before = self._pull_all(updated_at - timedelta(seconds=1), updated_at)
        self.assertNotIn(order_id, [order.platform_order_id for order in before])
        since = self._pull_all(updated_at, updated_at + timedelta(seconds=1))
        self.assertIn(order_id, [order.platform_order_id for order in since])


def _failure_test(action: str, error: type[PlatformError]) -> Callable[..., None]:
    def test(self: PlatformContractTests) -> None:
        self._assert_failure(action, error)

    test.__name__ = f"test_{action}_{FAILURE_KINDS[error]}"
    test.__qualname__ = f"{PlatformContractTests.__name__}.{test.__name__}"
    test.__doc__ = f"{action} 的下一次调用得到 {error.__name__}，日志与异常已脱敏。"
    return test


# 调平台的七个动作各自的明确失败、结果未知、限流、撤权与令牌失效（设计第 10 节）。
for _action in REMOTE_ACTIONS:
    for _error in FAILURE_KINDS:
        _test = _failure_test(_action, _error)
        setattr(PlatformContractTests, _test.__name__, _test)
