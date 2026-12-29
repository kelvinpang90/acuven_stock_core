// 库存总览（docs/ADMIN_FRONTEND.md 第 2.2 节；契约 §3.1 各量的含义与读取时间，0.24 §3.2 待生效的判法）：
// 读池与总览的一页、把回答解析成行，待生效、超额与待核对的标记，页内按 SKU 编码筛选，翻页与重新读取时丢掉迟到的回答。
// 判断都是导出的纯函数（stock.test.ts），页面只接线。

import { NETWORK_ERROR_TEXT, errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { currentAfter, firstPage, loaded, pageParams, type Pager } from "../lib/paging";
import { request, type Answer } from "../lib/request";
import { SERVICE_UNAVAILABLE, requestRelogin, sessionRejection, type CallOptions } from "./session";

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

/** `GET pools` 里池的一个入口；`connectionMode` 只有 platform 入口、且有连接时才有。 */
export interface PoolChannel {
  readonly channelId: string;
  readonly kind: string;
  readonly platform: string | null;
  readonly connectionMode: string | null;
}

export interface PoolInfo {
  readonly poolId: string;
  readonly channels: readonly PoolChannel[];
}

function readPoolChannel(value: unknown): PoolChannel | null {
  if (!isRecord(value)) return null;
  const { channel_id, kind, platform } = value;
  const mode = value.connection_mode ?? null;
  if (!isText(channel_id) || !isText(kind)) return null;
  if (!isTextOrNull(platform) || !isTextOrNull(mode)) return null;
  return { channelId: channel_id, kind, platform, connectionMode: mode };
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
}

function readCell(value: unknown): RawCell | null {
  if (!isRecord(value)) return null;
  const { channel_id, platform, status, quota, pending, review_hold, review_since, manual_confirmed_quota } = value;
  if (!isText(channel_id) || !isTextOrNull(platform) || !isText(status)) return null;
  if (!isInt(quota) || !isInt(pending) || typeof review_hold !== "boolean") return null;
  if (!isTextOrNull(review_since) || !(manual_confirmed_quota === null || isInt(manual_confirmed_quota))) return null;
  return {
    channelId: channel_id,
    platform,
    status,
    quota,
    pending,
    reviewHold: review_hold,
    reviewSince: review_since,
    manualConfirmedQuota: manual_confirmed_quota,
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

function baseFailure(answer: Answer): Text {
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
