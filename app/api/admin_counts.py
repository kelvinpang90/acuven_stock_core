"""后台的盘点接口，以及余额、流水、池与不变量自查的读接口
（契约 §8.6 第 2 条、§6.6、§6.8、§4.4、§8.3 的 INBOX_NOT_DRAINED，0.22；
PLATFORM_CHANNELS 第 6.3 节）。

只在后台开关为真时由 create_app 挂上；检查顺序与执行器见 app/api/admin_executor.py。
路径沿用 /v1 的路径，前缀换成 /api/v1/admin；请求模型、命令体、参数规则与表示取 /v1 的接口模块
（app/api/counts.py、stock_queries.py），判定、响应与错误码同 /v1。

盘点的写接口：③–⑤ require_admin_write，⑥ 请求体（取消没有请求体，用 no_body），⑦ 角色，
⑧ 池：开单取正文的 pool_id，提交、确认与取消取盘点单所属的池（普通读；不存在或属于别的租户
404 COUNT_NOT_FOUND，后者另记 cross_tenant）；再经 backoffice_entry 得出这个池的后台入口，
所以盘点单与流水的 channel_id 都是它。⑨ run_admin，执行器选项同 /v1（READ COMMITTED）。
角色：开单、提交、取消接受操作员与库存管理员，按规则断言 stock_admin；确认断言 stock_admin。

提交实数在 ⑧ 之后、⑨ 之前用普通读检查收件箱（app/services/admin_queries.py 的
undrained_sku_ids）：有涉及所提交 SKU 的未处理事件 409 INBOX_NOT_DRAINED，details.sku_ids
为这些 SKU 升序；什么也不写、不保存幂等记录。这只是提醒，不在盘点事务里锁收件箱（§8.3）。

读接口只要求已登录的管理员、不要求角色：
  盘点单的查看按盘点单所属的池判 backoffice_entry；
  余额、流水与池按 backoffice_entry 判池属于本租户；流水的 SKU 不在本租户 404 SKU_NOT_FOUND；
  不变量自查查管理员的租户，不收查询参数，响应同 /v1。

GET /api/v1/admin/counts 按查询参数分两种模式（ADMIN_FRONTEND 第 9 节 G8）：
  带 count_ref 时是按引用查：参数规则同 /v1，另要必填的 pool_id（后台没有凭据入口），
  按这个池的后台入口找，counts 为 0 或 1 个（status、after、limit 算未知参数 422）；
  不带 count_ref 时是列表：只收 pool_id（必填）、status、after、limit，池按 backoffice_entry 判；
  照后台列表的分页规则（app/services/admin_queries.py），count_id 倒序（最新在前），
  游标为 count_id，after 按后台 ID 形状校验；status 可选，取 open、confirmed 或 cancelled；
  每项的表示同 /v1 盘点单的查看接口。参数的 422 先于判池。
"""

import logging
import time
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
from app.api.counts import (
    COUNT_REF,
    COUNTS_CANCEL,
    COUNTS_CONFIRM,
    COUNTS_CREATE,
    COUNTS_SUBMIT,
    ConfirmationBody,
    OpeningBody,
    SubmissionBody,
    count_lookup,
    count_ref_parameters,
    counts_by_ref,
    submission_balance_rows,
)
from app.api.errors import ApiError, invalid_request, ok
from app.api.requests import discard_connection, no_body, request_connection, unavailable
from app.api.stock_queries import (
    POOL_ID,
    _parameters,
    balance_parameters,
    balances_lookup,
    ledger_lookup,
    ledger_parameters,
    pool_lookup,
    pool_representation,
)
from app.domain.catalog import AFTER, LIMIT, STATUS, InvalidParameter, parse_limit
from app.domain.requests import STOCK_ADMIN, STOCK_OPERATOR
from app.services import admin_queries, catalog, counts, invariants
from app.services.command_context import CommandContext
from app.services.counts import CANCELLED, CONFIRMED, COUNT, COUNT_NOT_FOUND, OPEN
from app.services.stock import SKU, SKU_NOT_FOUND, format_timestamp

INBOX_NOT_DRAINED = "INBOX_NOT_DRAINED"

ADMIN = "/api/v1/admin"
COUNTS_PATH = ADMIN + "/counts"
COUNT_PATH = COUNTS_PATH + "/{count_id}"
BALANCES_PATH = ADMIN + "/balances"
LEDGER_PATH = ADMIN + "/ledger"
POOL_PATH = ADMIN + "/pools/{pool_id}"
INVARIANTS_PATH = ADMIN + "/ops/invariants"

OPERATOR_OR_ADMIN = frozenset({STOCK_OPERATOR, STOCK_ADMIN})
COUNT_PAGE_PARAMETERS = (STATUS, AFTER, LIMIT)
COUNT_STATUSES = frozenset({OPEN, CONFIRMED, CANCELLED})

_log = logging.getLogger("app.api")

router = APIRouter()

CurrentAdmin = Annotated[AdminPrincipal, Depends(require_admin)]
AdminWriteAccess = Annotated[AdminWrite, Depends(require_admin_write)]
OperatorOrAdminRole = Annotated[str, Depends(assert_role(OPERATOR_OR_ADMIN))]
StockAdminRole = Annotated[str, Depends(assert_role({STOCK_ADMIN}))]
# 取消没有请求体：⑥ 空请求体跳过、非空 422（同 /v1）。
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
            "database error during an admin count read (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        discard_connection(request)
        raise unavailable() from None


def _count_pool(request: Request, principal: AdminPrincipal, count_id: str) -> str:
    """⑧ 盘点单所属的池：不存在 404；属于别的租户另记 cross_tenant，对外相同（§8.3）。"""
    found = _read(request, lambda connection: counts.find_count_pool(connection, count_id))
    if found is None:
        raise ApiError(404, COUNT_NOT_FOUND, f"{COUNT} not found")
    if found.tenant_id != principal.tenant_id:
        raise admin_not_found(
            request, principal, object_type=COUNT, object_id=count_id, code=COUNT_NOT_FOUND
        )
    return found.pool_id


def _require_sku(request: Request, principal: AdminPrincipal, sku_id: str) -> None:
    """流水的 SKU 不在本租户 404 SKU_NOT_FOUND（属于别的租户另记 cross_tenant）；
    已合并的照常通过（同 /v1）。
    """
    owner = _read(request, lambda connection: catalog.sku_owner(connection, sku_id))
    if owner is None:
        raise ApiError(404, SKU_NOT_FOUND, f"{SKU} not found")
    if owner != principal.tenant_id:
        raise admin_not_found(
            request, principal, object_type=SKU, object_id=sku_id, code=SKU_NOT_FOUND
        )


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


def _require_drained_inbox(
    request: Request, principal: AdminPrincipal, pool_id: str, sku_ids: list[str]
) -> None:
    """提交实数之前的收件箱检查（PLATFORM_CHANNELS 第 6.3 节、§8.3）：普通读，不写任何东西。"""
    tenant_id = principal.tenant_id

    def lookup(connection: Connection) -> list[str]:
        return admin_queries.undrained_sku_ids(connection, tenant_id, pool_id, sku_ids)

    found = _read(request, lookup)
    if found:
        raise ApiError(
            409,
            INBOX_NOT_DRAINED,
            "the inbox has unprocessed platform events for these SKUs",
            details={"sku_ids": found},
        )


# --- 盘点（§6.6） ---


@router.post(COUNTS_PATH)
def create_count(
    request: Request, write: AdminWriteAccess, body: OpeningBody, role: OperatorOrAdminRole
) -> Response:
    model = body.model
    pool_id = model.pool_id
    return run_admin(
        request,
        _context(request, write, role, pool_id),
        COUNTS_CREATE,
        lambda execution: counts.create_count(execution, pool_id, model.count_ref, model.note),
        body=body,
        read_committed=True,
    )


@router.post(COUNT_PATH + "/submit")
def submit_count(
    request: Request,
    count_id: str,
    write: AdminWriteAccess,
    body: SubmissionBody,
    role: OperatorOrAdminRole,
) -> Response:
    skus = body.model.count_skus()
    pool_id = _count_pool(request, write.principal, count_id)
    context = _context(request, write, role, pool_id)
    _require_drained_inbox(request, write.principal, pool_id, [sku.sku_id for sku in skus])
    return run_admin(
        request,
        context,
        COUNTS_SUBMIT,
        lambda execution: counts.submit_count(execution, count_id, skus),
        body=body,
        balance_rows=submission_balance_rows(pool_id, skus),
        read_committed=True,
    )


@router.post(COUNT_PATH + "/confirm")
def confirm_count(
    request: Request,
    count_id: str,
    write: AdminWriteAccess,
    body: ConfirmationBody,
    role: StockAdminRole,
) -> Response:
    model = body.model
    pool_id = _count_pool(request, write.principal, count_id)
    return run_admin(
        request,
        _context(request, write, role, pool_id),
        COUNTS_CONFIRM,
        lambda execution: counts.confirm_count(execution, count_id, model.reason_code, model.note),
        body=body,
        read_committed=True,
    )


@router.post(COUNT_PATH + "/cancel")
def cancel_count(
    request: Request, count_id: str, write: AdminWriteAccess, _: NoBody, role: OperatorOrAdminRole
) -> Response:
    pool_id = _count_pool(request, write.principal, count_id)
    return run_admin(
        request,
        _context(request, write, role, pool_id),
        COUNTS_CANCEL,
        lambda execution: counts.cancel_count(execution, count_id),
        body=None,
        read_committed=True,
    )


@router.get(COUNT_PATH)
def get_count(request: Request, count_id: str, principal: CurrentAdmin) -> JSONResponse:
    """不存在与属于别的租户同一个 404，后者记 cross_tenant；再按所属的池判后台入口。"""
    found, owner = _read(request, count_lookup(principal.tenant_id, count_id))
    if found is None:
        if owner is not None:
            raise admin_not_found(
                request, principal, object_type=COUNT, object_id=count_id, code=COUNT_NOT_FOUND
            )
        raise ApiError(404, COUNT_NOT_FOUND, f"{COUNT} not found")
    backoffice_entry(request, principal, found["pool_id"])
    return ok(request, found)


def _invalid_parameter(parameter: str) -> ApiError:
    return invalid_request(f"invalid {parameter} parameter", {"parameter": parameter})


def _list_count_page(request: Request, principal: AdminPrincipal) -> JSONResponse:
    values = _parameters(request, (POOL_ID,), COUNT_PAGE_PARAMETERS)
    pool_id, status, after = values[POOL_ID], values.get(STATUS), values.get(AFTER)
    if status is not None and status not in COUNT_STATUSES:
        raise _invalid_parameter(STATUS)
    if after is not None and not admin_queries.is_admin_id(after):
        raise _invalid_parameter(AFTER)
    try:
        limit = parse_limit(values.get(LIMIT))
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None
    backoffice_entry(request, principal, pool_id)
    tenant_id = principal.tenant_id
    page = _read(
        request,
        lambda connection: admin_queries.read_counts(
            connection, tenant_id, pool_id, status, after, limit
        ),
    )
    items = [counts.count_representation(record.count, record.lines) for record in page.items]
    return ok(request, {"items": items, "next_cursor": page.next_cursor})


@router.get(COUNTS_PATH)
def list_counts(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """带 count_ref 时按这个池的后台入口与 count_ref 查，counts 为 0 或 1 个；参数规则同 /v1，
    另要 pool_id。

    不带 count_ref 时是列表：这个池的盘点单按 count_id 倒序分页；有第 limit+1 条时
    next_cursor 为这一页最后一条的 count_id，否则为 null。
    """
    if COUNT_REF not in request.query_params:
        return _list_count_page(request, principal)
    values = count_ref_parameters(request, POOL_ID)
    channel_id = backoffice_entry(request, principal, values[POOL_ID])
    lookup = counts_by_ref(principal.tenant_id, channel_id, values[COUNT_REF])
    return ok(request, {"counts": _read(request, lookup)})


# --- 余额、流水与池（§6.8、§6.3） ---


@router.get(BALANCES_PATH)
def list_balances(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """结果按 sku_id 升序、不分页（同 /v1）。"""
    pool_id, sku_ids = balance_parameters(request)
    backoffice_entry(request, principal, pool_id)
    return ok(request, _read(request, balances_lookup(principal.tenant_id, pool_id, sku_ids)))


@router.get(LEDGER_PATH)
def list_ledger(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """参数、游标与表示同 /v1；先判池，再判 SKU。"""
    query = ledger_parameters(request)
    backoffice_entry(request, principal, query.pool_id)
    _require_sku(request, principal, query.sku_id)
    return ok(request, _read(request, ledger_lookup(principal.tenant_id, query)))


@router.get(POOL_PATH)
def get_pool(request: Request, pool_id: str, principal: CurrentAdmin) -> JSONResponse:
    backoffice_entry(request, principal, pool_id)
    pool, _ = _read(request, pool_lookup(principal.tenant_id, pool_id))
    if pool is None:
        # backoffice_entry 刚确认池属于本租户，池又不删除。
        raise RuntimeError(f"pool {pool_id} is not in the tenant")
    return ok(request, pool_representation(pool))


# --- 不变量自查（§4.4） ---


@router.get(INVARIANTS_PATH)
def check_invariants(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """查管理员租户的全部池；不收查询参数，响应同 /v1。进程日志一行租户、用时与违反项数。"""
    _parameters(request, ())
    tenant_id = principal.tenant_id
    started = time.perf_counter()
    report = _read(request, lambda connection: invariants.check_invariants(connection, tenant_id))
    _log.info(
        "invariant check: tenant_id=%s duration_ms=%.1f violation_count=%d",
        tenant_id,
        (time.perf_counter() - started) * 1000,
        report.violation_count,
    )
    return ok(
        request,
        {
            "checked_at": format_timestamp(report.checked_at),
            "ok": report.violation_count == 0,
            "violation_count": report.violation_count,
            "violations": report.violations,
        },
    )
