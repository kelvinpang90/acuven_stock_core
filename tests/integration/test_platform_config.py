"""平台令牌加密主密钥与 Telegram 告警机器人的配置（CORE-TASK-114，契约 8.6 第 6 条）。

读文件的测试不连库；create_app 照常启动的测试在真 MySQL 上跑（启动核对要读实例标记）。
拒绝启动的测试在连库之前就被拒，不需要库。
"""

import base64
import logging
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.config import Settings
from app.domain.environment import DEMO, PRODUCTION
from app.main import create_app
from app.services.platform_config import PlatformSecrets, load_platform_secrets
from tests.integration.conftest import instance_marked
from tests.integration.test_instance_check import api_settings, assert_one_line_without_secrets

KEY = bytes(range(32))
KEY_TEXT = base64.b64encode(KEY).decode()
TOKEN = "123456789:AAH-telegram_bot-token"
CHAT_ID = "-1001234567890"


def paths(tmp_path: Path) -> tuple[Path, Path]:
    return tmp_path / "core_token_key", tmp_path / "core_telegram_token"


def write_files(tmp_path: Path, key: str | None, token: str | None) -> tuple[Path, Path]:
    """None 表示不建这个文件。"""
    key_path, token_path = paths(tmp_path)
    for path, text in ((key_path, key), (token_path, token)):
        if text is not None:
            path.write_bytes(text.encode())
    return key_path, token_path


def file_settings(
    key_path: Path | str, token_path: Path | str, chat_id: str = "", **extra
) -> Settings:
    return Settings(
        env=DEMO,
        token_key_file=str(key_path),
        telegram_token_file=str(token_path),
        telegram_chat_id=chat_id,
        **extra,
    )


def load(tmp_path: Path, key: str | None, token: str | None, chat_id: str = "") -> PlatformSecrets:
    return load_platform_secrets(file_settings(*write_files(tmp_path, key, token), chat_id))


def rejected(tmp_path: Path, key: str | None, token: str | None, chat_id: str = "") -> str:
    with pytest.raises(ValueError) as caught:
        load(tmp_path, key, token, chat_id)
    message = str(caught.value)
    # 消息只写键名，不带文件内容。
    for content in (key, token):
        if content and content.strip():
            assert content.strip() not in message
    assert caught.value.__cause__ is None
    return message


# --- 读文件 ---


def test_missing_files_mean_unconfigured(tmp_path: Path) -> None:
    assert load(tmp_path, None, None) == PlatformSecrets(None, None, None)


@pytest.mark.parametrize("text", ["", "\n", "\r\n"], ids=["empty", "newline", "crlf"])
def test_empty_files_mean_unconfigured(tmp_path: Path, text: str) -> None:
    assert load(tmp_path, text, text) == PlatformSecrets(None, None, None)


def test_the_null_device_means_unconfigured() -> None:
    # compose 在宿主机没配文件时挂进的就是空设备。
    secrets = load_platform_secrets(file_settings(os.devnull, os.devnull))
    assert secrets == PlatformSecrets(None, None, None)


@pytest.mark.parametrize("ending", ["", "\n", "\r\n"], ids=["bare", "newline", "crlf"])
def test_valid_files_are_read(tmp_path: Path, ending: str) -> None:
    secrets = load(tmp_path, KEY_TEXT + ending, TOKEN + ending, CHAT_ID)
    assert secrets == PlatformSecrets(KEY, TOKEN, CHAT_ID)
    # 令牌不进 repr。
    assert KEY_TEXT not in repr(secrets) and TOKEN not in repr(secrets)
    assert repr(KEY) not in repr(secrets)


def test_only_the_master_key_is_configured(tmp_path: Path) -> None:
    assert load(tmp_path, KEY_TEXT + "\n", None) == PlatformSecrets(KEY, None, None)


def test_only_the_telegram_alerts_are_configured(tmp_path: Path) -> None:
    assert load(tmp_path, "", TOKEN, CHAT_ID) == PlatformSecrets(None, TOKEN, CHAT_ID)


@pytest.mark.parametrize(
    "key",
    [
        "not-a-valid-master-key!",
        base64.b64encode(bytes(16)).decode(),
        base64.b64encode(bytes(33)).decode(),
        f" {KEY_TEXT}",
        f"{KEY_TEXT} ",
        f"{KEY_TEXT}\n{KEY_TEXT}",
    ],
    ids=["not-base64", "short", "long", "leading-space", "trailing-space", "two-lines"],
)
def test_an_invalid_master_key_is_rejected(tmp_path: Path, key: str) -> None:
    message = rejected(tmp_path, key, None)
    assert "CORE_TOKEN_KEY_FILE" in message
    assert KEY_TEXT not in message


@pytest.mark.parametrize(
    "token",
    [
        "123:abc def",
        "123:abc\tdef",
        " 123:abcdef",
        "123:abcdef ",
        "123:abc\ndef",
        "123:abcdéf",
        "x" * 129,
    ],
    ids=["space", "tab", "leading-space", "trailing-space", "two-lines", "non-ascii", "too-long"],
)
def test_an_invalid_telegram_token_is_rejected(tmp_path: Path, token: str) -> None:
    message = rejected(tmp_path, None, token, CHAT_ID)
    assert "CORE_TELEGRAM_TOKEN_FILE" in message
    for part in token.split():
        assert part not in message


def test_a_telegram_token_of_128_characters_is_accepted(tmp_path: Path) -> None:
    token = "x" * 128
    assert load(tmp_path, None, token, CHAT_ID) == PlatformSecrets(None, token, CHAT_ID)


def test_a_telegram_token_without_a_chat_id_is_rejected(tmp_path: Path) -> None:
    message = rejected(tmp_path, KEY_TEXT, TOKEN)
    assert "CORE_TELEGRAM_TOKEN_FILE" in message and "CORE_TELEGRAM_CHAT_ID" in message


@pytest.mark.parametrize("token", [None, "", "\n"], ids=["missing", "empty", "newline"])
def test_a_chat_id_without_a_telegram_token_is_rejected(tmp_path: Path, token: str | None) -> None:
    message = rejected(tmp_path, KEY_TEXT, token, CHAT_ID)
    assert "CORE_TELEGRAM_TOKEN_FILE" in message and "CORE_TELEGRAM_CHAT_ID" in message
    assert CHAT_ID not in message


def test_an_unreadable_file_is_rejected(tmp_path: Path) -> None:
    # 路径存在却读不出：这里是一个目录。
    key_path, token_path = paths(tmp_path)
    key_path.mkdir()
    with pytest.raises(ValueError) as caught:
        load_platform_secrets(file_settings(key_path, token_path))
    assert "CORE_TOKEN_KEY_FILE" in str(caught.value)


def test_a_file_that_is_not_ascii_text_is_rejected(tmp_path: Path) -> None:
    key_path, token_path = paths(tmp_path)
    token_path.write_bytes(b"\xff\xfe123:abc")
    with pytest.raises(ValueError) as caught:
        load_platform_secrets(file_settings(key_path, token_path, CHAT_ID))
    assert "CORE_TELEGRAM_TOKEN_FILE" in str(caught.value)
    assert "123:abc" not in str(caught.value)


# --- 配置项 ---


def test_settings_default_to_the_compose_secret_paths(monkeypatch) -> None:
    for variable in ("CORE_TOKEN_KEY_FILE", "CORE_TELEGRAM_TOKEN_FILE", "CORE_TELEGRAM_CHAT_ID"):
        monkeypatch.delenv(variable, raising=False)
    settings = Settings(env=DEMO)
    assert settings.token_key_file == "/run/secrets/core_token_key"
    assert settings.telegram_token_file == "/run/secrets/core_telegram_token"
    assert settings.telegram_chat_id == ""


def test_settings_read_the_platform_variables(monkeypatch) -> None:
    monkeypatch.setenv("CORE_TOKEN_KEY_FILE", "/secrets/key")
    monkeypatch.setenv("CORE_TELEGRAM_TOKEN_FILE", "/secrets/telegram")
    monkeypatch.setenv("CORE_TELEGRAM_CHAT_ID", CHAT_ID)
    settings = Settings(env=DEMO)
    assert settings.token_key_file == "/secrets/key"
    assert settings.telegram_token_file == "/secrets/telegram"
    assert settings.telegram_chat_id == CHAT_ID


@pytest.mark.parametrize("chat_id", ["", "1", "-1", "12345678901234567890", "-1001234567890"])
def test_valid_chat_ids(chat_id: str) -> None:
    assert Settings(env=DEMO, telegram_chat_id=chat_id).telegram_chat_id == chat_id


@pytest.mark.parametrize(
    "chat_id",
    ["-", "+100", " 100", "100 ", "1.5", "abc", "--1", "123456789012345678901", "١٢٣"],
)
def test_invalid_chat_ids(chat_id: str) -> None:
    with pytest.raises(ValidationError):
        Settings(env=DEMO, telegram_chat_id=chat_id)


# --- create_app ---


def production_settings(key_path: Path, token_path: Path, chat_id: str = "") -> Settings:
    return api_settings(
        PRODUCTION,
        admin_enabled=True,
        token_key_file=str(key_path),
        telegram_token_file=str(token_path),
        telegram_chat_id=chat_id,
    )


@pytest.mark.parametrize(
    ("key", "token", "chat_id", "named"),
    [
        ("not-a-valid-master-key!", None, "", "CORE_TOKEN_KEY_FILE"),
        (base64.b64encode(bytes(16)).decode(), None, "", "CORE_TOKEN_KEY_FILE"),
        (KEY_TEXT, "123:abc def", CHAT_ID, "CORE_TELEGRAM_TOKEN_FILE"),
        (KEY_TEXT, TOKEN, "", "CORE_TELEGRAM_CHAT_ID"),
    ],
    ids=["key-not-base64", "key-short", "token-whitespace", "token-without-chat-id"],
)
def test_the_app_refuses_to_start_on_invalid_platform_secrets(
    tmp_path: Path, capsys, key: str, token: str | None, chat_id: str, named: str
) -> None:
    key_path, token_path = write_files(tmp_path, key, token)
    with pytest.raises(SystemExit) as exited:
        create_app(production_settings(key_path, token_path, chat_id))
    assert exited.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    line = assert_one_line_without_secrets(captured.err)
    assert line.startswith("error: refusing to start:")
    assert named in line
    for content in (key, token):
        for part in (content or "").split():
            assert part not in line


def test_the_app_loads_platform_secrets_with_the_admin_switch_on(
    migrated_engine, tmp_path: Path, caplog
) -> None:
    key_path, token_path = write_files(tmp_path, KEY_TEXT + "\n", TOKEN + "\n")
    caplog.set_level(logging.INFO, logger="app.api")
    with instance_marked(migrated_engine, PRODUCTION):
        app = create_app(production_settings(key_path, token_path, CHAT_ID))
    try:
        assert app.state.platform_secrets == PlatformSecrets(KEY, TOKEN, CHAT_ID)
        assert TestClient(app).get("/healthz").json()["env"] == PRODUCTION
    finally:
        app.state.engine.dispose()
    assert "platform token key configured: True; telegram alerts configured: True" in caplog.text
    assert KEY_TEXT not in caplog.text and TOKEN not in caplog.text


def test_the_app_starts_unconfigured_with_the_admin_switch_on(
    migrated_engine, tmp_path: Path, caplog
) -> None:
    # 未配置不拒绝启动：人工模式用不到平台令牌。
    key_path, token_path = paths(tmp_path)
    caplog.set_level(logging.INFO, logger="app.api")
    with instance_marked(migrated_engine, PRODUCTION):
        app = create_app(production_settings(key_path, token_path))
    try:
        assert app.state.platform_secrets == PlatformSecrets(None, None, None)
    finally:
        app.state.engine.dispose()
    assert "platform token key configured: False; telegram alerts configured: False" in caplog.text


@pytest.mark.parametrize("env", [DEMO, PRODUCTION])
def test_the_app_does_not_read_the_files_with_the_admin_switch_off(
    migrated_engine, tmp_path: Path, env: str
) -> None:
    # 文件不合格、令牌与 chat_id 只配了一个，开关为假时都照常启动：根本不读这两个文件。
    key_path, token_path = write_files(tmp_path, "not-a-valid-master-key!", "123:abc def")
    settings = api_settings(
        env,
        admin_enabled=False,
        token_key_file=str(key_path),
        telegram_token_file=str(token_path),
    )
    with instance_marked(migrated_engine, env):
        app = create_app(settings)
    try:
        assert app.state.platform_secrets == PlatformSecrets(None, None, None)
        assert TestClient(app).get("/healthz").json()["env"] == env
    finally:
        app.state.engine.dispose()
