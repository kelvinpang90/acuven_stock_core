import re

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from app.domain.environment import parse_admin_enabled, parse_core_env
from app.domain.reservations import TTL_DEFAULT, parse_ttl_seconds

# compose 的文件型 secret 在容器里的默认挂载目录（docker-compose.yml 的 secrets）。
SECRETS_DIR = "/run/secrets"
_CHAT_ID = re.compile(r"-?[0-9]{1,20}")


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="CORE_")

    # 必填、无默认值：没写 CORE_ENV 就启动失败，不会默认成某个环境。
    env: str
    # 镜像构建时由 Dockerfile 的 GIT_SHA 构建参数写进 CORE_GIT_SHA；健康检查原样返回。
    git_sha: str = "unknown"
    # API 必填（契约 6.1 启动核对）：为空时 create_app 拒绝启动。默认值留空，
    # 是为了运维命令行的 --help 与参数错误不需要它；连库的命令同样拒绝空值。
    database_url: str = ""
    # 预留有效期（秒，契约 5.6，Q-53）：60–3600 的整数，不设为 900；
    # 不合格时构造失败，API 与命令行都拒绝启动。只在启动时读。
    reservation_ttl_seconds: int = TTL_DEFAULT
    # 后台开关（契约 6.1，Q-87）：只认 true 与 false，不设为 false；不合格时构造失败，
    # API 与命令行都拒绝启动。只在启动时读；Demo 实例上为 true 时拒绝启动。
    admin_enabled: bool = False
    # 平台令牌加密主密钥与 Telegram 机器人令牌（契约 8.6 第 6 条）：容器里 secrets 文件的路径，
    # 内容不进环境变量。只在后台开关为真时于启动时读（app.services.platform_config）。
    token_key_file: str = f"{SECRETS_DIR}/core_token_key"
    telegram_token_file: str = f"{SECRETS_DIR}/core_telegram_token"
    # 接收告警的 Telegram 会话 ID：不设为空；不空时只许可选的负号加 1 到 20 位数字。
    telegram_chat_id: str = ""

    @field_validator("env")
    @classmethod
    def _check_env(cls, value: str) -> str:
        return parse_core_env(value)

    @field_validator("reservation_ttl_seconds", mode="before")
    @classmethod
    def _check_reservation_ttl_seconds(cls, value):
        # 环境变量读进来是字符串：只收十进制数字，不收符号、空白与小数。
        if isinstance(value, str):
            if not (value.isascii() and value.isdigit()):
                raise ValueError("CORE_RESERVATION_TTL_SECONDS must be an integer")
            value = int(value)
        return parse_ttl_seconds(value)

    @field_validator("admin_enabled", mode="before")
    @classmethod
    def _check_admin_enabled(cls, value):
        # 环境变量读进来是字符串，严格按 true 与 false 判；代码里直接传布尔值时原样收下。
        if isinstance(value, bool):
            return value
        if not isinstance(value, str):
            raise ValueError("CORE_ADMIN_ENABLED must be true or false")
        return parse_admin_enabled(value)

    @field_validator("telegram_chat_id")
    @classmethod
    def _check_telegram_chat_id(cls, value: str) -> str:
        if value and not _CHAT_ID.fullmatch(value):
            raise ValueError("CORE_TELEGRAM_CHAT_ID must be an optional minus and 1-20 digits")
        return value
