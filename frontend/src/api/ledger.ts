// 流水与更正（docs/ADMIN_FRONTEND.md 第 2.1 节更正页的网址，第 2.2 节“更正”“审计”两行，第 4.2 至 4.4、4.6、5.3 节；
// 契约 §6.7、§6.8）：流水页的筛选条件与查询串互转（最近几天的起点只在点查看流水或打开页面时算一次），GET ledger 的
// 路径与回答的解析，18 种类型的名称、每条的说明、给不给更正按钮；更正页从流水里找到原来那条、能不能更正，
// 正文（POST corrections，CORE-TASK-103 沿用 /v1 的路径，前缀 /api/v1/admin）、更正之后的预览、回答与被拒的文字，
// 成功后回到流水时的提示（一个模块变量，只在内存里）。看流水的链接（收货与不可售表单、配额页）也在这里拼。
// 都是导出的纯函数（ledger.test.ts），页面只接线。文字返回中英两份（Text），不返回选好语言的字符串。

import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { currentAfter, firstPage, loaded, pageParams, type Pager } from "../lib/paging";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import type { SubmissionConfig } from "../lib/submission";
import { formatMyt, localInputToRfc3339, parseRfc3339 } from "../lib/time";
import { REASON_TOO_LONG, checkReason } from "./catalog";
import type { SkusResult } from "./listings";
import { SERVICE_UNAVAILABLE, currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import { POOLS_PATH, baseFailure, readPools, type ReadFailure } from "./stock";
import { stockImportNewHref } from "./stockImports";
import {
  ENTRIES_KEPT,
  OTHER_REASON,
  adjustmentHref,
  reasonName,
  receiptHref,
  stockSkuHref,
  type Balance,
  type NoteProblem,
} from "./stockOps";

export const LEDGER_PATH = "/api/v1/admin/ledger";
export const CORRECTIONS_PATH = "/api/v1/admin/corrections";

// --- 小工具 ---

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
  return typeof value === "number" && Number.isSafeInteger(value);
}

const DAY_MS = 24 * 60 * 60 * 1000;

// 查询串里的 ID：只收 ID 的字符（服务端的 ID 是前缀加 ULID）；别的当作没有。
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function readId(value: string | null): string | null {
  return value !== null && ID_PATTERN.test(value) ? value : null;
}

/** 带偏移的 RFC 3339（`Z` 也算）；别的为 null。 */
function readTime(value: string | null): string | null {
  return value !== null && parseRfc3339(value) !== null ? value : null;
}

function timeMs(value: string): number {
  return parseRfc3339(value)?.getTime() ?? Number.NaN;
}

// ======================================================================================
// 流水页的筛选条件（查询串的 sku_id、range、from、to）
// ======================================================================================

export type RangeKind = "7d" | "30d" | "all" | "custom";
export const RANGE_KINDS: readonly RangeKind[] = ["7d", "30d", "all", "custom"];
export const DEFAULT_RANGE: RangeKind = "30d";

export const RANGE_LABELS: Readonly<Record<RangeKind, Text>> = {
  "7d": { zh: "最近 7 天", en: "Last 7 days" },
  "30d": { zh: "最近 30 天", en: "Last 30 days" },
  all: { zh: "全部", en: "All time" },
  custom: { zh: "自己选起止", en: "Custom range" },
};

export interface LedgerQuery {
  readonly skuId: string | null;
  readonly range: RangeKind;
  /** 只在 `custom` 时有；带偏移的时间原文。 */
  readonly from: string | null;
  readonly to: string | null;
}

export function readRange(value: string | null): RangeKind {
  return RANGE_KINDS.find((kind) => kind === value) ?? DEFAULT_RANGE;
}

/** 查询串 → 筛选条件；格式不对的当作没有（range 回到 30d）。 */
export function readLedgerQuery(search: string): LedgerQuery {
  const params = new URLSearchParams(search);
  const range = readRange(params.get("range"));
  const custom = range === "custom";
  return {
    skuId: readId(params.get("sku_id")),
    range,
    from: custom ? readTime(params.get("from")) : null,
    to: custom ? readTime(params.get("to")) : null,
  };
}

/** 筛选条件 → 流水页的网址；只放 ID、枚举值与时间（第 2.1 节）。 */
export function ledgerHref(query: Partial<LedgerQuery> = {}): string {
  const params = new URLSearchParams();
  if (query.skuId != null) params.set("sku_id", query.skuId);
  const range = query.range ?? DEFAULT_RANGE;
  params.set("range", range);
  if (range === "custom") {
    if (query.from != null) params.set("from", query.from);
    if (query.to != null) params.set("to", query.to);
  }
  return `${pathFor("auditLedger")}?${params.toString()}`;
}

/** 起止都带而起不早于止。 */
function badOrder(from: string | null, to: string | null): boolean {
  return from !== null && to !== null && !(timeMs(from) < timeMs(to));
}

/** 起点与止点定下之后的筛选：翻页时不变（游标绑定筛选条件，契约 §6.8）。 */
export interface LedgerFilter {
  readonly skuId: string;
  readonly range: RangeKind;
  readonly from: string | null;
  readonly to: string | null;
}

export type FilterResult =
  | { readonly kind: "ok"; readonly filter: LedgerFilter }
  /** 还没选 SKU：不读。 */
  | { readonly kind: "noSku" }
  /** 自己选起止而起不早于止：标在字段下，不发请求。 */
  | { readonly kind: "badOrder" };

/**
 * 最近几天的起点按浏览器时钟算一次（`nowMs`，第 4.4 节）；全部时间不带起止；自己选的原样带。
 * 只在点查看流水或打开页面时调，翻页沿用算出的这一份。
 */
export function resolveFilter(query: LedgerQuery, nowMs: number): FilterResult {
  if (query.skuId === null) return { kind: "noSku" };
  const base = { skuId: query.skuId, range: query.range };
  switch (query.range) {
    case "7d":
    case "30d": {
      const days = query.range === "7d" ? 7 : 30;
      return { kind: "ok", filter: { ...base, from: new Date(nowMs - days * DAY_MS).toISOString(), to: null } };
    }
    case "all":
      return { kind: "ok", filter: { ...base, from: null, to: null } };
    case "custom":
      if (badOrder(query.from, query.to)) return { kind: "badOrder" };
      return { kind: "ok", filter: { ...base, from: query.from, to: query.to } };
  }
}

/** `GET /api/v1/admin/ledger` 的路径；`after` 为 null 是第一页。每页 50 条。 */
export function ledgerPath(poolId: string, filter: LedgerFilter, after: string | null): string {
  const params = new URLSearchParams({ pool_id: poolId, sku_id: filter.skuId });
  if (filter.from !== null) params.set("from", filter.from);
  if (filter.to !== null) params.set("to", filter.to);
  return `${LEDGER_PATH}?${pageParams(after, params).toString()}`;
}

// --- 自己选起止的两个输入框 ---

export interface RangeInputs {
  readonly range: RangeKind;
  /** `datetime-local` 的值，按 UTC+8 理解；没填为空串。 */
  readonly from: string;
  readonly to: string;
}

export interface RangeCheck {
  /** 填了而不合格式。 */
  readonly from: boolean;
  readonly to: boolean;
  /** 起不早于止。 */
  readonly order: boolean;
  readonly ok: boolean;
}

export type InputsResult =
  | { readonly kind: "ok"; readonly range: RangeKind; readonly from: string | null; readonly to: string | null }
  | { readonly kind: "invalid"; readonly check: RangeCheck };

/** 点查看流水时：两个输入框换成带 `+08:00` 的时间；不是自己选起止的不看它们。 */
export function readRangeInputs(inputs: RangeInputs): InputsResult {
  if (inputs.range !== "custom") return { kind: "ok", range: inputs.range, from: null, to: null };
  const fromRaw = inputs.from.trim();
  const toRaw = inputs.to.trim();
  const from = fromRaw === "" ? null : localInputToRfc3339(fromRaw);
  const to = toRaw === "" ? null : localInputToRfc3339(toRaw);
  const fromBad = fromRaw !== "" && from === null;
  const toBad = toRaw !== "" && to === null;
  const order = !fromBad && !toBad && badOrder(from, to);
  if (fromBad || toBad || order) return { kind: "invalid", check: { from: fromBad, to: toBad, order, ok: false } };
  return { kind: "ok", range: "custom", from, to };
}

export const ORDER_PROBLEM: Text = { zh: "起要早于止", en: "The start must be before the end." };
export const RANGE_HINT: Text = {
  zh: "起止都可以不填；填了的话，起要早于止。",
  en: "Both are optional. If you fill in both, the start must be before the end.",
};

/** 没有流水时那一句：全部时间是还没有变动，别的写这段时间没有（另给看全部时间）。 */
export function emptyText(range: RangeKind): Text {
  switch (range) {
    case "all":
      return { zh: "这个 SKU 还没有库存变动。", en: "No stock changes for this SKU yet." };
    case "7d":
      return { zh: "最近 7 天没有库存变动。", en: "No stock changes in the last 7 days." };
    case "30d":
      return { zh: "最近 30 天没有库存变动。", en: "No stock changes in the last 30 days." };
    case "custom":
      return { zh: "这段时间没有库存变动。", en: "No stock changes in this period." };
  }
}

// ======================================================================================
// 流水的表示（契约 §6.8）
// ======================================================================================

export type QuantityName = "stockBalance" | "reserved" | "unavailable" | "paidPendingDispatch";
export const QUANTITY_NAMES: readonly QuantityName[] = ["stockBalance", "reserved", "unavailable", "paidPendingDispatch"];

const QUANTITY_KEYS: Readonly<Record<QuantityName, string>> = {
  stockBalance: "stock_balance",
  reserved: "reserved",
  unavailable: "unavailable",
  paidPendingDispatch: "paid_pending_dispatch",
};

export const QUANTITY_LABELS: Readonly<Record<QuantityName, Text>> = {
  stockBalance: { zh: "账面", en: "Book balance" },
  reserved: { zh: "已预留", en: "Reserved" },
  unavailable: { zh: "不可售", en: "Unavailable" },
  paidPendingDispatch: { zh: "已付款待发", en: "Paid, awaiting dispatch" },
};

export type Quantities = Readonly<Record<QuantityName, number>>;

export interface LedgerEntry {
  readonly entryId: string;
  readonly poolId: string;
  readonly skuId: string;
  readonly entryType: string;
  readonly deltas: Quantities;
  readonly after: Quantities;
  readonly balanceVersionAfter: number;
  readonly channelId: string | null;
  readonly sourceType: string | null;
  readonly sourceRef: string | null;
  readonly lineRef: string | null;
  readonly actorRef: string | null;
  readonly actorRole: string | null;
  readonly reasonCode: string | null;
  /** 管理员写的，只当文本显示。 */
  readonly note: string | null;
  readonly requestId: string | null;
  readonly correctsEntryId: string | null;
  readonly occurredAt: string;
  /** 服务端原文（微秒、`Z`）：更正页的网址原样带它。 */
  readonly recordedAt: string;
}

function readQuantities(value: unknown): Quantities | null {
  if (!isRecord(value)) return null;
  const out: Partial<Record<QuantityName, number>> = {};
  for (const name of QUANTITY_NAMES) {
    const raw = value[QUANTITY_KEYS[name]];
    if (!isInt(raw)) return null;
    out[name] = raw;
  }
  return out as Quantities;
}

function optionalText(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : undefined;
}

/** 一条流水；形状不对为 null。 */
export function readEntry(value: unknown): LedgerEntry | null {
  if (!isRecord(value)) return null;
  const { entry_id, pool_id, sku_id, entry_type, balance_version_after, occurred_at, recorded_at } = value;
  if (!isText(entry_id) || !isText(pool_id) || !isText(sku_id) || !isText(entry_type)) return null;
  if (!isInt(balance_version_after) || !isText(occurred_at) || !isText(recorded_at)) return null;
  const deltas = readQuantities(value.deltas);
  const after = readQuantities(value.after);
  if (deltas === null || after === null) return null;
  const refs = {
    channelId: optionalText(value.channel_id),
    sourceType: optionalText(value.source_type),
    sourceRef: optionalText(value.source_ref),
    lineRef: optionalText(value.line_ref),
    actorRef: optionalText(value.actor_ref),
    actorRole: optionalText(value.actor_role),
    reasonCode: optionalText(value.reason_code),
    note: optionalText(value.note),
    requestId: optionalText(value.request_id),
    correctsEntryId: optionalText(value.corrects_entry_id),
  };
  if (Object.values(refs).some((item) => item === undefined)) return null;
  const r = refs as { readonly [K in keyof typeof refs]: string | null };
  return {
    entryId: entry_id,
    poolId: pool_id,
    skuId: sku_id,
    entryType: entry_type,
    deltas,
    after,
    balanceVersionAfter: balance_version_after,
    ...r,
    occurredAt: occurred_at,
    recordedAt: recorded_at,
  };
}

export interface LedgerPage {
  readonly entries: readonly LedgerEntry[];
  readonly nextCursor: string | null;
}

/** `data`（`{"entries", "next_cursor"}`）；形状不对为 null。 */
export function readLedgerPage(data: unknown): LedgerPage | null {
  if (!isRecord(data) || !Array.isArray(data.entries) || !isTextOrNull(data.next_cursor)) return null;
  const entries: LedgerEntry[] = [];
  for (const raw of data.entries) {
    const entry = readEntry(raw);
    if (entry === null) return null;
    entries.push(entry);
  }
  return { entries, nextCursor: data.next_cursor };
}

/** 变了的量（增量不为 0），按四个量的先后。手机上只写这些。 */
export function changedQuantities(entry: LedgerEntry): QuantityName[] {
  return QUANTITY_NAMES.filter((name) => entry.deltas[name] !== 0);
}

/** `+24`、`−24`（减号是 U+2212）；0 为 `0`。 */
export function deltaText(n: number): string {
  if (n > 0) return `+${String(n)}`;
  if (n < 0) return `−${String(-n)}`;
  return "0";
}

/** 件数；负数的减号同增减，用 U+2212。 */
export function quantityText(n: number): string {
  return n < 0 ? deltaText(n) : String(n);
}

/** 手机上一行的右边：“+24，变成 142”。 */
export function changeLineText(delta: number, after: number): { readonly delta: string; readonly joiner: Text; readonly after: string } {
  return { delta: deltaText(delta), joiner: { zh: "，变成 ", en: ", now " }, after: String(after) };
}

// ======================================================================================
// 18 种类型的名称（视觉稿 LedgerStates）
// ======================================================================================

export const OPENING_BALANCE = "OPENING_BALANCE";
export const RECEIPT = "RECEIPT";
export const MARK_UNAVAILABLE = "MARK_UNAVAILABLE";
export const RESTORE_AVAILABLE = "RESTORE_AVAILABLE";
export const WRITE_OFF = "WRITE_OFF";
export const CORRECTION = "CORRECTION";

export const ENTRY_TYPE_NAMES: Readonly<Record<string, Text>> = {
  OPENING_BALANCE: { zh: "期初", en: "Opening stock" },
  RECEIPT: { zh: "收货", en: "Receipt" },
  MARK_UNAVAILABLE: { zh: "标不可售", en: "Mark unavailable" },
  RESTORE_AVAILABLE: { zh: "恢复可售", en: "Restore to available" },
  WRITE_OFF: { zh: "报损", en: "Write off" },
  COUNT_ADJUSTMENT: { zh: "盘点差异", en: "Count adjustment" },
  CORRECTION: { zh: "更正", en: "Correction" },
  RESERVE: { zh: "预留", en: "Reservation" },
  RELEASE: { zh: "释放预留", en: "Reservation released" },
  SALE_COMMIT: { zh: "销售扣数", en: "Sale" },
  LATE_SALE_COMMIT: { zh: "晚付款扣数", en: "Late sale" },
  DISPATCH: { zh: "交运", en: "Dispatch" },
  REFUND_RESTOCK: { zh: "退款回库", en: "Refund restock" },
  RETURN_SELLABLE: { zh: "退货可售", en: "Return, sellable" },
  RETURN_UNSELLABLE: { zh: "退货不可售", en: "Return, unsellable" },
  MERGE_TRANSFER_OUT: { zh: "合并转出", en: "Merged out" },
  MERGE_TRANSFER_IN: { zh: "合并转入", en: "Merged in" },
  DEMO_RESET: { zh: "Demo 重置", en: "Demo reset" },
};

/** 类型的名称；不认得的原样显示。 */
export function entryTypeName(entryType: string): Text {
  const name = Object.hasOwn(ENTRY_TYPE_NAMES, entryType) ? ENTRY_TYPE_NAMES[entryType] : undefined;
  return name ?? { zh: entryType, en: entryType };
}

// 英文句子里“更正了哪一种”的说法：能更正的五种各写一个名词，别的写类型名加 entry。
const TYPE_NOUNS_EN: Readonly<Record<string, string>> = {
  OPENING_BALANCE: "opening stock",
  RECEIPT: "receipt",
  MARK_UNAVAILABLE: "mark-unavailable entry",
  RESTORE_AVAILABLE: "restore-to-available entry",
  WRITE_OFF: "write-off",
};

/** “收货”/“receipt”：接在“更正 … 的”与“the … of”里。 */
export function entryTypeNoun(entryType: string): Text {
  const noun = Object.hasOwn(TYPE_NOUNS_EN, entryType) ? TYPE_NOUNS_EN[entryType] : undefined;
  const name = entryTypeName(entryType);
  return { zh: name.zh, en: noun ?? `${name.en} entry` };
}

export const CORRECTED_BADGE: Text = { zh: "已更正", en: "Corrected" };

// ======================================================================================
// 每条的说明（按 source_type）
// ======================================================================================

// 取值以 app 里的代码为准：stock_imports.py、stock.py、counts.py、reservations.py、sale_commits.py、
// fulfilment.py、sku_merges.py、demo_resets.py。
const SOURCE_STOCK_IMPORT = "stock_import";
const SOURCE_RECEIPT = "receipt";
const SOURCE_ADJUSTMENT = "unavailable_adjustment";
const SOURCE_COUNT = "count";
const SOURCE_CORRECTION = "correction";
const SOURCE_RESERVATION = "reservation";
const SOURCE_SALE_COMMIT = "sale_commit";
const SOURCE_DISPATCH = "dispatch";
const SOURCE_REFUND_RESTOCK = "refund_restock";
const SOURCE_RETURN_RECEIPT = "return_receipt";
const SOURCE_SKU_MERGE = "sku_merge";
const SOURCE_DEMO_RESET = "demo_reset";

// 平台订单的单据引用：order_ref 加 :d:、:r:、:x: 再加单据 ID（app/domain/platform_events.py，各段里没有冒号）。
const PLATFORM_REF_PREFIXES = ["shp:", "tts:"];
const DOCUMENT_MARKS: Readonly<Record<string, string>> = {
  [SOURCE_DISPATCH]: ":d:",
  [SOURCE_REFUND_RESTOCK]: ":r:",
  [SOURCE_RETURN_RECEIPT]: ":x:",
};

/**
 * 发货、退款回库、退货验收的引用以 shp: 或 tts: 开头时，从最后一个 :d:、:r:、:x: 起去掉后面的，得到订单引用；
 * 找不到就不去。不是平台订单的为 null（照原文写单据）。
 */
export function platformOrderRef(sourceType: string, sourceRef: string): string | null {
  if (!PLATFORM_REF_PREFIXES.some((prefix) => sourceRef.startsWith(prefix))) return null;
  const mark = Object.hasOwn(DOCUMENT_MARKS, sourceType) ? DOCUMENT_MARKS[sourceType] : undefined;
  if (mark === undefined) return sourceRef;
  const at = sourceRef.lastIndexOf(mark);
  return at < 0 ? sourceRef : sourceRef.slice(0, at);
}

/** 一条的说明：文字，后面跟一个等宽显示的引用（没有为 null）。两样都没有时页面写长横线。 */
export interface EntryDescription {
  readonly text: Text | null;
  readonly code: string | null;
}

const IMPORTED_OPENING: Text = { zh: "导入期初", en: "Imported opening stock" };
const ORDER: Text = { zh: "订单", en: "Order" };
const DOCUMENT: Text = { zh: "单据", en: "Document" };

function joinParts(parts: readonly Text[]): Text | null {
  if (parts.length === 0) return null;
  return { zh: parts.map((part) => part.zh).join("，"), en: parts.map((part) => part.en).join(". ") };
}

function reasonAndNote(entry: LedgerEntry): Text[] {
  const parts: Text[] = [];
  if (entry.reasonCode !== null && entry.reasonCode !== "") parts.push(reasonName(entry.reasonCode));
  if (entry.note !== null && entry.note !== "") parts.push({ zh: entry.note, en: entry.note });
  return parts;
}

/** “更正 2026-12-28 09:20:58 的收货”；原来那条不在本页时“更正流水 led_…”。 */
export function correctsText(entry: LedgerEntry, onPage: ReadonlyMap<string, LedgerEntry>): Text | null {
  const target = entry.correctsEntryId ?? entry.sourceRef;
  if (target === null || target === "") return null;
  const original = onPage.get(target);
  if (original === undefined) return { zh: `更正流水 ${target}`, en: `Corrects entry ${target}` };
  const time = formatMyt(original.recordedAt) ?? original.recordedAt;
  const noun = entryTypeNoun(original.entryType);
  return { zh: `更正 ${time} 的${noun.zh}`, en: `Corrects the ${noun.en} of ${time}` };
}

/** 按 `source_type` 写说明；`onPage` 是这一页的流水（按 entry_id）。 */
export function describeEntry(entry: LedgerEntry, onPage: ReadonlyMap<string, LedgerEntry>): EntryDescription {
  const ref = entry.sourceRef;
  switch (entry.sourceType) {
    case SOURCE_STOCK_IMPORT:
      return { text: IMPORTED_OPENING, code: null };
    case SOURCE_RECEIPT:
    case SOURCE_ADJUSTMENT:
    case SOURCE_COUNT:
      return { text: joinParts(reasonAndNote(entry)), code: null };
    case SOURCE_CORRECTION: {
      const parts = reasonAndNote(entry);
      const corrects = correctsText(entry, onPage);
      if (corrects !== null) parts.push(corrects);
      return { text: joinParts(parts), code: null };
    }
    case SOURCE_RESERVATION:
    case SOURCE_SALE_COMMIT:
      return { text: ORDER, code: ref };
    case SOURCE_DISPATCH:
    case SOURCE_REFUND_RESTOCK:
    case SOURCE_RETURN_RECEIPT: {
      if (ref === null) return { text: null, code: null };
      const order = platformOrderRef(entry.sourceType, ref);
      return order === null ? { text: DOCUMENT, code: ref } : { text: ORDER, code: order };
    }
    case SOURCE_SKU_MERGE:
    case SOURCE_DEMO_RESET:
      return { text: entryTypeName(entry.entryType), code: null };
    default:
      return ref === null ? { text: null, code: null } : { text: DOCUMENT, code: ref };
  }
}

/** 按 entry_id 查本页的流水。 */
export function entriesById(entries: readonly LedgerEntry[]): Map<string, LedgerEntry> {
  return new Map(entries.map((entry) => [entry.entryId, entry]));
}

/** 本页里被更正过的：原流水的 entry_id → 更正那一条。 */
export function correctedOnPage(entries: readonly LedgerEntry[]): Map<string, LedgerEntry> {
  const map = new Map<string, LedgerEntry>();
  for (const entry of entries) {
    if (entry.correctsEntryId !== null) map.set(entry.correctsEntryId, entry);
  }
  return map;
}

/** 详情里的单据一格：“第 1 行”。 */
export function lineRefText(lineRef: string): Text {
  return /^\d+$/.test(lineRef) ? { zh: `第 ${lineRef} 行`, en: `Row ${lineRef}` } : { zh: `行 ${lineRef}`, en: `Row ${lineRef}` };
}

// ======================================================================================
// 给不给更正按钮（契约 §6.7 第 1 步；判定以服务端为准）
// ======================================================================================

/** 能更正的四种；期初另看池的状态。 */
export const CORRECTABLE_TYPES: readonly string[] = [RECEIPT, MARK_UNAVAILABLE, RESTORE_AVAILABLE, WRITE_OFF];

// 取值以 app/services/stock.py 为准。
const POOL_INITIALIZING = "initializing";

export interface CorrectContext {
  /** 池的 `status`；没读到为 null。 */
  readonly poolStatus: string | null;
  /** SKU 已合并；编码没读到、不知道时为 null（照常给，由服务端判）。 */
  readonly skuMerged: boolean | null;
  /** 本页里有更正它的那一条。 */
  readonly corrected: boolean;
}

/** 收货、标不可售、恢复可售、报损给；期初只在池还在 initializing 时给；已更正、已合并与其余类型不给。 */
export function canCorrect(entryType: string, context: CorrectContext): boolean {
  if (context.corrected || context.skuMerged === true) return false;
  if (CORRECTABLE_TYPES.includes(entryType)) return true;
  return entryType === OPENING_BALANCE && context.poolStatus === POOL_INITIALIZING;
}

// ======================================================================================
// 站内链接
// ======================================================================================

/** 更正按钮给出的网址：sku_id、entry_id 与 recorded_at（流水里的原文）。 */
export function correctionHref(entry: Pick<LedgerEntry, "skuId" | "entryId" | "recordedAt">): string {
  const params = new URLSearchParams({ sku_id: entry.skuId, entry_id: entry.entryId, recorded_at: entry.recordedAt });
  return `${pathFor("correctionNew")}?${params.toString()}`;
}

/** 更正成功与放弃之后回到这个 SKU 的流水：自己选起止，起点取原流水的 recorded_at、不填止。 */
export function ledgerFromEntry(entry: Pick<LedgerEntry, "skuId" | "recordedAt">): string {
  return ledgerHref({ skuId: entry.skuId, range: "custom", from: entry.recordedAt, to: null });
}

/** 收货与不可售表单、配额页上的看流水：带 sku_id，时间选最近 7 天（收货与不可售）或缺省。 */
export function skuLedgerHref(skuId: string, range: RangeKind = DEFAULT_RANGE): string {
  return ledgerHref({ skuId, range });
}

export function ledgerLinkText(skuCode: string): Text {
  return { zh: `看 ${skuCode} 的流水`, en: `View ledger of ${skuCode}` };
}

export const VIEW_LEDGER: Text = { zh: "看流水", en: "View ledger" };

/** 看库存和配额。 */
export function stockHref(skuId: string): string {
  return stockSkuHref(skuId);
}

// ======================================================================================
// 读：池与流水
// ======================================================================================

export type PoolIdResult = { readonly kind: "ok"; readonly poolId: string } | { readonly kind: "noPool" } | ReadFailure;

export function ledgerNotLoadedText(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有读到流水`, en: `${en}. The ledger was not loaded.` };
}

export function entryNotLoadedText(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有读到这条流水`, en: `${en}. This entry was not loaded.` };
}

function failedWith(answer: Answer, text: (base: Text) => Text): ReadFailure {
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: text(baseFailure(answer)), requestId: answer.requestId };
}

/** 池的列表取第一个（V1 每租户一个）。 */
export async function fetchPoolId(text: (base: Text) => Text, options: CallOptions = {}): Promise<PoolIdResult> {
  const answer = await request(POOLS_PATH, options);
  const pools = answer.kind === "success" ? readPools(answer.data) : null;
  if (pools === null) return failedWith(answer, text);
  const first = pools[0];
  return first === undefined ? { kind: "noPool" } : { kind: "ok", poolId: first.poolId };
}

export type LedgerResult =
  | { readonly kind: "ok"; readonly page: LedgerPage }
  /** 404 SKU_NOT_FOUND：没有这个 SKU。 */
  | { readonly kind: "skuNotFound" }
  | ReadFailure;

/** 一次 GET ledger 的回答。 */
export function ledgerResult(answer: Answer, text: (base: Text) => Text): LedgerResult {
  if (answer.kind === "business" && answer.error.code === "SKU_NOT_FOUND") return { kind: "skuNotFound" };
  const page = answer.kind === "success" ? readLedgerPage(answer.data) : null;
  return page === null ? failedWith(answer, text) : { kind: "ok", page };
}

export async function fetchLedger(path: string, text: (base: Text) => Text, options: CallOptions = {}): Promise<LedgerResult> {
  return ledgerResult(await request(path, options), text);
}

// --- 流水页的列表：换了 SKU 或读失败都不留旧内容，迟到的回答丢掉 ---

export type LedgerView =
  /** 还没读（还没选 SKU，或起止不对）。 */
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "ok"; readonly entries: readonly LedgerEntry[] }
  | { readonly kind: "skuNotFound" }
  | { readonly kind: "noPool" }
  | ReadFailure;

export interface LedgerListState {
  /** 第几次读：只收最近一次的回答。 */
  readonly seq: number;
  /** 这次读的筛选；翻页沿用它（起点不变）。 */
  readonly filter: LedgerFilter | null;
  readonly pager: Pager;
  readonly view: LedgerView;
}

/** 打开页面时：带着 sku_id、起止也对就是读取中（第 1 次读，页面接着去读），否则还没读。 */
export function openingList(query: LedgerQuery): LedgerListState {
  // 只看有没有 SKU 与起止的先后，不用时钟。
  const reads = resolveFilter(query, 0).kind === "ok";
  return { seq: 1, filter: null, pager: firstPage(), view: reads ? { kind: "loading" } : { kind: "idle" } };
}

/** 点查看流水、翻页或重试：换成这份筛选与这一页，清掉旧内容；`seq` 由页面给，只收这一次的回答。 */
export function startLedgerLoad(filter: LedgerFilter, pager: Pager, seq: number): LedgerListState {
  return { seq, filter, pager, view: { kind: "loading" } };
}

/** 清掉列表（没有这个编码时不留上一个 SKU 的流水）；在路上的回答随之作废。 */
export function clearLedger(seq: number): LedgerListState {
  return { seq, filter: null, pager: firstPage(), view: { kind: "idle" } };
}

export type LedgerLoadResult = LedgerResult | { readonly kind: "noPool" };

/** 第 `seq` 次（按 `filter`）读得到回答；不是最近一次的丢掉。读到时算出下一页。 */
export function ledgerArrived(
  state: LedgerListState,
  seq: number,
  filter: LedgerFilter,
  result: LedgerLoadResult,
): LedgerListState {
  if (seq !== state.seq) return state;
  if (result.kind !== "ok") return { ...state, filter, view: result };
  const page = { items: result.page.entries, next_cursor: result.page.nextCursor };
  return {
    ...state,
    filter,
    pager: loaded(state.pager, currentAfter(state.pager), page),
    view: { kind: "ok", entries: result.page.entries },
  };
}

// --- 流水页上面的 SKU：按 ids 读编码、名称与合并到哪里 ---

export type SkuHead =
  | { readonly kind: "none" }
  | { readonly kind: "loading" }
  | {
      readonly kind: "ok";
      readonly code: string;
      readonly name: string;
      readonly mergedIntoId: string | null;
      /** 合并到的 SKU 的编码；没读到为 null（写 ID）。 */
      readonly mergedCode: string | null;
    }
  /** 按 ids 读到了，而里面没有这个 SKU。 */
  | { readonly kind: "absent" }
  /** 编码没读到：先写 ID，给重试，流水照样显示。 */
  | { readonly kind: "failed"; readonly requestId: string | null };

export function skuHeadFrom(result: SkusResult, skuId: string): SkuHead {
  if (result.kind !== "ok") return { kind: "failed", requestId: result.requestId };
  const sku = result.skus.get(skuId);
  if (sku === undefined) return { kind: "absent" };
  const mergedIntoId = sku.mergedIntoSkuId;
  const mergedCode = mergedIntoId === null ? null : (result.skus.get(mergedIntoId)?.skuCode ?? null);
  return { kind: "ok", code: sku.skuCode, name: sku.name, mergedIntoId, mergedCode };
}

/** 合并到的 SKU 另读到编码之后补上。 */
export function withMergedCode(head: SkuHead, result: SkusResult): SkuHead {
  if (head.kind !== "ok" || head.mergedIntoId === null || result.kind !== "ok") return head;
  return { ...head, mergedCode: result.skus.get(head.mergedIntoId)?.skuCode ?? head.mergedCode };
}

/** 给 canCorrect 的 skuMerged：没读到、不知道为 null。 */
export function skuMerged(head: SkuHead): boolean | null {
  return head.kind === "ok" ? head.mergedIntoId !== null : null;
}

/**
 * 点查看流水时不用再查的 sku_id：SkuPicker 刚查到的（它只在输入框还是那个编码时给）；或输入框里还是打开时填进去的
 * 编码（读不到时是 ID）。其余为 null，页面按编码查一次。
 */
export function knownSkuId(
  inputCode: string,
  picked: { readonly sku_id: string } | null,
  head: SkuHead,
  skuId: string | null,
): string | null {
  if (picked !== null) return picked.sku_id;
  if (skuId === null) return null;
  return inputCode === skuInputText(head, skuId) ? skuId : null;
}

/** 输入框里填的：编码，读不到写 ID。 */
export function skuInputText(head: SkuHead, skuId: string): string {
  return head.kind === "ok" ? head.code : skuId;
}

export const SKU_CODE_NOT_LOADED: Text = {
  zh: "SKU 编码没有读到，先显示 ID",
  en: "The SKU code was not loaded. Showing the ID for now.",
};

export const NO_SUCH_CODE: Text = {
  zh: "没有 SKU 现在用这个编码。改掉的旧编码查不到。",
  en: "No SKU uses this code now. Old codes that were changed cannot be found.",
};

export const NO_SUCH_SKU: Text = { zh: "没有这个 SKU。", en: "This SKU does not exist." };

export function mergedNotice(target: string): { readonly title: Text; readonly detail: Text } {
  return {
    title: { zh: `这个 SKU 已合并到 ${target}`, en: `This SKU was merged into ${target}` },
    detail: { zh: "下面是合并之前的流水。", en: "Below are the entries from before the merge." },
  };
}

// ======================================================================================
// 更正页：从流水里找到原来那条
// ======================================================================================

export interface CorrectionQuery {
  readonly skuId: string;
  readonly entryId: string;
  /** 流水里的原文，读流水时作 `from`。 */
  readonly recordedAt: string;
}

/** 三项缺一或格式不对为 null（写没有找到要更正的流水）。 */
export function readCorrectionQuery(search: string): CorrectionQuery | null {
  const params = new URLSearchParams(search);
  const skuId = readId(params.get("sku_id"));
  const entryId = readId(params.get("entry_id"));
  const recordedAt = readTime(params.get("recorded_at"));
  if (skuId === null || entryId === null || recordedAt === null) return null;
  return { skuId, entryId, recordedAt };
}

/** 打开时读一次：`from` 取 recorded_at，只读一页 50 条。 */
export const CORRECTION_LOOKUP_LIMIT = 50;

export function correctionLookupPath(poolId: string, query: CorrectionQuery): string {
  const params = new URLSearchParams({
    pool_id: poolId,
    sku_id: query.skuId,
    from: query.recordedAt,
    limit: String(CORRECTION_LOOKUP_LIMIT),
  });
  return `${LEDGER_PATH}?${params.toString()}`;
}

/** 打开时就看得出来、不显示表单的三种。 */
export type OpenBlock = "entry_type" | "pool_live" | "already_corrected";

export type CorrectionTarget =
  | { readonly kind: "notFound" }
  | { readonly kind: "blocked"; readonly reason: OpenBlock; readonly entry: LedgerEntry }
  /** 原流水是期初而池的状态还没读到（或读失败）：先读池。 */
  | { readonly kind: "needPool"; readonly entry: LedgerEntry }
  | { readonly kind: "ready"; readonly entry: LedgerEntry };

/**
 * 网址三项缺一或格式不对、流水里找不到为 notFound；这一页里已有更正它的那条、类型不能更正、期初而池已 live
 * 都在打开时写明。SKU 已合并的不在这里判（服务端会答 superseded）。
 */
export function correctionTarget(
  query: CorrectionQuery | null,
  entries: readonly LedgerEntry[],
  poolStatus: string | null,
): CorrectionTarget {
  if (query === null) return { kind: "notFound" };
  const entry = entries.find((candidate) => candidate.entryId === query.entryId && candidate.skuId === query.skuId);
  if (entry === undefined) return { kind: "notFound" };
  if (entries.some((candidate) => candidate.correctsEntryId === entry.entryId)) {
    return { kind: "blocked", reason: "already_corrected", entry };
  }
  if (entry.entryType === OPENING_BALANCE) {
    if (poolStatus === null) return { kind: "needPool", entry };
    return poolStatus === POOL_INITIALIZING ? { kind: "ready", entry } : { kind: "blocked", reason: "pool_live", entry };
  }
  if (!CORRECTABLE_TYPES.includes(entry.entryType)) return { kind: "blocked", reason: "entry_type", entry };
  return { kind: "ready", entry };
}

export const NOT_FOUND_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "没有找到要更正的流水", en: "The entry to correct was not found" },
  detail: { zh: "请从流水里点“更正”进来。", en: "Open the ledger and choose “Correct” on an entry." },
};

// ======================================================================================
// 更正页：表单、正文与预览
// ======================================================================================

export interface CorrectionForm {
  /** 原因的代码；没选为空串。 */
  readonly reason: string;
  readonly note: string;
}

export const EMPTY_CORRECTION_FORM: CorrectionForm = { reason: "", note: "" };

export interface CorrectionCheck {
  readonly reason: boolean;
  readonly note: NoteProblem | null;
  readonly ok: boolean;
}

/** 原因必选；选其他时备注必填；备注的长度与字符同收货与不可售（CORE-TASK-139）。 */
export function checkCorrection(form: CorrectionForm): CorrectionCheck {
  const reason = form.reason === "";
  const note = checkReason(form.note);
  let noteProblem: NoteProblem | null = null;
  if (!note.ok) noteProblem = note.error === REASON_TOO_LONG ? "tooLong" : "control";
  else if (form.reason === OTHER_REASON && note.value === null) noteProblem = "otherNeedsNote";
  return { reason, note: noteProblem, ok: !reason && noteProblem === null };
}

/** `POST /api/v1/admin/corrections`（契约 §6.7）：只带 entry_id、reason_code 与填了的 note。 */
export interface CorrectionBody {
  readonly entry_id: string;
  readonly reason_code: string;
  readonly note?: string;
}

export type CorrectionBodyResult =
  | { readonly kind: "invalid"; readonly check: CorrectionCheck }
  | { readonly kind: "ready"; readonly body: CorrectionBody };

export function buildCorrectionBody(entryId: string, form: CorrectionForm): CorrectionBodyResult {
  const check = checkCorrection(form);
  if (!check.ok) return { kind: "invalid", check };
  const note = checkReason(form.note);
  return {
    kind: "ready",
    body: { entry_id: entryId, reason_code: form.reason, ...(note.ok && note.value !== null ? { note: note.value } : {}) },
  };
}

/** 更正没有页面生成的业务引用（entry_id 就是）；结果未知时可以放弃（放弃后回到流水）。 */
export const CORRECTION_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };

export async function postCorrection(body: CorrectionBody, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  const token = currentSession()?.csrfToken;
  return request(CORRECTIONS_PATH, {
    ...options,
    method: "POST",
    body,
    idempotencyKey,
    ...(token === undefined ? {} : { csrfToken: token }),
  });
}

/** 右边一行：现在与更正之后。 */
export interface PreviewRow {
  readonly label: Text;
  readonly now: number;
  readonly after: number;
  /** 变了的标粗。 */
  readonly changed: boolean;
}

export const AVAILABLE_LABEL: Text = { zh: "可用", en: "Available" };

/** 可用 = 账面 − 已预留 − 不可售；更正之后的四个量各减去原流水的增量。只是预览，判定以服务端为准。 */
export function correctionPreview(balance: Balance, entry: Pick<LedgerEntry, "deltas">): PreviewRow[] {
  const now: Quantities = {
    stockBalance: balance.stockBalance,
    reserved: balance.reserved,
    unavailable: balance.unavailable,
    paidPendingDispatch: balance.paidPendingDispatch,
  };
  const rows = QUANTITY_NAMES.map((name): PreviewRow => {
    const delta = entry.deltas[name];
    return { label: QUANTITY_LABELS[name], now: now[name], after: now[name] - delta, changed: delta !== 0 };
  });
  const availableDelta = entry.deltas.stockBalance - entry.deltas.reserved - entry.deltas.unavailable;
  rows.push({
    label: AVAILABLE_LABEL,
    now: balance.available,
    after: balance.available - availableDelta,
    changed: availableDelta !== 0,
  });
  return rows;
}

/** 要更正的这一条里的“变动”：“账面 +24”，只写变了的量。 */
export function changeSummary(entry: LedgerEntry): { readonly label: Text; readonly delta: string }[] {
  return changedQuantities(entry).map((name) => ({ label: QUANTITY_LABELS[name], delta: deltaText(entry.deltas[name]) }));
}

const ONCE: Text = {
  zh: "一条流水只能更正一次，更正本身不能再更正。",
  en: "An entry can be corrected only once, and a correction cannot be corrected.",
};

/** 表单下面那句：按原流水的类型写怎么重记。 */
export function redoHint(entryType: string): Text {
  switch (entryType) {
    case RECEIPT:
      return {
        zh: `${ONCE.zh}件数录错的，更正之后重新收一次正确的数。`,
        en: `${ONCE.en} If the quantity was wrong, record the receipt again afterwards with the right number.`,
      };
    case MARK_UNAVAILABLE:
    case RESTORE_AVAILABLE:
    case WRITE_OFF:
      return {
        zh: `${ONCE.zh}要重新记的，更正之后到不可售与报损重新记一笔。`,
        en: `${ONCE.en} To record it again, add a new entry on the Unavailable stock page afterwards.`,
      };
    case OPENING_BALANCE:
      return {
        zh: `${ONCE.zh}要重新记的，更正之后重新导入期初。`,
        en: `${ONCE.en} To record it again, import the opening stock again afterwards.`,
      };
    default:
      return ONCE;
  }
}

/** 打开时就挡下的三种：写明原因，不显示表单。 */
export function openBlockNotice(reason: OpenBlock): BlockNotice {
  switch (reason) {
    case "already_corrected":
      return {
        title: { zh: "这条已经被更正过", en: "This entry was already corrected" },
        detail: { zh: "一条流水只能更正一次。", en: "An entry can be corrected only once." },
        next: { kind: "ledger", label: VIEW_THIS_LEDGER },
      };
    case "pool_live":
      return {
        title: {
          zh: "库存池已上线，期初不能再更正",
          en: "The stock pool is live, so opening stock can no longer be corrected",
        },
        detail: COUNT_IF_WRONG,
        next: { kind: "count" },
      };
    case "entry_type":
      return ENTRY_TYPE_NOTICE;
  }
}

// ======================================================================================
// 更正页：回答
// ======================================================================================

export interface CorrectionResult {
  readonly documentId: string;
  readonly correctedEntryId: string;
  readonly entry: LedgerEntry;
}

/** 201 的 `data`（`document_id`、`corrected_entry_id`、`entry`）；形状不对为 null。 */
export function readCorrectionResult(data: unknown): CorrectionResult | null {
  if (!isRecord(data) || !isText(data.document_id) || !isText(data.corrected_entry_id)) return null;
  const entry = readEntry(data.entry);
  return entry === null ? null : { documentId: data.document_id, correctedEntryId: data.corrected_entry_id, entry };
}

/** 下一步：链到流水（文字随情形），或去盘点（链接由 CORE-TASK-140 接上，这里只有说明里的文字）。 */
export type NextStep = { readonly kind: "ledger"; readonly label: Text } | { readonly kind: "count" } | { readonly kind: "none" };

export interface BlockNotice {
  readonly title: Text;
  readonly detail: Text;
  readonly next: NextStep;
}

export interface Figure {
  readonly label: Text;
  readonly value: number;
}

/** 被拒而要换掉表单的：ENTRY_NOT_CORRECTABLE 的四种 reason、CORRECTION_BREAKS_INVARIANTS。 */
export type Block =
  | {
      readonly kind: "notCorrectable";
      readonly reason: "already_corrected" | "superseded" | "pool_live" | "entry_type" | "other";
      readonly requestId: string | null;
    }
  | {
      readonly kind: "breaks";
      readonly shortfall: number | null;
      readonly figures: readonly Figure[];
      readonly requestId: string | null;
    };

const VIEW_THIS_LEDGER: Text = { zh: "看这个 SKU 的流水", en: "View ledger of this SKU" };
const BACK_TO_LEDGER: Text = { zh: "返回流水", en: "Back to ledger" };
const COUNT_IF_WRONG: Text = { zh: "数不对的话，盘点这个 SKU。", en: "If the number is wrong, count this SKU." };

const ENTRY_TYPE_NOTICE: BlockNotice = {
  title: { zh: "这类流水不能更正", en: "This type of entry cannot be corrected" },
  detail: {
    zh: "销售和退货按订单处理；盘点、合并和更正错了，重新盘点。",
    en: "Sales and returns are handled through the order. For counts, merges and corrections, do a new count.",
  },
  next: { kind: "ledger", label: BACK_TO_LEDGER },
};

function shortText(shortfall: number | null): Text {
  if (shortfall === null) return { zh: "没有更正：冲掉之后会不够", en: "Not corrected: stock would be short" };
  return {
    zh: `没有更正：冲掉之后差 ${String(shortfall)} 件`,
    en: `Not corrected: stock would be ${String(shortfall)} short`,
  };
}

/** 被拒后换掉表单时写什么、下一步是什么。 */
export function blockNotice(block: Block): BlockNotice {
  if (block.kind === "breaks") {
    return {
      title: shortText(block.shortfall),
      detail: {
        zh: "这条之后的变动已经用到了这些件数。请盘点这个 SKU，按实物改账面。",
        en: "Later changes have already used these units. Count this SKU and set the book balance to what is really there.",
      },
      next: { kind: "count" },
    };
  }
  switch (block.reason) {
    case "already_corrected":
      return {
        title: { zh: "没有更正：这条已经被更正过", en: "Not corrected: this entry was already corrected" },
        detail: { zh: "一条流水只能更正一次。", en: "An entry can be corrected only once." },
        next: { kind: "ledger", label: VIEW_THIS_LEDGER },
      };
    case "superseded":
      return {
        title: { zh: "没有更正：这条之后账面已经重新对过", en: "Not corrected: the balance has been checked since this entry" },
        detail: {
          zh: "盘点或合并时已按当时的实数定了账，再冲一次就会算两遍。现在的数还不对，就再盘点一次。",
          en: "A count or merge has already set the balance to the real number, so a correction would count the mistake twice. If the number is still wrong, do another count.",
        },
        next: { kind: "count" },
      };
    case "pool_live":
      return {
        title: {
          zh: "没有更正：库存池已上线，期初不能再更正",
          en: "Not corrected: the stock pool is live, so opening stock can no longer be corrected",
        },
        detail: COUNT_IF_WRONG,
        next: { kind: "count" },
      };
    case "entry_type":
      return ENTRY_TYPE_NOTICE;
    case "other": {
      const base = errorText("ENTRY_NOT_CORRECTABLE");
      return { title: base, detail: COUNT_IF_WRONG, next: { kind: "ledger", label: BACK_TO_LEDGER } };
    }
  }
}

function breaksFigures(details: Record<string, unknown>): Figure[] {
  const figures: Figure[] = [];
  for (const name of QUANTITY_NAMES) {
    const value = details[QUANTITY_KEYS[name]];
    if (isInt(value)) figures.push({ label: QUANTITY_LABELS[name], value });
  }
  return figures;
}

type NotCorrectableReason = Extract<Block, { kind: "notCorrectable" }>["reason"];
const NOT_CORRECTABLE_REASONS: readonly NotCorrectableReason[] = ["already_corrected", "superseded", "pool_live", "entry_type"];

function notCorrectableReason(details: unknown): NotCorrectableReason {
  const reason = isRecord(details) ? details.reason : null;
  return NOT_CORRECTABLE_REASONS.find((known) => known === reason) ?? "other";
}

/** 成功后回到流水时上面那条提示。 */
export interface CorrectedNotice {
  readonly skuId: string;
  readonly originalType: string;
  readonly originalRecordedAt: string;
  /** 带重放标记、或回答是 200 而不是 201：之前已更正成功。 */
  readonly replayed: boolean;
  /** 回答的 entry；读不出为 null。 */
  readonly entry: LedgerEntry | null;
}

export type CorrectionStep =
  | { readonly kind: "done"; readonly notice: CorrectedNotice }
  | { readonly kind: "blocked"; readonly block: Block }
  /** ENTRY_NOT_FOUND：同没有找到。 */
  | { readonly kind: "notFound" }
  /** 其余确定没有生效的：表单上方写原因，填的内容保留。 */
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text; readonly requestId: string | null }
  /** 进行中与结果未知：看提交键的阶段。 */
  | { readonly kind: "none" };

/** 确定没有生效：原因加“没有更正”。 */
export function notCorrectedText(base: Text): Text {
  return {
    zh: `${base.zh.replace(/[。：:]+$/, "")}，没有更正`,
    en: `${base.en.replace(/[.。]+$/, "")}. Nothing was corrected.`,
  };
}

const RATE_LIMITED: Text = { zh: "请求太频繁", en: "Too many requests" };

function rawDetail(error: ApiError): Text {
  const raw = error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`;
  return { zh: raw, en: raw };
}

/** 得到一次回答之后怎么办。`original` 是要更正的那一条。 */
export function correctionStep(original: LedgerEntry, answer: Answer): CorrectionStep {
  switch (answer.kind) {
    case "success": {
      const result = readCorrectionResult(answer.data);
      return {
        kind: "done",
        notice: {
          skuId: original.skuId,
          originalType: original.entryType,
          originalRecordedAt: original.recordedAt,
          replayed: answer.replayed || answer.status === 200,
          entry: result?.entry ?? null,
        },
      };
    }
    case "business": {
      const { error, requestId } = answer;
      switch (error.code) {
        case "ENTRY_NOT_CORRECTABLE":
          return { kind: "blocked", block: { kind: "notCorrectable", reason: notCorrectableReason(error.details), requestId } };
        case "CORRECTION_BREAKS_INVARIANTS": {
          const details: Record<string, unknown> = isRecord(error.details) ? error.details : {};
          const shortfall = isInt(details.shortfall) ? details.shortfall : null;
          return { kind: "blocked", block: { kind: "breaks", shortfall, figures: breaksFigures(details), requestId } };
        }
        case "ENTRY_NOT_FOUND":
          return { kind: "notFound" };
        case "INVALID_REQUEST":
          return { kind: "rejected", title: notCorrectedText(errorText(error.code)), detail: rawDetail(error), requestId };
        default:
          return { kind: "rejected", title: notCorrectedText(errorText(error.code)), detail: ENTRIES_KEPT, requestId };
      }
    }
    case "notApplied": {
      const base = answer.code === "RATE_LIMITED" ? RATE_LIMITED : SERVICE_UNAVAILABLE;
      return { kind: "rejected", title: notCorrectedText(base), detail: ENTRIES_KEPT, requestId: answer.requestId };
    }
    case "session": {
      const title = errorText(answer.status === 401 ? "not_authenticated" : answer.detail);
      return { kind: "rejected", title, detail: ENTRIES_KEPT, requestId: answer.requestId };
    }
    case "inProgress":
    case "unknown":
      return { kind: "none" };
  }
}

export const CORRECTION_UNKNOWN: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "不知道有没有更正", en: "We do not know if the entry was corrected" },
  detail: {
    zh: "用同一提交重试是安全的：已经更正就显示当时的结果，没有更正就执行一次。",
    en: "Retrying the same submission is safe. If it was corrected, you see that result. If not, it runs once.",
  },
};

export const CORRECTION_DISCARD_HINT: Text = {
  zh: "放弃后回到流水，看有没有多出一条更正。",
  en: "If you discard it, you go back to the ledger. Check whether a correction was added.",
};

// ======================================================================================
// 成功后的提示：更正页跳转前放进去，流水页打开时取走并清空（只在内存里，刷新后就没有了）
// ======================================================================================

let pendingNotice: CorrectedNotice | null = null;

export function putCorrectedNotice(notice: CorrectedNotice): void {
  pendingNotice = notice;
}

/** 只看不取：只在 sku_id 相同时给。页面在初始状态里用它，打开之后再 `clearCorrectedNotice`。 */
export function peekCorrectedNotice(skuId: string | null): CorrectedNotice | null {
  return pendingNotice !== null && pendingNotice.skuId === skuId ? pendingNotice : null;
}

export function clearCorrectedNotice(): void {
  pendingNotice = null;
}

/** 取走并清空；只在 sku_id 相同时给。 */
export function takeCorrectedNotice(skuId: string | null): CorrectedNotice | null {
  const notice = peekCorrectedNotice(skuId);
  clearCorrectedNotice();
  return notice;
}

export interface NoticeLink {
  readonly label: Text;
  readonly href: string;
}

export interface CorrectedNoticeView {
  readonly kind: "success" | "info";
  readonly title: Text;
  readonly detail: Text | null;
  readonly link: NoticeLink | null;
}

/** 收货给去收货，三种不可售给去不可售与报损，期初给去导入期初。 */
export function redoLink(entryType: string): NoticeLink | null {
  switch (entryType) {
    case RECEIPT:
      return { label: { zh: "去收货", en: "Go to receiving" }, href: receiptHref() };
    case MARK_UNAVAILABLE:
    case RESTORE_AVAILABLE:
    case WRITE_OFF:
      return { label: { zh: "去不可售与报损", en: "Go to unavailable stock" }, href: adjustmentHref() };
    case OPENING_BALANCE:
      return { label: { zh: "去导入期初", en: "Go to opening stock import" }, href: stockImportNewHref() };
    default:
      return null;
  }
}

function redoSentence(entryType: string): Text | null {
  switch (entryType) {
    case RECEIPT:
      return {
        zh: "件数录错的，重新收一次正确的数。",
        en: "If the quantity was wrong, record the receipt again with the right number.",
      };
    case MARK_UNAVAILABLE:
    case RESTORE_AVAILABLE:
    case WRITE_OFF:
      return {
        zh: "要重新记的，到不可售与报损重新记一笔。",
        en: "To record it again, add a new entry on the Unavailable stock page.",
      };
    case OPENING_BALANCE:
      return { zh: "要重新记的，重新导入期初。", en: "To record it again, import the opening stock again." };
    default:
      return null;
  }
}

/** “账面减了 24 件，现在是 142。”：只写账面与不可售里变了的（冲掉报损时两个都写）。 */
export function changeSentences(entry: LedgerEntry): Text[] {
  const sentences: Text[] = [];
  for (const name of ["stockBalance", "unavailable"] as const) {
    const delta = entry.deltas[name];
    if (delta === 0) continue;
    const label = QUANTITY_LABELS[name];
    const after = String(entry.after[name]);
    const n = Math.abs(delta);
    sentences.push(
      delta < 0
        ? { zh: `${label.zh}减了 ${String(n)} 件，现在是 ${after}。`, en: `${label.en} went down by ${String(n)} to ${after}.` }
        : { zh: `${label.zh}加了 ${String(n)} 件，现在是 ${after}。`, en: `${label.en} went up by ${String(n)} to ${after}.` },
    );
  }
  return sentences;
}

export function correctedNoticeView(notice: CorrectedNotice): CorrectedNoticeView {
  if (notice.replayed) {
    return {
      kind: "info",
      title: { zh: "这条流水之前已更正成功", en: "This entry had already been corrected successfully" },
      detail: { zh: "没有再冲一遍。", en: "It was not cancelled a second time." },
      link: null,
    };
  }
  const time = formatMyt(notice.originalRecordedAt) ?? notice.originalRecordedAt;
  const noun = entryTypeNoun(notice.originalType);
  const parts = [...(notice.entry === null ? [] : changeSentences(notice.entry))];
  const redo = redoSentence(notice.originalType);
  if (redo !== null) parts.push(redo);
  return {
    kind: "success",
    title: { zh: `已更正 ${time} 的${noun.zh}`, en: `Corrected the ${noun.en} of ${time}` },
    detail: parts.length === 0 ? null : { zh: parts.map((p) => p.zh).join(""), en: parts.map((p) => p.en).join(" ") },
    link: redoLink(notice.originalType),
  };
}
