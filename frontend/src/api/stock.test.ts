import { afterEach, describe, expect, it } from "vitest";

import { NETWORK_ERROR_TEXT, errorText } from "../lib/errorText";
import { PAGE_LIMIT, canNext, firstPage, goNext } from "../lib/paging";
import type { Answer } from "../lib/request";
import { SERVICE_UNAVAILABLE, dismissRelogin, reloginRequested } from "./session";
import {
  INITIAL_OVERVIEW,
  POOLS_PATH,
  awaitingConfirmation,
  fetchOverview,
  filterBySkuCode,
  isCurrent,
  modeLabel,
  noMatchText,
  notLoadedText,
  overviewArrived,
  platformName,
  readFailure,
  readOverview,
  readPools,
  startLoad,
  stockOverviewPath,
  type Overview,
  type OverviewResult,
  type OverviewRow,
  type PoolInfo,
} from "./stock";

afterEach(() => {
  dismissRelogin();
});

// --- 样例 ---

const POOL_ID = "pool_01JFZ8M3Q7K2V9T4X6B0C5D1EH";
const SHOPEE = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E1";
const TIKTOK = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E2";
const BACKOFFICE = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E0";
const AS_OF = "2026-12-28T01:15:02.123456Z";

interface RawPoolChannel {
  channel_id: string;
  kind: string;
  platform: string | null;
  platform_shop_id: string | null;
  status: string;
  connection_mode: string | null;
  connection_status: string | null;
}

interface RawPoolsData {
  items: {
    pool_id: string;
    status: string;
    went_live_at: string;
    channels: RawPoolChannel[];
  }[];
}

function poolsData(modes: { shopee?: string | null; tiktok?: string | null } = {}): RawPoolsData {
  return {
    items: [
      {
        pool_id: POOL_ID,
        status: "live",
        went_live_at: "2026-12-01T00:00:00.000000Z",
        // 故意不按 channel_id 排：页面自己排。
        channels: [
          {
            channel_id: TIKTOK,
            kind: "platform",
            platform: "tiktok_shop",
            platform_shop_id: "7000",
            status: "active",
            connection_mode: modes.tiktok === undefined ? "auto" : modes.tiktok,
            connection_status: "active",
          },
          {
            channel_id: BACKOFFICE,
            kind: "backoffice",
            platform: null,
            platform_shop_id: null,
            status: "active",
            connection_mode: null,
            connection_status: null,
          },
          {
            channel_id: SHOPEE,
            kind: "platform",
            platform: "shopee",
            platform_shop_id: "1000",
            status: "active",
            connection_mode: modes.shopee === undefined ? "manual" : modes.shopee,
            connection_status: "active",
          },
        ],
      },
    ],
  };
}

function pool(modes: { shopee?: string | null; tiktok?: string | null } = {}): PoolInfo {
  const pools = readPools(poolsData(modes));
  if (pools?.[0] === undefined) throw new Error("样例池没解析出来");
  return pools[0];
}

function cell(channelId: string, platform: string, extra: Record<string, unknown> = {}) {
  return {
    channel_id: channelId,
    platform,
    status: "active",
    quota: 0,
    pending: 0,
    review_hold: false,
    manual_confirmed_quota: null,
    manual_confirmed_at: null,
    review_reason: null,
    review_since: null,
    last_publish: null,
    last_read: null,
    ...extra,
  };
}

function item(skuCode: string, extra: Record<string, unknown> = {}) {
  return {
    sku_id: `sku_${skuCode}`,
    sku_code: skuCode,
    status: "active",
    stock_balance: 22,
    reserved: 0,
    unavailable: 0,
    paid_pending_dispatch: 3,
    available: 22,
    safety_stock: 2,
    allocation_version: 4,
    unallocated: 8,
    channels: [cell(TIKTOK, "tiktok_shop", { quota: 4 }), cell(SHOPEE, "shopee", { quota: 8, manual_confirmed_quota: 8 })],
    ...extra,
  };
}

function overviewData(items: unknown[], nextCursor: string | null = null) {
  return { items, next_cursor: nextCursor, as_of: AS_OF };
}

function parse(items: unknown[], modes: { shopee?: string | null; tiktok?: string | null } = {}): Overview {
  const overview = readOverview(overviewData(items), pool(modes));
  if (overview === null) throw new Error("样例总览没解析出来");
  return overview;
}

function firstRow(overview: Overview): OverviewRow {
  const row = overview.rows[0];
  if (row === undefined) throw new Error("没有行");
  return row;
}

// --- 平台名与模式 ---

describe("platformName", () => {
  it("shopee 显示 Shopee，tiktok_shop 显示 TikTok Shop", () => {
    expect(platformName("shopee")).toEqual({ zh: "Shopee", en: "Shopee" });
    expect(platformName("tiktok_shop")).toEqual({ zh: "TikTok Shop", en: "TikTok Shop" });
  });

  it("认不得的显示原文", () => {
    expect(platformName("lazada")).toEqual({ zh: "lazada", en: "lazada" });
    expect(platformName("toString")).toEqual({ zh: "toString", en: "toString" });
  });
});

describe("modeLabel", () => {
  it("人工、自动各有中英两份；没有连接不写；认不得的显示原文", () => {
    expect(modeLabel("manual")).toEqual({ zh: "人工模式", en: "Manual mode" });
    expect(modeLabel("auto")).toEqual({ zh: "自动模式", en: "Automatic mode" });
    expect(modeLabel(null)).toBeNull();
    expect(modeLabel("other")).toEqual({ zh: "other", en: "other" });
  });
});

// --- 待生效 ---

describe("awaitingConfirmation", () => {
  it("自动模式：不标", () => {
    expect(awaitingConfirmation("auto", 12, 8)).toBe(false);
  });

  it("没有连接：不标", () => {
    expect(awaitingConfirmation(null, 12, null)).toBe(false);
  });

  it("人工模式且相等：不标", () => {
    expect(awaitingConfirmation("manual", 12, 12)).toBe(false);
  });

  it("人工模式且不等：标", () => {
    expect(awaitingConfirmation("manual", 12, 8)).toBe(true);
  });

  it("人工模式、从没确认过而 quota 大于 0：标", () => {
    expect(awaitingConfirmation("manual", 5, null)).toBe(true);
  });

  it("人工模式、从没确认过而 quota 为 0：不标", () => {
    expect(awaitingConfirmation("manual", 0, null)).toBe(false);
  });
});

// --- 解析 ---

describe("readPools", () => {
  it("解析池与入口；形状不对为 null", () => {
    const pools = readPools(poolsData());
    expect(pools?.[0]?.poolId).toBe(POOL_ID);
    expect(pools?.[0]?.channels.map((c) => c.connectionMode)).toEqual(["auto", null, "manual"]);
    expect(readPools({ items: [{ pool_id: POOL_ID }] })).toBeNull();
    expect(readPools(null)).toBeNull();
  });

  it("没有池得空列表", () => {
    expect(readPools({ items: [] })).toEqual([]);
  });
});

describe("readOverview", () => {
  it("入口按 channel_id 升序成列，只要 platform 入口，模式取池里同一入口的 connection_mode", () => {
    const overview = parse([item("DEMO-TEE-BLK-M")]);
    expect(overview.columns).toEqual([
      { channelId: SHOPEE, platform: "shopee", mode: "manual" },
      { channelId: TIKTOK, platform: "tiktok_shop", mode: "auto" },
    ]);
    // 行里的入口顺序跟着列，不跟着响应。
    expect(firstRow(overview).channels.map((c) => c.channelId)).toEqual([SHOPEE, TIKTOK]);
  });

  it("四个量、可用、安全库存、版本与未分配照响应", () => {
    const row = firstRow(parse([item("DEMO-TEE-BLK-M")]));
    expect(row).toMatchObject({
      skuId: "sku_DEMO-TEE-BLK-M",
      skuCode: "DEMO-TEE-BLK-M",
      stockBalance: 22,
      reserved: 0,
      unavailable: 0,
      paidPendingDispatch: 3,
      available: 22,
      safetyStock: 2,
      allocationVersion: 4,
      unallocated: 8,
      overAllocated: false,
    });
    expect(row.channels.map((c) => [c.quota, c.pending])).toEqual([
      [8, 0],
      [4, 0],
    ]);
  });

  it("没有配额行的入口：配额与已售未扣为 0，不标", () => {
    const overview = parse([item("DEMO-MUG-WHT", { channels: [cell(TIKTOK, "tiktok_shop", { quota: 5, pending: 1 })] })]);
    const [shopee, tiktok] = firstRow(overview).channels;
    expect(shopee).toMatchObject({
      channelId: SHOPEE,
      quota: 0,
      pending: 0,
      reviewHold: false,
      reviewSince: null,
      awaiting: false,
    });
    expect(tiktok).toMatchObject({ quota: 5, pending: 1 });
  });

  it("这一页没有行时列照样来自池", () => {
    const overview = parse([]);
    expect(overview.rows).toEqual([]);
    expect(overview.columns.map((c) => c.channelId)).toEqual([SHOPEE, TIKTOK]);
    expect(overview.asOf).toBe(AS_OF);
  });

  it("SKU 自己的 status 与入口的 status 不混", () => {
    const inactiveSku = item("DEMO-CAP-NVY", {
      status: "inactive",
      channels: [cell(SHOPEE, "shopee", { status: "active" }), cell(TIKTOK, "tiktok_shop", { status: "active" })],
    });
    const inactiveChannel = item("DEMO-BAG-CNV", {
      status: "active",
      channels: [cell(SHOPEE, "shopee", { status: "inactive" }), cell(TIKTOK, "tiktok_shop")],
    });
    const [sku, channel] = parse([inactiveSku, inactiveChannel]).rows;
    expect(sku).toMatchObject({ status: "inactive", inactive: true });
    expect(sku?.channels.map((c) => c.channelStatus)).toEqual(["active", "active"]);
    expect(channel).toMatchObject({ status: "active", inactive: false });
    expect(channel?.channels[0]?.channelStatus).toBe("inactive");
  });

  it("未分配直接用响应的 unallocated，为负标超额", () => {
    const row = firstRow(parse([item("DEMO-TEE-BLK-L", { available: 2, unallocated: -4 })]));
    expect(row.unallocated).toBe(-4);
    expect(row.overAllocated).toBe(true);
    expect(firstRow(parse([item("A", { unallocated: 0 })])).overAllocated).toBe(false);
  });

  it("待核对看 review_hold，并保留 review_since", () => {
    const since = "2026-12-27T08:00:00.000000Z";
    const overview = parse([
      item("DEMO-MUG-WHT", {
        channels: [
          cell(SHOPEE, "shopee", { quota: 6, manual_confirmed_quota: 6 }),
          cell(TIKTOK, "tiktok_shop", { quota: 5, review_hold: true, review_reason: "mismatch", review_since: since }),
        ],
      }),
    ]);
    const [shopee, tiktok] = firstRow(overview).channels;
    expect(shopee).toMatchObject({ reviewHold: false, reviewSince: null });
    expect(tiktok).toMatchObject({ reviewHold: true, reviewSince: since });
  });

  it("待生效按入口的模式判", () => {
    const overview = parse([
      item("DEMO-TEE-WHT-M", {
        channels: [
          cell(SHOPEE, "shopee", { quota: 12, manual_confirmed_quota: 8 }),
          cell(TIKTOK, "tiktok_shop", { quota: 8, manual_confirmed_quota: null }),
        ],
      }),
    ]);
    expect(firstRow(overview).channels.map((c) => c.awaiting)).toEqual([true, false]);
    // 同样的数，Shopee 没有连接时不标。
    const noConnection = parse(
      [item("X", { channels: [cell(SHOPEE, "shopee", { quota: 12, manual_confirmed_quota: 8 })] })],
      { shopee: null },
    );
    expect(noConnection.columns[0]?.mode).toBeNull();
    expect(firstRow(noConnection).channels[0]?.awaiting).toBe(false);
  });

  it("认不得的平台在列上保留原文", () => {
    const data = poolsData();
    data.items[0]?.channels.push({
      channel_id: "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E9",
      kind: "platform",
      platform: "lazada",
      platform_shop_id: "9",
      status: "active",
      connection_mode: null,
      connection_status: null,
    });
    const pools = readPools(data);
    if (pools?.[0] === undefined) throw new Error("没解析出来");
    const overview = readOverview(overviewData([]), pools[0]);
    const last = overview?.columns[2];
    expect(last?.platform).toBe("lazada");
    expect(platformName(last?.platform ?? "")).toEqual({ zh: "lazada", en: "lazada" });
  });

  it("形状不对为 null", () => {
    expect(readOverview(null, pool())).toBeNull();
    expect(readOverview({ items: [], next_cursor: null }, pool())).toBeNull();
    expect(readOverview(overviewData([item("A", { available: "22" })]), pool())).toBeNull();
    expect(readOverview(overviewData([item("A", { channels: [cell(SHOPEE, "shopee", { quota: 1.5 })] })]), pool())).toBeNull();
  });
});

// --- 读失败 ---

describe("readFailure", () => {
  it("原因加没有读到列表，带 request_id", () => {
    const answer: Answer = { kind: "unknown", status: 503, reason: "server_error", requestId: "req_1" };
    expect(readFailure(answer)).toEqual({
      kind: "failed",
      text: notLoadedText(SERVICE_UNAVAILABLE),
      requestId: "req_1",
    });
    expect(notLoadedText(SERVICE_UNAVAILABLE)).toEqual({
      zh: "服务暂时不可用，没有读到列表",
      en: "Service unavailable. The list was not loaded.",
    });
  });

  it("网络中断与业务错误码", () => {
    const network: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };
    expect(readFailure(network).text).toEqual(notLoadedText(NETWORK_ERROR_TEXT));
    const notFound: Answer = {
      kind: "business",
      status: 404,
      error: { code: "NOT_FOUND", message: "x", retryable: false, details: null },
      requestId: "req_2",
      replayed: false,
    };
    expect(readFailure(notFound).text).toEqual(notLoadedText(errorText("NOT_FOUND")));
  });
});

// --- 读一页 ---

type Reply = { status: number; body: unknown } | "network";

function fakeFetch(replies: Reply[], urls: string[]): typeof fetch {
  const send = (url: string): Promise<Response> => {
    urls.push(url);
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`没有为第 ${String(urls.length)} 个请求准备回答`);
    if (reply === "network") return Promise.reject(new TypeError("Failed to fetch"));
    return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status }));
  };
  return send as unknown as typeof fetch;
}

function ok(data: unknown) {
  return { status: 200, body: { data, request_id: "req_ok" } };
}

describe("fetchOverview", () => {
  it("先读池，再读第一个池总览的这一页（limit 50，带 after）", async () => {
    const urls: string[] = [];
    const fetch = fakeFetch([ok(poolsData()), ok(overviewData([item("A")], "sku_A"))], urls);
    const result = await fetchOverview("sku_0", { fetch });
    expect(urls).toEqual([POOLS_PATH, stockOverviewPath(POOL_ID, "sku_0")]);
    expect(urls[1]).toBe(`${POOLS_PATH}/${POOL_ID}/stock-overview?limit=${String(PAGE_LIMIT)}&after=sku_0`);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") expect(result.overview.nextCursor).toBe("sku_A");
  });

  it("没有池：noPool，不读总览", async () => {
    const urls: string[] = [];
    const result = await fetchOverview(null, { fetch: fakeFetch([ok({ items: [] })], urls) });
    expect(result).toEqual({ kind: "noPool" });
    expect(urls).toEqual([POOLS_PATH]);
  });

  it("401 弹出重新登录，表格写读失败", async () => {
    const urls: string[] = [];
    const reply = { status: 401, body: { detail: "not_authenticated" } };
    const result = await fetchOverview(null, { fetch: fakeFetch([reply], urls) });
    expect(result.kind).toBe("failed");
    expect(reloginRequested()).toBe(true);
  });

  it("200 而形状不对算读失败", async () => {
    const urls: string[] = [];
    const result = await fetchOverview(null, { fetch: fakeFetch([ok(poolsData()), ok({ items: "x" })], urls) });
    expect(result).toMatchObject({ kind: "failed", text: notLoadedText(SERVICE_UNAVAILABLE) });
  });
});

// --- 页面状态 ---

function okResult(items: unknown[], nextCursor: string | null): OverviewResult {
  const overview = readOverview(overviewData(items, nextCursor), pool());
  if (overview === null) throw new Error("没解析出来");
  return { kind: "ok", overview };
}

describe("overviewArrived 与 startLoad", () => {
  it("打开时读取中、第一页", () => {
    expect(INITIAL_OVERVIEW.view).toEqual({ kind: "loading" });
    expect(INITIAL_OVERVIEW.pager).toEqual(firstPage());
  });

  it("读到最近一次的回答：显示并算出下一页", () => {
    const state = overviewArrived(INITIAL_OVERVIEW, INITIAL_OVERVIEW.seq, okResult([item("A")], "sku_A"));
    expect(state.view.kind).toBe("ok");
    expect(canNext(state.pager)).toBe(true);
  });

  it("翻页与重新读取时清掉旧数", () => {
    const shown = overviewArrived(INITIAL_OVERVIEW, INITIAL_OVERVIEW.seq, okResult([item("A")], "sku_A"));
    const next = startLoad(shown, goNext(shown.pager));
    expect(next.view).toEqual({ kind: "loading" });
    expect(next.seq).toBe(shown.seq + 1);
    const reload = startLoad(shown, shown.pager);
    expect(reload.view).toEqual({ kind: "loading" });
  });

  it("迟到的回答丢掉", () => {
    const first = INITIAL_OVERVIEW;
    const second = startLoad(first, first.pager);
    expect(isCurrent(second, first.seq)).toBe(false);
    expect(isCurrent(second, second.seq)).toBe(true);
    // 第一次的回答在第二次发出之后才到：不理它，仍是读取中。
    const late = overviewArrived(second, first.seq, okResult([item("OLD")], null));
    expect(late).toBe(second);
    const failedLate = overviewArrived(second, first.seq, { kind: "failed", text: SERVICE_UNAVAILABLE, requestId: null });
    expect(failedLate).toBe(second);
  });

  it("读失败：表格换成提示，没有下一页", () => {
    const failure: OverviewResult = { kind: "failed", text: SERVICE_UNAVAILABLE, requestId: "req_9" };
    const state = overviewArrived(INITIAL_OVERVIEW, INITIAL_OVERVIEW.seq, failure);
    expect(state.view).toEqual(failure);
    expect(canNext(state.pager)).toBe(false);
  });
});

// --- 筛选 ---

describe("filterBySkuCode", () => {
  const rows = parse([item("DEMO-TEE-BLK-M"), item("DEMO-TEE-BLK-L"), item("DEMO-MUG-WHT")]).rows;

  it("空白时全部显示", () => {
    expect(filterBySkuCode(rows, "")).toEqual({ kind: "all", rows });
    expect(filterBySkuCode(rows, "   ")).toEqual({ kind: "all", rows });
  });

  it("不分大小写、包含即算", () => {
    const result = filterBySkuCode(rows, " tee-blk ");
    expect(result.kind).toBe("matched");
    if (result.kind === "matched") {
      expect(result.rows.map((r) => r.skuCode)).toEqual(["DEMO-TEE-BLK-M", "DEMO-TEE-BLK-L"]);
    }
    const mug = filterBySkuCode(rows, "Mug");
    expect(mug.kind === "matched" ? mug.rows.map((r) => r.skuCode) : null).toEqual(["DEMO-MUG-WHT"]);
  });

  it("一个也没有时得到没有对上", () => {
    expect(filterBySkuCode(rows, " HOODIE ")).toEqual({ kind: "noMatch", query: "HOODIE" });
    expect(noMatchText("HOODIE")).toEqual({
      zh: "这一页没有编码含“HOODIE”的 SKU。别的页要翻过去再筛。",
      en: "No SKU code on this page contains “HOODIE”. To search another page, go to it first.",
    });
  });

  it("这一页本来就没有行：全部显示（写没有余额行），不算没有对上", () => {
    expect(filterBySkuCode([], "HOODIE")).toEqual({ kind: "all", rows: [] });
  });
});
