// 经过里的改正事件（docs/ADMIN_FRONTEND.md 第 2.5 节“详情页上的标记”，契约 §5.10；CORE-TASK-164）：
// 事件按 `corrects_event_row_id` 连起来。序号是事件在接口给的列表里的位置，从 1 起。改正事件写改正的是第 n 条；
// 被改正的事件按改正它的那一条的 result 写已改正（attention 写改正过、第 n 条也没生效，用错误色，不能读成已经解决）。
// 指向的事件不在列表里时只写它的 ID。第 n 条是页内链接：桌面的表格与手机的卡片各有一份 id（`eventAnchorId`）。
// 外观照 docs/design/admin-amend-models-ops/ 的 OrderAmend、OrderAmendPhone 与 AmendmentStates 的两格。

import type { Text } from "../lib/lang";
import { resultLabel, type OrderEvent } from "./platformOrders";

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
