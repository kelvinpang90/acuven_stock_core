// 导入期初（docs/ADMIN_FRONTEND.md 第 2.2 节“期初与上线切换”一行，第 4.2、4.3、4.6、4.7、5 节；契约 §6.3）：
// 读池（GET pools 取第一个，再读 GET pools/{pool_id}，上线切换页 CORE-TASK-175 也用）；在浏览器里读出 CSV、挡下列名与
// 每一行的问题；按文件里的先后逐个用 GET skus?sku_code= 把编码换成 sku_id（中断后接着查没查到的）；拼预览的正文；
// 预览、查看与确认（CORE-TASK-103 沿用 /v1 的路径，前缀 /api/v1/admin）；导入表示的解析、能不能确认、逐行结果的
// 说明与筛选、确认之后按有 entry_id 的行计数；服务端只给 sku_id，编码与名称另按 GET skus?ids= 读一次。
// 上线切换页（CORE-TASK-175）：POST pools/{pool_id}/go-live（没有请求体）、回答的归类与页面显示哪一种样子。
// 都是导出的纯函数（stockImports.test.ts），页面只接线。文字返回中英两份（Text），不返回选好语言的字符串。
// 读文件与 CSV 的问题沿用 api/catalogImports.ts 的读法与写法。

import { readSkuLookup, skuCodeInput, skuLookupPath } from "../components/form";
import type { CsvRow } from "../lib/csv";
import type { Text } from "../lib/lang";
import { request, type Answer } from "../lib/request";
import { pathFor } from "../lib/router";
import type { SubmissionConfig } from "../lib/submission";
import type { Rejection, Sku } from "./catalog";
import {
  SPLIT,
  fileProblemText,
  importNotLoadedText,
  parseImportCsv,
  readFileText,
  rejectionOf,
  type FileProblem,
} from "./catalogImports";
import { fetchSkusByIds } from "./listings";
import { currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import { POOLS_PATH, QUANTITY_MAX, baseFailure, parseQuantity, readPools, type ReadFailure } from "./stock";

export const STOCK_IMPORTS_PATH = "/api/v1/admin/stock-imports";

export function stockImportPath(importId: string): string {
  return `${STOCK_IMPORTS_PATH}/${encodeURIComponent(importId)}`;
}

export function stockConfirmPath(importId: string): string {
  return `${stockImportPath(importId)}/confirm`;
}

export function poolPath(poolId: string): string {
  return `${POOLS_PATH}/${encodeURIComponent(poolId)}`;
}

// --- 站内路径 ---

export function stockImportNewHref(): string {
  return pathFor("stockImportNew");
}

export function stockImportHref(importId: string): string {
  return pathFor("stockImport", { import_id: importId });
}

// --- 回答的解析 ---

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isIntOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value));
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${String(n)} ${many}`;
}

function rowsEn(n: number): string {
  return plural(n, "row", "rows");
}

function skusEn(n: number): string {
  return plural(n, "SKU", "SKUs");
}

function unitsEn(n: number): string {
  return plural(n, "unit", "units");
}

// ======================================================================================
// 库存池
// ======================================================================================

// 取值以 app/services/stock.py 为准。
const LIVE = "live";

/** `GET /api/v1/admin/pools/{pool_id}` 的表示（契约 §6.3 池的查询）。 */
export interface Pool {
  readonly poolId: string;
  readonly locationId: string | null;
  readonly name: string | null;
  /** `initializing` 或 `live`。 */
  readonly status: string;
  readonly wentLiveAt: string | null;
  readonly createdAt: string;
}

/** 池的表示；形状不对为 null。 */
export function readPool(value: unknown): Pool | null {
  if (!isRecord(value)) return null;
  const { pool_id, location_id, name, status, went_live_at, created_at } = value;
  if (!isText(pool_id) || !isText(status) || !isText(created_at)) return null;
  if (!isTextOrNull(location_id) || !isStringOrNull(name) || !isTextOrNull(went_live_at)) return null;
  return { poolId: pool_id, locationId: location_id, name, status, wentLiveAt: went_live_at, createdAt: created_at };
}

export function isLive(pool: Pool): boolean {
  return pool.status === LIVE;
}

export function poolNotLoadedText(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有读到库存池`, en: `${en}. The stock pool was not loaded.` };
}

export type PoolResult =
  | { readonly kind: "ok"; readonly pool: Pool }
  /** 这个租户还没有池。 */
  | { readonly kind: "noPool" }
  | ReadFailure;

function poolFailed(answer: Answer): ReadFailure {
  // 读请求得到 401：弹出重新登录；页面照样写读失败，登录后点重试。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: poolNotLoadedText(baseFailure(answer)), requestId: answer.requestId };
}

export async function fetchPool(poolId: string, options: CallOptions = {}): Promise<PoolResult> {
  const answer = await request(poolPath(poolId), options);
  const pool = answer.kind === "success" ? readPool(answer.data) : null;
  return pool === null ? poolFailed(answer) : { kind: "ok", pool };
}

/** 先读池的列表取第一个（V1 每租户一个，同 api/stock.ts），再读它的表示（要 `status`）。 */
export async function fetchCurrentPool(options: CallOptions = {}): Promise<PoolResult> {
  const answer = await request(POOLS_PATH, options);
  const pools = answer.kind === "success" ? readPools(answer.data) : null;
  if (pools === null) return poolFailed(answer);
  const first = pools[0];
  if (first === undefined) return { kind: "noPool" };
  return fetchPool(first.poolId, options);
}

/** 选文件页打开时：池已上线不显示选文件；读失败也不显示。 */
export type PoolGate =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly poolId: string }
  | { readonly kind: "live" }
  | { readonly kind: "noPool" }
  | ReadFailure;

export function poolGate(result: PoolResult): PoolGate {
  switch (result.kind) {
    case "ok":
      return isLive(result.pool) ? { kind: "live" } : { kind: "ready", poolId: result.pool.poolId };
    case "noPool":
    case "failed":
      return result;
  }
}

export const NO_POOL: Text = { zh: "还没有库存池", en: "There is no stock pool yet." };

/** 库存池已上线那一块（打开选文件页时、预览时、确认时）；去收货与去盘点的链接由 CORE-TASK-139、140 加。 */
export const POOL_LIVE_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "库存池已上线，不能再导入期初", en: "The stock pool is live, so opening stock can no longer be imported" },
  detail: {
    zh: "来了新货，做收货；数不对，做盘点。",
    en: "For new stock, record a receipt. If a number is wrong, do a stock count.",
  },
};

const POOL_ALREADY_LIVE = "POOL_ALREADY_LIVE";

function isPoolLive(answer: Answer): boolean {
  return answer.kind === "business" && answer.error.code === POOL_ALREADY_LIVE;
}

// ======================================================================================
// 上线切换（CORE-TASK-175）：池切 live、页面显示哪一种样子
// ======================================================================================

export function goLivePath(poolId: string): string {
  return `${poolPath(poolId)}/go-live`;
}

export function goLiveHref(): string {
  return pathFor("goLive");
}

export function stockOverviewHref(): string {
  return pathFor("stock");
}

/** 标题下面状态一格：初始化黄色、已上线绿色；认不得的写原文。 */
export function poolStatusLabel(pool: Pool): { readonly text: Text; readonly tone: "warning" | "success" | "info" } {
  if (isLive(pool)) return { text: { zh: "已上线", en: "Live" }, tone: "success" };
  if (pool.status === "initializing") return { text: { zh: "初始化", en: "Setup" }, tone: "warning" };
  return { text: { zh: pool.status, en: pool.status }, tone: "info" };
}

/**
 * 切换结果未知时可以放弃：放弃后换新提交键并重读池，按读到的显示（第 4.3 节）。池已 live 时服务端原样返回，
 * 换新键再交也不会切两次。
 */
export const GO_LIVE_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };

/** 切换没有请求体。 */
export async function postGoLive(poolId: string, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(goLivePath(poolId), { ...withCsrf(options), idempotencyKey });
}

/** 确定没有生效：原因加“没有切换”。 */
export function notWentLiveText(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有切换`, en: `${en}. The stock pool did not go live.` };
}

/** 结果未知：第 4 步里的提示，下面是用同一提交重试与放弃这次提交。 */
export const GO_LIVE_UNKNOWN: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "不知道有没有切换", en: "We do not know if the stock pool went live" },
  detail: {
    zh: "用同一提交重试是安全的：已经切换就显示当时的结果，没有切换就执行一次。",
    en: "Retrying the same submission is safe. If it went live, you see that result. If not, it runs once.",
  },
};

export const GO_LIVE_DISCARD_HINT: Text = {
  zh: "放弃后会重新读取库存池的状态。",
  en: "Discarding reloads the status of the stock pool.",
};

/** 刚切换：绿色提示。 */
export const WENT_LIVE_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "库存池已上线", en: "The stock pool is live" },
  detail: {
    zh: "从现在起可以收货、盘点和处理平台订单。",
    en: "You can now record receipts, do stock counts and process platform orders.",
  },
};

/** 带重放标记的回答：之前已切换。 */
export const ALREADY_WENT_LIVE: Text = { zh: "库存池之前已切换上线", en: "The stock pool had already gone live" };

export interface GoLiveFailure {
  readonly text: Text;
  readonly requestId: string | null;
}

export type GoLiveStep =
  /** 进行中或结果未知：看提交键的阶段。 */
  | { readonly kind: "pending" }
  /** 用回答里的池显示；`replayed` 是同键重试得到的重放。池早已被别人切换时回答一样是 200，照刚切换的显示。 */
  | { readonly kind: "live"; readonly pool: Pool; readonly replayed: boolean }
  /** 成功而读不出池：重读，按读到的显示。 */
  | { readonly kind: "reread" }
  /** 确定没有生效：第 4 步里写原因与请求编号，切换上线照样能再点。 */
  | ({ readonly kind: "notApplied" } & GoLiveFailure);

export function goLiveStep(answer: Answer): GoLiveStep {
  switch (answer.kind) {
    case "success": {
      const pool = readPool(answer.data);
      return pool === null ? { kind: "reread" } : { kind: "live", pool, replayed: answer.replayed };
    }
    case "business":
    case "notApplied":
    case "session":
      return { kind: "notApplied", text: notWentLiveText(baseFailure(answer)), requestId: answer.requestId };
    case "inProgress":
    case "unknown":
      return { kind: "pending" };
  }
}

export type PoolLoad = { readonly kind: "loading" } | PoolResult;

/** 已上线时上面那一条：刚切换写绿色提示，重放写之前已切换，打开时就已上线的不写。 */
export type GoLiveNotice = "none" | "switched" | "replayed";

export interface GoLivePageState {
  /** 第几次读池：只收最近一次的回答。 */
  readonly seq: number;
  readonly load: PoolLoad;
  readonly notice: GoLiveNotice;
  readonly failure: GoLiveFailure | null;
}

export const INITIAL_GO_LIVE_PAGE: GoLivePageState = { seq: 1, load: { kind: "loading" }, notice: "none", failure: null };

export type GoLivePageAction =
  | { readonly type: "read"; readonly seq: number }
  | { readonly type: "arrived"; readonly seq: number; readonly result: PoolResult }
  | { readonly type: "sent" }
  | { readonly type: "answered"; readonly step: GoLiveStep };

export function goLivePageReducer(state: GoLivePageState, action: GoLivePageAction): GoLivePageState {
  switch (action.type) {
    case "read":
      // 读取中与读失败都不留旧内容；重读到已上线的照打开时就已上线的显示（分不出是不是这次切换的）。
      return { seq: action.seq, load: { kind: "loading" }, notice: "none", failure: null };
    case "arrived":
      return action.seq === state.seq ? { ...state, load: action.result } : state;
    case "sent":
      return { ...state, failure: null };
    case "answered":
      switch (action.step.kind) {
        case "live":
          return {
            ...state,
            load: { kind: "ok", pool: action.step.pool },
            notice: action.step.replayed ? "replayed" : "switched",
            failure: null,
          };
        case "notApplied":
          return { ...state, failure: { text: action.step.text, requestId: action.step.requestId } };
        case "reread":
        case "pending":
          return state;
      }
  }
}

export type GoLiveView =
  | { readonly kind: "loading" }
  | { readonly kind: "noPool" }
  | ReadFailure
  /** 初始化：上线之前的四步。 */
  | { readonly kind: "before"; readonly pool: Pool }
  /** 已上线：接下来的三步，没有导入期初与切换上线。 */
  | { readonly kind: "after"; readonly pool: Pool; readonly notice: GoLiveNotice };

export function goLiveView(state: GoLivePageState): GoLiveView {
  const { load } = state;
  if (load.kind !== "ok") return load;
  return isLive(load.pool) ? { kind: "after", pool: load.pool, notice: state.notice } : { kind: "before", pool: load.pool };
}

// ======================================================================================
// 文件：读出、逐行检查
// ======================================================================================

/** 两列都要，先后不限；没有可以整列不写的列。 */
export const STOCK_COLUMNS = ["sku_code", "quantity"] as const;

/** 检查通过的一行：编码去了首尾空白，件数是整数。`line` 是 lib/csv.ts 给的文件里的行号。 */
export interface OpeningRow {
  readonly line: number;
  readonly code: string;
  readonly quantity: number;
}

/** 浏览器里挡下的一行的一个问题；有一个就不发任何请求。 */
export type RowProblem =
  | { readonly kind: "codeEmpty"; readonly line: number }
  | { readonly kind: "codeInvalid"; readonly line: number }
  /** 同一个编码（去首尾空白、不分 ASCII 大小写）写了两行：写在后面那行上，带第一次出现的行号。 */
  | { readonly kind: "codeDuplicate"; readonly line: number; readonly firstLine: number; readonly code: string }
  | { readonly kind: "quantityEmpty"; readonly line: number }
  /** `value` 是去了首尾空白的原文。 */
  | { readonly kind: "quantityInvalid"; readonly line: number; readonly value: string };

export type StockFileProblem = FileProblem | { readonly kind: "rows"; readonly problems: readonly RowProblem[] };

export type StockFileResult =
  | {
      readonly ok: true;
      readonly rows: readonly OpeningRow[];
      /** 几个 SKU（行数，编码已不重复）、共几件。 */
      readonly skuCount: number;
      readonly units: number;
    }
  | { readonly ok: false; readonly problem: StockFileProblem };

/** 比编码是否相同：去首尾空白（调用方已去）、只把 ASCII 大写字母换成小写。 */
export function codeKey(code: string): string {
  return code.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function cell(row: CsvRow, column: string): string {
  const value = Object.hasOwn(row.fields, column) ? row.fields[column] : undefined;
  return typeof value === "string" ? value : "";
}

/**
 * 每一行检查编码与件数，问题一次全列出（按行，同一行先编码后件数）。件数去首尾空白后只能是 0 到 1000000 的数字，
 * 不用 parseCsv 的 integerColumns（它遇到第一个错就停）；编码用 SkuPicker 的格式检查。
 */
export function checkOpeningRows(csvRows: readonly CsvRow[]): StockFileResult {
  const problems: RowProblem[] = [];
  const rows: OpeningRow[] = [];
  const firstLine = new Map<string, number>();
  for (const row of csvRows) {
    const { line } = row;
    const input = skuCodeInput(cell(row, "sku_code"));
    let code: string | null = null;
    if (input.kind === "empty") {
      problems.push({ kind: "codeEmpty", line });
    } else if (input.kind === "invalid") {
      problems.push({ kind: "codeInvalid", line });
    } else {
      const key = codeKey(input.code);
      const first = firstLine.get(key);
      if (first === undefined) {
        firstLine.set(key, line);
        code = input.code;
      } else {
        problems.push({ kind: "codeDuplicate", line, firstLine: first, code: input.code });
      }
    }
    const rawQuantity = cell(row, "quantity");
    const quantity = parseQuantity(rawQuantity);
    if (rawQuantity.trim() === "") problems.push({ kind: "quantityEmpty", line });
    else if (quantity === null) problems.push({ kind: "quantityInvalid", line, value: rawQuantity.trim() });
    if (code !== null && quantity !== null) rows.push({ line, code, quantity });
  }
  if (problems.length > 0) return { ok: false, problem: { kind: "rows", problems } };
  const units = rows.reduce((sum, row) => sum + row.quantity, 0);
  return { ok: true, rows, skuCount: rows.length, units };
}

/** 解码之后的文字：CSV 的错误、列名（只收 sku_code 与 quantity）、没有行，再逐行检查。 */
export function readOpeningText(text: string): StockFileResult {
  const parsed = parseImportCsv(text, STOCK_COLUMNS, []);
  return parsed.ok ? checkOpeningRows(parsed.rows) : parsed;
}

/** 读出来的文件内容：不超过 128 KiB，严格按 UTF-8 解码。 */
export function readOpeningFile(bytes: Uint8Array): StockFileResult {
  const read = readFileText(bytes);
  return read.ok ? readOpeningText(read.text) : read;
}

/** 选好的文件下面那一行：几个 SKU、共几件。 */
export function openingSummaryText(skuCount: number, units: number): Text {
  return {
    zh: `${String(skuCount)} 个 SKU，共 ${String(units)} 件`,
    en: `${skusEn(skuCount)}, ${unitsEn(units)}`,
  };
}

const QUANTITY_RANGE = `0 到 ${String(QUANTITY_MAX)}`;
const QUANTITY_RANGE_EN = `0 to ${String(QUANTITY_MAX)}`;

export function rowProblemText(problem: RowProblem): Text {
  const n = String(problem.line);
  switch (problem.kind) {
    case "codeEmpty":
      return { zh: `第 ${n} 行 sku_code 没有填`, en: `Row ${n}: sku_code is empty` };
    case "codeInvalid":
      return {
        zh: `第 ${n} 行 sku_code 写得不对，要 1 到 64 个英文字母、数字或符号`,
        en: `Row ${n}: sku_code is invalid. Use 1 to 64 English letters, digits or symbols`,
      };
    case "codeDuplicate":
      return {
        zh: `第 ${n} 行 sku_code 和第 ${String(problem.firstLine)} 行重复：${problem.code}`,
        en: `Row ${n}: sku_code repeats row ${String(problem.firstLine)}: ${problem.code}`,
      };
    case "quantityEmpty":
      return { zh: `第 ${n} 行 quantity 没有填。没有货就填 0`, en: `Row ${n}: quantity is empty. Enter 0 if there is no stock` };
    case "quantityInvalid":
      return {
        zh: `第 ${n} 行 quantity 是 ${problem.value}，要填 ${QUANTITY_RANGE} 的整数`,
        en: `Row ${n}: quantity is ${problem.value}. Enter a whole number from ${QUANTITY_RANGE_EN}`,
      };
  }
}

/** 文件框下面的错误提示：标题、下一步（没有为 null）与逐条列出的几项。 */
export interface ProblemNotice {
  readonly title: Text;
  readonly detail: Text | null;
  readonly items: readonly Text[];
}

export function stockFileProblemText(problem: StockFileProblem): ProblemNotice {
  if (problem.kind === "rows") {
    const lines = new Set(problem.problems.map((item) => item.line)).size;
    return {
      title: {
        zh: `有 ${String(lines)} 行要改，改好再选一次`,
        en: `Fix ${rowsEn(lines)}, then choose the file again`,
      },
      detail: null,
      items: problem.problems.map(rowProblemText),
    };
  }
  // 超过 100 行只写拆成几个文件（期初每行一个 SKU，没有要放在一起的行）。
  const text = fileProblemText(problem, { tooManyRowsDetail: SPLIT });
  return { title: text.title, detail: text.detail, items: [] };
}

// ======================================================================================
// 按编码换成 sku_id：按文件里的先后一个一个查，查完才判
// ======================================================================================

export type CodeResult = { readonly kind: "found"; readonly skuId: string } | { readonly kind: "notFound" };

/** 每个编码查到了什么；还没查的为 null。换了文件就整个作废。 */
export interface LookupProgress {
  readonly codes: readonly string[];
  readonly results: readonly (CodeResult | null)[];
}

export function startLookups(rows: readonly OpeningRow[]): LookupProgress {
  return { codes: rows.map((row) => row.code), results: rows.map(() => null) };
}

/** 下一个要查的（按文件里的先后）；都查过了为 null。已查到的不再查。 */
export function nextLookup(progress: LookupProgress): number | null {
  const index = progress.results.findIndex((result) => result === null);
  return index < 0 ? null : index;
}

export function withLookup(progress: LookupProgress, index: number, result: CodeResult): LookupProgress {
  return { ...progress, results: progress.results.map((old, i) => (i === index ? result : old)) };
}

/** 正在查第几个、共几个（`index` 从 0 起）。 */
export function lookupCountText(index: number, total: number): Text {
  return {
    zh: `正在查 SKU 编码：第 ${String(index + 1)} 个，共 ${String(total)} 个`,
    en: `Looking up SKU codes: ${String(index + 1)} of ${String(total)}`,
  };
}

/** 查一个编码：查到（停用的与已合并的也算，由服务端逐行判）、没有，或中途断了、服务器出错。 */
export type LookupStep = CodeResult | { readonly kind: "failed"; readonly requestId: string | null };

export function lookupStep(answer: Answer): LookupStep {
  // 读请求得到 401：弹出重新登录；停下，登录后点重试接着查。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  const result = readSkuLookup(answer);
  switch (result.kind) {
    case "found":
      return { kind: "found", skuId: result.sku.sku_id };
    case "notFound":
      return { kind: "notFound" };
    case "invalid":
    case "session":
    case "failed":
      return { kind: "failed", requestId: result.requestId };
  }
}

export async function lookUpCode(code: string, options: CallOptions = {}): Promise<LookupStep> {
  return lookupStep(await request(skuLookupPath(code), options));
}

export interface MissingCode {
  readonly line: number;
  readonly code: string;
}

export type LookupOutcome =
  /** 全部查到：按文件里的先后。 */
  | { readonly kind: "done"; readonly skuIds: readonly string[] }
  /** 有找不到的：一次全列出，不发预览。 */
  | { readonly kind: "notFound"; readonly missing: readonly MissingCode[] }
  /** 中途停下：`progress` 留着，重试接着查没查到的。 */
  | { readonly kind: "stopped"; readonly progress: LookupProgress; readonly requestId: string | null };

/** 全部查完才判。还有没查的是页面缺陷。 */
export function finishLookups(rows: readonly OpeningRow[], progress: LookupProgress): LookupOutcome {
  const missing: MissingCode[] = [];
  const skuIds: string[] = [];
  for (const [i, row] of rows.entries()) {
    const result = progress.results[i];
    if (result === null || result === undefined) throw new Error(`第 ${String(row.line)} 行的编码还没查`);
    if (result.kind === "notFound") missing.push({ line: row.line, code: row.code });
    else skuIds.push(result.skuId);
  }
  return missing.length > 0 ? { kind: "notFound", missing } : { kind: "done", skuIds };
}

export interface LookupHooks {
  /** 还是不是这一份文件；换了文件就为假，迟到的回答丢掉。 */
  readonly isCurrent: () => boolean;
  /** 要查第 `index` 个了（页面写查到第几个）。 */
  readonly onLookup: (index: number, progress: LookupProgress) => void;
}

/**
 * 从 `from` 接着查：一次只发一个，等回答到了再发下一个。换了文件（`isCurrent` 为假）就停下、返回 null，
 * 不再通知页面。中途断了或服务器出错时停下，返回已查到的，重试时传回来。
 */
export async function runLookups(
  rows: readonly OpeningRow[],
  from: LookupProgress,
  hooks: LookupHooks,
  lookUp: (code: string) => Promise<LookupStep> = (code) => lookUpCode(code),
): Promise<LookupOutcome | null> {
  let progress = from;
  for (;;) {
    if (!hooks.isCurrent()) return null;
    const index = nextLookup(progress);
    if (index === null) return finishLookups(rows, progress);
    hooks.onLookup(index, progress);
    const step = await lookUp(progress.codes[index] ?? "");
    if (!hooks.isCurrent()) return null;
    if (step.kind === "failed") return { kind: "stopped", progress, requestId: step.requestId };
    progress = withLookup(progress, index, step);
  }
}

export function missingTitle(count: number): Text {
  return {
    zh: `有 ${String(count)} 个编码在目录里找不到`,
    en: count === 1 ? "1 code is not in the catalog" : `${String(count)} codes are not in the catalog`,
  };
}

export function missingItemText(missing: MissingCode): Text {
  return { zh: `第 ${String(missing.line)} 行 ${missing.code}`, en: `Row ${String(missing.line)} ${missing.code}` };
}

export const MISSING_DETAIL: Text = {
  zh: "核对编码，或先到目录导入里新建 SKU。",
  en: "Check the codes, or create the SKUs in Catalog import first.",
};

export const LOOKUP_STOPPED: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "没有查完 SKU 编码", en: "The SKU codes were not all looked up" },
  detail: { zh: "还没有预览，库存没有变。", en: "Nothing was previewed and stock has not changed." },
};

// ======================================================================================
// 预览与确认
// ======================================================================================

export interface StockRowBody {
  readonly sku_id: string;
  readonly quantity: number;
}

/** `POST /api/v1/admin/stock-imports` 的正文：每行恰好 `sku_id` 与整数的 `quantity`，按文件里的先后。 */
export interface StockPreviewBody {
  readonly pool_id: string;
  readonly rows: readonly StockRowBody[];
}

export function previewBody(poolId: string, rows: readonly OpeningRow[], skuIds: readonly string[]): StockPreviewBody {
  if (skuIds.length !== rows.length) throw new Error("查到的 sku_id 与行数对不上");
  return {
    pool_id: poolId,
    rows: rows.map((row, i) => ({ sku_id: skuIds[i] ?? "", quantity: row.quantity })),
  };
}

/** 预览结果未知时可以放弃：预览不改库存，换新键再交也不会重复记（第 4.3 节）。 */
export const STOCK_PREVIEW_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };
/** 期初确认结果未知时只许同键重试，没有放弃（第 4.3 节）。 */
export const STOCK_CONFIRM_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: true };

function withCsrf(options: CallOptions) {
  const token = currentSession()?.csrfToken;
  return { ...options, method: "POST" as const, ...(token === undefined ? {} : { csrfToken: token }) };
}

export async function postStockPreview(
  body: StockPreviewBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(STOCK_IMPORTS_PATH, { ...withCsrf(options), body, idempotencyKey });
}

/** 确认没有请求体。 */
export async function postStockConfirm(importId: string, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(stockConfirmPath(importId), { ...withCsrf(options), idempotencyKey });
}

export type StockPreviewOutcome =
  | { readonly kind: "none" }
  /** 预览成功：页面打开 `stock-imports/{import_id}`。 */
  | { readonly kind: "opened"; readonly importId: string }
  /** 预览成功，但回答里读不出 `import_id`。 */
  | { readonly kind: "unread"; readonly requestId: string | null }
  /** POOL_ALREADY_LIVE：换成库存池已上线那一块。 */
  | { readonly kind: "poolLive" }
  | { readonly kind: "rejected"; readonly rejection: Rejection };

export function stockPreviewOutcome(answer: Answer): StockPreviewOutcome {
  if (answer.kind === "success") {
    const id: unknown = isRecord(answer.data) ? answer.data.import_id : null;
    return isText(id) ? { kind: "opened", importId: id } : { kind: "unread", requestId: answer.requestId };
  }
  if (isPoolLive(answer)) return { kind: "poolLive" };
  const rejection = rejectionOf(answer);
  return rejection === null ? { kind: "none" } : { kind: "rejected", rejection };
}

// ======================================================================================
// 导入的表示（契约 §6.3：GET、预览与确认的回答相同）
// ======================================================================================

export const PREVIEW_RESULTS = [
  "invalid_format",
  "duplicate_sku",
  "sku_not_found",
  "sku_merged",
  "already_opened",
  "ok",
] as const;
export type PreviewResult = (typeof PREVIEW_RESULTS)[number];

const STATUSES = ["previewed", "expired", "confirmed"] as const;
export type ImportStatus = (typeof STATUSES)[number];

const FAILURES = ["sku_not_found", "sku_merged", "already_opened"] as const;
export type Failure = (typeof FAILURES)[number];

export interface PreviewRow {
  readonly index: number;
  /** 只在是字符串时回显，否则为 null。 */
  readonly skuId: string | null;
  /** 只在是整数时回显，否则为 null。 */
  readonly quantity: number | null;
  readonly result: PreviewResult;
}

export interface StockImportSummary {
  readonly counts: Readonly<Record<PreviewResult, number>>;
  /** ok 的行数，含 0 件的；确认按钮不用它。 */
  readonly executableRows: number;
  readonly executableQuantity: number;
}

interface ConfirmRowBase {
  readonly index: number;
  readonly skuId: string | null;
  readonly quantity: number | null;
}

/** 确认的一行：已记（0 件的 `entryId` 为 null）、跳过（预览不合格）、没有记（确认时重查不合格）。 */
export type ConfirmRow =
  | (ConfirmRowBase & { readonly outcome: "created"; readonly entryId: string | null })
  | (ConfirmRowBase & { readonly outcome: "skipped"; readonly previewResult: PreviewResult })
  | (ConfirmRowBase & { readonly outcome: "failed"; readonly failure: Failure });

export interface StockImport {
  readonly importId: string;
  readonly poolId: string;
  readonly status: ImportStatus;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly confirmedAt: string | null;
  readonly rows: readonly PreviewRow[];
  readonly summary: StockImportSummary;
  /** 确认之后才有。 */
  readonly result: readonly ConfirmRow[] | null;
}

function readPreviewRow(value: unknown): PreviewRow | null {
  if (!isRecord(value)) return null;
  const { index, sku_id, quantity, result } = value;
  if (!isCount(index) || !isStringOrNull(sku_id) || !isIntOrNull(quantity) || !oneOf(PREVIEW_RESULTS, result)) {
    return null;
  }
  return { index, skuId: sku_id, quantity, result };
}

function readSummary(value: unknown): StockImportSummary | null {
  if (!isRecord(value)) return null;
  const rawCounts = value.counts;
  const { executable_rows, executable_quantity } = value;
  if (!isRecord(rawCounts) || !isCount(executable_rows) || !isCount(executable_quantity)) return null;
  const counts = {} as Record<PreviewResult, number>;
  for (const result of PREVIEW_RESULTS) {
    const n = rawCounts[result];
    if (!isCount(n)) return null;
    counts[result] = n;
  }
  return { counts, executableRows: executable_rows, executableQuantity: executable_quantity };
}

function readConfirmRow(value: unknown): ConfirmRow | null {
  if (!isRecord(value)) return null;
  const { index, sku_id, quantity, outcome, entry_id, preview_result, failure } = value;
  if (!isCount(index) || !isStringOrNull(sku_id) || !isIntOrNull(quantity)) return null;
  const base: ConfirmRowBase = { index, skuId: sku_id, quantity };
  switch (outcome) {
    case "created":
      return isTextOrNull(entry_id) ? { ...base, outcome: "created", entryId: entry_id } : null;
    case "skipped":
      return oneOf(PREVIEW_RESULTS, preview_result) ? { ...base, outcome: "skipped", previewResult: preview_result } : null;
    case "failed":
      return oneOf(FAILURES, failure) ? { ...base, outcome: "failed", failure } : null;
    default:
      return null;
  }
}

function readList<T>(value: unknown, read: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const items: T[] = [];
  for (const raw of value) {
    const item = read(raw);
    if (item === null) return null;
    items.push(item);
  }
  return items;
}

/** 导入的表示；形状不对为 null。已确认的要有 `result`，别的没有。 */
export function readStockImport(value: unknown): StockImport | null {
  if (!isRecord(value)) return null;
  const { import_id, pool_id, status, expires_at, created_at, confirmed_at } = value;
  if (!isText(import_id) || !isText(pool_id) || !oneOf(STATUSES, status)) return null;
  if (!isText(expires_at) || !isText(created_at) || !isTextOrNull(confirmed_at)) return null;
  const rows = readList(value.rows, readPreviewRow);
  const summary = readSummary(value.summary);
  if (rows === null || summary === null) return null;
  let result: ConfirmRow[] | null = null;
  if (status === "confirmed") {
    result = readList(value.result, readConfirmRow);
    if (result === null) return null;
  } else if (value.result !== null) {
    return null;
  }
  return {
    importId: import_id,
    poolId: pool_id,
    status,
    expiresAt: expires_at,
    createdAt: created_at,
    confirmedAt: confirmed_at,
    rows,
    summary,
    result,
  };
}

// --- 读一次导入 ---

export type StockImportResult =
  | { readonly kind: "ok"; readonly imp: StockImport }
  /** STOCK_IMPORT_NOT_FOUND（跨租户相同）。 */
  | { readonly kind: "notFound" }
  | ReadFailure;

/** GET 的回答：404 是不存在；别的读不到的一律读失败。 */
export function readStockImportAnswer(answer: Answer): StockImportResult {
  if (answer.kind === "business" && answer.status === 404) return { kind: "notFound" };
  const imp = answer.kind === "success" ? readStockImport(answer.data) : null;
  if (imp !== null) return { kind: "ok", imp };
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: importNotLoadedText(baseFailure(answer)), requestId: answer.requestId };
}

export async function fetchStockImport(importId: string, options: CallOptions = {}): Promise<StockImportResult> {
  return readStockImportAnswer(await request(stockImportPath(importId), options));
}

// ======================================================================================
// 预览：能不能确认、标题与按钮
// ======================================================================================

/** 确认后会记下的：件数大于 0 的 ok 行有几行、共几件（不用 summary 的 executable_rows，它把 0 件的也算进去）。 */
export interface Recordable {
  readonly skus: number;
  readonly units: number;
  /** 件数为 0 的 ok 行。 */
  readonly zero: number;
  /** ok 的行（含 0 件的）。 */
  readonly ready: number;
}

export function recordable(imp: StockImport): Recordable {
  let skus = 0;
  let units = 0;
  let zero = 0;
  for (const row of imp.rows) {
    if (row.result !== "ok") continue;
    const quantity = row.quantity ?? 0;
    if (quantity > 0) {
      skus += 1;
      units += quantity;
    } else {
      zero += 1;
    }
  }
  return { skus, units, zero, ready: skus + zero };
}

/** 等待确认、且有件数大于 0 的 ok 行，才有确认按钮；过期、已确认、都不能导入、都是 0 件的都没有。 */
export function canConfirm(imp: StockImport): boolean {
  return imp.status === "previewed" && recordable(imp).skus > 0;
}

/** 等待确认时的几种样子：可以确认、一行都不能导入、可以导入的都是 0 件；过期另写。 */
export type PreviewKind = "confirmable" | "noneReady" | "allZero" | "expired" | "confirmed";

export function previewKind(imp: StockImport): PreviewKind {
  if (imp.status !== "previewed") return imp.status;
  const counts = recordable(imp);
  if (counts.skus > 0) return "confirmable";
  return counts.ready === 0 ? "noneReady" : "allZero";
}

/** 预览那一块的标题。 */
export function previewTitle(imp: StockImport): Text {
  const total = imp.rows.length;
  const counts = recordable(imp);
  if (counts.ready > 0 && counts.skus === 0) return { zh: "没有要记的期初", en: "No opening stock to record" };
  if (counts.ready === total) {
    return {
      zh: `${String(total)} 行都可以导入`,
      en: total === 1 ? "The 1 row is ready to import" : `All ${String(total)} rows are ready to import`,
    };
  }
  if (counts.ready === 0) {
    return {
      zh: `${String(total)} 行都不能导入`,
      en: total === 1 ? "The 1 row cannot be imported" : `None of the ${String(total)} rows can be imported`,
    };
  }
  return {
    zh: `${String(total)} 行里有 ${String(counts.ready)} 行可以导入`,
    en: `${String(counts.ready)} of ${String(total)} rows ${counts.ready === 1 ? "is" : "are"} ready to import`,
  };
}

/** 确认之后会怎样：给几个 SKU 记期初、共几件；0 件的几行不记，另外几行跳过。 */
export function previewPlanText(imp: StockImport): Text {
  const counts = recordable(imp);
  if (counts.ready === 0) {
    return {
      zh: "照下面逐行的说明处理，再重新预览。",
      en: "Follow the details for each row below, then preview again.",
    };
  }
  if (counts.skus === 0) {
    return {
      zh: "可以导入的几行都是 0 件，不用确认。",
      en: "All the rows that are ready have 0 units, so there is nothing to confirm.",
    };
  }
  const skipped = imp.rows.length - counts.ready;
  const zh = [`确认后给 ${String(counts.skus)} 个 SKU 记期初，共 ${String(counts.units)} 件。`];
  const en = [`Confirming records opening stock for ${skusEn(counts.skus)}, ${unitsEn(counts.units)} in total.`];
  const zeroZh = `${String(counts.zero)} 行是 0 件，不记`;
  const skippedZh = `另外 ${String(skipped)} 行跳过`;
  if (counts.zero > 0 && skipped > 0) zh.push(`${zeroZh}；${skippedZh}。`);
  else if (counts.zero > 0) zh.push(`${zeroZh}。`);
  else if (skipped > 0) zh.push(`${skippedZh}。`);
  if (counts.zero > 0) {
    en.push(counts.zero === 1 ? "1 row has 0 units and is not recorded." : `${String(counts.zero)} rows have 0 units and are not recorded.`);
  }
  if (skipped > 0) {
    en.push(skipped === 1 ? "The other row is skipped." : `The other ${String(skipped)} rows are skipped.`);
  }
  return { zh: zh.join(""), en: en.join(" ") };
}

/** 确认按钮：导入几个 SKU（件数大于 0 的 ok 行）、共几件。 */
export function confirmLabel(imp: StockImport): Text {
  const { skus, units } = recordable(imp);
  return {
    zh: `导入 ${String(skus)} 个 SKU，共 ${String(units)} 件`,
    en: `Import ${skusEn(skus)}, ${unitsEn(units)}`,
  };
}

/** 确认按钮旁边：记下后不能撤销与记错了怎么改（不弹确认框）。 */
export const IRREVERSIBLE: Text = {
  zh: "记下后不能撤销。上线前发现记错，到流水里更正那一笔，再导入正确的数；上线后只能靠盘点改。",
  en: "This cannot be undone. If you find a mistake before go-live, correct that entry in the ledger and import the right number. After go-live, only a stock count can change it.",
};

/** 已过有效期（打开时，或确认得到 IMPORT_EXPIRED 后重读）。 */
export const EXPIRED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "预览已过有效期", en: "The preview has expired" },
  detail: { zh: "库存没有变。请重新选文件预览。", en: "Stock has not changed. Choose the file again to preview it." },
};

/**
 * 重新选文件的按钮：还有不能导入的行时写改好文件再选，否则写重新选文件；不能确认时它是主按钮。
 * 池已上线时没有这个按钮。
 */
export function rechooseButton(imp: StockImport): { readonly fix: boolean; readonly primary: boolean } {
  const fix = imp.status === "previewed" && recordable(imp).ready < imp.rows.length;
  return { fix, primary: !canConfirm(imp) };
}

/** 汇总的几格：可以导入（件数大于 0）、0 件不记，其余结果只列有的。 */
export interface Figure {
  readonly label: Text;
  readonly count: number;
}

export const ZERO_LABEL: Text = { zh: "0 件，不记", en: "0 units, not recorded" };

export const PREVIEW_RESULT_LABELS: Readonly<Record<PreviewResult, Text>> = {
  ok: { zh: "可以导入", en: "Ready" },
  invalid_format: { zh: "没填对", en: "Invalid" },
  duplicate_sku: { zh: "SKU 重复", en: "Duplicate SKU" },
  sku_not_found: { zh: "目录里没有", en: "Not in catalog" },
  sku_merged: { zh: "SKU 已合并", en: "SKU merged" },
  already_opened: { zh: "已有期初", en: "Already opened" },
};

// 照视觉稿的先后：可以导入、0 件不记、已有期初、已合并，后面是视觉稿没画的三种。
const FIGURE_ORDER: readonly Exclude<PreviewResult, "ok">[] = [
  "already_opened",
  "sku_merged",
  "sku_not_found",
  "duplicate_sku",
  "invalid_format",
];

export function previewFigures(imp: StockImport): Figure[] {
  const counts = recordable(imp);
  const figures: Figure[] = [{ label: PREVIEW_RESULT_LABELS.ok, count: counts.skus }];
  if (counts.zero > 0) figures.push({ label: ZERO_LABEL, count: counts.zero });
  for (const result of FIGURE_ORDER) {
    const count = imp.rows.filter((row) => row.result === result).length;
    if (count > 0) figures.push({ label: PREVIEW_RESULT_LABELS[result], count });
  }
  return figures;
}

// ======================================================================================
// 确认的回答与导入页的状态
// ======================================================================================

export type ConfirmStep =
  /** 进行中或结果未知：看提交键的阶段。 */
  | { readonly kind: "pending" }
  /** 用确认的回答直接显示结果，不再读一次；`replayed` 是同键重试得到的重放。 */
  | { readonly kind: "done"; readonly imp: StockImport; readonly replayed: boolean }
  /** IMPORT_EXPIRED 或 STOCK_IMPORT_NOT_FOUND，或成功而读不出：重读，按读到的显示。 */
  | { readonly kind: "reread" }
  /** POOL_ALREADY_LIVE：显示库存池已上线那一块，逐行结果照样显示。 */
  | { readonly kind: "poolLive" }
  | { readonly kind: "rejected"; readonly rejection: Rejection };

const REREAD_CODES: ReadonlySet<string> = new Set(["IMPORT_EXPIRED", "STOCK_IMPORT_NOT_FOUND"]);

export function confirmStep(answer: Answer): ConfirmStep {
  if (answer.kind === "success") {
    const imp = readStockImport(answer.data);
    return imp === null ? { kind: "reread" } : { kind: "done", imp, replayed: answer.replayed };
  }
  if (answer.kind === "business" && REREAD_CODES.has(answer.error.code)) return { kind: "reread" };
  if (isPoolLive(answer)) return { kind: "poolLive" };
  const rejection = rejectionOf(answer);
  return rejection === null ? { kind: "pending" } : { kind: "rejected", rejection };
}

/** 服务端只给 sku_id：编码与名称按 ids 另读；没读到时逐行结果照样显示，先写 ID。 */
export type SkuCodes =
  | { readonly kind: "loading" }
  | { readonly kind: "ok"; readonly skus: ReadonlyMap<string, Sku> }
  | { readonly kind: "failed"; readonly requestId: string | null };

export type ImportLoad = { readonly kind: "loading" } | StockImportResult;

export type ConfirmNotice =
  | { readonly kind: "none" }
  /** 带重放标记的回答：上面写这次导入之前已确认过。 */
  | { readonly kind: "replayed" }
  | { readonly kind: "poolLive" }
  | { readonly kind: "rejected"; readonly rejection: Rejection };

export interface ImportPageState {
  /** 第几次读这次导入：只收最近一次的回答。 */
  readonly seq: number;
  readonly load: ImportLoad;
  readonly notice: ConfirmNotice;
  /** 第几次读编码；0 是没有在读的。 */
  readonly codesSeq: number;
  readonly codes: SkuCodes;
}

export const INITIAL_IMPORT_PAGE: ImportPageState = {
  seq: 1,
  load: { kind: "loading" },
  notice: { kind: "none" },
  codesSeq: 0,
  codes: { kind: "loading" },
};

export type ImportPageAction =
  | { readonly type: "read"; readonly seq: number }
  | { readonly type: "arrived"; readonly seq: number; readonly result: StockImportResult }
  | { readonly type: "codesRead"; readonly seq: number }
  | { readonly type: "codesArrived"; readonly seq: number; readonly codes: SkuCodes }
  | { readonly type: "confirmSent" }
  | { readonly type: "confirmed"; readonly step: ConfirmStep };

function confirmArrived(state: ImportPageState, step: ConfirmStep): ImportPageState {
  switch (step.kind) {
    case "done":
      return {
        ...state,
        load: { kind: "ok", imp: step.imp },
        notice: step.replayed ? { kind: "replayed" } : { kind: "none" },
      };
    case "poolLive":
      return { ...state, notice: { kind: "poolLive" } };
    case "rejected":
      return { ...state, notice: { kind: "rejected", rejection: step.rejection } };
    case "reread":
    case "pending":
      return state;
  }
}

export function importPageReducer(state: ImportPageState, action: ImportPageAction): ImportPageState {
  switch (action.type) {
    case "read":
      // 读取中与读失败都不留旧内容；在读的编码作废。
      return { seq: action.seq, load: { kind: "loading" }, notice: { kind: "none" }, codesSeq: 0, codes: { kind: "loading" } };
    case "arrived":
      return action.seq === state.seq ? { ...state, load: action.result } : state;
    case "codesRead":
      return { ...state, codesSeq: action.seq, codes: { kind: "loading" } };
    case "codesArrived":
      return action.seq === state.codesSeq ? { ...state, codes: action.codes } : state;
    case "confirmSent":
      return { ...state, notice: { kind: "none" } };
    case "confirmed":
      return confirmArrived(state, action.step);
  }
}

/** 确认按钮：能确认、且确认时没有得知池已上线。 */
export function showsConfirm(imp: StockImport, notice: ConfirmNotice): boolean {
  return canConfirm(imp) && notice.kind !== "poolLive";
}

export const REPLAYED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "这次导入之前已确认过", en: "This import was already confirmed" },
  detail: { zh: "下面是当时的结果，没有再记一遍。", en: "The original result is below. Nothing was recorded a second time." },
};

// --- 编码与名称 ---

/** 逐行结果里的 sku_id，去重、按出现的先后；空的不读。 */
export function importSkuIds(imp: StockImport): string[] {
  const ids = [...imp.rows.map((row) => row.skuId), ...(imp.result ?? []).map((row) => row.skuId)];
  return [...new Set(ids.filter((id): id is string => id !== null && id !== ""))];
}

/** 读一次 GET skus?ids=；已合并的再按 merged_into_sku_id 读一次合并到的编码。两次有一次读不到就算没读到。 */
export async function fetchImportSkus(imp: StockImport, options: CallOptions = {}): Promise<SkuCodes> {
  const first = await fetchSkusByIds(importSkuIds(imp), options);
  if (first.kind !== "ok") return { kind: "failed", requestId: first.requestId };
  const targets = new Set<string>();
  for (const sku of first.skus.values()) {
    if (sku.mergedIntoSkuId !== null && !first.skus.has(sku.mergedIntoSkuId)) targets.add(sku.mergedIntoSkuId);
  }
  if (targets.size === 0) return { kind: "ok", skus: first.skus };
  const second = await fetchSkusByIds([...targets], options);
  if (second.kind !== "ok") return { kind: "failed", requestId: second.requestId };
  return { kind: "ok", skus: new Map([...first.skus, ...second.skus]) };
}

export const CODES_NOT_LOADED: Text = {
  zh: "SKU 编码没有读到，先显示 ID",
  en: "SKU codes were not loaded. Showing IDs for now.",
};

/** SKU 一栏：读到编码的写编码与名称、链到目录的 SKU 页；没读到或目录里没有的写 ID、不带链接；sku_id 为 null 写未填对。 */
export type SkuCell =
  | { readonly kind: "invalid" }
  | { readonly kind: "id"; readonly skuId: string }
  | { readonly kind: "code"; readonly skuId: string; readonly code: string; readonly name: string };

export function skuCell(skuId: string | null, codes: SkuCodes): SkuCell {
  if (skuId === null) return { kind: "invalid" };
  const sku = codes.kind === "ok" ? codes.skus.get(skuId) : undefined;
  return sku === undefined ? { kind: "id", skuId } : { kind: "code", skuId, code: sku.skuCode, name: sku.name };
}

/** 合并到的 SKU：读到编码写编码，只知道 ID 写 ID，不知道为 null。 */
export function mergedTarget(skuId: string | null, codes: SkuCodes): string | null {
  if (skuId === null || codes.kind !== "ok") return null;
  const target = codes.skus.get(skuId)?.mergedIntoSkuId ?? null;
  if (target === null) return null;
  return codes.skus.get(target)?.skuCode ?? target;
}

export const NOT_VALID: Text = { zh: "未填对", en: "Not valid" };

/** 件数：手机卡片上“40 件”。 */
export function unitsText(quantity: number): Text {
  return { zh: `${String(quantity)} 件`, en: unitsEn(quantity) };
}

export function rowLabelText(index: number): Text {
  const n = String(rowNumber(index));
  return { zh: `第 ${n} 行`, en: `Row ${n}` };
}

// ======================================================================================
// 逐行结果
// ======================================================================================

/** 行号：列名是第 1 行，第一行数据是第 2 行（文件里有空行时对不上，页面写明按编码找）。 */
export function rowNumber(index: number): number {
  return index + 2;
}

export type Tone = "success" | "error" | "warning" | "info";

export type RowDetail =
  | { readonly kind: "none" }
  | { readonly kind: "text"; readonly text: Text }
  /** 已记期初：给看库存的链接（到 /admin/stock/{sku_id}）。 */
  | { readonly kind: "stock"; readonly skuId: string };

/** 确认前可筛有问题的、可以导入的；确认后可筛没有记的、已记期初的。0 件的行确认后只在全部里。 */
export type RowCategory = "problems" | "ready" | "notRecorded" | "recorded" | "zero";
export type RowFilter = "all" | Exclude<RowCategory, "zero">;

export interface RowView {
  readonly index: number;
  readonly number: number;
  readonly sku: SkuCell;
  /** null 写未填对。 */
  readonly quantity: number | null;
  readonly label: Text;
  readonly tone: Tone;
  readonly detail: RowDetail;
  readonly category: RowCategory;
}

const ZERO_TEXT: Text = {
  zh: "不写期初，账面还是 0。以后点到了可以再导入。",
  en: "No opening stock is recorded and the book balance stays 0. You can import it later if you find some.",
};

/** 合并到的 SKU 在句子里怎么写：读到编码或 ID 就写出来，都不知道写别的 SKU。 */
function targetText(target: string | null): Text {
  return target === null ? { zh: "别的 SKU", en: "another SKU" } : { zh: ` ${target}`, en: target };
}

function mergedText(target: string | null): Text {
  const name = targetText(target);
  return {
    zh: `已合并到${name.zh}。把件数加到那个 SKU 上再导入。`,
    en: `Merged into ${name.en}. Add the quantity to that SKU and import again.`,
  };
}

/** 预览的一行怎么说（ok 的不写）。 */
export function previewResultText(result: Exclude<PreviewResult, "ok">, target: string | null): Text {
  switch (result) {
    case "invalid_format":
      return { zh: "这一行没填对。", en: "This row is not filled in correctly." };
    case "duplicate_sku":
      return { zh: "这次导入里有别的行也是这个 SKU。", en: "Another row in this import is the same SKU." };
    case "sku_not_found":
      return { zh: "目录里没有这个 SKU。", en: "This SKU is not in the catalog." };
    case "sku_merged":
      return mergedText(target);
    case "already_opened":
      return {
        zh: "这个 SKU 已记过期初。数不对的话，先到流水里更正那一笔，再导入一次。",
        en: "Opening stock is already recorded for this SKU. If the number is wrong, correct that entry in the ledger first, then import again.",
      };
  }
}

/** 没有记的一行：写明是预览之后变的。 */
export function failureText(failure: Failure, target: string | null): Text {
  switch (failure) {
    case "sku_not_found":
      return {
        zh: "预览之后，目录里找不到这个 SKU 了。核对之后再导入。",
        en: "After the preview, this SKU could no longer be found in the catalog. Check it, then import again.",
      };
    case "sku_merged": {
      const name = targetText(target);
      return {
        zh: `预览之后，这个 SKU 合并到了${name.zh}。把件数加到那个 SKU 上再导入。`,
        en: `After the preview, this SKU was merged into ${name.en}. Add the quantity to that SKU and import again.`,
      };
    }
    case "already_opened":
      return {
        zh: "预览之后，别的导入给它记了期初。数不对的话，先到流水里更正那一笔，再导入一次。",
        en: "After the preview, another import recorded opening stock for it. If the number is wrong, correct that entry in the ledger first, then import again.",
      };
  }
}

/** 跳过的一行：前面写预览时的结果，再写预览时的原因。 */
export function skippedText(result: PreviewResult, target: string | null): Text {
  if (result === "ok") return PREVIEW_RESULT_LABELS.ok;
  const label = PREVIEW_RESULT_LABELS[result];
  const text = previewResultText(result, target);
  return { zh: `${label.zh}：${text.zh}`, en: `${label.en}: ${text.en}` };
}

function previewTone(result: PreviewResult): Tone {
  if (result === "ok") return "success";
  return result === "invalid_format" ? "error" : "warning";
}

function byIndex<T extends { readonly index: number }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.index - b.index);
}

export function previewRowViews(imp: StockImport, codes: SkuCodes): RowView[] {
  return byIndex(imp.rows).map((row): RowView => {
    const base = {
      index: row.index,
      number: rowNumber(row.index),
      sku: skuCell(row.skuId, codes),
      quantity: row.quantity,
    };
    if (row.result === "ok") {
      const zero = row.quantity === 0;
      return {
        ...base,
        label: zero ? ZERO_LABEL : PREVIEW_RESULT_LABELS.ok,
        tone: zero ? "info" : "success",
        detail: zero ? { kind: "text", text: ZERO_TEXT } : { kind: "none" },
        category: "ready",
      };
    }
    return {
      ...base,
      label: PREVIEW_RESULT_LABELS[row.result],
      tone: previewTone(row.result),
      detail: { kind: "text", text: previewResultText(row.result, mergedTarget(row.skuId, codes)) },
      category: "problems",
    };
  });
}

export const OUTCOME_LABELS = {
  recorded: { zh: "已记期初", en: "Recorded" },
  failed: { zh: "没有记", en: "Not recorded" },
  skipped: { zh: "跳过", en: "Skipped" },
} as const satisfies Record<string, Text>;

function resultRowView(row: ConfirmRow, codes: SkuCodes): RowView {
  const base = {
    index: row.index,
    number: rowNumber(row.index),
    sku: skuCell(row.skuId, codes),
    quantity: row.quantity,
  };
  const target = mergedTarget(row.skuId, codes);
  switch (row.outcome) {
    case "created":
      if (row.entryId === null) {
        return { ...base, label: ZERO_LABEL, tone: "info", detail: { kind: "text", text: ZERO_TEXT }, category: "zero" };
      }
      return {
        ...base,
        label: OUTCOME_LABELS.recorded,
        tone: "success",
        detail: row.skuId === null ? { kind: "none" } : { kind: "stock", skuId: row.skuId },
        category: "recorded",
      };
    case "failed":
      return {
        ...base,
        label: OUTCOME_LABELS.failed,
        tone: "error",
        detail: { kind: "text", text: failureText(row.failure, target) },
        category: "notRecorded",
      };
    case "skipped":
      return {
        ...base,
        label: OUTCOME_LABELS.skipped,
        tone: "info",
        detail: { kind: "text", text: skippedText(row.previewResult, target) },
        category: "notRecorded",
      };
  }
}

/** 确认后的逐行结果；没有 `result`（还没确认）为空。 */
export function resultRowViews(imp: StockImport, codes: SkuCodes): RowView[] {
  return byIndex(imp.result ?? []).map((row) => resultRowView(row, codes));
}

const ALL: Text = { zh: "全部", en: "All" };

export const PREVIEW_FILTERS: readonly (readonly [RowFilter, Text])[] = [
  ["all", ALL],
  ["problems", { zh: "有问题的", en: "With problems" }],
  ["ready", { zh: "可以导入的", en: "Ready" }],
];

export const RESULT_FILTERS: readonly (readonly [RowFilter, Text])[] = [
  ["all", ALL],
  ["notRecorded", { zh: "没有记的", en: "Not recorded" }],
  ["recorded", { zh: "已记期初的", en: "Recorded" }],
];

/** 下拉框的值换回筛选；不在这一组里的当作全部。 */
export function readRowFilter(value: string, filters: readonly (readonly [RowFilter, Text])[]): RowFilter {
  return filters.find(([filter]) => filter === value)?.[0] ?? "all";
}

export function filterRows(rows: readonly RowView[], filter: RowFilter): RowView[] {
  return filter === "all" ? [...rows] : rows.filter((row) => row.category === filter);
}

/** 筛完没有行时那一句。 */
export function noRowsText(filter: RowFilter): Text {
  switch (filter) {
    case "all":
      return { zh: "没有行", en: "No rows" };
    case "problems":
      return { zh: "没有有问题的行", en: "No rows with problems" };
    case "ready":
      return { zh: "没有可以导入的行", en: "No rows are ready to import" };
    case "notRecorded":
      return { zh: "没有没记的行", en: "No rows were left unrecorded" };
    case "recorded":
      return { zh: "没有记了期初的行", en: "No rows were recorded" };
  }
}

// ======================================================================================
// 确认之后：按有 entry_id 的行计数
// ======================================================================================

export interface ResultCounts {
  /** 有 entry_id 的行数与件数。 */
  readonly recorded: number;
  readonly units: number;
  /** created 而 entry_id 为 null。 */
  readonly zero: number;
  readonly failed: number;
  readonly skipped: number;
  readonly total: number;
}

/** 按确认的逐行结果数，不用 summary 里预览时的数：确认时可能有行没记成。 */
export function resultCounts(rows: readonly ConfirmRow[]): ResultCounts {
  let recorded = 0;
  let units = 0;
  let zero = 0;
  let failed = 0;
  let skipped = 0;
  for (const row of rows) {
    switch (row.outcome) {
      case "created":
        if (row.entryId === null) {
          zero += 1;
        } else {
          recorded += 1;
          units += row.quantity ?? 0;
        }
        break;
      case "failed":
        failed += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
    }
  }
  return { recorded, units, zero, failed, skipped, total: rows.length };
}

/** 还有几行没有记：没有记的与跳过的合计，0 件的不算在内。 */
export function notRecordedCount(counts: ResultCounts): number {
  return counts.failed + counts.skipped;
}

/** 全部记了（0 件的不算）、还有没记的、一个都没记成。 */
export type DoneKind = "all" | "partial" | "none";

export function doneKind(counts: ResultCounts): DoneKind {
  if (counts.recorded === 0) return "none";
  return notRecordedCount(counts) === 0 ? "all" : "partial";
}

export function recordedText(counts: ResultCounts): Text {
  return {
    zh: `给 ${String(counts.recorded)} 个 SKU 记了期初，共 ${String(counts.units)} 件`,
    en: `Opening stock recorded for ${skusEn(counts.recorded)}, ${unitsEn(counts.units)} in total`,
  };
}

export function notRecordedTitle(counts: ResultCounts): Text {
  const n = notRecordedCount(counts);
  return {
    zh: `还有 ${String(n)} 行没有记`,
    en: n === 1 ? "1 row was not recorded" : `${String(n)} rows were not recorded`,
  };
}

export const PARTIAL_DETAIL: Text = {
  zh: "照下面逐行的说明处理。要再导入的，文件里只留那几行。",
  en: "Follow the details for each row below. To import some of them again, keep only those rows in the file.",
};

export const NONE_RECORDED: Text = { zh: "一个 SKU 都没有记期初", en: "No opening stock was recorded" };

/** 一个都没记成时提示条的第二行：有确认时重查不合格的写预览之后有了变化。 */
export function noneRecordedDetail(counts: ResultCounts): Text {
  if (counts.failed > 0) {
    return {
      zh: "预览之后，这些 SKU 有了变化。照下面逐行的说明处理。",
      en: "These SKUs changed after the preview. Follow the details for each row below.",
    };
  }
  return { zh: "照下面逐行的说明处理。", en: "Follow the details for each row below." };
}

export function doneFigures(counts: ResultCounts): Figure[] {
  return [
    { label: OUTCOME_LABELS.recorded, count: counts.recorded },
    { label: ZERO_LABEL, count: counts.zero },
    { label: OUTCOME_LABELS.failed, count: counts.failed },
    { label: OUTCOME_LABELS.skipped, count: counts.skipped },
  ];
}

/** 标题旁的状态；一个都没记成的已确认导入不写已导入。 */
export function importStatusText(imp: StockImport): Text | null {
  switch (imp.status) {
    case "previewed":
      return { zh: "等待确认", en: "Waiting for confirmation" };
    case "expired":
      return { zh: "已过期", en: "Expired" };
    case "confirmed":
      return imp.result !== null && resultCounts(imp.result).recorded > 0 ? { zh: "已导入", en: "Imported" } : null;
  }
}
