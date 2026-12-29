// 目录导入（docs/ADMIN_FRONTEND.md 第 2.2 节“目录导入”一行，第 4.2、4.3、4.6、4.7、5 节；契约 §2.3 的 0.7 细化）：
// 在浏览器里读出 CSV、挡下不发请求的几种问题、把每行拼成预览的正文；预览、查看与确认（CORE-TASK-101 沿用 /v1 的路径，
// 前缀 /api/v1/admin）；导入表示的解析、能不能确认、逐行结果的说明与筛选、确认之后的计数。都是导出的纯函数
// （catalogImports.test.ts），页面只接线。文字返回中英两份（Text），不返回选好语言的字符串。
// 读文件、挡下 CSV 与列名的问题、这些问题的写法与回答的拒绝原因，导入期初（api/stockImports.ts）也用。

import { parseCsv, type CsvError, type CsvRow } from "../lib/csv";
import { NETWORK_ERROR_TEXT, errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import type { SubmissionConfig } from "../lib/submission";
import { checkPrice, type Rejection } from "./catalog";
import { SERVICE_UNAVAILABLE, currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import type { ReadFailure } from "./stock";

export const IMPORTS_PATH = "/api/v1/admin/catalog-imports";

export function importPath(importId: string): string {
  return `${IMPORTS_PATH}/${encodeURIComponent(importId)}`;
}

export function confirmPath(importId: string): string {
  return `${importPath(importId)}/confirm`;
}

// --- 站内路径 ---

export function importNewHref(): string {
  return pathFor("catalogImportNew");
}

export function importHref(importId: string): string {
  return pathFor("catalogImport", { import_id: importId });
}

// --- 文件：读出、检查、拼正文 ---

/** 五个必填列与两个可以整列没有的列（契约 §2.3 正文）；列名与正文字段名相同。 */
export const REQUIRED_COLUMNS = ["external_ref", "product_ref", "product_name", "sku_code", "sku_name"] as const;
export const OPTIONAL_COLUMNS = ["barcode", "reference_price"] as const;

/** 文件与拼好的正文都不超过 128 KiB（按 UTF-8 字节数，第 5.2 节的 413）。 */
export const MAX_BODY_BYTES = 128 * 1024;

export type FileProblem =
  | { readonly kind: "tooLarge" }
  /** 浏览器没能读出文件（选完之后文件被移走等）。 */
  | { readonly kind: "unreadable" }
  | { readonly kind: "notUtf8" }
  /** lib/csv.ts 的错误，行号用它给的。 */
  | { readonly kind: "csv"; readonly error: CsvError }
  /** 少的与不认识的一次全列出。 */
  | { readonly kind: "columns"; readonly missing: readonly string[]; readonly unknown: readonly string[] }
  /** 只有列名没有行。 */
  | { readonly kind: "noRows" };

export interface PriceBody {
  readonly amount_minor: number;
  readonly currency: string;
}

/** 正文的一行。必填的五列与非空的条码原样发；写法不对的参考价发原文，服务端记为 invalid_format。 */
export interface ImportRowBody {
  readonly external_ref: string;
  readonly product_ref: string;
  readonly product_name: string;
  readonly sku_code: string;
  readonly sku_name: string;
  readonly barcode: string | null;
  readonly reference_price: PriceBody | string | null;
}

/** `POST /api/v1/admin/catalog-imports` 的正文。 */
export interface PreviewBody {
  readonly rows: readonly ImportRowBody[];
}

export type FileResult =
  | {
      readonly ok: true;
      readonly body: PreviewBody;
      readonly rowCount: number;
      /** 不同的 product_ref 个数；空的与只有空白的不算。 */
      readonly productCount: number;
    }
  | { readonly ok: false; readonly problem: FileProblem };

/** 读之前先看文件大小。 */
export function fileSizeProblem(size: number): FileProblem | null {
  return size > MAX_BODY_BYTES ? { kind: "tooLarge" } : null;
}

/** 严格按 UTF-8 解码，出错为 null。 */
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** 正文按 JSON 发出时的 UTF-8 字节数（同 lib/request.ts 的 `JSON.stringify`）。 */
export function bodyBytes(body: unknown): number {
  return new TextEncoder().encode(JSON.stringify(body)).length;
}

/** 列名对不对：必填的少了哪些、不认识的有哪些，一次全列出。 */
export function columnProblemOf(
  columns: readonly string[],
  required: readonly string[],
  optional: readonly string[],
): FileProblem | null {
  const known: ReadonlySet<string> = new Set([...required, ...optional]);
  const missing = required.filter((column) => !columns.includes(column));
  const unknown = columns.filter((column) => !known.has(column));
  return missing.length === 0 && unknown.length === 0 ? null : { kind: "columns", missing, unknown };
}

export function columnProblem(columns: readonly string[]): FileProblem | null {
  return columnProblemOf(columns, REQUIRED_COLUMNS, OPTIONAL_COLUMNS);
}

export type FileTextResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly problem: FileProblem };

/** 读出来的文件内容：先看大小，再严格按 UTF-8 解码。 */
export function readFileText(bytes: Uint8Array): FileTextResult {
  const size = fileSizeProblem(bytes.length);
  if (size !== null) return { ok: false, problem: size };
  const text = decodeUtf8(bytes);
  return text === null ? { ok: false, problem: { kind: "notUtf8" } } : { ok: true, text };
}

export type CsvRowsResult =
  | { readonly ok: true; readonly rows: readonly CsvRow[] }
  | { readonly ok: false; readonly problem: FileProblem };

/** 解码之后的文字：CSV 的错误（含超过 100 行）、列名与没有行在这里挡下。 */
export function parseImportCsv(
  text: string,
  required: readonly string[],
  optional: readonly string[],
): CsvRowsResult {
  const parsed = parseCsv(text);
  if (!parsed.ok) return { ok: false, problem: { kind: "csv", error: parsed.error } };
  const columns = columnProblemOf(parsed.columns, required, optional);
  if (columns !== null) return { ok: false, problem: columns };
  if (parsed.rows.length === 0) return { ok: false, problem: { kind: "noRows" } };
  return { ok: true, rows: parsed.rows };
}

// 三个大写字母的币种、一个空格、金额（去掉首尾空白之后）。
const PRICE_TEXT = /^([A-Z]{3}) (\S+)$/;

/**
 * 参考价一格：空的或只有空白为 null；写法对、换算得了的转成对象（用 api/catalog.ts 的 `checkPrice`）；
 * 别的发没去空白的原文。
 */
export function priceBody(raw: string): PriceBody | string | null {
  const text = raw.trim();
  if (text === "") return null;
  const m = PRICE_TEXT.exec(text);
  if (m === null) return raw;
  const [, currency = "", amount = ""] = m;
  const price = checkPrice(currency, amount);
  if (!price.ok || price.value === null) return raw;
  return { amount_minor: price.value.amountMinor, currency: price.value.currency };
}

/** CSV 的一行转成正文的一个对象；没有的列当作空的。 */
export function rowBody(fields: Readonly<Record<string, string | number>>): ImportRowBody {
  const cell = (column: string): string => {
    const value = Object.hasOwn(fields, column) ? fields[column] : undefined;
    return typeof value === "string" ? value : "";
  };
  const barcode = cell("barcode");
  return {
    external_ref: cell("external_ref"),
    product_ref: cell("product_ref"),
    product_name: cell("product_name"),
    sku_code: cell("sku_code"),
    sku_name: cell("sku_name"),
    barcode: barcode.trim() === "" ? null : barcode,
    reference_price: priceBody(cell("reference_price")),
  };
}

export function productCount(rows: readonly ImportRowBody[]): number {
  return new Set(rows.map((row) => row.product_ref).filter((ref) => ref.trim() !== "")).size;
}

/** 解码之后的文字：CSV 的错误、列名、没有行、超过 100 行与正文太大都在这里挡下。行里的其他问题留给服务端预览。 */
export function readImportText(text: string): FileResult {
  const parsed = parseImportCsv(text, REQUIRED_COLUMNS, OPTIONAL_COLUMNS);
  if (!parsed.ok) return parsed;
  const rows = parsed.rows.map((row) => rowBody(row.fields));
  const body: PreviewBody = { rows };
  if (bodyBytes(body) > MAX_BODY_BYTES) return { ok: false, problem: { kind: "tooLarge" } };
  return { ok: true, body, rowCount: rows.length, productCount: productCount(rows) };
}

/** 读出来的文件内容。 */
export function readImportFile(bytes: Uint8Array): FileResult {
  const read = readFileText(bytes);
  return read.ok ? readImportText(read.text) : read;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${String(n)} ${many}`;
}

function rowsEn(n: number): string {
  return plural(n, "row", "rows");
}

function productsEn(n: number): string {
  return plural(n, "product", "products");
}

function skusEn(n: number): string {
  return plural(n, "SKU", "SKUs");
}

/** 选好的文件下面那一行：几行、几个商品。 */
export function fileSummaryText(rowCount: number, products: number): Text {
  return {
    zh: `${String(rowCount)} 行，${String(products)} 个商品`,
    en: `${rowsEn(rowCount)}, ${productsEn(products)}`,
  };
}

export const SPLIT: Text = { zh: "拆成几个文件，分几次导入。", en: "Split it into smaller files and import them one by one." };
const SPLIT_BY_PRODUCT: Text = {
  zh: `${SPLIT.zh}同一个商品的行要放在同一个文件里。`,
  en: `${SPLIT.en} Keep all rows of the same product in one file.`,
};

export interface ProblemTextOptions {
  /** 超过 100 行时的下一步；目录导入另写同一个商品放在同一个文件里。 */
  readonly tooManyRowsDetail?: Text;
}
const QUOTE_DETAIL: Text = {
  zh: "内容里本来就有双引号时，要写成两个。",
  en: "If the text itself contains a double quote, write it twice.",
};
const COLUMNS_DETAIL: Text = {
  zh: "照“文件怎么写”改列名，多的列删掉。",
  en: "Correct the names as shown in “How to write the file” and delete extra columns.",
};

function csvProblemText(error: CsvError, tooManyRowsDetail: Text): { title: Text; detail: Text } {
  switch (error.kind) {
    case "empty":
      return {
        title: { zh: "文件是空的", en: "The file is empty" },
        detail: { zh: "第 1 行写列名，下面每行一个 SKU。", en: "Put the column names in row 1, then one SKU per row." },
      };
    case "unterminatedQuote":
    case "strayQuote":
      return {
        title: {
          zh: `第 ${String(error.line)} 行的双引号没有配对`,
          en: `Row ${String(error.line)} has an unmatched double quote`,
        },
        detail: QUOTE_DETAIL,
      };
    case "emptyColumn":
      return {
        title: {
          zh: `第 ${String(error.index + 1)} 列没有列名`,
          en: `Column ${String(error.index + 1)} has no name`,
        },
        detail: COLUMNS_DETAIL,
      };
    case "duplicateColumn":
      return {
        title: {
          zh: `列名 ${error.column} 写了不止一次`,
          en: `The column name ${error.column} appears more than once`,
        },
        detail: { zh: "每个列名只写一次。", en: "Write each column name only once." },
      };
    case "fieldCount":
      return {
        title: {
          zh: `第 ${String(error.line)} 行有 ${String(error.actual)} 格，应该是 ${String(error.expected)} 格`,
          en: `Row ${String(error.line)} has ${String(error.actual)} cells instead of ${String(error.expected)}`,
        },
        detail: {
          zh: "内容里有逗号时，整格要用英文双引号括起来。",
          en: "If a cell contains a comma, put double quotes around the whole cell.",
        },
      };
    case "tooManyRows":
      return {
        title: {
          zh: `文件有 ${String(error.rows)} 行，一次最多 ${String(error.max)} 行`,
          en: `The file has ${String(error.rows)} rows. The limit is ${String(error.max)} at a time.`,
        },
        detail: tooManyRowsDetail,
      };
    case "notInteger":
      // 目录导入没有整数列，不会出现；照格数不对的写法给一句。
      return {
        title: {
          zh: `第 ${String(error.line)} 行的 ${error.column} 写得不对`,
          en: `Row ${String(error.line)} has an invalid ${error.column}`,
        },
        detail: COLUMNS_DETAIL,
      };
  }
}

/** 文件框下面的错误提示：发生了什么与下一步。 */
export function fileProblemText(problem: FileProblem, options: ProblemTextOptions = {}): { title: Text; detail: Text } {
  switch (problem.kind) {
    case "tooLarge":
      return {
        title: { zh: "文件太大，一次最多 128 KB", en: "The file is too large. The limit is 128 KB at a time." },
        detail: SPLIT,
      };
    case "unreadable":
      return {
        title: { zh: "没能读出这个文件", en: "The file could not be read" },
        detail: { zh: "再选一次。", en: "Choose it again." },
      };
    case "notUtf8":
      return {
        title: { zh: "这个文件不是 UTF-8 编码", en: "This file is not in UTF-8" },
        detail: {
          zh: "在表格软件里另存为“CSV UTF-8”，再选一次。",
          en: "In your spreadsheet, save it as “CSV UTF-8” and choose it again.",
        },
      };
    case "csv":
      return csvProblemText(problem.error, options.tooManyRowsDetail ?? SPLIT_BY_PRODUCT);
    case "columns": {
      const zh: string[] = [];
      const en: string[] = [];
      if (problem.missing.length > 0) {
        zh.push(`少了：${problem.missing.join("、")}。`);
        en.push(`Missing: ${problem.missing.join(", ")}.`);
      }
      if (problem.unknown.length > 0) {
        zh.push(`不认识：${problem.unknown.join("、")}。`);
        en.push(`Unknown: ${problem.unknown.join(", ")}.`);
      }
      return {
        title: { zh: "列名对不上", en: "The column names do not match" },
        detail: { zh: zh.join("") + COLUMNS_DETAIL.zh, en: [...en, COLUMNS_DETAIL.en].join(" ") },
      };
    }
    case "noRows":
      return {
        title: { zh: "文件里只有列名，没有 SKU", en: "The file has column names but no SKUs" },
        detail: { zh: "从第 2 行起，每行写一个 SKU。", en: "Add one SKU per row, starting from row 2." },
      };
  }
}

// --- 导入的表示（契约 §2.3：GET、预览与确认的回答相同） ---

export const PREVIEW_RESULTS = [
  "ok",
  "invalid_format",
  "duplicate_sku_code",
  "duplicate_barcode",
  "conflicts_existing",
  "group_blocked",
] as const;
export type PreviewResult = (typeof PREVIEW_RESULTS)[number];

const STATUSES = ["previewed", "expired", "confirmed"] as const;
export type ImportStatus = (typeof STATUSES)[number];

const FAILURES = ["conflicts_existing", "group_blocked"] as const;
export type Failure = (typeof FAILURES)[number];

export interface PreviewRow {
  readonly index: number;
  /** 行里的原值；没带或不是字符串为 null。 */
  readonly externalRef: string | null;
  readonly productRef: string | null;
  readonly result: PreviewResult;
  /** 只在 invalid_format 时非空。 */
  readonly invalidFields: readonly string[];
}

export interface ImportSummary {
  readonly counts: Readonly<Record<PreviewResult, number>>;
  readonly executableGroups: number;
  readonly executableRows: number;
}

interface ConfirmRowBase {
  readonly index: number;
  readonly externalRef: string | null;
  readonly productRef: string | null;
}

/** 确认的一行：已新建（带两个 ID）、跳过（预览不合格）、没有新建（确认时冲突）。 */
export type ConfirmRow =
  | (ConfirmRowBase & { readonly outcome: "created"; readonly productId: string; readonly skuId: string })
  | (ConfirmRowBase & { readonly outcome: "skipped"; readonly previewResult: PreviewResult })
  | (ConfirmRowBase & { readonly outcome: "failed"; readonly failure: Failure });

export interface CatalogImport {
  readonly importId: string;
  readonly status: ImportStatus;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly confirmedAt: string | null;
  readonly rows: readonly PreviewRow[];
  readonly summary: ImportSummary;
  /** 确认之后才有。 */
  readonly result: readonly ConfirmRow[] | null;
}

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

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function readPreviewRow(value: unknown): PreviewRow | null {
  if (!isRecord(value)) return null;
  const { index, external_ref, product_ref, result, invalid_fields } = value;
  if (!isCount(index) || !isStringOrNull(external_ref) || !isStringOrNull(product_ref)) return null;
  if (!oneOf(PREVIEW_RESULTS, result) || !Array.isArray(invalid_fields)) return null;
  const fields: string[] = [];
  for (const field of invalid_fields) {
    if (typeof field !== "string") return null;
    fields.push(field);
  }
  return { index, externalRef: external_ref, productRef: product_ref, result, invalidFields: fields };
}

function readSummary(value: unknown): ImportSummary | null {
  if (!isRecord(value)) return null;
  const rawCounts = value.counts;
  const { executable_groups, executable_rows } = value;
  if (!isRecord(rawCounts)) return null;
  if (!isCount(executable_groups) || !isCount(executable_rows)) return null;
  const counts = {} as Record<PreviewResult, number>;
  for (const result of PREVIEW_RESULTS) {
    const n = rawCounts[result];
    if (!isCount(n)) return null;
    counts[result] = n;
  }
  return { counts, executableGroups: executable_groups, executableRows: executable_rows };
}

function readConfirmRow(value: unknown): ConfirmRow | null {
  if (!isRecord(value)) return null;
  const { index, external_ref, product_ref, outcome, product_id, sku_id, preview_result, failure } = value;
  if (!isCount(index) || !isStringOrNull(external_ref) || !isStringOrNull(product_ref)) return null;
  const base: ConfirmRowBase = { index, externalRef: external_ref, productRef: product_ref };
  switch (outcome) {
    case "created":
      if (!isText(product_id) || !isText(sku_id)) return null;
      return { ...base, outcome: "created", productId: product_id, skuId: sku_id };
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
export function readImport(value: unknown): CatalogImport | null {
  if (!isRecord(value)) return null;
  const { import_id, status, expires_at, created_at, confirmed_at } = value;
  if (!isText(import_id) || !oneOf(STATUSES, status)) return null;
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

export function importNotLoadedText(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有读到这次导入`, en: `${en}. This import was not loaded.` };
}

export type ImportResult =
  | { readonly kind: "ok"; readonly imp: CatalogImport }
  | { readonly kind: "notFound" }
  | ReadFailure;

/** GET 的回答：404 是不存在（跨租户相同）；别的读不到的一律读失败。 */
export function readImportAnswer(answer: Answer): ImportResult {
  if (answer.kind === "business" && answer.status === 404) return { kind: "notFound" };
  const imp = answer.kind === "success" ? readImport(answer.data) : null;
  if (imp !== null) return { kind: "ok", imp };
  // 读请求得到 401：弹出重新登录；页面照样写读失败，登录后点重试。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: importNotLoadedText(baseFailure(answer)), requestId: answer.requestId };
}

export async function fetchImport(importId: string, options: CallOptions = {}): Promise<ImportResult> {
  return readImportAnswer(await request(importPath(importId), options));
}

// --- 预览与确认 ---

/** 预览结果未知时可以放弃：预览不写目录，换新键再交也不会重复建（第 4.3 节）。 */
export const PREVIEW_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };
/** 目录导入确认结果未知时只许同键重试，没有放弃（第 4.3 节）。 */
export const CONFIRM_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: true };

function withCsrf(options: CallOptions) {
  const token = currentSession()?.csrfToken;
  return { ...options, method: "POST" as const, ...(token === undefined ? {} : { csrfToken: token }) };
}

export async function postPreview(body: PreviewBody, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(IMPORTS_PATH, { ...withCsrf(options), body, idempotencyKey });
}

/** 确认没有请求体。 */
export async function postConfirm(importId: string, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(confirmPath(importId), { ...withCsrf(options), idempotencyKey });
}

/** 422 照第 5.2 节附上 `message` 与 `details` 原文（不翻译）。 */
function rawDetail(error: ApiError): Text {
  const raw = error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`;
  return { zh: raw, en: raw };
}

/** 确定的结果、确定未生效与会话类拒绝写什么；进行中与结果未知看提交键的阶段，为 null。 */
export function rejectionOf(answer: Answer): Rejection | null {
  switch (answer.kind) {
    case "business": {
      const { error } = answer;
      const detail = error.code === "INVALID_REQUEST" ? rawDetail(error) : null;
      return { title: errorText(error.code), detail, requestId: answer.requestId };
    }
    case "notApplied":
      return { title: errorText(answer.code), detail: null, requestId: answer.requestId };
    case "session":
      return {
        title: errorText(answer.status === 401 ? "not_authenticated" : answer.detail),
        detail: null,
        requestId: answer.requestId,
      };
    case "success":
    case "inProgress":
    case "unknown":
      return null;
  }
}

export type PreviewOutcome =
  | { readonly kind: "none" }
  /** 预览成功：页面打开 `catalog/imports/{import_id}`。 */
  | { readonly kind: "opened"; readonly importId: string }
  /** 预览成功，但回答里读不出 `import_id`。 */
  | { readonly kind: "unread"; readonly requestId: string | null }
  | { readonly kind: "rejected"; readonly rejection: Rejection };

export function previewOutcome(answer: Answer): PreviewOutcome {
  if (answer.kind === "success") {
    const id: unknown = isRecord(answer.data) ? answer.data.import_id : null;
    return isText(id) ? { kind: "opened", importId: id } : { kind: "unread", requestId: answer.requestId };
  }
  const rejection = rejectionOf(answer);
  return rejection === null ? { kind: "none" } : { kind: "rejected", rejection };
}

/** 等待确认、且有可以执行的组，才有确认按钮；过期、已确认、一组都不能导入的都没有。 */
export function canConfirm(imp: CatalogImport): boolean {
  return imp.status === "previewed" && imp.summary.executableGroups > 0;
}

export type ConfirmStep =
  /** 进行中或结果未知：看提交键的阶段。 */
  | { readonly kind: "pending" }
  /** 用确认的回答直接显示结果，不再读一次；`replayed` 是同键重试得到的重放。 */
  | { readonly kind: "done"; readonly imp: CatalogImport; readonly replayed: boolean }
  /** IMPORT_EXPIRED 或 IMPORT_NOT_FOUND，或成功而读不出：重读，按读到的显示。 */
  | { readonly kind: "reread" }
  | { readonly kind: "rejected"; readonly rejection: Rejection };

// 过期的重读后写预览已过有效期、什么都没有新建；不存在的重读后照第 5.4 节。
const REREAD_CODES: ReadonlySet<string> = new Set(["IMPORT_EXPIRED", "IMPORT_NOT_FOUND"]);

export function confirmStep(answer: Answer): ConfirmStep {
  if (answer.kind === "success") {
    const imp = readImport(answer.data);
    return imp === null ? { kind: "reread" } : { kind: "done", imp, replayed: answer.replayed };
  }
  if (answer.kind === "business" && REREAD_CODES.has(answer.error.code)) return { kind: "reread" };
  const rejection = rejectionOf(answer);
  return rejection === null ? { kind: "pending" } : { kind: "rejected", rejection };
}

// --- 导入页的状态 ---

export type ImportLoad = { readonly kind: "loading" } | ImportResult;

export type ConfirmNotice =
  | { readonly kind: "none" }
  /** 带重放标记的回答：上面写这次导入之前已确认过。 */
  | { readonly kind: "replayed" }
  | { readonly kind: "rejected"; readonly rejection: Rejection };

export interface ImportPageState {
  /** 第几次读：只收最近一次的回答。 */
  readonly seq: number;
  readonly load: ImportLoad;
  readonly notice: ConfirmNotice;
}

export const INITIAL_IMPORT_PAGE: ImportPageState = { seq: 1, load: { kind: "loading" }, notice: { kind: "none" } };

export type ImportPageAction =
  | { readonly type: "read"; readonly seq: number }
  | { readonly type: "arrived"; readonly seq: number; readonly result: ImportResult }
  | { readonly type: "confirmSent" }
  | { readonly type: "confirmed"; readonly step: ConfirmStep };

/** 确认的回答到了：成功直接换成回答里的表示；重读由页面发起；进行中与结果未知不动。 */
function confirmArrived(state: ImportPageState, step: ConfirmStep): ImportPageState {
  switch (step.kind) {
    case "done":
      return {
        ...state,
        load: { kind: "ok", imp: step.imp },
        notice: step.replayed ? { kind: "replayed" } : { kind: "none" },
      };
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
      // 读取中与读失败都不留旧内容。
      return { seq: action.seq, load: { kind: "loading" }, notice: { kind: "none" } };
    case "arrived":
      return action.seq === state.seq ? { ...state, load: action.result } : state;
    case "confirmSent":
      return { ...state, notice: { kind: "none" } };
    case "confirmed":
      return confirmArrived(state, action.step);
  }
}

// --- 预览的汇总与确认按钮 ---

/** 汇总的六格：各结果的名字（逐行结果的“结果”一栏同一份）。 */
export const PREVIEW_RESULT_LABELS: Readonly<Record<PreviewResult, Text>> = {
  ok: { zh: "可以导入", en: "Ready" },
  invalid_format: { zh: "没填对", en: "Invalid" },
  duplicate_sku_code: { zh: "编码重复", en: "Duplicate code" },
  duplicate_barcode: { zh: "条码重复", en: "Duplicate barcode" },
  conflicts_existing: { zh: "目录里已有", en: "Already in catalog" },
  group_blocked: { zh: "同商品有问题", en: "Product blocked" },
};

export function totalRows(imp: CatalogImport): number {
  return imp.rows.length;
}

/** 预览那一块的标题。 */
export function previewTitle(summary: ImportSummary, total: number): Text {
  const ready = summary.executableRows;
  if (ready === total) {
    return {
      zh: `${String(total)} 行都可以导入`,
      en: total === 1 ? "The 1 row is ready to import" : `All ${String(total)} rows are ready to import`,
    };
  }
  if (ready === 0) {
    return {
      zh: `${String(total)} 行都不能导入`,
      en: total === 1 ? "The 1 row cannot be imported" : `None of the ${String(total)} rows can be imported`,
    };
  }
  return {
    zh: `${String(total)} 行里有 ${String(ready)} 行可以导入`,
    en: `${String(ready)} of ${String(total)} rows ${ready === 1 ? "is" : "are"} ready to import`,
  };
}

/** 确认之后会怎样：新建几个商品、几个 SKU，跳过几行。一行都不能导入时写改好文件再预览。 */
export function previewPlanText(summary: ImportSummary, total: number): Text {
  const { executableGroups: groups, executableRows: rows } = summary;
  if (rows === 0) {
    return {
      zh: "照下面逐行的说明改好文件，再重新预览。",
      en: "Fix the file using the details for each row below, then preview again.",
    };
  }
  const creates = {
    zh: `确认后新建 ${String(groups)} 个商品、${String(rows)} 个 SKU`,
    en: `Confirming creates ${productsEn(groups)} and ${skusEn(rows)}`,
  };
  if (rows === total) return { zh: `${creates.zh}。`, en: `${creates.en}.` };
  const skipped = total - rows;
  return {
    zh: `${creates.zh}，另外 ${String(skipped)} 行跳过。也可以先改好文件重新预览，再一次导入。`,
    en: `${creates.en} and skips the other ${rowsEn(skipped)}. Or fix the file first, preview again, and import everything together.`,
  };
}

/**
 * 重新选文件的按钮：还有不能导入的行时写改好文件再选，否则写重新选文件；不能确认（一行都不能导入、已过期）时
 * 它是主按钮。
 */
export function rechooseButton(imp: CatalogImport): { readonly fix: boolean; readonly primary: boolean } {
  const confirmable = canConfirm(imp);
  const fix = imp.status === "previewed" && imp.summary.executableRows < imp.rows.length;
  return { fix, primary: !confirmable };
}

/** 确认按钮：新建几个商品（可执行的组）、几个 SKU（可执行的行）。 */
export function confirmLabel(summary: ImportSummary): Text {
  const { executableGroups: groups, executableRows: rows } = summary;
  return {
    zh: `导入 ${String(groups)} 个商品、${String(rows)} 个 SKU`,
    en: `Import ${productsEn(groups)} and ${skusEn(rows)}`,
  };
}

// --- 确认之后 ---

export interface ResultCounts {
  /** 已新建、没有新建、跳过的行数。 */
  readonly created: number;
  readonly failed: number;
  readonly skipped: number;
  readonly total: number;
  /** 已新建各行里不同的 `product_id` 个数。 */
  readonly products: number;
}

/** 按确认的逐行结果数，不用 summary 里预览时的数：确认时可能有组没建成。 */
export function resultCounts(rows: readonly ConfirmRow[]): ResultCounts {
  const products = new Set<string>();
  let created = 0;
  let failed = 0;
  let skipped = 0;
  for (const row of rows) {
    switch (row.outcome) {
      case "created":
        created += 1;
        products.add(row.productId);
        break;
      case "failed":
        failed += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
    }
  }
  return { created, failed, skipped, total: rows.length, products: products.size };
}

/** 全部导入了、还有没导入的、一个都没建成。 */
export type DoneKind = "all" | "partial" | "none";

export function doneKind(counts: ResultCounts): DoneKind {
  if (counts.created === 0) return "none";
  return counts.created === counts.total ? "all" : "partial";
}

/** 新建了几个商品、几个 SKU（SKU 数是已新建的行数）。 */
export function createdText(counts: ResultCounts): Text {
  return {
    zh: `新建了 ${String(counts.products)} 个商品、${String(counts.created)} 个 SKU`,
    en: `${productsEn(counts.products)} and ${skusEn(counts.created)} created`,
  };
}

export function notImportedTitle(counts: ResultCounts): Text {
  const n = counts.total - counts.created;
  return {
    zh: `还有 ${String(n)} 行没有导入`,
    en: n === 1 ? "1 row was not imported" : `${String(n)} rows were not imported`,
  };
}

/** 一个都没建成时提示条的第二行：有确认时冲突的写冲突，否则只写照逐行改好。 */
export function noneCreatedDetail(counts: ResultCounts): Text {
  if (counts.failed > 0) {
    return {
      zh: "预览之后，这些行的编码或条码被别的 SKU 用了。照下面逐行的说明改好，再导入一次。",
      en: "After the preview, other SKUs took the codes or barcodes in these rows. Fix them using the details below, then import again.",
    };
  }
  return {
    zh: "照下面逐行的说明改好，再导入一次。",
    en: "Fix the rows using the details below, then import again.",
  };
}

/** 标题旁的状态；一个都没建成的已确认导入不写已导入。 */
export function importStatusText(imp: CatalogImport): Text | null {
  switch (imp.status) {
    case "previewed":
      return { zh: "等待确认", en: "Waiting for confirmation" };
    case "expired":
      return { zh: "已过期", en: "Expired" };
    case "confirmed":
      return imp.result !== null && resultCounts(imp.result).created > 0 ? { zh: "已导入", en: "Imported" } : null;
  }
}

// --- 逐行结果 ---

/** 行号：列名是第 1 行，第一行数据是第 2 行（文件里有空行时对不上）。 */
export function rowNumber(index: number): number {
  return index + 2;
}

/** 空的与只有空白的引用写“未填”（null）。 */
export function shownRef(ref: string | null): string | null {
  return ref === null || ref.trim() === "" ? null : ref;
}

export function rowLineText(index: number, productRef: string | null): { lead: Text; productRef: string | null } {
  const n = String(rowNumber(index));
  return { lead: { zh: `第 ${n} 行，商品 `, en: `Row ${n}, product ` }, productRef: shownRef(productRef) };
}

/** invalid_format 的一句：几个列名（照原文显示）加后半句；`fields` 为空时只有后半句。 */
export interface FieldGroup {
  readonly fields: readonly string[];
  readonly tail: Text;
}

type FieldKind = "externalRef" | "productRef" | "productName" | "code" | "skuName" | "price" | "unknown" | "other";

const FIELD_KINDS: Readonly<Record<string, FieldKind>> = {
  external_ref: "externalRef",
  product_ref: "productRef",
  product_name: "productName",
  sku_code: "code",
  sku_name: "skuName",
  barcode: "code",
  reference_price: "price",
  unknown_field: "unknown",
};

const FIELD_TAILS: Readonly<Record<FieldKind, Text>> = {
  externalRef: { zh: " 没填对，或和别的行重复。", en: " is invalid or repeats another row." },
  productRef: {
    zh: " 没填对：只用英文字母、数字和 . _ : -，最多 128 个字符。",
    en: ": use only English letters, digits and . _ : -, up to 128 characters.",
  },
  productName: {
    zh: " 没填对，或和同一个商品的别的行写得不一样。",
    en: " is invalid or differs from another row of the same product.",
  },
  code: {
    zh: " 没填对：只用英文字母、数字和符号，最多 64 个字符。",
    en: ": use only English letters, digits and symbols, up to 64 characters.",
  },
  skuName: { zh: " 没填对：要 1 到 200 个字符。", en: ": use 1 to 200 characters." },
  price: { zh: " 没填对：写成 MYR 35.00 这样，或留空。", en: " is invalid. Write it like MYR 35.00, or leave it empty." },
  unknown: { zh: "这一行有不认识的列。", en: "This row has a column that is not recognized." },
  other: { zh: " 没填对。", en: " is invalid." },
};

function fieldKind(field: string): FieldKind {
  return (Object.hasOwn(FIELD_KINDS, field) ? FIELD_KINDS[field] : undefined) ?? "other";
}

/**
 * invalid_fields 逐列写，几列都写出来：说法相同的几列（sku_code 与 barcode）并成一句，按第一列出现的顺序；
 * unknown_field 不写列名，写有不认识的列；认不得的列名写没填对。
 */
export function invalidFieldGroups(fields: readonly string[]): FieldGroup[] {
  const groups: { kind: FieldKind; fields: string[] }[] = [];
  for (const field of fields) {
    const kind = fieldKind(field);
    // 认不得的列名各成一句。
    const group = kind === "other" ? undefined : groups.find((item) => item.kind === kind);
    const shown = kind === "unknown" ? [] : [field];
    if (group === undefined) groups.push({ kind, fields: shown });
    else group.fields.push(...shown);
  }
  return groups.map((group) => ({ fields: group.fields, tail: FIELD_TAILS[group.kind] }));
}

/** 一句拼成一份文字（中文用顿号、英文用逗号连列名）。 */
export function fieldGroupText(group: FieldGroup): Text {
  return { zh: group.fields.join("、") + group.tail.zh, en: group.fields.join(", ") + group.tail.en };
}

const PREVIEW_EXPLAIN: Readonly<Record<Exclude<PreviewResult, "invalid_format">, Text>> = {
  ok: { zh: "这一行没问题，确认后新建这个 SKU。", en: "This row is fine. Confirming creates this SKU." },
  duplicate_sku_code: {
    zh: "文件里有别的行用了同一个 SKU 编码，不分大小写。",
    en: "Another row in the file has the same SKU code. Upper and lower case count as the same.",
  },
  duplicate_barcode: { zh: "文件里有别的行用了同一个条码。", en: "Another row in the file has the same barcode." },
  conflicts_existing: {
    zh: "编码或条码已有 SKU 在用，或编码以前用过。换一个，或从文件里去掉。",
    en: "A SKU already uses this code or barcode, or the code was used before. Change it, or remove the row from the file.",
  },
  group_blocked: {
    zh: "这一行没问题，但同一个商品的别的行有问题。一个商品要么全导入，要么都不导入。",
    en: "This row is fine, but another row of the same product has a problem. A product is imported whole or not at all.",
  },
};

const FAILURE_EXPLAIN: Readonly<Record<Failure, Text>> = {
  conflicts_existing: {
    zh: "预览之后，编码或条码被别的 SKU 用了。换一个再导入。",
    en: "After the preview, another SKU took this code or barcode. Change it and import again.",
  },
  group_blocked: {
    zh: "同一个商品的别的行在预览之后和别的 SKU 冲突，整个商品没有新建。",
    en: "After the preview, another row of the same product clashed with an existing SKU, so the whole product was not created.",
  },
};

export const OUTCOME_LABELS: Readonly<Record<ConfirmRow["outcome"], Text>> = {
  created: { zh: "已新建", en: "Created" },
  failed: { zh: "没有新建", en: "Not created" },
  skipped: { zh: "跳过", en: "Skipped" },
};

export type Tone = "success" | "error" | "warning" | "info";

export type Explanation =
  | { readonly kind: "none" }
  | { readonly kind: "text"; readonly text: Text }
  | { readonly kind: "fields"; readonly groups: readonly FieldGroup[] }
  /** 已新建：链到 SKU 页与商品页。 */
  | { readonly kind: "links"; readonly skuId: string; readonly productId: string };

/** 预览时可筛有问题的、可以导入的；确认后可筛没导入的、已新建的。 */
export type RowCategory = "problems" | "ready" | "notImported" | "created";
export type RowFilter = "all" | RowCategory;

export interface RowView {
  readonly index: number;
  readonly number: number;
  /** 空的为 null，页面写“未填”。 */
  readonly externalRef: string | null;
  readonly productRef: string | null;
  readonly label: Text;
  readonly tone: Tone;
  readonly explanation: Explanation;
  readonly category: RowCategory;
}

function previewTone(result: PreviewResult): Tone {
  if (result === "ok") return "success";
  return result === "invalid_format" ? "error" : "warning";
}

function invalidExplanation(fields: readonly string[]): Explanation {
  const groups = invalidFieldGroups(fields);
  return groups.length === 0 ? { kind: "text", text: PREVIEW_RESULT_LABELS.invalid_format } : { kind: "fields", groups };
}

/** 预览的一行怎么说。 */
export function previewExplanation(result: PreviewResult, invalidFields: readonly string[]): Explanation {
  if (result === "invalid_format") return invalidExplanation(invalidFields);
  return { kind: "text", text: PREVIEW_EXPLAIN[result] };
}

/** 跳过的一行：照预览结果说明，前面写结果的名字；没填对的按 rows 里同一 index 的 invalid_fields 逐列写。 */
export function skippedExplanation(result: PreviewResult, invalidFields: readonly string[]): Explanation {
  if (result === "ok" || result === "invalid_format") return previewExplanation(result, invalidFields);
  const text = PREVIEW_EXPLAIN[result];
  if (result === "group_blocked") return { kind: "text", text };
  const label = PREVIEW_RESULT_LABELS[result];
  return { kind: "text", text: { zh: `${label.zh}：${text.zh}`, en: `${label.en}: ${text.en}` } };
}

/** 说明拼成一份文字（测试与没有排版的地方用）；没有说明为 null。 */
export function explanationText(explanation: Explanation): Text | null {
  switch (explanation.kind) {
    case "none":
    case "links":
      return null;
    case "text":
      return explanation.text;
    case "fields": {
      const texts = explanation.groups.map(fieldGroupText);
      return { zh: texts.map((t) => t.zh).join(""), en: texts.map((t) => t.en).join(" ") };
    }
  }
}

export function previewRowViews(imp: CatalogImport): RowView[] {
  return [...imp.rows]
    .sort((a, b) => a.index - b.index)
    .map((row) => ({
      index: row.index,
      number: rowNumber(row.index),
      externalRef: shownRef(row.externalRef),
      productRef: shownRef(row.productRef),
      label: PREVIEW_RESULT_LABELS[row.result],
      tone: previewTone(row.result),
      explanation: previewExplanation(row.result, row.invalidFields),
      category: row.result === "ok" ? "ready" : "problems",
    }));
}

function confirmExplanation(row: ConfirmRow, fieldsAt: ReadonlyMap<number, readonly string[]>): Explanation {
  switch (row.outcome) {
    case "created":
      return { kind: "links", skuId: row.skuId, productId: row.productId };
    case "failed":
      return { kind: "text", text: FAILURE_EXPLAIN[row.failure] };
    case "skipped":
      return skippedExplanation(row.previewResult, fieldsAt.get(row.index) ?? []);
  }
}

const OUTCOME_TONES: Readonly<Record<ConfirmRow["outcome"], Tone>> = {
  created: "success",
  failed: "error",
  skipped: "info",
};

/** 确认后的逐行结果；没有 `result`（还没确认）为空。 */
export function resultRowViews(imp: CatalogImport): RowView[] {
  const fieldsAt = new Map(imp.rows.map((row) => [row.index, row.invalidFields] as const));
  return [...(imp.result ?? [])]
    .sort((a, b) => a.index - b.index)
    .map((row) => ({
      index: row.index,
      number: rowNumber(row.index),
      externalRef: shownRef(row.externalRef),
      productRef: shownRef(row.productRef),
      label: OUTCOME_LABELS[row.outcome],
      tone: OUTCOME_TONES[row.outcome],
      explanation: confirmExplanation(row, fieldsAt),
      category: row.outcome === "created" ? "created" : "notImported",
    }));
}

const ALL: Text = { zh: "全部", en: "All" };

export const PREVIEW_FILTERS: readonly (readonly [RowFilter, Text])[] = [
  ["all", ALL],
  ["problems", { zh: "有问题的", en: "With problems" }],
  ["ready", { zh: "可以导入的", en: "Ready" }],
];

export const RESULT_FILTERS: readonly (readonly [RowFilter, Text])[] = [
  ["all", ALL],
  ["notImported", { zh: "没导入的", en: "Not imported" }],
  ["created", { zh: "已新建的", en: "Created" }],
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
    case "notImported":
      return { zh: "每一行都导入了", en: "Every row was imported" };
    case "created":
      return { zh: "没有新建的行", en: "No rows were created" };
  }
}
