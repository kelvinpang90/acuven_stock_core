// 平台商品（docs/ADMIN_FRONTEND.md 第 2.2 节“平台商品”一行，第 4、5 节；契约 §2.9）：按入口、SKU 与状态列出，挂上与重新挂上
// （CORE-TASK-102 的 GET listings、单个读与 POST listings）。筛选与查询串的互换、入口与 SKU 编码的读法、每条能做什么、
// 挂上的格式检查与正文、两个专有 409、入口已停用与 SKU 不能用的说明都是导出的纯函数（listings.test.ts），页面只接线。
// 改挂与解除由 CORE-TASK-174 加；SKU_HAS_ACTIVE_LISTINGS 到这页的地址（`activeListingsHref`）SKU 页与商品页也用。

import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { currentAfter, firstPage, loaded, pageParams, type Pager } from "../lib/paging";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import type { PickedSku } from "../components/form";
import { CODE_REQUIRED, SKUS_PATH, checkReason, fetchSku as fetchCatalogSku, readSku, type Sku } from "./catalog";
import { currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import {
  LISTINGS_PATH,
  POOLS_PATH,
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

/** 挂上的表单；带 `listingId` 是重新挂上（先读那一条）。 */
export interface FormQuery {
  readonly listingId: string | null;
}

export interface ListingsQuery {
  readonly filter: ListFilter;
  /** 没打开表单为 null。 */
  readonly form: FormQuery | null;
}

const FORM_LINK = "link";

/** 地址栏的查询串 → 筛选与表单。格式不对的当作没有；`form` 认不得的当作没有。 */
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
  const form = params.get("form") === FORM_LINK ? { listingId: id("listing_id") } : null;
  return { filter, form };
}

/** 筛选与表单 → 站内地址。查询串只放 ID 与枚举值；平台商品 ID 与规格 ID 不进来。 */
export function listingsHref(filter: ListFilter, form: FormQuery | null = null): string {
  const params = new URLSearchParams();
  if (filter.channelId !== null) params.set("channel_id", filter.channelId);
  if (filter.skuId !== null) params.set("sku_id", filter.skuId);
  if (filter.status !== null) params.set("status", filter.status);
  if (form !== null) {
    params.set("form", FORM_LINK);
    if (form.listingId !== null) params.set("listing_id", form.listingId);
  }
  const base = pathFor("listings");
  const query = params.toString();
  return query === "" ? base : `${base}?${query}`;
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
}

/** 生效的改挂与解除由 CORE-TASK-174 加，这里只判重新挂上与入口已停用。读不到入口的不给重新挂上，也不标停用。 */
export function rowActions(listing: Listing, channels: readonly PlatformChannel[]): RowActions {
  const channel = findChannel(channels, listing.channelId);
  return {
    channelInactive: channel !== null && !channel.active,
    linkAgain: listing.status === INACTIVE && channel !== null && channel.active,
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

/** 打开挂上的表单：平台预选第一个启用的入口。 */
export function emptyLinkForm(channels: readonly PlatformChannel[]): LinkForm {
  return { channelId: linkableChannels(channels)[0]?.channelId ?? "", itemId: "", modelId: "", skuCode: "", reason: "" };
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
function reasonError(raw: string): Text | null {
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

/** 标题里的动作：挂上或改挂（CORE-TASK-174 改挂时也用）。 */
export type ListingAction = "link" | "relink";

const NOT_DONE: Readonly<Record<ListingAction, Text>> = {
  link: { zh: "没有挂上", en: "Not linked" },
  relink: { zh: "没有改挂", en: "Not relinked" },
};

export interface NoticeText {
  readonly title: Text;
  readonly detail: Text;
}

/** LISTING_ALREADY_LINKED：现在挂在哪个 SKU（编码读不到写 ID）；要换 SKU 用改挂（去改挂的链接由 CORE-TASK-174 接上）。 */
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

