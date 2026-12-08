"""平台授权与平台作业的规则（docs/PLATFORM_CHANNELS.md 第 2、3、4、8 节；契约 0.22 §8.6 第 4 条）。

纯函数：不碰数据库、时钟、网络与文件，时间由调用方传入。只用标准库；令牌加解密要加载
cryptography 的编译扩展，另放 app/domain/platform_cipher.py，这里不 import 它。
"""

import base64
import binascii
import hashlib
import hmac
from datetime import datetime, timedelta
from typing import Any

# ---- 一，主密钥 ----

MASTER_KEY_BYTES = 32


def parse_master_key(text: str) -> bytes | None:
    """解析 secrets 文件的内容。

    去掉末尾的换行后为空返回 None（未配置）；否则须为标准 base64、解出恰好 32 字节。
    不合格报 ValueError，消息里不带输入内容。
    """
    if not isinstance(text, str):
        raise ValueError("master key must be text")
    stripped = text.rstrip("\r\n")
    if not stripped:
        return None
    try:
        raw = base64.b64decode(stripped, validate=True)
    except (binascii.Error, ValueError):
        # 不接异常链：binascii 的消息可能带出输入的片段。
        raise ValueError("master key is not valid base64") from None
    if len(raw) != MASTER_KEY_BYTES:
        raise ValueError(f"master key must decode to exactly {MASTER_KEY_BYTES} bytes")
    return raw


# ---- 三，授权 state ----

STATE_TTL = timedelta(minutes=10)
_STATE_LABEL = "oauth_state"

STATE_OK = "ok"
STATE_UNKNOWN = "unknown"
STATE_USED = "used"
STATE_EXPIRED = "expired"
STATE_PLATFORM_MISMATCH = "platform_mismatch"


def derive_state(key: bytes, oauth_state_id: str) -> str:
    """授权 state：HMAC-SHA256(主密钥, "oauth_state\\n" + oauth_state_id)。

    32 字节结果编成 URL 安全、无填充的 base64（43 字符）。库里只存它的 state_hash。
    """
    if not isinstance(key, bytes) or len(key) != MASTER_KEY_BYTES:
        raise ValueError(f"key must be {MASTER_KEY_BYTES} bytes")
    if not isinstance(oauth_state_id, str) or not oauth_state_id:
        raise ValueError("oauth_state_id must be a non-empty string")
    message = f"{_STATE_LABEL}\n{oauth_state_id}".encode()
    digest = hmac.new(key, message, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def state_hash(text: str) -> str:
    """state 原文 UTF-8 的 SHA-256 小写十六进制（库里只存它）。"""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def check_state(row: Any, *, platform: str, now: datetime) -> str:
    """判回调时读到的 state 行。

    按先后只报第一个：unknown、used、expired、platform_mismatch，否则 ok。
    row 为 None 或带 platform、expires_at、used_at 的只读对象。恰好在 expires_at 那一刻已过期。
    """
    if row is None:
        return STATE_UNKNOWN
    if row.used_at is not None:
        return STATE_USED
    if now >= row.expires_at:
        return STATE_EXPIRED
    if row.platform != platform:
        return STATE_PLATFORM_MISMATCH
    return STATE_OK


# ---- 四，能力矩阵 ----

READ_MODELS = "read_models"
READ_STOCK = "read_stock"
WRITE_STOCK = "write_stock"
READ_ORDERS = "read_orders"
WEBHOOK = "webhook"
CAPABILITIES = (READ_MODELS, READ_STOCK, WRITE_STOCK, READ_ORDERS, WEBHOOK)

AVAILABLE = "available"
PENDING = "pending"
UNAVAILABLE = "unavailable"
CAPABILITY_VALUES = (AVAILABLE, PENDING, UNAVAILABLE)

AUTO = "auto"
ACTIVE = "active"


def normalize_capabilities(value: Any) -> dict[str, str]:
    """只许五个能力键、值只许 available、pending、unavailable；缺的键补 unavailable，返回新字典。"""
    if not isinstance(value, dict):
        raise ValueError("capabilities must be an object")
    for key, item in value.items():
        if key not in CAPABILITIES:
            raise ValueError(f"unknown capability: {key!r}")
        if item not in CAPABILITY_VALUES:
            raise ValueError(f"invalid value for capability {key}")
    return {key: value.get(key, UNAVAILABLE) for key in CAPABILITIES}


def _running(mode: str, status: str, capabilities: dict[str, str], *needed: str) -> bool:
    if mode != AUTO or status != ACTIVE:
        return False
    return all(capabilities.get(key) == AVAILABLE for key in needed)


def auto_sync_allowed(mode: str, status: str, capabilities: dict[str, str]) -> bool:
    """自动同步：auto、active，写库存与读订单都可用（webhook 不是必需，补拉要读订单）。"""
    return _running(mode, status, capabilities, WRITE_STOCK, READ_ORDERS)


def pull_allowed(mode: str, status: str, capabilities: dict[str, str]) -> bool:
    """补拉订单：auto、active，读订单可用。"""
    return _running(mode, status, capabilities, READ_ORDERS)


def readback_allowed(mode: str, status: str, capabilities: dict[str, str]) -> bool:
    """读回展示库存：auto、active，读库存可用。"""
    return _running(mode, status, capabilities, READ_STOCK)


# ---- 五，作业与锁名 ----

TOKEN_REFRESH_JOB = "platform-token-refresh"
OAUTH_STATE_PURGE_JOB = "platform-oauth-state-purge"
INBOX_JOB = "platform-inbox"
ORDER_PULL_JOB = "platform-order-pull"
PUBLISH_JOB = "platform-publish"
READBACK_JOB = "platform-readback"
RECONCILE_JOB = "platform-reconcile"
ALERT_NOTIFY_JOB = "platform-alert-notify"
PLATFORM_JOBS = (
    TOKEN_REFRESH_JOB,
    OAUTH_STATE_PURGE_JOB,
    INBOX_JOB,
    ORDER_PULL_JOB,
    PUBLISH_JOB,
    READBACK_JOB,
    RECONCILE_JOB,
    ALERT_NOTIFY_JOB,
)

JOB_LOCK_KIND = "platform_job"


def job_lock_name(database: str, job: str) -> str:
    """作业的命名锁锁名（契约 §7.1 带数据库名）。

    database、platform_job、job 以换行连接后 UTF-8 的 SHA-256 小写十六进制。
    """
    if job not in PLATFORM_JOBS:
        raise ValueError(f"unknown platform job: {job!r}")
    if not isinstance(database, str) or not database or "\n" in database:
        raise ValueError(f"invalid database name: {database!r}")
    return hashlib.sha256("\n".join((database, JOB_LOCK_KIND, job)).encode("utf-8")).hexdigest()


# ---- 六，退避 ----

MAX_BACKOFF_MINUTES = 60


def backoff_minutes(attempts: int) -> int:
    """第 attempts 次失败后的等待分钟数：min(2 ** attempts, 60)；补拉与发布失败的重试共用。"""
    if isinstance(attempts, bool) or not isinstance(attempts, int) or attempts < 0:
        raise ValueError("attempts must be a non-negative integer")
    # 2 ** 6 已超过上限：先比较再求幂，attempts 很大时不算一个巨大的整数。
    if attempts >= 6:
        return MAX_BACKOFF_MINUTES
    return min(2**attempts, MAX_BACKOFF_MINUTES)


# ---- 七，告警种类 ----

ALERT_KINDS = (
    "auth_failed",
    "core_rejected",
    "inbox_stuck",
    "publish_failed",
    "readback_mismatch",
    "over_allocated",
    "reconcile_discrepancy",
    "invariant_violation",
)


# ---- 八，作业周期（设计只写“定时”“每隔几秒”，数是补的；之后的任务只用这里的值） ----

JOB_INTERVALS = {
    TOKEN_REFRESH_JOB: timedelta(minutes=5),
    OAUTH_STATE_PURGE_JOB: timedelta(hours=1),
    INBOX_JOB: timedelta(seconds=5),
    ORDER_PULL_JOB: timedelta(minutes=2),
    PUBLISH_JOB: timedelta(minutes=1),
    READBACK_JOB: timedelta(minutes=30),
    # 每轮先做管理员请求的对账；定时对账每 24 小时一次（CORE-TASK-123）。
    RECONCILE_JOB: timedelta(minutes=1),
    ALERT_NOTIFY_JOB: timedelta(seconds=60),
}

# 访问令牌到期前这么久就刷新。
REFRESH_AHEAD = timedelta(minutes=30)
