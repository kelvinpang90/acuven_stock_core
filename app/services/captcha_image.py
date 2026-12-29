"""验证码图片（docs/ADMIN_AUTH.md 4.7）：288×80 的 PNG，页面按 144×40 显示。

用 Pillow（编译扩展，不在 Worker 沙箱里跑）：测试在 tests/integration/，
tests/unit 不 import 本模块。
字体用 Pillow 自带的（10.1 起能指定大小），不另放字体文件。code 不进日志与异常消息。
"""

import io
import secrets

from PIL import Image, ImageDraw, ImageFont

from app.domain.login_captcha import CODE_LENGTH, DIGITS

WIDTH = 288
HEIGHT = 80
# 数字用深色、折线与噪点用中间色，背景浅色：干扰不会被认成笔画。
INK_MAX = 90

_random = secrets.SystemRandom()


def _ink() -> tuple[int, int, int]:
    # 比 INK_MAX 再深一截：笔画边上抗锯齿的过渡像素也多半在 INK_MAX 以下，
    # 细的数字（7、2）在最小字号时也不至于只剩一条笔画芯。
    return tuple(_random.randint(20, INK_MAX - 30) for _ in range(3))


def _clutter() -> tuple[int, int, int]:
    return tuple(_random.randint(130, 200) for _ in range(3))


def _glyph(digit: str) -> Image.Image:
    """一个数字：随机大小与旋转，裁到笔画的外框。"""
    font = ImageFont.load_default(size=_random.randint(38, 52))
    left, top, right, bottom = ImageDraw.Draw(Image.new("L", (1, 1))).textbbox(
        (0, 0), digit, font=font
    )
    pad = 4
    tile = Image.new("RGBA", (right - left + 2 * pad, bottom - top + 2 * pad), (0, 0, 0, 0))
    ImageDraw.Draw(tile).text((pad - left, pad - top), digit, font=font, fill=(*_ink(), 255))
    tile = tile.rotate(_random.uniform(-25, 25), resample=Image.Resampling.BICUBIC, expand=True)
    return tile.crop(tile.getchannel("A").getbbox())


def render(code: str) -> bytes:
    """画 code 的 PNG；code 不是 5 个 2～9 的数字时 ValueError。"""
    if not (isinstance(code, str) and len(code) == CODE_LENGTH and all(c in DIGITS for c in code)):
        raise ValueError("code must be 5 digits from 2 to 9")
    background = tuple(_random.randint(240, 255) for _ in range(3))
    image = Image.new("RGB", (WIDTH, HEIGHT), background)
    draw = ImageDraw.Draw(image)
    for _ in range(300):
        draw.point((_random.randrange(WIDTH), _random.randrange(HEIGHT)), fill=_clutter())
    slot = WIDTH / CODE_LENGTH
    for index, digit in enumerate(code):
        glyph = _glyph(digit)
        width, height = glyph.size
        # 在本格中心附近随机偏移，再夹进画布：数字画全、不出边界。
        center = slot * (index + 0.5) + _random.uniform(-6, 6)
        x = min(max(round(center - width / 2), 0), WIDTH - width)
        y = _random.randint(0, max(HEIGHT - height, 0))
        image.paste(glyph, (x, y), glyph)
    for _ in range(_random.randint(2, 4)):
        points = [
            (round(WIDTH * step / 4 + _random.uniform(-20, 20)), _random.randrange(HEIGHT))
            for step in range(5)
        ]
        draw.line(points, fill=_clutter(), width=2, joint="curve")
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()
