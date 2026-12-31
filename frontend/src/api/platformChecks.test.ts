import { describe, expect, it } from "vitest";

import { PAGE_LIMIT } from "../lib/paging";
import type { Answer, ApiError } from "../lib/request";
import { shouldResend, type IdSource } from "../lib/submission";
import { alertTarget, readAlert } from "./alerts";
import {
  ABANDONED_NOTICE,
  ALL_MATCH_TITLE,
  BALANCE_VERSION_LABEL,
  CHECK_STATUS_TEXT,
  DEVELOPER_DETAIL,
  ENTRY_COUNT_LABEL,
  GO_RECONCILE,
  INVARIANTS_PATH,
  INVARIANT_CHECKS,
  LAST_VERSION_LABEL,
  NOT_FINISHED,
  NO_CHANNEL_TITLE,
  PENDING_NOTICE,
  RECONCILIATIONS_PATH,
  STARTED_NOTICE,
  abandonReconcile,
  checkLines,
  checkedAtText,
  discrepancyText,
  fetchInvariants,
  fetchReconciliations,
  hasDiscrepancy,
  invariantsHref,
  isFinished,
  isReconcilePending,
  openReconcile,
  orderStateText,
  postReconcile,
  readInvariantReport,
  readReconciliation,
  readReconciliationsPage,
  reconcileAlertsHref,
  reconcileAnswered,
  reconcileLocked,
  reconcileOutcome,
  reconciliationsHref,
  reconciliationsPath,
  reportRows,
  reportSummary,
  resendReconcile,
  rowSkuIds,
  rowsNeedChannels,
  showReconcileLink,
  startReconcile,
  triggerView,
  violationPlatform,
  violationRows,
  violationSkuHref,
  type InvariantReport,
  type ReconcileState,
  type Reconciliation,
  type ViolationRow,
} from "./platformChecks";

// --- 小工具 ---

function counterIds(): IdSource {
  let n = 0;
  return {
    key: () => {
      n += 1;
      return `key-${String(n)}`;
    },
    ref: () => "ref",
  };
}

function rawRun(extra: Record<string, unknown> = {}) {
  return {
    run_id: "rec_01",
    trigger: "scheduled",
    actor_ref: null,
    started_at: "2026-12-29T19:00:03.000000Z",
    finished_at: "2026-12-29T19:01:10.000000Z",
    discrepancy_count: 0,
    ...extra,
  };
}

function runOf(extra: Record<string, unknown> = {}): Reconciliation {
  const run = readReconciliation(rawRun(extra));
  if (run === null) throw new Error("测试数据形状不对");
  return run;
}

function success(data: unknown, replayed = false, status = 200): Answer {
  return { kind: "success", status, data, requestId: "req_s", replayed };
}

function business(status: number, code: string, details: unknown): Answer {
  const error: ApiError = { code, message: "m", retryable: false, details };
  return { kind: "business", status, error, requestId: "req_b", replayed: false };
}

const UNKNOWN: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };
const NOT_APPLIED: Answer = {
  kind: "notApplied",
  status: 503,
  code: "UNAVAILABLE",
  error: null,
  requestId: "req_n",
  retryAfterSeconds: null,
};
const IN_PROGRESS: Answer = {
  kind: "inProgress",
  status: 409,
  error: { code: "REQUEST_IN_PROGRESS", message: "m", retryable: true, details: null },
  requestId: "req_p",
  retryAfterSeconds: 2,
};
const PENDING = business(409, "STATE_CONFLICT", { reason: "reconcile_pending" });
const NO_CHANNEL = business(422, "INVALID_REQUEST", null);

function jsonFetch(body: unknown, status = 200, urls: string[] = []) {
  const send = (url: string): Promise<Response> => {
    urls.push(url);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  return send as unknown as typeof fetch;
}

// --- 站内地址 ---

describe("接上的链接", () => {
  it("连接页切到自动之后的去对账是对账页", () => {
    expect(reconciliationsHref()).toBe("/admin/reconciliations");
    expect(GO_RECONCILE).toEqual({ zh: "去对账", en: "Go to reconciliation" });
  });

  it("连接页只在这个入口现在是自动模式时给去对账", () => {
    const connections = [
      { channelId: "ch_shp", mode: "auto" },
      { channelId: "ch_tts", mode: "manual" },
    ];
    expect(showReconcileLink(connections, "ch_shp")).toBe(true);
    expect(showReconcileLink(connections, "ch_tts")).toBe(false);
    expect(showReconcileLink(connections, "ch_x")).toBe(false);
    expect(showReconcileLink(null, "ch_shp")).toBe(false);
  });

  it("告警里账对不上的去处是不变量自查页", () => {
    expect(invariantsHref()).toBe("/admin/invariants");
    const alert = readAlert({
      alert_id: "alr_01",
      kind: "invariant_violation",
      created_at: "2026-12-30T01:41:30.000000Z",
      notify_count: 1,
      detail: { violation_count: 2 },
    });
    if (alert === null) throw new Error("测试数据形状不对");
    expect(alertTarget(alert)).toEqual({ kind: "invariants", href: "/admin/invariants" });
  });

  it("对账页下面的去看告警是未确认的告警", () => {
    expect(reconcileAlertsHref()).toBe("/admin/alerts");
  });
});

// --- 对账记录的解析 ---

describe("对账记录的解析", () => {
  it("每天自动、已结束", () => {
    const run = runOf({ discrepancy_count: 2 });
    expect(run).toEqual({
      runId: "rec_01",
      trigger: "scheduled",
      actorRef: null,
      startedAt: "2026-12-29T19:00:03.000000Z",
      finishedAt: "2026-12-29T19:01:10.000000Z",
      discrepancyCount: 2,
    });
    expect(triggerView(run)).toEqual({ text: { zh: "每天自动", en: "Daily run" }, actorRef: null });
  });

  it("人工：写人工并写账号", () => {
    const run = runOf({ trigger: "manual", actor_ref: "adm_01JFA2K7Q9M4X8C3V6B1N5D0ET" });
    expect(triggerView(run)).toEqual({
      text: { zh: "人工", en: "Manual" },
      actorRef: "adm_01JFA2K7Q9M4X8C3V6B1N5D0ET",
    });
  });

  it("认不出的触发方式照原文", () => {
    expect(triggerView(runOf({ trigger: "webhook" })).text).toEqual({ zh: "webhook", en: "webhook" });
  });

  it("还没结束：结束时间与差异都为空，差异一列不写数", () => {
    const run = runOf({ trigger: "manual", actor_ref: "adm_1", finished_at: null, discrepancy_count: null });
    expect(run.finishedAt).toBeNull();
    expect(isFinished(run)).toBe(false);
    expect(discrepancyText(run)).toBeNull();
    expect(hasDiscrepancy(run)).toBe(false);
    expect(NOT_FINISHED).toEqual({ zh: "还没结束", en: "Not finished" });
  });

  it("差异：0 写没有差异，别的写几处并标红", () => {
    expect(discrepancyText(runOf({ discrepancy_count: 0 }))).toEqual({ zh: "没有差异", en: "None" });
    expect(hasDiscrepancy(runOf({ discrepancy_count: 0 }))).toBe(false);
    expect(discrepancyText(runOf({ discrepancy_count: 2 }))).toEqual({ zh: "2 处", en: "2" });
    expect(hasDiscrepancy(runOf({ discrepancy_count: 2 }))).toBe(true);
  });

  it("形状不对为 null", () => {
    expect(readReconciliation(rawRun({ run_id: "" }))).toBeNull();
    expect(readReconciliation(rawRun({ started_at: null }))).toBeNull();
    expect(readReconciliation(rawRun({ discrepancy_count: -1 }))).toBeNull();
    expect(readReconciliation(rawRun({ discrepancy_count: 1.5 }))).toBeNull();
    expect(readReconciliation(rawRun({ actor_ref: 3 }))).toBeNull();
    expect(readReconciliationsPage({ items: [rawRun(), { run_id: "x" }], next_cursor: null })).toBeNull();
    expect(readReconciliationsPage({ items: [], next_cursor: 3 })).toBeNull();
  });

  it("一页：游标原样留着", () => {
    expect(readReconciliationsPage({ items: [rawRun()], next_cursor: "c1" })?.nextCursor).toBe("c1");
  });

  it("fetchReconciliations：路径带 limit 与原样的游标；读失败写没有读到列表", async () => {
    const urls: string[] = [];
    const ok = await fetchReconciliations(
      "c 1",
      { fetch: jsonFetch({ data: { items: [rawRun()], next_cursor: null }, request_id: "r" }, 200, urls) },
    );
    expect(urls).toEqual([reconciliationsPath("c 1")]);
    expect(urls[0]?.startsWith(`${RECONCILIATIONS_PATH}?`)).toBe(true);
    expect(new URLSearchParams(urls[0]?.split("?")[1]).get("limit")).toBe(String(PAGE_LIMIT));
    expect(new URLSearchParams(urls[0]?.split("?")[1]).get("after")).toBe("c 1");
    expect(ok.kind === "ok" ? ok.items.length : null).toBe(1);

    const bad = await fetchReconciliations(null, { fetch: jsonFetch({ data: { items: "x" }, request_id: "r" }) });
    expect(bad.kind === "failed" ? bad.text.zh : "").toContain("没有读到列表");
  });
});

// --- 马上对账 ---

describe("马上对账", () => {
  it("postReconcile：POST 空对象，带提交键", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: {}, request_id: "r" }), { status: 202 }));
    };
    await postReconcile("key-9", { fetch: send as unknown as typeof fetch });
    expect(calls[0]?.url).toBe(RECONCILIATIONS_PATH);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe("{}");
    expect((calls[0]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("key-9");
  });

  it("202：已发起、一分钟内开始；发起后不轮询，也不自动重新读取", () => {
    const ids = counterIds();
    const sent = startReconcile(openReconcile(ids));
    if (sent === null) throw new Error("没发出去");
    const done = reconcileAnswered(sent, success({ run_id: "rec_9" }, false, 202), ids);
    expect(done.outcome).toEqual({ kind: "started", replayed: false });
    expect(done.submission.phase).toBe("editing");
    expect(done.submission.key).toBe("key-2");
    expect(shouldResend(done.submission)).toBe(false);
    expect(reconcileLocked(done)).toBe(false);
    expect(STARTED_NOTICE.title).toEqual({
      zh: "已发起对账，一分钟内开始",
      en: "Reconciliation requested. It starts within a minute.",
    });
  });

  it("带重放标记的另写这次提交之前已成功", () => {
    expect(reconcileOutcome(success({}, true, 202))).toEqual({ kind: "started", replayed: true });
  });

  it("reconcile_pending：15 分钟内刚发起过一次，等它跑完或过一会儿再发起", () => {
    expect(isReconcilePending(PENDING)).toBe(true);
    expect(isReconcilePending(business(409, "STATE_CONFLICT", { reason: "other" }))).toBe(false);
    expect(reconcileOutcome(PENDING)).toEqual({ kind: "pending", requestId: "req_b" });
    expect(PENDING_NOTICE).toEqual({
      title: { zh: "15 分钟内刚发起过一次", en: "One was already started in the last 15 minutes" },
      detail: { zh: "等它跑完，或过一会儿再发起。", en: "Wait for it to finish, or try again later." },
    });
  });

  it("422：还没有平台入口、不能对账，带请求编号", () => {
    expect(reconcileOutcome(NO_CHANNEL)).toEqual({
      kind: "rejected",
      title: NO_CHANNEL_TITLE,
      detail: null,
      requestId: "req_b",
    });
    expect(NO_CHANNEL_TITLE).toEqual({
      zh: "还没有平台入口，不能对账",
      en: "No platform channels yet, so nothing to reconcile",
    });
  });

  it("确定的业务结果之后换新键", () => {
    const ids = counterIds();
    const sent = startReconcile(openReconcile(ids));
    if (sent === null) throw new Error("没发出去");
    const done = reconcileAnswered(sent, PENDING, ids);
    expect(done.submission.key).toBe("key-2");
    expect(done.outcome.kind).toBe("pending");
  });

  it("确定未生效：同一个键，可以再点", () => {
    const ids = counterIds();
    const sent = startReconcile(openReconcile(ids));
    if (sent === null) throw new Error("没发出去");
    const done = reconcileAnswered(sent, NOT_APPLIED, ids);
    expect(done.submission.key).toBe("key-1");
    expect(done.outcome).toMatchObject({ kind: "rejected", requestId: "req_n" });
    expect(reconcileLocked(done)).toBe(false);
  });

  it("进行中：等着同键重发；在路上时再点不发", () => {
    const ids = counterIds();
    const sent = startReconcile(openReconcile(ids));
    if (sent === null) throw new Error("没发出去");
    expect(startReconcile(sent)).toBeNull();
    const waiting = reconcileAnswered(sent, IN_PROGRESS, ids);
    expect(waiting.submission.phase).toBe("waiting");
    expect(startReconcile(waiting)).toBeNull();
    const again = resendReconcile(waiting);
    expect(again?.submission.phase).toBe("submitting");
    expect(again?.submission.key).toBe("key-1");
  });

  it("结果未知：锁着，用同一提交重试或放弃；放弃后换新键并写可能已经发起", () => {
    const ids = counterIds();
    const sent = startReconcile(openReconcile(ids));
    if (sent === null) throw new Error("没发出去");
    const unknown: ReconcileState = reconcileAnswered(sent, UNKNOWN, ids);
    expect(unknown.submission.phase).toBe("unknown");
    expect(reconcileLocked(unknown)).toBe(true);
    const retry = startReconcile(unknown);
    expect(retry?.submission.key).toBe("key-1");
    const dropped = abandonReconcile(unknown, ids);
    expect(dropped.submission.phase).toBe("editing");
    expect(dropped.submission.key).toBe("key-2");
    expect(dropped.outcome).toEqual({ kind: "abandoned" });
    expect(ABANDONED_NOTICE.title.zh).toBe("这次对账可能已经发起");
  });

  it("没到结果未知时放弃不动", () => {
    const state = openReconcile(counterIds());
    expect(abandonReconcile(state)).toBe(state);
  });
});

// --- 不变量自查的解析 ---

function report(violations: Record<string, unknown>[], count = violations.length): InvariantReport {
  const parsed = readInvariantReport({
    checked_at: "2026-12-30T01:58:41.000000Z",
    ok: count === 0,
    violation_count: count,
    violations,
  });
  if (parsed === null) throw new Error("测试数据形状不对");
  return parsed;
}

const RESERVED = {
  check: "reserved_vs_orders",
  pool_id: "pool_01",
  sku_id: "sku_tee",
  expected: 2,
  actual: 3,
};
const CHANNEL = {
  check: "channel_pending_vs_orders",
  pool_id: "pool_01",
  sku_id: "sku_mug",
  expected: 1,
  actual: 0,
  channel_id: "ch_tts",
};

describe("自查响应的解析", () => {
  it("检查时间、总数与原样的违反项", () => {
    const parsed = report([RESERVED]);
    expect(parsed.checkedAt).toBe("2026-12-30T01:58:41.000000Z");
    expect(parsed.violationCount).toBe(1);
    expect(parsed.violations).toEqual([RESERVED]);
  });

  it("形状不对为 null", () => {
    expect(readInvariantReport(null)).toBeNull();
    expect(readInvariantReport({ checked_at: "", violation_count: 0, violations: [] })).toBeNull();
    expect(readInvariantReport({ checked_at: "t", violation_count: -1, violations: [] })).toBeNull();
    expect(readInvariantReport({ checked_at: "t", violation_count: 1, violations: [3] })).toBeNull();
    expect(readInvariantReport({ checked_at: "t", violation_count: 0 })).toBeNull();
  });

  it("fetchInvariants：读 ops/invariants；读失败写没有查成", async () => {
    const urls: string[] = [];
    const data = { checked_at: "t", ok: true, violation_count: 0, violations: [] };
    const ok = await fetchInvariants({ fetch: jsonFetch({ data, request_id: "r" }, 200, urls) });
    expect(urls).toEqual([INVARIANTS_PATH]);
    expect(INVARIANTS_PATH).toBe("/api/v1/admin/ops/invariants");
    expect(ok.kind).toBe("ok");
    const bad = await fetchInvariants({ fetch: jsonFetch({ data: { ok: true }, request_id: "r" }) });
    expect(bad.kind === "failed" ? bad.text.zh : "").toContain("没有查成");
    expect(bad.kind === "failed" ? bad.text.en : "").toContain("The check did not run.");
  });

  it("检查时间的写法", () => {
    expect(checkedAtText("2026-12-30 09:58:41")).toEqual({
      zh: "检查时间 2026-12-30 09:58:41（UTC+8）",
      en: "Checked 2026-12-30 09:58:41 (UTC+8)",
    });
  });
});

// --- 违反项变成行 ---

function only(rows: ViolationRow[]): ViolationRow {
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (row === undefined) throw new Error("没有行");
  return row;
}

function ledger(expected: Record<string, number>, actual: Record<string, number>) {
  return {
    check: "ledger_totals",
    pool_id: "pool_01",
    sku_id: "sku_tee",
    expected: {
      stock_balance: 10,
      reserved: 1,
      unavailable: 0,
      paid_pending_dispatch: 2,
      entry_count: 5,
      max_balance_version_after: 5,
      ...expected,
    },
    actual: { stock_balance: 10, reserved: 1, unavailable: 0, paid_pending_dispatch: 2, balance_version: 5, ...actual },
  };
}

describe("六种 check 的违反项各变成一行", () => {
  it("reserved_vs_orders：SKU、没有平台、应该是与现在是", () => {
    expect(only(violationRows(RESERVED))).toEqual({
      kind: "quantity",
      check: "reserved_vs_orders",
      name: { zh: "已预留的件数", en: "Reserved units" },
      skuId: "sku_tee",
      channelId: null,
      expected: { label: null, value: "2" },
      actual: { label: null, value: "3" },
      extras: [],
    });
  });

  it("pending_dispatch_vs_orders", () => {
    const row = only(violationRows({ ...RESERVED, check: "pending_dispatch_vs_orders", expected: 4, actual: 1 }));
    expect(row).toMatchObject({
      kind: "quantity",
      check: "pending_dispatch_vs_orders",
      name: { zh: "已付款待发的件数" },
      expected: { value: "4" },
      actual: { value: "1" },
    });
  });

  it("channel_pending_vs_orders：带平台入口", () => {
    const row = only(violationRows(CHANNEL));
    expect(row).toMatchObject({
      kind: "quantity",
      check: "channel_pending_vs_orders",
      name: { zh: "平台已售未扣的件数" },
      skuId: "sku_mug",
      channelId: "ch_tts",
      extras: [],
    });
  });

  it("order_commit_state：订单引用、预留状态与 line_refs，没有应该是与现在是", () => {
    const row = only(
      violationRows({
        check: "order_commit_state",
        reservation_id: "res_01",
        order_ref: "shp:shop1:2612300P1C6W",
        status: "committed",
        line_refs: ["1", "2"],
      }),
    );
    expect(row).toEqual({
      kind: "order",
      check: "order_commit_state",
      name: { zh: "每张订单的状态", en: "Order status" },
      orderRef: "shp:shop1:2612300P1C6W",
      status: "committed",
      lineRefs: ["1", "2"],
      extras: [],
    });
    if (row.kind !== "order") throw new Error("不是订单行");
    expect(orderStateText(row)).toEqual({
      zh: "预留状态 committed；行 1, 2",
      en: "Reservation status committed; lines 1, 2",
    });
  });

  it("merged_sku_lines", () => {
    const row = only(
      violationRows({ check: "merged_sku_lines", reservation_id: "r", order_ref: "o", status: "active", line_refs: ["3"] }),
    );
    expect(row).toMatchObject({ kind: "order", check: "merged_sku_lines", name: { zh: "相同 SKU 的行" } });
  });

  it("ledger_totals：只有一个量不等时一行", () => {
    const row = only(violationRows(ledger({ stock_balance: 12 }, {})));
    expect(row).toMatchObject({
      kind: "quantity",
      check: "ledger_totals",
      name: { zh: "账面（按流水算）", en: "Book balance (from ledger)" },
      skuId: "sku_tee",
      expected: { label: null, value: "12" },
      actual: { label: null, value: "10" },
    });
  });

  it("ledger_totals：不相等的每个各一行", () => {
    const rows = violationRows(ledger({ reserved: 3, unavailable: 2, entry_count: 6, max_balance_version_after: 7 }, {}));
    expect(rows.map((row) => (row.kind === "raw" ? null : row.name.zh))).toEqual([
      "已预留（按流水算）",
      "不可售（按流水算）",
      ENTRY_COUNT_LABEL.zh,
      LAST_VERSION_LABEL.zh,
    ]);
  });

  it("ledger_totals：只有条数不等时一行，现在是写余额版本", () => {
    const row = only(violationRows(ledger({ entry_count: 4 }, {})));
    expect(row).toMatchObject({
      name: ENTRY_COUNT_LABEL,
      expected: { label: null, value: "4" },
      actual: { label: BALANCE_VERSION_LABEL, value: "5" },
    });
  });

  it("ledger_totals：只有版本不等时一行", () => {
    const row = only(violationRows(ledger({ max_balance_version_after: 6 }, {})));
    expect(row).toMatchObject({
      name: LAST_VERSION_LABEL,
      expected: { value: "6" },
      actual: { label: BALANCE_VERSION_LABEL, value: "5" },
    });
  });

  it("ledger_totals：余额版本不等时条数与版本两行", () => {
    const rows = violationRows(ledger({}, { balance_version: 6 }));
    expect(rows.map((row) => (row.kind === "raw" ? null : row.name))).toEqual([ENTRY_COUNT_LABEL, LAST_VERSION_LABEL]);
  });

  it("ledger_totals：认不出的键照原文留在行上", () => {
    const base = ledger({ stock_balance: 12 }, {});
    const violation = { ...base, note: "x", expected: { ...base.expected, extra: 1 } };
    const row = only(violationRows(violation));
    expect(row.kind === "quantity" ? row.extras : null).toEqual([
      { key: "note", value: "x" },
      { key: "expected.extra", value: "1" },
    ]);
  });

  it("ledger_totals 形状不对或一处都不差：照原文一行", () => {
    const row = only(violationRows({ check: "ledger_totals", sku_id: "s", expected: 1, actual: 2 }));
    expect(row.kind).toBe("raw");
    expect(only(violationRows(ledger({}, {}))).kind).toBe("raw");
  });

  it("认识的 check 带别的键：照原文留着", () => {
    const row = only(violationRows({ ...RESERVED, hint: { a: 1 } }));
    expect(row.kind === "quantity" ? row.extras : null).toEqual([{ key: "hint", value: '{"a":1}' }]);
  });

  it("认不出的 check：哪一项写原文，键值对照原文，不丢", () => {
    const row = only(violationRows({ check: "new_check", sku_id: "s", amount: 3, items: [1, 2], gone: null }));
    expect(row).toEqual({
      kind: "raw",
      name: { zh: "new_check", en: "new_check" },
      pairs: [
        { key: "sku_id", value: "s" },
        { key: "amount", value: "3" },
        { key: "items", value: "[1,2]" },
        { key: "gone", value: "null" },
      ],
    });
  });

  it("认识的 check 形状不对：照原文", () => {
    expect(only(violationRows({ ...RESERVED, expected: "2" })).kind).toBe("raw");
    expect(only(violationRows({ check: "order_commit_state", order_ref: "o", status: "s", line_refs: [1] })).kind).toBe(
      "raw",
    );
  });

  it("全部的行、SKU 与要不要读平台入口", () => {
    const rows = reportRows(report([RESERVED, CHANNEL, { ...RESERVED, check: "pending_dispatch_vs_orders" }]));
    expect(rows).toHaveLength(3);
    expect(rowSkuIds(rows)).toEqual(["sku_tee", "sku_mug"]);
    expect(rowsNeedChannels(rows)).toBe(true);
    expect(rowsNeedChannels(reportRows(report([RESERVED])))).toBe(false);
    expect(violationSkuHref("sku_tee")).toBe("/admin/stock/sku_tee");
  });

  it("平台一列按 GET pools 换名字；读不到写 channel_id", () => {
    const channels = [{ channelId: "ch_tts", platform: "tiktok_shop", active: true }];
    expect(violationPlatform(channels, "ch_tts")).toEqual({ zh: "TikTok Shop", en: "TikTok Shop" });
    expect(violationPlatform(channels, "ch_x")).toEqual({ zh: "ch_x", en: "ch_x" });
    expect(violationPlatform(null, "ch_tts")).toEqual({ zh: "ch_tts", en: "ch_tts" });
  });
});

// --- 六项与上方的提示 ---

describe("六项的一致、对不上、没列全", () => {
  it("全部一致：六项都写一致", () => {
    const lines = checkLines(report([]));
    expect(lines.map((line) => line.check)).toEqual([...INVARIANT_CHECKS]);
    expect(lines.every((line) => line.status === "match")).toBe(true);
    expect(reportSummary(report([]))).toEqual({ kind: "allMatch", title: ALL_MATCH_TITLE });
    expect(ALL_MATCH_TITLE).toEqual({ zh: "六项都一致", en: "All six checks match" });
  });

  it("全部列出：有的写对不上，别的写一致", () => {
    const lines = checkLines(report([RESERVED, CHANNEL]));
    expect(lines.map((line) => line.status)).toEqual(["match", "mismatch", "match", "match", "match", "mismatch"]);
    const summary = reportSummary(report([RESERVED, CHANNEL]));
    expect(summary).toEqual({
      kind: "mismatch",
      title: { zh: "有 2 处对不上", en: "2 mismatches found" },
      detail: DEVELOPER_DETAIL,
    });
  });

  it("总数大于列出的条数：没列到的写没列全，不写一致", () => {
    const lines = checkLines(report([RESERVED], 236));
    expect(lines.map((line) => line.status)).toEqual([
      "incomplete",
      "mismatch",
      "incomplete",
      "incomplete",
      "incomplete",
      "incomplete",
    ]);
    expect(lines.some((line) => line.status === "match")).toBe(false);
    expect(reportSummary(report([RESERVED], 236))).toMatchObject({
      title: { zh: "有 236 处对不上，只列出前 1 处", en: "236 mismatches. Only the first 1 are listed" },
    });
  });

  it("三种写法的文字", () => {
    expect(CHECK_STATUS_TEXT).toEqual({
      match: { zh: "一致", en: "Match" },
      mismatch: { zh: "对不上", en: "Mismatch" },
      incomplete: { zh: "没列全", en: "Not fully listed" },
    });
    expect(DEVELOPER_DETAIL.zh).toBe("这是程序的问题，不是操作的问题。先别用盘点或更正去凑数，把这一页截图发给开发。");
  });

  it("一处：英文用单数", () => {
    expect(reportSummary(report([RESERVED]))).toMatchObject({ title: { en: "1 mismatch found" } });
  });
});
