"""后台的期初导入、池切 live、收货、不可售调整与更正接口
（契约 §8.6 第 2 条后台发起的库存管理命令、§6.2 第 6 条、§6.3–§6.5、§6.7）。

只在后台开关为真时由 create_app 挂上；检查顺序与执行器见 app/api/admin_executor.py。
路径沿用 /v1 的路径，前缀换成 /api/v1/admin；请求模型、命令体与表示取 /v1 的接口模块
（app/api/stock_imports.py、stock_documents.py），判定、响应与错误码同 /v1。

写接口：③–⑤ require_admin_write，⑥ 请求体（没有请求体的用 no_body），⑦ 角色，
⑧ 池：预览、收货与不可售调整取正文的 pool_id，池切 live 取路径的 pool_id，
导入的确认与更正取对象所属的池（普通读；对象不存在或属于别的租户 404，错误码同 /v1，
后者另记 cross_tenant）；再经 backoffice_entry 得出这个池的后台入口，
所以流水与单据的 channel_id 都是它（§6.2 第 6 条）。⑨ run_admin，执行器选项同 /v1。
命令体的操作者取命令上下文：(账号 ID, 断言的角色)，操作主体是管理员的主体。

角色：期初导入的预览与确认、池切 live、更正与报损断言 stock_admin；
收货、标不可售与恢复可售接受操作员与库存管理员，按规则同样断言 stock_admin；
不可售调整按请求体里的 action 定角色，在请求体之后判（同 /v1）。

导入的查看只要求已登录的管理员、不要求角色，按导入所属的池判 backoffice_entry。
"""

import logging
from collections.abc import Callable
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy import Connection
from sqlalchemy.exc import SQLAlchemyError

from app.api.admin_executor import (
    AdminWrite,
    admin_context,
    admin_not_found,
    assert_role,
    backoffice_entry,
    require_admin_write,
    run_admin,
)
from app.api.admin_session import AdminPrincipal, require_admin
from app.api.auth import ObjectPool
from app.api.errors import ApiError, ok
from app.api.requests import (
    ParsedBody,
    discard_connection,
    no_body,
    request_connection,
    unavailable,
)
from app.api.stock_documents import (
    CORRECTIONS_CREATE,
    ENTRY,
    ENTRY_NOT_FOUND,
    OPERATOR_OR_ADMIN,
    RECEIPTS_CREATE,
    UNAVAILABLE_ADJUSTMENTS_CREATE,
    Adjustment,
    Correction,
    Receipt,
    adjustment_body,
    adjustment_command,
    adjustment_roles,
    correction_body,
    correction_command,
    document_balance_rows,
    receipt_body,
    receipt_command,
)
from app.api.stock_imports import (
    POOLS_GO_LIVE,
    ROWS,
    STOCK_IMPORT,
    STOCK_IMPORT_NOT_FOUND,
    STOCK_IMPORTS_CONFIRM,
    STOCK_IMPORTS_PREVIEW,
    ImportRows,
    confirm_command,
    go_live_command,
    import_lookup,
    import_representation,
    import_rows_body,
    opening_balance_rows,
    preview_command,
)
from app.domain.requests import STOCK_ADMIN, Actor
from app.services import stock_documents, stock_imports
from app.services.command_context import CommandContext
from app.services.idempotency import Execution

IMPORTS_PATH = "/api/v1/admin/stock-imports"
IMPORT_PATH = IMPORTS_PATH + "/{import_id}"
GO_LIVE_PATH = "/api/v1/admin/pools/{pool_id}/go-live"
RECEIPTS_PATH = "/api/v1/admin/receipts"
ADJUSTMENTS_PATH = "/api/v1/admin/unavailable-adjustments"
CORRECTIONS_PATH = "/api/v1/admin/corrections"

_log = logging.getLogger("app.api")

router = APIRouter()

CurrentAdmin = Annotated[AdminPrincipal, Depends(require_admin)]
AdminWriteAccess = Annotated[AdminWrite, Depends(require_admin_write)]
StockAdminRole = Annotated[str, Depends(assert_role({STOCK_ADMIN}))]
# 确认与池切 live 没有请求体：⑥ 空请求体跳过、非空 422（同 /v1）。
NoBody = Annotated[None, Depends(no_body)]

AdjustmentBody = Annotated[ParsedBody[Adjustment], Depends(adjustment_body)]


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
            "database error during an admin stock read (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        discard_connection(request)
        raise unavailable() from None


def _object_pool(
    request: Request,
    principal: AdminPrincipal,
    object_id: str,
    find_pool: Callable[[Connection, str], ObjectPool | None],
    *,
    object_type: str,
    code: str,
) -> str:
    """⑧ 按对象 ID 操作的命令：对象所属的池。

    不存在 404；属于别的租户另记 cross_tenant，对外相同（§8.3）。
    """
    found = _read(request, lambda connection: find_pool(connection, object_id))
    if found is None:
        raise ApiError(404, code, f"{object_type} not found")
    if found.tenant_id != principal.tenant_id:
        raise admin_not_found(
            request, principal, object_type=object_type, object_id=object_id, code=code
        )
    return found.pool_id


# --- 写接口的上下文 ---


def _context(request: Request, write: AdminWrite, role: str, pool_id: str) -> CommandContext:
    """⑧ 所选池的后台入口（本租户 404、没有后台入口 422），再组命令上下文。"""
    channel_id = backoffice_entry(request, write.principal, pool_id)
    return admin_context(
        request,
        write.principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=channel_id,
        pool_id=pool_id,
    )


def _actor(execution: Execution) -> Actor:
    """导入与池上记的操作者取命令上下文：(账号 ID, 断言的角色)。"""
    return execution.context.actor


def adjustment_role(request: Request, body: AdjustmentBody, principal: CurrentAdmin) -> str:
    """⑦ 按 action 定角色（同 /v1 的 adjustment_roles），在请求体之后。"""
    return assert_role(adjustment_roles(body))(request, principal)


# --- 期初导入（§6.3） ---


@router.get(IMPORT_PATH)
def get_import(request: Request, import_id: str, principal: CurrentAdmin) -> JSONResponse:
    record, owner = _read(request, import_lookup(principal.tenant_id, import_id))
    if record is None:
        if owner is not None:
            raise admin_not_found(
                request,
                principal,
                object_type=STOCK_IMPORT,
                object_id=import_id,
                code=STOCK_IMPORT_NOT_FOUND,
            )
        raise ApiError(404, STOCK_IMPORT_NOT_FOUND, f"{STOCK_IMPORT} not found")
    backoffice_entry(request, principal, record.pool_id)
    return ok(request, import_representation(record))


@router.post(IMPORTS_PATH)
def preview_import(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[ImportRows], Depends(import_rows_body)],
    role: StockAdminRole,
) -> Response:
    pool_id = body.model.pool_id
    return run_admin(
        request,
        _context(request, write, role, pool_id),
        STOCK_IMPORTS_PREVIEW,
        lambda execution: preview_command(execution, _actor(execution), pool_id, body.raw[ROWS]),
        body=body,
    )


@router.post(IMPORT_PATH + "/confirm")
def confirm_import(
    request: Request, import_id: str, write: AdminWriteAccess, _: NoBody, role: StockAdminRole
) -> Response:
    principal = write.principal
    pool_id = _object_pool(
        request,
        principal,
        import_id,
        stock_imports.find_import_pool,
        object_type=STOCK_IMPORT,
        code=STOCK_IMPORT_NOT_FOUND,
    )
    return run_admin(
        request,
        _context(request, write, role, pool_id),
        STOCK_IMPORTS_CONFIRM,
        lambda execution: confirm_command(execution, _actor(execution), import_id),
        body=None,
        balance_rows=opening_balance_rows(principal.tenant_id, import_id),
    )


# --- 池切 live（§6.3） ---


@router.post(GO_LIVE_PATH)
def go_live(
    request: Request, pool_id: str, write: AdminWriteAccess, _: NoBody, role: StockAdminRole
) -> Response:
    return run_admin(
        request,
        _context(request, write, role, pool_id),
        POOLS_GO_LIVE,
        lambda execution: go_live_command(execution, _actor(execution), pool_id),
        body=None,
    )


# --- 收货（§6.4） ---


@router.post(RECEIPTS_PATH)
def create_receipt(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[Receipt], Depends(receipt_body)],
    role: Annotated[str, Depends(assert_role(OPERATOR_OR_ADMIN))],
) -> Response:
    command, fields = receipt_command(body.model)
    return run_admin(
        request,
        _context(request, write, role, fields.pool_id),
        RECEIPTS_CREATE,
        command,
        body=body,
        balance_rows=document_balance_rows(fields),
    )


# --- 不可售调整（§6.5） ---


@router.post(ADJUSTMENTS_PATH)
def create_adjustment(
    request: Request,
    write: AdminWriteAccess,
    body: AdjustmentBody,
    role: Annotated[str, Depends(adjustment_role)],
) -> Response:
    command, fields = adjustment_command(body.model)
    return run_admin(
        request,
        _context(request, write, role, fields.pool_id),
        UNAVAILABLE_ADJUSTMENTS_CREATE,
        command,
        body=body,
        balance_rows=document_balance_rows(fields),
    )


# --- 更正（§6.7） ---


@router.post(CORRECTIONS_PATH)
def create_correction(
    request: Request,
    write: AdminWriteAccess,
    body: Annotated[ParsedBody[Correction], Depends(correction_body)],
    role: StockAdminRole,
) -> Response:
    """池取原流水所属的池；不预建余额行（同 /v1）。"""
    model = body.model
    pool_id = _object_pool(
        request,
        write.principal,
        model.entry_id,
        stock_documents.find_entry_pool,
        object_type=ENTRY,
        code=ENTRY_NOT_FOUND,
    )
    return run_admin(
        request,
        _context(request, write, role, pool_id),
        CORRECTIONS_CREATE,
        correction_command(model),
        body=body,
    )
