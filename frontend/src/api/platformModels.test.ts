import { describe, expect, it } from "vitest";

import type { PickedSku } from "../components/form";
import type { Answer, ApiError } from "../lib/request";
import { canAbandon, receive, sameKeyRetryOnly, submit, type IdSource } from "../lib/submission";
import {
  CODES_NOT_LOADED,
  REASON_REQUIRED,
  SKU_NOT_PICKED,
  channelName,
  linkAnswer,
  readListing,
  type Listing,
  type PlatformChannel,
} from "./listings";
import {
  EMPTY_DRAFT,
  EMPTY_TEXT,
  ENTER_BY_HAND,
  GO_TO_CONNECTIONS,
  IDLE,
  LINK,
  LINKING,
  NOT_SEEN,
  READ,
  READING,
  REASON_LABEL,
  SKU_GONE,
  UNKNOWN_ROW,
  canLinkRow,
  canRead,
  checkArrived,
  checkLinked,
  checkStarted,
  codesArrived,
  connectionsHref,
  countRows,
  countsText,
  draftOf,
  draftPicked,
  draftTyped,
  emptyKind,
  failureView,
  fetchModelChannels,
  fetchModelCodes,
  fetchPlatformModels,
  filterRows,
  findLinked,
  idsAccepted,
  isOpen,
  keepRowFor,
  linkedListingsHref,
  linkedNote,
  manualLinkHref,
  modelKey,
  modelLine,
  modelSkuIds,
  modelsFailure,
  modelsPath,
  mountOf,
  nameShown,
  openRowLink,
  placeLinked,
  placedListing,
  planLink,
  platformModelsHref,
  quotaHref,
  readArrived,
  readButton,
  readModels,
  readModelsQuery,
  reasonFieldError,
  resultAfterPick,
  resultAfterTyping,
  rowButton,
  rowEffect,
  rowInFlight,
  rowPending,
  rowResultView,
  rowSkuText,
  rowsLockRead,
  selectedChannel,
  sendingLink,
  shownView,
  skuTakenRowHref,
  skuText,
  startRead,
  stoppedText,
  wasLinkedText,
  type CheckResult,
  type LinkInput,
  type Links,
  type ModelRow,
  type ModelsView,
  type RowLink,
  type RowSent,
} from "./platformModels";

const SHOPEE = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E1";
const TIKTOK = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E2";
const OLD_SHOP = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E3";
const BACKOFFICE = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E0";
const SKU_A = "sku_01JFA2K7Q9M4X8C3V6B1N5D0ET";
const SKU_B = "sku_01JFA2K7Q9M4X8C3V6B1N5D0EV";
const LISTING_1 = "lst_01JFB2K7Q9M4X8C3V6B1N5D0E1";
const TIME = "2026-12-20T02:02:11.000000Z";

const ACTIVE_CHANNELS: readonly PlatformChannel[] = [
  { channelId: SHOPEE, platform: "shopee", active: true },
  { channelId: TIKTOK, platform: "tiktok_shop", active: true },
];

function listingData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    listing_id: LISTING_1,
    channel_id: TIKTOK,
    platform_item_id: "173000702",
    platform_model_id: "99410",
    sku_id: SKU_A,
    status: "active",
    version: 1,
    created_at: TIME,
    updated_at: TIME,
    ...overrides,
  };
}

function itemData(
  itemId: string,
  modelId: string,
  name: string,
  listing: Record<string, unknown> | null = null,
): Record<string, unknown> {
  return { platform_item_id: itemId, platform_model_id: modelId, name, listing };
}

function modelsData(items: unknown[]): Record<string, unknown> {
  return { channel_id: TIKTOK, platform: "tiktok_shop", items };
}

/** 视觉稿 PlatformModels 的五行，外加一行认不出的 status。 */
const ITEMS = [
  itemData("173000482", "99121", "Demo T-shirt / Black / L"),
  itemData("173000733", "-", "Demo tote bag / Natural"),
  itemData("173000611", "99340", "Demo mug / White", listingData({ platform_item_id: "173000611", platform_model_id: "99340", sku_id: SKU_B, status: "inactive" })),
  itemData("173000702", "99410", "Demo cap / Navy", listingData()),
  itemData("173000790", "A/12#3", "Demo sticker set"),
  itemData("173000801", "1", "", listingData({ platform_item_id: "173000801", platform_model_id: "1", status: "frozen" })),
];

function rows(): ModelRow[] {
  const value = readModels(modelsData(ITEMS));
  if (value === null) throw new Error("样例规格没解析出来");
  return value;
}

function row(index: number): ModelRow {
  const value = rows()[index];
  if (value === undefined) throw new Error(`没有第 ${String(index)} 行`);
  return value;
}

function skuData(skuId: string, code: string): Record<string, unknown> {
  return {
    sku_id: skuId,
    product_id: "prd_01JFA2K7Q9M4X8C3V6B1N5D0EA",
    sku_code: code,
    barcode: null,
    name: "Demo",
    reference_price: null,
    status: "active",
    product_status: "active",
    merged_into_sku_id: null,
    version: 1,
    created_at: TIME,
    updated_at: TIME,
  };
}

function conflict(details: unknown, requestId = "req_409"): Answer {
  const error: ApiError = { code: "STATE_CONFLICT", message: "m", retryable: false, details };
  return { kind: "business", status: 409, error, requestId, replayed: false };
}

function unavailable(details: unknown, requestId = "req_503"): Answer {
  const error: ApiError = { code: "UNAVAILABLE", message: "m", retryable: true, details };
  return { kind: "notApplied", status: 503, code: "UNAVAILABLE", error, requestId, retryAfterSeconds: null };
}

type Reply = { status: number; body: unknown };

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

// --- 网址与入口 ---

describe("查询串与入口", () => {
  it("查询串只认 channel_id，形状不对的当作没有", () => {
    expect(readModelsQuery(`?channel_id=${TIKTOK}`)).toBe(TIKTOK);
    expect(readModelsQuery("?channel_id=tiktok")).toBeNull();
    expect(readModelsQuery(`?sku_id=${SKU_A}`)).toBeNull();
    expect(readModelsQuery("")).toBeNull();
  });

  it("地址只带 channel_id", () => {
    expect(platformModelsHref(TIKTOK)).toBe(`/admin/listings/from-platform?channel_id=${TIKTOK}`);
    expect(platformModelsHref(null)).toBe("/admin/listings/from-platform");
  });

  it("网址里的入口是启用中的平台入口之一才算选了；只有一个入口时直接选好", () => {
    expect(selectedChannel(TIKTOK, ACTIVE_CHANNELS)).toBe(TIKTOK);
    expect(selectedChannel(OLD_SHOP, ACTIVE_CHANNELS)).toBeNull();
    expect(selectedChannel(null, ACTIVE_CHANNELS)).toBeNull();
    const one = [ACTIVE_CHANNELS[1] as PlatformChannel];
    expect(selectedChannel(null, one)).toBe(TIKTOK);
    expect(selectedChannel(SHOPEE, one)).toBe(TIKTOK);
    expect(selectedChannel(TIKTOK, [])).toBeNull();
  });

  it("读入口只留启用中的 platform 入口", async () => {
    const channel = (channel_id: string, kind: string, platform: string | null, status: string) => ({
      channel_id,
      kind,
      platform,
      platform_shop_id: null,
      status,
      connection_mode: null,
      connection_status: null,
    });
    const pools = {
      items: [
        {
          pool_id: "pol_01JFZ8M3Q7K2V9T4X6B0C5D1EA",
          status: "live",
          went_live_at: TIME,
          channels: [
            channel(TIKTOK, "platform", "tiktok_shop", "active"),
            channel(BACKOFFICE, "backoffice", null, "active"),
            channel(OLD_SHOP, "platform", "shopee", "inactive"),
            channel(SHOPEE, "platform", "shopee", "active"),
          ],
        },
      ],
    };
    const urls: string[] = [];
    const result = await fetchModelChannels({ fetch: fakeFetch([ok(pools)], urls) });
    expect(urls).toEqual(["/api/v1/admin/pools"]);
    expect(result.kind === "ok" && result.channels.map((c) => c.channelId)).toEqual([SHOPEE, TIKTOK]);
  });
});

// --- 响应的解析 ---

describe("readModels", () => {
  it("每个规格一行，ID 与名称照原文（含 Core 收不了的格式与空名称）", () => {
    const all = rows();
    expect(all).toHaveLength(6);
    expect(all[4]).toEqual({ itemId: "173000790", modelId: "A/12#3", name: "Demo sticker set", listing: null });
    expect(all[3]?.listing?.skuId).toBe(SKU_A);
    expect(all[5]?.name).toBe("");
    expect(readModels(modelsData([]))).toEqual([]);
  });

  it("形状不对为 null", () => {
    expect(readModels(null)).toBeNull();
    expect(readModels([])).toBeNull();
    expect(readModels({ platform: "tiktok_shop", items: [] })).toBeNull();
    expect(readModels({ channel_id: TIKTOK, platform: 1, items: [] })).toBeNull();
    expect(readModels({ channel_id: TIKTOK, platform: "tiktok_shop", items: {} })).toBeNull();
    expect(readModels(modelsData([null]))).toBeNull();
    expect(readModels(modelsData([{ platform_item_id: 1, platform_model_id: "-", name: "x", listing: null }]))).toBeNull();
    expect(readModels(modelsData([{ platform_item_id: "1", platform_model_id: "-", name: null, listing: null }]))).toBeNull();
    // 缺 listing 键与 listing 形状不对都不行。
    expect(readModels(modelsData([{ platform_item_id: "1", platform_model_id: "-", name: "x" }]))).toBeNull();
    expect(readModels(modelsData([itemData("1", "-", "x", { status: "active" })]))).toBeNull();
  });

  it("读的路径在连接下，channel_id 经编码", () => {
    expect(modelsPath(TIKTOK)).toBe(`/api/v1/admin/connections/${TIKTOK}/models`);
  });
});

// --- 挂载情况 ---

describe("挂载情况", () => {
  it("listing 为 null 是没挂上；active 是已挂上；inactive 是已解除；别的 status 照原文", () => {
    expect(mountOf(row(0))).toEqual({ kind: "notLinked" });
    expect(mountOf(row(3))).toEqual({ kind: "linked", skuId: SKU_A });
    expect(mountOf(row(2))).toEqual({ kind: "unlinked", skuId: SKU_B });
    expect(mountOf(row(5))).toEqual({ kind: "other", status: "frozen" });
  });

  it("没挂上的含已解除与格式收不了的；认不出的 status 与已挂上不算", () => {
    expect(rows().map(isOpen)).toEqual([true, true, true, false, true, false]);
  });

  it("规格 ID 为减号写无规格，别的写规格与原文", () => {
    expect(modelLine("-")).toEqual({ zh: "无规格", en: "No variation" });
    expect(modelLine("99121")).toEqual({ zh: "规格 99121", en: "Variation 99121" });
    expect(modelLine("A/12#3")).toEqual({ zh: "规格 A/12#3", en: "Variation A/12#3" });
  });

  it("名称空的写减号", () => {
    expect(nameShown("")).toBe("-");
    expect(nameShown("  ")).toBe("-");
    expect(nameShown("Demo mug")).toBe("Demo mug");
  });

  it("两个 ID 任一个过不了格式检查就挂不上；照原文判、不去空白", () => {
    expect(idsAccepted(row(0))).toBe(true);
    expect(idsAccepted(row(1))).toBe(true);
    expect(idsAccepted(row(4))).toBe(false);
    const bad = (itemId: string, modelId: string): ModelRow => ({ itemId, modelId, name: "x", listing: null });
    expect(idsAccepted(bad(" 173000482", "1"))).toBe(false);
    expect(idsAccepted(bad("", "1"))).toBe(false);
    expect(idsAccepted(bad("1", "x".repeat(65)))).toBe(false);
    expect(idsAccepted(bad("规格", "1"))).toBe(false);
  });

  it("已解除写以前挂在哪个 SKU", () => {
    expect(wasLinkedText("DEMO-MUG-WHT")).toEqual({ zh: "以前挂在 DEMO-MUG-WHT", en: "Was linked to DEMO-MUG-WHT" });
  });

  it("链接只带入口与 SKU 的 ID：配额页、平台商品页、连接页与挂上表单", () => {
    expect(quotaHref(SKU_A)).toBe(`/admin/stock/${SKU_A}`);
    expect(linkedListingsHref(TIKTOK, SKU_A)).toBe(`/admin/listings?channel_id=${TIKTOK}&sku_id=${SKU_A}`);
    expect(connectionsHref()).toBe("/admin/connections");
    expect(manualLinkHref(TIKTOK)).toBe(`/admin/listings?channel_id=${TIKTOK}&form=link`);
  });
});

// --- SKU 编码 ---

describe("SKU 编码", () => {
  it("只换挂着的 SKU（已挂上与已解除），去重", () => {
    const twice = [...rows(), { ...row(3), itemId: "9", modelId: "9" }];
    expect(modelSkuIds(twice)).toEqual([SKU_B, SKU_A]);
  });

  it("一次最多 100 个，超过分批", async () => {
    const many: ModelRow[] = Array.from({ length: 150 }, (_, i) => {
      const skuId = `sku_${String(i).padStart(26, "0")}`;
      const listing = readModels(modelsData([itemData(String(i), "-", "x", listingData({ sku_id: skuId }))]))?.[0]?.listing ?? null;
      return { itemId: String(i), modelId: "-", name: "x", listing };
    });
    const urls: string[] = [];
    const result = await fetchModelCodes(many, { fetch: fakeFetch([ok({ skus: [] }), ok({ skus: [] })], urls) });
    expect(result.kind).toBe("ok");
    const sizes = urls.map((url) => new URLSearchParams(url.slice(url.indexOf("?"))).get("ids")?.split(",").length);
    expect(sizes).toEqual([100, 50]);
  });

  it("没有挂着的行时不发请求", async () => {
    const urls: string[] = [];
    await fetchModelCodes([row(0), row(4)], { fetch: fakeFetch([], urls) });
    expect(urls).toEqual([]);
  });

  it("读到写编码；读取中、读失败或不在结果里写 ID，列表照样显示", async () => {
    const urls: string[] = [];
    const found = await fetchModelCodes(rows(), { fetch: fakeFetch([ok({ skus: [skuData(SKU_A, "DEMO-CAP-NVY")] })], urls) });
    expect(skuText(found, SKU_A)).toBe("DEMO-CAP-NVY");
    expect(skuText(found, SKU_B)).toBe(SKU_B);
    expect(skuText({ kind: "loading" }, SKU_A)).toBe(SKU_A);

    const failed = await fetchModelCodes(rows(), {
      fetch: fakeFetch([{ status: 503, body: { error: { code: "UNAVAILABLE", message: "m", retryable: true, details: null } } }], []),
    });
    expect(failed.kind === "failed" && failed.text).toEqual(CODES_NOT_LOADED);
    expect(skuText(failed, SKU_A)).toBe(SKU_A);

    // 编码读失败不影响已经读到的列表。
    const loaded = readArrived(startRead(TIKTOK, 1), 1, { kind: "ok", rows: rows() });
    const after = codesArrived(loaded, 1, failed);
    expect(after.kind === "ok" && after.rows).toHaveLength(6);
    expect(after.kind === "ok" && after.codes.kind).toBe("failed");
  });
});

// --- 看哪些、找与右上角两个数 ---

describe("过滤与右上角两个数", () => {
  it("缺省只看没挂上的（含已解除与格式收不了的）；全部含已挂上与认不出的 status", () => {
    expect(filterRows(rows(), "open", "").map((r) => r.itemId)).toEqual(["173000482", "173000733", "173000611", "173000790"]);
    expect(filterRows(rows(), "all", "")).toHaveLength(6);
  });

  it("按 ID 或名称找，不分大小写、去首尾空白，只找读到的行", () => {
    expect(filterRows(rows(), "all", "  demo CAP ").map((r) => r.itemId)).toEqual(["173000702"]);
    expect(filterRows(rows(), "all", "99340").map((r) => r.itemId)).toEqual(["173000611"]);
    expect(filterRows(rows(), "all", "a/12").map((r) => r.itemId)).toEqual(["173000790"]);
    expect(filterRows(rows(), "all", "1730007").map((r) => r.itemId)).toEqual(["173000733", "173000702", "173000790"]);
    expect(filterRows(rows(), "open", "cap")).toEqual([]);
  });

  it("两个数按全部读到的行，不看过滤", () => {
    expect(countRows(rows())).toEqual({ total: 6, open: 4 });
    expect(countsText({ total: 9, open: 4 })).toEqual({ zh: "共 9 个，没挂上 4 个", en: "9 in total, 4 not linked" });
    expect(countRows([])).toEqual({ total: 0, open: 0 });
  });

  it("一个规格都没有、全都挂上了、没有符合条件的各一句", () => {
    const linkedOnly = [row(3), row(5)];
    expect(emptyKind([], "open", "")).toBe("noModels");
    expect(emptyKind([], "open", "cap")).toBe("noModels");
    expect(emptyKind(linkedOnly, "open", "")).toBe("allLinked");
    expect(emptyKind(rows(), "all", "nothing")).toBe("noMatch");
    expect(emptyKind(rows(), "open", "")).toBeNull();
    expect(EMPTY_TEXT.noModels.zh).toBe("平台上这个店没有商品规格。");
    expect(EMPTY_TEXT.allLinked.zh).toBe("全都挂上了。");
    expect(EMPTY_TEXT.noMatch.zh).toBe("没有符合条件的规格。");
  });

  it("填了找的词又一行都没有时总是写没有符合条件的，哪怕全都挂上了", () => {
    const linkedOnly = [row(3), row(5)];
    expect(emptyKind(linkedOnly, "open", "cap")).toBe("noMatch");
    expect(emptyKind(linkedOnly, "open", "zzz")).toBe("noMatch");
    expect(emptyKind(rows(), "open", "cap")).toBe("noMatch");
    // 只有空白不算填了。
    expect(emptyKind(linkedOnly, "open", "   ")).toBe("allLinked");
  });
});

// --- 什么时候读、按钮的样子 ---

describe("读取", () => {
  it("只有点了才读：没选入口、读取中、限速的等待里都不能点", () => {
    expect(canRead(TIKTOK, IDLE, false)).toBe(true);
    expect(canRead(null, IDLE, false)).toBe(false);
    expect(canRead(TIKTOK, startRead(TIKTOK, 1), false)).toBe(false);
    expect(canRead(TIKTOK, IDLE, true)).toBe(false);
  });

  it("还没读时是主按钮；读取中不能点、写读取中；读过之后是白底按钮", () => {
    expect(readButton(TIKTOK, IDLE, false)).toEqual({ primary: true, label: READ, disabled: false });
    expect(readButton(null, IDLE, false)).toEqual({ primary: true, label: READ, disabled: true });
    expect(readButton(TIKTOK, startRead(TIKTOK, 1), false)).toEqual({ primary: false, label: READING, disabled: true });
    const done = readArrived(startRead(TIKTOK, 1), 1, { kind: "ok", rows: [] });
    expect(readButton(TIKTOK, done, false)).toEqual({ primary: false, label: READ, disabled: false });
    const failed = readArrived(startRead(TIKTOK, 1), 1, { kind: "failed", failure: { kind: "platformUnknown" } });
    expect(readButton(TIKTOK, failed, false).primary).toBe(false);
    expect(readButton(TIKTOK, failed, true).disabled).toBe(true);
  });

  it("读到的不是现在选中的入口的（换过平台）当作还没读", () => {
    const done = readArrived(startRead(TIKTOK, 1), 1, { kind: "ok", rows: rows() });
    expect(shownView(done, TIKTOK)).toBe(done);
    expect(shownView(done, SHOPEE)).toEqual(IDLE);
    expect(shownView(done, null)).toEqual(IDLE);
    expect(readButton(SHOPEE, startRead(TIKTOK, 1), false)).toEqual({ primary: true, label: READ, disabled: false });
  });

  it("读失败换掉旧数据；迟到的回答丢掉", () => {
    const loading: ModelsView = startRead(TIKTOK, 2);
    expect(readArrived(loading, 1, { kind: "ok", rows: rows() })).toBe(loading);
    const failed = readArrived(loading, 2, { kind: "failed", failure: { kind: "platformUnknown" } });
    expect(failed).toEqual({ kind: "failed", seq: 2, channelId: TIKTOK, failure: { kind: "platformUnknown" } });
    expect(readArrived(IDLE, 2, { kind: "ok", rows: [] })).toBe(IDLE);
    const done = readArrived(startRead(TIKTOK, 3), 3, { kind: "ok", rows: rows() });
    expect(codesArrived(done, 2, { kind: "ok", skus: new Map() })).toBe(done);
  });

  it("点了读取才发一个请求到 models；回答按设计分类", async () => {
    const urls: string[] = [];
    const result = await fetchPlatformModels(TIKTOK, { fetch: fakeFetch([ok(modelsData(ITEMS))], urls) });
    expect(urls).toEqual([`/api/v1/admin/connections/${TIKTOK}/models`]);
    expect(result.kind === "ok" && result.rows).toHaveLength(6);

    const body = {
      error: { code: "STATE_CONFLICT", message: "m", retryable: false, details: { reason: "connection_not_active", status: "not_connected" } },
      request_id: "req_x",
    };
    const refused = await fetchPlatformModels(TIKTOK, { fetch: fakeFetch([{ status: 409, body }], []) });
    expect(refused).toEqual({ kind: "failed", failure: { kind: "connection", status: "not_connected" } });

    const shapeless = await fetchPlatformModels(TIKTOK, { fetch: fakeFetch([ok({ items: [] })], []) });
    expect(shapeless.kind === "failed" && shapeless.failure.kind).toBe("other");
  });
});

// --- 读失败 ---

describe("读失败的文字、链接与按钮", () => {
  const CONNECTIONS = { kind: "connections" };
  const MANUAL = { kind: "manual" };
  const REAUTH = { zh: "去连接页重新授权。", en: "Authorize again on the connections page." };
  const BY_HAND = { zh: "先照卖家后台手填。", en: "For now, enter the IDs from the seller center." };

  function shown(answer: Answer) {
    return failureView(modelsFailure(answer));
  }

  it("connection_not_active：还没有授权、授权失效了、授权被撤销了，都去连接页", () => {
    const notConnected = shown(conflict({ reason: "connection_not_active", status: "not_connected" }));
    expect(notConnected.title.zh).toBe("读不了：还没有授权");
    expect(notConnected.title.en).toBe("Cannot read: not authorized yet");
    expect(notConnected.detail).toBeNull();
    expect(notConnected.next).toEqual(CONNECTIONS);

    const failed = shown(conflict({ reason: "connection_not_active", status: "auth_failed" }));
    expect(failed.title.zh).toBe("读不了：授权失效了");
    expect(failed.detail).toEqual(REAUTH);
    expect(failed.next).toEqual(CONNECTIONS);

    const revoked = shown(conflict({ reason: "connection_not_active", status: "revoked" }));
    expect(revoked.title.zh).toBe("读不了：授权被撤销了");
    expect(revoked.detail).toEqual(REAUTH);
    expect(revoked.next).toEqual(CONNECTIONS);
  });

  it("connection_not_active 认不出的 status：连接现在不能用，照原文写 status", () => {
    const odd = shown(conflict({ reason: "connection_not_active", status: "suspended" }));
    expect(odd.title.zh).toBe("读不了：连接现在不能用");
    expect(odd.detail?.zh).toContain("suspended");
    expect(odd.detail?.en).toContain("suspended");
    expect(odd.next).toEqual(CONNECTIONS);
    const missing = shown(conflict({ reason: "connection_not_active" }));
    expect(missing.title.zh).toBe("读不了：连接现在不能用");
    expect(missing.detail).toBeNull();
  });

  it("platform_auth_failed 与 token_unreadable：去连接页重新授权", () => {
    const auth = shown(conflict({ reason: "platform_auth_failed" }));
    expect(auth.title.zh).toBe("读不了：平台不认这次授权");
    expect(auth.detail).toEqual(REAUTH);
    expect(auth.next).toEqual(CONNECTIONS);
    const token = shown(conflict({ reason: "token_unreadable" }));
    expect(token.title.zh).toBe("读不了：存着的授权打不开");
    expect(token.detail).toEqual(REAUTH);
    expect(token.next).toEqual(CONNECTIONS);
  });

  it("capability_unavailable、adapter_missing、token_key_missing：先照卖家后台手填，给去手填", () => {
    const capability = shown(conflict({ reason: "capability_unavailable" }));
    expect(capability.title.zh).toBe("读不了：平台没给“读平台商品”的权限");
    expect(capability.detail).toEqual(BY_HAND);
    expect(capability.next).toEqual(MANUAL);
    expect(capability.requestId).toBeNull();

    const adapter = shown(unavailable({ reason: "adapter_missing" }));
    expect(adapter.title.zh).toBe("读不了：和平台对接的程序还没上线");
    expect(adapter.detail).toEqual(BY_HAND);
    expect(adapter.next).toEqual(MANUAL);

    const key = shown(unavailable({ reason: "token_key_missing" }, "req_key"));
    expect(key.title.zh).toBe("读不了：服务器缺少保存授权用的密钥");
    expect(key.detail?.zh).toBe("把请求编号发给开发。先照卖家后台手填。");
    expect(key.requestId).toBe("req_key");
    expect(key.next).toEqual(MANUAL);
  });

  it("platform_rate_limited 有秒数：约几秒后再试，按钮到时间才能点", () => {
    const limited = shown(unavailable({ reason: "platform_rate_limited", retry_after_seconds: 30 }));
    expect(limited.tone).toBe("warning");
    expect(limited.title).toEqual({
      zh: "平台说读得太快，约 30 秒后再试",
      en: "The platform is limiting requests. Try again in about 30 seconds",
    });
    expect(limited.next).toEqual({ kind: "retry", waitSeconds: 30 });
  });

  it("platform_rate_limited 没有秒数：稍后再试，不禁用", () => {
    for (const seconds of [null, undefined, 0, -1, 2.5, "30"]) {
      const limited = shown(unavailable({ reason: "platform_rate_limited", retry_after_seconds: seconds }));
      expect(limited.title.zh).toBe("平台说读得太快，稍后再试");
      expect(limited.next).toEqual({ kind: "retry", waitSeconds: null });
    }
  });

  it("platform_unknown：平台没有回答", () => {
    const unknown = shown(unavailable({ reason: "platform_unknown" }));
    expect(unknown.title.zh).toBe("平台没有回答，稍后再试");
    expect(unknown.tone).toBe("error");
    expect(unknown.next).toEqual({ kind: "retry", waitSeconds: null });
  });

  it("platform_rejected：写平台给的错误码，为 null 不写", () => {
    const withCode = shown(unavailable({ reason: "platform_rejected", platform_code: "10023" }));
    expect(withCode.title.zh).toBe("平台拒绝了这次读取");
    expect(withCode.platformCode).toBe("10023");
    expect(withCode.next).toEqual({ kind: "retry", waitSeconds: null });
    const withoutCode = shown(unavailable({ reason: "platform_rejected", platform_code: null }));
    expect(withoutCode.platformCode).toBeNull();
    expect(withoutCode.detail).toBeNull();
  });

  it("不带这些 reason 的 503 与别的码照第 4.1、5 节：写原因、带请求编号、给重试", () => {
    const plain = shown(unavailable(null, "req_plain"));
    expect(plain.title.zh).toBe("服务暂时不可用，没有读到规格");
    expect(plain.requestId).toBe("req_plain");
    expect(plain.next).toEqual({ kind: "retry", waitSeconds: null });

    const otherConflict = modelsFailure(conflict({ reason: "something_else" }));
    expect(otherConflict.kind).toBe("other");

    const network: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };
    expect(modelsFailure(network).kind).toBe("other");
  });

  it("链接的文字", () => {
    expect(GO_TO_CONNECTIONS.zh).toBe("去连接页");
    expect(ENTER_BY_HAND.zh).toBe("去手填");
  });
});

// --- 逐行挂上（CORE-TASK-187） ---

function fakeIds(prefix: string): IdSource {
  let n = 0;
  return {
    key: () => {
      n += 1;
      return `${prefix}-${String(n)}`;
    },
    ref: () => "ref",
  };
}

const PICKED_A: PickedSku = {
  sku_id: SKU_A,
  sku_code: "DEMO-TOTE-NAT",
  name: "Demo tote bag, natural",
  status: "active",
  merged_into_sku_id: null,
};
const PICKED_B: PickedSku = { ...PICKED_A, sku_id: SKU_B, sku_code: "DEMO-TEE-BLK-L" };
const REASON = "TikTok Shop 新上架的规格";
const UNKNOWN: Answer = { kind: "unknown", status: null, reason: "network", requestId: "req_unknown" };

function pickedDraft(sku: PickedSku) {
  return draftPicked(draftTyped(EMPTY_DRAFT, sku.sku_code), sku);
}

function linkInput(index: number, overrides: Partial<LinkInput> = {}): LinkInput {
  return {
    channelId: TIKTOK,
    row: row(index),
    draft: pickedDraft(PICKED_A),
    reason: REASON,
    channels: ACTIVE_CHANNELS,
    stopped: false,
    ...overrides,
  };
}

function sentOf(link: RowLink, input: LinkInput): RowSent {
  const plan = planLink(link, input);
  if (plan.kind !== "send") throw new Error(`没有拼出正文：${plan.kind}`);
  return plan.sent;
}

function listingOf(overrides: Record<string, unknown>): Listing {
  const listing = readListing(listingData(overrides));
  if (listing === null) throw new Error("样例平台商品没解析出来");
  return listing;
}

function success(data: unknown, replayed = false): Answer {
  return { kind: "success", status: 201, data, requestId: "req_ok", replayed };
}

function business(status: number, code: string, details: unknown): Answer {
  const error: ApiError = { code, message: "m", retryable: false, details };
  return { kind: "business", status, error, requestId: "req_biz", replayed: false };
}

/** 发出去（定下正文、提交键进入在路上）。 */
function sending(link: RowLink, sent: RowSent): RowLink {
  const next = sendingLink(link, sent);
  return { ...next, submission: submit(next.submission) };
}

function answered(link: RowLink, answer: Answer, ids: IdSource): RowLink {
  return { ...link, submission: receive(link.submission, answer, ids) };
}

describe("哪些行能挂", () => {
  it("没挂上与已解除可以；已挂上、认不出的 status、两个 ID 任一个格式收不了的不可以", () => {
    expect(rows().map(canLinkRow)).toEqual([true, true, true, false, false, false]);
    const bad = (itemId: string, modelId: string): ModelRow => ({ itemId, modelId, name: "x", listing: null });
    expect(canLinkRow(bad("A/12#3", "1"))).toBe(false);
    expect(canLinkRow(bad("1", "A/12#3"))).toBe(false);
    expect(canLinkRow(bad("1", "-"))).toBe(true);
  });

  it("不能挂的行点了也不发", () => {
    const link = openRowLink(fakeIds("k"));
    for (const index of [3, 4, 5]) expect(planLink(link, linkInput(index))).toEqual({ kind: "blocked" });
  });
});

describe("定下正文", () => {
  it("正文是这个入口、这一行的两个 ID 原样（规格 ID 的减号照样提交）、查到的 SKU 与去了首尾空白的原因", () => {
    const sent = sentOf(openRowLink(fakeIds("k")), linkInput(1, { reason: `  ${REASON} ` }));
    expect(sent).toEqual({
      body: {
        channel_id: TIKTOK,
        platform_item_id: "173000733",
        platform_model_id: "-",
        sku_id: SKU_A,
        reason: REASON,
      },
      skuCode: "DEMO-TOTE-NAT",
    });
    const unlinked = sentOf(openRowLink(fakeIds("k")), linkInput(2));
    expect(unlinked.body.platform_item_id).toBe("173000611");
    expect(unlinked.body.platform_model_id).toBe("99340");
  });

  it("点挂上之后改原因（与 SKU），这一行同键重试的正文不变", () => {
    const ids = fakeIds("k");
    const input = linkInput(1);
    const first = openRowLink(ids);
    const sent = sentOf(first, input);
    const inFlight = sending(first, sent);
    const key = inFlight.submission.key;
    // 在路上：不能再点。
    expect(planLink(inFlight, { ...input, reason: "改了的原因" })).toEqual({ kind: "blocked" });

    const unknown = answered(inFlight, UNKNOWN, ids);
    expect(unknown.submission.phase).toBe("unknown");
    const retry = planLink(unknown, { ...input, reason: "改了的原因", draft: pickedDraft(PICKED_B) });
    expect(retry).toEqual({ kind: "send", sent });
    expect(retry.kind === "send" && retry.sent.body.reason).toBe(REASON);

    // 同键重发：键不变，正文是同一份。
    const again = sending(unknown, sent);
    expect(again.submission.key).toBe(key);
    expect(again.sent).toBe(sent);

    // 确定未生效之后照样是同一提交、同一份正文。
    const notApplied = answered(again, unavailable(null), ids);
    expect(notApplied.submission.phase).toBe("notApplied");
    expect(planLink(notApplied, { ...input, reason: "又改了" })).toEqual({ kind: "send", sent });
  });

  it("各行的键互不相同；一行得到确定的结果后换新键", () => {
    const links = [openRowLink(), openRowLink(), openRowLink()];
    expect(new Set(links.map((link) => link.submission.key)).size).toBe(3);
    const ids = fakeIds("k");
    const a = openRowLink(ids);
    const b = openRowLink(ids);
    expect(a.submission.key).not.toBe(b.submission.key);
    const done = answered(sending(a, sentOf(a, linkInput(0))), business(409, "LISTING_SKU_TAKEN", null), ids);
    expect(done.submission.key).not.toBe(a.submission.key);
    expect(done.submission.key).not.toBe(b.submission.key);
  });

  it("每一行一个模型键：入口与两个 ID", () => {
    expect(modelKey(TIKTOK, row(0))).not.toBe(modelKey(TIKTOK, row(1)));
    expect(modelKey(TIKTOK, row(0))).not.toBe(modelKey(SHOPEE, row(0)));
    expect(modelKey(TIKTOK, { itemId: "1", modelId: "23" })).not.toBe(modelKey(TIKTOK, { itemId: "12", modelId: "3" }));
  });
});

describe("没填好就点挂上", () => {
  it("原因没填：标在原因一格（规则同平台商品页的挂上表单），不发请求", () => {
    const plan = planLink(openRowLink(fakeIds("k")), linkInput(0, { reason: "  " }));
    expect(plan).toEqual({ kind: "invalid", reason: REASON_REQUIRED, sku: null });
    expect(reasonFieldError("")).toEqual(REASON_REQUIRED);
    expect(reasonFieldError(REASON)).toBeNull();
    expect(REASON_LABEL).toEqual({ zh: "原因（各行共用）", en: "Reason (used for every row)" });
  });

  it("没查到 SKU：标在这一行，不发请求", () => {
    const typed = draftTyped(EMPTY_DRAFT, "DEMO-TOTE-X");
    const plan = planLink(openRowLink(fakeIds("k")), linkInput(0, { draft: typed }));
    expect(plan).toEqual({ kind: "invalid", reason: null, sku: SKU_NOT_PICKED });
    const view = rowResultView({ kind: "skuMissing", text: SKU_NOT_PICKED }, channelName(ACTIVE_CHANNELS, TIKTOK));
    expect(view?.place).toBe("sku");
  });

  it("查到的 SKU 已停用或已合并：照 pickedSkuIssue 标在 SKU 上，不发请求", () => {
    const inactive = pickedDraft({ ...PICKED_A, status: "inactive" });
    expect(planLink(openRowLink(fakeIds("k")), linkInput(0, { draft: inactive }))).toEqual({
      kind: "skuIssue",
      issue: { kind: "inactive" },
    });
    const merged = pickedDraft({ ...PICKED_A, merged_into_sku_id: SKU_B });
    expect(planLink(openRowLink(fakeIds("k")), linkInput(0, { draft: merged }))).toEqual({
      kind: "skuIssue",
      issue: { kind: "merged", targetId: SKU_B },
    });
    expect(resultAfterPick({ kind: "none" }, { kind: "inactive" })).toEqual({
      kind: "skuIssue",
      issue: { kind: "inactive" },
      targetCode: null,
    });
    // 换成能用的 SKU：SKU 上的旧错误清掉，别的结果留着。
    expect(resultAfterPick({ kind: "skuIssue", issue: { kind: "inactive" }, targetCode: null }, null)).toEqual({ kind: "none" });
    const notice = { kind: "notice", title: READ, detail: null, requestId: null } as const;
    expect(resultAfterPick(notice, null)).toBe(notice);
  });

  it("入口已停用之后各行都不能再挂", () => {
    expect(planLink(openRowLink(fakeIds("k")), linkInput(0, { stopped: true }))).toEqual({ kind: "blocked" });
    expect(rowButton(undefined, true)).toEqual({ label: LINK, disabled: true });
    expect(rowButton(undefined, false)).toEqual({ label: LINK, disabled: false });
  });
});

describe("填的 SKU", () => {
  it("改了编码就当作没查到；去首尾空白后还是查到时那个编码就留着", () => {
    const picked = pickedDraft(PICKED_A);
    expect(picked.picked).toBe(PICKED_A);
    expect(draftTyped(picked, " DEMO-TOTE-NAT ").picked).toBe(PICKED_A);
    expect(draftTyped(picked, "DEMO-TOTE").picked).toBeNull();
    expect(draftPicked(picked, null).picked).toBeNull();
  });

  it("改了编码清掉上次的结果；挂上了的不动", () => {
    expect(resultAfterTyping({ kind: "skuTaken", skuId: SKU_A, requestId: null })).toEqual({ kind: "none" });
    const linked = { kind: "linked", skuCode: "X", replayed: false } as const;
    expect(resultAfterTyping(linked)).toBe(linked);
  });
});

describe("各行互不影响", () => {
  it("两行同时在路上，一行成功一行结果未知：成功的就地变成已挂上，结果未知的只锁它自己，没有放弃", () => {
    const ids = fakeIds("k");
    const keyA = modelKey(TIKTOK, row(0));
    const keyB = modelKey(TIKTOK, row(1));
    const inputA = linkInput(0);
    const inputB = linkInput(1, { draft: pickedDraft(PICKED_B) });
    const openA = openRowLink(ids);
    const openB = openRowLink(ids);
    const sentA = sentOf(openA, inputA);
    const sentB = sentOf(openB, inputB);
    let a = sending(openA, sentA);
    let b = sending(openB, sentB);
    expect(rowInFlight(a) && rowInFlight(b)).toBe(true);
    expect(rowsLockRead({ [keyA]: a, [keyB]: b })).toBe(true);
    expect(rowButton(a, false)).toEqual({ label: LINKING, disabled: true });

    // A 成功。
    const answerA = success(
      listingData({ platform_item_id: "173000482", platform_model_id: "99121", sku_id: SKU_A }),
      true,
    );
    const effect = rowEffect(linkAnswer(answerA), sentA);
    if (effect.kind !== "linked") throw new Error("应当挂上了");
    expect(effect.replayed).toBe(true);
    a = { ...answered(a, answerA, ids), result: { kind: "linked", skuCode: effect.skuCode, replayed: effect.replayed } };
    expect(a.submission.phase).toBe("editing");
    expect(linkedNote(a.result)?.zh).toBe("这次提交之前已成功，显示的是当时的结果。");

    // B 结果未知。
    b = answered(b, UNKNOWN, ids);
    expect(b.submission.phase).toBe("unknown");
    expect(b.sent).toBe(sentB);
    expect(canAbandon(b.submission)).toBe(false);
    expect(sameKeyRetryOnly(b.submission)).toBe(true);
    expect(rowPending(b)).toBe(true);
    expect(rowPending(a)).toBe(false);
    const links: Links = { [keyA]: a, [keyB]: b };
    expect(rowsLockRead(links)).toBe(true);

    // 这一行就地变成已挂上，右上角的数跟着变；B 那一行不变，仍能同键重试。
    const loaded = readArrived(startRead(TIKTOK, 1), 1, { kind: "ok", rows: rows() });
    const placed = placeLinked(loaded, TIKTOK, row(0), effect.listing);
    if (placed.kind !== "ok") throw new Error("列表不见了");
    expect(countRows(placed.rows)).toEqual({ total: 6, open: 3 });
    expect(mountOf(placed.rows[0] as ModelRow)).toEqual({ kind: "linked", skuId: SKU_A });
    expect(placed.rows[1]).toEqual(row(1));
    expect(planLink(a, { ...inputA, row: placed.rows[0] as ModelRow })).toEqual({ kind: "blocked" });
    expect(planLink(b, { ...inputB, row: placed.rows[1] as ModelRow, reason: "别的原因" })).toEqual({
      kind: "send",
      sent: sentB,
    });
    // 换了入口的列表不动。
    expect(placeLinked(loaded, SHOPEE, row(0), effect.listing)).toBe(loaded);
  });

  it("回答里读不出平台商品时用定下来的正文", () => {
    const sent = sentOf(openRowLink(fakeIds("k")), linkInput(1));
    const effect = rowEffect(linkAnswer(success({ odd: true })), sent);
    expect(effect.kind === "linked" && mountOf({ ...row(1), listing: effect.listing })).toEqual({
      kind: "linked",
      skuId: SKU_A,
    });
    expect(placedListing(null, sent.body).platformModelId).toBe("-");
  });

  it("刚挂上与在路上、结果未知的行不管看哪些与找的词都显示", () => {
    const ids = fakeIds("k");
    const keyB = modelKey(TIKTOK, row(1));
    const b = sending(openRowLink(ids), sentOf(openRowLink(ids), linkInput(1)));
    const keep = keepRowFor(TIKTOK, { [keyB]: b }, [modelKey(TIKTOK, row(3))]);
    expect(filterRows(rows(), "open", "nothing-matches", keep).map((r) => r.itemId)).toEqual(["173000733", "173000702"]);
    expect(emptyKind(rows(), "open", "nothing-matches", keep)).toBeNull();
    // 换了入口的键对不上。
    const other = keepRowFor(SHOPEE, { [keyB]: b }, []);
    expect(filterRows(rows(), "open", "nothing-matches", other)).toEqual([]);
  });

  it("刚挂上的编码用查到的", () => {
    expect(rowSkuText({ kind: "loading" }, { [SKU_A]: "DEMO-TOTE-NAT" }, SKU_A)).toBe("DEMO-TOTE-NAT");
    expect(rowSkuText({ kind: "loading" }, {}, SKU_B)).toBe(SKU_B);
  });
});

describe("看有没有挂上", () => {
  const SENT_BODY = {
    channel_id: TIKTOK,
    platform_item_id: "173000733",
    platform_model_id: "-",
    sku_id: SKU_A,
    reason: REASON,
  };
  const SAME = { platform_item_id: "173000733", platform_model_id: "-", sku_id: SKU_A };

  function unknownLink(ids: IdSource): RowLink {
    const first = openRowLink(ids);
    const sent = sentOf(first, linkInput(1));
    return answered(sending(first, sent), UNKNOWN, ids);
  }

  it("同一对 ID 且生效才算挂上", () => {
    const active = listingOf(SAME);
    const inactive = listingOf({ ...SAME, status: "inactive" });
    const otherPair = listingOf({ ...SAME, platform_model_id: "1" });
    expect(findLinked([inactive, otherPair], "173000733", "-")).toBeNull();
    expect(findLinked([inactive, active], "173000733", "-")).toBe(active);
  });

  it("有：翻到后面那一页才看到也算；按入口与 SKU 过滤、不带状态", async () => {
    const urls: string[] = [];
    const replies = [
      ok({ items: [listingData({ ...SAME, status: "inactive" })], next_cursor: "c1" }),
      ok({ items: [listingData(SAME)], next_cursor: null }),
    ];
    const result = await checkLinked(SENT_BODY, { fetch: fakeFetch(replies, urls) });
    expect(result.kind).toBe("linked");
    expect(urls).toHaveLength(2);
    const queryOf = (url: string | undefined) =>
      url === undefined ? new URLSearchParams() : new URLSearchParams(url.slice(url.indexOf("?")));
    const first = queryOf(urls[0]);
    expect(urls[0]?.startsWith("/api/v1/admin/listings?")).toBe(true);
    expect(first.get("channel_id")).toBe(TIKTOK);
    expect(first.get("sku_id")).toBe(SKU_A);
    expect(first.get("status")).toBeNull();
    expect(first.get("after")).toBeNull();
    expect(queryOf(urls[1]).get("after")).toBe("c1");

    const ids = fakeIds("k");
    const unknown = unknownLink(ids);
    const after = checkArrived(checkStarted(unknown), result, ids);
    expect(after.submission.phase).toBe("editing");
    expect(after.submission.key).not.toBe(unknown.submission.key);
    expect(after.result).toEqual({ kind: "linked", skuCode: "DEMO-TOTE-NAT", replayed: false });
    expect(rowPending(after)).toBe(false);
  });

  it("没有：翻完各页才算没有，仍是结果未知，可以用同一提交重试", async () => {
    const urls: string[] = [];
    const replies = [
      ok({ items: [listingData({ ...SAME, platform_model_id: "1" })], next_cursor: "c1" }),
      ok({ items: [listingData({ ...SAME, platform_model_id: "2" })], next_cursor: "c2" }),
      ok({ items: [], next_cursor: null }),
    ];
    const result = await checkLinked(SENT_BODY, { fetch: fakeFetch(replies, urls) });
    expect(result).toEqual({ kind: "notSeen" });
    expect(urls).toHaveLength(3);

    const ids = fakeIds("k");
    const unknown = unknownLink(ids);
    const after = checkArrived(checkStarted(unknown), result, ids);
    expect(after.submission).toBe(unknown.submission);
    expect(after.submission.phase).toBe("unknown");
    expect(after.check).toEqual({ kind: "notSeen" });
    expect(planLink(after, linkInput(1, { reason: "别的" }))).toEqual({ kind: "send", sent: unknown.sent });
    expect(NOT_SEEN.zh).toContain("同一提交重试");
    expect(UNKNOWN_ROW.en).toContain("does not affect this row");
  });

  it("读失败：写没读到、可以再看，仍是结果未知", async () => {
    const replies = [
      ok({ items: [], next_cursor: "c1" }),
      { status: 503, body: { error: { code: "UNAVAILABLE", message: "m", retryable: true, details: null }, request_id: "req_c" } },
    ];
    const result = await checkLinked(SENT_BODY, { fetch: fakeFetch(replies, []) });
    // 第一页没有项就停了，不读第二页。
    expect(result).toEqual({ kind: "notSeen" });

    const failedReplies = [
      ok({ items: [listingData({ ...SAME, platform_model_id: "1" })], next_cursor: "c1" }),
      { status: 503, body: { error: { code: "UNAVAILABLE", message: "m", retryable: true, details: null }, request_id: "req_c" } },
    ];
    const failed: CheckResult = await checkLinked(SENT_BODY, { fetch: fakeFetch(failedReplies, []) });
    expect(failed.kind).toBe("failed");
    expect(failed.kind === "failed" && failed.text.zh).toContain("没读到有没有挂上，可以再看");
    expect(failed.kind === "failed" && failed.text.en).toContain("You can check again.");
    expect(failed.kind === "failed" && failed.requestId).toBe("req_c");

    const ids = fakeIds("k");
    const unknown = unknownLink(ids);
    const after = checkArrived(checkStarted(unknown), failed, ids);
    expect(after.submission.phase).toBe("unknown");
    expect(after.check.kind).toBe("failed");
  });

  it("不在看的时候到的回答不理", () => {
    const ids = fakeIds("k");
    const unknown = unknownLink(ids);
    expect(checkArrived(unknown, { kind: "notSeen" }, ids)).toBe(unknown);
  });
});

describe("挂上被拒", () => {
  const platform = channelName(ACTIVE_CHANNELS, TIKTOK);

  function effectOf(answer: Answer) {
    return rowEffect(linkAnswer(answer), sentOf(openRowLink(fakeIds("k")), linkInput(1)));
  }

  it("LISTING_ALREADY_LINKED：写在这一行，没有挂上、已经挂在哪个 SKU 上，给重新读取", () => {
    const effect = effectOf(business(409, "LISTING_ALREADY_LINKED", { listing_id: LISTING_1, sku_id: SKU_B }));
    expect(effect).toEqual({ kind: "result", result: { kind: "alreadyLinked", skuShown: SKU_B, requestId: "req_biz" } });
    const view = rowResultView({ kind: "alreadyLinked", skuShown: "DEMO-TOTE-NAT", requestId: null }, platform);
    expect(view?.place).toBe("row");
    expect(view?.action).toBe("readAgain");
    expect(view?.text).toEqual({
      zh: "没有挂上：这个规格已经挂在 DEMO-TOTE-NAT 上",
      en: "Not linked: this variation is already linked to DEMO-TOTE-NAT",
    });
  });

  it("LISTING_SKU_TAKEN：标在 SKU 上，先解除那一条或换一个 SKU，给看那一条", () => {
    const effect = effectOf(business(409, "LISTING_SKU_TAKEN", { listing_id: LISTING_1 }));
    expect(effect).toEqual({ kind: "result", result: { kind: "skuTaken", skuId: SKU_A, requestId: "req_biz" } });
    const view = rowResultView({ kind: "skuTaken", skuId: SKU_A, requestId: null }, platform);
    expect(view?.place).toBe("sku");
    expect(view?.action).toBe("viewTaken");
    expect(view?.text).toEqual({
      zh: "这个 SKU 在 TikTok Shop 上已挂着别的规格。先解除那一条，或换一个 SKU。",
      en: "This SKU already has another variation on TikTok Shop. Unlink that one first, or choose another SKU.",
    });
    expect(skuTakenRowHref(TIKTOK, SKU_A)).toBe(`/admin/listings?channel_id=${TIKTOK}&sku_id=${SKU_A}&status=active`);
  });

  it("SKU 找不到、已合并、已停用：标在 SKU 上", () => {
    expect(effectOf(business(422, "SKU_NOT_FOUND", null))).toEqual({
      kind: "result",
      result: { kind: "skuIssue", issue: { kind: "notFound" }, targetCode: null },
    });
    const gone = rowResultView({ kind: "skuIssue", issue: { kind: "notFound" }, targetCode: null }, platform);
    expect(gone?.place).toBe("sku");
    expect(gone?.text).toEqual(SKU_GONE);
    expect(SKU_GONE).toEqual({ zh: "没有 SKU 现在用这个编码", en: "No SKU uses this code now" });

    expect(effectOf(business(409, "SKU_MERGED", { merged_into_sku_id: SKU_B }))).toEqual({
      kind: "result",
      result: { kind: "skuIssue", issue: { kind: "merged", targetId: SKU_B }, targetCode: null },
    });
    const merged = rowResultView(
      { kind: "skuIssue", issue: { kind: "merged", targetId: SKU_B }, targetCode: "DEMO-B" },
      platform,
    );
    expect(merged?.place).toBe("sku");
    expect(merged?.text).toEqual({
      zh: "这个 SKU 已合并到 DEMO-B，请填合并后的编码",
      en: "This SKU was merged into DEMO-B. Enter that code instead.",
    });

    // SKU_INACTIVE 重读这个 SKU 再分；分出来的照样标在 SKU 上。
    expect(effectOf(business(409, "SKU_INACTIVE", null))).toEqual({ kind: "rereadSku", skuId: SKU_A });
    const inactive = rowResultView({ kind: "skuIssue", issue: { kind: "productInactive" }, targetCode: null }, platform);
    expect(inactive?.place).toBe("sku");
    expect(inactive?.text.zh).toBe("所属商品已停用。先启用商品，或换一个 SKU。");
    expect(inactive?.text.en).toBe("Its product is inactive. Reactivate the product first, or choose another SKU.");
  });

  it("入口已停用：写在页面上面，各行都不能再挂", () => {
    const effect = effectOf(business(422, "INVALID_REQUEST", { kind: "platform", status: "inactive", channel_id: TIKTOK }));
    expect(effect).toEqual({ kind: "channelInactive", channelId: TIKTOK, requestId: "req_biz" });
    expect(stoppedText(platform)).toEqual({
      title: { zh: "没有挂上：TikTok Shop 入口已停用", en: "Not linked: the TikTok Shop channel is inactive" },
      detail: {
        zh: "停用的入口不能挂上，这一页的各行都不能再挂。",
        en: "You cannot link on an inactive channel, so no row on this page can be linked.",
      },
    });
  });

  it("其余的码照 errorText 写在这一行", () => {
    const effect = effectOf(business(403, "FORBIDDEN", null));
    if (effect.kind !== "result" || effect.result.kind !== "notice") throw new Error("应当是一句提示");
    expect(effect.result.requestId).toBe("req_biz");
    const view = rowResultView(effect.result, platform);
    expect(view?.place).toBe("row");
    expect(view?.action).toBeNull();
  });

  it("结果未知与进行中看提交键的阶段", () => {
    expect(effectOf(UNKNOWN)).toEqual({ kind: "none" });
  });
});

describe("重新读取", () => {
  it("有行在路上或结果未知时不能读取、不能换平台", () => {
    const ids = fakeIds("k");
    const done = readArrived(startRead(TIKTOK, 1), 1, { kind: "ok", rows: rows() });
    const first = openRowLink(ids);
    const inFlight = sending(first, sentOf(first, linkInput(0)));
    const unknown = answered(inFlight, UNKNOWN, ids);
    const settled = answered(sending(first, sentOf(first, linkInput(0))), business(409, "LISTING_SKU_TAKEN", null), ids);
    const key = modelKey(TIKTOK, row(0));

    expect(rowsLockRead({})).toBe(false);
    expect(rowsLockRead({ [key]: first })).toBe(false);
    expect(rowsLockRead({ [key]: settled })).toBe(false);
    expect(rowsLockRead({ [key]: inFlight })).toBe(true);
    expect(rowsLockRead({ [key]: unknown })).toBe(true);

    expect(canRead(TIKTOK, done, false, rowsLockRead({ [key]: unknown }))).toBe(false);
    expect(readButton(TIKTOK, done, false, true).disabled).toBe(true);
    expect(canRead(TIKTOK, done, false, rowsLockRead({ [key]: settled }))).toBe(true);
  });

  it("读到新的列表后，已填的 SKU 编码按入口与两个 ID 留着", () => {
    const drafts = {
      [modelKey(TIKTOK, row(0))]: pickedDraft(PICKED_A),
      [modelKey(TIKTOK, row(2))]: draftTyped(EMPTY_DRAFT, "DEMO-MUG"),
    };
    const reread = readModels(modelsData([...ITEMS].reverse()));
    if (reread === null) throw new Error("重读的规格没解析出来");
    const byItem = (itemId: string) => {
      const found = reread.find((r) => r.itemId === itemId);
      if (found === undefined) throw new Error(`没有 ${itemId}`);
      return found;
    };
    expect(draftOf(drafts, modelKey(TIKTOK, byItem("173000482"))).skuCode).toBe("DEMO-TOTE-NAT");
    expect(draftOf(drafts, modelKey(TIKTOK, byItem("173000482"))).picked).toBe(PICKED_A);
    expect(draftOf(drafts, modelKey(TIKTOK, byItem("173000611"))).skuCode).toBe("DEMO-MUG");
    expect(draftOf(drafts, modelKey(TIKTOK, byItem("173000733")))).toEqual(EMPTY_DRAFT);
    // 别的入口上同一对 ID 是另一行。
    expect(draftOf(drafts, modelKey(SHOPEE, byItem("173000482")))).toEqual(EMPTY_DRAFT);
  });
});
