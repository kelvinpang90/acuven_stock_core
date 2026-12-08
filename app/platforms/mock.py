"""内存里的模拟平台（docs/PLATFORM_CHANNELS.md 第 10 节）：一个平台、一个店铺。

实现 app/platforms/base.py 的九个动作，给合同测试夹具与之后作业、接口的测试用。测试可以：
- 用 queue 给某个调平台的动作排下一次的结果（成功或五种失败之一），按先后取用；
- 用 set_model、set_stock、set_write_outcome、set_order 设平台上的规格、库存与订单快照；
- 用 issue_code 发一个可用一次的授权码，用 signed_webhook 拼一个签好名的 webhook；
- 读 writes（收到的每次写库存）与 requests（每次出站请求的方法、完整 URL 与请求体）。

平台自己用空串表示“没有规格”：设规格与库存时 model_id 给 None 或 NO_MODEL 都存成空串，
list_models 与 read_stock 给出 NO_MODEL，read_stock 与 write_stock 收到 NO_MODEL 时对回它。
订单快照与 webhook 正文照测试设的原样给出、不换算（测试自己写 NO_MODEL）。

访问令牌放在查询串里拼出完整 URL，经 log_call 记日志；失败时先抛一个 str 里带这个 URL
与请求体的底层异常，再包装成 base 的异常（raise … from None），用来验出站脱敏。
旧的访问令牌换了新的之后仍有效；刷新令牌与授权码用一次就作废。
"""

import hashlib
import hmac
import json
import logging
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from urllib.parse import urlencode

from app.domain.platform_auth import AVAILABLE, CAPABILITIES
from app.platforms.base import (
    CONFIRMED,
    EXCHANGE_CODE,
    LIST_MODELS,
    NO_MODEL,
    PLATFORM_CONTROLLED,
    PULL_ORDERS,
    READ_ORDER,
    READ_STOCK,
    REFRESH_TOKEN,
    REMOTE_ACTIONS,
    UNSUPPORTED,
    WRITE_STOCK,
    AuthFailed,
    AuthRevoked,
    OrderPage,
    OrderSnapshot,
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
    log_call,
)

_logger = logging.getLogger(__name__)

SIGNATURE_HEADER = "X-Mock-Signature"
CLIENT_ID = "mock-client"
ACCESS_TTL = timedelta(hours=4)
REFRESH_TTL = timedelta(days=30)
RETRY_AFTER_SECONDS = 30

# 平台自己“没有规格”的表示。
_PLATFORM_NO_MODEL = ""

# 排下一次结果时可用的失败，及其模拟的 HTTP 状态码（结果未知没有状态码）与平台错误码。
FAILURES = (Rejected, Unknown, RateLimited, AuthRevoked, AuthFailed)
_STATUS = {Rejected: 400, Unknown: None, RateLimited: 429, AuthRevoked: 403, AuthFailed: 401}
_CODES = {
    Rejected: "mock_rejected",
    Unknown: None,
    RateLimited: "mock_rate_limited",
    AuthRevoked: "mock_auth_revoked",
    AuthFailed: "mock_auth_failed",
}


class MockTransportError(Exception):
    """模拟 HTTP 客户端的底层异常：str 里带完整 URL 与请求体，不许漏到适配器外面。"""


@dataclass(frozen=True)
class StockWrite:
    """收到的一次写库存；model_id 是协议里的值（没有规格为 NO_MODEL）。"""

    item_id: str
    model_id: str
    quantity: int


@dataclass(frozen=True)
class MockRequest:
    """一次出站请求：方法、带查询串的完整 URL 与请求体（没有为 None）。"""

    method: str
    url: str
    body: str | None


def _utcnow() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _failure(error: type[PlatformError]) -> PlatformError:
    if error is RateLimited:
        return RateLimited(_CODES[RateLimited], retry_after_seconds=RETRY_AFTER_SECONDS)
    return error(_CODES[error])


def _stored_model(model_id: str | None) -> str:
    """测试设规格与库存时给的 model_id 换成平台的表示：None 与 NO_MODEL 都是没有规格。"""
    if model_id is None or model_id == NO_MODEL:
        return _PLATFORM_NO_MODEL
    if not isinstance(model_id, str) or not model_id:
        raise ValueError("model_id must be None, NO_MODEL or a non-empty string")
    return model_id


def _protocol_model(model_id: str) -> str:
    return NO_MODEL if model_id == _PLATFORM_NO_MODEL else model_id


def _naive(value: datetime, name: str) -> datetime:
    if not isinstance(value, datetime) or value.tzinfo is not None:
        raise ValueError(f"{name} must be a naive UTC datetime")
    return value


def _header(headers: Mapping[str, str], name: str) -> str | None:
    """按不分大小写的头名取值；不是字符串的当作没有。"""
    for key, value in headers.items():
        if isinstance(key, str) and key.lower() == name.lower():
            return value if isinstance(value, str) else None
    return None


def _webhook_event(item: Mapping) -> WebhookEvent:
    return WebhookEvent(
        platform_order_id=item["platform_order_id"],
        platform_line_id=item["platform_line_id"],
        action=item["action"],
        event_key=item["event_key"],
        payload=item["payload"],
    )


class MockPlatform:
    """内存里的一个平台与一个店铺，实现 PlatformAdapter 的九个动作。"""

    def __init__(
        self,
        platform: str,
        shop_id: str,
        webhook_secret: bytes,
        *,
        now: Callable[[], datetime] | None = None,
        page_size: int = 50,
    ) -> None:
        if page_size < 1:
            raise ValueError("page_size must be positive")
        self.platform = platform
        self.shop_id = shop_id
        self._webhook_secret = webhook_secret
        self._now = now or _utcnow
        self._page_size = page_size
        self._host = f"{platform}.mock.invalid"
        self._callback = f"https://core.mock.invalid/api/v1/platforms/{platform}/oauth/callback"
        self._serial = 0
        self._queued: dict[str, list[type[PlatformError] | None]] = {}
        self._codes: set[str] = set()
        self._access_tokens: set[str] = set()
        self._refresh_tokens: set[str] = set()
        # 键为 (item_id, 平台的规格表示)。
        self._models: dict[tuple[str, str], str] = {}
        self._stock: dict[tuple[str, str], int] = {}
        self._write_outcomes: dict[tuple[str, str], str] = {}
        self._orders: dict[str, OrderSnapshot] = {}
        self.writes: list[StockWrite] = []
        self.requests: list[MockRequest] = []
        self.current_access_token = ""
        self.current_refresh_token = ""
        self._grant()

    # ---- 给测试用的 ----

    def shop_auth(self) -> ShopAuth:
        """当前访问令牌的 ShopAuth。"""
        return ShopAuth(shop_id=self.shop_id, access_token=self.current_access_token)

    def queue(self, action: str, error: type[PlatformError] | None = None) -> None:
        """给调平台的 action 排下一次的结果：None 为成功，否则为 FAILURES 之一。"""
        if action not in REMOTE_ACTIONS:
            raise ValueError(f"not a remote action: {action!r}")
        if error is not None and error not in FAILURES:
            raise ValueError(f"unsupported failure: {error!r}")
        self._queued.setdefault(action, []).append(error)

    def issue_code(self) -> str:
        """发一个用一次就作废的授权码。"""
        self._serial += 1
        code = f"mock-code-{self.shop_id}-{self._serial}"
        self._codes.add(code)
        return code

    def set_model(
        self, item_id: str, model_id: str | None, *, name: str = "", stock: int = 0
    ) -> None:
        """平台上加一个规格（或改名），同时设库存；model_id 为 None 或 NO_MODEL 是没有规格。"""
        key = (item_id, _stored_model(model_id))
        self._models[key] = name
        self._stock[key] = stock

    def set_stock(self, item_id: str, model_id: str | None, quantity: int) -> None:
        """改平台上已有规格的库存（模拟有人在卖家后台改、或平台自己扣减）。"""
        key = (item_id, _stored_model(model_id))
        if key not in self._models:
            raise ValueError("unknown model; call set_model first")
        self._stock[key] = quantity

    def set_write_outcome(self, item_id: str, model_id: str | None, outcome: str | None) -> None:
        """之后写这个规格时平台回 unsupported 或 platform_controlled（不改库存）；None 恢复。"""
        key = (item_id, _stored_model(model_id))
        if outcome is None:
            self._write_outcomes.pop(key, None)
            return
        if outcome not in (UNSUPPORTED, PLATFORM_CONTROLLED):
            raise ValueError(f"unsupported write outcome: {outcome!r}")
        self._write_outcomes[key] = outcome

    def set_order(self, snapshot: OrderSnapshot) -> None:
        """设（或替换）平台上的一个订单快照，原样给出。"""
        self._orders[snapshot.platform_order_id] = snapshot

    def stock(self, item_id: str, model_id: str | None) -> int | None:
        """平台上这个规格当前的库存；没有这个规格为 None。"""
        return self._stock.get((item_id, _stored_model(model_id)))

    def signed_webhook(
        self, events: Iterable[WebhookEvent], *, shop_id: str | None = None
    ) -> tuple[dict[str, str], bytes]:
        """拼一个签好名的 webhook：(请求头, 正文)。payload 原样放进正文。"""
        data = {
            "shop_id": self.shop_id if shop_id is None else shop_id,
            "events": [
                {
                    "platform_order_id": event.platform_order_id,
                    "platform_line_id": event.platform_line_id,
                    "action": event.action,
                    "event_key": event.event_key,
                    "payload": dict(event.payload),
                }
                for event in events
            ],
        }
        body = json.dumps(data, sort_keys=True).encode("utf-8")
        return {SIGNATURE_HEADER: self._sign(body)}, body

    # ---- 协议的九个动作 ----

    def authorize_url(self, state: str) -> str:
        params = {"client_id": CLIENT_ID, "redirect_uri": self._callback, "state": state}
        return f"https://{self._host}/oauth/authorize?{urlencode(params)}"

    def exchange_code(self, code: str, extra: Mapping[str, str]) -> TokenGrant:
        body = urlencode({"code": code, **extra})

        def check() -> PlatformError | None:
            if code not in self._codes:
                return Rejected("invalid_code")
            if extra.get("shop_id", self.shop_id) != self.shop_id:
                return Rejected("shop_mismatch")
            return None

        self._call(EXCHANGE_CODE, "POST", "/api/auth/token", body=body, check=check)
        self._codes.discard(code)
        return self._grant()

    def refresh_token(self, shop_id: str, refresh_token: str) -> TokenGrant:
        body = urlencode({"shop_id": shop_id, "refresh_token": refresh_token})

        def check() -> PlatformError | None:
            if shop_id != self.shop_id:
                return Rejected("shop_mismatch")
            if refresh_token not in self._refresh_tokens:
                return AuthFailed("invalid_refresh_token")
            return None

        self._call(REFRESH_TOKEN, "POST", "/api/auth/refresh", body=body, check=check)
        self._refresh_tokens.discard(refresh_token)
        return self._grant()

    def list_models(self, auth: ShopAuth) -> list[PlatformModel]:
        self._call(LIST_MODELS, "GET", "/api/product/models", auth=auth)
        return [
            PlatformModel(item_id=item_id, model_id=_protocol_model(model_id), name=name)
            for (item_id, model_id), name in sorted(self._models.items())
        ]

    def read_stock(
        self, auth: ShopAuth, models: Iterable[tuple[str, str]]
    ) -> dict[tuple[str, str], int]:
        models = list(models)
        item_ids = ",".join(sorted({item_id for item_id, _ in models}))
        self._call(READ_STOCK, "GET", "/api/product/stock", auth=auth, params={"items": item_ids})
        result = {}
        for item_id, model_id in models:
            key = self._lookup(item_id, model_id)
            if key is not None:
                result[(item_id, model_id)] = self._stock[key]
        return result

    def write_stock(
        self, auth: ShopAuth, item_id: str, model_id: str, quantity: int
    ) -> WriteResult:
        self.writes.append(StockWrite(item_id=item_id, model_id=model_id, quantity=quantity))
        key = self._lookup(item_id, model_id)
        platform_model = model_id if key is None else key[1]
        payload = {"item_id": item_id, "model_id": platform_model, "seller_stock": quantity}
        body = json.dumps(payload)

        def check() -> PlatformError | None:
            if key is None:
                return Rejected("model_not_found")
            if type(quantity) is not int or quantity < 0:
                return Rejected("invalid_stock")
            return None

        self._call(WRITE_STOCK, "POST", "/api/product/stock", auth=auth, body=body, check=check)
        outcome = self._write_outcomes.get(key)
        if outcome is not None:
            return WriteResult(outcome=outcome, confirmed_quantity=None)
        self._stock[key] = quantity
        return WriteResult(outcome=CONFIRMED, confirmed_quantity=quantity)

    def pull_orders(
        self,
        auth: ShopAuth,
        updated_from: datetime,
        updated_to: datetime,
        page_token: str | None,
    ) -> OrderPage:
        _naive(updated_from, "updated_from")
        _naive(updated_to, "updated_to")
        params = {
            "update_time_from": updated_from.isoformat(),
            "update_time_to": updated_to.isoformat(),
            "cursor": page_token or "",
        }

        def check() -> PlatformError | None:
            if page_token is not None and not page_token.isdigit():
                return Rejected("invalid_cursor")
            return None

        self._call(PULL_ORDERS, "GET", "/api/orders", auth=auth, params=params, check=check)
        orders = self._orders.values()
        matched = [order for order in orders if updated_from <= order.updated_at < updated_to]
        matched.sort(key=lambda order: (order.updated_at, order.platform_order_id))
        start = int(page_token) if page_token else 0
        end = start + self._page_size
        next_page_token = str(end) if end < len(matched) else None
        return OrderPage(orders=tuple(matched[start:end]), next_page_token=next_page_token)

    def read_order(self, auth: ShopAuth, platform_order_id: str) -> OrderSnapshot | None:
        params = {"order_id": platform_order_id}
        self._call(READ_ORDER, "GET", "/api/orders/detail", auth=auth, params=params)
        return self._orders.get(platform_order_id)

    def parse_webhook(self, headers: Mapping[str, str], body: bytes) -> WebhookBatch:
        signature = _header(headers, SIGNATURE_HEADER)
        expected = self._sign(body)
        given = (signature or "").encode("utf-8", "replace")
        if signature is None or not hmac.compare_digest(given, expected.encode("ascii")):
            raise SignatureInvalid()
        try:
            data = json.loads(body)
            events = tuple(_webhook_event(item) for item in data["events"])
            return WebhookBatch(shop_id=data["shop_id"], events=events)
        except (ValueError, KeyError, TypeError):
            raise Rejected("invalid_webhook_body") from None

    # ---- 内部 ----

    def _grant(self) -> TokenGrant:
        self._serial += 1
        now = self._now()
        access = f"mock-access-{self.shop_id}-{self._serial}"
        refresh = f"mock-refresh-{self.shop_id}-{self._serial}"
        self._access_tokens.add(access)
        self._refresh_tokens.add(refresh)
        self.current_access_token = access
        self.current_refresh_token = refresh
        return TokenGrant(
            access_token=access,
            access_expires_at=now + ACCESS_TTL,
            refresh_token=refresh,
            refresh_expires_at=now + REFRESH_TTL,
            shop_id=self.shop_id,
            capabilities={key: AVAILABLE for key in CAPABILITIES},
        )

    def _sign(self, body: bytes) -> str:
        return hmac.new(self._webhook_secret, body, hashlib.sha256).hexdigest()

    def _lookup(self, item_id: str, model_id: str) -> tuple[str, str] | None:
        """协议里的 (item_id, model_id) 对回平台上的规格；对不上为 None。"""
        if model_id == NO_MODEL:
            key = (item_id, _PLATFORM_NO_MODEL)
        elif isinstance(model_id, str) and model_id:
            key = (item_id, model_id)
        else:
            return None
        return key if key in self._models else None

    def _take(self, action: str) -> PlatformError | None:
        queued = self._queued.get(action)
        if not queued:
            return None
        error = queued.pop(0)
        return None if error is None else _failure(error)

    def _call(
        self,
        action: str,
        method: str,
        path: str,
        *,
        auth: ShopAuth | None = None,
        params: Mapping[str, str] | None = None,
        body: str | None = None,
        check: Callable[[], PlatformError | None] | None = None,
    ) -> None:
        """模拟一次出站请求：记下请求、经 log_call 记日志，失败时抛 base 的异常。

        先取排好的结果，再验访问令牌与店铺，最后做这个动作自己的检查。
        """
        query = dict(params or {})
        query["client_id"] = CLIENT_ID
        if auth is not None:
            query["shop_id"] = auth.shop_id
            query["access_token"] = auth.access_token
        url = f"https://{self._host}{path}?{urlencode(query)}"
        self.requests.append(MockRequest(method=method, url=url, body=body))
        error = self._take(action)
        if error is None and auth is not None:
            if auth.access_token not in self._access_tokens:
                error = AuthFailed("invalid_access_token")
            elif auth.shop_id != self.shop_id:
                error = Rejected("shop_mismatch")
        if error is None and check is not None:
            error = check()
        if error is None:
            log_call(_logger, method, url, 200)
            return
        log_call(_logger, method, url, _STATUS[type(error)])
        try:
            raise MockTransportError(f"{method} {url} failed; body: {body}")
        except MockTransportError:
            _logger.warning("platform call failed: %s", describe_error(error))
            raise error from None
