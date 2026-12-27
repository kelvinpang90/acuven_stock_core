import ast
import itertools
import unittest
from pathlib import Path

from app.domain import login_captcha
from app.domain.login_captcha import (
    CODE_LENGTH,
    DIGITS,
    EXPIRED,
    MISSING,
    PASSED,
    SOURCE_LIMIT,
    TOTAL_LIMIT,
    TTL_SECONDS,
    WRONG,
    CaptchaStore,
    Entry,
    new_captcha_id,
    new_code,
)

SOURCE_A = "a" * 64
SOURCE_B = "b" * 64
CODE = "72946"
T0 = 1000.0


def fixed_ids():
    counter = itertools.count(1)
    return lambda: f"id-{next(counter)}"


def store() -> CaptchaStore:
    return CaptchaStore(new_id=fixed_ids())


class ModuleTest(unittest.TestCase):
    def test_module_imports_only_pure_standard_library_modules(self):
        source = Path(login_captcha.__file__).read_text(encoding="utf-8")
        imported = set()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                imported.update(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                imported.add(node.module or "")
        outside_domain = {name for name in imported if not name.startswith("app.domain.")}
        allowed = {"collections.abc", "dataclasses", "secrets", "unicodedata"}
        self.assertTrue(outside_domain <= allowed, imported)

    def test_limits(self):
        self.assertEqual(DIGITS, "23456789")
        self.assertEqual(CODE_LENGTH, 5)
        self.assertEqual(TTL_SECONDS, 300)
        self.assertEqual(SOURCE_LIMIT, 5)
        self.assertEqual(TOTAL_LIMIT, 1000)

    def test_repr_has_no_answer_and_no_source_key(self):
        captchas = store()
        captcha_id = captchas.add(SOURCE_A, CODE, T0)
        entry = Entry(captcha_id, CODE, SOURCE_A, T0 + TTL_SECONDS)
        for text in (repr(captchas), repr(entry), str(entry)):
            with self.subTest(text=text):
                self.assertNotIn(CODE, text)
                self.assertNotIn(SOURCE_A, text)
                self.assertNotIn(captcha_id, text)


class NewCodeTest(unittest.TestCase):
    def test_a_fixed_choice_gives_the_expected_digits(self):
        offered = []
        picks = iter([0, 7, 3, 5, 1])

        def choice(digits):
            offered.append(digits)
            return digits[next(picks)]

        self.assertEqual(new_code(choice), "29573")
        # 每个数字都只从 2～9 里取。
        self.assertEqual(offered, [DIGITS] * CODE_LENGTH)
        self.assertEqual(new_code(lambda digits: digits[0]), "22222")
        self.assertEqual(new_code(lambda digits: digits[-1]), "99999")

    def test_the_default_source_only_gives_two_to_nine(self):
        for _ in range(200):
            code = new_code()
            self.assertEqual(len(code), CODE_LENGTH)
            self.assertTrue(set(code) <= set(DIGITS), code)

    def test_ids_are_token_urlsafe_16(self):
        captcha_id = new_captcha_id()
        self.assertEqual(len(captcha_id), 22)
        self.assertNotEqual(captcha_id, new_captcha_id())


class AddTest(unittest.TestCase):
    def test_add_returns_its_own_id_and_draws_again_on_a_collision(self):
        ids = iter(["id-1", "id-1", "id-1", "id-2"])
        captchas = CaptchaStore(new_id=lambda: next(ids))
        self.assertEqual(captchas.add(SOURCE_A, CODE, T0), "id-1")
        self.assertEqual(captchas.add(SOURCE_A, "33333", T0), "id-2")
        self.assertEqual(captchas.take("id-1", CODE, T0), PASSED)
        self.assertEqual(captchas.take("id-2", "33333", T0), PASSED)

    def test_k10_the_sixth_from_one_source_drops_its_oldest(self):
        captchas = store()
        other = captchas.add(SOURCE_B, "55555", T0)
        ids = [captchas.add(SOURCE_A, CODE, T0 + second) for second in range(SOURCE_LIMIT + 1)]
        self.assertEqual(len(captchas), SOURCE_LIMIT + 1)
        self.assertEqual(captchas.take(ids[0], CODE, T0 + 10), EXPIRED)
        for captcha_id in ids[1:]:
            with self.subTest(captcha_id=captcha_id):
                self.assertEqual(captchas.take(captcha_id, CODE, T0 + 10), PASSED)
        self.assertEqual(captchas.take(other, "55555", T0 + 10), PASSED)

    def test_the_1001st_drops_the_oldest_overall(self):
        captchas = store()
        ids = [captchas.add(f"{n:064x}", CODE, T0) for n in range(TOTAL_LIMIT + 1)]
        self.assertEqual(len(captchas), TOTAL_LIMIT)
        self.assertEqual(captchas.take(ids[0], CODE, T0), EXPIRED)
        self.assertEqual(captchas.take(ids[1], CODE, T0), PASSED)
        self.assertEqual(captchas.take(ids[-1], CODE, T0), PASSED)

    def test_expired_ones_are_cleared_first_and_take_no_room(self):
        captchas = store()
        for _ in range(SOURCE_LIMIT - 1):
            captchas.add(SOURCE_A, CODE, T0)
        kept = captchas.add(SOURCE_A, CODE, T0 + 100)
        # 恰好满 5 分钟：前 4 条过期、先被清掉，同一来源只剩 1 条，不用再丢 kept。
        newest = captchas.add(SOURCE_A, CODE, T0 + TTL_SECONDS)
        self.assertEqual(len(captchas), 2)
        self.assertEqual(captchas.take(kept, CODE, T0 + TTL_SECONDS), PASSED)
        self.assertEqual(captchas.take(newest, CODE, T0 + TTL_SECONDS), PASSED)

    def test_expired_ones_take_no_room_in_the_total(self):
        captchas = store()
        for n in range(TOTAL_LIMIT):
            captchas.add(f"{n:064x}", CODE, T0)
        kept = captchas.add(SOURCE_A, CODE, T0 + 1)
        self.assertEqual(len(captchas), TOTAL_LIMIT)
        newest = captchas.add(SOURCE_B, CODE, T0 + TTL_SECONDS)
        self.assertEqual(len(captchas), 2)
        self.assertEqual(captchas.take(kept, CODE, T0 + TTL_SECONDS), PASSED)
        self.assertEqual(captchas.take(newest, CODE, T0 + TTL_SECONDS), PASSED)


class TakeTest(unittest.TestCase):
    def test_k5_one_second_short_of_five_minutes_passes_and_exactly_five_is_expired(self):
        captchas = store()
        first = captchas.add(SOURCE_A, CODE, T0)
        second = captchas.add(SOURCE_A, CODE, T0)
        self.assertEqual(captchas.take(first, CODE, T0 + TTL_SECONDS - 1), PASSED)
        self.assertEqual(captchas.take(second, CODE, T0 + TTL_SECONDS), EXPIRED)

    def test_k11_fullwidth_answer_with_spaces_passes(self):
        captchas = store()
        captcha_id = captchas.add(SOURCE_A, CODE, T0)
        self.assertEqual(captchas.take(captcha_id, " ７２９４６ ", T0), PASSED)

    def test_a_different_answer_is_wrong(self):
        captchas = store()
        for answer in ("72945", "7294", "729466", "", "7 2946"):
            with self.subTest(answer=answer):
                captcha_id = captchas.add(SOURCE_A, CODE, T0)
                self.assertEqual(captchas.take(captcha_id, answer, T0), WRONG)

    def test_an_id_used_once_is_expired_after_a_right_answer(self):
        captchas = store()
        captcha_id = captchas.add(SOURCE_A, CODE, T0)
        self.assertEqual(captchas.take(captcha_id, CODE, T0), PASSED)
        self.assertEqual(captchas.take(captcha_id, CODE, T0), EXPIRED)

    def test_an_id_used_once_is_expired_after_a_wrong_answer(self):
        # K4：答错之后再用同一编号答对，也不算。
        captchas = store()
        captcha_id = captchas.add(SOURCE_A, CODE, T0)
        self.assertEqual(captchas.take(captcha_id, "33333", T0), WRONG)
        self.assertEqual(captchas.take(captcha_id, CODE, T0), EXPIRED)

    def test_an_unknown_id_is_expired(self):
        captchas = store()
        captchas.add(SOURCE_A, CODE, T0)
        self.assertEqual(captchas.take("unknown", CODE, T0), EXPIRED)
        self.assertEqual(len(captchas), 1)

    def test_no_id_or_no_answer_is_missing(self):
        captchas = store()
        captcha_id = captchas.add(SOURCE_A, CODE, T0)
        self.assertEqual(captchas.take(None, None, T0), MISSING)
        self.assertEqual(captchas.take(None, CODE, T0), MISSING)
        self.assertEqual(len(captchas), 1)
        # 只给了编号也把那一条删掉。
        self.assertEqual(captchas.take(captcha_id, None, T0), MISSING)
        self.assertEqual(len(captchas), 0)
        self.assertEqual(captchas.take(captcha_id, CODE, T0), EXPIRED)

    def test_an_expired_one_is_removed_too(self):
        captchas = store()
        captcha_id = captchas.add(SOURCE_A, CODE, T0)
        self.assertEqual(captchas.take(captcha_id, CODE, T0 + TTL_SECONDS + 60), EXPIRED)
        self.assertEqual(len(captchas), 0)


if __name__ == "__main__":
    unittest.main()
