// 经过里的改正事件（docs/ADMIN_FRONTEND.md 第 2.5 节“详情页上的标记”，契约 §5.10；CORE-TASK-164）：
// 事件按 `corrects_event_row_id` 连起来。序号是事件在接口给的列表里的位置，从 1 起。改正事件写改正的是第 n 条；
// 被改正的事件按改正它的那一条的 result 写已改正（attention 写改正过、第 n 条也没生效，用错误色，不能读成已经解决）。
// 指向的事件不在列表里时只写它的 ID。第 n 条是页内链接：桌面的表格与手机的卡片各有一份 id（`eventAnchorId`）。
// 外观照 docs/design/admin-amend-models-ops/ 的 OrderAmend、OrderAmendPhone 与 AmendmentStates 的两格。
//
// 改正事件的规则（第 2.5 节，契约 §5.10；CORE-TASK-185，页面由 CORE-TASK-186 接）：能不能改正、从被改正事件的 payload
// 预填、发生时间原样带回、检查与正文（用 api/manualEvents.ts 的 documentErrors 与 documentPayload）、原来的与改成的比较、
// 提交键（sameKeyOnly）、回答与被拒的文字。提交的是 CORE-TASK-161 的 POST platform-orders/{platform_order_row_id}/corrections。
// 文字照视觉稿 Amendment、AmendmentReview、AmendmentStates。平台订单号与单据 ID 只在正文里，路径里只有行 ID。
//
// 页面接线要用的判断（CORE-TASK-186）：改正页的地址与查询串的读法、打开时显示什么、复核页上改正的是第几条、动没动过与离开前
// 要不要问、成功后带到订单详情的那一句（只在内存里）与它的序号、already_corrected 之后看第几条。

import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import { defaultIds, edit, isLocked, open, receive, submit, type IdSource, type SubmissionState } from "../lib/submission";
import { formatMyt, rfc3339ToLocalInput } from "../lib/time";
import { isAdminId, skuCodeOf, type SkusResult } from "./listings";
import {
  LINES_MAX,
  PLATFORM_TIME_RANGE,
  POSSIBLE_DUPLICATE,
  REGISTER_SUBMISSION,
  documentErrors,
  documentIdRequired,
  documentPayload,
  emptyDocLine,
  hasDocumentErrors,
  isDocumentAction,
  leaveAsk,
  platformTimeUtc,
  possibleDuplicates,
  type DocLine,
  type DocReview,
  type DocReviewLine,
  type DocumentAction,
  type DocumentDraft,
  type DocumentErrors,
  type DocumentField,
  type DocumentPrepared,
  type DuplicateEvent,
  type LeaveAsk,
} from "./manualEvents";
import {
  HELD_REPLAYED,
  actionLabel,
  NOT_LINKED,
  ORDER_NOT_FOUND,
  platformOrderPath,
  readOrderDetail,
  resultCodeView,
  resultLabel,
  stageLabel,
  type OrderDetail,
  type OrderEvent,
  type OrderLine,
} from "./platformOrders";
import { currentSession, type CallOptions } from "./session";

/** 页内链接的文字：第 n 条。 */
export function entryText(seq: number): Text {
  return { zh: `第 ${String(seq)} 条`, en: `entry ${String(seq)}` };
}

/** 桌面表格一列的列名。 */
export const ENTRY_COLUMN: Text = { zh: "第几条", en: "Entry" };

/** 手机卡片上动作前面的序号。 */
export function numberedAction(seq: number, action: Text): Text {
  return { zh: `${String(seq)}. ${action.zh}`, en: `${String(seq)}. ${action.en}` };
}

export type AnchorVariant = "table" | "card";

/** 第 `seq` 条在表格或卡片里的 id；两份不同，页面上不重复。 */
export function eventAnchorId(variant: AnchorVariant, seq: number): string {
  return `po-event-${variant}-${String(seq)}`;
}

export type CorrectionNote =
  /** `before`、链到第 `target` 条、`after`；`alert` 的用错误色。 */
  | { readonly kind: "link"; readonly before: Text; readonly target: number; readonly after: Text; readonly alert: boolean }
  /** 指向的事件不在列表里：只写它的 ID，没有链接。 */
  | { readonly kind: "id"; readonly label: Text; readonly eventRowId: string };

export interface EventCorrection {
  /** 从 1 起。 */
  readonly seq: number;
  /** 这一条是改正事件：改正的是哪一条。 */
  readonly corrects: CorrectionNote | null;
  /** 这一条被改正过：按改正它的那一条的结果写。 */
  readonly correctedBy: CorrectionNote | null;
}

const NOTHING: Text = { zh: "", en: "" };
const CORRECTS: Text = { zh: "改正的是", en: "Amends " };
const CORRECTS_ID: Text = { zh: "改正的那一条：", en: "Entry it amends: " };
const CORRECTED: Text = { zh: "已改正，见", en: "Amended by " };
const STILL_NOT_APPLIED: { readonly before: Text; readonly after: Text } = {
  before: { zh: "改正过，", en: "Amended, but " },
  after: { zh: "也没生效", en: " was not applied either" },
};

function lowerFirst(en: string): string {
  // 开头是缩写（SKU 之类）的不改。
  return /^[A-Z][a-z ]/.test(en) ? en.charAt(0).toLowerCase() + en.slice(1) : en;
}

/** 被改正的事件：按改正它的那一条（第 `seq` 条）的 result 写。 */
export function correctedNote(seq: number, result: string | null): CorrectionNote {
  if (result === "attention") {
    return { kind: "link", before: STILL_NOT_APPLIED.before, target: seq, after: STILL_NOT_APPLIED.after, alert: true };
  }
  const label = resultLabel(result).text;
  const after: Text =
    result === "applied" || result === "ignored"
      ? { zh: `（${label.zh}）`, en: ` (${lowerFirst(label.en)})` }
      : { zh: `，${label.zh}`, en: `, ${lowerFirst(label.en)}` };
  return { kind: "link", before: CORRECTED, target: seq, after, alert: false };
}

/** 改正事件：指向的事件在列表里的序号；不在列表里（`null`）只写它的 ID。 */
export function correctsNote(target: number | null, eventRowId: string): CorrectionNote {
  if (target === null) return { kind: "id", label: CORRECTS_ID, eventRowId };
  return { kind: "link", before: CORRECTS, target, after: NOTHING, alert: false };
}

/**
 * 每个事件的序号与两种标记，顺序同 `events`。同一条被改正了几次（正常不会有）时，按列表里最后那一条写。
 * 一串改正（第 4 条由第 6 条改正、第 6 条又由第 8 条改正）的中间那条两种都有。
 */
export function eventCorrections(events: readonly OrderEvent[]): EventCorrection[] {
  const seqOf = new Map<string, number>();
  // 被改正的事件 → 改正它的那一条。
  const correctors = new Map<string, { readonly seq: number; readonly result: string | null }>();
  for (const [index, event] of events.entries()) {
    seqOf.set(event.eventRowId, index + 1);
    if (event.correctsEventRowId !== null) {
      correctors.set(event.correctsEventRowId, { seq: index + 1, result: event.result });
    }
  }
  return events.map((event, index) => {
    const target = event.correctsEventRowId;
    const corrector = correctors.get(event.eventRowId);
    return {
      seq: index + 1,
      corrects: target === null ? null : correctsNote(seqOf.get(target) ?? null, target),
      correctedBy: corrector === undefined ? null : correctedNote(corrector.seq, corrector.result),
    };
  });
}

// ======================================================================================
// 改正事件的规则（CORE-TASK-185）
// ======================================================================================

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function raw(value: string): Text {
  return { zh: value, en: value };
}

function units(n: number): Text {
  return { zh: `${String(n)} 件`, en: n === 1 ? "1 unit" : `${String(n)} units` };
}

const DASH: Text = raw("-");

// --- 一、能不能改正 ---

/** 打开时不能改正的原因，照前提表的先后（app/domain/platform_events.py 的 correction_conflict）。 */
export type CorrectBlock =
  | { readonly kind: "notCommitted"; readonly stage: string }
  | { readonly kind: "attentionCleared" }
  /** 不在这张单的事件里，或 result 不是 attention，或动作不是取消、交运、退货验收。 */
  | { readonly kind: "notCorrectable" }
  /** 已有事件指向它：那一条的序号（从 1 起）与 ID。 */
  | { readonly kind: "alreadyCorrected"; readonly seq: number; readonly eventRowId: string };

/** 判能不能改正要用的那几项（订单详情）。 */
export interface CorrectFacts {
  readonly stage: string;
  readonly attention: string | null;
  readonly events: readonly OrderEvent[];
}

/**
 * 第 `eventRowId` 条能不能改正：按先后返回第一个不满足的原因，都满足为 null。指向它的事件有几条（正常不会有）时按列表里
 * 最后那一条写，同 eventCorrections。只决定显示，能不能做由服务端判。
 */
export function correctBlock(order: CorrectFacts, eventRowId: string): CorrectBlock | null {
  if (order.stage !== "committed") return { kind: "notCommitted", stage: order.stage };
  if (order.attention === null || order.attention === "") return { kind: "attentionCleared" };
  const target = order.events.find((event) => event.eventRowId === eventRowId);
  if (target === undefined || target.result !== "attention" || !isDocumentAction(target.action)) {
    return { kind: "notCorrectable" };
  }
  let corrector: CorrectBlock | null = null;
  for (const [index, event] of order.events.entries()) {
    if (event.correctsEventRowId === eventRowId) {
      corrector = { kind: "alreadyCorrected", seq: index + 1, eventRowId: event.eventRowId };
    }
  }
  return corrector;
}

/** 这一条上要不要有“改正”按钮。 */
export function canCorrect(order: CorrectFacts, eventRowId: string): boolean {
  return correctBlock(order, eventRowId) === null;
}

export const CANNOT_CORRECT: Text = { zh: "这一条不能改正", en: "This entry cannot be amended" };

/** 打开时就不能改正：标题都是这一条不能改正，下面一句按原因写（AmendmentStates）。 */
export function correctBlockText(block: CorrectBlock): { readonly title: Text; readonly detail: Text } {
  switch (block.kind) {
    case "notCommitted":
      return { title: CANNOT_CORRECT, detail: { zh: "这张单现在不是已确认。", en: "This order is not confirmed now." } };
    case "attentionCleared":
      return {
        title: CANNOT_CORRECT,
        detail: { zh: "这张单的标记已经清除。", en: "The flag on this order has been cleared." },
      };
    case "notCorrectable":
      return {
        title: CANNOT_CORRECT,
        detail: {
          zh: "只有没生效的取消、交运、退货验收才能改正。",
          en: "Only cancellations, dispatches and returns that were not applied can be amended.",
        },
      };
    case "alreadyCorrected": {
      const seq = String(block.seq);
      return {
        title: CANNOT_CORRECT,
        detail: { zh: `这一条已经改正过，见第 ${seq} 条。`, en: `It has already been amended. See entry ${seq}.` },
      };
    }
  }
}

// --- 二、预填 ---

/** 被改正的那一条：动作（取消、交运或退货验收）与原来的 payload。 */
export interface CorrectionTarget {
  readonly eventRowId: string;
  readonly action: DocumentAction;
  readonly payload: unknown;
}

/** 不是取消、交运或退货验收的为 null。 */
export function correctionTarget(event: OrderEvent): CorrectionTarget | null {
  if (!isDocumentAction(event.action)) return null;
  return { eventRowId: event.eventRowId, action: event.action, payload: event.payload };
}

/** 单据 ID 在 payload 里的键。 */
export const DOCUMENT_KEYS: Readonly<Record<DocumentAction, string>> = {
  cancelled: "refund_id",
  shipped: "package_id",
  return_received: "return_id",
};

function idText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function countText(value: unknown): string {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? String(value) : "";
}

function prefillLine(action: DocumentAction, item: unknown, key: number): DocLine {
  const line = emptyDocLine(key);
  if (!isRecord(item)) return line;
  const lineId = idText(item.platform_line_id);
  if (action === "shipped") return { ...line, lineId, quantity: countText(item.quantity) };
  if (action === "return_received") {
    return { ...line, lineId, sellable: countText(item.sellable_quantity), unsellable: countText(item.unsellable_quantity) };
  }
  return { ...line, lineId, quantity: countText(item.quantity), cancelledTotal: countText(item.cancelled_total) };
}

/**
 * 从被改正事件的 payload 填表单：取消固定是已扣库存的那一种（退款 ID、每行这次取消与累计已取消）。有什么填什么，缺的留空，
 * 没有行的给一个空行；表单认不得的键不带过去，payload 认不出的当作全空。原来没有单据 ID 的只留空，不替管理员勾平台没有给 ID。
 */
export function prefillDocument(action: DocumentAction, payload: unknown): DocumentDraft {
  const record: Record<string, unknown> = isRecord(payload) ? payload : {};
  const items =Array.isArray(record.lines) ? (record.lines as unknown[]).slice(0, LINES_MAX) : [];
  return {
    cancelStage: "deducted",
    cancelScope: "whole",
    documentId: idText(record[DOCUMENT_KEYS[action]]),
    noPlatformId: false,
    lines: items.length === 0 ? [emptyDocLine(1)] : items.map((item, i) => prefillLine(action, item, i + 1)),
  };
}

// --- 三、发生时间 ---

// parse_platform_time 收的样子：带 Z 的 UTC，秒后可带 1 到 6 位小数。
const SERVER_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/** payload 里 platform_time 的原文；没有或不是文字为 null（不是文字的不带过去）。 */
export function originalTime(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const value = payload.platform_time;
  return typeof value === "string" ? value : null;
}

/** 输入框预填：原文换成 UTC+8 的年月日时分；没有或认不出的空着。 */
export function prefillTime(payload: unknown): string {
  const text = originalTime(payload);
  if (text === null || !SERVER_TIME.test(text)) return "";
  return rfc3339ToLocalInput(text)?.slice(0, 16) ?? "";
}

export type SubmitTime =
  /** 没动过：原样带回原文（含秒，一个字符都不变）。 */
  | { readonly kind: "keep"; readonly text: string }
  /** 改了：带 Z 的 UTC 文本。 */
  | { readonly kind: "new"; readonly utc: string }
  /** 不带这一键：清空了，或原来就没有、也没填。 */
  | { readonly kind: "none" }
  /** 改成的认不出或不在 2000 到 9998 年之间。 */
  | { readonly kind: "invalid" };

/**
 * 提交的发生时间：动没动过按输入框现在的文字（去首尾空白）与预填的是不是一样判。原文认不出的预填为空，没填新的就带回原文
 * （这一种清空不掉，服务端本来也只收认得出的）。
 */
export function submitTime(payload: unknown, input: string): SubmitTime {
  const original = originalTime(payload);
  if (input.trim() === prefillTime(payload)) return original === null ? { kind: "none" } : { kind: "keep", text: original };
  const time = platformTimeUtc(input);
  if (time.kind === "empty") return { kind: "none" };
  return time.kind === "ok" ? { kind: "new", utc: time.utc } : { kind: "invalid" };
}

// --- 四、检查 ---

export interface CorrectionDraft {
  readonly doc: DocumentDraft;
  /** `datetime-local` 的值（按 UTC+8 理解）。 */
  readonly platformTime: string;
}

export function prefillDraft(target: CorrectionTarget): CorrectionDraft {
  return { doc: prefillDocument(target.action, target.payload), platformTime: prefillTime(target.payload) };
}

/** 取消固定是已扣库存的那一种。 */
function deducted(doc: DocumentDraft): DocumentDraft {
  return doc.cancelStage === "deducted" ? doc : { ...doc, cancelStage: "deducted" };
}

export interface CorrectionErrors {
  readonly platformTime: Text | null;
  readonly document: DocumentErrors;
}

/** 全查一遍（用 documentErrors 的文字）。`manualMode`：这个平台是人工模式（才能勾平台没有给 ID）。 */
export function correctionErrors(target: CorrectionTarget, draft: CorrectionDraft, manualMode: boolean): CorrectionErrors {
  return {
    platformTime: submitTime(target.payload, draft.platformTime).kind === "invalid" ? PLATFORM_TIME_RANGE : null,
    document: documentErrors(target.action, deducted(draft.doc), manualMode),
  };
}

export function hasCorrectionErrors(errors: CorrectionErrors): boolean {
  return errors.platformTime !== null || hasDocumentErrors(errors.document);
}

export const LINE_NOT_IN_ORDER: Text = { zh: "订单里没有这一行，再核对一遍", en: "The order has no such line. Check again" };

/**
 * 平台行 ID 下面的一句（只提醒、不挡）：订单里有这一行写 SKU 编码（读不到写 SKU ID，没挂上写没挂上 SKU）、买了几件、
 * 已取消几件；没有这一行提醒再核对；没填为 null。件数超过这一行的也不挡（服务端会记成没生效）。
 */
export function orderLineHint(lineId: string, lines: readonly OrderLine[], codes: SkusResult | null): Text | null {
  const id = lineId.trim();
  if (id === "") return null;
  const line = lines.find((candidate) => candidate.platformLineId === id);
  if (line === undefined) return LINE_NOT_IN_ORDER;
  const sku = line.skuId === null ? NOT_LINKED : raw(skuCodeOf(codes, line.skuId) ?? line.skuId);
  const ordered = String(line.quantity);
  const cancelled = String(line.cancelledQty);
  return { zh: `${sku.zh}，买了 ${ordered} 件，已取消 ${cancelled} 件`, en: `${sku.en}, ${ordered} ordered, ${cancelled} cancelled` };
}

// --- 五、比较 ---

export type CompareValue =
  /** 单据 ID：等宽显示。 */
  | { readonly kind: "id"; readonly id: string }
  | { readonly kind: "text"; readonly text: Text };

export interface CompareItem {
  readonly label: Text;
  readonly before: CompareValue;
  readonly after: CompareValue;
  readonly changed: boolean;
}

export interface Comparison {
  /** 依次是单据 ID、发生时间、每行的平台行 ID 与件数。 */
  readonly items: readonly CompareItem[];
  /** 改了几项，等于 `items` 里 `changed` 的个数。 */
  readonly changed: number;
}

export const COMPARE_HEADERS: { readonly field: Text; readonly before: Text; readonly after: Text } = {
  field: { zh: "哪一项", en: "Field" },
  before: { zh: "原来的", en: "Original" },
  after: { zh: "改成", en: "Amended" },
};

export const CHANGED_BADGE: Text = { zh: "改了", en: "Changed" };

export function changedCountText(n: number): Text {
  return { zh: `改了 ${String(n)} 项`, en: n === 1 ? "1 item changed" : `${String(n)} items changed` };
}

/** 一项都没改：仍然可以提交。 */
export const SAME_AS_ORIGINAL: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "和原来的一模一样", en: "Same as the original" },
  detail: {
    zh: "再提交多半还是不生效。要改就点“返回修改”。",
    en: "Submitting it again will probably not be applied. To change it, choose “Back to edit”.",
  },
};

export const NO_PLATFORM_ID_VALUE: Text = { zh: "平台没有给 ID", en: "The platform gave no ID" };

const DOCUMENT_LABELS: Readonly<Record<DocumentAction, Text>> = {
  cancelled: { zh: "退款 ID", en: "Refund ID" },
  shipped: { zh: "包裹 ID", en: "Package ID" },
  return_received: { zh: "退货 ID", en: "Return ID" },
};

export const TIME_LABEL: Text = { zh: "平台上的发生时间（UTC+8）", en: "Time on the platform (UTC+8)" };

type CountCell = "quantity" | "cancelledTotal" | "sellable" | "unsellable";

const LINE_ID_FIELD: Text = { zh: "平台行 ID", en: "platform line ID" };

/** 每行的件数格与比较里的名字（英文接在 Row n: 后面，小写）。 */
const COUNT_FIELDS: Readonly<Record<DocumentAction, readonly { readonly cell: CountCell; readonly label: Text }[]>> = {
  cancelled: [
    { cell: "quantity", label: { zh: "这次取消", en: "cancelled this time" } },
    { cell: "cancelledTotal", label: { zh: "这一行累计已取消", en: "total cancelled on this line" } },
  ],
  shipped: [{ cell: "quantity", label: { zh: "这个包裹里的件数", en: "units in this package" } }],
  return_received: [
    { cell: "sellable", label: { zh: "还能卖的件数", en: "sellable units" } },
    { cell: "unsellable", label: { zh: "不能卖的件数", en: "unsellable units" } },
  ],
};

function rowLabel(row: number, field: Text): Text {
  return { zh: `第 ${String(row)} 行：${field.zh}`, en: `Row ${String(row)}: ${field.en}` };
}

function documentValue(id: string | null): CompareValue {
  return id === null ? { kind: "text", text: NO_PLATFORM_ID_VALUE } : { kind: "id", id };
}

function timeValue(time: string | null): CompareValue {
  if (time === null) return { kind: "text", text: DASH };
  return { kind: "text", text: raw(formatMyt(time) ?? time) };
}

function countValue(n: number | null): CompareValue {
  return { kind: "text", text: n === null ? DASH : units(n) };
}

/** 预填的那一行里的件数（原来的一边）；空着或不是整数为 null。 */
function draftCount(value: string): number | null {
  const text = value.trim();
  return /^\d{1,7}$/.test(text) ? Number(text) : null;
}

export interface CompareInput {
  readonly action: DocumentAction;
  /** 预填的表单（原来的一边）。 */
  readonly prefilled: DocumentDraft;
  /** payload 里 platform_time 的原文。 */
  readonly originalTime: string | null;
  /** 改成的表单：各行的 `key` 对应预填时的那一行。 */
  readonly doc: DocumentDraft;
  /** documentPayload 给的复核（行的顺序同 `doc.lines`）。 */
  readonly review: DocReview;
  /** 要提交的 platform_time；不带为 null。 */
  readonly time: string | null;
}

/**
 * 原来的与改成的排成同一组项。行按预填时的那一行（`key`）对应：删掉的行改成一边写减号，新加的行原来的一边写减号。
 * 原来没有单据 ID 的写平台没有给 ID，勾了平台没有给 ID 的同样写。时间按原文与要提交的文本比，显示都换成 UTC+8、带秒，
 * 换不了的照原文写，没有的写减号。`skuOf` 给平台行 ID 后面括号里的 SKU 编码（没有为 null）。
 */
export function compareCorrection(input: CompareInput, skuOf: (lineId: string) => string | null = () => null): Comparison {
  const items: CompareItem[] = [];
  const push = (label: Text, before: CompareValue, after: CompareValue, changed: boolean) => {
    items.push({ label, before, after, changed });
  };

  const beforeId = input.prefilled.documentId.trim() === "" ? null : input.prefilled.documentId.trim();
  const afterId = input.review.documentId;
  push(DOCUMENT_LABELS[input.action], documentValue(beforeId), documentValue(afterId), beforeId !== afterId);
  push(TIME_LABEL, timeValue(input.originalTime), timeValue(input.time), input.originalTime !== input.time);

  const lineIdValue = (id: string | null): CompareValue => {
    if (id === null) return { kind: "text", text: DASH };
    const code = skuOf(id);
    return { kind: "text", text: code === null ? raw(id) : { zh: `${id}（${code}）`, en: `${id} (${code})` } };
  };
  const fields = COUNT_FIELDS[input.action];
  const addRow = (row: number, before: DocLine | null, after: DocReviewLine | null) => {
    const beforeLine = before === null || before.lineId.trim() === "" ? null : before.lineId.trim();
    const afterLine = after === null ? null : after.lineId;
    push(rowLabel(row, LINE_ID_FIELD), lineIdValue(beforeLine), lineIdValue(afterLine), beforeLine !== afterLine);
    for (const { cell, label } of fields) {
      const was = before === null ? null : draftCount(before[cell]);
      const now = after === null ? null : after[cell];
      push(rowLabel(row, label), countValue(was), countValue(now), was !== now);
    }
  };

  const current = new Map<number, DocReviewLine>();
  for (const [i, line] of input.doc.lines.entries()) {
    const reviewed = input.review.lines[i];
    if (reviewed !== undefined) current.set(line.key, reviewed);
  }
  const prefilledKeys = new Set(input.prefilled.lines.map((line) => line.key));
  let row = 0;
  for (const line of input.prefilled.lines) {
    row += 1;
    addRow(row, line, current.get(line.key) ?? null);
  }
  for (const [i, line] of input.doc.lines.entries()) {
    if (prefilledKeys.has(line.key)) continue;
    row += 1;
    addRow(row, null, input.review.lines[i] ?? null);
  }
  return { items, changed: items.filter((item) => item.changed).length };
}

// --- 六、提交键与状态 ---

/** 结果未知时只许同键重试，没有放弃（第 4.3 节；同人工登记）。 */
export const CORRECTION_SUBMISSION = REGISTER_SUBMISSION;

export type CorrectionPayload = DocumentPrepared["payload"];

/** CORE-TASK-161 的请求模型：两个勾选项为假时省略。 */
export interface CorrectionBody {
  readonly corrects_event_row_id: string;
  readonly payload: CorrectionPayload;
  readonly no_platform_id?: true;
  readonly confirm_possible_duplicate?: true;
}

export interface CorrectionPrepared {
  readonly body: CorrectionBody;
  readonly review: DocReview;
}

export type CorrectionStage = "form" | "review";

/**
 * 422 回到表单：`field` 标在单据 ID 或平台没有给 ID 那一格；`lines` 标在各行上面；`payload` 写在表单上面。
 */
export type CorrectionFormProblem =
  | { readonly kind: "field"; readonly field: DocumentField; readonly text: Text; readonly requestId: string | null }
  | { readonly kind: "lines"; readonly text: Text; readonly requestId: string | null }
  | { readonly kind: "payload"; readonly text: Text; readonly requestId: string | null };

export interface CorrectionRejection {
  readonly tone: "error" | "warning";
  readonly title: Text;
  readonly detail: Text | null;
  readonly requestId: string | null;
  /** 给返回订单的链接。 */
  readonly orderLink: boolean;
  /** 给去平台订单（列表）的链接：这张单不存在。 */
  readonly ordersLink: boolean;
  /** already_corrected：改正它的那一条的 ID（重读订单之后才写得出第几条）；别的为 null。 */
  readonly correctedBy: string | null;
}

export interface CorrectionState {
  readonly target: CorrectionTarget;
  /** 预填的内容：作废时恢复成它；比较的原来一边。 */
  readonly prefilled: CorrectionDraft;
  readonly draft: CorrectionDraft;
  readonly stage: CorrectionStage;
  /** 点过下一步之后，字段下面一直标着错误。 */
  readonly showErrors: boolean;
  /** 复核的内容；在表单上为 null。 */
  readonly prepared: CorrectionPrepared | null;
  readonly submission: SubmissionState;
  /** 被拒或没有生效的那一句；留在复核页。 */
  readonly rejection: CorrectionRejection | null;
  /** 422 带回表单的一处；没有为 null。 */
  readonly formProblem: CorrectionFormProblem | null;
  /** POSSIBLE_DUPLICATE 列出的已登记的那几次；没有为 null。 */
  readonly duplicate: readonly DuplicateEvent[] | null;
  /** 勾了已核对、不是重复。 */
  readonly duplicateChecked: boolean;
}

export function openCorrection(target: CorrectionTarget, ids: IdSource = defaultIds): CorrectionState {
  const prefilled = prefillDraft(target);
  return {
    target,
    prefilled,
    draft: prefilled,
    stage: "form",
    showErrors: false,
    prepared: null,
    submission: open(CORRECTION_SUBMISSION, ids),
    rejection: null,
    formProblem: null,
    duplicate: null,
    duplicateChecked: false,
  };
}

/**
 * 改了表单：只在表单上能改；照 lib/submission.ts 的 edit，键交出去过才换新键。标在格子与各行上面的 422 清掉，表单上面那句留着。
 */
export function editCorrection(state: CorrectionState, draft: CorrectionDraft, ids: IdSource = defaultIds): CorrectionState {
  if (state.stage !== "form" || isLocked(state.submission)) return state;
  const formProblem = state.formProblem?.kind === "payload" ? state.formProblem : null;
  return { ...state, draft, submission: edit(state.submission, ids), rejection: null, formProblem };
}

/**
 * 加一行：`key` 比预填的与现在的都大，删掉预填的行再加的新行不会被当成原来那一行。
 */
export function addCorrectionLine(draft: CorrectionDraft, prefilled: CorrectionDraft): CorrectionDraft {
  if (draft.doc.lines.length >= LINES_MAX) return draft;
  const key = [...draft.doc.lines, ...prefilled.doc.lines].reduce((max, line) => Math.max(max, line.key), 0) + 1;
  return { ...draft, doc: { ...draft.doc, lines: [...draft.doc.lines, emptyDocLine(key)] } };
}

export type CorrectionPrepareResult =
  | { readonly kind: "invalid"; readonly errors: CorrectionErrors }
  | { readonly kind: "ready"; readonly prepared: CorrectionPrepared };

/** 检查通过才拼正文（documentPayload 加发生时间）：正文只有 CorrectionBody 的四个键。 */
export function prepareCorrection(state: CorrectionState, manualMode: boolean): CorrectionPrepareResult {
  const { target, draft } = state;
  const errors = correctionErrors(target, draft, manualMode);
  if (hasCorrectionErrors(errors)) return { kind: "invalid", errors };
  const doc = documentPayload(target.action, deducted(draft.doc), manualMode);
  const time = submitTime(target.payload, draft.platformTime);
  const timeKey = time.kind === "keep" ? { platform_time: time.text } : time.kind === "new" ? { platform_time: time.utc } : {};
  const body: CorrectionBody = {
    corrects_event_row_id: target.eventRowId,
    payload: { ...doc.payload, ...timeKey },
    ...(doc.noPlatformId ? { no_platform_id: true as const } : {}),
  };
  return { kind: "ready", prepared: { body, review: doc.review } };
}

/** 点下一步：有一处不对就留在表单上、全部标出来；都对才进复核。 */
export function toCorrectionReview(state: CorrectionState, manualMode: boolean): CorrectionState {
  if (state.stage !== "form") return state;
  const result = prepareCorrection(state, manualMode);
  if (result.kind === "invalid") return { ...state, showErrors: true };
  return {
    ...state,
    stage: "review",
    prepared: result.prepared,
    rejection: null,
    formProblem: null,
    duplicate: null,
    duplicateChecked: false,
  };
}

/** 复核页的比较；不在复核页为 null。 */
export function correctionComparison(
  state: CorrectionState,
  skuOf: (lineId: string) => string | null = () => null,
): Comparison | null {
  const prepared = state.prepared;
  if (prepared === null) return null;
  return compareCorrection(
    {
      action: state.target.action,
      prefilled: state.prefilled.doc,
      originalTime: originalTime(state.target.payload),
      doc: state.draft.doc,
      review: prepared.review,
      time: prepared.body.payload.platform_time ?? null,
    },
    skuOf,
  );
}

/** 返回修改：提交键不变；可能重复的勾选清掉；在路上与结果未知时不动。 */
export function backToCorrectionForm(state: CorrectionState): CorrectionState {
  if (state.stage !== "review" || isLocked(state.submission)) return state;
  return { ...state, stage: "form", prepared: null, rejection: null, duplicate: null, duplicateChecked: false };
}

/** 作废（已经过了对话框）：改过的地方恢复成预填的，留在表单上；提交键照 edit。在路上与结果未知时不动。 */
export function discardCorrection(state: CorrectionState, ids: IdSource = defaultIds): CorrectionState {
  if (isLocked(state.submission)) return state;
  return {
    ...state,
    draft: state.prefilled,
    stage: "form",
    showErrors: false,
    prepared: null,
    submission: edit(state.submission, ids),
    rejection: null,
    formProblem: null,
    duplicate: null,
    duplicateChecked: false,
  };
}

/** 勾或不勾已核对、不是重复：只在列出可能重复、没有在路上时。 */
export function checkCorrectionDuplicate(state: CorrectionState, checked: boolean): CorrectionState {
  if (state.duplicate === null || isLocked(state.submission)) return state;
  return { ...state, duplicateChecked: checked };
}

/** 列出了可能重复、还没勾已核对：仍然提交不能点。 */
export function correctionDuplicateBlocked(state: CorrectionState): boolean {
  return state.duplicate !== null && !state.duplicateChecked;
}

/**
 * 发出（或同键重发）这次提交；请求用 `submission.key`，正文用 `prepared.body`。不能发为 null。
 * POSSIBLE_DUPLICATE 是确定的业务结果，那时已换了新键；勾了已核对再交带 `confirm_possible_duplicate` 为真，是新键的一次提交。
 */
export function startCorrectionSubmit(state: CorrectionState): CorrectionState | null {
  if (state.stage !== "review" || state.prepared === null || state.submission.phase === "submitting") return null;
  if (correctionDuplicateBlocked(state)) return null;
  const prepared: CorrectionPrepared =
    state.duplicate === null
      ? state.prepared
      : { ...state.prepared, body: { ...state.prepared.body, confirm_possible_duplicate: true } };
  return {
    ...state,
    prepared,
    submission: submit(state.submission),
    rejection: null,
    duplicate: null,
    duplicateChecked: false,
  };
}

/**
 * 得到一次回答：成功与确定的业务结果换新键（lib/submission.ts）。422 的 details.field 能对上表单的回到表单；
 * POSSIBLE_DUPLICATE 列出已登记的那几次；别的被拒写一句，内容不丢。
 */
export function correctionAnswered(state: CorrectionState, answer: Answer, ids: IdSource = defaultIds): CorrectionState {
  const submission = receive(state.submission, answer, ids);
  if (answer.kind === "business") {
    const problem = correctionFieldProblem(answer.error, state.target.action, answer.requestId);
    if (problem !== null) {
      return {
        ...state,
        submission,
        stage: "form",
        showErrors: true,
        prepared: null,
        rejection: null,
        formProblem: problem,
        duplicate: null,
        duplicateChecked: false,
      };
    }
  }
  return {
    ...state,
    submission,
    rejection: correctionRejection(answer, state.target.action),
    duplicate: possibleDuplicates(answer),
    duplicateChecked: false,
  };
}

/** 表单上显示的单据字段错误：浏览器里的检查（点过下一步之后）加上 422 标在格子上的那一处。 */
export function shownCorrectionErrors(state: CorrectionState, errors: CorrectionErrors | null): DocumentErrors | null {
  const base = errors?.document ?? null;
  const problem = state.formProblem;
  if (problem?.kind !== "field") return base;
  const merged: DocumentErrors = base ?? { documentId: null, noPlatformId: null, lines: [] };
  return problem.field === "documentId" ? { ...merged, documentId: problem.text } : { ...merged, noPlatformId: problem.text };
}

export interface CorrectionControls {
  /** 在路上：按钮写提交中、不能点。 */
  readonly busy: boolean;
  /** 结果未知：只许用同一提交重试与回订单看。 */
  readonly unknown: boolean;
  /** 返回修改：在路上时禁用，结果未知时不显示。 */
  readonly back: "shown" | "disabled" | "hidden";
  /** 作废：在路上与结果未知时不显示。 */
  readonly discard: boolean;
}

export function correctionControls(state: CorrectionState): CorrectionControls {
  const phase = state.submission.phase;
  const busy = phase === "submitting" || phase === "waiting";
  const unknown = phase === "unknown";
  return { busy, unknown, back: unknown ? "hidden" : busy ? "disabled" : "shown", discard: !busy && !unknown };
}

export const CORRECTION_UNKNOWN: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "不知道这次改正有没有生效", en: "We do not know whether this amendment took effect" },
  detail: {
    zh: "用同一提交重试是安全的：已经生效就显示当时的结果，没有生效就执行一次。",
    en: "Retrying the same submission is safe. If it went through, you see that result. If not, it runs once.",
  },
};

export function correctionsPath(platformOrderRowId: string): string {
  return `${platformOrderPath(platformOrderRowId)}/corrections`;
}

export async function postCorrection(
  platformOrderRowId: string,
  body: CorrectionBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  const token = currentSession()?.csrfToken;
  return request(correctionsPath(platformOrderRowId), {
    ...options,
    method: "POST",
    ...(token === undefined ? {} : { csrfToken: token }),
    body,
    idempotencyKey,
  });
}

// --- 七、回答 ---

export interface CorrectionNotice {
  readonly tone: "success" | "info" | "error";
  readonly title: Text;
  readonly detail: Text;
  /** 这次新事件的 event_row_id：页面用它找序号；回答里没有为 null。 */
  readonly eventRowId: string | null;
  /** 带重放标记的另写这次提交之前已成功（`CORRECTION_REPLAYED`）。 */
  readonly replayed: boolean;
}

export const CORRECTION_REPLAYED: Text = HELD_REPLAYED;

export const FLAG_STILL_ON: Text = {
  zh: "标记还在。都处理好了，再点“清除标记”。",
  en: "The flag is still on. When everything is dealt with, choose “Clear flag”.",
};

/** 提示后面的链接：看第 n 条。 */
export function viewEntryText(seq: number): Text {
  return { zh: `看第 ${String(seq)} 条`, en: `View entry ${String(seq)}` };
}

function joined(first: Text, second: Text): Text {
  return { zh: `${first.zh}${second.zh}`, en: `${first.en} ${second.en}` };
}

/**
 * 200 的 result：applied 写改正已处理；ignored 写不用处理、同样的内容之前已经生效过、库存没有再动；attention 写改正之后还是
 * 没生效加结果码的名称（照 resultCodeView），在第 `seq` 条上再点改正。都写标记还在。`seq` 是新事件的序号，不知道为 null。
 */
export function correctionNotice(
  result: string | null,
  resultCode: string | null,
  stage: string,
  eventRowId: string | null,
  seq: number | null,
  replayed: boolean,
): CorrectionNotice {
  const notice = (tone: CorrectionNotice["tone"], title: Text, detail: Text): CorrectionNotice => ({
    tone,
    title,
    detail,
    eventRowId,
    replayed,
  });
  switch (result) {
    case "applied":
      return notice("success", { zh: "改正已处理", en: "Amendment applied" }, FLAG_STILL_ON);
    case "ignored":
      return notice(
        "info",
        { zh: "不用处理：同样的内容之前已经生效过", en: "No action needed: the same content was already applied" },
        joined({ zh: "库存没有再动。", en: "Stock did not change again." }, FLAG_STILL_ON),
      );
    case "attention": {
      const lead: Text = { zh: "改正之后还是没生效", en: "Still not applied after the amendment" };
      const view = resultCode === null ? null : resultCodeView(resultCode, stage);
      const name = view === null ? null : (view.name ?? raw(view.code));
      const title: Text = name === null ? lead : { zh: `${lead.zh}：${name.zh}`, en: `${lead.en}: ${lowerFirst(name.en)}` };
      const again: Text =
        seq === null
          ? { zh: "在新的那一条上再点“改正”。", en: "Choose “Amend” on the new entry." }
          : { zh: `在第 ${String(seq)} 条上再点“改正”。`, en: `Choose “Amend” on entry ${String(seq)}.` };
      return notice("error", title, joined(again, FLAG_STILL_ON));
    }
    default:
      return notice("info", { zh: "改正已提交", en: "Amendment submitted" }, FLAG_STILL_ON);
  }
}

export interface CorrectionSuccess {
  /** 回答里的订单：回详情用它刷新；没有或形状不对为 null（页面重读）。 */
  readonly order: OrderDetail | null;
  readonly notice: CorrectionNotice;
}

/** 200 的 `data`：`{"event_row_id", "result", "result_code", "platform_order"}`；新事件的序号按回答里的订单找。 */
export function correctionSuccess(answer: Answer): CorrectionSuccess | null {
  if (answer.kind !== "success") return null;
  const data: Record<string, unknown> = isRecord(answer.data) ? answer.data : {};
  const order = data.platform_order === null || data.platform_order === undefined ? null : readOrderDetail(data.platform_order);
  const eventRowId = isText(data.event_row_id) ? data.event_row_id : null;
  const index = order === null || eventRowId === null ? -1 : order.events.findIndex((e) => e.eventRowId === eventRowId);
  const result = isText(data.result) ? data.result : null;
  const resultCode = isText(data.result_code) ? data.result_code : null;
  const stage = order?.stage ?? "";
  return {
    order,
    notice: correctionNotice(result, resultCode, stage, eventRowId, index < 0 ? null : index + 1, answer.replayed),
  };
}

// --- 八、被拒 ---

export const CORRECTION_CONFLICT_REASONS = [
  "not_committed",
  "attention_cleared",
  "already_corrected",
  "events_pending",
  "not_correctable",
] as const;
export type CorrectionConflictReason = (typeof CORRECTION_CONFLICT_REASONS)[number];

function isConflictReason(value: unknown): value is CorrectionConflictReason {
  return typeof value === "string" && (CORRECTION_CONFLICT_REASONS as readonly string[]).includes(value);
}

const NOT_AMENDED: Text = { zh: "没有改正", en: "Not amended" };

function notAmended(reason: Text): Text {
  return { zh: `${NOT_AMENDED.zh}：${reason.zh}`, en: `${NOT_AMENDED.en}: ${reason.en}` };
}

/** STATE_CONFLICT 的五种原因；not_committed 写出现在的阶段（`stage`，没给为 null）。 */
export function correctionConflictText(
  reason: CorrectionConflictReason,
  stage: string | null,
): { readonly title: Text; readonly detail: Text | null } {
  switch (reason) {
    case "not_committed": {
      if (stage === null) {
        return { title: notAmended({ zh: "这张单现在不是已确认", en: "this order is not confirmed now" }), detail: null };
      }
      const label = stageLabel(stage).text;
      return {
        title: notAmended({ zh: `这张单现在是${label.zh}`, en: `this order is now ${lowerFirst(label.en)}` }),
        detail: null,
      };
    }
    case "attention_cleared":
      return { title: notAmended({ zh: "标记刚刚被清除了", en: "the flag was just cleared" }), detail: null };
    case "already_corrected":
      return { title: notAmended({ zh: "这一条已经改正过了", en: "this entry has already been amended" }), detail: null };
    case "events_pending":
      return {
        title: notAmended({ zh: "这张单还有没处理完的事件", en: "this order has events still being processed" }),
        detail: { zh: "过几分钟再提交。", en: "Submit again in a few minutes." },
      };
    case "not_correctable":
      return { title: notAmended({ zh: "这一条不能改正", en: "this entry cannot be amended" }), detail: null };
  }
}

const DUPLICATE_TEXT: Readonly<Record<DocumentAction, { readonly title: Text; readonly detail: Text }>> = {
  cancelled: {
    title: {
      zh: "可能重复：这张单已经登记过一次取消，平台没有给 ID",
      en: "Possible duplicate: a cancellation with no platform ID was already entered for this order",
    },
    detail: {
      zh: "去卖家后台核对，确定不是同一笔退款再提交。",
      en: "Check the seller center and submit only if it is a different refund.",
    },
  },
  shipped: {
    title: {
      zh: "可能重复：这张单已经登记过一次交运，平台没有给 ID",
      en: "Possible duplicate: a dispatch with no platform ID was already entered for this order",
    },
    detail: {
      zh: "去卖家后台核对，确定不是同一个包裹再提交。",
      en: "Check the seller center and submit only if it is a different package.",
    },
  },
  return_received: {
    title: {
      zh: "可能重复：这张单已经登记过一次退货验收，平台没有给 ID",
      en: "Possible duplicate: a return received entry with no platform ID was already entered for this order",
    },
    detail: {
      zh: "去卖家后台核对，确定不是同一次退货再提交。",
      en: "Check the seller center and submit only if it is a different return.",
    },
  },
};

/** POSSIBLE_DUPLICATE：勾了平台没有给 ID 才会有。 */
export function correctionDuplicateText(action: DocumentAction): { readonly title: Text; readonly detail: Text } {
  return DUPLICATE_TEXT[action];
}

export const CORRECTION_ORDER_NOT_FOUND: Text = notAmended({ zh: ORDER_NOT_FOUND.zh, en: lowerFirst(ORDER_NOT_FOUND.en) });

const UNAVAILABLE_TITLE: Text = { zh: "服务暂时不可用，没有改正", en: "Service unavailable. Nothing was amended." };
const SAME_KEY_AGAIN: Text = {
  zh: "填的内容还在，可以用同一提交重试。",
  en: "Your entries are still here. You can retry the same submission.",
};

function rejectionOf(
  title: Text,
  detail: Text | null,
  requestId: string | null,
  extra: Partial<Omit<CorrectionRejection, "title" | "detail" | "requestId">> = {},
): CorrectionRejection {
  return {
    tone: extra.tone ?? "error",
    title,
    detail,
    requestId,
    orderLink: extra.orderLink ?? false,
    ordersLink: extra.ordersLink ?? false,
    correctedBy: extra.correctedBy ?? null,
  };
}

/** 422 照第 5.2 节附上 `message` 与 `details` 原文（不翻译）。 */
function rawDetail(error: ApiError): Text {
  return raw(error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`);
}

/** 被拒与没有生效时复核页上的一句；成功、进行中与结果未知为 null（结果未知看提交键的阶段）。 */
export function correctionRejection(answer: Answer, action: DocumentAction): CorrectionRejection | null {
  switch (answer.kind) {
    case "success":
    case "inProgress":
    case "unknown":
      return null;
    case "notApplied": {
      const title = answer.code === "UNAVAILABLE" ? UNAVAILABLE_TITLE : errorText(answer.code);
      return rejectionOf(title, SAME_KEY_AGAIN, answer.requestId);
    }
    case "session":
      return rejectionOf(errorText(answer.status === 401 ? "not_authenticated" : answer.detail), null, answer.requestId);
    case "business": {
      const { error, requestId } = answer;
      if (error.code === "PLATFORM_ORDER_NOT_FOUND") {
        return rejectionOf(CORRECTION_ORDER_NOT_FOUND, null, requestId, { ordersLink: true });
      }
      if (error.code === POSSIBLE_DUPLICATE) {
        const text = correctionDuplicateText(action);
        return rejectionOf(text.title, text.detail, requestId, { tone: "warning" });
      }
      if (error.code === "STATE_CONFLICT" && isRecord(error.details)) {
        const { reason, stage, corrected_by } = error.details;
        if (isConflictReason(reason)) {
          const text = correctionConflictText(reason, isText(stage) ? stage : null);
          const orderLink = reason === "not_committed" || reason === "attention_cleared";
          const correctedBy = reason === "already_corrected" && isText(corrected_by) ? corrected_by : null;
          return rejectionOf(text.title, text.detail, requestId, { orderLink, correctedBy });
        }
      }
      const detail = error.code === "INVALID_REQUEST" ? rawDetail(error) : null;
      return rejectionOf(errorText(error.code), detail, requestId);
    }
  }
}

export const NO_ID_REFUSED: Text = {
  zh: "这个平台现在不是人工模式，不能勾“平台没有给 ID”",
  en: "This platform is not in manual mode now, so you cannot tick “The platform gave no ID”",
};

export const LINES_REFUSED: Text = {
  zh: "服务端没有收下这几行：每一行都要填平台行 ID 与件数，再核对一遍",
  en: "The server did not accept these lines. Each line needs a platform line ID and quantities. Check them again",
};

export const PAYLOAD_REFUSED: Text = {
  zh: "没有改正：内容不合格。核对每一格（含发生时间）再复核",
  en: "Not amended: the content is invalid. Check each field, including the time, then review again",
};

const SERVER_DOCUMENT_FIELDS: ReadonlySet<string> = new Set(Object.values(DOCUMENT_KEYS));

/**
 * 422 的 details.field 回到表单的哪里：refund_id、package_id、return_id 标在单据 ID 那一格，no_platform_id 标在平台没有给 ID
 * 那一格，lines 标在各行上面，payload 写在表单上面；别的为 null（留在复核页照第 5.2 节写）。
 */
export function correctionFieldProblem(
  error: ApiError,
  action: DocumentAction,
  requestId: string | null,
): CorrectionFormProblem | null {
  if (error.code !== "INVALID_REQUEST" || !isRecord(error.details)) return null;
  const field = error.details.field;
  if (!isText(field)) return null;
  if (field === "lines") return { kind: "lines", text: LINES_REFUSED, requestId };
  if (field === "payload") return { kind: "payload", text: PAYLOAD_REFUSED, requestId };
  if (field === "no_platform_id") return { kind: "field", field: "noPlatformId", text: NO_ID_REFUSED, requestId };
  if (SERVER_DOCUMENT_FIELDS.has(field)) {
    return { kind: "field", field: "documentId", text: documentIdRequired(action, false), requestId };
  }
  return null;
}

/** STATE_CONFLICT 的原因；别的回答与认不得的原因为 null。 */
export function correctionConflictReason(answer: Answer): CorrectionConflictReason | null {
  if (answer.kind !== "business" || answer.error.code !== "STATE_CONFLICT" || !isRecord(answer.error.details)) return null;
  const reason = answer.error.details.reason;
  return isConflictReason(reason) ? reason : null;
}

// ======================================================================================
// 页面接线（CORE-TASK-186）
// ======================================================================================

// --- 九、改正页的地址 ---

export const CORRECTION_QUERY = "event_row_id";

/** 改正页的地址：路径里只有订单的行 ID，查询串只有被改正那一条的 event_row_id。 */
export function correctionHref(platformOrderRowId: string, eventRowId: string): string {
  const path = pathFor("platformOrderCorrectionNew", { platform_order_row_id: platformOrderRowId });
  return `${path}?${new URLSearchParams({ [CORRECTION_QUERY]: eventRowId }).toString()}`;
}

/** 查询串里的 event_row_id：只有一个、合 ID 形状才算；没有或不合格为 null（当作这一条不在这张单里）。 */
export function readCorrectionQuery(search: string): string | null {
  const values = new URLSearchParams(search).getAll(CORRECTION_QUERY);
  if (values.length !== 1) return null;
  const value = values[0] ?? "";
  return isAdminId(value) ? value : null;
}

/** 这张单上有没有能改正的事件：标记一块的提示按它写（api/orderOps.ts 的 flagPanel）。 */
export function hasCorrectable(order: CorrectFacts): boolean {
  return order.events.some((event) => canCorrect(order, event.eventRowId));
}

// --- 十、打开时显示什么 ---

export type CorrectionView =
  /** 不能改正：不显示表单，写原因。 */
  | { readonly kind: "blocked"; readonly block: CorrectBlock }
  /** 被改正的那一条、它的序号（从 1 起）与事件本身。 */
  | { readonly kind: "form"; readonly target: CorrectionTarget; readonly seq: number; readonly event: OrderEvent };

/** 打开改正页时再判一次；`eventRowId` 为 null（查询串没有或格式不对）当作这一条不在这张单里。 */
export function correctionView(order: CorrectFacts, eventRowId: string | null): CorrectionView {
  const block = correctBlock(order, eventRowId ?? "");
  if (block !== null) return { kind: "blocked", block };
  const index = order.events.findIndex((event) => event.eventRowId === eventRowId);
  const event = order.events[index];
  const target = event === undefined ? null : correctionTarget(event);
  if (event === undefined || target === null) return { kind: "blocked", block: { kind: "notCorrectable" } };
  return { kind: "form", target, seq: index + 1, event };
}

/** 为什么没生效：结果码的名称（照 resultCodeView），没有名称的写原码；没有结果码为 null。 */
export function notAppliedText(resultCode: string | null, stage: string): Text | null {
  if (resultCode === null) return null;
  const view = resultCodeView(resultCode, stage);
  return view.name ?? raw(view.code);
}

/** 比较里平台行 ID 后面括号里的 SKU 编码（compareCorrection 的 `skuOf`）：订单里有这一行、挂了 SKU、读到了编码才有。 */
export function lineCodeOf(lines: readonly OrderLine[], codes: SkusResult | null): (lineId: string) => string | null {
  return (lineId) => {
    const line = lines.find((candidate) => candidate.platformLineId === lineId);
    return line === undefined || line.skuId === null ? null : skuCodeOf(codes, line.skuId);
  };
}

/** 复核页上改正的是：第 n 条与动作。 */
export function amendsText(seq: number, action: string): Text {
  const label = actionLabel(action);
  const n = String(seq);
  return { zh: `第 ${n} 条，${label.zh}`, en: `Entry ${n}, ${lowerFirst(label.en)}` };
}

// --- 十一、动没动过与离开前要不要问 ---

function sameLine(a: DocLine, b: DocLine): boolean {
  return (
    a.key === b.key &&
    a.lineId === b.lineId &&
    a.quantity === b.quantity &&
    a.cancelledTotal === b.cancelledTotal &&
    a.sellable === b.sellable &&
    a.unsellable === b.unsellable
  );
}

/** 两份表单一模一样（逐格比，行按顺序与 `key`）。 */
export function sameCorrectionDraft(a: CorrectionDraft, b: CorrectionDraft): boolean {
  if (a.platformTime !== b.platformTime) return false;
  const x = a.doc;
  const y = b.doc;
  if (x.cancelStage !== y.cancelStage || x.cancelScope !== y.cancelScope) return false;
  if (x.documentId !== y.documentId || x.noPlatformId !== y.noPlatformId) return false;
  if (x.lines.length !== y.lines.length) return false;
  return x.lines.every((line, i) => {
    const other = y.lines[i];
    return other !== undefined && sameLine(line, other);
  });
}

/** 动过：和照原来那条填好的样子不同（改回去的不算）。 */
export function correctionTouched(state: CorrectionState): boolean {
  return !sameCorrectionDraft(state.draft, state.prefilled);
}

/** 离开前要不要问（用 api/manualEvents.ts 的离开提醒）：提交中或结果未知、动过的问；没动过的不问，成功之后不问。 */
export function correctionLeaveAsk(state: CorrectionState, succeeded: boolean): LeaveAsk | null {
  return leaveAsk({ filled: correctionTouched(state), submission: state.submission, succeeded });
}

// --- 十二、成功后带到订单详情的那一句 ---

/** 200 的 data 里要记下的几项：详情重读之后才按重读的列表找序号、拼出那一句。 */
export interface CorrectedResult {
  readonly result: string | null;
  readonly resultCode: string | null;
  /** 新事件的 event_row_id；回答里没有为 null。 */
  readonly eventRowId: string | null;
  readonly replayed: boolean;
}

/** 成功的回答；别的为 null。 */
export function correctedResult(answer: Answer): CorrectedResult | null {
  if (answer.kind !== "success") return null;
  const data: Record<string, unknown> = isRecord(answer.data) ? answer.data : {};
  return {
    result: isText(data.result) ? data.result : null,
    resultCode: isText(data.result_code) ? data.result_code : null,
    eventRowId: isText(data.event_row_id) ? data.event_row_id : null,
    replayed: answer.replayed,
  };
}

// 改正成功后带到订单详情的那一句：只在内存里，订单页打开时取走，只在同一张订单显示；刷新就没有了。
let corrected: { readonly platformOrderRowId: string; readonly result: CorrectedResult } | null = null;

export function keepCorrected(platformOrderRowId: string, result: CorrectedResult): void {
  corrected = { platformOrderRowId, result };
}

/** 看一眼（不取走）：只有同一张订单才给。 */
export function peekCorrected(platformOrderRowId: string): CorrectedResult | null {
  return corrected !== null && corrected.platformOrderRowId === platformOrderRowId ? corrected.result : null;
}

/** 取走：不管是不是这张订单都清掉；同一张才返回。 */
export function takeCorrected(platformOrderRowId: string): CorrectedResult | null {
  const result = peekCorrected(platformOrderRowId);
  corrected = null;
  return result;
}

export interface CorrectedView {
  readonly notice: CorrectionNotice;
  /** 新事件在重读的列表里的序号；找不到为 null（不给看第 n 条）。 */
  readonly seq: number | null;
}

/** 详情页上那一句：序号用新事件的 event_row_id 在（重读的）订单的经过里找。 */
export function correctedView(result: CorrectedResult, order: Pick<OrderDetail, "stage" | "events">): CorrectedView {
  const id = result.eventRowId;
  const index = id === null ? -1 : order.events.findIndex((event) => event.eventRowId === id);
  const seq = index < 0 ? null : index + 1;
  return {
    notice: correctionNotice(result.result, result.resultCode, order.stage, id, seq, result.replayed),
    seq,
  };
}

// --- 十三、already_corrected 之后看第几条 ---

export const VIEW_CORRECTOR: Text = { zh: "看改正它的那一条", en: "View the entry that amended it" };

/** 改正它的那一条：在重读的经过里找到写看第 n 条，找不到（或还没读到）写看改正它的那一条。 */
export function correctorLinkText(correctedBy: string | null, events: readonly OrderEvent[] | null): Text {
  if (correctedBy === null || events === null) return VIEW_CORRECTOR;
  const index = events.findIndex((event) => event.eventRowId === correctedBy);
  return index < 0 ? VIEW_CORRECTOR : viewEntryText(index + 1);
}
