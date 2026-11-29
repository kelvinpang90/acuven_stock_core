"""后台的平台商品接口：挂上、改挂、解除与列表（契约 §8.6 第 2 条平台商品页、§2.9，0.22）。

只在后台开关为真时由 create_app 挂上；检查顺序与执行器见 app/api/admin_executor.py。

写接口：③–⑤ require_admin_write，⑥ 请求体，⑦ 角色 catalog_admin，再经 run_admin 调
app/services/listings.py 的命令体。listing_id 在正文里（命令体与两个钩子都读正文）。
平台商品命令的入口来自正文或平台商品行、由命令体判，所以上下文的入口与池为空；
执行器选项照命令体：目录写锁、READ COMMITTED，balance_rows 为 listing_balance_rows，
before_transaction 为 prepare_listing_rows。判定、响应与错误码照命令体；
命令里判出的跨租户经执行器登记 cross_tenant（身份取上下文）。

请求模型在命令体的模型上收紧（同 /v1 请求模型：多出来的键或 null 422）：
ID 字段按后台 ID 形状校验（is_admin_id），reason 必填、规则同 /v1 目录写命令。

读接口只要求已登录的管理员、不要求角色，只列管理员租户的平台商品。
列表的过滤都可选：channel_id、sku_id 按 ID 形状校验，status 取 active 或 inactive；
按 listing_id 升序，分页照后台列表规则（app/services/admin_queries.py），游标为 listing_id；
不存在或属于别的租户的入口与 SKU 得空列表。单个读时属于别的租户的平台商品
经 admin_not_found 记 cross_tenant，对外与不存在相同。
"""

import logging
from collections.abc import Callable, Sequence
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response
from pydantic import ValidationInfo, field_validator
from sqlalchemy import Connection
from sqlalchemy.exc import SQLAlchemyError

from app.api.admin_executor import (
    AdminWrite,
    admin_context,
    admin_not_found,
    assert_role,
    require_admin_write,
    run_admin,
)
from app.api.admin_session import AdminPrincipal, require_admin
from app.api.errors import ApiError, invalid_request, ok
from app.api.requests import (
    ParsedBody,
    discard_connection,
    json_body,
    request_connection,
    unavailable,
)
from app.domain.catalog import (
    ACTIVE,
    AFTER,
    INACTIVE,
    LIMIT,
    STATUS,
    InvalidField,
    InvalidParameter,
    parse_limit,
)
from app.domain.requests import CATALOG_ADMIN
from app.services import admin_queries
from app.services.admin_queries import is_admin_id
from app.services.idempotency import CommandResult, Execution
from app.services.listings import (
    LISTING,
    LISTING_NOT_FOUND,
    LISTINGS_LINK,
    LISTINGS_RELINK,
    LISTINGS_UNLINK,
    ListingCommandBody,
    ListingLink,
    ListingRelink,
    ListingUnlink,
    link_listing,
    listing_balance_rows,
    listing_representation,
    prepare_listing_rows,
    relink_listing,
    unlink_listing,
)

LISTINGS_PATH = "/api/v1/admin/listings"
LISTING_PATH = LISTINGS_PATH + "/{listing_id}"

CHANNEL_ID = "channel_id"
SKU_ID = "sku_id"
LISTING_ID = "listing_id"
LIST_PARAMETERS = (CHANNEL_ID, SKU_ID, STATUS, AFTER, LIMIT)
STATUSES = frozenset({ACTIVE, INACTIVE})

_log = logging.getLogger("app.api")

router = APIRouter()

CurrentAdmin = Annotated[AdminPrincipal, Depends(require_admin)]
AdminWriteAccess = Annotated[AdminWrite, Depends(require_admin_write)]
CatalogRole = Annotated[str, Depends(assert_role({CATALOG_ADMIN}))]


# --- 请求体 ---


def _admin_id(field: str, value: str) -> str:
    if not is_admin_id(value):
        raise InvalidField(field)
    return value


class AdminListingLink(ListingLink):
    """挂上：channel_id、sku_id 按后台 ID 形状校验；reason 必填（规范化同命令体的模型）。"""

    reason: str

    @field_validator(CHANNEL_ID, SKU_ID)
    @classmethod
    def check_ids(cls, value: str, info: ValidationInfo) -> str:
        return _admin_id(info.field_name, value)


class AdminListingRelink(ListingRelink):
    """改挂：listing_id、sku_id 按后台 ID 形状校验；reason 必填。"""

    reason: str

    @field_validator(LISTING_ID, SKU_ID)
    @classmethod
    def check_ids(cls, value: str, info: ValidationInfo) -> str:
        return _admin_id(info.field_name, value)


class AdminListingUnlink(ListingUnlink):
    """解除：listing_id 按后台 ID 形状校验；reason 必填。"""

    reason: str

    @field_validator(LISTING_ID)
    @classmethod
    def check_ids(cls, value: str, info: ValidationInfo) -> str:
        return _admin_id(info.field_name, value)


link_body = json_body(AdminListingLink)
relink_body = json_body(AdminListingRelink)
unlink_body = json_body(AdminListingUnlink)


# --- 写接口 ---


def _run(
    request: Request,
    write: AdminWrite,
    role: str,
    operation: str,
    command: Callable[[Execution, ListingCommandBody], CommandResult],
    body: ParsedBody,
) -> Response:
    """平台商品命令没有池：上下文的入口与池为 None；执行器选项照命令体。"""
    context = admin_context(
        request,
        write.principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=None,
        pool_id=None,
    )
    model: ListingCommandBody = body.model
    tenant_id = context.tenant_id
    return run_admin(
        request,
        context,
        operation,
        lambda execution: command(execution, model),
        body=body,
        catalog_lock=True,
        read_committed=True,
        balance_rows=listing_balance_rows(tenant_id, operation, model),
        before_transaction=prepare_listing_rows(tenant_id, operation, model),
    )


@router.post(LISTINGS_PATH)
def link(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[AdminListingLink], Depends(link_body)],
    role: CatalogRole,
) -> Response:
    """新建 201；已有 inactive 的行改挂并启用 200（命令体判出）。"""
    return _run(request, write, role, LISTINGS_LINK, link_listing, body)


@router.post(LISTINGS_PATH + "/relink")
def relink(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[AdminListingRelink], Depends(relink_body)],
    role: CatalogRole,
) -> Response:
    return _run(request, write, role, LISTINGS_RELINK, relink_listing, body)


@router.post(LISTINGS_PATH + "/unlink")
def unlink(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[AdminListingUnlink], Depends(unlink_body)],
    role: CatalogRole,
) -> Response:
    return _run(request, write, role, LISTINGS_UNLINK, unlink_listing, body)


# --- 查库 ---


def _read[T](request: Request, query: Callable[[Connection], T]) -> T:
    """用本请求的连接读，读完回滚结束事务（之后写安全事件要求没有打开的事务）；出错 503。"""
    connection = request_connection(request)
    try:
        try:
            return query(connection)
        finally:
            connection.rollback()
    except SQLAlchemyError:
        _log.warning(
            "database error during an admin listing read (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        discard_connection(request)
        raise unavailable() from None


# --- 查询参数 ---


def _parameters(request: Request, known: Sequence[str]) -> dict[str, str]:
    """各参数最多出现一次，别的查询参数都不收；不回显未知参数的名字与参数值。"""
    items = request.query_params.multi_items()
    names = [name for name, _ in items]
    if any(name not in known for name in names):
        raise invalid_request("unknown query parameter")
    for name in known:
        if names.count(name) > 1:
            raise invalid_request("query parameter given more than once", {"parameter": name})
    return dict(items)


def _invalid_parameter(parameter: str) -> ApiError:
    return invalid_request(f"invalid {parameter} parameter", {"parameter": parameter})


def _require_id(value: str | None, parameter: str) -> None:
    if value is not None and not is_admin_id(value):
        raise _invalid_parameter(parameter)


# --- 读接口 ---


@router.get(LISTINGS_PATH)
def list_listings(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """本租户的平台商品，按 listing_id 升序分页；有第 limit+1 条时 next_cursor 为
    这一页最后一条的 listing_id，否则为 null。
    """
    values = _parameters(request, LIST_PARAMETERS)
    channel_id, sku_id = values.get(CHANNEL_ID), values.get(SKU_ID)
    status, after = values.get(STATUS), values.get(AFTER)
    _require_id(channel_id, CHANNEL_ID)
    _require_id(sku_id, SKU_ID)
    if status is not None and status not in STATUSES:
        raise _invalid_parameter(STATUS)
    _require_id(after, AFTER)
    try:
        limit = parse_limit(values.get(LIMIT))
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None
    tenant_id = principal.tenant_id
    page = _read(
        request,
        lambda connection: admin_queries.read_listings(
            connection, tenant_id, channel_id, sku_id, status, after, limit
        ),
    )
    items = [listing_representation(listing) for listing in page.items]
    return ok(request, {"items": items, "next_cursor": page.next_cursor})


@router.get(LISTING_PATH)
def get_listing(request: Request, listing_id: str, principal: CurrentAdmin) -> JSONResponse:
    """不存在 404 LISTING_NOT_FOUND；属于别的租户另记 cross_tenant，对外相同（§8.3）。"""
    tenant_id = principal.tenant_id
    listing, owner = _read(
        request,
        lambda connection: admin_queries.read_admin_listing(connection, tenant_id, listing_id),
    )
    if listing is not None:
        return ok(request, listing_representation(listing))
    if owner is not None:
        raise admin_not_found(
            request, principal, object_type=LISTING, object_id=listing_id, code=LISTING_NOT_FOUND
        )
    raise ApiError(404, LISTING_NOT_FOUND, f"{LISTING} not found")
