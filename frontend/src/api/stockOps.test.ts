import { afterEach, describe, expect, it } from "vitest";

import type { Answer } from "../lib/request";
import { abandon, edit, open, receive, submit, type IdSource, type SubmissionState } from "../lib/submission";
import { clearSession, rememberSession } from "./session";
import type { Pool } from "./stockImports";
import {
  ADJUSTMENTS_PATH,
  LEDGER_SKUS_MAX,
  REASON_CODES,
  REASON_CODE_PATTERN,
  RECEIPTS_PATH,
  REF_CONFLICT_NOTICE,
  addLine,
  answerStep,
  balancesPath,
  buildBody,
  canAddLine,
  canRemoveLine,
  checkForm,
  clearMarks,
  clearStockOpsDrafts,
  codeProblemText,
  countText,
  currentFigure,
  currentLabel,
  doneNotice,
  draftEpoch,
  draftForLeave,
  emptyForm,
  exceedsNotice,
  keepReason,
  keepsDraft,
  leavePage,
  ledgerSkus,
  lineMarkText,
  lineWarning,
  linesPageReducer,
  linesSummary,
  linesToLookUp,
  initialPage,
  notLiveNotice,
  parseLineQuantity,
  readBalances,
  readDocument,
  readDraft,
  reasonName,
  receiptHref,
  adjustmentHref,
  removeLine,
  setAction,
  setLineCode,
  setLineQuantity,
  stockOpsGate,
  stockSkuHref,
  submissionConfig,
  type Draft,
  type LineSku,
  type LinesForm,
  type StockLine,
} from "./stockOps";

// --- 小工具 ---

function counterIds(): IdSource {
  let n = 0;
  return {
    key: () => `adm:KEY${String((n += 1))}`,
    ref: (kind) => `adm-${kind === "receipt" ? "rcp" : "adj"}-REF${String((n += 1))}`,
  };
}

function lineSkuOf(id: string, code: string, extra: Partial<LineSku> = {}): LineSku {
  return {
    skuId: id,
    skuCode: code,
    name: `${code} name`,
    inactive: false,
    productInactive: false,
    mergedIntoId: null,
    mergedIntoCode: null,
    ...extra,
  };
}

function found(key: number, sku: LineSku, quantity: string): StockLine {
  return { key, code: sku.skuCode, lookup: { kind: "found", forCode: sku.skuCode, sku }, quantity };
}

function formOf(rows: StockLine[], extra: Partial<LinesForm> = {}): LinesForm {
  return { rows, nextKey: rows.length + 1, action: null, reason: "", note: "", occurredAt: "", ...extra };
}

const A = lineSkuOf("sku_a", "DEMO-A");
const B = lineSkuOf("sku_b", "DEMO-B");
const C = lineSkuOf("sku_c", "DEMO-C");

function business(code: string, details: unknown, status = 409): Answer {
  return {
    kind: "business",
    status,
    error: { code, message: "m", retryable: false, details },
    requestId: "req_1",
    replayed: false,
  };
}

function docData(kind: "receipt" | "adjustment", lines: { ref: string; sku: string; qty: number }[]) {
  return {
    document_id: kind === "receipt" ? "rcp_1" : "adj_1",
    ...(kind === "receipt" ? { receipt_ref: "adm-rcp-X" } : { adjustment_ref: "adm-adj-X", action: "write_off" }),
    pool_id: "pool_1",
    reason_code: null,
    note: null,
    occurred_at: "2026-12-28T01:20:14.000000Z",
    created_at: "2026-12-28T01:20:14.000000Z",
    lines: lines.map((line) => ({
      line_ref: line.ref,
      sku_id: line.sku,
      quantity: line.qty,
      entry_id: `led_${line.ref}`,
      stock_balance: 142,
      reserved: 0,
      unavailable: 0,
      paid_pending_dispatch: 2,
      available: 140,
      balance_version: 7,
    })),
  };
}

function success(data: unknown, status = 201, replayed = false): Answer {
  return { kind: "success", status, data, requestId: "req_ok", replayed };
}

// ======================================================================================

describe("路径", () => {
  it("页面与接口的路径", () => {
    expect(receiptHref()).toBe("/admin/receipts/new");
    expect(adjustmentHref()).toBe("/admin/adjustments/new");
    expect(stockSkuHref("sku_a")).toBe("/admin/stock/sku_a");
    expect(RECEIPTS_PATH).toBe("/api/v1/admin/receipts");
    expect(ADJUSTMENTS_PATH).toBe("/api/v1/admin/unavailable-adjustments");
    expect(balancesPath("pool_1", ["sku_a", "sku_b"])).toBe("/api/v1/admin/balances?pool_id=pool_1&sku_ids=sku_a%2Csku_b");
  });
});

describe("原因", () => {
  const expected: [string, string, string][] = [
    ["purchase", "进货", "Purchase"],
    ["supplier_resend", "供应商补发", "Supplier resend"],
    ["other", "其他", "Other"],
    ["damaged", "破损", "Damaged"],
    ["expired", "过期", "Expired"],
    ["to_be_checked", "待检查", "To be checked"],
    ["checked_ok", "检查过可以卖", "Checked, can be sold"],
    ["repaired", "已修好", "Repaired"],
    ["marked_by_mistake", "标错了", "Marked by mistake"],
    ["lost", "丢失", "Lost"],
    ["wrong_quantity", "件数录错", "Wrong quantity"],
    ["wrong_sku", "选错了 SKU", "Wrong SKU"],
    ["recorded_twice", "重复录了", "Recorded twice"],
    ["regular_count", "定期盘点", "Regular count"],
    ["numbers_wrong", "发现数不对", "Numbers looked wrong"],
  ];

  it("每个代码的中英名称照视觉稿", () => {
    for (const [code, zh, en] of expected) expect(reasonName(code)).toEqual({ zh, en });
  });

  it("每处的选项照视觉稿的表，代码都合契约 6.2 的格式", () => {
    expect(REASON_CODES).toEqual({
      receipt: ["purchase", "supplier_resend", "other"],
      mark_unavailable: ["damaged", "expired", "to_be_checked", "other"],
      restore_available: ["checked_ok", "repaired", "marked_by_mistake", "other"],
      write_off: ["damaged", "expired", "lost", "other"],
      correction: ["wrong_quantity", "wrong_sku", "recorded_twice", "other"],
      count: ["regular_count", "numbers_wrong", "other"],
    });
    const all = new Set(Object.values(REASON_CODES).flat());
    expect([...all].sort()).toEqual(expected.map(([code]) => code).sort());
    for (const code of all) expect(code).toMatch(REASON_CODE_PATTERN);
  });

  it("盘点确认的三个原因：代码与中英名称照 admin-counts-orders 视觉稿的表，按代码取得到", () => {
    const count: [string, string, string][] = [
      ["regular_count", "定期盘点", "Regular count"],
      ["numbers_wrong", "发现数不对", "Numbers looked wrong"],
      ["other", "其他", "Other"],
    ];
    expect(REASON_CODES.count).toEqual(count.map(([code]) => code));
    for (const [code, zh, en] of count) {
      expect(code).toMatch(REASON_CODE_PATTERN);
      expect(reasonName(code)).toEqual({ zh, en });
    }
    expect(keepReason("count", "regular_count")).toBe("regular_count");
    expect(keepReason("count", "damaged")).toBe("");
  });

  it("不认得的代码原样返回", () => {
    expect(reasonName("supplier_short")).toEqual({ zh: "supplier_short", en: "supplier_short" });
    expect(reasonName("toString")).toEqual({ zh: "toString", en: "toString" });
  });

  it("换动作时新动作里没有的原因清空，有的留着", () => {
    const form = formOf([found(1, A, "1")], { action: "mark_unavailable", reason: "damaged" });
    expect(setAction(form, "write_off").reason).toBe("damaged");
    expect(setAction(form, "restore_available").reason).toBe("");
    expect(setAction({ ...form, reason: "other" }, "restore_available").reason).toBe("other");
    expect(keepReason("write_off", "to_be_checked")).toBe("");
  });
});

describe("行", () => {
  it("1 到 100 行，只剩一行时不能移除", () => {
    let form = emptyForm();
    expect(form.rows).toHaveLength(1);
    expect(canRemoveLine(form)).toBe(false);
    expect(removeLine(form, 1)).toBe(form);
    for (let i = 0; i < 120; i += 1) form = addLine(form);
    expect(form.rows).toHaveLength(100);
    expect(canAddLine(form)).toBe(false);
    expect(new Set(form.rows.map((row) => row.key)).size).toBe(100);
    const removed = removeLine(form, form.rows[3]?.key ?? 0);
    expect(removed.rows).toHaveLength(99);
  });

  it("改了编码，查到的结果就作废；改回原样（去首尾空白）还算", () => {
    const form = formOf([found(1, A, "1")]);
    expect(setLineCode(form, 1, "DEMO-Z").rows[0]?.lookup.kind).toBe("none");
    expect(setLineCode(form, 1, "  DEMO-A ").rows[0]?.lookup.kind).toBe("found");
  });

  it("提交前要查的：编码合格而还没有对得上的结果，查失败的再查", () => {
    const form = formOf([
      found(1, A, "1"),
      { key: 2, code: "DEMO-X", lookup: { kind: "none" }, quantity: "1" },
      { key: 3, code: "DEMO-Y", lookup: { kind: "failed", forCode: "DEMO-Y" }, quantity: "1" },
      { key: 4, code: "DEMO-N", lookup: { kind: "notFound", forCode: "DEMO-N" }, quantity: "1" },
      { key: 5, code: "", lookup: { kind: "none" }, quantity: "1" },
    ]);
    expect(linesToLookUp(form)).toEqual([
      { key: 2, code: "DEMO-X" },
      { key: 3, code: "DEMO-Y" },
    ]);
  });

  it("几个 SKU、共几件", () => {
    const form = formOf([found(1, A, "24"), found(2, B, "40"), found(3, C, "20")]);
    expect(linesSummary(form)).toEqual({ skus: 3, units: 84 });
    expect(countText(3, 84)).toEqual({ zh: "3 个 SKU，共 84 件", en: "3 SKUs, 84 units" });
    expect(countText(1, 1)).toEqual({ zh: "1 个 SKU，共 1 件", en: "1 SKU, 1 unit" });
  });

  it("件数是 1 到 1000000 的整数", () => {
    expect(parseLineQuantity(" 24 ")).toBe(24);
    expect(parseLineQuantity("1000000")).toBe(1_000_000);
    for (const bad of ["0", "1.5", "1000001", "-1", "", "1e3", "２"]) expect(parseLineQuantity(bad)).toBeNull();
  });
});

describe("浏览器里的检查", () => {
  it("件数 0、小数、1000001，同一 SKU 两行，已合并，没选原因与动作：一次全标出，不拼正文", () => {
    const merged = lineSkuOf("sku_m", "DEMO-CAP-OLD", { mergedIntoId: "sku_blu", mergedIntoCode: "DEMO-CAP-BLU" });
    const form = formOf([
      found(1, A, "0"),
      found(2, B, "1.5"),
      found(3, C, "1000001"),
      found(4, B, "5"),
      found(5, merged, "3"),
    ]);
    const check = checkForm("adjustment", form);
    expect(check.ok).toBe(false);
    expect(check.lines.map((line) => line.quantity)).toEqual([true, true, true, false, false]);
    expect(check.lines[3]?.code).toEqual({ kind: "duplicate", firstRow: 2 });
    expect(check.lines[1]?.code).toBeNull();
    expect(check.lines[4]?.code).toEqual({ kind: "merged", target: "DEMO-CAP-BLU" });
    expect(check.action).toBe(true);
    expect(check.reason).toBe(true);
    expect(buildBody("adjustment", "pool_1", "adm-adj-1", form)).toEqual({ kind: "invalid", check });
  });

  it("标在行上的文字", () => {
    expect(codeProblemText({ kind: "duplicate", firstRow: 2 })).toEqual({
      zh: "和第 2 行是同一个 SKU，把件数加到一行里",
      en: "Same SKU as row 2. Put the total in one row",
    });
    expect(codeProblemText({ kind: "merged", target: "DEMO-CAP-BLU" })).toEqual({
      zh: "已合并到 DEMO-CAP-BLU，请改填那个编码",
      en: "Merged into DEMO-CAP-BLU. Enter that code instead",
    });
    expect(codeProblemText({ kind: "notFound" }).zh).toBe("没有 SKU 现在用这个编码");
  });

  it("合并到的编码没读到时写 ID", () => {
    const merged = lineSkuOf("sku_m", "OLD", { mergedIntoId: "sku_blu" });
    expect(checkForm("receipt", formOf([found(1, merged, "1")])).lines[0]?.code).toEqual({
      kind: "merged",
      target: "sku_blu",
    });
  });

  it("没有这个编码与编码没读到分开写", () => {
    const form = formOf([
      { key: 1, code: "DEMO-N", lookup: { kind: "notFound", forCode: "DEMO-N" }, quantity: "1" },
      { key: 2, code: "DEMO-F", lookup: { kind: "failed", forCode: "DEMO-F" }, quantity: "1" },
      { key: 3, code: "DEMO-X", lookup: { kind: "none" }, quantity: "1" },
      { key: 4, code: " ", lookup: { kind: "none" }, quantity: "1" },
    ]);
    const lines = checkForm("receipt", form).lines;
    expect(lines.map((line) => line.code?.kind)).toEqual(["notFound", "notRead", "notRead", "codeEmpty"]);
  });

  it("原因选了其他而没写备注；备注太长、有控制字符", () => {
    const base = formOf([found(1, A, "1")], { action: "mark_unavailable", reason: "other" });
    expect(checkForm("adjustment", base).note).toBe("otherNeedsNote");
    expect(checkForm("adjustment", { ...base, note: "   " }).note).toBe("otherNeedsNote");
    expect(checkForm("adjustment", { ...base, note: "外箱压坏" }).ok).toBe(true);
    expect(checkForm("receipt", { ...base, reason: "", note: "x".repeat(501) }).note).toBe("tooLong");
    expect(checkForm("receipt", { ...base, reason: "", note: ` ${"x".repeat(500)} ` }).note).toBeNull();
    expect(checkForm("receipt", { ...base, reason: "", note: "a\tb" }).note).toBe("control");
    expect(checkForm("receipt", { ...base, reason: "other" }).note).toBe("otherNeedsNote");
  });

  it("收货可以不选原因；时间填得不对标出来", () => {
    const form = formOf([found(1, A, "1")]);
    expect(checkForm("receipt", form).ok).toBe(true);
    expect(checkForm("receipt", { ...form, occurredAt: "2026-02-30T10:00" }).occurredAt).toBe(true);
  });

  it("停用的 SKU 与所属商品停用的只提醒，照样能记", () => {
    const inactive = lineSkuOf("sku_i", "DEMO-CAP-NVY", { inactive: true });
    const productOff = lineSkuOf("sku_p", "DEMO-P", { productInactive: true });
    const form = formOf([found(1, inactive, "10"), found(2, productOff, "1")]);
    expect(checkForm("receipt", form).ok).toBe(true);
    expect(buildBody("receipt", "pool_1", "adm-rcp-1", form).kind).toBe("ready");
    expect(lineWarning(inactive)).toEqual({ zh: "已停用，照样可以记", en: "Inactive, but you can still record it" });
    expect(lineWarning(productOff)?.zh).toBe("所属商品已停用，照样可以记");
    expect(lineWarning(A)).toBeNull();
  });
});

describe("正文", () => {
  it("收货：行号、引用、整数件数、带 +08:00 的时间", () => {
    const form = formOf([found(1, A, " 24 "), found(2, B, "40")], {
      reason: "purchase",
      note: "  第一批到货 ",
      occurredAt: "2026-12-28T09:20",
    });
    const result = buildBody("receipt", "pool_1", "adm-rcp-01", form);
    expect(result).toEqual({
      kind: "ready",
      body: {
        pool_id: "pool_1",
        receipt_ref: "adm-rcp-01",
        lines: [
          { line_ref: "1", sku_id: "sku_a", quantity: 24 },
          { line_ref: "2", sku_id: "sku_b", quantity: 40 },
        ],
        reason_code: "purchase",
        note: "第一批到货",
        occurred_at: "2026-12-28T09:20:00+08:00",
      },
    });
  });

  it("收货没填的可选项不带键，不发 null", () => {
    const result = buildBody("receipt", "pool_1", "adm-rcp-01", formOf([found(1, A, "1")], { note: "  " }));
    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") return;
    expect(Object.keys(result.body).sort()).toEqual(["lines", "pool_id", "receipt_ref"]);
    expect(JSON.stringify(result.body)).not.toContain("null");
  });

  it("三种不可售调整各带 action 与 reason_code", () => {
    for (const action of ["mark_unavailable", "restore_available", "write_off"] as const) {
      const form = formOf([found(1, A, "4"), found(2, B, "1")], { action, reason: "other", note: "x" });
      const result = buildBody("adjustment", "pool_1", "adm-adj-01", form);
      expect(result).toEqual({
        kind: "ready",
        body: {
          pool_id: "pool_1",
          adjustment_ref: "adm-adj-01",
          action,
          reason_code: "other",
          lines: [
            { line_ref: "1", sku_id: "sku_a", quantity: 4 },
            { line_ref: "2", sku_id: "sku_b", quantity: 1 },
          ],
          note: "x",
        },
      });
      if (result.kind === "ready") {
        expect(Object.keys(result.body)).not.toContain("occurred_at");
        expect(Number.isInteger(result.body.lines[0]?.quantity)).toBe(true);
      }
    }
  });

  it("带秒的时间也是 +08:00", () => {
    const form = formOf([found(1, A, "1")], { action: "write_off", reason: "lost", occurredAt: "2026-12-31T23:59:59" });
    const result = buildBody("adjustment", "pool_1", "adm-adj-1", form);
    expect(result.kind === "ready" ? result.body.occurred_at : null).toBe("2026-12-31T23:59:59+08:00");
  });
});

describe("池与现在的数", () => {
  const pool = (status: string): Pool => ({
    poolId: "pool_1",
    locationId: null,
    name: null,
    status,
    wentLiveAt: null,
    createdAt: "2026-12-01T00:00:00Z",
  });

  it("不是 live 不显示表单", () => {
    expect(stockOpsGate({ kind: "ok", pool: pool("initializing") })).toEqual({ kind: "notLive" });
    expect(stockOpsGate({ kind: "ok", pool: pool("live") })).toEqual({ kind: "ready", poolId: "pool_1" });
    expect(stockOpsGate({ kind: "noPool" })).toEqual({ kind: "noPool" });
    expect(notLiveNotice("receipt").title.zh).toBe("库存池还没上线，不能收货");
    expect(notLiveNotice("adjustment").title.zh).toBe("库存池还没上线，不能标不可售或报损");
  });

  it("收货与标不可售写可用，恢复可售与报损写不可售", () => {
    const view = {
      kind: "ok" as const,
      balance: { stockBalance: 10, reserved: 1, unavailable: 3, paidPendingDispatch: 0, available: 6 },
    };
    expect(currentFigure(view, "receipt")).toBe(6);
    expect(currentFigure(view, "mark_unavailable")).toBe(6);
    expect(currentFigure(view, "restore_available")).toBe(3);
    expect(currentFigure(view, "write_off")).toBe(3);
    expect(currentFigure({ kind: "failed" }, "receipt")).toBeNull();
    expect(currentLabel("write_off")).toEqual({ zh: "现在不可售", en: "Unavailable now" });
    expect(currentLabel(null)).toEqual({ zh: "现在可用", en: "Available now" });
  });

  it("解析 balances；迟到的回答丢掉", () => {
    const data = {
      balances: [
        {
          sku_id: "sku_a",
          stock_balance: 10,
          reserved: 1,
          unavailable: 3,
          paid_pending_dispatch: 0,
          available: 6,
          balance_version: 2,
          merged_into_sku_id: null,
        },
      ],
    };
    const balances = readBalances(data);
    expect(balances?.get("sku_a")?.available).toBe(6);
    expect(readBalances({ balances: [{ sku_id: "x" }] })).toBeNull();

    let state = linesPageReducer(initialPage(), { type: "balanceRead", skuIds: ["sku_a"], seq: 1 });
    state = linesPageReducer(state, { type: "balanceRead", skuIds: ["sku_a"], seq: 2 });
    state = linesPageReducer(state, {
      type: "balanceArrived",
      skuIds: ["sku_a"],
      seq: 1,
      result: { kind: "ok", balances: balances ?? new Map() },
    });
    expect(state.balances.sku_a).toEqual({ kind: "loading", seq: 2 });
    state = linesPageReducer(state, { type: "balanceArrived", skuIds: ["sku_a"], seq: 2, result: { kind: "failed" } });
    expect(state.balances.sku_a).toEqual({ kind: "failed" });
  });
});

describe("回答", () => {
  const form = formOf([found(1, A, "4"), found(2, B, "1"), found(3, C, "9")], { action: "mark_unavailable", reason: "damaged" });

  it("INSUFFICIENT_STOCK 的 details.lines 按 line_ref 标到行上，重读这几个 SKU", () => {
    const step = answerStep(
      "adjustment",
      form,
      "mark_unavailable",
      business("INSUFFICIENT_STOCK", {
        lines: [
          { line_ref: "1", sku_id: "sku_a", quantity: 4, limit: 3 },
          { line_ref: "3", sku_id: "sku_c", quantity: 9, limit: 0 },
        ],
      }),
    );
    expect(step.outcome).toEqual({ kind: "exceeds", action: "mark_unavailable", rows: 2, requestId: "req_1" });
    expect(step.marks).toEqual({ 1: { kind: "exceeds", limit: 3 }, 3: { kind: "exceeds", limit: 0 } });
    expect(step.reread).toEqual(["sku_a", "sku_c"]);
    expect(lineMarkText({ kind: "exceeds", limit: 3 })).toEqual({ zh: "最多 3 件", en: "At most 3" });
  });

  it("QUANTITY_EXCEEDS_UNAVAILABLE 同样标到行上", () => {
    const step = answerStep(
      "adjustment",
      form,
      "write_off",
      business("QUANTITY_EXCEEDS_UNAVAILABLE", { lines: [{ line_ref: "2", sku_id: "sku_b", quantity: 1, limit: 0 }] }),
    );
    expect(step.outcome).toEqual({ kind: "exceeds", action: "write_off", rows: 1, requestId: "req_1" });
    expect(step.marks).toEqual({ 2: { kind: "exceeds", limit: 0 } });
  });

  it("标题按动作分，中英各一份", () => {
    expect(exceedsNotice("mark_unavailable", 1)).toEqual({
      title: { zh: "没有标不可售：有 1 行超过可用", en: "Not marked unavailable: 1 row is more than available" },
      detail: { zh: "整笔都没有记。改小标出的件数再提交。", en: "Nothing was recorded. Lower the marked quantity and submit again." },
    });
    expect(exceedsNotice("restore_available", 2).title).toEqual({
      zh: "没有恢复可售：有 2 行超过不可售",
      en: "Not restored to available: 2 rows are more than unavailable",
    });
    expect(exceedsNotice("write_off", 1)).toEqual({
      title: { zh: "没有报损：有 1 行超过不可售", en: "Not written off: 1 row is more than unavailable" },
      detail: {
        zh: "整笔都没有记。还在可用里的，先标不可售再报损。",
        en: "Nothing was recorded. If the units are still available, mark them unavailable first, then write them off.",
      },
    });
  });

  it("SKU_MERGED 按 details.sku_id 标到行上，读到编码后写刚被合并到哪个编码", () => {
    const step = answerStep(
      "receipt",
      form,
      "receipt",
      business("SKU_MERGED", { sku_id: "sku_b", merged_into_sku_id: "sku_blu" }),
    );
    expect(step.outcome.kind).toBe("merged");
    expect(step.marks).toEqual({ 2: { kind: "justMerged", targetId: "sku_blu", targetCode: null } });
    expect(step.mergedTargets).toEqual(["sku_blu"]);
    let state = linesPageReducer({ ...initialPage(), form }, { type: "answered", step });
    state = linesPageReducer(state, { type: "mergedCodes", codes: new Map([["sku_blu", "DEMO-CAP-BLU"]]) });
    const mark = state.marks[2];
    expect(mark === undefined ? null : lineMarkText(mark)).toEqual({
      zh: "刚被合并到 DEMO-CAP-BLU，请改填那个编码",
      en: "Just merged into DEMO-CAP-BLU. Enter that code instead",
    });
  });

  it("SKU_NOT_FOUND 按 details.sku_ids 标到行上", () => {
    const step = answerStep("receipt", form, "receipt", business("SKU_NOT_FOUND", { sku_ids: ["sku_c", "sku_a"] }, 404));
    expect(step.outcome.kind).toBe("skuNotFound");
    expect(step.marks).toEqual({ 1: { kind: "notFound" }, 3: { kind: "notFound" } });
  });

  it("标在行上的错误，改了那一行就清掉", () => {
    const marks = { 1: { kind: "exceeds" as const, limit: 3 }, 2: { kind: "notFound" as const } };
    const edited = setLineQuantity(form, 1, "3");
    expect(clearMarks(marks, form, edited)).toEqual({ 2: { kind: "notFound" } });
    expect(clearMarks(marks, form, setLineCode(form, 2, "DEMO-Z"))).toEqual({ 1: { kind: "exceeds", limit: 3 } });
    expect(clearMarks(marks, form, removeLine(form, 2))).toEqual({ 1: { kind: "exceeds", limit: 3 } });
  });

  it("成功：读出写后的各量；200 或带重放标记的写之前已成功", () => {
    const data = docData("receipt", [
      { ref: "1", sku: "sku_a", qty: 24 },
      { ref: "2", sku: "sku_b", qty: 40 },
    ]);
    const fresh = answerStep("receipt", form, "receipt", success(data));
    expect(fresh.outcome.kind === "done" && fresh.outcome.replayed).toBe(false);
    const again = answerStep("receipt", form, "receipt", success(data, 200));
    expect(again.outcome.kind === "done" && again.outcome.replayed).toBe(true);
    const replayed = answerStep("receipt", form, "receipt", success(data, 201, true));
    expect(replayed.outcome.kind === "done" && replayed.outcome.replayed).toBe(true);

    const doc = readDocument(data, "receipt");
    expect(doc?.ref).toBe("adm-rcp-X");
    expect(doc?.lines[0]).toMatchObject({ skuId: "sku_a", quantity: 24, stockBalance: 142, available: 140 });
    expect(readDocument(data, "adjustment")).toBeNull();
    expect(answerStep("receipt", form, "receipt", success({})).outcome.kind).toBe("doneUnread");
  });

  it("四种成功各自的提醒", () => {
    const doc = readDocument(docData("adjustment", [{ ref: "1", sku: "sku_a", qty: 2 }]), "adjustment");
    if (doc === null) throw new Error("doc");
    expect(doneNotice("receipt", doc).title).toEqual({ zh: "收货已入账：1 个 SKU，共 2 件", en: "Receipt recorded: 1 SKU, 2 units" });
    expect(doneNotice("mark_unavailable", doc).detail.zh).toBe("可用变少了。点开 SKU 看未分配有没有小于 0。");
    expect(doneNotice("restore_available", doc).title.zh).toBe("已恢复可售：1 个 SKU，共 2 件");
    expect(doneNotice("write_off", doc)).toEqual({
      title: { zh: "已报损：1 个 SKU，共 2 件", en: "Written off: 1 SKU, 2 units" },
      detail: {
        zh: "账面和不可售各减 2 件，可用不变。",
        en: "Book balance and unavailable are both 2 lower. Available is unchanged.",
      },
    });
  });

  it("确定没有生效的写没有记账，填的内容还在；POOL_NOT_LIVE 换成不显示表单", () => {
    const notApplied: Answer = {
      kind: "notApplied",
      status: 503,
      code: "UNAVAILABLE",
      error: null,
      requestId: "req_2",
      retryAfterSeconds: null,
    };
    expect(answerStep("receipt", form, "receipt", notApplied).outcome).toEqual({
      kind: "rejected",
      title: { zh: "服务暂时不可用，没有记账", en: "Service unavailable. Nothing was recorded." },
      detail: { zh: "填的内容还在，可以再提交。", en: "Your entries are still here. You can submit again." },
      requestId: "req_2",
    });
    expect(answerStep("receipt", form, "receipt", business("POOL_NOT_LIVE", null)).outcome).toEqual({
      kind: "poolNotLive",
    });
  });
});

describe("结果未知、放弃与离开这一页", () => {
  afterEach(() => {
    clearStockOpsDrafts();
    clearSession();
  });

  const form = formOf([found(1, A, "24")]);
  const body = { pool_id: "pool_1", receipt_ref: "x", lines: [{ line_ref: "1", sku_id: "sku_a", quantity: 24 }] };
  const unknown: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };

  function sentDraft(ids: IdSource): { draft: Draft; submission: SubmissionState } {
    const submission = submit(open(submissionConfig("receipt"), ids));
    const page = linesPageReducer(
      { ...initialPage(), form },
      { type: "sent", body: { ...body, receipt_ref: submission.ref ?? "" }, ref: submission.ref ?? "" },
    );
    return { draft: { page, submission }, submission };
  }

  it("放弃后换新提交键而引用不变、内容保留", () => {
    const ids = counterIds();
    const { draft } = sentDraft(ids);
    const lost = receive(draft.submission, unknown, ids);
    const after = abandon(lost, ids);
    expect(after.key).not.toBe(lost.key);
    expect(after.ref).toBe(lost.ref);
    const page = linesPageReducer(draft.page, { type: "abandoned" });
    expect(page.form).toBe(form);
    // 放弃之后提交键状态看不出发出过，靠最近一次发出的引用。
    expect(after.keySent).toBe(false);
    expect(keepsDraft({ page, submission: after })).toBe(true);
    // 改了内容再交，引用还是那一个。
    const edited = edit(after, ids);
    expect(edited.ref).toBe(lost.ref);
  });

  it("每种阶段要不要留", () => {
    const ids = counterIds();
    const fresh = open(submissionConfig("receipt"), ids);
    expect(keepsDraft({ page: initialPage(), submission: fresh })).toBe(false);

    const { draft } = sentDraft(ids);
    const at = (submission: SubmissionState): boolean => keepsDraft({ ...draft, submission });
    expect(at(draft.submission)).toBe(true); // 提交中
    const waiting = receive(
      draft.submission,
      { kind: "inProgress", status: 409, error: { code: "REQUEST_IN_PROGRESS", message: "", retryable: true, details: null }, requestId: null, retryAfterSeconds: 1 },
      ids,
    );
    expect(waiting.phase).toBe("waiting");
    expect(at(waiting)).toBe(true);
    const lost = receive(draft.submission, unknown, ids);
    expect(at(lost)).toBe(true); // 结果未知
    expect(at(abandon(lost, ids))).toBe(true); // 放弃后还没再交
    const notApplied = receive(
      draft.submission,
      { kind: "notApplied", status: 503, code: "UNAVAILABLE", error: null, requestId: null, retryAfterSeconds: null },
      ids,
    );
    expect(at(notApplied)).toBe(true); // 确定没有生效
    const session = receive(draft.submission, { kind: "session", status: 401, detail: "not_authenticated", requestId: null }, ids);
    expect(at(session)).toBe(true); // 会话类拒绝
    const done = receive(draft.submission, success(docData("receipt", [{ ref: "1", sku: "sku_a", qty: 24 }])), ids);
    expect(at(done)).toBe(false); // 成功
    const rejected = receive(draft.submission, business("INSUFFICIENT_STOCK", null), ids);
    expect(at(rejected)).toBe(false); // 确定的业务结果
    // BUSINESS_REF_CONFLICT 换了新引用，显示着时照样留。
    const conflict = receive(draft.submission, business("BUSINESS_REF_CONFLICT", null), ids);
    const conflictPage = linesPageReducer(draft.page, {
      type: "answered",
      step: answerStep("receipt", form, "receipt", business("BUSINESS_REF_CONFLICT", null)),
    });
    expect(keepsDraft({ page: conflictPage, submission: conflict })).toBe(true);
  });

  it("离开再回来：内容、提交键、单据引用与锁定都和离开前一样", () => {
    rememberSession({ username: "admin01", expiresAt: "2026-12-30T12:00:00Z", csrfToken: "t" });
    const ids = counterIds();
    const { draft } = sentDraft(ids);
    const lost = { ...draft, submission: receive(draft.submission, unknown, ids) };
    leavePage("receipt", lost, draftEpoch());
    expect(readDraft("receipt")).toEqual(lost);
    expect(readDraft("adjustment")).toBeNull();
  });

  it("请求还在路上时离开的，回来是结果未知", () => {
    rememberSession({ username: "admin01", expiresAt: "2026-12-30T12:00:00Z", csrfToken: "t" });
    const { draft } = sentDraft(counterIds());
    expect(draftForLeave(draft).submission.phase).toBe("unknown");
    leavePage("receipt", draft, draftEpoch());
    const back = readDraft("receipt");
    expect(back?.submission.phase).toBe("unknown");
    expect(back?.submission.key).toBe(draft.submission.key);
    expect(back?.submission.ref).toBe(draft.submission.ref);
    expect(back?.page.form).toBe(form);
  });

  it("成功后与退出后不再恢复", () => {
    rememberSession({ username: "admin01", expiresAt: "2026-12-30T12:00:00Z", csrfToken: "t" });
    const ids = counterIds();
    const { draft } = sentDraft(ids);
    leavePage("receipt", draft, draftEpoch());
    expect(readDraft("receipt")).not.toBeNull();
    // 回来后成功了，再离开：清掉。
    const done = { ...draft, submission: receive(draft.submission, success(docData("receipt", [])), ids) };
    leavePage("receipt", done, draftEpoch());
    expect(readDraft("receipt")).toBeNull();

    // 退出成功：清掉；之前打开的页面卸载时不再存回去。
    const opened = draftEpoch();
    leavePage("adjustment", draft, opened);
    expect(readDraft("adjustment")).not.toBeNull();
    clearStockOpsDrafts();
    expect(readDraft("adjustment")).toBeNull();
    leavePage("adjustment", draft, opened);
    expect(readDraft("adjustment")).toBeNull();
    // 内存里已没有会话时也不存。
    clearSession();
    leavePage("adjustment", draft, draftEpoch());
    expect(readDraft("adjustment")).toBeNull();
  });

  it("BUSINESS_REF_CONFLICT 的文字与要列的 SKU（按行的先后，最多 5 个）", () => {
    expect(REF_CONFLICT_NOTICE).toEqual({
      title: { zh: "上一次提交其实已经生效，内容与这次不同", en: "The previous submission did go through, with different content" },
      detail: {
        zh: "这次没有记。先看流水，再决定要不要另记一笔。",
        en: "This one was not recorded. Check the ledger before you decide whether to record another.",
      },
    });
    const many = formOf([
      found(1, B, "1"),
      { key: 2, code: "X", lookup: { kind: "none" }, quantity: "1" },
      found(3, A, "1"),
      found(4, B, "2"),
      ...[5, 6, 7, 8, 9].map((n) => found(n, lineSkuOf(`sku_${String(n)}`, `C${String(n)}`), "1")),
    ]);
    const skus = ledgerSkus(many);
    expect(skus).toHaveLength(LEDGER_SKUS_MAX);
    expect(skus.map((sku) => sku.skuCode)).toEqual(["DEMO-B", "DEMO-A", "C5", "C6", "C7"]);
  });
});
