// 商品与 SKU（docs/ADMIN_FRONTEND.md 第 2.2 节“商品与 SKU”一行，第 4、5 节；契约 §2.6 目录命令、§8.6 第 2 条不做 SKU 合并）：
// 按编码或条码查找与 SKU 列表（CORE-TASK-156 的 GET skus 两种模式），单个 SKU 的读取、修改、停用与重新启用；
// 新建商品（一次带 1 到 100 个 SKU）、读一个商品、加一个 SKU、改商品名称、停用与重新启用商品（CORE-TASK-173）
// （CORE-TASK-101 沿用 /v1 的路径，前缀 /api/v1/admin）。字段的格式检查、参考价的换算、正文、冲突重读后的并排、
// 占用码的字段标记与页面状态都是导出的纯函数（catalog.test.ts），页面只接线。

import { NETWORK_ERROR_TEXT, errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { currentAfter, firstPage, loaded, pageParams, type Pager } from "../lib/paging";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import type { SubmissionState } from "../lib/submission";
import { SERVICE_UNAVAILABLE, currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import { notLoadedText, skuNotLoadedText, skuStatusText, type ReadFailure } from "./stock";

export const SKUS_PATH = "/api/v1/admin/skus";
export const PRODUCTS_PATH = "/api/v1/admin/products";

// 取值以 app/domain/catalog.py 为准。
const ACTIVE = "active";
const INACTIVE = "inactive";
export const NAME_MAX_LENGTH = 200;
export const CODE_MAX_LENGTH = 64;
export const REASON_MAX_LENGTH = 500;
export const AMOUNT_MINOR_MAX = 9007199254740991n;
/** 新填参考价时预填的币种。 */
export const DEFAULT_CURRENCY = "MYR";

export function skuPath(skuId: string): string {
  return `${SKUS_PATH}/${encodeURIComponent(skuId)}`;
}

export function productPath(productId: string): string {
  return `${PRODUCTS_PATH}/${encodeURIComponent(productId)}`;
}

/** 加一个 SKU（契约 §2.6 第 3 条）。 */
export function productSkusPath(productId: string): string {
  return `${productPath(productId)}/skus`;
}

// --- 站内路径 ---

export type StatusFilter = "all" | "active" | "inactive";

/** 列表的状态筛选放在查询串里；认不得的当作全部。 */
export function readStatusFilter(search: string): StatusFilter {
  const status = new URLSearchParams(search).get("status");
  return status === ACTIVE || status === INACTIVE ? status : "all";
}

export function catalogHref(filter: StatusFilter = "all"): string {
  const base = pathFor("catalog");
  return filter === "all" ? base : `${base}?${new URLSearchParams({ status: filter }).toString()}`;
}

export function catalogSkuHref(skuId: string): string {
  return pathFor("catalogSku", { sku_id: skuId });
}

export function catalogProductHref(productId: string): string {
  return pathFor("catalogProduct", { product_id: productId });
}

/** 库存与配额页（CORE-TASK-172）。 */
export function stockSkuHref(skuId: string): string {
  return pathFor("stockSku", { sku_id: skuId });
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

export interface ReferencePrice {
  readonly amountMinor: number;
  readonly currency: string;
}

/** SKU 的表示（契约 §2.6 第 7 条）。 */
export interface Sku {
  readonly skuId: string;
  readonly productId: string;
  readonly skuCode: string;
  readonly barcode: string | null;
  readonly name: string;
  readonly referencePrice: ReferencePrice | null;
  readonly status: string;
  readonly productStatus: string;
  readonly mergedIntoSkuId: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function readPrice(value: unknown): ReferencePrice | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { amount_minor, currency } = value;
  if (typeof amount_minor !== "number" || !Number.isSafeInteger(amount_minor) || amount_minor < 0) return undefined;
  if (!isText(currency)) return undefined;
  return { amountMinor: amount_minor, currency };
}

/** 一个 SKU 的表示；形状不对为 null。 */
export function readSku(value: unknown): Sku | null {
  if (!isRecord(value)) return null;
  const { sku_id, product_id, sku_code, barcode, name, status, product_status, merged_into_sku_id, version } = value;
  const { created_at, updated_at } = value;
  const referencePrice = readPrice(value.reference_price);
  if (!isText(sku_id) || !isText(product_id) || !isText(sku_code) || !isText(name)) return null;
  if (!isTextOrNull(barcode) || referencePrice === undefined) return null;
  if (!isText(status) || !isText(product_status) || !isTextOrNull(merged_into_sku_id)) return null;
  if (typeof version !== "number" || !Number.isInteger(version)) return null;
  if (!isText(created_at) || !isText(updated_at)) return null;
  return {
    skuId: sku_id,
    productId: product_id,
    skuCode: sku_code,
    barcode,
    name,
    referencePrice,
    status,
    productStatus: product_status,
    mergedIntoSkuId: merged_into_sku_id,
    version,
    createdAt: created_at,
    updatedAt: updated_at,
  };
}

export function isMerged(sku: Sku): boolean {
  return sku.mergedIntoSkuId !== null;
}

export function isActive(sku: Sku): boolean {
  return sku.status === ACTIVE;
}

export function productInactive(sku: Sku): boolean {
  return sku.productStatus === INACTIVE;
}

/** 商品的表示（契约 §2.6 第 7 条）：`skus` 按 `sku_id` 升序。 */
export interface Product {
  readonly productId: string;
  readonly name: string;
  readonly status: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly skus: readonly Sku[];
}

/** 一个商品的表示；形状不对（含其中任一 SKU）为 null。 */
export function readProduct(value: unknown): Product | null {
  if (!isRecord(value)) return null;
  const { product_id, name, status, version, created_at, updated_at, skus: rawSkus } = value;
  if (!isText(product_id) || !isText(name) || !isText(status)) return null;
  if (typeof version !== "number" || !Number.isInteger(version)) return null;
  if (!isText(created_at) || !isText(updated_at) || !Array.isArray(rawSkus)) return null;
  const skus: Sku[] = [];
  for (const raw of rawSkus) {
    const sku = readSku(raw);
    if (sku === null) return null;
    skus.push(sku);
  }
  return { productId: product_id, name, status, version, createdAt: created_at, updatedAt: updated_at, skus };
}

export function isProductActive(product: Product): boolean {
  return product.status === ACTIVE;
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

function failed(answer: Answer, text: (base: Text) => Text): ReadFailure {
  // 读请求得到 401：弹出重新登录；页面照样写读失败，登录后点重试。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: text(baseFailure(answer)), requestId: answer.requestId };
}

/** 422 照第 5.2 节附上 `message` 与 `details` 原文（不翻译）。 */
function rawDetail(error: ApiError): Text {
  const raw = error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`;
  return { zh: raw, en: raw };
}

// --- 字段的格式检查（契约 §2.6 第 1 条） ---

// 去首尾空白用 trim：与服务端 Python 的 strip 只差几个少见字符，以服务端为准。
function hasControlChar(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** 长度按 Unicode 码点数，同服务端，不按 UTF-16 单元。 */
function codePoints(text: string): number {
  return [...text].length;
}

const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

function isCode(text: string): boolean {
  return text.length <= CODE_MAX_LENGTH && PRINTABLE_ASCII.test(text);
}

export const CODE_REQUIRED: Text = { zh: "请填 SKU 编码", en: "Enter a SKU code." };
export const CODE_FORMAT: Text = {
  zh: "编码要 1 到 64 个字符，只用英文字母、数字和符号",
  en: "Use 1 to 64 characters: English letters, digits and symbols only.",
};
export const BARCODE_FORMAT: Text = {
  zh: "条码要 1 到 64 个字符，只用英文字母、数字和符号",
  en: "Use 1 to 64 characters: English letters, digits and symbols only.",
};
export const NAME_REQUIRED: Text = { zh: "请填名称", en: "Enter a name." };
export const NAME_TOO_LONG: Text = { zh: "名称最多 200 个字符", en: "A name can be up to 200 characters." };
export const NAME_CONTROL: Text = {
  zh: "名称里不能有制表符、换行这类控制字符",
  en: "A name cannot contain control characters such as tabs or line breaks.",
};
export const REASON_TOO_LONG: Text = { zh: "原因最多 500 个字", en: "A reason can be up to 500 characters." };
export const REASON_CONTROL: Text = {
  zh: "原因里不能有制表符、换行这类控制字符",
  en: "A reason cannot contain control characters such as tabs or line breaks.",
};
export const CURRENCY_FORMAT: Text = {
  zh: "币种要是 3 个大写英文字母，如 MYR",
  en: "Use a 3-letter currency code in capitals, such as MYR.",
};
export const AMOUNT_FORMAT: Text = {
  zh: "金额要是不小于 0 的数，如 39.90",
  en: "Enter an amount of 0 or more, such as 39.90.",
};
export const AMOUNT_TOO_LARGE: Text = { zh: "金额太大", en: "The amount is too large." };

/** 小数位过多；没有小数的币种另一句。 */
export function tooManyDecimalsText(digits: number): Text {
  if (digits === 0) return { zh: "这个币种的金额不能有小数", en: "This currency has no decimal places." };
  return {
    zh: `金额最多${digits === 2 ? "两" : String(digits)}位小数`,
    en: `Use at most ${String(digits)} decimal place${digits === 1 ? "" : "s"}.`,
  };
}

export type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: Text };

function good<T>(value: T): Checked<T> {
  return { ok: true, value };
}

function bad<T>(error: Text): Checked<T> {
  return { ok: false, error };
}

export function checkSkuCode(raw: string): Checked<string> {
  const text = raw.trim();
  if (text === "") return bad(CODE_REQUIRED);
  return isCode(text) ? good(text) : bad(CODE_FORMAT);
}

/** 去首尾空白后为空就是没有条码（null）。 */
export function checkBarcode(raw: string): Checked<string | null> {
  const text = raw.trim();
  if (text === "") return good(null);
  return isCode(text) ? good(text) : bad(BARCODE_FORMAT);
}

export function checkName(raw: string): Checked<string> {
  const text = raw.trim();
  if (text === "") return bad(NAME_REQUIRED);
  if (codePoints(text) > NAME_MAX_LENGTH) return bad(NAME_TOO_LONG);
  return hasControlChar(text) ? bad(NAME_CONTROL) : good(text);
}

/** 原因可不填：空的不带。 */
export function checkReason(raw: string): Checked<string | null> {
  const text = raw.trim();
  if (text === "") return good(null);
  if (codePoints(text) > REASON_MAX_LENGTH) return bad(REASON_TOO_LONG);
  return hasControlChar(text) ? bad(REASON_CONTROL) : good(text);
}

// --- 参考价：文本与 amount_minor 互换，不经过浮点数 ---

const CURRENCY = /^[A-Z]{3}$/;
const AMOUNT = /^(\d+)(?:\.(\d+))?$/;

/** 浏览器 Intl 按这个币种给的小数位数；币种不合格式为 null。 */
export function currencyDigits(currency: string): number | null {
  if (!CURRENCY.test(currency)) return null;
  try {
    const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;
    return digits ?? 2;
  } catch {
    return null;
  }
}

/** `amount_minor` 写成金额文本：MYR 3990 得 39.90，JPY 500 得 500。 */
export function formatAmount(amountMinor: number, digits: number): string {
  const text = String(amountMinor);
  if (digits === 0) return text;
  const padded = text.padStart(digits + 1, "0");
  return `${padded.slice(0, -digits)}.${padded.slice(-digits)}`;
}

/** 列表与冲突标记里的参考价：“MYR 39.90”。认不得的币种按两位小数。 */
export function priceText(price: ReferencePrice): string {
  return `${price.currency} ${formatAmount(price.amountMinor, currencyDigits(price.currency) ?? 2)}`;
}

/** 金额留空就是没有参考价（null），币种不影响；否则按币种的小数位换算成 `amount_minor`。 */
export function checkPrice(currencyRaw: string, amountRaw: string): Checked<ReferencePrice | null> {
  const amount = amountRaw.trim();
  if (amount === "") return good(null);
  const currency = currencyRaw.trim();
  const digits = currencyDigits(currency);
  if (digits === null) return bad(CURRENCY_FORMAT);
  const m = AMOUNT.exec(amount);
  if (m === null) return bad(AMOUNT_FORMAT);
  const [, whole = "", fraction = ""] = m;
  if (fraction.length > digits) return bad(tooManyDecimalsText(digits));
  const minor = BigInt(whole + fraction.padEnd(digits, "0"));
  if (minor > AMOUNT_MINOR_MAX) return bad(AMOUNT_TOO_LARGE);
  return good({ amountMinor: Number(minor), currency });
}

// --- 查找（带 sku_code 或 barcode）与列表（不带查找参数） ---

export type LookupField = "sku_code" | "barcode";

export function lookupPath(field: LookupField, value: string): string {
  return `${SKUS_PATH}?${new URLSearchParams({ [field]: value }).toString()}`;
}

export function skuListPath(filter: StatusFilter, after: string | null): string {
  const params = filter === "all" ? undefined : new URLSearchParams({ status: filter });
  return `${SKUS_PATH}?${pageParams(after, params).toString()}`;
}

export const LOOKUP_EMPTY: Text = { zh: "请填编码或条码", en: "Enter a SKU code or barcode." };

export type LookupInput =
  | { readonly kind: "ready"; readonly value: string }
  /** 空的不发请求，也不能变成不带参数的列表请求。 */
  | { readonly kind: "invalid"; readonly error: Text };

/** 浏览器里先按契约 §2.6 第 1 条检查，不合格的不发请求。 */
export function lookupInput(field: LookupField, raw: string): LookupInput {
  const text = raw.trim();
  if (text === "") return { kind: "invalid", error: LOOKUP_EMPTY };
  if (!isCode(text)) return { kind: "invalid", error: field === "sku_code" ? CODE_FORMAT : BARCODE_FORMAT };
  return { kind: "ready", value: text };
}

export type LookupResult =
  | { readonly kind: "found"; readonly sku: Sku }
  | { readonly kind: "notFound"; readonly field: LookupField }
  | { readonly kind: "invalid"; readonly error: Text }
  | { readonly kind: "failed"; readonly text: Text; readonly detail: Text | null; readonly requestId: string | null };

function lookupFailedText(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有查到 SKU：稍后重试`, en: `${en}. The SKU was not looked up. Retry shortly.` };
}

/** 查找的回答：`data.skus` 是零个或一个 SKU。 */
export function readLookup(answer: Answer, field: LookupField): LookupResult {
  if (answer.kind === "success") {
    const data = answer.data;
    const skus: unknown = isRecord(data) ? data.skus : null;
    if (Array.isArray(skus) && skus.length === 0) return { kind: "notFound", field };
    const sku = Array.isArray(skus) && skus.length === 1 ? readSku(skus[0]) : null;
    if (sku !== null) return { kind: "found", sku };
  }
  if (sessionRejection(answer) === "relogin") requestRelogin();
  const detail = answer.kind === "business" && answer.status === 422 ? rawDetail(answer.error) : null;
  return { kind: "failed", text: lookupFailedText(baseFailure(answer)), detail, requestId: answer.requestId };
}

/** 查找：先检查，合格才发；查到就由页面打开那个 SKU。 */
export async function lookUp(field: LookupField, raw: string, options: CallOptions = {}): Promise<LookupResult> {
  const input = lookupInput(field, raw);
  if (input.kind === "invalid") return input;
  return readLookup(await request(lookupPath(field, input.value), options), field);
}

/** 没查到时输入框下那句；编码的另写改掉的旧编码查不到。 */
export function notFoundText(field: LookupField): Text {
  if (field === "barcode") return { zh: "没有 SKU 现在用这个条码。", en: "No SKU uses this barcode now." };
  return {
    zh: "没有 SKU 现在用这个编码。改掉的旧编码查不到。",
    en: "No SKU uses this code now. Old codes that were changed cannot be found.",
  };
}

export type ListResult =
  | { readonly kind: "ok"; readonly items: readonly Sku[]; readonly nextCursor: string | null }
  | ReadFailure;

/** 列表一页的 `data`（`{"items", "next_cursor"}`）；形状不对为 null。 */
export function readSkuPage(data: unknown): ListResult | null {
  if (!isRecord(data) || !Array.isArray(data.items) || !isTextOrNull(data.next_cursor)) return null;
  const items: Sku[] = [];
  for (const raw of data.items) {
    const sku = readSku(raw);
    if (sku === null) return null;
    items.push(sku);
  }
  return { kind: "ok", items, nextCursor: data.next_cursor };
}

export async function fetchSkuPage(
  filter: StatusFilter,
  after: string | null,
  options: CallOptions = {},
): Promise<ListResult> {
  const answer = await request(skuListPath(filter, after), options);
  if (answer.kind !== "success") return failed(answer, notLoadedText);
  return readSkuPage(answer.data) ?? failed(answer, notLoadedText);
}

export interface ListState {
  /** 第几次读：只收最近一次的回答。 */
  readonly seq: number;
  readonly pager: Pager;
  readonly view: { readonly kind: "loading" } | ListResult;
}

export const INITIAL_LIST: ListState = { seq: 1, pager: firstPage(), view: { kind: "loading" } };

/** 翻页或重试：换成 `pager` 的当前页，清掉旧内容；`seq` 由页面给。 */
export function startListLoad(pager: Pager, seq: number): ListState {
  return { seq, pager, view: { kind: "loading" } };
}

/** 迟到的回答（不是最近一次）丢掉。 */
export function listArrived(state: ListState, seq: number, result: ListResult): ListState {
  if (seq !== state.seq) return state;
  if (result.kind !== "ok") return { ...state, view: result };
  const page = { items: result.items, next_cursor: result.nextCursor };
  return { ...state, pager: loaded(state.pager, currentAfter(state.pager), page), view: result };
}

export const NOT_SET: Text = { zh: "未填", en: "Not set" };
const ACTIVE_PRODUCT_INACTIVE: Text = { zh: "启用，商品已停用", en: "Active, product inactive" };

/** 列表与卡片上的状态：SKU 启用而商品已停用的另写。 */
export function listStatusText(sku: Sku): Text {
  if (isActive(sku) && productInactive(sku)) return ACTIVE_PRODUCT_INACTIVE;
  return skuStatusText(sku.status);
}

/** 这一页没有 SKU 时的那句。 */
export function emptyListText(filter: StatusFilter): Text {
  switch (filter) {
    case "all":
      // “去目录导入”的链接由 CORE-TASK-136 接上；新建商品用页面上方的按钮。
      return {
        zh: "目录里还没有 SKU：先导入目录，或新建商品",
        en: "The catalog has no SKUs yet. Import a catalog or create a product.",
      };
    case "active":
      return { zh: "没有启用的 SKU", en: "No active SKUs" };
    case "inactive":
      return { zh: "没有停用的 SKU", en: "No inactive SKUs" };
  }
}

// --- 读一个 SKU ---

export type SkuResult = { readonly kind: "ok"; readonly sku: Sku } | { readonly kind: "notFound" } | ReadFailure;

export async function fetchSku(skuId: string, options: CallOptions = {}): Promise<SkuResult> {
  const answer = await request(skuPath(skuId), options);
  if (answer.kind === "business" && answer.status === 404) return { kind: "notFound" };
  if (answer.kind !== "success") return failed(answer, skuNotLoadedText);
  const sku = readSku(answer.data);
  return sku === null ? failed(answer, skuNotLoadedText) : { kind: "ok", sku };
}

// --- 修改的表单与正文 ---

/** 表单里填的原文；参考价分币种与金额两格。 */
export interface SkuForm {
  readonly skuCode: string;
  readonly name: string;
  readonly barcode: string;
  readonly currency: string;
  readonly amount: string;
  readonly reason: string;
}

export type FieldKey = "skuCode" | "name" | "barcode" | "price";
const FIELD_KEYS: readonly FieldKey[] = ["skuCode", "name", "barcode", "price"];

/** 打开或保存成功后：各字段填读到的，没有参考价的币种预填 MYR，原因为空。 */
export function formFromSku(sku: Sku): SkuForm {
  const price = sku.referencePrice;
  return {
    skuCode: sku.skuCode,
    name: sku.name,
    barcode: sku.barcode ?? "",
    currency: price?.currency ?? DEFAULT_CURRENCY,
    amount: price === null ? "" : formatAmount(price.amountMinor, currencyDigits(price.currency) ?? 2),
    reason: "",
  };
}

/** 字段下面的格式错误；没有为 null。参考价的错误分在币种与金额两格。 */
export interface FieldErrors {
  readonly skuCode: Text | null;
  readonly name: Text | null;
  readonly barcode: Text | null;
  readonly currency: Text | null;
  readonly amount: Text | null;
  readonly reason: Text | null;
}

function errorOf<T>(checked: Checked<T>): Text | null {
  return checked.ok ? null : checked.error;
}

export function formErrors(form: SkuForm): FieldErrors {
  const price = checkPrice(form.currency, form.amount);
  const priceError = errorOf(price);
  const currencyBad = priceError === CURRENCY_FORMAT;
  return {
    skuCode: errorOf(checkSkuCode(form.skuCode)),
    name: errorOf(checkName(form.name)),
    barcode: errorOf(checkBarcode(form.barcode)),
    currency: currencyBad ? priceError : null,
    amount: currencyBad ? null : priceError,
    reason: errorOf(checkReason(form.reason)),
  };
}

export function hasErrors(errors: FieldErrors): boolean {
  return Object.values(errors).some((error) => error !== null);
}

/** `PATCH /api/v1/admin/skus/{sku_id}` 的正文：只带改了的字段与 `expected_version`。 */
export interface SkuUpdateBody {
  readonly expected_version: number;
  readonly sku_code?: string;
  readonly name?: string;
  readonly barcode?: string | null;
  readonly reference_price?: { readonly amount_minor: number; readonly currency: string } | null;
  readonly reason?: string;
}

export type BodyResult =
  | { readonly kind: "invalid"; readonly errors: FieldErrors }
  /** 一个都没改：不发请求，写没有改动。 */
  | { readonly kind: "noChange" }
  | { readonly kind: "ready"; readonly body: SkuUpdateBody };

type FieldValue = string | ReferencePrice | null;

function skuValue(sku: Sku, key: FieldKey): FieldValue {
  switch (key) {
    case "skuCode":
      return sku.skuCode;
    case "name":
      return sku.name;
    case "barcode":
      return sku.barcode;
    case "price":
      return sku.referencePrice;
  }
}

/** 去首尾空白后的值；参考价不合格式为 undefined（算改过）。 */
function formValue(form: SkuForm, key: FieldKey): FieldValue | undefined {
  switch (key) {
    case "skuCode":
      return form.skuCode.trim();
    case "name":
      return form.name.trim();
    case "barcode":
      return form.barcode.trim() === "" ? null : form.barcode.trim();
    case "price": {
      const price = checkPrice(form.currency, form.amount);
      return price.ok ? price.value : undefined;
    }
  }
}

/** 改没改按去首尾空白后的字符串原样比较，只改大小写也算改（契约 §2.6 第 1 条）。 */
function sameValue(a: FieldValue | undefined, b: FieldValue | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  if (a === null || b === null || typeof a === "string" || typeof b === "string") return a === b;
  return a.amountMinor === b.amountMinor && a.currency === b.currency;
}

/** 拼正文：与页面上最近一次读到的这个 SKU 比，只带改了的；清空条码或金额就是 null。 */
export function buildUpdateBody(sku: Sku, form: SkuForm): BodyResult {
  const errors = formErrors(form);
  const { reason, ...fields } = errors;
  if (Object.values(fields).some((error) => error !== null)) return { kind: "invalid", errors };
  const changed = (key: FieldKey) => !sameValue(formValue(form, key), skuValue(sku, key));
  if (!FIELD_KEYS.some(changed)) return { kind: "noChange" };
  const reasonValue = checkReason(form.reason);
  if (reason !== null || !reasonValue.ok) return { kind: "invalid", errors };
  const price = checkPrice(form.currency, form.amount);
  const priceValue = price.ok ? price.value : null;
  const barcode = form.barcode.trim();
  return {
    kind: "ready",
    body: {
      expected_version: sku.version,
      ...(changed("skuCode") ? { sku_code: form.skuCode.trim() } : {}),
      ...(changed("name") ? { name: form.name.trim() } : {}),
      ...(changed("barcode") ? { barcode: barcode === "" ? null : barcode } : {}),
      ...(changed("price")
        ? {
            reference_price:
              priceValue === null ? null : { amount_minor: priceValue.amountMinor, currency: priceValue.currency },
          }
        : {}),
      ...(reasonValue.value === null ? {} : { reason: reasonValue.value }),
    },
  };
}

/** 已合并的 SKU 只能清空条码（契约 §2.6 第 4 条）：已经没有条码时没有改动。 */
export function buildClearBarcodeBody(sku: Sku): BodyResult {
  if (sku.barcode === null) return { kind: "noChange" };
  return { kind: "ready", body: { expected_version: sku.version, barcode: null } };
}

// --- 重读之后：改过的保留，没动过的换成新内容，新旧并排 ---

/** 字段旁边的标记：改过的写“刚被改成”，没动过的写“原来”。 */
export type FieldMarks = Partial<Record<FieldKey, Text>>;

function valueText(value: FieldValue): Text {
  if (value === null) return NOT_SET;
  const text = typeof value === "string" ? value : priceText(value);
  return { zh: text, en: text };
}

export function justChangedText(value: Text): Text {
  return { zh: `刚被改成 ${value.zh}`, en: `Just changed to ${value.en}` };
}

export function wasText(value: Text): Text {
  return { zh: `原来 ${value.zh}`, en: `Was ${value.en}` };
}

function takeField(form: SkuForm, fresh: SkuForm, key: FieldKey): SkuForm {
  switch (key) {
    case "skuCode":
      return { ...form, skuCode: fresh.skuCode };
    case "name":
      return { ...form, name: fresh.name };
    case "barcode":
      return { ...form, barcode: fresh.barcode };
    case "price":
      return { ...form, currency: fresh.currency, amount: fresh.amount };
  }
}

/** 一组字段怎么读、怎么比、怎么换：SKU 的四个字段与商品的名称（CORE-TASK-173）共用下面同一套并排。 */
interface FieldSet<O, F, K extends string> {
  readonly keys: readonly K[];
  /** 读到的对象里的值。 */
  readonly stored: (object: O, key: K) => FieldValue;
  /** 表单里填的值（去首尾空白后）；不合格式为 undefined（算改过）。 */
  readonly filled: (form: F, key: K) => FieldValue | undefined;
  /** 把 `fresh` 里这个字段换进 `form`。 */
  readonly take: (form: F, fresh: F, key: K) => F;
  /** 读到的对象换成表单。 */
  readonly fresh: (object: O) => F;
}

/**
 * VERSION_CONFLICT 与停用、重新启用之后的重读共用：管理员改过的字段（与 `before` 不同，含填得不合格式的）与原因保留，
 * 旁边写刚被改成什么；没动过的换成 `after` 的内容，旁边写原来是什么。之后拼正文用 `after`，
 * 所以填的正好等于新内容的字段不再提交，`expected_version` 也是新的。
 */
function mergeFields<O, F, K extends string>(
  set: FieldSet<O, F, K>,
  before: O,
  after: O,
  form: F,
): { form: F; marks: Partial<Record<K, Text>> } {
  const fresh = set.fresh(after);
  const marks: Partial<Record<K, Text>> = {};
  let next = form;
  for (const key of set.keys) {
    const old = set.stored(before, key);
    const now = set.stored(after, key);
    const changed = !sameValue(old, now);
    if (!sameValue(set.filled(form, key), old)) {
      if (changed) marks[key] = justChangedText(valueText(now));
    } else {
      next = set.take(next, fresh, key);
      if (changed) marks[key] = wasText(valueText(old));
    }
  }
  return { form: next, marks };
}

const SKU_FIELDS: FieldSet<Sku, SkuForm, FieldKey> = {
  keys: FIELD_KEYS,
  stored: skuValue,
  filled: formValue,
  take: takeField,
  fresh: formFromSku,
};

export function mergeAfterReread(before: Sku, after: Sku, form: SkuForm): { form: SkuForm; marks: FieldMarks } {
  return mergeFields(SKU_FIELDS, before, after, form);
}

export function hasMarks(marks: Partial<Record<string, Text>>): boolean {
  return Object.keys(marks).length > 0;
}

// --- 编码与条码被占用（契约 §2.6 第 2 条的 details.conflicts） ---

export type TakenField = "skuCode" | "barcode";
export type TakenMarks = Partial<Record<TakenField, Text>>;

const TAKEN_TEXT: Readonly<Record<string, Text>> = {
  SKU_CODE_TAKEN: {
    zh: "这个编码已被别的 SKU 使用，请换一个",
    en: "Another SKU uses this code. Enter a different one.",
  },
  SKU_CODE_RETIRED: {
    zh: "这个编码别的 SKU 以前用过，不能再用，请换一个",
    en: "Another SKU used this code before, so it cannot be reused. Enter a different one.",
  },
  BARCODE_TAKEN: { zh: "这个条码已被别的 SKU 使用，请换一个", en: "Another SKU uses this barcode. Enter a different one." },
};

function takenField(field: unknown): TakenField | null {
  if (field === "sku_code") return "skuCode";
  if (field === "barcode") return "barcode";
  return null;
}

/** 三个占用码按 `details.conflicts` 的 `field` 标在对应字段下，几处一起标；别的码为 null。 */
export function takenMarks(error: ApiError): TakenMarks | null {
  if (!Object.hasOwn(TAKEN_TEXT, error.code)) return null;
  const marks: TakenMarks = {};
  const conflicts: unknown = isRecord(error.details) ? error.details.conflicts : null;
  if (Array.isArray(conflicts)) {
    for (const item of conflicts) {
      if (!isRecord(item)) continue;
      const field = takenField(item.field);
      const code = typeof item.code === "string" ? item.code : error.code;
      const text = Object.hasOwn(TAKEN_TEXT, code) ? TAKEN_TEXT[code] : undefined;
      if (field !== null && text !== undefined) marks[field] = text;
    }
  }
  // 没带 details 时按顶层码标。
  if (!hasMarks(marks)) {
    const text = TAKEN_TEXT[error.code];
    if (text !== undefined) marks[error.code === "BARCODE_TAKEN" ? "barcode" : "skuCode"] = text;
  }
  return marks;
}

type TakenValues = Pick<SkuForm, "skuCode" | "barcode">;

/** 改了哪个字段，那个字段的占用标记就清掉。 */
export function clearTaken<T extends TakenValues>(marks: TakenMarks, before: T, after: T): TakenMarks {
  const next: TakenMarks = { ...marks };
  if (before.skuCode !== after.skuCode) delete next.skuCode;
  if (before.barcode !== after.barcode) delete next.barcode;
  return next;
}

// --- 停用与重新启用 ---

export type StatusAction = "deactivate" | "reactivate";

export function statusPath(skuId: string, action: StatusAction): string {
  return `${skuPath(skuId)}/${action}`;
}

/** 还挂着平台商品：写出个数（`details.listing_ids`），先解除再停用。到平台商品页的链接由 CORE-TASK-137 接上。 */
export function activeListingsNotice(error: ApiError): { title: Text; detail: Text } {
  const ids: unknown = isRecord(error.details) ? error.details.listing_ids : null;
  const detail: Text = {
    zh: "平台还在卖它。先解除，再停用。",
    en: "The platforms are still selling it. Unlink them, then deactivate.",
  };
  if (!Array.isArray(ids) || ids.length === 0) return { title: errorText(error.code), detail };
  const n = ids.length;
  return {
    title: {
      zh: `没有停用：还挂着 ${String(n)} 个平台商品`,
      en:
        n === 1
          ? "Not deactivated: 1 platform listing is still linked"
          : `Not deactivated: ${String(n)} platform listings are still linked`,
    },
    detail,
  };
}

// --- 提交 ---

function withCsrf(options: CallOptions) {
  const token = currentSession()?.csrfToken;
  return { ...options, method: "POST" as const, ...(token === undefined ? {} : { csrfToken: token }) };
}

export async function patchSku(
  skuId: string,
  body: SkuUpdateBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(skuPath(skuId), { ...withCsrf(options), method: "PATCH", body, idempotencyKey });
}

/** 停用与重新启用没有请求体、没有原因。 */
export async function postSkuStatus(
  skuId: string,
  action: StatusAction,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(statusPath(skuId, action), { ...withCsrf(options), idempotencyKey });
}

/** 再点提交时用发出过的那份正文、同一个键：确定未生效、会话类拒绝与结果未知之后，表单没改过。 */
export function resendsSentBody(state: SubmissionState): boolean {
  return state.keySent && (state.phase === "notApplied" || state.phase === "session" || state.phase === "unknown");
}

/**
 * 一次提交处理完（不再等着重发）得到的最后一个回答：结果未知，或 REQUEST_IN_PROGRESS 重发次数用完，
 * 提交键就停在结果未知（lib/submission.ts）。
 */
export function endedUnknown(answer: Answer): boolean {
  return answer.kind === "unknown" || answer.kind === "inProgress";
}

// --- 一次提交的结果 ---

export type RereadStage =
  | { readonly kind: "rereading" }
  | { readonly kind: "ready" }
  /** 重读失败：不许提交，给重试。 */
  | { readonly kind: "failed"; readonly failure: ReadFailure };

export interface Rejection {
  readonly title: Text;
  readonly detail: Text | null;
  readonly requestId: string | null;
}

export type EditOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "noChange" }
  | { readonly kind: "saved"; readonly replayed: boolean }
  /** VERSION_CONFLICT 重读后并排；SKU_MERGED 重读后按已合并的显示、这次没有保存。 */
  | { readonly kind: "reread"; readonly reason: "conflict" | "merged"; readonly stage: RereadStage }
  | { readonly kind: "rejected"; readonly rejection: Rejection };

export type StatusOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "done"; readonly action: StatusAction; readonly replayed: boolean }
  | { readonly kind: "rejected"; readonly rejection: Rejection };

const NONE = { kind: "none" } as const;
const SKU_NOT_FOUND: Text = { zh: "这个 SKU 不存在", en: "This SKU does not exist" };
export const PRODUCT_NOT_FOUND: Text = { zh: "这个商品不存在", en: "This product does not exist" };

function rejectionOf(answer: Answer): Rejection | null {
  switch (answer.kind) {
    case "business": {
      const { error } = answer;
      if (error.code === "SKU_NOT_FOUND") return { title: SKU_NOT_FOUND, detail: null, requestId: answer.requestId };
      if (error.code === "PRODUCT_NOT_FOUND") {
        return { title: PRODUCT_NOT_FOUND, detail: null, requestId: answer.requestId };
      }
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
      // 进行中与结果未知看提交键的阶段。
      return null;
  }
}

/** 修改得到回答之后表单上方写什么；占用码只标在字段下（`takenMarks`）。 */
export function editOutcome(answer: Answer): EditOutcome {
  if (answer.kind === "success") return { kind: "saved", replayed: answer.replayed };
  if (answer.kind === "business") {
    const code = answer.error.code;
    if (code === "VERSION_CONFLICT") return { kind: "reread", reason: "conflict", stage: { kind: "rereading" } };
    if (code === "SKU_MERGED") return { kind: "reread", reason: "merged", stage: { kind: "rereading" } };
    if (takenMarks(answer.error) !== null) return NONE;
  }
  const rejection = rejectionOf(answer);
  return rejection === null ? NONE : { kind: "rejected", rejection };
}

export function statusOutcome(answer: Answer, action: StatusAction): StatusOutcome {
  if (answer.kind === "success") return { kind: "done", action, replayed: answer.replayed };
  if (answer.kind === "business" && answer.error.code === "SKU_HAS_ACTIVE_LISTINGS") {
    const { title, detail } = activeListingsNotice(answer.error);
    return { kind: "rejected", rejection: { title, detail, requestId: answer.requestId } };
  }
  const rejection = rejectionOf(answer);
  return rejection === null ? NONE : { kind: "rejected", rejection };
}

/** 修改或停用、重新启用之后要不要重读、为什么。 */
export function rereadAfter(answer: Answer, from: "edit" | "status"): ReadPurpose | null {
  if (answer.kind === "success") return from === "edit" ? "saved" : "status";
  if (answer.kind !== "business") return null;
  if (answer.error.code === "SKU_MERGED") return from === "edit" ? "merged" : "reload";
  if (answer.error.code === "VERSION_CONFLICT") return "conflict";
  return null;
}

export const CONFLICT_TITLE: Text = { zh: "别人刚改过这个 SKU", en: "Someone else just changed this SKU" };
export const MERGED_TITLE: Text = {
  zh: "这次没有保存：这个 SKU 刚被合并到别的 SKU",
  en: "Not saved: this SKU has just been merged into another SKU",
};
const REREADING: Text = { zh: "正在重新读取…", en: "Reloading…" };
const CONFLICT_READY: Text = {
  zh: "已重新读取，变了的标在下面。核对后再提交一次。",
  en: "It has been reloaded and the changes are marked below. Check them, then save again.",
};
const MERGED_READY: Text = {
  zh: "没保存的修改已丢弃，页面按合并后的样子显示。",
  en: "Your unsaved changes were discarded. The page now shows the merged SKU.",
};
const REREAD_FAILED: Text = {
  zh: "重新读到之前不能提交：点“重试”再读一次。",
  en: "You cannot save until it is reloaded. Select Retry to load it again.",
};

export interface RereadNotice {
  readonly kind: "warning" | "error";
  readonly title: Text;
  readonly detail: Text;
  readonly requestId: string | null;
  readonly retry: boolean;
}

/**
 * 重读时表单上方的提示；标题由页面自己写，不用 errorText 里讲配额的那句。商品页的版本冲突给
 * `PRODUCT_CONFLICT_TITLE`。
 */
export function rereadNotice(
  reason: "conflict" | "merged",
  stage: RereadStage,
  conflictTitle: Text = CONFLICT_TITLE,
): RereadNotice {
  const title = reason === "conflict" ? conflictTitle : MERGED_TITLE;
  switch (stage.kind) {
    case "rereading":
      return { kind: "warning", title, detail: REREADING, requestId: null, retry: false };
    case "ready": {
      const detail = reason === "conflict" ? CONFLICT_READY : MERGED_READY;
      return { kind: "warning", title, detail, requestId: null, retry: false };
    }
    case "failed": {
      const { text, requestId } = stage.failure;
      return { kind: "error", title: text, detail: REREAD_FAILED, requestId, retry: true };
    }
  }
}

// --- 页面状态 ---

/**
 * 读这个 SKU 的缘由：打开；重读（放弃结果未知的提交之后）；保存成功后读回；VERSION_CONFLICT；停用或重新启用成功后；
 * SKU_MERGED。打开、保存成功与 SKU_MERGED 换成读到的表单；其余保留改过的、标出变了的。
 */
export type ReadPurpose = "open" | "reload" | "saved" | "conflict" | "status" | "merged";

export type SkuStatus = { readonly kind: "loading" } | { readonly kind: "ok" } | { readonly kind: "notFound" } | ReadFailure;

export interface SkuPageState {
  readonly seq: number;
  /** 在路上的那次读的缘由；没有在读为 null。 */
  readonly reading: ReadPurpose | null;
  readonly status: SkuStatus;
  readonly sku: Sku | null;
  readonly form: SkuForm | null;
  readonly marks: FieldMarks;
  readonly taken: TakenMarks;
  /** 点过保存而格式不对：字段下面写错误，改对就消失。 */
  readonly showErrors: boolean;
  readonly edit: EditOutcome;
  readonly statusOutcome: StatusOutcome;
}

export const INITIAL_SKU_PAGE: SkuPageState = {
  seq: 1,
  reading: "open",
  status: { kind: "loading" },
  sku: null,
  form: null,
  marks: {},
  taken: {},
  showErrors: false,
  edit: NONE,
  statusOutcome: NONE,
};

export type SkuPageAction =
  | { readonly type: "read"; readonly seq: number; readonly purpose: ReadPurpose }
  | { readonly type: "arrived"; readonly seq: number; readonly result: SkuResult }
  | { readonly type: "edit"; readonly form: SkuForm }
  | { readonly type: "invalid" }
  | { readonly type: "noChange" }
  | { readonly type: "sent" }
  | { readonly type: "editAnswer"; readonly answer: Answer }
  | { readonly type: "statusSent" }
  | { readonly type: "statusAnswer"; readonly answer: Answer; readonly action: StatusAction }
  | { readonly type: "abandoned" };

const RESETS: readonly ReadPurpose[] = ["open", "saved", "merged"];

function arrived(state: SkuPageState, result: SkuResult): SkuPageState {
  const purpose = state.reading;
  const base: SkuPageState = { ...state, reading: null };
  const rereading = state.edit.kind === "reread" && purpose === state.edit.reason ? state.edit : null;
  switch (result.kind) {
    case "ok": {
      const next = result.sku;
      const edit: EditOutcome = rereading === null ? state.edit : { ...rereading, stage: { kind: "ready" } };
      const ok: SkuStatus = { kind: "ok" };
      if (state.sku === null || state.form === null || purpose === null || RESETS.includes(purpose)) {
        return { ...base, status: ok, sku: next, form: formFromSku(next), marks: {}, taken: {}, edit };
      }
      const merged = mergeAfterReread(state.sku, next, state.form);
      return { ...base, status: ok, sku: next, form: merged.form, marks: merged.marks, edit };
    }
    case "notFound":
      return { ...base, status: result };
    case "failed":
      // 重读失败：表单留着，不许提交，给重试。
      if (rereading !== null && state.sku !== null) {
        return { ...base, edit: { ...rereading, stage: { kind: "failed", failure: result } } };
      }
      return { ...base, status: result };
  }
}

export function skuPageReducer(state: SkuPageState, action: SkuPageAction): SkuPageState {
  switch (action.type) {
    case "read": {
      const edit = state.edit;
      const again = edit.kind === "reread" && edit.reason === action.purpose ? edit : null;
      return {
        ...state,
        seq: action.seq,
        reading: action.purpose,
        edit: again === null ? edit : { ...again, stage: { kind: "rereading" } },
      };
    }
    case "arrived":
      return action.seq === state.seq ? arrived(state, action.result) : state;
    case "edit": {
      const taken = state.form === null ? state.taken : clearTaken(state.taken, state.form, action.form);
      return { ...state, form: action.form, taken, edit: state.edit.kind === "noChange" ? NONE : state.edit };
    }
    case "invalid":
      return { ...state, showErrors: true, edit: NONE };
    case "noChange":
      return { ...state, showErrors: false, edit: { kind: "noChange" } };
    case "sent":
      return { ...state, showErrors: false, edit: NONE, statusOutcome: NONE };
    case "editAnswer": {
      const answer = action.answer;
      const taken = answer.kind === "business" ? takenMarks(answer.error) : null;
      return { ...state, edit: editOutcome(answer), taken: taken ?? state.taken };
    }
    case "statusSent":
      return { ...state, statusOutcome: NONE, edit: state.edit.kind === "noChange" ? NONE : state.edit };
    case "statusAnswer":
      return { ...state, statusOutcome: statusOutcome(action.answer, action.action) };
    case "abandoned":
      return { ...state, edit: NONE, statusOutcome: NONE };
  }
}

/** 在读这个 SKU，或重读还没读到：不许提交。 */
export function saveBlocked(state: SkuPageState): boolean {
  if (state.reading !== null) return true;
  return state.edit.kind === "reread" && state.edit.stage.kind !== "ready";
}

/** 标出了变了的字段：按钮写“核对过了，保存修改”。 */
export function needsCheck(state: SkuPageState): boolean {
  return hasMarks(state.marks);
}

// --- 页面上的文字 ---

export const STATUS_DONE: Readonly<Record<StatusAction, Text>> = {
  deactivate: { zh: "SKU 已停用", en: "SKU deactivated" },
  reactivate: { zh: "SKU 已重新启用", en: "SKU reactivated" },
};

export const PRODUCT_INACTIVE_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: {
    zh: "所属商品已停用，这个 SKU 也不能接新订单",
    en: "The product is inactive, so this SKU cannot take new orders",
  },
  detail: { zh: "要先重新启用商品。", en: "Reactivate the product first." },
};

/** 已合并的 SKU 最上面那句：读到合并到的 SKU 写它的编码，读不到写 ID。 */
export function mergedIntoText(target: Sku | null, targetId: string): Text {
  const shown = target?.skuCode ?? targetId;
  return { zh: `这个 SKU 已合并到 ${shown}`, en: `This SKU was merged into ${shown}` };
}

// ===================== 商品（CORE-TASK-173） =====================

// --- 读一个商品 ---

export function productNotLoadedText(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有读到这个商品`, en: `${en}. This product was not loaded.` };
}

export type ProductResult =
  | { readonly kind: "ok"; readonly product: Product }
  | { readonly kind: "notFound" }
  | ReadFailure;

export async function fetchProduct(productId: string, options: CallOptions = {}): Promise<ProductResult> {
  const answer = await request(productPath(productId), options);
  if (answer.kind === "business" && answer.status === 404) return { kind: "notFound" };
  if (answer.kind !== "success") return failed(answer, productNotLoadedText);
  const product = readProduct(answer.data);
  return product === null ? failed(answer, productNotLoadedText) : { kind: "ok", product };
}

// --- 新建商品与加一个 SKU 的正文（契约 §2.6 第 2、3 条） ---

/** 新建商品或加一个 SKU 时，一个 SKU 填的字段（参考价分币种与金额两格）。 */
export type SkuFieldsForm = Pick<SkuForm, "skuCode" | "name" | "barcode" | "currency" | "amount">;

/** 一个 SKU 那几格下面的错误。 */
export type SkuRowErrors = Omit<FieldErrors, "reason">;

export interface SkuCreateBody {
  readonly sku_code: string;
  readonly name: string;
  readonly barcode?: string;
  readonly reference_price?: { readonly amount_minor: number; readonly currency: string };
}

/** `POST /api/v1/admin/products` 的正文。 */
export interface ProductCreateBody {
  readonly name: string;
  readonly skus: readonly SkuCreateBody[];
  readonly reason?: string;
}

/** `POST /api/v1/admin/products/{product_id}/skus` 的正文：一个 SKU，另可带原因。 */
export interface AddSkuBody extends SkuCreateBody {
  readonly reason?: string;
}

export function emptySkuFields(): SkuFieldsForm {
  return { skuCode: "", name: "", barcode: "", currency: DEFAULT_CURRENCY, amount: "" };
}

function rowErrors(row: SkuFieldsForm): SkuRowErrors {
  const errors = formErrors({ ...row, reason: "" });
  return {
    skuCode: errors.skuCode,
    name: errors.name,
    barcode: errors.barcode,
    currency: errors.currency,
    amount: errors.amount,
  };
}

function rowHasErrors(errors: SkuRowErrors): boolean {
  return Object.values(errors).some((error) => error !== null);
}

/** 检查过格式的一个 SKU：空的条码与参考价不带。 */
function skuCreateBody(row: SkuFieldsForm): SkuCreateBody {
  const barcode = checkBarcode(row.barcode);
  const price = checkPrice(row.currency, row.amount);
  return {
    sku_code: row.skuCode.trim(),
    name: row.name.trim(),
    ...(barcode.ok && barcode.value !== null ? { barcode: barcode.value } : {}),
    ...(price.ok && price.value !== null
      ? { reference_price: { amount_minor: price.value.amountMinor, currency: price.value.currency } }
      : {}),
  };
}

/** 编码与条码的重复按 ASCII 不分大小写（契约 §2.6 第 1 条）：只把 A–Z 换成小写。 */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

export function duplicateCodeText(first: number): Text {
  return {
    zh: `和 SKU ${String(first)} 的编码重复（不分大小写），请换一个`,
    en: `SKU ${String(first)} already has this code (upper and lower case count as the same). Enter a different one.`,
  };
}

export function duplicateBarcodeText(first: number): Text {
  return {
    zh: `和 SKU ${String(first)} 的条码重复（不分大小写），请换一个`,
    en: `SKU ${String(first)} already has this barcode (upper and lower case count as the same). Enter a different one.`,
  };
}

/**
 * 表单里编码互相重复、非空条码互相重复：标在后一个上，写和第几个重复（从 1 数）。格式不对的不比，
 * 空条码不算重复。下标同 `rows`。
 */
export function duplicateMarks(rows: readonly SkuFieldsForm[]): TakenMarks[] {
  const codes = new Map<string, number>();
  const barcodes = new Map<string, number>();
  return rows.map((row, i) => {
    const marks: TakenMarks = {};
    const code = checkSkuCode(row.skuCode);
    if (code.ok) {
      const key = asciiLower(code.value);
      const first = codes.get(key);
      if (first === undefined) codes.set(key, i);
      else marks.skuCode = duplicateCodeText(first + 1);
    }
    const barcode = checkBarcode(row.barcode);
    if (barcode.ok && barcode.value !== null) {
      const key = asciiLower(barcode.value);
      const first = barcodes.get(key);
      if (first === undefined) barcodes.set(key, i);
      else marks.barcode = duplicateBarcodeText(first + 1);
    }
    return marks;
  });
}

/** 一次最多 100 个 SKU（契约 §2.6 第 2 条）。 */
export const MAX_SKUS = 100;

export interface NewSkuRow extends SkuFieldsForm {
  /** 只给 React 当 key：移除中间一个时别的行不串。 */
  readonly key: number;
}

/** 新建商品的表单：商品名称、1 到 100 个 SKU、原因。 */
export interface NewProductForm {
  readonly name: string;
  readonly skus: readonly NewSkuRow[];
  readonly reason: string;
  /** 下一个加的 SKU 用的 key。 */
  readonly nextKey: number;
}

export function newProductForm(): NewProductForm {
  return { name: "", skus: [{ key: 1, ...emptySkuFields() }], reason: "", nextKey: 2 };
}

export function canAddSku(form: NewProductForm): boolean {
  return form.skus.length < MAX_SKUS;
}

/** 只剩一个时不能移除。 */
export function canRemoveSku(form: NewProductForm): boolean {
  return form.skus.length > 1;
}

export interface NewProductErrors {
  readonly name: Text | null;
  /** 每个 SKU 一份，下标同表单；重复的编码与条码也写在这里。 */
  readonly skus: readonly SkuRowErrors[];
  readonly reason: Text | null;
}

export function newProductErrors(form: NewProductForm): NewProductErrors {
  const duplicates = duplicateMarks(form.skus);
  return {
    name: errorOf(checkName(form.name)),
    skus: form.skus.map((row, i) => {
      const errors = rowErrors(row);
      const duplicate = duplicates[i] ?? {};
      return {
        ...errors,
        skuCode: errors.skuCode ?? duplicate.skuCode ?? null,
        barcode: errors.barcode ?? duplicate.barcode ?? null,
      };
    }),
    reason: errorOf(checkReason(form.reason)),
  };
}

export type CreateBodyResult =
  | { readonly kind: "invalid"; readonly errors: NewProductErrors }
  | { readonly kind: "ready"; readonly body: ProductCreateBody };

/** 拼新建商品的正文：格式与表单里的重复都查过才拼；空的条码、参考价与原因不带。 */
export function buildCreateBody(form: NewProductForm): CreateBodyResult {
  const errors = newProductErrors(form);
  const reason = checkReason(form.reason);
  const count = form.skus.length;
  if (errors.name !== null || !reason.ok || errors.skus.some(rowHasErrors) || count < 1 || count > MAX_SKUS) {
    return { kind: "invalid", errors };
  }
  return {
    kind: "ready",
    body: {
      name: form.name.trim(),
      skus: form.skus.map((row) => skuCreateBody(row)),
      ...(reason.value === null ? {} : { reason: reason.value }),
    },
  };
}

/** 加一个 SKU 的表单：四个字段与原因；币种预填 MYR。 */
export function emptyAddSkuForm(): SkuForm {
  return { ...emptySkuFields(), reason: "" };
}

export type AddSkuBodyResult =
  | { readonly kind: "invalid"; readonly errors: FieldErrors }
  | { readonly kind: "ready"; readonly body: AddSkuBody };

export function buildAddSkuBody(form: SkuForm): AddSkuBodyResult {
  const errors = formErrors(form);
  const reason = checkReason(form.reason);
  if (hasErrors(errors) || !reason.ok) return { kind: "invalid", errors };
  return { kind: "ready", body: { ...skuCreateBody(form), ...(reason.value === null ? {} : { reason: reason.value }) } };
}

/** 字段下面显示的错误：点过提交而格式不对的优先，其次是 409 的占用标记。 */
export function shownRowErrors(format: SkuRowErrors | null, taken: TakenMarks): SkuRowErrors {
  return {
    skuCode: format?.skuCode ?? taken.skuCode ?? null,
    name: format?.name ?? null,
    barcode: format?.barcode ?? taken.barcode ?? null,
    currency: format?.currency ?? null,
    amount: format?.amount ?? null,
  };
}

// --- 新建时与现有目录冲突（`details.conflicts` 每项带 `index`） ---

export interface CreateConflicts {
  /** 每个 SKU 一份，下标同表单。 */
  readonly marks: readonly TakenMarks[];
  /** 标上了几处。 */
  readonly count: number;
}

/** 三个占用码按 `index` 与 `field` 标到对应的 SKU，全部一次标出；别的码为 null。 */
export function createConflicts(error: ApiError, rows: number): CreateConflicts | null {
  if (!Object.hasOwn(TAKEN_TEXT, error.code)) return null;
  const marks: TakenMarks[] = Array.from({ length: rows }, () => ({}));
  let count = 0;
  const conflicts: unknown = isRecord(error.details) ? error.details.conflicts : null;
  if (Array.isArray(conflicts)) {
    for (const item of conflicts) {
      if (!isRecord(item)) continue;
      const index = item.index;
      const field = takenField(item.field);
      const code = typeof item.code === "string" ? item.code : error.code;
      const text = Object.hasOwn(TAKEN_TEXT, code) ? TAKEN_TEXT[code] : undefined;
      if (typeof index !== "number" || !Number.isInteger(index) || field === null || text === undefined) continue;
      const mark = marks[index];
      if (mark === undefined) continue;
      if (mark[field] === undefined) count += 1;
      mark[field] = text;
    }
  }
  return { marks, count };
}

const NOT_CREATED_DETAIL: Text = {
  zh: "改好标出的几处再提交。商品和 SKU 一个都没有建。",
  en: "Fix the marked fields and submit again. No product or SKU was created.",
};

export function createConflictNotice(count: number): { title: Text; detail: Text } {
  return {
    title: {
      zh: `没有新建：有 ${String(count)} 处和现有的 SKU 冲突`,
      en:
        count === 1
          ? "Not created: 1 field clashes with an existing SKU"
          : `Not created: ${String(count)} fields clash with existing SKUs`,
    },
    detail: NOT_CREATED_DETAIL,
  };
}

/** 新建成功的回答里新商品的 ID；读不出为 null。 */
export function createdProductId(answer: Answer): string | null {
  if (answer.kind !== "success") return null;
  const data = answer.data;
  const id: unknown = isRecord(data) ? data.product_id : null;
  return isText(id) ? id : null;
}

export type CreateOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "conflict"; readonly count: number }
  | { readonly kind: "rejected"; readonly rejection: Rejection }
  /** 已经新建，但回答里读不出商品 ID，打不开它的页。 */
  | { readonly kind: "createdUnread"; readonly requestId: string | null };

export const CREATED_UNREAD: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "商品已新建，但没能打开它", en: "The product was created, but it could not be opened" },
  detail: {
    zh: "按 SKU 编码查一下就能找到它，不要再建一次。",
    en: "Look it up by SKU code to find it. Do not create it again.",
  },
};

export interface NewProductState {
  readonly form: NewProductForm;
  /** 点过提交而格式不对：字段下面写错误，改对就消失。 */
  readonly showErrors: boolean;
  /** 409 的占用标记，每个 SKU 一份。 */
  readonly taken: readonly TakenMarks[];
  readonly outcome: CreateOutcome;
}

export function initialNewProduct(): NewProductState {
  return { form: newProductForm(), showErrors: false, taken: [], outcome: NONE };
}

export type NewProductAction =
  | { readonly type: "edit"; readonly form: NewProductForm }
  | { readonly type: "addSku" }
  | { readonly type: "removeSku"; readonly index: number }
  | { readonly type: "invalid" }
  | { readonly type: "sent" }
  | { readonly type: "answer"; readonly answer: Answer };

function createOutcome(answer: Answer, conflicts: CreateConflicts | null): CreateOutcome {
  if (answer.kind === "success") {
    return createdProductId(answer) === null ? { kind: "createdUnread", requestId: answer.requestId } : NONE;
  }
  if (conflicts !== null && conflicts.count > 0) return { kind: "conflict", count: conflicts.count };
  if (answer.kind === "business" && conflicts !== null) {
    // 占用码没带能对上的 details：按顶层码写一句。
    return {
      kind: "rejected",
      rejection: { title: errorText(answer.error.code), detail: NOT_CREATED_DETAIL, requestId: answer.requestId },
    };
  }
  const rejection = rejectionOf(answer);
  return rejection === null ? NONE : { kind: "rejected", rejection };
}

/** 加或移除了 SKU：旧的占用标记全部清掉，冲突的提示也去掉。 */
function rowsChanged(state: NewProductState, form: NewProductForm): NewProductState {
  return { ...state, form, taken: [], outcome: state.outcome.kind === "conflict" ? NONE : state.outcome };
}

export function newProductReducer(state: NewProductState, action: NewProductAction): NewProductState {
  switch (action.type) {
    case "edit": {
      // 行数不变：改了哪个 SKU 的哪个字段，就清那一处的占用标记。
      const before = state.form.skus;
      const after = action.form.skus;
      const taken = state.taken.map((marks, i) => {
        const old = before[i];
        const now = after[i];
        return old === undefined || now === undefined ? marks : clearTaken(marks, old, now);
      });
      return { ...state, form: action.form, taken };
    }
    case "addSku": {
      const form = state.form;
      if (!canAddSku(form)) return state;
      const row: NewSkuRow = { key: form.nextKey, ...emptySkuFields() };
      return rowsChanged(state, { ...form, skus: [...form.skus, row], nextKey: form.nextKey + 1 });
    }
    case "removeSku": {
      const form = state.form;
      if (!canRemoveSku(form)) return state;
      return rowsChanged(state, { ...form, skus: form.skus.filter((_, i) => i !== action.index) });
    }
    case "invalid":
      return { ...state, showErrors: true, outcome: NONE };
    case "sent":
      return { ...state, showErrors: false, outcome: NONE };
    case "answer": {
      const answer = action.answer;
      const conflicts = answer.kind === "business" ? createConflicts(answer.error, state.form.skus.length) : null;
      return { ...state, taken: conflicts?.marks ?? state.taken, outcome: createOutcome(answer, conflicts) };
    }
  }
}

// --- 改商品名称（契约 §2.6 第 4 条） ---

export interface NameForm {
  readonly name: string;
  readonly reason: string;
}

export interface NameErrors {
  readonly name: Text | null;
  readonly reason: Text | null;
}

/** `PATCH /api/v1/admin/products/{product_id}` 的正文。 */
export interface ProductUpdateBody {
  readonly expected_version: number;
  readonly name: string;
  readonly reason?: string;
}

export type RenameResult =
  | { readonly kind: "invalid"; readonly errors: NameErrors }
  /** 名称没改：不发请求，写没有改动。 */
  | { readonly kind: "noChange" }
  | { readonly kind: "ready"; readonly body: ProductUpdateBody };

/** 打开或保存成功后：名称填读到的，原因为空。 */
export function formFromProduct(product: Product): NameForm {
  return { name: product.name, reason: "" };
}

export function nameErrors(form: NameForm): NameErrors {
  return { name: errorOf(checkName(form.name)), reason: errorOf(checkReason(form.reason)) };
}

/** 与页面上最近一次读到的商品比：名称去首尾空白后原样相同就是没改（只改大小写也算改），不看原因。 */
export function buildRenameBody(product: Product, form: NameForm): RenameResult {
  const errors = nameErrors(form);
  if (errors.name !== null) return { kind: "invalid", errors };
  const name = form.name.trim();
  if (name === product.name) return { kind: "noChange" };
  const reason = checkReason(form.reason);
  if (!reason.ok) return { kind: "invalid", errors };
  return {
    kind: "ready",
    body: { expected_version: product.version, name, ...(reason.value === null ? {} : { reason: reason.value }) },
  };
}

export type NameMarks = Partial<Record<"name", Text>>;

const PRODUCT_FIELDS: FieldSet<Product, NameForm, "name"> = {
  keys: ["name"],
  stored: (product) => product.name,
  filled: (form) => form.name.trim(),
  take: (form, fresh) => ({ ...form, name: fresh.name }),
  fresh: formFromProduct,
};

/** 与 SKU 页同一套并排（`mergeFields`）：没保存的名称与原因留着，之后拼正文用 `after` 的版本。 */
export function mergeProductAfterReread(
  before: Product,
  after: Product,
  form: NameForm,
): { form: NameForm; marks: NameMarks } {
  return mergeFields(PRODUCT_FIELDS, before, after, form);
}

export const PRODUCT_CONFLICT_TITLE: Text = {
  zh: "别人刚改过这个商品",
  en: "Someone else just changed this product",
};

// --- 商品的写请求 ---

export function productStatusPath(productId: string, action: StatusAction): string {
  return `${productPath(productId)}/${action}`;
}

export async function postProduct(
  body: ProductCreateBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(PRODUCTS_PATH, { ...withCsrf(options), body, idempotencyKey });
}

export async function postProductSku(
  productId: string,
  body: AddSkuBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(productSkusPath(productId), { ...withCsrf(options), body, idempotencyKey });
}

export async function patchProduct(
  productId: string,
  body: ProductUpdateBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(productPath(productId), { ...withCsrf(options), method: "PATCH", body, idempotencyKey });
}

/** 停用与重新启用商品没有请求体、没有原因。 */
export async function postProductStatus(
  productId: string,
  action: StatusAction,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(productStatusPath(productId, action), { ...withCsrf(options), idempotencyKey });
}

// --- 停用商品时某个 SKU 还挂着平台商品 ---

/** `details.sku_id`：这个商品的哪个 SKU 还挂着。 */
export function listingSkuId(error: ApiError): string | null {
  const id: unknown = isRecord(error.details) ? error.details.sku_id : null;
  return isText(id) ? id : null;
}

/** 被拒的那个 SKU 不在页面上读到的这个商品的 SKU 里：要重读一次再找编码。 */
export function listingSkuMissing(error: ApiError, product: Product | null): boolean {
  const skuId = listingSkuId(error);
  return skuId !== null && product !== null && !product.skus.some((sku) => sku.skuId === skuId);
}

const PRODUCT_LISTINGS_DETAIL: Text = {
  zh: "平台还在卖它。先解除，再停用商品。",
  en: "The platforms are still selling it. Unlink them, then deactivate the product.",
};

/**
 * 写出是哪个 SKU、还挂着几个平台商品：编码从这个商品的 SKU 里找，找不到写 `sku_id`。
 * 到平台商品页的链接由 CORE-TASK-137 接上。
 */
export function productListingsNotice(error: ApiError, skus: readonly Sku[]): { title: Text; detail: Text } {
  const skuId = listingSkuId(error);
  const shown = (skuId === null ? undefined : skus.find((sku) => sku.skuId === skuId)?.skuCode) ?? skuId;
  const ids: unknown = isRecord(error.details) ? error.details.listing_ids : null;
  const n = Array.isArray(ids) && ids.length > 0 ? ids.length : null;
  const detail = PRODUCT_LISTINGS_DETAIL;
  if (shown === null) return { title: activeListingsNotice(error).title, detail };
  if (n === null) {
    return {
      title: { zh: `没有停用：${shown} 还挂着平台商品`, en: `Not deactivated: ${shown} still has platform listings` },
      detail,
    };
  }
  return {
    title: {
      zh: `没有停用：${shown} 还挂着 ${String(n)} 个平台商品`,
      en:
        n === 1
          ? `Not deactivated: ${shown} still has 1 platform listing`
          : `Not deactivated: ${shown} still has ${String(n)} platform listings`,
    },
    detail,
  };
}

// --- 商品页的状态 ---

/**
 * 读这个商品的缘由：打开；重读（放弃结果未知的改名称或停用之后）；改名称成功后读回；VERSION_CONFLICT；
 * 停用或重新启用成功后；加了 SKU 之后；停用被拒而找不到那个 SKU 的编码；加 SKU 结果未知、先看 SKU 列表。
 * 打开与改名称成功换成读到的名称；其余保留没保存的名称与原因、标出变了的。
 */
export type ProductReadPurpose = "open" | "reload" | "saved" | "conflict" | "status" | "added" | "listings" | "checkAdd";

export type ProductLoad = { readonly kind: "loading" } | { readonly kind: "ok" } | { readonly kind: "notFound" } | ReadFailure;

export type AddOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "added"; readonly replayed: boolean }
  | { readonly kind: "rejected"; readonly rejection: Rejection };

export type ProductStatusOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "done"; readonly action: StatusAction; readonly replayed: boolean }
  /** SKU_HAS_ACTIVE_LISTINGS：显示时按当时读到的 SKU 找编码（`productListingsNotice`）。 */
  | { readonly kind: "listings"; readonly error: ApiError; readonly requestId: string | null }
  | { readonly kind: "rejected"; readonly rejection: Rejection };

/** 加 SKU 结果未知后自动重读一次 SKU 列表；读失败时列表不是最新的。 */
export type ListCheck =
  | { readonly kind: "none" }
  | { readonly kind: "reading" }
  | { readonly kind: "fresh" }
  | { readonly kind: "stale"; readonly failure: ReadFailure };

export interface ProductPageState {
  readonly seq: number;
  /** 在路上的那次读的缘由；没有在读为 null。 */
  readonly reading: ProductReadPurpose | null;
  readonly status: ProductLoad;
  readonly product: Product | null;
  /** 改名称。 */
  readonly form: NameForm | null;
  readonly marks: NameMarks;
  readonly showErrors: boolean;
  readonly edit: EditOutcome;
  /** 加一个 SKU：在列表下面展开。 */
  readonly adding: boolean;
  readonly addForm: SkuForm;
  readonly addTaken: TakenMarks;
  readonly addShowErrors: boolean;
  readonly addOutcome: AddOutcome;
  readonly listCheck: ListCheck;
  readonly statusOutcome: ProductStatusOutcome;
}

export const INITIAL_PRODUCT_PAGE: ProductPageState = {
  seq: 1,
  reading: "open",
  status: { kind: "loading" },
  product: null,
  form: null,
  marks: {},
  showErrors: false,
  edit: NONE,
  adding: false,
  addForm: emptyAddSkuForm(),
  addTaken: {},
  addShowErrors: false,
  addOutcome: NONE,
  listCheck: NONE,
  statusOutcome: NONE,
};

export type ProductPageAction =
  | { readonly type: "read"; readonly seq: number; readonly purpose: ProductReadPurpose }
  | { readonly type: "arrived"; readonly seq: number; readonly result: ProductResult }
  | { readonly type: "edit"; readonly form: NameForm }
  | { readonly type: "invalid" }
  | { readonly type: "noChange" }
  | { readonly type: "sent" }
  | { readonly type: "editAnswer"; readonly answer: Answer }
  | { readonly type: "openAdd" }
  | { readonly type: "closeAdd" }
  | { readonly type: "addEdit"; readonly form: SkuForm }
  | { readonly type: "addInvalid" }
  | { readonly type: "addSent" }
  | { readonly type: "addAnswer"; readonly answer: Answer }
  | { readonly type: "addAbandoned" }
  | { readonly type: "statusSent" }
  | { readonly type: "statusAnswer"; readonly answer: Answer; readonly action: StatusAction }
  | { readonly type: "abandoned" };

export function addOutcome(answer: Answer): AddOutcome {
  if (answer.kind === "success") return { kind: "added", replayed: answer.replayed };
  // 占用码只标在字段下（`takenMarks`，加一个 SKU 的冲突不带 index）。
  if (answer.kind === "business" && takenMarks(answer.error) !== null) return NONE;
  const rejection = rejectionOf(answer);
  return rejection === null ? NONE : { kind: "rejected", rejection };
}

export function productStatusOutcome(answer: Answer, action: StatusAction): ProductStatusOutcome {
  if (answer.kind === "success") return { kind: "done", action, replayed: answer.replayed };
  if (answer.kind === "business" && answer.error.code === "SKU_HAS_ACTIVE_LISTINGS") {
    return { kind: "listings", error: answer.error, requestId: answer.requestId };
  }
  const rejection = rejectionOf(answer);
  return rejection === null ? NONE : { kind: "rejected", rejection };
}

/** 改名称、加 SKU、停用或重新启用之后要不要重读、为什么。 */
export function productRereadAfter(
  answer: Answer,
  from: "edit" | "add" | "status",
  product: Product | null,
): ProductReadPurpose | null {
  if (answer.kind === "success") {
    switch (from) {
      case "edit":
        return "saved";
      case "add":
        return "added";
      case "status":
        return "status";
    }
  }
  if (answer.kind !== "business") return null;
  if (from === "edit" && answer.error.code === "VERSION_CONFLICT") return "conflict";
  if (from === "status" && answer.error.code === "SKU_HAS_ACTIVE_LISTINGS" && listingSkuMissing(answer.error, product)) {
    return "listings";
  }
  return null;
}

const PRODUCT_RESETS: readonly ProductReadPurpose[] = ["open", "saved"];

function productArrived(state: ProductPageState, result: ProductResult): ProductPageState {
  const purpose = state.reading;
  const base: ProductPageState = { ...state, reading: null };
  const rereading = state.edit.kind === "reread" && purpose === "conflict" ? state.edit : null;
  const checking = purpose === "checkAdd";
  switch (result.kind) {
    case "ok": {
      const next = result.product;
      const edit: EditOutcome = rereading === null ? state.edit : { ...rereading, stage: { kind: "ready" } };
      const listCheck: ListCheck = checking ? { kind: "fresh" } : state.listCheck;
      const ok: ProductLoad = { kind: "ok" };
      if (state.product === null || state.form === null || purpose === null || PRODUCT_RESETS.includes(purpose)) {
        return { ...base, status: ok, product: next, form: formFromProduct(next), marks: {}, edit, listCheck };
      }
      const merged = mergeProductAfterReread(state.product, next, state.form);
      return { ...base, status: ok, product: next, form: merged.form, marks: merged.marks, edit, listCheck };
    }
    case "notFound":
      return { ...base, status: result };
    case "failed":
      // 改名称的重读失败：表单留着，不许提交，给重试。
      if (rereading !== null && state.product !== null) {
        return { ...base, edit: { ...rereading, stage: { kind: "failed", failure: result } } };
      }
      // 加 SKU 结果未知后的重读失败：页面照旧，写明列表不是最新的。
      if (checking && state.product !== null) return { ...base, listCheck: { kind: "stale", failure: result } };
      return { ...base, status: result };
  }
}

export function productPageReducer(state: ProductPageState, action: ProductPageAction): ProductPageState {
  switch (action.type) {
    case "read": {
      const edit = state.edit;
      const again = edit.kind === "reread" && edit.reason === action.purpose ? edit : null;
      return {
        ...state,
        seq: action.seq,
        reading: action.purpose,
        edit: again === null ? edit : { ...again, stage: { kind: "rereading" } },
        listCheck: action.purpose === "checkAdd" ? { kind: "reading" } : state.listCheck,
      };
    }
    case "arrived":
      return action.seq === state.seq ? productArrived(state, action.result) : state;
    case "edit":
      return { ...state, form: action.form, edit: state.edit.kind === "noChange" ? NONE : state.edit };
    case "invalid":
      return { ...state, showErrors: true, edit: NONE };
    case "noChange":
      return { ...state, showErrors: false, edit: { kind: "noChange" } };
    case "sent":
      return { ...state, showErrors: false, edit: NONE, statusOutcome: NONE, addOutcome: NONE };
    case "editAnswer":
      return { ...state, edit: editOutcome(action.answer) };
    case "openAdd":
      return { ...state, adding: true, addOutcome: NONE };
    case "closeAdd":
      return {
        ...state,
        adding: false,
        addForm: emptyAddSkuForm(),
        addTaken: {},
        addShowErrors: false,
        addOutcome: NONE,
        listCheck: NONE,
      };
    case "addEdit":
      return { ...state, addForm: action.form, addTaken: clearTaken(state.addTaken, state.addForm, action.form) };
    case "addInvalid":
      return { ...state, addShowErrors: true, addOutcome: NONE };
    case "addSent":
      return {
        ...state,
        addShowErrors: false,
        addOutcome: NONE,
        listCheck: NONE,
        statusOutcome: NONE,
        edit: state.edit.kind === "noChange" ? NONE : state.edit,
      };
    case "addAnswer": {
      const answer = action.answer;
      const outcome = addOutcome(answer);
      if (outcome.kind === "added") {
        // 加上了：收起，表单清空；列表由页面重读。
        return { ...state, adding: false, addForm: emptyAddSkuForm(), addTaken: {}, addOutcome: outcome };
      }
      const taken = answer.kind === "business" ? takenMarks(answer.error) : null;
      return { ...state, addTaken: taken ?? state.addTaken, addOutcome: outcome };
    }
    case "addAbandoned":
      return { ...state, addOutcome: NONE, listCheck: NONE };
    case "statusSent":
      return {
        ...state,
        statusOutcome: NONE,
        addOutcome: NONE,
        edit: state.edit.kind === "noChange" ? NONE : state.edit,
      };
    case "statusAnswer":
      return { ...state, statusOutcome: productStatusOutcome(action.answer, action.action) };
    case "abandoned":
      return { ...state, edit: NONE, statusOutcome: NONE };
  }
}

/** 在读这个商品，或改名称的重读还没读到：改名称不许提交。 */
export function renameBlocked(state: ProductPageState): boolean {
  if (state.reading !== null) return true;
  return state.edit.kind === "reread" && state.edit.stage.kind !== "ready";
}

/** 标出了变了的名称：按钮写“核对过了，保存名称”。 */
export function needsNameCheck(state: ProductPageState): boolean {
  return hasMarks(state.marks);
}
