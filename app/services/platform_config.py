"""平台令牌加密主密钥与 Telegram 告警机器人的配置。

契约 8.6 第 6 条，docs/PLATFORM_CHANNELS.md 第 2、8、9 节：两个令牌经 compose 的文件型 secret
挂进容器，不进库、不进环境变量与日志。文件不存在或内容为空表示未配置
（compose 在宿主机没配文件时挂空设备）；文件存在却读不出或不合格时报 ValueError，
消息只写键名、不写内容。
"""

import re
from dataclasses import dataclass, field

from app.config import Settings
from app.domain.platform_auth import parse_master_key

TOKEN_KEY_FILE = "CORE_TOKEN_KEY_FILE"
TELEGRAM_TOKEN_FILE = "CORE_TELEGRAM_TOKEN_FILE"
TELEGRAM_CHAT_ID = "CORE_TELEGRAM_CHAT_ID"
# 两个文件的内容都只有一行，远小于这个上限；超过即不合格，不整个读进内存。
_MAX_BYTES = 4096
_TELEGRAM_TOKEN = re.compile(r"[!-~]{1,128}")


@dataclass(frozen=True)
class PlatformSecrets:
    """未配置的项为 None。令牌不进 repr，免得被日志或异常带出。"""

    token_key: bytes | None = field(default=None, repr=False)
    telegram_token: str | None = field(default=None, repr=False)
    telegram_chat_id: str | None = None


UNCONFIGURED = PlatformSecrets()


def _read_secret(path: str, key: str) -> str:
    """读出文件内容；文件不存在返回空串（未配置）。"""
    try:
        with open(path, "rb") as file:
            raw = file.read(_MAX_BYTES + 1)
    except FileNotFoundError:
        return ""
    except OSError:
        # 不接异常链：只写键名。
        raise ValueError(f"{key} cannot be read") from None
    if len(raw) > _MAX_BYTES:
        raise ValueError(f"{key} is too large")
    try:
        return raw.decode("ascii")
    except UnicodeDecodeError:
        raise ValueError(f"{key} must contain ASCII text") from None


def _parse_telegram_token(text: str) -> str | None:
    stripped = text.rstrip("\r\n")
    if not stripped:
        return None
    if not _TELEGRAM_TOKEN.fullmatch(stripped):
        raise ValueError(
            f"{TELEGRAM_TOKEN_FILE} must contain 1-128 printable ASCII non-whitespace characters"
        )
    return stripped


def load_platform_secrets(settings: Settings) -> PlatformSecrets:
    """读主密钥与 Telegram 令牌两个文件，连同 chat_id 返回；不合格报 ValueError。"""
    key_text = _read_secret(settings.token_key_file, TOKEN_KEY_FILE)
    try:
        token_key = parse_master_key(key_text)
    except ValueError as exc:
        # parse_master_key 的消息不带输入内容。
        raise ValueError(f"{TOKEN_KEY_FILE} is invalid: {exc}") from None
    telegram_token = _parse_telegram_token(
        _read_secret(settings.telegram_token_file, TELEGRAM_TOKEN_FILE)
    )
    chat_id = settings.telegram_chat_id or None
    # 两项要么都配、要么都不配（docs/PLATFORM_CHANNELS.md 第 8 节）。
    if (telegram_token is None) != (chat_id is None):
        raise ValueError(f"{TELEGRAM_TOKEN_FILE} and {TELEGRAM_CHAT_ID} must be set together")
    return PlatformSecrets(token_key, telegram_token, chat_id)
