"""平台适配器的协议、数据类、异常与出站请求脱敏（docs/PLATFORM_CHANNELS.md 第 9、10 节）。

只用标准库。真实适配器（工作包 P4f、P4g）与 app/platforms/mock.py 的模拟平台都照这里写，
都跑 tests/unit/platform_contract.py 的合同测试夹具。时间都是不带时区的 UTC datetime。
"""

import logging
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import datetime
from typing import Protocol
from urllib.parse import urlsplit

# 平台商品没有规格时，适配器对外给出与接收的规格 ID（Kelvin 2026-12-07 定）。
NO_MODEL = "-"

# ---- 九个动作：设计第 10 节的七个，加授权的两个（第 2 节，补的） ----

AUTHORIZE_URL = "authorize_url"
EXCHANGE_CODE = "exchange_code"
REFRESH_TOKEN = "refresh_token"
LIST_MODELS = "list_models"
READ_STOCK = "read_stock"
WRITE_STOCK = "write_stock"
PULL_ORDERS = "pull_orders"
READ_ORDER = "read_order"
PARSE_WEBHOOK = "parse_webhook"
ACTIONS = (
    AUTHORIZE_URL,
    EXCHANGE_CODE,
    REFRESH_TOKEN,
    LIST_MODELS,
    READ_STOCK,
    WRITE_STOCK,
    PULL_ORDERS,
    READ_ORDER,
    PARSE_WEBHOOK,
)
# 要调平台接口、可能失败的动作；authorize_url 只拼地址，parse_webhook 只验签与解析。
REMOTE_ACTIONS = (
    EXCHANGE_CODE,
    REFRESH_TOKEN,
    LIST_MODELS,
    READ_STOCK,
    WRITE_STOCK,
    PULL_ORDERS,
    READ_ORDER,
)

# ---- 写库存的结果（设计第 4 节；明确失败与结果未知用异常表示） ----

CONFIRMED = "confirmed"
UNSUPPORTED = "unsupported"
PLATFORM_CONTROLLED = "platform_controlled"
WRITE_OUTCOMES = (CONFIRMED, UNSUPPORTED, PLATFORM_CONTROLLED)


# ---- 数据类 ----


@dataclass(frozen=True)
class ShopAuth:
    """调店铺接口用的身份；repr 不带访问令牌。"""

    shop_id: str
    access_token: str = field(repr=False)


@dataclass(frozen=True)
class TokenGrant:
    """换令牌或刷新令牌的结果；repr 不带两个令牌。"""

    access_token: str = field(repr=False)
    access_expires_at: datetime
    refresh_token: str = field(repr=False)
    refresh_expires_at: datetime | None
    shop_id: str
    capabilities: Mapping[str, str]  # 键与值同 app/domain/platform_auth.py 的能力矩阵


@dataclass(frozen=True)
class PlatformModel:
    item_id: str
    model_id: str  # 没有规格为 NO_MODEL
    name: str


@dataclass(frozen=True)
class WriteResult:
    outcome: str  # WRITE_OUTCOMES 之一
    confirmed_quantity: int | None  # 平台确认的件数，平台没给为 None

    def __post_init__(self) -> None:
        if self.outcome not in WRITE_OUTCOMES:
            raise ValueError(f"unknown write outcome: {self.outcome!r}")


@dataclass(frozen=True)
class OrderLine:
    platform_line_id: str
    platform_item_id: str
    platform_model_id: str  # 没有规格为 NO_MODEL
    quantity: int  # 下单的件数
    cancelled_total: int  # 这一行累计已取消的件数


@dataclass(frozen=True)
class CancellationLine:
    platform_line_id: str
    quantity: int  # 这一次取消的件数
    cancelled_total: int  # 这一次之后这一行累计已取消的件数


@dataclass(frozen=True)
class Cancellation:
    """一次取消（一次退款）。"""

    refund_id: str | None
    platform_time: datetime
    lines: tuple[CancellationLine, ...]


@dataclass(frozen=True)
class PackageLine:
    platform_line_id: str
    quantity: int  # 这个包裹里这一行的件数


@dataclass(frozen=True)
class Package:
    package_id: str
    platform_time: datetime
    lines: tuple[PackageLine, ...]


@dataclass(frozen=True)
class OrderSnapshot:
    """平台上一个订单当前的样子。

    updated_at 是平台记录的订单最近更新时间；各状态的平台时间没有为 None。
    退货收到不在快照里（return_received 只由后台登记，CORE-TASK-086）。
    """

    platform_order_id: str
    shop_id: str
    updated_at: datetime
    created_at: datetime | None
    ready_to_ship_at: datetime | None
    return_requested_at: datetime | None
    lines: tuple[OrderLine, ...]
    cancellations: tuple[Cancellation, ...] = ()
    packages: tuple[Package, ...] = ()


@dataclass(frozen=True)
class OrderPage:
    orders: tuple[OrderSnapshot, ...]
    next_page_token: str | None  # None 为最后一页


@dataclass(frozen=True)
class WebhookEvent:
    platform_order_id: str
    platform_line_id: str  # 订单级的动作为空串（契约 §5.10 platform_events）
    action: str  # app/domain/platform_events.py 的 ACTIONS 之一，不含 return_received
    event_key: str  # 平台事件 ID
    payload: Mapping  # app/domain/platform_events.py 的 parse_payload 收的形状


@dataclass(frozen=True)
class WebhookBatch:
    shop_id: str
    events: tuple[WebhookEvent, ...]


# ---- 异常 ----


class PlatformError(Exception):
    """调平台失败的基类；code 为平台的错误码（可空）。str 与 repr 只含类名与 code。"""

    def __init__(self, code: str | None = None) -> None:
        super().__init__(code)
        self.code = code

    def __str__(self) -> str:
        return describe_error(self)

    def __repr__(self) -> str:
        return describe_error(self)


class Rejected(PlatformError):
    """明确失败：平台确认这次没做。"""


class Unknown(PlatformError):
    """结果未知：超时、连接中断，平台可能做了也可能没做。"""


class RateLimited(PlatformError):
    """被平台限流；retry_after_seconds 是平台给的等待秒数（可空），不进 str。"""

    def __init__(self, code: str | None = None, retry_after_seconds: int | None = None) -> None:
        super().__init__(code)
        self.retry_after_seconds = retry_after_seconds


class AuthRevoked(PlatformError):
    """店铺撤销了授权。"""


class AuthFailed(PlatformError):
    """令牌失效或获批的 scope 不足。"""


class SignatureInvalid(PlatformError):
    """webhook 验签不过：签名不对或缺签名头。"""


# ---- 出站请求脱敏（设计第 9 节） ----

_UNPARSED = "<unparsed>"


def describe_call(method: str, url: str, status: int | None) -> str:
    """一次出站请求的日志文本：方法、主机之后的路径与状态码。

    去掉 scheme、用户信息、主机、端口、查询串与片段；没有状态码（超时、连接中断）
    记 no-status。不带 // 的 user:pw@host/path 会被拆成 scheme 加路径、密码落进路径，
    这类解析不出主机又不以 / 开头的地址，路径一律记 <unparsed>。
    """
    try:
        parts = urlsplit(url)
    except ValueError:
        parts = None
    if parts is None or (not parts.netloc and not parts.path.startswith("/")):
        path = _UNPARSED
    else:
        path = parts.path or "/"
    shown = "no-status" if status is None else str(status)
    return f"{method.upper()} {path} {shown}"


def log_call(logger: logging.Logger, method: str, url: str, status: int | None) -> None:
    """经 describe_call 记一行 INFO。适配器的出站请求只经这里记日志。"""
    logger.info("platform call %s", describe_call(method, url, status))


def describe_error(exc: BaseException) -> str:
    """异常只给类名与平台错误码（PlatformError 的 code），不给消息与异常链。"""
    name = type(exc).__name__
    code = exc.code if isinstance(exc, PlatformError) else None
    if code is None:
        return name
    return f"{name}(code={code})"


# ---- 协议 ----


class PlatformAdapter(Protocol):
    """一个平台的适配器（设计第 10 节），实现九个动作。

    规格 ID 的约定（补的，Kelvin 2026-12-07 定）：平台商品没有规格时，适配器对外给出
    与接收的规格 ID 一律是 NO_MODEL（减号一个字符），不用空串或 None。契约 2.9 库里存的、
    CORE-TASK-102 挂上平台商品时填的就是它；平台订单事件、读写库存与 CORE-TASK-162
    都按平台商品 ID 与规格 ID 这一对找平台商品。PlatformModel 的 model_id、read_stock
    收的规格与返回的键、write_stock 的 model_id、OrderSnapshot 各行与 WebhookBatch 的
    payload 各行的 platform_model_id 都照此。平台自己的表示（空串、0、缺字段等）由适配器
    在边界上换算，进出两个方向都换。

    出站脱敏：只经 log_call、describe_error 记日志；只抛本模块的异常，底层异常不带
    cause 往外传（raise … from None）。日志与异常里不带令牌、查询串、请求头与请求体。
    只在数据库事务之外调用（设计第 10 节）。
    """

    platform: str

    def authorize_url(self, state: str) -> str:
        """平台授权页的地址，带上 state；回调地址由适配器自己的配置给。"""

    def exchange_code(self, code: str, extra: Mapping[str, str]) -> TokenGrant:
        """用授权码换令牌；extra 是回调查询串里 code 与 state 以外的参数。"""

    def refresh_token(self, shop_id: str, refresh_token: str) -> TokenGrant:
        """用刷新令牌换一组新令牌（刷新令牌常是一次性的，调用方拿到就存）。"""

    def list_models(self, auth: ShopAuth) -> list[PlatformModel]:
        """店铺的全部平台商品规格。"""

    def read_stock(
        self, auth: ShopAuth, models: Iterable[tuple[str, str]]
    ) -> dict[tuple[str, str], int]:
        """读 (item_id, model_id) 各自的展示库存；平台上没有的不在结果里。"""

    def write_stock(
        self, auth: ShopAuth, item_id: str, model_id: str, quantity: int
    ) -> WriteResult:
        """把这个规格的库存设为 quantity（绝对值，不是增减）。"""

    def pull_orders(
        self,
        auth: ShopAuth,
        updated_from: datetime,
        updated_to: datetime,
        page_token: str | None,
    ) -> OrderPage:
        """updated_from ≤ updated_at < updated_to 的订单（左闭右开），一页一页拉。"""

    def read_order(self, auth: ShopAuth, platform_order_id: str) -> OrderSnapshot | None:
        """一个订单的快照；平台上没有为 None。"""

    def parse_webhook(self, headers: Mapping[str, str], body: bytes) -> WebhookBatch:
        """先验签再解析；签名不对或缺签名头抛 SignatureInvalid。"""
