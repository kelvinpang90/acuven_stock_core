import { afterEach, describe, expect, it } from "vitest";

import { NETWORK_ERROR_TEXT, errorText } from "../lib/errorText";
import { PAGE_LIMIT, canNext, firstPage, goNext } from "../lib/paging";
import type { Answer } from "../lib/request";
import { edit, open, receive, submit, type IdSource } from "../lib/submission";
import { SERVICE_UNAVAILABLE, dismissRelogin, reloginRequested } from "./session";
import {
  ALLOCATION_CHANGES_PATH,
  INITIAL_OVERVIEW,
  INITIAL_SKU_PAGE,
  LISTINGS_PATH,
  NO_OUTCOME,
  POOLS_PATH,
  QUANTITY_MAX,
  allocationChangesPath,
  answerOutcome,
  awaitingConfirmation,
  buildAllocationBody,
  changeLineText,
  changeLines,
  channelDiff,
  conflictCode,
  conflictDiff,
  conflictNotice,
  fetchChanges,
  fetchListings,
  fetchOverview,
  fetchSku,
  filterBySkuCode,
  formFromSku,
  initialList,
  isCurrent,
  isPlainClick,
  listArrived,
  listingIdsText,
  listingStatusText,
  manualChecksHref,
  manualReminders,
  mergeForm,
  modeLabel,
  modelIdText,
  noMatchText,
  notLoadedText,
  nowText,
  openingImportHref,
  overviewArrived,
  parseQuantity,
  platformName,
  platformReading,
  readAtShort,
  previewHintText,
  previewUnallocated,
  readChanges,
  readFailure,
  readListings,
  readOverview,
  readPools,
  readSku,
  readyConflict,
  reasonLineText,
  reasonProblem,
  reasonProblemText,
  rejectionNotice,
  resendsSentBody,
  saveBlocked,
  skuListingsHref,
  skuListingsPath,
  skuNotLoadedText,
  skuOverviewPath,
  skuPagePath,
  skuPageReducer,
  skuStatusText,
  startListLoad,
  startLoad,
  stockOverviewPath,
  wasText,
  type AllocationBody,
  type AllocationForm,
  type Overview,
  type OverviewResult,
  type OverviewRow,
  type PoolInfo,
  type SkuAllocation,
  type SkuPageState,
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

  it("入口带种类与自己的状态；缺状态的形状不对", () => {
    const data = poolsData();
    const first = data.items[0]?.channels[0];
    if (first === undefined) throw new Error("样例没有入口");
    first.status = "inactive";
    const channels = readPools(data)?.[0]?.channels;
    expect(channels?.map((c) => [c.kind, c.status])).toEqual([
      ["platform", "inactive"],
      ["backoffice", "active"],
      ["platform", "active"],
    ]);
    const broken = poolsData() as unknown as { items: { channels: Record<string, unknown>[] }[] };
    delete broken.items[0]?.channels[0]?.status;
    expect(readPools(broken)).toBeNull();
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

  it("最近写过去、最近读到与上次确认的时间：照响应解析", () => {
    const overview = parse([
      item("DEMO-TEE-BLK-M", {
        channels: [
          cell(SHOPEE, "shopee", { quota: 8, manual_confirmed_quota: 6, manual_confirmed_at: "2026-12-29T10:20:31.000000Z" }),
          cell(TIKTOK, "tiktok_shop", {
            quota: 4,
            last_publish: {
              target_quantity: 4,
              platform_quantity: 3,
              result: "failed",
              error_code: "error_param",
              published_at: "2026-12-30T00:31:05.000000Z",
            },
            last_read: {
              platform_quantity: 7,
              target_quantity: 4,
              result: "mismatched",
              read_at: "2026-12-30T00:32:10.000000Z",
            },
          }),
        ],
      }),
    ]);
    const [shopee, tiktok] = firstRow(overview).channels;
    expect(shopee).toMatchObject({
      manualConfirmedQuota: 6,
      manualConfirmedAt: "2026-12-29T10:20:31.000000Z",
      lastPublish: null,
      lastRead: null,
    });
    expect(tiktok?.manualConfirmedAt).toBeNull();
    expect(tiktok?.lastPublish).toEqual({
      targetQuantity: 4,
      platformQuantity: 3,
      result: "failed",
      errorCode: "error_param",
      publishedAt: "2026-12-30T00:31:05.000000Z",
    });
    expect(tiktok?.lastRead).toEqual({
      platformQuantity: 7,
      targetQuantity: 4,
      result: "mismatched",
      readAt: "2026-12-30T00:32:10.000000Z",
    });
  });

  it("平台没回答、读回没有数的照样解析为空", () => {
    const overview = parse([
      item("A", {
        channels: [
          cell(TIKTOK, "tiktok_shop", {
            last_publish: {
              target_quantity: 4,
              platform_quantity: null,
              result: "unknown",
              error_code: null,
              published_at: "2026-12-30T00:31:05.000000Z",
            },
            last_read: { platform_quantity: null, target_quantity: 4, result: "matched", read_at: "2026-12-30T00:32:10Z" },
          }),
        ],
      }),
    ]);
    const tiktok = firstRow(overview).channels[1];
    expect(tiktok?.lastPublish).toMatchObject({ platformQuantity: null, errorCode: null });
    expect(tiktok?.lastRead).toMatchObject({ platformQuantity: null });
  });

  it("没有记录时为空：值为 null、不带这个键，没有配额行的入口也是", () => {
    const bare: Record<string, unknown> = cell(SHOPEE, "shopee", { quota: 8, manual_confirmed_quota: 8 });
    delete bare.last_publish;
    delete bare.last_read;
    delete bare.manual_confirmed_at;
    const overview = parse([item("A", { channels: [bare] })]);
    const [shopee, tiktok] = firstRow(overview).channels;
    expect(shopee).toMatchObject({ manualConfirmedAt: null, lastPublish: null, lastRead: null });
    expect(tiktok).toMatchObject({ manualConfirmedAt: null, lastPublish: null, lastRead: null });
  });

  it("最近写过去、最近读到形状不对：整页形状不对", () => {
    const broken = (extra: Record<string, unknown>) =>
      readOverview(overviewData([item("A", { channels: [cell(SHOPEE, "shopee", extra)] })]), pool());
    expect(broken({ last_publish: { target_quantity: "4" } })).toBeNull();
    expect(broken({ last_publish: "x" })).toBeNull();
    expect(broken({ last_read: { platform_quantity: 1.5, target_quantity: 4, result: "matched", read_at: "t" } })).toBeNull();
    expect(broken({ manual_confirmed_at: 5 })).toBeNull();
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

// --- 平台上 ---

const READ_AT = "2026-12-28T01:12:40.000000Z";

function lastRead(platformQuantity: number | null, readAt = READ_AT) {
  return { platform_quantity: platformQuantity, target_quantity: 4, result: "matched", read_at: readAt };
}

function lastPublish(result: string) {
  return {
    target_quantity: 4,
    platform_quantity: result === "confirmed" ? 4 : null,
    result,
    error_code: result === "failed" ? "PLATFORM_REJECTED" : null,
    published_at: "2026-12-28T01:10:00.000000Z",
  };
}

/** TikTok Shop 一格（配额 4）的平台上；`modes` 给连接模式。 */
function tiktokReading(extra: Record<string, unknown>, modes: { tiktok?: string | null } = {}) {
  const overview = parse(
    [item("DEMO-TEE-BLK-M", { channels: [cell(TIKTOK, "tiktok_shop", { quota: 4, ...extra })] })],
    modes,
  );
  const index = overview.columns.findIndex((column) => column.channelId === TIKTOK);
  const column = overview.columns[index];
  const target = firstRow(overview).channels[index];
  if (column === undefined || target === undefined) throw new Error("没有 TikTok Shop 一格");
  return platformReading(column.mode, target);
}

describe("platformReading", () => {
  const unread = { quantity: null, readAt: null, differs: false, notSent: false };

  it("人工模式：读过、写过没写成也写减号，两个都不标", () => {
    const extra = { last_read: lastRead(9), last_publish: lastPublish("failed") };
    expect(tiktokReading(extra, { tiktok: "manual" })).toEqual(unread);
  });

  it("connection_mode 为空：写减号，两个都不标", () => {
    const extra = { last_read: lastRead(9), last_publish: lastPublish("unknown") };
    expect(tiktokReading(extra, { tiktok: null })).toEqual(unread);
  });

  it("自动模式没读过：写减号", () => {
    expect(tiktokReading({})).toEqual(unread);
    expect(tiktokReading({ last_read: lastRead(null) })).toEqual(unread);
  });

  it("读到的数与配额相等：只写数与时间", () => {
    expect(tiktokReading({ last_read: lastRead(4), last_publish: lastPublish("confirmed") })).toEqual({
      quantity: 4,
      readAt: READ_AT,
      differs: false,
      notSent: false,
    });
  });

  it("读到的数与配额不等：标不一样", () => {
    expect(tiktokReading({ last_read: lastRead(8), last_publish: lastPublish("confirmed") })).toEqual({
      quantity: 8,
      readAt: READ_AT,
      differs: true,
      notSent: false,
    });
  });

  it("最近一次写平台没写成：标没写成；没读过照样标", () => {
    expect(tiktokReading({ last_read: lastRead(4), last_publish: lastPublish("failed") })).toMatchObject({
      quantity: 4,
      differs: false,
      notSent: true,
    });
    expect(tiktokReading({ last_publish: lastPublish("failed") })).toEqual({ ...unread, notSent: true });
  });

  it("结果未知也算没写成；不支持与平台自己管也不是 confirmed", () => {
    for (const result of ["unknown", "unsupported", "platform_controlled"]) {
      expect(tiktokReading({ last_read: lastRead(4), last_publish: lastPublish(result) }).notSent).toBe(true);
    }
  });

  it("两个都有时都标", () => {
    expect(tiktokReading({ last_read: lastRead(10), last_publish: lastPublish("unknown") })).toEqual({
      quantity: 10,
      readAt: READ_AT,
      differs: true,
      notSent: true,
    });
  });

  it("断开之后仍是自动模式的照标", () => {
    const disconnected = poolsData();
    for (const channel of disconnected.items[0]?.channels ?? []) channel.connection_status = "disconnected";
    const pools = readPools(disconnected);
    const info = pools?.[0];
    if (info === undefined) throw new Error("样例池没解析出来");
    const extra = { last_read: lastRead(8), last_publish: lastPublish("failed") };
    const overview = readOverview(
      overviewData([item("DEMO-TEE-BLK-M", { channels: [cell(TIKTOK, "tiktok_shop", { quota: 4, ...extra })] })]),
      info,
    );
    const index = overview?.columns.findIndex((column) => column.channelId === TIKTOK) ?? -1;
    const column = overview?.columns[index];
    const target = overview?.rows[0]?.channels[index];
    if (column === undefined || target === undefined) throw new Error("没有 TikTok Shop 一格");
    expect(platformReading(column.mode, target)).toMatchObject({ quantity: 8, differs: true, notSent: true });
  });
});

describe("readAtShort", () => {
  // 读取时间是马来西亚时间 2026-12-28 09:15:02。
  it("与读取时间同一天只写时分（按马来西亚时间）", () => {
    expect(readAtShort("2026-12-28T01:12:40.000000Z", AS_OF)).toBe("09:12");
    // UTC 还是前一天，马来西亚已经是 12-28 00:30。
    expect(readAtShort("2026-12-27T16:30:00Z", AS_OF)).toBe("00:30");
    expect(readAtShort("2026-12-28T08:05:00+08:00", AS_OF)).toBe("08:05");
  });

  it("不是同一天写月日与时分", () => {
    // UTC 与读取时间同一天，马来西亚是前一天 23:59。
    expect(readAtShort("2026-12-27T15:59:00Z", AS_OF)).toBe("12-27 23:59");
    expect(readAtShort("2026-11-30T02:00:00Z", AS_OF)).toBe("11-30 10:00");
  });

  it("读到的时间不合格式为 null；读取时间不合格式时写月日与时分", () => {
    expect(readAtShort("yesterday", AS_OF)).toBeNull();
    expect(readAtShort("2026-12-28T01:12:40Z", "bad")).toBe("12-28 09:12");
  });
});

describe("站内链接", () => {
  it("期初导入与人工核对", () => {
    expect(openingImportHref()).toBe("/admin/stock-imports/new");
    expect(manualChecksHref()).toBe("/admin/manual-checks");
  });

  it("平台商品按 SKU 过滤，给了入口再按入口；不带状态与表单", () => {
    expect(skuListingsHref("sku_01JFZ8M3Q7K2V9T4X6B0C5D1EA")).toBe("/admin/listings?sku_id=sku_01JFZ8M3Q7K2V9T4X6B0C5D1EA");
    expect(skuListingsHref("sku_01JFZ8M3Q7K2V9T4X6B0C5D1EA", SHOPEE)).toBe(
      `/admin/listings?channel_id=${SHOPEE}&sku_id=sku_01JFZ8M3Q7K2V9T4X6B0C5D1EA`,
    );
  });
});

// ======================================================================================
// 单个 SKU 的配额页
// ======================================================================================

// 样例 SKU 就是契约 §3.1 例子一第 5 步之后：可用 22、S = 2、Q[shp] = 8、Q[tts] = 4、已售未扣都是 0，F = 8。
const SKU_ID = "sku_DEMO-TEE-BLK-M";

function sku(extra: Record<string, unknown> = {}, modes: { shopee?: string | null; tiktok?: string | null } = {}) {
  const result = readSku(overviewData([item("DEMO-TEE-BLK-M", extra)]), pool(modes), SKU_ID);
  if (result?.kind !== "ok") throw new Error("样例 SKU 没解析出来");
  return result.sku;
}

/** 两个入口的数：Shopee 在前（按 channel_id 排）。 */
function channels(shopee: Record<string, unknown>, tiktok: Record<string, unknown> = { quota: 4 }) {
  return [cell(SHOPEE, "shopee", { quota: 8, manual_confirmed_quota: 8, ...shopee }), cell(TIKTOK, "tiktok_shop", tiktok)];
}

function fill(
  base: SkuAllocation,
  values: { safety?: string; shopee?: string; tiktok?: string; reason?: string } = {},
): AllocationForm {
  const form = formFromSku(base);
  return {
    safetyStock: values.safety ?? form.safetyStock,
    quotas: {
      ...form.quotas,
      ...(values.shopee === undefined ? {} : { [SHOPEE]: values.shopee }),
      ...(values.tiktok === undefined ? {} : { [TIKTOK]: values.tiktok }),
    },
    reason: values.reason ?? "Shopee 周末活动，多放一些",
  };
}

function readyBody(base: SkuAllocation, form: AllocationForm): AllocationBody {
  const result = buildAllocationBody(base, form);
  if (result.kind !== "ready") throw new Error(`没拼出正文：${result.kind}`);
  return result.body;
}

function business(code: string, details: unknown = null, status = 409): Answer {
  return {
    kind: "business",
    status,
    error: { code, message: "rejected", retryable: false, details },
    requestId: "req_b",
    replayed: false,
  };
}

function success(replayed = false): Answer {
  return { kind: "success", status: 200, data: {}, requestId: "req_s", replayed };
}

function counterIds(): IdSource {
  let n = 0;
  return {
    key: () => {
      n += 1;
      return `adm:KEY${String(n)}`;
    },
    ref: () => "unused",
  };
}

describe("读这一个 SKU", () => {
  it("用 sku_ids 只读这一个，不带 after 与 limit", () => {
    expect(skuOverviewPath(POOL_ID, SKU_ID)).toBe(`${POOLS_PATH}/${POOL_ID}/stock-overview?sku_ids=${SKU_ID}`);
    expect(skuPagePath(SKU_ID)).toBe(`/admin/stock/${SKU_ID}`);
  });

  it("回答里有这一行：带上池、读取时间与列", () => {
    const found = sku();
    expect(found.poolId).toBe(POOL_ID);
    expect(found.asOf).toBe(AS_OF);
    expect(found.columns.map((c) => c.channelId)).toEqual([SHOPEE, TIKTOK]);
    expect(found.row).toMatchObject({ skuCode: "DEMO-TEE-BLK-M", allocationVersion: 4, unallocated: 8 });
  });

  it("回答里没有这一行：不存在或还没有记录；形状不对为 null", () => {
    expect(readSku(overviewData([]), pool(), SKU_ID)).toEqual({ kind: "notFound" });
    expect(readSku(overviewData([item("OTHER")]), pool(), SKU_ID)).toEqual({ kind: "notFound" });
    expect(readSku({ items: "x" }, pool(), SKU_ID)).toBeNull();
  });

  it("fetchSku：先读池再读这一个；没有这一行、sku_id 形状不对都算不存在", async () => {
    const urls: string[] = [];
    const found = await fetchSku(SKU_ID, { fetch: fakeFetch([ok(poolsData()), ok(overviewData([item("DEMO-TEE-BLK-M")]))], urls) });
    expect(urls).toEqual([POOLS_PATH, skuOverviewPath(POOL_ID, SKU_ID)]);
    expect(found.kind).toBe("ok");

    const empty = await fetchSku(SKU_ID, { fetch: fakeFetch([ok(poolsData()), ok(overviewData([]))], []) });
    expect(empty).toEqual({ kind: "notFound" });

    const badId = {
      status: 422,
      body: {
        error: { code: "INVALID_REQUEST", message: "invalid sku_ids parameter", retryable: false, details: { parameter: "sku_ids" } },
        request_id: "req_422",
      },
    };
    const invalid = await fetchSku("bad,id", { fetch: fakeFetch([ok(poolsData()), badId], []) });
    expect(invalid).toEqual({ kind: "notFound" });

    const noPool = await fetchSku(SKU_ID, { fetch: fakeFetch([ok({ items: [] })], []) });
    expect(noPool).toEqual({ kind: "notFound" });
  });

  it("读失败写“没有读到这个 SKU”，中英各一份", async () => {
    const failed = await fetchSku(SKU_ID, { fetch: fakeFetch(["network"], []) });
    expect(failed).toEqual({ kind: "failed", text: skuNotLoadedText(NETWORK_ERROR_TEXT), requestId: null });
    expect(skuNotLoadedText(SERVICE_UNAVAILABLE)).toEqual({
      zh: "服务暂时不可用，没有读到这个 SKU",
      en: "Service unavailable. This SKU was not loaded.",
    });
  });

  it("SKU 的状态中英各一份", () => {
    expect(skuStatusText("active")).toEqual({ zh: "启用", en: "Active" });
    expect(skuStatusText("inactive")).toEqual({ zh: "停用", en: "Inactive" });
    expect(skuStatusText("odd")).toEqual({ zh: "odd", en: "odd" });
  });

  it("只有左键、不带修饰键的点击由页面跳转", () => {
    const plain = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
    expect(isPlainClick(plain)).toBe(true);
    expect(isPlainClick({ ...plain, ctrlKey: true })).toBe(false);
    expect(isPlainClick({ ...plain, button: 1 })).toBe(false);
  });
});

// --- 格式检查 ---

describe("parseQuantity 与 reasonProblem", () => {
  it("数字是 0 到 1000000 的整数，可带首尾空白", () => {
    expect(parseQuantity("0")).toBe(0);
    expect(parseQuantity(" 14 ")).toBe(14);
    expect(parseQuantity(String(QUANTITY_MAX))).toBe(1_000_000);
    for (const bad of ["", " ", "-3", "1.5", "1e3", "abc", "1000001", "12345678", "+5", "１４"]) {
      expect(parseQuantity(bad)).toBeNull();
    }
  });

  it("原因必填、去首尾空白后最多 500 个字、不含控制字符", () => {
    expect(reasonProblem("")).toBe("required");
    expect(reasonProblem("   ")).toBe("required");
    expect(reasonProblem("首次分配")).toBeNull();
    expect(reasonProblem("字".repeat(500))).toBeNull();
    expect(reasonProblem(` ${"字".repeat(500)} `)).toBeNull();
    expect(reasonProblem("字".repeat(501))).toBe("tooLong");
    expect(reasonProblem("a\tb")).toBe("control");
    expect(reasonProblemText("required")).toEqual({ zh: "请填原因", en: "Enter a reason." });
  });
});

// --- 改配额的正文 ---

describe("buildAllocationBody", () => {
  it("只含改了的入口，带 expected_quota（读到的配额）与 expected_version；没改安全库存时不带 safety_stock", () => {
    const base = sku();
    const body = readyBody(base, fill(base, { shopee: "14", reason: "  Shopee 周末活动，多放一些 " }));
    expect(body).toStrictEqual({
      pool_id: POOL_ID,
      sku_id: SKU_ID,
      expected_version: 4,
      quotas: [{ channel_id: SHOPEE, expected_quota: 8, quota: 14 }],
      reason: "Shopee 周末活动，多放一些",
    });
  });

  it("只改安全库存时不带 quotas", () => {
    const base = sku();
    const body = readyBody(base, fill(base, { safety: "5" }));
    expect(body).toStrictEqual({
      pool_id: POOL_ID,
      sku_id: SKU_ID,
      expected_version: 4,
      safety_stock: 5,
      reason: "Shopee 周末活动，多放一些",
    });
    expect("quotas" in body).toBe(false);
  });

  it("两个入口都改、连同安全库存：入口按 channel_id 排", () => {
    const base = sku();
    const body = readyBody(base, fill(base, { safety: "3", shopee: "10", tiktok: "0" }));
    expect(body.safety_stock).toBe(3);
    expect(body.quotas).toEqual([
      { channel_id: SHOPEE, expected_quota: 8, quota: 10 },
      { channel_id: TIKTOK, expected_quota: 4, quota: 0 },
    ]);
  });

  it("一个数都没改：没有改动，不提交（不看原因）；填的数只多了空白也算没改", () => {
    const base = sku();
    expect(buildAllocationBody(base, fill(base))).toEqual({ kind: "noChange" });
    expect(buildAllocationBody(base, fill(base, { reason: "" }))).toEqual({ kind: "noChange" });
    expect(buildAllocationBody(base, fill(base, { shopee: " 8 ", safety: "2 " }))).toEqual({ kind: "noChange" });
  });

  it("数字不合格式：不提交，标出是哪一项；原因的错误一起给", () => {
    const base = sku();
    const result = buildAllocationBody(base, fill(base, { shopee: "-3", reason: "" }));
    expect(result).toEqual({ kind: "invalid", errors: { safetyStock: false, quotas: [SHOPEE], reason: "required" } });
    const safety = buildAllocationBody(base, fill(base, { safety: "1.5" }));
    expect(safety).toEqual({ kind: "invalid", errors: { safetyStock: true, quotas: [], reason: null } });
  });

  it("有改动而原因不合格：不提交", () => {
    const base = sku();
    expect(buildAllocationBody(base, fill(base, { shopee: "14", reason: "  " }))).toEqual({
      kind: "invalid",
      errors: { safetyStock: false, quotas: [], reason: "required" },
    });
    expect(buildAllocationBody(base, fill(base, { shopee: "14", reason: "x".repeat(501) }))).toMatchObject({
      kind: "invalid",
      errors: { reason: "tooLong" },
    });
  });
});

// --- 未分配的预览 ---

describe("previewUnallocated", () => {
  it("没改时等于读到的未分配", () => {
    const base = sku();
    expect(previewUnallocated(base, fill(base)).unallocated).toBe(8);
  });

  it("契约 §3.1 例子一第 6 步：Q[shp] 改为 14，未分配 22−2−18−0 = 2", () => {
    const base = sku();
    const preview = previewUnallocated(base, fill(base, { shopee: "14" }));
    expect(preview).toEqual({
      available: 22,
      safetyStock: 2,
      quotaTotal: 18,
      pendingTotal: 0,
      unallocated: 2,
      current: 8,
      overAllocated: false,
      hint: { kind: "none" },
    });
    expect(previewHintText(preview.hint)).toBeNull();
  });

  it("第 6′ 步：改为 17，未分配 −1，变红标超额，写少加 1 件", () => {
    const base = sku();
    const preview = previewUnallocated(base, fill(base, { shopee: "17" }));
    expect(preview.unallocated).toBe(-1);
    expect(preview.overAllocated).toBe(true);
    expect(preview.hint).toEqual({ kind: "addLess", count: 1 });
    expect(previewHintText(preview.hint)).toEqual({
      zh: "分得太多了：少加 1 件，或先补货。",
      en: "Too much allocated. Add 1 less, or restock first.",
    });
  });

  it("只提高安全库存或只减配额时为负也不写少加几件（契约 3.1 只在有配额增加时才拒）", () => {
    const base = sku();
    const safetyOnly = previewUnallocated(base, fill(base, { safety: "20" }));
    expect(safetyOnly.unallocated).toBe(-10);
    expect(safetyOnly.overAllocated).toBe(true);
    expect(safetyOnly.hint).toEqual({ kind: "none" });

    const over = sku({ available: 2, unallocated: -10 });
    const decrease = previewUnallocated(over, fill(over, { shopee: "5" }));
    expect(decrease.unallocated).toBe(2 - 2 - 9 - 0);
    expect(decrease.hint).toEqual({ kind: "none" });
  });

  it("少加的件数不超过加了的件数", () => {
    const base = sku();
    // 22 − 15 − 13 − 0 = −6，但只加了 1 件：少加 1 件（一件都不加就不判）。
    const preview = previewUnallocated(base, fill(base, { safety: "15", shopee: "9" }));
    expect(preview.unallocated).toBe(-6);
    expect(preview.hint).toEqual({ kind: "addLess", count: 1 });
  });

  it("现在本来就超额时有配额增加：改写现在已经超额，不写少加几件", () => {
    const over = sku({ available: 2, unallocated: -12 });
    const preview = previewUnallocated(over, fill(over, { tiktok: "5" }));
    expect(preview.unallocated).toBe(-13);
    expect(preview.hint).toEqual({ kind: "alreadyOver" });
    expect(previewHintText(preview.hint)).toEqual({
      zh: "现在已经超额，不能再加配额。",
      en: "Already over-allocated. You cannot add quota now.",
    });
  });

  it("填得不合格式的项按读到的数算", () => {
    const base = sku();
    expect(previewUnallocated(base, fill(base, { shopee: "abc", safety: "" })).unallocated).toBe(8);
  });

  it("已售未扣算进去", () => {
    const base = sku({ channels: channels({ pending: 2 }) });
    expect(previewUnallocated(base, fill(base)).pendingTotal).toBe(2);
    expect(previewUnallocated(base, fill(base)).unallocated).toBe(22 - 2 - 12 - 2);
  });
});

// --- 两种冲突 ---

describe("两种冲突", () => {
  // 页面上读到的：Shopee 8、已售未扣 0。平台刚卖出 2 件：Shopee 6、已售未扣 2。
  const before = sku();
  const afterSale = sku({ channels: channels({ quota: 6, manual_confirmed_quota: 6, pending: 2 }), unallocated: 8 });

  it("只认 VERSION_CONFLICT 与 QUOTA_CHANGED", () => {
    expect(conflictCode(business("VERSION_CONFLICT", { current_version: 5 }))).toBe("VERSION_CONFLICT");
    expect(conflictCode(business("QUOTA_CHANGED", { quotas: [{ channel_id: SHOPEE, quota: 6 }] }))).toBe("QUOTA_CHANGED");
    expect(conflictCode(business("NO_ACTIVE_LISTING"))).toBeNull();
    expect(conflictCode(success())).toBeNull();
  });

  it("重读后哪些数变了，新旧并排", () => {
    const diff = conflictDiff(before, afterSale);
    expect(diff.safetyStock).toEqual({ before: 2, now: 2, changed: false });
    expect(channelDiff(diff, SHOPEE)).toEqual({
      channelId: SHOPEE,
      quota: { before: 8, now: 6, changed: true },
      pending: { before: 0, now: 2, changed: true },
    });
    expect(channelDiff(diff, TIKTOK)).toEqual({
      channelId: TIKTOK,
      quota: { before: 4, now: 4, changed: false },
      pending: { before: 0, now: 0, changed: false },
    });
    expect(wasText(8, 0)).toEqual({ zh: "原来 8，已售未扣 0", en: "Was 8; sold, not yet deducted 0" });
    expect(nowText(6, 2)).toEqual({ zh: "现在 6，已售未扣 2", en: "Now 6; sold, not yet deducted 2" });
    expect(wasText(2, null)).toEqual({ zh: "原来 2", en: "Was 2" });
  });

  it("管理员改过的项与原因保留，没动过的项换成新读到的数", () => {
    // 别的管理员把安全库存改成 5、TikTok 改成 3（VERSION_CONFLICT）。
    const afterAdmin = sku({ safety_stock: 5, allocation_version: 5, channels: channels({}, { quota: 3 }) });
    const form = fill(before, { shopee: "14", reason: "周末活动" });
    expect(mergeForm(before, afterAdmin, form)).toEqual({
      safetyStock: "5",
      quotas: { [SHOPEE]: "14", [TIKTOK]: "3" },
      reason: "周末活动",
    });
    // 填得不合格式的也算改过，留着让管理员改。
    expect(mergeForm(before, afterAdmin, fill(before, { tiktok: "x" })).quotas[TIKTOK]).toBe("x");
  });

  it("再交时 expected_version 与 expected_quota 取新读到的值", () => {
    const merged = mergeForm(before, afterSale, fill(before, { shopee: "14" }));
    const body = readyBody(afterSale, merged);
    expect(body.expected_version).toBe(4);
    expect(body.quotas).toEqual([{ channel_id: SHOPEE, expected_quota: 6, quota: 14 }]);

    const bumped = sku({ allocation_version: 7, channels: channels({ quota: 6, manual_confirmed_quota: 6 }) });
    const again = readyBody(bumped, mergeForm(before, bumped, fill(before, { shopee: "14" })));
    expect(again.expected_version).toBe(7);
    expect(again.quotas?.[0]?.expected_quota).toBe(6);
  });

  it("填的数正好等于新数的项不再提交；全都相等时按没有改动处理", () => {
    const typedNew = mergeForm(before, afterSale, fill(before, { shopee: "6" }));
    expect(typedNew.quotas[SHOPEE]).toBe("6");
    expect(buildAllocationBody(afterSale, typedNew)).toEqual({ kind: "noChange" });

    const withTiktok = mergeForm(before, afterSale, fill(before, { shopee: "6", tiktok: "5" }));
    expect(readyBody(afterSale, withTiktok).quotas).toEqual([{ channel_id: TIKTOK, expected_quota: 4, quota: 5 }]);
  });

  it("冲突是确定的业务结果：确认后再交用新的提交键", () => {
    const ids = counterIds();
    const opened = open({ refKind: null, sameKeyOnly: false }, ids);
    const sent = submit(opened);
    const answered = receive(sent, business("QUOTA_CHANGED", { quotas: [{ channel_id: SHOPEE, quota: 6 }] }), ids);
    expect(answered.phase).toBe("editing");
    expect(answered.key).not.toBe(sent.key);
    expect(resendsSentBody(answered)).toBe(false);
  });

  it("页面状态：自动重读期间与重读失败时不许提交；重读到之后新旧并排、按钮可点", () => {
    const shown: SkuPageState = skuPageReducer(INITIAL_SKU_PAGE, {
      type: "arrived",
      seq: 1,
      result: { kind: "ok", sku: before },
    });
    const edited = skuPageReducer(shown, { type: "edit", form: fill(before, { shopee: "14" }) });
    const body = readyBody(before, edited.form ?? fill(before));
    const conflicted = skuPageReducer(edited, {
      type: "answer",
      answer: business("QUOTA_CHANGED", { quotas: [{ channel_id: SHOPEE, quota: 6 }] }),
      body,
    });
    const rereading = skuPageReducer(conflicted, { type: "read", seq: 2, purpose: "conflict", formLocked: false });
    expect(saveBlocked(rereading)).toBe(true);
    expect(rereading.outcome).toEqual({ kind: "conflict", code: "QUOTA_CHANGED", stage: { kind: "rereading" } });

    // 重读失败：表单留着，不许提交，给重试。
    const failure = { kind: "failed" as const, text: skuNotLoadedText(SERVICE_UNAVAILABLE), requestId: "req_f" };
    const failed = skuPageReducer(rereading, { type: "arrived", seq: 2, result: failure });
    expect(failed.status).toEqual({ kind: "ok" });
    expect(failed.form?.quotas[SHOPEE]).toBe("14");
    expect(saveBlocked(failed)).toBe(true);
    if (failed.outcome.kind !== "conflict") throw new Error("应是冲突");
    expect(conflictNotice(failed.outcome.code, failed.outcome.stage)).toMatchObject({
      kind: "error",
      retry: true,
      requestId: "req_f",
    });

    // 重试读到了。
    const retried = skuPageReducer(failed, { type: "read", seq: 3, purpose: "conflict", formLocked: false });
    const ready = skuPageReducer(retried, { type: "arrived", seq: 3, result: { kind: "ok", sku: afterSale } });
    expect(saveBlocked(ready)).toBe(false);
    expect(readyConflict(ready)).toEqual(conflictDiff(before, afterSale));
    expect(ready.sku).toBe(afterSale);
    expect(ready.form).toEqual({ ...fill(afterSale, { shopee: "14" }), reason: "Shopee 周末活动，多放一些" });
    if (ready.outcome.kind !== "conflict") throw new Error("应是冲突");
    expect(conflictNotice(ready.outcome.code, ready.outcome.stage)).toMatchObject({
      kind: "warning",
      title: { zh: "页面上看到的配额已被平台订单改过" },
      retry: false,
    });

    // 迟到的回答丢掉。
    expect(skuPageReducer(ready, { type: "arrived", seq: 2, result: failure })).toBe(ready);
  });
});

// --- 其余被拒 ---

describe("rejectionNotice", () => {
  const base = sku();

  it("ALLOCATION_EXCEEDS_UNALLOCATED 列出 details 的五个数", () => {
    const details = { available: 22, safety_stock: 2, quota_total: 21, pending_total: 0, unallocated: -1 };
    const answer = business("ALLOCATION_EXCEEDS_UNALLOCATED", details);
    if (answer.kind !== "business") throw new Error("样例不对");
    const notice = rejectionNotice(answer.error, base, "req_x");
    expect(notice.title).toEqual({ zh: "加了之后未分配会小于 0", en: "This would take unallocated stock below 0" });
    expect(notice.detail).toEqual({
      zh: "少加一些，或先补货。服务器当时的数：",
      en: "Add less, or restock first. Numbers on the server at that time:",
    });
    expect(notice.figures).toEqual([
      { label: { zh: "可用", en: "Available" }, value: 22 },
      { label: { zh: "安全库存", en: "Safety stock" }, value: 2 },
      { label: { zh: "配额合计", en: "Total quota" }, value: 21 },
      { label: { zh: "已售未扣合计", en: "Total sold, not yet deducted" }, value: 0 },
      { label: { zh: "未分配", en: "Unallocated" }, value: -1 },
    ]);
    expect(notice.requestId).toBe("req_x");
  });

  it("NO_ACTIVE_LISTING 按 channel_id 写出平台与下一步", () => {
    const answer = business("NO_ACTIVE_LISTING", { channel_id: SHOPEE });
    if (answer.kind !== "business") throw new Error("样例不对");
    const notice = rejectionNotice(answer.error, base, null);
    expect(notice.title).toEqual({
      zh: "这个 SKU 在 Shopee 上没有生效的平台商品",
      en: "This SKU has no active platform listing on Shopee",
    });
    expect(notice.detail).toEqual({
      zh: "先到平台商品页挂上，再加配额。",
      en: "Link one on the Platform listings page first, then add quota.",
    });
  });

  it("MANUAL_CHECK_OVERDUE 按 channel_id 写出平台与下一步", () => {
    const answer = business("MANUAL_CHECK_OVERDUE", { channel_id: TIKTOK });
    if (answer.kind !== "business") throw new Error("样例不对");
    const notice = rejectionNotice(answer.error, base, null);
    expect(notice.title).toEqual({ zh: "TikTok Shop 的人工核对已逾期", en: "The TikTok Shop manual check is overdue" });
    expect(notice.detail).toEqual({
      zh: "先到人工核对页补上核对；补上之前，不能给别的平台加配额。",
      en: "Record it on the Manual check page first. Until then, you cannot add quota on other platforms.",
    });
  });

  it("NO_ACTIVE_LISTING 链到平台商品页（按 details 的入口与这个 SKU 过滤），MANUAL_CHECK_OVERDUE 链到人工核对页", () => {
    const noListing = business("NO_ACTIVE_LISTING", { channel_id: SHOPEE });
    if (noListing.kind !== "business") throw new Error("样例不对");
    expect(rejectionNotice(noListing.error, base, null).link).toEqual({
      href: `/admin/listings?channel_id=${SHOPEE}&sku_id=${SKU_ID}`,
      label: { zh: "去平台商品页", en: "Go to platform listings" },
    });
    const bare = business("NO_ACTIVE_LISTING");
    if (bare.kind !== "business") throw new Error("样例不对");
    expect(rejectionNotice(bare.error, base, null).link?.href).toBe(`/admin/listings?sku_id=${SKU_ID}`);
    const overdue = business("MANUAL_CHECK_OVERDUE", { channel_id: TIKTOK });
    if (overdue.kind !== "business") throw new Error("样例不对");
    expect(rejectionNotice(overdue.error, base, null).link).toEqual({
      href: "/admin/manual-checks",
      label: { zh: "去做人工核对", en: "Go to manual check" },
    });
  });

  it("不在列里的入口显示 channel_id 原文；没有 channel_id 时用 errorText", () => {
    const unknown = business("NO_ACTIVE_LISTING", { channel_id: "chn_X" });
    if (unknown.kind !== "business") throw new Error("样例不对");
    expect(rejectionNotice(unknown.error, base, null).title.en).toBe("This SKU has no active platform listing on chn_X");
    const bare = business("MANUAL_CHECK_OVERDUE");
    if (bare.kind !== "business") throw new Error("样例不对");
    expect(rejectionNotice(bare.error, base, null).title).toEqual(errorText("MANUAL_CHECK_OVERDUE"));
  });

  it("其余的码用 errorText；422 附上 message 与 details 原文", () => {
    const conflict = business("IDEMPOTENCY_CONFLICT");
    if (conflict.kind !== "business") throw new Error("样例不对");
    expect(rejectionNotice(conflict.error, base, "req_i")).toEqual({
      title: errorText("IDEMPOTENCY_CONFLICT"),
      detail: null,
      figures: [],
      requestId: "req_i",
    });
    const invalid = business("INVALID_REQUEST", { field: "reason" }, 422);
    if (invalid.kind !== "business") throw new Error("样例不对");
    expect(rejectionNotice(invalid.error, base, null).detail).toEqual({
      zh: 'rejected {"field":"reason"}',
      en: 'rejected {"field":"reason"}',
    });
  });
});

// --- 一次提交的结果 ---

describe("answerOutcome 与 resendsSentBody", () => {
  const base = sku();
  const body = readyBody(base, fill(base, { shopee: "14" }));

  it("成功：记下这次改了配额的入口与是否重放", () => {
    expect(answerOutcome(success(), base, body)).toEqual({ kind: "saved", channelIds: [SHOPEE], replayed: false });
    expect(answerOutcome(success(true), base, readyBody(base, fill(base, { safety: "3" })))).toEqual({
      kind: "saved",
      channelIds: [],
      replayed: true,
    });
  });

  it("确定未生效、会话类拒绝写原因；结果未知看提交键的阶段", () => {
    const unavailable: Answer = {
      kind: "notApplied",
      status: 503,
      code: "UNAVAILABLE",
      error: null,
      requestId: "req_u",
      retryAfterSeconds: null,
    };
    expect(answerOutcome(unavailable, base, body)).toEqual({ kind: "notice", text: errorText("UNAVAILABLE"), requestId: "req_u" });
    const expired: Answer = { kind: "session", status: 401, detail: "not_authenticated", requestId: null };
    expect(answerOutcome(expired, base, body)).toEqual({ kind: "notice", text: errorText("not_authenticated"), requestId: null });
    const lost: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };
    expect(answerOutcome(lost, base, body)).toBe(NO_OUTCOME);
  });

  it("确定未生效与结果未知之后、表单没改过：同一个键再发同一份正文；改过就不再用", () => {
    const ids = counterIds();
    const sent = submit(open({ refKind: null, sameKeyOnly: false }, ids));
    const lost = receive(sent, { kind: "unknown", status: null, reason: "timeout", requestId: null }, ids);
    expect(resendsSentBody(lost)).toBe(true);
    const notApplied = receive(sent, {
      kind: "notApplied",
      status: 429,
      code: "RATE_LIMITED",
      error: null,
      requestId: null,
      retryAfterSeconds: null,
    }, ids);
    expect(resendsSentBody(notApplied)).toBe(true);
    expect(resendsSentBody(edit(notApplied, ids))).toBe(false);
    expect(resendsSentBody(open({ refKind: null, sameKeyOnly: false }, ids))).toBe(false);
  });

  it("保存成功后读回：表单换成新数、原因清空，提示留着", () => {
    const shown = skuPageReducer(INITIAL_SKU_PAGE, { type: "arrived", seq: 1, result: { kind: "ok", sku: base } });
    const saved = skuPageReducer(shown, { type: "answer", answer: success(), body });
    const reading = skuPageReducer(saved, { type: "read", seq: 2, purpose: "saved", formLocked: false });
    const after = sku({ allocation_version: 5, channels: channels({ quota: 14 }) });
    const done = skuPageReducer(reading, { type: "arrived", seq: 2, result: { kind: "ok", sku: after } });
    expect(done.form).toEqual({ safetyStock: "2", quotas: { [SHOPEE]: "14", [TIKTOK]: "4" }, reason: "" });
    expect(done.outcome).toEqual({ kind: "saved", channelIds: [SHOPEE], replayed: false });
  });

  it("点重新读取：没动过的项换成新数，改过的与原因留着；表单锁着时不动表单", () => {
    const shown = skuPageReducer(INITIAL_SKU_PAGE, { type: "arrived", seq: 1, result: { kind: "ok", sku: base } });
    const edited = skuPageReducer(shown, { type: "edit", form: fill(base, { shopee: "14", reason: "r" }) });
    const after = sku({ channels: channels({}, { quota: 3 }) });
    const reloaded = skuPageReducer(skuPageReducer(edited, { type: "read", seq: 2, purpose: "reload", formLocked: false }), {
      type: "arrived",
      seq: 2,
      result: { kind: "ok", sku: after },
    });
    expect(reloaded.form).toEqual({ safetyStock: "2", quotas: { [SHOPEE]: "14", [TIKTOK]: "3" }, reason: "r" });
    const locked = skuPageReducer(skuPageReducer(edited, { type: "read", seq: 2, purpose: "reload", formLocked: true }), {
      type: "arrived",
      seq: 2,
      result: { kind: "ok", sku: after },
    });
    expect(locked.form).toBe(edited.form);
    expect(locked.sku).toBe(after);
  });

  it("两个平台那一块提交后重读：不冲掉改配额表单里没保存的内容，改配额的提示照旧", () => {
    const shown = skuPageReducer(INITIAL_SKU_PAGE, { type: "arrived", seq: 1, result: { kind: "ok", sku: base } });
    const saved = skuPageReducer(shown, { type: "answer", answer: success(), body });
    const edited = skuPageReducer(saved, { type: "edit", form: fill(base, { safety: "3", shopee: "14", reason: "r" }) });
    const reading = skuPageReducer(edited, { type: "read", seq: 2, purpose: "platform", formLocked: false });
    expect(reading.outcome).toBe(edited.outcome);
    // 确认已生效之后：Shopee 的配额没变、上次确认变了；TikTok Shop 的配额被订单改成 3。
    const after = sku({ channels: channels({ manual_confirmed_quota: 8 }, { quota: 3 }) });
    const done = skuPageReducer(reading, { type: "arrived", seq: 2, result: { kind: "ok", sku: after } });
    expect(done.form).toEqual({ safetyStock: "3", quotas: { [SHOPEE]: "14", [TIKTOK]: "3" }, reason: "r" });
    expect(done.sku).toBe(after);
    expect(done.outcome).toEqual({ kind: "saved", channelIds: [SHOPEE], replayed: false });
  });

  it("两个平台那一块的重读不清掉冲突的并排", () => {
    const shown = skuPageReducer(INITIAL_SKU_PAGE, { type: "arrived", seq: 1, result: { kind: "ok", sku: base } });
    const conflicted = skuPageReducer(shown, { type: "answer", answer: business("VERSION_CONFLICT"), body });
    expect(conflicted.outcome.kind).toBe("conflict");
    const reading = skuPageReducer(conflicted, { type: "read", seq: 2, purpose: "platform", formLocked: false });
    expect(reading.outcome).toBe(conflicted.outcome);
  });

  it("没有改动：写在按钮上面，一改就消失", () => {
    const shown = skuPageReducer(INITIAL_SKU_PAGE, { type: "arrived", seq: 1, result: { kind: "ok", sku: base } });
    const nothing = skuPageReducer(shown, { type: "noChange" });
    expect(nothing.outcome).toEqual({ kind: "noChange" });
    expect(skuPageReducer(nothing, { type: "edit", form: fill(base, { shopee: "9" }) }).outcome).toBe(NO_OUTCOME);
  });
});

// --- 保存成功后的提醒 ---

describe("manualReminders", () => {
  it("人工模式且读回后仍待生效的入口，每个一句、写出件数；自动模式不提醒", () => {
    // 读回：Shopee（人工）配额 14、确认过的是 8 → 待生效；TikTok（自动）改成 5。
    const after = sku({ channels: channels({ quota: 14, manual_confirmed_quota: 8 }, { quota: 5 }) });
    expect(manualReminders(after, [SHOPEE, TIKTOK])).toEqual([
      {
        zh: "Shopee 在人工模式：还要到卖家后台把库存改成 14。",
        en: "Shopee is in Manual mode. You still need to set the stock to 14 in Seller Centre.",
      },
    ]);
  });

  it("这次没改配额的入口、读回后已生效的入口都不提醒", () => {
    const after = sku({ channels: channels({ quota: 14, manual_confirmed_quota: 8 }, { quota: 5 }) });
    expect(manualReminders(after, [TIKTOK])).toEqual([]);
    expect(manualReminders(after, [])).toEqual([]);
    const confirmed = sku({ channels: channels({ quota: 14, manual_confirmed_quota: 14 }) });
    expect(manualReminders(confirmed, [SHOPEE])).toEqual([]);
  });

  it("两个入口都是人工模式：各写一句", () => {
    const after = sku(
      { channels: channels({ quota: 14, manual_confirmed_quota: 8 }, { quota: 5, manual_confirmed_quota: null }) },
      { tiktok: "manual" },
    );
    expect(manualReminders(after, [SHOPEE, TIKTOK]).map((text) => text.en)).toEqual([
      "Shopee is in Manual mode. You still need to set the stock to 14 in Seller Centre.",
      "TikTok Shop is in Manual mode. You still need to set the stock to 5 in Seller Centre.",
    ]);
  });
});

// --- 平台商品 ---

describe("平台商品", () => {
  function listing(extra: Record<string, unknown> = {}) {
    return {
      listing_id: "lst_1",
      channel_id: SHOPEE,
      platform_item_id: "20481516",
      platform_model_id: "7712",
      sku_id: SKU_ID,
      status: "active",
      version: 1,
      created_at: AS_OF,
      updated_at: AS_OF,
      ...extra,
    };
  }

  it("按 sku_id 读，limit 50", async () => {
    expect(skuListingsPath(SKU_ID, null)).toBe(`${LISTINGS_PATH}?sku_id=${SKU_ID}&limit=${String(PAGE_LIMIT)}`);
    const urls: string[] = [];
    const result = await fetchListings(SKU_ID, null, { fetch: fakeFetch([ok({ items: [listing()], next_cursor: null })], urls) });
    expect(urls).toEqual([skuListingsPath(SKU_ID, null)]);
    expect(result).toEqual({
      kind: "ok",
      items: [{ listingId: "lst_1", channelId: SHOPEE, platformItemId: "20481516", platformModelId: "7712", status: "active" }],
      nextCursor: null,
    });
  });

  it("形状不对为 null；读失败写没有读到列表", async () => {
    expect(readListings({ items: [listing({ platform_item_id: 5 })], next_cursor: null })).toBeNull();
    expect(readListings({ items: [] })).toBeNull();
    const failed = await fetchListings(SKU_ID, null, { fetch: fakeFetch(["network"], []) });
    expect(failed).toEqual({ kind: "failed", text: notLoadedText(NETWORK_ERROR_TEXT), requestId: null });
  });

  it("状态、规格 ID 与手机上那一行，中英各一份", () => {
    expect(listingStatusText("active")).toEqual({ zh: "生效", en: "Active" });
    expect(listingStatusText("inactive")).toEqual({ zh: "已解除", en: "Unlinked" });
    expect(modelIdText("7712")).toEqual({ zh: "7712", en: "7712" });
    expect(modelIdText("-")).toEqual({ zh: "无规格", en: "No variation" });
    const parsed = readListings({ items: [listing()], next_cursor: null });
    const first = parsed?.kind === "ok" ? parsed.items[0] : undefined;
    if (first === undefined) throw new Error("没解析出来");
    expect(listingIdsText(first)).toEqual({ zh: "商品 ID 20481516，规格 ID 7712", en: "Item ID 20481516, variation ID 7712" });
    expect(listingIdsText({ ...first, platformModelId: "-" })).toEqual({
      zh: "商品 ID 20481516，无规格",
      en: "Item ID 20481516, no variation",
    });
  });
});

// --- 配额变更记录 ---

describe("配额变更记录", () => {
  const base = sku();

  function change(changes: unknown, extra: Record<string, unknown> = {}) {
    return {
      id: 12,
      pool_id: POOL_ID,
      sku_id: SKU_ID,
      changes,
      reason: "分给 Shopee 前先收回",
      actor_ref: "adm_01JFA2K7Q9M4X8C3V6B1N5D0ET",
      actor_role: "stock_admin",
      request_id: "req_c",
      created_at: "2026-12-27T08:40:11.000000Z",
      ...extra,
    };
  }

  it("按池与 SKU 读，limit 50，带 after", () => {
    expect(allocationChangesPath(POOL_ID, SKU_ID, "12")).toBe(
      `${ALLOCATION_CHANGES_PATH}?pool_id=${POOL_ID}&sku_id=${SKU_ID}&limit=${String(PAGE_LIMIT)}&after=12`,
    );
  });

  it("changes 解析成改动前后的文字，中英各一份", () => {
    const [line] = changeLines({ quotas: { [TIKTOK]: { before: 5, after: 4 } } });
    if (line === undefined) throw new Error("没有行");
    expect(changeLineText(line, base)).toEqual({ zh: "TikTok Shop 配额 5 改为 4", en: "TikTok Shop quota 5 to 4" });
  });

  it("安全库存在前，入口按 channel_id 排", () => {
    const lines = changeLines({
      quotas: { [TIKTOK]: { before: 0, after: 5 }, [SHOPEE]: { before: 0, after: 10 } },
      safety_stock: { before: 2, after: 5 },
    });
    expect(lines.map((line) => changeLineText(line, base))).toEqual([
      { zh: "安全库存 2 改为 5", en: "Safety stock 2 to 5" },
      { zh: "Shopee 配额 0 改为 10", en: "Shopee quota 0 to 10" },
      { zh: "TikTok Shop 配额 0 改为 5", en: "TikTok Shop quota 0 to 5" },
    ]);
  });

  it("认不得的键与形状不对的值原样显示；不在列里的入口显示 channel_id", () => {
    const lines = changeLines({ note: "x", safety_stock: { before: "2" }, quotas: { chn_Z: { before: 1, after: 2 } } });
    expect(lines.map((line) => changeLineText(line, base).en)).toEqual([
      'safety_stock: {"before":"2"}',
      "chn_Z quota 1 to 2",
      'note: "x"',
    ]);
    expect(changeLines(null)).toEqual([]);
  });

  it("读一页：时间、改动、原因、操作人的账号 ID", async () => {
    const urls: string[] = [];
    const data = { items: [change({ quotas: { [TIKTOK]: { before: 5, after: 4 } } })], next_cursor: "12" };
    const result = await fetchChanges(POOL_ID, SKU_ID, null, { fetch: fakeFetch([ok(data)], urls) });
    expect(urls).toEqual([allocationChangesPath(POOL_ID, SKU_ID, null)]);
    expect(result).toEqual({
      kind: "ok",
      items: [
        {
          id: "12",
          createdAt: "2026-12-27T08:40:11.000000Z",
          lines: [{ kind: "quota", channelId: TIKTOK, before: 5, after: 4 }],
          reason: "分给 Shopee 前先收回",
          actorRef: "adm_01JFA2K7Q9M4X8C3V6B1N5D0ET",
        },
      ],
      nextCursor: "12",
    });
    expect(readChanges({ items: [change({}, { created_at: 5 })], next_cursor: null })).toBeNull();
    expect(reasonLineText("首次分配")).toEqual({ zh: "原因：首次分配", en: "Reason: 首次分配" });
  });

  it("翻页：只收最近一次的回答，算出下一页", () => {
    const first = initialList<string>();
    const shown = listArrived(first, 1, { kind: "ok", items: ["a"], nextCursor: "12" });
    expect(canNext(shown.pager)).toBe(true);
    const next = startListLoad<string>(goNext(shown.pager), 2);
    expect(next.view).toEqual({ kind: "loading" });
    expect(listArrived(next, 1, { kind: "ok", items: ["old"], nextCursor: null })).toBe(next);
    const done = listArrived(next, 2, { kind: "ok", items: ["b"], nextCursor: "12" });
    // 游标与这次发出的 after 相同：没有下一页。
    expect(canNext(done.pager)).toBe(false);
  });
});
