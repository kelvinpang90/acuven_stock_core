// 盘点（docs/ADMIN_FRONTEND.md 第 2.2 节“盘点”一行，第 4.2、4.3、4.5 节；契约 §6.6、§8.3 的 INBOX_NOT_DRAINED；
// PLATFORM_CHANNELS 第 6.3 节）：开单（POST counts）、盘点单列表（CORE-TASK-157 的 GET counts?pool_id=&status=&after=&limit=）
// 与查询串互转、读一张单（GET counts/{count_id}）、分次提交点到的数（POST counts/{count_id}/submit），都在 /api/v1/admin 下。
// 填点到的数的行、浏览器里的检查、正文、回答的归类、标到行上的错误、已提交的 SKU 表（账上的数由点到的减去回答里的
// d_shelf、d_u 得出）与两页的状态都是导出的纯函数（counts.test.ts），页面只接线。
// 确认与取消（CORE-TASK-177；POST counts/{count_id}/confirm 与 cancel；第 4.2、4.3 节，契约 §6.6）：原因与备注的检查、正文、
// 确认前对话框里会改几个 SKU、回答的归类（COUNT_STALE、COUNT_BELOW_COMMITMENTS、count_has_no_lines、STATE_CONFLICT）、
// 三样操作互相挡、确认后看流水的链接，同样是纯函数。
// 文字返回中英两份（Text），不返回选好语言的字符串。

import { skuCodeInput } from "../components/form";
import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { pageParams, type Page } from "../lib/paging";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import { isLocked, type SubmissionConfig, type SubmissionState } from "../lib/submission";
import { CODE_FORMAT, CODE_REQUIRED, REASON_TOO_LONG, checkReason, type Sku } from "./catalog";
import { ledgerLinkText, skuLedgerHref } from "./ledger";
import { SERVICE_UNAVAILABLE, currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import { baseFailure, type ReadFailure } from "./stock";
import { codeKey, isLive, type PoolResult, type SkuCodes } from "./stockImports";
import {
  ENTRIES_KEPT,
  LEDGER_SKUS_MAX,
  OTHER_REASON,
  REASON_CODES,
  enrichLineSku,
  type CodeLookup,
  type LineLookup,
  type LineMark,
  type LineMarks,
  type LineSku,
  type NoteProblem,
} from "./stockOps";

export const COUNTS_PATH = "/api/v1/admin/counts";

export function countPath(countId: string): string {
  return `${COUNTS_PATH}/${encodeURIComponent(countId)}`;
}

export function countSubmitPath(countId: string): string {
  return `${countPath(countId)}/submit`;
}

export function countConfirmPath(countId: string): string {
  return `${countPath(countId)}/confirm`;
}

export function countCancelPath(countId: string): string {
  return `${countPath(countId)}/cancel`;
}

/** 一张单最多 100 个 SKU，一次提交 1 到 100 行；两项件数都是 0 到 1000000（契约 §6.6）。 */
export const MAX_ROWS = 100;
export const COUNT_MAX = 1_000_000;

// --- 小工具 ---

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/** 没有这个键与 null 一样当作没有；有而不是文本的为 undefined（形状不对）。 */
function optionalText(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${String(n)} ${many}`;
}

function skusEn(n: number): string {
  return plural(n, "SKU", "SKUs");
}

function stripEnd(en: string): string {
  return en.replace(/[.。]+$/, "");
}

// ======================================================================================
// 站内路径与列表的查询串
// ======================================================================================

/** 盘点单的三种状态（app/services/counts.py）。 */
export const COUNT_STATUSES = ["open", "confirmed", "cancelled"] as const;
export type CountStatus = (typeof COUNT_STATUSES)[number];
/** 列表的状态下拉：三种状态加全部；缺省未确认。 */
export const STATUS_FILTERS = ["open", "confirmed", "cancelled", "all"] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];
export const DEFAULT_STATUS_FILTER: StatusFilter = "open";

function isStatusFilter(value: string | null): value is StatusFilter {
  return value !== null && (STATUS_FILTERS as readonly string[]).includes(value);
}

/** 查询串里的 `status`：不认得的与没有的都当作缺省的未确认。 */
export function readStatusFilter(search: string): StatusFilter {
  const value = new URLSearchParams(search).get("status");
  return isStatusFilter(value) ? value : DEFAULT_STATUS_FILTER;
}

/** 盘点页的地址：缺省的未确认不写进查询串。 */
export function countNewHref(filter: StatusFilter = DEFAULT_STATUS_FILTER): string {
  const base = pathFor("countNew");
  return filter === DEFAULT_STATUS_FILTER ? base : `${base}?${new URLSearchParams({ status: filter }).toString()}`;
}

export function countHref(countId: string): string {
  return pathFor("count", { count_id: countId });
}

/** 列表请求的 `status`：全部时不带。 */
export function listStatus(filter: StatusFilter): CountStatus | null {
  return filter === "all" ? null : filter;
}

/** `GET counts?pool_id=&status=&after=&limit=`；第一页不带 `after`。 */
export function countsListPath(poolId: string, filter: StatusFilter, after: string | null): string {
  const params = new URLSearchParams({ pool_id: poolId });
  const status = listStatus(filter);
  if (status !== null) params.set("status", status);
  return `${COUNTS_PATH}?${pageParams(after, params).toString()}`;
}

export const STATUS_FILTER_LABELS: Readonly<Record<StatusFilter, Text>> = {
  open: { zh: "未确认", en: "Not confirmed" },
  confirmed: { zh: "已确认", en: "Confirmed" },
  cancelled: { zh: "已取消", en: "Cancelled" },
  all: { zh: "全部状态", en: "All statuses" },
};

export type StatusTone = "warning" | "success" | "info";

/** 标题旁与列表里的状态；认不得的写原文。 */
export function countStatusLabel(status: string): { readonly text: Text; readonly tone: StatusTone } {
  switch (status) {
    case "open":
      return { text: STATUS_FILTER_LABELS.open, tone: "warning" };
    case "confirmed":
      return { text: STATUS_FILTER_LABELS.confirmed, tone: "success" };
    case "cancelled":
      return { text: STATUS_FILTER_LABELS.cancelled, tone: "info" };
    default:
      return { text: { zh: status, en: status }, tone: "info" };
  }
}

/** 列表没有项时：缺省的未确认、全部、换了别的状态各一句。 */
export function emptyListText(filter: StatusFilter): Text {
  switch (filter) {
    case "open":
      return { zh: "没有未确认的盘点单。", en: "No unconfirmed counts." };
    case "all":
      return { zh: "还没有盘点单。", en: "No counts yet." };
    case "confirmed":
    case "cancelled":
      return { zh: "没有这种状态的盘点单。", en: "No counts with this status." };
  }
}

// ======================================================================================
// 盘点单的表示（契约 §6.6；app/services/counts.py 的 count_representation）
// ======================================================================================

export interface CountLine {
  readonly skuId: string;
  readonly shelfCount: number;
  readonly unsellableCount: number;
  readonly dShelf: number;
  readonly dU: number;
  readonly submittedAt: string;
}

export interface StockCount {
  readonly countId: string;
  readonly countRef: string;
  readonly poolId: string;
  /** `open`、`confirmed` 或 `cancelled`；认不得的照原文留着。 */
  readonly status: string;
  readonly note: string | null;
  readonly createdAt: string;
  readonly confirmedAt: string | null;
  /** 确认的原因代码与备注，确认后才有。 */
  readonly reasonCode: string | null;
  readonly confirmNote: string | null;
  readonly cancelledAt: string | null;
  /** 按 `sku_id` 升序。 */
  readonly lines: readonly CountLine[];
}

function readLine(value: unknown): CountLine | null {
  if (!isRecord(value)) return null;
  const { sku_id, shelf_count, unsellable_count, d_shelf, d_u, submitted_at } = value;
  if (!isText(sku_id) || !isInt(shelf_count) || !isInt(unsellable_count)) return null;
  if (!isInt(d_shelf) || !isInt(d_u) || !isText(submitted_at)) return null;
  return { skuId: sku_id, shelfCount: shelf_count, unsellableCount: unsellable_count, dShelf: d_shelf, dU: d_u, submittedAt: submitted_at };
}

/** 盘点单的表示；形状不对为 null。快照不读：账上的数由点到的减去差得出。 */
export function readCount(value: unknown): StockCount | null {
  if (!isRecord(value) || !Array.isArray(value.lines)) return null;
  const { count_id, count_ref, pool_id, status, created_at } = value;
  if (!isText(count_id) || !isText(count_ref) || !isText(pool_id) || !isText(status) || !isText(created_at)) return null;
  const note = optionalText(value.note);
  const confirmedAt = optionalText(value.confirmed_at);
  const cancelledAt = optionalText(value.cancelled_at);
  const reasonCode = optionalText(value.reason_code);
  const confirmNote = optionalText(value.confirm_note);
  if (note === undefined || confirmedAt === undefined || cancelledAt === undefined) return null;
  if (reasonCode === undefined || confirmNote === undefined) return null;
  const lines: CountLine[] = [];
  for (const raw of value.lines) {
    const line = readLine(raw);
    if (line === null) return null;
    lines.push(line);
  }
  return {
    countId: count_id,
    countRef: count_ref,
    poolId: pool_id,
    status,
    note: note === "" ? null : note,
    createdAt: created_at,
    confirmedAt,
    reasonCode: reasonCode === "" ? null : reasonCode,
    confirmNote: confirmNote === "" ? null : confirmNote,
    cancelledAt,
    lines,
  };
}

/** 列表一页：`data.items` 与 `next_cursor`；形状不对为 null。 */
export function readCountsPage(data: unknown): Page<StockCount> | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const cursor = data.next_cursor;
  if (cursor !== null && typeof cursor !== "string") return null;
  const items: StockCount[] = [];
  for (const raw of data.items) {
    const count = readCount(raw);
    if (count === null) return null;
    items.push(count);
  }
  return { items, next_cursor: cursor };
}

// --- 已提交的 SKU 表：账上 = 点到 − 差（不从快照推） ---

export interface LineFigures {
  readonly book: number;
  readonly counted: number;
  readonly diff: number;
}

export function shelfFigures(line: CountLine): LineFigures {
  return { book: line.shelfCount - line.dShelf, counted: line.shelfCount, diff: line.dShelf };
}

export function unsellableFigures(line: CountLine): LineFigures {
  return { book: line.unsellableCount - line.dU, counted: line.unsellableCount, diff: line.dU };
}

export function hasDifference(line: CountLine): boolean {
  return line.dShelf !== 0 || line.dU !== 0;
}

/** 几个 SKU、几个有差。 */
export function countSummary(count: StockCount): { readonly skus: number; readonly withDiff: number } {
  return { skus: count.lines.length, withDiff: count.lines.filter(hasDifference).length };
}

export function summaryText(skus: number, withDiff: number): Text {
  return {
    zh: `${String(skus)} 个 SKU，${String(withDiff)} 个有差`,
    en: `${skusEn(skus)}, ${String(withDiff)} with ${withDiff === 1 ? "a difference" : "differences"}`,
  };
}

/** 差：负数用减号（U+2212），正数带加号，0 不带符号。 */
export function diffText(diff: number): string {
  if (diff < 0) return `−${String(-diff)}`;
  return diff > 0 ? `+${String(diff)}` : "0";
}

export function diffTone(diff: number): "negative" | "positive" | "zero" {
  if (diff < 0) return "negative";
  return diff > 0 ? "positive" : "zero";
}

/** 已提交的 SKU 一栏：读到的写编码与名称，没读到的写 ID。 */
export type LineSkuCell = { readonly kind: "id"; readonly skuId: string } | { readonly kind: "code"; readonly code: string; readonly name: string };

export function lineSkuCell(skuId: string, codes: SkuCodes): LineSkuCell {
  const sku = codes.kind === "ok" ? codes.skus.get(skuId) : undefined;
  return sku === undefined ? { kind: "id", skuId } : { kind: "code", code: sku.skuCode, name: sku.name };
}

/** 盘点单里的 sku_id，去重。 */
export function countSkuIds(count: StockCount): string[] {
  return [...new Set(count.lines.map((line) => line.skuId))];
}

// ======================================================================================
// 读：库存池、一张单、列表
// ======================================================================================

/** 两页打开时读池：不是 live 不显示表单，列表与已有的单照常看。 */
export type CountGate =
  | { readonly kind: "loading" }
  | { readonly kind: "live"; readonly poolId: string }
  /** 池还在初始化（打开时看出来，或提交得到 POOL_NOT_LIVE）。 */
  | { readonly kind: "notLive"; readonly poolId: string | null }
  | { readonly kind: "noPool" }
  | ReadFailure;

export function countGate(result: PoolResult): CountGate {
  switch (result.kind) {
    case "ok":
      return isLive(result.pool) ? { kind: "live", poolId: result.pool.poolId } : { kind: "notLive", poolId: result.pool.poolId };
    case "noPool":
    case "failed":
      return result;
  }
}

/** 提交或开单得到 POOL_NOT_LIVE：换成没上线，池 ID 留着给列表用。 */
export function gateNotLive(gate: CountGate): CountGate {
  return { kind: "notLive", poolId: gatePoolId(gate) };
}

/** 读列表用的池 ID；还没读到或读不到为 null。 */
export function gatePoolId(gate: CountGate): string | null {
  return gate.kind === "live" || gate.kind === "notLive" ? gate.poolId : null;
}

export const NOT_LIVE_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "库存池还没上线，不能盘点", en: "The stock pool is not live yet, so you cannot count stock" },
  detail: { zh: "现有的货先导入期初。", en: "Import what you already have as opening stock first." },
};

/** 填点到的数那一块：单是未确认的、池是 live 才显示。 */
export function showsSubmitForm(count: StockCount, gate: CountGate): boolean {
  return count.status === "open" && gate.kind === "live";
}

/** 停止交运的提示：已确认、已取消的单不显示。 */
export function showsStopShipping(count: StockCount): boolean {
  return count.status === "open";
}

export function countNotLoadedText(base: Text): Text {
  return { zh: `${base.zh}，没有读到盘点单`, en: `${stripEnd(base.en)}. The count was not loaded.` };
}

export function countsNotLoadedText(base: Text): Text {
  return { zh: `${base.zh}，没有读到盘点单`, en: `${stripEnd(base.en)}. The counts were not loaded.` };
}

export const COUNT_NOT_FOUND_TEXT: Text = { zh: "这张盘点单不存在", en: "This count does not exist" };

export type CountResult = { readonly kind: "ok"; readonly count: StockCount } | { readonly kind: "notFound" } | ReadFailure;

/** GET 的回答：404 是不存在；别的读不到的一律读失败。 */
export function readCountAnswer(answer: Answer): CountResult {
  if (answer.kind === "business" && answer.status === 404) return { kind: "notFound" };
  const count = answer.kind === "success" ? readCount(answer.data) : null;
  if (count !== null) return { kind: "ok", count };
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: countNotLoadedText(baseFailure(answer)), requestId: answer.requestId };
}

export async function fetchCount(countId: string, options: CallOptions = {}): Promise<CountResult> {
  return readCountAnswer(await request(countPath(countId), options));
}

export type CountsPageResult = { readonly kind: "ok"; readonly page: Page<StockCount> } | ReadFailure;

export function readCountsAnswer(answer: Answer): CountsPageResult {
  const page = answer.kind === "success" ? readCountsPage(answer.data) : null;
  if (page !== null) return { kind: "ok", page };
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: countsNotLoadedText(baseFailure(answer)), requestId: answer.requestId };
}

export async function fetchCountsPage(
  poolId: string,
  filter: StatusFilter,
  after: string | null,
  options: CallOptions = {},
): Promise<CountsPageResult> {
  return readCountsAnswer(await request(countsListPath(poolId, filter, after), options));
}

// ======================================================================================
// 开单
// ======================================================================================

/** 结果未知时可以放弃；放弃只换键、不换 `count_ref`（第 4.3 节）。 */
export const OPEN_SUBMISSION: SubmissionConfig = { refKind: "count", sameKeyOnly: false };

export interface OpenBody {
  readonly pool_id: string;
  readonly count_ref: string;
  readonly note?: string;
}

/** 备注的检查同 api/catalog.ts 的 checkReason，说法写“备注”。 */
export function checkOpenNote(note: string): NoteProblem | null {
  const checked = checkReason(note);
  if (checked.ok) return null;
  return checked.error === REASON_TOO_LONG ? "tooLong" : "control";
}

export type OpenBodyResult = { readonly kind: "invalid"; readonly note: NoteProblem } | { readonly kind: "ready"; readonly body: OpenBody };

/** 备注没填（或只有空白）不带这个键。`countRef` 取提交键状态里的业务引用。 */
export function buildOpenBody(poolId: string, countRef: string, note: string): OpenBodyResult {
  const checked = checkReason(note);
  if (!checked.ok) return { kind: "invalid", note: checked.error === REASON_TOO_LONG ? "tooLong" : "control" };
  return {
    kind: "ready",
    body: { pool_id: poolId, count_ref: countRef, ...(checked.value === null ? {} : { note: checked.value }) },
  };
}

function withCsrf(options: CallOptions) {
  const token = currentSession()?.csrfToken;
  return { ...options, method: "POST" as const, ...(token === undefined ? {} : { csrfToken: token }) };
}

export async function postOpenCount(body: OpenBody, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(COUNTS_PATH, { ...withCsrf(options), body, idempotencyKey });
}

export type OpenStep =
  /** 进行中或结果未知：看提交键的阶段。 */
  | { readonly kind: "pending" }
  /** 开好了（含换键重报得到的 200）：去这张单。 */
  | { readonly kind: "opened"; readonly countId: string }
  /** 开好了而回答读不出：重读列表，新单在上面。 */
  | { readonly kind: "unread"; readonly requestId: string | null }
  /** 放弃后改了备注再交：上一次其实已经开好。重读列表。 */
  | { readonly kind: "refConflict"; readonly requestId: string | null }
  | { readonly kind: "poolNotLive" }
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

const RATE_LIMITED: Text = { zh: "请求太频繁", en: "Too many requests" };

function notAppliedBase(answer: Extract<Answer, { kind: "notApplied" }>): Text {
  return answer.code === "RATE_LIMITED" ? RATE_LIMITED : SERVICE_UNAVAILABLE;
}

function sessionBase(answer: Extract<Answer, { kind: "session" }>): Text {
  return errorText(answer.status === 401 ? "not_authenticated" : answer.detail);
}

/** 422 照第 5.2 节附上 `message` 与 `details` 原文（不翻译）。 */
function rawDetail(error: ApiError): Text {
  const raw = error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`;
  return { zh: raw, en: raw };
}

/** 确定没有开单：原因加“没有开单”。 */
export function notOpenedText(base: Text): Text {
  return { zh: `${base.zh.replace(/[。：:]+$/, "")}，没有开单`, en: `${stripEnd(base.en)}. No count was opened.` };
}

export function openStep(answer: Answer): OpenStep {
  switch (answer.kind) {
    case "success": {
      const count = readCount(answer.data);
      return count === null ? { kind: "unread", requestId: answer.requestId } : { kind: "opened", countId: count.countId };
    }
    case "business": {
      const { error, requestId } = answer;
      if (error.code === "BUSINESS_REF_CONFLICT") return { kind: "refConflict", requestId };
      if (error.code === "POOL_NOT_LIVE") return { kind: "poolNotLive" };
      const detail = error.code === "INVALID_REQUEST" ? rawDetail(error) : null;
      return { kind: "rejected", title: notOpenedText(errorText(error.code)), detail, requestId };
    }
    case "notApplied":
      return { kind: "rejected", title: notOpenedText(notAppliedBase(answer)), detail: null, requestId: answer.requestId };
    case "session":
      return { kind: "rejected", title: sessionBase(answer), detail: null, requestId: answer.requestId };
    case "inProgress":
    case "unknown":
      return { kind: "pending" };
  }
}

export const OPEN_REF_CONFLICT_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: {
    zh: "上一次其实已经开好，备注与这次不同",
    en: "The previous attempt did open a count, with a different note",
  },
  detail: { zh: "这次没有再开。请看下面的列表。", en: "No new count was opened. Check the list below." },
};

export const OPEN_UNREAD_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "已开单，但没能打开它", en: "The count was opened, but it could not be shown" },
  detail: { zh: "在下面的列表里点开它，不要再开一张。", en: "Open it from the list below. Do not open another." },
};

/** 结果未知时按钮下面那句。 */
export const OPEN_DISCARD_HINT: Text = {
  zh: "放弃后会重读下面的列表。上一次要是已经开好，会在列表里看到；空的盘点单不改账，可以取消。",
  en: "Discarding reloads the list below. If the previous attempt opened a count, you will see it there. An empty count does not change stock and can be cancelled.",
};

// ======================================================================================
// 填点到的数：每行一个 SKU、架上件数、不可售件数
// ======================================================================================

export interface CountRow {
  /** 只给 React 当 key、给行上的错误认行。 */
  readonly key: number;
  readonly code: string;
  readonly lookup: CodeLookup;
  readonly shelf: string;
  readonly unsellable: string;
}

export interface CountForm {
  readonly rows: readonly CountRow[];
  readonly nextKey: number;
}

const NO_LOOKUP: CodeLookup = { kind: "none" };

export function emptyRow(key: number): CountRow {
  return { key, code: "", lookup: NO_LOOKUP, shelf: "", unsellable: "" };
}

export function emptyCountForm(): CountForm {
  return { rows: [emptyRow(1)], nextKey: 2 };
}

export function canAddRow(form: CountForm): boolean {
  return form.rows.length < MAX_ROWS;
}

/** 只剩一行时不能移除。 */
export function canRemoveRow(form: CountForm): boolean {
  return form.rows.length > 1;
}

export function addRow(form: CountForm): CountForm {
  if (!canAddRow(form)) return form;
  return { rows: [...form.rows, emptyRow(form.nextKey)], nextKey: form.nextKey + 1 };
}

export function removeRow(form: CountForm, key: number): CountForm {
  if (!canRemoveRow(form)) return form;
  return { ...form, rows: form.rows.filter((row) => row.key !== key) };
}

function mapRow(form: CountForm, key: number, change: (row: CountRow) => CountRow): CountForm {
  return { ...form, rows: form.rows.map((row) => (row.key === key ? change(row) : row)) };
}

/** 改了编码：查到的结果与新编码对不上就作废。 */
export function setRowCode(form: CountForm, key: number, code: string): CountForm {
  return mapRow(form, key, (row) => {
    const input = skuCodeInput(code);
    const keep = row.lookup.kind !== "none" && input.kind === "ready" && row.lookup.forCode === input.code;
    return { ...row, code, lookup: keep ? row.lookup : NO_LOOKUP };
  });
}

export function setRowShelf(form: CountForm, key: number, shelf: string): CountForm {
  return mapRow(form, key, (row) => ({ ...row, shelf }));
}

export function setRowUnsellable(form: CountForm, key: number, unsellable: string): CountForm {
  return mapRow(form, key, (row) => ({ ...row, unsellable }));
}

/** 查到的结果：编码是 `forCode` 的行才收（输入框还是这个编码）。 */
export function setRowLookup(form: CountForm, key: number, lookup: CodeLookup): CountForm {
  if (lookup.kind === "none") return form;
  return mapRow(form, key, (row) => {
    const input = skuCodeInput(row.code);
    return input.kind === "ready" && input.code === lookup.forCode ? { ...row, lookup } : row;
  });
}

/** SkuPicker 查到了：记在输入框现在的编码上。 */
export function pickRow(form: CountForm, key: number, sku: LineSku): CountForm {
  return mapRow(form, key, (row) => {
    const input = skuCodeInput(row.code);
    return input.kind === "ready" ? { ...row, lookup: { kind: "found", forCode: input.code, sku } } : row;
  });
}

export function applyRowLookups(form: CountForm, results: readonly LineLookup[]): CountForm {
  return results.reduce((next, { key, lookup }) => setRowLookup(next, key, lookup), form);
}

/** 读到合并到的编码后，补到用这个 SKU 的每一行。 */
export function enrichRows(form: CountForm, read: ReadonlyMap<string, Sku>): CountForm {
  return {
    ...form,
    rows: form.rows.map(
      (row): CountRow =>
        row.lookup.kind === "found" ? { ...row, lookup: { ...row.lookup, sku: enrichLineSku(row.lookup.sku, read) } } : row,
    ),
  };
}

/** 这一行现在的 SKU：查到的编码与输入框里的相同才算。 */
export function rowSku(row: CountRow): LineSku | null {
  const input = skuCodeInput(row.code);
  if (input.kind !== "ready" || row.lookup.kind !== "found" || row.lookup.forCode !== input.code) return null;
  return row.lookup.sku;
}

/** 编码、两个件数都空着：不算填了。 */
export function isBlankRow(row: CountRow): boolean {
  return row.code.trim() === "" && row.shelf.trim() === "" && row.unsellable.trim() === "";
}

/** 提交时还要查的行：不是空行、编码合格而还没有对得上的结果（查失败的再查一次）。 */
export function rowsToLookUp(form: CountForm): { readonly key: number; readonly code: string }[] {
  const pending: { key: number; code: string }[] = [];
  for (const row of form.rows) {
    const input = skuCodeInput(row.code);
    if (input.kind !== "ready") continue;
    const current = row.lookup.kind !== "none" && row.lookup.forCode === input.code ? row.lookup : null;
    if (current === null || current.kind === "failed") pending.push({ key: row.key, code: input.code });
  }
  return pending;
}

/** 0 到 1000000 的整数（可带首尾空白）；空着、小数、负数、超过的都是 null，空着不当作 0。 */
export function parseCount(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d{1,7}$/.test(text)) return null;
  const value = Number(text);
  return value <= COUNT_MAX ? value : null;
}

/** 重新点：这个 SKU 已在填的行里就只把光标移过去；否则放进第一个整行都空的行（换新 key，让编码框重新查一次），
 *  没有空行就加一行。件数空着。满 100 行又没有空行时不动（`focusKey` 为 null）。 */
export function recountRow(form: CountForm, sku: LineSku): { readonly form: CountForm; readonly focusKey: number | null } {
  const existing = form.rows.find((row) => {
    const current = rowSku(row);
    if (current !== null) return current.skuId === sku.skuId;
    const input = skuCodeInput(row.code);
    return input.kind === "ready" && codeKey(input.code) === codeKey(sku.skuCode);
  });
  if (existing !== undefined) return { form, focusKey: existing.key };
  const key = form.nextKey;
  const row: CountRow = { key, code: sku.skuCode, lookup: { kind: "found", forCode: sku.skuCode, sku }, shelf: "", unsellable: "" };
  const blank = form.rows.findIndex(isBlankRow);
  if (blank >= 0) {
    return { form: { rows: form.rows.map((old, i) => (i === blank ? row : old)), nextKey: key + 1 }, focusKey: key };
  }
  if (!canAddRow(form)) return { form, focusKey: null };
  return { form: { rows: [...form.rows, row], nextKey: key + 1 }, focusKey: key };
}

/** 已提交的表里一个 SKU 变成填的行用的样子；编码没读到为 null（重新点不可用）。 */
export function recountSku(skuId: string, codes: SkuCodes): LineSku | null {
  const sku = codes.kind === "ok" ? codes.skus.get(skuId) : undefined;
  if (sku === undefined) return null;
  return {
    skuId,
    skuCode: sku.skuCode,
    name: sku.name,
    inactive: sku.status !== "active",
    productInactive: sku.productStatus === "inactive",
    mergedIntoId: sku.mergedIntoSkuId,
    mergedIntoCode: null,
  };
}

// --- 浏览器里的检查：一次全标出来，有一处不对就不发请求 ---

export type CountCodeProblem =
  | { readonly kind: "codeEmpty" }
  | { readonly kind: "codeFormat" }
  /** 目录里没有这个编码。 */
  | { readonly kind: "notFound" }
  /** 编码没读到（查失败、或还没查）。 */
  | { readonly kind: "notRead" }
  /** 已合并：`target` 是合并到的编码，没读到时是它的 ID。 */
  | { readonly kind: "merged"; readonly target: string }
  /** 和前面第 `firstRow` 行（从 1 数）是同一个 SKU：标在后一行。 */
  | { readonly kind: "duplicate"; readonly firstRow: number };

export interface RowCheck {
  readonly code: CountCodeProblem | null;
  /** 架上件数不是 0 到 1000000 的整数（含空着）。 */
  readonly shelf: boolean;
  readonly unsellable: boolean;
}

export interface CountCheck {
  /** 下标同 `form.rows`；整行都空的没有问题。 */
  readonly rows: readonly RowCheck[];
  /** 整行都空：请至少填一行。 */
  readonly empty: boolean;
  readonly ok: boolean;
}

const NO_PROBLEM: RowCheck = { code: null, shelf: false, unsellable: false };

function rowCodeProblem(row: CountRow): { problem: CountCodeProblem | null; dupKey: string | null } {
  const input = skuCodeInput(row.code);
  if (input.kind === "empty") return { problem: { kind: "codeEmpty" }, dupKey: null };
  if (input.kind === "invalid") return { problem: { kind: "codeFormat" }, dupKey: null };
  const sku = rowSku(row);
  if (sku === null) {
    const notFound = row.lookup.kind === "notFound" && row.lookup.forCode === input.code;
    return { problem: { kind: notFound ? "notFound" : "notRead" }, dupKey: `code:${codeKey(input.code)}` };
  }
  const dupKey = `id:${sku.skuId}`;
  if (sku.mergedIntoId !== null) return { problem: { kind: "merged", target: sku.mergedIntoCode ?? sku.mergedIntoId }, dupKey };
  return { problem: null, dupKey };
}

export function checkCountForm(form: CountForm): CountCheck {
  const seen = new Map<string, number>();
  let filled = 0;
  const rows = form.rows.map((row, i): RowCheck => {
    if (isBlankRow(row)) return NO_PROBLEM;
    filled += 1;
    const { problem, dupKey } = rowCodeProblem(row);
    let code = problem;
    if (dupKey !== null) {
      const first = seen.get(dupKey);
      if (first === undefined) seen.set(dupKey, i);
      else if (code === null) code = { kind: "duplicate", firstRow: first + 1 };
    }
    return { code, shelf: parseCount(row.shelf) === null, unsellable: parseCount(row.unsellable) === null };
  });
  const empty = filled === 0;
  const rowsOk = rows.every((row) => row.code === null && !row.shelf && !row.unsellable);
  return { rows, empty, ok: !empty && rowsOk && filled <= MAX_ROWS };
}

export function countCodeProblemText(problem: CountCodeProblem): Text {
  switch (problem.kind) {
    case "codeEmpty":
      return CODE_REQUIRED;
    case "codeFormat":
      return CODE_FORMAT;
    case "notFound":
      return { zh: "没有 SKU 现在用这个编码", en: "No SKU uses this code now" };
    case "notRead":
      return { zh: "这个编码没有读到：稍后再提交", en: "This code was not looked up. Submit again shortly" };
    case "merged":
      return {
        zh: `已合并到 ${problem.target}，请改填那个编码`,
        en: `Merged into ${problem.target}. Enter that code instead`,
      };
    case "duplicate":
      return {
        zh: `和第 ${String(problem.firstRow)} 行是同一个 SKU，只留一行`,
        en: `Same SKU as row ${String(problem.firstRow)}. Keep only one row`,
      };
  }
}

export const COUNT_PROBLEM: Text = { zh: "填 0 到 1000000 的整数", en: "Enter a whole number from 0 to 1000000" };
export const EMPTY_FORM_PROBLEM: Text = { zh: "请至少填一行", en: "Fill in at least one row" };

// --- 正文 ---

export interface SubmitSku {
  readonly sku_id: string;
  readonly shelf_count: number;
  readonly unsellable_count: number;
}

/** `POST counts/{count_id}/submit` 的正文。 */
export interface SubmitBody {
  readonly skus: readonly SubmitSku[];
}

export type SubmitBodyResult = { readonly kind: "invalid"; readonly check: CountCheck } | { readonly kind: "ready"; readonly body: SubmitBody };

/** 检查都过了才拼：整行都空的不带，每项 `sku_id` 与两个整数的件数，按行的先后。 */
export function buildSubmitBody(form: CountForm): SubmitBodyResult {
  const check = checkCountForm(form);
  if (!check.ok) return { kind: "invalid", check };
  const skus = form.rows
    .filter((row) => !isBlankRow(row))
    .map(
      (row): SubmitSku => ({
        sku_id: rowSku(row)?.skuId ?? "",
        shelf_count: parseCount(row.shelf) ?? 0,
        unsellable_count: parseCount(row.unsellable) ?? 0,
      }),
    );
  return { kind: "ready", body: { skus } };
}

/** 提交实数结果未知时只许同键重试，没有放弃（第 4.3 节：换键会重新取快照）。 */
export const SUBMIT_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: true };

export async function postSubmitCount(
  countId: string,
  body: SubmitBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(countSubmitPath(countId), { ...withCsrf(options), body, idempotencyKey });
}

// --- 回答 ---

export type SubmitOutcome =
  | { readonly kind: "none" }
  /** 成功：`skus` 是这次提交的 SKU 个数；`replayed` 是同键重试得到的重放。 */
  | { readonly kind: "submitted"; readonly skus: number; readonly replayed: boolean }
  | { readonly kind: "inbox"; readonly skuIds: readonly string[]; readonly requestId: string | null }
  | { readonly kind: "skuLimit"; readonly skuCount: number | null; readonly limit: number; readonly requestId: string | null }
  | { readonly kind: "merged"; readonly requestId: string | null }
  | { readonly kind: "skuNotFound"; readonly requestId: string | null }
  /** 别人刚确认或取消：自动重读这张单。 */
  | { readonly kind: "stateConflict"; readonly requestId: string | null }
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text; readonly requestId: string | null };

export const NO_SUBMIT_OUTCOME: SubmitOutcome = { kind: "none" };

export interface SubmitStep {
  readonly outcome: SubmitOutcome;
  /** 要标到行上的；null 是不动现有的。 */
  readonly marks: LineMarks | null;
  /** 要按 ids 读编码的合并到的 SKU。 */
  readonly mergedTargets: readonly string[];
  /** 回答里的盘点单：换掉已提交的表。 */
  readonly count: StockCount | null;
  /** 要重读这张单（别人刚确认或取消、成功而读不出）。 */
  readonly reread: boolean;
  /** 清空填的行（成功之后）。 */
  readonly clearRows: boolean;
  readonly notFound: boolean;
  readonly poolNotLive: boolean;
}

function step(outcome: SubmitOutcome, extra: Partial<Omit<SubmitStep, "outcome">> = {}): SubmitStep {
  return {
    outcome,
    marks: extra.marks ?? null,
    mergedTargets: extra.mergedTargets ?? [],
    count: extra.count ?? null,
    reread: extra.reread ?? false,
    clearRows: extra.clearRows ?? false,
    notFound: extra.notFound ?? false,
    poolNotLive: extra.poolNotLive ?? false,
  };
}

function keysOfSku(form: CountForm, skuId: string): number[] {
  return form.rows.filter((row) => rowSku(row)?.skuId === skuId).map((row) => row.key);
}

function detailsOf(error: ApiError): Record<string, unknown> {
  return isRecord(error.details) ? error.details : {};
}

function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isText) : [];
}

/**
 * 得到一次回答之后显示什么、标哪几行、要不要重读。进行中与结果未知看提交键的阶段，这里不写。
 * `sentSkus` 是这次正文里的 SKU 个数。被拒时填的数都留着。
 */
export function submitStep(form: CountForm, sentSkus: number, answer: Answer): SubmitStep {
  switch (answer.kind) {
    case "success": {
      const count = readCount(answer.data);
      const outcome: SubmitOutcome = { kind: "submitted", skus: sentSkus, replayed: answer.replayed };
      return step(outcome, { marks: {}, count, reread: count === null, clearRows: true });
    }
    case "business": {
      const { error, requestId } = answer;
      const details = detailsOf(error);
      switch (error.code) {
        case "INBOX_NOT_DRAINED":
          return step({ kind: "inbox", skuIds: textList(details.sku_ids), requestId });
        case "SKU_MERGED": {
          const { sku_id, merged_into_sku_id } = details;
          const marks: Record<number, LineMark> = {};
          if (!isText(sku_id) || !isText(merged_into_sku_id)) return step({ kind: "merged", requestId }, { marks });
          for (const key of keysOfSku(form, sku_id)) marks[key] = { kind: "justMerged", targetId: merged_into_sku_id, targetCode: null };
          return step({ kind: "merged", requestId }, { marks, mergedTargets: [merged_into_sku_id] });
        }
        case "SKU_NOT_FOUND": {
          const marks: Record<number, LineMark> = {};
          for (const id of textList(details.sku_ids)) {
            for (const key of keysOfSku(form, id)) marks[key] = { kind: "notFound" };
          }
          return step({ kind: "skuNotFound", requestId }, { marks });
        }
        case "STATE_CONFLICT":
          return step({ kind: "stateConflict", requestId }, { reread: true });
        case "COUNT_NOT_FOUND":
          return step(NO_SUBMIT_OUTCOME, { notFound: true });
        case "POOL_NOT_LIVE":
          return step(NO_SUBMIT_OUTCOME, { poolNotLive: true });
        case "INVALID_REQUEST":
          if (details.reason === "count_sku_limit") {
            const limit = isInt(details.limit) ? details.limit : MAX_ROWS;
            const skuCount = isInt(details.sku_count) ? details.sku_count : null;
            return step({ kind: "skuLimit", skuCount, limit, requestId });
          }
          return step({ kind: "rejected", title: notSubmittedText(errorText(error.code)), detail: rawDetail(error), requestId });
        default:
          return step({ kind: "rejected", title: notSubmittedText(errorText(error.code)), detail: ENTRIES_KEPT, requestId });
      }
    }
    case "notApplied":
      return step({ kind: "rejected", title: notSubmittedText(notAppliedBase(answer)), detail: ENTRIES_KEPT, requestId: answer.requestId });
    case "session":
      return step({ kind: "rejected", title: sessionBase(answer), detail: ENTRIES_KEPT, requestId: answer.requestId });
    case "inProgress":
    case "unknown":
      return step(NO_SUBMIT_OUTCOME);
  }
}

/** 确定没有生效：原因加“没有提交”。 */
export function notSubmittedText(base: Text): Text {
  return { zh: `${base.zh.replace(/[。：:]+$/, "")}，没有提交`, en: `${stripEnd(base.en)}. Nothing was submitted.` };
}

export interface NoticeText {
  readonly title: Text;
  readonly detail: Text;
}

export function submittedNotice(skus: number): NoticeText {
  return {
    title: { zh: `已提交 ${String(skus)} 个 SKU 的点数`, en: `Counts submitted for ${skusEn(skus)}` },
    detail: { zh: "账面还没有改，确认后才改。", en: "The book balance has not changed. It changes when you confirm." },
  };
}

export const REPLAYED_NOTICE: NoticeText = {
  title: { zh: "这次提交之前已成功，显示的是当时的结果", en: "This submission had already succeeded. Showing that result." },
  detail: { zh: "没有再记一遍。", en: "Nothing was recorded a second time." },
};

/** INBOX_NOT_DRAINED：几个 SKU 的平台订单还没处理完，下一步过几分钟再提交（去平台订单的链接由 CORE-TASK-141 加）。 */
export function inboxNotice(skus: number): NoticeText {
  return {
    title: {
      zh: `没有提交：有 ${String(skus)} 个 SKU 的平台订单还没处理完`,
      en: `Not submitted: ${skusEn(skus)} ${skus === 1 ? "has" : "have"} platform orders still being processed`,
    },
    detail: {
      zh: "过几分钟再提交。一直这样，就去看这些 SKU 的平台订单。",
      en: "Submit again in a few minutes. If this continues, check the platform orders for these SKUs.",
    },
  };
}

/** INBOX_NOT_DRAINED 列出的 SKU：填的行里或已读到的编码，都没有的写 ID。 */
export function skuLabels(skuIds: readonly string[], form: CountForm, codes: SkuCodes): string[] {
  return skuIds.map((id) => {
    for (const row of form.rows) {
      const sku = rowSku(row);
      if (sku?.skuId === id) return sku.skuCode;
    }
    const read = codes.kind === "ok" ? codes.skus.get(id) : undefined;
    return read?.skuCode ?? id;
  });
}

/** count_sku_limit：一张单最多 `limit` 个，照 `sku_count` 写加上这次会有几个。 */
export function skuLimitNotice(skuCount: number | null, limit: number): NoticeText {
  const next: Text = {
    zh: "先确认这张，其余的另开一张。",
    en: "Confirm this one first, then open another for the rest.",
  };
  return {
    title: {
      zh: `没有提交：一张盘点单最多 ${String(limit)} 个 SKU`,
      en: `Not submitted: a count can have at most ${skusEn(limit)}`,
    },
    detail:
      skuCount === null
        ? next
        : {
            zh: `加上这次，这张单会有 ${String(skuCount)} 个 SKU。${next.zh}`,
            en: `With this batch, this count would have ${skusEn(skuCount)}. ${next.en}`,
          },
  };
}

export const MERGED_NOTICE: NoticeText = {
  title: { zh: "没有提交：有 SKU 刚被合并", en: "Not submitted: a SKU has just been merged" },
  detail: { zh: "改填标出的编码再提交。", en: "Enter the code shown on the marked row, then submit again." },
};

export const SKU_NOT_FOUND_NOTICE: NoticeText = {
  title: { zh: "没有提交：有 SKU 不存在", en: "Not submitted: a SKU does not exist" },
  detail: { zh: "核对标出的编码再提交。", en: "Check the marked codes, then submit again." },
};

/** STATE_CONFLICT 自动重读之后：按读到的状态写别人刚确认或取消；还不知道时两个都写。 */
export function stateConflictNotice(status: string | null): NoticeText {
  const detail: Text = { zh: "你这次的操作没有生效。", en: "Your action did not go through." };
  switch (status) {
    case "confirmed":
      return {
        title: {
          zh: "这张盘点单刚被别人确认，已换成最新的内容",
          en: "Someone else just confirmed this count. The page now shows the latest version",
        },
        detail,
      };
    case "cancelled":
      return {
        title: {
          zh: "这张盘点单刚被别人取消，已换成最新的内容",
          en: "Someone else just cancelled this count. The page now shows the latest version",
        },
        detail,
      };
    default:
      return {
        title: { zh: "这张盘点单刚被别人确认或取消", en: "Someone else just confirmed or cancelled this count" },
        detail,
      };
  }
}

/** 结果未知时按钮下面那句：这里不能放弃。 */
export const SUBMIT_UNKNOWN_HINT: Text = {
  zh: "这里不能放弃：换一次提交会重新记账上的数，差就不对了。",
  en: "You cannot discard here. A new submission would record the book number again, and the difference would be wrong.",
};

export function lineMarkText(mark: LineMark): Text {
  switch (mark.kind) {
    case "justMerged": {
      const target = mark.targetCode ?? mark.targetId;
      return { zh: `刚被合并到 ${target}，请改填那个编码`, en: `Just merged into ${target}. Enter that code instead` };
    }
    case "notFound":
      return { zh: "没有这个 SKU，请核对编码", en: "This SKU does not exist. Check the code" };
    case "exceeds":
      return { zh: `最多 ${String(mark.limit)} 件`, en: `At most ${String(mark.limit)}` };
  }
}

// ======================================================================================
// 确认与取消（POST counts/{count_id}/confirm、cancel）
// ======================================================================================

/** 页面上怎么显示这张单：未确认的有表单与确认一块；已确认的是只读的盘点结果；已取消的不显示表。 */
export type CountMode = "open" | "confirmed" | "cancelled" | "other";

export function countMode(count: StockCount): CountMode {
  switch (count.status) {
    case "open":
    case "confirmed":
    case "cancelled":
      return count.status;
    default:
      return "other";
  }
}

/** 确认与取消结果未知时都只许同键重试，没有放弃（第 4.3 节）。 */
export const CONFIRM_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: true };
export const CANCEL_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: true };

export type CloseAction = "confirm" | "cancel";

// --- 原因与备注 ---

export interface ConfirmForm {
  /** 原因的代码；没选为空串。 */
  readonly reason: string;
  readonly note: string;
}

export const EMPTY_CONFIRM_FORM: ConfirmForm = { reason: "", note: "" };

export interface ConfirmCheck {
  /** 没选原因（或选的不是三个之一）。 */
  readonly reason: boolean;
  readonly note: NoteProblem | null;
  readonly ok: boolean;
}

/** 原因必选；备注的规则同收货与不可售（CORE-TASK-139）：选“其他”时必填，最多 500 字、没有控制字符。 */
export function checkConfirmForm(form: ConfirmForm): ConfirmCheck {
  const reason = !REASON_CODES.count.includes(form.reason);
  const checked = checkReason(form.note);
  let note: NoteProblem | null = null;
  if (!checked.ok) note = checked.error === REASON_TOO_LONG ? "tooLong" : "control";
  else if (form.reason === OTHER_REASON && checked.value === null) note = "otherNeedsNote";
  return { reason, note, ok: !reason && note === null };
}

/** `POST counts/{count_id}/confirm` 的正文；取消没有正文。 */
export interface ConfirmBody {
  readonly reason_code: string;
  readonly note?: string;
}

export type ConfirmBodyResult = { readonly kind: "invalid"; readonly check: ConfirmCheck } | { readonly kind: "ready"; readonly body: ConfirmBody };

/** 检查过了才拼：备注没填（或只有空白）不带这个键，填了的去首尾空白。 */
export function buildConfirmBody(form: ConfirmForm): ConfirmBodyResult {
  const check = checkConfirmForm(form);
  if (!check.ok) return { kind: "invalid", check };
  const note = checkReason(form.note);
  return { kind: "ready", body: { reason_code: form.reason, ...(note.ok && note.value !== null ? { note: note.value } : {}) } };
}

/** 选“其他”时备注必填，标签不写“可不填”。 */
export function noteRequired(form: ConfirmForm): boolean {
  return form.reason === OTHER_REASON;
}

export async function postConfirmCount(
  countId: string,
  body: ConfirmBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(countConfirmPath(countId), { ...withCsrf(options), body, idempotencyKey });
}

export async function postCancelCount(countId: string, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(countCancelPath(countId), { ...withCsrf(options), idempotencyKey });
}

// --- 三样操作互相挡 ---

function inFlight(state: SubmissionState): boolean {
  return state.phase === "submitting" || state.phase === "waiting";
}

export interface CloseControls {
  readonly confirmDisabled: boolean;
  readonly cancelDisabled: boolean;
  /** 原因与备注只读。 */
  readonly fieldsLocked: boolean;
  /** 填点到的数那一块（含重新点）不能点。 */
  readonly submitBlocked: boolean;
  /** 一个 SKU 都没提交：写提交后才能确认。 */
  readonly noLines: boolean;
}

/**
 * 确认、取消与提交点到的数：一样在路上或结果未知时，另两样都不能点。`submitLocked` 是提交那一样在路上、结果未知
 * 或提交前在查编码。一个 SKU 都没提交时确认不能点，取消照样可以；确认结果未知时按钮是同键重试，照样能点。
 */
export function closeControls(
  count: StockCount,
  submitLocked: boolean,
  confirm: SubmissionState,
  cancel: SubmissionState,
): CloseControls {
  const noLines = count.lines.length === 0;
  const confirmLocked = isLocked(confirm);
  const cancelLocked = isLocked(cancel);
  return {
    confirmDisabled: submitLocked || cancelLocked || inFlight(confirm) || (noLines && confirm.phase !== "unknown"),
    cancelDisabled: submitLocked || confirmLocked || inFlight(cancel),
    fieldsLocked: submitLocked || confirmLocked || cancelLocked,
    submitBlocked: confirmLocked || cancelLocked,
    noLines,
  };
}

// --- 确认前的对话框 ---

export interface ConfirmPreview {
  /** 账面会改的：d_shelf 或 d_u 有一个不是 0（两个正好抵消、账面总数不变的也算）；按表里的先后。 */
  readonly changed: readonly CountLine[];
  /** 点到的和账上一样的个数。 */
  readonly same: number;
}

export function confirmPreview(count: StockCount): ConfirmPreview {
  const changed = count.lines.filter(hasDifference);
  return { changed, same: count.lines.length - changed.length };
}

/** 对话框里第一句；全都没有差时写账面不会改，不列表。 */
export function confirmPreviewText(preview: ConfirmPreview): Text {
  const changed = preview.changed.length;
  const { same } = preview;
  if (changed === 0) {
    return {
      zh: "点到的和账上都一样，账面不会改。",
      en: "Everything you counted matches the book. The book balance will not change.",
    };
  }
  const lead: Text = { zh: `有 ${String(changed)} 个 SKU 的账面会改`, en: `The book balance of ${skusEn(changed)} will change.` };
  if (same === 0) return { zh: `${lead.zh}。`, en: lead.en };
  return {
    zh: `${lead.zh}，另外 ${String(same)} 个点到的和账上一样。`,
    en: `${lead.en} The other ${String(same)} ${same === 1 ? "matches" : "match"}.`,
  };
}

/** 填了还没提交的行：有一行不是整行空着的就算。 */
export function hasUnsubmittedRows(form: CountForm): boolean {
  return form.rows.some((row) => !isBlankRow(row));
}

export const UNSUBMITTED_NOT_COUNTED: Text = {
  zh: "填了还没提交的不算。",
  en: "Rows you filled in but did not submit are not included.",
};

export const CONFIRM_DIALOG: { readonly title: Text; readonly after: Text; readonly keep: Text; readonly go: Text } = {
  title: { zh: "确认这张盘点单？", en: "Confirm this count?" },
  after: {
    zh: "确认后不能改，也不能取消。再有出入，另开一张盘点单。",
    en: "After you confirm, the count cannot be changed or cancelled. If something is still off, open another count.",
  },
  keep: { zh: "先不确认", en: "Not now" },
  go: { zh: "确认盘点", en: "Confirm count" },
};

export const CANCEL_DIALOG: { readonly title: Text; readonly body: Text; readonly keep: Text; readonly go: Text } = {
  title: { zh: "取消这张盘点单？", en: "Cancel this count?" },
  body: {
    zh: "已提交的点数会丢掉，账面不变。取消后不能恢复。",
    en: "The submitted counts are lost and stock does not change. This cannot be undone.",
  },
  keep: { zh: "先不取消", en: "Keep it" },
  go: { zh: "取消盘点单", en: "Cancel count" },
};

// --- 回答 ---

/** COUNT_BELOW_COMMITMENTS 的一项：按点数改账之后的数（服务端给的）与还差几件。 */
export interface CommitmentShortfall {
  readonly skuId: string;
  readonly stockBalance: number;
  readonly reserved: number;
  readonly unavailable: number;
  readonly shortfall: number;
}

function readShortfalls(value: unknown): CommitmentShortfall[] {
  if (!Array.isArray(value)) return [];
  const items: CommitmentShortfall[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const { sku_id, stock_balance, reserved, unavailable, shortfall } = item;
    if (!isText(sku_id) || !isInt(stock_balance) || !isInt(reserved) || !isInt(unavailable) || !isInt(shortfall)) continue;
    items.push({ skuId: sku_id, stockBalance: stock_balance, reserved, unavailable, shortfall });
  }
  return items;
}

export type CloseOutcome =
  | { readonly kind: "none" }
  /** 确认或取消成功；`replayed` 是同键重试得到的重放。 */
  | { readonly kind: "done"; readonly action: CloseAction; readonly replayed: boolean }
  /** COUNT_STALE：这几个 SKU 要重新点。 */
  | { readonly kind: "stale"; readonly skuIds: readonly string[]; readonly requestId: string | null }
  /** COUNT_BELOW_COMMITMENTS：先处理缺货的订单，再直接确认。 */
  | { readonly kind: "belowCommitments"; readonly skus: readonly CommitmentShortfall[]; readonly requestId: string | null }
  /** 422 count_has_no_lines：还没有提交。 */
  | { readonly kind: "noLines"; readonly requestId: string | null }
  /** 其余确定没有生效的。 */
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

export const NO_CLOSE_OUTCOME: CloseOutcome = { kind: "none" };

export interface CloseStep {
  readonly outcome: CloseOutcome;
  /** 回答里的盘点单：换掉页面上的。 */
  readonly count: StockCount | null;
  /** 要重读这张单（成功而读不出、STATE_CONFLICT）。 */
  readonly reread: boolean;
  /** STATE_CONFLICT：别人刚确认或取消；页面上方写你这次没有生效。 */
  readonly conflict: { readonly requestId: string | null } | null;
  readonly notFound: boolean;
  /** COUNT_STALE 要标“要重新点”的 SKU；null 是不动现有的标记。 */
  readonly stale: readonly string[] | null;
}

function closeStepOf(outcome: CloseOutcome, extra: Partial<Omit<CloseStep, "outcome">> = {}): CloseStep {
  return {
    outcome,
    count: extra.count ?? null,
    reread: extra.reread ?? false,
    conflict: extra.conflict ?? null,
    notFound: extra.notFound ?? false,
    stale: extra.stale ?? null,
  };
}

/** 确定没有生效：原因加“没有确认”或“没有取消”。 */
export function notClosedText(action: CloseAction, base: Text): Text {
  const zh = base.zh.replace(/[。：:]+$/, "");
  return action === "confirm"
    ? { zh: `${zh}，没有确认`, en: `${stripEnd(base.en)}. The count was not confirmed.` }
    : { zh: `${zh}，没有取消`, en: `${stripEnd(base.en)}. The count was not cancelled.` };
}

/** 得到一次回答之后显示什么、要不要重读。进行中与结果未知看提交键的阶段，这里不写。被拒时填的原因与备注都留着。 */
export function closeStep(action: CloseAction, answer: Answer): CloseStep {
  switch (answer.kind) {
    case "success": {
      const count = readCount(answer.data);
      return closeStepOf({ kind: "done", action, replayed: answer.replayed }, { count, reread: count === null, stale: [] });
    }
    case "business": {
      const { error, requestId } = answer;
      const details = detailsOf(error);
      switch (error.code) {
        case "COUNT_STALE": {
          const skuIds = textList(details.sku_ids);
          return closeStepOf({ kind: "stale", skuIds, requestId }, { stale: skuIds });
        }
        case "COUNT_BELOW_COMMITMENTS":
          return closeStepOf({ kind: "belowCommitments", skus: readShortfalls(details.skus), requestId });
        case "STATE_CONFLICT":
          return closeStepOf(NO_CLOSE_OUTCOME, { reread: true, conflict: { requestId } });
        case "COUNT_NOT_FOUND":
          return closeStepOf(NO_CLOSE_OUTCOME, { notFound: true });
        case "INVALID_REQUEST":
          if (details.reason === "count_has_no_lines") return closeStepOf({ kind: "noLines", requestId });
          return closeStepOf({ kind: "rejected", title: notClosedText(action, errorText(error.code)), detail: rawDetail(error), requestId });
        default:
          return closeStepOf({
            kind: "rejected",
            title: notClosedText(action, errorText(error.code)),
            detail: action === "confirm" ? ENTRIES_KEPT : null,
            requestId,
          });
      }
    }
    case "notApplied":
      return closeStepOf({
        kind: "rejected",
        title: notClosedText(action, notAppliedBase(answer)),
        detail: action === "confirm" ? ENTRIES_KEPT : null,
        requestId: answer.requestId,
      });
    case "session":
      return closeStepOf({ kind: "rejected", title: sessionBase(answer), detail: null, requestId: answer.requestId });
    case "inProgress":
    case "unknown":
      return closeStepOf(NO_CLOSE_OUTCOME);
  }
}

/** COUNT_STALE：几个 SKU 要重新点，只重新点标出的。 */
export function staleNotice(skus: number): NoticeText {
  const one = skus === 1;
  return {
    title: {
      zh: `没有确认：有 ${String(skus)} 个 SKU 要重新点`,
      en: `Not confirmed: ${skusEn(skus)} must be counted again`,
    },
    detail: {
      zh: `提交点数之后，${one ? "它" : "它们"}的账面被别的盘点或更正改过。只重新点标出的，别的不用动。`,
      en: `Another count or a correction changed ${one ? "its" : "their"} book balance after you submitted. Count only the marked ${
        one ? "SKU" : "SKUs"
      } again. Leave the others.`,
    },
  };
}

/** 已提交的表里标在 SKU 下面。 */
export const STALE_MARK: Text = { zh: "要重新点", en: "Count again" };

/** COUNT_BELOW_COMMITMENTS：点到的不够已经卖出的；先处理缺货的订单，再直接确认，不用重新点（去平台订单的链接由 CORE-TASK-141 加）。 */
export function belowCommitmentsNotice(skus: number): NoticeText {
  return {
    title: {
      zh: `没有确认：有 ${String(skus)} 个 SKU 点到的不够已经卖出的`,
      en: `Not confirmed: for ${skusEn(skus)}, you counted fewer than already sold`,
    },
    detail: {
      zh: "先处理缺货的订单，再直接点“确认盘点”，不用重新点数。",
      en: "Deal with the orders you cannot fill, then choose “Confirm count”. You do not need to count again.",
    },
  };
}

export const NO_LINES_NOTICE: NoticeText = {
  title: { zh: "没有确认：还没有提交任何 SKU", en: "Not confirmed: no SKUs have been submitted yet" },
  detail: { zh: "先提交点到的数，再确认。", en: "Submit counts first, then confirm." },
};

/** 一个 SKU 都没提交时确认一块里那句。 */
export const NO_LINES_HINT: Text = {
  zh: "还没有提交任何 SKU，提交后才能确认。",
  en: "No SKUs submitted yet. Submit counts before you confirm.",
};

/** 结果未知时确认一块上面的提示：按钮是同键重试与重新读取这张单。 */
export function closeUnknownNotice(action: CloseAction): NoticeText {
  return {
    title:
      action === "confirm"
        ? { zh: "不知道盘点单有没有确认", en: "We do not know if the count was confirmed" }
        : { zh: "不知道盘点单有没有取消", en: "We do not know if the count was cancelled" },
    detail: {
      zh: "用同一提交重试是安全的：已经生效就显示当时的结果，没有生效就执行一次。",
      en: "Retrying the same submission is safe. If it went through, you see that result. If not, it runs once.",
    },
  };
}

/** 重新提交过的 SKU 去掉“要重新点”。 */
export function clearStale(stale: readonly string[], submitted: readonly string[]): readonly string[] {
  if (stale.length === 0) return stale;
  const done = new Set(submitted);
  return stale.filter((id) => !done.has(id));
}

// --- 确认之后 ---

/** 刚确认成功的绿色提示：改了几个 SKU，可用变少的点开 SKU 看未分配。 */
export function confirmedNotice(changed: number): NoticeText {
  if (changed === 0) {
    return {
      title: { zh: "盘点已确认，账面没有改", en: "Count confirmed. Stock did not change" },
      detail: { zh: "点到的和账上都一样。", en: "Everything you counted matched the book." },
    };
  }
  return {
    title: { zh: "盘点已确认，账面已改", en: "Count confirmed. Stock updated" },
    detail: {
      zh: `改了 ${String(changed)} 个 SKU。可用变少的，点开 SKU 看未分配有没有小于 0。`,
      en: `${skusEn(changed)} changed. If available stock went down, open the SKU and check that unallocated is not below 0.`,
    },
  };
}

export const CANCELLED_NOTICE: Text = { zh: "这张盘点单已取消，账面没有改", en: "This count was cancelled. Stock did not change" };

export const RESULT_HINT: Text = {
  zh: "“差”加到确认时的账面上，所以点数之后的收货和销售都还在。",
  en: "“Diff” was added to the book balance at confirmation, so receipts and sales after counting are kept.",
};

export function stockOverviewHref(): string {
  return pathFor("stock");
}

export interface CountLedgerLink {
  readonly skuId: string;
  readonly href: string;
  readonly text: Text;
}

/** 确认后有差的 SKU 各一个看流水的链接：带 sku_id，时间选最近 7 天；按表里的先后，最多 5 个。编码没读到的写 ID。 */
export function countLedgerLinks(count: StockCount, codes: SkuCodes): CountLedgerLink[] {
  return count.lines
    .filter(hasDifference)
    .slice(0, LEDGER_SKUS_MAX)
    .map((line) => {
      const sku = codes.kind === "ok" ? codes.skus.get(line.skuId) : undefined;
      return { skuId: line.skuId, href: skuLedgerHref(line.skuId, "7d"), text: ledgerLinkText(sku?.skuCode ?? line.skuId) };
    });
}

// ======================================================================================
// 盘点单页的状态
// ======================================================================================

export type CountLoad = { readonly kind: "loading" } | CountResult;

export interface CountPageState {
  /** 第几次读这张单：只收最近一次的回答。 */
  readonly seq: number;
  readonly load: CountLoad;
  /** 第几次读编码；只收最近一次的回答。 */
  readonly codesSeq: number;
  readonly codes: SkuCodes;
  readonly form: CountForm;
  /** 点过提交而检查没过：字段下面写错误，改对就消失。 */
  readonly showErrors: boolean;
  /** 按行的 key。 */
  readonly marks: LineMarks;
  readonly outcome: SubmitOutcome;
  /** 发出过的正文：同一提交重试时原样再发，不按表单重拼。 */
  readonly sentBody: SubmitBody | null;
  /** 重新点之后要把光标移到哪一行；`n` 每次递增，同一行再点一次也会移。 */
  readonly focus: { readonly key: number; readonly n: number } | null;
  /** 确认盘点一块的原因与备注。 */
  readonly confirmForm: ConfirmForm;
  /** 点过确认而检查没过。 */
  readonly confirmErrors: boolean;
  readonly closeOutcome: CloseOutcome;
  /** 发出过的确认正文：同键重试时原样再发。 */
  readonly sentConfirm: ConfirmBody | null;
  /** COUNT_STALE 标出的 sku_id：已提交的表里标“要重新点”，重新提交过的去掉。 */
  readonly stale: readonly string[];
}

export const INITIAL_COUNT_PAGE: CountPageState = {
  seq: 1,
  load: { kind: "loading" },
  codesSeq: 1,
  codes: { kind: "loading" },
  form: emptyCountForm(),
  showErrors: false,
  marks: {},
  outcome: NO_SUBMIT_OUTCOME,
  sentBody: null,
  focus: null,
  confirmForm: EMPTY_CONFIRM_FORM,
  confirmErrors: false,
  closeOutcome: NO_CLOSE_OUTCOME,
  sentConfirm: null,
  stale: [],
};

export type CountPageAction =
  | { readonly type: "read"; readonly seq: number }
  | { readonly type: "arrived"; readonly seq: number; readonly result: CountResult }
  | { readonly type: "codesRead"; readonly seq: number }
  | { readonly type: "codesArrived"; readonly seq: number; readonly codes: SkuCodes }
  | { readonly type: "form"; readonly form: CountForm }
  /** 以下三种只改查到的结果，不算改了内容（提交键不动）。 */
  | { readonly type: "picked"; readonly key: number; readonly sku: LineSku }
  | { readonly type: "lookups"; readonly results: readonly LineLookup[] }
  | { readonly type: "enriched"; readonly read: ReadonlyMap<string, Sku> }
  | { readonly type: "invalid" }
  | { readonly type: "sent"; readonly body: SubmitBody }
  | { readonly type: "answered"; readonly step: SubmitStep }
  | { readonly type: "recount"; readonly sku: LineSku }
  | { readonly type: "mergedCodes"; readonly codes: ReadonlyMap<string, string> }
  | { readonly type: "confirmForm"; readonly form: ConfirmForm }
  | { readonly type: "confirmInvalid" }
  /** 发出确认（带正文）或取消（正文为 null）。 */
  | { readonly type: "closeSent"; readonly action: CloseAction; readonly body: ConfirmBody | null }
  | { readonly type: "closeAnswered"; readonly step: CloseStep };

/** 改了哪一行（编码或件数），那一行标的服务端错误就清掉；移除的行一并去掉。 */
export function clearRowMarks(marks: LineMarks, before: CountForm, after: CountForm): LineMarks {
  const next: Record<number, LineMark> = {};
  for (const row of after.rows) {
    const mark = marks[row.key];
    if (mark === undefined) continue;
    const old = before.rows.find((candidate) => candidate.key === row.key);
    if (old !== undefined && old.code === row.code && old.shelf === row.shelf && old.unsellable === row.unsellable) {
      next[row.key] = mark;
    }
  }
  return next;
}

function answered(state: CountPageState, result: SubmitStep): CountPageState {
  let next: CountPageState = { ...state, outcome: result.outcome, marks: result.marks ?? state.marks };
  if (result.outcome.kind === "submitted" && state.sentBody !== null) {
    // 重新提交过的去掉“要重新点”；标出的都重新点过了，上面那句也去掉。
    const stale = clearStale(state.stale, state.sentBody.skus.map((sku) => sku.sku_id));
    const closeOutcome = state.closeOutcome.kind === "stale" && stale.length === 0 ? NO_CLOSE_OUTCOME : state.closeOutcome;
    next = { ...next, stale, closeOutcome };
  }
  if (result.clearRows) next = { ...next, form: emptyCountForm(), showErrors: false, sentBody: null, focus: null };
  if (result.count !== null) next = { ...next, load: { kind: "ok", count: result.count } };
  if (result.notFound) next = { ...next, load: { kind: "notFound" } };
  return next;
}

export function countPageReducer(state: CountPageState, action: CountPageAction): CountPageState {
  switch (action.type) {
    case "read":
      // 读取中不留旧内容；填的行与提示留着（别人刚确认后重读，提示还要显示）。
      return { ...state, seq: action.seq, load: { kind: "loading" } };
    case "arrived":
      return action.seq === state.seq ? { ...state, load: action.result } : state;
    case "codesRead":
      return { ...state, codesSeq: action.seq, codes: { kind: "loading" } };
    case "codesArrived":
      return action.seq === state.codesSeq ? { ...state, codes: action.codes } : state;
    case "form":
      return { ...state, form: action.form, marks: clearRowMarks(state.marks, state.form, action.form) };
    case "picked":
      return { ...state, form: pickRow(state.form, action.key, action.sku) };
    case "lookups":
      return { ...state, form: applyRowLookups(state.form, action.results) };
    case "enriched":
      return { ...state, form: enrichRows(state.form, action.read) };
    case "invalid":
      return { ...state, showErrors: true };
    case "sent":
      return { ...state, showErrors: false, outcome: NO_SUBMIT_OUTCOME, sentBody: action.body };
    case "answered":
      return answered(state, action.step);
    case "recount": {
      const { form, focusKey } = recountRow(state.form, action.sku);
      const focus = focusKey === null ? state.focus : { key: focusKey, n: (state.focus?.n ?? 0) + 1 };
      return { ...state, form, focus };
    }
    case "mergedCodes": {
      const marks: Record<number, LineMark> = {};
      for (const [key, mark] of Object.entries(state.marks)) {
        marks[Number(key)] =
          mark.kind === "justMerged" ? { ...mark, targetCode: action.codes.get(mark.targetId) ?? mark.targetCode } : mark;
      }
      return { ...state, marks };
    }
    case "confirmForm":
      return { ...state, confirmForm: action.form };
    case "confirmInvalid":
      return { ...state, confirmErrors: true };
    case "closeSent":
      return {
        ...state,
        confirmErrors: false,
        closeOutcome: NO_CLOSE_OUTCOME,
        sentConfirm: action.action === "confirm" ? action.body : state.sentConfirm,
      };
    case "closeAnswered":
      return closeAnswered(state, action.step);
  }
}

function closeAnswered(state: CountPageState, result: CloseStep): CountPageState {
  let next: CountPageState = { ...state, closeOutcome: result.outcome, stale: result.stale ?? state.stale };
  if (result.count !== null) next = { ...next, load: { kind: "ok", count: result.count } };
  if (result.notFound) next = { ...next, load: { kind: "notFound" } };
  if (result.conflict !== null) next = { ...next, outcome: { kind: "stateConflict", requestId: result.conflict.requestId } };
  return next;
}

// ======================================================================================
// 盘点页（开单与列表）的列表状态
// ======================================================================================

export type ListView = { readonly kind: "loading" } | { readonly kind: "ok"; readonly counts: readonly StockCount[] } | ReadFailure;

export interface CountsListState {
  /** 第几次读：只收最近一次的回答（翻页、换筛选、重读之后迟到的丢掉）。 */
  readonly seq: number;
  readonly view: ListView;
}

export const INITIAL_COUNTS_LIST: CountsListState = { seq: 1, view: { kind: "loading" } };

/** 读取中（含翻页、换筛选、重读）不留旧内容。 */
export function startListLoad(seq: number): CountsListState {
  return { seq, view: { kind: "loading" } };
}

export function listArrived(state: CountsListState, seq: number, result: CountsPageResult): CountsListState {
  if (seq !== state.seq) return state;
  return { ...state, view: result.kind === "ok" ? { kind: "ok", counts: result.page.items } : result };
}

/** 列表的备注一栏：没写的写长横线。 */
export function noteShown(note: string | null): string {
  return note === null || note.trim() === "" ? "—" : note;
}
