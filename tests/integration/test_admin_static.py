"""后台页面的静态文件（契约 §8.6 第 2 条，docs/ADMIN_FRONTEND.md 第 1.4 节、第 6.1 节、G11）。

静态文件放在 pytest 的临时目录里，经 create_app 的 admin_static_dir 指给应用；
应用照 test_admin_session_api，在 instance_marked 里以 CORE_ENV=production 建好即退出。
"""

import logging
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from app.config import Settings
from app.domain.environment import DEMO, PRODUCTION
from app.main import create_app
from tests.integration.conftest import TEST_DATABASE_URL, instance_marked
from tests.integration.test_api_requests import ADMIN_PAGE_HEADERS, FRAME_HEADERS, assert_error

INDEX = b"<!doctype html><title>Admin</title><div id=app></div>"
ASSET = "app-3f9c1a.js"
ASSET_BODY = b"console.log('admin');\n"
# 名字含两个连续的点：目录里真有这个文件，也不回它。
DOTTED = "app..js"
HTML = "text/html; charset=utf-8"
JS = "text/javascript; charset=utf-8"
NO_CACHE = "no-cache"
LONG_CACHE = "public, max-age=31536000, immutable"
PAGES = ["/admin/", "/admin/stock", "/admin/stock/sku_x"]
MISSING_ASSETS = [
    f"/admin/assets/{DOTTED}",
    "/admin/assets/sub%2Fapp.js",
    "/admin/assets/missing.js",
    "/admin/assets/",
    "/admin/favicon.ico",
]


@pytest.fixture
def static_dir(tmp_path: Path) -> Path:
    assets = tmp_path / "assets"
    (assets / "sub").mkdir(parents=True)
    (tmp_path / "index.html").write_bytes(INDEX)
    (assets / ASSET).write_bytes(ASSET_BODY)
    (assets / DOTTED).write_bytes(ASSET_BODY)
    (assets / "sub" / "app.js").write_bytes(ASSET_BODY)
    return tmp_path


def production_app(engine: Engine, admin_enabled: bool, static_dir: Path):
    settings = Settings(
        env=PRODUCTION,
        git_sha="d" * 40,
        database_url=TEST_DATABASE_URL,
        admin_enabled=admin_enabled,
    )
    with instance_marked(engine, PRODUCTION):
        return create_app(settings, admin_static_dir=static_dir)


@pytest.fixture
def client(migrated_engine: Engine, static_dir: Path) -> Iterator[TestClient]:
    app = production_app(migrated_engine, True, static_dir)
    try:
        yield TestClient(app)
    finally:
        app.state.engine.dispose()


def assert_admin_page_headers(response) -> None:
    for name, value in ADMIN_PAGE_HEADERS.items():
        assert response.headers.get_list(name) == [value]


# --- 页面与资源 ---


@pytest.mark.parametrize("path", PAGES)
def test_pages_serve_index_html_without_caching(client, path):
    response = client.get(path)
    assert response.status_code == 200
    assert response.content == INDEX
    assert response.headers["content-type"] == HTML
    assert response.headers.get_list("cache-control") == [NO_CACHE]


def test_an_asset_is_served_with_its_content_and_a_long_cache(client):
    response = client.get(f"/admin/assets/{ASSET}")
    assert response.status_code == 200
    assert response.content == ASSET_BODY
    assert response.headers["content-type"] == JS
    assert response.headers.get_list("cache-control") == [LONG_CACHE]


@pytest.mark.parametrize("path", [*PAGES, f"/admin/assets/{ASSET}"])
def test_head_has_the_same_headers_and_no_body(client, path):
    got = client.get(path)
    head = client.head(path)
    assert head.status_code == 200
    assert head.content == b""
    for name in ("content-type", "cache-control", "content-length", *ADMIN_PAGE_HEADERS):
        assert head.headers.get_list(name) == got.headers.get_list(name)


def test_static_files_need_no_login(client):
    # 不带 cookie 也照常回答。
    assert client.get("/admin/").status_code == 200
    assert client.get(f"/admin/assets/{ASSET}").status_code == 200


# --- 404 与 405 ---


@pytest.mark.parametrize("path", MISSING_ASSETS)
def test_bad_or_missing_assets_are_core_404(client, path):
    assert_error(client.get(path), 404, "NOT_FOUND")
    assert client.head(path).status_code == 404


@pytest.mark.parametrize("path", ["/admin/", "/admin/stock/sku_x", f"/admin/assets/{ASSET}"])
def test_other_methods_are_core_405(client, path):
    response = client.post(path)
    assert_error(response, 405, "METHOD_NOT_ALLOWED")
    assert response.headers["Allow"] == "GET, HEAD"


# --- 响应头 ---


@pytest.mark.parametrize(
    ("method", "path", "status"),
    [
        ("GET", "/admin/", 200),
        ("GET", "/admin/stock/sku_x", 200),
        ("GET", f"/admin/assets/{ASSET}", 200),
        ("HEAD", "/admin/", 200),
        ("GET", "/admin/assets/missing.js", 404),
        ("GET", f"/admin/assets/{DOTTED}", 404),
        ("POST", "/admin/", 405),
    ],
)
def test_every_admin_answer_carries_one_full_policy(client, method, path, status):
    response = client.request(method, path)
    assert response.status_code == status
    assert_admin_page_headers(response)


def test_the_admin_api_keeps_the_frame_ancestors_policy(client):
    response = client.get("/api/v1/admin/session")
    for name, value in FRAME_HEADERS.items():
        assert response.headers.get_list(name) == [value]
    assert "x-content-type-options" not in response.headers
    assert "referrer-policy" not in response.headers


# --- 没有 index.html、开关为假与 Demo ---


def test_without_index_html_the_app_starts_and_admin_is_404(migrated_engine, tmp_path, caplog):
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets" / ASSET).write_bytes(ASSET_BODY)
    with caplog.at_level(logging.WARNING, logger="app.api"):
        app = production_app(migrated_engine, True, tmp_path)
    try:
        warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
        assert any("index.html" in r.getMessage() for r in warnings)
        client = TestClient(app)
        for path in ("/admin/", "/admin/stock/sku_x", f"/admin/assets/{ASSET}"):
            response = client.get(path)
            assert_error(response, 404, "NOT_FOUND")
            assert_admin_page_headers(response)
        assert client.get("/healthz").status_code == 200
    finally:
        app.state.engine.dispose()


def test_with_the_admin_switch_off_admin_is_404(migrated_engine, static_dir):
    app = production_app(migrated_engine, False, static_dir)
    try:
        client = TestClient(app)
        assert_error(client.get("/admin/"), 404, "NOT_FOUND")
        assert_error(client.get(f"/admin/assets/{ASSET}"), 404, "NOT_FOUND")
    finally:
        app.state.engine.dispose()


def test_the_demo_app_has_no_admin_pages(migrated_engine, static_dir):
    settings = Settings(env=DEMO, git_sha="b" * 40, database_url=TEST_DATABASE_URL)
    app = create_app(settings, admin_static_dir=static_dir)
    try:
        client = TestClient(app)
        assert_error(client.get("/admin/"), 404, "NOT_FOUND")
        assert_error(client.get(f"/admin/assets/{ASSET}"), 404, "NOT_FOUND")
    finally:
        app.state.engine.dispose()
