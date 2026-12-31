// 库存总览（docs/ADMIN_FRONTEND.md 第 2.2 节；契约 §3.1 各量的含义与读取时间，0.24 §3.2 待生效的判法）：
// 读池与总览的一页、把回答解析成行，待生效、超额与待核对的标记，页内按 SKU 编码筛选，翻页与重新读取时丢掉迟到的回答。
// 单个 SKU 的配额页（第 2.2 节“SKU 详情与配额”一行，第 4.2、4.3、5.3 节；契约 §3.1 改配额）：只读这一个 SKU，
// 改配额的正文、格式检查与预览，两种冲突的自动重读，被拒与保存成功的提示，平台商品与配额变更记录的解析。
// 入口一格另带最近写过去、最近读到与上次确认的时间（CORE-TASK-150 加的键），两个平台那一块用（api/skuPlatform.ts）。
// 总览每个平台的“平台上”一格与没写成、不一样两个标记（CORE-TASK-148，第 2.2 节库存总览一行）用同一份 last_read 与 last_publish；
// 总览与配额页到期初导入、平台商品与人工核对的地址也在这里拼。
// 判断都是导出的纯函数（stock.test.ts），页面只接线。

import { NETWORK_ERROR_TEXT, errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { currentAfter, firstPage, loaded, pageParams, type Pager } from "../lib/paging";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import type { SubmissionState } from "../lib/submission";
import { formatMyt } from "../lib/time";
// listings.ts 也从这里取东西：两边只在函数里用对方，模块加载时不碰。
import { listingsHref } from "./listings";
import { SERVICE_UNAVAILABLE, currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";

export const POOLS_PATH = "/api/v1/admin/pools";

export function stockOverviewPath(poolId: string, after: string | null): string {
  return `${POOLS_PATH}/${encodeURIComponent(poolId)}/stock-overview?${pageParams(after).toString()}`;
}

// 取值以 app/domain 里的代码为准：channels.py 的入口种类与平台，allocations.py 的连接模式，catalog.py 的 SKU 状态。
const PLATFORM_KIND = "platform";
const MANUAL = "manual";
const AUTO = "auto";
const INACTIVE = "inactive";

const PLATFORM_NAMES: Readonly<Record<string, string>> = { shopee: "Shopee", tiktok_shop: "TikTok Shop" };

/** 列头与卡片上的平台名；认不得的显示原文。平台名不翻译。 */
export function platformName(platform: string): Text {
  const name = Object.hasOwn(PLATFORM_NAMES, platform) ? PLATFORM_NAMES[platform] : undefined;
  return { zh: name ?? platform, en: name ?? platform };
}

const MANUAL_MODE: Text = { zh: "人工模式", en: "Manual mode" };
const AUTO_MODE: Text = { zh: "自动模式", en: "Automatic mode" };

/** 列头平台名下面的模式；没有连接为 null（不写），认不得的显示原文。 */
export function modeLabel(mode: string | null): Text | null {
  if (mode === null) return null;
  if (mode === MANUAL) return MANUAL_MODE;
  if (mode === AUTO) return AUTO_MODE;
  return { zh: mode, en: mode };
}

/**
 * 待生效（0.24 §3.2）：入口是人工模式，且 `manual_confirmed_quota` 与 `quota` 不等，或从没确认过（为空）而 `quota` 大于 0。
 * 自动模式与没有连接（`mode` 为 null）都不标。
 */
export function awaitingConfirmation(mode: string | null, quota: number, manualConfirmedQuota: number | null): boolean {
  if (mode !== MANUAL) return false;
  return manualConfirmedQuota === null ? quota > 0 : manualConfirmedQuota !== quota;
}

// --- 回答的解析 ---

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || isText(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/** `GET pools` 里池的一个入口；`connectionMode` 只有 platform 入口、且有连接时才有。 */
export interface PoolChannel {
  readonly channelId: string;
  readonly kind: string;
  readonly platform: string | null;
  /** 入口自己的 `active` / `inactive`（平台商品页判停用的入口，CORE-TASK-137）。 */
  readonly status: string;
  readonly connectionMode: string | null;
}

export interface PoolInfo {
  readonly poolId: string;
  readonly channels: readonly PoolChannel[];
}

function readPoolChannel(value: unknown): PoolChannel | null {
  if (!isRecord(value)) return null;
  const { channel_id, kind, platform, status } = value;
  const mode = value.connection_mode ?? null;
  if (!isText(channel_id) || !isText(kind) || !isText(status)) return null;
  if (!isTextOrNull(platform) || !isTextOrNull(mode)) return null;
  return { channelId: channel_id, kind, platform, status, connectionMode: mode };
}

/** `GET /api/v1/admin/pools` 的 `data`：`{"items": [...]}`，按 `pool_id` 升序；形状不对为 null。 */
export function readPools(data: unknown): PoolInfo[] | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const pools: PoolInfo[] = [];
  for (const item of data.items) {
    if (!isRecord(item) || !isText(item.pool_id) || !Array.isArray(item.channels)) return null;
    const channels: PoolChannel[] = [];
    for (const raw of item.channels) {
      const channel = readPoolChannel(raw);
      if (channel === null) return null;
      channels.push(channel);
    }
    pools.push({ poolId: item.pool_id, channels });
  }
  return pools;
}

/** 表头每个平台入口一组；按 `channel_id` 升序。 */
export interface ChannelColumn {
  readonly channelId: string;
  /** 平台的原值；没有时用 `channel_id`。 */
  readonly platform: string;
  /** `GET pools` 里同一 `channel_id` 的 `connection_mode`；没有连接为 null。 */
  readonly mode: string | null;
}

/** 最近一次往平台写这个 SKU（CORE-TASK-150 的 `last_publish`）。 */
export interface LastPublish {
  readonly targetQuantity: number;
  /** 平台回答的数；没有回答为 null。 */
  readonly platformQuantity: number | null;
  /** `confirmed`、`failed`、`unknown`、`unsupported`、`platform_controlled`；认不得的照原文显示。 */
  readonly result: string;
  readonly errorCode: string | null;
  /** 服务端原文。 */
  readonly publishedAt: string;
}

/** 最近一次从平台读回这个 SKU（`last_read`）；`platformQuantity` 为空当作没读到数。 */
export interface LastRead {
  readonly platformQuantity: number | null;
  readonly targetQuantity: number | null;
  readonly result: string;
  /** 服务端原文。 */
  readonly readAt: string;
}

/** 一个 SKU 在一个入口上的数；没有配额行的入口配额与已售未扣为 0。 */
export interface ChannelCell {
  readonly channelId: string;
  readonly quota: number;
  readonly pending: number;
  /** 入口自己的 status，不是 SKU 的。没有这个入口的数时为 null。 */
  readonly channelStatus: string | null;
  readonly reviewHold: boolean;
  /** 解除待核对要原样带回（CORE-TASK-147）。 */
  readonly reviewSince: string | null;
  readonly manualConfirmedQuota: number | null;
  /** 上次确认已生效的时间（服务端原文）；没有为 null。 */
  readonly manualConfirmedAt: string | null;
  /** 没有记录为 null。 */
  readonly lastPublish: LastPublish | null;
  readonly lastRead: LastRead | null;
  /** 待生效。 */
  readonly awaiting: boolean;
}

export interface OverviewRow {
  readonly skuId: string;
  readonly skuCode: string;
  /** SKU 自己的 status；已合并的 SKU 也是 `inactive`。 */
  readonly status: string;
  readonly inactive: boolean;
  readonly stockBalance: number;
  readonly reserved: number;
  readonly unavailable: number;
  readonly paidPendingDispatch: number;
  readonly available: number;
  readonly safetyStock: number;
  readonly allocationVersion: number;
  /** 响应里的 `unallocated`，页面不另算。 */
  readonly unallocated: number;
  /** 未分配为负。 */
  readonly overAllocated: boolean;
  /** 与 `Overview.columns` 一一对应。 */
  readonly channels: readonly ChannelCell[];
}

export interface Overview {
  /** 这一页的数据库读取时间（服务端原文）。 */
  readonly asOf: string;
  readonly columns: readonly ChannelColumn[];
  readonly rows: readonly OverviewRow[];
  readonly nextCursor: string | null;
}

interface RawCell {
  readonly channelId: string;
  readonly platform: string | null;
  readonly status: string;
  readonly quota: number;
  readonly pending: number;
  readonly reviewHold: boolean;
  readonly reviewSince: string | null;
  readonly manualConfirmedQuota: number | null;
  readonly manualConfirmedAt: string | null;
  readonly lastPublish: LastPublish | null;
  readonly lastRead: LastRead | null;
}

function isIntOrNull(value: unknown): value is number | null {
  return value === null || isInt(value);
}

// 下面两个：没有记录（null 或不带这个键）为 null，形状不对为 undefined。
function readLastPublish(value: unknown): LastPublish | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return undefined;
  const { target_quantity, platform_quantity, result, error_code, published_at } = value;
  if (!isInt(target_quantity) || !isIntOrNull(platform_quantity) || !isText(result)) return undefined;
  if (!isTextOrNull(error_code) || !isText(published_at)) return undefined;
  return {
    targetQuantity: target_quantity,
    platformQuantity: platform_quantity,
    result,
    errorCode: error_code,
    publishedAt: published_at,
  };
}

function readLastRead(value: unknown): LastRead | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return undefined;
  const { platform_quantity, target_quantity, result, read_at } = value;
  if (!isIntOrNull(platform_quantity) || !isIntOrNull(target_quantity)) return undefined;
  if (!isText(result) || !isText(read_at)) return undefined;
  return { platformQuantity: platform_quantity, targetQuantity: target_quantity, result, readAt: read_at };
}

function readCell(value: unknown): RawCell | null {
  if (!isRecord(value)) return null;
  const { channel_id, platform, status, quota, pending, review_hold, review_since, manual_confirmed_quota } = value;
  const confirmedAt = value.manual_confirmed_at ?? null;
  if (!isText(channel_id) || !isTextOrNull(platform) || !isText(status)) return null;
  if (!isInt(quota) || !isInt(pending) || typeof review_hold !== "boolean") return null;
  if (!isTextOrNull(review_since) || !isIntOrNull(manual_confirmed_quota)) return null;
  if (!isTextOrNull(confirmedAt)) return null;
  const lastPublish = readLastPublish(value.last_publish);
  const lastRead = readLastRead(value.last_read);
  if (lastPublish === undefined || lastRead === undefined) return null;
  return {
    channelId: channel_id,
    platform,
    status,
    quota,
    pending,
    reviewHold: review_hold,
    reviewSince: review_since,
    manualConfirmedQuota: manual_confirmed_quota,
    manualConfirmedAt: confirmedAt,
    lastPublish,
    lastRead,
  };
}

interface RawRow {
  readonly row: Omit<OverviewRow, "channels">;
  readonly cells: ReadonlyMap<string, RawCell>;
}

const QUANTITY_KEYS = [
  "stock_balance",
  "reserved",
  "unavailable",
  "paid_pending_dispatch",
  "available",
  "safety_stock",
  "allocation_version",
  "unallocated",
] as const;

function readRow(value: unknown): RawRow | null {
  if (!isRecord(value) || !Array.isArray(value.channels)) return null;
  const { sku_id, sku_code, status } = value;
  if (!isText(sku_id) || !isText(sku_code) || !isText(status)) return null;
  const n: Partial<Record<(typeof QUANTITY_KEYS)[number], number>> = {};
  for (const key of QUANTITY_KEYS) {
    const raw = value[key];
    if (!isInt(raw)) return null;
    n[key] = raw;
  }
  const cells = new Map<string, RawCell>();
  for (const raw of value.channels) {
    const cell = readCell(raw);
    if (cell === null) return null;
    cells.set(cell.channelId, cell);
  }
  const unallocated = n.unallocated ?? 0;
  return {
    row: {
      skuId: sku_id,
      skuCode: sku_code,
      status,
      inactive: status === INACTIVE,
      stockBalance: n.stock_balance ?? 0,
      reserved: n.reserved ?? 0,
      unavailable: n.unavailable ?? 0,
      paidPendingDispatch: n.paid_pending_dispatch ?? 0,
      available: n.available ?? 0,
      safetyStock: n.safety_stock ?? 0,
      allocationVersion: n.allocation_version ?? 0,
      unallocated,
      overAllocated: unallocated < 0,
    },
    cells,
  };
}

function byChannelId(a: ChannelColumn, b: ChannelColumn): number {
  if (a.channelId === b.channelId) return 0;
  return a.channelId < b.channelId ? -1 : 1;
}

/**
 * 列：池里的 platform 入口，加上只在总览行里出现的入口，按 `channel_id` 升序。
 * 模式取 `GET pools` 里同一 `channel_id` 的 `connection_mode`。
 */
function channelColumns(pool: PoolInfo, rows: readonly RawRow[]): ChannelColumn[] {
  const columns = new Map<string, ChannelColumn>();
  for (const channel of pool.channels) {
    if (channel.kind !== PLATFORM_KIND) continue;
    columns.set(channel.channelId, {
      channelId: channel.channelId,
      platform: channel.platform ?? channel.channelId,
      mode: channel.connectionMode,
    });
  }
  for (const { cells } of rows) {
    for (const cell of cells.values()) {
      if (columns.has(cell.channelId)) continue;
      const mode = pool.channels.find((channel) => channel.channelId === cell.channelId)?.connectionMode ?? null;
      columns.set(cell.channelId, { channelId: cell.channelId, platform: cell.platform ?? cell.channelId, mode });
    }
  }
  return [...columns.values()].sort(byChannelId);
}

function toCell(column: ChannelColumn, raw: RawCell | undefined): ChannelCell {
  if (raw === undefined) {
    return {
      channelId: column.channelId,
      quota: 0,
      pending: 0,
      channelStatus: null,
      reviewHold: false,
      reviewSince: null,
      manualConfirmedQuota: null,
      manualConfirmedAt: null,
      lastPublish: null,
      lastRead: null,
      awaiting: false,
    };
  }
  return {
    channelId: column.channelId,
    quota: raw.quota,
    pending: raw.pending,
    channelStatus: raw.status,
    reviewHold: raw.reviewHold,
    reviewSince: raw.reviewSince,
    manualConfirmedQuota: raw.manualConfirmedQuota,
    manualConfirmedAt: raw.manualConfirmedAt,
    lastPublish: raw.lastPublish,
    lastRead: raw.lastRead,
    awaiting: awaitingConfirmation(column.mode, raw.quota, raw.manualConfirmedQuota),
  };
}

/** 总览一页的 `data`（`{"items", "next_cursor", "as_of"}`）连同池的入口解析成行；形状不对为 null。 */
export function readOverview(data: unknown, pool: PoolInfo): Overview | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const { next_cursor, as_of } = data;
  if (!isTextOrNull(next_cursor) || !isText(as_of)) return null;
  const raws: RawRow[] = [];
  for (const item of data.items) {
    const raw = readRow(item);
    if (raw === null) return null;
    raws.push(raw);
  }
  const columns = channelColumns(pool, raws);
  const rows = raws.map(({ row, cells }) => ({
    ...row,
    channels: columns.map((column) => toCell(column, cells.get(column.channelId))),
  }));
  return { asOf: as_of, columns, rows, nextCursor: next_cursor };
}

// --- 读失败 ---

const SESSION_EXPIRED: Text = { zh: "登录已失效，请重新登录", en: "Session expired. Sign in again" };
const RATE_LIMITED: Text = { zh: "请求太频繁，请稍后重试", en: "Too many requests. Try again shortly" };

/** 读没有得到能用的回答时的原因（不带“没有读到…”）；平台商品页拼自己的标题也用。 */
export function baseFailure(answer: Answer): Text {
  switch (answer.kind) {
    case "unknown":
      return answer.reason === "network" || answer.reason === "timeout" ? NETWORK_ERROR_TEXT : SERVICE_UNAVAILABLE;
    case "business":
      return errorText(answer.error.code);
    case "session":
      return answer.status === 401 ? SESSION_EXPIRED : errorText(answer.detail);
    case "notApplied":
      return answer.code === "RATE_LIMITED" ? RATE_LIMITED : SERVICE_UNAVAILABLE;
    case "inProgress":
    case "success":
      return SERVICE_UNAVAILABLE;
  }
}

/** 读失败的提示标题：原因加“没有读到列表”。 */
export function notLoadedText(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有读到列表`, en: `${en}. The list was not loaded.` };
}

export interface ReadFailure {
  readonly kind: "failed";
  readonly text: Text;
  readonly requestId: string | null;
}

/** 读池或总览没有得到能用的回答（含 200 而形状不对）。 */
export function readFailure(answer: Answer): ReadFailure {
  return { kind: "failed", text: notLoadedText(baseFailure(answer)), requestId: answer.requestId };
}

// --- 读一页 ---

export type OverviewResult =
  | { readonly kind: "ok"; readonly overview: Overview }
  /** 这个租户还没有池。 */
  | { readonly kind: "noPool" }
  | ReadFailure;

function failed(answer: Answer): ReadFailure {
  // 读请求得到 401：弹出重新登录；表格区域照样写读失败，登录后点重试。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return readFailure(answer);
}

/** 先读池（取第一个，V1 每租户一个），再读它总览的一页；每次都重读池，模式跟着连接页的改动。 */
export async function fetchOverview(after: string | null, options: CallOptions = {}): Promise<OverviewResult> {
  const poolsAnswer = await request(POOLS_PATH, options);
  if (poolsAnswer.kind !== "success") return failed(poolsAnswer);
  const pools = readPools(poolsAnswer.data);
  if (pools === null) return failed(poolsAnswer);
  const pool = pools[0];
  if (pool === undefined) return { kind: "noPool" };

  const answer = await request(stockOverviewPath(pool.poolId, after), options);
  if (answer.kind !== "success") return failed(answer);
  const overview = readOverview(answer.data, pool);
  if (overview === null) return failed(answer);
  return { kind: "ok", overview };
}

// --- 页面状态：读取中不留旧数，迟到的回答丢掉 ---

export type OverviewView = { readonly kind: "loading" } | OverviewResult;

export interface OverviewState {
  /** 第几次读：只收最近一次的回答。 */
  readonly seq: number;
  readonly pager: Pager;
  readonly view: OverviewView;
}

/** 打开页面：第一页，读取中；页面接着用 `seq` 去读。 */
export const INITIAL_OVERVIEW: OverviewState = { seq: 1, pager: firstPage(), view: { kind: "loading" } };

/** 翻页、重新读取或重试：换成 `pager` 的当前页，清掉旧数，编号加一。 */
export function startLoad(state: OverviewState, pager: Pager): OverviewState {
  return { seq: state.seq + 1, pager, view: { kind: "loading" } };
}

/** 读的是不是最近一次。 */
export function isCurrent(state: OverviewState, seq: number): boolean {
  return seq === state.seq;
}

/** 第 `seq` 次读得到回答；不是最近一次的丢掉。读到时算出下一页。 */
export function overviewArrived(state: OverviewState, seq: number, result: OverviewResult): OverviewState {
  if (!isCurrent(state, seq)) return state;
  if (result.kind !== "ok") return { ...state, view: result };
  const page = { items: result.overview.rows, next_cursor: result.overview.nextCursor };
  return { ...state, pager: loaded(state.pager, currentAfter(state.pager), page), view: result };
}

// --- 页内按 SKU 编码筛选 ---

export type FilterResult =
  /** 没填（或只有空白），或这一页本来就没有行：全部显示。 */
  | { readonly kind: "all"; readonly rows: readonly OverviewRow[] }
  | { readonly kind: "matched"; readonly rows: readonly OverviewRow[] }
  /** 一个也没有对上；`query` 是去掉首尾空白后的。 */
  | { readonly kind: "noMatch"; readonly query: string };

/** 只筛已经读到的这一页：不分大小写、编码包含即算。 */
export function filterBySkuCode(rows: readonly OverviewRow[], query: string): FilterResult {
  const needle = query.trim();
  if (needle === "" || rows.length === 0) return { kind: "all", rows };
  const lower = needle.toLowerCase();
  const matched = rows.filter((row) => row.skuCode.toLowerCase().includes(lower));
  return matched.length === 0 ? { kind: "noMatch", query: needle } : { kind: "matched", rows: matched };
}

/** 筛选没有对上时表格下面那句。 */
export function noMatchText(query: string): Text {
  return {
    zh: `这一页没有编码含“${query}”的 SKU。别的页要翻过去再筛。`,
    en: `No SKU code on this page contains “${query}”. To search another page, go to it first.`,
  };
}

// --- 每个平台的“平台上”一格 ---

const CONFIRMED = "confirmed";

export interface PlatformReading {
  /** 最近读到的数；人工模式、`connection_mode` 为空与没读到数为 null（写减号）。 */
  readonly quantity: number | null;
  /** 读到的时间（服务端原文）；写减号时为 null。 */
  readonly readAt: string | null;
  /** 读到的数与现在的配额不等。 */
  readonly differs: boolean;
  /** 最近一次写平台不是 `confirmed`（`unknown` 也算）。 */
  readonly notSent: boolean;
}

const NO_READING: PlatformReading = { quantity: null, readAt: null, differs: false, notSent: false };

/**
 * 总览上一个入口的“平台上”。看 `connection_mode`，不看授权：人工模式与为空的写减号、两个标记都不标；
 * 别的（自动模式，断开之后仍是自动的也算）没读到数写减号，最近一次写平台不是 `confirmed` 照标没写成。
 */
export function platformReading(mode: string | null, cell: ChannelCell): PlatformReading {
  if (mode === null || mode === MANUAL) return NO_READING;
  const read = cell.lastRead;
  const quantity = read?.platformQuantity ?? null;
  const notSent = cell.lastPublish !== null && cell.lastPublish.result !== CONFIRMED;
  if (read === null || quantity === null) return { ...NO_READING, notSent };
  return { quantity, readAt: read.readAt, differs: quantity !== cell.quota, notSent };
}

/**
 * 数字下面读到的时间（马来西亚时间）：与这一页的读取时间（`as_of`）同一天只写时分 `09:55`，不是同一天写月日与时分
 * `12-29 23:59`。读到的时间不合格式为 null（页面写原文）；读取时间不合格式时写月日与时分。
 */
export function readAtShort(readAt: string, asOf: string): string | null {
  const shown = formatMyt(readAt);
  if (shown === null) return null;
  const today = formatMyt(asOf);
  const sameDay = today !== null && today.slice(0, 10) === shown.slice(0, 10);
  return sameDay ? shown.slice(11, 16) : shown.slice(5, 16);
}

// ======================================================================================
// 单个 SKU 的配额页（CORE-TASK-172）
// ======================================================================================

export const ALLOCATIONS_PATH = "/api/v1/admin/allocations";
export const ALLOCATION_CHANGES_PATH = "/api/v1/admin/allocation-changes";
export const LISTINGS_PATH = "/api/v1/admin/listings";

/** 只读这一个 SKU：带 `sku_ids` 时不分页，不能同带 `after` 与 `limit`（CORE-TASK-149）。 */
export function skuOverviewPath(poolId: string, skuId: string): string {
  const params = new URLSearchParams({ sku_ids: skuId });
  return `${POOLS_PATH}/${encodeURIComponent(poolId)}/stock-overview?${params.toString()}`;
}

/** 这个 SKU 的配额变更记录，最新在前；游标是 `id` 的十进制文本。 */
export function allocationChangesPath(poolId: string, skuId: string, after: string | null): string {
  const params = pageParams(after, new URLSearchParams({ pool_id: poolId, sku_id: skuId }));
  return `${ALLOCATION_CHANGES_PATH}?${params.toString()}`;
}

/** 这个 SKU 的平台商品（生效的与已解除的都列）。 */
export function skuListingsPath(skuId: string, after: string | null): string {
  return `${LISTINGS_PATH}?${pageParams(after, new URLSearchParams({ sku_id: skuId })).toString()}`;
}

/** 总览上的 SKU 编码链到这里。 */
export function skuPagePath(skuId: string): string {
  return pathFor("stockSku", { sku_id: skuId });
}

/** 总览没有余额行时去做期初导入。 */
export function openingImportHref(): string {
  return pathFor("stockImportNew");
}

/**
 * 配额页到平台商品页：按这个 SKU 过滤，给了入口时再按入口过滤（NO_ACTIVE_LISTING 的 `details.channel_id`）。
 * 不按状态过滤，也不打开挂上的表单。
 */
export function skuListingsHref(skuId: string, channelId: string | null = null): string {
  return listingsHref({ channelId, skuId, status: null });
}

/** MANUAL_CHECK_OVERDUE 去人工核对页。 */
export function manualChecksHref(): string {
  return pathFor("manualChecks");
}

export const OPENING_IMPORT_LINK: Text = { zh: "去做期初导入", en: "Import opening stock" };
export const LISTINGS_LINK: Text = { zh: "去平台商品页", en: "Go to platform listings" };
export const MANUAL_CHECK_LINK: Text = { zh: "去做人工核对", en: "Go to manual check" };

/** 点击里与站内跳转有关的几项；`MouseEvent` 就满足。 */
export interface ClickLike {
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

/** 左键、不带修饰键的点击才由页面跳转；其余交给浏览器（新标签页打开等）。 */
export function isPlainClick(event: ClickLike): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

const ACTIVE = "active";
const SKU_ACTIVE: Text = { zh: "启用", en: "Active" };
const SKU_INACTIVE: Text = { zh: "停用", en: "Inactive" };

/** 标题旁边 SKU 自己的状态；认不得的显示原文。 */
export function skuStatusText(status: string): Text {
  if (status === ACTIVE) return SKU_ACTIVE;
  if (status === INACTIVE) return SKU_INACTIVE;
  return { zh: status, en: status };
}

// --- 读这一个 SKU ---

/** 页面上最近一次读到的这个 SKU：改配额的 `expected_version` 与 `expected_quota` 都取它。 */
export interface SkuAllocation {
  readonly poolId: string;
  /** 这次读的数据库时间（服务端原文）。 */
  readonly asOf: string;
  readonly columns: readonly ChannelColumn[];
  readonly row: OverviewRow;
}

export type SkuResult =
  | { readonly kind: "ok"; readonly sku: SkuAllocation }
  /** 回答里没有这一行：SKU 不存在，或在这个池里还没有余额行；还没有池、`sku_id` 形状不对也算。 */
  | { readonly kind: "notFound" }
  | ReadFailure;

const SKU_NOT_FOUND_RESULT: SkuResult = { kind: "notFound" };

/** 读这个 SKU 失败的提示标题：原因加“没有读到这个 SKU”。 */
export function skuNotLoadedText(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有读到这个 SKU`, en: `${en}. This SKU was not loaded.` };
}

function skuFailed(answer: Answer): ReadFailure {
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: skuNotLoadedText(baseFailure(answer)), requestId: answer.requestId };
}

/** 网址里的 `sku_id` 不合 ID 形状时服务端 422（`details.parameter` 为 `sku_ids`）：当作没有这个 SKU。 */
function isBadSkuId(answer: Answer): boolean {
  if (answer.kind !== "business" || answer.status !== 422) return false;
  const details = answer.error.details;
  return isRecord(details) && details.parameter === "sku_ids";
}

/** 带 `sku_ids` 的总览回答里取这个 SKU；形状不对为 null。 */
export function readSku(data: unknown, pool: PoolInfo, skuId: string): SkuResult | null {
  const overview = readOverview(data, pool);
  if (overview === null) return null;
  const row = overview.rows.find((candidate) => candidate.skuId === skuId);
  if (row === undefined) return SKU_NOT_FOUND_RESULT;
  return { kind: "ok", sku: { poolId: pool.poolId, asOf: overview.asOf, columns: overview.columns, row } };
}

/** 先读池（取第一个），再用 `sku_ids` 只读这一个 SKU。 */
export async function fetchSku(skuId: string, options: CallOptions = {}): Promise<SkuResult> {
  const poolsAnswer = await request(POOLS_PATH, options);
  if (poolsAnswer.kind !== "success") return skuFailed(poolsAnswer);
  const pools = readPools(poolsAnswer.data);
  if (pools === null) return skuFailed(poolsAnswer);
  const pool = pools[0];
  if (pool === undefined) return SKU_NOT_FOUND_RESULT;

  const answer = await request(skuOverviewPath(pool.poolId, skuId), options);
  if (isBadSkuId(answer)) return SKU_NOT_FOUND_RESULT;
  if (answer.kind !== "success") return skuFailed(answer);
  return readSku(answer.data, pool, skuId) ?? skuFailed(answer);
}

/** 入口在页面上的名字：平台名；不在列里的入口显示 `channel_id` 原文。 */
export function channelName(sku: SkuAllocation, channelId: string): Text {
  const column = sku.columns.find((candidate) => candidate.channelId === channelId);
  return column === undefined ? { zh: channelId, en: channelId } : platformName(column.platform);
}

// --- 改配额的表单 ---

/** 安全库存与配额的上限（契约 §3.1 的检查 0–1,000,000）。 */
export const QUANTITY_MAX = 1_000_000;
/** 原因去首尾空白后 1 到 500 个字符、不含控制字符（契约 §2.6 第 1 条）。 */
export const REASON_MAX_LENGTH = 500;

/** 表单里填的原文；配额按 `channel_id`。 */
export interface AllocationForm {
  readonly safetyStock: string;
  readonly quotas: Readonly<Record<string, string>>;
  readonly reason: string;
}

/** 打开或保存成功后：各数填现在读到的，原因为空。 */
export function formFromSku(sku: SkuAllocation): AllocationForm {
  const quotas: Record<string, string> = {};
  for (const cell of sku.row.channels) quotas[cell.channelId] = String(cell.quota);
  return { safetyStock: String(sku.row.safetyStock), quotas, reason: "" };
}

/** 0 到 1000000 的整数（可带首尾空白）；别的都是 null。 */
export function parseQuantity(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d{1,7}$/.test(text)) return null;
  const value = Number(text);
  return value <= QUANTITY_MAX ? value : null;
}

export type ReasonProblem = "required" | "tooLong" | "control";

function hasControlChar(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** 原因的格式检查；合格为 null。长度按字符（码点）数，同服务端。 */
export function reasonProblem(raw: string): ReasonProblem | null {
  const text = raw.trim();
  if (text === "") return "required";
  if ([...text].length > REASON_MAX_LENGTH) return "tooLong";
  if (hasControlChar(text)) return "control";
  return null;
}

export const SAFETY_STOCK_FORMAT: Text = {
  zh: "安全库存要是 0 到 1000000 的整数",
  en: "Enter a whole number from 0 to 1000000.",
};
export const QUOTA_FORMAT: Text = { zh: "配额要是 0 到 1000000 的整数", en: "Enter a whole number from 0 to 1000000." };
export const NO_CHANGE: Text = {
  zh: "没有改动，先改安全库存或配额",
  en: "Nothing has changed. Change the safety stock or a quota first.",
};

const REASON_PROBLEM_TEXT: Readonly<Record<ReasonProblem, Text>> = {
  required: { zh: "请填原因", en: "Enter a reason." },
  tooLong: { zh: "原因最多 500 个字", en: "A reason can be up to 500 characters." },
  control: {
    zh: "原因里不能有制表符、换行这类控制字符",
    en: "A reason cannot contain control characters such as tabs or line breaks.",
  },
};

export function reasonProblemText(problem: ReasonProblem): Text {
  return REASON_PROBLEM_TEXT[problem];
}

/** 字段下面的错误。 */
export interface FormErrors {
  readonly safetyStock: boolean;
  /** 填得不合格式的配额，按 `channel_id`。 */
  readonly quotas: readonly string[];
  readonly reason: ReasonProblem | null;
}

function filledQuota(form: AllocationForm, cell: ChannelCell): string {
  return form.quotas[cell.channelId] ?? String(cell.quota);
}

export function formErrors(sku: SkuAllocation, form: AllocationForm): FormErrors {
  return {
    safetyStock: parseQuantity(form.safetyStock) === null,
    quotas: sku.row.channels
      .filter((cell) => parseQuantity(filledQuota(form, cell)) === null)
      .map((cell) => cell.channelId),
    reason: reasonProblem(form.reason),
  };
}

export interface QuotaChange {
  readonly channel_id: string;
  /** 页面上最近一次读到的这个入口的配额。 */
  readonly expected_quota: number;
  readonly quota: number;
}

/** `POST /api/v1/admin/allocations` 的正文（契约 §3.1）。 */
export interface AllocationBody {
  readonly pool_id: string;
  readonly sku_id: string;
  readonly expected_version: number;
  readonly safety_stock?: number;
  readonly quotas?: readonly QuotaChange[];
  readonly reason: string;
}

export type BodyResult =
  /** 有数填得不对，或原因不合格：不发请求，错误写在字段下面。 */
  | { readonly kind: "invalid"; readonly errors: FormErrors }
  /** 填的数与刚读到的全都相同：不发请求，写“没有改动”。 */
  | { readonly kind: "noChange" }
  | { readonly kind: "ready"; readonly body: AllocationBody };

/**
 * 拼正文。算不算改了，一律按填的数与页面上最近一次读到的数比：只带改了的项；
 * `expected_version` 取 `allocation_version`，每个改了的入口的 `expected_quota` 取读到的配额。
 * 数都合格而一个都没改时是没有改动（不看原因）。
 */
export function buildAllocationBody(sku: SkuAllocation, form: AllocationForm): BodyResult {
  const errors = formErrors(sku, form);
  const safetyStock = parseQuantity(form.safetyStock);
  if (safetyStock === null || errors.quotas.length > 0) return { kind: "invalid", errors };

  const row = sku.row;
  const quotas: QuotaChange[] = [];
  for (const cell of row.channels) {
    const quota = parseQuantity(filledQuota(form, cell));
    if (quota !== null && quota !== cell.quota) {
      quotas.push({ channel_id: cell.channelId, expected_quota: cell.quota, quota });
    }
  }
  const safetyChanged = safetyStock !== row.safetyStock;
  if (!safetyChanged && quotas.length === 0) return { kind: "noChange" };
  if (errors.reason !== null) return { kind: "invalid", errors };

  return {
    kind: "ready",
    body: {
      pool_id: sku.poolId,
      sku_id: row.skuId,
      expected_version: row.allocationVersion,
      ...(safetyChanged ? { safety_stock: safetyStock } : {}),
      ...(quotas.length > 0 ? { quotas } : {}),
      reason: form.reason.trim(),
    },
  };
}

// --- 按新值算的未分配（只是预览，判定以服务端锁内为准） ---

export type PreviewHint =
  | { readonly kind: "none" }
  /** 有配额增加且新的未分配为负：少加 `count` 件就不会被拒。 */
  | { readonly kind: "addLess"; readonly count: number }
  /** 有配额增加、新的为负，而现在本来就超额。 */
  | { readonly kind: "alreadyOver" };

export interface Preview {
  readonly available: number;
  readonly safetyStock: number;
  readonly quotaTotal: number;
  readonly pendingTotal: number;
  /** F′ = 可用 − 安全库存 − 配额合计 − 已售未扣合计。 */
  readonly unallocated: number;
  /** 读到的未分配。 */
  readonly current: number;
  readonly overAllocated: boolean;
  readonly hint: PreviewHint;
}

/**
 * 填得不合格式的项按读到的数算。契约 §3.1 只在有配额增加时才拒，所以只提高安全库存、或只减配额时不写“少加几件”；
 * 少加的件数不超过配额加了的件数（一件都不加就不判）。现在本来就超额时改写“现在已经超额，不能再加配额”。
 */
export function previewUnallocated(sku: SkuAllocation, form: AllocationForm): Preview {
  const row = sku.row;
  const safetyStock = parseQuantity(form.safetyStock) ?? row.safetyStock;
  let quotaTotal = 0;
  let pendingTotal = 0;
  let increase = 0;
  for (const cell of row.channels) {
    const quota = parseQuantity(filledQuota(form, cell)) ?? cell.quota;
    quotaTotal += quota;
    pendingTotal += cell.pending;
    if (quota > cell.quota) increase += quota - cell.quota;
  }
  const unallocated = row.available - safetyStock - quotaTotal - pendingTotal;
  let hint: PreviewHint = { kind: "none" };
  if (unallocated < 0 && increase > 0) {
    hint = row.unallocated < 0 ? { kind: "alreadyOver" } : { kind: "addLess", count: Math.min(-unallocated, increase) };
  }
  return {
    available: row.available,
    safetyStock,
    quotaTotal,
    pendingTotal,
    unallocated,
    current: row.unallocated,
    overAllocated: unallocated < 0,
    hint,
  };
}

const ALREADY_OVER: Text = {
  zh: "现在已经超额，不能再加配额。",
  en: "Already over-allocated. You cannot add quota now.",
};

/** 预览下面的那句；没有为 null。 */
export function previewHintText(hint: PreviewHint): Text | null {
  switch (hint.kind) {
    case "none":
      return null;
    case "addLess":
      return {
        zh: `分得太多了：少加 ${String(hint.count)} 件，或先补货。`,
        en: `Too much allocated. Add ${String(hint.count)} less, or restock first.`,
      };
    case "alreadyOver":
      return ALREADY_OVER;
  }
}

/** 预览与 `ALLOCATION_EXCEEDS_UNALLOCATED` 的五个数共用的名字。 */
export const FIGURE_LABELS = {
  available: { zh: "可用", en: "Available" },
  safetyStock: { zh: "安全库存", en: "Safety stock" },
  quotaTotal: { zh: "配额合计", en: "Total quota" },
  pendingTotal: { zh: "已售未扣合计", en: "Total sold, not yet deducted" },
  unallocated: { zh: "未分配", en: "Unallocated" },
} as const satisfies Record<string, Text>;

/** 一行上“现在 8，已售未扣 0”；安全库存没有已售未扣，`pending` 给 null。 */
export function nowText(value: number, pending: number | null): Text {
  if (pending === null) return { zh: `现在 ${String(value)}`, en: `Now ${String(value)}` };
  return {
    zh: `现在 ${String(value)}，已售未扣 ${String(pending)}`,
    en: `Now ${String(value)}; sold, not yet deducted ${String(pending)}`,
  };
}

/** 冲突重读后手机上标黄的“原来 8，已售未扣 0”。 */
export function wasText(value: number, pending: number | null): Text {
  if (pending === null) return { zh: `原来 ${String(value)}`, en: `Was ${String(value)}` };
  return {
    zh: `原来 ${String(value)}，已售未扣 ${String(pending)}`,
    en: `Was ${String(value)}; sold, not yet deducted ${String(pending)}`,
  };
}

/** 预览里“现在是 8”。 */
export function currentUnallocatedText(value: number): Text {
  return { zh: `现在是 ${String(value)}`, en: `Now ${String(value)}` };
}

// --- VERSION_CONFLICT 与 QUOTA_CHANGED：自动只重读这一个 SKU ---

export type ConflictCode = "VERSION_CONFLICT" | "QUOTA_CHANGED";

export function conflictCode(answer: Answer): ConflictCode | null {
  if (answer.kind !== "business") return null;
  const code = answer.error.code;
  return code === "VERSION_CONFLICT" || code === "QUOTA_CHANGED" ? code : null;
}

/** 页面上原来读到的与刚读到的。 */
export interface ValuePair {
  readonly before: number;
  readonly now: number;
  readonly changed: boolean;
}

export interface ChannelDiff {
  readonly channelId: string;
  readonly quota: ValuePair;
  readonly pending: ValuePair;
}

export interface ConflictDiff {
  readonly safetyStock: ValuePair;
  /** 按刚读到的入口顺序。 */
  readonly channels: readonly ChannelDiff[];
}

function pair(before: number, now: number): ValuePair {
  return { before, now, changed: before !== now };
}

/** 重读前后哪些数变了，新旧并排。原来没有的入口按 0 算。 */
export function conflictDiff(before: SkuAllocation, after: SkuAllocation): ConflictDiff {
  return {
    safetyStock: pair(before.row.safetyStock, after.row.safetyStock),
    channels: after.row.channels.map((cell) => {
      const old = before.row.channels.find((candidate) => candidate.channelId === cell.channelId);
      return {
        channelId: cell.channelId,
        quota: pair(old?.quota ?? 0, cell.quota),
        pending: pair(old?.pending ?? 0, cell.pending),
      };
    }),
  };
}

export function channelDiff(diff: ConflictDiff, channelId: string): ChannelDiff | null {
  return diff.channels.find((candidate) => candidate.channelId === channelId) ?? null;
}

/** 填的与原来读到的不同（含填得不合格式的）就是管理员改过的。 */
function edited(raw: string, read: number): boolean {
  return parseQuantity(raw) !== read;
}

/**
 * 重读之后的表单：管理员改过的项与原因保留，没动过的项换成新读到的数。
 * 之后算不算改了按填的数与新读到的比（`buildAllocationBody` 用新读到的 SKU），所以填的数正好等于新数的项不再提交。
 */
export function mergeForm(before: SkuAllocation, after: SkuAllocation, form: AllocationForm): AllocationForm {
  const quotas: Record<string, string> = {};
  for (const cell of after.row.channels) {
    const raw = form.quotas[cell.channelId];
    const old = before.row.channels.find((candidate) => candidate.channelId === cell.channelId);
    quotas[cell.channelId] =
      raw !== undefined && old !== undefined && edited(raw, old.quota) ? raw : String(cell.quota);
  }
  const safetyStock = edited(form.safetyStock, before.row.safetyStock)
    ? form.safetyStock
    : String(after.row.safetyStock);
  return { safetyStock, quotas, reason: form.reason };
}

const CONFLICT_TITLE: Readonly<Record<ConflictCode, Text>> = {
  VERSION_CONFLICT: {
    zh: "别人或平台订单刚改过这些数",
    en: "Someone else or a platform order just changed these numbers",
  },
  QUOTA_CHANGED: {
    zh: "页面上看到的配额已被平台订单改过",
    en: "A platform order has changed the quota you saw on this page",
  },
};

export type ConflictStage =
  | { readonly kind: "rereading" }
  | { readonly kind: "ready"; readonly diff: ConflictDiff }
  /** 重读失败：不许提交，给重试。 */
  | { readonly kind: "failed"; readonly failure: ReadFailure };

export interface ConflictNotice {
  readonly kind: "warning" | "error";
  readonly title: Text;
  readonly detail: Text;
  readonly requestId: string | null;
  /** 给“重试”（再重读一次）。 */
  readonly retry: boolean;
}

const CONFLICT_RELOADING: Text = { zh: "正在重新读取…", en: "Reloading…" };
const CONFLICT_RELOADED: Text = {
  zh: "已重新读取，变了的数标在下面。核对后再提交一次。",
  en: "The numbers have been reloaded and the changed ones are marked below. Check them, then save again.",
};
const CONFLICT_RELOAD_FAILED: Text = {
  zh: "重新读到之前不能提交：点“重试”再读一次。",
  en: "You cannot save until the numbers are reloaded. Select Retry to load them again.",
};

/** 冲突时表单上方的提示。 */
export function conflictNotice(code: ConflictCode, stage: ConflictStage): ConflictNotice {
  switch (stage.kind) {
    case "rereading":
      return { kind: "warning", title: CONFLICT_TITLE[code], detail: CONFLICT_RELOADING, requestId: null, retry: false };
    case "ready":
      return { kind: "warning", title: CONFLICT_TITLE[code], detail: CONFLICT_RELOADED, requestId: null, retry: false };
    case "failed":
      return {
        kind: "error",
        title: stage.failure.text,
        detail: CONFLICT_RELOAD_FAILED,
        requestId: stage.failure.requestId,
        retry: true,
      };
  }
}

// --- 其余被拒 ---

export interface Figure {
  readonly label: Text;
  readonly value: number;
}

/** 提示条右边去处理的链接。 */
export interface NoticeLink {
  readonly href: string;
  readonly label: Text;
}

/**
 * 被拒时表单上方的提示：标题、说明，`ALLOCATION_EXCEEDS_UNALLOCATED` 另列服务器当时的五个数；
 * `NO_ACTIVE_LISTING` 与 `MANUAL_CHECK_OVERDUE` 另带去处理的链接，别的码不带这个键。
 */
export interface RejectionNotice {
  readonly title: Text;
  readonly detail: Text | null;
  readonly figures: readonly Figure[];
  readonly requestId: string | null;
  readonly link?: NoticeLink;
}

const EXCEEDS_TITLE: Text = { zh: "加了之后未分配会小于 0", en: "This would take unallocated stock below 0" };
const EXCEEDS_DETAIL: Text = {
  zh: "少加一些，或先补货。服务器当时的数：",
  en: "Add less, or restock first. Numbers on the server at that time:",
};
const EXCEEDS_DETAIL_SHORT: Text = { zh: "少加一些，或先补货。", en: "Add less, or restock first." };
// 到平台商品页与人工核对页的链接放在提示条右边（`RejectionNotice.link`）。
const NO_LISTING_NEXT: Text = {
  zh: "先到平台商品页挂上，再加配额。",
  en: "Link one on the Platform listings page first, then add quota.",
};
const OVERDUE_NEXT: Text = {
  zh: "先到人工核对页补上核对；补上之前，不能给别的平台加配额。",
  en: "Record it on the Manual check page first. Until then, you cannot add quota on other platforms.",
};

const EXCEEDS_KEYS = ["available", "safety_stock", "quota_total", "pending_total", "unallocated"] as const;
const EXCEEDS_LABELS: readonly Text[] = [
  FIGURE_LABELS.available,
  FIGURE_LABELS.safetyStock,
  FIGURE_LABELS.quotaTotal,
  FIGURE_LABELS.pendingTotal,
  FIGURE_LABELS.unallocated,
];

function exceedsFigures(details: unknown): Figure[] {
  if (!isRecord(details)) return [];
  const figures: Figure[] = [];
  for (const [i, key] of EXCEEDS_KEYS.entries()) {
    const value = details[key];
    const label = EXCEEDS_LABELS[i];
    if (!isInt(value) || label === undefined) return [];
    figures.push({ label, value });
  }
  return figures;
}

function detailsChannelId(details: unknown): string | null {
  if (!isRecord(details)) return null;
  return isText(details.channel_id) ? details.channel_id : null;
}

/** 422 照第 5.2 节附上 `message` 与 `details` 原文（不翻译）。 */
function rawDetail(error: ApiError): Text {
  const raw = error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`;
  return { zh: raw, en: raw };
}

/**
 * 确定的业务结果（两种冲突除外）显示什么；平台名取 `details.channel_id` 对应的入口。其余的码用 lib/errorText.ts。
 * NO_ACTIVE_LISTING 链到平台商品页（按 `details.channel_id` 与这个 SKU 过滤；没有 `channel_id` 只按 SKU），
 * MANUAL_CHECK_OVERDUE 链到人工核对页。
 */
export function rejectionNotice(error: ApiError, sku: SkuAllocation, requestId: string | null): RejectionNotice {
  const notice = (
    title: Text,
    detail: Text | null,
    figures: readonly Figure[] = [],
    link: NoticeLink | null = null,
  ): RejectionNotice => ({
    title,
    detail,
    figures,
    requestId,
    ...(link === null ? {} : { link }),
  });
  switch (error.code) {
    case "ALLOCATION_EXCEEDS_UNALLOCATED": {
      const figures = exceedsFigures(error.details);
      return notice(EXCEEDS_TITLE, figures.length > 0 ? EXCEEDS_DETAIL : EXCEEDS_DETAIL_SHORT, figures);
    }
    case "NO_ACTIVE_LISTING": {
      const channelId = detailsChannelId(error.details);
      const link = { href: skuListingsHref(sku.row.skuId, channelId), label: LISTINGS_LINK };
      if (channelId === null) return notice(errorText(error.code), null, [], link);
      const name = channelName(sku, channelId);
      return notice(
        {
          zh: `这个 SKU 在 ${name.zh} 上没有生效的平台商品`,
          en: `This SKU has no active platform listing on ${name.en}`,
        },
        NO_LISTING_NEXT,
        [],
        link,
      );
    }
    case "MANUAL_CHECK_OVERDUE": {
      const channelId = detailsChannelId(error.details);
      const link = { href: manualChecksHref(), label: MANUAL_CHECK_LINK };
      if (channelId === null) return notice(errorText(error.code), null, [], link);
      const name = channelName(sku, channelId);
      return notice(
        { zh: `${name.zh} 的人工核对已逾期`, en: `The ${name.en} manual check is overdue` },
        OVERDUE_NEXT,
        [],
        link,
      );
    }
    case "INVALID_REQUEST":
      return notice(errorText(error.code), rawDetail(error));
    default:
      return notice(errorText(error.code), null);
  }
}

// --- 一次提交的结果 ---

export type SaveOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "noChange" }
  /** `channelIds` 是这次改了配额的入口；提醒等读回之后再算。 */
  | { readonly kind: "saved"; readonly channelIds: readonly string[]; readonly replayed: boolean }
  | { readonly kind: "conflict"; readonly code: ConflictCode; readonly stage: ConflictStage }
  | { readonly kind: "rejected"; readonly notice: RejectionNotice }
  /** 确定未生效与会话类拒绝：写原因，按钮仍是同一提交。 */
  | { readonly kind: "notice"; readonly text: Text; readonly requestId: string | null };

export const NO_OUTCOME: SaveOutcome = { kind: "none" };

/** 得到一次回答之后表单上方写什么。进行中与结果未知看提交键的阶段，这里不写。 */
export function answerOutcome(answer: Answer, sku: SkuAllocation, body: AllocationBody): SaveOutcome {
  switch (answer.kind) {
    case "success":
      return {
        kind: "saved",
        channelIds: (body.quotas ?? []).map((change) => change.channel_id),
        replayed: answer.replayed,
      };
    case "business": {
      const code = conflictCode(answer);
      if (code !== null) return { kind: "conflict", code, stage: { kind: "rereading" } };
      return { kind: "rejected", notice: rejectionNotice(answer.error, sku, answer.requestId) };
    }
    case "notApplied":
      return { kind: "notice", text: errorText(answer.code), requestId: answer.requestId };
    case "session":
      return {
        kind: "notice",
        text: errorText(answer.status === 401 ? "not_authenticated" : answer.detail),
        requestId: answer.requestId,
      };
    case "inProgress":
    case "unknown":
      return NO_OUTCOME;
  }
}

/** 再点提交时用发出过的那份正文、同一个键：确定未生效、会话类拒绝与结果未知之后，表单没改过。 */
export function resendsSentBody(state: SubmissionState): boolean {
  return state.keySent && (state.phase === "notApplied" || state.phase === "session" || state.phase === "unknown");
}

export const SAVED_TITLE: Text = { zh: "配额已保存", en: "Quota saved" };
export const REPLAYED_TEXT: Text = {
  zh: "这次提交之前已成功，显示的是当时的结果。",
  en: "This submission had already gone through. You are seeing the result from that time.",
};

/**
 * 保存成功、读回之后：这次改了配额、读回后仍是待生效的人工模式入口，每个一句“还要到卖家后台把库存改成多少”。
 * 自动模式的入口不提醒。
 */
export function manualReminders(sku: SkuAllocation, channelIds: readonly string[]): Text[] {
  const reminders: Text[] = [];
  for (const [i, column] of sku.columns.entries()) {
    if (column.mode !== MANUAL || !channelIds.includes(column.channelId)) continue;
    const cell = sku.row.channels[i];
    if (cell === undefined || !cell.awaiting) continue;
    const name = platformName(column.platform);
    reminders.push({
      zh: `${name.zh} 在人工模式：还要到卖家后台把库存改成 ${String(cell.quota)}。`,
      en: `${name.en} is in Manual mode. You still need to set the stock to ${String(cell.quota)} in Seller Centre.`,
    });
  }
  return reminders;
}

/** 发改配额；CSRF 令牌取内存里的会话。 */
export async function postAllocation(
  body: AllocationBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  const token = currentSession()?.csrfToken;
  return request(ALLOCATIONS_PATH, {
    ...options,
    method: "POST",
    body,
    idempotencyKey,
    ...(token === undefined ? {} : { csrfToken: token }),
  });
}

// --- 页面状态：读这个 SKU、表单与提交的结果 ---

/**
 * 读这个 SKU 的缘由：打开页面；点“重新读取”；保存成功后读回；两种冲突之后自动重读；
 * 两个平台那一块（确认已生效、解除待核对，CORE-TASK-184）提交之后或放弃之后重读。
 * 最后一种同“重新读取”合并改配额的表单，但不动改配额的提示（冲突的并排照旧）。
 */
export type ReadPurpose = "open" | "reload" | "saved" | "conflict" | "platform";

export type SkuStatus = { readonly kind: "loading" } | { readonly kind: "ok" } | { readonly kind: "notFound" } | ReadFailure;

export interface SkuPageState {
  /** 第几次读：只收最近一次的回答。 */
  readonly seq: number;
  /** 在路上的那次读的缘由；没有在读为 null。 */
  readonly reading: ReadPurpose | null;
  /** 发出这次读时表单锁着（提交中、结果未知）：读到之后不动表单。 */
  readonly formLocked: boolean;
  readonly status: SkuStatus;
  /** 最近一次读到的 SKU；还没读到为 null。 */
  readonly sku: SkuAllocation | null;
  readonly form: AllocationForm | null;
  readonly outcome: SaveOutcome;
  /** 点过保存而格式不对：字段下面写错误，改对就消失。 */
  readonly showErrors: boolean;
}

export const INITIAL_SKU_PAGE: SkuPageState = {
  seq: 1,
  reading: "open",
  formLocked: false,
  status: { kind: "loading" },
  sku: null,
  form: null,
  outcome: NO_OUTCOME,
  showErrors: false,
};

export type SkuPageAction =
  | { readonly type: "read"; readonly seq: number; readonly purpose: ReadPurpose; readonly formLocked: boolean }
  | { readonly type: "arrived"; readonly seq: number; readonly result: SkuResult }
  | { readonly type: "edit"; readonly form: AllocationForm }
  | { readonly type: "invalid" }
  | { readonly type: "noChange" }
  | { readonly type: "sent" }
  | { readonly type: "answer"; readonly answer: Answer; readonly body: AllocationBody }
  | { readonly type: "abandoned" };

function formAfterRead(state: SkuPageState, purpose: ReadPurpose | null, next: SkuAllocation): AllocationForm {
  if (state.sku === null || state.form === null || purpose === "open" || purpose === "saved") {
    return formFromSku(next);
  }
  return state.formLocked ? state.form : mergeForm(state.sku, next, state.form);
}

function arrived(state: SkuPageState, result: SkuResult): SkuPageState {
  const purpose = state.reading;
  const base: SkuPageState = { ...state, reading: null };
  const conflict = state.outcome.kind === "conflict" ? state.outcome : null;
  switch (result.kind) {
    case "ok": {
      const next = result.sku;
      const outcome: SaveOutcome =
        purpose === "conflict" && conflict !== null && state.sku !== null
          ? { ...conflict, stage: { kind: "ready", diff: conflictDiff(state.sku, next) } }
          : state.outcome;
      return { ...base, status: { kind: "ok" }, sku: next, form: formAfterRead(state, purpose, next), outcome };
    }
    case "notFound":
      return { ...base, status: result };
    case "failed":
      // 冲突后重读失败：表单留着，不许提交，给重试。
      if (purpose === "conflict" && conflict !== null && state.sku !== null) {
        return { ...base, outcome: { ...conflict, stage: { kind: "failed", failure: result } } };
      }
      return { ...base, status: result };
  }
}

export function skuPageReducer(state: SkuPageState, action: SkuPageAction): SkuPageState {
  switch (action.type) {
    case "read": {
      let outcome = state.outcome;
      if (outcome.kind === "conflict" && action.purpose !== "platform") {
        // 冲突后（再）重读：回到正在重读；点“重新读取”则以这次读到的为准，不再并排。
        outcome = action.purpose === "conflict" ? { ...outcome, stage: { kind: "rereading" } } : NO_OUTCOME;
      }
      return { ...state, seq: action.seq, reading: action.purpose, formLocked: action.formLocked, outcome };
    }
    case "arrived":
      return action.seq === state.seq ? arrived(state, action.result) : state;
    case "edit":
      return { ...state, form: action.form, outcome: state.outcome.kind === "noChange" ? NO_OUTCOME : state.outcome };
    case "invalid":
      return { ...state, showErrors: true, outcome: NO_OUTCOME };
    case "noChange":
      return { ...state, showErrors: false, outcome: { kind: "noChange" } };
    case "sent":
      return { ...state, showErrors: false, outcome: NO_OUTCOME };
    case "answer":
      if (state.sku === null) return state;
      return { ...state, outcome: answerOutcome(action.answer, state.sku, action.body) };
    case "abandoned":
      return { ...state, outcome: NO_OUTCOME };
  }
}

/** 在读这个 SKU，或冲突后还没重读到：不许提交。 */
export function saveBlocked(state: SkuPageState): boolean {
  if (state.reading !== null) return true;
  return state.outcome.kind === "conflict" && state.outcome.stage.kind !== "ready";
}

/** 冲突重读后：按钮写“核对过了，保存配额”，变了的数新旧并排。 */
export function readyConflict(state: SkuPageState): ConflictDiff | null {
  const outcome = state.outcome;
  return outcome.kind === "conflict" && outcome.stage.kind === "ready" ? outcome.stage.diff : null;
}

// --- 下面两块：各自读取、各自翻页 ---

export type ListResult<T> =
  | { readonly kind: "ok"; readonly items: readonly T[]; readonly nextCursor: string | null }
  | ReadFailure;

export type ListView<T> = { readonly kind: "loading" } | ListResult<T>;

export interface ListState<T> {
  readonly seq: number;
  readonly pager: Pager;
  readonly view: ListView<T>;
}

export function initialList<T>(): ListState<T> {
  return { seq: 1, pager: firstPage(), view: { kind: "loading" } };
}

/** 翻页、重试或重读：换成 `pager` 的当前页，清掉旧数；`seq` 由页面给，只收这一次的回答。 */
export function startListLoad<T>(pager: Pager, seq: number): ListState<T> {
  return { seq, pager, view: { kind: "loading" } };
}

export function listArrived<T>(state: ListState<T>, seq: number, result: ListResult<T>): ListState<T> {
  if (seq !== state.seq) return state;
  if (result.kind !== "ok") return { ...state, view: result };
  const page = { items: result.items, next_cursor: result.nextCursor };
  return { ...state, pager: loaded(state.pager, currentAfter(state.pager), page), view: result };
}

// --- 平台商品 ---

export interface SkuListing {
  readonly listingId: string;
  readonly channelId: string;
  readonly platformItemId: string;
  readonly platformModelId: string;
  readonly status: string;
}

function readListing(value: unknown): SkuListing | null {
  if (!isRecord(value)) return null;
  const { listing_id, channel_id, platform_item_id, platform_model_id, status } = value;
  if (!isText(listing_id) || !isText(channel_id) || !isText(status)) return null;
  if (!isText(platform_item_id) || !isText(platform_model_id)) return null;
  return {
    listingId: listing_id,
    channelId: channel_id,
    platformItemId: platform_item_id,
    platformModelId: platform_model_id,
    status,
  };
}

function readPage<T>(data: unknown, readItem: (value: unknown) => T | null): ListResult<T> | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const { next_cursor } = data;
  if (!isTextOrNull(next_cursor)) return null;
  const items: T[] = [];
  for (const raw of data.items) {
    const value = readItem(raw);
    if (value === null) return null;
    items.push(value);
  }
  return { kind: "ok", items, nextCursor: next_cursor };
}

/** `GET /api/v1/admin/listings` 的 `data`；形状不对为 null。 */
export function readListings(data: unknown): ListResult<SkuListing> | null {
  return readPage(data, readListing);
}

export async function fetchListings(
  skuId: string,
  after: string | null,
  options: CallOptions = {},
): Promise<ListResult<SkuListing>> {
  const answer = await request(skuListingsPath(skuId, after), options);
  if (answer.kind !== "success") return failed(answer);
  return readListings(answer.data) ?? failed(answer);
}

const LISTING_ACTIVE: Text = { zh: "生效", en: "Active" };
const LISTING_INACTIVE: Text = { zh: "已解除", en: "Unlinked" };
// 没有规格的商品，规格 ID 是减号（CORE-TASK-112 的约定）。
const NO_MODEL = "-";

export function listingStatusText(status: string): Text {
  if (status === ACTIVE) return LISTING_ACTIVE;
  if (status === INACTIVE) return LISTING_INACTIVE;
  return { zh: status, en: status };
}

/** 规格 ID 一栏；`-` 写“无规格”。平台给的 ID 原样显示。 */
export function modelIdText(modelId: string): Text {
  if (modelId === NO_MODEL) return { zh: "无规格", en: "No variation" };
  return { zh: modelId, en: modelId };
}

/** 手机上平台名下面那一行。 */
export function listingIdsText(listing: SkuListing): Text {
  const item = listing.platformItemId;
  if (listing.platformModelId === NO_MODEL) {
    return { zh: `商品 ID ${item}，无规格`, en: `Item ID ${item}, no variation` };
  }
  const model = listing.platformModelId;
  return { zh: `商品 ID ${item}，规格 ID ${model}`, en: `Item ID ${item}, variation ID ${model}` };
}

// --- 配额变更记录 ---

export type ChangeLine =
  | { readonly kind: "safetyStock"; readonly before: number; readonly after: number }
  | { readonly kind: "quota"; readonly channelId: string; readonly before: number; readonly after: number }
  /** 认不得的键：原样显示。 */
  | { readonly kind: "other"; readonly key: string; readonly raw: string };

export interface AllocationChange {
  readonly id: string;
  readonly createdAt: string;
  readonly lines: readonly ChangeLine[];
  readonly reason: string;
  /** 操作人的账号 ID；接口不给用户名。 */
  readonly actorRef: string | null;
}

const SAFETY_STOCK_KEY = "safety_stock";
const QUOTAS_KEY = "quotas";

function readChangePair(value: unknown): { before: number; after: number } | null {
  if (!isRecord(value) || !isInt(value.before) || !isInt(value.after)) return null;
  return { before: value.before, after: value.after };
}

function quotaLines(value: unknown): ChangeLine[] | null {
  if (!isRecord(value)) return null;
  const lines: ChangeLine[] = [];
  for (const channelId of Object.keys(value).sort()) {
    const change = readChangePair(value[channelId]);
    if (change === null) return null;
    lines.push({ kind: "quota", channelId, ...change });
  }
  return lines;
}

/** `changes`（`{"safety_stock": {before, after}, "quotas": {channel_id: {before, after}}}`）解析成一行行；安全库存在前。 */
export function changeLines(changes: unknown): ChangeLine[] {
  if (!isRecord(changes)) return [];
  const keys = Object.keys(changes);
  const ordered = [
    ...keys.filter((key) => key === SAFETY_STOCK_KEY),
    ...keys.filter((key) => key === QUOTAS_KEY),
    ...keys.filter((key) => key !== SAFETY_STOCK_KEY && key !== QUOTAS_KEY),
  ];
  const lines: ChangeLine[] = [];
  for (const key of ordered) {
    const value = changes[key];
    if (key === SAFETY_STOCK_KEY) {
      const change = readChangePair(value);
      if (change !== null) {
        lines.push({ kind: "safetyStock", ...change });
        continue;
      }
    } else if (key === QUOTAS_KEY) {
      const quotas = quotaLines(value);
      if (quotas !== null) {
        lines.push(...quotas);
        continue;
      }
    }
    lines.push({ kind: "other", key, raw: JSON.stringify(value) });
  }
  return lines;
}

/** 一行改动的前后：“Shopee 配额 0 改为 10”。 */
export function changeLineText(line: ChangeLine, sku: SkuAllocation): Text {
  switch (line.kind) {
    case "safetyStock":
      return {
        zh: `安全库存 ${String(line.before)} 改为 ${String(line.after)}`,
        en: `Safety stock ${String(line.before)} to ${String(line.after)}`,
      };
    case "quota": {
      const name = channelName(sku, line.channelId);
      return {
        zh: `${name.zh} 配额 ${String(line.before)} 改为 ${String(line.after)}`,
        en: `${name.en} quota ${String(line.before)} to ${String(line.after)}`,
      };
    }
    case "other":
      return { zh: `${line.key}：${line.raw}`, en: `${line.key}: ${line.raw}` };
  }
}

/** 手机上“原因：…”；原因是管理员填的，不翻译。 */
export function reasonLineText(reason: string): Text {
  return { zh: `原因：${reason}`, en: `Reason: ${reason}` };
}

function readChange(value: unknown): AllocationChange | null {
  if (!isRecord(value)) return null;
  const { id, created_at, reason, actor_ref } = value;
  const changeId = isInt(id) ? String(id) : isText(id) ? id : null;
  if (changeId === null || !isText(created_at)) return null;
  if (!isStringOrNull(reason) || !isStringOrNull(actor_ref)) return null;
  return { id: changeId, createdAt: created_at, lines: changeLines(value.changes), reason: reason ?? "", actorRef: actor_ref };
}

/** `GET /api/v1/admin/allocation-changes` 的 `data`；形状不对为 null。 */
export function readChanges(data: unknown): ListResult<AllocationChange> | null {
  return readPage(data, readChange);
}

export async function fetchChanges(
  poolId: string,
  skuId: string,
  after: string | null,
  options: CallOptions = {},
): Promise<ListResult<AllocationChange>> {
  const answer = await request(allocationChangesPath(poolId, skuId, after), options);
  if (answer.kind !== "success") return failed(answer);
  return readChanges(answer.data) ?? failed(answer);
}
