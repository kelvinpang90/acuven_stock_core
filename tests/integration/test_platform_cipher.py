"""平台令牌的 AES-256-GCM 加解密（docs/PLATFORM_CHANNELS.md 第 2 节，CORE-TASK-111）。

不需要数据库；要加载 cryptography 的编译扩展（Worker 沙箱关闭 Win32k 时加载不了），
所以不放 tests/unit。
"""

import ast
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from app.domain import platform_cipher
from app.domain.platform_cipher import TokenDecryptError, decrypt_token, encrypt_token

KEY = bytes(range(32))
OTHER_KEY = bytes(range(1, 33))
NONCE = b"n" * 12
OTHER_NONCE = b"m" * 12
TOKEN = "access-token-0123456789-secret"
BINDING = {"tenant_id": "ten_1", "channel_id": "chn_1", "kind": "access"}


def encrypt(plaintext=TOKEN, *, key=KEY, nonce=NONCE, **binding):
    return encrypt_token(key, nonce, plaintext, **{**BINDING, **binding})


def decrypt(blob, *, key=KEY, **binding):
    return decrypt_token(key, blob, **{**BINDING, **binding})


def assert_no_secrets(error, blob, plaintext=TOKEN):
    message = str(error)
    assert plaintext not in message
    if blob:
        assert blob.hex() not in message
        assert repr(blob) not in message
    if blob[13:]:
        assert repr(blob[13:]) not in message
    assert error.__cause__ is None


def test_module_imports_only_pure_stdlib_and_aesgcm():
    source = Path(platform_cipher.__file__).read_text(encoding="utf-8")
    stdlib = set()
    crypto = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            stdlib.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            if module.split(".")[0] == "cryptography":
                crypto.update((module, alias.name) for alias in node.names)
            else:
                stdlib.add(module.split(".")[0])
    assert stdlib <= {"base64", "dataclasses", "hmac", "typing"}, stdlib
    assert "app" not in stdlib
    assert crypto <= {
        ("cryptography.hazmat.primitives.ciphers.aead", "AESGCM"),
        ("cryptography.exceptions", "InvalidTag"),
    }, crypto


def test_round_trip_gives_the_plaintext():
    blob = encrypt()
    assert decrypt(blob) == TOKEN
    assert decrypt(encrypt("令牌", kind="refresh"), kind="refresh") == "令牌"
    assert decrypt(encrypt("")) == ""


def test_layout_is_version_nonce_ciphertext_and_tag():
    blob = encrypt()
    assert blob[0] == 0x01
    assert blob[1:13] == NONCE
    assert len(blob) == 1 + 12 + len(TOKEN.encode("utf-8")) + 16
    assert TOKEN.encode("utf-8") not in blob
    # 关联数据为 tenant_id、channel_id、kind 以换行连接的 UTF-8。
    assert AESGCM(KEY).decrypt(NONCE, blob[13:], b"ten_1\nchn_1\naccess") == TOKEN.encode()


def test_the_same_plaintext_with_two_nonces_gives_different_blobs():
    first, second = encrypt(nonce=NONCE), encrypt(nonce=OTHER_NONCE)
    assert first != second
    assert first[13:] != second[13:]
    assert decrypt(first) == decrypt(second) == TOKEN


def test_changing_any_byte_fails():
    blob = encrypt()
    for index in range(len(blob)):
        tampered = bytearray(blob)
        tampered[index] ^= 0x01
        with pytest.raises(TokenDecryptError) as caught:
            decrypt(bytes(tampered))
        assert_no_secrets(caught.value, bytes(tampered))


@pytest.mark.parametrize(
    "binding",
    [
        {"tenant_id": "ten_2"},
        {"channel_id": "chn_2"},
        {"kind": "refresh"},
        {"channel_id": "chn_10"},
    ],
)
def test_another_binding_fails(binding):
    blob = encrypt()
    with pytest.raises(TokenDecryptError) as caught:
        decrypt(blob, **binding)
    assert_no_secrets(caught.value, blob)


def test_another_key_fails():
    blob = encrypt()
    with pytest.raises(TokenDecryptError) as caught:
        decrypt(blob, key=OTHER_KEY)
    assert_no_secrets(caught.value, blob)


def test_wrong_version_and_short_blobs_fail():
    blob = encrypt()
    for bad in (b"\x02" + blob[1:], b"\x00" + blob[1:], b"", b"\x01", blob[:28]):
        with pytest.raises(TokenDecryptError) as caught:
            decrypt(bad)
        assert_no_secrets(caught.value, bad)
    # 恰好 29 字节（空原文）能解。
    assert len(encrypt("")) == 29


@pytest.mark.parametrize("nonce", [b"", b"n" * 11, b"n" * 13, "n" * 12])
def test_nonce_must_be_12_bytes(nonce):
    with pytest.raises(ValueError):
        encrypt(nonce=nonce)


@pytest.mark.parametrize("kind", ["id_token", "Access", "", None])
def test_unknown_kind_is_rejected(kind):
    with pytest.raises(ValueError):
        encrypt(kind=kind)
    with pytest.raises(ValueError):
        decrypt(encrypt(), kind=kind)


@pytest.mark.parametrize("key", [b"", b"k" * 16, b"k" * 31, b"k" * 33])
def test_key_must_be_32_bytes(key):
    with pytest.raises(ValueError):
        encrypt(key=key)


def test_a_blob_of_exactly_4096_bytes_passes_and_4097_fails():
    longest = "a" * (4096 - 1 - 12 - 16)
    blob = encrypt(longest)
    assert len(blob) == 4096
    assert decrypt(blob) == longest
    too_long = longest + "a"
    with pytest.raises(ValueError) as caught:
        encrypt(too_long)
    assert too_long not in str(caught.value)


def test_an_unencodable_plaintext_is_rejected_without_the_plaintext():
    plaintext = "token\ud800"
    with pytest.raises(ValueError) as caught:
        encrypt(plaintext)
    assert plaintext not in str(caught.value)
    assert caught.value.__cause__ is None
