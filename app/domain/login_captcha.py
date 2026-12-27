"""后台登录的图片验证码：出题、存放与核对（docs/ADMIN_AUTH.md 4.7）。

只用标准库：时间（单调时钟的秒数）与随机源由参数传入，默认的随机源是 secrets。图片在
app/services/captcha_image.py。存放只在事件循环线程里读写，不加锁。
编号、答案与 source_key 不进日志、异常消息与 repr。
"""

import secrets
import unicodedata
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field

# 不用 0、1：免得与字母或 7 混淆。
DIGITS = "23456789"
CODE_LENGTH = 5
# 放入后满这么多秒即过期（恰好满为过期）。
TTL_SECONDS = 300
SOURCE_LIMIT = 5
TOTAL_LIMIT = 1000

MISSING = "missing"
EXPIRED = "expired"
WRONG = "wrong"
PASSED = "passed"


def new_code(choice: Callable[[Sequence[str]], str] = secrets.choice) -> str:
    """5 个数字，每个由 choice 从 2～9 里取。"""
    return "".join(choice(DIGITS) for _ in range(CODE_LENGTH))


def new_captcha_id() -> str:
    return secrets.token_urlsafe(16)


def normalize_answer(answer: str) -> str:
    """NFKC 规范化再去掉首尾空白：中文输入法会打出全角数字。"""
    return unicodedata.normalize("NFKC", answer).strip()


@dataclass(frozen=True, slots=True)
class Entry:
    captcha_id: str = field(repr=False)
    answer: str = field(repr=False)
    source_key: str = field(repr=False)
    expires_at: float


class CaptchaStore:
    """进程内存里的验证码；dict 按放入的先后排，最早放的在前。"""

    def __init__(self, new_id: Callable[[], str] = new_captcha_id) -> None:
        self._new_id = new_id
        self._entries: dict[str, Entry] = {}

    def __repr__(self) -> str:
        return f"CaptchaStore(size={len(self._entries)})"

    def __len__(self) -> int:
        return len(self._entries)

    def add(self, source_key: str, code: str, now: float) -> str:
        """先清掉过期的，再按来源（5 条）、按总数（1000 条）丢最早放的，放入并返回编号。"""
        self._entries = {
            captcha_id: entry
            for captcha_id, entry in self._entries.items()
            if now < entry.expires_at
        }
        same_source = [
            captcha_id
            for captcha_id, entry in self._entries.items()
            if entry.source_key == source_key
        ]
        for captcha_id in same_source[: max(len(same_source) - SOURCE_LIMIT + 1, 0)]:
            del self._entries[captcha_id]
        while len(self._entries) >= TOTAL_LIMIT:
            del self._entries[next(iter(self._entries))]
        captcha_id = self._new_id()
        while captcha_id in self._entries:
            captcha_id = self._new_id()
        self._entries[captcha_id] = Entry(captcha_id, code, source_key, now + TTL_SECONDS)
        return captcha_id

    def take(self, captcha_id: str | None, answer: str | None, now: float) -> str:
        """不论对错都先删掉这一条，每张只能用一次；返回 missing、expired、wrong、passed 之一。"""
        entry = self._entries.pop(captcha_id, None) if captcha_id is not None else None
        if captcha_id is None or answer is None:
            return MISSING
        if entry is None or now >= entry.expires_at:
            return EXPIRED
        if normalize_answer(answer) != entry.answer:
            return WRONG
        return PASSED
