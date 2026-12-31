import { describe, expect, it } from "vitest";

import { PAGE_LIMIT } from "../lib/paging";
import type { Answer, ApiError } from "../lib/request";
import type { IdSource } from "../lib/submission";
import {
  ALERTS_PATH,
  ALERT_KINDS,
  AUTH_FAILED_LINE,
  BOTH_PLATFORMS,
  DECISION_REQUIRED,
  EMPTY_DECISION_FORM,
  INCIDENT_DECISIONS_PATH,
  NO_ACK_ROWS,
  PUBLISH_REJECTED,
  PUBLISH_UNKNOWN,
  abandonAck,
  abandonDecision,
  ackAnswered,
  ackOutcome,
  ackPath,
  ackPending,
  alertDetail,
  alertName,
  alertPlatform,
  alertSkuIds,
  alertTarget,
  alertsHref,
  alertsPath,
  buildDecisionBody,
  decisionAnswered,
  decisionChannelName,
  editDecision,
  emptyAlertsText,
  fetchAlertsPage,
  isAlreadyAcked,
  isOverdue,
  mergeCodes,
  displayAlerts,
  notifyCountText,
  openDecision,
  orderRefPlatform,
  orderRefTail,
  postAck,
  postDecision,
  readAlert,
  readAlertsPage,
  readAlertsQuery,
  recordedTitle,
  resendAck,
  shownDecisionErrors,
  skuLabel,
  startAck,
  startDecisionSubmit,
  type AckRows,
  type Alert,
  type DecisionForm,
  type DecisionState,
} from "./alerts";
import type { SkusResult } from "./listings";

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

function rawAlert(extra: Record<string, unknown> = {}) {
  return {
    alert_id: "alr_01",
    kind: "over_allocated",
    channel_id: null,
    platform: null,
    sku_id: null,
    platform_order_row_id: null,
    order_ref: null,
    detail: null,
    created_at: "2026-12-30T01:41:30.000000Z",
    first_sent_at: null,
    last_notified_at: null,
    notify_count: 1,
    escalated_at: null,
    acked_at: null,
    acked_actor_ref: null,
    ...extra,
  };
}

function alertOf(extra: Record<string, unknown> = {}): Alert {
  const alert = readAlert(rawAlert(extra));
  if (alert === null) throw new Error("测试数据形状不对");
  return alert;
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
const ALREADY_ACKED = business(409, "STATE_CONFLICT", { reason: "already_acked" });
const CURSOR = "2026-12-30T01:41:30.000000Z|alr_01JFZ8M3Q7K2V9T4X6B0C5D1EH";

// --- 标签与查询串 ---

describe("acked 进出查询串", () => {
  it("只认 true 与 false：true 是已确认，false、不带与认不出的值都是未确认", () => {
    expect(readAlertsQuery("?acked=true")).toBe("acked");
    expect(readAlertsQuery("?acked=false")).toBe("unacked");
    expect(readAlertsQuery("")).toBe("unacked");
    expect(readAlertsQuery("?acked=TRUE")).toBe("unacked");
    expect(readAlertsQuery("?acked=1")).toBe("unacked");
    expect(readAlertsQuery("?acked=yes")).toBe("unacked");
  });

  it("标签的地址：未确认不带查询串，已确认带 acked=true；读回来是同一个标签", () => {
    expect(alertsHref("unacked")).toBe("/admin/alerts");
    expect(alertsHref("acked")).toBe("/admin/alerts?acked=true");
    for (const tab of ["unacked", "acked"] as const) {
      const href = alertsHref(tab);
      const at = href.indexOf("?");
      expect(readAlertsQuery(at < 0 ? "" : href.slice(at))).toBe(tab);
    }
  });

  it("读的路径总是写明 acked、带 limit；第一页不带 after，游标原样传", () => {
    expect(alertsPath("unacked", null)).toBe(`${ALERTS_PATH}?acked=false&limit=${String(PAGE_LIMIT)}`);
    const path = alertsPath("acked", CURSOR);
    const params = new URLSearchParams(path.slice(path.indexOf("?")));
    expect(params.get("acked")).toBe("true");
    expect(params.get("limit")).toBe(String(PAGE_LIMIT));
    expect(params.get("after")).toBe(CURSOR);
  });

  it("确认的路径", () => {
    expect(ackPath("alr_01")).toBe(`${ALERTS_PATH}/alr_01/ack`);
  });

  it("没有告警时按标签写", () => {
    expect(emptyAlertsText("unacked")).toEqual({ zh: "没有未确认的告警。", en: "No unacknowledged alerts." });
    expect(emptyAlertsText("acked")).toEqual({ zh: "还没有确认过的告警。", en: "No acknowledged alerts yet." });
  });
});

// --- 列表解析 ---

describe("readAlertsPage 与 readAlert", () => {
  it("解析一页：各键换成页面用的名字，next_cursor 原样", () => {
    const page = readAlertsPage({
      items: [
        rawAlert({
          kind: "publish_failed",
          channel_id: "ch_02",
          platform: "tiktok_shop",
          sku_id: "sku_01",
          detail: { result: "failed", error_code: "rate_limited" },
          notify_count: 5,
          escalated_at: "2026-12-30T01:32:10.000000Z",
          acked_at: "2026-12-30T01:58:20.000000Z",
          acked_actor_ref: "adm_01",
        }),
      ],
      next_cursor: CURSOR,
    });
    expect(page).toEqual({
      items: [
        {
          alertId: "alr_01",
          kind: "publish_failed",
          channelId: "ch_02",
          platform: "tiktok_shop",
          skuId: "sku_01",
          platformOrderRowId: null,
          orderRef: null,
          detail: { result: "failed", error_code: "rate_limited" },
          createdAt: "2026-12-30T01:41:30.000000Z",
          notifyCount: 5,
          escalatedAt: "2026-12-30T01:32:10.000000Z",
          ackedAt: "2026-12-30T01:58:20.000000Z",
          ackedActorRef: "adm_01",
        },
      ],
      nextCursor: CURSOR,
    });
  });

  it("空页与没有下一页", () => {
    expect(readAlertsPage({ items: [], next_cursor: null })).toEqual({ items: [], nextCursor: null });
  });

  it("detail 不是对象当作没有，不让整页读失败", () => {
    expect(alertOf({ detail: [1, 2] }).detail).toBeNull();
    expect(alertOf({ detail: "x" }).detail).toBeNull();
  });

  it("形状不对的为 null", () => {
    expect(readAlertsPage(null)).toBeNull();
    expect(readAlertsPage({ items: {}, next_cursor: null })).toBeNull();
    expect(readAlertsPage({ items: [], next_cursor: 3 })).toBeNull();
    expect(readAlertsPage({ items: [rawAlert({ alert_id: "" })], next_cursor: null })).toBeNull();
    expect(readAlertsPage({ items: [rawAlert({ notify_count: 1.5 })], next_cursor: null })).toBeNull();
    expect(readAlertsPage({ items: [rawAlert({ sku_id: 7 })], next_cursor: null })).toBeNull();
  });

  it("fetchAlertsPage 发出的路径带标签与原样的游标", async () => {
    const urls: string[] = [];
    const send = (url: string): Promise<Response> => {
      urls.push(url);
      const body = { data: { items: [rawAlert()], next_cursor: null }, request_id: "req_1" };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    };
    const result = await fetchAlertsPage("acked", CURSOR, { fetch: send as unknown as typeof fetch });
    expect(urls).toEqual([alertsPath("acked", CURSOR)]);
    expect(result.kind === "ok" ? result.items.map((alert) => alert.alertId) : null).toEqual(["alr_01"]);
  });

  it("fetchAlertsPage 读失败写没有读到列表", async () => {
    const send = (): Promise<Response> =>
      Promise.resolve(new Response(JSON.stringify({ data: { items: "x" }, request_id: "req_2" }), { status: 200 }));
    const result = await fetchAlertsPage("unacked", null, { fetch: send as unknown as typeof fetch });
    expect(result.kind).toBe("failed");
    expect(result.kind === "failed" ? result.text.zh : "").toContain("没有读到列表");
    expect(result.kind === "failed" ? result.text.en : "").toContain("The list was not loaded.");
  });
});

// --- 名称、说明与去处 ---

describe("八种告警的名称", () => {
  it("每种都有中英名称，照视觉稿 AlertStates 的表", () => {
    expect(ALERT_KINDS.map((kind) => alertName(kind).zh)).toEqual([
      "平台授权失效",
      "订单没扣成库存",
      "平台通知卡住了",
      "库存没写到平台",
      "平台上的数和配额不一样",
      "分出去的比能卖的多",
      "对账发现差异",
      "账对不上",
    ]);
    expect(ALERT_KINDS.map((kind) => alertName(kind).en)).toEqual([
      "Platform authorization failed",
      "Order could not deduct stock",
      "Platform notifications stuck",
      "Stock not sent to platform",
      "Platform stock differs from quota",
      "More allocated than available",
      "Reconciliation discrepancy",
      "Invariant check failed",
    ]);
  });

  it("认不出的种类照原文", () => {
    expect(alertName("new_kind")).toEqual({ zh: "new_kind", en: "new_kind" });
    expect(alertName("toString")).toEqual({ zh: "toString", en: "toString" });
  });
});

describe("alertDetail：名称下面一行", () => {
  const detail = (kind: string, value: unknown) => alertDetail({ kind, detail: alertOf({ detail: value }).detail });

  it("平台授权失效是固定的一句，不看 detail", () => {
    expect(detail("auth_failed", null)).toEqual({ text: AUTH_FAILED_LINE, code: null });
    expect(detail("auth_failed", { error: "x" })).toEqual({ text: AUTH_FAILED_LINE, code: null });
  });

  it("订单没扣成库存：result_code 的意思并附原码；认不出意思的只写原码", () => {
    expect(detail("core_rejected", { event_row_id: 1, result_code: "INSUFFICIENT_STOCK" })).toEqual({
      text: { zh: "库存不够", en: "Not enough stock" },
      code: "INSUFFICIENT_STOCK",
    });
    expect(detail("core_rejected", { result_code: "SOMETHING_NEW" })).toEqual({ text: null, code: "SOMETHING_NEW" });
  });

  it("平台通知卡住了：几条通知或几张新订单", () => {
    expect(detail("inbox_stuck", { event_count: 3 })?.text).toEqual({
      zh: "有 3 条通知一直没处理完",
      en: "3 notifications still not processed",
    });
    expect(detail("inbox_stuck", { event_count: 1 })?.text?.en).toBe("1 notification still not processed");
    expect(detail("inbox_stuck", { order_count: 2, platform_order_id: "X" })?.text).toEqual({
      zh: "有 2 张新订单一直没处理完",
      en: "2 new orders still not processed",
    });
  });

  it("库存没写到平台：平台拒绝或不知道写成没有，附 error_code", () => {
    expect(detail("publish_failed", { result: "failed", error_code: "rate_limited" })).toEqual({
      text: PUBLISH_REJECTED,
      code: "rate_limited",
    });
    expect(detail("publish_failed", { result: "unknown", error_code: null })).toEqual({ text: PUBLISH_UNKNOWN, code: null });
  });

  it("平台上的数和配额不一样：两边各是多少", () => {
    expect(detail("readback_mismatch", { quota: 5, platform_quantity: 8 })?.text).toEqual({
      zh: "配额 5，平台上是 8",
      en: "Quota 5, platform shows 8",
    });
  });

  it("分出去的比能卖的多：未分配", () => {
    expect(detail("over_allocated", { unallocated: -4 })?.text).toEqual({ zh: "未分配 -4", en: "Unallocated -4" });
  });

  it("对账发现差异：按 code 写四种；认不出的写原码", () => {
    expect(detail("reconcile_discrepancy", { code: "pending_events" })?.text?.zh).toBe("平台有新动作，这里还没处理");
    expect(detail("reconcile_discrepancy", { code: "cancelled_mismatch" })?.text?.zh).toBe("平台上已取消，这里没取消");
    expect(detail("reconcile_discrepancy", { code: "shipped_mismatch" })?.text?.en).toBe(
      "Dispatched on the platform, not here",
    );
    expect(detail("reconcile_discrepancy", { code: "missing_on_platform" })?.text?.en).toBe(
      "Order exists here but not on the platform",
    );
    expect(detail("reconcile_discrepancy", { code: "other" })).toEqual({ text: null, code: "other" });
  });

  it("账对不上：几处", () => {
    expect(detail("invariant_violation", { violation_count: 2, checks: [], truncated: false })?.text).toEqual({
      zh: "自查出 2 处",
      en: "2 mismatches found",
    });
    expect(detail("invariant_violation", { violation_count: 1 })?.text?.en).toBe("1 mismatch found");
  });

  it("detail 为空或缺键时只写名称，不报错", () => {
    for (const kind of ALERT_KINDS) {
      if (kind === "auth_failed") continue;
      expect(detail(kind, null)).toBeNull();
      expect(detail(kind, {})).toBeNull();
    }
    expect(detail("readback_mismatch", { quota: 5 })).toBeNull();
    expect(detail("over_allocated", { unallocated: "4" })).toBeNull();
    expect(detail("publish_failed", { error_code: "x" })).toBeNull();
  });

  it("认不出的种类没有说明", () => {
    expect(detail("new_kind", { anything: 1 })).toBeNull();
  });
});

describe("alertTarget：点进去的地方", () => {
  const ORDER = { platform_order_row_id: "por_01", order_ref: "shp:shop1:2612300P1C6W" };

  it("有平台订单的去这张平台订单，写 order_ref 的最后一段", () => {
    for (const kind of ["core_rejected", "inbox_stuck", "reconcile_discrepancy"]) {
      expect(alertTarget(alertOf({ kind, ...ORDER, channel_id: "ch_01" }))).toEqual({
        kind: "order",
        href: "/admin/platform-orders/por_01",
        label: "2612300P1C6W",
      });
    }
  });

  it("没有 order_ref 时写平台订单的 ID", () => {
    expect(alertTarget(alertOf({ kind: "core_rejected", platform_order_row_id: "por_01" }))).toMatchObject({
      kind: "order",
      label: "por_01",
    });
  });

  it("有 SKU 的去这个 SKU 的配额页", () => {
    for (const kind of ["publish_failed", "readback_mismatch", "over_allocated"]) {
      expect(alertTarget(alertOf({ kind, sku_id: "sku_01", channel_id: "ch_01" }))).toEqual({
        kind: "sku",
        href: "/admin/stock/sku_01",
        skuId: "sku_01",
      });
    }
  });

  it("平台授权失效与只有入口的平台通知卡住了去连接页", () => {
    expect(alertTarget(alertOf({ kind: "auth_failed", channel_id: "ch_01" }))).toEqual({
      kind: "connections",
      href: "/admin/connections",
    });
    expect(alertTarget(alertOf({ kind: "inbox_stuck", channel_id: "ch_01" }))).toEqual({
      kind: "connections",
      href: "/admin/connections",
    });
  });

  it("账对不上去不变量自查页", () => {
    expect(alertTarget(alertOf({ kind: "invariant_violation" }))).toEqual({
      kind: "invariants",
      href: "/admin/invariants",
    });
  });

  it("认不出的种类：有订单或 SKU 的照样去，只有入口的不给链接", () => {
    expect(alertTarget(alertOf({ kind: "new_kind", ...ORDER })).kind).toBe("order");
    expect(alertTarget(alertOf({ kind: "new_kind", sku_id: "sku_01" })).kind).toBe("sku");
    expect(alertTarget(alertOf({ kind: "new_kind", channel_id: "ch_01" }))).toEqual({ kind: "none" });
  });

  it("SKU 编码没读到时写 ID", () => {
    const codes = new Map([["sku_01", "DEMO-MUG-WHT"]]);
    expect(skuLabel(codes, "sku_01")).toBe("DEMO-MUG-WHT");
    expect(skuLabel(codes, "sku_02")).toBe("sku_02");
  });

  it("这一页的 SKU 去重；读到的编码并进已有的，读失败的不动", () => {
    const alerts = [alertOf({ sku_id: "sku_01" }), alertOf({ sku_id: null }), alertOf({ sku_id: "sku_01" }), alertOf({ sku_id: "sku_02" })];
    expect(alertSkuIds(alerts)).toEqual(["sku_01", "sku_02"]);
    const before = new Map([["sku_00", "OLD"]]);
    const failed: SkusResult = { kind: "failed", text: { zh: "x", en: "x" }, requestId: null };
    expect(mergeCodes(before, failed)).toBe(before);
    const ok = {
      kind: "ok",
      skus: new Map([["sku_01", { skuId: "sku_01", skuCode: "DEMO-1" }]]),
    } as unknown as SkusResult;
    expect([...mergeCodes(before, ok)]).toEqual([
      ["sku_00", "OLD"],
      ["sku_01", "DEMO-1"],
    ]);
  });
});

describe("平台：为空时按 order_ref 的开头认", () => {
  it("有 platform 就用它", () => {
    expect(alertPlatform({ platform: "tiktok_shop", orderRef: "shp:s:1" })).toEqual({ zh: "TikTok Shop", en: "TikTok Shop" });
  });

  it("platform 为空：shp 是 Shopee，tts 是 TikTok Shop", () => {
    expect(alertPlatform({ platform: null, orderRef: "shp:shop1:2612300P1C6W" })).toEqual({ zh: "Shopee", en: "Shopee" });
    expect(alertPlatform({ platform: null, orderRef: "tts:shop2:5790" })).toEqual({ zh: "TikTok Shop", en: "TikTok Shop" });
  });

  it("认不出或都没有为 null（页面写减号）", () => {
    expect(alertPlatform({ platform: null, orderRef: "ttk:shop:1" })).toBeNull();
    expect(alertPlatform({ platform: null, orderRef: "constructor:x:1" })).toBeNull();
    expect(alertPlatform({ platform: null, orderRef: null })).toBeNull();
    expect(orderRefPlatform("shp")).toBe("shopee");
  });

  it("订单写 order_ref 的最后一段", () => {
    expect(orderRefTail("shp:shop1:2612300P1C6W")).toBe("2612300P1C6W");
    expect(orderRefTail("plain")).toBe("plain");
    expect(orderRefTail("shp:shop1:")).toBe("shp:shop1:");
  });

  it("提醒过几次与超时没处理", () => {
    expect(notifyCountText(1)).toEqual({ zh: "1 次", en: "1 time" });
    expect(notifyCountText(5)).toEqual({ zh: "5 次", en: "5 times" });
    expect(isOverdue(alertOf({ escalated_at: "2026-12-30T01:32:10.000000Z" }))).toBe(true);
    expect(isOverdue(alertOf())).toBe(false);
  });
});

// --- 确认 ---

describe("确认：每行各用各的提交键", () => {
  const A = alertOf({ alert_id: "alr_A", created_at: "2026-12-30T01:00:00.000000Z" });
  const B = alertOf({ alert_id: "alr_B", created_at: "2026-12-30T02:00:00.000000Z" });

  function started(rows: AckRows, alert: Alert, ids: IdSource): { rows: AckRows; key: string } {
    const start = startAck(rows, alert, ids);
    if (start === null) throw new Error("没有发出");
    return start;
  }

  it("两行各开一个键；在路上的那行再点不发", () => {
    const ids = counterIds();
    const a = started(NO_ACK_ROWS, A, ids);
    const b = started(a.rows, B, ids);
    expect(a.key).not.toBe(b.key);
    expect(startAck(b.rows, A, ids)).toBeNull();
    expect(ackPending(b.rows.get("alr_A"))).toBe(true);
    expect(ackPending(b.rows.get("alr_B"))).toBe(true);
  });

  it("一行结果未知不影响别的行：别的行照常确认，结果未知的那行留着同一个键重试", () => {
    const ids = counterIds();
    const a = started(NO_ACK_ROWS, A, ids);
    const b = started(a.rows, B, ids);
    const unknown = ackAnswered(b.rows, "alr_A", UNKNOWN, ids);
    expect(unknown.outcome).toBeNull();
    expect(unknown.reload).toBe(false);
    expect(unknown.rows.get("alr_A")?.submission.phase).toBe("unknown");
    expect(unknown.rows.get("alr_B")?.submission.phase).toBe("submitting");

    const done = ackAnswered(unknown.rows, "alr_B", success({}), ids);
    expect(done.outcome).toEqual({ kind: "acked", replayed: false });
    expect(done.reload).toBe(true);
    expect(done.rows.has("alr_B")).toBe(false);
    expect(done.rows.get("alr_A")?.submission.phase).toBe("unknown");

    const retry = started(done.rows, A, ids);
    expect(retry.key).toBe(a.key);
  });

  it("already_acked 当作成功：这一行不再留着，重新读取，写已经有人确认过了", () => {
    expect(isAlreadyAcked(ALREADY_ACKED)).toBe(true);
    expect(isAlreadyAcked(business(409, "STATE_CONFLICT", { reason: "other" }))).toBe(false);
    expect(isAlreadyAcked(business(404, "NOT_FOUND", null))).toBe(false);
    const ids = counterIds();
    const a = started(NO_ACK_ROWS, A, ids);
    const result = ackAnswered(a.rows, "alr_A", ALREADY_ACKED, ids);
    expect(result.outcome).toEqual({ kind: "alreadyAcked" });
    expect(result.reload).toBe(true);
    expect(result.rows.has("alr_A")).toBe(false);
  });

  it("带重放标记的成功另标出来", () => {
    expect(ackOutcome(success({}, true))).toEqual({ kind: "acked", replayed: true });
  });

  it("别的确定结果：写被拒、不重新读取，下次点确认是新的键", () => {
    const ids = counterIds();
    const a = started(NO_ACK_ROWS, A, ids);
    const result = ackAnswered(a.rows, "alr_A", business(404, "NOT_FOUND", null), ids);
    expect(result.outcome).toMatchObject({ kind: "rejected", requestId: "req_b" });
    expect(result.reload).toBe(false);
    expect(result.rows.has("alr_A")).toBe(false);
    expect(started(result.rows, A, ids).key).not.toBe(a.key);
  });

  it("确定未生效：写没有确认，留着同一个键", () => {
    const ids = counterIds();
    const a = started(NO_ACK_ROWS, A, ids);
    const result = ackAnswered(a.rows, "alr_A", NOT_APPLIED, ids);
    expect(result.outcome?.kind).toBe("rejected");
    expect(result.rows.get("alr_A")?.submission.phase).toBe("notApplied");
    expect(ackPending(result.rows.get("alr_A"))).toBe(false);
    expect(started(result.rows, A, ids).key).toBe(a.key);
  });

  it("进行中：等着同键重发", () => {
    const ids = counterIds();
    const a = started(NO_ACK_ROWS, A, ids);
    const inProgress: Answer = {
      kind: "inProgress",
      status: 409,
      error: { code: "REQUEST_IN_PROGRESS", message: "m", retryable: true, details: null },
      requestId: null,
      retryAfterSeconds: 2,
    };
    const waiting = ackAnswered(a.rows, "alr_A", inProgress, ids);
    expect(waiting.rows.get("alr_A")?.submission.phase).toBe("waiting");
    expect(startAck(waiting.rows, A, ids)).toBeNull();
    const resend = resendAck(waiting.rows, "alr_A");
    expect(resend?.key).toBe(a.key);
    expect(resendAck(a.rows, "alr_A")).toBeNull();
  });

  it("结果未知后放弃：这一行不再留着；没有结果未知的不动", () => {
    const ids = counterIds();
    const a = started(NO_ACK_ROWS, A, ids);
    expect(abandonAck(a.rows, "alr_A")).toBe(a.rows);
    const unknown = ackAnswered(a.rows, "alr_A", UNKNOWN, ids);
    expect(abandonAck(unknown.rows, "alr_A").has("alr_A")).toBe(false);
  });

  it("没有在路上的提交时收到的回答不动", () => {
    const result = ackAnswered(NO_ACK_ROWS, "alr_A", success({}), counterIds());
    expect(result).toEqual({ rows: NO_ACK_ROWS, outcome: null, reload: false });
  });

  it("提交中或结果未知的行重新读取之后不在这一页了也留在表里，按时间倒序", () => {
    const ids = counterIds();
    const a = started(NO_ACK_ROWS, A, ids);
    const unknown = ackAnswered(a.rows, "alr_A", UNKNOWN, ids).rows;
    const C = alertOf({ alert_id: "alr_C", created_at: "2026-12-30T00:30:00.000000Z" });
    expect(displayAlerts([B, C], unknown, "unacked").map((alert) => alert.alertId)).toEqual(["alr_B", "alr_A", "alr_C"]);
    // 已在这一页的不重复列。
    expect(displayAlerts([B, A], unknown, "unacked").map((alert) => alert.alertId)).toEqual(["alr_B", "alr_A"]);
    // 已确认的标签只列这一页。
    expect(displayAlerts([B], unknown, "acked").map((alert) => alert.alertId)).toEqual(["alr_B"]);
    // 确定未生效的不留。
    const notApplied = ackAnswered(started(NO_ACK_ROWS, A, ids).rows, "alr_A", NOT_APPLIED, ids).rows;
    expect(displayAlerts([B], notApplied, "unacked").map((alert) => alert.alertId)).toEqual(["alr_B"]);
  });

  it("postAck：POST 空对象，带提交键", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: {}, request_id: "r" }), { status: 200 }));
    };
    await postAck("alr_A", "key-9", { fetch: send as unknown as typeof fetch });
    expect(calls[0]?.url).toBe(ackPath("alr_A"));
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe("{}");
    expect((calls[0]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("key-9");
  });
});

// --- 继续卖还是先停 ---

describe("决定的正文", () => {
  const READY: DecisionForm = { decision: "stop_selling", channelId: "ch_02", reason: "  先查清楚为什么多了 3 件  " };

  it("两种取值；给了平台带 channel_id，原因去首尾空白", () => {
    expect(buildDecisionBody(READY)).toEqual({
      kind: "ready",
      body: { decision: "stop_selling", channel_id: "ch_02", reason: "先查清楚为什么多了 3 件" },
    });
    const keep = buildDecisionBody({ ...READY, decision: "continue_selling" });
    expect(keep.kind === "ready" ? keep.body.decision : null).toBe("continue_selling");
  });

  it("两个平台都算时没有 channel_id 键", () => {
    const result = buildDecisionBody({ ...READY, channelId: BOTH_PLATFORMS });
    if (result.kind !== "ready") throw new Error("正文没拼出来");
    expect("channel_id" in result.body).toBe(false);
    expect(JSON.stringify(result.body)).toBe('{"decision":"stop_selling","reason":"先查清楚为什么多了 3 件"}');
  });

  it("原因必填，规则同 reasonProblem", () => {
    expect(buildDecisionBody({ ...READY, reason: "   " })).toEqual({
      kind: "invalid",
      errors: { decision: null, reason: { zh: "请填原因", en: "Enter a reason." } },
    });
    expect(buildDecisionBody({ ...READY, reason: "a".repeat(501) }).kind).toBe("invalid");
    expect(buildDecisionBody({ ...READY, reason: "a\tb" }).kind).toBe("invalid");
    expect(buildDecisionBody({ ...READY, reason: "a".repeat(500) }).kind).toBe("ready");
  });

  it("没选决定不拼正文", () => {
    const result = buildDecisionBody({ ...READY, decision: null });
    expect(result).toEqual({ kind: "invalid", errors: { decision: DECISION_REQUIRED, reason: null } });
  });

  it("postDecision：POST 正文与提交键", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: {}, request_id: "r" }), { status: 201 }));
    };
    const result = buildDecisionBody(READY);
    if (result.kind !== "ready") throw new Error("正文没拼出来");
    await postDecision(result.body, "key-1", { fetch: send as unknown as typeof fetch });
    expect(calls[0]?.url).toBe(INCIDENT_DECISIONS_PATH);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe(JSON.stringify(result.body));
    expect((calls[0]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("key-1");
  });
});

describe("决定的表单状态", () => {
  const FORM: DecisionForm = { decision: "continue_selling", channelId: BOTH_PLATFORMS, reason: "边卖边查" };

  function filled(ids: IdSource, form: DecisionForm = FORM): DecisionState {
    return editDecision(openDecision(ids), form, ids);
  }

  function sent(state: DecisionState): DecisionState {
    const start = startDecisionSubmit(state);
    if (start.kind !== "send") throw new Error(`没有发出：${start.kind}`);
    return start.state;
  }

  it("不预先选好决定", () => {
    expect(EMPTY_DECISION_FORM.decision).toBeNull();
    expect(openDecision(counterIds()).form).toEqual(EMPTY_DECISION_FORM);
  });

  it("没选决定或没填原因：全部标出、不发请求", () => {
    const start = startDecisionSubmit(openDecision(counterIds()));
    expect(start.kind).toBe("invalid");
    if (start.kind !== "invalid") return;
    expect(start.state.submission.keySent).toBe(false);
    expect(shownDecisionErrors(start.state).decision).toEqual(DECISION_REQUIRED);
    expect(shownDecisionErrors(start.state).reason).not.toBeNull();
  });

  it("记下了：清空表单，写记下的决定与平台", () => {
    const ids = counterIds();
    const state = decisionAnswered(sent(filled(ids)), success({ id: 1 }, false, 201), ids);
    expect(state.form).toEqual(EMPTY_DECISION_FORM);
    expect(state.outcome).toEqual({
      kind: "recorded",
      body: { decision: "continue_selling", reason: "边卖边查" },
      replayed: false,
    });
  });

  it("带重放标记的另写出来", () => {
    const ids = counterIds();
    const state = decisionAnswered(sent(filled(ids)), success({}, true, 201), ids);
    expect(state.outcome).toMatchObject({ kind: "recorded", replayed: true });
  });

  it("结果未知：锁着，同一提交重试用同一个键与正文；放弃后填的内容还在，写可能已经记下", () => {
    const ids = counterIds();
    const first = sent(filled(ids));
    const unknown = decisionAnswered(first, UNKNOWN, ids);
    expect(unknown.submission.phase).toBe("unknown");
    expect(editDecision(unknown, { ...FORM, reason: "改了" }, ids)).toBe(unknown);
    const retry = startDecisionSubmit(unknown);
    expect(retry.kind === "send" ? retry.state.submission.key : null).toBe(first.submission.key);
    expect(retry.kind === "send" ? retry.body : null).toEqual(first.sentBody);

    const abandoned = abandonDecision(unknown, ids);
    expect(abandoned.form).toEqual(FORM);
    expect(abandoned.outcome).toEqual({ kind: "abandoned" });
    expect(abandoned.submission.key).not.toBe(first.submission.key);
  });

  it("确定未生效：填的内容还在，再点用同一个键", () => {
    const ids = counterIds();
    const first = sent(filled(ids));
    const notApplied = decisionAnswered(first, NOT_APPLIED, ids);
    expect(notApplied.form).toEqual(FORM);
    expect(notApplied.outcome.kind).toBe("rejected");
    const again = startDecisionSubmit(notApplied);
    expect(again.kind === "send" ? again.state.submission.key : null).toBe(first.submission.key);
  });

  it("记下的标题：决定与平台，两个平台都算写两个平台", () => {
    const channels = [{ channelId: "ch_02", platform: "tiktok_shop", active: true }];
    expect(recordedTitle("stop_selling", decisionChannelName(channels, "ch_02"))).toEqual({
      zh: "决定已记下：先停售，TikTok Shop",
      en: "Decision recorded: stop selling, TikTok Shop",
    });
    expect(recordedTitle("continue_selling", decisionChannelName(channels, undefined))).toEqual({
      zh: "决定已记下：继续卖，两个平台",
      en: "Decision recorded: keep selling, both platforms",
    });
    expect(decisionChannelName(channels, "ch_09")).toEqual({ zh: "ch_09", en: "ch_09" });
  });
});
