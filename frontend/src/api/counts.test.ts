import { describe, expect, it } from "vitest";

import type { Answer, ApiError } from "../lib/request";
import { abandon, canAbandon, edit, open, receive, sameKeyRetryOnly, submit, type IdSource } from "../lib/submission";
import type { Sku } from "./catalog";
import { readLedgerQuery } from "./ledger";
import {
  CANCEL_DIALOG,
  CANCEL_SUBMISSION,
  CONFIRM_DIALOG,
  CONFIRM_SUBMISSION,
  COUNTS_PATH,
  COUNT_PROBLEM,
  EMPTY_CONFIRM_FORM,
  NO_LINES_HINT,
  NO_LINES_NOTICE,
  STALE_MARK,
  UNSUBMITTED_NOT_COUNTED,
  EMPTY_FORM_PROBLEM,
  INITIAL_COUNT_PAGE,
  INITIAL_COUNTS_LIST,
  MAX_ROWS,
  NOT_LIVE_NOTICE,
  OPEN_SUBMISSION,
  SUBMIT_SUBMISSION,
  SUBMIT_UNKNOWN_HINT,
  addRow,
  belowCommitmentsNotice,
  buildConfirmBody,
  buildOpenBody,
  buildSubmitBody,
  canAddRow,
  canRemoveRow,
  checkConfirmForm,
  checkCountForm,
  checkOpenNote,
  clearStale,
  closeControls,
  closeStep,
  closeUnknownNotice,
  confirmPreview,
  confirmPreviewText,
  confirmedNotice,
  countCancelPath,
  countCodeProblemText,
  countConfirmPath,
  countGate,
  countHref,
  countLedgerLinks,
  countMode,
  countNewHref,
  countPageReducer,
  countStatusLabel,
  countSubmitPath,
  countSummary,
  countsListPath,
  diffText,
  diffTone,
  emptyCountForm,
  emptyListText,
  gateNotLive,
  gatePoolId,
  hasDifference,
  hasUnsubmittedRows,
  inboxNotice,
  noteRequired,
  postCancelCount,
  postConfirmCount,
  staleNotice,
  isBlankRow,
  lineMarkText,
  lineSkuCell,
  listArrived,
  listStatus,
  openStep,
  parseCount,
  readCount,
  readCountAnswer,
  readCountsPage,
  readStatusFilter,
  recountRow,
  recountSku,
  removeRow,
  rowsToLookUp,
  shelfFigures,
  showsStopShipping,
  showsSubmitForm,
  skuLabels,
  skuLimitNotice,
  startListLoad,
  stateConflictNotice,
  submitStep,
  submittedNotice,
  summaryText,
  unsellableFigures,
  type CountForm,
  type CountLine,
  type CountRow,
  type StockCount,
} from "./counts";
import type { Pool } from "./stockImports";
import type { LineSku } from "./stockOps";

// --- 小工具 ---

function counterIds(): IdSource {
  let n = 0;
  return {
    key: () => `adm:KEY${String((n += 1))}`,
    ref: () => `adm-cnt-REF${String((n += 1))}`,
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

function row(key: number, code: string, shelf: string, unsellable: string, sku: LineSku | null = null): CountRow {
  const lookup = sku === null ? { kind: "none" as const } : { kind: "found" as const, forCode: code.trim(), sku };
  return { key, code, lookup, shelf, unsellable };
}

function formOf(...rows: CountRow[]): CountForm {
  return { rows, nextKey: Math.max(0, ...rows.map((r) => r.key)) + 1 };
}

function skuOf(id: string, code: string): Sku {
  return {
    skuId: id,
    productId: "prd_1",
    skuCode: code,
    barcode: null,
    name: `${code} name`,
    referencePrice: null,
    status: "active",
    productStatus: "active",
    mergedIntoSkuId: null,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000000Z",
    updatedAt: "2026-12-01T00:00:00.000000Z",
  };
}

const RAW_LINE = {
  sku_id: "sku_mug",
  shelf_count: 112,
  unsellable_count: 3,
  snapshot: { stock_balance: 120, reserved: 0, unavailable: 1, paid_pending_dispatch: 5, balance_version: 9 },
  submitted_at: "2026-12-30T01:31:22.000000Z",
  d_shelf: -2,
  d_u: 2,
  entry_id: null,
};

const RAW_COUNT = {
  count_id: "cnt_1",
  count_ref: "adm-cnt-01",
  pool_id: "pool_1",
  status: "open",
  note: "December month-end count",
  created_at: "2026-12-30T01:12:40.000000Z",
  confirmed_at: null,
  reason_code: null,
  confirm_note: null,
  cancelled_at: null,
  lines: [RAW_LINE],
};

function countOf(extra: Partial<StockCount> = {}): StockCount {
  const count = readCount(RAW_COUNT);
  if (count === null) throw new Error("RAW_COUNT 读不出");
  return { ...count, ...extra };
}

function line(dShelf: number, dU: number, shelf = 10, unsellable = 1): CountLine {
  return { skuId: "sku_x", shelfCount: shelf, unsellableCount: unsellable, dShelf, dU, submittedAt: "2026-12-30T01:00:00Z" };
}

function success(data: unknown, extra: { status?: number; replayed?: boolean } = {}): Answer {
  return { kind: "success", status: extra.status ?? 200, data, requestId: "req_ok", replayed: extra.replayed ?? false };
}

function business(status: number, code: string, details: unknown = null): Answer {
  const error: ApiError = { code, message: `${code} message`, retryable: false, details };
  return { kind: "business", status, error, requestId: "req_biz", replayed: false };
}

const UNKNOWN: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };

function pool(status: string): Pool {
  return { poolId: "pool_1", locationId: null, name: null, status, wentLiveAt: null, createdAt: "2026-12-01T00:00:00Z" };
}

// ======================================================================================

describe("路径与列表的查询串", () => {
  it("查询串的 status 认四种，不认得的与没有的当作未确认", () => {
    expect(readStatusFilter("")).toBe("open");
    expect(readStatusFilter("?status=confirmed")).toBe("confirmed");
    expect(readStatusFilter("?status=cancelled")).toBe("cancelled");
    expect(readStatusFilter("?status=all")).toBe("all");
    expect(readStatusFilter("?status=open")).toBe("open");
    expect(readStatusFilter("?status=OPEN")).toBe("open");
    expect(readStatusFilter("?status=deleted")).toBe("open");
    expect(readStatusFilter("?status=")).toBe("open");
  });

  it("盘点页的地址：未确认不写查询串，别的写 status，读回来相同", () => {
    expect(countNewHref()).toBe("/admin/counts/new");
    expect(countNewHref("open")).toBe("/admin/counts/new");
    for (const filter of ["confirmed", "cancelled", "all"] as const) {
      const href = countNewHref(filter);
      expect(href).toBe(`/admin/counts/new?status=${filter}`);
      expect(readStatusFilter(href.slice(href.indexOf("?")))).toBe(filter);
    }
  });

  it("一张单的地址与提交的路径", () => {
    expect(countHref("cnt_1")).toBe("/admin/counts/cnt_1");
    expect(countSubmitPath("cnt_1")).toBe("/api/v1/admin/counts/cnt_1/submit");
  });

  it("列表请求：pool_id、status、limit；全部时不带 status；第二页带 after", () => {
    const first = new URL(countsListPath("pool_1", "open", null), "https://x.invalid");
    expect(first.pathname).toBe(COUNTS_PATH);
    expect(first.searchParams.get("pool_id")).toBe("pool_1");
    expect(first.searchParams.get("status")).toBe("open");
    expect(first.searchParams.get("limit")).toBe("50");
    expect(first.searchParams.has("after")).toBe(false);

    const all = new URL(countsListPath("pool_1", "all", "cnt_9"), "https://x.invalid");
    expect(all.searchParams.has("status")).toBe(false);
    expect(all.searchParams.get("after")).toBe("cnt_9");
    expect(listStatus("all")).toBeNull();
    expect(listStatus("cancelled")).toBe("cancelled");
  });

  it("状态的名称与颜色，认不得的写原文", () => {
    expect(countStatusLabel("open")).toEqual({ text: { zh: "未确认", en: "Not confirmed" }, tone: "warning" });
    expect(countStatusLabel("confirmed").tone).toBe("success");
    expect(countStatusLabel("cancelled").text.zh).toBe("已取消");
    expect(countStatusLabel("weird").text).toEqual({ zh: "weird", en: "weird" });
  });

  it("空列表的说法", () => {
    expect(emptyListText("open").zh).toBe("没有未确认的盘点单。");
    expect(emptyListText("confirmed").en).toBe("No counts with this status.");
    expect(emptyListText("all").zh).toBe("还没有盘点单。");
  });
});

describe("盘点单的表示", () => {
  it("读出各项；快照不读", () => {
    const count = countOf();
    expect(count.countId).toBe("cnt_1");
    expect(count.note).toBe("December month-end count");
    expect(count.lines).toEqual([
      { skuId: "sku_mug", shelfCount: 112, unsellableCount: 3, dShelf: -2, dU: 2, submittedAt: "2026-12-30T01:31:22.000000Z" },
    ]);
  });

  it("没有备注写 null；形状不对为 null", () => {
    expect(readCount({ ...RAW_COUNT, note: null })?.note).toBeNull();
    expect(readCount({ ...RAW_COUNT, note: "" })?.note).toBeNull();
    expect(readCount({ ...RAW_COUNT, count_id: 1 })).toBeNull();
    expect(readCount({ ...RAW_COUNT, lines: [{ ...RAW_LINE, d_shelf: 1.5 }] })).toBeNull();
    expect(readCount({ ...RAW_COUNT, note: 3 })).toBeNull();
  });

  it("列表一页", () => {
    expect(readCountsPage({ items: [RAW_COUNT], next_cursor: "cnt_1" })?.items).toHaveLength(1);
    expect(readCountsPage({ items: [], next_cursor: null })?.next_cursor).toBeNull();
    expect(readCountsPage({ items: [{}], next_cursor: null })).toBeNull();
    expect(readCountsPage({ counts: [] })).toBeNull();
  });

  it("404 是没有这张单，别的读不到是读失败", () => {
    expect(readCountAnswer(business(404, "COUNT_NOT_FOUND"))).toEqual({ kind: "notFound" });
    expect(readCountAnswer(success(RAW_COUNT)).kind).toBe("ok");
    const failed = readCountAnswer(success({ nope: true }));
    expect(failed.kind).toBe("failed");
    if (failed.kind === "failed") expect(failed.text.zh).toContain("没有读到盘点单");
  });
});

describe("已提交的 SKU 表：账上 = 点到 − 差", () => {
  it("架上与不可售各自的账上、点到、差", () => {
    const [mug] = countOf().lines;
    if (mug === undefined) throw new Error("没有行");
    expect(shelfFigures(mug)).toEqual({ book: 114, counted: 112, diff: -2 });
    expect(unsellableFigures(mug)).toEqual({ book: 1, counted: 3, diff: 2 });
    expect(shelfFigures(line(0, 0, 0, 0))).toEqual({ book: 0, counted: 0, diff: 0 });
    expect(shelfFigures(line(-3, 0, 70)).book).toBe(73);
  });

  it("几个 SKU、几个有差", () => {
    const count = countOf({ lines: [line(-2, 2), line(0, 0), line(-3, 0), line(0, 1)] });
    expect(countSummary(count)).toEqual({ skus: 4, withDiff: 3 });
    expect(hasDifference(line(0, 0))).toBe(false);
    expect(hasDifference(line(0, -1))).toBe(true);
    expect(summaryText(3, 2)).toEqual({ zh: "3 个 SKU，2 个有差", en: "3 SKUs, 2 with differences" });
    expect(summaryText(1, 1).en).toBe("1 SKU, 1 with a difference");
    expect(countSummary(countOf({ lines: [] }))).toEqual({ skus: 0, withDiff: 0 });
  });

  it("差的写法与颜色", () => {
    expect(diffText(-2)).toBe("−2");
    expect(diffText(2)).toBe("+2");
    expect(diffText(0)).toBe("0");
    expect(diffTone(-1)).toBe("negative");
    expect(diffTone(1)).toBe("positive");
    expect(diffTone(0)).toBe("zero");
  });

  it("编码没读到时先写 ID", () => {
    expect(lineSkuCell("sku_mug", { kind: "loading" })).toEqual({ kind: "id", skuId: "sku_mug" });
    expect(lineSkuCell("sku_mug", { kind: "failed", requestId: null })).toEqual({ kind: "id", skuId: "sku_mug" });
    const codes = { kind: "ok" as const, skus: new Map([["sku_mug", skuOf("sku_mug", "DEMO-MUG-WHT")]]) };
    expect(lineSkuCell("sku_mug", codes)).toEqual({ kind: "code", code: "DEMO-MUG-WHT", name: "DEMO-MUG-WHT name" });
  });
});

describe("库存池：不是 live 时两页都不显示表单", () => {
  it("初始化的池不给表单，live 的给", () => {
    expect(countGate({ kind: "ok", pool: pool("initializing") })).toEqual({ kind: "notLive", poolId: "pool_1" });
    expect(countGate({ kind: "ok", pool: pool("live") })).toEqual({ kind: "live", poolId: "pool_1" });
    expect(countGate({ kind: "noPool" })).toEqual({ kind: "noPool" });
    const live = countGate({ kind: "ok", pool: pool("live") });
    expect(gateNotLive(live)).toEqual({ kind: "notLive", poolId: "pool_1" });
    expect(gatePoolId({ kind: "loading" })).toBeNull();
    expect(NOT_LIVE_NOTICE.title).toEqual({
      zh: "库存池还没上线，不能盘点",
      en: "The stock pool is not live yet, so you cannot count stock",
    });
  });

  it("未确认且池是 live 才显示填点到的数；已确认、已取消不显示停止交运的提示", () => {
    const live = { kind: "live" as const, poolId: "pool_1" };
    expect(showsSubmitForm(countOf(), live)).toBe(true);
    expect(showsSubmitForm(countOf(), { kind: "notLive", poolId: "pool_1" })).toBe(false);
    expect(showsSubmitForm(countOf(), { kind: "failed", text: { zh: "x", en: "x" }, requestId: null })).toBe(false);
    expect(showsSubmitForm(countOf({ status: "confirmed" }), live)).toBe(false);
    expect(showsStopShipping(countOf())).toBe(true);
    expect(showsStopShipping(countOf({ status: "confirmed" }))).toBe(false);
    expect(showsStopShipping(countOf({ status: "cancelled" }))).toBe(false);
  });
});

describe("开单", () => {
  it("备注没填不带键；填了去首尾空白", () => {
    expect(buildOpenBody("pool_1", "adm-cnt-A", "")).toEqual({
      kind: "ready",
      body: { pool_id: "pool_1", count_ref: "adm-cnt-A" },
    });
    expect(buildOpenBody("pool_1", "adm-cnt-A", "   ")).toEqual({
      kind: "ready",
      body: { pool_id: "pool_1", count_ref: "adm-cnt-A" },
    });
    expect(buildOpenBody("pool_1", "adm-cnt-A", " 架子 A ")).toEqual({
      kind: "ready",
      body: { pool_id: "pool_1", count_ref: "adm-cnt-A", note: "架子 A" },
    });
  });

  it("备注不合格写备注的说法", () => {
    expect(buildOpenBody("pool_1", "r", "a\tb")).toEqual({ kind: "invalid", note: "control" });
    expect(checkOpenNote("x".repeat(501))).toBe("tooLong");
    expect(checkOpenNote("x".repeat(500))).toBeNull();
  });

  it("回答：开好、读不出、引用冲突、池没上线、被拒、结果未知", () => {
    expect(openStep(success(RAW_COUNT, { status: 201 }))).toEqual({ kind: "opened", countId: "cnt_1" });
    expect(openStep(success({}))).toEqual({ kind: "unread", requestId: "req_ok" });
    expect(openStep(business(409, "BUSINESS_REF_CONFLICT"))).toEqual({ kind: "refConflict", requestId: "req_biz" });
    expect(openStep(business(409, "POOL_NOT_LIVE"))).toEqual({ kind: "poolNotLive" });
    const rejected = openStep(business(422, "INVALID_REQUEST", { field: "note" }));
    expect(rejected.kind).toBe("rejected");
    if (rejected.kind === "rejected") expect(rejected.title.zh).toContain("没有开单");
    expect(openStep(UNKNOWN)).toEqual({ kind: "pending" });
  });

  it("结果未知后放弃：换新提交键而引用不变；成功后两样都换新", () => {
    const ids = counterIds();
    const opened = open(OPEN_SUBMISSION, ids);
    expect(opened.ref).toMatch(/^adm-cnt-/);
    const unknown = receive(submit(opened), UNKNOWN, ids);
    expect(canAbandon(unknown)).toBe(true);
    const abandoned = abandon(unknown, ids);
    expect(abandoned.key).not.toBe(opened.key);
    expect(abandoned.ref).toBe(opened.ref);
    expect(abandoned.phase).toBe("editing");

    // 再交得到 BUSINESS_REF_CONFLICT：确定的业务结果，引用与键都换新。
    const conflict = receive(submit(abandoned), business(409, "BUSINESS_REF_CONFLICT"), ids);
    expect(conflict.ref).not.toBe(opened.ref);
    expect(conflict.key).not.toBe(abandoned.key);
  });
});

describe("填点到的数：行", () => {
  it("1 到 100 行；只剩一行不能移除", () => {
    let form = emptyCountForm();
    expect(canRemoveRow(form)).toBe(false);
    expect(removeRow(form, 1)).toBe(form);
    form = addRow(form);
    expect(form.rows).toHaveLength(2);
    expect(canRemoveRow(form)).toBe(true);
    expect(removeRow(form, 1).rows.map((r) => r.key)).toEqual([2]);
    while (canAddRow(form)) form = addRow(form);
    expect(form.rows).toHaveLength(MAX_ROWS);
    expect(addRow(form)).toBe(form);
  });

  it("件数：0 到 1000000 的整数，空着不当作 0", () => {
    expect(parseCount("0")).toBe(0);
    expect(parseCount(" 18 ")).toBe(18);
    expect(parseCount("1000000")).toBe(1_000_000);
    expect(parseCount("1000001")).toBeNull();
    expect(parseCount("")).toBeNull();
    expect(parseCount("  ")).toBeNull();
    expect(parseCount("1.5")).toBeNull();
    expect(parseCount("-1")).toBeNull();
    expect(parseCount("1e3")).toBeNull();
  });

  it("整行都空的不算填了，提交时也不查", () => {
    expect(isBlankRow(row(1, " ", "", " "))).toBe(true);
    expect(isBlankRow(row(1, "", "0", ""))).toBe(false);
    const form = formOf(row(1, "", "", ""), row(2, "DEMO-A", "1", "0"), row(3, "DEMO-B", "1", "0", lineSkuOf("sku_b", "DEMO-B")));
    expect(rowsToLookUp(form)).toEqual([{ key: 2, code: "DEMO-A" }]);
  });
});

describe("浏览器里的检查：一次全标出且不发请求", () => {
  const mug = lineSkuOf("sku_mug", "DEMO-MUG-WHT");

  it("空着、小数、负数、1000001、同一 SKU 两行、已合并、没有这个编码、没读到，一次全标出", () => {
    const merged = lineSkuOf("sku_old", "DEMO-CAP-OLD", { mergedIntoId: "sku_new", mergedIntoCode: "DEMO-CAP-BLU" });
    const form = formOf(
      row(1, "DEMO-MUG-WHT", "", "0", mug),
      row(2, "DEMO-MUG-WHT", "1.5", "-1", mug),
      row(3, "DEMO-CAP-OLD", "1000001", "0", merged),
      { key: 4, code: "DEMO-NONE", lookup: { kind: "notFound", forCode: "DEMO-NONE" }, shelf: "1", unsellable: "1" },
      row(5, "DEMO-UNREAD", "1", "1"),
    );
    const check = checkCountForm(form);
    expect(check.ok).toBe(false);
    expect(check.empty).toBe(false);
    expect(check.rows).toEqual([
      { code: null, shelf: true, unsellable: false },
      { code: { kind: "duplicate", firstRow: 1 }, shelf: true, unsellable: true },
      { code: { kind: "merged", target: "DEMO-CAP-BLU" }, shelf: true, unsellable: false },
      { code: { kind: "notFound" }, shelf: false, unsellable: false },
      { code: { kind: "notRead" }, shelf: false, unsellable: false },
    ]);
    expect(buildSubmitBody(form).kind).toBe("invalid");
  });

  it("全空时写请至少填一行，不发请求", () => {
    const form = formOf(row(1, "", "", ""), row(2, "", "", ""));
    const check = checkCountForm(form);
    expect(check.empty).toBe(true);
    expect(check.ok).toBe(false);
    expect(check.rows.every((r) => r.code === null && !r.shelf && !r.unsellable)).toBe(true);
    expect(buildSubmitBody(form).kind).toBe("invalid");
    expect(EMPTY_FORM_PROBLEM.zh).toBe("请至少填一行");
  });

  it("0 可以提交；正文是 skus，每项 sku_id 与两个整数，空行不带", () => {
    const form = formOf(row(1, "DEMO-MUG-WHT", "0", "0", mug), row(2, "", "", ""), row(3, "DEMO-B", " 18 ", "2", lineSkuOf("sku_b", "DEMO-B")));
    expect(buildSubmitBody(form)).toEqual({
      kind: "ready",
      body: {
        skus: [
          { sku_id: "sku_mug", shelf_count: 0, unsellable_count: 0 },
          { sku_id: "sku_b", shelf_count: 18, unsellable_count: 2 },
        ],
      },
    });
  });

  it("没填编码而填了件数的行要编码", () => {
    const check = checkCountForm(formOf(row(1, "", "3", "")));
    expect(check.rows[0]).toEqual({ code: { kind: "codeEmpty" }, shelf: false, unsellable: true });
  });

  it("检查的文字中英各一份", () => {
    expect(countCodeProblemText({ kind: "notFound" })).toEqual({ zh: "没有 SKU 现在用这个编码", en: "No SKU uses this code now" });
    expect(countCodeProblemText({ kind: "duplicate", firstRow: 2 })).toEqual({
      zh: "和第 2 行是同一个 SKU，只留一行",
      en: "Same SKU as row 2. Keep only one row",
    });
    expect(countCodeProblemText({ kind: "merged", target: "DEMO-CAP-BLU" }).zh).toBe("已合并到 DEMO-CAP-BLU，请改填那个编码");
    expect(COUNT_PROBLEM).toEqual({ zh: "填 0 到 1000000 的整数", en: "Enter a whole number from 0 to 1000000" });
  });
});

describe("提交点到的数：回答", () => {
  const mug = lineSkuOf("sku_mug", "DEMO-MUG-WHT");
  const tee = lineSkuOf("sku_tee", "DEMO-TEE-BLK-M");
  const form = formOf(row(1, "DEMO-MUG-WHT", "112", "3", mug), row(2, "DEMO-TEE-BLK-M", "140", "4", tee));

  it("成功：清空填的行，用回答换掉已提交的表；带重放标记的另写之前已成功", () => {
    const done = submitStep(form, 2, success(RAW_COUNT));
    expect(done.outcome).toEqual({ kind: "submitted", skus: 2, replayed: false });
    expect(done.clearRows).toBe(true);
    expect(done.count?.countId).toBe("cnt_1");
    expect(done.reread).toBe(false);
    expect(submitStep(form, 2, success(RAW_COUNT, { replayed: true })).outcome).toEqual({ kind: "submitted", skus: 2, replayed: true });
    expect(submitStep(form, 2, success({})).reread).toBe(true);
    expect(submittedNotice(1)).toEqual({
      title: { zh: "已提交 1 个 SKU 的点数", en: "Counts submitted for 1 SKU" },
      detail: { zh: "账面还没有改，确认后才改。", en: "The book balance has not changed. It changes when you confirm." },
    });
  });

  it("INBOX_NOT_DRAINED：列出编码，过几分钟再提交，填的数留着", () => {
    const result = submitStep(form, 2, business(409, "INBOX_NOT_DRAINED", { sku_ids: ["sku_mug", "sku_tee"] }));
    expect(result.outcome).toEqual({ kind: "inbox", skuIds: ["sku_mug", "sku_tee"], requestId: "req_biz" });
    expect(result.clearRows).toBe(false);
    expect(skuLabels(["sku_mug", "sku_tee", "sku_x"], form, { kind: "loading" })).toEqual(["DEMO-MUG-WHT", "DEMO-TEE-BLK-M", "sku_x"]);
    expect(inboxNotice(2)).toEqual({
      title: {
        zh: "没有提交：有 2 个 SKU 的平台订单还没处理完",
        en: "Not submitted: 2 SKUs have platform orders still being processed",
      },
      detail: {
        zh: "过几分钟再提交。一直这样，就去看这些 SKU 的平台订单。",
        en: "Submit again in a few minutes. If this continues, check the platform orders for these SKUs.",
      },
    });
    expect(inboxNotice(1).title.en).toBe("Not submitted: 1 SKU has platform orders still being processed");
  });

  it("count_sku_limit：照 sku_count 与 limit 写一张单最多 100 个", () => {
    const result = submitStep(form, 2, business(422, "INVALID_REQUEST", { reason: "count_sku_limit", limit: 100, sku_count: 104 }));
    expect(result.outcome).toEqual({ kind: "skuLimit", skuCount: 104, limit: 100, requestId: "req_biz" });
    expect(skuLimitNotice(104, 100)).toEqual({
      title: { zh: "没有提交：一张盘点单最多 100 个 SKU", en: "Not submitted: a count can have at most 100 SKUs" },
      detail: {
        zh: "加上这次，这张单会有 104 个 SKU。先确认这张，其余的另开一张。",
        en: "With this batch, this count would have 104 SKUs. Confirm this one first, then open another for the rest.",
      },
    });
    expect(skuLimitNotice(null, 100).detail.zh).toBe("先确认这张，其余的另开一张。");
  });

  it("SKU_MERGED、SKU_NOT_FOUND 标到行上", () => {
    const merged = submitStep(form, 2, business(409, "SKU_MERGED", { sku_id: "sku_tee", merged_into_sku_id: "sku_tee2" }));
    expect(merged.outcome.kind).toBe("merged");
    expect(merged.marks).toEqual({ 2: { kind: "justMerged", targetId: "sku_tee2", targetCode: null } });
    expect(merged.mergedTargets).toEqual(["sku_tee2"]);
    expect(lineMarkText({ kind: "justMerged", targetId: "sku_tee2", targetCode: "DEMO-CAP-BLU" })).toEqual({
      zh: "刚被合并到 DEMO-CAP-BLU，请改填那个编码",
      en: "Just merged into DEMO-CAP-BLU. Enter that code instead",
    });

    const missing = submitStep(form, 2, business(404, "SKU_NOT_FOUND", { sku_ids: ["sku_mug"] }));
    expect(missing.outcome.kind).toBe("skuNotFound");
    expect(missing.marks).toEqual({ 1: { kind: "notFound" } });
    expect(lineMarkText({ kind: "notFound" }).en).toBe("This SKU does not exist. Check the code");
  });

  it("STATE_CONFLICT 自动重读，写别人刚确认或取消、你这次没有生效", () => {
    const result = submitStep(form, 2, business(409, "STATE_CONFLICT"));
    expect(result.outcome).toEqual({ kind: "stateConflict", requestId: "req_biz" });
    expect(result.reread).toBe(true);
    expect(stateConflictNotice("confirmed")).toEqual({
      title: {
        zh: "这张盘点单刚被别人确认，已换成最新的内容",
        en: "Someone else just confirmed this count. The page now shows the latest version",
      },
      detail: { zh: "你这次的操作没有生效。", en: "Your action did not go through." },
    });
    expect(stateConflictNotice("cancelled").title.zh).toContain("取消");
    expect(stateConflictNotice(null).title.en).toBe("Someone else just confirmed or cancelled this count");
  });

  it("COUNT_NOT_FOUND 换成没有这张单；POOL_NOT_LIVE 换掉表单；其余照 errorText", () => {
    expect(submitStep(form, 2, business(404, "COUNT_NOT_FOUND")).notFound).toBe(true);
    expect(submitStep(form, 2, business(409, "POOL_NOT_LIVE")).poolNotLive).toBe(true);
    const other = submitStep(form, 2, business(409, "SOMETHING_NEW"));
    expect(other.outcome.kind).toBe("rejected");
    if (other.outcome.kind === "rejected") expect(other.outcome.title.zh).toContain("没有提交");
    expect(submitStep(form, 2, UNKNOWN).outcome).toEqual({ kind: "none" });
  });

  it("结果未知时只能同键重试，没有放弃", () => {
    const ids = counterIds();
    const opened = open(SUBMIT_SUBMISSION, ids);
    expect(opened.ref).toBeNull();
    const unknown = receive(submit(opened), UNKNOWN, ids);
    expect(sameKeyRetryOnly(unknown)).toBe(true);
    expect(canAbandon(unknown)).toBe(false);
    expect(() => abandon(unknown, ids)).toThrow();
    const retried = submit(unknown);
    expect(retried.key).toBe(opened.key);
    // 再填一批是新的提交、新键。
    const done = receive(retried, success(RAW_COUNT), ids);
    expect(done.key).not.toBe(opened.key);
    expect(SUBMIT_UNKNOWN_HINT.zh).toContain("不能放弃");
  });
});

describe("重新点", () => {
  const mug = lineSkuOf("sku_mug", "DEMO-MUG-WHT");

  it("已在填的行里只把光标移过去", () => {
    const form = formOf(row(1, "DEMO-MUG-WHT", "", "", mug), row(2, "", "", ""));
    expect(recountRow(form, mug)).toEqual({ form, focusKey: 1 });
    const byCode = formOf(row(1, "demo-mug-wht", "5", ""));
    expect(recountRow(byCode, mug).focusKey).toBe(1);
  });

  it("放进第一个整行都空的行（换新 key），件数空着；没有空行就加一行", () => {
    const form = formOf(row(1, "DEMO-B", "1", "0"), row(2, "", "", ""));
    const result = recountRow(form, mug);
    expect(result.focusKey).toBe(3);
    expect(result.form.rows.map((r) => [r.key, r.code, r.shelf, r.unsellable])).toEqual([
      [1, "DEMO-B", "1", "0"],
      [3, "DEMO-MUG-WHT", "", ""],
    ]);
    const full = formOf(row(1, "DEMO-B", "1", "0"));
    expect(recountRow(full, mug).form.rows.map((r) => r.key)).toEqual([1, 2]);
  });

  it("编码没读到时不能重新点", () => {
    expect(recountSku("sku_mug", { kind: "failed", requestId: null })).toBeNull();
    const codes = { kind: "ok" as const, skus: new Map([["sku_mug", skuOf("sku_mug", "DEMO-MUG-WHT")]]) };
    expect(recountSku("sku_mug", codes)?.skuCode).toBe("DEMO-MUG-WHT");
  });

  it("页面状态：重新点移光标，成功后清空填的行并换掉表", () => {
    let state = countPageReducer(INITIAL_COUNT_PAGE, { type: "recount", sku: mug });
    expect(state.form.rows[0]?.code).toBe("DEMO-MUG-WHT");
    expect(state.focus?.n).toBe(1);
    state = countPageReducer(state, { type: "recount", sku: mug });
    expect(state.focus?.n).toBe(2);
    const done = submitStep(state.form, 1, success(RAW_COUNT));
    state = countPageReducer(state, { type: "answered", step: done });
    expect(state.form).toEqual(emptyCountForm());
    expect(state.load.kind).toBe("ok");
  });

  it("迟到的回答丢掉", () => {
    let state = countPageReducer(INITIAL_COUNT_PAGE, { type: "read", seq: 2 });
    state = countPageReducer(state, { type: "arrived", seq: 1, result: { kind: "notFound" } });
    expect(state.load.kind).toBe("loading");
    let list = startListLoad(3);
    list = listArrived(list, 2, { kind: "ok", page: { items: [], next_cursor: null } });
    expect(list.view.kind).toBe("loading");
    expect(INITIAL_COUNTS_LIST.view.kind).toBe("loading");
  });
});

// ======================================================================================
// 确认与取消
// ======================================================================================

interface SentRequest {
  readonly path: string;
  readonly init: RequestInit;
}

/** 记下发出的请求，回答 200 与 `data`。 */
function recordingFetch(sent: SentRequest[], data: unknown): typeof fetch {
  const send = (path: string, init: RequestInit = {}) => {
    sent.push({ path, init });
    return Promise.resolve(new Response(JSON.stringify({ data, request_id: "req_1" }), { status: 200 }));
  };
  return send as unknown as typeof fetch;
}

function headerOf(init: RequestInit, name: string): string | undefined {
  return (init.headers as Record<string, string>)[name];
}

const RAW_CONFIRMED = {
  ...RAW_COUNT,
  status: "confirmed",
  confirmed_at: "2026-12-30T01:44:51.000000Z",
  reason_code: "regular_count",
  confirm_note: null,
  lines: [{ ...RAW_LINE, entry_id: "ent_1" }],
};

const RAW_CANCELLED = { ...RAW_COUNT, status: "cancelled", cancelled_at: "2026-12-30T01:50:12.000000Z", lines: [] };

function lineOf(skuId: string, dShelf: number, dU: number): CountLine {
  return { skuId, shelfCount: 10, unsellableCount: 1, dShelf, dU, submittedAt: "2026-12-30T01:00:00Z" };
}

describe("确认与取消：路径与表示", () => {
  it("两个路径都在 /api/v1/admin/counts/{count_id} 下", () => {
    expect(countConfirmPath("cnt_1")).toBe("/api/v1/admin/counts/cnt_1/confirm");
    expect(countCancelPath("cnt_1")).toBe("/api/v1/admin/counts/cnt_1/cancel");
  });

  it("读出确认的原因与备注；没有的为 null", () => {
    const confirmed = readCount({ ...RAW_CONFIRMED, confirm_note: "架子 A" });
    expect(confirmed?.reasonCode).toBe("regular_count");
    expect(confirmed?.confirmNote).toBe("架子 A");
    expect(countOf().reasonCode).toBeNull();
    expect(countOf().confirmNote).toBeNull();
    const withoutKey = Object.fromEntries(Object.entries(RAW_COUNT).filter(([key]) => key !== "reason_code"));
    expect(readCount(withoutKey)?.reasonCode).toBeNull();
    expect(readCount({ ...RAW_COUNT, reason_code: 3 })).toBeNull();
  });

  it("未确认、已确认、已取消三种显示；认不得的只读", () => {
    expect(countMode(countOf())).toBe("open");
    expect(countMode(countOf({ status: "confirmed" }))).toBe("confirmed");
    expect(countMode(countOf({ status: "cancelled" }))).toBe("cancelled");
    expect(countMode(countOf({ status: "weird" }))).toBe("other");
  });
});

describe("确认的正文与取消", () => {
  it("正文是 reason_code 与填了的 note；没填（或只有空白）的备注不带键", () => {
    expect(buildConfirmBody({ reason: "regular_count", note: "" })).toEqual({ kind: "ready", body: { reason_code: "regular_count" } });
    expect(buildConfirmBody({ reason: "numbers_wrong", note: "   " })).toEqual({ kind: "ready", body: { reason_code: "numbers_wrong" } });
    expect(buildConfirmBody({ reason: "other", note: " 搬仓 " })).toEqual({
      kind: "ready",
      body: { reason_code: "other", note: "搬仓" },
    });
  });

  it("没选原因、选其他没写备注、备注不合格都不拼正文", () => {
    expect(buildConfirmBody(EMPTY_CONFIRM_FORM)).toEqual({ kind: "invalid", check: { reason: true, note: null, ok: false } });
    expect(buildConfirmBody({ reason: "other", note: "  " })).toEqual({
      kind: "invalid",
      check: { reason: false, note: "otherNeedsNote", ok: false },
    });
    expect(checkConfirmForm({ reason: "damaged", note: "" }).reason).toBe(true);
    expect(checkConfirmForm({ reason: "regular_count", note: "a\tb" }).note).toBe("control");
    expect(checkConfirmForm({ reason: "regular_count", note: "x".repeat(501) }).note).toBe("tooLong");
    expect(noteRequired({ reason: "other", note: "" })).toBe(true);
    expect(noteRequired({ reason: "regular_count", note: "" })).toBe(false);
  });

  it("页面只在拼得出正文时才发：拼不出就没有请求", async () => {
    const sent: SentRequest[] = [];
    const fetchFn = recordingFetch(sent, RAW_CONFIRMED);
    for (const form of [EMPTY_CONFIRM_FORM, { reason: "other", note: "" }]) {
      const built = buildConfirmBody(form);
      if (built.kind === "ready") await postConfirmCount("cnt_1", built.body, "adm:K", { fetch: fetchFn });
    }
    expect(sent).toHaveLength(0);
  });

  it("确认带正文与提交键；取消没有正文", async () => {
    const sent: SentRequest[] = [];
    await postConfirmCount("cnt_1", { reason_code: "regular_count" }, "adm:K1", { fetch: recordingFetch(sent, RAW_CONFIRMED) });
    await postCancelCount("cnt_1", "adm:K2", { fetch: recordingFetch(sent, RAW_CANCELLED) });
    const [confirm, cancel] = sent;
    expect(confirm?.path).toBe("/api/v1/admin/counts/cnt_1/confirm");
    expect(confirm?.init.method).toBe("POST");
    expect(confirm?.init.body).toBe(JSON.stringify({ reason_code: "regular_count" }));
    expect(confirm === undefined ? undefined : headerOf(confirm.init, "Idempotency-Key")).toBe("adm:K1");
    expect(cancel?.path).toBe("/api/v1/admin/counts/cnt_1/cancel");
    expect(cancel?.init.method).toBe("POST");
    expect(cancel?.init.body).toBeUndefined();
    expect(cancel === undefined ? undefined : headerOf(cancel.init, "Idempotency-Key")).toBe("adm:K2");
  });
});

describe("确认前的对话框", () => {
  it("会改几个、和账上一样几个、列出有差的；两个差正好抵消的也算会改", () => {
    const count = countOf({ lines: [lineOf("a", -2, 2), lineOf("b", 0, 0), lineOf("c", -3, 0), lineOf("d", 1, -1)] });
    const preview = confirmPreview(count);
    expect(preview.changed.map((l) => l.skuId)).toEqual(["a", "c", "d"]);
    expect(preview.same).toBe(1);
    expect(confirmPreviewText(preview)).toEqual({
      zh: "有 3 个 SKU 的账面会改，另外 1 个点到的和账上一样。",
      en: "The book balance of 3 SKUs will change. The other 1 matches.",
    });
  });

  it("全都没有差：写账面不会改，不列表", () => {
    const preview = confirmPreview(countOf({ lines: [lineOf("a", 0, 0), lineOf("b", 0, 0)] }));
    expect(preview).toEqual({ changed: [], same: 2 });
    expect(confirmPreviewText(preview)).toEqual({
      zh: "点到的和账上都一样，账面不会改。",
      en: "Everything you counted matches the book. The book balance will not change.",
    });
  });

  it("全都有差、只有一个：不写另外几个", () => {
    const preview = confirmPreview(countOf({ lines: [lineOf("a", 2, -2)] }));
    expect(preview.changed).toHaveLength(1);
    expect(confirmPreviewText(preview)).toEqual({ zh: "有 1 个 SKU 的账面会改。", en: "The book balance of 1 SKU will change." });
    expect(confirmPreviewText(confirmPreview(countOf({ lines: [lineOf("a", 1, 0), lineOf("b", 0, 0), lineOf("c", 0, 0)] }))).en).toBe(
      "The book balance of 1 SKU will change. The other 2 match.",
    );
  });

  it("有还没提交的行时两个对话框各多一句", () => {
    expect(hasUnsubmittedRows(emptyCountForm())).toBe(false);
    expect(hasUnsubmittedRows(formOf(row(1, "", "", ""), row(2, "DEMO-A", "", "")))).toBe(true);
    expect(UNSUBMITTED_NOT_COUNTED).toEqual({
      zh: "填了还没提交的不算。",
      en: "Rows you filled in but did not submit are not included.",
    });
    expect(CONFIRM_DIALOG.title).toEqual({ zh: "确认这张盘点单？", en: "Confirm this count?" });
    expect(CANCEL_DIALOG.body).toEqual({
      zh: "已提交的点数会丢掉，账面不变。取消后不能恢复。",
      en: "The submitted counts are lost and stock does not change. This cannot be undone.",
    });
  });
});

describe("确认与取消：回答", () => {
  it("成功：用回答换掉这张单；带重放标记的另写之前已成功；读不出就重读", () => {
    const done = closeStep("confirm", success(RAW_CONFIRMED));
    expect(done.outcome).toEqual({ kind: "done", action: "confirm", replayed: false });
    expect(done.count?.status).toBe("confirmed");
    expect(done.reread).toBe(false);
    expect(closeStep("cancel", success(RAW_CANCELLED, { replayed: true })).outcome).toEqual({
      kind: "done",
      action: "cancel",
      replayed: true,
    });
    expect(closeStep("confirm", success({})).reread).toBe(true);
  });

  it("COUNT_STALE：按 details.sku_ids 写几个要重新点，标到表里", () => {
    const step = closeStep("confirm", business(409, "COUNT_STALE", { sku_ids: ["sku_mug"] }));
    expect(step.outcome).toEqual({ kind: "stale", skuIds: ["sku_mug"], requestId: "req_biz" });
    expect(step.stale).toEqual(["sku_mug"]);
    expect(staleNotice(1)).toEqual({
      title: { zh: "没有确认：有 1 个 SKU 要重新点", en: "Not confirmed: 1 SKU must be counted again" },
      detail: {
        zh: "提交点数之后，它的账面被别的盘点或更正改过。只重新点标出的，别的不用动。",
        en: "Another count or a correction changed its book balance after you submitted. Count only the marked SKU again. Leave the others.",
      },
    });
    expect(staleNotice(2).title).toEqual({ zh: "没有确认：有 2 个 SKU 要重新点", en: "Not confirmed: 2 SKUs must be counted again" });
    expect(staleNotice(2).detail.en).toContain("marked SKUs");
    expect(STALE_MARK).toEqual({ zh: "要重新点", en: "Count again" });
  });

  it("COUNT_BELOW_COMMITMENTS：列出账面、已预留、不可售与还差几件，下一步是先处理订单再直接确认", () => {
    const details = {
      skus: [
        { sku_id: "sku_mug", stock_balance: 2, reserved: 5, unavailable: 1, paid_pending_dispatch: 0, shortfall: 4 },
        { sku_id: "bad" },
      ],
    };
    const step = closeStep("confirm", business(409, "COUNT_BELOW_COMMITMENTS", details));
    expect(step.outcome).toEqual({
      kind: "belowCommitments",
      skus: [{ skuId: "sku_mug", stockBalance: 2, reserved: 5, unavailable: 1, shortfall: 4 }],
      requestId: "req_biz",
    });
    expect(step.reread).toBe(false);
    expect(belowCommitmentsNotice(1)).toEqual({
      title: {
        zh: "没有确认：有 1 个 SKU 点到的不够已经卖出的",
        en: "Not confirmed: for 1 SKU, you counted fewer than already sold",
      },
      detail: {
        zh: "先处理缺货的订单，再直接点“确认盘点”，不用重新点数。",
        en: "Deal with the orders you cannot fill, then choose “Confirm count”. You do not need to count again.",
      },
    });
    expect(belowCommitmentsNotice(3).title.en).toBe("Not confirmed: for 3 SKUs, you counted fewer than already sold");
  });

  it("被 COUNT_BELOW_COMMITMENTS 拒绝后再确认是新的提交键（契约 §6.6）", () => {
    const ids = counterIds();
    const opened = open(CONFIRM_SUBMISSION, ids);
    const rejected = receive(submit(opened), business(409, "COUNT_BELOW_COMMITMENTS", { skus: [] }), ids);
    expect(rejected.phase).toBe("editing");
    expect(rejected.key).not.toBe(opened.key);
  });

  it("422 count_has_no_lines：写还没有提交", () => {
    const step = closeStep("confirm", business(422, "INVALID_REQUEST", { reason: "count_has_no_lines" }));
    expect(step.outcome).toEqual({ kind: "noLines", requestId: "req_biz" });
    expect(NO_LINES_NOTICE).toEqual({
      title: { zh: "没有确认：还没有提交任何 SKU", en: "Not confirmed: no SKUs have been submitted yet" },
      detail: { zh: "先提交点到的数，再确认。", en: "Submit counts first, then confirm." },
    });
    expect(NO_LINES_HINT).toEqual({
      zh: "还没有提交任何 SKU，提交后才能确认。",
      en: "No SKUs submitted yet. Submit counts before you confirm.",
    });
    const other422 = closeStep("confirm", business(422, "INVALID_REQUEST", { field: "reason_code" }));
    expect(other422.outcome.kind === "rejected" && other422.outcome.detail?.zh).toContain("reason_code");
  });

  it("STATE_CONFLICT：自动重读，页面上方写别人刚确认或取消、你这次没有生效", () => {
    for (const action of ["confirm", "cancel"] as const) {
      const step = closeStep(action, business(409, "STATE_CONFLICT", { status: "confirmed" }));
      expect(step.reread).toBe(true);
      expect(step.conflict).toEqual({ requestId: "req_biz" });
      expect(step.outcome).toEqual({ kind: "none" });
    }
    let state = countPageReducer(INITIAL_COUNT_PAGE, { type: "closeAnswered", step: closeStep("cancel", business(409, "STATE_CONFLICT")) });
    expect(state.outcome).toEqual({ kind: "stateConflict", requestId: "req_biz" });
    state = countPageReducer(state, { type: "read", seq: 2 });
    state = countPageReducer(state, { type: "arrived", seq: 2, result: { kind: "ok", count: countOf({ status: "confirmed" }) } });
    expect(state.outcome.kind).toBe("stateConflict");
    expect(stateConflictNotice("confirmed").detail).toEqual({ zh: "你这次的操作没有生效。", en: "Your action did not go through." });
  });

  it("COUNT_NOT_FOUND 换成没有这张单；其余的码照 errorText，写没有确认或没有取消", () => {
    const missing = closeStep("cancel", business(404, "COUNT_NOT_FOUND"));
    expect(missing.notFound).toBe(true);
    const state = countPageReducer(INITIAL_COUNT_PAGE, { type: "closeAnswered", step: missing });
    expect(state.load).toEqual({ kind: "notFound" });

    const other = closeStep("confirm", business(403, "FORBIDDEN_ROLE"));
    expect(other.outcome.kind).toBe("rejected");
    if (other.outcome.kind === "rejected") {
      expect(other.outcome.title.zh).toContain("没有确认");
      expect(other.outcome.title.en).toContain("The count was not confirmed.");
    }
    const cancelled = closeStep("cancel", business(409, "SOMETHING_NEW"));
    if (cancelled.outcome.kind === "rejected") expect(cancelled.outcome.title.zh).toContain("没有取消");
    expect(closeStep("confirm", UNKNOWN).outcome).toEqual({ kind: "none" });
  });

  it("被拒时填的原因与备注留着", () => {
    let state = countPageReducer(INITIAL_COUNT_PAGE, { type: "confirmForm", form: { reason: "other", note: "搬仓" } });
    state = countPageReducer(state, { type: "closeSent", action: "confirm", body: { reason_code: "other", note: "搬仓" } });
    state = countPageReducer(state, { type: "closeAnswered", step: closeStep("confirm", business(409, "COUNT_BELOW_COMMITMENTS")) });
    expect(state.confirmForm).toEqual({ reason: "other", note: "搬仓" });
    expect(state.closeOutcome.kind).toBe("belowCommitments");
  });
});

describe("要重新点的标记", () => {
  const mug = lineSkuOf("sku_mug", "DEMO-MUG-WHT");

  it("重新提交过的去掉标记，别的留着；都重新点过了，上面那句也去掉", () => {
    expect(clearStale(["sku_mug", "sku_tee"], ["sku_mug"])).toEqual(["sku_tee"]);
    const staleStep = closeStep("confirm", business(409, "COUNT_STALE", { sku_ids: ["sku_mug", "sku_tee"] }));
    let state = countPageReducer(INITIAL_COUNT_PAGE, { type: "closeAnswered", step: staleStep });
    expect(state.stale).toEqual(["sku_mug", "sku_tee"]);

    const first = { skus: [{ sku_id: "sku_mug", shelf_count: 112, unsellable_count: 3 }] };
    state = countPageReducer(state, { type: "sent", body: first });
    state = countPageReducer(state, { type: "answered", step: submitStep(formOf(row(1, "DEMO-MUG-WHT", "112", "3", mug)), 1, success(RAW_COUNT)) });
    expect(state.stale).toEqual(["sku_tee"]);
    expect(state.closeOutcome.kind).toBe("stale");

    const second = { skus: [{ sku_id: "sku_tee", shelf_count: 140, unsellable_count: 4 }] };
    state = countPageReducer(state, { type: "sent", body: second });
    state = countPageReducer(state, { type: "answered", step: submitStep(emptyCountForm(), 1, success(RAW_COUNT)) });
    expect(state.stale).toEqual([]);
    expect(state.closeOutcome.kind).toBe("none");
  });

  it("提交被拒时标记不动", () => {
    const staleStep = closeStep("confirm", business(409, "COUNT_STALE", { sku_ids: ["sku_mug"] }));
    let state = countPageReducer(INITIAL_COUNT_PAGE, { type: "closeAnswered", step: staleStep });
    state = countPageReducer(state, { type: "sent", body: { skus: [{ sku_id: "sku_mug", shelf_count: 1, unsellable_count: 0 }] } });
    state = countPageReducer(state, { type: "answered", step: submitStep(emptyCountForm(), 1, business(409, "INBOX_NOT_DRAINED")) });
    expect(state.stale).toEqual(["sku_mug"]);
  });
});

describe("三样操作互相挡；结果未知只能同键重试", () => {
  const ids = counterIds();
  const idle = open(CONFIRM_SUBMISSION, ids);
  const idleCancel = open(CANCEL_SUBMISSION, ids);

  it("一个 SKU 都没提交时确认不能点，取消照样可以", () => {
    const controls = closeControls(countOf({ lines: [] }), false, idle, idleCancel);
    expect(controls.noLines).toBe(true);
    expect(controls.confirmDisabled).toBe(true);
    expect(controls.cancelDisabled).toBe(false);
    expect(closeControls(countOf(), false, idle, idleCancel)).toEqual({
      confirmDisabled: false,
      cancelDisabled: false,
      fieldsLocked: false,
      submitBlocked: false,
      noLines: false,
    });
  });

  it("提交点到的数在路上或结果未知：确认与取消都不能点", () => {
    const controls = closeControls(countOf(), true, idle, idleCancel);
    expect(controls.confirmDisabled).toBe(true);
    expect(controls.cancelDisabled).toBe(true);
    expect(controls.fieldsLocked).toBe(true);
  });

  it("确认在路上：确认、取消、提交都不能点；结果未知：只有同键重试", () => {
    const sending = submit(idle);
    const busy = closeControls(countOf(), false, sending, idleCancel);
    expect(busy).toMatchObject({ confirmDisabled: true, cancelDisabled: true, submitBlocked: true, fieldsLocked: true });

    const unknown = receive(sending, UNKNOWN, ids);
    expect(sameKeyRetryOnly(unknown)).toBe(true);
    expect(canAbandon(unknown)).toBe(false);
    expect(() => abandon(unknown, ids)).toThrow();
    expect(() => edit(unknown, ids)).toThrow();
    const controls = closeControls(countOf(), false, unknown, idleCancel);
    expect(controls).toMatchObject({ confirmDisabled: false, cancelDisabled: true, submitBlocked: true, fieldsLocked: true });
    expect(submit(unknown).key).toBe(idle.key);
    expect(closeUnknownNotice("confirm").title).toEqual({ zh: "不知道盘点单有没有确认", en: "We do not know if the count was confirmed" });
  });

  it("取消结果未知：只有同键重试，确认与提交不能点", () => {
    const unknown = receive(submit(idleCancel), UNKNOWN, ids);
    expect(sameKeyRetryOnly(unknown)).toBe(true);
    expect(canAbandon(unknown)).toBe(false);
    const controls = closeControls(countOf(), false, idle, unknown);
    expect(controls).toMatchObject({ confirmDisabled: true, cancelDisabled: false, submitBlocked: true });
    expect(submit(unknown).key).toBe(idleCancel.key);
    expect(closeUnknownNotice("cancel").title.zh).toBe("不知道盘点单有没有取消");
  });

  it("重新读取：已确认或已取消就换成只读；还是未确认就留着原来那次提交", () => {
    const unknown = receive(submit(idle), UNKNOWN, ids);
    let state = countPageReducer(INITIAL_COUNT_PAGE, { type: "arrived", seq: 1, result: { kind: "ok", count: countOf() } });
    state = countPageReducer(state, { type: "closeSent", action: "confirm", body: { reason_code: "regular_count" } });
    state = countPageReducer(state, { type: "closeAnswered", step: closeStep("confirm", UNKNOWN) });

    // 还是未确认：确认一块照旧，同一个键、同一份正文。
    state = countPageReducer(state, { type: "read", seq: 2 });
    state = countPageReducer(state, { type: "arrived", seq: 2, result: { kind: "ok", count: countOf() } });
    expect(state.load.kind === "ok" && countMode(state.load.count)).toBe("open");
    expect(state.sentConfirm).toEqual({ reason_code: "regular_count" });
    expect(submit(unknown).key).toBe(idle.key);

    // 已确认：只读，没有绿色提示（不是这一页刚确认的）。
    state = countPageReducer(state, { type: "read", seq: 3 });
    state = countPageReducer(state, { type: "arrived", seq: 3, result: readCountAnswer(success(RAW_CONFIRMED)) });
    expect(state.load.kind === "ok" && countMode(state.load.count)).toBe("confirmed");
    expect(state.closeOutcome.kind).toBe("none");

    // 已取消：同样只读。
    state = countPageReducer(state, { type: "read", seq: 4 });
    state = countPageReducer(state, { type: "arrived", seq: 4, result: readCountAnswer(success(RAW_CANCELLED)) });
    expect(state.load.kind === "ok" && countMode(state.load.count)).toBe("cancelled");
  });
});

describe("确认之后", () => {
  it("绿色提示写改了几个 SKU", () => {
    expect(confirmedNotice(2)).toEqual({
      title: { zh: "盘点已确认，账面已改", en: "Count confirmed. Stock updated" },
      detail: {
        zh: "改了 2 个 SKU。可用变少的，点开 SKU 看未分配有没有小于 0。",
        en: "2 SKUs changed. If available stock went down, open the SKU and check that unallocated is not below 0.",
      },
    });
    expect(confirmedNotice(0).title.zh).toBe("盘点已确认，账面没有改");
  });

  it("有差的 SKU 各一个看流水的链接：打开后已选好 SKU、最近 7 天；按表里的先后，最多 5 个", () => {
    const lines = [lineOf("a", -2, 2), lineOf("b", 0, 0), lineOf("c", 1, -1), ...["d", "e", "f", "g"].map((id) => lineOf(id, 1, 0))];
    const codes = { kind: "ok" as const, skus: new Map([["a", skuOf("a", "DEMO-MUG-WHT")]]) };
    const links = countLedgerLinks(countOf({ status: "confirmed", lines }), codes);
    expect(links.map((link) => link.skuId)).toEqual(["a", "c", "d", "e", "f"]);
    const [first, second] = links;
    expect(first?.href.startsWith("/admin/audit/ledger?")).toBe(true);
    const href = first?.href ?? "";
    expect(readLedgerQuery(href.slice(href.indexOf("?")))).toEqual({ skuId: "a", range: "7d", from: null, to: null });
    expect(first?.text).toEqual({ zh: "看 DEMO-MUG-WHT 的流水", en: "View ledger of DEMO-MUG-WHT" });
    // 编码没读到的写 ID。
    expect(second?.text.en).toBe("View ledger of c");
    expect(countLedgerLinks(countOf({ lines: [lineOf("a", 0, 0)] }), codes)).toEqual([]);
  });

  it("确认成功后页面换成回答里的单，标记清掉", () => {
    let state = countPageReducer(INITIAL_COUNT_PAGE, {
      type: "closeAnswered",
      step: closeStep("confirm", business(409, "COUNT_STALE", { sku_ids: ["sku_mug"] })),
    });
    state = countPageReducer(state, { type: "closeAnswered", step: closeStep("confirm", success(RAW_CONFIRMED, { replayed: true })) });
    expect(state.load.kind === "ok" && state.load.count.status).toBe("confirmed");
    expect(state.stale).toEqual([]);
    expect(state.closeOutcome).toEqual({ kind: "done", action: "confirm", replayed: true });
  });
});
