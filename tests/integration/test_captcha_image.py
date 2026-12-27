"""验证码图片（docs/ADMIN_AUTH.md 4.7）。

不需要数据库；要加载 Pillow（编译扩展，不在 Worker 沙箱里跑），所以不放 tests/unit。
"""

import io

import pytest
from PIL import Image

from app.services.captcha_image import HEIGHT, INK_MAX, WIDTH, render


def decoded(png: bytes) -> Image.Image:
    image = Image.open(io.BytesIO(png))
    image.load()
    return image


def ink_pixels(image: Image.Image) -> int:
    """数字的深色笔画；背景、折线与噪点都比 INK_MAX 浅。"""
    return sum(1 for pixel in image.convert("RGB").getdata() if max(pixel) <= INK_MAX)


def test_render_gives_a_288_by_80_png():
    png = render("72946")
    assert png.startswith(b"\x89PNG\r\n\x1a\n")
    image = decoded(png)
    assert image.format == "PNG"
    assert image.size == (WIDTH, HEIGHT) == (288, 80)


def test_the_same_code_gives_a_different_image_each_time():
    assert render("72946") != render("72946")


@pytest.mark.parametrize("digit", list("23456789"))
def test_every_digit_is_drawn(digit):
    image = decoded(render(digit * 5))
    background = image.convert("RGB").getpixel((0, 0))
    assert any(pixel != background for pixel in image.convert("RGB").getdata())
    # 5 个数字的笔画都在图里：每个至少约百来个深色像素。
    assert ink_pixels(image) >= 5 * 80


@pytest.mark.parametrize(
    "code",
    ["", "7294", "729466", "72940", "72941", "7294a", "A2946", "７２９４６", " 7294", None, 72946],
)
def test_codes_other_than_five_digits_from_two_to_nine_are_rejected(code):
    with pytest.raises(ValueError) as caught:
        render(code)
    if code:
        assert str(code) not in str(caught.value)
