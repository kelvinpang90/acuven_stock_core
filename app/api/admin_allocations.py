"""后台的改配额、池列表、库存总览与配额变更记录接口（契约 §8.6 第 2 条、§3.1，Q-102）。

只在后台开关为真时由 create_app 挂上；检查顺序与执行器见 app/api/admin_executor.py。
查库在 app/services/admin_queries.py，列表的分页规则与 ID 形状校验也写在那里。

改配额（allocations.update）：⑥ 只用宽松的模型做 JSON 对象解析（键不预先限定），
形状由命令体按池的 platform 入口调 validate_allocation_request 判；⑦ 角色 stock_admin；
之后在调执行器之前依次判 pool_id、sku_id 的 ID 形状（422，details.field）
与 backoffice_entry（本租户 404、后台入口 422），再经 run_admin 调命令体
（read_committed 为真，before_transaction 为 prepare_allocation_rows）。
响应与错误照命令体。

解除读回待核对（allocations.clear_review_hold，§3.2，CORE-TASK-152）：⑥ 正文 channel_id、
sku_id、expected_review_since 与 reason，多出来的键或值为 null 都 422；两个 ID 按 is_admin_id
判形状，expected_review_since 为带时区的 RFC 3339（转成 UTC 微秒），reason 同 §2.6；
⑦ 角色 stock_admin；⑧ 用本请求的连接普通读预检（读完结束事务），不合格的都在这里拒绝、
什么也不写：入口不存在 404 NOT_FOUND，属于别的租户经 admin_not_found 记 cross_tenant、
对外相同；不是 platform 入口 422（inactive 的也可以，补的）；SKU 不存在 404 SKU_NOT_FOUND，
属于别的租户同样经 admin_not_found。再经 run_admin 调 app/services/allocations.py 的
clear_review_hold（上下文的入口与池为空）。

确认人工配额已生效（allocations.confirm_manual_quota，0.24 §3.2，CORE-TASK-154）：⑥ 正文
channel_id、sku_id 与 manual_confirmed_quota（0 到 1000000 的整数，布尔不算），多出来的键或值为
null 都 422；两个 ID 按 is_admin_id 判形状；⑦ 角色 stock_admin；⑧ 预检同解除待核对；
再经 run_admin 调 confirm_manual_quota（上下文的入口与池为空）。

读接口只要求已登录的管理员、不要求角色：查询参数各最多一次、不收别的参数；
ID 形状与 after、limit 的格式先于查库判（422，details.parameter），
再按 backoffice_entry 判池属于本租户（池列表不带池，限在本租户）。
库存总览的 sku_ids 也在 pool_id 的形状之后、查库之前判。
"""

import logging
from collections.abc import Callable, Sequence
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response
from pydantic import ConfigDict, Field, field_validator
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
from app.api.catalog import SKU_NOT_FOUND, format_timestamp
from app.api.errors import NOT_FOUND, ApiError, invalid_request, ok
from app.api.requests import (
    ParsedBody,
    RequestBody,
    discard_connection,
    json_body,
    request_connection,
    unavailable,
)
from app.domain.allocations import ALLOCATION_MAX, unallocated
from app.domain.catalog import (
    AFTER,
    LIMIT,
    InvalidField,
    InvalidParameter,
    normalize_reason,
    parse_cursor,
    parse_limit,
)
from app.domain.channels import PLATFORM
from app.domain.quantities import Quantities
from app.domain.requests import STOCK_ADMIN
from app.domain.stock import SKU_IDS, parse_occurred_at, parse_sku_ids
from app.services import admin_queries
from app.services.admin_queries import (
    AdminPoolRecord,
    AllocationChangeRecord,
    ChannelEntry,
    LastPublish,
    LastRead,
    OverviewRecord,
    PlatformChannel,
    is_admin_id,
)
from app.services.allocations import (
    ALLOCATIONS_CLEAR_REVIEW_HOLD,
    ALLOCATIONS_CONFIRM_MANUAL_QUOTA,
    ALLOCATIONS_UPDATE,
    POOL_ID,
    SKU,
    SKU_ID,
    ManualQuotaConfirmBody,
    ReviewHoldClearBody,
    check_allocation_ids,
    clear_review_hold,
    confirm_manual_quota,
    prepare_allocation_rows,
    update_allocations,
)
from app.services.catalog import sku_owner

ALLOCATIONS_PATH = "/api/v1/admin/allocations"
POOLS_PATH = "/api/v1/admin/pools"
STOCK_OVERVIEW_PATH = POOLS_PATH + "/{pool_id}/stock-overview"
ALLOCATION_CHANGES_PATH = "/api/v1/admin/allocation-changes"
CLEAR_REVIEW_HOLD_PATH = "/api/v1/admin/channel-allocations/clear-review-hold"
CONFIRM_MANUAL_QUOTA_PATH = "/api/v1/admin/channel-allocations/confirm-manual-quota"

PAGE_PARAMETERS = (AFTER, LIMIT)
CHANNEL_ID = "channel_id"
EXPECTED_REVIEW_SINCE = "expected_review_since"
REASON = "reason"
CHANNEL = "channel"

_log = logging.getLogger("app.api")

router = APIRouter()

CurrentAdmin = Annotated[AdminPrincipal, Depends(require_admin)]


# --- 改配额 ---


class AnyObject(RequestBody):
    """只做 JSON 对象解析，键不预先限定：形状由命令体按池的 platform 入口判。"""

    model_config = ConfigDict(extra="allow", strict=True)


allocation_body = json_body(AnyObject)


@router.post(ALLOCATIONS_PATH)
def post_allocations(
    request: Request,
    write: Annotated[AdminWrite, Depends(require_admin_write)],
    body: Annotated[ParsedBody[AnyObject], Depends(allocation_body)],
    role: Annotated[str, Depends(assert_role({STOCK_ADMIN}))],
) -> Response:
    raw = body.raw
    # 与 is_admin_id 同一条形状规则；不合格 422，details.field 是第一个出错的字段。
    check_allocation_ids(raw)
    pool_id, sku_id = raw[POOL_ID], raw[SKU_ID]
    channel_id = backoffice_entry(request, write.principal, pool_id)
    context = admin_context(
        request,
        write.principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=channel_id,
        pool_id=pool_id,
    )
    return run_admin(
        request,
        context,
        ALLOCATIONS_UPDATE,
        lambda execution: update_allocations(execution, raw),
        body=body,
        read_committed=True,
        before_transaction=prepare_allocation_rows(context.tenant_id, pool_id, sku_id),
    )


# --- 查库 ---


def _read[T](request: Request, query: Callable[[Connection], T]) -> T:
    """用本请求的连接读，读完回滚结束事务；数据库出错 503。"""
    connection = request_connection(request)
    try:
        try:
            return query(connection)
        finally:
            connection.rollback()
    except SQLAlchemyError:
        _log.warning(
            "database error during an admin read (request_id=%s)",
            request.state.request_id,
            exc_info=True,
        )
        discard_connection(request)
        raise unavailable() from None


# --- 解除读回待核对 ---


class ReviewHoldClear(RequestBody):
    """解除一个“SKU × 入口”的读回待核对；四个键都必填。

    ID 与 expected_review_since 的格式由 _checked_review_hold 判（details.field，同改配额）。
    """

    channel_id: str
    sku_id: str
    expected_review_since: str
    reason: str

    @field_validator(REASON)
    @classmethod
    def check_reason(cls, value: str) -> str:
        return normalize_reason(value)


review_hold_clear_body = json_body(ReviewHoldClear)


def _checked_ids(channel_id: str, sku_id: str) -> None:
    """查库之前依次判 channel_id、sku_id 的 ID 形状：不合格 422 INVALID_REQUEST，
    details.field 是第一个出错的字段。
    """
    for field, value in ((CHANNEL_ID, channel_id), (SKU_ID, sku_id)):
        if not is_admin_id(value):
            raise invalid_request(f"invalid {field}", {"field": field})


def _checked_review_hold(model: ReviewHoldClear) -> datetime:
    """查库之前依次判 channel_id、sku_id 的 ID 形状与 expected_review_since 的格式：
    不合格 422 INVALID_REQUEST，details.field 是第一个出错的字段；返回 UTC 微秒的时间。
    """
    _checked_ids(model.channel_id, model.sku_id)
    try:
        return parse_occurred_at(model.expected_review_since)
    except InvalidField:
        raise invalid_request(
            f"invalid {EXPECTED_REVIEW_SINCE}", {"field": EXPECTED_REVIEW_SINCE}
        ) from None


def _precheck_channel_and_sku(
    request: Request, principal: AdminPrincipal, channel_id: str, sku_id: str
) -> None:
    """⑧ 预检入口是本租户的 platform 入口、SKU 属于本租户；不合格的在这里拒绝、什么也不写。"""

    def query(connection: Connection) -> tuple[ChannelEntry | None, str | None]:
        entry = admin_queries.read_channel_entry(connection, channel_id)
        return entry, sku_owner(connection, sku_id)

    entry, owner = _read(request, query)
    if entry is None:
        raise ApiError(404, NOT_FOUND, f"{CHANNEL} not found")
    if entry.tenant_id != principal.tenant_id:
        raise admin_not_found(
            request, principal, object_type=CHANNEL, object_id=channel_id, code=NOT_FOUND
        )
    if entry.kind != PLATFORM:
        raise invalid_request("channel is not a platform channel", {CHANNEL_ID: channel_id})
    if owner is None:
        raise ApiError(404, SKU_NOT_FOUND, f"{SKU} not found")
    if owner != principal.tenant_id:
        raise admin_not_found(
            request, principal, object_type=SKU, object_id=sku_id, code=SKU_NOT_FOUND
        )


def _prechecked_review_hold(
    request: Request, principal: AdminPrincipal, model: ReviewHoldClear
) -> ReviewHoldClearBody:
    """⑧ 预检入口与 SKU；合格时返回交给命令体的正文（时间为 UTC 微秒）。"""
    expected_review_since = _checked_review_hold(model)
    channel_id, sku_id = model.channel_id, model.sku_id
    _precheck_channel_and_sku(request, principal, channel_id, sku_id)
    return ReviewHoldClearBody(
        channel_id=channel_id,
        sku_id=sku_id,
        expected_review_since=expected_review_since,
        reason=model.reason,
    )


@router.post(CLEAR_REVIEW_HOLD_PATH)
def post_clear_review_hold(
    request: Request,
    write: Annotated[AdminWrite, Depends(require_admin_write)],
    body: Annotated[ParsedBody[ReviewHoldClear], Depends(review_hold_clear_body)],
    role: Annotated[str, Depends(assert_role({STOCK_ADMIN}))],
) -> Response:
    """解除 200；没设上或已换了一次 409 STATE_CONFLICT（命令体判出）；同一提交键重放原响应。"""
    principal = write.principal
    command_body = _prechecked_review_hold(request, principal, body.model)
    context = admin_context(
        request,
        principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=None,
        pool_id=None,
    )
    return run_admin(
        request,
        context,
        ALLOCATIONS_CLEAR_REVIEW_HOLD,
        lambda execution: clear_review_hold(execution, command_body),
        body=body,
    )


# --- 确认人工配额已生效 ---


class ManualQuotaConfirm(RequestBody):
    """确认一个“SKU × 入口”卖家后台此刻的显示量；三个键都必填，数量为 0 到 1000000 的整数。

    ID 的形状由 _checked_ids 判（details.field，同解除待核对）。
    """

    channel_id: str
    sku_id: str
    manual_confirmed_quota: int = Field(ge=0, le=ALLOCATION_MAX)


manual_quota_confirm_body = json_body(ManualQuotaConfirm)


@router.post(CONFIRM_MANUAL_QUOTA_PATH)
def post_confirm_manual_quota(
    request: Request,
    write: Annotated[AdminWrite, Depends(require_admin_write)],
    body: Annotated[ParsedBody[ManualQuotaConfirm], Depends(manual_quota_confirm_body)],
    role: Annotated[str, Depends(assert_role({STOCK_ADMIN}))],
) -> Response:
    """确认 200；不是人工模式、没有配额行或大于 quota 409 STATE_CONFLICT（命令体判出）；
    同一提交键重放原响应。
    """
    principal = write.principal
    model = body.model
    _checked_ids(model.channel_id, model.sku_id)
    _precheck_channel_and_sku(request, principal, model.channel_id, model.sku_id)
    command_body = ManualQuotaConfirmBody(
        channel_id=model.channel_id,
        sku_id=model.sku_id,
        manual_confirmed_quota=model.manual_confirmed_quota,
    )
    context = admin_context(
        request,
        principal,
        role=role,
        idempotency_key=write.idempotency_key,
        channel_id=None,
        pool_id=None,
    )
    return run_admin(
        request,
        context,
        ALLOCATIONS_CONFIRM_MANUAL_QUOTA,
        lambda execution: confirm_manual_quota(execution, command_body),
        body=body,
    )


# --- 查询参数 ---


def _parameters(
    request: Request, required: Sequence[str], optional: Sequence[str] = ()
) -> dict[str, str]:
    """各参数最多出现一次，required 都要带，别的查询参数都不收；返回参数名到原值。

    不回显未知参数的名字与参数值（同 /v1 的查询接口）。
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


def _invalid_parameter(parameter: str) -> ApiError:
    return invalid_request(f"invalid {parameter} parameter", {"parameter": parameter})


def _require_id(value: str | None, parameter: str) -> None:
    if value is not None and not is_admin_id(value):
        raise _invalid_parameter(parameter)


def _limit(values: dict[str, str]) -> int:
    try:
        return parse_limit(values.get(LIMIT))
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None


def _sku_ids(values: dict[str, str]) -> list[str]:
    """库存总览的 sku_ids：同 §6.8 余额（1 到 100 个、逗号分隔、无空项与重复），
    每项再按 ID 形状判；带它时不分页，不能同带 after 或 limit。
    """
    for parameter in PAGE_PARAMETERS:
        if parameter in values:
            raise invalid_request(
                f"{parameter} cannot be combined with {SKU_IDS}", {"parameter": parameter}
            )
    try:
        sku_ids = parse_sku_ids(values[SKU_IDS])
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None
    if not all(is_admin_id(sku_id) for sku_id in sku_ids):
        raise _invalid_parameter(SKU_IDS)
    return sku_ids


# --- 表示 ---


def _optional_timestamp(value: datetime | None) -> str | None:
    return None if value is None else format_timestamp(value)


def pool_representation(pool: AdminPoolRecord) -> dict:
    return {
        "pool_id": pool.pool_id,
        "status": pool.status,
        "went_live_at": _optional_timestamp(pool.went_live_at),
        "channels": [
            {
                "channel_id": channel.channel_id,
                "kind": channel.kind,
                "platform": channel.platform,
                "platform_shop_id": channel.platform_shop_id,
                "status": channel.status,
                "connection_mode": channel.connection_mode,
                "connection_status": channel.connection_status,
            }
            for channel in pool.channels
        ],
    }


def overview_representation(record: OverviewRecord, channels: Sequence[PlatformChannel]) -> dict:
    """一个 SKU：四个量与 available（同 /v1 余额）、S 与版本、F 与全部 platform 入口。

    F 的求和对全部 platform 入口（不论 active 与否），同改配额；没有配额行的入口按 0 计。
    每个入口另带待核对的原因与时间、最近一次发布与最近一次有读数的读回（没有为 null）。
    """
    quantities = Quantities(
        record.stock_balance, record.reserved, record.unavailable, record.paid_pending_dispatch
    )
    allocations = [record.allocation(channel.channel_id) for channel in channels]
    return {
        "sku_id": record.sku_id,
        "sku_code": record.sku_code,
        "status": record.sku_status,
        "stock_balance": quantities.stock_balance,
        "reserved": quantities.reserved,
        "unavailable": quantities.unavailable,
        "paid_pending_dispatch": quantities.paid_pending_dispatch,
        "available": quantities.available,
        "safety_stock": record.safety_stock,
        "allocation_version": record.allocation_version,
        "unallocated": unallocated(
            quantities.available,
            record.safety_stock,
            [allocation.quota for allocation in allocations],
            [allocation.pending for allocation in allocations],
        ),
        "channels": [
            {
                "channel_id": channel.channel_id,
                "platform": channel.platform,
                "status": channel.status,
                "quota": allocation.quota,
                "pending": allocation.pending,
                "review_hold": allocation.review_hold,
                "manual_confirmed_quota": allocation.manual_confirmed_quota,
                "manual_confirmed_at": _optional_timestamp(allocation.manual_confirmed_at),
                "review_reason": allocation.review_reason,
                "review_since": _optional_timestamp(allocation.review_since),
                "last_publish": _publish_representation(record.last_publish(channel.channel_id)),
                "last_read": _read_representation(record.last_read(channel.channel_id)),
            }
            for channel, allocation in zip(channels, allocations, strict=True)
        ],
    }


def _publish_representation(publish: LastPublish | None) -> dict | None:
    if publish is None:
        return None
    return {
        "target_quantity": publish.target_quantity,
        "platform_quantity": publish.platform_quantity,
        "result": publish.result,
        "error_code": publish.error_code,
        "published_at": format_timestamp(publish.published_at),
    }


def _read_representation(read: LastRead | None) -> dict | None:
    if read is None:
        return None
    return {
        "platform_quantity": read.platform_quantity,
        "target_quantity": read.target_quantity,
        "result": read.result,
        "read_at": format_timestamp(read.read_at),
    }


def change_representation(change: AllocationChangeRecord) -> dict:
    """不输出 tenant_id 与 credential_id（同 §6.8 流水的表示）。"""
    return {
        "id": change.id,
        "pool_id": change.pool_id,
        "sku_id": change.sku_id,
        "changes": change.changes,
        "reason": change.reason,
        "actor_ref": change.actor_ref,
        "actor_role": change.actor_role,
        "request_id": change.request_id,
        "created_at": format_timestamp(change.created_at),
    }


# --- 读接口 ---


@router.get(POOLS_PATH)
def list_pools(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """管理员租户的全部池，按 pool_id 升序、不分页（V1 每租户一个池）。"""
    _parameters(request, ())
    tenant_id = principal.tenant_id
    pools = _read(request, lambda connection: admin_queries.read_admin_pools(connection, tenant_id))
    return ok(request, {"items": [pool_representation(pool) for pool in pools]})


@router.get(STOCK_OVERVIEW_PATH)
def get_stock_overview(request: Request, pool_id: str, principal: CurrentAdmin) -> JSONResponse:
    """这个池有余额行的 SKU，按 sku_id 升序分页；游标为 sku_id。

    带 sku_ids 时只列其中有余额行的、不分页（next_cursor 为 null）。
    as_of 是读这一页的读快照里读表之前的数据库时间。
    """
    _require_id(pool_id, POOL_ID)
    values = _parameters(request, (), (SKU_IDS, *PAGE_PARAMETERS))
    sku_ids: list[str] | None = None
    if SKU_IDS in values:
        sku_ids = _sku_ids(values)
    after = values.get(AFTER)
    _require_id(after, AFTER)
    limit = _limit(values)
    backoffice_entry(request, principal, pool_id)
    tenant_id = principal.tenant_id
    overview = _read(
        request,
        lambda connection: admin_queries.read_stock_overview(
            connection, tenant_id, pool_id, after, limit, sku_ids
        ),
    )
    items = [overview_representation(record, overview.channels) for record in overview.page.items]
    return ok(
        request,
        {
            "items": items,
            "next_cursor": overview.page.next_cursor,
            "as_of": format_timestamp(overview.as_of),
        },
    )


@router.get(ALLOCATION_CHANGES_PATH)
def list_allocation_changes(request: Request, principal: CurrentAdmin) -> JSONResponse:
    """这个池的配额变更，按 id 倒序（最新在前）分页；游标为 id 的十进制文本。"""
    values = _parameters(request, (POOL_ID,), (SKU_ID, *PAGE_PARAMETERS))
    pool_id, sku_id = values[POOL_ID], values.get(SKU_ID)
    _require_id(pool_id, POOL_ID)
    _require_id(sku_id, SKU_ID)
    try:
        after = parse_cursor(values.get(AFTER))
    except InvalidParameter as error:
        raise _invalid_parameter(error.parameter) from None
    limit = _limit(values)
    backoffice_entry(request, principal, pool_id)
    tenant_id = principal.tenant_id
    page = _read(
        request,
        lambda connection: admin_queries.read_allocation_changes(
            connection, tenant_id, pool_id, sku_id, after, limit
        ),
    )
    items = [change_representation(change) for change in page.items]
    return ok(request, {"items": items, "next_cursor": page.next_cursor})
