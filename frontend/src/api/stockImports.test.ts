import { afterEach, describe, expect, it, vi } from "vitest";

import { skuLookupPath } from "../components/form";
import type { Answer, ApiError } from "../lib/request";
import { abandon, canAbandon, open, receive, sameKeyRetryOnly, submit, type IdSource } from "../lib/submission";
import type { Sku } from "./catalog";
import { MAX_BODY_BYTES } from "./catalogImports";
import { skusByIdsPath } from "./listings";
import { dismissRelogin } from "./session";
import { POOLS_PATH } from "./stock";
import {
  ALREADY_WENT_LIVE,
  CODES_NOT_LOADED,
  EXPIRED_NOTICE,
  GO_LIVE_DISCARD_HINT,
  GO_LIVE_SUBMISSION,
  GO_LIVE_UNKNOWN,
  INITIAL_GO_LIVE_PAGE,
  INITIAL_IMPORT_PAGE,
  WENT_LIVE_NOTICE,
  fetchPool,
  goLiveHref,
  goLivePageReducer,
  goLivePath,
  goLiveStep,
  goLiveView,
  isLive,
  notWentLiveText,
  poolStatusLabel,
  postGoLive,
  readPool,
  stockOverviewHref,
  type GoLivePageState,
  LOOKUP_STOPPED,
  MISSING_DETAIL,
  POOL_LIVE_NOTICE,
  PREVIEW_FILTERS,
  RESULT_FILTERS,
  STOCK_CONFIRM_SUBMISSION,
  STOCK_PREVIEW_SUBMISSION,
  canConfirm,
  confirmLabel,
  confirmStep,
  doneFigures,
  doneKind,
  failureText,
  fetchCurrentPool,
  fetchImportSkus,
  fetchStockImport,
  filterRows,
  importPageReducer,
  importStatusText,
  lookUpCode,
  lookupCountText,
  missingItemText,
  missingTitle,
  noRowsText,
  noneRecordedDetail,
  notRecordedCount,
  notRecordedTitle,
  openingSummaryText,
  poolGate,
  postStockConfirm,
  postStockPreview,
  previewBody,
  previewFigures,
  previewKind,
  previewPlanText,
  previewRowViews,
  previewTitle,
  readOpeningFile,
  readOpeningText,
  readRowFilter,
  readStockImport,
  rechooseButton,
  recordable,
  recordedText,
  resultCounts,
  resultRowViews,
  rowLabelText,
  rowNumber,
  rowProblemText,
  runLookups,
  showsConfirm,
  skuCell,
  startLookups,
  stockFileProblemText,
  stockImportHref,
  stockImportNewHref,
  stockPreviewOutcome,
  unitsText,
  type ImportPageState,
  type LookupStep,
  type OpeningRow,
  type RowView,
  type SkuCodes,
  type StockFileResult,
  type StockImport,
} from "./stockImports";

afterEach(() => {
  dismissRelogin();
  vi.unstubAllGlobals();
});

function okRows(result: StockFileResult): readonly OpeningRow[] {
  if (!result.ok) throw new Error(`没有读成：${JSON.stringify(result.problem)}`);
  return result.rows;
}

function problemOf(result: StockFileResult) {
  if (result.ok) throw new Error("应该读不成");
  return result.problem;
}

// --- 假的 fetch ---

type Reply = { readonly status: number; readonly body: unknown } | "network";

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
}

function fakeFetch(replies: Reply[], sent: Sent[]): typeof fetch {
  const send = async (url: string, init: RequestInit): Promise<Response> => {
    sent.push({ url, init });
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`没有为第 ${String(sent.length)} 个请求准备回答`);
    await Promise.resolve();
    if (reply === "network") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  };
  return send as unknown as typeof fetch;
}

function ok(data: unknown, status = 200) {
  return { status, body: { data, request_id: "req_ok" } };
}

function errorReply(status: number, code: string) {
  return {
    status,
    body: { error: { code, message: code.toLowerCase(), retryable: false, details: null }, request_id: `req_${String(status)}` },
  };
}

function success(data: unknown, replayed = false): Answer {
  return { kind: "success", status: 200, data, requestId: "req_1", replayed };
}

function business(status: number, code: string, details: unknown = null): Answer {
  const error: ApiError = { code, message: code.toLowerCase(), retryable: false, details };
  return { kind: "business", status, error, requestId: "req_2", replayed: false };
}

const UNKNOWN: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };

// ======================================================================================
// 文件
// ======================================================================================

describe("CSV 转成正文", () => {
  it("两列先后不限；去首尾空白；件数转成整数；正文每行恰好 sku_id 与 quantity", () => {
    const result = readOpeningText("quantity,sku_code\r\n 5 , X-1 \r\n0,y-2");
    expect(okRows(result)).toEqual([
      { line: 2, code: "X-1", quantity: 5 },
      { line: 3, code: "y-2", quantity: 0 },
    ]);
    expect(result.ok && [result.skuCount, result.units]).toEqual([2, 5]);
    expect(openingSummaryText(2, 5)).toEqual({ zh: "2 个 SKU，共 5 件", en: "2 SKUs, 5 units" });
    expect(openingSummaryText(1, 1)).toEqual({ zh: "1 个 SKU，共 1 件", en: "1 SKU, 1 unit" });
    const body = previewBody("pool_1", okRows(result), ["sku_x", "sku_y"]);
    expect(body).toEqual({
      pool_id: "pool_1",
      rows: [
        { sku_id: "sku_x", quantity: 5 },
        { sku_id: "sku_y", quantity: 0 },
      ],
    });
    expect(Object.keys(body)).toEqual(["pool_id", "rows"]);
    for (const row of body.rows) expect(Object.keys(row)).toEqual(["sku_id", "quantity"]);
    expect(() => previewBody("pool_1", okRows(result), ["sku_x"])).toThrow();
  });

  it("0 与 1000000 放行，前导零照数字算", () => {
    expect(okRows(readOpeningText("sku_code,quantity\nA,0\nB,1000000\nC,007")).map((row) => row.quantity)).toEqual([
      0, 1000000, 7,
    ]);
  });
});

describe("不发请求的判断", () => {
  it("少列与多列一次全列出", () => {
    const problem = problemOf(readOpeningText("sku_code,stock,colour\nA,1,red"));
    expect(problem).toEqual({ kind: "columns", missing: ["quantity"], unknown: ["stock", "colour"] });
    const text = stockFileProblemText(problem);
    expect(text.title).toEqual({ zh: "列名对不上", en: "The column names do not match" });
    expect(text.detail?.zh).toBe("少了：quantity。不认识：stock、colour。照“文件怎么写”改列名，多的列删掉。");
    expect(text.detail?.en).toBe(
      "Missing: quantity. Unknown: stock, colour. Correct the names as shown in “How to write the file” and delete extra columns.",
    );
    expect(problemOf(readOpeningText("Sku_code,quantity\nA,1"))).toEqual({
      kind: "columns",
      missing: ["sku_code"],
      unknown: ["Sku_code"],
    });
  });

  it("只有列名没有行", () => {
    const problem = problemOf(readOpeningText("sku_code,quantity\r\n\r\n"));
    expect(problem).toEqual({ kind: "noRows" });
    expect(stockFileProblemText(problem).title.zh).toBe("文件里只有列名，没有 SKU");
  });

  it("件数、编码与重复一次全列出，行号用文件里的（空行也算），同一行先编码后件数", () => {
    const csv = [
      "sku_code,quantity",
      "A-1,10",
      " a-1 ,5",
      ",3",
      "B-2,",
      "C-3,12.5",
      "D-4,-1",
      'E-5,"1,000"',
      "F-6,1000001",
      "帽子,1",
      "",
      `${"X".repeat(65)},   `,
      "G-7, 7 ",
    ].join("\n");
    const problem = problemOf(readOpeningText(csv));
    expect(problem).toEqual({
      kind: "rows",
      problems: [
        { kind: "codeDuplicate", line: 3, firstLine: 2, code: "a-1" },
        { kind: "codeEmpty", line: 4 },
        { kind: "quantityEmpty", line: 5 },
        { kind: "quantityInvalid", line: 6, value: "12.5" },
        { kind: "quantityInvalid", line: 7, value: "-1" },
        { kind: "quantityInvalid", line: 8, value: "1,000" },
        { kind: "quantityInvalid", line: 9, value: "1000001" },
        { kind: "codeInvalid", line: 10 },
        { kind: "codeInvalid", line: 12 },
        { kind: "quantityEmpty", line: 12 },
      ],
    });
    const text = stockFileProblemText(problem);
    expect(text.title).toEqual({ zh: "有 9 行要改，改好再选一次", en: "Fix 9 rows, then choose the file again" });
    expect(text.detail).toBeNull();
    expect(text.items).toHaveLength(10);
  });

  it("每一种问题的写法", () => {
    expect(rowProblemText({ kind: "quantityInvalid", line: 4, value: "12.5" })).toEqual({
      zh: "第 4 行 quantity 是 12.5，要填 0 到 1000000 的整数",
      en: "Row 4: quantity is 12.5. Enter a whole number from 0 to 1000000",
    });
    expect(rowProblemText({ kind: "quantityEmpty", line: 6 })).toEqual({
      zh: "第 6 行 quantity 没有填。没有货就填 0",
      en: "Row 6: quantity is empty. Enter 0 if there is no stock",
    });
    expect(rowProblemText({ kind: "codeEmpty", line: 8 })).toEqual({
      zh: "第 8 行 sku_code 没有填",
      en: "Row 8: sku_code is empty",
    });
    expect(rowProblemText({ kind: "codeDuplicate", line: 9, firstLine: 3, code: "DEMO-TEE-BLK-M" })).toEqual({
      zh: "第 9 行 sku_code 和第 3 行重复：DEMO-TEE-BLK-M",
      en: "Row 9: sku_code repeats row 3: DEMO-TEE-BLK-M",
    });
    expect(rowProblemText({ kind: "codeInvalid", line: 5 })).toEqual({
      zh: "第 5 行 sku_code 写得不对，要 1 到 64 个英文字母、数字或符号",
      en: "Row 5: sku_code is invalid. Use 1 to 64 English letters, digits or symbols",
    });
    const one = stockFileProblemText({ kind: "rows", problems: [{ kind: "codeEmpty", line: 2 }] });
    expect(one.title.en).toBe("Fix 1 row, then choose the file again");
  });

  it("超过 100 行只写拆成几个文件；文件太大、不是 UTF-8 照目录导入的写法", () => {
    const rows = Array.from({ length: 101 }, (_, i) => `C${String(i)},1`).join("\n");
    const problem = problemOf(readOpeningText(`sku_code,quantity\n${rows}`));
    expect(problem).toEqual({ kind: "csv", error: { kind: "tooManyRows", rows: 101, max: 100 } });
    expect(stockFileProblemText(problem)).toEqual({
      title: { zh: "文件有 101 行，一次最多 100 行", en: "The file has 101 rows. The limit is 100 at a time." },
      detail: { zh: "拆成几个文件，分几次导入。", en: "Split it into smaller files and import them one by one." },
      items: [],
    });
    expect(problemOf(readOpeningFile(new Uint8Array(MAX_BODY_BYTES + 1)))).toEqual({ kind: "tooLarge" });
    // GBK 的“帽子”。
    const gbk = new Uint8Array([...new TextEncoder().encode("sku_code,quantity\n"), 0xc3, 0xb1, 0xd7, 0xd3, 0x2c, 0x31]);
    expect(problemOf(readOpeningFile(gbk))).toEqual({ kind: "notUtf8" });
    expect(stockFileProblemText({ kind: "notUtf8" }).title.zh).toBe("这个文件不是 UTF-8 编码");
  });

  it("读文件与检查不发任何请求", () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    readOpeningFile(new TextEncoder().encode("sku_code,quantity\nA,1.5\nB,"));
    readOpeningFile(new TextEncoder().encode("sku_code,quantity\n"));
    readOpeningFile(new TextEncoder().encode("sku_code\nA"));
    expect(spy).not.toHaveBeenCalled();
  });
});

// ======================================================================================
// 按编码换 sku_id
// ======================================================================================

function found(skuId: string, code: string) {
  return ok({ skus: [{ sku_id: skuId, sku_code: code, name: `Name ${code}`, status: "active", merged_into_sku_id: null }] });
}

const NOT_FOUND = ok({ skus: [] });

const ROWS: readonly OpeningRow[] = [
  { line: 2, code: "A", quantity: 1 },
  { line: 3, code: "B", quantity: 2 },
  { line: 5, code: "C", quantity: 3 },
];

describe("按编码换成 sku_id", () => {
  it("按文件里的先后一次只查一个；全部查到才给 sku_id", async () => {
    const sent: Sent[] = [];
    let active = 0;
    let most = 0;
    const replies: Reply[] = [found("sku_a", "A"), found("sku_b", "B"), found("sku_c", "C")];
    const fetchFn = fakeFetch(replies, sent);
    const lookUp = async (code: string): Promise<LookupStep> => {
      active += 1;
      most = Math.max(most, active);
      const step = await lookUpCode(code, { fetch: fetchFn });
      active -= 1;
      return step;
    };
    const seen: number[] = [];
    const outcome = await runLookups(
      ROWS,
      startLookups(ROWS),
      { isCurrent: () => true, onLookup: (index) => seen.push(index) },
      lookUp,
    );
    expect(outcome).toEqual({ kind: "done", skuIds: ["sku_a", "sku_b", "sku_c"] });
    expect(sent.map((item) => item.url)).toEqual([skuLookupPath("A"), skuLookupPath("B"), skuLookupPath("C")]);
    expect(most).toBe(1);
    expect(seen).toEqual([0, 1, 2]);
    expect(lookupCountText(3, 10)).toEqual({ zh: "正在查 SKU 编码：第 4 个，共 10 个", en: "Looking up SKU codes: 4 of 10" });
  });

  it("找不到的查完一次全列出，不给 sku_id（不发预览）", async () => {
    const sent: Sent[] = [];
    const fetchFn = fakeFetch([NOT_FOUND, found("sku_b", "B"), NOT_FOUND], sent);
    const outcome = await runLookups(ROWS, startLookups(ROWS), { isCurrent: () => true, onLookup: () => undefined }, (code) =>
      lookUpCode(code, { fetch: fetchFn }),
    );
    expect(sent).toHaveLength(3);
    expect(outcome).toEqual({
      kind: "notFound",
      missing: [
        { line: 2, code: "A" },
        { line: 5, code: "C" },
      ],
    });
    expect(missingTitle(2)).toEqual({ zh: "有 2 个编码在目录里找不到", en: "2 codes are not in the catalog" });
    expect(missingItemText({ line: 5, code: "DEMO-TEE-WHT-XXL" })).toEqual({
      zh: "第 5 行 DEMO-TEE-WHT-XXL",
      en: "Row 5 DEMO-TEE-WHT-XXL",
    });
    expect(MISSING_DETAIL.zh).toBe("核对编码，或先到目录导入里新建 SKU。");
  });

  it("停用的与已合并的照样算查到，由服务端逐行判", async () => {
    const merged = ok({
      skus: [{ sku_id: "sku_old", sku_code: "A", name: "Old", status: "inactive", merged_into_sku_id: "sku_new" }],
    });
    expect(await lookUpCode("A", { fetch: fakeFetch([merged], []) })).toEqual({ kind: "found", skuId: "sku_old" });
  });

  it("中途断了或服务器出错时停下；重试只查没查到的，已查到的不再查", async () => {
    const first: Sent[] = [];
    const firstFetch = fakeFetch([found("sku_a", "A"), "network"], first);
    const stopped = await runLookups(
      ROWS,
      startLookups(ROWS),
      { isCurrent: () => true, onLookup: () => undefined },
      (code) => lookUpCode(code, { fetch: firstFetch }),
    );
    expect(first.map((item) => item.url)).toEqual([skuLookupPath("A"), skuLookupPath("B")]);
    expect(stopped?.kind).toBe("stopped");
    if (stopped?.kind !== "stopped") throw new Error("应该停下");
    expect(stopped.progress.results).toEqual([{ kind: "found", skuId: "sku_a" }, null, null]);
    expect(stopped.requestId).toBeNull();
    expect(LOOKUP_STOPPED.title.zh).toBe("没有查完 SKU 编码");

    const again: Sent[] = [];
    const fetchFn = fakeFetch([errorReply(503, "UNAVAILABLE"), found("sku_b", "B"), found("sku_c", "C")], again);
    const look = (code: string) => lookUpCode(code, { fetch: fetchFn });
    const second = await runLookups(ROWS, stopped.progress, { isCurrent: () => true, onLookup: () => undefined }, look);
    expect(second).toMatchObject({ kind: "stopped", requestId: "req_503" });
    if (second?.kind !== "stopped") throw new Error("应该停下");
    const third = await runLookups(ROWS, second.progress, { isCurrent: () => true, onLookup: () => undefined }, look);
    expect(third).toEqual({ kind: "done", skuIds: ["sku_a", "sku_b", "sku_c"] });
    expect(again.map((item) => item.url)).toEqual([skuLookupPath("B"), skuLookupPath("B"), skuLookupPath("C")]);
  });

  it("换了文件之后迟到的回答不起作用：停下、不再通知页面、不再发", async () => {
    let current = true;
    const calls: string[] = [];
    const seen: number[] = [];
    const lookUp = (code: string): Promise<LookupStep> => {
      calls.push(code);
      // 回答到之前换了文件。
      current = false;
      return Promise.resolve({ kind: "found", skuId: `sku_${code}` });
    };
    const outcome = await runLookups(
      ROWS,
      startLookups(ROWS),
      { isCurrent: () => current, onLookup: (index) => seen.push(index) },
      lookUp,
    );
    expect(outcome).toBeNull();
    expect(calls).toEqual(["A"]);
    expect(seen).toEqual([0]);
  });
});

// ======================================================================================
// 池
// ======================================================================================

function poolData(status: string) {
  return {
    pool_id: "pool_1",
    location_id: "loc_1",
    name: "Main",
    status,
    went_live_at: status === "live" ? "2026-12-28T01:00:00.000000Z" : null,
    created_at: "2026-11-01T01:00:00.000000Z",
  };
}

describe("库存池", () => {
  it("先读池的列表取第一个，再读它的表示；已上线时不显示选文件", async () => {
    const sent: Sent[] = [];
    const replies = [ok({ items: [{ pool_id: "pool_1", channels: [] }] }), ok(poolData("live"))];
    const result = await fetchCurrentPool({ fetch: fakeFetch(replies, sent) });
    expect(sent.map((item) => item.url)).toEqual([POOLS_PATH, `${POOLS_PATH}/pool_1`]);
    expect(poolGate(result)).toEqual({ kind: "live" });
    expect(POOL_LIVE_NOTICE).toEqual({
      title: { zh: "库存池已上线，不能再导入期初", en: "The stock pool is live, so opening stock can no longer be imported" },
      detail: {
        zh: "来了新货，做收货；数不对，做盘点。",
        en: "For new stock, record a receipt. If a number is wrong, do a stock count.",
      },
    });
  });

  it("初始化中可以选文件；没有池；读失败不显示选文件", async () => {
    const replies = [ok({ items: [{ pool_id: "pool_1", channels: [] }] }), ok(poolData("initializing"))];
    expect(poolGate(await fetchCurrentPool({ fetch: fakeFetch(replies, []) }))).toEqual({
      kind: "ready",
      poolId: "pool_1",
    });
    expect(await fetchCurrentPool({ fetch: fakeFetch([ok({ items: [] })], []) })).toEqual({ kind: "noPool" });
    const failed = await fetchCurrentPool({ fetch: fakeFetch([errorReply(503, "UNAVAILABLE")], []) });
    expect(poolGate(failed)).toEqual({
      kind: "failed",
      text: { zh: "服务暂时不可用，没有读到库存池", en: "Service unavailable. The stock pool was not loaded." },
      requestId: "req_503",
    });
  });
});

// ======================================================================================
// 预览与确认的请求
// ======================================================================================

describe("预览与确认", () => {
  it("预览发正文与提交键；确认没有请求体", async () => {
    const sent: Sent[] = [];
    const fetchFn = fakeFetch([ok({ import_id: "simp_1" }, 201), ok(confirmedData())], sent);
    const body = previewBody("pool_1", [{ line: 2, code: "A", quantity: 3 }], ["sku_a"]);
    await postStockPreview(body, "adm:KEY1", { fetch: fetchFn });
    await postStockConfirm("simp_1", "adm:KEY2", { fetch: fetchFn });
    expect(sent.map((item) => [item.url, item.init.method])).toEqual([
      ["/api/v1/admin/stock-imports", "POST"],
      ["/api/v1/admin/stock-imports/simp_1/confirm", "POST"],
    ]);
    const raw = sent[0]?.init.body;
    const sentBody: unknown = typeof raw === "string" ? JSON.parse(raw) : null;
    expect(sentBody).toEqual({ pool_id: "pool_1", rows: [{ sku_id: "sku_a", quantity: 3 }] });
    expect(sent[1]?.init.body).toBeUndefined();
    expect((sent[1]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("adm:KEY2");
  });

  it("预览成功打开导入页；POOL_ALREADY_LIVE 换成库存池已上线；别的拒绝写原因", () => {
    expect(stockPreviewOutcome(success({ import_id: "simp_1" }))).toEqual({ kind: "opened", importId: "simp_1" });
    expect(stockImportHref("simp_1")).toBe("/admin/stock-imports/simp_1");
    expect(stockImportNewHref()).toBe("/admin/stock-imports/new");
    expect(stockPreviewOutcome(success({}))).toEqual({ kind: "unread", requestId: "req_1" });
    expect(stockPreviewOutcome(business(409, "POOL_ALREADY_LIVE"))).toEqual({ kind: "poolLive" });
    expect(stockPreviewOutcome(business(422, "INVALID_REQUEST")).kind).toBe("rejected");
    expect(stockPreviewOutcome(UNKNOWN)).toEqual({ kind: "none" });
  });

  const ids: IdSource = (() => {
    let n = 0;
    return {
      key: () => {
        n += 1;
        return `adm:KEY${String(n)}`;
      },
      ref: () => "unused",
    };
  })();

  it("确认只许同键重试，没有放弃；预览可以放弃（预览不改库存）", () => {
    expect(STOCK_CONFIRM_SUBMISSION).toEqual({ refKind: null, sameKeyOnly: true });
    const confirm = receive(submit(open(STOCK_CONFIRM_SUBMISSION, ids)), UNKNOWN, ids);
    expect(canAbandon(confirm)).toBe(false);
    expect(sameKeyRetryOnly(confirm)).toBe(true);
    expect(STOCK_PREVIEW_SUBMISSION).toEqual({ refKind: null, sameKeyOnly: false });
    const preview = receive(submit(open(STOCK_PREVIEW_SUBMISSION, ids)), UNKNOWN, ids);
    expect(canAbandon(preview)).toBe(true);
  });
});

// ======================================================================================
// 导入的表示
// ======================================================================================

const COUNTS_ZERO = {
  invalid_format: 0,
  duplicate_sku: 0,
  sku_not_found: 0,
  sku_merged: 0,
  already_opened: 0,
  ok: 0,
};

// 照视觉稿 StockImportPreview：10 行，7 行可以导入共 486 件，1 行 0 件，已有期初与已合并各 1 行。
const DESIGN_ROWS = [
  { index: 0, sku_id: "sku_blk_s", quantity: 40, result: "ok" },
  { index: 1, sku_id: "sku_blk_m", quantity: 120, result: "ok" },
  { index: 2, sku_id: "sku_blk_l", quantity: 86, result: "ok" },
  { index: 3, sku_id: "sku_wht_m", quantity: 64, result: "ok" },
  { index: 4, sku_id: "sku_wht_l", quantity: 0, result: "ok" },
  { index: 5, sku_id: "sku_mug_w", quantity: 75, result: "ok" },
  { index: 6, sku_id: "sku_mug_b", quantity: 30, result: "already_opened" },
  { index: 7, sku_id: "sku_cap_r", quantity: 48, result: "ok" },
  { index: 8, sku_id: "sku_cap_old", quantity: 12, result: "sku_merged" },
  { index: 9, sku_id: "sku_tote", quantity: 53, result: "ok" },
];

function previewData(overrides: Record<string, unknown> = {}) {
  return {
    import_id: "simp_1",
    pool_id: "pool_1",
    status: "previewed",
    expires_at: "2026-12-28T14:06:41.000000Z",
    created_at: "2026-12-27T14:06:41.000000Z",
    confirmed_at: null,
    rows: DESIGN_ROWS,
    summary: {
      counts: { ...COUNTS_ZERO, ok: 8, already_opened: 1, sku_merged: 1 },
      executable_rows: 8,
      executable_quantity: 486,
    },
    result: null,
    ...overrides,
  };
}

// 照视觉稿 StockImportDone：6 个 SKU 共 438 件，0 件 1 行，没有记 1 行，跳过 2 行。
function confirmedData() {
  const created = (index: number, entry: string | null) => {
    const row = DESIGN_ROWS[index];
    return { index, sku_id: row?.sku_id, quantity: row?.quantity, outcome: "created", entry_id: entry, preview_result: "ok", failure: null };
  };
  return previewData({
    status: "confirmed",
    confirmed_at: "2026-12-27T14:15:09.000000Z",
    result: [
      created(0, "ent_0"),
      created(1, "ent_1"),
      created(2, "ent_2"),
      created(3, "ent_3"),
      created(4, null),
      created(5, "ent_5"),
      {
        index: 6,
        sku_id: "sku_mug_b",
        quantity: 30,
        outcome: "skipped",
        entry_id: null,
        preview_result: "already_opened",
        failure: null,
      },
      { index: 7, sku_id: "sku_cap_r", quantity: 48, outcome: "failed", entry_id: null, preview_result: "ok", failure: "already_opened" },
      {
        index: 8,
        sku_id: "sku_cap_old",
        quantity: 12,
        outcome: "skipped",
        entry_id: null,
        preview_result: "sku_merged",
        failure: null,
      },
      created(9, "ent_9"),
    ],
  });
}

function parsed(data: unknown): StockImport {
  const imp = readStockImport(data);
  if (imp === null) throw new Error("应该读得出");
  return imp;
}

function sku(skuId: string, code: string, mergedInto: string | null = null): Sku {
  return {
    skuId,
    productId: "prd_1",
    skuCode: code,
    barcode: null,
    name: `Name ${code}`,
    referencePrice: null,
    status: mergedInto === null ? "active" : "inactive",
    productStatus: "active",
    mergedIntoSkuId: mergedInto,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000000Z",
    updatedAt: "2026-12-01T00:00:00.000000Z",
  };
}

function codesOf(...skus: Sku[]): SkuCodes {
  return { kind: "ok", skus: new Map(skus.map((item) => [item.skuId, item])) };
}

const LOADING: SkuCodes = { kind: "loading" };

function textOf(view: RowView | undefined) {
  return view?.detail.kind === "text" ? view.detail.text : null;
}

describe("导入的表示", () => {
  it("形状不对为 null；已确认的要有 result，别的没有", () => {
    expect(readStockImport(previewData())).not.toBeNull();
    expect(readStockImport(previewData({ status: "done" }))).toBeNull();
    expect(readStockImport(previewData({ result: [] }))).toBeNull();
    expect(readStockImport({ ...confirmedData(), result: null })).toBeNull();
    expect(readStockImport(previewData({ rows: [{ index: 0, sku_id: "x", quantity: 1.5, result: "ok" }] }))).toBeNull();
    expect(readStockImport(previewData({ rows: [{ index: 0, sku_id: "x", quantity: 1, result: "new" }] }))).toBeNull();
  });

  it("GET：404 是不存在，读失败不留旧内容", async () => {
    expect(await fetchStockImport("simp_x", { fetch: fakeFetch([errorReply(404, "STOCK_IMPORT_NOT_FOUND")], []) })).toEqual({
      kind: "notFound",
    });
    expect(await fetchStockImport("simp_1", { fetch: fakeFetch([errorReply(503, "UNAVAILABLE")], []) })).toEqual({
      kind: "failed",
      text: { zh: "服务暂时不可用，没有读到这次导入", en: "Service unavailable. This import was not loaded." },
      requestId: "req_503",
    });
    const sent: Sent[] = [];
    const result = await fetchStockImport("simp_1", { fetch: fakeFetch([ok(previewData())], sent) });
    expect(sent[0]?.url).toBe("/api/v1/admin/stock-imports/simp_1");
    expect(result.kind).toBe("ok");
  });
});

describe("预览的六种行结果", () => {
  const rows = [
    { index: 0, sku_id: "sku_a", quantity: 40, result: "ok" },
    { index: 1, sku_id: "sku_z", quantity: 0, result: "ok" },
    { index: 2, sku_id: null, quantity: null, result: "invalid_format" },
    { index: 3, sku_id: "sku_d", quantity: 3, result: "duplicate_sku" },
    { index: 4, sku_id: "sku_gone", quantity: 5, result: "sku_not_found" },
    { index: 5, sku_id: "sku_old", quantity: 12, result: "sku_merged" },
    { index: 6, sku_id: "sku_o", quantity: 30, result: "already_opened" },
  ];
  const imp = parsed(previewData({ rows }));
  const codes = codesOf(sku("sku_a", "DEMO-A"), sku("sku_old", "DEMO-CAP-OLD", "sku_new"), sku("sku_new", "DEMO-CAP-BLU"));

  it("结果、说明与行号（index 加 2），中英各一份", () => {
    const views = previewRowViews(imp, codes);
    expect(views.map((view) => view.number)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(rowNumber(0)).toBe(2);
    expect(rowLabelText(4)).toEqual({ zh: "第 6 行", en: "Row 6" });
    expect(views.map((view) => view.label.zh)).toEqual([
      "可以导入",
      "0 件，不记",
      "没填对",
      "SKU 重复",
      "目录里没有",
      "SKU 已合并",
      "已有期初",
    ]);
    expect(views.map((view) => view.label.en)).toEqual([
      "Ready",
      "0 units, not recorded",
      "Invalid",
      "Duplicate SKU",
      "Not in catalog",
      "SKU merged",
      "Already opened",
    ]);
    expect(views[0]?.detail).toEqual({ kind: "none" });
    expect(textOf(views[1])).toEqual({
      zh: "不写期初，账面还是 0。以后点到了可以再导入。",
      en: "No opening stock is recorded and the book balance stays 0. You can import it later if you find some.",
    });
    expect(textOf(views[2])).toEqual({ zh: "这一行没填对。", en: "This row is not filled in correctly." });
    expect(textOf(views[3])).toEqual({
      zh: "这次导入里有别的行也是这个 SKU。",
      en: "Another row in this import is the same SKU.",
    });
    expect(textOf(views[4])).toEqual({ zh: "目录里没有这个 SKU。", en: "This SKU is not in the catalog." });
    expect(textOf(views[5])).toEqual({
      zh: "已合并到 DEMO-CAP-BLU。把件数加到那个 SKU 上再导入。",
      en: "Merged into DEMO-CAP-BLU. Add the quantity to that SKU and import again.",
    });
    expect(textOf(views[6])).toEqual({
      zh: "这个 SKU 已记过期初。数不对的话，先到流水里更正那一笔，再导入一次。",
      en: "Opening stock is already recorded for this SKU. If the number is wrong, correct that entry in the ledger first, then import again.",
    });
    expect(views.map((view) => view.tone)).toEqual(["success", "info", "error", "warning", "warning", "warning", "warning"]);
  });

  it("SKU 一栏：读到的写编码与名称；目录里没有的写 ID；sku_id 与件数为 null 写未填对", () => {
    const views = previewRowViews(imp, codes);
    expect(views[0]?.sku).toEqual({ kind: "code", skuId: "sku_a", code: "DEMO-A", name: "Name DEMO-A" });
    expect(views[4]?.sku).toEqual({ kind: "id", skuId: "sku_gone" });
    expect(views[2]?.sku).toEqual({ kind: "invalid" });
    expect(views[2]?.quantity).toBeNull();
    expect(unitsText(40)).toEqual({ zh: "40 件", en: "40 units" });
  });

  it("编码读不到时照样显示，先写 SKU ID；已合并的说明不写编码", () => {
    const failed: SkuCodes = { kind: "failed", requestId: "req_503" };
    const views = previewRowViews(imp, failed);
    expect(views).toHaveLength(7);
    expect(views[0]?.sku).toEqual({ kind: "id", skuId: "sku_a" });
    expect(skuCell("sku_a", LOADING)).toEqual({ kind: "id", skuId: "sku_a" });
    expect(textOf(views[5])).toEqual({
      zh: "已合并到别的 SKU。把件数加到那个 SKU 上再导入。",
      en: "Merged into another SKU. Add the quantity to that SKU and import again.",
    });
    expect(CODES_NOT_LOADED).toEqual({
      zh: "SKU 编码没有读到，先显示 ID",
      en: "SKU codes were not loaded. Showing IDs for now.",
    });
  });

  it("编码去重后读一次 ids；已合并的再读一次合并到的", async () => {
    const skuData = (skuId: string, code: string, mergedInto: string | null = null) => ({
      sku_id: skuId,
      product_id: "prd_1",
      sku_code: code,
      barcode: null,
      name: `Name ${code}`,
      reference_price: null,
      status: "active",
      product_status: "active",
      merged_into_sku_id: mergedInto,
      version: 1,
      created_at: "2026-12-01T00:00:00.000000Z",
      updated_at: "2026-12-01T00:00:00.000000Z",
    });
    const sent: Sent[] = [];
    const replies = [
      ok({ skus: [skuData("sku_a", "DEMO-A"), skuData("sku_old", "DEMO-CAP-OLD", "sku_new")] }),
      ok({ skus: [skuData("sku_new", "DEMO-CAP-BLU")] }),
    ];
    const result = await fetchImportSkus(imp, { fetch: fakeFetch(replies, sent) });
    expect(sent.map((item) => item.url)).toEqual([
      skusByIdsPath(["sku_a", "sku_z", "sku_d", "sku_gone", "sku_old", "sku_o"]),
      skusByIdsPath(["sku_new"]),
    ]);
    expect(textOf(previewRowViews(imp, result)[5])?.zh).toBe("已合并到 DEMO-CAP-BLU。把件数加到那个 SKU 上再导入。");
    const failed = await fetchImportSkus(imp, { fetch: fakeFetch([errorReply(503, "UNAVAILABLE")], []) });
    expect(failed).toEqual({ kind: "failed", requestId: "req_503" });
  });
});

// ======================================================================================
// 能不能确认
// ======================================================================================

describe("能不能确认", () => {
  it("等待确认且有件数大于 0 的 ok 行才行；按钮写件数大于 0 的 ok 行数，不用 executable_rows", () => {
    const imp = parsed(previewData());
    expect(imp.summary.executableRows).toBe(8);
    expect(recordable(imp)).toEqual({ skus: 7, units: 486, zero: 1, ready: 8 });
    expect(canConfirm(imp)).toBe(true);
    expect(previewKind(imp)).toBe("confirmable");
    expect(confirmLabel(imp)).toEqual({ zh: "导入 7 个 SKU，共 486 件", en: "Import 7 SKUs, 486 units" });
    expect(previewTitle(imp)).toEqual({ zh: "10 行里有 8 行可以导入", en: "8 of 10 rows are ready to import" });
    expect(previewPlanText(imp)).toEqual({
      zh: "确认后给 7 个 SKU 记期初，共 486 件。1 行是 0 件，不记；另外 2 行跳过。",
      en: "Confirming records opening stock for 7 SKUs, 486 units in total. 1 row has 0 units and is not recorded. The other 2 rows are skipped.",
    });
    expect(rechooseButton(imp)).toEqual({ fix: true, primary: false });
    expect(previewFigures(imp).map((figure) => [figure.label.zh, figure.count])).toEqual([
      ["可以导入", 7],
      ["0 件，不记", 1],
      ["已有期初", 1],
      ["SKU 已合并", 1],
    ]);
  });

  it("全部可以导入", () => {
    const rows = DESIGN_ROWS.map((row) => ({ ...row, result: "ok", quantity: row.quantity === 0 ? 8 : row.quantity }));
    const imp = parsed(previewData({ rows }));
    expect(previewTitle(imp)).toEqual({ zh: "10 行都可以导入", en: "All 10 rows are ready to import" });
    expect(previewPlanText(imp).zh).toBe("确认后给 10 个 SKU 记期初，共 536 件。");
    expect(rechooseButton(imp)).toEqual({ fix: false, primary: false });
  });

  it("过期、已确认、一行都不能导入、都是 0 件都不行", () => {
    expect(canConfirm(parsed(previewData({ status: "expired" })))).toBe(false);
    expect(previewKind(parsed(previewData({ status: "expired" })))).toBe("expired");
    expect(canConfirm(parsed(confirmedData()))).toBe(false);

    const none = parsed(previewData({ rows: DESIGN_ROWS.map((row) => ({ ...row, result: "already_opened" })) }));
    expect(canConfirm(none)).toBe(false);
    expect(previewKind(none)).toBe("noneReady");
    expect(previewTitle(none)).toEqual({ zh: "10 行都不能导入", en: "None of the 10 rows can be imported" });
    expect(previewPlanText(none).zh).toBe("照下面逐行的说明处理，再重新预览。");
    expect(rechooseButton(none)).toEqual({ fix: true, primary: true });

    const zero = parsed(previewData({ rows: [{ index: 0, sku_id: "sku_a", quantity: 0, result: "ok" }] }));
    expect(canConfirm(zero)).toBe(false);
    expect(previewKind(zero)).toBe("allZero");
    expect(previewTitle(zero)).toEqual({ zh: "没有要记的期初", en: "No opening stock to record" });
    expect(previewPlanText(zero)).toEqual({
      zh: "可以导入的几行都是 0 件，不用确认。",
      en: "All the rows that are ready have 0 units, so there is nothing to confirm.",
    });
    expect(rechooseButton(zero)).toEqual({ fix: false, primary: true });
  });
});

// ======================================================================================
// 确认的回答
// ======================================================================================

function loadedState(imp: StockImport): ImportPageState {
  return importPageReducer(INITIAL_IMPORT_PAGE, { type: "arrived", seq: 1, result: { kind: "ok", imp } });
}

describe("确认的回答", () => {
  it("POOL_ALREADY_LIVE：库存池已上线那一块，逐行结果照样显示，没有确认按钮", () => {
    const imp = parsed(previewData());
    expect(confirmStep(business(409, "POOL_ALREADY_LIVE"))).toEqual({ kind: "poolLive" });
    const state = importPageReducer(loadedState(imp), { type: "confirmed", step: { kind: "poolLive" } });
    expect(state.notice).toEqual({ kind: "poolLive" });
    expect(state.load).toEqual({ kind: "ok", imp });
    expect(showsConfirm(imp, state.notice)).toBe(false);
    expect(showsConfirm(imp, { kind: "none" })).toBe(true);
    expect(previewRowViews(imp, LOADING)).toHaveLength(10);
  });

  it("IMPORT_EXPIRED 与不存在：重读；读到已过期写预览已过有效期、库存没有变，给重新选文件", () => {
    expect(confirmStep(business(409, "IMPORT_EXPIRED"))).toEqual({ kind: "reread" });
    expect(confirmStep(business(404, "STOCK_IMPORT_NOT_FOUND"))).toEqual({ kind: "reread" });
    expect(confirmStep(success({}))).toEqual({ kind: "reread" });
    const expired = parsed(previewData({ status: "expired" }));
    expect(EXPIRED_NOTICE).toEqual({
      title: { zh: "预览已过有效期", en: "The preview has expired" },
      detail: { zh: "库存没有变。请重新选文件预览。", en: "Stock has not changed. Choose the file again to preview it." },
    });
    expect(rechooseButton(expired)).toEqual({ fix: false, primary: true });
    expect(showsConfirm(expired, { kind: "none" })).toBe(false);
    expect(previewRowViews(expired, LOADING)).toHaveLength(10);
  });

  it("成功直接用回答显示结果；带重放标记的写之前已确认过，没有的不写", () => {
    const state = loadedState(parsed(previewData()));
    const replayed = importPageReducer(state, { type: "confirmed", step: confirmStep(success(confirmedData(), true)) });
    expect(replayed.notice).toEqual({ kind: "replayed" });
    expect(replayed.load.kind === "ok" && replayed.load.imp.status).toBe("confirmed");
    const fresh = importPageReducer(state, { type: "confirmed", step: confirmStep(success(confirmedData())) });
    expect(fresh.notice).toEqual({ kind: "none" });
    expect(confirmStep(UNKNOWN)).toEqual({ kind: "pending" });
  });

  it("重读不留旧内容；迟到的回答与迟到的编码丢掉", () => {
    const imp = parsed(previewData());
    let state = loadedState(imp);
    state = importPageReducer(state, { type: "codesRead", seq: 1 });
    state = importPageReducer(state, { type: "read", seq: 2 });
    expect(state.load).toEqual({ kind: "loading" });
    expect(state.codes).toEqual({ kind: "loading" });
    state = importPageReducer(state, { type: "codesArrived", seq: 1, codes: codesOf(sku("sku_blk_s", "A")) });
    expect(state.codes).toEqual({ kind: "loading" });
    state = importPageReducer(state, { type: "arrived", seq: 1, result: { kind: "notFound" } });
    expect(state.load).toEqual({ kind: "loading" });
    state = importPageReducer(state, { type: "arrived", seq: 2, result: { kind: "ok", imp } });
    state = importPageReducer(state, { type: "codesRead", seq: 2 });
    state = importPageReducer(state, { type: "codesArrived", seq: 2, codes: { kind: "failed", requestId: null } });
    expect(state.codes).toEqual({ kind: "failed", requestId: null });
  });
});

// ======================================================================================
// 确认之后
// ======================================================================================

describe("确认之后", () => {
  const codes = codesOf(sku("sku_blk_s", "DEMO-TEE-BLK-S"), sku("sku_cap_old", "DEMO-CAP-OLD", "sku_cap_blu"), sku("sku_cap_blu", "DEMO-CAP-BLU"));

  it("已记期初、0 件不记、没有记、跳过逐行解析；已记的给看库存的链接", () => {
    const imp = parsed(confirmedData());
    expect(imp.result?.[0]).toEqual({ index: 0, skuId: "sku_blk_s", quantity: 40, outcome: "created", entryId: "ent_0" });
    expect(imp.result?.[4]).toEqual({ index: 4, skuId: "sku_wht_l", quantity: 0, outcome: "created", entryId: null });
    const views = resultRowViews(imp, codes);
    expect(views.map((view) => view.label.zh)).toEqual([
      "已记期初",
      "已记期初",
      "已记期初",
      "已记期初",
      "0 件，不记",
      "已记期初",
      "跳过",
      "没有记",
      "跳过",
      "已记期初",
    ]);
    expect(views[1]?.label.en).toBe("Recorded");
    expect(views[7]?.label.en).toBe("Not recorded");
    expect(views[0]?.detail).toEqual({ kind: "stock", skuId: "sku_blk_s" });
    expect(views[0]?.sku).toEqual({ kind: "code", skuId: "sku_blk_s", code: "DEMO-TEE-BLK-S", name: "Name DEMO-TEE-BLK-S" });
    expect(textOf(views[4])?.zh).toBe("不写期初，账面还是 0。以后点到了可以再导入。");
    expect(textOf(views[6])).toEqual({
      zh: "已有期初：这个 SKU 已记过期初。数不对的话，先到流水里更正那一笔，再导入一次。",
      en: "Already opened: Opening stock is already recorded for this SKU. If the number is wrong, correct that entry in the ledger first, then import again.",
    });
    expect(textOf(views[7])).toEqual({
      zh: "预览之后，别的导入给它记了期初。数不对的话，先到流水里更正那一笔，再导入一次。",
      en: "After the preview, another import recorded opening stock for it. If the number is wrong, correct that entry in the ledger first, then import again.",
    });
    expect(textOf(views[8])).toEqual({
      zh: "SKU 已合并：已合并到 DEMO-CAP-BLU。把件数加到那个 SKU 上再导入。",
      en: "SKU merged: Merged into DEMO-CAP-BLU. Add the quantity to that SKU and import again.",
    });
  });

  it("没有记的三种原因各一句，写明是预览之后变的", () => {
    expect(failureText("already_opened", null).zh.startsWith("预览之后")).toBe(true);
    expect(failureText("sku_merged", "DEMO-CAP-BLU")).toEqual({
      zh: "预览之后，这个 SKU 合并到了 DEMO-CAP-BLU。把件数加到那个 SKU 上再导入。",
      en: "After the preview, this SKU was merged into DEMO-CAP-BLU. Add the quantity to that SKU and import again.",
    });
    expect(failureText("sku_merged", null).zh).toBe("预览之后，这个 SKU 合并到了别的 SKU。把件数加到那个 SKU 上再导入。");
    expect(failureText("sku_not_found", null)).toEqual({
      zh: "预览之后，目录里找不到这个 SKU 了。核对之后再导入。",
      en: "After the preview, this SKU could no longer be found in the catalog. Check it, then import again.",
    });
  });

  it("记了几个 SKU、共几件按有 entry_id 的行算；还有几行没有记不算 0 件的", () => {
    const imp = parsed(confirmedData());
    const counts = resultCounts(imp.result ?? []);
    expect(counts).toEqual({ recorded: 6, units: 438, zero: 1, failed: 1, skipped: 2, total: 10 });
    expect(notRecordedCount(counts)).toBe(3);
    expect(doneKind(counts)).toBe("partial");
    expect(recordedText(counts)).toEqual({
      zh: "给 6 个 SKU 记了期初，共 438 件",
      en: "Opening stock recorded for 6 SKUs, 438 units in total",
    });
    expect(notRecordedTitle(counts)).toEqual({ zh: "还有 3 行没有记", en: "3 rows were not recorded" });
    expect(doneFigures(counts).map((figure) => [figure.label.en, figure.count])).toEqual([
      ["Recorded", 6],
      ["0 units, not recorded", 1],
      ["Not recorded", 1],
      ["Skipped", 2],
    ]);
    expect(importStatusText(imp)).toEqual({ zh: "已导入", en: "Imported" });
  });

  it("全部记了（0 件的不算没记）与一个都没记成；一个都没记成时标题旁不写已导入", () => {
    const all = resultCounts([
      { index: 0, skuId: "sku_a", quantity: 5, outcome: "created", entryId: "ent_a" },
      { index: 1, skuId: "sku_b", quantity: 0, outcome: "created", entryId: null },
    ]);
    expect(doneKind(all)).toBe("all");
    const none = resultCounts([
      { index: 0, skuId: "sku_a", quantity: 5, outcome: "failed", failure: "sku_merged" },
      { index: 1, skuId: "sku_b", quantity: 0, outcome: "created", entryId: null },
    ]);
    expect(doneKind(none)).toBe("none");
    expect(noneRecordedDetail(none)).toEqual({
      zh: "预览之后，这些 SKU 有了变化。照下面逐行的说明处理。",
      en: "These SKUs changed after the preview. Follow the details for each row below.",
    });
    expect(noneRecordedDetail({ ...none, failed: 0 }).zh).toBe("照下面逐行的说明处理。");
    const imp = parsed(confirmedData());
    expect(importStatusText({ ...imp, result: [] })).toBeNull();
    expect(importStatusText(parsed(previewData()))).toEqual({ zh: "等待确认", en: "Waiting for confirmation" });
    expect(importStatusText(parsed(previewData({ status: "expired" })))?.zh).toBe("已过期");
  });
});

// ======================================================================================
// 筛选
// ======================================================================================

describe("逐行结果的筛选", () => {
  it("确认前：全部、有问题的（result 不是 ok）、可以导入的（ok，含 0 件的）", () => {
    const views = previewRowViews(parsed(previewData()), LOADING);
    expect(filterRows(views, "all")).toHaveLength(10);
    expect(filterRows(views, "ready").map((view) => view.number)).toEqual([2, 3, 4, 5, 6, 7, 9, 11]);
    expect(filterRows(views, "problems").map((view) => view.number)).toEqual([8, 10]);
    expect(PREVIEW_FILTERS.map(([filter, label]) => [filter, label.zh])).toEqual([
      ["all", "全部"],
      ["problems", "有问题的"],
      ["ready", "可以导入的"],
    ]);
  });

  it("确认后：全部、没有记的（skipped 与 failed）、已记期初的；0 件的只在全部里", () => {
    const views = resultRowViews(parsed(confirmedData()), LOADING);
    expect(filterRows(views, "all")).toHaveLength(10);
    expect(filterRows(views, "notRecorded").map((view) => view.number)).toEqual([8, 9, 10]);
    expect(filterRows(views, "recorded").map((view) => view.number)).toEqual([2, 3, 4, 5, 7, 11]);
    expect(RESULT_FILTERS.map(([filter, label]) => [filter, label.zh, label.en])).toEqual([
      ["all", "全部", "All"],
      ["notRecorded", "没有记的", "Not recorded"],
      ["recorded", "已记期初的", "Recorded"],
    ]);
  });

  it("筛完没有行时写一句；下拉框的值不在这一组里当作全部", () => {
    const views = previewRowViews(parsed(previewData({ rows: [DESIGN_ROWS[0]] })), LOADING);
    expect(filterRows(views, "problems")).toEqual([]);
    expect(noRowsText("problems")).toEqual({ zh: "没有有问题的行", en: "No rows with problems" });
    expect(noRowsText("recorded").zh).toBe("没有记了期初的行");
    expect(readRowFilter("ready", PREVIEW_FILTERS)).toBe("ready");
    expect(readRowFilter("recorded", PREVIEW_FILTERS)).toBe("all");
    expect(readRowFilter("recorded", RESULT_FILTERS)).toBe("recorded");
  });
});

// ======================================================================================
// 上线切换
// ======================================================================================

function loadedPage(status: string): GoLivePageState {
  const pool = readPool(poolData(status));
  if (pool === null) throw new Error("应该读得出");
  return goLivePageReducer(INITIAL_GO_LIVE_PAGE, { type: "arrived", seq: 1, result: { kind: "ok", pool } });
}

describe("池的表示", () => {
  it("初始化与已上线都读得出；形状不对为 null", () => {
    const initializing = readPool(poolData("initializing"));
    expect(initializing).toEqual({
      poolId: "pool_1",
      locationId: "loc_1",
      name: "Main",
      status: "initializing",
      wentLiveAt: null,
      createdAt: "2026-11-01T01:00:00.000000Z",
    });
    expect(initializing !== null && isLive(initializing)).toBe(false);
    const live = readPool(poolData("live"));
    expect(live?.wentLiveAt).toBe("2026-12-28T01:00:00.000000Z");
    expect(live !== null && isLive(live)).toBe(true);
    expect(readPool({ ...poolData("live"), status: 1 })).toBeNull();
    expect(readPool({ ...poolData("live"), created_at: null })).toBeNull();
    expect(readPool({ ...poolData("live"), went_live_at: 5 })).toBeNull();
    expect(readPool(null)).toBeNull();
  });

  it("状态：初始化黄色、已上线绿色，中英各一份", () => {
    const initializing = readPool(poolData("initializing"));
    const live = readPool(poolData("live"));
    if (initializing === null || live === null) throw new Error("应该读得出");
    expect(poolStatusLabel(initializing)).toEqual({ text: { zh: "初始化", en: "Setup" }, tone: "warning" });
    expect(poolStatusLabel(live)).toEqual({ text: { zh: "已上线", en: "Live" }, tone: "success" });
  });

  it("GET pools/{pool_id}：路径里的 pool_id 经编码；读失败写没有读到库存池", async () => {
    const sent: Sent[] = [];
    const result = await fetchPool("pool/1", { fetch: fakeFetch([ok(poolData("initializing"))], sent) });
    expect(sent[0]?.url).toBe("/api/v1/admin/pools/pool%2F1");
    expect(result.kind).toBe("ok");
    expect(await fetchPool("pool_1", { fetch: fakeFetch([errorReply(503, "UNAVAILABLE")], []) })).toEqual({
      kind: "failed",
      text: { zh: "服务暂时不可用，没有读到库存池", en: "Service unavailable. The stock pool was not loaded." },
      requestId: "req_503",
    });
  });
});

describe("池切 live 的请求", () => {
  it("POST pools/{pool_id}/go-live：没有请求体，带提交键，路径里的 pool_id 正确", async () => {
    const sent: Sent[] = [];
    const fetchFn = fakeFetch([ok(poolData("live")), ok(poolData("live"))], sent);
    await postGoLive("pool_1", "adm:GL1", { fetch: fetchFn });
    await postGoLive("pool/2", "adm:GL2", { fetch: fetchFn });
    expect(sent.map((item) => [item.url, item.init.method])).toEqual([
      ["/api/v1/admin/pools/pool_1/go-live", "POST"],
      ["/api/v1/admin/pools/pool%2F2/go-live", "POST"],
    ]);
    expect(sent[0]?.init.body).toBeUndefined();
    expect(sent[1]?.init.body).toBeUndefined();
    expect((sent[0]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("adm:GL1");
    expect(goLivePath("pool_1")).toBe("/api/v1/admin/pools/pool_1/go-live");
  });

  it("页面的链接：本页、导入期初与库存总览", () => {
    expect(goLiveHref()).toBe("/admin/go-live");
    expect(stockOverviewHref()).toBe("/admin/stock");
  });

  it("读池与判断显示哪一种样子都不发 go-live（确认之前不发）", async () => {
    const sent: Sent[] = [];
    const replies = [ok({ items: [{ pool_id: "pool_1", channels: [] }] }), ok(poolData("initializing"))];
    const result = await fetchCurrentPool({ fetch: fakeFetch(replies, sent) });
    const page = goLivePageReducer(INITIAL_GO_LIVE_PAGE, { type: "arrived", seq: 1, result });
    expect(goLiveView(page).kind).toBe("before");
    expect(sent.map((item) => item.url)).toEqual([POOLS_PATH, `${POOLS_PATH}/pool_1`]);
    expect(sent.every((item) => item.init.method === undefined || item.init.method === "GET")).toBe(true);
  });
});

describe("上线切换页显示哪一种样子", () => {
  it("读取中、读失败与没有池都不显示步骤", () => {
    expect(goLiveView(INITIAL_GO_LIVE_PAGE)).toEqual({ kind: "loading" });
    const failure = { kind: "failed", text: { zh: "x", en: "x" }, requestId: "req_1" } as const;
    expect(goLiveView(goLivePageReducer(INITIAL_GO_LIVE_PAGE, { type: "arrived", seq: 1, result: failure }))).toEqual(
      failure,
    );
    const none = goLivePageReducer(INITIAL_GO_LIVE_PAGE, { type: "arrived", seq: 1, result: { kind: "noPool" } });
    expect(goLiveView(none)).toEqual({ kind: "noPool" });
  });

  it("初始化：上线之前的四步", () => {
    const view = goLiveView(loadedPage("initializing"));
    expect(view.kind).toBe("before");
  });

  it("刚切换：用回答里的池显示接下来的三步，写库存池已上线", () => {
    const step = goLiveStep(success(poolData("live")));
    expect(step).toMatchObject({ kind: "live", replayed: false });
    const page = goLivePageReducer(loadedPage("initializing"), { type: "answered", step });
    const view = goLiveView(page);
    expect(view.kind).toBe("after");
    expect(view.kind === "after" && view.notice).toBe("switched");
    expect(view.kind === "after" && view.pool.wentLiveAt).toBe("2026-12-28T01:00:00.000000Z");
    expect(WENT_LIVE_NOTICE).toEqual({
      title: { zh: "库存池已上线", en: "The stock pool is live" },
      detail: {
        zh: "从现在起可以收货、盘点和处理平台订单。",
        en: "You can now record receipts, do stock counts and process platform orders.",
      },
    });
  });

  it("带重放标记：写库存池之前已切换上线", () => {
    const page = goLivePageReducer(loadedPage("initializing"), {
      type: "answered",
      step: goLiveStep(success(poolData("live"), true)),
    });
    const view = goLiveView(page);
    expect(view.kind === "after" && view.notice).toBe("replayed");
    expect(ALREADY_WENT_LIVE).toEqual({ zh: "库存池之前已切换上线", en: "The stock pool had already gone live" });
  });

  it("打开时就已上线：接下来的三步，没有提示", () => {
    expect(goLiveView(loadedPage("live"))).toMatchObject({ kind: "after", notice: "none" });
  });

  it("成功而读不出池：重读", () => {
    expect(goLiveStep(success({}))).toEqual({ kind: "reread" });
  });

  it("迟到的读池回答丢掉", () => {
    let page = goLivePageReducer(INITIAL_GO_LIVE_PAGE, { type: "read", seq: 2 });
    const pool = readPool(poolData("initializing"));
    if (pool === null) throw new Error("应该读得出");
    page = goLivePageReducer(page, { type: "arrived", seq: 1, result: { kind: "ok", pool } });
    expect(goLiveView(page)).toEqual({ kind: "loading" });
  });
});

describe("切换没有生效与结果未知", () => {
  it("确定没有生效：第 4 步写没有切换与原因、请求编号，还是初始化（切换上线照样能再点）", () => {
    const step = goLiveStep({
      kind: "notApplied",
      status: 503,
      code: "UNAVAILABLE",
      error: null,
      requestId: "req_503",
      retryAfterSeconds: null,
    });
    expect(step).toEqual({
      kind: "notApplied",
      text: { zh: "服务暂时不可用，没有切换", en: "Service unavailable. The stock pool did not go live." },
      requestId: "req_503",
    });
    const page = goLivePageReducer(loadedPage("initializing"), { type: "answered", step });
    expect(page.failure).toEqual({
      text: { zh: "服务暂时不可用，没有切换", en: "Service unavailable. The stock pool did not go live." },
      requestId: "req_503",
    });
    expect(goLiveView(page).kind).toBe("before");
    // 再点时提示清掉。
    expect(goLivePageReducer(page, { type: "sent" }).failure).toBeNull();
    expect(goLiveStep(business(404, "POOL_NOT_FOUND")).kind).toBe("notApplied");
    expect(notWentLiveText({ zh: "请求被拒绝", en: "Request refused." })).toEqual({
      zh: "请求被拒绝，没有切换",
      en: "Request refused. The stock pool did not go live.",
    });
  });

  it("结果未知：中英各一份；页面照旧，看提交键的阶段", () => {
    expect(goLiveStep(UNKNOWN)).toEqual({ kind: "pending" });
    const page = loadedPage("initializing");
    expect(goLivePageReducer(page, { type: "answered", step: { kind: "pending" } })).toBe(page);
    expect(GO_LIVE_UNKNOWN).toEqual({
      title: { zh: "不知道有没有切换", en: "We do not know if the stock pool went live" },
      detail: {
        zh: "用同一提交重试是安全的：已经切换就显示当时的结果，没有切换就执行一次。",
        en: "Retrying the same submission is safe. If it went live, you see that result. If not, it runs once.",
      },
    });
    expect(GO_LIVE_DISCARD_HINT).toEqual({
      zh: "放弃后会重新读取库存池的状态。",
      en: "Discarding reloads the status of the stock pool.",
    });
  });

  it("允许放弃：放弃后换新提交键并重读池；重读到已上线的照打开时就已上线的显示，没有绿色提示", () => {
    let n = 0;
    const ids: IdSource = {
      key: () => {
        n += 1;
        return `adm:GO${String(n)}`;
      },
      ref: () => "unused",
    };
    expect(GO_LIVE_SUBMISSION).toEqual({ refKind: null, sameKeyOnly: false });
    const unknown = receive(submit(open(GO_LIVE_SUBMISSION, ids)), UNKNOWN, ids);
    expect(unknown.phase).toBe("unknown");
    expect(canAbandon(unknown)).toBe(true);
    const discarded = abandon(unknown, ids);
    expect(discarded.key).not.toBe(unknown.key);
    expect(discarded.phase).toBe("editing");

    let page = goLivePageReducer(loadedPage("initializing"), { type: "read", seq: 2 });
    expect(goLiveView(page)).toEqual({ kind: "loading" });
    const live = readPool(poolData("live"));
    if (live === null) throw new Error("应该读得出");
    page = goLivePageReducer(page, { type: "arrived", seq: 2, result: { kind: "ok", pool: live } });
    expect(goLiveView(page)).toMatchObject({ kind: "after", notice: "none" });
    expect(goLiveView(page)).toEqual(goLiveView(loadedPage("live")));
  });
});
