"""后台的目录接口：商品与 SKU 的查询、新建、修改、停用与重新启用，目录导入的预览、查看与确认，
目录变更记录（契约 §8.6 第 2 条目录页与审计页、§2.3、§2.6、§2.7）。

只在后台开关为真时由 create_app 挂上；检查顺序与执行器见 app/api/admin_executor.py。
路径沿用 /v1 的目录路径，前缀换成 /api/v1/admin；不做 SKU 合并（§8.6 第 2 条：V1 后台不做）。

写接口：③–⑤ require_admin_write，⑥ 请求体（模型同 /v1），⑦ 角色 catalog_admin，
再经 run_admin 调 /v1 的命令体（app/api/catalog.py、catalog_imports.py 的 *_command）。
目录是租户级的：上下文的入口与池为空；命令体的操作者取命令上下文，所以变更记录上的
credential_id 是管理员的主体、actor_ref 是账号 ID。判定、响应与错误码同 /v1；
命令里判出的跨租户照 /v1 经执行器登记 cross_tenant（身份取上下文）。

读接口只要求已登录的管理员、不要求角色，按管理员的租户读；按 ID 找到的商品、SKU 与导入
属于别的租户时经 admin_not_found 记 cross_tenant，对外与不存在相同。

目录变更记录的列表不照 /v1 的变更流，照后台列表的分页规则（app/services/admin_queries.py）：
只列本租户的记录，主键 id 倒序（最新在前），游标为 id 的十进制文本；object_id 可选，
按后台 ID 形状校验、不判前缀，不存在或属于别的租户的对象得空列表。

GET /api/v1/admin/skus 按查询参数分两种模式（ADMIN_FRONTEND 第 9 节 G4）：带 sku_code、
barcode、ids 任一个时是查找，参数规则与响应同 /v1（after、limit、status 算未知参数 422）；
三个都不带时是列表，只收 after、limit、status，照后台列表的分页规则：本租户的全部 SKU
（含没有余额行的、已合并的），sku_id 升序，游标为 sku_id，after 按后台 ID 形状校验；
status 可选，取 active 或 inactive；每项的表示同 /v1 的 SKU 读接口。
"""

import logging
from collections.abc import Callable, Sequence
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy import Connection, select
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
from app.api.catalog import (
    LIST_PARAMETERS,
    PRODUCT_NOT_FOUND,
    PRODUCTS_CREATE,
    PRODUCTS_DEACTIVATE,
    PRODUCTS_REACTIVATE,
    PRODUCTS_UPDATE,
    SKU_NOT_FOUND,
    SKUS_CREATE,
    SKUS_DEACTIVATE,
    SKUS_REACTIVATE,
    SKUS_UPDATE,
    AddedSku,
    NewProduct,
    ProductUpdate,
    SkuUpdate,
    add_sku_command,
    added_sku_body,
    checked_new_product,
    create_product_command,
    format_timestamp,
    product_lookup,
    product_representation,
    product_update_body,
    product_update_fields,
    set_product_status_command,
    set_sku_status_command,
    sku_list_query,
    sku_list_representation,
    sku_lookup,
    sku_representation,
    sku_update_body,
    sku_update_fields,
    update_product_command,
    update_sku_command,
)
from app.api.catalog_imports import (
    CATALOG_IMPORTS_CONFIRM,
    CATALOG_IMPORTS_PREVIEW,
    IMPORT,
    IMPORT_NOT_FOUND,
    ROWS,
    ImportRows,
    confirm_command,
    import_lookup,
    import_representation,
    import_rows_body,
    preview_command,
)
from app.api.errors import ApiError, invalid_request, ok
from app.api.requests import (
    ParsedBody,
    discard_connection,
    no_body,
    request_connection,
    unavailable,
)
from app.domain.catalog import (
    ACTIVE,
    AFTER,
    INACTIVE,
    LIMIT,
    PRODUCT,
    PRODUCT_DEACTIVATED,
    PRODUCT_REACTIVATED,
    SKU,
    SKU_DEACTIVATED,
    SKU_REACTIVATED,
    STATUS,
    InvalidParameter,
    parse_cursor,
    parse_limit,
)
from app.domain.requests import CATALOG_ADMIN, Actor
from app.models.catalog import CatalogChange, Sku
from app.services.admin_queries import is_admin_id
from app.services.catalog import SkuRecord, read_skus
from app.services.command_context import CommandContext
from app.services.idempotency import Execution

PRODUCTS_PATH = "/api/v1/admin/products"
PRODUCT_PATH = PRODUCTS_PATH + "/{product_id}"
SKUS_PATH = "/api/v1/admin/skus"
SKU_PATH = SKUS_PATH + "/{sku_id}"
IMPORTS_PATH = "/api/v1/admin/catalog-imports"
IMPORT_PATH = IMPORTS_PATH + "/{import_id}"
CATALOG_CHANGES_PATH = "/api/v1/admin/catalog-changes"

OBJECT_ID = "object_id"
CHANGE_PARAMETERS = (OBJECT_ID, AFTER, LIMIT)
SKU_PAGE_PARAMETERS = (AFTER, LIMIT, STATUS)
SKU_STATUSES = frozenset({ACTIVE, INACTIVE})

_log = logging.getLogger("app.api")

router = APIRouter()

CurrentAdmin = Annotated[AdminPrincipal, Depends(require_admin)]
AdminWriteAccess = Annotated[AdminWrite, Depends(require_admin_write)]
CatalogRole = Annotated[str, Depends(assert_role({CATALOG_ADMIN}))]
# 停用、重新启用与确认没有请求体：⑥ 空请求体跳过、非空 422（同 /v1）。
NoBody = Annotated[None, Depends(no_body)]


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
            "database error during an admin catalog read (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        discard_connection(request)
        raise unavailable() from None


def _found[T](
    request: Request,
    principal: AdminPrincipal,
    found: tuple[T | None, str | None],
    *,
    object_type: str,
    object_id: str,
    code: str,
) -> T:
    """按路径 ID 找到的对象；不存在 404，属于别的租户另记 cross_tenant，对外相同（§8.3）。"""
    record, owner = found
    if record is not None:
        return record
    if owner is not None:
        raise admin_not_found(
            request, principal, object_type=object_type, object_id=object_id, code=code
        )
    raise ApiError(404, code, f"{object_type} not found")


# --- 写接口的上下文 ---


def _context(request: Request, write: AdminWrite, role: str) -> CommandContext:
    """目录是租户级的：入口与池都为 None。"""
    return admin_context(
        request,
        write.principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=None,
        pool_id=None,
    )


def _actor(execution: Execution) -> Actor:
    """变更记录的操作者取命令上下文：(账号 ID, catalog_admin)。"""
    return execution.context.actor


# --- 商品 ---


@router.get(PRODUCT_PATH)
def get_product(request: Request, product_id: str, principal: CurrentAdmin) -> JSONResponse:
    found = _read(request, product_lookup(principal.tenant_id, product_id))
    product = _found(
        request,
        principal,
        found,
        object_type=PRODUCT,
        object_id=product_id,
        code=PRODUCT_NOT_FOUND,
    )
    return ok(request, product_representation(product))


@router.post(PRODUCTS_PATH)
def create_product(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[NewProduct], Depends(checked_new_product)],
    role: CatalogRole,
) -> Response:
    return run_admin(
        request,
        _context(request, write, role),
        PRODUCTS_CREATE,
        lambda execution: create_product_command(execution, _actor(execution), body.model),
        body=body,
        catalog_lock=True,
    )


@router.post(PRODUCT_PATH + "/skus")
def create_sku(
    request: Request,
    product_id: str,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[AddedSku], Depends(added_sku_body)],
    role: CatalogRole,
) -> Response:
    return run_admin(
        request,
        _context(request, write, role),
        SKUS_CREATE,
        lambda execution: add_sku_command(execution, _actor(execution), product_id, body.model),
        body=body,
        catalog_lock=True,
    )


@router.patch(PRODUCT_PATH)
def update_product(
    request: Request,
    product_id: str,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[ProductUpdate], Depends(product_update_body)],
    requested: Annotated[dict, Depends(product_update_fields)],
    role: CatalogRole,
) -> Response:
    return run_admin(
        request,
        _context(request, write, role),
        PRODUCTS_UPDATE,
        lambda execution: update_product_command(
            execution, _actor(execution), product_id, body.model, requested
        ),
        body=body,
        catalog_lock=True,
    )


@router.post(PRODUCT_PATH + "/deactivate")
def deactivate_product(
    request: Request, product_id: str, write: AdminWriteAccess, _: NoBody, role: CatalogRole
) -> Response:
    return run_admin(
        request,
        _context(request, write, role),
        PRODUCTS_DEACTIVATE,
        lambda execution: set_product_status_command(
            execution, _actor(execution), product_id, INACTIVE, PRODUCT_DEACTIVATED
        ),
        body=None,
        catalog_lock=True,
    )


@router.post(PRODUCT_PATH + "/reactivate")
def reactivate_product(
    request: Request, product_id: str, write: AdminWriteAccess, _: NoBody, role: CatalogRole
) -> Response:
    return run_admin(
        request,
        _context(request, write, role),
        PRODUCTS_REACTIVATE,
        lambda execution: set_product_status_command(
            execution, _actor(execution), product_id, ACTIVE, PRODUCT_REACTIVATED
        ),
        body=None,
        catalog_lock=True,
    )


# --- SKU ---


@router.get(SKU_PATH)
def get_sku(request: Request, sku_id: str, principal: CurrentAdmin) -> JSONResponse:
    """已合并的 SKU 照常返回，带 merged_into_sku_id（§2.4）。"""
    found = _read(request, sku_lookup(principal.tenant_id, sku_id))
    sku = _found(request, principal, found, object_type=SKU, object_id=sku_id, code=SKU_NOT_FOUND)
    return ok(request, sku_representation(sku))


def _read_sku_page(
    connection: Connection, tenant_id: str, status: str | None, after: str | None, limit: int
) -> tuple[list[SkuRecord], str | None]:
    """本租户的 SKU，按 sku_id 升序、严格大于 after，一页与下一页的游标。

    先取最多 limit+1 个 sku_id，再读这一页的 SKU；两次读在同一个事务里。
    """
    statement = select(Sku.sku_id).where(Sku.tenant_id == tenant_id)
    if status is not None:
        statement = statement.where(Sku.status == status)
    if after is not None:
        statement = statement.where(Sku.sku_id > after)
    statement = statement.order_by(Sku.sku_id).limit(limit + 1)
    sku_ids = list(connection.execute(statement).scalars())
    next_cursor = sku_ids[limit - 1] if len(sku_ids) > limit else None
    return read_skus(connection, tenant_id, sku_ids[:limit]), next_cursor


def _list_sku_page(request: Request, tenant_id: str) -> JSONResponse:
    values = _parameters(request, SKU_PAGE_PARAMETERS)
    status, after = values.get(STATUS), values.get(AFTER)
    if status is not None and status not in SKU_STATUSES:
        raise _invalid_parameter(STATUS)
    if after is not None and not is_admin_id(after):
        raise _invalid_parameter(AFTER)
    try:
        limit = parse_limit(values.get(LIMIT))
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None
    skus, next_cursor = _read(
        request,
        lambda connection: _read_sku_page(connection, tenant_id, status, after, limit),
    )
    items = [sku_representation(sku) for sku in skus]
    return ok(request, {"items": items, "next_cursor": next_cursor})


@router.get(SKUS_PATH)
def list_skus(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """带 sku_code、barcode、ids 任一个时是查找：参数与表示同 /v1，按 sku_id 升序、不分页；
    查询限在本租户：查不到的、属于别的租户的都不出现，不报错、不记 cross_tenant。

    三个都不带时是列表：本租户的 SKU 按 sku_id 升序分页，有第 limit+1 条时 next_cursor 为
    这一页最后一条的 sku_id，否则为 null。
    """
    if not any(name in LIST_PARAMETERS for name in request.query_params):
        return _list_sku_page(request, principal.tenant_id)
    skus = _read(request, sku_list_query(request, principal.tenant_id))
    return ok(request, sku_list_representation(skus))


@router.patch(SKU_PATH)
def update_sku(
    request: Request,
    sku_id: str,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[SkuUpdate], Depends(sku_update_body)],
    requested: Annotated[dict, Depends(sku_update_fields)],
    role: CatalogRole,
) -> Response:
    return run_admin(
        request,
        _context(request, write, role),
        SKUS_UPDATE,
        lambda execution: update_sku_command(
            execution, _actor(execution), sku_id, body.model, requested
        ),
        body=body,
        catalog_lock=True,
    )


@router.post(SKU_PATH + "/deactivate")
def deactivate_sku(
    request: Request, sku_id: str, write: AdminWriteAccess, _: NoBody, role: CatalogRole
) -> Response:
    """有 active 平台商品时 409 SKU_HAS_ACTIVE_LISTINGS（命令体判出，同 /v1）。"""
    return run_admin(
        request,
        _context(request, write, role),
        SKUS_DEACTIVATE,
        lambda execution: set_sku_status_command(
            execution, _actor(execution), sku_id, INACTIVE, SKU_DEACTIVATED
        ),
        body=None,
        catalog_lock=True,
    )


@router.post(SKU_PATH + "/reactivate")
def reactivate_sku(
    request: Request, sku_id: str, write: AdminWriteAccess, _: NoBody, role: CatalogRole
) -> Response:
    return run_admin(
        request,
        _context(request, write, role),
        SKUS_REACTIVATE,
        lambda execution: set_sku_status_command(
            execution, _actor(execution), sku_id, ACTIVE, SKU_REACTIVATED
        ),
        body=None,
        catalog_lock=True,
    )


# --- 目录导入 ---


@router.get(IMPORT_PATH)
def get_import(request: Request, import_id: str, principal: CurrentAdmin) -> JSONResponse:
    found = _read(request, import_lookup(principal.tenant_id, import_id))
    record = _found(
        request,
        principal,
        found,
        object_type=IMPORT,
        object_id=import_id,
        code=IMPORT_NOT_FOUND,
    )
    return ok(request, import_representation(record))


@router.post(IMPORTS_PATH)
def preview_import(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[ImportRows], Depends(import_rows_body)],
    role: CatalogRole,
) -> Response:
    """预览不写目录、不取目录写锁（同 /v1）。"""
    return run_admin(
        request,
        _context(request, write, role),
        CATALOG_IMPORTS_PREVIEW,
        lambda execution: preview_command(execution, _actor(execution), body.raw[ROWS]),
        body=body,
    )


@router.post(IMPORT_PATH + "/confirm")
def confirm_import(
    request: Request, import_id: str, write: AdminWriteAccess, _: NoBody, role: CatalogRole
) -> Response:
    return run_admin(
        request,
        _context(request, write, role),
        CATALOG_IMPORTS_CONFIRM,
        lambda execution: confirm_command(execution, _actor(execution), import_id),
        body=None,
        catalog_lock=True,
    )


# --- 目录变更记录 ---


# 对外输出的列；tenant_id、credential_id 与 idempotency_key 不输出。
_CHANGE_COLUMNS = (
    CatalogChange.id,
    CatalogChange.event_type,
    CatalogChange.object_type,
    CatalogChange.object_id,
    CatalogChange.product_id,
    CatalogChange.version,
    CatalogChange.changes,
    CatalogChange.actor_ref,
    CatalogChange.actor_role,
    CatalogChange.reason,
    CatalogChange.import_id,
    CatalogChange.request_id,
    CatalogChange.created_at,
)


def _invalid_parameter(parameter: str) -> ApiError:
    return invalid_request(f"invalid {parameter} parameter", {"parameter": parameter})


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


def change_representation(row: Any) -> dict:
    return {
        "id": row.id,
        "event_type": row.event_type,
        "object_type": row.object_type,
        "object_id": row.object_id,
        "product_id": row.product_id,
        "version": row.version,
        "changes": row.changes,
        "actor_ref": row.actor_ref,
        "actor_role": row.actor_role,
        "reason": row.reason,
        "import_id": row.import_id,
        "request_id": row.request_id,
        "created_at": format_timestamp(row.created_at),
    }


def _read_changes(
    connection: Connection, tenant_id: str, object_id: str | None, after: int | None, limit: int
) -> list[Any]:
    """本租户的目录变更，按 id 倒序、严格小于 after，最多 limit+1 条。"""
    statement = select(*_CHANGE_COLUMNS).where(CatalogChange.tenant_id == tenant_id)
    if object_id is not None:
        statement = statement.where(CatalogChange.object_id == object_id)
    if after is not None:
        statement = statement.where(CatalogChange.id < after)
    statement = statement.order_by(CatalogChange.id.desc()).limit(limit + 1)
    return list(connection.execute(statement))


@router.get(CATALOG_CHANGES_PATH)
def list_catalog_changes(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """有第 limit+1 条时 next_cursor 为这一页最后一条的 id 文本，否则为 null。"""
    values = _parameters(request, CHANGE_PARAMETERS)
    object_id = values.get(OBJECT_ID)
    if object_id is not None and not is_admin_id(object_id):
        raise _invalid_parameter(OBJECT_ID)
    try:
        after = parse_cursor(values.get(AFTER))
        limit = parse_limit(values.get(LIMIT))
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None
    tenant_id = principal.tenant_id
    rows = _read(
        request,
        lambda connection: _read_changes(connection, tenant_id, object_id, after, limit),
    )
    items = [change_representation(row) for row in rows[:limit]]
    next_cursor = str(items[-1]["id"]) if len(rows) > limit else None
    return ok(request, {"items": items, "next_cursor": next_cursor})
