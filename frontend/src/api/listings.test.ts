import { describe, expect, it } from "vitest";

import type { PickedSku } from "../components/form";
import { errorText } from "../lib/errorText";
import { PAGE_LIMIT, firstPage } from "../lib/paging";
import type { Answer, ApiError } from "../lib/request";
import { CODE_REQUIRED, REASON_CONTROL, REASON_TOO_LONG, readSku, type Sku } from "./catalog";
import {
  CHANNEL_REQUIRED,
  CODES_NOT_LOADED,
  INITIAL_LISTINGS,
  ITEM_ID_REQUIRED,
  MODEL_ID_REQUIRED,
  NO_FILTER,
  PLATFORM_ID_FORMAT,
  REASON_REQUIRED,
  SKU_IDS_MAX,
  SKU_NOT_FOUND_TEXT,
  SKU_NOT_PICKED,
  abandonedHref,
  activeListingsHref,
  activeListingsLink,
  alreadyLinkedText,
  buildLinkBody,
  channelInactiveDetails,
  channelInactiveText,
  channelOptionText,
  codesArrived,
  emptyLinkForm,
  emptyListText,
  fetchListingsPage,
  fetchSkusByIds,
  formFromListing,
  inactiveIssue,
  isAdminId,
  isPlatformId,
  linkAnswer,
  linkErrors,
  linkedFrom,
  linkedText,
  listingPath,
  listingsArrived,
  listingsHref,
  listingsPath,
  loadLinkForm,
  pageSkuIds,
  pickedSkuIssue,
  platformChannels,
  prefillLinkForm,
  readListing,
  readListingPage,
  readQuery,
  rowActions,
  skuCell,
  skuFilterButton,
  skuInputFilled,
  skuInputView,
  skuIssueText,
  skuTakenHref,
  skuTakenText,
  skusByIdsPath,
  startCodesLoad,
  startListingsLoad,
  type LinkBody,
  type LinkForm,
  type Listing,
  type PlatformChannel,
  type SkusResult,
} from "./listings";
import { POOLS_PATH, readPools } from "./stock";

const SHOPEE = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E1";
const TIKTOK = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E2";
const OLD_SHOP = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E3";
const BACKOFFICE = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E0";
const SKU_A = "sku_01JFA2K7Q9M4X8C3V6B1N5D0ET";
const SKU_B = "sku_01JFA2K7Q9M4X8C3V6B1N5D0EV";
const LISTING_1 = "lst_01JFB2K7Q9M4X8C3V6B1N5D0E1";
const LISTING_2 = "lst_01JFB2K7Q9M4X8C3V6B1N5D0E2";
const TIME = "2026-12-20T02:02:11.000000Z";

const CHANNELS: readonly PlatformChannel[] = [
  { channelId: SHOPEE, platform: "shopee", active: true },
  { channelId: TIKTOK, platform: "tiktok_shop", active: true },
  { channelId: OLD_SHOP, platform: "shopee", active: false },
];

function listingData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    listing_id: LISTING_1,
    channel_id: SHOPEE,
    platform_item_id: "20481516",
    platform_model_id: "7712",
    sku_id: SKU_A,
    status: "active",
    version: 1,
    created_at: TIME,
    updated_at: TIME,
    ...overrides,
  };
}

function listing(overrides: Record<string, unknown> = {}): Listing {
  const value = readListing(listingData(overrides));
  if (value === null) throw new Error("样例平台商品没解析出来");
  return value;
}

function skuData(skuId: string, code: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sku_id: skuId,
    product_id: "prd_01JFA2K7Q9M4X8C3V6B1N5D0EA",
    sku_code: code,
    barcode: null,
    name: "Demo T-shirt",
    reference_price: null,
    status: "active",
    product_status: "active",
    merged_into_sku_id: null,
    version: 1,
    created_at: TIME,
    updated_at: TIME,
    ...overrides,
  };
}

function sku(skuId: string, code: string, overrides: Record<string, unknown> = {}): Sku {
  const value = readSku(skuData(skuId, code, overrides));
  if (value === null) throw new Error("样例 SKU 没解析出来");
  return value;
}

function picked(overrides: Partial<PickedSku> = {}): PickedSku {
  return { sku_id: SKU_A, sku_code: "DEMO-TEE-WHT-L", name: "Demo", status: "active", merged_into_sku_id: null, ...overrides };
}

function form(overrides: Partial<LinkForm> = {}): LinkForm {
  return {
    channelId: SHOPEE,
    itemId: " 20481516 ",
    modelId: "7715",
    skuCode: "DEMO-TEE-WHT-L",
    reason: "  白色 L 码上架 Shopee ",
    ...overrides,
  };
}

function business(status: number, code: string, details: unknown = null, requestId = "req_b"): Answer {
  const error: ApiError = { code, message: "m", retryable: false, details };
  return { kind: "business", status, error, requestId, replayed: false };
}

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

function poolsData(oldShopStatus = "inactive") {
  const channel = (channel_id: string, kind: string, platform: string | null, status: string) => ({
    channel_id,
    kind,
    platform,
    platform_shop_id: platform === null ? null : "1000",
    status,
    connection_mode: null,
    connection_status: null,
  });
  return {
    items: [
      {
        pool_id: "pol_01JFZ8M3Q7K2V9T4X6B0C5D1EA",
        status: "live",
        went_live_at: TIME,
        channels: [
          channel(TIKTOK, "platform", "tiktok_shop", "active"),
          channel(BACKOFFICE, "backoffice", null, "active"),
          channel(OLD_SHOP, "platform", "shopee", oldShopStatus),
          channel(SHOPEE, "platform", "shopee", "active"),
        ],
      },
    ],
  };
}

function unavailable() {
  return {
    status: 503,
    body: { error: { code: "UNAVAILABLE", message: "m", retryable: true, details: null }, request_id: "req_503" },
  };
}

// --- 平台商品 ID 与规格 ID 的格式 ---

describe("isPlatformId", () => {
  it("1 到 64 个字母、数字、点、下划线、冒号、减号，区分大小写都收", () => {
    expect(isPlatformId("20481516")).toBe(true);
    expect(isPlatformId("aB.c_d:e-F")).toBe(true);
    expect(isPlatformId("-")).toBe(true);
    expect(isPlatformId("x".repeat(64))).toBe(true);
  });

  it("空的、超过 64 个、带空白或别的字符的不合格；自己不去空白", () => {
    expect(isPlatformId("")).toBe(false);
    expect(isPlatformId("x".repeat(65))).toBe(false);
    expect(isPlatformId(" 20481516")).toBe(false);
    expect(isPlatformId("20481516 ")).toBe(false);
    expect(isPlatformId("2048\n")).toBe(false);
    expect(isPlatformId("20481516 / 7715")).toBe(false);
    expect(isPlatformId("规格")).toBe(false);
    expect(isPlatformId("a+b")).toBe(false);
  });
});

// --- 挂上的正文 ---

describe("buildLinkBody", () => {
  it("两个 ID 与原因去首尾空白后提交，SKU 用查到的 sku_id", () => {
    const result = buildLinkBody(form(), CHANNELS, picked());
    const body: LinkBody = {
      channel_id: SHOPEE,
      platform_item_id: "20481516",
      platform_model_id: "7715",
      sku_id: SKU_A,
      reason: "白色 L 码上架 Shopee",
    };
    expect(result).toEqual({ kind: "ready", body });
  });

  it("没有规格填减号", () => {
    const result = buildLinkBody(form({ modelId: " - " }), CHANNELS, picked());
    expect(result.kind === "ready" && result.body.platform_model_id).toBe("-");
  });

  it("字段没填对：不发请求，错误写在各字段下", () => {
    const result = buildLinkBody(
      form({ channelId: OLD_SHOP, itemId: "20481516 / 7715", modelId: "  ", reason: " " }),
      CHANNELS,
      picked(),
    );
    expect(result).toEqual({
      kind: "invalid",
      errors: {
        channel: CHANNEL_REQUIRED,
        itemId: PLATFORM_ID_FORMAT,
        modelId: MODEL_ID_REQUIRED,
        sku: null,
        reason: REASON_REQUIRED,
      },
    });
  });

  it("平台商品 ID 空的写请填；65 个字符写格式", () => {
    expect(linkErrors(form({ itemId: "" }), CHANNELS, picked()).itemId).toBe(ITEM_ID_REQUIRED);
    expect(linkErrors(form({ itemId: "1".repeat(65) }), CHANNELS, picked()).itemId).toBe(PLATFORM_ID_FORMAT);
    expect(linkErrors(form({ modelId: "7 7" }), CHANNELS, picked()).modelId).toBe(PLATFORM_ID_FORMAT);
  });

  it("原因去空白后 1 到 500 个字符、不含控制字符", () => {
    expect(linkErrors(form({ reason: "x".repeat(500) }), CHANNELS, picked()).reason).toBeNull();
    expect(linkErrors(form({ reason: ` ${"字".repeat(500)} ` }), CHANNELS, picked()).reason).toBeNull();
    expect(linkErrors(form({ reason: "x".repeat(501) }), CHANNELS, picked()).reason).toBe(REASON_TOO_LONG);
    expect(linkErrors(form({ reason: "a\tb" }), CHANNELS, picked()).reason).toBe(REASON_CONTROL);
    expect(linkErrors(form({ reason: "" }), CHANNELS, picked()).reason).toBe(REASON_REQUIRED);
  });

  it("SKU 没填写请填编码；填了没查到写还没有查到", () => {
    expect(linkErrors(form({ skuCode: " " }), CHANNELS, null).sku).toBe(CODE_REQUIRED);
    expect(linkErrors(form(), CHANNELS, null).sku).toBe(SKU_NOT_PICKED);
    expect(buildLinkBody(form(), CHANNELS, null).kind).toBe("invalid");
  });

  it("查到的 SKU 停用或已合并：写在 SKU 字段下，不发请求", () => {
    expect(buildLinkBody(form(), CHANNELS, picked({ status: "inactive" }))).toEqual({
      kind: "skuIssue",
      issue: { kind: "inactive" },
    });
    expect(buildLinkBody(form(), CHANNELS, picked({ status: "inactive", merged_into_sku_id: SKU_B }))).toEqual({
      kind: "skuIssue",
      issue: { kind: "merged", targetId: SKU_B },
    });
    expect(pickedSkuIssue(picked())).toBeNull();
  });

  it("空表单预选第一个启用的入口；没有启用的入口时为空", () => {
    expect(emptyLinkForm(CHANNELS).channelId).toBe(SHOPEE);
    expect(emptyLinkForm([CHANNELS[2] as PlatformChannel]).channelId).toBe("");
  });

  it("重新挂上照那一条填好平台、两个 ID 与 SKU 编码，原因留空", () => {
    expect(prefillLinkForm(listing({ status: "inactive", platform_model_id: "-" }), "DEMO-TEE-BLK-L")).toEqual({
      channelId: SHOPEE,
      itemId: "20481516",
      modelId: "-",
      skuCode: "DEMO-TEE-BLK-L",
      reason: "",
    });
  });
});

// --- 查询串 ---

describe("readQuery 与 listingsHref", () => {
  it("筛选、form 与 listing_id 来回转换", () => {
    const filter = { channelId: SHOPEE, skuId: SKU_A, status: "inactive" as const };
    const href = listingsHref(filter, { listingId: LISTING_1 });
    expect(href).toBe(
      `/admin/listings?channel_id=${SHOPEE}&sku_id=${SKU_A}&status=inactive&form=link&listing_id=${LISTING_1}`,
    );
    expect(readQuery(href.slice(href.indexOf("?")))).toEqual({ filter, form: { listingId: LISTING_1 } });
    expect(listingsHref(NO_FILTER)).toBe("/admin/listings");
    expect(listingsHref(NO_FILTER, { listingId: null })).toBe("/admin/listings?form=link");
  });

  it("返回列表时去掉 form 与 listing_id，筛选还在", () => {
    const query = readQuery(`?status=active&form=link&listing_id=${LISTING_1}&sku_id=${SKU_A}`);
    expect(listingsHref(query.filter)).toBe(`/admin/listings?sku_id=${SKU_A}&status=active`);
  });

  it("格式不对的当作没有", () => {
    expect(readQuery("?channel_id=shopee&sku_id=DEMO-TEE&status=all&form=edit&listing_id=1")).toEqual({
      filter: NO_FILTER,
      form: null,
    });
    expect(readQuery(`?sku_id=${SKU_A.toLowerCase()}`).filter.skuId).toBeNull();
    expect(readQuery("?form=link&listing_id=lst_x").form).toEqual({ listingId: null });
    // 只有 form=link 时才看 listing_id。
    expect(readQuery(`?listing_id=${LISTING_1}`).form).toBeNull();
    expect(isAdminId(SKU_A)).toBe(true);
    expect(isAdminId(`${SKU_A}0`)).toBe(false);
    expect(isAdminId("sku_01JFA2K7Q9M4X8C3V6B1N5D0EI")).toBe(false);
  });

  it("SKU 页与商品页的链接：按这个 SKU 过滤、只看生效的", () => {
    expect(activeListingsHref(SKU_A)).toBe(`/admin/listings?sku_id=${SKU_A}&status=active`);
    expect(readQuery(activeListingsHref(SKU_A).slice(16)).filter).toEqual({
      channelId: null,
      skuId: SKU_A,
      status: "active",
    });
  });

  it("停用被拒的回答才给链接：商品页取 details 的 sku_id，SKU 页用自己的", () => {
    const fromProduct = business(409, "SKU_HAS_ACTIVE_LISTINGS", { sku_id: SKU_B, listing_ids: [LISTING_1] });
    expect(activeListingsLink(fromProduct, null)).toBe(activeListingsHref(SKU_B));
    const fromSku = business(409, "SKU_HAS_ACTIVE_LISTINGS", { listing_ids: [LISTING_1] });
    expect(activeListingsLink(fromSku, SKU_A)).toBe(activeListingsHref(SKU_A));
    expect(activeListingsLink(fromSku, null)).toBeNull();
    expect(activeListingsLink(business(409, "VERSION_CONFLICT"), SKU_A)).toBeNull();
    expect(activeListingsLink(null, SKU_A)).toBeNull();
  });

  it("放弃结果未知的提交：只按入口与 SKU 过滤、不带状态", () => {
    expect(abandonedHref({ channel_id: SHOPEE, sku_id: SKU_A })).toBe(
      `/admin/listings?channel_id=${SHOPEE}&sku_id=${SKU_A}`,
    );
  });
});

describe("接口路径", () => {
  it("列表带筛选、limit 与 after；单个读与按 ids 读", () => {
    expect(listingsPath({ channelId: SHOPEE, skuId: null, status: "active" }, LISTING_1)).toBe(
      `/api/v1/admin/listings?channel_id=${SHOPEE}&status=active&limit=${String(PAGE_LIMIT)}&after=${LISTING_1}`,
    );
    expect(listingsPath(NO_FILTER, null)).toBe(`/api/v1/admin/listings?limit=${String(PAGE_LIMIT)}`);
    expect(listingPath(LISTING_1)).toBe(`/api/v1/admin/listings/${LISTING_1}`);
    expect(skusByIdsPath([SKU_A, SKU_B])).toBe(`/api/v1/admin/skus?ids=${SKU_A}%2C${SKU_B}`);
  });
});

// --- 入口 ---

describe("platformChannels", () => {
  it("只要 platform 入口（含停用的），按 channel_id 升序", () => {
    const pools = readPools(poolsData());
    if (pools === null) throw new Error("没解析出来");
    expect(platformChannels(pools)).toEqual([
      { channelId: SHOPEE, platform: "shopee", active: true },
      { channelId: TIKTOK, platform: "tiktok_shop", active: true },
      { channelId: OLD_SHOP, platform: "shopee", active: false },
    ]);
  });

  it("筛选下拉里停用的入口另标出来", () => {
    expect(channelOptionText(CHANNELS[0] as PlatformChannel)).toEqual({ zh: "Shopee", en: "Shopee" });
    expect(channelOptionText(CHANNELS[2] as PlatformChannel)).toEqual({
      zh: "Shopee（入口已停用）",
      en: "Shopee (channel inactive)",
    });
  });
});

// --- 每条能做什么 ---

describe("rowActions", () => {
  it("生效的：没有重新挂上（改挂与解除由 CORE-TASK-174 加）", () => {
    expect(rowActions(listing(), CHANNELS)).toEqual({ channelInactive: false, linkAgain: false });
  });

  it("已解除的：有重新挂上", () => {
    expect(rowActions(listing({ status: "inactive" }), CHANNELS)).toEqual({ channelInactive: false, linkAgain: true });
  });

  it("入口已停用的：标出来，不给重新挂上", () => {
    expect(rowActions(listing({ status: "inactive", channel_id: OLD_SHOP }), CHANNELS)).toEqual({
      channelInactive: true,
      linkAgain: false,
    });
    expect(rowActions(listing({ channel_id: OLD_SHOP }), CHANNELS)).toEqual({ channelInactive: true, linkAgain: false });
  });

  it("读不到入口的：不给重新挂上，也不标停用", () => {
    expect(rowActions(listing({ status: "inactive", channel_id: BACKOFFICE }), CHANNELS)).toEqual({
      channelInactive: false,
      linkAgain: false,
    });
  });
});

// --- 列表与编码 ---

describe("列表的读取", () => {
  it("先读入口再读列表；解析出每一条", async () => {
    const urls: string[] = [];
    const fetch = fakeFetch(
      [ok(poolsData()), ok({ items: [listingData(), listingData({ listing_id: LISTING_2 })], next_cursor: LISTING_2 })],
      urls,
    );
    const result = await fetchListingsPage({ channelId: SHOPEE, skuId: null, status: null }, null, { fetch });
    expect(urls).toEqual([POOLS_PATH, listingsPath({ channelId: SHOPEE, skuId: null, status: null }, null)]);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.listings.map((item) => item.listingId)).toEqual([LISTING_1, LISTING_2]);
      expect(result.nextCursor).toBe(LISTING_2);
      expect(result.channels).toHaveLength(3);
    }
  });

  it("GET pools 读失败当作整个列表读失败，不再读列表", async () => {
    const urls: string[] = [];
    const result = await fetchListingsPage(NO_FILTER, null, { fetch: fakeFetch([unavailable()], urls) });
    expect(urls).toEqual([POOLS_PATH]);
    expect(result).toEqual({
      kind: "failed",
      text: { zh: "服务暂时不可用，没有读到列表", en: "Service unavailable. The list was not loaded." },
      requestId: "req_503",
    });
  });

  it("形状不对的一页为 null", () => {
    expect(readListingPage({ items: [listingData({ version: "1" })], next_cursor: null })).toBeNull();
    expect(readListingPage({ items: [], next_cursor: 3 })).toBeNull();
    expect(readListingPage({ items: [], next_cursor: null })).toEqual({ listings: [], nextCursor: null });
  });

  it("读取中不留旧内容，迟到的回答丢掉", () => {
    const ok1 = { kind: "ok" as const, listings: [listing()], nextCursor: null, channels: CHANNELS };
    const loaded = listingsArrived(INITIAL_LISTINGS, 1, ok1);
    expect(loaded.view).toBe(ok1);
    const reloading = startListingsLoad(loaded, firstPage(), 2);
    expect(reloading.view).toEqual({ kind: "loading" });
    expect(reloading.codes).toEqual({ kind: "loading" });
    expect(listingsArrived(reloading, 1, ok1)).toBe(reloading);
  });
});

describe("SKU 编码", () => {
  it("每页去重后按 ids 读一次", async () => {
    expect(pageSkuIds([listing(), listing({ listing_id: LISTING_2 }), listing({ sku_id: SKU_B })])).toEqual([
      SKU_A,
      SKU_B,
    ]);
    const urls: string[] = [];
    const fetch = fakeFetch([ok({ skus: [skuData(SKU_A, "DEMO-TEE-BLK-M")] })], urls);
    const result = await fetchSkusByIds([SKU_A, SKU_B], { fetch });
    expect(urls).toEqual([skusByIdsPath([SKU_A, SKU_B])]);
    expect(result.kind === "ok" && [...result.skus.keys()]).toEqual([SKU_A]);
  });

  it("一个也没有时不发请求；超过 100 个分批", async () => {
    const none: string[] = [];
    expect((await fetchSkusByIds([], { fetch: fakeFetch([], none) })).kind).toBe("ok");
    expect(none).toEqual([]);
    const ids = Array.from({ length: SKU_IDS_MAX + 1 }, (_, i) => `sku_${String(i)}`);
    const urls: string[] = [];
    await fetchSkusByIds(ids, { fetch: fakeFetch([ok({ skus: [] }), ok({ skus: [] })], urls) });
    expect(urls).toHaveLength(2);
  });

  it("编码读失败时列表照样显示，先写 SKU ID", async () => {
    const result = await fetchSkusByIds([SKU_A], { fetch: fakeFetch([unavailable()], []) });
    expect(result).toEqual({ kind: "failed", text: CODES_NOT_LOADED, requestId: "req_503" });
    expect(skuCell(result, SKU_A)).toEqual({ text: SKU_A, code: false });
    expect(skuCell({ kind: "loading" }, SKU_A)).toEqual({ text: SKU_A, code: false });
    const codes: SkusResult = { kind: "ok", skus: new Map([[SKU_A, sku(SKU_A, "DEMO-TEE-BLK-M")]]) };
    expect(skuCell(codes, SKU_A)).toEqual({ text: "DEMO-TEE-BLK-M", code: true });
    expect(skuCell(codes, SKU_B)).toEqual({ text: SKU_B, code: false });
  });

  it("只重读编码：列表不动；换了页或又重读过的回答丢掉", () => {
    const ok1 = { kind: "ok" as const, listings: [listing()], nextCursor: null, channels: CHANNELS };
    const loaded = listingsArrived(INITIAL_LISTINGS, 1, ok1);
    const failed: SkusResult = { kind: "failed", text: CODES_NOT_LOADED, requestId: null };
    const withFailure = codesArrived(loaded, 1, 1, failed);
    expect(withFailure.codes).toBe(failed);
    const retrying = startCodesLoad(withFailure, 2);
    expect(retrying.view).toBe(ok1);
    expect(codesArrived(retrying, 1, 1, { kind: "ok", skus: new Map() })).toBe(retrying);
    expect(codesArrived(retrying, 2, 2, { kind: "ok", skus: new Map() })).toBe(retrying);
    expect(codesArrived(retrying, 1, 2, { kind: "ok", skus: new Map() }).codes.kind).toBe("ok");
  });
});

describe("SKU 筛选的输入框", () => {
  it("带着 sku_id 打开：填编码，读不到就填 ID；按钮是清除", () => {
    const empty = skuInputView({ forId: null, input: "", filled: null }, SKU_A);
    expect(empty).toEqual({ forId: SKU_A, input: "", filled: null });
    const codes: SkusResult = { kind: "ok", skus: new Map([[SKU_A, sku(SKU_A, "DEMO-TEE-BLK-M")]]) };
    const filled = skuInputFilled(empty, SKU_A, codes);
    expect(filled).toEqual({ forId: SKU_A, input: "DEMO-TEE-BLK-M", filled: "DEMO-TEE-BLK-M" });
    expect(skuFilterButton(filled, SKU_A)).toBe("clear");
    expect(skuInputFilled(empty, SKU_A, { kind: "failed", text: CODES_NOT_LOADED, requestId: null }).input).toBe(SKU_A);
  });

  it("改了输入框是查找；查找时已填好的不被迟到的读取改掉", () => {
    const typed = { forId: SKU_A, input: "DEMO-TEE-BLK-L", filled: "DEMO-TEE-BLK-M" };
    expect(skuFilterButton(typed, SKU_A)).toBe("find");
    expect(skuFilterButton({ forId: null, input: "", filled: null }, null)).toBe("find");
    const known = { forId: SKU_A, input: "DEMO-TEE-BLK-M", filled: "DEMO-TEE-BLK-M" };
    expect(skuInputFilled(known, SKU_A, { kind: "failed", text: CODES_NOT_LOADED, requestId: null })).toBe(known);
  });

  it("没有内容时的那句分有没有筛选", () => {
    expect(emptyListText(NO_FILTER).zh).toBe("还没有平台商品。挂上之后，平台来的订单才找得到 SKU。");
    expect(emptyListText({ ...NO_FILTER, status: "inactive" })).toEqual({
      zh: "没有符合条件的平台商品",
      en: "No platform listings match these filters",
    });
  });
});

// --- 提交的回答 ---

describe("linkAnswer", () => {
  it("成功：读出回答里的平台商品与重放标记", () => {
    const answer: Answer = { kind: "success", status: 201, data: listingData(), requestId: "r", replayed: true };
    expect(linkAnswer(answer)).toEqual({ kind: "linked", listing: listing(), replayed: true });
  });

  it("两个专有 409 取 details", () => {
    expect(linkAnswer(business(409, "LISTING_ALREADY_LINKED", { listing_id: LISTING_1, sku_id: SKU_B }))).toEqual({
      kind: "alreadyLinked",
      listingId: LISTING_1,
      skuId: SKU_B,
      requestId: "req_b",
    });
    expect(
      linkAnswer(business(409, "LISTING_SKU_TAKEN", { channel_id: SHOPEE, sku_id: SKU_A, listing_id: LISTING_2 })),
    ).toEqual({ kind: "skuTaken", listingId: LISTING_2, requestId: "req_b" });
    expect(linkAnswer(business(409, "LISTING_SKU_TAKEN"))).toEqual({
      kind: "skuTaken",
      listingId: null,
      requestId: "req_b",
    });
  });

  it("入口已停用：422 的 details 带 kind 与 status", () => {
    const answer = business(422, "INVALID_REQUEST", { channel_id: SHOPEE, kind: "platform", status: "inactive" });
    expect(linkAnswer(answer)).toEqual({ kind: "channelInactive", channelId: SHOPEE, requestId: "req_b" });
    const other = business(422, "INVALID_REQUEST", { field: "platform_item_id" });
    expect(channelInactiveDetails((other as { error: ApiError }).error)).toBeNull();
    const result = linkAnswer(other);
    expect(result.kind === "notice" && result.title).toEqual(errorText("INVALID_REQUEST"));
    expect(result.kind === "notice" && result.detail?.zh).toBe('m {"field":"platform_item_id"}');
  });

  it("SKU 不能用都标在 SKU 字段下；SKU_INACTIVE 要重读", () => {
    expect(linkAnswer(business(404, "SKU_NOT_FOUND", { sku_ids: [SKU_A] }))).toEqual({
      kind: "skuIssue",
      issue: { kind: "notFound" },
    });
    expect(linkAnswer(business(409, "SKU_MERGED", { sku_id: SKU_A, merged_into_sku_id: SKU_B }))).toEqual({
      kind: "skuIssue",
      issue: { kind: "merged", targetId: SKU_B },
    });
    expect(linkAnswer(business(409, "SKU_INACTIVE", { sku_ids: [SKU_A] }))).toEqual({
      kind: "skuIssue",
      issue: "reread",
    });
  });

  it("其余的码用 errorText；结果未知不在这里写", () => {
    const result = linkAnswer(business(409, "SKU_MERGE_IN_PROGRESS"));
    expect(result).toEqual({ kind: "notice", title: errorText("SKU_MERGE_IN_PROGRESS"), detail: null, requestId: "req_b" });
    expect(linkAnswer({ kind: "unknown", status: null, reason: "network", requestId: null })).toEqual({ kind: "none" });
  });
});

describe("两个专有 409 的说明", () => {
  it("LISTING_ALREADY_LINKED：写现在挂在哪个 SKU，要换 SKU 用改挂", () => {
    expect(alreadyLinkedText("DEMO-MUG-WHT")).toEqual({
      title: {
        zh: "没有挂上：这个规格已经挂在 DEMO-MUG-WHT 上",
        en: "Not linked: this variation is already linked to DEMO-MUG-WHT",
      },
      detail: { zh: "要换 SKU，用改挂。", en: "To change its SKU, use Relink." },
    });
    // 编码读不到时页面写 ID。
    expect(alreadyLinkedText(SKU_B).title.zh).toContain(SKU_B);
    expect(alreadyLinkedText(null).title.en).toBe("Not linked: this variation is already linked");
  });

  it("LISTING_SKU_TAKEN：写那一条的两个 ID，链到按入口与 SKU 过滤、只看生效的", () => {
    const shopee = { zh: "Shopee", en: "Shopee" };
    expect(skuTakenText("link", "DEMO-TEE-BLK-M", shopee, listing(), LISTING_1)).toEqual({
      title: {
        zh: "没有挂上：DEMO-TEE-BLK-M 在 Shopee 上已挂着别的规格",
        en: "Not linked: DEMO-TEE-BLK-M already has another variation on Shopee",
      },
      detail: {
        zh: "商品 ID 20481516，规格 ID 7712。先解除那一条，或换一个 SKU。",
        en: "Item ID 20481516, variation ID 7712. Unlink that one first, or choose another SKU.",
      },
    });
    expect(skuTakenHref(SHOPEE, SKU_A)).toBe(`/admin/listings?channel_id=${SHOPEE}&sku_id=${SKU_A}&status=active`);
  });

  it("标题里的动作是参数（改挂写没有改挂）；那一条读不到时写它的 ID", () => {
    const shopee = { zh: "Shopee", en: "Shopee" };
    const text = skuTakenText("relink", "DEMO-TEE-BLK-M", shopee, null, LISTING_2);
    expect(text.title.zh).toBe("没有改挂：DEMO-TEE-BLK-M 在 Shopee 上已挂着别的规格");
    expect(text.title.en).toBe("Not relinked: DEMO-TEE-BLK-M already has another variation on Shopee");
    expect(text.detail).toEqual({
      zh: `平台商品 ${LISTING_2}。先解除那一条，或换一个 SKU。`,
      en: `Listing ${LISTING_2}. Unlink that one first, or choose another SKU.`,
    });
    expect(skuTakenText("link", SKU_A, shopee, null, null).detail.en).toBe(
      "Unlink that one first, or choose another SKU.",
    );
  });

  it("入口已停用：提交被拒与打开时就看出来的两种", () => {
    const shopee = { zh: "Shopee", en: "Shopee" };
    expect(channelInactiveText(shopee, "link")).toEqual({
      title: { zh: "没有挂上：Shopee 入口已停用", en: "Not linked: the Shopee channel is inactive" },
      detail: { zh: "停用的入口不能挂上或改挂。", en: "You cannot link or relink on an inactive channel." },
    });
    expect(channelInactiveText(shopee, null).title).toEqual({
      zh: "Shopee 入口已停用",
      en: "The Shopee channel is inactive",
    });
  });
});

describe("SKU 不能用的说明", () => {
  it("SKU_INACTIVE 后重读：分清是 SKU 还是所属商品停用", () => {
    expect(inactiveIssue(sku(SKU_A, "A", { status: "inactive" }))).toEqual({ kind: "inactive" });
    expect(inactiveIssue(sku(SKU_A, "A", { product_status: "inactive" }))).toEqual({ kind: "productInactive" });
    expect(inactiveIssue(null)).toEqual({ kind: "inactiveUnknown" });
    expect(skuIssueText({ kind: "inactive" })).toEqual({
      zh: "这个 SKU 已停用。先启用它，或换一个。",
      en: "This SKU is inactive. Reactivate it first, or choose another.",
    });
    expect(skuIssueText({ kind: "productInactive" })).toEqual({
      zh: "所属商品已停用。先启用商品，或换一个 SKU。",
      en: "Its product is inactive. Reactivate the product first, or choose another SKU.",
    });
    // 读不到用 errorText.ts 的那句。
    expect(skuIssueText({ kind: "inactiveUnknown" })).toEqual(errorText("SKU_INACTIVE"));
  });

  it("已合并写合并到的编码，读不到写 ID；没有编码的写查不到", () => {
    expect(skuIssueText({ kind: "merged", targetId: SKU_B }, "DEMO-TEE-BLK-M")).toEqual({
      zh: "这个 SKU 已合并到 DEMO-TEE-BLK-M，请填合并后的编码",
      en: "This SKU was merged into DEMO-TEE-BLK-M. Enter that code instead.",
    });
    expect(skuIssueText({ kind: "merged", targetId: SKU_B }).zh).toContain(SKU_B);
    expect(skuIssueText({ kind: "merged", targetId: null })).toEqual(errorText("SKU_MERGED"));
    expect(skuIssueText({ kind: "notFound" })).toBe(SKU_NOT_FOUND_TEXT);
  });
});

describe("成功提示", () => {
  it("写挂上了哪一条与挂在哪个 SKU", () => {
    const body: LinkBody = {
      channel_id: SHOPEE,
      platform_item_id: "20481516",
      platform_model_id: "7715",
      sku_id: SKU_A,
      reason: "r",
    };
    const linked = linkedFrom(null, body, CHANNELS, "DEMO-TEE-WHT-L", false);
    expect(linkedText(linked)).toEqual({
      title: { zh: "已挂上：Shopee 20481516，规格 7715", en: "Linked: Shopee 20481516, variation 7715" },
      detail: { zh: "挂在 DEMO-TEE-WHT-L 上。还没有配额。", en: "Linked to DEMO-TEE-WHT-L. It has no quota yet." },
    });
    const noModel = linkedFrom(listing({ platform_model_id: "-", channel_id: TIKTOK }), body, CHANNELS, "X", true);
    expect(linkedText(noModel).title).toEqual({
      zh: "已挂上：TikTok Shop 20481516，无规格",
      en: "Linked: TikTok Shop 20481516, no variation",
    });
    expect(noModel.replayed).toBe(true);
  });
});

// --- 打开表单 ---

describe("loadLinkForm", () => {
  it("挂上：只读入口，空表单", async () => {
    const urls: string[] = [];
    const result = await loadLinkForm(null, { fetch: fakeFetch([ok(poolsData())], urls) });
    expect(urls).toEqual([POOLS_PATH]);
    expect(result.kind === "ok" && result.prefill).toBeNull();
  });

  it("重新挂上：读那一条，按 ids 换成编码填好", async () => {
    const urls: string[] = [];
    const fetch = fakeFetch(
      [
        ok(poolsData()),
        ok(listingData({ status: "inactive" })),
        ok({ skus: [skuData(SKU_A, "DEMO-TEE-BLK-L")] }),
      ],
      urls,
    );
    const result = await loadLinkForm(LISTING_1, { fetch });
    expect(urls).toEqual([POOLS_PATH, listingPath(LISTING_1), skusByIdsPath([SKU_A])]);
    expect(result.kind === "ok" && result.prefill?.skuCode).toBe("DEMO-TEE-BLK-L");
  });

  it("读到的那一条仍生效也照样填好（提交后由服务端答 LISTING_ALREADY_LINKED）", () => {
    const codes: SkusResult = { kind: "ok", skus: new Map() };
    const result = formFromListing(listing(), CHANNELS, codes);
    expect(result.kind === "ok" && result.prefill?.itemId).toBe("20481516");
    expect(result.kind === "ok" && result.prefill?.skuCode).toBe("");
  });

  it("那一条的入口已停用：不显示表单", () => {
    const result = formFromListing(listing({ channel_id: OLD_SHOP, status: "inactive" }), CHANNELS, {
      kind: "ok",
      skus: new Map(),
    });
    expect(result).toEqual({ kind: "channelInactive", platform: { zh: "Shopee", en: "Shopee" } });
  });

  it("不存在或读失败：不显示表单", async () => {
    const notFound = {
      status: 404,
      body: { error: { code: "LISTING_NOT_FOUND", message: "m", retryable: false, details: null }, request_id: "r" },
    };
    expect(await loadLinkForm(LISTING_1, { fetch: fakeFetch([ok(poolsData()), notFound], []) })).toEqual({
      kind: "notFound",
    });
    expect(await loadLinkForm(LISTING_1, { fetch: fakeFetch([ok(poolsData()), unavailable()], []) })).toEqual({
      kind: "failed",
      text: { zh: "服务暂时不可用，没有读到这条平台商品", en: "Service unavailable. This listing was not loaded." },
      requestId: "req_503",
    });
  });
});
