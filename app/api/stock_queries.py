"""池、余额、流水与可售量的查询接口。

契约 §5.6 可售量、§6.2 第 1 条、§6.3 池的查询、§6.8、§7.2、§10 第 4 条。四个接口都要求 stock.read、
不要求角色；带了操作者头照样校验格式（authorize 里做）。池、余额与流水不做池授权，只限定在本租户；
可售量是例外，池取凭据的销售入口，没有（有效的）入口 403 并记 forbidden。
查询参数先校验（不合规 422），再查池与 SKU：路径或必填参数指向的池、SKU 不存在与属于别的租户
同一个 404，后者记 cross_tenant。余额与可售量里查不到的 SKU 不出现、不报错、不记事件。
查库在 app/services/stock_queries.py。
"""

import logging
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from sqlalchemy import Connection
from sqlalchemy.exc import SQLAlchemyError

from app.api.auth import (
    POOL_NOT_FOUND,
    authorize,
    cross_tenant_not_found,
    get_access,
    require_sales_pool,
)
from app.api.errors import ApiError, invalid_request, ok
from app.api.requests import discard_connection, request_connection, unavailable
from app.domain.catalog import ACTIVE, AFTER, LIMIT, InvalidParameter
from app.domain.quantities import Quantities
from app.domain.reservations import MERGED, availability_status
from app.domain.service_auth import STOCK_READ
from app.domain.stock import (
    FROM,
    SKU_IDS,
    TO,
    format_ledger_cursor,
    parse_ledger_cursor,
    parse_ledger_limit,
    parse_ledger_range,
    parse_sku_ids,
)
from app.services import catalog, stock_queries
from app.services.stock import SKU, SKU_NOT_FOUND, entry_representation, format_timestamp
from app.services.stock_queries import AvailabilityRecord, BalanceRecord, PoolRecord

POOL = "pool"
POOL_ID = "pool_id"
SKU_ID = "sku_id"

BALANCE_PARAMETERS = (POOL_ID, SKU_IDS)
AVAILABILITY_PARAMETERS = (SKU_IDS,)
LEDGER_REQUIRED = (POOL_ID, SKU_ID)
LEDGER_OPTIONAL = (FROM, TO, AFTER, LIMIT)

_log = logging.getLogger("app.api")

router = APIRouter()
_READ = [Depends(authorize(STOCK_READ))]


# --- 查库 ---


def _read[T](request: Request, query: Callable[[Connection], T]) -> T:
    """用本请求的连接读，读完回滚结束事务（之后写安全事件要求没有打开的事务）；出错 503。"""
    connection = request_connection(request)
    try:
        result = query(connection)
        connection.rollback()
    except SQLAlchemyError:
        _log.warning(
            "database error during a stock read (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        discard_connection(request)
        raise unavailable() from None
    return result


def _tenant_id(request: Request) -> str:
    return get_access(request).principal.tenant_id


def _not_found(
    request: Request, *, object_type: str, object_id: str, code: str, owner: str | None
) -> ApiError:
    """属于别的租户时另记 cross_tenant，对外与不存在完全相同（§8.3）。"""
    if owner is not None:
        return cross_tenant_not_found(
            request, object_type=object_type, object_id=object_id, code=code
        )
    return ApiError(404, code, f"{object_type} not found")


def _require_pool(request: Request, pool_id: str) -> None:
    """必填参数指向的池不属于本租户：404 POOL_NOT_FOUND。"""
    owner = _read(request, lambda connection: stock_queries.pool_owner(connection, pool_id))
    if owner != _tenant_id(request):
        raise _not_found(
            request, object_type=POOL, object_id=pool_id, code=POOL_NOT_FOUND, owner=owner
        )


def _require_sku(request: Request, sku_id: str) -> None:
    """必填参数指向的 SKU 不属于本租户：404 SKU_NOT_FOUND；已合并的照常通过。"""
    owner = _read(request, lambda connection: catalog.sku_owner(connection, sku_id))
    if owner != _tenant_id(request):
        raise _not_found(
            request, object_type=SKU, object_id=sku_id, code=SKU_NOT_FOUND, owner=owner
        )


# --- 查询参数 ---


def _parameters(
    request: Request, required: Sequence[str], optional: Sequence[str] = ()
) -> dict[str, str]:
    """各参数最多出现一次，required 都要带，别的查询参数都不收；返回参数名到原值。

    不回显未知参数的名字与参数值。
    """
    items = request.query_params.multi_items()
    names = [name for name, _ in items]
    known = (*required, *optional)
    if any(name not in known for name in names):
        raise invalid_request("unknown query parameter")
    for name in known:
        if names.count(name) > 1:
            raise invalid_request("query parameter given more than once", {"parameter": name})
    for name in required:
        if name not in names:
            raise invalid_request("missing query parameter", {"parameter": name})
    return dict(items)


def _invalid_parameter(error: InvalidParameter) -> ApiError:
    message = f"invalid {error.parameter} parameter"
    return invalid_request(message, {"parameter": error.parameter})


# --- 表示 ---


def pool_representation(pool: PoolRecord) -> dict:
    return {
        "pool_id": pool.pool_id,
        "location_id": pool.location_id,
        "name": pool.name,
        "status": pool.status,
        "went_live_at": None if pool.went_live_at is None else format_timestamp(pool.went_live_at),
        "created_at": format_timestamp(pool.created_at),
    }


def balance_representation(balance: BalanceRecord) -> dict:
    """四个量、派生的 available、balance_version 与 merged_into_sku_id（§6.8）。"""
    quantities = Quantities(
        balance.stock_balance, balance.reserved, balance.unavailable, balance.paid_pending_dispatch
    )
    return {
        "sku_id": balance.sku_id,
        "stock_balance": quantities.stock_balance,
        "reserved": quantities.reserved,
        "unavailable": quantities.unavailable,
        "paid_pending_dispatch": quantities.paid_pending_dispatch,
        "available": quantities.available,
        "balance_version": balance.balance_version,
        "merged_into_sku_id": balance.merged_into_sku_id,
    }


def availability_representation(record: AvailabilityRecord) -> dict:
    """available 与状态（§5.6 可售量，0.16 加 selling_paused）；
    merged_into_sku_id 只在 merged 时有值。
    """
    quantities = Quantities(
        record.stock_balance, record.reserved, record.unavailable, record.paid_pending_dispatch
    )
    status = availability_status(
        record.merged_into_sku_id,
        sku_active=record.sku_status == ACTIVE,
        product_active=record.product_status == ACTIVE,
        selling_paused=record.selling_paused,
    )
    return {
        "sku_id": record.sku_id,
        "available": quantities.available,
        "status": status,
        "merged_into_sku_id": record.merged_into_sku_id if status == MERGED else None,
    }


# --- 参数与读出（后台的同名接口也用，app/api/admin_counts.py） ---


def pool_lookup(
    tenant_id: str, pool_id: str
) -> Callable[[Connection], tuple[PoolRecord | None, str | None]]:
    """本租户的池；不在本租户时另给它所属的租户（不存在为 None）。"""

    def lookup(connection: Connection) -> tuple[PoolRecord | None, str | None]:
        pool = stock_queries.read_pool(connection, tenant_id, pool_id)
        owner = None if pool is not None else stock_queries.pool_owner(connection, pool_id)
        return pool, owner

    return lookup


def balance_parameters(request: Request) -> tuple[str, list[str]]:
    """余额的查询参数：(pool_id, sku_ids)；不合规 422。"""
    values = _parameters(request, BALANCE_PARAMETERS)
    try:
        sku_ids = parse_sku_ids(values[SKU_IDS])
    except InvalidParameter as error:
        raise _invalid_parameter(error) from None
    return values[POOL_ID], sku_ids


def balances_lookup(
    tenant_id: str, pool_id: str, sku_ids: list[str]
) -> Callable[[Connection], dict]:
    """余额的响应数据；池已由调用方确认属于本租户。"""

    def lookup(connection: Connection) -> dict:
        balances = stock_queries.read_balances(connection, tenant_id, pool_id, sku_ids)
        return {"balances": [balance_representation(b) for b in balances]}

    return lookup


@dataclass(frozen=True)
class LedgerQuery:
    """流水的查询参数，已校验；after 是请求里的原文（没带为 None）。"""

    pool_id: str
    sku_id: str
    after: str | None
    start: datetime | None
    end: datetime | None
    after_version: int | None
    limit: int


def ledger_parameters(request: Request) -> LedgerQuery:
    """流水的查询参数；不合规 422。"""
    values = _parameters(request, LEDGER_REQUIRED, LEDGER_OPTIONAL)
    pool_id, sku_id, after = values[POOL_ID], values[SKU_ID], values.get(AFTER)
    try:
        start, end = parse_ledger_range(values.get(FROM), values.get(TO))
        after_version = parse_ledger_cursor(after, pool_id, sku_id, start, end)
        limit = parse_ledger_limit(values.get(LIMIT))
    except InvalidParameter as error:
        raise _invalid_parameter(error) from None
    return LedgerQuery(pool_id, sku_id, after, start, end, after_version, limit)


def ledger_lookup(tenant_id: str, query: LedgerQuery) -> Callable[[Connection], dict]:
    """流水一页的响应数据；池与 SKU 已由调用方确认属于本租户。

    next_cursor 为最后一条的游标；没有记录时原样返回请求里的 after，没带则为 null。
    """

    def lookup(connection: Connection) -> dict:
        rows = stock_queries.read_ledger(
            connection,
            tenant_id,
            query.pool_id,
            query.sku_id,
            start=query.start,
            end=query.end,
            after_version=query.after_version,
            limit=query.limit,
        )
        next_cursor = query.after
        if rows:
            last = rows[-1]["balance_version_after"]
            next_cursor = format_ledger_cursor(
                last, query.pool_id, query.sku_id, query.start, query.end
            )
        return {"entries": [entry_representation(row) for row in rows], "next_cursor": next_cursor}

    return lookup


# --- 接口 ---


@router.get("/v1/pools/{pool_id}", dependencies=_READ)
def get_pool(request: Request, pool_id: str) -> JSONResponse:
    pool, owner = _read(request, pool_lookup(_tenant_id(request), pool_id))
    if pool is None:
        raise _not_found(
            request, object_type=POOL, object_id=pool_id, code=POOL_NOT_FOUND, owner=owner
        )
    return ok(request, pool_representation(pool))


@router.get("/v1/balances", dependencies=_READ)
def list_balances(request: Request) -> JSONResponse:
    """结果按 sku_id 升序、不分页；本租户的 SKU 还没有余额行时四个量与版本都为 0。"""
    tenant_id = _tenant_id(request)
    pool_id, sku_ids = balance_parameters(request)
    _require_pool(request, pool_id)
    return ok(request, _read(request, balances_lookup(tenant_id, pool_id, sku_ids)))


@router.get("/v1/availability", dependencies=_READ)
def get_availability(request: Request) -> JSONResponse:
    """池取凭据的销售入口；skus 按 sku_id 升序、不分页，还没有余额行的 available 为 0。

    参数校验（§8.1 第 7 步）在销售入口的判定（第 9 步）之前。只做普通读，不加锁。
    """
    tenant_id = _tenant_id(request)
    values = _parameters(request, AVAILABILITY_PARAMETERS)
    try:
        sku_ids = parse_sku_ids(values[SKU_IDS])
    except InvalidParameter as error:
        raise _invalid_parameter(error) from None
    pool_id = require_sales_pool(request)

    def lookup(connection: Connection) -> tuple[PoolRecord | None, list[AvailabilityRecord]]:
        pool = stock_queries.read_pool(connection, tenant_id, pool_id)
        records = stock_queries.read_availability(connection, tenant_id, pool_id, sku_ids)
        return pool, records

    pool, records = _read(request, lookup)
    if pool is None:
        # 销售入口绑定的池由复合外键保证属于本租户，不会查不到。
        raise RuntimeError(f"the sales channel's pool {pool_id} is missing")
    return ok(
        request,
        {
            "pool_id": pool.pool_id,
            "pool_status": pool.status,
            "skus": [availability_representation(record) for record in records],
        },
    )


@router.get("/v1/ledger", dependencies=_READ)
def list_ledger(request: Request) -> JSONResponse:
    """按 balance_version_after 升序；已合并的 SKU 返回它自己的流水（§2.4）。

    next_cursor 为最后一条的游标；没有记录时原样返回请求里的 after，没带则为 null。
    """
    tenant_id = _tenant_id(request)
    query = ledger_parameters(request)
    _require_pool(request, query.pool_id)
    _require_sku(request, query.sku_id)
    return ok(request, _read(request, ledger_lookup(tenant_id, query)))
