import { afterEach, describe, expect, it, vi } from "vitest";

import { firstPage, goNext, loaded } from "../lib/paging";
import type { Answer } from "../lib/request";
import {
  CORRECTABLE_TYPES,
  CORRECTION_LOOKUP_LIMIT,
  CORRECTIONS_PATH,
  CORRECTION_SUBMISSION,
  ENTRY_TYPE_NAMES,
  LEDGER_PATH,
  NOT_FOUND_NOTICE,
  blockNotice,
  buildCorrectionBody,
  canCorrect,
  changeSentences,
  changedQuantities,
  checkCorrection,
  clearLedger,
  correctedNoticeView,
  correctedOnPage,
  correctionHref,
  correctionLookupPath,
  correctionPreview,
  correctionStep,
  correctionTarget,
  deltaText,
  describeEntry,
  emptyText,
  entriesById,
  entryTypeName,
  knownSkuId,
  ledgerArrived,
  ledgerFromEntry,
  ledgerHref,
  ledgerLinkText,
  ledgerPath,
  ledgerResult,
  ledgerNotLoadedText,
  openBlockNotice,
  openingList,
  peekCorrectedNotice,
  platformOrderRef,
  postCorrection,
  putCorrectedNotice,
  quantityText,
  readCorrectionQuery,
  readCorrectionResult,
  readEntry,
  readLedgerPage,
  readLedgerQuery,
  readRangeInputs,
  redoHint,
  redoLink,
  resolveFilter,
  skuHeadFrom,
  skuLedgerHref,
  skuMerged,
  startLedgerLoad,
  takeCorrectedNotice,
  type Block,
  type CorrectedNotice,
  type LedgerEntry,
  type LedgerFilter,
  type SkuHead,
} from "./ledger";
import type { Sku } from "./catalog";
import { stockImportNewHref } from "./stockImports";
import { adjustmentHref, receiptHref } from "./stockOps";

// --- 小工具 ---

const ZERO = { stock_balance: 0, reserved: 0, unavailable: 0, paid_pending_dispatch: 0 };

function rawEntry(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    entry_id: "led_1",
    pool_id: "pool_1",
    sku_id: "sku_1",
    entry_type: "RECEIPT",
    deltas: { ...ZERO, stock_balance: 24 },
    after: { stock_balance: 142, reserved: 0, unavailable: 0, paid_pending_dispatch: 2 },
    balance_version_after: 4,
    channel_id: null,
    source_type: "receipt",
    source_ref: "adm-rcp-01JFZD3E6P9R2S5U8X1Z4B7CFM",
    line_ref: "1",
    command_id: "cmd_1",
    actor_ref: "adm_1",
    actor_role: "stock_admin",
    reason_code: "purchase",
    note: "第一批到货",
    request_id: "req_1",
    corrects_entry_id: null,
    occurred_at: "2026-12-28T01:20:14.000000Z",
    recorded_at: "2026-12-28T01:20:14.123456Z",
    ...extra,
  };
}

function entry(extra: Record<string, unknown> = {}): LedgerEntry {
  const read = readEntry(rawEntry(extra));
  if (read === null) throw new Error("bad test entry");
  return read;
}

function success(data: unknown, status = 201, replayed = false): Answer {
  return { kind: "success", status, data, requestId: "req_ok", replayed };
}

function business(code: string, details: unknown = null, status = 409): Answer {
  return {
    kind: "business",
    status,
    error: { code, message: "msg", retryable: false, details },
    requestId: "req_biz",
    replayed: false,
  };
}

const NOW = Date.UTC(2026, 11, 30, 4, 0, 0);
const NO_PAGE: ReadonlyMap<string, LedgerEntry> = new Map();

function sku(id: string, code: string, merged: string | null = null): Sku {
  return {
    skuId: id,
    productId: "prd_1",
    skuCode: code,
    barcode: null,
    name: `${code} name`,
    referencePrice: null,
    status: merged === null ? "active" : "inactive",
    productStatus: "active",
    mergedIntoSkuId: merged,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000000Z",
    updatedAt: "2026-12-01T00:00:00.000000Z",
  };
}

afterEach(() => {
  takeCorrectedNotice(null);
});

// ======================================================================================
// 查询串与筛选
// ======================================================================================

describe("readLedgerQuery 与 ledgerHref", () => {
  it("缺省是还没选 SKU、最近 30 天", () => {
    expect(readLedgerQuery("")).toEqual({ skuId: null, range: "30d", from: null, to: null });
  });

  it("四种时间都能来回互转", () => {
    for (const range of ["7d", "30d", "all"] as const) {
      const href = ledgerHref({ skuId: "sku_1", range });
      expect(href.startsWith("/admin/audit/ledger?")).toBe(true);
      expect(readLedgerQuery(href.slice(href.indexOf("?")))).toEqual({ skuId: "sku_1", range, from: null, to: null });
    }
    const custom = { skuId: "sku_1", range: "custom", from: "2026-12-27T00:00:00+08:00", to: "2026-12-28T12:00:00+08:00" } as const;
    const href = ledgerHref(custom);
    expect(readLedgerQuery(href.slice(href.indexOf("?")))).toEqual(custom);
  });

  it("自己选起止可以只填一头或都不填", () => {
    const href = ledgerHref({ skuId: "sku_1", range: "custom", from: "2026-12-27T00:00:00Z", to: null });
    expect(readLedgerQuery(href.slice(href.indexOf("?")))).toEqual({
      skuId: "sku_1",
      range: "custom",
      from: "2026-12-27T00:00:00Z",
      to: null,
    });
  });

  it("格式不对的当作没有", () => {
    expect(readLedgerQuery("?sku_id=a%20b&range=90d").skuId).toBeNull();
    expect(readLedgerQuery("?sku_id=%3Cx%3E").skuId).toBeNull();
    expect(readLedgerQuery("?range=90d").range).toBe("30d");
    const q = readLedgerQuery("?sku_id=sku_1&range=custom&from=2026-12-01&to=yesterday");
    expect(q).toEqual({ skuId: "sku_1", range: "custom", from: null, to: null });
  });

  it("不是自己选起止时不读起止", () => {
    expect(readLedgerQuery("?sku_id=sku_1&range=7d&from=2026-12-27T00:00:00Z").from).toBeNull();
    expect(ledgerHref({ skuId: "sku_1", range: "7d", from: "2026-12-27T00:00:00Z" })).not.toContain("from=");
  });
});

describe("resolveFilter：起点只算一次，翻页时不变", () => {
  it("最近 7 天、最近 30 天按给的时钟算起点，不带止", () => {
    const seven = resolveFilter({ skuId: "sku_1", range: "7d", from: null, to: null }, NOW);
    expect(seven).toEqual({
      kind: "ok",
      filter: { skuId: "sku_1", range: "7d", from: new Date(NOW - 7 * 86_400_000).toISOString(), to: null },
    });
    const thirty = resolveFilter({ skuId: "sku_1", range: "30d", from: null, to: null }, NOW);
    expect(thirty.kind === "ok" && thirty.filter.from).toBe(new Date(NOW - 30 * 86_400_000).toISOString());
  });

  it("全部时间不带起止，自己选的原样带", () => {
    expect(resolveFilter({ skuId: "sku_1", range: "all", from: null, to: null }, NOW)).toEqual({
      kind: "ok",
      filter: { skuId: "sku_1", range: "all", from: null, to: null },
    });
    const custom = resolveFilter({ skuId: "sku_1", range: "custom", from: "2026-12-27T00:00:00+08:00", to: null }, NOW);
    expect(custom.kind === "ok" && custom.filter.from).toBe("2026-12-27T00:00:00+08:00");
  });

  it("起不早于止时不发请求；还没选 SKU 不读", () => {
    const same = "2026-12-27T00:00:00+08:00";
    expect(resolveFilter({ skuId: "sku_1", range: "custom", from: same, to: same }, NOW).kind).toBe("badOrder");
    expect(
      resolveFilter({ skuId: "sku_1", range: "custom", from: "2026-12-28T00:00:00Z", to: "2026-12-27T00:00:00Z" }, NOW).kind,
    ).toBe("badOrder");
    expect(resolveFilter({ skuId: null, range: "7d", from: null, to: null }, NOW).kind).toBe("noSku");
    expect(openingList({ skuId: "sku_1", range: "custom", from: same, to: same }).view.kind).toBe("idle");
    expect(openingList({ skuId: "sku_1", range: "7d", from: null, to: null }).view.kind).toBe("loading");
  });

  it("翻页沿用同一份筛选：起点不变，只多了 after", () => {
    const resolved = resolveFilter({ skuId: "sku_1", range: "7d", from: null, to: null }, NOW);
    if (resolved.kind !== "ok") throw new Error("expected ok");
    const first = new URL(ledgerPath("pool_1", resolved.filter, null), "https://x.invalid");
    const second = new URL(ledgerPath("pool_1", resolved.filter, "v1.12.abcdef0123456789"), "https://x.invalid");
    expect(first.pathname).toBe(LEDGER_PATH);
    expect(first.searchParams.get("from")).toBe(second.searchParams.get("from"));
    expect(first.searchParams.get("pool_id")).toBe("pool_1");
    expect(first.searchParams.get("sku_id")).toBe("sku_1");
    expect(first.searchParams.get("limit")).toBe("50");
    expect(first.searchParams.has("after")).toBe(false);
    expect(first.searchParams.has("to")).toBe(false);
    expect(second.searchParams.get("after")).toBe("v1.12.abcdef0123456789");
  });

  it("列表：迟到的回答丢掉，读到时算出下一页，清掉后不留旧内容", () => {
    const filter: LedgerFilter = { skuId: "sku_1", range: "all", from: null, to: null };
    const page = { entries: [entry()], nextCursor: "v1.4.x" };
    const started = startLedgerLoad(filter, firstPage(), 2);
    expect(ledgerArrived(started, 1, filter, { kind: "ok", page })).toBe(started);
    const arrived = ledgerArrived(started, 2, filter, { kind: "ok", page });
    expect(arrived.view).toEqual({ kind: "ok", entries: page.entries });
    expect(arrived.pager.next).toBe("v1.4.x");
    expect(arrived.filter).toBe(filter);
    const next = startLedgerLoad(filter, goNext(arrived.pager), 3);
    expect(next.view.kind).toBe("loading");
    expect(next.filter?.from).toBe(filter.from);
    expect(clearLedger(4)).toEqual({ seq: 4, filter: null, pager: firstPage(), view: { kind: "idle" } });
    // 没有新记录时 next_cursor 原样返回：不再有下一页。
    expect(loaded(goNext(arrived.pager), "v1.4.x", { items: [], next_cursor: "v1.4.x" }).next).toBeNull();
  });
});

describe("readRangeInputs：两个输入框", () => {
  it("不是自己选起止时不看输入框", () => {
    expect(readRangeInputs({ range: "7d", from: "garbage", to: "" })).toEqual({ kind: "ok", range: "7d", from: null, to: null });
  });

  it("按 UTC+8 换成带偏移的时间；都可不填", () => {
    expect(readRangeInputs({ range: "custom", from: "2026-12-27T00:00", to: "2026-12-28T12:00" })).toEqual({
      kind: "ok",
      range: "custom",
      from: "2026-12-27T00:00:00+08:00",
      to: "2026-12-28T12:00:00+08:00",
    });
    expect(readRangeInputs({ range: "custom", from: "", to: "" })).toEqual({ kind: "ok", range: "custom", from: null, to: null });
  });

  it("格式不对、起不早于止都标出来", () => {
    expect(readRangeInputs({ range: "custom", from: "2026-13-01T00:00", to: "" })).toEqual({
      kind: "invalid",
      check: { from: true, to: false, order: false, ok: false },
    });
    expect(readRangeInputs({ range: "custom", from: "2026-12-28T00:00", to: "2026-12-28T00:00" })).toEqual({
      kind: "invalid",
      check: { from: false, to: false, order: true, ok: false },
    });
  });
});

describe("没有流水", () => {
  it("全部时间写还没有变动，别的写这段时间", () => {
    expect(emptyText("all")).toEqual({ zh: "这个 SKU 还没有库存变动。", en: "No stock changes for this SKU yet." });
    expect(emptyText("30d")).toEqual({ zh: "最近 30 天没有库存变动。", en: "No stock changes in the last 30 days." });
    expect(emptyText("7d").en).toBe("No stock changes in the last 7 days.");
    expect(emptyText("custom").zh).toBe("这段时间没有库存变动。");
  });
});

// ======================================================================================
// 流水的表示
// ======================================================================================

describe("readEntry 与 readLedgerPage", () => {
  it("读出四个量的增量与写后的值", () => {
    const e = entry();
    expect(e.deltas).toEqual({ stockBalance: 24, reserved: 0, unavailable: 0, paidPendingDispatch: 0 });
    expect(e.after.paidPendingDispatch).toBe(2);
    expect(e.recordedAt).toBe("2026-12-28T01:20:14.123456Z");
    expect(changedQuantities(e)).toEqual(["stockBalance"]);
  });

  it("形状不对为 null", () => {
    expect(readEntry(rawEntry({ deltas: { ...ZERO, stock_balance: "24" } }))).toBeNull();
    expect(readEntry(rawEntry({ note: 3 }))).toBeNull();
    expect(readEntry(rawEntry({ entry_id: "" }))).toBeNull();
    expect(readLedgerPage({ entries: [rawEntry()], next_cursor: null })?.entries).toHaveLength(1);
    expect(readLedgerPage({ entries: [rawEntry(), { entry_id: 1 }], next_cursor: null })).toBeNull();
    expect(readLedgerPage({ items: [] })).toBeNull();
  });

  it("404 SKU_NOT_FOUND 是没有这个 SKU；别的读失败写原因", () => {
    expect(ledgerResult(business("SKU_NOT_FOUND", null, 404), ledgerNotLoadedText)).toEqual({ kind: "skuNotFound" });
    const failed = ledgerResult({ kind: "unknown", status: 500, reason: "server_error", requestId: "req_x" }, ledgerNotLoadedText);
    expect(failed).toEqual({
      kind: "failed",
      text: { zh: "服务暂时不可用，没有读到流水", en: "Service unavailable. The ledger was not loaded." },
      requestId: "req_x",
    });
  });

  it("增减写 + 与 U+2212", () => {
    expect(deltaText(24)).toBe("+24");
    expect(deltaText(-24)).toBe("−24");
    expect(quantityText(-2)).toBe("−2");
    expect(quantityText(4)).toBe("4");
    expect(deltaText(0)).toBe("0");
  });
});

describe("18 种类型的名称", () => {
  const expected: Record<string, [string, string]> = {
    OPENING_BALANCE: ["期初", "Opening stock"],
    RECEIPT: ["收货", "Receipt"],
    MARK_UNAVAILABLE: ["标不可售", "Mark unavailable"],
    RESTORE_AVAILABLE: ["恢复可售", "Restore to available"],
    WRITE_OFF: ["报损", "Write off"],
    COUNT_ADJUSTMENT: ["盘点差异", "Count adjustment"],
    CORRECTION: ["更正", "Correction"],
    RESERVE: ["预留", "Reservation"],
    RELEASE: ["释放预留", "Reservation released"],
    SALE_COMMIT: ["销售扣数", "Sale"],
    LATE_SALE_COMMIT: ["晚付款扣数", "Late sale"],
    DISPATCH: ["交运", "Dispatch"],
    REFUND_RESTOCK: ["退款回库", "Refund restock"],
    RETURN_SELLABLE: ["退货可售", "Return, sellable"],
    RETURN_UNSELLABLE: ["退货不可售", "Return, unsellable"],
    MERGE_TRANSFER_OUT: ["合并转出", "Merged out"],
    MERGE_TRANSFER_IN: ["合并转入", "Merged in"],
    DEMO_RESET: ["Demo 重置", "Demo reset"],
  };

  it("中英都照视觉稿", () => {
    expect(Object.keys(ENTRY_TYPE_NAMES)).toHaveLength(18);
    for (const [type, [zh, en]] of Object.entries(expected)) {
      expect(entryTypeName(type)).toEqual({ zh, en });
    }
  });

  it("不认得的原样显示", () => {
    expect(entryTypeName("NEW_KIND")).toEqual({ zh: "NEW_KIND", en: "NEW_KIND" });
  });
});

// ======================================================================================
// 说明
// ======================================================================================

describe("describeEntry：按 source_type 写说明", () => {
  it("期初写导入期初", () => {
    const e = entry({ entry_type: "OPENING_BALANCE", source_type: "stock_import", source_ref: "imp_1", reason_code: null, note: null });
    expect(describeEntry(e, NO_PAGE)).toEqual({ text: { zh: "导入期初", en: "Imported opening stock" }, code: null });
  });

  it("收货、不可售调整、盘点写原因名称与备注", () => {
    expect(describeEntry(entry(), NO_PAGE)).toEqual({
      text: { zh: "进货，第一批到货", en: "Purchase. 第一批到货" },
      code: null,
    });
    const adj = entry({ entry_type: "MARK_UNAVAILABLE", source_type: "unavailable_adjustment", reason_code: "damaged", note: null });
    expect(describeEntry(adj, NO_PAGE).text).toEqual({ zh: "破损", en: "Damaged" });
    const count = entry({ entry_type: "COUNT_ADJUSTMENT", source_type: "count", reason_code: null, note: "Box crushed" });
    expect(describeEntry(count, NO_PAGE).text).toEqual({ zh: "Box crushed", en: "Box crushed" });
    const bare = entry({ source_type: "receipt", reason_code: null, note: null });
    expect(describeEntry(bare, NO_PAGE)).toEqual({ text: null, code: null });
    // 不认得的原因代码原样写。
    expect(describeEntry(entry({ reason_code: "odd_code", note: null }), NO_PAGE).text).toEqual({ zh: "odd_code", en: "odd_code" });
  });

  it("更正写原因、备注与更正哪一条：在本页写时间与类型，不在写流水 ID", () => {
    const original = entry({ entry_id: "led_orig", recorded_at: "2026-12-28T01:20:58.000000Z" });
    const correction = entry({
      entry_id: "led_corr",
      entry_type: "CORRECTION",
      source_type: "correction",
      source_ref: "led_orig",
      corrects_entry_id: "led_orig",
      reason_code: "recorded_twice",
      note: null,
    });
    expect(describeEntry(correction, entriesById([original, correction])).text).toEqual({
      zh: "重复录了，更正 2026-12-28 09:20:58 的收货",
      en: "Recorded twice. Corrects the receipt of 2026-12-28 09:20:58",
    });
    expect(describeEntry(correction, entriesById([correction])).text).toEqual({
      zh: "重复录了，更正流水 led_orig",
      en: "Recorded twice. Corrects entry led_orig",
    });
  });

  it("预留与确认销售写订单与引用", () => {
    const ref = "shp:123456:2612270K7M2";
    for (const source_type of ["reservation", "sale_commit"]) {
      const e = entry({ entry_type: "RESERVE", source_type, source_ref: ref });
      expect(describeEntry(e, NO_PAGE)).toEqual({ text: { zh: "订单", en: "Order" }, code: ref });
    }
  });

  it("发货、退款回库、退货验收的平台订单引用去掉单据后缀", () => {
    const cases: [string, string, string][] = [
      ["dispatch", "shp:123456:2612270K7M2:d:SPXMY1234", "shp:123456:2612270K7M2"],
      ["refund_restock", "tts:shop9:57712:r:RF-1", "tts:shop9:57712"],
      ["return_receipt", "shp:123456:2612270K7M2:x:m1", "shp:123456:2612270K7M2"],
    ];
    for (const [source_type, ref, order] of cases) {
      const e = entry({ entry_type: "DISPATCH", source_type, source_ref: ref });
      expect(describeEntry(e, NO_PAGE)).toEqual({ text: { zh: "订单", en: "Order" }, code: order });
    }
  });

  it("找不到后缀就不去；不是平台订单的答没有", () => {
    expect(platformOrderRef("dispatch", "shp:1:A")).toBe("shp:1:A");
    expect(platformOrderRef("dispatch", "shp:1:A:r:B")).toBe("shp:1:A:r:B");
    expect(platformOrderRef("dispatch", "erp-shipment-77")).toBeNull();
  });

  it("订单号里也有同样的字样时，只从最后一个后缀起去掉", () => {
    expect(platformOrderRef("dispatch", "shp:d:A:d:P")).toBe("shp:d:A");
    expect(platformOrderRef("dispatch", "shp:1:d:d:P")).toBe("shp:1:d");
    expect(platformOrderRef("dispatch", "shp:1:A:d:d:P")).toBe("shp:1:A:d");
  });

  it("不是平台订单的照原文写单据", () => {
    const e = entry({ entry_type: "DISPATCH", source_type: "dispatch", source_ref: "erp-shipment-77" });
    expect(describeEntry(e, NO_PAGE)).toEqual({ text: { zh: "单据", en: "Document" }, code: "erp-shipment-77" });
  });

  it("SKU 合并与 Demo 重置只写类型名", () => {
    const merge = entry({ entry_type: "MERGE_TRANSFER_OUT", source_type: "sku_merge", source_ref: "mrg_1" });
    expect(describeEntry(merge, NO_PAGE)).toEqual({ text: { zh: "合并转出", en: "Merged out" }, code: null });
    const demo = entry({ entry_type: "DEMO_RESET", source_type: "demo_reset", source_ref: "pool_1:2026-12-30" });
    expect(describeEntry(demo, NO_PAGE)).toEqual({ text: { zh: "Demo 重置", en: "Demo reset" }, code: null });
  });

  it("不认得的 source_type 照原文写单据", () => {
    const e = entry({ entry_type: "NEW_KIND", source_type: "future", source_ref: "f_1" });
    expect(describeEntry(e, NO_PAGE)).toEqual({ text: { zh: "单据", en: "Document" }, code: "f_1" });
  });
});

// ======================================================================================
// 给不给更正按钮
// ======================================================================================

describe("canCorrect", () => {
  const base = { poolStatus: "live", skuMerged: false, corrected: false };

  it("收货、标不可售、恢复可售、报损可以", () => {
    expect(CORRECTABLE_TYPES).toEqual(["RECEIPT", "MARK_UNAVAILABLE", "RESTORE_AVAILABLE", "WRITE_OFF"]);
    for (const type of CORRECTABLE_TYPES) expect(canCorrect(type, base)).toBe(true);
  });

  it("期初只在池还在 initializing 时可以；池的状态读不到时不给", () => {
    expect(canCorrect("OPENING_BALANCE", { ...base, poolStatus: "initializing" })).toBe(true);
    expect(canCorrect("OPENING_BALANCE", { ...base, poolStatus: "live" })).toBe(false);
    expect(canCorrect("OPENING_BALANCE", { ...base, poolStatus: null })).toBe(false);
  });

  it("已更正、已合并不可以；不知道有没有合并时照常给", () => {
    expect(canCorrect("RECEIPT", { ...base, corrected: true })).toBe(false);
    expect(canCorrect("RECEIPT", { ...base, skuMerged: true })).toBe(false);
    expect(canCorrect("OPENING_BALANCE", { poolStatus: "initializing", skuMerged: true, corrected: false })).toBe(false);
    expect(canCorrect("RECEIPT", { ...base, skuMerged: null })).toBe(true);
  });

  it("其余类型不可以", () => {
    for (const type of ["COUNT_ADJUSTMENT", "CORRECTION", "SALE_COMMIT", "DISPATCH", "MERGE_TRANSFER_IN", "DEMO_RESET", "X"]) {
      expect(canCorrect(type, { ...base, poolStatus: "initializing" })).toBe(false);
    }
  });

  it("本页里有更正它的那条时原来那条算已更正", () => {
    const original = entry({ entry_id: "led_orig" });
    const correction = entry({ entry_id: "led_corr", entry_type: "CORRECTION", source_type: "correction", corrects_entry_id: "led_orig" });
    const corrected = correctedOnPage([original, correction]);
    expect(corrected.get("led_orig")).toBe(correction);
    expect(corrected.has("led_corr")).toBe(false);
  });

  it("合并与否取 SKU 的读取结果", () => {
    const head = skuHeadFrom({ kind: "ok", skus: new Map([["sku_1", sku("sku_1", "OLD", "sku_2")], ["sku_2", sku("sku_2", "NEW")]]) }, "sku_1");
    expect(head).toEqual({ kind: "ok", code: "OLD", name: "OLD name", mergedIntoId: "sku_2", mergedCode: "NEW" });
    expect(skuMerged(head)).toBe(true);
    const failed: SkuHead = skuHeadFrom({ kind: "failed", text: { zh: "x", en: "x" }, requestId: "r" }, "sku_1");
    expect(skuMerged(failed)).toBeNull();
    expect(skuHeadFrom({ kind: "ok", skus: new Map() }, "sku_1")).toEqual({ kind: "absent" });
  });

  it("点查看流水时：输入框还是打开时填的编码就不再查", () => {
    const head: SkuHead = { kind: "ok", code: "DEMO-1", name: "n", mergedIntoId: null, mergedCode: null };
    expect(knownSkuId("DEMO-1", null, head, "sku_1")).toBe("sku_1");
    expect(knownSkuId("DEMO-2", null, head, "sku_1")).toBeNull();
    expect(knownSkuId("DEMO-2", { sku_id: "sku_9" }, head, "sku_1")).toBe("sku_9");
    expect(knownSkuId("sku_1", null, { kind: "failed", requestId: null }, "sku_1")).toBe("sku_1");
    expect(knownSkuId("DEMO-1", null, { kind: "none" }, null)).toBeNull();
  });
});

// ======================================================================================
// 站内链接
// ======================================================================================

describe("看流水的链接", () => {
  it("收货与不可售表单：带 sku_id，时间选最近 7 天", () => {
    const href = skuLedgerHref("sku_7", "7d");
    expect(href.startsWith("/admin/audit/ledger?")).toBe(true);
    expect(readLedgerQuery(href.slice(href.indexOf("?")))).toEqual({ skuId: "sku_7", range: "7d", from: null, to: null });
    expect(ledgerLinkText("DEMO-TEE-BLK-M")).toEqual({ zh: "看 DEMO-TEE-BLK-M 的流水", en: "View ledger of DEMO-TEE-BLK-M" });
  });

  it("配额页：带 sku_id，时间缺省", () => {
    const href = skuLedgerHref("sku_7");
    expect(readLedgerQuery(href.slice(href.indexOf("?")))).toEqual({ skuId: "sku_7", range: "30d", from: null, to: null });
  });

  it("更正按钮带 sku_id、entry_id 与 recorded_at 原文", () => {
    const e = entry();
    const href = correctionHref(e);
    expect(href.startsWith("/admin/corrections/new?")).toBe(true);
    expect(readCorrectionQuery(href.slice(href.indexOf("?")))).toEqual({
      skuId: "sku_1",
      entryId: "led_1",
      recordedAt: "2026-12-28T01:20:14.123456Z",
    });
  });

  it("成功与放弃后都回到从原流水起的流水：自己选起止，起点是原流水的 recorded_at，不填止", () => {
    const href = ledgerFromEntry(entry());
    expect(readLedgerQuery(href.slice(href.indexOf("?")))).toEqual({
      skuId: "sku_1",
      range: "custom",
      from: "2026-12-28T01:20:14.123456Z",
      to: null,
    });
  });
});

// ======================================================================================
// 更正页：找到原来那条
// ======================================================================================

describe("更正页从流水里找到原来那条", () => {
  const query = { skuId: "sku_1", entryId: "led_1", recordedAt: "2026-12-28T01:20:14.123456Z" };

  it("读一次流水：from 取 recorded_at，limit 50", () => {
    const url = new URL(correctionLookupPath("pool_1", query), "https://x.invalid");
    expect(url.pathname).toBe(LEDGER_PATH);
    expect(url.searchParams.get("from")).toBe(query.recordedAt);
    expect(url.searchParams.get("limit")).toBe(String(CORRECTION_LOOKUP_LIMIT));
    expect(CORRECTION_LOOKUP_LIMIT).toBe(50);
    expect(url.searchParams.has("to")).toBe(false);
  });

  it("找到", () => {
    const e = entry();
    expect(correctionTarget(query, [e, entry({ entry_id: "led_2" })], null)).toEqual({ kind: "ready", entry: e });
  });

  it("找不到", () => {
    expect(correctionTarget(query, [entry({ entry_id: "led_2" })], null)).toEqual({ kind: "notFound" });
    // 别的 SKU 的同一个 ID 不算。
    expect(correctionTarget(query, [entry({ sku_id: "sku_2" })], null)).toEqual({ kind: "notFound" });
  });

  it("三项缺一或格式不对写没有找到", () => {
    expect(readCorrectionQuery("?entry_id=led_1&recorded_at=2026-12-28T01:20:14Z")).toBeNull();
    expect(readCorrectionQuery("?sku_id=sku_1&recorded_at=2026-12-28T01:20:14Z")).toBeNull();
    expect(readCorrectionQuery("?sku_id=sku_1&entry_id=led_1")).toBeNull();
    expect(readCorrectionQuery("?sku_id=sku_1&entry_id=led_1&recorded_at=2026-12-28")).toBeNull();
    expect(readCorrectionQuery("?sku_id=sku%201&entry_id=led_1&recorded_at=2026-12-28T01:20:14Z")).toBeNull();
    expect(correctionTarget(null, [entry()], null)).toEqual({ kind: "notFound" });
    expect(NOT_FOUND_NOTICE.title).toEqual({ zh: "没有找到要更正的流水", en: "The entry to correct was not found" });
  });

  it("这一页里已有更正它的那条：打开时就写明", () => {
    const e = entry();
    const correction = entry({ entry_id: "led_9", entry_type: "CORRECTION", source_type: "correction", corrects_entry_id: "led_1" });
    expect(correctionTarget(query, [e, correction], null)).toEqual({ kind: "blocked", reason: "already_corrected", entry: e });
  });

  it("类型不能更正、期初看池的状态", () => {
    const sale = entry({ entry_type: "SALE_COMMIT" });
    expect(correctionTarget(query, [sale], null)).toEqual({ kind: "blocked", reason: "entry_type", entry: sale });
    const opening = entry({ entry_type: "OPENING_BALANCE" });
    expect(correctionTarget(query, [opening], null)).toEqual({ kind: "needPool", entry: opening });
    expect(correctionTarget(query, [opening], "initializing")).toEqual({ kind: "ready", entry: opening });
    expect(correctionTarget(query, [opening], "live")).toEqual({ kind: "blocked", reason: "pool_live", entry: opening });
  });

  it("打开时挡下的三种各有文字与下一步", () => {
    expect(openBlockNotice("already_corrected").next).toEqual({
      kind: "ledger",
      label: { zh: "看这个 SKU 的流水", en: "View ledger of this SKU" },
    });
    expect(openBlockNotice("pool_live").next).toEqual({ kind: "count" });
    expect(openBlockNotice("entry_type").title).toEqual({ zh: "这类流水不能更正", en: "This type of entry cannot be corrected" });
  });
});

// ======================================================================================
// 更正页：正文与预览
// ======================================================================================

describe("更正的正文", () => {
  it("原因必选", () => {
    expect(buildCorrectionBody("led_1", { reason: "", note: "" })).toEqual({
      kind: "invalid",
      check: { reason: true, note: null, ok: false },
    });
  });

  it("选其他时备注必填", () => {
    expect(checkCorrection({ reason: "other", note: "  " })).toEqual({ reason: false, note: "otherNeedsNote", ok: false });
    expect(checkCorrection({ reason: "other", note: "录到别的 SKU 上了" }).ok).toBe(true);
  });

  it("备注太长或有控制字符", () => {
    expect(checkCorrection({ reason: "wrong_quantity", note: "x".repeat(501) }).note).toBe("tooLong");
    expect(checkCorrection({ reason: "wrong_quantity", note: "a\tb" }).note).toBe("control");
  });

  it("只带 entry_id、reason_code 与填了的 note（去首尾空白）", () => {
    expect(buildCorrectionBody("led_1", { reason: "recorded_twice", note: "  同一批货录了两次 " })).toEqual({
      kind: "ready",
      body: { entry_id: "led_1", reason_code: "recorded_twice", note: "同一批货录了两次" },
    });
    expect(buildCorrectionBody("led_1", { reason: "wrong_sku", note: "" })).toEqual({
      kind: "ready",
      body: { entry_id: "led_1", reason_code: "wrong_sku" },
    });
    expect(CORRECTIONS_PATH).toBe("/api/v1/admin/corrections");
    expect(CORRECTION_SUBMISSION).toEqual({ refKind: null, sameKeyOnly: false });
  });
});

describe("更正之后的预览", () => {
  const balance = { stockBalance: 166, reserved: 0, unavailable: 4, paidPendingDispatch: 2, available: 162 };

  it("收货：账面与可用都减去原来的增量", () => {
    const rows = correctionPreview(balance, entry());
    expect(rows.map((row) => [row.label.zh, row.now, row.after, row.changed])).toEqual([
      ["账面", 166, 142, true],
      ["已预留", 0, 0, false],
      ["不可售", 4, 4, false],
      ["已付款待发", 2, 2, false],
      ["可用", 162, 138, true],
    ]);
  });

  it("标不可售：不可售减少、可用增加", () => {
    const mark = entry({ entry_type: "MARK_UNAVAILABLE", deltas: { ...ZERO, unavailable: 4 } });
    const rows = correctionPreview(balance, mark);
    expect(rows[2]).toMatchObject({ now: 4, after: 0, changed: true });
    expect(rows[4]).toMatchObject({ now: 162, after: 166, changed: true });
  });

  it("报损：账面与不可售都加回，可用不变", () => {
    const off = entry({ entry_type: "WRITE_OFF", deltas: { ...ZERO, stock_balance: -2, unavailable: -2 } });
    const rows = correctionPreview(balance, off);
    expect(rows[0]).toMatchObject({ after: 168, changed: true });
    expect(rows[2]).toMatchObject({ after: 6, changed: true });
    expect(rows[4]).toMatchObject({ after: 162, changed: false });
  });

  it("下面那句按原流水的类型写怎么重记", () => {
    expect(redoHint("RECEIPT").zh).toBe("一条流水只能更正一次，更正本身不能再更正。件数录错的，更正之后重新收一次正确的数。");
    expect(redoHint("RECEIPT").en).toContain("record the receipt again afterwards");
    for (const type of ["MARK_UNAVAILABLE", "RESTORE_AVAILABLE", "WRITE_OFF"]) {
      expect(redoHint(type).zh).toContain("到不可售与报损重新记一笔");
      expect(redoHint(type).en).toContain("Unavailable stock page");
    }
    expect(redoHint("OPENING_BALANCE").zh).toContain("重新导入期初");
    expect(redoHint("OPENING_BALANCE").en).toContain("import the opening stock again");
  });
});

// ======================================================================================
// 更正页：回答
// ======================================================================================

describe("被拒的文字与下一步", () => {
  const original = entry();

  function blockOf(answer: Answer): Block {
    const step = correctionStep(original, answer);
    if (step.kind !== "blocked") throw new Error(`expected blocked, got ${step.kind}`);
    return step.block;
  }

  it("already_corrected：链到这个 SKU 的流水", () => {
    const block = blockOf(business("ENTRY_NOT_CORRECTABLE", { reason: "already_corrected", document_id: "doc_1" }));
    expect(block).toEqual({ kind: "notCorrectable", reason: "already_corrected", requestId: "req_biz" });
    expect(blockNotice(block)).toEqual({
      title: { zh: "没有更正：这条已经被更正过", en: "Not corrected: this entry was already corrected" },
      detail: { zh: "一条流水只能更正一次。", en: "An entry can be corrected only once." },
      next: { kind: "ledger", label: { zh: "看这个 SKU 的流水", en: "View ledger of this SKU" } },
    });
  });

  it("superseded：写去盘点", () => {
    const notice = blockNotice(blockOf(business("ENTRY_NOT_CORRECTABLE", { reason: "superseded", last_reconciled_version: 7 })));
    expect(notice.title).toEqual({
      zh: "没有更正：这条之后账面已经重新对过",
      en: "Not corrected: the balance has been checked since this entry",
    });
    expect(notice.detail.zh).toContain("再盘点一次");
    expect(notice.detail.en).toContain("do another count");
    expect(notice.next).toEqual({ kind: "count" });
  });

  it("pool_live：写去盘点", () => {
    const notice = blockNotice(blockOf(business("ENTRY_NOT_CORRECTABLE", { reason: "pool_live" })));
    expect(notice.title).toEqual({
      zh: "没有更正：库存池已上线，期初不能再更正",
      en: "Not corrected: the stock pool is live, so opening stock can no longer be corrected",
    });
    expect(notice.detail).toEqual({ zh: "数不对的话，盘点这个 SKU。", en: "If the number is wrong, count this SKU." });
    expect(notice.next).toEqual({ kind: "count" });
  });

  it("entry_type：给返回流水", () => {
    const notice = blockNotice(blockOf(business("ENTRY_NOT_CORRECTABLE", { reason: "entry_type" })));
    expect(notice.title).toEqual({ zh: "这类流水不能更正", en: "This type of entry cannot be corrected" });
    expect(notice.detail).toEqual({
      zh: "销售和退货按订单处理；盘点、合并和更正错了，重新盘点。",
      en: "Sales and returns are handled through the order. For counts, merges and corrections, do a new count.",
    });
    expect(notice.next).toEqual({ kind: "ledger", label: { zh: "返回流水", en: "Back to ledger" } });
  });

  it("CORRECTION_BREAKS_INVARIANTS：写差几件与 details 的数，不写被订单用掉", () => {
    const block = blockOf(
      business("CORRECTION_BREAKS_INVARIANTS", {
        sku_id: "sku_1",
        stock_balance: -2,
        reserved: 0,
        unavailable: 4,
        paid_pending_dispatch: 2,
        shortfall: 6,
      }),
    );
    if (block.kind !== "breaks") throw new Error("expected breaks");
    expect(block.shortfall).toBe(6);
    expect(block.figures.map((figure) => [figure.label.zh, figure.value])).toEqual([
      ["账面", -2],
      ["已预留", 0],
      ["不可售", 4],
      ["已付款待发", 2],
    ]);
    const notice = blockNotice(block);
    expect(notice.title).toEqual({ zh: "没有更正：冲掉之后差 6 件", en: "Not corrected: stock would be 6 short" });
    expect(notice.detail).toEqual({
      zh: "这条之后的变动已经用到了这些件数。请盘点这个 SKU，按实物改账面。",
      en: "Later changes have already used these units. Count this SKU and set the book balance to what is really there.",
    });
    expect(notice.detail.zh).not.toContain("订单");
    expect(notice.next).toEqual({ kind: "count" });
  });

  it("ENTRY_NOT_FOUND 同没有找到；其余的码用 errorText、填的内容保留", () => {
    expect(correctionStep(original, business("ENTRY_NOT_FOUND", null, 404))).toEqual({ kind: "notFound" });
    const forbidden = correctionStep(original, business("FORBIDDEN", null, 403));
    expect(forbidden).toEqual({
      kind: "rejected",
      title: { zh: "没有这个操作的权限，没有更正", en: "You do not have permission for this action. Nothing was corrected." },
      detail: { zh: "填的内容还在，可以再提交。", en: "Your entries are still here. You can submit again." },
      requestId: "req_biz",
    });
    const unavailable = correctionStep(original, {
      kind: "notApplied",
      status: 503,
      code: "UNAVAILABLE",
      error: null,
      requestId: "req_503",
      retryAfterSeconds: null,
    });
    expect(unavailable).toMatchObject({
      kind: "rejected",
      title: { zh: "服务暂时不可用，没有更正", en: "Service unavailable. Nothing was corrected." },
    });
    expect(correctionStep(original, { kind: "unknown", status: null, reason: "network", requestId: null })).toEqual({ kind: "none" });
  });
});

describe("成功之后", () => {
  const original = entry({ recorded_at: "2026-12-28T01:20:58.000000Z" });
  const correctionRaw = rawEntry({
    entry_id: "led_corr",
    entry_type: "CORRECTION",
    source_type: "correction",
    corrects_entry_id: "led_1",
    deltas: { ...ZERO, stock_balance: -24 },
    after: { stock_balance: 142, reserved: 0, unavailable: 4, paid_pending_dispatch: 2 },
  });
  const data = { document_id: "doc_1", corrected_entry_id: "led_1", entry: correctionRaw };

  function noticeOf(answer: Answer): CorrectedNotice {
    const step = correctionStep(original, answer);
    if (step.kind !== "done") throw new Error("expected done");
    return step.notice;
  }

  it("读出回答的 entry", () => {
    expect(readCorrectionResult(data)?.entry.entryId).toBe("led_corr");
    expect(readCorrectionResult({ document_id: "doc_1" })).toBeNull();
  });

  it("写更正了哪一条、账面变了多少与现在是几；收货给去收货", () => {
    const view = correctedNoticeView(noticeOf(success(data)));
    expect(view).toEqual({
      kind: "success",
      title: { zh: "已更正 2026-12-28 09:20:58 的收货", en: "Corrected the receipt of 2026-12-28 09:20:58" },
      detail: {
        zh: "账面减了 24 件，现在是 142。件数录错的，重新收一次正确的数。",
        en: "Book balance went down by 24 to 142. If the quantity was wrong, record the receipt again with the right number.",
      },
      link: { label: { zh: "去收货", en: "Go to receiving" }, href: receiptHref() },
    });
  });

  it("冲掉报损时账面与不可售两个都写", () => {
    const e = entry({ deltas: { ...ZERO, stock_balance: 2, unavailable: 2 }, after: { ...ZERO, stock_balance: 10, unavailable: 3 } });
    expect(changeSentences(e)).toEqual([
      { zh: "账面加了 2 件，现在是 10。", en: "Book balance went up by 2 to 10." },
      { zh: "不可售加了 2 件，现在是 3。", en: "Unavailable went up by 2 to 3." },
    ]);
  });

  it("按原流水的类型给不同的去处", () => {
    for (const type of ["MARK_UNAVAILABLE", "RESTORE_AVAILABLE", "WRITE_OFF"]) {
      expect(redoLink(type)).toEqual({ label: { zh: "去不可售与报损", en: "Go to unavailable stock" }, href: adjustmentHref() });
    }
    expect(redoLink("OPENING_BALANCE")).toEqual({
      label: { zh: "去导入期初", en: "Go to opening stock import" },
      href: stockImportNewHref(),
    });
    expect(redoLink("RECEIPT")?.href).toBe(receiptHref());
    expect(redoLink("SALE_COMMIT")).toBeNull();
  });

  it("带重放标记或回答是 200：写之前已更正成功", () => {
    for (const answer of [success(data, 200), success(data, 201, true)]) {
      const view = correctedNoticeView(noticeOf(answer));
      expect(view.kind).toBe("info");
      expect(view.title).toEqual({ zh: "这条流水之前已更正成功", en: "This entry had already been corrected successfully" });
      expect(view.detail).toEqual({ zh: "没有再冲一遍。", en: "It was not cancelled a second time." });
    }
    expect(noticeOf(success(data)).replayed).toBe(false);
  });

  it("提示只在内存里：取走后清空，只在 sku_id 相同时给", () => {
    const notice = noticeOf(success(data));
    putCorrectedNotice(notice);
    expect(peekCorrectedNotice("sku_2")).toBeNull();
    expect(peekCorrectedNotice("sku_1")).toBe(notice);
    expect(takeCorrectedNotice("sku_1")).toBe(notice);
    expect(takeCorrectedNotice("sku_1")).toBeNull();
    putCorrectedNotice(notice);
    expect(takeCorrectedNotice("sku_2")).toBeNull();
    expect(takeCorrectedNotice("sku_1")).toBeNull();
  });
});

describe("发出更正", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("照给的提交键与正文 POST 到 corrections：换了键或丢了键，重试就不再是同一次提交", async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: {}, request_id: "req_1" }), { status: 201 }));
    });
    await postCorrection({ entry_id: "led_1", reason_code: "recorded_twice" }, "key-1");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toContain(CORRECTIONS_PATH);
    expect(sent[0]?.init.method).toBe("POST");
    expect(new Headers(sent[0]?.init.headers).get("Idempotency-Key")).toBe("key-1");
    expect(sent[0]?.init.body).toBe(JSON.stringify({ entry_id: "led_1", reason_code: "recorded_twice" }));
  });
});
