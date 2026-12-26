"""后台页面：在 /admin/ 下托管前端构建出的静态文件（契约 §8.6 第 2 条，
docs/ADMIN_FRONTEND.md 第 1.4 节）。

只在后台开关为真、目录里有 index.html 时由 create_app 挂上；没有 index.html 时不挂，
/admin/ 下同不存在的路径 404。静态文件里没有数据，不要求登录。

/admin/assets/{name}：目录 assets/ 下的普通文件，长缓存（文件名带内容摘要）。
/admin/ 与 /admin/{页面路径}：一律回 index.html、no-cache；页面路由在浏览器里分，
服务端不认页面名。页面路径的最后一段带点的（像文件名的）404。
/admin/ 下其他方法由显式登记的路由回 Core 格式的 405（Allow: GET, HEAD），同样只在挂上时有。
响应头里的内容安全策略等由 RequestMiddleware 按前缀加（docs/ADMIN_FRONTEND.md 第 6.1 节）。
"""

import re
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import FileResponse

from app.api.errors import METHOD_NOT_ALLOWED, NOT_FOUND, ApiError

ADMIN_STATIC_DIR = "admin_static"
INDEX = "index.html"
ASSETS = "assets"
METHODS = ["GET", "HEAD"]
OTHER_METHODS = ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT"]
ASSET_CACHE = "public, max-age=31536000, immutable"
PAGE_CACHE = "no-cache"
HTML = "text/html; charset=utf-8"
_ASSET_NAME = re.compile(r"[A-Za-z0-9._-]+")
# 按扩展名定 Content-Type；不用 mimetypes：它读系统的登记表，各机器结果不同。
CONTENT_TYPES = {
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": HTML,
    ".json": "application/json",
    ".map": "application/json",
    ".webmanifest": "application/manifest+json",
    ".txt": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
}
DEFAULT_CONTENT_TYPE = "application/octet-stream"


def default_directory() -> Path:
    """默认目录：进程工作目录下的 admin_static（镜像的 WORKDIR）。"""
    return Path.cwd() / ADMIN_STATIC_DIR


def has_index(directory: Path) -> bool:
    return (directory / INDEX).is_file()


def _not_found() -> ApiError:
    return ApiError(404, NOT_FOUND, "no such route")


def _asset_path(directory: Path, name: str) -> Path | None:
    """名字只收 [A-Za-z0-9._-]、不含两个连续的点；不是普通文件时为 None。"""
    if not _ASSET_NAME.fullmatch(name) or ".." in name:
        return None
    path = directory / ASSETS / name
    return path if path.is_file() else None


def _is_page(page_path: str) -> bool:
    """页面路径：最后一段不含点；assets/ 下的路径不是页面（不合格的资源名落到这里）。"""
    segments = page_path.split("/")
    return segments[0] != ASSETS and "." not in segments[-1]


def build_router(directory: Path) -> APIRouter:
    router = APIRouter()
    index = directory / INDEX

    @router.api_route("/admin/assets/{name}", methods=METHODS)
    def asset(name: str) -> FileResponse:
        path = _asset_path(directory, name)
        if path is None:
            raise _not_found()
        content_type = CONTENT_TYPES.get(path.suffix.lower(), DEFAULT_CONTENT_TYPE)
        return FileResponse(path, media_type=content_type, headers={"Cache-Control": ASSET_CACHE})

    @router.api_route("/admin/{page_path:path}", methods=METHODS)
    def page(page_path: str) -> FileResponse:
        if not _is_page(page_path) or not index.is_file():
            raise _not_found()
        return FileResponse(index, media_type=HTML, headers={"Cache-Control": PAGE_CACHE})

    # 登记在上面两个之后：GET 与 HEAD 先由它们接住，其余方法落到这里回 405。
    @router.api_route("/admin/{rest:path}", methods=OTHER_METHODS)
    def other_method(rest: str) -> None:
        allow = {"Allow": ", ".join(METHODS)}
        raise ApiError(405, METHOD_NOT_ALLOWED, "method not allowed", headers=allow)

    return router
