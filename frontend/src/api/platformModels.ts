// 从平台读规格（docs/ADMIN_FRONTEND.md 0.11 第 2.6 节，契约 §8.6 第 2 条）：选一个启用中的平台入口，点“读取”才调
// CORE-TASK-162 的 GET connections/{channel_id}/models（不分页），看哪些规格还没挂上。查询串只有 channel_id；入口取
// GET pools，挂着的 SKU 用 GET skus?ids= 换成编码（一次最多 100 个，超过分批）。响应的解析、每一行的挂载情况、
// 看哪些与找、右上角两个数、三种空的状态、读失败到文字与链接的映射、读取按钮的样子都是导出的纯函数
// （platformModels.test.ts），页面只接线。
// 逐行挂上（CORE-TASK-187，第 2.6 节，契约 §2.9）：原因在上面填一次、各行共用；一行一次 POST listings、一行一个提交键，
// 点“挂上”时把正文整个定下来，同键重试用定下来的那一份；结果未知只锁这一行，只能同键重试或看有没有挂上（GET listings
// 按入口与 SKU 过滤、翻完各页），没有放弃。哪些行能挂、正文、回答到一行的状态与文字、看有没有挂上都在下面的纯函数里。
// 平台商品 ID、规格 ID 与名称只当文本显示，不进存储，也不进网址（平台商品页的链接只带入口与 SKU 的 ID）。

import type { PickedSku } from "../components/form";
import type { Text } from "../lib/lang";
import { nextAfter } from "../lib/paging";
import { request, type Answer } from "../lib/request";
import { pathFor } from "../lib/router";
import { defaultIds, open, type IdSource, type SubmissionConfig, type SubmissionState } from "../lib/submission";
import { stockSkuHref } from "./catalog";
import { CONNECTIONS_PATH } from "./connections";
import {
  NO_MODEL,
  alreadyLinkedText,
  buildLinkBody,
  fetchSkusByIds,
  isAdminId,
  isPlatformId,
  linkableChannels,
  listingsHref,
  listingsPath,
  platformChannels,
  readListing,
  readListingPage,
  reasonError,
  skuIssueText,
  skuTakenHref,
  type LinkAnswer,
  type LinkBody,
  type Listing,
  type PlatformChannel,
  type SkuIssue,
  type SkusResult,
} from "./listings";
import { requestRelogin, sessionRejection, type CallOptions } from "./session";
import { POOLS_PATH, REPLAYED_TEXT, baseFailure, readPools, resendsSentBody, type ReadFailure } from "./stock";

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

/** 不管看哪些与找的词都显示的行（`keepRow` 给：刚挂上的、在路上或结果未知的）。 */
export type KeepRow = (row: ModelRow) => boolean;

const KEEP_NONE: KeepRow = () => false;

/**
 * 按看哪些与找的词过滤读到的行：找的词去首尾空白、不分大小写，在两个 ID 与名称里找。`keep` 为真的行总是留着。
 */
export function filterRows(rows: readonly ModelRow[], show: ModelsShow, query: string, keep: KeepRow = KEEP_NONE): ModelRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter(
    (row) => keep(row) || ((show === "all" || isOpen(row)) && (needle === "" || matches(row, needle))),
  );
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
export function emptyKind(
  rows: readonly ModelRow[],
  show: ModelsShow,
  query: string,
  keep: KeepRow = KEEP_NONE,
): EmptyKind | null {
  if (rows.length === 0) return "noModels";
  if (filterRows(rows, show, query, keep).length > 0) return null;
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
 * 能不能点“读取”（或读失败里的“重试”）：选了入口、不在读取中、不在限速的等待里，也没有行在路上或结果未知
 * （`rowsPending`，见 `rowsLockRead`）。只有点击才读：打开、刷新、换平台都不调它。
 */
export function canRead(channelId: string | null, view: ModelsView, waiting: boolean, rowsPending = false): boolean {
  return channelId !== null && shownView(view, channelId).kind !== "loading" && !waiting && !rowsPending;
}

export interface ReadButton {
  /** 还没读时是主按钮，读过之后是白底按钮。 */
  readonly primary: boolean;
  readonly label: Text;
  readonly disabled: boolean;
}

export const READ: Text = { zh: "读取", en: "Read" };
export const READING: Text = { zh: "读取中…", en: "Reading…" };

export function readButton(channelId: string | null, view: ModelsView, waiting: boolean, rowsPending = false): ReadButton {
  const shown = shownView(view, channelId);
  return {
    primary: shown.kind === "idle",
    label: shown.kind === "loading" ? READING : READ,
    disabled: !canRead(channelId, view, waiting, rowsPending),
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

// ======================================================================================
// 逐行挂上（CORE-TASK-187）
// ======================================================================================

/** 一行一个提交键；结果未知只能同键重试或看有没有挂上，没有放弃（第 4.3 节）。挂上没有页面生成的业务引用。 */
export const ROW_LINK_CONFIG: SubmissionConfig = { refKind: null, sameKeyOnly: true };

/** 一行在页面状态里的键：入口与两个 ID（平台给的原文）。只在内存里用，不进网址与存储。 */
export function modelKey(channelId: string, row: Pick<ModelRow, "itemId" | "modelId">): string {
  return JSON.stringify([channelId, row.itemId, row.modelId]);
}

/** 能挂的行：没挂上与已解除，且两个 ID 都收得了。已挂上、认不出的 status 与格式收不了的都不能。 */
export function canLinkRow(row: ModelRow): boolean {
  return isOpen(row) && idsAccepted(row);
}

// --- 每一行填的 SKU：按入口与两个 ID 记着，重新读取后留着 ---

export interface RowDraft {
  /** SkuPicker 输入框里的原文。 */
  readonly skuCode: string;
  /** 查到的 SKU；没查到为 null。 */
  readonly picked: PickedSku | null;
  /** 查到它时输入框里的编码（去首尾空白）。 */
  readonly pickedFor: string | null;
}

export const EMPTY_DRAFT: RowDraft = { skuCode: "", picked: null, pickedFor: null };

export type Drafts = Readonly<Record<string, RowDraft>>;

export function draftOf(drafts: Drafts, key: string): RowDraft {
  return drafts[key] ?? EMPTY_DRAFT;
}

/**
 * 改了 SKU 编码：去首尾空白后还是查到时那个编码就留着查到的 SKU，否则当作没查到（同 SkuPicker 的判断；
 * 重新显示的 SkuPicker 不知道之前查到过，不会再给一次“没查到”）。
 */
export function draftTyped(draft: RowDraft, skuCode: string): RowDraft {
  if (draft.picked !== null && skuCode.trim() === draft.pickedFor) return { ...draft, skuCode };
  return { skuCode, picked: null, pickedFor: null };
}

/** SkuPicker 查到（或改了编码后给 null）。 */
export function draftPicked(draft: RowDraft, sku: PickedSku | null): RowDraft {
  if (sku === null) return { ...draft, picked: null, pickedFor: null };
  return { ...draft, picked: sku, pickedFor: draft.skuCode.trim() };
}

// --- 一行的提交 ---

/** 点“挂上”时定下来的正文与查到的编码：同键重试原样再发，之后改原因、过滤都不影响它。 */
export interface RowSent {
  readonly body: LinkBody;
  readonly skuCode: string;
}

export type RowResult =
  | { readonly kind: "none" }
  /** 挂上了：这一行就地变成已挂上；带重放标记的另写这次提交之前已成功。 */
  | { readonly kind: "linked"; readonly skuCode: string; readonly replayed: boolean }
  /** 没填或没查到 SKU：不发请求，标在 SKU 上。 */
  | { readonly kind: "skuMissing"; readonly text: Text }
  /** SKU 不能用（找不到、已合并、已停用）：标在 SKU 上。`targetCode` 是合并到的编码，读不到为 null。 */
  | { readonly kind: "skuIssue"; readonly issue: SkuIssue; readonly targetCode: string | null }
  | { readonly kind: "skuTaken"; readonly skuId: string; readonly requestId: string | null }
  /** `skuShown` 先是 SKU ID，读到编码再换；回答里没有为 null。 */
  | { readonly kind: "alreadyLinked"; readonly skuShown: string | null; readonly requestId: string | null }
  | { readonly kind: "notice"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

/** 结果未知时“看有没有挂上”。 */
export type CheckState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  /** 翻完各页没看到：仍算结果未知。 */
  | { readonly kind: "notSeen" }
  | { readonly kind: "failed"; readonly text: Text; readonly requestId: string | null };

export interface RowLink {
  readonly submission: SubmissionState;
  readonly sent: RowSent | null;
  readonly result: RowResult;
  readonly check: CheckState;
  /** 第几次点“挂上”：迟到的后续（读编码、重读 SKU）丢掉。 */
  readonly attempt: number;
}

export type Links = Readonly<Record<string, RowLink>>;

const NO_RESULT: RowResult = { kind: "none" };
const CHECK_IDLE: CheckState = { kind: "idle" };

/** 这一行第一次要用时打开：生成这一行自己的提交键。 */
export function openRowLink(ids: IdSource = defaultIds): RowLink {
  return { submission: open(ROW_LINK_CONFIG, ids), sent: null, result: NO_RESULT, check: CHECK_IDLE, attempt: 0 };
}

/** 请求在路上（含 REQUEST_IN_PROGRESS 之后等着同键重发）。 */
export function rowInFlight(link: RowLink | undefined): boolean {
  const phase = link?.submission.phase;
  return phase === "submitting" || phase === "waiting";
}

/** 在路上或结果未知：SKU 不能改，不管看哪些与找的词都显示，页面不能重新读取、不能换平台。 */
export function rowPending(link: RowLink | undefined): boolean {
  return rowInFlight(link) || link?.submission.phase === "unknown";
}

export function rowUnknown(link: RowLink | undefined): boolean {
  return link?.submission.phase === "unknown";
}

/** 有行在路上或结果未知：不能读取（含读失败里的重试与“重新读取”）、不能换平台。 */
export function rowsLockRead(links: Links): boolean {
  return Object.values(links).some(rowPending);
}

/** 不管看哪些与找的词都显示的行：刚挂上的（`pinned`，换了看哪些或找的词就清掉）、在路上或结果未知的。 */
export function keepRowFor(channelId: string, links: Links, pinned: readonly string[]): KeepRow {
  return (row) => {
    const key = modelKey(channelId, row);
    return pinned.includes(key) || rowPending(links[key]);
  };
}

export interface LinkInput {
  readonly channelId: string;
  readonly row: ModelRow;
  readonly draft: RowDraft;
  /** 上面各行共用的原因（原文）。 */
  readonly reason: string;
  /** 启用中的平台入口。 */
  readonly channels: readonly PlatformChannel[];
  /** 入口已停用（提交被拒过）：各行都不能再挂。 */
  readonly stopped: boolean;
}

export type LinkPlan =
  /** 不发：这一行在路上、不能挂或入口已停用。 */
  | { readonly kind: "blocked" }
  /** 没填好：原因标在原因一格（页面把焦点移过去），SKU 标在这一行；不发请求。 */
  | { readonly kind: "invalid"; readonly reason: Text | null; readonly sku: Text | null }
  /** 查到的 SKU 不能用（已合并、已停用）：标在 SKU 上，不发请求。 */
  | { readonly kind: "skuIssue"; readonly issue: SkuIssue }
  | { readonly kind: "send"; readonly sent: RowSent };

const BLOCKED: LinkPlan = { kind: "blocked" };

/**
 * 点了“挂上”（或“用同一提交重试”）：发出过的同一提交原样再发定下来的那一份；否则用 api/listings.ts 的
 * `buildLinkBody` 拼：这个入口、这一行的两个 ID 原样（只收格式检查过得了的，去首尾空白不改它们；规格 ID 的减号照样提交）、
 * 查到的 SKU 与原因。
 */
export function planLink(link: RowLink, input: LinkInput): LinkPlan {
  if (rowInFlight(link)) return BLOCKED;
  if (resendsSentBody(link.submission) && link.sent !== null) return { kind: "send", sent: link.sent };
  if (input.stopped || !canLinkRow(input.row)) return BLOCKED;
  const form = {
    channelId: input.channelId,
    itemId: input.row.itemId,
    modelId: input.row.modelId,
    skuCode: input.draft.skuCode,
    reason: input.reason,
  };
  const built = buildLinkBody(form, input.channels, input.draft.picked);
  switch (built.kind) {
    case "invalid": {
      const { errors } = built;
      // 入口不在启用的入口里、ID 格式不对：这一行本来就挂不了。
      if ((errors.channel ?? errors.itemId ?? errors.modelId) !== null) return BLOCKED;
      return { kind: "invalid", reason: errors.reason, sku: errors.sku };
    }
    case "skuIssue":
      return { kind: "skuIssue", issue: built.issue };
    case "ready":
      return { kind: "send", sent: { body: built.body, skuCode: input.draft.picked?.sku_code ?? built.body.sku_id } };
  }
}

/** 发出（或同键重发）：记下定下来的正文，清掉上次的结果与“看有没有挂上”。提交键由 lib/submission.ts 转。 */
export function sendingLink(link: RowLink, sent: RowSent): RowLink {
  return { ...link, sent, result: NO_RESULT, check: CHECK_IDLE, attempt: link.attempt + 1 };
}

/** 回答里读不出平台商品时，用定下来的正文当作这一行挂上的那一条（只用它的入口、两个 ID、SKU 与状态）。 */
export function placedListing(listing: Listing | null, body: LinkBody): Listing {
  if (listing !== null) return listing;
  return {
    listingId: "",
    channelId: body.channel_id,
    platformItemId: body.platform_item_id,
    platformModelId: body.platform_model_id,
    skuId: body.sku_id,
    status: ACTIVE,
    version: 0,
    createdAt: "",
    updatedAt: "",
  };
}

export type RowEffect =
  | { readonly kind: "linked"; readonly listing: Listing; readonly skuCode: string; readonly replayed: boolean }
  | { readonly kind: "result"; readonly result: RowResult }
  /** 入口已停用：写在页面上面，各行都不能再挂。 */
  | { readonly kind: "channelInactive"; readonly channelId: string; readonly requestId: string | null }
  /** SKU_INACTIVE：页面重读这个 SKU，分清是 SKU 还是所属商品停用。 */
  | { readonly kind: "rereadSku"; readonly skuId: string }
  /** 进行中与结果未知看提交键的阶段。 */
  | { readonly kind: "none" };

/** 一次提交的回答（api/listings.ts 的 `linkAnswer`）→ 这一行怎么变。 */
export function rowEffect(outcome: LinkAnswer, sent: RowSent): RowEffect {
  const { body, skuCode } = sent;
  switch (outcome.kind) {
    case "linked":
      return { kind: "linked", listing: placedListing(outcome.listing, body), skuCode, replayed: outcome.replayed };
    case "alreadyLinked":
      return { kind: "result", result: { kind: "alreadyLinked", skuShown: outcome.skuId, requestId: outcome.requestId } };
    case "skuTaken":
      return { kind: "result", result: { kind: "skuTaken", skuId: body.sku_id, requestId: outcome.requestId } };
    case "skuIssue":
      if (outcome.issue === "reread") return { kind: "rereadSku", skuId: body.sku_id };
      return { kind: "result", result: { kind: "skuIssue", issue: outcome.issue, targetCode: null } };
    case "channelInactive":
      return { kind: "channelInactive", channelId: outcome.channelId ?? body.channel_id, requestId: outcome.requestId };
    case "notice":
      return {
        kind: "result",
        result: { kind: "notice", title: outcome.title, detail: outcome.detail, requestId: outcome.requestId },
      };
    case "none":
      return { kind: "none" };
  }
}

/** 成功后这一行就地变成已挂上：只换这个入口上同一对 ID 的那一行，不重读平台；右上角的数跟着变。 */
export function placeLinked(
  view: ModelsView,
  channelId: string,
  ids: Pick<ModelRow, "itemId" | "modelId">,
  listing: Listing,
): ModelsView {
  if (view.kind !== "ok" || view.channelId !== channelId) return view;
  const rows = view.rows.map((row) =>
    row.itemId === ids.itemId && row.modelId === ids.modelId ? { ...row, listing } : row,
  );
  return { ...view, rows };
}

/** 编码一栏：刚挂上的用查到的编码（`extra`，sku_id → 编码），其余同 `skuText`。 */
export function rowSkuText(codes: CodesView, extra: Readonly<Record<string, string>>, skuId: string): string {
  return extra[skuId] ?? skuText(codes, skuId);
}

// --- 一行的文字 ---

export const REASON_LABEL: Text = { zh: "原因（各行共用）", en: "Reason (used for every row)" };
export const REASON_HINT: Text = {
  zh: "必填，会写进变更记录。不写顾客姓名、电话、地址。",
  en: "Required. Saved in the change history. Do not enter customer names, phone numbers or addresses.",
};
export const SKU_COLUMN: Text = { zh: "挂到哪个 SKU（填编码）", en: "Link to SKU (enter code)" };
export const LINK: Text = { zh: "挂上", en: "Link" };
export const LINKING: Text = { zh: "正在挂…", en: "Linking…" };
export const READ_AGAIN: Text = { zh: "重新读取", en: "Read again" };
export const VIEW_TAKEN: Text = { zh: "看那一条", en: "View listing" };
export const CHECK_LINKED: Text = { zh: "看有没有挂上", en: "Check if linked" };
export const CHECKING: Text = { zh: "正在看…", en: "Checking…" };
export const UNKNOWN_ROW: Text = {
  zh: "不知道有没有挂上。原因和 SKU 照点“挂上”时的，改了上面的原因也不影响这一行。",
  en: "We do not know whether it was linked. The reason and SKU stay as they were when you chose “Link”; changing the reason above does not affect this row.",
};
export const NOT_SEEN: Text = {
  zh: "还没看到挂上。可以用同一提交重试，或过一会儿再看。",
  en: "It is not linked yet as far as we can see. You can retry the same submission, or check again later.",
};
/** 提交时服务端说这个 SKU 找不到（查的时候还在）。 */
export const SKU_GONE: Text = { zh: "没有 SKU 现在用这个编码", en: "No SKU uses this code now" };

export function reasonFieldError(reason: string): Text | null {
  return reasonError(reason);
}

/** LISTING_SKU_TAKEN：这个 SKU 在这个平台上已挂着别的规格；链接“看那一条”用 `skuTakenHref`。 */
export function skuTakenRowText(platform: Text): Text {
  return {
    zh: `这个 SKU 在 ${platform.zh} 上已挂着别的规格。先解除那一条，或换一个 SKU。`,
    en: `This SKU already has another variation on ${platform.en}. Unlink that one first, or choose another SKU.`,
  };
}

/** SKU 不能用：提交后才知道找不到的另写一句，已合并、已停用同平台商品页（`skuIssueText`）。 */
export function rowSkuIssueText(issue: SkuIssue, targetCode: string | null): Text {
  return issue.kind === "notFound" ? SKU_GONE : skuIssueText(issue, targetCode);
}

/** 入口已停用：写在页面上面。 */
export function stoppedText(platform: Text): { readonly title: Text; readonly detail: Text } {
  return {
    title: { zh: `没有挂上：${platform.zh} 入口已停用`, en: `Not linked: the ${platform.en} channel is inactive` },
    detail: {
      zh: "停用的入口不能挂上，这一页的各行都不能再挂。",
      en: "You cannot link on an inactive channel, so no row on this page can be linked.",
    },
  };
}

export interface RowResultView {
  /** 标在 SKU 上（SKU 输入框标红、写在它下面），或写在这一行里（不显示 SKU 输入）。 */
  readonly place: "sku" | "row";
  readonly text: Text;
  readonly detail: Text | null;
  /** 写在下面的按钮或链接：重新读取、看那一条。 */
  readonly action: "readAgain" | "viewTaken" | null;
  readonly requestId: string | null;
}

/** 一行的结果写什么、写在哪；没有要写的（含挂上了）为 null。 */
export function rowResultView(result: RowResult, platform: Text): RowResultView | null {
  const shown = (
    place: RowResultView["place"],
    text: Text,
    extra: Partial<Pick<RowResultView, "detail" | "action" | "requestId">> = {},
  ): RowResultView => ({ place, text, detail: null, action: null, requestId: null, ...extra });
  switch (result.kind) {
    case "none":
    case "linked":
      return null;
    case "skuMissing":
      return shown("sku", result.text);
    case "skuIssue":
      return shown("sku", rowSkuIssueText(result.issue, result.targetCode));
    case "skuTaken":
      return shown("sku", skuTakenRowText(platform), { action: "viewTaken", requestId: result.requestId });
    case "alreadyLinked":
      // 在这页多半是别人刚挂上了：给重新读取。
      return shown("row", alreadyLinkedText(result.skuShown).title, { action: "readAgain", requestId: result.requestId });
    case "notice":
      return shown("row", result.title, { detail: result.detail, requestId: result.requestId });
  }
}

/** “看那一条”：按这个入口与 SKU 过滤、只看生效的平台商品。 */
export function skuTakenRowHref(channelId: string, skuId: string): string {
  return skuTakenHref(channelId, skuId);
}

export interface RowButton {
  readonly label: Text;
  readonly disabled: boolean;
}

/** “挂上”按钮：在路上写正在挂；入口已停用不能点。结果未知时页面换成同键重试与看有没有挂上。 */
export function rowButton(link: RowLink | undefined, stopped: boolean): RowButton {
  if (rowInFlight(link)) return { label: LINKING, disabled: true };
  return { label: LINK, disabled: stopped };
}

/** 被拒或成功之后这一行的 SKU 编码又改了：清掉上次的结果（挂上了的行不再有输入框）。 */
export function resultAfterTyping(result: RowResult): RowResult {
  return result.kind === "linked" ? result : NO_RESULT;
}

/** 查到 SKU 时就看得出的不能用（`pickedSkuIssue`）写在 SKU 上；能用时清掉 SKU 上的旧错误。 */
export function resultAfterPick(result: RowResult, issue: SkuIssue | null): RowResult {
  if (issue !== null) return { kind: "skuIssue", issue, targetCode: null };
  return result.kind === "skuIssue" || result.kind === "skuMissing" ? NO_RESULT : result;
}

// --- 结果未知时看有没有挂上：读 GET listings，不再问平台 ---

/** 这个入口与 SKU 的平台商品里有同一对 ID 且生效的那一条；没有为 null。 */
export function findLinked(listings: readonly Listing[], itemId: string, modelId: string): Listing | null {
  return (
    listings.find(
      (listing) => listing.platformItemId === itemId && listing.platformModelId === modelId && listing.status === ACTIVE,
    ) ?? null
  );
}

export type CheckResult =
  | { readonly kind: "linked"; readonly listing: Listing }
  /** 翻完各页都没有：仍算结果未知。 */
  | { readonly kind: "notSeen" }
  | { readonly kind: "failed"; readonly text: Text; readonly requestId: string | null };

export function checkFailedText(base: Text): Text {
  return {
    zh: `${base.zh}，没读到有没有挂上，可以再看`,
    en: `${stripEnd(base.en)}. We could not check whether it was linked. You can check again.`,
  };
}

/**
 * 按定下来的正文的入口与 SKU 过滤（不带状态）、翻完各页（lib/paging.ts 的停止条件），找同一对 ID 且生效的；
 * 看到就停。哪一页读失败都算没读到。
 */
export async function checkLinked(body: LinkBody, options: CallOptions = {}): Promise<CheckResult> {
  const filter = { channelId: body.channel_id, skuId: body.sku_id, status: null };
  let after: string | null = null;
  for (;;) {
    const answer = await request(listingsPath(filter, after), options);
    const page = answer.kind === "success" ? readListingPage(answer.data) : null;
    if (page === null) {
      if (sessionRejection(answer) === "relogin") requestRelogin();
      return { kind: "failed", text: checkFailedText(baseFailure(answer)), requestId: answer.requestId };
    }
    const found = findLinked(page.listings, body.platform_item_id, body.platform_model_id);
    if (found !== null) return { kind: "linked", listing: found };
    const next = nextAfter(after, { items: page.listings, next_cursor: page.nextCursor });
    if (next === null) return { kind: "notSeen" };
    after = next;
  }
}

export function checkStarted(link: RowLink): RowLink {
  return { ...link, check: { kind: "checking" } };
}

/**
 * 看的结果：挂上了就当作这次提交成功（换新提交键，这一行变成已挂上，页面另把那一条放进这一行）；
 * 没看到与读失败仍是结果未知，只写一句。这一行已经不在结果未知（又同键重试过）时不理它。
 */
export function checkArrived(link: RowLink, result: CheckResult, ids: IdSource = defaultIds): RowLink {
  if (!rowUnknown(link) || link.check.kind !== "checking") return link;
  switch (result.kind) {
    case "linked":
      return {
        submission: open(ROW_LINK_CONFIG, ids),
        sent: null,
        result: { kind: "linked", skuCode: link.sent?.skuCode ?? result.listing.skuId, replayed: false },
        check: CHECK_IDLE,
        attempt: link.attempt,
      };
    case "notSeen":
      return { ...link, check: { kind: "notSeen" } };
    case "failed":
      return { ...link, check: { kind: "failed", text: result.text, requestId: result.requestId } };
  }
}

/** 已挂上的行下面那句：带重放标记的写这次提交之前已成功。 */
export function linkedNote(result: RowResult): Text | null {
  return result.kind === "linked" && result.replayed ? REPLAYED_TEXT : null;
}
