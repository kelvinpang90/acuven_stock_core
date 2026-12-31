import { describe, expect, it } from "vitest";

import { PAGE_LIMIT, firstPage } from "../lib/paging";
import type { Answer } from "../lib/request";
import type { IdSource } from "../lib/submission";
import {
  ALREADY_DONE,
  ATTENTION_FLAGS,
  COUNT_LINK,
  HELD_CONFLICT_REASONS,
  HELD_OPERATIONS,
  INITIAL_ORDER,
  INITIAL_ORDERS,
  NO_HELD_OUTCOME,
  RECEIVING_LINK,
  canStartHeld,
  heldAfterReread,
  heldAnswered,
  heldConflictText,
  heldControls,
  heldDoneNotice,
  heldNextStep,
  heldOperationPath,
  heldReason,
  heldStep,
  notDoneText,
  openHeld,
  orderReplaced,
  postHeldOperation,
  primaryOperation,
  resendHeld,
  settleHeldOutcome,
  startHeld,
  type HeldSubmission,
  LEDGER_NOT_ACCEPTED,
  LEDGER_REJECTED,
  NOT_DEDUCTED,
  NOT_ENOUGH_STOCK,
  NO_FILTER,
  RESUMED,
  RESUME_ACTION,
  RETRY_ACTION,
  STAGES,
  STOCK_DEDUCTED,
  actionLabel,
  attentionOption,
  codesArrived,
  currentTab,
  emptyListText,
  eventContent,
  eventKind,
  eventRows,
  fetchOrder,
  flagCodes,
  flagFilterName,
  flagName,
  flagView,
  lineSkuCell,
  lineSkuIds,
  modelText,
  orderArrived,
  orderNotice,
  ordersArrived,
  platformOrderHref,
  platformOrderPath,
  platformOrdersHref,
  platformOrdersPath,
  readOrderDetail,
  readOrderEvent,
  readOrderLine,
  readOrderPage,
  readOrderSummary,
  readQuery,
  resultCodeView,
  resultLabel,
  sourceLabel,
  stageLabel,
  stageOption,
  startOrdersLoad,
  tabFilter,
  type OrderDetail,
  type OrderEvent,
  type OrderFilter,
  type OrderLine,
  type OrderSummary,
  type OrdersResult,
} from "./platformOrders";
import { POOLS_PATH } from "./stock";
import type { PlatformChannel, SkusResult } from "./listings";
import { readSku } from "./catalog";

const SHOPEE = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E1";
const ROW_ID = "por_01JFZ8M3Q7K2V9T4X6B0C5D1E7";
const ORDER_ID = "2612300P1C6W";
const SKU_A = "sku_01JFA2K7Q9M4X8C3V6B1N5D0ET";
const TIME = "2026-12-30T01:40:02.000000Z";

function summaryData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    platform_order_row_id: ROW_ID,
    channel_id: SHOPEE,
    platform_order_id: ORDER_ID,
    order_ref: `shp:123456:${ORDER_ID}`,
    stage: "held",
    attention: "core_rejected",
    attention_code: "INSUFFICIENT_STOCK",
    ready_at: TIME,
    created_at: TIME,
    updated_at: TIME,
    ...overrides,
  };
}

function lineData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenant_id: "ten_01JFZ8M3Q7K2V9T4X6B0C5D1E0",
    platform_order_row_id: ROW_ID,
    platform_line_id: "1",
    platform_item_id: "20933071",
    platform_model_id: "-",
    sku_id: SKU_A,
    quantity: 4,
    cancelled_qty: 0,
    quota_taken: 4,
    quota_returned: 0,
    line_ref: null,
    known_discrepancy: false,
    ...overrides,
  };
}

function eventData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event_row_id: "pev_01JFZ8M3Q7K2V9T4X6B0C5D1E1",
    action: "created",
    source: "manual",
    event_key: "k1",
    payload: { lines: [{ platform_line_id: "1", platform_item_id: "20933071", platform_model_id: "-", quantity: 4 }] },
    received_at: TIME,
    applied_at: TIME,
    result: "applied",
    result_code: null,
    corrects_event_row_id: null,
    ...overrides,
  };
}

function detailData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...summaryData(), lines: [lineData()], events: [eventData()], ...overrides };
}

function summary(overrides: Record<string, unknown> = {}): OrderSummary {
  const value = readOrderSummary(summaryData(overrides));
  if (value === null) throw new Error("样例订单没解析出来");
  return value;
}

function line(overrides: Record<string, unknown> = {}): OrderLine {
  const value = readOrderLine(lineData(overrides));
  if (value === null) throw new Error("样例行没解析出来");
  return value;
}

function event(overrides: Record<string, unknown> = {}): OrderEvent {
  const value = readOrderEvent(eventData(overrides));
  if (value === null) throw new Error("样例事件没解析出来");
  return value;
}

type Reply = { readonly status: number; readonly body: unknown };

function fakeFetch(replies: Reply[], urls: string[]): typeof fetch {
  const send = (url: string): Promise<Response> => {
    urls.push(url);
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`没有为第 ${String(urls.length)} 个请求准备回答`);
    return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status }));
  };
  return send as unknown as typeof fetch;
}

function ok(data: unknown): Reply {
  return { status: 200, body: { data, request_id: "req_ok" } };
}

function poolsData() {
  return {
    items: [
      {
        pool_id: "pol_01JFZ8M3Q7K2V9T4X6B0C5D1EA",
        status: "live",
        went_live_at: TIME,
        channels: [
          {
            channel_id: SHOPEE,
            kind: "platform",
            platform: "shopee",
            platform_shop_id: "123456",
            status: "active",
            connection_mode: "manual",
            connection_status: null,
          },
        ],
      },
    ],
  };
}

// --- 回答的解析 ---

describe("列表与详情的解析", () => {
  it("列表一页：各项与下一页游标", () => {
    const page = readOrderPage({ items: [summaryData(), summaryData({ attention: null, attention_code: null })], next_cursor: ROW_ID });
    expect(page?.nextCursor).toBe(ROW_ID);
    expect(page?.orders).toHaveLength(2);
    expect(page?.orders[0]).toEqual({
      platformOrderRowId: ROW_ID,
      channelId: SHOPEE,
      platformOrderId: ORDER_ID,
      orderRef: `shp:123456:${ORDER_ID}`,
      stage: "held",
      attention: "core_rejected",
      attentionCode: "INSUFFICIENT_STOCK",
      readyAt: TIME,
      createdAt: TIME,
      updatedAt: TIME,
    });
    expect(page?.orders[1]?.attention).toBeNull();
    expect(readOrderPage({ items: [], next_cursor: null })).toEqual({ orders: [], nextCursor: null });
  });

  it("列表形状不对算读失败", () => {
    expect(readOrderPage(null)).toBeNull();
    expect(readOrderPage({ items: {}, next_cursor: null })).toBeNull();
    expect(readOrderPage({ items: [], next_cursor: 3 })).toBeNull();
    expect(readOrderPage({ items: [summaryData({ platform_order_id: "" })], next_cursor: null })).toBeNull();
    expect(readOrderPage({ items: [summaryData({ stage: null })], next_cursor: null })).toBeNull();
    expect(readOrderPage({ items: [summaryData({ attention: 1 })], next_cursor: null })).toBeNull();
    expect(readOrderPage({ items: [summaryData({ updated_at: undefined })], next_cursor: null })).toBeNull();
  });

  it("详情：订单、各行与事件", () => {
    const detail = readOrderDetail(detailData());
    expect(detail?.platformOrderId).toBe(ORDER_ID);
    expect(detail?.lines).toEqual([
      {
        platformLineId: "1",
        platformItemId: "20933071",
        platformModelId: "-",
        skuId: SKU_A,
        quantity: 4,
        cancelledQty: 0,
        quotaTaken: 4,
        quotaReturned: 0,
        knownDiscrepancy: false,
      },
    ]);
    expect(detail?.events).toEqual([
      {
        eventRowId: "pev_01JFZ8M3Q7K2V9T4X6B0C5D1E1",
        action: "created",
        source: "manual",
        payload: eventData().payload,
        receivedAt: TIME,
        appliedAt: TIME,
        result: "applied",
        resultCode: null,
        correctsEventRowId: null,
      },
    ]);
  });

  it("没挂上 SKU 的行、还没处理的事件照收", () => {
    expect(line({ sku_id: null }).skuId).toBeNull();
    const pending = event({ result: null, applied_at: null });
    expect(pending.result).toBeNull();
    expect(pending.appliedAt).toBeNull();
  });

  it("详情形状不对（含任何一行或一个事件）算读失败", () => {
    expect(readOrderDetail(summaryData())).toBeNull();
    expect(readOrderDetail(detailData({ lines: null }))).toBeNull();
    expect(readOrderDetail(detailData({ events: {} }))).toBeNull();
    expect(readOrderDetail(detailData({ lines: [lineData({ quantity: "4" })] }))).toBeNull();
    expect(readOrderDetail(detailData({ lines: [lineData({ known_discrepancy: null })] }))).toBeNull();
    expect(readOrderDetail(detailData({ lines: [lineData({ sku_id: 7 })] }))).toBeNull();
    expect(readOrderDetail(detailData({ events: [eventData({ source: null })] }))).toBeNull();
    expect(readOrderDetail(detailData({ events: [eventData({ result_code: 1 })] }))).toBeNull();
    const noPayload = eventData();
    delete noPayload.payload;
    expect(readOrderDetail(detailData({ events: [noPayload] }))).toBeNull();
    expect(readOrderDetail(detailData({ order_ref: null }))).toBeNull();
  });

  it("改正事件带着它改正的那一条", () => {
    const fix = event({ event_row_id: "pev_2", action: "shipped", corrects_event_row_id: "pev_1" });
    expect(fix.correctsEventRowId).toBe("pev_1");
    expect(event().correctsEventRowId).toBeNull();
  });

  it("事件缺 corrects_event_row_id 算读失败", () => {
    const missing = eventData();
    delete missing.corrects_event_row_id;
    expect(readOrderEvent(missing)).toBeNull();
    expect(readOrderDetail(detailData({ events: [missing] }))).toBeNull();
  });

  it("corrects_event_row_id 类型不对算读失败", () => {
    for (const bad of [1, "", true, {}, ["pev_1"]]) {
      expect(readOrderEvent(eventData({ corrects_event_row_id: bad }))).toBeNull();
      expect(readOrderDetail(detailData({ events: [eventData({ corrects_event_row_id: bad })] }))).toBeNull();
    }
  });
});

// --- 筛选、查询串与标签 ---

describe("筛选与查询串", () => {
  it("只认入口 ID、阶段与标记值", () => {
    expect(readQuery(`?channel_id=${SHOPEE}&stage=held&attention=any`)).toEqual({
      channelId: SHOPEE,
      stage: "held",
      attention: "any",
    });
    expect(readQuery("?attention=cancel_exceeds_remaining").attention).toBe("cancel_exceeds_remaining");
    expect(readQuery("")).toEqual(NO_FILTER);
  });

  it("格式不对的当作没有；attention 不是 any 也不是 11 种标记之一的当作没有", () => {
    expect(readQuery("?channel_id=shopee&stage=paid&attention=none")).toEqual(NO_FILTER);
    expect(readQuery("?attention=ANY").attention).toBeNull();
    expect(readQuery("?attention=no_such_flag").attention).toBeNull();
    expect(readQuery("?stage=HELD").stage).toBeNull();
    expect(readQuery(`?channel_id=${SHOPEE.toLowerCase()}`).channelId).toBeNull();
  });

  it("别的参数不理；拼回去只放三项", () => {
    const filter = readQuery(`?platform_order_id=${ORDER_ID}&after=x&stage=committed`);
    expect(filter).toEqual({ channelId: null, stage: "committed", attention: null });
    expect(platformOrdersHref(filter)).toBe("/admin/platform-orders?stage=committed");
  });

  it("站内地址与查询串互转", () => {
    const filter: OrderFilter = { channelId: SHOPEE, stage: "held", attention: "defect" };
    const href = platformOrdersHref(filter);
    expect(href).toBe(`/admin/platform-orders?channel_id=${SHOPEE}&stage=held&attention=defect`);
    expect(readQuery(href.slice(href.indexOf("?")))).toEqual(filter);
    expect(platformOrdersHref(NO_FILTER)).toBe("/admin/platform-orders");
  });

  it("接口路径带筛选、limit 与 after", () => {
    expect(platformOrdersPath({ channelId: SHOPEE, stage: null, attention: "any" }, null)).toBe(
      `/api/v1/admin/platform-orders?channel_id=${SHOPEE}&attention=any&limit=${String(PAGE_LIMIT)}`,
    );
    expect(platformOrdersPath(NO_FILTER, ROW_ID)).toBe(
      `/api/v1/admin/platform-orders?limit=${String(PAGE_LIMIT)}&after=${ROW_ID}`,
    );
  });

  it("下拉的值：认不得的当作全部", () => {
    expect(stageOption("unpaid")).toBe("unpaid");
    expect(stageOption("")).toBeNull();
    expect(stageOption("x")).toBeNull();
    expect(attentionOption("")).toBeNull();
    expect(attentionOption("any")).toBe("any");
    expect(attentionOption("unmapped")).toBe("unmapped");
    expect(attentionOption("none")).toBeNull();
  });
});

describe("哪个标签为当前", () => {
  it("只选了阶段 held 是待处理，只选了标记 any 是有标记；平台不算", () => {
    expect(currentTab(NO_FILTER)).toBe("all");
    expect(currentTab({ channelId: null, stage: "held", attention: null })).toBe("held");
    expect(currentTab({ channelId: SHOPEE, stage: "held", attention: null })).toBe("held");
    expect(currentTab({ channelId: null, stage: null, attention: "any" })).toBe("flagged");
    expect(currentTab({ channelId: SHOPEE, stage: null, attention: "any" })).toBe("flagged");
  });

  it("其余组合算全部", () => {
    expect(currentTab({ channelId: null, stage: "held", attention: "any" })).toBe("all");
    expect(currentTab({ channelId: null, stage: "committed", attention: null })).toBe("all");
    expect(currentTab({ channelId: null, stage: null, attention: "unmapped" })).toBe("all");
    expect(currentTab({ channelId: SHOPEE, stage: null, attention: null })).toBe("all");
  });

  it("点标签时保留平台、换掉另两个筛选", () => {
    const filter: OrderFilter = { channelId: SHOPEE, stage: "committed", attention: "defect" };
    expect(tabFilter(filter, "all")).toEqual({ channelId: SHOPEE, stage: null, attention: null });
    expect(tabFilter(filter, "held")).toEqual({ channelId: SHOPEE, stage: "held", attention: null });
    expect(tabFilter(filter, "flagged")).toEqual({ channelId: SHOPEE, stage: null, attention: "any" });
    expect(currentTab(tabFilter(filter, "held"))).toBe("held");
    expect(currentTab(tabFilter(filter, "flagged"))).toBe("flagged");
  });

  it("空列表的说法", () => {
    expect(emptyListText({ channelId: null, stage: "held", attention: null }).zh).toBe("没有待处理的平台订单。");
    expect(emptyListText({ channelId: null, stage: null, attention: "any" }).en).toBe("No flagged platform orders.");
    expect(emptyListText({ channelId: SHOPEE, stage: null, attention: null }).zh).toBe("没有符合条件的平台订单。");
    expect(emptyListText(NO_FILTER)).toEqual({
      zh: "还没有平台订单。人工模式的平台，从人工登记开始。",
      en: "No platform orders yet. For platforms in manual mode, start with manual entry.",
    });
  });
});

describe("平台订单号不进路径与查询串", () => {
  it("详情的地址与接口路径只用 platform_order_row_id", () => {
    const order = summary();
    const paths = [
      platformOrderHref(order.platformOrderRowId),
      platformOrderPath(order.platformOrderRowId),
      platformOrdersHref(readQuery(`?platform_order_id=${ORDER_ID}`)),
      platformOrdersPath(readQuery(`?platform_order_id=${ORDER_ID}&channel_id=${SHOPEE}`), order.platformOrderRowId),
    ];
    expect(paths[0]).toBe(`/admin/platform-orders/${ROW_ID}`);
    expect(paths[1]).toBe(`/api/v1/admin/platform-orders/${ROW_ID}`);
    for (const path of paths) expect(path).not.toContain(ORDER_ID);
  });

  it("读详情的请求里没有平台订单号", async () => {
    const urls: string[] = [];
    const fetch = fakeFetch([ok(poolsData()), ok(detailData())], urls);
    const result = await fetchOrder(ROW_ID, { fetch });
    expect(result.kind).toBe("ok");
    expect(urls).toEqual([POOLS_PATH, platformOrderPath(ROW_ID)]);
    for (const url of urls) expect(url).not.toContain(ORDER_ID);
  });
});

// --- 读详情 ---

describe("fetchOrder", () => {
  it("行 ID 形状不对的不发请求，当作没有这张订单", async () => {
    const urls: string[] = [];
    expect(await fetchOrder("2612300P1C6W", { fetch: fakeFetch([], urls) })).toEqual({ kind: "notFound" });
    expect(urls).toEqual([]);
  });

  it("404 是没有这张订单", async () => {
    const urls: string[] = [];
    const notFound: Reply = {
      status: 404,
      body: { error: { code: "PLATFORM_ORDER_NOT_FOUND", message: "m", retryable: false, details: null }, request_id: "r" },
    };
    expect(await fetchOrder(ROW_ID, { fetch: fakeFetch([ok(poolsData()), notFound], urls) })).toEqual({ kind: "notFound" });
  });

  it("200 而形状不对算读失败", async () => {
    const urls: string[] = [];
    const result = await fetchOrder(ROW_ID, { fetch: fakeFetch([ok(poolsData()), ok({ lines: [] })], urls) });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") {
      expect(result.text.zh).toBe("服务暂时不可用，没有读到这张平台订单");
      expect(result.text.en).toBe("Service unavailable. This platform order was not loaded.");
    }
  });
});

// --- 页面状态 ---

describe("迟到的回答丢掉", () => {
  const okResult: OrdersResult = { kind: "ok", orders: [summary()], nextCursor: ROW_ID, channels: [] };

  it("列表：只收最近一次的回答，读到时算出下一页", () => {
    const loading = startOrdersLoad(firstPage(), 2);
    expect(ordersArrived(loading, 1, okResult)).toBe(loading);
    const arrived = ordersArrived(loading, 2, okResult);
    expect(arrived.view).toBe(okResult);
    expect(arrived.pager.next).toBe(ROW_ID);
    expect(ordersArrived(INITIAL_ORDERS, 1, okResult).view.kind).toBe("ok");
  });

  it("详情与编码：订单或编码又重读过的丢掉", () => {
    const state = { ...INITIAL_ORDER, seq: 2, codesSeq: 3 };
    expect(orderArrived(state, 1, { kind: "notFound" })).toBe(state);
    expect(orderArrived(state, 2, { kind: "notFound" }).view).toEqual({ kind: "notFound" });
    const codes: SkusResult = { kind: "ok", skus: new Map() };
    expect(codesArrived(state, 2, 2, codes)).toBe(state);
    expect(codesArrived(state, 1, 3, codes)).toBe(state);
    expect(codesArrived(state, 2, 3, codes).codes).toBe(codes);
  });
});

// --- 名称 ---

const FLAG_TEXTS: readonly [string, string, string][] = [
  ["unmapped", "没挂上 SKU", "Not linked to a SKU"],
  ["unknown_line", "行对不上", "Unknown line"],
  ["cancel_exceeds_remaining", "取消超过剩余件数", "Cancelled more than remaining"],
  ["stage_conflict", "和阶段对不上", "Does not fit the stage"],
  ["refund_id_missing", "没有退款 ID", "No refund ID"],
  ["cancel_lines_missing", "没写取消哪几行", "No cancelled lines given"],
  ["missing_platform_id", "没有单据 ID", "No document ID"],
  ["line_not_committed", "这一行没扣过库存", "Line took no stock"],
  ["invalid_request", "内容不合格", "Invalid content"],
  ["defect", "系统缺陷", "System defect"],
];

describe("11 种标记的名称", () => {
  it("一共 11 种", () => {
    expect(ATTENTION_FLAGS).toHaveLength(11);
    expect(ATTENTION_FLAGS[0]).toBe("core_rejected");
  });

  it("core_rejected 以外的 10 种逐个核对，各阶段相同，筛选里也一样", () => {
    for (const [flag, zh, en] of FLAG_TEXTS) {
      for (const stage of STAGES) expect(flagName(flag, null, stage)).toEqual({ zh, en });
      if (flag !== "core_rejected") {
        const known = ATTENTION_FLAGS.find((value) => value === flag);
        if (known === undefined) throw new Error(`不在 11 种里：${flag}`);
        expect(flagFilterName(known)).toEqual({ zh, en });
      }
    }
  });

  it("core_rejected 待处理时：INSUFFICIENT_STOCK 写库存不够，其余写没扣成库存", () => {
    expect(flagName("core_rejected", "INSUFFICIENT_STOCK", "held")).toEqual({ zh: "库存不够", en: "Not enough stock" });
    expect(flagName("core_rejected", "SKU_INACTIVE", "held")).toEqual({ zh: "没扣成库存", en: "Stock not deducted" });
    expect(flagName("core_rejected", null, "held")).toBe(NOT_DEDUCTED);
  });

  it("core_rejected 已确认时写库存账没有接受", () => {
    expect(flagName("core_rejected", "INSUFFICIENT_STOCK", "committed")).toEqual({
      zh: "库存账没有接受",
      en: "Not accepted by the stock ledger",
    });
    expect(flagName("core_rejected", "SKU_INACTIVE", "committed")).toBe(LEDGER_NOT_ACCEPTED);
  });

  it("core_rejected 已取消（待处理之后关闭、取消的）同待处理", () => {
    expect(flagName("core_rejected", "INSUFFICIENT_STOCK", "cancelled")).toBe(NOT_ENOUGH_STOCK);
    expect(flagName("core_rejected", "SKU_MERGED", "cancelled")).toBe(NOT_DEDUCTED);
  });

  it("筛选里 core_rejected 写库存账拒绝", () => {
    expect(flagFilterName("core_rejected")).toEqual({ zh: "库存账拒绝", en: "Rejected by the stock ledger" });
    expect(flagFilterName("core_rejected")).toBe(LEDGER_REJECTED);
  });

  it("附原码；认不得的原样显示", () => {
    expect(flagCodes("core_rejected", "INSUFFICIENT_STOCK")).toEqual(["core_rejected", "INSUFFICIENT_STOCK"]);
    expect(flagCodes("unmapped", null)).toEqual(["unmapped"]);
    expect(flagName("new_flag", null, "held")).toEqual({ zh: "new_flag", en: "new_flag" });
    expect(flagView("new_flag", null, "held")).toEqual({ name: null, codes: ["new_flag"] });
    expect(flagView("unmapped", null, "held")).toEqual({
      name: { zh: "没挂上 SKU", en: "Not linked to a SKU" },
      codes: ["unmapped"],
    });
  });
});

describe("阶段、动作、来源与结果的名称", () => {
  it("四个阶段与颜色，认不得的原样显示", () => {
    expect(stageLabel("unpaid")).toEqual({ text: { zh: "未付款", en: "Unpaid" }, tone: "info" });
    expect(stageLabel("held")).toEqual({ text: { zh: "待处理", en: "Held" }, tone: "warning" });
    expect(stageLabel("committed")).toEqual({ text: { zh: "已确认", en: "Confirmed" }, tone: "success" });
    expect(stageLabel("cancelled")).toEqual({ text: { zh: "已取消", en: "Cancelled" }, tone: "neutral" });
    expect(stageLabel("archived")).toEqual({ text: { zh: "archived", en: "archived" }, tone: "neutral" });
  });

  it("六种动作，认不得的原样显示", () => {
    expect(actionLabel("created")).toEqual({ zh: "新订单", en: "New order" });
    expect(actionLabel("ready_to_ship")).toEqual({ zh: "待发货", en: "Ready to ship" });
    expect(actionLabel("cancelled")).toEqual({ zh: "取消", en: "Cancellation" });
    expect(actionLabel("shipped")).toEqual({ zh: "交运", en: "Dispatch" });
    expect(actionLabel("return_requested")).toEqual({ zh: "退货申请", en: "Return requested" });
    expect(actionLabel("return_received")).toEqual({ zh: "退货验收", en: "Return received" });
    expect(actionLabel("refunded")).toEqual({ zh: "refunded", en: "refunded" });
    expect(actionLabel("constructor")).toEqual({ zh: "constructor", en: "constructor" });
  });

  it("三种来源，认不得的原样显示", () => {
    expect(sourceLabel("webhook")).toEqual({ zh: "平台通知", en: "Platform notice" });
    expect(sourceLabel("pull")).toEqual({ zh: "补拉", en: "Sync" });
    expect(sourceLabel("manual")).toEqual({ zh: "人工登记", en: "Manual entry" });
    expect(sourceLabel("import")).toEqual({ zh: "import", en: "import" });
  });

  it("各种结果，还没处理的写等待处理，认不得的原样显示", () => {
    expect(resultLabel("applied")).toEqual({ text: { zh: "已处理", en: "Applied" }, tone: "success" });
    expect(resultLabel("ignored")).toEqual({ text: { zh: "不用处理", en: "No action needed" }, tone: "info" });
    expect(resultLabel("held")).toEqual({ text: { zh: "待处理", en: "Held" }, tone: "warning" });
    expect(resultLabel("attention")).toEqual({ text: { zh: "没生效", en: "Not applied" }, tone: "error" });
    expect(resultLabel(null)).toEqual({ text: { zh: "等待处理", en: "Waiting to be processed" }, tone: "neutral" });
    expect(resultLabel("blocked")).toEqual({ text: { zh: "blocked", en: "blocked" }, tone: "neutral" });
  });

  it("结果码：标记写名称，INSUFFICIENT_STOCK 写库存不够，别的写原码，不反推 core_rejected", () => {
    expect(resultCodeView("cancel_exceeds_remaining", "committed")).toEqual({
      name: { zh: "取消超过剩余件数", en: "Cancelled more than remaining" },
      code: "cancel_exceeds_remaining",
    });
    expect(resultCodeView("INSUFFICIENT_STOCK", "held")).toEqual({ name: NOT_ENOUGH_STOCK, code: "INSUFFICIENT_STOCK" });
    expect(resultCodeView("INSUFFICIENT_STOCK", "committed")).toEqual({ name: NOT_ENOUGH_STOCK, code: "INSUFFICIENT_STOCK" });
    expect(resultCodeView("SKU_INACTIVE", "held")).toEqual({ name: null, code: "SKU_INACTIVE" });
    expect(resultCodeView("core_rejected", "committed")).toEqual({ name: LEDGER_NOT_ACCEPTED, code: "core_rejected" });
  });
});

// --- 经过的内容 ---

describe("经过里每种动作的内容", () => {
  it("新订单写几行共几件", () => {
    const payload = {
      lines: [
        { platform_line_id: "1", platform_item_id: "a", platform_model_id: "-", quantity: 2 },
        { platform_line_id: "2", platform_item_id: "b", platform_model_id: "7", quantity: 1 },
      ],
    };
    expect(eventContent(event({ payload }))).toEqual({ kind: "text", text: { zh: "2 行，共 3 件", en: "2 lines, 3 units" } });
    expect(eventContent(event())).toEqual({ kind: "text", text: { zh: "1 行，共 4 件", en: "1 line, 4 units" } });
  });

  it("待发货：已处理写已扣库存，不用处理写之前已经做过，待处理只写动作", () => {
    const ready = { action: "ready_to_ship", payload: {} };
    expect(eventContent(event({ ...ready, result: "applied" }))).toEqual({ kind: "text", text: STOCK_DEDUCTED });
    expect(eventContent(event({ ...ready, result: "ignored" }))).toEqual({ kind: "text", text: ALREADY_DONE });
    expect(eventContent(event({ ...ready, result: "held", result_code: "INSUFFICIENT_STOCK" }))).toEqual({ kind: "none" });
    expect(eventContent(event({ ...ready, result: null }))).toEqual({ kind: "none" });
  });

  it("交运写包裹 ID 与件数；没有 ID 写平台没有给 ID", () => {
    const lines = [
      { platform_line_id: "1", quantity: 2 },
      { platform_line_id: "2", quantity: 1 },
    ];
    expect(eventContent(event({ action: "shipped", payload: { package_id: "PKG88120937", lines } }))).toEqual({
      kind: "document",
      label: { zh: "包裹 ", en: "Package " },
      id: "PKG88120937",
      rest: { zh: "，3 件", en: ", 3 units" },
    });
    expect(eventContent(event({ action: "shipped", payload: { lines: [{ platform_line_id: "1", quantity: 1 }] } }))).toEqual({
      kind: "text",
      text: { zh: "平台没有给 ID，1 件", en: "No ID from the platform, 1 unit" },
    });
  });

  it("退货验收写退货 ID、能卖几件与不能卖几件；没有 ID 写平台没有给 ID", () => {
    const lines = [{ platform_line_id: "1", sellable_quantity: 2, unsellable_quantity: 1 }];
    expect(eventContent(event({ action: "return_received", payload: { return_id: "RT1", lines } }))).toEqual({
      kind: "document",
      label: { zh: "退货 ", en: "Return " },
      id: "RT1",
      rest: { zh: "，能卖 2 件，不能卖 1 件", en: ", 2 units sellable, 1 unit unsellable" },
    });
    expect(eventContent(event({ action: "return_received", payload: { lines } }))).toEqual({
      kind: "text",
      text: { zh: "平台没有给 ID，能卖 2 件，不能卖 1 件", en: "No ID from the platform, 2 units sellable, 1 unit unsellable" },
    });
  });

  it("取消：不带行的写整张单", () => {
    expect(eventContent(event({ action: "cancelled", payload: {} }))).toEqual({
      kind: "text",
      text: { zh: "整张单", en: "Whole order" },
    });
    expect(eventContent(event({ action: "cancelled", payload: { platform_time: "2026-12-30T00:00:00Z" } }))).toEqual({
      kind: "text",
      text: { zh: "整张单", en: "Whole order" },
    });
  });

  it("取消：有退款 ID 就写，各行有 quantity 的写这次取消几件", () => {
    const payload = {
      refund_id: "RF20930754",
      lines: [{ platform_line_id: "1", cancelled_total: 1, quantity: 1 }],
    };
    expect(eventContent(event({ action: "cancelled", payload }))).toEqual({
      kind: "document",
      label: { zh: "退款 ", en: "Refund " },
      id: "RF20930754",
      rest: { zh: "，这次取消 1 件", en: ", 1 unit cancelled this time" },
    });
    // 人工“平台没有给 ID”：没有退款 ID，不写平台没有给 ID。
    const manual = { lines: [{ platform_line_id: "1", cancelled_total: 2, quantity: 2 }] };
    expect(eventContent(event({ action: "cancelled", payload: manual }))).toEqual({
      kind: "text",
      text: { zh: "这次取消 2 件", en: "2 units cancelled this time" },
    });
  });

  it("取消：只有 cancelled_total 的写累计已取消几件", () => {
    const payload = {
      lines: [
        { platform_line_id: "1", cancelled_total: 2 },
        { platform_line_id: "2", cancelled_total: 1 },
      ],
    };
    expect(eventContent(event({ action: "cancelled", payload }))).toEqual({
      kind: "text",
      text: { zh: "累计已取消 3 件", en: "3 units cancelled in total" },
    });
  });

  it("退货申请只写动作", () => {
    expect(eventContent(event({ action: "return_requested", source: "webhook", payload: {}, result: "ignored" }))).toEqual({
      kind: "none",
    });
  });

  it("payload 认不得时只写动作", () => {
    expect(eventContent(event({ payload: null }))).toEqual({ kind: "none" });
    expect(eventContent(event({ payload: { lines: [] } }))).toEqual({ kind: "none" });
    expect(eventContent(event({ payload: { lines: [{ quantity: "2" }] } }))).toEqual({ kind: "none" });
    expect(eventContent(event({ action: "shipped", payload: { package_id: 5, lines: [{ quantity: 1 }] } }))).toEqual({
      kind: "none",
    });
    expect(eventContent(event({ action: "cancelled", payload: { lines: "all" } }))).toEqual({ kind: "none" });
    expect(eventContent(event({ action: "cancelled", payload: { lines: [{ platform_line_id: "1" }] } }))).toEqual({
      kind: "none",
    });
    expect(eventContent(event({ action: "return_received", payload: { lines: [{ sellable_quantity: 1 }] } }))).toEqual({
      kind: "none",
    });
    expect(eventContent(event({ action: "teleported", payload: {} }))).toEqual({ kind: "none" });
  });
});

describe("后台的重试与继续处理", () => {
  const created = eventData({ event_row_id: "pev_1", source: "webhook" });
  const heldReady = eventData({
    event_row_id: "pev_2",
    action: "ready_to_ship",
    payload: {},
    result: "held",
    result_code: "INSUFFICIENT_STOCK",
  });

  function events(...items: Record<string, unknown>[]): OrderEvent[] {
    return items.map((item) => {
      const value = readOrderEvent(item);
      if (value === null) throw new Error("样例事件没解析出来");
      return value;
    });
  }

  it("manual 的待发货前面已有结果为 held 的待发货、自己又不是 ignored：重试", () => {
    const retry = eventData({ event_row_id: "pev_3", action: "ready_to_ship", payload: {}, result: "applied" });
    const list = events(created, heldReady, retry);
    expect(eventKind(list, 2)).toBe("retry");
    const rows = eventRows(list, "committed");
    expect(rows[2]?.action).toBe(RETRY_ACTION);
    expect(rows[2]?.action).toEqual({ zh: "重试", en: "Retry" });
    expect(rows[2]?.content).toEqual({ kind: "text", text: STOCK_DEDUCTED });
    // 前面那条自己不是重试；结果码写在结果旁。
    expect(eventKind(list, 1)).toBeNull();
    expect(rows[1]?.action).toEqual({ zh: "待发货", en: "Ready to ship" });
    expect(rows[1]?.resultCode).toEqual({ name: NOT_ENOUGH_STOCK, code: "INSUFFICIENT_STOCK" });
  });

  it("重试后还是不够，仍是重试", () => {
    const again = eventData({ event_row_id: "pev_3", action: "ready_to_ship", payload: {}, result: "held" });
    expect(eventKind(events(created, heldReady, again), 2)).toBe("retry");
  });

  it("ignored 的、不是 manual 的、前面没有 held 待发货的不是重试", () => {
    const ignored = eventData({ event_row_id: "pev_3", action: "ready_to_ship", payload: {}, result: "ignored" });
    expect(eventKind(events(created, heldReady, ignored), 2)).toBeNull();
    const auto = eventData({ event_row_id: "pev_3", action: "ready_to_ship", source: "pull", payload: {}, result: "applied" });
    expect(eventKind(events(created, heldReady, auto), 2)).toBeNull();
    const first = eventData({ event_row_id: "pev_3", action: "ready_to_ship", payload: {}, result: "applied" });
    expect(eventKind(events(created, first), 1)).toBeNull();
  });

  it("manual 的新订单前面已有新订单、自己又不是 ignored：继续处理，内容写平台商品已挂上、接着处理", () => {
    const resume = eventData({ event_row_id: "pev_3", payload: {}, result: "applied" });
    const list = events(created, resume);
    expect(eventKind(list, 1)).toBe("resume");
    const rows = eventRows(list, "unpaid");
    expect(rows[1]?.action).toBe(RESUME_ACTION);
    expect(rows[1]?.action).toEqual({ zh: "继续处理", en: "Resume" });
    expect(rows[1]?.content).toEqual({ kind: "text", text: RESUMED });
    expect(RESUMED).toEqual({ zh: "平台商品已挂上，接着处理", en: "Listing linked. Carried on" });
    expect(eventKind(list, 0)).toBeNull();
  });

  it("重复来的新订单（ignored）不是继续处理", () => {
    const duplicate = eventData({ event_row_id: "pev_3", source: "manual", result: "ignored" });
    const list = events(created, duplicate);
    expect(eventKind(list, 1)).toBeNull();
    expect(eventRows(list, "unpaid")[1]?.content).toEqual({
      kind: "text",
      text: { zh: "1 行，共 4 件", en: "1 line, 4 units" },
    });
  });

  it("关闭与登记整单取消都写取消；照接口给的顺序", () => {
    const close = eventData({ event_row_id: "pev_3", action: "cancelled", payload: {}, result: "applied" });
    const rows = eventRows(events(created, heldReady, close), "cancelled");
    expect(rows.map((row) => row.event.eventRowId)).toEqual(["pev_1", "pev_2", "pev_3"]);
    expect(rows[2]?.action).toEqual({ zh: "取消", en: "Cancellation" });
    expect(rows[0]?.source).toEqual({ zh: "平台通知", en: "Platform notice" });
  });
});

// --- 详情上面的提示与各行 ---

describe("详情上面的提示", () => {
  it("待处理：只写还没扣库存与原因", () => {
    expect(orderNotice(summary())).toEqual({
      kind: "held",
      title: { zh: "库存不够，还没扣库存", en: "Not enough stock. Nothing deducted yet" },
      codes: ["core_rejected", "INSUFFICIENT_STOCK"],
    });
    expect(orderNotice(summary({ attention: "unmapped", attention_code: null }))).toEqual({
      kind: "held",
      title: { zh: "没挂上 SKU，还没扣库存", en: "Not linked to a SKU. Nothing deducted yet" },
      codes: ["unmapped"],
    });
  });

  it("不是待处理而有标记：标记名称、核对经过、留作记录；已取消的也写", () => {
    const flagged = orderNotice(summary({ stage: "committed", attention: "cancel_exceeds_remaining", attention_code: null }));
    expect(flagged).toEqual({
      kind: "flagged",
      title: { zh: "取消超过剩余件数", en: "Cancelled more than remaining" },
      codes: ["cancel_exceeds_remaining"],
      lines: [
        { zh: "请照卖家后台核对下面的经过。", en: "Check the history below against the seller center." },
        { zh: "标记留作记录，清不掉。", en: "The flag stays on record and cannot be cleared." },
      ],
    });
    const cancelled = orderNotice(summary({ stage: "cancelled", attention: "core_rejected", attention_code: "INSUFFICIENT_STOCK" }));
    expect(cancelled?.kind).toBe("flagged");
    expect(cancelled?.title).toBe(NOT_ENOUGH_STOCK);
    const committed = orderNotice(summary({ stage: "committed", attention: "core_rejected", attention_code: "X" }));
    expect(committed?.title).toBe(LEDGER_NOT_ACCEPTED);
  });

  it("defect 改写请把订单号发给开发", () => {
    const notice = orderNotice(summary({ stage: "committed", attention: "defect", attention_code: null }));
    expect(notice?.kind === "flagged" ? notice.lines[0] : null).toEqual({
      zh: "请把订单号发给开发。",
      en: "Send the order ID to the developer.",
    });
  });

  it("没有标记、不是待处理的不写", () => {
    expect(orderNotice(summary({ stage: "committed", attention: null, attention_code: null }))).toBeNull();
  });
});

describe("买了什么", () => {
  it("SKU：没挂上的写没挂上 SKU，编码没读到先写 ID，读到写编码；都链到库存页", () => {
    expect(lineSkuCell(line({ sku_id: null }), { kind: "loading" })).toEqual({ kind: "notLinked" });
    expect(lineSkuCell(line(), { kind: "loading" })).toEqual({ kind: "id", skuId: SKU_A, href: `/admin/stock/${SKU_A}` });
    expect(lineSkuCell(line(), { kind: "failed", text: { zh: "x", en: "x" }, requestId: null }).kind).toBe("id");
    expect(lineSkuCell(line(), { kind: "ok", skus: new Map() }).kind).toBe("id");
    const sku = readSku({
      sku_id: SKU_A,
      product_id: "prd_01JFA2K7Q9M4X8C3V6B1N5D0ET",
      sku_code: "DEMO-MUG-WHT",
      barcode: null,
      name: "Demo mug, white",
      reference_price: null,
      status: "active",
      product_status: "active",
      merged_into_sku_id: null,
      version: 1,
      created_at: TIME,
      updated_at: TIME,
    });
    if (sku === null) throw new Error("样例 SKU 没解析出来");
    expect(lineSkuCell(line(), { kind: "ok", skus: new Map([[SKU_A, sku]]) })).toEqual({
      kind: "code",
      skuId: SKU_A,
      code: "DEMO-MUG-WHT",
      name: "Demo mug, white",
      href: `/admin/stock/${SKU_A}`,
    });
  });

  it("规格：减号写无规格", () => {
    expect(modelText("-")).toEqual({ zh: "无规格", en: "No variation" });
    expect(modelText("7712")).toEqual({ zh: "规格 7712", en: "Variation 7712" });
  });

  it("要读编码的 SKU：去重，没挂上的不算", () => {
    const detail: OrderDetail | null = readOrderDetail(
      detailData({ lines: [lineData(), lineData({ platform_line_id: "2" }), lineData({ platform_line_id: "3", sku_id: null })] }),
    );
    expect(lineSkuIds(detail?.lines ?? [])).toEqual([SKU_A]);
  });
});

// --- 待处理单的三个操作 ---

function detail(overrides: Record<string, unknown> = {}): OrderDetail {
  const value = readOrderDetail(detailData(overrides));
  if (value === null) throw new Error("样例详情没解析出来");
  return value;
}

/** 每次给一个新键：adm:K1、adm:K2…… */
function counter(): IdSource {
  let n = 0;
  return {
    key: () => {
      n += 1;
      return `adm:K${String(n)}`;
    },
    ref: () => "ref",
  };
}

function must(state: HeldSubmission | null): HeldSubmission {
  if (state === null) throw new Error("这个操作应当能发");
  return state;
}

function success(data: unknown, replayed = false): Answer {
  return { kind: "success", status: 200, data, requestId: "req_ok", replayed };
}

function business(status: number, code: string, details: unknown = null): Answer {
  return { kind: "business", status, error: { code, message: "rejected", retryable: false, details }, requestId: "req_b", replayed: false };
}

const NOT_APPLIED: Answer = {
  kind: "notApplied",
  status: 503,
  code: "UNAVAILABLE",
  error: { code: "UNAVAILABLE", message: "service unavailable", retryable: true, details: null },
  requestId: "req_n",
  retryAfterSeconds: null,
};
const SESSION_401: Answer = { kind: "session", status: 401, detail: "not_authenticated", requestId: null };
const UNKNOWN: Answer = { kind: "unknown", status: 500, reason: "server_error", requestId: "req_u" };
const IN_PROGRESS: Answer = {
  kind: "inProgress",
  status: 409,
  error: { code: "REQUEST_IN_PROGRESS", message: "in progress", retryable: true, details: null },
  requestId: null,
  retryAfterSeconds: 2,
};

function heldData(platformOrder: unknown, result: string | null = "applied"): Record<string, unknown> {
  return { event_row_id: "pev_01JFZ8M3Q7K2V9T4X6B0C5D1E9", result, result_code: null, platform_order: platformOrder };
}

describe("三个操作的请求", () => {
  it("路径在 /api/v1/admin/platform-orders/{行 ID} 下，POST、没有正文、带提交键", async () => {
    for (const operation of HELD_OPERATIONS) {
      const calls: { url: string; init: RequestInit }[] = [];
      const send = (url: string, init: RequestInit): Promise<Response> => {
        calls.push({ url, init });
        return Promise.resolve(new Response(JSON.stringify({ data: heldData(detailData()), request_id: "req_ok" }), { status: 200 }));
      };
      const answer = await postHeldOperation(ROW_ID, operation, "adm:KEY", { fetch: send as unknown as typeof fetch });
      expect(answer.kind).toBe("success");
      expect(calls).toHaveLength(1);
      const call = calls[0];
      if (call === undefined) throw new Error("没有发出请求");
      expect(call.url).toBe(`/api/v1/admin/platform-orders/${ROW_ID}/${operation}`);
      expect(call.url).toBe(heldOperationPath(ROW_ID, operation));
      expect(call.init.method).toBe("POST");
      expect(call.init.body).toBeUndefined();
      expect((call.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("adm:KEY");
    }
  });
});

describe("三个按钮共用一个提交键", () => {
  it("确定没有生效之后点同一个用原键，换一个先换新键：同一个键不会用在两个操作上", () => {
    const ids = counter();
    const first = must(startHeld(openHeld(ids), "retry", ids));
    expect(first.submission.key).toBe("adm:K1");
    const failed = heldAnswered(first, NOT_APPLIED, ids);
    expect(failed.submission.phase).toBe("notApplied");
    expect(HELD_OPERATIONS.every((operation) => canStartHeld(failed, operation))).toBe(true);
    const again = must(startHeld(failed, "retry", ids));
    expect(again.submission.key).toBe("adm:K1");
    const close = must(startHeld(heldAnswered(again, NOT_APPLIED, ids), "close", ids));
    expect(close.submission.key).toBe("adm:K2");
    expect(close.operation).toBe("close");
  });

  it("会话类拒绝之后同样：点同一个用原键，换一个换新键", () => {
    const ids = counter();
    const rejected = heldAnswered(must(startHeld(openHeld(ids), "resume", ids)), SESSION_401, ids);
    expect(rejected.submission.phase).toBe("session");
    expect(heldControls(rejected).locked).toBe(false);
    expect(must(startHeld(rejected, "resume", ids)).submission.key).toBe("adm:K1");
    expect(must(startHeld(rejected, "retry", ids)).submission.key).toBe("adm:K2");
  });

  it("成功或确定的业务结果之后换新键", () => {
    const ids = counter();
    const ok = heldAnswered(must(startHeld(openHeld(ids), "retry", ids)), success(heldData(null)), ids);
    expect(must(startHeld(ok, "retry", ids)).submission.key).toBe("adm:K2");
    const conflict = heldAnswered(must(startHeld(ok, "close", ids)), business(409, "STATE_CONFLICT", { reason: "not_held" }), ids);
    expect(must(startHeld(conflict, "close", ids)).submission.key).toBe("adm:K3");
  });

  it("一个在路上时三个都不能点，它的按钮写处理中；进行中等够了同键重发", () => {
    const ids = counter();
    const sent = must(startHeld(openHeld(ids), "resume", ids));
    expect(heldControls(sent)).toEqual({ locked: true, busy: "resume", unknown: null });
    expect(HELD_OPERATIONS.some((operation) => canStartHeld(sent, operation))).toBe(false);
    expect(startHeld(sent, "retry", ids)).toBeNull();
    const waiting = heldAnswered(sent, IN_PROGRESS, ids);
    expect(heldControls(waiting).locked).toBe(true);
    const resent = resendHeld(waiting);
    expect(resent.submission.phase).toBe("submitting");
    expect(resent.submission.key).toBe("adm:K1");
  });

  it("结果未知：只许同键重试同一个操作，另两个不能点", () => {
    const ids = counter();
    const unknown = heldAnswered(must(startHeld(openHeld(ids), "close", ids)), UNKNOWN, ids);
    expect(heldControls(unknown)).toEqual({ locked: true, busy: null, unknown: "close" });
    expect(canStartHeld(unknown, "retry")).toBe(false);
    expect(canStartHeld(unknown, "resume")).toBe(false);
    expect(startHeld(unknown, "retry", ids)).toBeNull();
    const retried = must(startHeld(unknown, "close", ids));
    expect(retried.submission.key).toBe("adm:K1");
    expect(retried.submission.phase).toBe("submitting");
  });

  it("重新读取：不是待处理就收起（新的提交），还是待处理留着原来那次", () => {
    const ids = counter();
    const unknown = heldAnswered(must(startHeld(openHeld(ids), "retry", ids)), UNKNOWN, ids);
    expect(heldAfterReread(unknown, summary({ stage: "held" }), ids)).toBe(unknown);
    const settled = heldAfterReread(unknown, summary({ stage: "committed", attention: null, attention_code: null }), ids);
    expect(settled.operation).toBeNull();
    expect(settled.submission.phase).toBe("editing");
    expect(settled.submission.key).toBe("adm:K2");
    expect(heldControls(settled)).toEqual({ locked: false, busy: null, unknown: null });
    // 在路上的不动。
    const sent = must(startHeld(openHeld(ids), "retry", ids));
    expect(heldAfterReread(sent, summary({ stage: "cancelled" }), ids)).toBe(sent);
  });
});

describe("主按钮与下一步", () => {
  it("标记是 unmapped 的主按钮是继续处理，其余（含没有标记）是重试", () => {
    expect(primaryOperation("unmapped")).toBe("resume");
    for (const flag of ATTENTION_FLAGS.filter((value) => value !== "unmapped")) {
      expect(primaryOperation(flag)).toBe("retry");
    }
    expect(primaryOperation(null)).toBe("retry");
    expect(primaryOperation("something_new")).toBe("retry");
  });

  it("每种标记的下一步", () => {
    expect(heldNextStep("unmapped", null)).toEqual({ zh: "先去挂上，再点“继续处理”。", en: "Link it first, then choose “Resume”." });
    expect(heldNextStep("core_rejected", "INSUFFICIENT_STOCK")).toEqual({
      zh: "平台上已经卖出，这里没扣成。先补货，或在平台上取消，再选一个。",
      en: "It is sold on the platform, but stock could not be deducted here. Restock or cancel it on the platform, then choose one.",
    });
    expect(heldNextStep("core_rejected", "SKU_INACTIVE").zh).toBe("库存账没有接受这张单。照卖家后台核对之后重试；平台上已经取消的，关闭。");
    expect(heldNextStep("defect", null).en).toBe("Send the order ID to the developer. If it is cancelled on the platform, you can close it.");
    for (const flag of ["unknown_line", "stage_conflict", "invalid_request"]) {
      expect(heldNextStep(flag, null)).toEqual({
        zh: "照卖家后台核对下面的经过，再选一个。",
        en: "Check the history below against the seller center, then choose one.",
      });
    }
    expect(heldNextStep(null, null).zh).toBe("照卖家后台核对下面的经过，再选一个。");
  });

  it("原因：没挂上 SKU 的照视觉稿另写并给去平台商品页，库存不够同详情的提示", () => {
    const unmapped = heldReason(summary({ attention: "unmapped", attention_code: null }));
    expect(unmapped.title).toEqual({
      zh: "有平台商品没挂上 SKU，还没扣库存",
      en: "A listing is not linked to a SKU. Nothing deducted yet",
    });
    expect(unmapped.codes).toEqual(["unmapped"]);
    expect(unmapped.listingsLink).toBe(true);
    const short = heldReason(summary());
    expect(short.title).toEqual({ zh: "库存不够，还没扣库存", en: "Not enough stock. Nothing deducted yet" });
    expect(short.codes).toEqual(["core_rejected", "INSUFFICIENT_STOCK"]);
    expect(short.listingsLink).toBe(false);
    expect(heldReason(summary({ attention: null, attention_code: null })).title).toEqual({ zh: "还没扣库存", en: "Nothing deducted yet" });
  });
});

describe("得到回答后的一句", () => {
  const committed = summary({ stage: "committed", attention: null, attention_code: null });

  it("重试后已确认：库存已扣", () => {
    expect(heldDoneNotice("retry", "applied", false, committed)).toEqual({
      tone: "success",
      title: { zh: "库存已扣，订单已确认", en: "Stock deducted. Order confirmed" },
      detail: null,
      links: [],
      replayed: false,
    });
  });

  it("重试后仍不够：仍在待处理，给去收货、去盘点", () => {
    const notice = heldDoneNotice("retry", "held", false, summary());
    expect(notice.tone).toBe("warning");
    expect(notice.title).toEqual({ zh: "还是库存不够，订单仍在待处理", en: "Still not enough stock. The order stays held" });
    expect(notice.detail).toEqual({ zh: "先收货或盘点，再重试。", en: "Record a receipt or count stock, then retry." });
    expect(notice.links).toEqual([RECEIVING_LINK, COUNT_LINK]);
    expect(RECEIVING_LINK.href).toBe("/admin/receipts/new");
    expect(COUNT_LINK.href).toBe("/admin/counts/new");
  });

  it("继续处理后还是待处理：写新的原因", () => {
    const short = heldDoneNotice("resume", "held", false, summary());
    expect(short.title).toEqual({ zh: "库存不够，订单仍在待处理", en: "Not enough stock. The order stays held" });
    expect(short.links).toEqual([RECEIVING_LINK, COUNT_LINK]);
    const rejected = heldDoneNotice("retry", "held", false, summary({ attention_code: "SKU_INACTIVE" }));
    expect(rejected.title).toEqual({ zh: "没扣成库存，订单仍在待处理", en: "Stock not deducted. The order stays held" });
    expect(rejected.links).toEqual([]);
  });

  it("继续处理后回到未付款或已确认各一句", () => {
    const unpaid = summary({ stage: "unpaid", attention: null, attention_code: null, ready_at: null });
    expect(heldDoneNotice("resume", "applied", false, unpaid).title).toEqual({
      zh: "已接着处理，订单回到未付款",
      en: "Resumed. The order is back to unpaid",
    });
    expect(heldDoneNotice("resume", "applied", false, committed).title).toEqual({
      zh: "已接着处理，库存已扣，订单已确认",
      en: "Resumed. Stock deducted and order confirmed",
    });
  });

  it("关闭后：已取消，配额没有加回", () => {
    const notice = heldDoneNotice("close", "applied", false, summary({ stage: "cancelled" }));
    expect(notice.tone).toBe("success");
    expect(notice.title).toEqual({ zh: "已关闭，订单变成已取消", en: "Closed. The order is now cancelled" });
    expect(notice.detail).toEqual({
      zh: "占用的配额没有加回。要在平台上多卖，点开 SKU 改配额。",
      en: "Its quota was not returned. To sell more on the platform, open the SKU and change the quota.",
    });
  });

  it("带重放标记的另写这次提交之前已成功", () => {
    expect(heldDoneNotice("retry", "applied", true, committed).replayed).toBe(true);
    expect(heldDoneNotice("retry", "held", true, summary()).replayed).toBe(true);
    expect(heldDoneNotice("close", "applied", true, summary({ stage: "cancelled" })).replayed).toBe(true);
  });

  it("对不上的组合：写订单现在的阶段", () => {
    expect(heldDoneNotice("retry", "applied", false, summary({ stage: "cancelled" })).title).toEqual({
      zh: "已处理，订单现在是已取消",
      en: "Done. The order is now cancelled",
    });
    const attention = heldDoneNotice("close", "attention", false, summary({ stage: "cancelled" }));
    expect(attention.tone).toBe("warning");
    expect(attention.title.zh).toBe("这次处理没有生效，订单现在是已取消");
  });
});

describe("回答的归类", () => {
  it("成功：用回答里的订单换掉整页，并写那一句", () => {
    const step = heldStep("retry", success(heldData(detailData({ stage: "committed", attention: null, attention_code: null }))));
    expect(step.order?.stage).toBe("committed");
    expect(step.reread).toBe(false);
    expect(step.outcome).toEqual({ kind: "done", notice: heldDoneNotice("retry", "applied", false, step.order ?? committedOrder()) });
  });

  it("成功而回答里没有订单：重读之后再按读到的阶段写", () => {
    const step = heldStep("close", success(heldData(null), true));
    expect(step.order).toBeNull();
    expect(step.reread).toBe(true);
    expect(step.outcome).toEqual({ kind: "awaiting", operation: "close", result: "applied", replayed: true });
    const settled = settleHeldOutcome(step.outcome, summary({ stage: "cancelled" }));
    expect(settled).toEqual({ kind: "done", notice: heldDoneNotice("close", "applied", true, summary({ stage: "cancelled" })) });
    expect(settleHeldOutcome(NO_HELD_OUTCOME, summary())).toBe(NO_HELD_OUTCOME);
  });

  it("404 换成没有这张订单", () => {
    const step = heldStep("resume", business(404, "PLATFORM_ORDER_NOT_FOUND"));
    expect(step.notFound).toBe(true);
    expect(step.outcome).toEqual(NO_HELD_OUTCOME);
  });

  it("STATE_CONFLICT 的五种原因各一句，not_held 会重读", () => {
    const expected: Record<string, { zh: string; en: string; detail: { zh: string; en: string } | null }> = {
      not_retryable: {
        zh: "没有重试：先挂上平台商品，再点“继续处理”",
        en: "Not retried: link the listing first, then choose “Resume”",
        detail: null,
      },
      not_unmapped: {
        zh: "没有继续处理：这张单不是因为没挂上 SKU，请点“重试”",
        en: "Not resumed: the listing is already linked. Choose “Retry”",
        detail: null,
      },
      still_unmapped: {
        zh: "没有继续处理：还有平台商品没挂上 SKU",
        en: "Not resumed: a listing is still not linked to a SKU",
        detail: null,
      },
      not_held: {
        zh: "没有处理：这张单已经不是待处理",
        en: "Nothing done: this order is no longer held",
        detail: { zh: "已换成最新的内容。", en: "The page now shows the latest version." },
      },
      events_pending: {
        zh: "没有处理：这张单还有没处理完的事件",
        en: "Nothing done: this order has events still being processed",
        detail: { zh: "过几分钟再试。", en: "Try again in a few minutes." },
      },
    };
    expect(HELD_CONFLICT_REASONS).toHaveLength(5);
    for (const reason of HELD_CONFLICT_REASONS) {
      const want = expected[reason];
      if (want === undefined) throw new Error(`没有写 ${reason}`);
      expect(heldConflictText(reason)).toEqual({ title: { zh: want.zh, en: want.en }, detail: want.detail });
      const step = heldStep("retry", business(409, "STATE_CONFLICT", { reason, stage: "held", attention: "unmapped" }));
      expect(step.outcome).toEqual({
        kind: "rejected",
        rejection: { title: { zh: want.zh, en: want.en }, detail: want.detail, requestId: "req_b" },
      });
      expect(step.reread).toBe(reason === "not_held");
      expect(step.order).toBeNull();
    }
  });

  it("其余的码用 errorText，前面写没有重试、没有继续处理或没有关闭", () => {
    const other = heldStep("close", business(409, "STATE_CONFLICT", { reason: "something_else" }));
    expect(other.outcome).toEqual({
      kind: "rejected",
      rejection: {
        title: {
          zh: "没有关闭：对象的状态已经变了：重新读取最新状态再处理",
          en: "Not closed: the status has already changed. Reload the latest status, then decide what to do.",
        },
        detail: null,
        requestId: "req_b",
      },
    });
    const invalid = heldStep("retry", business(422, "INVALID_REQUEST", { field: "platform_order_row_id" }));
    expect(invalid.outcome.kind === "rejected" && invalid.outcome.rejection.detail).toEqual({
      zh: 'rejected {"field":"platform_order_row_id"}',
      en: 'rejected {"field":"platform_order_row_id"}',
    });
    expect(heldStep("resume", NOT_APPLIED).outcome).toEqual({
      kind: "rejected",
      rejection: {
        title: {
          zh: "没有继续处理：服务暂时不可用，这次提交没有生效：可以用同一提交重试",
          en: "Not resumed: service unavailable. This submission did not go through. You can retry the same submission.",
        },
        detail: null,
        requestId: "req_n",
      },
    });
    expect(notDoneText("retry", { zh: "原因", en: "SKU gone" })).toEqual({ zh: "没有重试：原因", en: "Not retried: SKU gone" });
    const session = heldStep("retry", SESSION_401).outcome;
    expect(session.kind === "rejected" && session.rejection.title.zh).toBe("登录已失效，请重新登录；登录后再点一次提交");
  });

  it("进行中与结果未知看提交键的阶段，这里不写", () => {
    expect(heldStep("retry", UNKNOWN)).toEqual({ outcome: NO_HELD_OUTCOME, order: null, reread: false, notFound: false });
    expect(heldStep("retry", IN_PROGRESS).outcome).toEqual(NO_HELD_OUTCOME);
  });
});

function committedOrder(): OrderDetail {
  return detail({ stage: "committed", attention: null, attention_code: null });
}

describe("用回答里的订单换掉整页", () => {
  const channels: readonly PlatformChannel[] = [{ channelId: SHOPEE, platform: "shopee", active: true }];
  const codes: SkusResult = { kind: "ok", skus: new Map() };

  it("入口照旧；各行挂的 SKU 没变不重读编码", () => {
    const state = { ...INITIAL_ORDER, view: { kind: "ok" as const, order: detail(), channels }, codes };
    const replaced = orderReplaced(state, 5, 6, committedOrder());
    expect(replaced.readCodes).toBe(false);
    expect(replaced.state.seq).toBe(5);
    expect(replaced.state.codes).toBe(codes);
    expect(replaced.state.view).toEqual({ kind: "ok", order: committedOrder(), channels });
  });

  it("继续处理挂上了 SKU：重读编码", () => {
    const before = detail({ lines: [lineData({ sku_id: null })], attention: "unmapped", attention_code: null });
    const state = { ...INITIAL_ORDER, view: { kind: "ok" as const, order: before, channels }, codes };
    const replaced = orderReplaced(state, 5, 6, committedOrder());
    expect(replaced.readCodes).toBe(true);
    expect(replaced.state.codesSeq).toBe(6);
    expect(replaced.state.codes).toEqual({ kind: "loading" });
  });
});
