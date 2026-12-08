"""平台令牌的应用层加解密（docs/PLATFORM_CHANNELS.md 第 2 节）：AES-256-GCM。

纯函数：nonce 由调用方每次用 secrets.token_bytes(12) 新取后传入。
要加载 cryptography 的编译扩展（Worker 沙箱关闭 Win32k 时加载不了），所以单独成模块，
测试在 tests/integration/test_platform_cipher.py。密文与原文不进异常消息。
"""

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

VERSION = 0x01
KEY_BYTES = 32
NONCE_BYTES = 12
TAG_BYTES = 16
# 存放列的宽度（CORE-TASK-081）。
MAX_BLOB_BYTES = 4096

ACCESS = "access"
REFRESH = "refresh"
TOKEN_KINDS = (ACCESS, REFRESH)


class TokenDecryptError(Exception):
    """密文解不开：版本不对、长度不够、标签或关联数据不符。"""


def _check_key(key: bytes) -> None:
    if not isinstance(key, bytes) or len(key) != KEY_BYTES:
        raise ValueError(f"key must be {KEY_BYTES} bytes")


def _associated_data(tenant_id: str, channel_id: str, kind: str) -> bytes:
    """关联数据：tenant_id、channel_id、kind 以换行连接的 UTF-8。

    密文挪到别的入口或别的令牌种类上解不开。
    """
    if kind not in TOKEN_KINDS:
        raise ValueError(f"unknown token kind: {kind!r}")
    for name, part in (("tenant_id", tenant_id), ("channel_id", channel_id)):
        if not isinstance(part, str) or not part or "\n" in part:
            raise ValueError(f"invalid {name}")
    return "\n".join((tenant_id, channel_id, kind)).encode("utf-8")


def encrypt_token(
    key: bytes, nonce: bytes, plaintext: str, *, tenant_id: str, channel_id: str, kind: str
) -> bytes:
    """版本字节 0x01、12 字节 nonce、密文与 16 字节标签依次拼成。

    nonce 不是 12 字节、kind 不认识、结果长于 4096 字节报 ValueError。
    """
    _check_key(key)
    if not isinstance(nonce, bytes) or len(nonce) != NONCE_BYTES:
        raise ValueError(f"nonce must be {NONCE_BYTES} bytes")
    if not isinstance(plaintext, str):
        raise ValueError("plaintext must be a string")
    aad = _associated_data(tenant_id, channel_id, kind)
    try:
        raw = plaintext.encode("utf-8")
    except UnicodeEncodeError:
        # 不带原文：UnicodeEncodeError 的对象里存着整个令牌。
        raise ValueError("plaintext must be UTF-8 encodable") from None
    blob = bytes((VERSION,)) + nonce + AESGCM(key).encrypt(nonce, raw, aad)
    if len(blob) > MAX_BLOB_BYTES:
        raise ValueError(f"encrypted token is longer than {MAX_BLOB_BYTES} bytes")
    return blob


def decrypt_token(key: bytes, blob: bytes, *, tenant_id: str, channel_id: str, kind: str) -> str:
    """解出原文；版本不对、长度不够、标签或关联数据不符报 TokenDecryptError。"""
    _check_key(key)
    aad = _associated_data(tenant_id, channel_id, kind)
    if not isinstance(blob, bytes) or len(blob) < 1 + NONCE_BYTES + TAG_BYTES:
        raise TokenDecryptError("encrypted token is too short")
    if blob[0] != VERSION:
        raise TokenDecryptError("unknown encrypted token version")
    nonce, sealed = blob[1 : 1 + NONCE_BYTES], blob[1 + NONCE_BYTES :]
    try:
        raw = AESGCM(key).decrypt(nonce, sealed, aad)
    except InvalidTag:
        raise TokenDecryptError("encrypted token failed authentication") from None
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        # 不带原文：UnicodeDecodeError 的对象里存着解出的字节。
        raise TokenDecryptError("decrypted token is not UTF-8") from None
