// 平台订单（docs/ADMIN_FRONTEND.md 第 2.2 节“平台订单与待处理”一行，第 4.4、4.6、4.7、5 节；契约 §5.10、§8.6 第 2 条）：
// 列表与详情（CORE-TASK-106 的 GET platform-orders 与 GET platform-orders/{platform_order_row_id}），平台名取 GET pools。
// 筛选与查询串的互换、三个标签、回答的解析、11 种标记与阶段、动作、来源、结果的中英名称、经过里每条的内容、
// 详情上面的提示与页面状态都是导出的纯函数（platformOrders.test.ts），页面只接线。
// 平台订单号只在正文与页面上显示，不进路径与查询串：路径里用的是 platform_order_row_id。
// 盘点页的 INBOX_NOT_DRAINED 与 COUNT_BELOW_COMMITMENTS 到不带筛选的列表（`platformOrdersHref(NO_FILTER)`）。
// 待处理单的重试、继续处理与关闭（CORE-TASK-178；CORE-TASK-108 的 POST platform-orders/{platform_order_row_id}/retry、
// resume、close，都没有正文；第 4.2、4.3 节，契约 §5.10）：主按钮与下一步、三个按钮共用的提交键、回答的归类、得到回答后
// 的一句与 STATE_CONFLICT 的五种原因，同样是纯函数。

import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { currentAfter, firstPage, loaded, pageParams, type Pager } from "../lib/paging";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import {
  defaultIds,
  edit,
  open,
  receive,
  submit,
  type IdSource,
  type SubmissionConfig,
  type SubmissionState,
} from "../lib/submission";
import { stockSkuHref } from "./catalog";
import { isAdminId, platformChannels, skuCodeOf, type PlatformChannel, type SkusResult } from "./listings";
import { currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import { POOLS_PATH, baseFailure, readPools, type ReadFailure } from "./stock";

export const PLATFORM_ORDERS_PATH = "/api/v1/admin/platform-orders";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || isText(value);
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function raw(value: string): Text {
  return { zh: value, en: value };
}

// ======================================================================================
// 阶段与标记（取值以 app/domain/platform_events.py 与 app/services/platform_events.py 为准）
// ======================================================================================

export const STAGES = ["unpaid", "held", "committed", "cancelled"] as const;
export type Stage = (typeof STAGES)[number];

function isStage(value: string): value is Stage {
  return (STAGES as readonly string[]).includes(value);
}

export type StageTone = "info" | "warning" | "success" | "neutral";

const STAGE_LABELS: Readonly<Record<Stage, { readonly text: Text; readonly tone: StageTone }>> = {
  unpaid: { text: { zh: "未付款", en: "Unpaid" }, tone: "info" },
  held: { text: { zh: "待处理", en: "Held" }, tone: "warning" },
  committed: { text: { zh: "已确认", en: "Confirmed" }, tone: "success" },
  cancelled: { text: { zh: "已取消", en: "Cancelled" }, tone: "neutral" },
};

/** 阶段的名字与颜色；认不得的原样显示、灰色。 */
export function stageLabel(stage: string): { readonly text: Text; readonly tone: StageTone } {
  return isStage(stage) ? STAGE_LABELS[stage] : { text: raw(stage), tone: "neutral" };
}

/** 11 种标记（`attention` 的值），按视觉稿 PlatformOrderStates 的顺序。 */
export const ATTENTION_FLAGS = [
  "core_rejected",
  "unmapped",
  "unknown_line",
  "cancel_exceeds_remaining",
  "stage_conflict",
  "refund_id_missing",
  "cancel_lines_missing",
  "missing_platform_id",
  "line_not_committed",
  "invalid_request",
  "defect",
] as const;
export type AttentionFlag = (typeof ATTENTION_FLAGS)[number];

export function isAttentionFlag(value: string): value is AttentionFlag {
  return (ATTENTION_FLAGS as readonly string[]).includes(value);
}

const CORE_REJECTED = "core_rejected";
const DEFECT = "defect";
const INSUFFICIENT_STOCK = "INSUFFICIENT_STOCK";

export const NOT_ENOUGH_STOCK: Text = { zh: "库存不够", en: "Not enough stock" };
export const NOT_DEDUCTED: Text = { zh: "没扣成库存", en: "Stock not deducted" };
export const LEDGER_NOT_ACCEPTED: Text = { zh: "库存账没有接受", en: "Not accepted by the stock ledger" };
/** 筛选里 core_rejected 那一项。 */
export const LEDGER_REJECTED: Text = { zh: "库存账拒绝", en: "Rejected by the stock ledger" };

/** 列表、详情、经过与筛选用同一个名字；core_rejected 另按阶段与标记码分（`flagName`、`flagFilterName`）。 */
const FLAG_NAMES: Readonly<Record<AttentionFlag, Text>> = {
  core_rejected: NOT_DEDUCTED,
  unmapped: { zh: "没挂上 SKU", en: "Not linked to a SKU" },
  unknown_line: { zh: "行对不上", en: "Unknown line" },
  cancel_exceeds_remaining: { zh: "取消超过剩余件数", en: "Cancelled more than remaining" },
  stage_conflict: { zh: "和阶段对不上", en: "Does not fit the stage" },
  refund_id_missing: { zh: "没有退款 ID", en: "No refund ID" },
  cancel_lines_missing: { zh: "没写取消哪几行", en: "No cancelled lines given" },
  missing_platform_id: { zh: "没有单据 ID", en: "No document ID" },
  line_not_committed: { zh: "这一行没扣过库存", en: "Line took no stock" },
  invalid_request: { zh: "内容不合格", en: "Invalid content" },
  defect: { zh: "系统缺陷", en: "System defect" },
};

/**
 * 标记的名字。core_rejected 按订单阶段分：已确认的库存早已扣过，写库存账没有接受；别的阶段（待处理，或待处理之后关闭、
 * 取消的）标记码是 INSUFFICIENT_STOCK 的写库存不够，其余写没扣成库存。认不得的原样显示。
 */
export function flagName(attention: string, attentionCode: string | null, stage: string): Text {
  if (attention === CORE_REJECTED) {
    if (stage === "committed") return LEDGER_NOT_ACCEPTED;
    return attentionCode === INSUFFICIENT_STOCK ? NOT_ENOUGH_STOCK : NOT_DEDUCTED;
  }
  return isAttentionFlag(attention) ? FLAG_NAMES[attention] : raw(attention);
}

/** 名字后面附的原码：标记本身，有标记码的再加标记码。 */
export function flagCodes(attention: string, attentionCode: string | null): string[] {
  return attentionCode === null ? [attention] : [attention, attentionCode];
}

export interface FlagView {
  /** 认不得的标记为 null：只写原码。 */
  readonly name: Text | null;
  readonly codes: readonly string[];
}

/** 列表、详情与经过显示的标记：名字加原码。 */
export function flagView(attention: string, attentionCode: string | null, stage: string): FlagView {
  return {
    name: isAttentionFlag(attention) ? flagName(attention, attentionCode, stage) : null,
    codes: flagCodes(attention, attentionCode),
  };
}

/** 筛选下拉里一种标记的名字：core_rejected 写库存账拒绝，别的同 `flagName`。 */
export function flagFilterName(flag: AttentionFlag): Text {
  return flag === CORE_REJECTED ? LEDGER_REJECTED : FLAG_NAMES[flag];
}

// ======================================================================================
// 筛选、标签与查询串
// ======================================================================================

export const ANY_ATTENTION = "any";
export type AttentionFilter = typeof ANY_ATTENTION | AttentionFlag;

export interface OrderFilter {
  readonly channelId: string | null;
  readonly stage: Stage | null;
  readonly attention: AttentionFilter | null;
}

export const NO_FILTER: OrderFilter = { channelId: null, stage: null, attention: null };

function readAttention(value: string | null): AttentionFilter | null {
  if (value === null) return null;
  if (value === ANY_ATTENTION) return ANY_ATTENTION;
  return isAttentionFlag(value) ? value : null;
}

/**
 * 地址栏的查询串 → 筛选：只认 `channel_id`、`stage`、`attention`。格式不对的、`attention` 不是 any 也不是 11 种标记之一的
 * 当作没有；别的参数不理。
 */
export function readQuery(search: string): OrderFilter {
  const params = new URLSearchParams(search);
  const channelId = params.get("channel_id");
  const stage = params.get("stage");
  return {
    channelId: channelId !== null && isAdminId(channelId) ? channelId : null,
    stage: stage !== null && isStage(stage) ? stage : null,
    attention: readAttention(params.get("attention")),
  };
}

function filterParams(filter: OrderFilter): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.channelId !== null) params.set("channel_id", filter.channelId);
  if (filter.stage !== null) params.set("stage", filter.stage);
  if (filter.attention !== null) params.set("attention", filter.attention);
  return params;
}

/** 筛选 → 站内地址。查询串只放入口 ID、阶段与标记值；平台订单号不进来。 */
export function platformOrdersHref(filter: OrderFilter): string {
  const base = pathFor("platformOrders");
  const query = filterParams(filter).toString();
  return query === "" ? base : `${base}?${query}`;
}

/** 一张平台订单的页：路径里是 `platform_order_row_id`。 */
export function platformOrderHref(platformOrderRowId: string): string {
  return pathFor("platformOrder", { platform_order_row_id: platformOrderRowId });
}

export function hasFilter(filter: OrderFilter): boolean {
  return filter.channelId !== null || filter.stage !== null || filter.attention !== null;
}

export type OrderTab = "all" | "held" | "flagged";

export const TABS: readonly { readonly tab: OrderTab; readonly label: Text }[] = [
  { tab: "all", label: { zh: "全部", en: "All" } },
  { tab: "held", label: { zh: "待处理", en: "Held" } },
  { tab: "flagged", label: { zh: "有标记", en: "Flagged" } },
];

/** 哪个标签为当前：只选了阶段 held 是待处理，只选了标记 any 是有标记，其余组合（平台不算）都是全部。 */
export function currentTab(filter: OrderFilter): OrderTab {
  if (filter.stage === "held" && filter.attention === null) return "held";
  if (filter.attention === ANY_ATTENTION && filter.stage === null) return "flagged";
  return "all";
}

/** 点一个标签：保留平台，换掉阶段与标记。 */
export function tabFilter(filter: OrderFilter, tab: OrderTab): OrderFilter {
  const channelId = filter.channelId;
  switch (tab) {
    case "all":
      return { channelId, stage: null, attention: null };
    case "held":
      return { channelId, stage: "held", attention: null };
    case "flagged":
      return { channelId, stage: null, attention: ANY_ATTENTION };
  }
}

/** 阶段下拉的值 → 筛选；认不得的当作全部阶段。 */
export function stageOption(value: string): Stage | null {
  return isStage(value) ? value : null;
}

/** 标记下拉的值 → 筛选；认不得的当作不限。 */
export function attentionOption(value: string): AttentionFilter | null {
  return readAttention(value === "" ? null : value);
}

export function emptyListText(filter: OrderFilter): Text {
  switch (currentTab(filter)) {
    case "held":
      return { zh: "没有待处理的平台订单。", en: "No held platform orders." };
    case "flagged":
      return { zh: "没有带标记的平台订单。", en: "No flagged platform orders." };
    case "all":
      break;
  }
  if (hasFilter(filter)) return { zh: "没有符合条件的平台订单。", en: "No platform orders match these filters." };
  return {
    zh: "还没有平台订单。人工模式的平台，从人工登记开始。",
    en: "No platform orders yet. For platforms in manual mode, start with manual entry.",
  };
}

// ======================================================================================
// 接口路径与回答的解析
// ======================================================================================

export function platformOrdersPath(filter: OrderFilter, after: string | null): string {
  return `${PLATFORM_ORDERS_PATH}?${pageParams(after, filterParams(filter)).toString()}`;
}

export function platformOrderPath(platformOrderRowId: string): string {
  return `${PLATFORM_ORDERS_PATH}/${encodeURIComponent(platformOrderRowId)}`;
}

/** 列表的一项（app/services/platform_order_ops.py 的 order_summary）。 */
export interface OrderSummary {
  readonly platformOrderRowId: string;
  readonly channelId: string;
  /** 平台订单号：只在页面上显示。 */
  readonly platformOrderId: string;
  readonly orderRef: string;
  readonly stage: string;
  readonly attention: string | null;
  readonly attentionCode: string | null;
  readonly readyAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 订单的一行（order_representation 的 lines）。 */
export interface OrderLine {
  readonly platformLineId: string;
  readonly platformItemId: string;
  readonly platformModelId: string;
  /** 没挂上 SKU 为 null。 */
  readonly skuId: string | null;
  readonly quantity: number;
  readonly cancelledQty: number;
  readonly quotaTaken: number;
  readonly quotaReturned: number;
  readonly knownDiscrepancy: boolean;
}

/** 一个事件（order_representation 的 events）；`payload` 是收件箱里存的 JSON，不先校验。 */
export interface OrderEvent {
  readonly eventRowId: string;
  readonly action: string;
  readonly source: string;
  readonly payload: unknown;
  readonly receivedAt: string;
  readonly appliedAt: string | null;
  /** 还没处理为 null。 */
  readonly result: string | null;
  readonly resultCode: string | null;
  /** 改正的是哪一条（契约 §5.10，CORE-TASK-161）；不是改正事件为 null。 */
  readonly correctsEventRowId: string | null;
}

export interface OrderDetail extends OrderSummary {
  readonly lines: readonly OrderLine[];
  /** 照接口给的顺序（received_at、event_row_id 升序）。 */
  readonly events: readonly OrderEvent[];
}

export function readOrderSummary(value: unknown): OrderSummary | null {
  if (!isRecord(value)) return null;
  const { platform_order_row_id, channel_id, platform_order_id, order_ref, stage } = value;
  const { attention, attention_code, ready_at, created_at, updated_at } = value;
  if (!isText(platform_order_row_id) || !isText(channel_id) || !isText(platform_order_id)) return null;
  if (!isText(order_ref) || !isText(stage)) return null;
  if (!isTextOrNull(attention) || !isTextOrNull(attention_code) || !isTextOrNull(ready_at)) return null;
  if (!isText(created_at) || !isText(updated_at)) return null;
  return {
    platformOrderRowId: platform_order_row_id,
    channelId: channel_id,
    platformOrderId: platform_order_id,
    orderRef: order_ref,
    stage,
    attention,
    attentionCode: attention_code,
    readyAt: ready_at,
    createdAt: created_at,
    updatedAt: updated_at,
  };
}

export function readOrderLine(value: unknown): OrderLine | null {
  if (!isRecord(value)) return null;
  const { platform_line_id, platform_item_id, platform_model_id, sku_id } = value;
  const { quantity, cancelled_qty, quota_taken, quota_returned, known_discrepancy } = value;
  if (!isText(platform_line_id) || !isText(platform_item_id) || !isText(platform_model_id)) return null;
  if (!isTextOrNull(sku_id)) return null;
  if (!isInt(quantity) || !isInt(cancelled_qty) || !isInt(quota_taken) || !isInt(quota_returned)) return null;
  if (typeof known_discrepancy !== "boolean") return null;
  return {
    platformLineId: platform_line_id,
    platformItemId: platform_item_id,
    platformModelId: platform_model_id,
    skuId: sku_id,
    quantity,
    cancelledQty: cancelled_qty,
    quotaTaken: quota_taken,
    quotaReturned: quota_returned,
    knownDiscrepancy: known_discrepancy,
  };
}

export function readOrderEvent(value: unknown): OrderEvent | null {
  if (!isRecord(value)) return null;
  const { event_row_id, action, source, received_at, applied_at, result, result_code, corrects_event_row_id } = value;
  if (!isText(event_row_id) || !isText(action) || !isText(source) || !isText(received_at)) return null;
  if (!isTextOrNull(applied_at) || !isTextOrNull(result) || !isTextOrNull(result_code)) return null;
  if (!isTextOrNull(corrects_event_row_id)) return null;
  if (!("payload" in value)) return null;
  return {
    eventRowId: event_row_id,
    action,
    source,
    payload: value.payload,
    receivedAt: received_at,
    appliedAt: applied_at,
    result,
    resultCode: result_code,
    correctsEventRowId: corrects_event_row_id,
  };
}

/** 详情的 `data`；形状不对（含任何一行、一个事件不对）为 null。 */
export function readOrderDetail(data: unknown): OrderDetail | null {
  const summary = readOrderSummary(data);
  if (summary === null || !isRecord(data) || !Array.isArray(data.lines) || !Array.isArray(data.events)) return null;
  const lines: OrderLine[] = [];
  for (const item of data.lines) {
    const line = readOrderLine(item);
    if (line === null) return null;
    lines.push(line);
  }
  const events: OrderEvent[] = [];
  for (const item of data.events) {
    const event = readOrderEvent(item);
    if (event === null) return null;
    events.push(event);
  }
  return { ...summary, lines, events };
}

export interface OrderPage {
  readonly orders: readonly OrderSummary[];
  readonly nextCursor: string | null;
}

/** 列表一页的 `data`（`{"items", "next_cursor"}`）；形状不对为 null。 */
export function readOrderPage(data: unknown): OrderPage | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const next = data.next_cursor;
  if (!isTextOrNull(next)) return null;
  const orders: OrderSummary[] = [];
  for (const item of data.items) {
    const order = readOrderSummary(item);
    if (order === null) return null;
    orders.push(order);
  }
  return { orders, nextCursor: next };
}

// --- 读失败 ---

function trimEnd(text: string): string {
  return text.replace(/[.。]+$/, "");
}

export function ordersNotLoadedText(base: Text): Text {
  return { zh: `${base.zh}，没有读到平台订单`, en: `${trimEnd(base.en)}. Platform orders were not loaded.` };
}

export function orderNotLoadedText(base: Text): Text {
  return { zh: `${base.zh}，没有读到这张平台订单`, en: `${trimEnd(base.en)}. This platform order was not loaded.` };
}

export const ORDER_NOT_FOUND: Text = { zh: "这张平台订单不存在", en: "This platform order does not exist" };

function failedWith(answer: Answer, text: (base: Text) => Text): ReadFailure {
  // 读请求得到 401：弹出重新登录；页面照样写读失败，登录后点重试。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: text(baseFailure(answer)), requestId: answer.requestId };
}

// ======================================================================================
// 列表
// ======================================================================================

export type OrdersResult =
  | {
      readonly kind: "ok";
      readonly orders: readonly OrderSummary[];
      readonly nextCursor: string | null;
      readonly channels: readonly PlatformChannel[];
    }
  | ReadFailure;

/** 先读入口（GET pools 读失败当作整个列表读失败），再读列表的一页。 */
export async function fetchOrdersPage(
  filter: OrderFilter,
  after: string | null,
  options: CallOptions = {},
): Promise<OrdersResult> {
  const poolsAnswer = await request(POOLS_PATH, options);
  const pools = poolsAnswer.kind === "success" ? readPools(poolsAnswer.data) : null;
  if (pools === null) return failedWith(poolsAnswer, ordersNotLoadedText);
  const answer = await request(platformOrdersPath(filter, after), options);
  const page = answer.kind === "success" ? readOrderPage(answer.data) : null;
  if (page === null) return failedWith(answer, ordersNotLoadedText);
  return { kind: "ok", orders: page.orders, nextCursor: page.nextCursor, channels: platformChannels(pools) };
}

export type OrdersView = { readonly kind: "loading" } | OrdersResult;

export interface OrdersState {
  /** 第几次读：只收最近一次的回答。 */
  readonly seq: number;
  readonly pager: Pager;
  readonly view: OrdersView;
}

export const INITIAL_ORDERS: OrdersState = { seq: 1, pager: firstPage(), view: { kind: "loading" } };

/** 翻页或重试：换成 `pager` 的当前页；读取中不留旧内容。 */
export function startOrdersLoad(pager: Pager, seq: number): OrdersState {
  return { seq, pager, view: { kind: "loading" } };
}

/** 第 `seq` 次读的回答；迟到的（已经换了页或又读过）丢掉。 */
export function ordersArrived(state: OrdersState, seq: number, result: OrdersResult): OrdersState {
  if (seq !== state.seq) return state;
  if (result.kind !== "ok") return { ...state, view: result };
  const page = { items: result.orders, next_cursor: result.nextCursor };
  return { ...state, pager: loaded(state.pager, currentAfter(state.pager), page), view: result };
}

// ======================================================================================
// 详情
// ======================================================================================

export type OrderResult =
  | { readonly kind: "ok"; readonly order: OrderDetail; readonly channels: readonly PlatformChannel[] }
  | { readonly kind: "notFound" }
  | ReadFailure;

/** 读入口与这张订单；行 ID 不合 ID 形状的不发请求，当作没有这张订单。 */
export async function fetchOrder(platformOrderRowId: string, options: CallOptions = {}): Promise<OrderResult> {
  if (!isAdminId(platformOrderRowId)) return { kind: "notFound" };
  const poolsAnswer = await request(POOLS_PATH, options);
  const pools = poolsAnswer.kind === "success" ? readPools(poolsAnswer.data) : null;
  if (pools === null) return failedWith(poolsAnswer, orderNotLoadedText);
  const answer = await request(platformOrderPath(platformOrderRowId), options);
  if (answer.kind === "business" && answer.status === 404) return { kind: "notFound" };
  const order = answer.kind === "success" ? readOrderDetail(answer.data) : null;
  if (order === null) return failedWith(answer, orderNotLoadedText);
  return { kind: "ok", order, channels: platformChannels(pools) };
}

/** 各行挂着的 SKU，去重、按出现的先后；没挂上的不算。 */
export function lineSkuIds(lines: readonly OrderLine[]): string[] {
  const ids: string[] = [];
  for (const line of lines) {
    if (line.skuId !== null && !ids.includes(line.skuId)) ids.push(line.skuId);
  }
  return ids;
}

export type CodesView = { readonly kind: "loading" } | SkusResult;
export type OrderView = { readonly kind: "loading" } | OrderResult;

export interface OrderState {
  readonly seq: number;
  readonly view: OrderView;
  /** 第几次读编码：只重读编码时加一。 */
  readonly codesSeq: number;
  readonly codes: CodesView;
}

export const INITIAL_ORDER: OrderState = { seq: 1, view: { kind: "loading" }, codesSeq: 1, codes: { kind: "loading" } };

/** 重试：读取中不留旧内容。 */
export function startOrderLoad(seq: number, codesSeq: number): OrderState {
  return { seq, view: { kind: "loading" }, codesSeq, codes: { kind: "loading" } };
}

export function orderArrived(state: OrderState, seq: number, result: OrderResult): OrderState {
  return seq === state.seq ? { ...state, view: result } : state;
}

export function startCodesLoad(state: OrderState, codesSeq: number): OrderState {
  return { ...state, codesSeq, codes: { kind: "loading" } };
}

/** 编码的回答：订单又重读过、或编码又重读过的丢掉。 */
export function codesArrived(state: OrderState, seq: number, codesSeq: number, result: SkusResult): OrderState {
  if (seq !== state.seq || codesSeq !== state.codesSeq) return state;
  return { ...state, codes: result };
}

export const NOT_LINKED: Text = { zh: "没挂上 SKU", en: "Not linked to a SKU" };

export type LineSkuCell =
  | { readonly kind: "notLinked" }
  /** 编码没读到（读取中、读失败或不在结果里）：先写 ID。 */
  | { readonly kind: "id"; readonly skuId: string; readonly href: string }
  | { readonly kind: "code"; readonly skuId: string; readonly code: string; readonly name: string | null; readonly href: string };

/** 买了什么的 SKU 一栏：编码链到这个 SKU 的库存页。 */
export function lineSkuCell(line: OrderLine, codes: CodesView): LineSkuCell {
  const skuId = line.skuId;
  if (skuId === null) return { kind: "notLinked" };
  const href = stockSkuHref(skuId);
  if (codes.kind !== "ok") return { kind: "id", skuId, href };
  const code = skuCodeOf(codes, skuId);
  if (code === null) return { kind: "id", skuId, href };
  return { kind: "code", skuId, code, name: codes.skus.get(skuId)?.name ?? null, href };
}

const NO_MODEL = "-";

/** 平台商品 ID 下面的规格：减号写无规格。 */
export function modelText(modelId: string): Text {
  if (modelId === NO_MODEL) return { zh: "无规格", en: "No variation" };
  return { zh: `规格 ${modelId}`, en: `Variation ${modelId}` };
}

export const KNOWN_DISCREPANCY: Text = { zh: "已知差异", en: "Known discrepancy" };

// --- 详情上面的提示 ---

const CHECK_HISTORY: Text = {
  zh: "请照卖家后台核对下面的经过。",
  en: "Check the history below against the seller center.",
};
const SEND_TO_DEVELOPER: Text = { zh: "请把订单号发给开发。", en: "Send the order ID to the developer." };
const FLAG_KEPT: Text = { zh: "标记留作记录，清不掉。", en: "The flag stays on record and cannot be cleared." };
const NOTHING_DEDUCTED: Text = { zh: "还没扣库存", en: "Nothing deducted yet" };

export type OrderNotice =
  /** 待处理：还没扣库存与原因；页面改由这张单要处理一块写（`heldReason`）。 */
  | { readonly kind: "held"; readonly title: Text; readonly codes: readonly string[] }
  /** 不是待处理而有标记（含已取消的）：标记名称与核对经过，另加标记留作记录。 */
  | { readonly kind: "flagged"; readonly title: Text; readonly codes: readonly string[]; readonly lines: readonly Text[] };

/** 标题下面的提示；不是待处理也没有标记为 null。 */
export function orderNotice(order: OrderSummary): OrderNotice | null {
  const { attention, attentionCode, stage } = order;
  if (stage === "held") {
    if (attention === null) return { kind: "held", title: NOTHING_DEDUCTED, codes: [] };
    const name = flagName(attention, attentionCode, stage);
    return {
      kind: "held",
      title: { zh: `${name.zh}，${NOTHING_DEDUCTED.zh}`, en: `${trimEnd(name.en)}. ${NOTHING_DEDUCTED.en}` },
      codes: flagCodes(attention, attentionCode),
    };
  }
  if (attention === null) return null;
  return {
    kind: "flagged",
    title: flagName(attention, attentionCode, stage),
    codes: flagCodes(attention, attentionCode),
    lines: [attention === DEFECT ? SEND_TO_DEVELOPER : CHECK_HISTORY, FLAG_KEPT],
  };
}

// ======================================================================================
// 经过
// ======================================================================================

const ACTION_LABELS: Readonly<Record<string, Text>> = {
  created: { zh: "新订单", en: "New order" },
  ready_to_ship: { zh: "待发货", en: "Ready to ship" },
  cancelled: { zh: "取消", en: "Cancellation" },
  shipped: { zh: "交运", en: "Dispatch" },
  return_requested: { zh: "退货申请", en: "Return requested" },
  return_received: { zh: "退货验收", en: "Return received" },
};

export const RETRY_ACTION: Text = { zh: "重试", en: "Retry" };
export const RESUME_ACTION: Text = { zh: "继续处理", en: "Resume" };

/** 六种动作的名字；认不得的原样显示。 */
export function actionLabel(action: string): Text {
  const label = Object.hasOwn(ACTION_LABELS, action) ? ACTION_LABELS[action] : undefined;
  return label ?? raw(action);
}

const SOURCE_LABELS: Readonly<Record<string, Text>> = {
  webhook: { zh: "平台通知", en: "Platform notice" },
  pull: { zh: "补拉", en: "Sync" },
  manual: { zh: "人工登记", en: "Manual entry" },
};

/** 三种来源；认不得的原样显示。 */
export function sourceLabel(source: string): Text {
  const label = Object.hasOwn(SOURCE_LABELS, source) ? SOURCE_LABELS[source] : undefined;
  return label ?? raw(source);
}

export type ResultTone = "success" | "info" | "warning" | "error" | "neutral";

const RESULT_LABELS: Readonly<Record<string, { readonly text: Text; readonly tone: ResultTone }>> = {
  applied: { text: { zh: "已处理", en: "Applied" }, tone: "success" },
  ignored: { text: { zh: "不用处理", en: "No action needed" }, tone: "info" },
  held: { text: { zh: "待处理", en: "Held" }, tone: "warning" },
  attention: { text: { zh: "没生效", en: "Not applied" }, tone: "error" },
};

const PENDING_RESULT = { text: { zh: "等待处理", en: "Waiting to be processed" }, tone: "neutral" } as const;

/** 结果的名字与颜色：还没处理（null）写等待处理；认不得的原样显示。 */
export function resultLabel(result: string | null): { readonly text: Text; readonly tone: ResultTone } {
  if (result === null) return PENDING_RESULT;
  const label = Object.hasOwn(RESULT_LABELS, result) ? RESULT_LABELS[result] : undefined;
  return label ?? { text: raw(result), tone: "neutral" };
}

/**
 * 结果码：11 种标记之一的写标记名称，INSUFFICIENT_STOCK 写库存不够，别的只写原码（`name` 为 null）。
 * 事件不带标记码，不从结果码反推 core_rejected；core_rejected 本身按订单阶段写。
 */
export function resultCodeView(code: string, stage: string): { readonly name: Text | null; readonly code: string } {
  if (code === INSUFFICIENT_STOCK) return { name: NOT_ENOUGH_STOCK, code };
  if (isAttentionFlag(code)) return { name: flagName(code, null, stage), code };
  return { name: null, code };
}

export type EventContent =
  | { readonly kind: "none" }
  | { readonly kind: "text"; readonly text: Text }
  /** `label` 与 `rest` 之间是等宽的单据 ID。 */
  | { readonly kind: "document"; readonly label: Text; readonly id: string; readonly rest: Text };

const NONE: EventContent = { kind: "none" };

function units(n: number): Text {
  return { zh: `${String(n)} 件`, en: n === 1 ? "1 unit" : `${String(n)} units` };
}

function lineCount(n: number): Text {
  return { zh: `${String(n)} 行`, en: n === 1 ? "1 line" : `${String(n)} lines` };
}

function text(value: Text): EventContent {
  return { kind: "text", text: value };
}

/** payload 的 `lines`：非空数组、每项是对象；不是为 null。 */
function payloadLines(payload: unknown): Record<string, unknown>[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.lines) || payload.lines.length === 0) return null;
  const lines: Record<string, unknown>[] = [];
  for (const line of payload.lines) {
    if (!isRecord(line)) return null;
    lines.push(line);
  }
  return lines;
}

/** 各行某个键的和；有一行没有这个键或不是不小于 0 的整数为 null。 */
function sum(lines: readonly Record<string, unknown>[], key: string): number | null {
  let total = 0;
  for (const line of lines) {
    const value = line[key];
    if (!isInt(value) || value < 0) return null;
    total += value;
  }
  return total;
}

function documentId(payload: unknown, key: string): string | null | undefined {
  if (!isRecord(payload) || !(key in payload)) return null;
  const value = payload[key];
  return isText(value) ? value : undefined;
}

const NO_PLATFORM_ID: Text = { zh: "平台没有给 ID", en: "No ID from the platform" };
const PACKAGE: Text = { zh: "包裹 ", en: "Package " };
const REFUND: Text = { zh: "退款 ", en: "Refund " };
const RETURN: Text = { zh: "退货 ", en: "Return " };
export const STOCK_DEDUCTED: Text = { zh: "已扣库存", en: "Stock deducted" };
export const ALREADY_DONE: Text = { zh: "这一步之前已经做过", en: "This step was already done" };
export const RESUMED: Text = { zh: "平台商品已挂上，接着处理", en: "Listing linked. Carried on" };

/** 单据 ID 加后面的话；没有 ID 写平台没有给 ID。`rest` 的英文是接在逗号后面的小写。 */
function withDocument(label: Text, id: string | null, rest: Text): EventContent {
  if (id === null) return text({ zh: `${NO_PLATFORM_ID.zh}，${rest.zh}`, en: `${NO_PLATFORM_ID.en}, ${rest.en}` });
  return { kind: "document", label, id, rest: { zh: `，${rest.zh}`, en: `, ${rest.en}` } };
}

function capitalize(value: Text): Text {
  return { zh: value.zh, en: value.en.charAt(0).toUpperCase() + value.en.slice(1) };
}

function createdContent(payload: unknown): EventContent {
  const lines = payloadLines(payload);
  const total = lines === null ? null : sum(lines, "quantity");
  if (lines === null || total === null) return NONE;
  const count = lineCount(lines.length);
  const qty = units(total);
  return text({ zh: `${count.zh}，共 ${qty.zh}`, en: `${count.en}, ${qty.en}` });
}

function cancelledContent(payload: unknown): EventContent {
  if (!isRecord(payload)) return NONE;
  const refundId = documentId(payload, "refund_id");
  if (refundId === undefined) return NONE;
  let rest: Text;
  if (!("lines" in payload)) {
    rest = { zh: "整张单", en: "whole order" };
  } else {
    const lines = payloadLines(payload);
    if (lines === null) return NONE;
    const thisTime = sum(lines, "quantity");
    const total = sum(lines, "cancelled_total");
    if (thisTime !== null) {
      const qty = units(thisTime);
      rest = { zh: `这次取消 ${qty.zh}`, en: `${qty.en} cancelled this time` };
    } else if (total !== null) {
      const qty = units(total);
      rest = { zh: `累计已取消 ${qty.zh}`, en: `${qty.en} cancelled in total` };
    } else {
      return NONE;
    }
  }
  // 有退款 ID 就写，没有不写（取消不写平台没有给 ID）。
  if (refundId === null) return text(capitalize(rest));
  return { kind: "document", label: REFUND, id: refundId, rest: { zh: `，${rest.zh}`, en: `, ${rest.en}` } };
}

function shippedContent(payload: unknown): EventContent {
  const lines = payloadLines(payload);
  const total = lines === null ? null : sum(lines, "quantity");
  const packageId = documentId(payload, "package_id");
  if (total === null || packageId === undefined) return NONE;
  return withDocument(PACKAGE, packageId, units(total));
}

function returnContent(payload: unknown): EventContent {
  const lines = payloadLines(payload);
  const sellable = lines === null ? null : sum(lines, "sellable_quantity");
  const unsellable = lines === null ? null : sum(lines, "unsellable_quantity");
  const returnId = documentId(payload, "return_id");
  if (sellable === null || unsellable === null || returnId === undefined) return NONE;
  const a = units(sellable);
  const b = units(unsellable);
  return withDocument(RETURN, returnId, {
    zh: `能卖 ${a.zh}，不能卖 ${b.zh}`,
    en: `${a.en} sellable, ${b.en} unsellable`,
  });
}

function readyContent(result: string | null): EventContent {
  if (result === "applied") return text(STOCK_DEDUCTED);
  if (result === "ignored") return text(ALREADY_DONE);
  return NONE;
}

/** 经过的一条：动作（含后台的重试与继续处理）、来源、结果、结果码与内容。 */
export interface EventRow {
  readonly event: OrderEvent;
  readonly action: Text;
  readonly source: Text;
  readonly result: { readonly text: Text; readonly tone: ResultTone };
  readonly resultCode: { readonly name: Text | null; readonly code: string } | null;
  readonly content: EventContent;
}

const MANUAL = "manual";
const IGNORED = "ignored";

/**
 * 后台的操作也记成事件：manual 的待发货前面已有结果为 held 的待发货、自己又不是 ignored 时是重试；manual 的新订单前面已有
 * 新订单、自己又不是 ignored 时是继续处理。关闭与登记整单取消分不出来，都是取消。
 */
export function eventKind(events: readonly OrderEvent[], index: number): "retry" | "resume" | null {
  const event = events[index];
  if (event === undefined || event.source !== MANUAL || event.result === IGNORED) return null;
  const before = events.slice(0, index);
  if (event.action === "ready_to_ship" && before.some((e) => e.action === "ready_to_ship" && e.result === "held")) {
    return "retry";
  }
  if (event.action === "created" && before.some((e) => e.action === "created")) return "resume";
  return null;
}

/** 一条事件的内容：从 payload 写；退货申请与认不得的 payload 只写动作（`none`）。 */
export function eventContent(event: OrderEvent, kind: "retry" | "resume" | null = null): EventContent {
  if (kind === "resume") return text(RESUMED);
  switch (event.action) {
    case "created":
      return createdContent(event.payload);
    case "ready_to_ship":
      return readyContent(event.result);
    case "cancelled":
      return cancelledContent(event.payload);
    case "shipped":
      return shippedContent(event.payload);
    case "return_received":
      return returnContent(event.payload);
    default:
      return NONE;
  }
}

/** 经过照接口给的顺序（最早的在最上面）。`stage` 是订单现在的阶段，结果码 core_rejected 按它写。 */
export function eventRows(events: readonly OrderEvent[], stage: string): EventRow[] {
  return events.map((event, index) => {
    const kind = eventKind(events, index);
    const action = kind === "retry" ? RETRY_ACTION : kind === "resume" ? RESUME_ACTION : actionLabel(event.action);
    return {
      event,
      action,
      source: sourceLabel(event.source),
      result: resultLabel(event.result),
      resultCode: event.resultCode === null ? null : resultCodeView(event.resultCode, stage),
      content: eventContent(event, kind),
    };
  });
}

// ======================================================================================
// 待处理单的三个操作（POST platform-orders/{platform_order_row_id}/retry、resume、close）
// ======================================================================================

export const HELD_OPERATIONS = ["retry", "resume", "close"] as const;
export type HeldOperation = (typeof HELD_OPERATIONS)[number];

export function heldOperationPath(platformOrderRowId: string, operation: HeldOperation): string {
  return `${platformOrderPath(platformOrderRowId)}/${operation}`;
}

function withCsrf(options: CallOptions) {
  const token = currentSession()?.csrfToken;
  return { ...options, method: "POST" as const, ...(token === undefined ? {} : { csrfToken: token }) };
}

/** 三个操作都没有正文；能不能做由服务端判。 */
export async function postHeldOperation(
  platformOrderRowId: string,
  operation: HeldOperation,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(heldOperationPath(platformOrderRowId, operation), { ...withCsrf(options), idempotencyKey });
}

// --- 按钮、原因与下一步 ---

const UNMAPPED = "unmapped";

export const HELD_TITLE: Text = { zh: "这张单要处理", en: "This order needs action" };

export const OPERATION_LABELS: Readonly<Record<HeldOperation, Text>> = {
  retry: RETRY_ACTION,
  resume: RESUME_ACTION,
  close: { zh: "关闭", en: "Close order" },
};

/** 每个按钮下面一句。 */
export const OPERATION_HINTS: Readonly<Record<HeldOperation, Text>> = {
  retry: { zh: "补了货或加了可用之后，再扣一次库存。", en: "After you restock, try to deduct stock again." },
  resume: { zh: "把平台商品挂上 SKU 之后，接着处理。", en: "After you link the listing to a SKU, carry on." },
  close: { zh: "平台上已经取消的单，在这里也关掉。", en: "For orders already cancelled on the platform." },
};

export const OPERATION_BUSY: Text = { zh: "处理中…", en: "Working…" };

/** 主按钮：标记是 unmapped 的是继续处理，其余的是重试。三个都能点，能不能做由服务端判。 */
export function primaryOperation(attention: string | null): Exclude<HeldOperation, "close"> {
  return attention === UNMAPPED ? "resume" : "retry";
}

export const LISTINGS_LINK: Text = { zh: "去平台商品页", en: "Go to platform listings" };

export function listingsHref(): string {
  return pathFor("listings");
}

export interface HeldReason {
  /** 原因加还没扣库存。 */
  readonly title: Text;
  readonly codes: readonly string[];
  /** 下一步。 */
  readonly next: Text;
  /** 另给去平台商品页的链接（没挂上 SKU 的单）。 */
  readonly listingsLink: boolean;
}

const NEXT_UNMAPPED: Text = { zh: "先去挂上，再点“继续处理”。", en: "Link it first, then choose “Resume”." };
const NEXT_NOT_ENOUGH: Text = {
  zh: "平台上已经卖出，这里没扣成。先补货，或在平台上取消，再选一个。",
  en: "It is sold on the platform, but stock could not be deducted here. Restock or cancel it on the platform, then choose one.",
};
const NEXT_NOT_DEDUCTED: Text = {
  zh: "库存账没有接受这张单。照卖家后台核对之后重试；平台上已经取消的，关闭。",
  en: "The stock ledger did not accept this order. Check it against the seller center, then retry. If it is cancelled on the platform, close it.",
};
const NEXT_DEFECT: Text = {
  zh: "请把订单号发给开发。平台上已经取消的，可以关闭。",
  en: "Send the order ID to the developer. If it is cancelled on the platform, you can close it.",
};
const NEXT_OTHER: Text = {
  zh: "照卖家后台核对下面的经过，再选一个。",
  en: "Check the history below against the seller center, then choose one.",
};

const UNMAPPED_TITLE: Text = {
  zh: `有平台商品没挂上 SKU，${NOTHING_DEDUCTED.zh}`,
  en: `A listing is not linked to a SKU. ${NOTHING_DEDUCTED.en}`,
};

/** 每种标记的下一步。 */
export function heldNextStep(attention: string | null, attentionCode: string | null): Text {
  if (attention === UNMAPPED) return NEXT_UNMAPPED;
  if (attention === CORE_REJECTED) return attentionCode === INSUFFICIENT_STOCK ? NEXT_NOT_ENOUGH : NEXT_NOT_DEDUCTED;
  if (attention === DEFECT) return NEXT_DEFECT;
  return NEXT_OTHER;
}

/** 这张单要处理一块上面的提示：原因（同详情上面的提示，没挂上 SKU 的照视觉稿另写）、原码与下一步。 */
export function heldReason(order: OrderSummary): HeldReason {
  const { attention, attentionCode } = order;
  const notice = orderNotice({ ...order, stage: "held" });
  const title = attention === UNMAPPED ? UNMAPPED_TITLE : (notice?.title ?? NOTHING_DEDUCTED);
  return {
    title,
    codes: attention === null ? [] : flagCodes(attention, attentionCode),
    next: heldNextStep(attention, attentionCode),
    listingsLink: attention === UNMAPPED,
  };
}

export const CLOSE_DIALOG: { readonly title: Text; readonly body: Text; readonly keep: Text; readonly go: Text } = {
  title: { zh: "关闭这张待处理单？", en: "Close this held order?" },
  body: {
    zh: "先在卖家后台确认这张单已经取消。关闭后订单变成已取消，不能恢复，占用的配额不加回。",
    en: "First check in the seller center that this order is cancelled. Closing marks it as cancelled and cannot be undone. Its quota is not returned.",
  },
  keep: { zh: "先不关", en: "Not now" },
  go: { zh: "关闭这张单", en: "Close order" },
};

export const HELD_UNKNOWN_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "不知道这次处理有没有生效", en: "We do not know if this went through" },
  detail: {
    zh: "用同一提交重试是安全的：已经生效就显示当时的结果，没有生效就执行一次。",
    en: "Retrying the same submission is safe. If it went through, you see that result. If not, it runs once.",
  },
};

export const RELOAD_ORDER: Text = { zh: "重新读取订单", en: "Reload order" };

// --- 三个按钮共用的提交键 ---

/** 结果未知时只许同键重试，没有放弃（第 4.3 节）。 */
export const HELD_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: true };

export interface HeldSubmission {
  readonly submission: SubmissionState;
  /** 现在这个键发出时的操作；还没发过为 null。 */
  readonly operation: HeldOperation | null;
}

export function openHeld(ids: IdSource = defaultIds): HeldSubmission {
  return { submission: open(HELD_SUBMISSION, ids), operation: null };
}

function heldInFlight(state: HeldSubmission): boolean {
  const phase = state.submission.phase;
  return phase === "submitting" || phase === "waiting";
}

export interface HeldControls {
  /** 三个按钮都不能点：一个在路上或结果未知。 */
  readonly locked: boolean;
  /** 在路上的操作：它的按钮写处理中。 */
  readonly busy: HeldOperation | null;
  /** 结果未知的操作：只许用同一提交重试它，或重新读取订单。 */
  readonly unknown: HeldOperation | null;
}

export function heldControls(state: HeldSubmission): HeldControls {
  const inFlight = heldInFlight(state);
  const unknown = state.submission.phase === "unknown" ? state.operation : null;
  return { locked: inFlight || unknown !== null, busy: inFlight ? state.operation : null, unknown };
}

/** 现在能不能发这个操作：在路上都不能；结果未知只许同一个操作（同键重试）。 */
export function canStartHeld(state: HeldSubmission, operation: HeldOperation): boolean {
  if (heldInFlight(state)) return false;
  if (state.submission.phase === "unknown") return state.operation === operation;
  return true;
}

/**
 * 点了一个操作（或结果未知后用同一提交重试）：返回发出时的状态，请求用 `submission.key`；不能发为 null。
 * 键发出过（确定没有生效、会话类拒绝之后）：点同一个用原键，换一个先换新键（`edit`）再发，同一个键不会用在两个操作上。
 */
export function startHeld(state: HeldSubmission, operation: HeldOperation, ids: IdSource = defaultIds): HeldSubmission | null {
  if (!canStartHeld(state, operation)) return null;
  const { submission } = state;
  const keyed = submission.keySent && state.operation !== operation ? edit(submission, ids) : submission;
  return { submission: submit(keyed), operation };
}

/** REQUEST_IN_PROGRESS 之后等够了：同键同操作再发。 */
export function resendHeld(state: HeldSubmission): HeldSubmission {
  return { ...state, submission: submit(state.submission) };
}

export function heldAnswered(state: HeldSubmission, answer: Answer, ids: IdSource = defaultIds): HeldSubmission {
  return { ...state, submission: receive(state.submission, answer, ids) };
}

/**
 * 重新读到订单之后：阶段不是 held 就换一个新的提交（这一块收起）；还是 held 时留着原来那次提交，结果未知的照样只能同键重试。
 * 有请求在路上时不动。
 */
export function heldAfterReread(state: HeldSubmission, order: OrderSummary, ids: IdSource = defaultIds): HeldSubmission {
  if (heldInFlight(state) || order.stage === "held") return state;
  return openHeld(ids);
}

// --- 得到回答之后 ---

export interface HeldLink {
  readonly text: Text;
  readonly href: string;
}

export const RECEIVING_LINK: HeldLink = { text: { zh: "去收货", en: "Go to receiving" }, href: pathFor("receiptNew") };
export const COUNT_LINK: HeldLink = { text: { zh: "去盘点", en: "Go to stock count" }, href: pathFor("countNew") };

export const HELD_REPLAYED: Text = {
  zh: "这次提交之前已成功，显示的是当时的结果",
  en: "This submission had already succeeded. Showing that result.",
};

export interface HeldDoneNotice {
  readonly tone: "success" | "warning" | "info";
  readonly title: Text;
  readonly detail: Text | null;
  readonly links: readonly HeldLink[];
  /** 带重放标记的另写这次提交之前已成功。 */
  readonly replayed: boolean;
}

const STAYS_HELD: Text = { zh: "订单仍在待处理", en: "The order stays held" };

function lowerFirst(en: string): string {
  // 开头是缩写（SKU 之类）的不改。
  return /^[A-Z][a-z ]/.test(en) ? en.charAt(0).toLowerCase() + en.slice(1) : en;
}

function stageNow(stage: string): Text {
  const label = stageLabel(stage).text;
  return { zh: `订单现在是${label.zh}`, en: `The order is now ${lowerFirst(label.en)}` };
}

function done(
  tone: HeldDoneNotice["tone"],
  title: Text,
  replayed: boolean,
  detail: Text | null = null,
  links: readonly HeldLink[] = [],
): HeldDoneNotice {
  return { tone, title, detail, links, replayed };
}

/** 重试或继续处理之后还是 held：仍在待处理与新的原因；库存不够的给去收货、去盘点。 */
function stillHeld(operation: HeldOperation, after: OrderSummary, replayed: boolean): HeldDoneNotice {
  const { attention, attentionCode } = after;
  if (attention === CORE_REJECTED && attentionCode === INSUFFICIENT_STOCK) {
    const title: Text =
      operation === "retry"
        ? { zh: `还是库存不够，${STAYS_HELD.zh}`, en: `Still not enough stock. ${STAYS_HELD.en}` }
        : { zh: `${NOT_ENOUGH_STOCK.zh}，${STAYS_HELD.zh}`, en: `${NOT_ENOUGH_STOCK.en}. ${STAYS_HELD.en}` };
    const detail: Text = { zh: "先收货或盘点，再重试。", en: "Record a receipt or count stock, then retry." };
    return done("warning", title, replayed, detail, [RECEIVING_LINK, COUNT_LINK]);
  }
  if (attention === null) return done("warning", STAYS_HELD, replayed);
  const name = flagName(attention, attentionCode, after.stage);
  return done("warning", { zh: `${name.zh}，${STAYS_HELD.zh}`, en: `${trimEnd(name.en)}. ${STAYS_HELD.en}` }, replayed);
}

/** 按操作、`result` 与换上来的阶段写一句。 */
export function heldDoneNotice(operation: HeldOperation, result: string | null, replayed: boolean, after: OrderSummary): HeldDoneNotice {
  const stage = after.stage;
  if (operation !== "close" && stage === "held") return stillHeld(operation, after, replayed);
  if (result === "attention") {
    const now = stageNow(stage);
    return done("warning", { zh: `这次处理没有生效，${now.zh}`, en: `This did not go through. ${now.en}` }, replayed, CHECK_HISTORY);
  }
  if (operation === "retry" && stage === "committed") {
    return done("success", { zh: "库存已扣，订单已确认", en: "Stock deducted. Order confirmed" }, replayed);
  }
  if (operation === "resume" && stage === "unpaid") {
    return done("success", { zh: "已接着处理，订单回到未付款", en: "Resumed. The order is back to unpaid" }, replayed);
  }
  if (operation === "resume" && stage === "committed") {
    return done("success", { zh: "已接着处理，库存已扣，订单已确认", en: "Resumed. Stock deducted and order confirmed" }, replayed);
  }
  if (operation === "close" && stage === "cancelled") {
    return done("success", { zh: "已关闭，订单变成已取消", en: "Closed. The order is now cancelled" }, replayed, {
      zh: "占用的配额没有加回。要在平台上多卖，点开 SKU 改配额。",
      en: "Its quota was not returned. To sell more on the platform, open the SKU and change the quota.",
    });
  }
  const now = stageNow(stage);
  return done("info", { zh: `已处理，${now.zh}`, en: `Done. ${now.en}` }, replayed);
}

export interface HeldRejection {
  readonly title: Text;
  readonly detail: Text | null;
  readonly requestId: string | null;
}

export type HeldOutcome =
  | { readonly kind: "none" }
  /** 成功而回答里没有订单：重读之后再写那一句。 */
  | { readonly kind: "awaiting"; readonly operation: HeldOperation; readonly result: string | null; readonly replayed: boolean }
  | { readonly kind: "done"; readonly notice: HeldDoneNotice }
  | { readonly kind: "rejected"; readonly rejection: HeldRejection };

export const NO_HELD_OUTCOME: HeldOutcome = { kind: "none" };

/** 重读到订单：等着的那一句按读到的阶段写出来；别的不动。 */
export function settleHeldOutcome(outcome: HeldOutcome, order: OrderSummary): HeldOutcome {
  if (outcome.kind !== "awaiting") return outcome;
  return { kind: "done", notice: heldDoneNotice(outcome.operation, outcome.result, outcome.replayed, order) };
}

const NOT_DONE: Readonly<Record<HeldOperation, Text>> = {
  retry: { zh: "没有重试", en: "Not retried" },
  resume: { zh: "没有继续处理", en: "Not resumed" },
  close: { zh: "没有关闭", en: "Not closed" },
};

const NOTHING_DONE: Text = { zh: "没有处理", en: "Nothing done" };

/** 确定没有生效：没有重试、没有继续处理或没有关闭，加原因。 */
export function notDoneText(operation: HeldOperation, base: Text): Text {
  const lead = NOT_DONE[operation];
  return { zh: `${lead.zh}：${base.zh}`, en: `${lead.en}: ${lowerFirst(base.en)}` };
}

export const HELD_CONFLICT_REASONS = ["not_retryable", "not_unmapped", "still_unmapped", "not_held", "events_pending"] as const;
export type HeldConflictReason = (typeof HELD_CONFLICT_REASONS)[number];

function isHeldConflictReason(value: unknown): value is HeldConflictReason {
  return typeof value === "string" && (HELD_CONFLICT_REASONS as readonly string[]).includes(value);
}

/** STATE_CONFLICT 的五种原因。 */
export function heldConflictText(reason: HeldConflictReason): { readonly title: Text; readonly detail: Text | null } {
  switch (reason) {
    case "not_retryable":
      return {
        title: { zh: "没有重试：先挂上平台商品，再点“继续处理”", en: "Not retried: link the listing first, then choose “Resume”" },
        detail: null,
      };
    case "not_unmapped":
      return {
        title: {
          zh: "没有继续处理：这张单不是因为没挂上 SKU，请点“重试”",
          en: "Not resumed: the listing is already linked. Choose “Retry”",
        },
        detail: null,
      };
    case "still_unmapped":
      return {
        title: { zh: "没有继续处理：还有平台商品没挂上 SKU", en: "Not resumed: a listing is still not linked to a SKU" },
        detail: null,
      };
    case "not_held":
      return {
        title: { zh: `${NOTHING_DONE.zh}：这张单已经不是待处理`, en: `${NOTHING_DONE.en}: this order is no longer held` },
        detail: { zh: "已换成最新的内容。", en: "The page now shows the latest version." },
      };
    case "events_pending":
      return {
        title: {
          zh: `${NOTHING_DONE.zh}：这张单还有没处理完的事件`,
          en: `${NOTHING_DONE.en}: this order has events still being processed`,
        },
        detail: { zh: "过几分钟再试。", en: "Try again in a few minutes." },
      };
  }
}

export interface HeldStep {
  readonly outcome: HeldOutcome;
  /** 回答里的订单：换掉整页。 */
  readonly order: OrderDetail | null;
  /** 要重读这张订单（成功而回答里没有订单、not_held）。 */
  readonly reread: boolean;
  /** 404：换成没有这张订单。 */
  readonly notFound: boolean;
}

function heldStepOf(outcome: HeldOutcome, extra: Partial<Omit<HeldStep, "outcome">> = {}): HeldStep {
  return { outcome, order: extra.order ?? null, reread: extra.reread ?? false, notFound: extra.notFound ?? false };
}

function rejected(title: Text, detail: Text | null, requestId: string | null): HeldOutcome {
  return { kind: "rejected", rejection: { title, detail, requestId } };
}

/** 422 照第 5.2 节附上 `message` 与 `details` 原文（不翻译）。 */
function rawDetail(error: ApiError): Text {
  return raw(error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`);
}

/** 200 的 `data`：`{"event_row_id", "result", "result_code", "platform_order"}`。 */
function readHeldData(data: unknown): { readonly result: string | null; readonly order: OrderDetail | null } {
  if (!isRecord(data)) return { result: null, order: null };
  const result = isText(data.result) ? data.result : null;
  const order = data.platform_order === null || data.platform_order === undefined ? null : readOrderDetail(data.platform_order);
  return { result, order };
}

/** 得到一次回答之后显示什么、换不换整页、要不要重读。进行中与结果未知看提交键的阶段，这里不写。 */
export function heldStep(operation: HeldOperation, answer: Answer): HeldStep {
  switch (answer.kind) {
    case "success": {
      const { result, order } = readHeldData(answer.data);
      const replayed = answer.replayed;
      if (order === null) return heldStepOf({ kind: "awaiting", operation, result, replayed }, { reread: true });
      return heldStepOf({ kind: "done", notice: heldDoneNotice(operation, result, replayed, order) }, { order });
    }
    case "business": {
      const { error, requestId, status } = answer;
      if (status === 404) return heldStepOf(NO_HELD_OUTCOME, { notFound: true });
      if (error.code === "STATE_CONFLICT") {
        const reason = isRecord(error.details) ? error.details.reason : undefined;
        if (isHeldConflictReason(reason)) {
          const text = heldConflictText(reason);
          return heldStepOf(rejected(text.title, text.detail, requestId), { reread: reason === "not_held" });
        }
      }
      const detail = error.code === "INVALID_REQUEST" ? rawDetail(error) : null;
      return heldStepOf(rejected(notDoneText(operation, errorText(error.code)), detail, requestId));
    }
    case "notApplied":
      return heldStepOf(rejected(notDoneText(operation, errorText(answer.code)), null, answer.requestId));
    case "session":
      return heldStepOf(rejected(errorText(answer.status === 401 ? "not_authenticated" : answer.detail), null, answer.requestId));
    case "inProgress":
    case "unknown":
      return heldStepOf(NO_HELD_OUTCOME);
  }
}

/**
 * 用回答里的订单换掉整页：入口照旧；各行挂的 SKU 变了（继续处理挂上了）才重读编码（`readCodes`，`state.codesSeq` 已加一）。
 * 页面上不是订单（读取中、读失败）时照样换上。
 */
export function orderReplaced(
  state: OrderState,
  seq: number,
  codesSeq: number,
  order: OrderDetail,
): { readonly state: OrderState; readonly readCodes: boolean } {
  const view = state.view;
  const channels = view.kind === "ok" ? view.channels : [];
  const before = view.kind === "ok" ? lineSkuIds(view.order.lines) : null;
  const after = lineSkuIds(order.lines);
  const same = before !== null && before.length === after.length && before.every((id, i) => id === after[i]);
  const next: OrderState = { ...state, seq, view: { kind: "ok", order, channels } };
  if (same && state.codes.kind !== "loading") return { state: next, readCodes: false };
  return { state: { ...next, codesSeq, codes: { kind: "loading" } }, readCodes: true };
}
