"""发 Telegram 消息（docs/PLATFORM_CHANNELS.md 第 8、9 节）。

TelegramSender.send 用标准库调 Bot API 的 sendMessage：POST 表单，超时 10 秒，
HTTP 状态 200 且响应 JSON 的 ok 为真才算成功。地址里带机器人令牌，所以失败时日志与异常
只记底层异常的类名与 HTTP 状态码，不带地址、请求体与响应原文，也不接异常链
（同 app/platforms/base.py 的出站脱敏）。

build_sender 按配置给出发送者；令牌与会话 ID 缺一项即未配置，返回 None。
"""

import json
import logging
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from app.services.platform_config import PlatformSecrets

TELEGRAM_API = "https://api.telegram.org"
SEND_TIMEOUT_SECONDS = 10
# sendMessage 的响应远小于这个上限；多出的不读。
_MAX_RESPONSE_BYTES = 65536

# 写到 app.api 的子日志器：app/api/requests.py 给 app.api 挂了输出，生产上看得到。
_log = logging.getLogger("app.api.telegram")


class TelegramError(Exception):
    """发送失败。str 与 repr 只含底层异常的类名与 HTTP 状态码（没有状态码记 no-status）。"""

    def __init__(self, reason: str, status: int | None = None) -> None:
        super().__init__(reason, status)
        self.reason = reason
        self.status = status

    def __str__(self) -> str:
        shown = "no-status" if self.status is None else str(self.status)
        return f"{self.reason} status={shown}"

    def __repr__(self) -> str:
        return f"TelegramError({self})"


class TelegramSender:
    """一个机器人发到一个会话。令牌不进 repr。"""

    def __init__(self, token: str, chat_id: str) -> None:
        self._token = token
        self.chat_id = chat_id

    def __repr__(self) -> str:
        return f"TelegramSender(chat_id={self.chat_id!r})"

    def send(self, text: str) -> None:
        """发一条消息；失败记一行警告并抛 TelegramError。"""
        request = Request(
            f"{TELEGRAM_API}/bot{self._token}/sendMessage",
            data=urlencode({"chat_id": self.chat_id, "text": text}).encode("utf-8"),
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            method="POST",
        )
        status: int | None = None
        reason: str | None = None
        try:
            with urlopen(request, timeout=SEND_TIMEOUT_SECONDS) as response:
                status = response.status
                raw = response.read(_MAX_RESPONSE_BYTES)
            if status != 200:
                reason = "UnexpectedStatus"
            else:
                payload = json.loads(raw)
                if not (isinstance(payload, dict) and payload.get("ok") is True):
                    reason = "NotOk"
        except HTTPError as exc:
            # HTTPError 的消息与 url 带着地址；只取状态码。
            status = exc.code
            reason = type(exc).__name__
            exc.close()
        except Exception as exc:
            # 超时、连接中断、响应不是 JSON 等：一律只记类名。
            reason = type(exc).__name__
        if reason is None:
            return
        error = TelegramError(reason, status)
        _log.warning("telegram send failed: %s", error)
        raise error


def build_sender(secrets: PlatformSecrets) -> TelegramSender | None:
    """令牌与会话 ID 都有时返回 TelegramSender，否则返回 None（未配置）。"""
    if secrets.telegram_token is None or secrets.telegram_chat_id is None:
        return None
    return TelegramSender(secrets.telegram_token, secrets.telegram_chat_id)
