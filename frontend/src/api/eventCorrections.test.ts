import { describe, expect, it } from "vitest";

import type { Answer } from "../lib/request";
import { resolve } from "../lib/router";
import { canAbandon, isLocked, sameKeyRetryOnly, type IdSource } from "../lib/submission";
import type { Sku } from "./catalog";
import {
  CANNOT_CORRECT,
  CHANGED_BADGE,
  CORRECTION_ORDER_NOT_FOUND,
  CORRECTION_REPLAYED,
  ENTRY_COLUMN,
  FLAG_STILL_ON,
  LINES_REFUSED,
  LINE_NOT_IN_ORDER,
  NO_ID_REFUSED,
  NO_PLATFORM_ID_VALUE,
  PAYLOAD_REFUSED,
  SAME_AS_ORIGINAL,
  TIME_LABEL,
  VIEW_CORRECTOR,
  addCorrectionLine,
  amendsText,
  backToCorrectionForm,
  canCorrect,
  changedCountText,
  checkCorrectionDuplicate,
  correctBlock,
  correctBlockText,
  correctedNote,
  correctedResult,
  correctedView,
  correctionAnswered,
  correctionComparison,
  correctionConflictReason,
  correctionControls,
  correctionDuplicateBlocked,
  correctionErrors,
  correctionFieldProblem,
  correctionHref,
  correctionLeaveAsk,
  correctionNotice,
  correctionRejection,
  correctionSuccess,
  correctionTarget,
  correctionTouched,
  correctionView,
  correctionsPath,
  correctorLinkText,
  correctsNote,
  discardCorrection,
  editCorrection,
  entryText,
  eventAnchorId,
  eventCorrections,
  hasCorrectable,
  keepCorrected,
  lineCodeOf,
  notAppliedText,
  numberedAction,
  openCorrection,
  orderLineHint,
  peekCorrected,
  prefillDocument,
  prefillTime,
  prepareCorrection,
  readCorrectionQuery,
  sameCorrectionDraft,
  shownCorrectionErrors,
  startCorrectionSubmit,
  submitTime,
  takeCorrected,
  toCorrectionReview,
  viewEntryText,
  type CompareValue,
  type CorrectFacts,
  type CorrectionDraft,
  type CorrectionNote,
  type CorrectionState,
  type CorrectionTarget,
} from "./eventCorrections";
import type { SkusResult } from "./listings";
import {
  PLATFORM_TIME_RANGE,
  documentIdRequired,
  emptyDocLine,
  removeDocLine,
  updateDocLine,
  withNoPlatformId,
  type DocLine,
} from "./manualEvents";
import type { OrderEvent, OrderLine } from "./platformOrders";

const TIME = "2026-12-30T01:40:02.000000Z";

function ev(id: string, overrides: Partial<OrderEvent> = {}): OrderEvent {
  return {
    eventRowId: id,
    action: "shipped",
    source: "webhook",
    payload: {},
    receivedAt: TIME,
    appliedAt: TIME,
    result: "applied",
    resultCode: null,
    correctsEventRowId: null,
    ...overrides,
  };
}

/** 一句标记拼成中文或英文，第 n 条照链接文字写。 */
function spell(note: CorrectionNote | null, lang: "zh" | "en"): string | null {
  if (note === null) return null;
  if (note.kind === "id") return `${note.label[lang]}${note.eventRowId}`;
  return `${note.before[lang]}${entryText(note.target)[lang]}${note.after[lang]}`;
}

describe("序号与页内链接的 id", () => {
  it("序号从 1 起，照接口给的顺序", () => {
    const rows = eventCorrections([ev("pev_a"), ev("pev_b"), ev("pev_c")]);
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3]);
    expect(rows.every((row) => row.corrects === null && row.correctedBy === null)).toBe(true);
    expect(eventCorrections([])).toEqual([]);
  });

  it("表格与卡片的 id 不同", () => {
    expect(eventAnchorId("table", 3)).not.toBe(eventAnchorId("card", 3));
    expect(eventAnchorId("table", 3)).not.toBe(eventAnchorId("table", 4));
  });

  it("列名、链接文字与手机上动作前面的序号中英都有", () => {
    expect(ENTRY_COLUMN).toEqual({ zh: "第几条", en: "Entry" });
    expect(entryText(5)).toEqual({ zh: "第 5 条", en: "entry 5" });
    expect(numberedAction(3, { zh: "交运", en: "Dispatch" })).toEqual({ zh: "3. 交运", en: "3. Dispatch" });
  });
});

describe("改正事件与被改正的事件", () => {
  it("改正事件指到第 n 条", () => {
    const rows = eventCorrections([
      ev("pev_1"),
      ev("pev_2"),
      ev("pev_3", { result: "attention" }),
      ev("pev_4"),
      ev("pev_5", { correctsEventRowId: "pev_3" }),
    ]);
    expect(rows[4]?.corrects).toEqual({
      kind: "link",
      before: { zh: "改正的是", en: "Amends " },
      target: 3,
      after: { zh: "", en: "" },
      alert: false,
    });
    expect(spell(rows[4]?.corrects ?? null, "zh")).toBe("改正的是第 3 条");
    expect(spell(rows[4]?.corrects ?? null, "en")).toBe("Amends entry 3");
    expect(rows[4]?.correctedBy).toBeNull();
    expect(rows[2]?.corrects).toBeNull();
    expect(rows[2]?.correctedBy?.kind).toBe("link");
    expect(rows[0]?.correctedBy).toBeNull();
  });

  it("改正的那一条是 applied：已改正，见第 n 条（已处理）", () => {
    const rows = eventCorrections([ev("pev_1", { result: "attention" }), ev("pev_2", { correctsEventRowId: "pev_1", result: "applied" })]);
    const note = rows[0]?.correctedBy ?? null;
    expect(spell(note, "zh")).toBe("已改正，见第 2 条（已处理）");
    expect(spell(note, "en")).toBe("Amended by entry 2 (applied)");
    expect(note?.kind === "link" && note.alert).toBe(false);
  });

  it("改正的那一条是 ignored：已改正，见第 n 条（不用处理）", () => {
    const note = correctedNote(2, "ignored");
    expect(spell(note, "zh")).toBe("已改正，见第 2 条（不用处理）");
    expect(spell(note, "en")).toBe("Amended by entry 2 (no action needed)");
    expect(note.kind === "link" && note.alert).toBe(false);
  });

  it("改正的那一条是 attention：改正过，第 n 条也没生效，用错误色，和已改正不同", () => {
    const note = correctedNote(6, "attention");
    expect(spell(note, "zh")).toBe("改正过，第 6 条也没生效");
    expect(spell(note, "en")).toBe("Amended, but entry 6 was not applied either");
    expect(note.kind === "link" && note.alert).toBe(true);
    const applied = correctedNote(6, "applied");
    for (const lang of ["zh", "en"] as const) {
      expect(spell(note, lang)).not.toBe(spell(applied, lang));
      expect(spell(note, lang)).not.toContain(lang === "zh" ? "已改正" : "Amended by");
    }
  });

  it("改正的那一条是别的值：已改正，见第 n 条，后面照结果的名称写", () => {
    expect(spell(correctedNote(4, "held"), "zh")).toBe("已改正，见第 4 条，待处理");
    expect(spell(correctedNote(4, "held"), "en")).toBe("Amended by entry 4, held");
    expect(spell(correctedNote(4, null), "zh")).toBe("已改正，见第 4 条，等待处理");
    expect(spell(correctedNote(4, null), "en")).toBe("Amended by entry 4, waiting to be processed");
    expect(spell(correctedNote(4, "odd_value"), "zh")).toBe("已改正，见第 4 条，odd_value");
    expect(spell(correctedNote(4, "odd_value"), "en")).toBe("Amended by entry 4, odd_value");
    const pending = correctedNote(4, null);
    expect(pending.kind === "link" && pending.alert).toBe(false);
  });

  it("一串改正：第 4 条由第 6 条改正、第 6 条又由第 8 条改正", () => {
    const events = [
      ev("pev_1", { action: "created" }),
      ev("pev_2", { action: "ready_to_ship" }),
      ev("pev_3"),
      ev("pev_4", { action: "cancelled", result: "attention" }),
      ev("pev_5"),
      ev("pev_6", { action: "cancelled", result: "attention", source: "manual", correctsEventRowId: "pev_4" }),
      ev("pev_7"),
      ev("pev_8", { action: "cancelled", result: "applied", source: "manual", correctsEventRowId: "pev_6" }),
    ];
    const rows = eventCorrections(events);
    expect(spell(rows[3]?.correctedBy ?? null, "zh")).toBe("改正过，第 6 条也没生效");
    expect(rows[3]?.corrects).toBeNull();
    expect(spell(rows[5]?.corrects ?? null, "zh")).toBe("改正的是第 4 条");
    expect(spell(rows[5]?.correctedBy ?? null, "zh")).toBe("已改正，见第 8 条（已处理）");
    expect(spell(rows[7]?.corrects ?? null, "zh")).toBe("改正的是第 6 条");
    expect(rows[7]?.correctedBy).toBeNull();
    for (const index of [0, 1, 2, 4, 6]) {
      expect(rows[index]?.corrects).toBeNull();
      expect(rows[index]?.correctedBy).toBeNull();
    }
  });

  it("指向的事件不在列表里：只给 ID，没有链接", () => {
    const rows = eventCorrections([ev("pev_1"), ev("pev_2", { correctsEventRowId: "pev_01JGB7X2M5" })]);
    expect(rows[1]?.corrects).toEqual({
      kind: "id",
      label: { zh: "改正的那一条：", en: "Entry it amends: " },
      eventRowId: "pev_01JGB7X2M5",
    });
    expect(spell(rows[1]?.corrects ?? null, "en")).toBe("Entry it amends: pev_01JGB7X2M5");
    expect(rows[0]?.correctedBy).toBeNull();
    expect(correctsNote(null, "pev_x").kind).toBe("id");
  });
});

// ======================================================================================
// 改正事件的规则（CORE-TASK-185）
// ======================================================================================

const ORDER_ROW = "por_01JGB7X2M5Q8R3T6V9W2Y4Z7AB";

function facts(events: readonly OrderEvent[], overrides: Partial<CorrectFacts> = {}): CorrectFacts {
  return { stage: "committed", attention: "cancel_exceeds_remaining", events, ...overrides };
}

function counter(): IdSource {
  let n = 0;
  return {
    key: () => {
      n += 1;
      return `adm:K${String(n)}`;
    },
    ref: () => "unused",
  };
}

function success(data: unknown, replayed = false): Answer {
  return { kind: "success", status: 200, data, requestId: "req_ok", replayed };
}

function business(status: number, code: string, details: unknown = null): Answer {
  return {
    kind: "business",
    status,
    error: { code, message: "rejected", retryable: false, details },
    requestId: "req_b",
    replayed: false,
  };
}

const NOT_APPLIED: Answer = {
  kind: "notApplied",
  status: 503,
  code: "UNAVAILABLE",
  error: { code: "UNAVAILABLE", message: "unavailable", retryable: true, details: null },
  requestId: "req_503",
  retryAfterSeconds: null,
};

const UNKNOWN: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };

const CANCEL_PAYLOAD = {
  refund_id: "RF20931187",
  lines: [{ platform_line_id: "2", quantity: 2, cancelled_total: 2 }],
  platform_time: "2026-12-30T01:08:15Z",
};

const SHIPPED_PAYLOAD = {
  package_id: "PK7781203",
  lines: [
    { platform_line_id: "1", quantity: 2 },
    { platform_line_id: "3", quantity: 1 },
  ],
  platform_time: "2026-12-29T02:05:42.123456Z",
};

const RETURN_PAYLOAD = {
  return_id: "RT55120387",
  lines: [{ platform_line_id: "1", sellable_quantity: 1, unsellable_quantity: 0 }],
};

function target(action: CorrectionTarget["action"], payload: unknown): CorrectionTarget {
  return { eventRowId: "pev_01JGB7X2M5Q8R3T6V9W2Y4Z7AC", action, payload };
}

function edited(state: CorrectionState, change: (draft: CorrectionDraft) => CorrectionDraft, ids: IdSource): CorrectionState {
  return editCorrection(state, change(state.draft), ids);
}

function setLine(draft: CorrectionDraft, index: number, change: Partial<Omit<DocLine, "key">>): CorrectionDraft {
  const key = draft.doc.lines[index]?.key ?? -1;
  return { ...draft, doc: updateDocLine(draft.doc, key, change) };
}

function inReview(state: CorrectionState, manualMode = false): CorrectionState {
  const review = toCorrectionReview(state, manualMode);
  expect(review.stage).toBe("review");
  return review;
}

function submitted(state: CorrectionState): CorrectionState {
  const next = startCorrectionSubmit(state);
  if (next === null) throw new Error("没能发出");
  return next;
}

function show(value: CompareValue | undefined, lang: "zh" | "en"): string {
  if (value === undefined) return "(none)";
  return value.kind === "id" ? value.id : value.text[lang];
}

describe("能不能改正", () => {
  const events = [
    ev("pev_1", { action: "created" }),
    ev("pev_2", { action: "ready_to_ship" }),
    ev("pev_3", { action: "shipped", result: "attention" }),
    ev("pev_4", { action: "cancelled", result: "attention" }),
    ev("pev_5", { action: "return_received", result: "attention" }),
  ];

  it("三种动作没生效、订单已确认且有标记、没有改正过：能改正", () => {
    for (const id of ["pev_3", "pev_4", "pev_5"]) {
      expect(correctBlock(facts(events), id)).toBeNull();
      expect(canCorrect(facts(events), id)).toBe(true);
    }
  });

  it("stage 不是 committed：写现在的阶段；先于别的原因", () => {
    expect(correctBlock(facts(events, { stage: "held" }), "pev_3")).toEqual({ kind: "notCommitted", stage: "held" });
    expect(correctBlock(facts(events, { stage: "cancelled", attention: null }), "pev_x")?.kind).toBe("notCommitted");
  });

  it("attention 为空：标记已清除", () => {
    expect(correctBlock(facts(events, { attention: null }), "pev_3")).toEqual({ kind: "attentionCleared" });
    expect(correctBlock(facts(events, { attention: "" }), "pev_3")).toEqual({ kind: "attentionCleared" });
  });

  it("result 不是 attention、动作为 created 或 ready_to_ship、不在这张单里：不能改正", () => {
    const more = [
      ...events,
      ev("pev_6", { action: "shipped", result: "applied" }),
      ev("pev_7", { action: "cancelled", result: null }),
      ev("pev_8", { action: "created", result: "attention" }),
      ev("pev_9", { action: "ready_to_ship", result: "attention" }),
    ];
    for (const id of ["pev_6", "pev_7", "pev_8", "pev_9", "pev_elsewhere"]) {
      expect(correctBlock(facts(more), id)).toEqual({ kind: "notCorrectable" });
      expect(canCorrect(facts(more), id)).toBe(false);
    }
  });

  it("已有事件指向它：带那一条的序号；改正事件自己没生效时它可以改正、原来那一条不可以", () => {
    const chain = [
      ...events,
      ev("pev_6", { action: "cancelled", result: "attention", source: "manual", correctsEventRowId: "pev_4" }),
    ];
    expect(correctBlock(facts(chain), "pev_4")).toEqual({ kind: "alreadyCorrected", seq: 6, eventRowId: "pev_6" });
    expect(correctBlock(facts(chain), "pev_6")).toBeNull();
    const applied = [...events, ev("pev_6", { action: "cancelled", result: "applied", correctsEventRowId: "pev_4" })];
    expect(correctBlock(facts(applied), "pev_6")).toEqual({ kind: "notCorrectable" });
  });

  it("每个原因一句，中英都有（AmendmentStates）", () => {
    const already = correctBlockText({ kind: "alreadyCorrected", seq: 5, eventRowId: "pev_5" });
    expect(already.title).toEqual(CANNOT_CORRECT);
    expect(already.title).toEqual({ zh: "这一条不能改正", en: "This entry cannot be amended" });
    expect(already.detail).toEqual({ zh: "这一条已经改正过，见第 5 条。", en: "It has already been amended. See entry 5." });
    expect(correctBlockText({ kind: "attentionCleared" }).detail).toEqual({
      zh: "这张单的标记已经清除。",
      en: "The flag on this order has been cleared.",
    });
    expect(correctBlockText({ kind: "notCorrectable" }).detail).toEqual({
      zh: "只有没生效的取消、交运、退货验收才能改正。",
      en: "Only cancellations, dispatches and returns that were not applied can be amended.",
    });
    expect(correctBlockText({ kind: "notCommitted", stage: "cancelled" }).detail).toEqual({
      zh: "这张单现在不是已确认。",
      en: "This order is not confirmed now.",
    });
  });

  it("被改正的那一条：只有取消、交运、退货验收有", () => {
    expect(correctionTarget(ev("pev_4", { action: "cancelled", payload: CANCEL_PAYLOAD }))).toEqual({
      eventRowId: "pev_4",
      action: "cancelled",
      payload: CANCEL_PAYLOAD,
    });
    expect(correctionTarget(ev("pev_2", { action: "ready_to_ship" }))).toBeNull();
  });
});

describe("预填与原样拼回", () => {
  it("取消：已扣库存的那一种，不改再拼回与原来相同", () => {
    const state = openCorrection(target("cancelled", CANCEL_PAYLOAD), counter());
    expect(state.draft.doc).toEqual({
      cancelStage: "deducted",
      cancelScope: "whole",
      documentId: "RF20931187",
      noPlatformId: false,
      lines: [{ ...emptyDocLine(1), lineId: "2", quantity: "2", cancelledTotal: "2" }],
    });
    expect(state.draft.platformTime).toBe("2026-12-30T09:08");
    const result = prepareCorrection(state, false);
    expect(result.kind === "ready" && result.prepared.body.payload).toEqual(CANCEL_PAYLOAD);
  });

  it("交运：两行，带小数秒的时间原样带回", () => {
    const result = prepareCorrection(openCorrection(target("shipped", SHIPPED_PAYLOAD), counter()), false);
    expect(result.kind === "ready" && result.prepared.body.payload).toEqual(SHIPPED_PAYLOAD);
  });

  it("退货验收：没有时间的不带这一键", () => {
    const state = openCorrection(target("return_received", RETURN_PAYLOAD), counter());
    expect(state.draft.doc.lines).toEqual([{ ...emptyDocLine(1), lineId: "1", sellable: "1", unsellable: "0" }]);
    expect(state.draft.platformTime).toBe("");
    const result = prepareCorrection(state, false);
    expect(result.kind === "ready" && result.prepared.body.payload).toEqual(RETURN_PAYLOAD);
  });

  it("扣库存之前被拒的取消，没有行：给一个空行，退款 ID 留空，不替管理员勾平台没有给 ID", () => {
    for (const payload of [{}, { platform_time: "2026-12-30T01:08:15Z" }, { lines: [] }]) {
      const doc = prefillDocument("cancelled", payload);
      expect(doc.lines).toEqual([emptyDocLine(1)]);
      expect(doc.documentId).toBe("");
      expect(doc.noPlatformId).toBe(false);
      expect(doc.cancelStage).toBe("deducted");
    }
  });

  it("有行但没有这次取消、没有退款 ID 的取消：有什么填什么，缺的留空", () => {
    const doc = prefillDocument("cancelled", { lines: [{ platform_line_id: "2", cancelled_total: 1 }] });
    expect(doc.documentId).toBe("");
    expect(doc.lines).toEqual([{ ...emptyDocLine(1), lineId: "2", quantity: "", cancelledTotal: "1" }]);
    // 没填好不能提交，提示用现有函数的文字。
    const state = openCorrection(target("cancelled", { lines: [{ platform_line_id: "2", cancelled_total: 1 }] }), counter());
    const errors = correctionErrors(state.target, state.draft, false);
    expect(errors.document.documentId).toEqual(documentIdRequired("cancelled", false));
    expect(errors.document.lines[0]?.quantity).toEqual({ zh: "填 1 到 1000000 的整数", en: "Enter a whole number from 1 to 1000000" });
    expect(toCorrectionReview(state, false).stage).toBe("form");
  });

  it("表单认不得的键不带过去", () => {
    const payload = {
      refund_id: "RF1",
      note: "x",
      lines: [{ platform_line_id: "2", quantity: 1, cancelled_total: 1, sku: "DEMO" }],
      extra: { a: 1 },
    };
    const result = prepareCorrection(openCorrection(target("cancelled", payload), counter()), false);
    expect(result.kind === "ready" && result.prepared.body.payload).toEqual({
      refund_id: "RF1",
      lines: [{ platform_line_id: "2", quantity: 1, cancelled_total: 1 }],
    });
  });

  it("payload 认不出的当作全空；件数不是整数的留空", () => {
    for (const payload of [null, "x", [1, 2], 3]) {
      const doc = prefillDocument("shipped", payload);
      expect(doc.documentId).toBe("");
      expect(doc.lines).toEqual([emptyDocLine(1)]);
      expect(prefillTime(payload)).toBe("");
    }
    const odd = prefillDocument("shipped", { package_id: 7, lines: [{ platform_line_id: 1, quantity: "2" }, "bad", { quantity: 1.5 }] });
    expect(odd.documentId).toBe("");
    expect(odd.lines).toEqual([emptyDocLine(1), emptyDocLine(2), emptyDocLine(3)]);
  });
});

describe("发生时间", () => {
  it("没动过：与原文逐字相同（含秒与小数）", () => {
    expect(submitTime(CANCEL_PAYLOAD, "2026-12-30T09:08")).toEqual({ kind: "keep", text: "2026-12-30T01:08:15Z" });
    expect(submitTime(SHIPPED_PAYLOAD, prefillTime(SHIPPED_PAYLOAD))).toEqual({
      kind: "keep",
      text: "2026-12-29T02:05:42.123456Z",
    });
  });

  it("改了：带 Z 的 UTC 文本", () => {
    expect(submitTime(CANCEL_PAYLOAD, "2026-12-30T10:05")).toEqual({ kind: "new", utc: "2026-12-30T02:05:00Z" });
    const state = edited(openCorrection(target("cancelled", CANCEL_PAYLOAD), counter()), (d) => ({ ...d, platformTime: "2026-12-30T10:05" }), counter());
    const result = prepareCorrection(state, false);
    expect(result.kind === "ready" && result.prepared.body.payload.platform_time).toBe("2026-12-30T02:05:00Z");
  });

  it("清空：不带这一键", () => {
    expect(submitTime(CANCEL_PAYLOAD, "")).toEqual({ kind: "none" });
    const state = edited(openCorrection(target("cancelled", CANCEL_PAYLOAD), counter()), (d) => ({ ...d, platformTime: "" }), counter());
    const result = prepareCorrection(state, false);
    expect(result.kind).toBe("ready");
    expect(result.kind === "ready" && "platform_time" in result.prepared.body.payload).toBe(false);
  });

  it("原文认不出的：输入框空着，提交时带回原文，填了新的才换掉", () => {
    const payload = { ...CANCEL_PAYLOAD, platform_time: "2026-12-30 09:08" };
    expect(prefillTime(payload)).toBe("");
    expect(submitTime(payload, "")).toEqual({ kind: "keep", text: "2026-12-30 09:08" });
    expect(submitTime(payload, "  ")).toEqual({ kind: "keep", text: "2026-12-30 09:08" });
    expect(submitTime(payload, "2026-12-30T09:08")).toEqual({ kind: "new", utc: "2026-12-30T01:08:00Z" });
  });

  it("原来没有、也没填：不带；改成的认不出：挡下", () => {
    expect(submitTime(RETURN_PAYLOAD, "")).toEqual({ kind: "none" });
    const state = edited(openCorrection(target("cancelled", CANCEL_PAYLOAD), counter()), (d) => ({ ...d, platformTime: "1999-12-31T23:00" }), counter());
    expect(correctionErrors(state.target, state.draft, false).platformTime).toEqual(PLATFORM_TIME_RANGE);
    expect(prepareCorrection(state, false).kind).toBe("invalid");
  });
});

describe("行 ID 下面的提醒", () => {
  const lines: OrderLine[] = [
    {
      platformLineId: "2",
      platformItemId: "1729",
      platformModelId: "-",
      skuId: "sku_mug",
      quantity: 1,
      cancelledQty: 0,
      quotaTaken: 1,
      quotaReturned: 0,
      knownDiscrepancy: false,
    },
    {
      platformLineId: "5",
      platformItemId: "1730",
      platformModelId: "-",
      skuId: null,
      quantity: 3,
      cancelledQty: 1,
      quotaTaken: 3,
      quotaReturned: 0,
      knownDiscrepancy: false,
    },
  ];
  const codes: SkusResult = { kind: "ok", skus: new Map([["sku_mug", { skuCode: "DEMO-MUG-WHT" } as Sku]]) };

  it("在的写 SKU 编码、买了几件、已取消几件；不在的只提醒；没填的不写", () => {
    expect(orderLineHint(" 2 ", lines, codes)).toEqual({
      zh: "DEMO-MUG-WHT，买了 1 件，已取消 0 件",
      en: "DEMO-MUG-WHT, 1 ordered, 0 cancelled",
    });
    expect(orderLineHint("2", lines, null)?.zh).toBe("sku_mug，买了 1 件，已取消 0 件");
    expect(orderLineHint("5", lines, codes)?.en).toBe("Not linked to a SKU, 3 ordered, 1 cancelled");
    expect(orderLineHint("7", lines, codes)).toEqual(LINE_NOT_IN_ORDER);
    expect(LINE_NOT_IN_ORDER).toEqual({ zh: "订单里没有这一行，再核对一遍", en: "The order has no such line. Check again" });
    expect(orderLineHint("  ", lines, codes)).toBeNull();
  });

  it("比较里括号里的 SKU 编码：有这一行、挂了 SKU、读到编码才有", () => {
    const codeOf = lineCodeOf(lines, codes);
    expect(codeOf("2")).toBe("DEMO-MUG-WHT");
    expect(codeOf("5")).toBeNull();
    expect(codeOf("7")).toBeNull();
    expect(lineCodeOf(lines, null)("2")).toBeNull();
  });

  it("行 ID 不在订单里、件数超过这一行：都不挡", () => {
    const state = edited(
      openCorrection(target("cancelled", CANCEL_PAYLOAD), counter()),
      (d) => setLine(d, 0, { lineId: "7", quantity: "9", cancelledTotal: "9" }),
      counter(),
    );
    expect(toCorrectionReview(state, false).stage).toBe("review");
  });
});

describe("比较", () => {
  it("一项都没改：改了 0 项，写和原来的一模一样，仍然可以提交", () => {
    const review = inReview(openCorrection(target("cancelled", CANCEL_PAYLOAD), counter()));
    const comparison = correctionComparison(review, (id) => (id === "2" ? "DEMO-MUG-WHT" : null));
    expect(comparison?.changed).toBe(0);
    expect(comparison?.items.map((item) => item.label.zh)).toEqual([
      "退款 ID",
      "平台上的发生时间（UTC+8）",
      "第 1 行：平台行 ID",
      "第 1 行：这次取消",
      "第 1 行：这一行累计已取消",
    ]);
    expect(comparison?.items.map((item) => item.label.en)).toEqual([
      "Refund ID",
      "Time on the platform (UTC+8)",
      "Row 1: platform line ID",
      "Row 1: cancelled this time",
      "Row 1: total cancelled on this line",
    ]);
    expect(comparison?.items[0]?.before).toEqual({ kind: "id", id: "RF20931187" });
    expect(show(comparison?.items[1]?.before, "zh")).toBe("2026-12-30 09:08:15");
    expect(show(comparison?.items[1]?.after, "zh")).toBe("2026-12-30 09:08:15");
    expect(show(comparison?.items[2]?.after, "zh")).toBe("2（DEMO-MUG-WHT）");
    expect(show(comparison?.items[2]?.after, "en")).toBe("2 (DEMO-MUG-WHT)");
    expect(show(comparison?.items[3]?.before, "en")).toBe("2 units");
    expect(SAME_AS_ORIGINAL.title).toEqual({ zh: "和原来的一模一样", en: "Same as the original" });
    expect(startCorrectionSubmit(review)).not.toBeNull();
  });

  it("改了件数：标出那两项，改了 2 项", () => {
    const ids = counter();
    const state = edited(
      openCorrection(target("cancelled", CANCEL_PAYLOAD), ids),
      (d) => setLine(d, 0, { quantity: "1", cancelledTotal: "1" }),
      ids,
    );
    const comparison = correctionComparison(inReview(state));
    expect(comparison?.changed).toBe(2);
    const changed = comparison?.items.filter((item) => item.changed).map((item) => item.label.zh);
    expect(changed).toEqual(["第 1 行：这次取消", "第 1 行：这一行累计已取消"]);
    expect(show(comparison?.items[3]?.after, "zh")).toBe("1 件");
    expect(show(comparison?.items[3]?.after, "en")).toBe("1 unit");
    expect(changedCountText(2)).toEqual({ zh: "改了 2 项", en: "2 items changed" });
    expect(changedCountText(1)).toEqual({ zh: "改了 1 项", en: "1 item changed" });
    expect(CHANGED_BADGE).toEqual({ zh: "改了", en: "Changed" });
  });

  it("删一行：改成的一边写减号", () => {
    const ids = counter();
    const opened = openCorrection(target("shipped", SHIPPED_PAYLOAD), ids);
    const state = edited(opened, (d) => ({ ...d, doc: removeDocLine(d.doc, d.doc.lines[1]?.key ?? -1) }), ids);
    const comparison = correctionComparison(inReview(state));
    const row2 = comparison?.items.filter((item) => item.label.zh.startsWith("第 2 行"));
    expect(row2?.map((item) => show(item.before, "zh"))).toEqual(["3", "1 件"]);
    expect(row2?.map((item) => show(item.after, "zh"))).toEqual(["-", "-"]);
    expect(row2?.every((item) => item.changed)).toBe(true);
    expect(comparison?.changed).toBe(2);
    expect(comparison?.changed).toBe(comparison?.items.filter((item) => item.changed).length);
  });

  it("加一行：原来的一边写减号；删掉再加的行不当成原来那一行", () => {
    const ids = counter();
    const opened = openCorrection(target("shipped", SHIPPED_PAYLOAD), ids);
    const removed = edited(opened, (d) => ({ ...d, doc: removeDocLine(d.doc, d.doc.lines[1]?.key ?? -1) }), ids);
    const added = edited(removed, (d) => addCorrectionLine(d, removed.prefilled), ids);
    expect(added.draft.doc.lines.map((line) => line.key)).toEqual([1, 3]);
    const state = edited(added, (d) => setLine(d, 1, { lineId: "4", quantity: "1" }), ids);
    const comparison = correctionComparison(inReview(state));
    expect(comparison?.items.map((item) => item.label.zh)).toEqual([
      "包裹 ID",
      "平台上的发生时间（UTC+8）",
      "第 1 行：平台行 ID",
      "第 1 行：这个包裹里的件数",
      "第 2 行：平台行 ID",
      "第 2 行：这个包裹里的件数",
      "第 3 行：平台行 ID",
      "第 3 行：这个包裹里的件数",
    ]);
    const row3 = comparison?.items.slice(6) ?? [];
    expect(row3.map((item) => show(item.before, "en"))).toEqual(["-", "-"]);
    expect(row3.map((item) => show(item.after, "en"))).toEqual(["4", "1 unit"]);
    expect(comparison?.changed).toBe(4);
    expect(comparison?.changed).toBe(comparison?.items.filter((item) => item.changed).length);
  });

  it("原来没有单据 ID：写平台没有给 ID；勾了平台没有给 ID 的同样写、不算改了；填了 ID 算改了", () => {
    const payload = { lines: [{ platform_line_id: "1", quantity: 2 }] };
    const ids = counter();
    const opened = openCorrection(target("shipped", payload), ids);
    const ticked = edited(opened, (d) => ({ ...d, doc: withNoPlatformId(d.doc, true) }), ids);
    const sameReview = inReview(ticked, true);
    const same = correctionComparison(sameReview);
    expect(same?.items[0]?.before).toEqual({ kind: "text", text: NO_PLATFORM_ID_VALUE });
    expect(same?.items[0]?.after).toEqual({ kind: "text", text: NO_PLATFORM_ID_VALUE });
    expect(show(same?.items[1]?.before, "zh")).toBe("-");
    expect(same?.changed).toBe(0);
    expect(sameReview.prepared?.body.no_platform_id).toBe(true);

    const filled = edited(opened, (d) => ({ ...d, doc: { ...d.doc, documentId: " PK9 " } }), ids);
    const changed = correctionComparison(inReview(filled));
    expect(changed?.items[0]?.after).toEqual({ kind: "id", id: "PK9" });
    expect(changed?.items[0]?.changed).toBe(true);
    expect(changed?.changed).toBe(1);
  });

  it("时间：换不了的照原文写，改了的标出", () => {
    const payload = { ...CANCEL_PAYLOAD, platform_time: "2026-12-30 09:08" };
    const ids = counter();
    const opened = openCorrection(target("cancelled", payload), ids);
    const kept = correctionComparison(inReview(opened));
    expect(show(kept?.items[1]?.before, "zh")).toBe("2026-12-30 09:08");
    expect(kept?.items[1]?.changed).toBe(false);
    const changed = correctionComparison(inReview(edited(opened, (d) => ({ ...d, platformTime: "2026-12-30T10:05" }), ids)));
    expect(show(changed?.items[1]?.after, "en")).toBe("2026-12-30 10:05:00");
    expect(changed?.items[1]?.label).toEqual(TIME_LABEL);
    expect(changed?.items[1]?.changed).toBe(true);
  });
});

describe("提交键与正文", () => {
  it("正文只有四个键；两个勾选项为假时省略", () => {
    const review = inReview(openCorrection(target("cancelled", CANCEL_PAYLOAD), counter()));
    const body = review.prepared?.body;
    expect(Object.keys(body ?? {}).sort()).toEqual(["corrects_event_row_id", "payload"]);
    expect(body?.corrects_event_row_id).toBe("pev_01JGB7X2M5Q8R3T6V9W2Y4Z7AC");
    expect(correctionsPath(ORDER_ROW)).toBe(`/api/v1/admin/platform-orders/${ORDER_ROW}/corrections`);
  });

  it("返回修改：键不变；没交过的改了内容也不换", () => {
    const ids = counter();
    const review = inReview(openCorrection(target("cancelled", CANCEL_PAYLOAD), ids));
    expect(review.submission.key).toBe("adm:K1");
    const back = backToCorrectionForm(review);
    expect(back.stage).toBe("form");
    expect(back.submission.key).toBe("adm:K1");
    const changed = edited(back, (d) => setLine(d, 0, { quantity: "1", cancelledTotal: "1" }), ids);
    expect(changed.submission.key).toBe("adm:K1");
  });

  it("键交出去过（503 没有生效）之后改了内容：换新键", () => {
    const ids = counter();
    const sent = submitted(inReview(openCorrection(target("cancelled", CANCEL_PAYLOAD), ids)));
    const after = correctionAnswered(sent, NOT_APPLIED, ids);
    expect(after.submission.key).toBe("adm:K1");
    expect(after.stage).toBe("review");
    expect(after.rejection?.title).toEqual({ zh: "服务暂时不可用，没有改正", en: "Service unavailable. Nothing was amended." });
    expect(after.rejection?.requestId).toBe("req_503");
    const changed = edited(backToCorrectionForm(after), (d) => setLine(d, 0, { quantity: "1", cancelledTotal: "1" }), ids);
    expect(changed.submission.key).toBe("adm:K2");
  });

  it("结果未知：锁住，只许同键重试，没有放弃", () => {
    const ids = counter();
    const sent = submitted(inReview(openCorrection(target("cancelled", CANCEL_PAYLOAD), ids)));
    const unknown = correctionAnswered(sent, UNKNOWN, ids);
    expect(isLocked(unknown.submission)).toBe(true);
    expect(sameKeyRetryOnly(unknown.submission)).toBe(true);
    expect(canAbandon(unknown.submission)).toBe(false);
    expect(backToCorrectionForm(unknown)).toBe(unknown);
    expect(editCorrection(unknown, unknown.prefilled, ids)).toBe(unknown);
    expect(discardCorrection(unknown, ids)).toBe(unknown);
    expect(correctionControls(unknown)).toEqual({ busy: false, unknown: true, back: "hidden", discard: false });
    const retried = submitted(unknown);
    expect(retried.submission.key).toBe("adm:K1");
    expect(retried.prepared?.body).toEqual(unknown.prepared?.body);
  });

  it("得到确定的结果换新键", () => {
    for (const answer of [success({ result: "applied" }), business(409, "STATE_CONFLICT", { reason: "attention_cleared" })]) {
      const ids = counter();
      const sent = submitted(inReview(openCorrection(target("cancelled", CANCEL_PAYLOAD), ids)));
      const after = correctionAnswered(sent, answer, ids);
      expect(after.submission.key).toBe("adm:K2");
      expect(isLocked(after.submission)).toBe(false);
    }
  });

  it("POSSIBLE_DUPLICATE 后勾选已核对、不是重复再交：新键，confirm_possible_duplicate 为真", () => {
    const payload = { lines: [{ platform_line_id: "1", quantity: 2 }] };
    const ids = counter();
    const opened = openCorrection(target("shipped", payload), ids);
    const ticked = edited(opened, (d) => ({ ...d, doc: withNoPlatformId(d.doc, true) }), ids);
    const sent = submitted(inReview(ticked, true));
    expect(sent.submission.key).toBe("adm:K1");
    const dup = correctionAnswered(
      sent,
      business(409, "POSSIBLE_DUPLICATE", { events: [{ event_row_id: "pev_9", platform_time: "2026-12-29T02:05:00Z" }] }),
      ids,
    );
    expect(dup.duplicate).toEqual([{ eventRowId: "pev_9", platformTime: "2026-12-29T02:05:00Z" }]);
    expect(dup.rejection?.title).toEqual({
      zh: "可能重复：这张单已经登记过一次交运，平台没有给 ID",
      en: "Possible duplicate: a dispatch with no platform ID was already entered for this order",
    });
    expect(dup.rejection?.tone).toBe("warning");
    expect(correctionDuplicateBlocked(dup)).toBe(true);
    expect(startCorrectionSubmit(dup)).toBeNull();
    const again = submitted(checkCorrectionDuplicate(dup, true));
    expect(again.submission.key).toBe("adm:K2");
    expect(again.prepared?.body.confirm_possible_duplicate).toBe(true);
    expect(again.prepared?.body.no_platform_id).toBe(true);
    expect(Object.keys(again.prepared?.body ?? {}).sort()).toEqual([
      "confirm_possible_duplicate",
      "corrects_event_row_id",
      "no_platform_id",
      "payload",
    ]);
  });

  it("作废：恢复成预填的，留在表单上", () => {
    const ids = counter();
    const changed = edited(openCorrection(target("cancelled", CANCEL_PAYLOAD), ids), (d) => ({ ...d, platformTime: "" }), ids);
    const discarded = discardCorrection(inReview(changed), ids);
    expect(discarded.stage).toBe("form");
    expect(discarded.draft).toEqual(discarded.prefilled);
    expect(discarded.submission.key).toBe("adm:K1");
  });
});

describe("回答", () => {
  function orderData(eventIds: readonly string[]) {
    return {
      platform_order_row_id: ORDER_ROW,
      channel_id: "chn_01JGB7X2M5Q8R3T6V9W2Y4Z7AD",
      platform_order_id: "2612280H7J4N",
      order_ref: "tts:2612280H7J4N",
      stage: "committed",
      attention: "unknown_line",
      attention_code: null,
      ready_at: TIME,
      created_at: TIME,
      updated_at: TIME,
      lines: [],
      events: eventIds.map((id) => ({
        event_row_id: id,
        action: "cancelled",
        source: "manual",
        payload: {},
        received_at: TIME,
        applied_at: TIME,
        result: "attention",
        result_code: "unknown_line",
        corrects_event_row_id: null,
      })),
    };
  }

  it("applied：改正已处理，标记还在", () => {
    const done = correctionSuccess(success({ event_row_id: "pev_6", result: "applied", result_code: null, platform_order: orderData(["pev_4", "pev_5", "pev_6"]) }));
    expect(done?.notice).toEqual({
      tone: "success",
      title: { zh: "改正已处理", en: "Amendment applied" },
      detail: FLAG_STILL_ON,
      eventRowId: "pev_6",
      replayed: false,
    });
    expect(FLAG_STILL_ON).toEqual({
      zh: "标记还在。都处理好了，再点“清除标记”。",
      en: "The flag is still on. When everything is dealt with, choose “Clear flag”.",
    });
    expect(done?.order?.platformOrderRowId).toBe(ORDER_ROW);
    expect(viewEntryText(6)).toEqual({ zh: "看第 6 条", en: "View entry 6" });
  });

  it("ignored：不用处理、同样的内容之前已经生效过、库存没有再动", () => {
    const notice = correctionNotice("ignored", null, "committed", "pev_6", 6, false);
    expect(notice.tone).toBe("info");
    expect(notice.title).toEqual({ zh: "不用处理：同样的内容之前已经生效过", en: "No action needed: the same content was already applied" });
    expect(notice.detail).toEqual({
      zh: "库存没有再动。标记还在。都处理好了，再点“清除标记”。",
      en: "Stock did not change again. The flag is still on. When everything is dealt with, choose “Clear flag”.",
    });
  });

  it("attention：改正之后还是没生效加结果码的名称，在第 n 条上再点改正；序号按回答里的订单找", () => {
    const done = correctionSuccess(
      success({ event_row_id: "pev_6", result: "attention", result_code: "unknown_line", platform_order: orderData(["pev_4", "pev_5", "pev_6"]) }),
    );
    expect(done?.notice.tone).toBe("error");
    expect(done?.notice.title).toEqual({ zh: "改正之后还是没生效：行对不上", en: "Still not applied after the amendment: unknown line" });
    expect(done?.notice.detail).toEqual({
      zh: "在第 3 条上再点“改正”。标记还在。都处理好了，再点“清除标记”。",
      en: "Choose “Amend” on entry 3. The flag is still on. When everything is dealt with, choose “Clear flag”.",
    });
    const odd = correctionNotice("attention", "SOMETHING_NEW", "committed", null, null, false);
    expect(odd.title).toEqual({ zh: "改正之后还是没生效：SOMETHING_NEW", en: "Still not applied after the amendment: SOMETHING_NEW" });
    expect(odd.detail.zh.startsWith("在新的那一条上再点“改正”。")).toBe(true);
  });

  it("带重放标记的另写这次提交之前已成功；回答里没有订单时页面重读", () => {
    const done = correctionSuccess(success({ event_row_id: "pev_6", result: "applied" }, true));
    expect(done?.notice.replayed).toBe(true);
    expect(done?.order).toBeNull();
    expect(CORRECTION_REPLAYED).toEqual({
      zh: "这次提交之前已成功，显示的是当时的结果",
      en: "This submission had already succeeded. Showing that result.",
    });
    expect(correctionSuccess(UNKNOWN)).toBeNull();
  });
});

describe("被拒", () => {
  const ACTION = "cancelled" as const;

  it("STATE_CONFLICT 的五种原因：中英文字、请求编号与落点", () => {
    const cases = [
      {
        details: { reason: "not_committed", stage: "cancelled" },
        zh: "没有改正：这张单现在是已取消",
        en: "Not amended: this order is now cancelled",
        orderLink: true,
      },
      {
        details: { reason: "attention_cleared" },
        zh: "没有改正：标记刚刚被清除了",
        en: "Not amended: the flag was just cleared",
        orderLink: true,
      },
      {
        details: { reason: "already_corrected", corrected_by: "pev_5" },
        zh: "没有改正：这一条已经改正过了",
        en: "Not amended: this entry has already been amended",
        orderLink: false,
      },
      {
        details: { reason: "events_pending" },
        zh: "没有改正：这张单还有没处理完的事件",
        en: "Not amended: this order has events still being processed",
        orderLink: false,
      },
      {
        details: { reason: "not_correctable", event_row_id: "pev_4" },
        zh: "没有改正：这一条不能改正",
        en: "Not amended: this entry cannot be amended",
        orderLink: false,
      },
    ];
    for (const item of cases) {
      const rejection = correctionRejection(business(409, "STATE_CONFLICT", item.details), ACTION);
      expect(rejection?.title).toEqual({ zh: item.zh, en: item.en });
      expect(rejection?.requestId).toBe("req_b");
      expect(rejection?.orderLink).toBe(item.orderLink);
      expect(rejection?.tone).toBe("error");
    }
    const already = correctionRejection(business(409, "STATE_CONFLICT", { reason: "already_corrected", corrected_by: "pev_5" }), ACTION);
    expect(already?.correctedBy).toBe("pev_5");
    const pending = correctionRejection(business(409, "STATE_CONFLICT", { reason: "events_pending" }), ACTION);
    expect(pending?.detail).toEqual({ zh: "过几分钟再提交。", en: "Submit again in a few minutes." });
    const noStage = correctionRejection(business(409, "STATE_CONFLICT", { reason: "not_committed" }), ACTION);
    expect(noStage?.title.en).toBe("Not amended: this order is not confirmed now");
  });

  it("422 的六种 field：单据 ID 与平台没有给 ID 标到那一格，lines 标在各行上面，payload 写在表单上面", () => {
    const problem = (field: string, action: CorrectionTarget["action"] = ACTION) =>
      correctionFieldProblem({ code: "INVALID_REQUEST", message: "bad", retryable: false, details: { field } }, action, "req_422");
    expect(problem("refund_id")).toEqual({
      kind: "field",
      field: "documentId",
      text: { zh: "请填退款 ID，最多 128 个字符", en: "Enter the refund ID, up to 128 characters" },
      requestId: "req_422",
    });
    expect(problem("package_id", "shipped")).toEqual({
      kind: "field",
      field: "documentId",
      text: documentIdRequired("shipped", false),
      requestId: "req_422",
    });
    expect(problem("return_id", "return_received")).toEqual({
      kind: "field",
      field: "documentId",
      text: documentIdRequired("return_received", false),
      requestId: "req_422",
    });
    expect(problem("no_platform_id")).toEqual({ kind: "field", field: "noPlatformId", text: NO_ID_REFUSED, requestId: "req_422" });
    expect(problem("lines")).toEqual({ kind: "lines", text: LINES_REFUSED, requestId: "req_422" });
    expect(problem("payload")).toEqual({ kind: "payload", text: PAYLOAD_REFUSED, requestId: "req_422" });
    for (const text of [NO_ID_REFUSED, LINES_REFUSED, PAYLOAD_REFUSED]) {
      expect(text.zh).not.toBe("");
      expect(text.en).not.toBe("");
    }
    expect(problem("corrects_event_row_id")).toBeNull();
  });

  it("422 回到表单：标在格子上的改了内容就清掉，表单上面那句留着", () => {
    const ids = counter();
    const sent = submitted(inReview(openCorrection(target("cancelled", CANCEL_PAYLOAD), ids)));
    const refund = correctionAnswered(sent, business(422, "INVALID_REQUEST", { field: "refund_id" }), ids);
    expect(refund.stage).toBe("form");
    expect(refund.showErrors).toBe(true);
    expect(refund.rejection).toBeNull();
    expect(refund.submission.key).toBe("adm:K2");
    const shown = shownCorrectionErrors(refund, correctionErrors(refund.target, refund.draft, false));
    expect(shown?.documentId).toEqual(documentIdRequired("cancelled", false));
    expect(edited(refund, (d) => d, ids).formProblem).toBeNull();

    const payload = correctionAnswered(sent, business(422, "INVALID_REQUEST", { field: "payload" }), ids);
    expect(payload.formProblem?.kind).toBe("payload");
    expect(edited(payload, (d) => d, ids).formProblem?.kind).toBe("payload");

    const lines = correctionAnswered(sent, business(422, "INVALID_REQUEST", { field: "lines" }), ids);
    expect(lines.formProblem).toEqual({ kind: "lines", text: LINES_REFUSED, requestId: "req_b" });
  });

  it("422 别的 field：留在复核页，附 message 与 details 原文", () => {
    const rejection = correctionRejection(business(422, "INVALID_REQUEST", { field: "corrects_event_row_id" }), ACTION);
    expect(rejection?.title.zh).toBe("请求不合格：页面与服务端的检查规则不一致，请把请求编号报给开发");
    expect(rejection?.detail?.en).toBe('rejected {"field":"corrects_event_row_id"}');
    expect(rejection?.requestId).toBe("req_b");
  });

  it("PLATFORM_ORDER_NOT_FOUND：这张平台订单不存在，给回列表的链接；503 写原因、同键重试", () => {
    const missing = correctionRejection(business(404, "PLATFORM_ORDER_NOT_FOUND"), ACTION);
    expect(missing?.title).toEqual(CORRECTION_ORDER_NOT_FOUND);
    expect(missing?.title).toEqual({ zh: "没有改正：这张平台订单不存在", en: "Not amended: this platform order does not exist" });
    expect(missing?.ordersLink).toBe(true);
    const unavailable = correctionRejection(NOT_APPLIED, ACTION);
    expect(unavailable?.detail).toEqual({
      zh: "填的内容还在，可以用同一提交重试。",
      en: "Your entries are still here. You can retry the same submission.",
    });
    expect(correctionRejection(UNKNOWN, ACTION)).toBeNull();
  });

  it("可能重复的文字按动作写", () => {
    expect(correctionRejection(business(409, "POSSIBLE_DUPLICATE"), "cancelled")?.detail).toEqual({
      zh: "去卖家后台核对，确定不是同一笔退款再提交。",
      en: "Check the seller center and submit only if it is a different refund.",
    });
    expect(correctionRejection(business(409, "POSSIBLE_DUPLICATE"), "return_received")?.title.zh).toBe(
      "可能重复：这张单已经登记过一次退货验收，平台没有给 ID",
    );
  });

  it("STATE_CONFLICT 的原因：认得的五种照原样，别的为 null", () => {
    for (const reason of ["not_committed", "attention_cleared", "already_corrected", "events_pending", "not_correctable"]) {
      expect(correctionConflictReason(business(409, "STATE_CONFLICT", { reason }))).toBe(reason);
    }
    expect(correctionConflictReason(business(409, "STATE_CONFLICT", { reason: "weird" }))).toBeNull();
    expect(correctionConflictReason(business(409, "STATE_CONFLICT"))).toBeNull();
    expect(correctionConflictReason(business(409, "POSSIBLE_DUPLICATE", { reason: "already_corrected" }))).toBeNull();
    expect(correctionConflictReason(UNKNOWN)).toBeNull();
  });
});

// ======================================================================================
// 页面接线（CORE-TASK-186）
// ======================================================================================

const EVENT_ID = "pev_01JGB7X2M5Q8R3T6V9W2Y4Z7AC";

describe("改正页的地址与查询串", () => {
  it("路径里只有订单行 ID、对上改正页，查询串只有 event_row_id", () => {
    const href = correctionHref(ORDER_ROW, EVENT_ID);
    expect(href).toBe(`/admin/platform-orders/${ORDER_ROW}/corrections/new?event_row_id=${EVENT_ID}`);
    const at = href.indexOf("?");
    expect(resolve(href.slice(0, at))).toEqual({
      kind: "page",
      page: "platformOrderCorrectionNew",
      params: { platform_order_row_id: ORDER_ROW },
    });
    const search = href.slice(at);
    expect([...new URLSearchParams(search).keys()]).toEqual(["event_row_id"]);
    expect(readCorrectionQuery(search)).toBe(EVENT_ID);
  });

  it("没有、有两个、空的或格式不对为 null", () => {
    expect(readCorrectionQuery("")).toBeNull();
    expect(readCorrectionQuery("?event_row_id=")).toBeNull();
    expect(readCorrectionQuery(`?event_row_id=${EVENT_ID}&event_row_id=${EVENT_ID}`)).toBeNull();
    expect(readCorrectionQuery("?event_row_id=pev_1")).toBeNull();
    expect(readCorrectionQuery(`?event_row_id=${EVENT_ID.toLowerCase()}`)).toBeNull();
    expect(readCorrectionQuery(`?other=${EVENT_ID}`)).toBeNull();
  });
});

describe("打开改正页时显示什么", () => {
  const events = [
    ev("pev_1", { action: "ready_to_ship" }),
    ev(EVENT_ID, { action: "cancelled", result: "attention", resultCode: "cancel_exceeds_remaining", payload: CANCEL_PAYLOAD }),
  ];

  it("能改正：被改正的那一条、它的序号与事件", () => {
    const view = correctionView(facts(events), EVENT_ID);
    expect(view.kind).toBe("form");
    if (view.kind !== "form") return;
    expect(view.seq).toBe(2);
    expect(view.target).toEqual({ eventRowId: EVENT_ID, action: "cancelled", payload: CANCEL_PAYLOAD });
    expect(view.event.receivedAt).toBe(TIME);
  });

  it("查询串没有或不合格（null）、不在这张单里：这一条不能改正", () => {
    expect(correctionView(facts(events), null)).toEqual({ kind: "blocked", block: { kind: "notCorrectable" } });
    expect(correctionView(facts(events), "pev_01JGB7X2M5Q8R3T6V9W2Y4Z7ZZ")).toEqual({
      kind: "blocked",
      block: { kind: "notCorrectable" },
    });
    expect(correctionView(facts(events), "pev_1")).toEqual({ kind: "blocked", block: { kind: "notCorrectable" } });
  });

  it("阶段、标记与已经改正过照前提表的先后", () => {
    expect(correctionView(facts(events, { stage: "cancelled" }), null)).toEqual({
      kind: "blocked",
      block: { kind: "notCommitted", stage: "cancelled" },
    });
    expect(correctionView(facts(events, { attention: null }), EVENT_ID)).toEqual({
      kind: "blocked",
      block: { kind: "attentionCleared" },
    });
    const corrected = [...events, ev("pev_3", { action: "cancelled", correctsEventRowId: EVENT_ID })];
    expect(correctionView(facts(corrected), EVENT_ID)).toEqual({
      kind: "blocked",
      block: { kind: "alreadyCorrected", seq: 3, eventRowId: "pev_3" },
    });
  });

  it("有没有能改正的事件（标记一块的提示按它写）", () => {
    expect(hasCorrectable(facts(events))).toBe(true);
    expect(hasCorrectable(facts(events, { attention: null }))).toBe(false);
    expect(hasCorrectable(facts([ev("pev_1")]))).toBe(false);
    expect(hasCorrectable(facts([]))).toBe(false);
  });

  it("为什么没生效与改正的是第几条", () => {
    expect(notAppliedText("cancel_exceeds_remaining", "committed")).toEqual({
      zh: "取消超过剩余件数",
      en: "Cancelled more than remaining",
    });
    expect(notAppliedText("something_new", "committed")).toEqual({ zh: "something_new", en: "something_new" });
    expect(notAppliedText(null, "committed")).toBeNull();
    expect(amendsText(4, "cancelled")).toEqual({ zh: "第 4 条，取消", en: "Entry 4, cancellation" });
    expect(amendsText(2, "return_received")).toEqual({ zh: "第 2 条，退货验收", en: "Entry 2, return received" });
  });
});

describe("动没动过与离开前要不要问", () => {
  it("没动过的不问；动过的问；改回原样的不问", () => {
    const ids = counter();
    const open = openCorrection(target("cancelled", CANCEL_PAYLOAD), ids);
    expect(correctionTouched(open)).toBe(false);
    expect(correctionLeaveAsk(open, false)).toBeNull();
    const changed = edited(open, (d) => setLine(d, 0, { quantity: "1" }), ids);
    expect(correctionTouched(changed)).toBe(true);
    expect(correctionLeaveAsk(changed, false)).toBe("draft");
    const back = edited(changed, (d) => setLine(d, 0, { quantity: "2" }), ids);
    expect(correctionLeaveAsk(back, false)).toBeNull();
    const time = edited(open, (d) => ({ ...d, platformTime: "" }), ids);
    expect(correctionLeaveAsk(time, false)).toBe("draft");
  });

  it("没动过就复核也不问；提交中、结果未知问；成功之后不问", () => {
    const ids = counter();
    const review = inReview(openCorrection(target("cancelled", CANCEL_PAYLOAD), ids));
    expect(correctionLeaveAsk(review, false)).toBeNull();
    const sent = submitted(review);
    expect(correctionLeaveAsk(sent, false)).toBe("pending");
    const unknown = correctionAnswered(sent, UNKNOWN, ids);
    expect(correctionLeaveAsk(unknown, false)).toBe("pending");
    expect(correctionLeaveAsk(sent, true)).toBeNull();
  });

  it("返回修改后填的内容还在；作废后恢复成照原来那条填好的样子，不问", () => {
    const ids = counter();
    const open = openCorrection(target("cancelled", CANCEL_PAYLOAD), ids);
    const changed = edited(open, (d) => setLine(d, 0, { quantity: "1", cancelledTotal: "1" }), ids);
    const back = backToCorrectionForm(inReview(changed));
    expect(back.stage).toBe("form");
    expect(back.draft).toEqual(changed.draft);
    expect(correctionLeaveAsk(back, false)).toBe("draft");
    const discarded = discardCorrection(inReview(changed), ids);
    expect(discarded.stage).toBe("form");
    expect(discarded.draft).toEqual(open.prefilled);
    expect(correctionTouched(discarded)).toBe(false);
    expect(correctionLeaveAsk(discarded, false)).toBeNull();
  });

  it("逐格比：删一行再加一行（key 不同）算动过", () => {
    const open = openCorrection(target("cancelled", CANCEL_PAYLOAD), counter());
    const removed = addCorrectionLine(
      { ...open.draft, doc: { ...open.draft.doc, lines: [] } },
      open.prefilled,
    );
    expect(sameCorrectionDraft(open.draft, open.prefilled)).toBe(true);
    expect(sameCorrectionDraft(removed, open.prefilled)).toBe(false);
    expect(sameCorrectionDraft({ ...open.draft, doc: withNoPlatformId(open.draft.doc, true) }, open.prefilled)).toBe(false);
  });
});

describe("成功后带到订单详情的那一句", () => {
  const NEW_EVENT = "pev_01JGB7X2M5Q8R3T6V9W2Y4Z7AD";
  const OTHER_ROW = "por_01JGB7X2M5Q8R3T6V9W2Y4Z7AE";

  it("从 200 的 data 记下 result、result_code、新事件的 ID 与重放标记；别的回答为 null", () => {
    expect(
      correctedResult(success({ event_row_id: NEW_EVENT, result: "attention", result_code: "line_mismatch" }, true)),
    ).toEqual({ result: "attention", resultCode: "line_mismatch", eventRowId: NEW_EVENT, replayed: true });
    expect(correctedResult(success(null))).toEqual({ result: null, resultCode: null, eventRowId: null, replayed: false });
    expect(correctedResult(UNKNOWN)).toBeNull();
    expect(correctedResult(business(409, "STATE_CONFLICT"))).toBeNull();
  });

  it("只在内存里：只在同一张订单显示，取走就没有", () => {
    const result = { result: "applied", resultCode: null, eventRowId: NEW_EVENT, replayed: false };
    keepCorrected(ORDER_ROW, result);
    expect(peekCorrected(OTHER_ROW)).toBeNull();
    expect(peekCorrected(ORDER_ROW)).toEqual(result);
    expect(takeCorrected(ORDER_ROW)).toEqual(result);
    expect(peekCorrected(ORDER_ROW)).toBeNull();
    expect(takeCorrected(ORDER_ROW)).toBeNull();

    keepCorrected(ORDER_ROW, result);
    // 去了别的订单：取走时清掉，回到这张单也不再出现。
    expect(takeCorrected(OTHER_ROW)).toBeNull();
    expect(peekCorrected(ORDER_ROW)).toBeNull();
  });

  it("序号从重读的列表里找，attention 的那一句也照它写", () => {
    const reread = [ev("pev_1"), ev(EVENT_ID, { result: "attention" }), ev(NEW_EVENT, { correctsEventRowId: EVENT_ID })];
    const applied = correctedView({ result: "applied", resultCode: null, eventRowId: NEW_EVENT, replayed: false }, {
      stage: "committed",
      events: reread,
    });
    expect(applied.seq).toBe(3);
    expect(applied.notice.title).toEqual({ zh: "改正已处理", en: "Amendment applied" });
    expect(applied.notice.tone).toBe("success");
    expect(viewEntryText(applied.seq ?? 0)).toEqual({ zh: "看第 3 条", en: "View entry 3" });

    const attention = correctedView({ result: "attention", resultCode: null, eventRowId: NEW_EVENT, replayed: true }, {
      stage: "committed",
      events: reread,
    });
    expect(attention.notice.detail.zh).toContain("在第 3 条上再点“改正”。");
    expect(attention.notice.replayed).toBe(true);

    const missing = correctedView({ result: "applied", resultCode: null, eventRowId: "pev_01JGB7X2M5Q8R3T6V9W2Y4Z7AZ", replayed: false }, {
      stage: "committed",
      events: reread,
    });
    expect(missing.seq).toBeNull();
    const noId = correctedView({ result: "attention", resultCode: null, eventRowId: null, replayed: false }, {
      stage: "committed",
      events: reread,
    });
    expect(noId.seq).toBeNull();
    expect(noId.notice.detail.zh).toContain("在新的那一条上再点“改正”。");
  });
});

describe("already_corrected 之后看第几条", () => {
  it("重读的列表里找到写看第 n 条，找不到或还没读到写看改正它的那一条", () => {
    const events = [ev("pev_1"), ev("pev_2"), ev("pev_5")];
    expect(correctorLinkText("pev_5", events)).toEqual({ zh: "看第 3 条", en: "View entry 3" });
    expect(correctorLinkText("pev_9", events)).toEqual(VIEW_CORRECTOR);
    expect(correctorLinkText("pev_5", null)).toEqual(VIEW_CORRECTOR);
    expect(correctorLinkText(null, events)).toEqual(VIEW_CORRECTOR);
    expect(VIEW_CORRECTOR).toEqual({ zh: "看改正它的那一条", en: "View the entry that amended it" });
  });
});
