// 平台商品（docs/ADMIN_FRONTEND.md 第 2.2 节“平台商品”一行，第 4、5 节；契约 §2.9）：按入口、SKU 与状态列出，挂上与重新挂上
// （CORE-TASK-102 的 GET listings、单个读与 POST listings）。筛选与查询串的互换、入口与 SKU 编码的读法、每条能做什么、
// 挂上的格式检查与正文、两个专有 409、入口已停用与 SKU 不能用的说明都是导出的纯函数（listings.test.ts），页面只接线。
// 改挂与解除（CORE-TASK-174，POST listings/relink、listings/unlink）的正文、回答、VERSION_CONFLICT 重读后的判断与说明也在这里。
// SKU_HAS_ACTIVE_LISTINGS 到这页的地址（`activeListingsHref`）SKU 页与商品页也用。

import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { currentAfter, firstPage, loaded, pageParams, type Pager } from "../lib/paging";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import type { PickedSku } from "../components/form";
import {
  CODE_REQUIRED,
  SKUS_PATH,
  checkReason,
  fetchSku as fetchCatalogSku,
  readSku,
  stockSkuHref,
  type Sku,
} from "./catalog";
import { currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import {
  LISTINGS_PATH,
  POOLS_PATH,
  REPLAYED_TEXT,
  baseFailure,
  listingIdsText,
  platformName,
  readPools,
  type PoolInfo,
  type ReadFailure,
} from "./stock";

// 取值以 app/domain 与 app/services/listings.py 为准。
const ACTIVE = "active";
const INACTIVE = "inactive";
const PLATFORM_KIND = "platform";
/** 没有规格的平台商品，规格 ID 是减号（契约 §2.9）。 */
export const NO_MODEL = "-";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function raw(value: string): Text {
  return { zh: value, en: value };
}

// ======================================================================================
// 筛选、表单与查询串
// ======================================================================================

const ID_MAX_LENGTH = 64;
// 后台 ID 的形状（app/services/allocations.py 的 is_valid_id）：小写前缀、下划线、26 个 Crockford Base32 字符。
const ADMIN_ID = /^[a-z]+_[0-9A-HJKMNP-TV-Z]{26}$/;

/** 查询串里的 ID 只收合格的形状：不合格的当作没有，不发会被 422 的请求。 */
export function isAdminId(value: string): boolean {
  return value.length <= ID_MAX_LENGTH && ADMIN_ID.test(value);
}

export type StatusFilter = "active" | "inactive";

export interface ListFilter {
  readonly channelId: string | null;
  readonly skuId: string | null;
  readonly status: StatusFilter | null;
}

export const NO_FILTER: ListFilter = { channelId: null, skuId: null, status: null };

/** 改挂或解除。 */
export type ChangeAction = "relink" | "unlink";

/**
 * 打开的表单：挂上带 `listingId` 是重新挂上（先读那一条）；改挂与解除一定带 `listingId`。
 */
export type FormQuery =
  | { readonly kind: "link"; readonly listingId: string | null }
  | { readonly kind: ChangeAction; readonly listingId: string };

export interface ListingsQuery {
  readonly filter: ListFilter;
  /** 没打开表单为 null。 */
  readonly form: FormQuery | null;
}

const FORM_LINK = "link";
const FORM_RELINK = "relink";
const FORM_UNLINK = "unlink";

/**
 * 地址栏的查询串 → 筛选与表单。格式不对的当作没有；`form` 认不得的当作没有；改挂与解除没有合格的 `listing_id` 时
 * 当作没有 `form`。
 */
export function readQuery(search: string): ListingsQuery {
  const params = new URLSearchParams(search);
  const id = (name: string): string | null => {
    const value = params.get(name);
    return value !== null && isAdminId(value) ? value : null;
  };
  const status = params.get("status");
  const filter: ListFilter = {
    channelId: id("channel_id"),
    skuId: id("sku_id"),
    status: status === ACTIVE || status === INACTIVE ? status : null,
  };
  const formName = params.get("form");
  const listingId = id("listing_id");
  let form: FormQuery | null = null;
  if (formName === FORM_LINK) form = { kind: "link", listingId };
  else if ((formName === FORM_RELINK || formName === FORM_UNLINK) && listingId !== null) {
    form = { kind: formName, listingId };
  }
  return { filter, form };
}

/** 筛选与表单 → 站内地址。查询串只放 ID 与枚举值；平台商品 ID 与规格 ID 不进来。 */
export function listingsHref(filter: ListFilter, form: FormQuery | null = null): string {
  const params = new URLSearchParams();
  if (filter.channelId !== null) params.set("channel_id", filter.channelId);
  if (filter.skuId !== null) params.set("sku_id", filter.skuId);
  if (filter.status !== null) params.set("status", filter.status);
  if (form !== null) {
    params.set("form", form.kind);
    if (form.listingId !== null) params.set("listing_id", form.listingId);
  }
  const base = pathFor("listings");
  const query = params.toString();
  return query === "" ? base : `${base}?${query}`;
}

/** 列表上某一条的改挂或解除；打开、返回与成功后都回到 `filter`。 */
export function changeHref(filter: ListFilter, action: ChangeAction, listingId: string): string {
  return listingsHref(filter, { kind: action, listingId });
}

export function hasFilter(filter: ListFilter): boolean {
  return filter.channelId !== null || filter.skuId !== null || filter.status !== null;
}

/** SKU 页与商品页停用遇 SKU_HAS_ACTIVE_LISTINGS：按这个 SKU 过滤、只看生效的。 */
export function activeListingsHref(skuId: string): string {
  return listingsHref({ channelId: null, skuId, status: ACTIVE });
}

/**
 * 停用被拒的回答里到平台商品页的地址；别的回答为 null。SKU 取 `details.sku_id`（商品页），没有时用页面上的 `skuId`。
 */
export function activeListingsLink(answer: Answer | null, skuId: string | null): string | null {
  if (answer?.kind !== "business" || answer.error.code !== "SKU_HAS_ACTIVE_LISTINGS") return null;
  const details = answer.error.details;
  const fromDetails = isRecord(details) && isText(details.sku_id) ? details.sku_id : null;
  const id = fromDetails ?? skuId;
  return id === null ? null : activeListingsHref(id);
}

/** 结果未知后放弃：只按这个入口与 SKU 过滤、不带状态（带着已解除的筛选会看不到其实已生效的那一条）。 */
export function abandonedHref(body: Pick<LinkBody, "channel_id" | "sku_id">): string {
  return listingsHref({ channelId: body.channel_id, skuId: body.sku_id, status: null });
}

/**
 * 改挂或解除结果未知后放弃：只按这一条的入口过滤、不带状态与 SKU（其实已生效时，带着原来的筛选会看不到它）。
 */
export function changeAbandonedHref(channelId: string): string {
  return listingsHref({ channelId, skuId: null, status: null });
}

// ======================================================================================
// 接口路径与回答的解析
// ======================================================================================

export function listingsPath(filter: ListFilter, after: string | null): string {
  const params = new URLSearchParams();
  if (filter.channelId !== null) params.set("channel_id", filter.channelId);
  if (filter.skuId !== null) params.set("sku_id", filter.skuId);
  if (filter.status !== null) params.set("status", filter.status);
  return `${LISTINGS_PATH}?${pageParams(after, params).toString()}`;
}

export function listingPath(listingId: string): string {
  return `${LISTINGS_PATH}/${encodeURIComponent(listingId)}`;
}

/** `GET skus?ids=` 一次最多 100 个（CORE-TASK-101）。 */
export const SKU_IDS_MAX = 100;

export function skusByIdsPath(ids: readonly string[]): string {
  return `${SKUS_PATH}?${new URLSearchParams({ ids: ids.join(",") }).toString()}`;
}

/** 平台商品的表示（app/services/listings.py 的 listing_representation）。 */
export interface Listing {
  readonly listingId: string;
  readonly channelId: string;
  readonly platformItemId: string;
  readonly platformModelId: string;
  readonly skuId: string;
  readonly status: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function readListing(value: unknown): Listing | null {
  if (!isRecord(value)) return null;
  const { listing_id, channel_id, platform_item_id, platform_model_id, sku_id, status, version } = value;
  const { created_at, updated_at } = value;
  if (!isText(listing_id) || !isText(channel_id) || !isText(sku_id) || !isText(status)) return null;
  if (!isText(platform_item_id) || !isText(platform_model_id)) return null;
  if (typeof version !== "number" || !Number.isInteger(version)) return null;
  if (!isText(created_at) || !isText(updated_at)) return null;
  return {
    listingId: listing_id,
    channelId: channel_id,
    platformItemId: platform_item_id,
    platformModelId: platform_model_id,
    skuId: sku_id,
    status,
    version,
    createdAt: created_at,
    updatedAt: updated_at,
  };
}

export interface ListingPage {
  readonly listings: readonly Listing[];
  readonly nextCursor: string | null;
}

/** 列表一页的 `data`（`{"items", "next_cursor"}`）；形状不对为 null。 */
export function readListingPage(data: unknown): ListingPage | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const next = data.next_cursor;
  if (next !== null && !isText(next)) return null;
  const listings: Listing[] = [];
  for (const item of data.items) {
    const listing = readListing(item);
    if (listing === null) return null;
    listings.push(listing);
  }
  return { listings, nextCursor: next };
}

/** `GET skus?ids=` 的 `data.skus`；形状不对为 null。 */
export function readSkuList(data: unknown): Sku[] | null {
  if (!isRecord(data) || !Array.isArray(data.skus)) return null;
  const skus: Sku[] = [];
  for (const item of data.skus) {
    const sku = readSku(item);
    if (sku === null) return null;
    skus.push(sku);
  }
  return skus;
}

// ======================================================================================
// 平台入口（GET pools，用 api/stock.ts 的读法与平台名）
// ======================================================================================

export interface PlatformChannel {
  readonly channelId: string;
  readonly platform: string | null;
  readonly active: boolean;
}

/** 各池里的 platform 入口（含停用的），按 `channel_id` 升序。 */
export function platformChannels(pools: readonly PoolInfo[]): PlatformChannel[] {
  const channels: PlatformChannel[] = [];
  for (const pool of pools) {
    for (const channel of pool.channels) {
      if (channel.kind !== PLATFORM_KIND) continue;
      channels.push({ channelId: channel.channelId, platform: channel.platform, active: channel.status === ACTIVE });
    }
  }
  return channels.sort((a, b) => (a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0));
}

/** 挂上只列启用的入口（停用的入口不能挂上与改挂）。 */
export function linkableChannels(channels: readonly PlatformChannel[]): PlatformChannel[] {
  return channels.filter((channel) => channel.active);
}

export function findChannel(channels: readonly PlatformChannel[], channelId: string): PlatformChannel | null {
  return channels.find((channel) => channel.channelId === channelId) ?? null;
}

/** 入口在页面上的名字：平台名；读不到入口时是 `channel_id` 原文。 */
export function channelName(channels: readonly PlatformChannel[], channelId: string): Text {
  const channel = findChannel(channels, channelId);
  return platformName(channel?.platform ?? channelId);
}

export const CHANNEL_INACTIVE_BADGE: Text = { zh: "入口已停用", en: "Channel inactive" };

/** 筛选下拉里的一项：停用的入口另标出来。 */
export function channelOptionText(channel: PlatformChannel): Text {
  const name = platformName(channel.platform ?? channel.channelId);
  if (channel.active) return name;
  return { zh: `${name.zh}（入口已停用）`, en: `${name.en} (channel inactive)` };
}

// ======================================================================================
// 列表
// ======================================================================================

function failedWith(answer: Answer, text: (base: Text) => Text): ReadFailure {
  // 读请求得到 401：弹出重新登录；页面照样写读失败，登录后点重试。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: text(baseFailure(answer)), requestId: answer.requestId };
}

function listNotLoaded(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有读到列表`, en: `${en}. The list was not loaded.` };
}

export function listingNotLoadedText(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有读到这条平台商品`, en: `${en}. This listing was not loaded.` };
}

function channelsNotLoaded(base: Text): Text {
  const en = base.en.replace(/[.。]+$/, "");
  return { zh: `${base.zh}，没有读到平台入口`, en: `${en}. The platform channels were not loaded.` };
}

export type ListPageResult =
  | {
      readonly kind: "ok";
      readonly listings: readonly Listing[];
      readonly nextCursor: string | null;
      readonly channels: readonly PlatformChannel[];
    }
  | ReadFailure;

/** 先读入口（GET pools 读失败当作整个列表读失败），再读列表的一页。 */
export async function fetchListingsPage(
  filter: ListFilter,
  after: string | null,
  options: CallOptions = {},
): Promise<ListPageResult> {
  const poolsAnswer = await request(POOLS_PATH, options);
  const pools = poolsAnswer.kind === "success" ? readPools(poolsAnswer.data) : null;
  if (pools === null) return failedWith(poolsAnswer, listNotLoaded);
  const answer = await request(listingsPath(filter, after), options);
  const page = answer.kind === "success" ? readListingPage(answer.data) : null;
  if (page === null) return failedWith(answer, listNotLoaded);
  return { kind: "ok", listings: page.listings, nextCursor: page.nextCursor, channels: platformChannels(pools) };
}

// --- SKU 编码：列表接口只给 sku_id，每页去重后按 ids 读一次 ---

/** 这一页的 `sku_id`，去重、按出现的先后。 */
export function pageSkuIds(listings: readonly Listing[]): string[] {
  return [...new Set(listings.map((listing) => listing.skuId))];
}

export const CODES_NOT_LOADED: Text = {
  zh: "SKU 编码没有读到，先显示 SKU ID",
  en: "SKU codes were not loaded. Showing SKU IDs instead.",
};

export type SkusResult = { readonly kind: "ok"; readonly skus: ReadonlyMap<string, Sku> } | ReadFailure;

/** 按 ids 读 SKU，超过 100 个分批；一个也没有时不发请求。读不到的 ID 不在结果里。 */
export async function fetchSkusByIds(ids: readonly string[], options: CallOptions = {}): Promise<SkusResult> {
  const skus = new Map<string, Sku>();
  for (let i = 0; i < ids.length; i += SKU_IDS_MAX) {
    const answer = await request(skusByIdsPath(ids.slice(i, i + SKU_IDS_MAX)), options);
    const list = answer.kind === "success" ? readSkuList(answer.data) : null;
    if (list === null) return failedWith(answer, () => CODES_NOT_LOADED);
    for (const sku of list) skus.set(sku.skuId, sku);
  }
  return { kind: "ok", skus };
}

/** 读到的编码；没读到（读失败、或这个 ID 不在结果里）为 null，页面写 ID。 */
export function skuCodeOf(result: SkusResult | null, skuId: string): string | null {
  if (result?.kind !== "ok") return null;
  return result.skus.get(skuId)?.skuCode ?? null;
}

/** 编码写得出就写编码，写不出就写 ID。 */
export function skuShown(result: SkusResult | null, skuId: string): string {
  return skuCodeOf(result, skuId) ?? skuId;
}

export type CodesView = { readonly kind: "loading" } | SkusResult;

export type ListView = { readonly kind: "loading" } | ListPageResult;

export interface ListingsState {
  /** 第几次读列表：只收最近一次的回答。 */
  readonly seq: number;
  readonly pager: Pager;
  readonly view: ListView;
  /** 第几次读编码：只重读编码时加一。 */
  readonly codesSeq: number;
  readonly codes: CodesView;
}

export const INITIAL_LISTINGS: ListingsState = {
  seq: 1,
  pager: firstPage(),
  view: { kind: "loading" },
  codesSeq: 1,
  codes: { kind: "loading" },
};

/** 翻页或重试：换成 `pager` 的当前页；读取中不留旧内容。 */
export function startListingsLoad(state: ListingsState, pager: Pager, seq: number): ListingsState {
  return { ...state, seq, pager, view: { kind: "loading" }, codes: { kind: "loading" } };
}

export function listingsArrived(state: ListingsState, seq: number, result: ListPageResult): ListingsState {
  if (seq !== state.seq) return state;
  if (result.kind !== "ok") return { ...state, view: result };
  const page = { items: result.listings, next_cursor: result.nextCursor };
  return { ...state, pager: loaded(state.pager, currentAfter(state.pager), page), view: result };
}

/** 读这一页的编码（第一次或“重试”）：列表照样显示。 */
export function startCodesLoad(state: ListingsState, codesSeq: number): ListingsState {
  return { ...state, codesSeq, codes: { kind: "loading" } };
}

/** 编码的回答：列表已经换了一页或又重读过编码的丢掉。 */
export function codesArrived(state: ListingsState, seq: number, codesSeq: number, result: SkusResult): ListingsState {
  if (seq !== state.seq || codesSeq !== state.codesSeq) return state;
  return { ...state, codes: result };
}

/** SKU 一栏：读到编码时链到 SKU 页；读取中与读失败先写 SKU ID。 */
export function skuCell(codes: CodesView, skuId: string): { readonly text: string; readonly code: boolean } {
  if (codes.kind === "loading") return { text: skuId, code: false };
  const code = skuCodeOf(codes, skuId);
  return code === null ? { text: skuId, code: false } : { text: code, code: true };
}

// --- 每条能做什么 ---

export interface RowActions {
  /** 入口已停用：标出来。 */
  readonly channelInactive: boolean;
  /** 已解除且入口启用：给“重新挂上”。 */
  readonly linkAgain: boolean;
  /** 生效且入口启用：给“改挂”。 */
  readonly relink: boolean;
  /** 生效的都给“解除”（停用的入口仍可以解除）。 */
  readonly unlink: boolean;
}

/**
 * 生效的有改挂与解除，入口已停用的只留解除；已解除的有重新挂上。读不到入口的不给重新挂上与改挂，也不标停用。
 */
export function rowActions(listing: Listing, channels: readonly PlatformChannel[]): RowActions {
  const channel = findChannel(channels, listing.channelId);
  const channelActive = channel !== null && channel.active;
  const active = listing.status === ACTIVE;
  return {
    channelInactive: channel !== null && !channel.active,
    linkAgain: listing.status === INACTIVE && channelActive,
    relink: active && channelActive,
    unlink: active,
  };
}

// --- SKU 筛选：编码换成 sku_id 再筛 ---

export const SKU_NOT_FOUND_TEXT: Text = {
  zh: "没有这个编码的 SKU，请核对后重填",
  en: "No SKU has this code. Check it and try again.",
};

/** 输入框的内容；`forId` 是这份内容对应的筛选 `sku_id`。 */
export interface SkuInputState {
  readonly forId: string | null;
  readonly input: string;
  /** 带着 sku_id 打开时填进去的文字（编码，读不到就是 ID）。 */
  readonly filled: string | null;
}

/** 筛选换了 SKU：页面还没填好之前输入框是空的。 */
export function skuInputView(state: SkuInputState, skuId: string | null): SkuInputState {
  return state.forId === skuId ? state : { forId: skuId, input: "", filled: null };
}

/** 带着 sku_id 打开时按 ids 换回编码填进输入框，读不到就填 ID；已经为它填好（查找时就知道编码）的不再改。 */
export function skuInputFilled(state: SkuInputState, skuId: string, result: SkusResult): SkuInputState {
  if (state.forId === skuId && state.filled !== null) return state;
  const text = skuShown(result, skuId);
  return { forId: skuId, input: text, filled: text };
}

/** 输入框没改过、正按这个 SKU 筛着：按钮是“清除”；否则是“查找”。 */
export function skuFilterButton(state: SkuInputState, skuId: string | null): "find" | "clear" {
  return skuId !== null && state.forId === skuId && state.filled !== null && state.input === state.filled
    ? "clear"
    : "find";
}

export function emptyListText(filter: ListFilter): Text {
  if (hasFilter(filter)) return { zh: "没有符合条件的平台商品", en: "No platform listings match these filters" };
  return {
    zh: "还没有平台商品。挂上之后，平台来的订单才找得到 SKU。",
    en: "No platform listings yet. Platform orders cannot find a SKU until you link one.",
  };
}

// ======================================================================================
// 挂上的表单
// ======================================================================================

export const PLATFORM_ID_MAX_LENGTH = 64;
const PLATFORM_ID = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * 平台商品 ID 与规格 ID 的格式（契约 §2.9，同 app/services/listings.py）：1 到 64 个字母、数字、点、下划线、冒号、减号，
 * 区分大小写。不去首尾空白：带空白的不合格，去不去由调用的一方定（CORE-TASK-165 照平台给的原文判）。
 */
export function isPlatformId(text: string): boolean {
  return PLATFORM_ID.test(text);
}

export interface LinkForm {
  readonly channelId: string;
  readonly itemId: string;
  readonly modelId: string;
  /** SkuPicker 输入框里的原文。 */
  readonly skuCode: string;
  readonly reason: string;
}

/**
 * 打开挂上的表单：网址里的入口（`preferred`，从平台读规格的“去手填”带过来）是启用中的平台入口时先选它；
 * 没有或已停用时预选第一个启用的入口。
 */
export function emptyLinkForm(channels: readonly PlatformChannel[], preferred: string | null = null): LinkForm {
  const linkable = linkableChannels(channels);
  const chosen = linkable.find((channel) => channel.channelId === preferred) ?? linkable[0];
  return { channelId: chosen?.channelId ?? "", itemId: "", modelId: "", skuCode: "", reason: "" };
}

/** 重新挂上：平台、两个 ID 与 SKU 编码照那一条填好，原因留空。 */
export function prefillLinkForm(listing: Listing, skuCode: string): LinkForm {
  return {
    channelId: listing.channelId,
    itemId: listing.platformItemId,
    modelId: listing.platformModelId,
    skuCode,
    reason: "",
  };
}

export const CHANNEL_REQUIRED: Text = { zh: "请选平台", en: "Choose a platform." };
export const ITEM_ID_REQUIRED: Text = { zh: "请填平台商品 ID", en: "Enter a platform item ID." };
export const MODEL_ID_REQUIRED: Text = {
  zh: "请填规格 ID。没有规格的商品填减号 -",
  en: "Enter a variation ID, or a hyphen - if the item has no variations.",
};
export const PLATFORM_ID_FORMAT: Text = {
  zh: "只用英文字母、数字和 . _ : -，1 到 64 个字符",
  en: "Use only English letters, digits and . _ : -, 1 to 64 characters",
};
export const SKU_NOT_PICKED: Text = {
  zh: "还没有查到这个 SKU：填好编码后按回车或离开输入框",
  en: "This SKU has not been found yet. Enter the code, then press Enter or leave the field.",
};
export const REASON_REQUIRED: Text = { zh: "请填原因", en: "Enter a reason." };

export interface LinkErrors {
  readonly channel: Text | null;
  readonly itemId: Text | null;
  readonly modelId: Text | null;
  readonly sku: Text | null;
  readonly reason: Text | null;
}

function platformIdError(raw: string, required: Text): Text | null {
  const text = raw.trim();
  if (text === "") return required;
  return isPlatformId(text) ? null : PLATFORM_ID_FORMAT;
}

/** 原因必填：用 api/catalog.ts 的检查（去空白后 1 到 500 个字符、不含控制字符），空的另写请填。 */
export function reasonError(raw: string): Text | null {
  const checked = checkReason(raw);
  if (!checked.ok) return checked.error;
  return checked.value === null ? REASON_REQUIRED : null;
}

/** 字段下面的格式错误；SKU 能不能用（停用、已合并）另由 `pickedSkuIssue` 判。 */
export function linkErrors(form: LinkForm, channels: readonly PlatformChannel[], picked: PickedSku | null): LinkErrors {
  const channelOk = linkableChannels(channels).some((channel) => channel.channelId === form.channelId);
  let sku: Text | null = null;
  if (picked === null) sku = form.skuCode.trim() === "" ? CODE_REQUIRED : SKU_NOT_PICKED;
  return {
    channel: channelOk ? null : CHANNEL_REQUIRED,
    itemId: platformIdError(form.itemId, ITEM_ID_REQUIRED),
    modelId: platformIdError(form.modelId, MODEL_ID_REQUIRED),
    sku,
    reason: reasonError(form.reason),
  };
}

export function hasLinkErrors(errors: LinkErrors): boolean {
  return Object.values(errors).some((error) => error !== null);
}

/** `POST /api/v1/admin/listings` 的正文（契约 §2.9 `listings.link`）。 */
export interface LinkBody {
  readonly channel_id: string;
  readonly platform_item_id: string;
  readonly platform_model_id: string;
  readonly sku_id: string;
  readonly reason: string;
}

export type LinkBodyResult =
  | { readonly kind: "invalid"; readonly errors: LinkErrors }
  /** 查到的 SKU 不能用：错误写在 SKU 字段下，不发请求。 */
  | { readonly kind: "skuIssue"; readonly issue: SkuIssue }
  | { readonly kind: "ready"; readonly body: LinkBody };

/** 拼正文：两个 ID 与原因去首尾空白后提交。 */
export function buildLinkBody(
  form: LinkForm,
  channels: readonly PlatformChannel[],
  picked: PickedSku | null,
): LinkBodyResult {
  const errors = linkErrors(form, channels, picked);
  if (hasLinkErrors(errors) || picked === null) return { kind: "invalid", errors };
  const issue = pickedSkuIssue(picked);
  if (issue !== null) return { kind: "skuIssue", issue };
  return {
    kind: "ready",
    body: {
      channel_id: form.channelId,
      platform_item_id: form.itemId.trim(),
      platform_model_id: form.modelId.trim(),
      sku_id: picked.sku_id,
      reason: form.reason.trim(),
    },
  };
}

// --- SKU 不能用（写在 SKU 字段下） ---

export type SkuIssue =
  | { readonly kind: "notFound" }
  | { readonly kind: "inactive" }
  | { readonly kind: "productInactive" }
  /** `targetId` 是合并到的 SKU；没给为 null。 */
  | { readonly kind: "merged"; readonly targetId: string | null }
  /** SKU_INACTIVE 后重读不到这个 SKU，分不清是哪一个停用。 */
  | { readonly kind: "inactiveUnknown" };

/** 查到时就看得出的：已合并、SKU 停用。所属商品停用 SkuPicker 不给，要提交后才知道。 */
export function pickedSkuIssue(sku: PickedSku): SkuIssue | null {
  if (sku.merged_into_sku_id !== null) return { kind: "merged", targetId: sku.merged_into_sku_id };
  if (sku.status !== ACTIVE) return { kind: "inactive" };
  return null;
}

/** 提交得到 SKU_INACTIVE 后重读这个 SKU：按 status 与 product_status 分；读不到为 inactiveUnknown。 */
export function inactiveIssue(sku: Sku | null): SkuIssue {
  if (sku === null) return { kind: "inactiveUnknown" };
  if (sku.mergedIntoSkuId !== null) return { kind: "merged", targetId: sku.mergedIntoSkuId };
  if (sku.status !== ACTIVE) return { kind: "inactive" };
  if (sku.productStatus !== ACTIVE) return { kind: "productInactive" };
  return { kind: "inactiveUnknown" };
}

/** SKU 字段下那一句；已合并的写合并到的编码（`targetCode`，读不到写 ID）。 */
export function skuIssueText(issue: SkuIssue, targetCode: string | null = null): Text {
  switch (issue.kind) {
    case "notFound":
      return SKU_NOT_FOUND_TEXT;
    case "inactive":
      return { zh: "这个 SKU 已停用。先启用它，或换一个。", en: "This SKU is inactive. Reactivate it first, or choose another." };
    case "productInactive":
      return {
        zh: "所属商品已停用。先启用商品，或换一个 SKU。",
        en: "Its product is inactive. Reactivate the product first, or choose another SKU.",
      };
    case "merged": {
      const shown = targetCode ?? issue.targetId;
      if (shown === null) return errorText("SKU_MERGED");
      return {
        zh: `这个 SKU 已合并到 ${shown}，请填合并后的编码`,
        en: `This SKU was merged into ${shown}. Enter that code instead.`,
      };
    }
    case "inactiveUnknown":
      return errorText("SKU_INACTIVE");
  }
}

// --- 提交的回答 ---

export type LinkAnswer =
  /** 成功；读不出回答里的平台商品时 `listing` 为 null，页面用正文。 */
  | { readonly kind: "linked"; readonly listing: Listing | null; readonly replayed: boolean }
  | {
      readonly kind: "alreadyLinked";
      readonly listingId: string | null;
      readonly skuId: string | null;
      readonly requestId: string | null;
    }
  | {
      readonly kind: "skuTaken";
      readonly listingId: string | null;
      readonly requestId: string | null;
    }
  | { readonly kind: "channelInactive"; readonly channelId: string | null; readonly requestId: string | null }
  /** SKU_INACTIVE 是 `reread`：页面重读这个 SKU 再判。 */
  | { readonly kind: "skuIssue"; readonly issue: SkuIssue | "reread" }
  | { readonly kind: "notice"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null }
  /** 进行中与结果未知看提交键的阶段。 */
  | { readonly kind: "none" };

function detailText(details: unknown, key: string): string | null {
  if (!isRecord(details)) return null;
  const value = details[key];
  return isText(value) ? value : null;
}

/** 422 的 details 带 kind 与 status，且是不在启用中的平台入口：入口已停用。 */
export function channelInactiveDetails(error: ApiError): { readonly channelId: string | null } | null {
  if (error.code !== "INVALID_REQUEST" || !isRecord(error.details)) return null;
  const { kind, status } = error.details;
  if (kind !== PLATFORM_KIND || !isText(status) || status === ACTIVE) return null;
  return { channelId: detailText(error.details, "channel_id") };
}

/** 422 照第 5.2 节附上 `message` 与 `details` 原文（不翻译）。 */
function rawDetail(error: ApiError): Text {
  return raw(error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`);
}

export function linkAnswer(answer: Answer): LinkAnswer {
  switch (answer.kind) {
    case "success":
      return { kind: "linked", listing: readListing(answer.data), replayed: answer.replayed };
    case "business": {
      const { error, requestId } = answer;
      const details = error.details;
      switch (error.code) {
        case "LISTING_ALREADY_LINKED":
          return {
            kind: "alreadyLinked",
            listingId: detailText(details, "listing_id"),
            skuId: detailText(details, "sku_id"),
            requestId,
          };
        case "LISTING_SKU_TAKEN":
          return { kind: "skuTaken", listingId: detailText(details, "listing_id"), requestId };
        case "SKU_NOT_FOUND":
          return { kind: "skuIssue", issue: { kind: "notFound" } };
        case "SKU_MERGED":
          return { kind: "skuIssue", issue: { kind: "merged", targetId: detailText(details, "merged_into_sku_id") } };
        case "SKU_INACTIVE":
          return { kind: "skuIssue", issue: "reread" };
      }
      const inactive = channelInactiveDetails(error);
      if (inactive !== null) return { kind: "channelInactive", channelId: inactive.channelId, requestId };
      const detail = error.code === "INVALID_REQUEST" ? rawDetail(error) : null;
      return { kind: "notice", title: errorText(error.code), detail, requestId };
    }
    case "notApplied":
      return { kind: "notice", title: errorText(answer.code), detail: null, requestId: answer.requestId };
    case "session":
      return {
        kind: "notice",
        title: errorText(answer.status === 401 ? "not_authenticated" : answer.detail),
        detail: null,
        requestId: answer.requestId,
      };
    case "inProgress":
    case "unknown":
      return { kind: "none" };
  }
}

/** 标题里的动作：挂上、改挂或解除。 */
export type ListingAction = "link" | ChangeAction;

const NOT_DONE: Readonly<Record<ListingAction, Text>> = {
  link: { zh: "没有挂上", en: "Not linked" },
  relink: { zh: "没有改挂", en: "Not relinked" },
  unlink: { zh: "没有解除", en: "Not unlinked" },
};

export interface NoticeText {
  readonly title: Text;
  readonly detail: Text;
}

/** 提示条右边的站内链接。 */
export interface NoticeLink {
  readonly label: Text;
  readonly href: string;
}

export const RELINK_IT: Text = { zh: "去改挂", en: "Relink it" };

/** LISTING_ALREADY_LINKED 的“去改挂”：打开那一条的改挂；回答里没有那一条的 ID 时不给。 */
export function alreadyLinkedLink(filter: ListFilter, listingId: string | null): NoticeLink | null {
  return listingId === null ? null : { label: RELINK_IT, href: changeHref(filter, "relink", listingId) };
}

/** LISTING_ALREADY_LINKED：现在挂在哪个 SKU（编码读不到写 ID）；要换 SKU 用改挂（链接用 `alreadyLinkedLink`）。 */
export function alreadyLinkedText(skuShownText: string | null): NoticeText {
  const detail: Text = { zh: "要换 SKU，用改挂。", en: "To change its SKU, use Relink." };
  if (skuShownText === null) {
    return { title: { zh: "没有挂上：这个规格已经挂着", en: "Not linked: this variation is already linked" }, detail };
  }
  return {
    title: {
      zh: `没有挂上：这个规格已经挂在 ${skuShownText} 上`,
      en: `Not linked: this variation is already linked to ${skuShownText}`,
    },
    detail,
  };
}

/**
 * LISTING_SKU_TAKEN：这个 SKU 在这个平台已挂着哪一条（读到时写两个 ID，读不到写那一条的 ID）。
 * 链接用 `skuTakenHref`。
 */
export function skuTakenText(
  action: ListingAction,
  skuShownText: string,
  platform: Text,
  taken: Listing | null,
  listingId: string | null,
): NoticeText {
  const next: Text = { zh: "先解除那一条，或换一个 SKU。", en: "Unlink that one first, or choose another SKU." };
  let detail = next;
  if (taken !== null) {
    const ids = listingIdsText(taken);
    detail = { zh: `${ids.zh}。${next.zh}`, en: `${ids.en}. ${next.en}` };
  } else if (listingId !== null) {
    detail = { zh: `平台商品 ${listingId}。${next.zh}`, en: `Listing ${listingId}. ${next.en}` };
  }
  const done = NOT_DONE[action];
  return {
    title: {
      zh: `${done.zh}：${skuShownText} 在 ${platform.zh} 上已挂着别的规格`,
      en: `${done.en}: ${skuShownText} already has another variation on ${platform.en}`,
    },
    detail,
  };
}

/** “看那一条”：按这个入口与 SKU 过滤、只看生效的列表。 */
export function skuTakenHref(channelId: string, skuId: string): string {
  return listingsHref({ channelId, skuId, status: ACTIVE });
}

const CHANNEL_INACTIVE_DETAIL: Text = {
  zh: "停用的入口不能挂上或改挂。",
  en: "You cannot link or relink on an inactive channel.",
};

/** 入口已停用：提交被拒时标题带“没有挂上/改挂”；打开重新挂上时就看出来的（`null`）只写入口已停用。 */
export function channelInactiveText(platform: Text, action: ListingAction | null): NoticeText {
  if (action === null) {
    return {
      title: { zh: `${platform.zh} 入口已停用`, en: `The ${platform.en} channel is inactive` },
      detail: CHANNEL_INACTIVE_DETAIL,
    };
  }
  const done = NOT_DONE[action];
  return {
    title: {
      zh: `${done.zh}：${platform.zh} 入口已停用`,
      en: `${done.en}: the ${platform.en} channel is inactive`,
    },
    detail: CHANNEL_INACTIVE_DETAIL,
  };
}

/** 平台商品的“Shopee 20481516，规格 7715”；没有规格的写“无规格”。 */
function listingLabel(platform: Text, itemId: string, modelId: string): Text {
  if (modelId === NO_MODEL) {
    return { zh: `${platform.zh} ${itemId}，无规格`, en: `${platform.en} ${itemId}, no variation` };
  }
  return { zh: `${platform.zh} ${itemId}，规格 ${modelId}`, en: `${platform.en} ${itemId}, variation ${modelId}` };
}

export interface Linked {
  readonly platform: Text;
  readonly itemId: string;
  readonly modelId: string;
  readonly skuId: string;
  readonly skuCode: string;
  readonly replayed: boolean;
}

/** 成功后回到列表，写在列表上面；“去分配额”链到这个 SKU 的配额页（`stockSkuHref`）。 */
export function linkedText(linked: Linked): NoticeText {
  const label = listingLabel(linked.platform, linked.itemId, linked.modelId);
  return {
    title: { zh: `已挂上：${label.zh}`, en: `Linked: ${label.en}` },
    detail: {
      zh: `挂在 ${linked.skuCode} 上。还没有配额。`,
      en: `Linked to ${linked.skuCode}. It has no quota yet.`,
    },
  };
}

/** 成功的结果：回答里读得出平台商品就用它，读不出用提交的正文。 */
export function linkedFrom(
  listing: Listing | null,
  body: LinkBody,
  channels: readonly PlatformChannel[],
  skuCode: string,
  replayed: boolean,
): Linked {
  const channelId = listing?.channelId ?? body.channel_id;
  return {
    platform: channelName(channels, channelId),
    itemId: listing?.platformItemId ?? body.platform_item_id,
    modelId: listing?.platformModelId ?? body.platform_model_id,
    skuId: listing?.skuId ?? body.sku_id,
    skuCode,
    replayed,
  };
}

export const NOT_FOUND_TEXT: Text = { zh: "这条平台商品不存在", en: "This listing does not exist" };

// --- 打开表单时读的东西 ---

export type ListingResult = { readonly kind: "ok"; readonly listing: Listing } | { readonly kind: "notFound" } | ReadFailure;

export async function fetchListing(listingId: string, options: CallOptions = {}): Promise<ListingResult> {
  const answer = await request(listingPath(listingId), options);
  if (answer.kind === "business" && answer.status === 404) return { kind: "notFound" };
  const listing = answer.kind === "success" ? readListing(answer.data) : null;
  return listing === null ? failedWith(answer, listingNotLoadedText) : { kind: "ok", listing };
}

export type FormLoad =
  /** `prefill` 为 null 是空表单；重新挂上时照那一条填好。 */
  | { readonly kind: "ok"; readonly channels: readonly PlatformChannel[]; readonly prefill: LinkForm | null }
  | { readonly kind: "notFound" }
  /** 重新挂上的那一条的入口已停用：不显示表单。 */
  | { readonly kind: "channelInactive"; readonly platform: Text }
  | ReadFailure;

/** 那一条读到之后：入口已停用的不显示表单；否则照它填好（编码读不到时 SKU 留空）。 */
export function formFromListing(
  listing: Listing,
  channels: readonly PlatformChannel[],
  codes: SkusResult,
): FormLoad {
  const channel = findChannel(channels, listing.channelId);
  if (channel !== null && !channel.active) {
    return { kind: "channelInactive", platform: channelName(channels, listing.channelId) };
  }
  return { kind: "ok", channels, prefill: prefillLinkForm(listing, skuCodeOf(codes, listing.skuId) ?? "") };
}

/** 读入口；带 `listingId` 时再读那一条与它的 SKU 编码。 */
export async function loadLinkForm(listingId: string | null, options: CallOptions = {}): Promise<FormLoad> {
  const poolsAnswer = await request(POOLS_PATH, options);
  const pools = poolsAnswer.kind === "success" ? readPools(poolsAnswer.data) : null;
  if (pools === null) {
    return failedWith(poolsAnswer, listingId === null ? channelsNotLoaded : listingNotLoadedText);
  }
  const channels = platformChannels(pools);
  if (listingId === null) return { kind: "ok", channels, prefill: null };
  const result = await fetchListing(listingId, options);
  if (result.kind !== "ok") return result;
  const codes = await fetchSkusByIds([result.listing.skuId], options);
  return formFromListing(result.listing, channels, codes);
}

/** SKU_INACTIVE 之后重读这个 SKU，分清是 SKU 还是所属商品停用。 */
export async function rereadInactiveSku(skuId: string, options: CallOptions = {}): Promise<SkuIssue> {
  const result = await fetchCatalogSku(skuId, options);
  return inactiveIssue(result.kind === "ok" ? result.sku : null);
}

// --- 提交 ---

export async function postLink(body: LinkBody, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  const token = currentSession()?.csrfToken;
  return request(LISTINGS_PATH, {
    ...options,
    method: "POST",
    body,
    idempotencyKey,
    ...(token === undefined ? {} : { csrfToken: token }),
  });
}

/** 结果未知时按钮旁那句（第 4.3 节）。 */
export const ABANDON_HINT: Text = {
  zh: "放弃后会回到列表。先核对这一条变了没有，再决定要不要重做。",
  en: "Discarding takes you back to the list. Check whether this listing has changed before you try again.",
};

// ======================================================================================
// 改挂与解除（契约 §2.9 `listings.relink`、`listings.unlink`）
// ======================================================================================

export function changePath(action: ChangeAction): string {
  return `${LISTINGS_PATH}/${action}`;
}

// --- 打开时读这一条 ---

export type ChangeLoad =
  /** `codes` 是现在挂的 SKU 的编码；读不到时页面写 ID。 */
  | {
      readonly kind: "ok";
      readonly listing: Listing;
      readonly channels: readonly PlatformChannel[];
      readonly codes: SkusResult;
    }
  | { readonly kind: "notFound" }
  /** 打开时就已是解除的：不显示表单。 */
  | { readonly kind: "alreadyUnlinked" }
  /** 改挂时这一条的入口已停用：不显示表单。解除不看入口。 */
  | { readonly kind: "channelInactive"; readonly platform: Text }
  | ReadFailure;

/** 读到这一条之后：已解除的不显示表单；改挂时入口已停用的也不显示。 */
export function changeLoadFrom(
  action: ChangeAction,
  listing: Listing,
  channels: readonly PlatformChannel[],
  codes: SkusResult,
): ChangeLoad {
  if (listing.status !== ACTIVE) return { kind: "alreadyUnlinked" };
  const channel = findChannel(channels, listing.channelId);
  if (action === "relink" && channel !== null && !channel.active) {
    return { kind: "channelInactive", platform: channelName(channels, listing.channelId) };
  }
  return { kind: "ok", listing, channels, codes };
}

/** 读入口（平台名与入口状态）、这一条与它现在挂的 SKU 的编码。 */
export async function loadChangeForm(
  action: ChangeAction,
  listingId: string,
  options: CallOptions = {},
): Promise<ChangeLoad> {
  const poolsAnswer = await request(POOLS_PATH, options);
  const pools = poolsAnswer.kind === "success" ? readPools(poolsAnswer.data) : null;
  if (pools === null) return failedWith(poolsAnswer, listingNotLoadedText);
  const result = await fetchListing(listingId, options);
  if (result.kind !== "ok") return result;
  const codes = await fetchSkusByIds([result.listing.skuId], options);
  return changeLoadFrom(action, result.listing, platformChannels(pools), codes);
}

// --- 表单与正文 ---

export interface ChangeForm {
  /** 改挂到的 SKU：SkuPicker 输入框里的原文；解除不用。 */
  readonly skuCode: string;
  readonly reason: string;
}

export const EMPTY_CHANGE_FORM: ChangeForm = { skuCode: "", reason: "" };

export const SAME_SKU: Text = {
  zh: "现在就挂在这个 SKU 上，请填另一个",
  en: "It is already linked to this SKU. Enter a different one.",
};

export interface ChangeErrors {
  readonly sku: Text | null;
  readonly reason: Text | null;
}

/** 字段下面的错误：改挂到现在的 SKU 在浏览器里挡下；原因规则同挂上。 */
export function changeErrors(
  action: ChangeAction,
  form: ChangeForm,
  listing: Listing,
  picked: PickedSku | null,
): ChangeErrors {
  let sku: Text | null = null;
  if (action === "relink") {
    if (picked === null) sku = form.skuCode.trim() === "" ? CODE_REQUIRED : SKU_NOT_PICKED;
    else if (picked.sku_id === listing.skuId) sku = SAME_SKU;
  }
  return { sku, reason: reasonError(form.reason) };
}

export function hasChangeErrors(errors: ChangeErrors): boolean {
  return errors.sku !== null || errors.reason !== null;
}

/** `POST /api/v1/admin/listings/relink` 的正文。 */
export interface RelinkBody {
  readonly listing_id: string;
  readonly expected_version: number;
  readonly sku_id: string;
  readonly reason: string;
}

/** `POST /api/v1/admin/listings/unlink` 的正文。 */
export interface UnlinkBody {
  readonly listing_id: string;
  readonly expected_version: number;
  readonly reason: string;
}

export type ChangeBody = RelinkBody | UnlinkBody;

export type ChangeBodyResult<B extends ChangeBody = ChangeBody> =
  | { readonly kind: "invalid"; readonly errors: ChangeErrors }
  /** 查到的 SKU 不能用：错误写在 SKU 字段下，不发请求。 */
  | { readonly kind: "skuIssue"; readonly issue: SkuIssue }
  | { readonly kind: "ready"; readonly body: B };

/** 改挂的正文：`expected_version` 取读到的版本，原因去首尾空白。 */
export function buildRelinkBody(
  form: ChangeForm,
  listing: Listing,
  picked: PickedSku | null,
): ChangeBodyResult<RelinkBody> {
  const errors = changeErrors("relink", form, listing, picked);
  if (hasChangeErrors(errors) || picked === null) return { kind: "invalid", errors };
  const issue = pickedSkuIssue(picked);
  if (issue !== null) return { kind: "skuIssue", issue };
  return {
    kind: "ready",
    body: {
      listing_id: listing.listingId,
      expected_version: listing.version,
      sku_id: picked.sku_id,
      reason: form.reason.trim(),
    },
  };
}

/** 解除的正文：`expected_version` 取读到的版本，原因去首尾空白。 */
export function buildUnlinkBody(form: ChangeForm, listing: Listing): ChangeBodyResult<UnlinkBody> {
  const errors = changeErrors("unlink", form, listing, null);
  if (hasChangeErrors(errors)) return { kind: "invalid", errors };
  return {
    kind: "ready",
    body: { listing_id: listing.listingId, expected_version: listing.version, reason: form.reason.trim() },
  };
}

export function buildChangeBody(
  action: ChangeAction,
  form: ChangeForm,
  listing: Listing,
  picked: PickedSku | null,
): ChangeBodyResult {
  return action === "relink" ? buildRelinkBody(form, listing, picked) : buildUnlinkBody(form, listing);
}

/** 改挂时正文里要改到的 SKU；解除为 null。 */
export function targetSkuId(body: ChangeBody): string | null {
  return "sku_id" in body ? body.sku_id : null;
}

export async function postChange(
  action: ChangeAction,
  body: ChangeBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  const token = currentSession()?.csrfToken;
  return request(changePath(action), {
    ...options,
    method: "POST",
    body,
    idempotencyKey,
    ...(token === undefined ? {} : { csrfToken: token }),
  });
}

// --- 提交的回答 ---

export type ChangeAnswer =
  /** 成功；读不出回答里的平台商品时 `listing` 为 null，页面用读到的那一条与正文。 */
  | { readonly kind: "changed"; readonly listing: Listing | null; readonly replayed: boolean }
  /** VERSION_CONFLICT：页面自动重读这一条。 */
  | { readonly kind: "conflict"; readonly requestId: string | null }
  /** STATE_CONFLICT：这一条已被解除。 */
  | { readonly kind: "unlinked"; readonly requestId: string | null }
  | {
      readonly kind: "hasQuota";
      readonly skuId: string | null;
      readonly quota: number | null;
      readonly requestId: string | null;
    }
  | Exclude<LinkAnswer, { readonly kind: "linked" } | { readonly kind: "alreadyLinked" }>;

function detailInteger(details: unknown, key: string): number | null {
  if (!isRecord(details)) return null;
  const value = details[key];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

/** 改挂与解除的回答；LISTING_SKU_TAKEN、入口已停用、SKU 不能用与其余的码同挂上（`linkAnswer`）。 */
export function changeAnswer(answer: Answer): ChangeAnswer {
  if (answer.kind === "success") {
    return { kind: "changed", listing: readListing(answer.data), replayed: answer.replayed };
  }
  if (answer.kind === "business") {
    const { error, requestId } = answer;
    switch (error.code) {
      case "VERSION_CONFLICT":
        return { kind: "conflict", requestId };
      case "STATE_CONFLICT":
        return { kind: "unlinked", requestId };
      case "LISTING_HAS_QUOTA":
        return {
          kind: "hasQuota",
          skuId: detailText(error.details, "sku_id"),
          quota: detailInteger(error.details, "quota"),
          requestId,
        };
      case "LISTING_ALREADY_LINKED":
        return { kind: "notice", title: errorText(error.code), detail: null, requestId };
    }
  }
  const outcome = linkAnswer(answer);
  // 成功与 LISTING_ALREADY_LINKED 上面已经分出去了。
  if (outcome.kind === "linked" || outcome.kind === "alreadyLinked") return { kind: "none" };
  return outcome;
}

// --- 说明与链接 ---

export const CHANGE_QUOTA: Text = { zh: "去改配额", en: "Change quota" };
export const SET_QUOTA: Text = { zh: "去分配额", en: "Set quota" };
export const LINK_AGAIN: Text = { zh: "重新挂上", en: "Link again" };
export const BACK_TO_LISTINGS: Text = { zh: "返回平台商品", en: "Back to platform listings" };

const VERB: Readonly<Record<ChangeAction, Text>> = {
  relink: { zh: "改挂", en: "relink" },
  unlink: { zh: "解除", en: "unlink" },
};

export interface NoticeWithLink extends NoticeText {
  readonly link: NoticeLink;
}

/** LISTING_HAS_QUOTA：写 details 的 quota（没给时不写件数），链到这个 SKU 的配额页。 */
export function hasQuotaNotice(
  action: ChangeAction,
  skuShownText: string,
  platform: Text,
  quota: number | null,
  skuId: string,
): NoticeWithLink {
  const done = NOT_DONE[action];
  const verb = VERB[action];
  const title: Text =
    quota === null
      ? {
          zh: `${done.zh}：${skuShownText} 在 ${platform.zh} 还有配额`,
          en: `${done.en}: ${skuShownText} still has quota on ${platform.en}`,
        }
      : {
          zh: `${done.zh}：${skuShownText} 在 ${platform.zh} 还有 ${String(quota)} 件配额`,
          en: `${done.en}: ${skuShownText} still has a quota of ${String(quota)} on ${platform.en}`,
        };
  return {
    title,
    detail: { zh: `先把配额改为 0，再回来${verb.zh}。`, en: `Set the quota to 0, then come back and ${verb.en}.` },
    link: { label: CHANGE_QUOTA, href: stockSkuHref(skuId) },
  };
}

/**
 * 这一条已解除：打开时就是（`opened`），或重读与 STATE_CONFLICT 看出刚被别人解除（`justNow`）。
 * 改挂给重新挂上的链接；解除写不用再解除，给返回。
 */
export function unlinkedNotice(
  action: ChangeAction,
  when: "opened" | "justNow",
  filter: ListFilter,
  listingId: string,
): NoticeWithLink {
  const title: Text =
    when === "opened"
      ? { zh: "这条平台商品已经解除", en: "This listing is already unlinked" }
      : { zh: "这条平台商品刚被别人解除", en: "Someone else just unlinked this listing" };
  if (action === "unlink") {
    return {
      title,
      detail: { zh: "不用再解除。", en: "You do not need to unlink it." },
      link: { label: BACK_TO_LISTINGS, href: listingsHref(filter) },
    };
  }
  const again: Text = { zh: "还要用的话，重新挂上。", en: "If you still need it, link it again." };
  const detail: Text =
    when === "opened" ? again : { zh: `没有改挂。${again.zh}`, en: `It was not relinked. ${again.en}` };
  return { title, detail, link: { label: LINK_AGAIN, href: listingsHref(filter, { kind: "link", listingId }) } };
}

/** 改挂时重读到的 SKU 正好是要改到的那个：别人刚改好了，不用再改挂。 */
export function alreadyTargetNotice(skuShownText: string, filter: ListFilter): NoticeWithLink {
  return {
    title: { zh: `别人刚把它改挂到 ${skuShownText}`, en: `Someone else just relinked it to ${skuShownText}` },
    detail: { zh: "和你要改的一样，不用再改挂。", en: "That is the SKU you chose. You do not need to relink it." },
    link: { label: BACK_TO_LISTINGS, href: listingsHref(filter) },
  };
}

const CONFLICT_TITLE: Text = { zh: "别人刚改过这条平台商品", en: "Someone else just changed this listing" };

/** VERSION_CONFLICT 重读之后：SKU 变了说标在下面，没变不写。 */
export function conflictText(skuChanged: boolean): NoticeText {
  return {
    title: CONFLICT_TITLE,
    detail: skuChanged
      ? {
          zh: "已重新读取，变了的标在下面。核对后再提交一次。",
          en: "It has been reloaded and the changes are marked below. Check them, then save again.",
        }
      : { zh: "已重新读取。核对后再提交一次。", en: "It has been reloaded. Check it, then save again." },
  };
}

/** VERSION_CONFLICT 之后重读失败：不许提交，给重试。 */
export function conflictRereadFailedText(failure: Text): NoticeText {
  const en = failure.en.replace(/[.。]+$/, "");
  return {
    title: CONFLICT_TITLE,
    detail: { zh: `${failure.zh}。重新读到之前不能提交。`, en: `${en}. You cannot submit until it is reloaded.` },
  };
}

export const WAS_PREFIX: Text = { zh: "原来 ", en: "Was " };

// --- VERSION_CONFLICT 之后重读 ---

export type RereadOutcome =
  /** 还生效、SKU 变了：写现在挂的与原来的（`previousSkuId`）。 */
  | { readonly kind: "skuChanged"; readonly listing: Listing; readonly previousSkuId: string }
  /** 还生效、SKU 没变：不写 SKU。 */
  | { readonly kind: "unchanged"; readonly listing: Listing }
  /** 改挂时读到的 SKU 正好是要改到的那个：换掉表单。 */
  | { readonly kind: "alreadyTarget"; readonly listing: Listing }
  /** 已解除：换掉表单。 */
  | { readonly kind: "unlinked" };

/**
 * `before` 是页面上原来那一条，`current` 是重读到的；`targetSkuId` 是改挂要改到的 SKU（解除为 null）。
 * 还生效的两种都用 `listing` 的新版本、新的提交键再交，填的内容保留。
 */
export function rereadOutcome(
  action: ChangeAction,
  before: Listing,
  current: Listing,
  targetSkuId: string | null,
): RereadOutcome {
  if (current.status !== ACTIVE) return { kind: "unlinked" };
  if (action === "relink" && targetSkuId !== null && current.skuId === targetSkuId) {
    return { kind: "alreadyTarget", listing: current };
  }
  if (current.skuId !== before.skuId) return { kind: "skuChanged", listing: current, previousSkuId: before.skuId };
  return { kind: "unchanged", listing: current };
}

// --- 旁边的说明 ---

export interface AsideText {
  readonly title: Text;
  readonly points: readonly Text[];
}

/** 表单旁“改挂/解除之前要知道”；平台名按这一条的入口写。链接“去改配额”到现在挂的 SKU 的配额页。 */
export function changeAsideText(action: ChangeAction, platform: Text): AsideText {
  if (action === "relink") {
    return {
      title: { zh: "改挂之前要知道", en: "Before you relink" },
      points: [
        {
          zh: `原来的 SKU 在 ${platform.zh} 的配额要先改为 0，不然改挂不了。`,
          en: `Set the ${platform.en} quota of the current SKU to 0 first. Otherwise you cannot relink.`,
        },
        {
          zh: "改挂后，新订单扣新的 SKU；已经处理过的订单不变。",
          en: "After relinking, new orders take stock from the new SKU. Orders already processed do not change.",
        },
        { zh: "新的 SKU 要另外分配额。", en: "The new SKU needs its own quota." },
      ],
    };
  }
  return {
    title: { zh: "解除之前要知道", en: "Before you unlink" },
    points: [
      {
        zh: `这个 SKU 在 ${platform.zh} 的配额要先改为 0，不然解除不了。`,
        en: `Set the ${platform.en} quota of this SKU to 0 first. Otherwise you cannot unlink.`,
      },
      {
        zh: "平台还在卖的话，先到卖家后台下架。解除之后再来的新订单找不到 SKU，会停在待处理。",
        en: "If the platform still sells it, take it off sale in Seller Centre first. New orders that arrive after unlinking have no SKU and will be held.",
      },
      { zh: "以后可以重新挂上。", en: "You can link it again later." },
    ],
  };
}

// --- 成功 ---

export interface Changed {
  readonly action: ChangeAction;
  readonly platform: Text;
  readonly itemId: string;
  readonly modelId: string;
  /** 现在挂的 SKU：改挂是改到的，解除是原来的。 */
  readonly skuId: string;
  readonly skuCode: string;
  readonly replayed: boolean;
}

/** 成功的结果：回答里读得出平台商品就用它，读不出用页面上那一条与正文。 */
export function changedFrom(
  action: ChangeAction,
  answered: Listing | null,
  base: Listing,
  body: ChangeBody,
  channels: readonly PlatformChannel[],
  skuCode: string,
  replayed: boolean,
): Changed {
  const listing = answered ?? base;
  return {
    action,
    platform: channelName(channels, listing.channelId),
    itemId: listing.platformItemId,
    modelId: listing.platformModelId,
    skuId: answered?.skuId ?? targetSkuId(body) ?? base.skuId,
    skuCode,
    replayed,
  };
}

/** 成功后写在列表上面：改挂或解除了哪一条；带重放标记的另写这次提交之前已成功。 */
export function changedText(changed: Changed): { readonly title: Text; readonly detail: Text | null } {
  const label = listingLabel(changed.platform, changed.itemId, changed.modelId);
  if (changed.action === "unlink") {
    return { title: { zh: `已解除：${label.zh}`, en: `Unlinked: ${label.en}` }, detail: changed.replayed ? REPLAYED_TEXT : null };
  }
  const detail: Text = {
    zh: `现在挂在 ${changed.skuCode} 上。新的 SKU 要另外分配额。`,
    en: `Now linked to ${changed.skuCode}. The new SKU needs its own quota.`,
  };
  return {
    title: { zh: `已改挂：${label.zh}`, en: `Relinked: ${label.en}` },
    detail: changed.replayed ? { zh: `${detail.zh}${REPLAYED_TEXT.zh}`, en: `${detail.en} ${REPLAYED_TEXT.en}` } : detail,
  };
}

/** 改挂成功给“去分配额”（改到的 SKU 的配额页）；解除不给。 */
export function changedLink(changed: Changed): NoticeLink | null {
  return changed.action === "relink" ? { label: SET_QUOTA, href: stockSkuHref(changed.skuId) } : null;
}

