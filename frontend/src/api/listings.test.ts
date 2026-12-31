import { describe, expect, it } from "vitest";

import type { PickedSku } from "../components/form";
import { errorText } from "../lib/errorText";
import { PAGE_LIMIT, firstPage } from "../lib/paging";
import type { Answer, ApiError } from "../lib/request";
import { CODE_REQUIRED, REASON_CONTROL, REASON_TOO_LONG, readSku, stockSkuHref, type Sku } from "./catalog";
import {
  BACK_TO_LISTINGS,
  CHANGE_QUOTA,
  CHANNEL_REQUIRED,
  CODES_NOT_LOADED,
  EMPTY_CHANGE_FORM,
  INITIAL_LISTINGS,
  LINK_AGAIN,
  RELINK_IT,
  SAME_SKU,
  SET_QUOTA,
  alreadyLinkedLink,
  alreadyTargetNotice,
  buildChangeBody,
  buildRelinkBody,
  buildUnlinkBody,
  changeAbandonedHref,
  changeAnswer,
  changeAsideText,
  changeErrors,
  changeHref,
  changeLoadFrom,
  changePath,
  changedFrom,
  changedLink,
  changedText,
  conflictRereadFailedText,
  conflictText,
  hasQuotaNotice,
  loadChangeForm,
  rereadOutcome,
  targetSkuId,
  unlinkedNotice,
  type ChangeForm,
  type RelinkBody,
  type UnlinkBody,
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
  skuShown,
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
import { POOLS_PATH, REPLAYED_TEXT, readPools } from "./stock";

const SHOPEE = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E1";
const TIKTOK = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E2";
const OLD_SHOP = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E3";
const BACKOFFICE = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E0";
const SKU_A = "sku_01JFA2K7Q9M4X8C3V6B1N5D0ET";
const SKU_B = "sku_01JFA2K7Q9M4X8C3V6B1N5D0EV";
const SKU_C = "sku_01JFA2K7Q9M4X8C3V6B1N5D0EW";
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

  it("网址里的入口是启用中的平台入口时先选它；没有、停用或认不得时照旧选第一个启用的", () => {
    expect(emptyLinkForm(CHANNELS, TIKTOK).channelId).toBe(TIKTOK);
    expect(emptyLinkForm(CHANNELS, null).channelId).toBe(SHOPEE);
    expect(emptyLinkForm(CHANNELS, OLD_SHOP).channelId).toBe(SHOPEE);
    expect(emptyLinkForm(CHANNELS, BACKOFFICE).channelId).toBe(SHOPEE);
    expect(emptyLinkForm([CHANNELS[2] as PlatformChannel], OLD_SHOP).channelId).toBe("");
  });

  it("去手填的地址带着入口打开挂上表单，读回来的 channel_id 就是先选的那个", () => {
    const href = listingsHref({ channelId: TIKTOK, skuId: null, status: null }, { kind: "link", listingId: null });
    const query = readQuery(href.slice(href.indexOf("?")));
    expect(query.form).toEqual({ kind: "link", listingId: null });
    expect(emptyLinkForm(CHANNELS, query.filter.channelId).channelId).toBe(TIKTOK);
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
    const href = listingsHref(filter, { kind: "link", listingId: LISTING_1 });
    expect(href).toBe(
      `/admin/listings?channel_id=${SHOPEE}&sku_id=${SKU_A}&status=inactive&form=link&listing_id=${LISTING_1}`,
    );
    expect(readQuery(href.slice(href.indexOf("?")))).toEqual({ filter, form: { kind: "link", listingId: LISTING_1 } });
    expect(listingsHref(NO_FILTER)).toBe("/admin/listings");
    expect(listingsHref(NO_FILTER, { kind: "link", listingId: null })).toBe("/admin/listings?form=link");
  });

  it("改挂与解除：form=relink、form=unlink 带 listing_id，来回转换", () => {
    const filter = { channelId: SHOPEE, skuId: null, status: "active" as const };
    const relink = changeHref(filter, "relink", LISTING_1);
    expect(relink).toBe(`/admin/listings?channel_id=${SHOPEE}&status=active&form=relink&listing_id=${LISTING_1}`);
    expect(readQuery(relink.slice(relink.indexOf("?")))).toEqual({
      filter,
      form: { kind: "relink", listingId: LISTING_1 },
    });
    const unlink = changeHref(NO_FILTER, "unlink", LISTING_2);
    expect(unlink).toBe(`/admin/listings?form=unlink&listing_id=${LISTING_2}`);
    expect(readQuery(unlink.slice(unlink.indexOf("?"))).form).toEqual({ kind: "unlink", listingId: LISTING_2 });
    expect(listingsHref(filter, { kind: "unlink", listingId: LISTING_2 })).toBe(
      `/admin/listings?channel_id=${SHOPEE}&status=active&form=unlink&listing_id=${LISTING_2}`,
    );
  });

  it("改挂与解除没有合格的 listing_id：当作没有 form，筛选照旧", () => {
    expect(readQuery("?form=relink")).toEqual({ filter: NO_FILTER, form: null });
    expect(readQuery("?form=unlink&listing_id=lst_x").form).toBeNull();
    expect(readQuery(`?form=relink&listing_id=${LISTING_1.toLowerCase()}`).form).toBeNull();
    expect(readQuery("?status=active&form=unlink&listing_id=").filter.status).toBe("active");
    // 挂上没有 listing_id 照样是挂上的空表单。
    expect(readQuery("?form=link").form).toEqual({ kind: "link", listingId: null });
  });

  it("改挂或解除结果未知后放弃：只按这一条的入口过滤，不带状态与 SKU", () => {
    expect(changeAbandonedHref(OLD_SHOP)).toBe(`/admin/listings?channel_id=${OLD_SHOP}`);
    expect(readQuery(changeAbandonedHref(OLD_SHOP).slice(15))).toEqual({
      filter: { channelId: OLD_SHOP, skuId: null, status: null },
      form: null,
    });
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
    expect(readQuery("?form=link&listing_id=lst_x").form).toEqual({ kind: "link", listingId: null });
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
  it("生效的：改挂与解除，没有重新挂上", () => {
    expect(rowActions(listing(), CHANNELS)).toEqual({
      channelInactive: false,
      linkAgain: false,
      relink: true,
      unlink: true,
    });
  });

  it("已解除的：只有重新挂上", () => {
    expect(rowActions(listing({ status: "inactive" }), CHANNELS)).toEqual({
      channelInactive: false,
      linkAgain: true,
      relink: false,
      unlink: false,
    });
  });

  it("入口已停用的：标出来；生效的只留解除，已解除的什么都不给", () => {
    expect(rowActions(listing({ channel_id: OLD_SHOP }), CHANNELS)).toEqual({
      channelInactive: true,
      linkAgain: false,
      relink: false,
      unlink: true,
    });
    expect(rowActions(listing({ status: "inactive", channel_id: OLD_SHOP }), CHANNELS)).toEqual({
      channelInactive: true,
      linkAgain: false,
      relink: false,
      unlink: false,
    });
  });

  it("读不到入口的：不给重新挂上与改挂，也不标停用；生效的仍可解除", () => {
    expect(rowActions(listing({ status: "inactive", channel_id: BACKOFFICE }), CHANNELS)).toEqual({
      channelInactive: false,
      linkAgain: false,
      relink: false,
      unlink: false,
    });
    expect(rowActions(listing({ channel_id: BACKOFFICE }), CHANNELS)).toEqual({
      channelInactive: false,
      linkAgain: false,
      relink: false,
      unlink: true,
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

  it("LISTING_ALREADY_LINKED 的“去改挂”打开那一条的改挂，回到原来的筛选", () => {
    const filter = { channelId: SHOPEE, skuId: null, status: null };
    expect(alreadyLinkedLink(filter, LISTING_1)).toEqual({
      label: RELINK_IT,
      href: `/admin/listings?channel_id=${SHOPEE}&form=relink&listing_id=${LISTING_1}`,
    });
    expect(RELINK_IT).toEqual({ zh: "去改挂", en: "Relink it" });
    // 回答里没有那一条的 ID：不给链接。
    expect(alreadyLinkedLink(filter, null)).toBeNull();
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

// --- 改挂与解除 ---

const SHOPEE_NAME = { zh: "Shopee", en: "Shopee" };

function changeForm(overrides: Partial<ChangeForm> = {}): ChangeForm {
  return { skuCode: "DEMO-TEE-BLK-XL", reason: "  之前挂错了尺码 ", ...overrides };
}

describe("改挂与解除的正文", () => {
  it("改挂：listing_id、读到的 version 作 expected_version、查到的 sku_id，原因去首尾空白", () => {
    const body: RelinkBody = { listing_id: LISTING_1, expected_version: 4, sku_id: SKU_B, reason: "之前挂错了尺码" };
    const base = listing({ version: 4 });
    expect(buildRelinkBody(changeForm(), base, picked({ sku_id: SKU_B }))).toEqual({ kind: "ready", body });
    expect(buildChangeBody("relink", changeForm(), base, picked({ sku_id: SKU_B }))).toEqual({ kind: "ready", body });
    expect(targetSkuId(body)).toBe(SKU_B);
  });

  it("解除：只有 listing_id、expected_version 与原因，不看 SKU 输入", () => {
    const body: UnlinkBody = { listing_id: LISTING_1, expected_version: 4, reason: "之前挂错了尺码" };
    const base = listing({ version: 4 });
    expect(buildUnlinkBody(changeForm(), base)).toEqual({ kind: "ready", body });
    expect(buildChangeBody("unlink", changeForm({ skuCode: "" }), base, null)).toEqual({ kind: "ready", body });
    expect(targetSkuId(body)).toBeNull();
  });

  it("VERSION_CONFLICT 重读后换成读到的版本", () => {
    const relink = buildRelinkBody(changeForm(), listing({ version: 7 }), picked({ sku_id: SKU_B }));
    expect(relink.kind === "ready" && relink.body.expected_version).toBe(7);
    const unlink = buildUnlinkBody(changeForm(), listing({ version: 7 }));
    expect(unlink.kind === "ready" && unlink.body.expected_version).toBe(7);
  });

  it("改挂到现在的 SKU 在浏览器里挡下", () => {
    expect(buildRelinkBody(changeForm(), listing(), picked({ sku_id: SKU_A }))).toEqual({
      kind: "invalid",
      errors: { sku: SAME_SKU, reason: null },
    });
    expect(SAME_SKU).toEqual({
      zh: "现在就挂在这个 SKU 上，请填另一个",
      en: "It is already linked to this SKU. Enter a different one.",
    });
  });

  it("原因必填，规则同挂上；改挂的 SKU 没填写请填编码、没查到写还没有查到", () => {
    expect(changeErrors("unlink", changeForm({ reason: " " }), listing(), null)).toEqual({
      sku: null,
      reason: REASON_REQUIRED,
    });
    expect(changeErrors("relink", changeForm({ reason: "x".repeat(501) }), listing(), picked({ sku_id: SKU_B })).reason).toBe(
      REASON_TOO_LONG,
    );
    expect(changeErrors("unlink", changeForm({ reason: "a\tb" }), listing(), null).reason).toBe(REASON_CONTROL);
    expect(changeErrors("relink", changeForm({ skuCode: " " }), listing(), null).sku).toBe(CODE_REQUIRED);
    expect(changeErrors("relink", changeForm(), listing(), null).sku).toBe(SKU_NOT_PICKED);
    expect(buildUnlinkBody(EMPTY_CHANGE_FORM, listing()).kind).toBe("invalid");
  });

  it("查到的 SKU 停用或已合并：写在 SKU 字段下，不发请求", () => {
    expect(buildRelinkBody(changeForm(), listing(), picked({ sku_id: SKU_B, status: "inactive" }))).toEqual({
      kind: "skuIssue",
      issue: { kind: "inactive" },
    });
    expect(
      buildRelinkBody(changeForm(), listing(), picked({ sku_id: SKU_B, status: "inactive", merged_into_sku_id: SKU_C })),
    ).toEqual({ kind: "skuIssue", issue: { kind: "merged", targetId: SKU_C } });
  });

  it("接口路径", () => {
    expect(changePath("relink")).toBe("/api/v1/admin/listings/relink");
    expect(changePath("unlink")).toBe("/api/v1/admin/listings/unlink");
  });
});

describe("changeAnswer", () => {
  it("成功：读出回答里的平台商品与重放标记", () => {
    const answer: Answer = {
      kind: "success",
      status: 200,
      data: listingData({ sku_id: SKU_B, version: 2 }),
      requestId: "r",
      replayed: true,
    };
    expect(changeAnswer(answer)).toEqual({
      kind: "changed",
      listing: listing({ sku_id: SKU_B, version: 2 }),
      replayed: true,
    });
  });

  it("VERSION_CONFLICT 要重读；STATE_CONFLICT 是已解除", () => {
    expect(changeAnswer(business(409, "VERSION_CONFLICT"))).toEqual({ kind: "conflict", requestId: "req_b" });
    expect(changeAnswer(business(409, "STATE_CONFLICT"))).toEqual({ kind: "unlinked", requestId: "req_b" });
  });

  it("LISTING_HAS_QUOTA 取 details 的 sku_id 与 quota", () => {
    const answer = business(409, "LISTING_HAS_QUOTA", { channel_id: SHOPEE, sku_id: SKU_A, quota: 8 });
    expect(changeAnswer(answer)).toEqual({ kind: "hasQuota", skuId: SKU_A, quota: 8, requestId: "req_b" });
    expect(changeAnswer(business(409, "LISTING_HAS_QUOTA", { quota: "8" }))).toEqual({
      kind: "hasQuota",
      skuId: null,
      quota: null,
      requestId: "req_b",
    });
  });

  it("LISTING_SKU_TAKEN、入口已停用与 SKU 不能用同挂上", () => {
    expect(changeAnswer(business(409, "LISTING_SKU_TAKEN", { listing_id: LISTING_2 }))).toEqual({
      kind: "skuTaken",
      listingId: LISTING_2,
      requestId: "req_b",
    });
    const inactive = business(422, "INVALID_REQUEST", { channel_id: SHOPEE, kind: "platform", status: "inactive" });
    expect(changeAnswer(inactive)).toEqual({ kind: "channelInactive", channelId: SHOPEE, requestId: "req_b" });
    expect(changeAnswer(business(409, "SKU_INACTIVE"))).toEqual({ kind: "skuIssue", issue: "reread" });
  });

  it("其余的码用 errorText；结果未知不在这里写", () => {
    expect(changeAnswer(business(404, "LISTING_NOT_FOUND"))).toEqual({
      kind: "notice",
      title: errorText("LISTING_NOT_FOUND"),
      detail: null,
      requestId: "req_b",
    });
    expect(changeAnswer({ kind: "unknown", status: null, reason: "network", requestId: null })).toEqual({ kind: "none" });
  });
});

describe("VERSION_CONFLICT 重读之后的四种情形", () => {
  const before = listing({ version: 3 });

  it("改挂：还生效、SKU 变了，写现在挂的与原来的", () => {
    const current = listing({ version: 4, sku_id: SKU_C });
    expect(rereadOutcome("relink", before, current, SKU_B)).toEqual({
      kind: "skuChanged",
      listing: current,
      previousSkuId: SKU_A,
    });
  });

  it("改挂：还生效、SKU 没变，不写 SKU", () => {
    const current = listing({ version: 4 });
    expect(rereadOutcome("relink", before, current, SKU_B)).toEqual({ kind: "unchanged", listing: current });
  });

  it("改挂：读到的 SKU 正好是要改到的那个", () => {
    const current = listing({ version: 4, sku_id: SKU_B });
    expect(rereadOutcome("relink", before, current, SKU_B)).toEqual({ kind: "alreadyTarget", listing: current });
  });

  it("改挂：已解除（哪怕挂的正是要改到的）", () => {
    expect(rereadOutcome("relink", before, listing({ version: 4, status: "inactive" }), SKU_B)).toEqual({
      kind: "unlinked",
    });
    expect(rereadOutcome("relink", before, listing({ version: 5, sku_id: SKU_B, status: "inactive" }), SKU_B)).toEqual({
      kind: "unlinked",
    });
  });

  it("解除：SKU 变了、没变、已解除；没有要改到的 SKU", () => {
    const changed = listing({ version: 4, sku_id: SKU_B });
    expect(rereadOutcome("unlink", before, changed, null)).toEqual({
      kind: "skuChanged",
      listing: changed,
      previousSkuId: SKU_A,
    });
    const same = listing({ version: 4 });
    expect(rereadOutcome("unlink", before, same, null)).toEqual({ kind: "unchanged", listing: same });
    expect(rereadOutcome("unlink", before, listing({ version: 4, status: "inactive" }), null)).toEqual({
      kind: "unlinked",
    });
  });

  it("提示：SKU 变了说标在下面，没变不写；重读失败不许提交", () => {
    expect(conflictText(true)).toEqual({
      title: { zh: "别人刚改过这条平台商品", en: "Someone else just changed this listing" },
      detail: {
        zh: "已重新读取，变了的标在下面。核对后再提交一次。",
        en: "It has been reloaded and the changes are marked below. Check them, then save again.",
      },
    });
    expect(conflictText(false).detail).toEqual({
      zh: "已重新读取。核对后再提交一次。",
      en: "It has been reloaded. Check it, then save again.",
    });
    // 标题由页面写，不用 errorText.ts 里讲配额的那句。
    expect(conflictText(false).title).not.toEqual(errorText("VERSION_CONFLICT"));
    const failed = conflictRereadFailedText({
      zh: "服务暂时不可用，没有读到这条平台商品",
      en: "Service unavailable. This listing was not loaded.",
    });
    expect(failed.detail).toEqual({
      zh: "服务暂时不可用，没有读到这条平台商品。重新读到之前不能提交。",
      en: "Service unavailable. This listing was not loaded. You cannot submit until it is reloaded.",
    });
  });

  it("别人刚改到同一个 SKU：换掉表单，给返回", () => {
    const filter = { channelId: SHOPEE, skuId: null, status: "active" as const };
    expect(alreadyTargetNotice("DEMO-TEE-BLK-XL", filter)).toEqual({
      title: { zh: "别人刚把它改挂到 DEMO-TEE-BLK-XL", en: "Someone else just relinked it to DEMO-TEE-BLK-XL" },
      detail: { zh: "和你要改的一样，不用再改挂。", en: "That is the SKU you chose. You do not need to relink it." },
      link: { label: BACK_TO_LISTINGS, href: `/admin/listings?channel_id=${SHOPEE}&status=active` },
    });
  });
});

describe("改挂与解除被拒的说明与链接", () => {
  it("LISTING_HAS_QUOTA：写 details 的 quota，链到配额页", () => {
    expect(hasQuotaNotice("unlink", "DEMO-TEE-BLK-L", SHOPEE_NAME, 8, SKU_A)).toEqual({
      title: {
        zh: "没有解除：DEMO-TEE-BLK-L 在 Shopee 还有 8 件配额",
        en: "Not unlinked: DEMO-TEE-BLK-L still has a quota of 8 on Shopee",
      },
      detail: { zh: "先把配额改为 0，再回来解除。", en: "Set the quota to 0, then come back and unlink." },
      link: { label: CHANGE_QUOTA, href: stockSkuHref(SKU_A) },
    });
    expect(CHANGE_QUOTA).toEqual({ zh: "去改配额", en: "Change quota" });
  });

  it("LISTING_HAS_QUOTA：改挂时标题写没有改挂；没给 quota 时不写件数", () => {
    const relink = hasQuotaNotice("relink", "DEMO-TEE-BLK-L", SHOPEE_NAME, 3, SKU_A);
    expect(relink.title).toEqual({
      zh: "没有改挂：DEMO-TEE-BLK-L 在 Shopee 还有 3 件配额",
      en: "Not relinked: DEMO-TEE-BLK-L still has a quota of 3 on Shopee",
    });
    expect(relink.detail).toEqual({ zh: "先把配额改为 0，再回来改挂。", en: "Set the quota to 0, then come back and relink." });
    expect(hasQuotaNotice("unlink", SKU_A, SHOPEE_NAME, null, SKU_A).title).toEqual({
      zh: `没有解除：${SKU_A} 在 Shopee 还有配额`,
      en: `Not unlinked: ${SKU_A} still has quota on Shopee`,
    });
  });

  it("LISTING_SKU_TAKEN：用挂上写好的，标题写没有改挂，链到那一条", () => {
    const text = skuTakenText("relink", "DEMO-TEE-BLK-M", SHOPEE_NAME, listing({ listing_id: LISTING_2 }), LISTING_2);
    expect(text).toEqual({
      title: {
        zh: "没有改挂：DEMO-TEE-BLK-M 在 Shopee 上已挂着别的规格",
        en: "Not relinked: DEMO-TEE-BLK-M already has another variation on Shopee",
      },
      detail: {
        zh: "商品 ID 20481516，规格 ID 7712。先解除那一条，或换一个 SKU。",
        en: "Item ID 20481516, variation ID 7712. Unlink that one first, or choose another SKU.",
      },
    });
    expect(skuTakenHref(SHOPEE, SKU_B)).toBe(`/admin/listings?channel_id=${SHOPEE}&sku_id=${SKU_B}&status=active`);
  });

  it("STATE_CONFLICT 或重读到已解除：改挂给重新挂上的链接", () => {
    const filter = { channelId: SHOPEE, skuId: SKU_A, status: "active" as const };
    expect(unlinkedNotice("relink", "justNow", filter, LISTING_1)).toEqual({
      title: { zh: "这条平台商品刚被别人解除", en: "Someone else just unlinked this listing" },
      detail: { zh: "没有改挂。还要用的话，重新挂上。", en: "It was not relinked. If you still need it, link it again." },
      link: {
        label: LINK_AGAIN,
        href: `/admin/listings?channel_id=${SHOPEE}&sku_id=${SKU_A}&status=active&form=link&listing_id=${LISTING_1}`,
      },
    });
    expect(LINK_AGAIN).toEqual({ zh: "重新挂上", en: "Link again" });
  });

  it("STATE_CONFLICT 或重读到已解除：解除时写不用再解除，给返回", () => {
    expect(unlinkedNotice("unlink", "justNow", NO_FILTER, LISTING_1)).toEqual({
      title: { zh: "这条平台商品刚被别人解除", en: "Someone else just unlinked this listing" },
      detail: { zh: "不用再解除。", en: "You do not need to unlink it." },
      link: { label: BACK_TO_LISTINGS, href: "/admin/listings" },
    });
  });

  it("打开时就已是解除的：写这条已经解除，改挂同样给重新挂上", () => {
    const relink = unlinkedNotice("relink", "opened", NO_FILTER, LISTING_1);
    expect(relink.title).toEqual({ zh: "这条平台商品已经解除", en: "This listing is already unlinked" });
    expect(relink.detail).toEqual({ zh: "还要用的话，重新挂上。", en: "If you still need it, link it again." });
    expect(relink.link).toEqual({ label: LINK_AGAIN, href: `/admin/listings?form=link&listing_id=${LISTING_1}` });
    const unlink = unlinkedNotice("unlink", "opened", NO_FILTER, LISTING_1);
    expect(unlink.title).toEqual(relink.title);
    expect(unlink.detail).toEqual({ zh: "不用再解除。", en: "You do not need to unlink it." });
    expect(unlink.link.label).toBe(BACK_TO_LISTINGS);
  });

  it("改挂时入口已停用：用挂上的写法，标题写没有改挂", () => {
    expect(channelInactiveText(SHOPEE_NAME, "relink").title).toEqual({
      zh: "没有改挂：Shopee 入口已停用",
      en: "Not relinked: the Shopee channel is inactive",
    });
  });
});

describe("打开改挂与解除", () => {
  it("读入口、这一条与它现在挂的 SKU 的编码", async () => {
    const urls: string[] = [];
    const fetch = fakeFetch(
      [ok(poolsData()), ok(listingData({ version: 3 })), ok({ skus: [skuData(SKU_A, "DEMO-TEE-BLK-L")] })],
      urls,
    );
    const result = await loadChangeForm("relink", LISTING_1, { fetch });
    expect(urls).toEqual([POOLS_PATH, listingPath(LISTING_1), skusByIdsPath([SKU_A])]);
    expect(result.kind === "ok" && result.listing.version).toBe(3);
    expect(result.kind === "ok" && skuShown(result.codes, SKU_A)).toBe("DEMO-TEE-BLK-L");
  });

  it("打开时就已是解除的：不显示表单", () => {
    const codes: SkusResult = { kind: "ok", skus: new Map() };
    expect(changeLoadFrom("relink", listing({ status: "inactive" }), CHANNELS, codes)).toEqual({ kind: "alreadyUnlinked" });
    expect(changeLoadFrom("unlink", listing({ status: "inactive" }), CHANNELS, codes)).toEqual({ kind: "alreadyUnlinked" });
  });

  it("改挂时入口已停用：不显示表单；停用的入口仍可以解除", () => {
    const codes: SkusResult = { kind: "ok", skus: new Map() };
    const onOld = listing({ channel_id: OLD_SHOP });
    expect(changeLoadFrom("relink", onOld, CHANNELS, codes)).toEqual({ kind: "channelInactive", platform: SHOPEE_NAME });
    expect(changeLoadFrom("unlink", onOld, CHANNELS, codes)).toEqual({
      kind: "ok",
      listing: onOld,
      channels: CHANNELS,
      codes,
    });
  });

  it("不存在或读失败：不显示表单", async () => {
    const notFound = {
      status: 404,
      body: { error: { code: "LISTING_NOT_FOUND", message: "m", retryable: false, details: null }, request_id: "r" },
    };
    expect(await loadChangeForm("unlink", LISTING_1, { fetch: fakeFetch([ok(poolsData()), notFound], []) })).toEqual({
      kind: "notFound",
    });
    expect(await loadChangeForm("unlink", LISTING_1, { fetch: fakeFetch([unavailable()], []) })).toEqual({
      kind: "failed",
      text: { zh: "服务暂时不可用，没有读到这条平台商品", en: "Service unavailable. This listing was not loaded." },
      requestId: "req_503",
    });
  });

  it("旁边的说明：平台名按这一条的入口写", () => {
    const relink = changeAsideText("relink", SHOPEE_NAME);
    expect(relink.title).toEqual({ zh: "改挂之前要知道", en: "Before you relink" });
    expect(relink.points[0]).toEqual({
      zh: "原来的 SKU 在 Shopee 的配额要先改为 0，不然改挂不了。",
      en: "Set the Shopee quota of the current SKU to 0 first. Otherwise you cannot relink.",
    });
    const unlink = changeAsideText("unlink", { zh: "TikTok Shop", en: "TikTok Shop" });
    expect(unlink.title).toEqual({ zh: "解除之前要知道", en: "Before you unlink" });
    expect(unlink.points[0]).toEqual({
      zh: "这个 SKU 在 TikTok Shop 的配额要先改为 0，不然解除不了。",
      en: "Set the TikTok Shop quota of this SKU to 0 first. Otherwise you cannot unlink.",
    });
  });
});

describe("改挂与解除的成功提示", () => {
  const relinkBody: RelinkBody = { listing_id: LISTING_1, expected_version: 3, sku_id: SKU_B, reason: "r" };
  const unlinkBody: UnlinkBody = { listing_id: LISTING_1, expected_version: 3, reason: "r" };
  const base = listing({ platform_model_id: "7713", version: 3 });

  it("改挂：写改挂了哪一条、现在挂在哪，给去分配额", () => {
    const changed = changedFrom("relink", null, base, relinkBody, CHANNELS, "DEMO-TEE-BLK-XL", false);
    expect(changed.skuId).toBe(SKU_B);
    expect(changedText(changed)).toEqual({
      title: { zh: "已改挂：Shopee 20481516，规格 7713", en: "Relinked: Shopee 20481516, variation 7713" },
      detail: {
        zh: "现在挂在 DEMO-TEE-BLK-XL 上。新的 SKU 要另外分配额。",
        en: "Now linked to DEMO-TEE-BLK-XL. The new SKU needs its own quota.",
      },
    });
    expect(changedLink(changed)).toEqual({ label: SET_QUOTA, href: stockSkuHref(SKU_B) });
    expect(SET_QUOTA).toEqual({ zh: "去分配额", en: "Set quota" });
  });

  it("解除：只写解除了哪一条，不给链接", () => {
    const changed = changedFrom("unlink", null, base, unlinkBody, CHANNELS, "DEMO-TEE-BLK-L", false);
    expect(changedText(changed)).toEqual({
      title: { zh: "已解除：Shopee 20481516，规格 7713", en: "Unlinked: Shopee 20481516, variation 7713" },
      detail: null,
    });
    expect(changedLink(changed)).toBeNull();
  });

  it("带重放标记的另写这次提交之前已成功", () => {
    const relink = changedText(changedFrom("relink", null, base, relinkBody, CHANNELS, "X", true));
    expect(relink.detail?.zh).toBe(`现在挂在 X 上。新的 SKU 要另外分配额。${REPLAYED_TEXT.zh}`);
    expect(relink.detail?.en).toBe(`Now linked to X. The new SKU needs its own quota. ${REPLAYED_TEXT.en}`);
    const unlink = changedText(changedFrom("unlink", null, base, unlinkBody, CHANNELS, "X", true));
    expect(unlink.detail).toEqual(REPLAYED_TEXT);
  });

  it("回答里读得出平台商品就用它", () => {
    const answered = listing({ channel_id: TIKTOK, platform_model_id: "-", sku_id: SKU_C });
    const changed = changedFrom("relink", answered, base, relinkBody, CHANNELS, "DEMO-TEE-BLK-XL", false);
    expect(changed.skuId).toBe(SKU_C);
    expect(changedText(changed).title).toEqual({
      zh: "已改挂：TikTok Shop 20481516，无规格",
      en: "Relinked: TikTok Shop 20481516, no variation",
    });
  });
});
