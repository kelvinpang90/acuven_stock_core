// 收货与不可售与报损（docs/ADMIN_FRONTEND.md 第 2.2 节“收货”“不可售与报损”两行，第 4.2、4.3、4.5、5.3 节；
// 契约 §6.2、§6.4、§6.5）：原因的代码与中英名称（流水页 CORE-TASK-176 也用），每行一个 SKU 的表单与浏览器里的检查，
// 正文（POST receipts、unavailable-adjustments，CORE-TASK-103 沿用 /v1 的路径，前缀 /api/v1/admin），回答的解析，
// 件数超过、SKU 刚被合并或不存在时标到行上，现在的数（CORE-TASK-104 的 GET balances），以及结果未知时离开这一页、
// 回来还是那一笔的保留（第 4.3 节的保留业务引用）。都是导出的纯函数（stockOps.test.ts），页面只接线。
// 文字返回中英两份（Text），不返回选好语言的字符串。

import { readSkuLookup, skuCodeInput, type PickedSku } from "../components/form";
import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { lineRef } from "../lib/refs";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import type { SubmissionConfig, SubmissionState } from "../lib/submission";
import { localInputToRfc3339 } from "../lib/time";
import { CODE_FORMAT, CODE_REQUIRED, REASON_TOO_LONG, checkReason, type Sku } from "./catalog";
import { SERVICE_UNAVAILABLE, currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import type { ReadFailure } from "./stock";
import { codeKey, isLive, type PoolResult } from "./stockImports";

export const RECEIPTS_PATH = "/api/v1/admin/receipts";
export const ADJUSTMENTS_PATH = "/api/v1/admin/unavailable-adjustments";
export const BALANCES_PATH = "/api/v1/admin/balances";

/** 两页：收货与不可售与报损。 */
export type DocKind = "receipt" | "adjustment";
/** 契约 §6.5 的三种动作。 */
export type AdjustmentAction = "mark_unavailable" | "restore_available" | "write_off";
export const ADJUSTMENT_ACTIONS: readonly AdjustmentAction[] = ["mark_unavailable", "restore_available", "write_off"];
/** 一笔做的是什么：收货或三种动作之一。 */
export type StockAction = "receipt" | AdjustmentAction;

export function receiptHref(): string {
  return pathFor("receiptNew");
}

export function adjustmentHref(): string {
  return pathFor("adjustmentNew");
}

/** 写后的数里 SKU 编码链到这里。 */
export function stockSkuHref(skuId: string): string {
  return pathFor("stockSku", { sku_id: skuId });
}

/** 一次最多 100 行，件数 1 到 1000000（契约 §6.2 第 5 条）。 */
export const MAX_LINES = 100;
export const LINE_QUANTITY_MAX = 1_000_000;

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

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${String(n)} ${many}`;
}

function skusEn(n: number): string {
  return plural(n, "SKU", "SKUs");
}

function unitsEn(n: number): string {
  return plural(n, "unit", "units");
}

function rowsEn(n: number): string {
  return plural(n, "row", "rows");
}

function stripEnd(en: string): string {
  return en.replace(/[.。]+$/, "");
}

// ======================================================================================
// 原因（视觉稿 docs/design/admin-stock-ops/README.md 的表）
// ======================================================================================

/** 契约 §6.2 第 6 条：1 到 32 个 `[a-z0-9_]`。 */
export const REASON_CODE_PATTERN = /^[a-z0-9_]{1,32}$/;
export const OTHER_REASON = "other";

/** 原因用在哪里；更正由 CORE-TASK-176 用，盘点确认由 CORE-TASK-177 用（docs/design/admin-counts-orders/README.md 的表）。 */
export type ReasonUse = StockAction | "correction" | "count";

const REASON_NAMES: Readonly<Record<string, Text>> = {
  purchase: { zh: "进货", en: "Purchase" },
  supplier_resend: { zh: "供应商补发", en: "Supplier resend" },
  damaged: { zh: "破损", en: "Damaged" },
  expired: { zh: "过期", en: "Expired" },
  to_be_checked: { zh: "待检查", en: "To be checked" },
  checked_ok: { zh: "检查过可以卖", en: "Checked, can be sold" },
  repaired: { zh: "已修好", en: "Repaired" },
  marked_by_mistake: { zh: "标错了", en: "Marked by mistake" },
  lost: { zh: "丢失", en: "Lost" },
  wrong_quantity: { zh: "件数录错", en: "Wrong quantity" },
  wrong_sku: { zh: "选错了 SKU", en: "Wrong SKU" },
  recorded_twice: { zh: "重复录了", en: "Recorded twice" },
  regular_count: { zh: "定期盘点", en: "Regular count" },
  numbers_wrong: { zh: "发现数不对", en: "Numbers looked wrong" },
  other: { zh: "其他", en: "Other" },
};

/** 每处下拉框的选项，按视觉稿的先后；“其他”都在最后。 */
export const REASON_CODES: Readonly<Record<ReasonUse, readonly string[]>> = {
  receipt: ["purchase", "supplier_resend", OTHER_REASON],
  mark_unavailable: ["damaged", "expired", "to_be_checked", OTHER_REASON],
  restore_available: ["checked_ok", "repaired", "marked_by_mistake", OTHER_REASON],
  write_off: ["damaged", "expired", "lost", OTHER_REASON],
  correction: ["wrong_quantity", "wrong_sku", "recorded_twice", OTHER_REASON],
  count: ["regular_count", "numbers_wrong", OTHER_REASON],
};

/** 按代码取名称；不认得的代码原样返回（流水里可能有别处记的代码）。 */
export function reasonName(code: string): Text {
  const name = Object.hasOwn(REASON_NAMES, code) ? REASON_NAMES[code] : undefined;
  return name ?? { zh: code, en: code };
}

/** 换动作时：原来选的原因在新动作里也有就留着，没有就清空。 */
export function keepReason(use: ReasonUse, reason: string): string {
  return REASON_CODES[use].includes(reason) ? reason : "";
}

// ======================================================================================
// 表单
// ======================================================================================

/** 一行查到的 SKU。商品停用与合并到的编码按 ids 另读，读到之前为 false 与 null。 */
export interface LineSku {
  readonly skuId: string;
  readonly skuCode: string;
  readonly name: string;
  readonly inactive: boolean;
  readonly productInactive: boolean;
  readonly mergedIntoId: string | null;
  readonly mergedIntoCode: string | null;
}

/** 输入框里的编码查到了什么；`forCode` 是查的那个编码（去首尾空白），与输入框对不上就不算。 */
export type CodeLookup =
  | { readonly kind: "none" }
  | { readonly kind: "found"; readonly forCode: string; readonly sku: LineSku }
  | { readonly kind: "notFound"; readonly forCode: string }
  | { readonly kind: "failed"; readonly forCode: string };

export interface StockLine {
  /** 只给 React 当 key、给行上的错误认行：移除中间一行时别的行不串。 */
  readonly key: number;
  readonly code: string;
  readonly lookup: CodeLookup;
  readonly quantity: string;
}

export interface LinesForm {
  readonly rows: readonly StockLine[];
  readonly nextKey: number;
  /** 收货为 null；不可售与报损没选时为 null。 */
  readonly action: AdjustmentAction | null;
  /** 原因的代码；没选为空串。 */
  readonly reason: string;
  readonly note: string;
  /** `datetime-local` 的值，按 UTC+8 理解；没填为空串。 */
  readonly occurredAt: string;
}

const NO_LOOKUP: CodeLookup = { kind: "none" };

export function emptyLine(key: number): StockLine {
  return { key, code: "", lookup: NO_LOOKUP, quantity: "" };
}

export function emptyForm(): LinesForm {
  return { rows: [emptyLine(1)], nextKey: 2, action: null, reason: "", note: "", occurredAt: "" };
}

export function canAddLine(form: LinesForm): boolean {
  return form.rows.length < MAX_LINES;
}

/** 只剩一行时不能移除。 */
export function canRemoveLine(form: LinesForm): boolean {
  return form.rows.length > 1;
}

export function addLine(form: LinesForm): LinesForm {
  if (!canAddLine(form)) return form;
  return { ...form, rows: [...form.rows, emptyLine(form.nextKey)], nextKey: form.nextKey + 1 };
}

export function removeLine(form: LinesForm, key: number): LinesForm {
  if (!canRemoveLine(form)) return form;
  return { ...form, rows: form.rows.filter((row) => row.key !== key) };
}

/** 改了编码：查到的结果与新编码对不上就作废。 */
export function setLineCode(form: LinesForm, key: number, code: string): LinesForm {
  return {
    ...form,
    rows: form.rows.map((row) => {
      if (row.key !== key) return row;
      const input = skuCodeInput(code);
      const lookup = row.lookup.kind !== "none" && input.kind === "ready" && row.lookup.forCode === input.code ? row.lookup : NO_LOOKUP;
      return { ...row, code, lookup };
    }),
  };
}

export function setLineQuantity(form: LinesForm, key: number, quantity: string): LinesForm {
  return { ...form, rows: form.rows.map((row) => (row.key === key ? { ...row, quantity } : row)) };
}

/** 换动作：原因在新动作里没有就清空。 */
export function setAction(form: LinesForm, action: AdjustmentAction): LinesForm {
  return { ...form, action, reason: keepReason(action, form.reason) };
}

/** SkuPicker 查到的 SKU；商品状态与合并到的编码之后另读。 */
export function lineSkuFromPicked(sku: PickedSku): LineSku {
  return {
    skuId: sku.sku_id,
    skuCode: sku.sku_code,
    name: sku.name,
    inactive: sku.status !== "active",
    productInactive: false,
    mergedIntoId: sku.merged_into_sku_id,
    mergedIntoCode: null,
  };
}

/** 按 ids 读到之后补上商品停用与合并到的编码；读不到的不动。 */
export function enrichLineSku(sku: LineSku, read: ReadonlyMap<string, Sku>): LineSku {
  const self = read.get(sku.skuId);
  const mergedIntoId = self === undefined ? sku.mergedIntoId : self.mergedIntoSkuId;
  const target = mergedIntoId === null ? undefined : read.get(mergedIntoId);
  return {
    ...sku,
    inactive: self === undefined ? sku.inactive : self.status !== "active",
    productInactive: self === undefined ? sku.productInactive : self.productStatus === "inactive",
    mergedIntoId,
    mergedIntoCode: target?.skuCode ?? sku.mergedIntoCode,
  };
}

/** 要按 ids 读的：这个 SKU，已合并的另加合并到的那个。 */
export function enrichIds(sku: LineSku): string[] {
  return sku.mergedIntoId === null ? [sku.skuId] : [sku.skuId, sku.mergedIntoId];
}

/** 一行查到的结果：编码是 `forCode` 的行才收（输入框还是这个编码）。 */
export function setLineLookup(form: LinesForm, key: number, lookup: CodeLookup): LinesForm {
  return {
    ...form,
    rows: form.rows.map((row) => {
      if (row.key !== key || lookup.kind === "none") return row;
      const input = skuCodeInput(row.code);
      return input.kind === "ready" && input.code === lookup.forCode ? { ...row, lookup } : row;
    }),
  };
}

/** SkuPicker 查到了：它只在输入框里还是查的那个编码时才给，所以记在输入框现在的编码上。 */
export function pickLine(form: LinesForm, key: number, sku: LineSku): LinesForm {
  return {
    ...form,
    rows: form.rows.map((row): StockLine => {
      if (row.key !== key) return row;
      const input = skuCodeInput(row.code);
      return input.kind === "ready" ? { ...row, lookup: { kind: "found", forCode: input.code, sku } } : row;
    }),
  };
}

export interface LineLookup {
  readonly key: number;
  readonly lookup: CodeLookup;
}

/** 提交前查编码的结果，逐行收（`setLineLookup`）。 */
export function applyLookups(form: LinesForm, results: readonly LineLookup[]): LinesForm {
  return results.reduce((next, { key, lookup }) => setLineLookup(next, key, lookup), form);
}

/** 读到商品状态与合并到的编码后，补到用这个 SKU 的每一行。 */
export function enrichLines(form: LinesForm, read: ReadonlyMap<string, Sku>): LinesForm {
  return {
    ...form,
    rows: form.rows.map(
      (row): StockLine =>
        row.lookup.kind === "found" ? { ...row, lookup: { ...row.lookup, sku: enrichLineSku(row.lookup.sku, read) } } : row,
    ),
  };
}

/** 这一行现在的 SKU：查到的编码与输入框里的相同才算。 */
export function lineSku(row: StockLine): LineSku | null {
  const input = skuCodeInput(row.code);
  if (input.kind !== "ready" || row.lookup.kind !== "found" || row.lookup.forCode !== input.code) return null;
  return row.lookup.sku;
}

/** 提交时还要查的行：编码合格而还没有对得上的结果（查失败的再查一次）。 */
export function linesToLookUp(form: LinesForm): { readonly key: number; readonly code: string }[] {
  const pending: { key: number; code: string }[] = [];
  for (const row of form.rows) {
    const input = skuCodeInput(row.code);
    if (input.kind !== "ready") continue;
    const current = row.lookup.kind !== "none" && row.lookup.forCode === input.code ? row.lookup : null;
    if (current === null || current.kind === "failed") pending.push({ key: row.key, code: input.code });
  }
  return pending;
}

/** `GET skus?sku_code=` 的回答换成一行的结果。 */
export function lookupFromAnswer(code: string, answer: Answer): CodeLookup {
  const result = readSkuLookup(answer);
  switch (result.kind) {
    case "found":
      return { kind: "found", forCode: code, sku: lineSkuFromPicked(result.sku) };
    case "notFound":
      return { kind: "notFound", forCode: code };
    case "session":
      if (sessionRejection(answer) === "relogin") requestRelogin();
      return { kind: "failed", forCode: code };
    case "invalid":
    case "failed":
      return { kind: "failed", forCode: code };
  }
}

/** 1 到 1000000 的整数（可带首尾空白）；别的都是 null。 */
export function parseLineQuantity(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d{1,7}$/.test(text)) return null;
  const value = Number(text);
  return value >= 1 && value <= LINE_QUANTITY_MAX ? value : null;
}

/** 下面那一行：几个 SKU（填了编码的行）、共几件（填对了的件数）。 */
export function linesSummary(form: LinesForm): { readonly skus: number; readonly units: number } {
  let skus = 0;
  let units = 0;
  for (const row of form.rows) {
    if (row.code.trim() !== "") skus += 1;
    units += parseLineQuantity(row.quantity) ?? 0;
  }
  return { skus, units };
}

export function countText(skus: number, units: number): Text {
  return { zh: `${String(skus)} 个 SKU，共 ${String(units)} 件`, en: `${skusEn(skus)}, ${unitsEn(units)}` };
}

// --- 浏览器里的检查：一次全标出来，有一处不对就不发请求 ---

export type CodeProblem =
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

export interface LineCheck {
  readonly code: CodeProblem | null;
  /** 件数不是 1 到 1000000 的整数。 */
  readonly quantity: boolean;
}

export type NoteProblem = "otherNeedsNote" | "tooLong" | "control";

export interface FormCheck {
  /** 下标同 `form.rows`。 */
  readonly lines: readonly LineCheck[];
  /** 不可售与报损没选动作。 */
  readonly action: boolean;
  /** 不可售与报损没选原因。 */
  readonly reason: boolean;
  readonly note: NoteProblem | null;
  /** 时间填得不对。 */
  readonly occurredAt: boolean;
  readonly ok: boolean;
}

function codeProblem(row: StockLine): { problem: CodeProblem | null; dupKey: string | null } {
  const input = skuCodeInput(row.code);
  if (input.kind === "empty") return { problem: { kind: "codeEmpty" }, dupKey: null };
  if (input.kind === "invalid") return { problem: { kind: "codeFormat" }, dupKey: null };
  const sku = lineSku(row);
  if (sku === null) {
    const notFound = row.lookup.kind === "notFound" && row.lookup.forCode === input.code;
    return { problem: { kind: notFound ? "notFound" : "notRead" }, dupKey: `code:${codeKey(input.code)}` };
  }
  const dupKey = `id:${sku.skuId}`;
  if (sku.mergedIntoId !== null) {
    return { problem: { kind: "merged", target: sku.mergedIntoCode ?? sku.mergedIntoId }, dupKey };
  }
  return { problem: null, dupKey };
}

function noteProblem(form: LinesForm): NoteProblem | null {
  const note = checkReason(form.note);
  if (!note.ok) return note.error === REASON_TOO_LONG ? "tooLong" : "control";
  if (form.reason === OTHER_REASON && note.value === null) return "otherNeedsNote";
  return null;
}

/** 停用的 SKU 与所属商品停用的不挡（`lineWarning` 只提醒）。 */
export function checkForm(kind: DocKind, form: LinesForm): FormCheck {
  const seen = new Map<string, number>();
  const lines = form.rows.map((row, i): LineCheck => {
    const { problem, dupKey } = codeProblem(row);
    let code = problem;
    if (dupKey !== null) {
      const first = seen.get(dupKey);
      if (first === undefined) seen.set(dupKey, i);
      else if (code === null) code = { kind: "duplicate", firstRow: first + 1 };
    }
    return { code, quantity: parseLineQuantity(row.quantity) === null };
  });
  const action = kind === "adjustment" && form.action === null;
  const reason = kind === "adjustment" && form.reason === "";
  const note = noteProblem(form);
  const occurredAt = form.occurredAt.trim() !== "" && localInputToRfc3339(form.occurredAt.trim()) === null;
  const linesOk = lines.every((line) => line.code === null && !line.quantity);
  const countOk = form.rows.length >= 1 && form.rows.length <= MAX_LINES;
  return { lines, action, reason, note, occurredAt, ok: linesOk && countOk && !action && !reason && note === null && !occurredAt };
}

export function codeProblemText(problem: CodeProblem): Text {
  switch (problem.kind) {
    case "codeEmpty":
      return CODE_REQUIRED;
    case "codeFormat":
      return CODE_FORMAT;
    case "notFound":
      return { zh: "没有 SKU 现在用这个编码", en: "No SKU uses this code now" };
    case "notRead":
      return {
        zh: "这个编码没有读到：稍后再提交",
        en: "This code was not looked up. Submit again shortly",
      };
    case "merged":
      return {
        zh: `已合并到 ${problem.target}，请改填那个编码`,
        en: `Merged into ${problem.target}. Enter that code instead`,
      };
    case "duplicate":
      return {
        zh: `和第 ${String(problem.firstRow)} 行是同一个 SKU，把件数加到一行里`,
        en: `Same SKU as row ${String(problem.firstRow)}. Put the total in one row`,
      };
  }
}

export const QUANTITY_PROBLEM: Text = {
  zh: "填 1 到 1000000 的整数",
  en: "Enter a whole number from 1 to 1000000",
};
export const ACTION_PROBLEM: Text = { zh: "请选要做什么", en: "Choose an action." };
export const REASON_PROBLEM: Text = { zh: "请选原因", en: "Choose a reason." };
export const TIME_PROBLEM: Text = { zh: "时间没填对", en: "Enter a valid date and time." };

const NOTE_PROBLEM_TEXT: Readonly<Record<NoteProblem, Text>> = {
  otherNeedsNote: { zh: "原因选了“其他”，请写明是什么", en: "You chose “Other”. Say what it is" },
  tooLong: { zh: "备注最多 500 个字", en: "A note can be up to 500 characters." },
  control: {
    zh: "备注里不能有制表符、换行这类控制字符",
    en: "A note cannot contain control characters such as tabs or line breaks.",
  },
};

export function noteProblemText(problem: NoteProblem): Text {
  return NOTE_PROBLEM_TEXT[problem];
}

/** 停用的只提醒，照样可以记。 */
export function lineWarning(sku: LineSku): Text | null {
  if (sku.mergedIntoId !== null) return null;
  if (sku.inactive) return { zh: "已停用，照样可以记", en: "Inactive, but you can still record it" };
  if (sku.productInactive) {
    return { zh: "所属商品已停用，照样可以记", en: "The product is inactive, but you can still record it" };
  }
  return null;
}

// ======================================================================================
// 正文
// ======================================================================================

export interface LineBody {
  readonly line_ref: string;
  readonly sku_id: string;
  readonly quantity: number;
}

/** `POST /api/v1/admin/receipts`（契约 §6.4）。 */
export interface ReceiptBody {
  readonly pool_id: string;
  readonly receipt_ref: string;
  readonly lines: readonly LineBody[];
  readonly reason_code?: string;
  readonly note?: string;
  readonly occurred_at?: string;
}

/** `POST /api/v1/admin/unavailable-adjustments`（契约 §6.5）。 */
export interface AdjustmentBody {
  readonly pool_id: string;
  readonly adjustment_ref: string;
  readonly action: AdjustmentAction;
  readonly reason_code: string;
  readonly lines: readonly LineBody[];
  readonly note?: string;
  readonly occurred_at?: string;
}

export type StockBody = ReceiptBody | AdjustmentBody;

export type BodyResult = { readonly kind: "invalid"; readonly check: FormCheck } | { readonly kind: "ready"; readonly body: StockBody };

/** 结果未知时可以放弃；放弃只换键、不换单据引用（第 4.3 节）。 */
export function submissionConfig(kind: DocKind): SubmissionConfig {
  return { refKind: kind === "receipt" ? "receipt" : "adjustment", sameKeyOnly: false };
}

/**
 * 检查都过了才拼：每行 `line_ref` 是行号、`sku_id`、整数的 `quantity`；原因、备注、时间没填的不带这个键（不发 null）。
 * 时间按 UTC+8 理解，带 `+08:00`。`ref` 取提交键状态里的单据引用。
 */
export function buildBody(kind: DocKind, poolId: string, ref: string, form: LinesForm): BodyResult {
  const check = checkForm(kind, form);
  if (!check.ok) return { kind: "invalid", check };
  const lines = form.rows.map((row, i): LineBody => ({
    line_ref: lineRef(i),
    sku_id: lineSku(row)?.skuId ?? "",
    quantity: parseLineQuantity(row.quantity) ?? 0,
  }));
  const note = checkReason(form.note);
  const occurredAt = form.occurredAt.trim() === "" ? null : localInputToRfc3339(form.occurredAt.trim());
  const optional = {
    ...(note.ok && note.value !== null ? { note: note.value } : {}),
    ...(occurredAt === null ? {} : { occurred_at: occurredAt }),
  };
  if (kind === "receipt") {
    return {
      kind: "ready",
      body: {
        pool_id: poolId,
        receipt_ref: ref,
        lines,
        ...(form.reason === "" ? {} : { reason_code: form.reason }),
        ...optional,
      },
    };
  }
  const action = form.action ?? "mark_unavailable";
  return {
    kind: "ready",
    body: { pool_id: poolId, adjustment_ref: ref, action, reason_code: form.reason, lines, ...optional },
  };
}

function withCsrf(options: CallOptions) {
  const token = currentSession()?.csrfToken;
  return { ...options, method: "POST" as const, ...(token === undefined ? {} : { csrfToken: token }) };
}

export async function postStockBody(body: StockBody, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  const path = "receipt_ref" in body ? RECEIPTS_PATH : ADJUSTMENTS_PATH;
  return request(path, { ...withCsrf(options), body, idempotencyKey });
}

// ======================================================================================
// 打开时：池要是 live 才显示表单
// ======================================================================================

export type PoolGate =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly poolId: string }
  /** 池还在初始化（打开时看出来，或提交得到 POOL_NOT_LIVE）：不显示表单。 */
  | { readonly kind: "notLive" }
  | { readonly kind: "noPool" }
  | ReadFailure;

export function stockOpsGate(result: PoolResult): PoolGate {
  switch (result.kind) {
    case "ok":
      return isLive(result.pool) ? { kind: "ready", poolId: result.pool.poolId } : { kind: "notLive" };
    case "noPool":
    case "failed":
      return result;
  }
}

export function notLiveNotice(kind: DocKind): { readonly title: Text; readonly detail: Text } {
  return {
    title:
      kind === "receipt"
        ? { zh: "库存池还没上线，不能收货", en: "The stock pool is not live yet, so you cannot record receipts" }
        : {
            zh: "库存池还没上线，不能标不可售或报损",
            en: "The stock pool is not live yet, so you cannot mark stock unavailable or write it off",
          },
    detail: { zh: "现有的货先导入期初。", en: "Import what you already have as opening stock first." },
  };
}

// ======================================================================================
// 现在的数（GET balances）：只供参考，读不到不挡提交
// ======================================================================================

export interface Balance {
  readonly stockBalance: number;
  readonly reserved: number;
  readonly unavailable: number;
  readonly paidPendingDispatch: number;
  readonly available: number;
}

export type BalanceView =
  | { readonly kind: "loading"; readonly seq: number }
  | { readonly kind: "ok"; readonly balance: Balance }
  | { readonly kind: "failed" };

export function balancesPath(poolId: string, skuIds: readonly string[]): string {
  return `${BALANCES_PATH}?${new URLSearchParams({ pool_id: poolId, sku_ids: skuIds.join(",") }).toString()}`;
}

function readBalance(value: unknown): (Balance & { readonly skuId: string }) | null {
  if (!isRecord(value) || !isText(value.sku_id)) return null;
  const { stock_balance, reserved, unavailable, paid_pending_dispatch, available } = value;
  if (!isInt(stock_balance) || !isInt(reserved) || !isInt(unavailable) || !isInt(paid_pending_dispatch) || !isInt(available)) {
    return null;
  }
  return {
    skuId: value.sku_id,
    stockBalance: stock_balance,
    reserved,
    unavailable,
    paidPendingDispatch: paid_pending_dispatch,
    available,
  };
}

/** `data.balances`；形状不对为 null。没有余额行的 SKU 服务端给 0。 */
export function readBalances(data: unknown): Map<string, Balance> | null {
  if (!isRecord(data) || !Array.isArray(data.balances)) return null;
  const balances = new Map<string, Balance>();
  for (const raw of data.balances) {
    const item = readBalance(raw);
    if (item === null) return null;
    const { skuId, ...balance } = item;
    balances.set(skuId, balance);
  }
  return balances;
}

export type BalancesResult = { readonly kind: "ok"; readonly balances: ReadonlyMap<string, Balance> } | { readonly kind: "failed" };

export async function fetchBalances(poolId: string, skuIds: readonly string[], options: CallOptions = {}): Promise<BalancesResult> {
  const answer = await request(balancesPath(poolId, skuIds), options);
  if (sessionRejection(answer) === "relogin") requestRelogin();
  const balances = answer.kind === "success" ? readBalances(answer.data) : null;
  return balances === null ? { kind: "failed" } : { kind: "ok", balances };
}

/** 收货与标不可售写可用，恢复可售与报损写不可售；没选动作时写可用。 */
export function showsUnavailable(action: StockAction | null): boolean {
  return action === "restore_available" || action === "write_off";
}

export function currentLabel(action: StockAction | null): Text {
  return showsUnavailable(action) ? { zh: "现在不可售", en: "Unavailable now" } : { zh: "现在可用", en: "Available now" };
}

/** 一行上现在的数；读取中与读不到为 null（页面写长横线）。 */
export function currentFigure(view: BalanceView | undefined, action: StockAction | null): number | null {
  if (view?.kind !== "ok") return null;
  return showsUnavailable(action) ? view.balance.unavailable : view.balance.available;
}

export const BALANCE_NOT_LOADED: Text = {
  zh: "现在的数没有读到，不影响提交。",
  en: "The current number was not loaded. You can still submit.",
};

// ======================================================================================
// 回答
// ======================================================================================

export interface DocLine {
  readonly lineRef: string;
  readonly skuId: string;
  readonly quantity: number;
  readonly entryId: string;
  readonly stockBalance: number;
  readonly reserved: number;
  readonly unavailable: number;
  readonly paidPendingDispatch: number;
  readonly available: number;
}

/** 收货单或不可售调整单的表示（契约 §6.4、§6.5）。 */
export interface StockDocument {
  readonly documentId: string;
  /** `receipt_ref` 或 `adjustment_ref`。 */
  readonly ref: string;
  readonly reasonCode: string | null;
  readonly note: string | null;
  readonly occurredAt: string;
  readonly createdAt: string;
  readonly lines: readonly DocLine[];
}

function readDocLine(value: unknown): DocLine | null {
  if (!isRecord(value)) return null;
  const { line_ref, sku_id, quantity, entry_id } = value;
  const { stock_balance, reserved, unavailable, paid_pending_dispatch, available } = value;
  if (!isText(line_ref) || !isText(sku_id) || !isInt(quantity) || !isText(entry_id)) return null;
  if (!isInt(stock_balance) || !isInt(reserved) || !isInt(unavailable) || !isInt(paid_pending_dispatch) || !isInt(available)) {
    return null;
  }
  return {
    lineRef: line_ref,
    skuId: sku_id,
    quantity,
    entryId: entry_id,
    stockBalance: stock_balance,
    reserved,
    unavailable,
    paidPendingDispatch: paid_pending_dispatch,
    available,
  };
}

/** 形状不对为 null。 */
export function readDocument(data: unknown, kind: DocKind): StockDocument | null {
  if (!isRecord(data) || !Array.isArray(data.lines)) return null;
  const ref = kind === "receipt" ? data.receipt_ref : data.adjustment_ref;
  const { document_id, reason_code, note, occurred_at, created_at } = data;
  if (!isText(document_id) || !isText(ref) || !isTextOrNull(reason_code) || !isStringOrNull(note)) return null;
  if (!isText(occurred_at) || !isText(created_at)) return null;
  const lines: DocLine[] = [];
  for (const raw of data.lines) {
    const line = readDocLine(raw);
    if (line === null) return null;
    lines.push(line);
  }
  return { documentId: document_id, ref, reasonCode: reason_code, note, occurredAt: occurred_at, createdAt: created_at, lines };
}

/** 标在行上的服务端错误；改了那一行就清掉。 */
export type LineMark =
  | { readonly kind: "exceeds"; readonly limit: number }
  /** 填表后才合并的：`targetCode` 按 ids 读到之前为 null，写 ID。 */
  | { readonly kind: "justMerged"; readonly targetId: string; readonly targetCode: string | null }
  | { readonly kind: "notFound" };

export type LineMarks = Readonly<Record<number, LineMark>>;

export function lineMarkText(mark: LineMark): Text {
  switch (mark.kind) {
    case "exceeds":
      return { zh: `最多 ${String(mark.limit)} 件`, en: `At most ${String(mark.limit)}` };
    case "justMerged": {
      const target = mark.targetCode ?? mark.targetId;
      return { zh: `刚被合并到 ${target}，请改填那个编码`, en: `Just merged into ${target}. Enter that code instead` };
    }
    case "notFound":
      return { zh: "没有这个 SKU，请核对编码", en: "This SKU does not exist. Check the code" };
  }
}

/** 一条看流水的链接（链接本身由 CORE-TASK-176 加）。 */
export interface LedgerSku {
  readonly skuId: string;
  readonly skuCode: string;
}

export const LEDGER_SKUS_MAX = 5;

/** 结果未知与 BUSINESS_REF_CONFLICT 时要列的 SKU：按行的先后、不重复，最多 5 个。 */
export function ledgerSkus(form: LinesForm): LedgerSku[] {
  const skus: LedgerSku[] = [];
  for (const row of form.rows) {
    const sku = lineSku(row);
    if (sku === null || skus.some((item) => item.skuId === sku.skuId)) continue;
    skus.push({ skuId: sku.skuId, skuCode: sku.skuCode });
    if (skus.length === LEDGER_SKUS_MAX) break;
  }
  return skus;
}

export type Outcome =
  | { readonly kind: "none" }
  | { readonly kind: "done"; readonly action: StockAction; readonly doc: StockDocument; readonly replayed: boolean }
  /** 已入账而回答读不出。 */
  | { readonly kind: "doneUnread"; readonly requestId: string | null }
  /** INSUFFICIENT_STOCK 与 QUANTITY_EXCEEDS_UNAVAILABLE：`rows` 是标上了的行数。 */
  | { readonly kind: "exceeds"; readonly action: AdjustmentAction; readonly rows: number; readonly requestId: string | null }
  | { readonly kind: "merged"; readonly requestId: string | null }
  | { readonly kind: "skuNotFound"; readonly requestId: string | null }
  | { readonly kind: "refConflict"; readonly requestId: string | null }
  | { readonly kind: "poolNotLive" }
  /** 其余确定没有生效的：写没有记账，填的内容还在。 */
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text; readonly requestId: string | null };

export const NO_OUTCOME: Outcome = { kind: "none" };

export interface AnswerStep {
  readonly outcome: Outcome;
  /** 要标到行上的；null 是不动现有的。 */
  readonly marks: LineMarks | null;
  /** 要重读现在的数的 SKU。 */
  readonly reread: readonly string[];
  /** 要按 ids 读编码的合并到的 SKU。 */
  readonly mergedTargets: readonly string[];
}

function step(outcome: Outcome, extra: Partial<Omit<AnswerStep, "outcome">> = {}): AnswerStep {
  return { outcome, marks: extra.marks ?? null, reread: extra.reread ?? [], mergedTargets: extra.mergedTargets ?? [] };
}

/** 行号（`line_ref`）换成行的 key；对不上的为 undefined。 */
function keyOfLineRef(form: LinesForm, ref: unknown): number | undefined {
  if (typeof ref !== "string" || !/^[1-9]\d*$/.test(ref)) return undefined;
  return form.rows[Number(ref) - 1]?.key;
}

function keysOfSku(form: LinesForm, skuId: string): number[] {
  return form.rows.filter((row) => lineSku(row)?.skuId === skuId).map((row) => row.key);
}

function exceedsStep(form: LinesForm, error: ApiError, action: AdjustmentAction, requestId: string | null): AnswerStep {
  const marks: Record<number, LineMark> = {};
  const reread: string[] = [];
  const lines: unknown = isRecord(error.details) ? error.details.lines : null;
  if (Array.isArray(lines)) {
    for (const item of lines) {
      if (!isRecord(item) || !isInt(item.limit)) continue;
      const key = keyOfLineRef(form, item.line_ref);
      if (key !== undefined) marks[key] = { kind: "exceeds", limit: item.limit };
      if (isText(item.sku_id) && !reread.includes(item.sku_id)) reread.push(item.sku_id);
    }
  }
  return step({ kind: "exceeds", action, rows: Object.keys(marks).length, requestId }, { marks, reread });
}

function mergedStep(form: LinesForm, error: ApiError, requestId: string | null): AnswerStep {
  const marks: Record<number, LineMark> = {};
  const details: Record<string, unknown> = isRecord(error.details) ? error.details : {};
  const { sku_id, merged_into_sku_id } = details;
  if (isText(sku_id) && isText(merged_into_sku_id)) {
    for (const key of keysOfSku(form, sku_id)) marks[key] = { kind: "justMerged", targetId: merged_into_sku_id, targetCode: null };
    return step({ kind: "merged", requestId }, { marks, mergedTargets: [merged_into_sku_id] });
  }
  return step({ kind: "merged", requestId }, { marks });
}

function notFoundStep(form: LinesForm, error: ApiError, requestId: string | null): AnswerStep {
  const marks: Record<number, LineMark> = {};
  const ids: unknown = isRecord(error.details) ? error.details.sku_ids : null;
  if (Array.isArray(ids)) {
    for (const id of ids) {
      if (!isText(id)) continue;
      for (const key of keysOfSku(form, id)) marks[key] = { kind: "notFound" };
    }
  }
  return step({ kind: "skuNotFound", requestId }, { marks });
}

const RATE_LIMITED: Text = { zh: "请求太频繁", en: "Too many requests" };

/** 确定没有生效：原因加“没有记账”。 */
export function notRecordedText(base: Text): Text {
  return { zh: `${base.zh.replace(/[。：:]+$/, "")}，没有记账`, en: `${stripEnd(base.en)}. Nothing was recorded.` };
}

export const ENTRIES_KEPT: Text = {
  zh: "填的内容还在，可以再提交。",
  en: "Your entries are still here. You can submit again.",
};

/** 422 照第 5.2 节附上 `message` 与 `details` 原文（不翻译）。 */
function rawDetail(error: ApiError): Text {
  const raw = error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`;
  return { zh: raw, en: raw };
}

/**
 * 得到一次回答之后显示什么、标哪几行、重读什么。进行中与结果未知看提交键的阶段，这里不写。
 * 带重放标记的、或回答是 200 而不是 201 的（放弃后用原内容换键再交），另写之前已成功。
 */
export function answerStep(kind: DocKind, form: LinesForm, sentAction: StockAction, answer: Answer): AnswerStep {
  switch (answer.kind) {
    case "success": {
      const doc = readDocument(answer.data, kind);
      if (doc === null) return step({ kind: "doneUnread", requestId: answer.requestId }, { marks: {} });
      const replayed = answer.replayed || answer.status === 200;
      return step({ kind: "done", action: sentAction, doc, replayed }, { marks: {} });
    }
    case "business": {
      const { error, requestId } = answer;
      switch (error.code) {
        case "INSUFFICIENT_STOCK":
        case "QUANTITY_EXCEEDS_UNAVAILABLE":
          return exceedsStep(form, error, sentAction === "receipt" ? "mark_unavailable" : sentAction, requestId);
        case "SKU_MERGED":
          return mergedStep(form, error, requestId);
        case "SKU_NOT_FOUND":
          return notFoundStep(form, error, requestId);
        case "BUSINESS_REF_CONFLICT":
          return step({ kind: "refConflict", requestId });
        case "POOL_NOT_LIVE":
          return step({ kind: "poolNotLive" });
        case "INVALID_REQUEST":
          return step({ kind: "rejected", title: notRecordedText(errorText(error.code)), detail: rawDetail(error), requestId });
        default:
          return step({ kind: "rejected", title: notRecordedText(errorText(error.code)), detail: ENTRIES_KEPT, requestId });
      }
    }
    case "notApplied": {
      const base = answer.code === "RATE_LIMITED" ? RATE_LIMITED : SERVICE_UNAVAILABLE;
      return step({ kind: "rejected", title: notRecordedText(base), detail: ENTRIES_KEPT, requestId: answer.requestId });
    }
    case "session": {
      const title = errorText(answer.status === 401 ? "not_authenticated" : answer.detail);
      return step({ kind: "rejected", title, detail: ENTRIES_KEPT, requestId: answer.requestId });
    }
    case "inProgress":
    case "unknown":
      return step(NO_OUTCOME);
  }
}

const ACTION_DONE_VERB: Readonly<Record<AdjustmentAction, Text>> = {
  mark_unavailable: { zh: "标不可售", en: "Not marked unavailable" },
  restore_available: { zh: "恢复可售", en: "Not restored to available" },
  write_off: { zh: "报损", en: "Not written off" },
};

/** 件数超过时的标题：按动作写没有标不可售、没有恢复可售或没有报损，有几行超过。 */
export function exceedsNotice(action: AdjustmentAction, rows: number): { readonly title: Text; readonly detail: Text } {
  const verb = ACTION_DONE_VERB[action];
  const limitZh = action === "mark_unavailable" ? "可用" : "不可售";
  const limitEn = action === "mark_unavailable" ? "available" : "unavailable";
  const be = rows === 1 ? "is" : "are";
  return {
    title: {
      zh: `没有${verb.zh}：有 ${String(rows)} 行超过${limitZh}`,
      en: `${verb.en}: ${rowsEn(rows)} ${be} more than ${limitEn}`,
    },
    detail:
      action === "write_off"
        ? {
            zh: "整笔都没有记。还在可用里的，先标不可售再报损。",
            en: "Nothing was recorded. If the units are still available, mark them unavailable first, then write them off.",
          }
        : { zh: "整笔都没有记。改小标出的件数再提交。", en: "Nothing was recorded. Lower the marked quantity and submit again." },
  };
}

export const MERGED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "没有记账：有 SKU 刚被合并", en: "Nothing was recorded: a SKU has just been merged" },
  detail: { zh: "改填标出的编码再提交。", en: "Enter the code shown on the marked row, then submit again." },
};

export const SKU_NOT_FOUND_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "没有记账：有 SKU 不存在", en: "Nothing was recorded: a SKU does not exist" },
  detail: { zh: "核对标出的编码再提交。", en: "Check the marked codes, then submit again." },
};

export const REF_CONFLICT_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "上一次提交其实已经生效，内容与这次不同", en: "The previous submission did go through, with different content" },
  detail: {
    zh: "这次没有记。先看流水，再决定要不要另记一笔。",
    en: "This one was not recorded. Check the ledger before you decide whether to record another.",
  },
};

export const DONE_UNREAD_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "已记账，但没能显示结果", en: "Recorded, but the result could not be shown" },
  detail: {
    zh: "点开 SKU 看它的流水核对，不要再交一次。",
    en: "Open the SKU and check its ledger. Do not submit it again.",
  },
};

/** 结果未知时按钮下面那句（看流水的链接由 CORE-TASK-176 加）。 */
export const UNKNOWN_HINT: Text = {
  zh: "放弃后填的内容还在，可以改。改之前先看这个 SKU 的流水，确认刚才那笔有没有记上。",
  en: "If you discard it, your entries stay and you can edit them. Before you do, check the ledger of this SKU to see whether it was recorded.",
};

export const REPLAYED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: {
    zh: "这次提交之前已成功，显示的是当时的结果",
    en: "This submission had already succeeded. Showing that result.",
  },
  detail: { zh: "没有再记一遍。", en: "Nothing was recorded a second time." },
};

/** 成功后上面的绿色提示：做了什么、几个 SKU 共几件，下面一句按动作提醒。 */
export function doneNotice(action: StockAction, doc: StockDocument): { readonly title: Text; readonly detail: Text } {
  const skus = doc.lines.length;
  const units = doc.lines.reduce((sum, line) => sum + line.quantity, 0);
  const count = countText(skus, units);
  switch (action) {
    case "receipt":
      return {
        title: { zh: `收货已入账：${count.zh}`, en: `Receipt recorded: ${count.en}` },
        detail: {
          zh: "新到的货还没有分给平台。要在平台上多卖，点开 SKU 加配额。",
          en: "The new stock is not allocated to any platform yet. To sell more on a platform, open the SKU and add quota.",
        },
      };
    case "mark_unavailable":
      return {
        title: { zh: `已标不可售：${count.zh}`, en: `Marked unavailable: ${count.en}` },
        detail: {
          zh: "可用变少了。点开 SKU 看未分配有没有小于 0。",
          en: "Available stock is lower now. Open each SKU to check that unallocated stock is not below 0.",
        },
      };
    case "restore_available":
      return {
        title: { zh: `已恢复可售：${count.zh}`, en: `Restored to available: ${count.en}` },
        detail: {
          zh: "多出来的可用还没有分给平台。要多卖，点开 SKU 加配额。",
          en: "The extra stock is not allocated to any platform yet. To sell more, open the SKU and add quota.",
        },
      };
    case "write_off":
      return {
        title: { zh: `已报损：${count.zh}`, en: `Written off: ${count.en}` },
        detail: {
          zh: `账面和不可售各减 ${String(units)} 件，可用不变。`,
          en: `Book balance and unavailable are both ${String(units)} lower. Available is unchanged.`,
        },
      };
  }
}

/** 收货写 +24，三种动作只写件数。 */
export function doneQuantityText(action: StockAction, quantity: number): string {
  return action === "receipt" ? `+${String(quantity)}` : String(quantity);
}

/** 写后的数里一行的 SKU：从表单里找编码与名称，找不到写 ID。 */
export function docLineSku(form: LinesForm, skuId: string): { readonly code: string; readonly name: string | null } {
  for (const row of form.rows) {
    const sku = lineSku(row);
    if (sku?.skuId === skuId) return { code: sku.skuCode, name: sku.name };
  }
  return { code: skuId, name: null };
}

// ======================================================================================
// 页面状态
// ======================================================================================

export interface LinesPageState {
  readonly form: LinesForm;
  /** 点过提交而检查没过：字段下面写错误，改对就消失。 */
  readonly showErrors: boolean;
  /** 按行的 key。 */
  readonly marks: LineMarks;
  /** 按 sku_id。 */
  readonly balances: Readonly<Record<string, BalanceView>>;
  readonly outcome: Outcome;
  /** 发出过的正文：同一提交重试时原样再发，不按表单重拼。 */
  readonly sentBody: StockBody | null;
  /**
   * 最近一次发出的单据引用。放弃之后提交键状态与刚打开的一样，看不出引用发出过；与现在的引用相同就算发出过。
   */
  readonly lastSentRef: string | null;
}

export function initialPage(): LinesPageState {
  return {
    form: emptyForm(),
    showErrors: false,
    marks: {},
    balances: {},
    outcome: NO_OUTCOME,
    sentBody: null,
    lastSentRef: null,
  };
}

export type LinesPageAction =
  | { readonly type: "form"; readonly form: LinesForm }
  /** 以下三种只改查到的结果，不算改了内容（提交键不动）。 */
  | { readonly type: "picked"; readonly key: number; readonly sku: LineSku }
  | { readonly type: "lookups"; readonly results: readonly LineLookup[] }
  | { readonly type: "enriched"; readonly read: ReadonlyMap<string, Sku> }
  | { readonly type: "invalid" }
  | { readonly type: "sent"; readonly body: StockBody; readonly ref: string }
  | { readonly type: "answered"; readonly step: AnswerStep }
  | { readonly type: "abandoned" }
  | { readonly type: "balanceRead"; readonly skuIds: readonly string[]; readonly seq: number }
  | { readonly type: "balanceArrived"; readonly skuIds: readonly string[]; readonly seq: number; readonly result: BalancesResult }
  | { readonly type: "mergedCodes"; readonly codes: ReadonlyMap<string, string> }
  /** 成功后“再收一批”“再记一笔”：换成空表单。 */
  | { readonly type: "restart" };

/** 改了哪一行（编码或件数），那一行标的服务端错误就清掉；移除的行一并去掉。 */
export function clearMarks(marks: LineMarks, before: LinesForm, after: LinesForm): LineMarks {
  const next: Record<number, LineMark> = {};
  for (const row of after.rows) {
    const mark = marks[row.key];
    if (mark === undefined) continue;
    const old = before.rows.find((candidate) => candidate.key === row.key);
    if (old !== undefined && old.code === row.code && old.quantity === row.quantity) next[row.key] = mark;
  }
  return next;
}

function balancesArrived(
  balances: Readonly<Record<string, BalanceView>>,
  skuIds: readonly string[],
  seq: number,
  result: BalancesResult,
): Readonly<Record<string, BalanceView>> {
  const next = { ...balances };
  for (const id of skuIds) {
    const view = next[id];
    // 迟到的回答（这个 SKU 之后又读过）丢掉。
    if (view?.kind !== "loading" || view.seq !== seq) continue;
    const balance = result.kind === "ok" ? result.balances.get(id) : undefined;
    next[id] = balance === undefined ? { kind: "failed" } : { kind: "ok", balance };
  }
  return next;
}

export function linesPageReducer(state: LinesPageState, action: LinesPageAction): LinesPageState {
  switch (action.type) {
    case "form":
      return { ...state, form: action.form, marks: clearMarks(state.marks, state.form, action.form) };
    case "picked":
      return { ...state, form: pickLine(state.form, action.key, action.sku) };
    case "lookups":
      return { ...state, form: applyLookups(state.form, action.results) };
    case "enriched":
      return { ...state, form: enrichLines(state.form, action.read) };
    case "invalid":
      return { ...state, showErrors: true };
    case "sent":
      return { ...state, showErrors: false, outcome: NO_OUTCOME, sentBody: action.body, lastSentRef: action.ref };
    case "answered": {
      const { outcome, marks } = action.step;
      return { ...state, outcome, marks: marks ?? state.marks };
    }
    case "abandoned":
      return { ...state, outcome: NO_OUTCOME, sentBody: null };
    case "balanceRead": {
      const next = { ...state.balances };
      for (const id of action.skuIds) next[id] = { kind: "loading", seq: action.seq };
      return { ...state, balances: next };
    }
    case "balanceArrived":
      return { ...state, balances: balancesArrived(state.balances, action.skuIds, action.seq, action.result) };
    case "mergedCodes": {
      const marks: Record<number, LineMark> = {};
      for (const [key, mark] of Object.entries(state.marks)) {
        marks[Number(key)] =
          mark.kind === "justMerged" ? { ...mark, targetCode: action.codes.get(mark.targetId) ?? mark.targetCode } : mark;
      }
      return { ...state, marks };
    }
    case "restart":
      return { ...initialPage(), balances: state.balances };
  }
}

/** 现在的数里有读不到的行：表格下面写一句。 */
export function anyBalanceFailed(state: LinesPageState): boolean {
  return state.form.rows.some((row) => {
    const sku = lineSku(row);
    return sku !== null && state.balances[sku.skuId]?.kind === "failed";
  });
}

/** 这次提交做的是什么。 */
export function sentAction(kind: DocKind, body: StockBody): StockAction {
  return kind === "receipt" || !("action" in body) ? "receipt" : body.action;
}

// ======================================================================================
// 离开这一页时留下整张表单（第 4.3 节的保留业务引用）
// ======================================================================================

export interface Draft {
  readonly page: LinesPageState;
  readonly submission: SubmissionState;
}

/**
 * 要不要留：这个单据引用发出过、还没得到成功或确定的业务结果（含请求在路上、结果未知、放弃后还没再交、
 * 又得到确定没有生效与会话类拒绝），或显示着 BUSINESS_REF_CONFLICT。成功与确定的业务结果之后引用换新，就不留。
 */
export function keepsDraft(draft: Draft): boolean {
  if (draft.page.outcome.kind === "refConflict") return true;
  const { lastSentRef } = draft.page;
  return lastSentRef !== null && lastSentRef === draft.submission.ref;
}

/** 离开时请求还在路上（提交中、等着重发）的，按结果未知留下：回来只能用同一提交重试或放弃。 */
export function draftForLeave(draft: Draft): Draft {
  const { submission } = draft;
  if (submission.phase !== "submitting" && submission.phase !== "waiting") return draft;
  return { ...draft, submission: { ...submission, phase: "unknown", retryAfterSeconds: null } };
}

// 两页各一份；只在内存里。
const drafts = new Map<DocKind, Draft>();
let epoch = 0;

/** 页面打开时记下；退出登录之后递增，之前打开的页面卸载时不再存回去。 */
export function draftEpoch(): number {
  return epoch;
}

export function readDraft(kind: DocKind): Draft | null {
  return drafts.get(kind) ?? null;
}

/** 页面卸载时：该留的留下，不该留的清掉；已退出登录（或打开之后退出过）的什么都不存。 */
export function leavePage(kind: DocKind, draft: Draft, openedEpoch: number): void {
  if (openedEpoch !== epoch || currentSession() === null) return;
  if (keepsDraft(draft)) drafts.set(kind, draftForLeave(draft));
  else drafts.delete(kind);
}

/** 退出成功（204 或 401）时清掉两页留下的表单。 */
export function clearStockOpsDrafts(): void {
  drafts.clear();
  epoch += 1;
}
