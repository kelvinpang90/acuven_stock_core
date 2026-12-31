// 从平台读规格（docs/ADMIN_FRONTEND.md 0.11 第 2.6 节，契约 §8.6 第 2 条）：选一个启用中的平台入口，点“读取”才调
// CORE-TASK-162 的 GET connections/{channel_id}/models（不分页），看哪些规格还没挂上。查询串只有 channel_id；入口取
// GET pools，挂着的 SKU 用 GET skus?ids= 换成编码（一次最多 100 个，超过分批）。响应的解析、每一行的挂载情况、
// 看哪些与找、右上角两个数、三种空的状态、读失败到文字与链接的映射、读取按钮的样子都是导出的纯函数
// （platformModels.test.ts），页面只接线。逐行挂上是 CORE-TASK-187，这里只看不挂。
// 平台商品 ID、规格 ID 与名称只当文本显示，不进存储，也不进网址（平台商品页的链接只带入口与 SKU 的 ID）。

import type { Text } from "../lib/lang";
import { request, type Answer } from "../lib/request";
import { pathFor } from "../lib/router";
import { stockSkuHref } from "./catalog";
import { CONNECTIONS_PATH } from "./connections";
import {
  NO_MODEL,
  fetchSkusByIds,
  isAdminId,
  isPlatformId,
  linkableChannels,
  listingsHref,
  platformChannels,
  readListing,
  type Listing,
  type PlatformChannel,
  type SkusResult,
} from "./listings";
import { requestRelogin, sessionRejection, type CallOptions } from "./session";
import { POOLS_PATH, baseFailure, readPools, type ReadFailure } from "./stock";

// 取值以 app/api/admin_connections.py 与 app/domain 为准。
const ACTIVE = "active";
const INACTIVE = "inactive";
const STATE_CONFLICT = "STATE_CONFLICT";
const UNAVAILABLE = "UNAVAILABLE";
const NOT_CONNECTED = "not_connected";
const AUTH_FAILED = "auth_failed";
const REVOKED = "revoked";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function stripEnd(text: string): string {
  return text.replace(/[.。]+$/, "");
}

// ======================================================================================
// 网址与入口
// ======================================================================================

/** 地址栏的查询串 → 网址里的入口：只认 channel_id，形状不对的当作没有。是不是启用中的入口另由 `selectedChannel` 判。 */
export function readModelsQuery(search: string): string | null {
  const value = new URLSearchParams(search).get("channel_id");
  return value !== null && isAdminId(value) ? value : null;
}

/** 这一页的地址：查询串只有 channel_id。平台商品页的入口按钮带着它当前筛选的入口过来。 */
export function platformModelsHref(channelId: string | null): string {
  const base = pathFor("listingsFromPlatform");
  if (channelId === null) return base;
  return `${base}?${new URLSearchParams({ channel_id: channelId }).toString()}`;
}

/** 平台下拉列的入口：启用中的 platform 入口（已停用的读得了、挂不了，不列），按 `channel_id` 升序。 */
export function modelChannels(channels: readonly PlatformChannel[]): PlatformChannel[] {
  return linkableChannels(channels);
}

/** 选中的入口：网址里的是启用中的入口之一就用它；不是（或没有）时只有一个入口就直接选它，否则当作没选。 */
export function selectedChannel(queryChannelId: string | null, channels: readonly PlatformChannel[]): string | null {
  if (queryChannelId !== null && channels.some((channel) => channel.channelId === queryChannelId)) {
    return queryChannelId;
  }
  return channels.length === 1 ? (channels[0]?.channelId ?? null) : null;
}

export type ChannelsResult = { readonly kind: "ok"; readonly channels: readonly PlatformChannel[] } | ReadFailure;

function failedWith(answer: Answer, text: (base: Text) => Text): ReadFailure {
  // 读请求得到 401：弹出重新登录；页面照样写读失败，登录后点重试。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: text(baseFailure(answer)), requestId: answer.requestId };
}

function channelsNotLoaded(base: Text): Text {
  return { zh: `${base.zh}，没有读到平台入口`, en: `${stripEnd(base.en)}. The platform channels were not loaded.` };
}

/** 打开时读入口（GET pools），只留启用中的 platform 入口。这不是平台调用，打开与刷新都会读。 */
export async function fetchModelChannels(options: CallOptions = {}): Promise<ChannelsResult> {
  const answer = await request(POOLS_PATH, options);
  const pools = answer.kind === "success" ? readPools(answer.data) : null;
  if (pools === null) return failedWith(answer, channelsNotLoaded);
  return { kind: "ok", channels: modelChannels(platformChannels(pools)) };
}

// ======================================================================================
// 响应的解析
// ======================================================================================

/** 平台上的一个规格；`listing` 是这个入口上同一对 ID 的平台商品（不论 active 与否），没有为 null。 */
export interface ModelRow {
  readonly itemId: string;
  readonly modelId: string;
  readonly name: string;
  readonly listing: Listing | null;
}

export function modelsPath(channelId: string): string {
  return `${CONNECTIONS_PATH}/${encodeURIComponent(channelId)}/models`;
}

function readModelRow(value: unknown): ModelRow | null {
  if (!isRecord(value)) return null;
  const { platform_item_id, platform_model_id, name } = value;
  // 平台给的原文照收（可能是 Core 收不了的格式，页面照原文显示）；名称可以是空串。
  if (typeof platform_item_id !== "string" || typeof platform_model_id !== "string") return null;
  if (typeof name !== "string") return null;
  if (!("listing" in value)) return null;
  let listing: Listing | null = null;
  if (value.listing !== null) {
    listing = readListing(value.listing);
    if (listing === null) return null;
  }
  return { itemId: platform_item_id, modelId: platform_model_id, name, listing };
}

/** GET connections/{channel_id}/models 的 `data`（`{"channel_id", "platform", "items"}`）；形状不对为 null。 */
export function readModels(data: unknown): ModelRow[] | null {
  if (!isRecord(data) || !isText(data.channel_id) || !Array.isArray(data.items)) return null;
  if (data.platform !== null && typeof data.platform !== "string") return null;
  const rows: ModelRow[] = [];
  for (const item of data.items) {
    const row = readModelRow(item);
    if (row === null) return null;
    rows.push(row);
  }
  return rows;
}

// ======================================================================================
// 每一行的挂载情况
// ======================================================================================

export type Mount =
  | { readonly kind: "notLinked" }
  | { readonly kind: "linked"; readonly skuId: string }
  | { readonly kind: "unlinked"; readonly skuId: string }
  /** 认不出的 status：照原文显示，当作不能挂，只在“全部”里显示、不算进没挂上。 */
  | { readonly kind: "other"; readonly status: string };

export function mountOf(row: ModelRow): Mount {
  const listing = row.listing;
  if (listing === null) return { kind: "notLinked" };
  if (listing.status === ACTIVE) return { kind: "linked", skuId: listing.skuId };
  if (listing.status === INACTIVE) return { kind: "unlinked", skuId: listing.skuId };
  return { kind: "other", status: listing.status };
}

/** 两个 ID 都过得了平台商品页同一个格式检查（照平台给的原文判，不去空白）；过不了的写格式收不了、挂不上。 */
export function idsAccepted(row: ModelRow): boolean {
  return isPlatformId(row.itemId) && isPlatformId(row.modelId);
}

/** 算进“没挂上”的行：没挂上与已解除（格式收不了的也在其中）。 */
export function isOpen(row: ModelRow): boolean {
  const kind = mountOf(row).kind;
  return kind === "notLinked" || kind === "unlinked";
}

/** 平台上的名称；空的写减号。 */
export function nameShown(name: string): string {
  return name.trim() === "" ? "-" : name;
}

/** 平台商品 ID 下面那一行：规格 ID 为减号写无规格。 */
export function modelLine(modelId: string): Text {
  if (modelId === NO_MODEL) return { zh: "无规格", en: "No variation" };
  return { zh: `规格 ${modelId}`, en: `Variation ${modelId}` };
}

export const NOT_LINKED: Text = { zh: "没挂上", en: "Not linked" };
export const LINKED: Text = { zh: "已挂上", en: "Linked" };
export const UNLINKED: Text = { zh: "已解除", en: "Unlinked" };
export const ID_NOT_ACCEPTED: Text = {
  zh: "这个 ID 的格式收不了，挂不上",
  en: "This ID format is not accepted, so it cannot be linked",
};
export const SET_QUOTA: Text = { zh: "去分配额", en: "Set quota" };
export const GO_TO_LISTINGS: Text = { zh: "去平台商品页", en: "Go to platform listings" };

/** 已解除的行：以前挂在哪个 SKU（编码读不到写 ID）。 */
export function wasLinkedText(skuShownText: string): Text {
  return { zh: `以前挂在 ${skuShownText}`, en: `Was linked to ${skuShownText}` };
}

/** 已挂上的行的“去平台商品页”：按这个入口与 SKU 过滤，只带两个 ID。 */
export function linkedListingsHref(channelId: string, skuId: string): string {
  return listingsHref({ channelId, skuId, status: null });
}

/** 已挂上的行的编码与“去分配额”：这个 SKU 的配额页。 */
export function quotaHref(skuId: string): string {
  return stockSkuHref(skuId);
}

// --- SKU 编码 ---

/** 挂着（已挂上与已解除）的 `sku_id`，去重、按出现的先后。 */
export function modelSkuIds(rows: readonly ModelRow[]): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    const mount = mountOf(row);
    if ((mount.kind === "linked" || mount.kind === "unlinked") && !ids.includes(mount.skuId)) ids.push(mount.skuId);
  }
  return ids;
}

/** 按 ids 换编码，一次最多 100 个、超过分批（api/listings.ts 的 `fetchSkusByIds`）；读不到时页面写 ID，列表照样显示。 */
export function fetchModelCodes(rows: readonly ModelRow[], options: CallOptions = {}): Promise<SkusResult> {
  return fetchSkusByIds(modelSkuIds(rows), options);
}

export type CodesView = { readonly kind: "loading" } | SkusResult;

/** 编码一栏写什么：读到写编码，读取中、读失败或不在结果里写 ID。 */
export function skuText(codes: CodesView, skuId: string): string {
  if (codes.kind !== "ok") return skuId;
  return codes.skus.get(skuId)?.skuCode ?? skuId;
}

// ======================================================================================
// 看哪些、找与右上角两个数
// ======================================================================================

/** 看哪些：没挂上的（缺省）或全部。不进查询串。 */
export type ModelsShow = "open" | "all";

function matches(row: ModelRow, needle: string): boolean {
  return [row.itemId, row.modelId, row.name].some((value) => value.toLowerCase().includes(needle));
}

/** 按看哪些与找的词过滤读到的行：找的词去首尾空白、不分大小写，在两个 ID 与名称里找。 */
export function filterRows(rows: readonly ModelRow[], show: ModelsShow, query: string): ModelRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter((row) => (show === "all" || isOpen(row)) && (needle === "" || matches(row, needle)));
}

export interface ModelCounts {
  readonly total: number;
  readonly open: number;
}

/** 右上角两个数：按全部读到的行数，不看过滤。 */
export function countRows(rows: readonly ModelRow[]): ModelCounts {
  return { total: rows.length, open: rows.filter(isOpen).length };
}

export function countsText(counts: ModelCounts): Text {
  const total = String(counts.total);
  const open = String(counts.open);
  return { zh: `共 ${total} 个，没挂上 ${open} 个`, en: `${total} in total, ${open} not linked` };
}

export type EmptyKind = "noModels" | "allLinked" | "noMatch";

/**
 * 过滤之后一行都没有时写哪一句：一个规格都没有；填了找的词总是没有符合条件的；没填才是全都挂上了。
 * 有行可显示为 null。
 */
export function emptyKind(rows: readonly ModelRow[], show: ModelsShow, query: string): EmptyKind | null {
  if (rows.length === 0) return "noModels";
  if (filterRows(rows, show, query).length > 0) return null;
  return query.trim() !== "" ? "noMatch" : "allLinked";
}

export const EMPTY_TEXT: Readonly<Record<EmptyKind, Text>> = {
  noModels: { zh: "平台上这个店没有商品规格。", en: "This shop has no variations on the platform." },
  allLinked: { zh: "全都挂上了。", en: "Everything is linked." },
  noMatch: { zh: "没有符合条件的规格。", en: "No variations match." },
};

// ======================================================================================
// 读取：什么时候发、按钮的样子
// ======================================================================================

export type ModelsView =
  /** 还没读：没有下面那一块。 */
  | { readonly kind: "idle" }
  | { readonly kind: "loading"; readonly seq: number; readonly channelId: string }
  | {
      readonly kind: "ok";
      readonly seq: number;
      readonly channelId: string;
      readonly rows: readonly ModelRow[];
      readonly codes: CodesView;
    }
  | { readonly kind: "failed"; readonly seq: number; readonly channelId: string; readonly failure: ModelsFailure };

export const IDLE: ModelsView = { kind: "idle" };

/** 页面上显示的那一份：读到的不是现在选中的入口的（换过平台），当作还没读。 */
export function shownView(view: ModelsView, channelId: string | null): ModelsView {
  if (view.kind === "idle" || view.channelId === channelId) return view;
  return IDLE;
}

/**
 * 能不能点“读取”（或读失败里的“重试”）：选了入口、不在读取中、不在限速的等待里。只有点击才读：打开、刷新、换平台都不调它。
 */
export function canRead(channelId: string | null, view: ModelsView, waiting: boolean): boolean {
  return channelId !== null && shownView(view, channelId).kind !== "loading" && !waiting;
}

export interface ReadButton {
  /** 还没读时是主按钮，读过之后是白底按钮。 */
  readonly primary: boolean;
  readonly label: Text;
  readonly disabled: boolean;
}

export const READ: Text = { zh: "读取", en: "Read" };
export const READING: Text = { zh: "读取中…", en: "Reading…" };

export function readButton(channelId: string | null, view: ModelsView, waiting: boolean): ReadButton {
  const shown = shownView(view, channelId);
  return {
    primary: shown.kind === "idle",
    label: shown.kind === "loading" ? READING : READ,
    disabled: !canRead(channelId, view, waiting),
  };
}

/** 点了“读取”：换成读取中，不留旧数据。 */
export function startRead(channelId: string, seq: number): ModelsView {
  return { kind: "loading", seq, channelId };
}

/** 读的回答：不是最近一次点的（`seq` 不对）丢掉。读到的先写 SKU ID，编码另读。 */
export function readArrived(view: ModelsView, seq: number, result: ModelsResult): ModelsView {
  if (view.kind !== "loading" || view.seq !== seq) return view;
  if (result.kind === "failed") return { kind: "failed", seq, channelId: view.channelId, failure: result.failure };
  return { kind: "ok", seq, channelId: view.channelId, rows: result.rows, codes: { kind: "loading" } };
}

/** 编码的回答：列表已经重读过的丢掉。 */
export function codesArrived(view: ModelsView, seq: number, codes: SkusResult): ModelsView {
  if (view.kind !== "ok" || view.seq !== seq) return view;
  return { ...view, codes };
}

// ======================================================================================
// 读失败
// ======================================================================================

export type ModelsFailure =
  /** 409 STATE_CONFLICT connection_not_active；`status` 是连接的 status 原文，没给为 null。 */
  | { readonly kind: "connection"; readonly status: string | null }
  | { readonly kind: "platformAuth" }
  | { readonly kind: "tokenUnreadable" }
  | { readonly kind: "capability" }
  | { readonly kind: "adapterMissing" }
  | { readonly kind: "tokenKeyMissing"; readonly requestId: string | null }
  | { readonly kind: "rateLimited"; readonly retryAfterSeconds: number | null }
  | { readonly kind: "platformUnknown" }
  | { readonly kind: "platformRejected"; readonly platformCode: string | null }
  /** 不带上面这些 reason 的：照设计第 4.1、5 节。 */
  | { readonly kind: "other"; readonly text: Text; readonly requestId: string | null };

export type ModelsResult = { readonly kind: "ok"; readonly rows: readonly ModelRow[] } | { readonly kind: "failed"; readonly failure: ModelsFailure };

function modelsNotLoaded(base: Text): Text {
  return { zh: `${base.zh}，没有读到规格`, en: `${stripEnd(base.en)}. The variations were not loaded.` };
}

function detailsOf(details: unknown): Record<string, unknown> {
  return isRecord(details) ? details : {};
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/** 读失败的回答 → 哪一种（含 200 而形状不对，归到 other）。 */
export function modelsFailure(answer: Answer): ModelsFailure {
  if (answer.kind === "business" && answer.error.code === STATE_CONFLICT) {
    const details = detailsOf(answer.error.details);
    switch (details.reason) {
      case "connection_not_active":
        return { kind: "connection", status: typeof details.status === "string" ? details.status : null };
      case "platform_auth_failed":
        return { kind: "platformAuth" };
      case "token_unreadable":
        return { kind: "tokenUnreadable" };
      case "capability_unavailable":
        return { kind: "capability" };
    }
  }
  if (answer.kind === "notApplied" && answer.code === UNAVAILABLE && answer.error !== null) {
    const details = detailsOf(answer.error.details);
    switch (details.reason) {
      case "adapter_missing":
        return { kind: "adapterMissing" };
      case "token_key_missing":
        return { kind: "tokenKeyMissing", requestId: answer.requestId };
      case "platform_rate_limited":
        return { kind: "rateLimited", retryAfterSeconds: positiveInteger(details.retry_after_seconds) };
      case "platform_unknown":
        return { kind: "platformUnknown" };
      case "platform_rejected":
        return { kind: "platformRejected", platformCode: isText(details.platform_code) ? details.platform_code : null };
    }
  }
  return { kind: "other", text: modelsNotLoaded(baseFailure(answer)), requestId: answer.requestId };
}

/** 点了“读取”才调：经适配器当场问平台，每次都占平台的限速。不轮询、不自动重试，读到的只在内存里。 */
export async function fetchPlatformModels(channelId: string, options: CallOptions = {}): Promise<ModelsResult> {
  const answer = await request(modelsPath(channelId), options);
  const rows = answer.kind === "success" ? readModels(answer.data) : null;
  if (rows !== null) return { kind: "ok", rows };
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", failure: modelsFailure(answer) };
}

/** 读失败那一条右边给什么：去连接页、去手填（挂上表单）或重试。 */
export type FailureNext =
  | { readonly kind: "connections" }
  | { readonly kind: "manual" }
  /** `waitSeconds` 有值时重试按钮到时间才能点（一次定时器，不自动重发）。 */
  | { readonly kind: "retry"; readonly waitSeconds: number | null };

export interface FailureView {
  readonly tone: "error" | "warning";
  readonly title: Text;
  readonly detail: Text | null;
  /** 平台给的错误码原文（平台拒绝了这次读取），等宽显示。 */
  readonly platformCode: string | null;
  readonly requestId: string | null;
  readonly next: FailureNext;
}

export const GO_TO_CONNECTIONS: Text = { zh: "去连接页", en: "Go to connections" };
export const ENTER_BY_HAND: Text = { zh: "去手填", en: "Enter by hand" };
export const RETRY: Text = { zh: "重试", en: "Retry" };
export const PLATFORM_CODE_LABEL: Text = { zh: "平台给的错误码：", en: "Platform error code: " };

const AUTHORIZE_AGAIN: Text = { zh: "去连接页重新授权。", en: "Authorize again on the connections page." };
const BY_HAND: Text = { zh: "先照卖家后台手填。", en: "For now, enter the IDs from the seller center." };
const CONNECTIONS: FailureNext = { kind: "connections" };
const MANUAL: FailureNext = { kind: "manual" };

function view(
  title: Text,
  next: FailureNext,
  extra: Partial<Pick<FailureView, "tone" | "detail" | "platformCode" | "requestId">> = {},
): FailureView {
  return { tone: "error", title, detail: null, platformCode: null, requestId: null, next, ...extra };
}

function connectionView(status: string | null): FailureView {
  switch (status) {
    case NOT_CONNECTED:
      return view({ zh: "读不了：还没有授权", en: "Cannot read: not authorized yet" }, CONNECTIONS);
    case AUTH_FAILED:
      return view({ zh: "读不了：授权失效了", en: "Cannot read: the authorization has expired" }, CONNECTIONS, {
        detail: AUTHORIZE_AGAIN,
      });
    case REVOKED:
      return view({ zh: "读不了：授权被撤销了", en: "Cannot read: the authorization was revoked" }, CONNECTIONS, {
        detail: AUTHORIZE_AGAIN,
      });
  }
  const title: Text = { zh: "读不了：连接现在不能用", en: "Cannot read: the connection cannot be used now" };
  if (status === null) return view(title, CONNECTIONS);
  return view(title, CONNECTIONS, {
    detail: { zh: `连接状态：${status}。去连接页看看。`, en: `Connection status: ${status}. Check the connections page.` },
  });
}

/** 读失败的文字与下一步（文字照视觉稿 PlatformModelsStates）。 */
export function failureView(failure: ModelsFailure): FailureView {
  switch (failure.kind) {
    case "connection":
      return connectionView(failure.status);
    case "platformAuth":
      return view({ zh: "读不了：平台不认这次授权", en: "Cannot read: the platform rejected the authorization" }, CONNECTIONS, {
        detail: AUTHORIZE_AGAIN,
      });
    case "tokenUnreadable":
      return view(
        { zh: "读不了：存着的授权打不开", en: "Cannot read: the stored authorization cannot be opened" },
        CONNECTIONS,
        { detail: AUTHORIZE_AGAIN },
      );
    case "capability":
      return view(
        { zh: "读不了：平台没给“读平台商品”的权限", en: "Cannot read: the platform has not granted “Read listings”" },
        MANUAL,
        { detail: BY_HAND },
      );
    case "adapterMissing":
      return view(
        { zh: "读不了：和平台对接的程序还没上线", en: "Cannot read: the platform integration is not live yet" },
        MANUAL,
        { detail: BY_HAND },
      );
    case "tokenKeyMissing":
      return view(
        { zh: "读不了：服务器缺少保存授权用的密钥", en: "Cannot read: the server has no key for stored authorizations" },
        MANUAL,
        {
          detail: { zh: `把请求编号发给开发。${BY_HAND.zh}`, en: `Send the request ID to the developer. ${BY_HAND.en}` },
          requestId: failure.requestId,
        },
      );
    case "rateLimited": {
      const seconds = failure.retryAfterSeconds;
      const title: Text =
        seconds === null
          ? { zh: "平台说读得太快，稍后再试", en: "The platform is limiting requests. Try again later" }
          : {
              zh: `平台说读得太快，约 ${String(seconds)} 秒后再试`,
              en: `The platform is limiting requests. Try again in about ${String(seconds)} seconds`,
            };
      return view(title, { kind: "retry", waitSeconds: seconds }, { tone: "warning" });
    }
    case "platformUnknown":
      return view({ zh: "平台没有回答，稍后再试", en: "The platform did not answer. Try again later" }, {
        kind: "retry",
        waitSeconds: null,
      });
    case "platformRejected":
      return view({ zh: "平台拒绝了这次读取", en: "The platform rejected this read" }, { kind: "retry", waitSeconds: null }, {
        platformCode: failure.platformCode,
      });
    case "other":
      return view(failure.text, { kind: "retry", waitSeconds: null }, { requestId: failure.requestId });
  }
}

/** 去连接页。 */
export function connectionsHref(): string {
  return pathFor("connections");
}

/** 去手填：平台商品页的挂上表单，带这个入口（表单先选它）。 */
export function manualLinkHref(channelId: string): string {
  return listingsHref({ channelId, skuId: null, status: null }, { kind: "link", listingId: null });
}
