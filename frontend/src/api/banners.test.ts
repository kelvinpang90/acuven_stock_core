import { describe, expect, it } from "vitest";

import {
  ALERTS_BANNER,
  GO_CONNECTIONS,
  GO_MANUAL_CHECK,
  NO_BANNERS,
  PAUSED_BANNER,
  bannerArrived,
  bannerItems,
  bannerReadKey,
  bannerReads,
  fetchHasUnackedAlerts,
  fetchOverdueChannels,
  fetchPaused,
  hiddenBanner,
  overdueBannerText,
  overdueCandidates,
  overdueChannels,
  overduePath,
  readHasItems,
  readOverdue,
  unackedAlertsPath,
  type BannerValues,
} from "./banners";
import type { Connection } from "./connections";

// --- 小工具 ---

function connection(extra: Partial<Connection>): Connection {
  return {
    channelId: "ch_01",
    platform: "shopee",
    platformShopId: "123456",
    channelStatus: "active",
    mode: "manual",
    modeChangedAt: "2026-12-01T00:00:00.000000Z",
    takeoverAt: null,
    status: "not_connected",
    capabilities: {
      read_models: "unavailable",
      read_stock: "unavailable",
      write_stock: "unavailable",
      read_orders: "unavailable",
      webhook: "unavailable",
    },
    refreshExpiresAt: null,
    lastSyncedAt: null,
    inboxBacklog: 0,
    oldestPendingReceivedAt: null,
    ...extra,
  };
}

function rawConnection(channelId: string, platform: string, mode: string, channelStatus = "active") {
  return {
    channel_id: channelId,
    platform,
    platform_shop_id: "1",
    channel_status: channelStatus,
    mode,
    mode_changed_at: "2026-12-01T00:00:00.000000Z",
    takeover_at: null,
    status: "not_connected",
    capabilities: {
      read_models: "unavailable",
      read_stock: "unavailable",
      write_stock: "unavailable",
      read_orders: "unavailable",
      webhook: "unavailable",
    },
    refresh_expires_at: null,
    last_synced_at: null,
    inbox_backlog: 0,
    oldest_pending_received_at: null,
  };
}

function ok(data: unknown): Response {
  return new Response(JSON.stringify({ data, request_id: "r" }), { status: 200 });
}

function unavailable(): Response {
  return new Response(
    JSON.stringify({ error: { code: "UNAVAILABLE", message: "m", retryable: true, details: null }, request_id: "req_d" }),
    { status: 503 },
  );
}

const SHOPEE = { channelId: "ch_01", platform: "shopee" };
const TIKTOK = { channelId: "ch_02", platform: "tiktok_shop" };

const ALL: BannerValues = { alerts: true, overdue: [SHOPEE], paused: true };
const NONE: BannerValues = { alerts: false, overdue: [], paused: false };

// --- 什么时候读 ---

describe("什么时候读", () => {
  it("只换查询串不重读：路径一样、查询串不同，读的时机相同", () => {
    expect(bannerReadKey(true, "alerts", "/admin/alerts")).toBe(bannerReadKey(true, "alerts", "/admin/alerts"));
    // App 只把路径传进来；查询串（?acked=true）不进键。
    expect(bannerReadKey(true, "alerts", "/admin/alerts")).toBe("/admin/alerts");
  });

  it("切换页面重读：路径不同，键不同", () => {
    expect(bannerReadKey(true, "stock", "/admin/stock")).not.toBe(bannerReadKey(true, "alerts", "/admin/alerts"));
    expect(bannerReadKey(true, "stockSku", "/admin/stock/sku_1")).not.toBe(
      bannerReadKey(true, "stockSku", "/admin/stock/sku_2"),
    );
  });

  it("没有登录或在登录页不读", () => {
    expect(bannerReadKey(false, "stock", "/admin/stock")).toBeNull();
    expect(bannerReadKey(true, "login", "/admin/login")).toBeNull();
  });

  it("横条指向的那一页不读那一条", () => {
    expect(hiddenBanner("alerts")).toBe("alerts");
    expect(hiddenBanner("manualChecks")).toBe("manualCheck");
    expect(hiddenBanner("connections")).toBe("writePause");
    expect(hiddenBanner("stock")).toBeNull();
    expect(bannerReads("alerts")).toEqual({ alerts: false, manualCheck: true, writePause: true });
    expect(bannerReads("manualChecks")).toEqual({ alerts: true, manualCheck: false, writePause: true });
    expect(bannerReads("connections")).toEqual({ alerts: true, manualCheck: true, writePause: false });
    expect(bannerReads("stock")).toEqual({ alerts: true, manualCheck: true, writePause: true });
  });
});

// --- 三条各自的有与没有 ---

describe("显示哪几条", () => {
  it("三条都有：告警、逾期、已暂停依次", () => {
    const items = bannerItems(ALL, "stock");
    expect(items.map((item) => item.key)).toEqual(["alerts", "overdue-ch_01", "writePause"]);
    expect(items[0]).toEqual({
      key: "alerts",
      kind: "error",
      title: ALERTS_BANNER,
      linkLabel: { zh: "去看告警", en: "View alerts" },
      href: "/admin/alerts",
    });
    expect(items[1]?.kind).toBe("warning");
    expect(items[1]?.title).toEqual({ zh: "Shopee 人工核对已逾期", en: "Shopee manual check is overdue" });
    expect(items[1]?.linkLabel).toBe(GO_MANUAL_CHECK);
    expect(items[1]?.href).toBe("/admin/manual-checks");
    expect(items[2]?.title).toBe(PAUSED_BANNER);
    expect(items[2]?.linkLabel).toBe(GO_CONNECTIONS);
    expect(items[2]?.href).toBe("/admin/connections");
  });

  it("都没有：没有横条（不占地方）", () => {
    expect(bannerItems(NONE, "stock")).toEqual([]);
  });

  it("每条各自的有与没有", () => {
    expect(bannerItems({ ...NONE, alerts: true }, "stock").map((item) => item.key)).toEqual(["alerts"]);
    expect(bannerItems({ ...NONE, overdue: [SHOPEE, TIKTOK] }, "stock").map((item) => item.key)).toEqual([
      "overdue-ch_01",
      "overdue-ch_02",
    ]);
    expect(bannerItems({ ...NONE, paused: true }, "stock").map((item) => item.key)).toEqual(["writePause"]);
  });

  it("指向的那一页自己不显示这一条，另两条照常", () => {
    expect(bannerItems(ALL, "alerts").map((item) => item.key)).toEqual(["overdue-ch_01", "writePause"]);
    expect(bannerItems(ALL, "manualChecks").map((item) => item.key)).toEqual(["alerts", "writePause"]);
    expect(bannerItems(ALL, "connections").map((item) => item.key)).toEqual(["alerts", "overdue-ch_01"]);
  });

  it("一条读失败（null）时那一条不显示，另两条照常", () => {
    expect(bannerItems({ ...ALL, alerts: null }, "stock").map((item) => item.key)).toEqual(["overdue-ch_01", "writePause"]);
    expect(bannerItems({ ...ALL, overdue: null }, "stock").map((item) => item.key)).toEqual(["alerts", "writePause"]);
    expect(bannerItems({ ...ALL, paused: null }, "stock").map((item) => item.key)).toEqual(["alerts", "overdue-ch_01"]);
    expect(bannerItems(NO_BANNERS, "stock")).toEqual([]);
  });

  it("平台名认不得时照原文", () => {
    expect(overdueBannerText("lazada").en).toBe("lazada manual check is overdue");
  });
});

// --- 逾期 ---

describe("人工核对逾期", () => {
  it("只看人工模式且启用的入口", () => {
    const candidates = overdueCandidates([
      connection({ channelId: "ch_01", mode: "manual", channelStatus: "active" }),
      connection({ channelId: "ch_02", mode: "auto", channelStatus: "active", platform: "tiktok_shop" }),
      connection({ channelId: "ch_03", mode: "manual", channelStatus: "inactive" }),
    ]);
    expect(candidates).toEqual([{ channelId: "ch_01", platform: "shopee" }]);
  });

  it("逾期只用服务端的 overdue", () => {
    expect(readOverdue({ items: [], next_cursor: null, overdue: true })).toBe(true);
    expect(readOverdue({ items: [], next_cursor: null, overdue: false })).toBe(false);
    // 没有 overdue 或不是布尔：不显示，不按最近一次核对的时间去算。
    expect(readOverdue({ items: [{ checked_until: "2000-01-01T00:00:00Z" }], next_cursor: null })).toBeNull();
    expect(readOverdue({ items: [], overdue: "true" })).toBeNull();
    expect(overdueChannels([SHOPEE, TIKTOK], [false, true])).toEqual([TIKTOK]);
    expect(overdueChannels([SHOPEE, TIKTOK], [null, true])).toEqual([TIKTOK]);
  });

  it("告警只看有没有项，不数条数", () => {
    expect(readHasItems({ items: [{}], next_cursor: "c" })).toBe(true);
    expect(readHasItems({ items: [], next_cursor: null })).toBe(false);
    expect(readHasItems({ items: "x" })).toBeNull();
  });

  it("读的地址：未确认、limit 为 1；每个入口 limit 为 1", () => {
    expect(unackedAlertsPath()).toBe("/api/v1/admin/alerts?acked=false&limit=1");
    expect(overduePath("ch_01")).toBe("/api/v1/admin/manual-checks?channel_id=ch_01&limit=1");
  });
});

// --- 迟到的回答 ---

describe("迟到的回答丢掉", () => {
  it("不是最近一次读的回答丢掉", () => {
    const state = bannerArrived(NO_BANNERS, 2, 2, { alerts: true });
    expect(state).toEqual({ seq: 2, alerts: true, overdue: null, paused: null });
    expect(bannerArrived(state, 1, 2, { paused: true })).toBe(state);
  });

  it("新的一次读到第一条时，上一次的结果清空", () => {
    const old = bannerArrived(NO_BANNERS, 1, 1, { alerts: true, paused: true });
    const next = bannerArrived(old, 2, 2, { overdue: [] });
    expect(next).toEqual({ seq: 2, alerts: null, overdue: [], paused: null });
  });

  it("同一次的几条各自放进去，读失败的那一条留空", () => {
    let state = bannerArrived(NO_BANNERS, 3, 3, { alerts: null });
    state = bannerArrived(state, 3, 3, { paused: true });
    state = bannerArrived(state, 3, 3, { overdue: [SHOPEE] });
    expect(bannerItems(state, "stock").map((item) => item.key)).toEqual(["overdue-ch_01", "writePause"]);
  });
});

// --- 发请求 ---

describe("发请求", () => {
  it("一个入口读失败：只少那一条，另一个入口照常", async () => {
    const urls: string[] = [];
    const send = (url: string) => {
      urls.push(url);
      if (url === "/api/v1/admin/connections") {
        return Promise.resolve(
          ok({
            items: [
              rawConnection("ch_01", "shopee", "manual"),
              rawConnection("ch_02", "tiktok_shop", "manual"),
              rawConnection("ch_03", "shopee", "auto"),
            ],
          }),
        );
      }
      if (url === overduePath("ch_01")) return Promise.resolve(unavailable());
      return Promise.resolve(ok({ items: [], next_cursor: null, overdue: true }));
    };
    const result = await fetchOverdueChannels({ fetch: send as unknown as typeof fetch });
    expect(result).toEqual([{ channelId: "ch_02", platform: "tiktok_shop" }]);
    // 自动模式的入口不读。
    expect(urls).not.toContain(overduePath("ch_03"));
  });

  it("连接读失败：逾期一条不显示（null），不报错", async () => {
    const send = () => Promise.resolve(unavailable());
    expect(await fetchOverdueChannels({ fetch: send as unknown as typeof fetch })).toBeNull();
    expect(await fetchHasUnackedAlerts({ fetch: send as unknown as typeof fetch })).toBeNull();
    expect(await fetchPaused({ fetch: send as unknown as typeof fetch })).toBeNull();
  });

  it("网络中断也只是不显示", async () => {
    const send = () => Promise.reject(new TypeError("offline"));
    expect(await fetchHasUnackedAlerts({ fetch: send as unknown as typeof fetch })).toBeNull();
  });

  it("读到的告警与暂停", async () => {
    const send = (url: string) => {
      if (url === unackedAlertsPath()) return Promise.resolve(ok({ items: [{ alert_id: "a" }], next_cursor: "c" }));
      return Promise.resolve(
        ok({
          paused: true,
          set_actor_ref: null,
          set_at: null,
          set_reason: null,
          cleared_actor_ref: null,
          cleared_at: null,
          cleared_reason: null,
        }),
      );
    };
    expect(await fetchHasUnackedAlerts({ fetch: send as unknown as typeof fetch })).toBe(true);
    expect(await fetchPaused({ fetch: send as unknown as typeof fetch })).toBe(true);
  });
});
