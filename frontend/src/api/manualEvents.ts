// 人工登记（docs/ADMIN_FRONTEND.md 第 2.4 节；PLATFORM_CHANNELS 第 6.2 节第 2、4 条；契约 §5.10 后台的人工操作）：
// 一次登记一个动作，先复核再提交（CORE-TASK-106 的 POST platform-orders/events）。平台取 GET pools 里启用中的 platform 入口，
// 平台商品取 GET listings?channel_id=&status=active（全部读完），SKU 编码按 ids 读。五个动作：新订单、待发货（CORE-TASK-142），
// 取消、交运与退货验收（CORE-TASK-179；单据 ID 与“平台没有给 ID”照契约 §5.10 的引用格式，只在 connection_mode 为 manual
// 的平台能勾）；从订单详情进来的登记下一步（CORE-TASK-180）：能登记哪几个动作、网址、各行带出、只填这一步的件数的检查与
// 正文，提交用同一套复核与提交键。
// 草稿、浏览器里的检查、正文（payload 照 app/domain/platform_events.py 的 parse_payload）、复核与提交键、回答的归类
// （422 的 details.field 回到表单、POSSIBLE_DUPLICATE 核对后再交）、登记成功后带到订单详情的提示、离开前要不要问
// 都是导出的纯函数或模块变量（manualEvents.test.ts），页面只接线。取消、交运与退货验收的字段与拼法（DocumentDraft）
// 不依赖页面，CORE-TASK-180 与 CORE-TASK-164 用同一套。
// 平台订单号与各种 ID 只在正文里，不进路径与查询串；草稿只在页面内存里。

import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { nextAfter } from "../lib/paging";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import {
  defaultIds,
  edit,
  isLocked,
  open,
  receive,
  submit,
  type IdSource,
  type SubmissionConfig,
  type SubmissionState,
} from "../lib/submission";
import { formatMyt, localInputToUtc } from "../lib/time";
import {
  NO_MODEL,
  fetchSkusByIds,
  findChannel,
  isAdminId,
  linkableChannels,
  listingsPath,
  platformChannels,
  readListingPage,
  type Listing,
  type PlatformChannel,
  type SkusResult,
} from "./listings";
import {
  HELD_TITLE,
  NOT_ENOUGH_STOCK,
  NO_FILTER,
  PLATFORM_ORDERS_PATH,
  actionLabel,
  lineSkuIds,
  orderNotLoadedText,
  platformOrderHref,
  platformOrderPath,
  platformOrdersHref,
  readOrderDetail,
  resultCodeView,
  type OrderDetail,
} from "./platformOrders";
import { currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import { POOLS_PATH, baseFailure, readPools, type PoolInfo, type ReadFailure } from "./stock";

export const EVENTS_PATH = `${PLATFORM_ORDERS_PATH}/events`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function raw(value: string): Text {
  return { zh: value, en: value };
}

function trimEnd(text: string): string {
  return text.replace(/[.。]+$/, "");
}

function lowerFirst(en: string): string {
  // 开头是缩写（SKU 之类）的不改。
  return /^[A-Z][a-z ]/.test(en) ? en.charAt(0).toLowerCase() + en.slice(1) : en;
}

function units(n: number): Text {
  return { zh: `${String(n)} 件`, en: n === 1 ? "1 unit" : `${String(n)} units` };
}

function lineCount(n: number): Text {
  return { zh: `${String(n)} 行`, en: n === 1 ? "1 line" : `${String(n)} lines` };
}

// ======================================================================================
// 动作与草稿
// ======================================================================================

/** 五个动作，照视觉稿 Register 的顺序。 */
export const REGISTER_ACTIONS = ["created", "ready_to_ship", "cancelled", "shipped", "return_received"] as const;
export type RegisterAction = (typeof REGISTER_ACTIONS)[number];

/** 带单据的三个动作：取消、交运与退货验收。 */
export type DocumentAction = "cancelled" | "shipped" | "return_received";

export const ACTION_HINTS: Readonly<Record<RegisterAction, Text>> = {
  created: { zh: "平台上刚出现的单", en: "Just placed on the platform" },
  ready_to_ship: { zh: "已付款，要扣库存", en: "Paid. Deducts stock" },
  cancelled: { zh: "整单或部分取消", en: "All or part of the order" },
  shipped: { zh: "交给快递了", en: "Handed to the courier" },
  return_received: { zh: "退回来的货点过了", en: "Returned units counted" },
};

export function isRegisterAction(value: string): value is RegisterAction {
  return (REGISTER_ACTIONS as readonly string[]).includes(value);
}

export function isDocumentAction(action: string): action is DocumentAction {
  return action === "cancelled" || action === "shipped" || action === "return_received";
}

// ======================================================================================
// 取消、交运与退货验收的字段（DocumentFields.tsx；CORE-TASK-180、164 用同一套）
// ======================================================================================

/** 取消时订单现在：还没扣库存（没付款或在待处理）与已扣库存、还没寄。 */
export type CancelStage = "notDeducted" | "deducted";
/** 还没扣库存的取消：整张单或只取消几件。 */
export type CancelScope = "whole" | "some";

export interface DocLine {
  /** 页面上区分各行用，不提交。 */
  readonly key: number;
  readonly lineId: string;
  /** 已扣库存的取消是这次取消，交运是这个包裹里的件数。 */
  readonly quantity: string;
  /** 取消：这一行累计已取消（已扣库存的含这次）。 */
  readonly cancelledTotal: string;
  /** 退货验收：还能卖的件数与不能卖的件数。 */
  readonly sellable: string;
  readonly unsellable: string;
}

export interface DocumentDraft {
  readonly cancelStage: CancelStage;
  readonly cancelScope: CancelScope;
  /** 退款、包裹或退货 ID；勾了平台没有给 ID 时清空、锁住。 */
  readonly documentId: string;
  readonly noPlatformId: boolean;
  readonly lines: readonly DocLine[];
}

export function emptyDocLine(key: number): DocLine {
  return { key, lineId: "", quantity: "", cancelledTotal: "", sellable: "", unsellable: "" };
}

/** 订单现在预选还没扣库存、取消多少预选整张单。 */
export function emptyDocument(): DocumentDraft {
  return { cancelStage: "notDeducted", cancelScope: "whole", documentId: "", noPlatformId: false, lines: [emptyDocLine(1)] };
}

/** 换订单现在：勾过的平台没有给 ID 清掉（还没扣库存的取消不能勾）。 */
export function withCancelStage(doc: DocumentDraft, cancelStage: CancelStage): DocumentDraft {
  if (cancelStage === doc.cancelStage) return doc;
  return { ...doc, cancelStage, noPlatformId: false };
}

export function withCancelScope(doc: DocumentDraft, cancelScope: CancelScope): DocumentDraft {
  return cancelScope === doc.cancelScope ? doc : { ...doc, cancelScope };
}

/** 勾了平台没有给 ID：单据 ID 清空（那一格锁住）。 */
export function withNoPlatformId(doc: DocumentDraft, noPlatformId: boolean): DocumentDraft {
  return noPlatformId ? { ...doc, noPlatformId, documentId: "" } : { ...doc, noPlatformId };
}

export function addDocLine(doc: DocumentDraft): DocumentDraft {
  if (doc.lines.length >= LINES_MAX) return doc;
  const key = doc.lines.reduce((max, line) => Math.max(max, line.key), 0) + 1;
  return { ...doc, lines: [...doc.lines, emptyDocLine(key)] };
}

/** 至少留一行。 */
export function removeDocLine(doc: DocumentDraft, key: number): DocumentDraft {
  if (doc.lines.length <= 1) return doc;
  return { ...doc, lines: doc.lines.filter((line) => line.key !== key) };
}

export function updateDocLine(doc: DocumentDraft, key: number, change: Partial<Omit<DocLine, "key">>): DocumentDraft {
  return { ...doc, lines: doc.lines.map((line) => (line.key === key ? { ...line, ...change } : line)) };
}

/** 这个动作（与订单现在）有没有单据 ID 那一格：交运、退货验收与已扣库存的取消。 */
export function hasDocumentId(action: DocumentAction, doc: DocumentDraft): boolean {
  return action !== "cancelled" || doc.cancelStage === "deducted";
}

/** 这个动作要不要填行：还没扣库存的整张单取消不用。 */
export function hasDocLines(action: DocumentAction, doc: DocumentDraft): boolean {
  return action !== "cancelled" || doc.cancelStage === "deducted" || doc.cancelScope === "some";
}

export const MANUAL_MODE = "manual";

/** GET pools 里 connection_mode 为 manual 的 platform 入口。 */
export function manualChannelIds(pools: readonly PoolInfo[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const pool of pools) {
    for (const channel of pool.channels) {
      if (channel.kind === "platform" && channel.connectionMode === MANUAL_MODE) ids.add(channel.channelId);
    }
  }
  return ids;
}

/** 平台没有给 ID 能不能勾：只在人工模式、且这一格有单据 ID 时（别的模式不显示这一项）。 */
export function noPlatformIdAllowed(action: DocumentAction, doc: DocumentDraft, manualMode: boolean): boolean {
  return manualMode && hasDocumentId(action, doc);
}

function docLineFilled(line: DocLine): boolean {
  return [line.lineId, line.quantity, line.cancelledTotal, line.sellable, line.unsellable].some((value) => value.trim() !== "");
}

/** 填了内容：单据 ID、勾了平台没有给 ID 或任何一行有东西。订单现在与取消多少是预选的，不算。 */
export function documentFilled(doc: DocumentDraft): boolean {
  return doc.documentId.trim() !== "" || doc.noPlatformId || doc.lines.some(docLineFilled);
}

/** 下拉里“没挂上 SKU，自己填 ID”那一项的值（平台商品的 listing_id 不会是它）。 */
export const OWN_IDS = "own";

export interface DraftLine {
  /** 页面上区分各行用，不提交。 */
  readonly key: number;
  readonly lineId: string;
  /** 选的平台商品的 listing_id；没选为空串；自己填 ID 为 `OWN_IDS`。 */
  readonly listing: string;
  /** 自己填的平台商品 ID 与规格 ID。 */
  readonly itemId: string;
  readonly modelId: string;
  readonly quantity: string;
}

export interface Draft {
  readonly channelId: string;
  readonly orderId: string;
  readonly action: RegisterAction;
  /** 新订单的行；别的动作不用。 */
  readonly lines: readonly DraftLine[];
  /** 取消、交运与退货验收的字段；别的动作不用。 */
  readonly doc: DocumentDraft;
  /** `datetime-local` 的值（按 UTC+8 理解）；没填为空串。 */
  readonly platformTime: string;
}

/** 新订单与取消、交运、退货验收一次最多 100 行。 */
export const LINES_MAX = 100;

export function emptyLine(key: number): DraftLine {
  return { key, lineId: "", listing: "", itemId: "", modelId: "", quantity: "" };
}

/** 平台预选第一个启用的入口。 */
export function emptyDraft(channels: readonly PlatformChannel[]): Draft {
  return {
    channelId: linkableChannels(channels)[0]?.channelId ?? "",
    orderId: "",
    action: "created",
    lines: [emptyLine(1)],
    doc: emptyDocument(),
    platformTime: "",
  };
}

/** 换动作：保留平台与订单号，别的清空。 */
export function withAction(draft: Draft, action: RegisterAction): Draft {
  if (action === draft.action) return draft;
  return {
    channelId: draft.channelId,
    orderId: draft.orderId,
    action,
    lines: [emptyLine(1)],
    doc: emptyDocument(),
    platformTime: "",
  };
}

/** 换平台：清空选好的平台商品（自己填的 ID 留着）；勾过的平台没有给 ID 清掉（换过去的平台不一定是人工模式）。 */
export function withChannel(draft: Draft, channelId: string): Draft {
  if (channelId === draft.channelId) return draft;
  const lines = draft.lines.map((line) =>
    line.listing === "" || line.listing === OWN_IDS ? line : { ...line, listing: "" },
  );
  return { ...draft, channelId, lines, doc: { ...draft.doc, noPlatformId: false } };
}

export function addLine(draft: Draft): Draft {
  if (draft.lines.length >= LINES_MAX) return draft;
  const key = draft.lines.reduce((max, line) => Math.max(max, line.key), 0) + 1;
  return { ...draft, lines: [...draft.lines, emptyLine(key)] };
}

/** 至少留一行。 */
export function removeLine(draft: Draft, key: number): Draft {
  if (draft.lines.length <= 1) return draft;
  return { ...draft, lines: draft.lines.filter((line) => line.key !== key) };
}

export function updateLine(draft: Draft, key: number, change: Partial<Omit<DraftLine, "key">>): Draft {
  return { ...draft, lines: draft.lines.map((line) => (line.key === key ? { ...line, ...change } : line)) };
}

function lineFilled(line: DraftLine): boolean {
  return [line.lineId, line.listing, line.itemId, line.modelId, line.quantity].some((value) => value.trim() !== "");
}

/** 填了内容：订单号、发生时间或任何一行有东西（取消、交运与退货验收另算单据 ID 与勾选）。平台与动作是预选的，不算。 */
export function draftFilled(draft: Draft): boolean {
  if (draft.orderId.trim() !== "" || draft.platformTime.trim() !== "") return true;
  if (isDocumentAction(draft.action)) return documentFilled(draft.doc);
  return draft.action === "created" && draft.lines.some(lineFilled);
}

// ======================================================================================
// 平台商品的下拉
// ======================================================================================

export interface ListingChoice {
  readonly listingId: string;
  /** SKU 编码；没读到先写 SKU ID。 */
  readonly label: string;
  /** SKU 的名称；没读到为 null。 */
  readonly name: string | null;
  readonly itemId: string;
  readonly modelId: string;
}

/** 这个平台生效的平台商品，按下拉里写的（编码或 ID）排序。 */
export function listingChoices(listings: readonly Listing[], channelId: string, codes: SkusResult | null): ListingChoice[] {
  const choices: ListingChoice[] = [];
  for (const listing of listings) {
    if (listing.channelId !== channelId) continue;
    const sku = codes?.kind === "ok" ? codes.skus.get(listing.skuId) : undefined;
    choices.push({
      listingId: listing.listingId,
      label: sku?.skuCode ?? listing.skuId,
      name: sku?.name ?? null,
      itemId: listing.platformItemId,
      modelId: listing.platformModelId,
    });
  }
  return choices.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}

/** 下拉下面的一句：商品 ID 与规格 ID；减号写无规格。 */
export function listingIdsHint(itemId: string, modelId: string): Text {
  if (modelId === NO_MODEL) return { zh: `商品 ID ${itemId}，无规格`, en: `Item ID ${itemId}, no variation` };
  return { zh: `商品 ID ${itemId}，规格 ID ${modelId}`, en: `Item ID ${itemId}, variation ID ${modelId}` };
}

// ======================================================================================
// 浏览器里的检查
// ======================================================================================

export const ID_MAX_LENGTH = 128;
export const QUANTITY_MAX = 1_000_000;
export const PLATFORM_TIME_MIN_YEAR = 2000;
export const PLATFORM_TIME_MAX_YEAR = 9998;

// Cc 类：C0、DEL 与 C1（同 app/domain/platform_events.py）。
function hasControlChar(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export type IdProblem = "required" | "tooLong" | "control";

/** 平台给的 ID：去首尾空白后 1 到 128 个字符（按码点数）、不含控制字符。 */
export function idProblem(rawValue: string): IdProblem | null {
  const text = rawValue.trim();
  if (text === "") return "required";
  if ([...text].length > ID_MAX_LENGTH) return "tooLong";
  if (hasControlChar(text)) return "control";
  return null;
}

/** 件数：1 到 1000000 的整数；不合格为 null。 */
export function parseRegisterQuantity(rawValue: string): number | null {
  const text = rawValue.trim();
  if (!/^\d{1,7}$/.test(text)) return null;
  const value = Number(text);
  return value >= 1 && value <= QUANTITY_MAX ? value : null;
}

/** 退货验收的件数：0 到 1000000 的整数；不合格为 null。 */
export function parseReturnQuantity(rawValue: string): number | null {
  const text = rawValue.trim();
  if (!/^\d{1,7}$/.test(text)) return null;
  const value = Number(text);
  return value <= QUANTITY_MAX ? value : null;
}

export type PlatformTime =
  | { readonly kind: "empty" }
  | { readonly kind: "ok"; readonly utc: string }
  | { readonly kind: "invalid" };

/** 发生时间换成带 Z 的 UTC 文本；没填为 empty，换算后不在 2000 到 9998 年之间或格式不对为 invalid。 */
export function platformTimeUtc(rawValue: string): PlatformTime {
  if (rawValue.trim() === "") return { kind: "empty" };
  const utc = localInputToUtc(rawValue.trim());
  if (utc === null) return { kind: "invalid" };
  const year = Number(utc.slice(0, 4));
  return year >= PLATFORM_TIME_MIN_YEAR && year <= PLATFORM_TIME_MAX_YEAR ? { kind: "ok", utc } : { kind: "invalid" };
}

const CONTROL_TEXT: Text = {
  zh: "不能有换行、制表符这类控制字符",
  en: "It cannot contain control characters such as line breaks or tabs",
};

function idError(problem: IdProblem | null, required: Text): Text | null {
  if (problem === null) return null;
  return problem === "control" ? CONTROL_TEXT : required;
}

export const CHANNEL_REQUIRED: Text = { zh: "请选平台", en: "Choose a platform" };
export const ORDER_ID_REQUIRED: Text = {
  zh: "请填平台订单号，最多 128 个字符",
  en: "Enter the platform order ID, up to 128 characters",
};
export const LINE_ID_REQUIRED: Text = {
  zh: "请填平台行 ID，最多 128 个字符",
  en: "Enter the platform line ID, up to 128 characters",
};
export const LISTING_REQUIRED: Text = { zh: "请选平台商品", en: "Choose a platform listing" };
export const ITEM_ID_REQUIRED: Text = {
  zh: "请填平台商品 ID，最多 128 个字符",
  en: "Enter the platform item ID, up to 128 characters",
};
export const MODEL_ID_REQUIRED: Text = {
  zh: "请填规格 ID，最多 128 个字符；没有规格填减号 -",
  en: "Enter the variation ID, up to 128 characters, or a hyphen - if there is none",
};
export const QUANTITY_FORMAT: Text = { zh: "填 1 到 1000000 的整数", en: "Enter a whole number from 1 to 1000000" };
export const PLATFORM_TIME_RANGE: Text = {
  zh: "填 2000 年到 9998 年之间的时间",
  en: "Enter a time between the years 2000 and 9998",
};

export function duplicateText(row: number): Text {
  return { zh: `和第 ${String(row)} 行重复`, en: `Same as row ${String(row)}` };
}

export interface LineErrors {
  readonly lineId: Text | null;
  readonly listing: Text | null;
  readonly itemId: Text | null;
  readonly modelId: Text | null;
  readonly quantity: Text | null;
}

export const RETURN_QUANTITY_FORMAT: Text = { zh: "填 0 到 1000000 的整数", en: "Enter a whole number from 0 to 1000000" };
export const CANCELLED_TOTAL_TOO_SMALL: Text = {
  zh: "累计已取消含这次，不能小于这次取消",
  en: "The total includes this time, so it cannot be less than cancelled this time",
};
export const RETURN_BOTH_ZERO: Text = {
  zh: "还能卖与不能卖不能都是 0",
  en: "Sellable and unsellable units cannot both be 0",
};

const DOCUMENT_NAMES: Readonly<Record<DocumentAction, Text>> = {
  cancelled: { zh: "退款 ID", en: "refund ID" },
  shipped: { zh: "包裹 ID", en: "package ID" },
  return_received: { zh: "退货 ID", en: "return ID" },
};

/** 没填单据 ID：能勾平台没有给 ID 时另写可以勾。 */
export function documentIdRequired(action: DocumentAction, allowed: boolean): Text {
  const name = DOCUMENT_NAMES[action];
  return allowed
    ? { zh: `请填${name.zh}，或勾选“平台没有给 ID”`, en: `Enter the ${name.en}, or tick “The platform gave no ID”` }
    : { zh: `请填${name.zh}，最多 128 个字符`, en: `Enter the ${name.en}, up to 128 characters` };
}

export interface DocLineErrors {
  readonly lineId: Text | null;
  readonly quantity: Text | null;
  readonly cancelledTotal: Text | null;
  readonly sellable: Text | null;
  readonly unsellable: Text | null;
}

export interface DocumentErrors {
  readonly documentId: Text | null;
  readonly noPlatformId: Text | null;
  /** 按 `doc.lines` 的顺序；整张单取消为空。 */
  readonly lines: readonly DocLineErrors[];
}

const NO_DOC_LINE_ERRORS: DocLineErrors = { lineId: null, quantity: null, cancelledTotal: null, sellable: null, unsellable: null };

function docLineErrors(action: DocumentAction, doc: DocumentDraft, line: DocLine, index: number): DocLineErrors {
  let lineId = idError(idProblem(line.lineId), LINE_ID_REQUIRED);
  if (lineId === null) {
    const id = line.lineId.trim();
    const other = doc.lines.findIndex((candidate, i) => i !== index && candidate.lineId.trim() === id);
    if (other >= 0) lineId = duplicateText(other + 1);
  }
  const errors = { ...NO_DOC_LINE_ERRORS, lineId };
  if (action === "shipped") {
    return { ...errors, quantity: parseRegisterQuantity(line.quantity) === null ? QUANTITY_FORMAT : null };
  }
  if (action === "return_received") {
    const sellable = parseReturnQuantity(line.sellable);
    const unsellable = parseReturnQuantity(line.unsellable);
    const bothZero = sellable === 0 && unsellable === 0;
    return {
      ...errors,
      sellable: sellable === null ? RETURN_QUANTITY_FORMAT : bothZero ? RETURN_BOTH_ZERO : null,
      unsellable: unsellable === null ? RETURN_QUANTITY_FORMAT : bothZero ? RETURN_BOTH_ZERO : null,
    };
  }
  // 取消：累计已取消 1 到 1000000（填 0 服务端会不声不响地略过这一行，所以这里挡下）。
  const total = parseRegisterQuantity(line.cancelledTotal);
  if (doc.cancelStage === "notDeducted") {
    return { ...errors, cancelledTotal: total === null ? QUANTITY_FORMAT : null };
  }
  const quantity = parseRegisterQuantity(line.quantity);
  const tooSmall = total !== null && quantity !== null && total < quantity;
  return {
    ...errors,
    quantity: quantity === null ? QUANTITY_FORMAT : null,
    cancelledTotal: total === null ? QUANTITY_FORMAT : tooSmall ? CANCELLED_TOTAL_TOO_SMALL : null,
  };
}

/** 取消、交运与退货验收全查一遍。`manualMode`：这个平台是人工模式（才能勾平台没有给 ID）。 */
export function documentErrors(action: DocumentAction, doc: DocumentDraft, manualMode: boolean): DocumentErrors {
  const allowed = noPlatformIdAllowed(action, doc, manualMode);
  const noId = doc.noPlatformId && allowed;
  const documentId =
    hasDocumentId(action, doc) && !noId ? idError(idProblem(doc.documentId), documentIdRequired(action, allowed)) : null;
  const lines = hasDocLines(action, doc) ? doc.lines.map((line, i) => docLineErrors(action, doc, line, i)) : [];
  return { documentId, noPlatformId: null, lines };
}

export function hasDocumentErrors(errors: DocumentErrors): boolean {
  if (errors.documentId !== null || errors.noPlatformId !== null) return true;
  return errors.lines.some((line) => Object.values(line).some((error) => error !== null));
}

export function docLineErrorsAt(errors: DocumentErrors | null, index: number): DocLineErrors {
  return errors?.lines[index] ?? NO_DOC_LINE_ERRORS;
}

export interface DraftErrors {
  readonly channel: Text | null;
  readonly orderId: Text | null;
  readonly platformTime: Text | null;
  /** 按 `draft.lines` 的顺序；新订单以外为空。 */
  readonly lines: readonly LineErrors[];
  /** 取消、交运与退货验收的字段；别的动作为 null。 */
  readonly document: DocumentErrors | null;
}

const NO_LINE_ERRORS: LineErrors = { lineId: null, listing: null, itemId: null, modelId: null, quantity: null };

function lineErrors(
  line: DraftLine,
  index: number,
  lines: readonly DraftLine[],
  choices: readonly ListingChoice[],
): LineErrors {
  let lineId = idError(idProblem(line.lineId), LINE_ID_REQUIRED);
  if (lineId === null) {
    const id = line.lineId.trim();
    const other = lines.findIndex((candidate, i) => i !== index && candidate.lineId.trim() === id);
    if (other >= 0) lineId = duplicateText(other + 1);
  }
  let listing: Text | null = null;
  let itemId: Text | null = null;
  let modelId: Text | null = null;
  if (line.listing === OWN_IDS) {
    itemId = idError(idProblem(line.itemId), ITEM_ID_REQUIRED);
    modelId = idError(idProblem(line.modelId), MODEL_ID_REQUIRED);
  } else if (!choices.some((choice) => choice.listingId === line.listing)) {
    listing = LISTING_REQUIRED;
  }
  const quantity = parseRegisterQuantity(line.quantity) === null ? QUANTITY_FORMAT : null;
  return { lineId, listing, itemId, modelId, quantity };
}

const NO_MANUAL: ReadonlySet<string> = new Set();

/** 全查一遍：每一处的错误都标出来。`choices` 是这个平台的下拉；`manual` 是人工模式的入口。 */
export function draftErrors(
  draft: Draft,
  channels: readonly PlatformChannel[],
  choices: readonly ListingChoice[],
  manual: ReadonlySet<string> = NO_MANUAL,
): DraftErrors {
  const channelOk = linkableChannels(channels).some((channel) => channel.channelId === draft.channelId);
  const lines =
    draft.action === "created" ? draft.lines.map((line, i) => lineErrors(line, i, draft.lines, choices)) : [];
  const document = isDocumentAction(draft.action)
    ? documentErrors(draft.action, draft.doc, manual.has(draft.channelId))
    : null;
  return {
    channel: channelOk ? null : CHANNEL_REQUIRED,
    orderId: idError(idProblem(draft.orderId), ORDER_ID_REQUIRED),
    platformTime: platformTimeUtc(draft.platformTime).kind === "invalid" ?PLATFORM_TIME_RANGE : null,
    lines,
    document,
  };
}

export function hasDraftErrors(errors: DraftErrors): boolean {
  if (errors.channel !== null || errors.orderId !== null || errors.platformTime !== null) return true;
  if (errors.document !== null && hasDocumentErrors(errors.document)) return true;
  return errors.lines.some((line) => Object.values(line).some((error) => error !== null));
}

export function lineErrorsAt(errors: DraftErrors | null, index: number): LineErrors {
  return errors?.lines[index] ?? NO_LINE_ERRORS;
}

// ======================================================================================
// 正文（payload 照 parse_payload）
// ======================================================================================

export interface CreatedLinePayload {
  readonly platform_line_id: string;
  readonly platform_item_id: string;
  readonly platform_model_id: string;
  readonly quantity: number;
}

/** 还没扣库存的只取消几件不带 `quantity`；已扣库存的带这次取消的 `quantity`。 */
export interface CancelledLinePayload {
  readonly platform_line_id: string;
  readonly cancelled_total: number;
  readonly quantity?: number;
}

export interface ShippedLinePayload {
  readonly platform_line_id: string;
  readonly quantity: number;
}

export interface ReturnLinePayload {
  readonly platform_line_id: string;
  readonly sellable_quantity: number;
  readonly unsellable_quantity: number;
}

export interface CreatedPayload {
  readonly lines: readonly CreatedLinePayload[];
  readonly platform_time?: string;
}

/** 整张单取消不带 `lines`；已扣库存的带 `refund_id`（平台没有给 ID 时不带）。 */
export interface CancelledPayload {
  readonly lines?: readonly CancelledLinePayload[];
  readonly refund_id?: string;
  readonly platform_time?: string;
}

export interface ShippedPayload {
  readonly lines: readonly ShippedLinePayload[];
  readonly package_id?: string;
  readonly platform_time?: string;
}

export interface ReturnReceivedPayload {
  readonly lines: readonly ReturnLinePayload[];
  readonly return_id?: string;
  readonly platform_time?: string;
}

/** 新订单：`lines` 必填、`platform_time` 可选；待发货只有可选的 `platform_time`；另三种见上。没填的不带键。 */
export type RegisterPayload =
  | CreatedPayload
  | { readonly platform_time?: string }
  | CancelledPayload
  | ShippedPayload
  | ReturnReceivedPayload;

export interface RegisterBody {
  readonly channel_id: string;
  readonly platform_order_id: string;
  readonly action: RegisterAction;
  readonly payload: RegisterPayload;
  /** 勾了平台没有给 ID 才带（为真）。 */
  readonly no_platform_id?: true;
  /** POSSIBLE_DUPLICATE 后核对过再交才带（为真）。 */
  readonly confirm_possible_duplicate?: true;
}

/** 复核页上取消、交运与退货验收的一行；这个动作不填的件数为 null。 */
export interface DocReviewLine {
  readonly lineId: string;
  readonly quantity: number | null;
  readonly cancelledTotal: number | null;
  readonly sellable: number | null;
  readonly unsellable: number | null;
}

export interface DocReview {
  readonly action: DocumentAction;
  /** 只有取消有。 */
  readonly cancelStage: CancelStage | null;
  /** 只有还没扣库存的取消有。 */
  readonly cancelScope: CancelScope | null;
  /** 有单据 ID 那一格时：填的 ID；勾了平台没有给 ID 为 null。没有那一格也为 null。 */
  readonly documentId: string | null;
  readonly hasDocumentId: boolean;
  readonly noPlatformId: boolean;
  readonly lines: readonly DocReviewLine[];
}

export interface DocumentPrepared {
  readonly payload: CancelledPayload | ShippedPayload | ReturnReceivedPayload;
  readonly noPlatformId: boolean;
  readonly review: DocReview;
}

function docReviewLine(action: DocumentAction, doc: DocumentDraft, line: DocLine): DocReviewLine {
  const lineId = line.lineId.trim();
  const none = { lineId, quantity: null, cancelledTotal: null, sellable: null, unsellable: null };
  if (action === "shipped") return { ...none, quantity: parseRegisterQuantity(line.quantity) };
  if (action === "return_received") {
    return { ...none, sellable: parseReturnQuantity(line.sellable), unsellable: parseReturnQuantity(line.unsellable) };
  }
  const cancelledTotal = parseRegisterQuantity(line.cancelledTotal);
  if (doc.cancelStage === "notDeducted") return { ...none, cancelledTotal };
  return { ...none, quantity: parseRegisterQuantity(line.quantity), cancelledTotal };
}

/**
 * 取消、交运与退货验收的 payload（检查通过之后调；`platform_time` 由调用方加）：ID 去首尾空白；
 * 平台没有给 ID（只在 `manualMode` 且这一格有单据 ID 时算）不带单据 ID 键。
 */
export function documentPayload(action: DocumentAction, doc: DocumentDraft, manualMode: boolean): DocumentPrepared {
  const withId = hasDocumentId(action, doc);
  const noPlatformId = doc.noPlatformId && noPlatformIdAllowed(action, doc, manualMode);
  const documentId = withId && !noPlatformId ? doc.documentId.trim() : null;
  const lines = hasDocLines(action, doc) ? doc.lines.map((line) => docReviewLine(action, doc, line)) : [];
  const review: DocReview = {
    action,
    cancelStage: action === "cancelled" ? doc.cancelStage : null,
    cancelScope: action === "cancelled" && doc.cancelStage === "notDeducted" ? doc.cancelScope : null,
    documentId,
    hasDocumentId: withId,
    noPlatformId,
    lines,
  };
  let payload: DocumentPrepared["payload"];
  if (action === "shipped") {
    const shipped = lines.map((line) => ({ platform_line_id: line.lineId, quantity: line.quantity ?? 0 }));
    payload = documentId === null ? { lines: shipped } : { lines: shipped, package_id: documentId };
  } else if (action === "return_received") {
    const returned = lines.map((line) => ({
      platform_line_id: line.lineId,
      sellable_quantity: line.sellable ?? 0,
      unsellable_quantity: line.unsellable ?? 0,
    }));
    payload = documentId === null ? { lines: returned } : { lines: returned, return_id: documentId };
  } else if (doc.cancelStage === "deducted") {
    const cancelled = lines.map((line) => ({
      platform_line_id: line.lineId,
      quantity: line.quantity ?? 0,
      cancelled_total: line.cancelledTotal ?? 0,
    }));
    payload = documentId === null ? { lines: cancelled } : { lines: cancelled, refund_id: documentId };
  } else if (doc.cancelScope === "some") {
    payload = { lines: lines.map((line) => ({ platform_line_id: line.lineId, cancelled_total: line.cancelledTotal ?? 0 })) };
  } else {
    payload = {};
  }
  return { payload, noPlatformId, review };
}

/** 复核页上的一行。 */
export interface ReviewLine {
  readonly lineId: string;
  /** 选的平台商品的 SKU；自己填 ID 的为 null（没挂上 SKU）。 */
  readonly sku: { readonly label: string; readonly name: string | null } | null;
  readonly itemId: string;
  readonly modelId: string;
  readonly quantity: number;
}

export interface Prepared {
  readonly body: RegisterBody;
  /** 新订单的行；别的动作为空。 */
  readonly lines: readonly ReviewLine[];
  /** 取消、交运与退货验收；别的动作为 null。 */
  readonly doc: DocReview | null;
}

export type PrepareResult =
  | { readonly kind: "invalid"; readonly errors: DraftErrors }
  | { readonly kind: "ready"; readonly prepared: Prepared };

/** 检查通过才拼正文：订单号与行里的 ID 去首尾空白；选的平台商品用它原来的两个 ID。 */
export function prepareDraft(
  draft: Draft,
  channels: readonly PlatformChannel[],
  choices: readonly ListingChoice[],
  manual: ReadonlySet<string> = NO_MANUAL,
): PrepareResult {
  const errors = draftErrors(draft, channels, choices, manual);
  if (hasDraftErrors(errors)) return { kind: "invalid", errors };
  const time = platformTimeUtc(draft.platformTime);
  const timeKey = time.kind === "ok" ? { platform_time: time.utc } : {};
  const base = { channel_id: draft.channelId, platform_order_id: draft.orderId.trim() };
  if (isDocumentAction(draft.action)) {
    const doc = documentPayload(draft.action, draft.doc, manual.has(draft.channelId));
    const body: RegisterBody = {
      ...base,
      action: draft.action,
      payload: { ...doc.payload, ...timeKey },
      ...(doc.noPlatformId ? { no_platform_id: true as const } : {}),
    };
    return { kind: "ready", prepared: { body, lines: [], doc: doc.review } };
  }
  const lines: ReviewLine[] = [];
  if (draft.action === "created") {
    for (const line of draft.lines) {
      // 检查过了：没选中下拉里的平台商品的就是自己填 ID。
      const choice = choices.find((candidate) => candidate.listingId === line.listing);
      const quantity = parseRegisterQuantity(line.quantity) ?? 0;
      const lineId = line.lineId.trim();
      if (choice === undefined) {
        lines.push({ lineId, sku: null, itemId: line.itemId.trim(), modelId: line.modelId.trim(), quantity });
      } else {
        const sku = { label: choice.label, name: choice.name };
        lines.push({ lineId, sku, itemId: choice.itemId, modelId: choice.modelId, quantity });
      }
    }
  }
  const payload: RegisterPayload =
    draft.action === "created"
      ? {
          lines: lines.map((line) => ({
            platform_line_id: line.lineId,
            platform_item_id: line.itemId,
            platform_model_id: line.modelId,
            quantity: line.quantity,
          })),
          ...timeKey,
        }
      : { ...timeKey };
  return { kind: "ready", prepared: { body: { ...base, action: draft.action, payload }, lines, doc: null } };
}

export function payloadTime(payload: RegisterPayload): string | null {
  return payload.platform_time ?? null;
}

/** 复核页上的发生时间：UTC+8；没填写按提交的时间算。 */
export function reviewTime(body: RegisterBody): Text {
  const time = payloadTime(body.payload);
  const shown = time === null ? null : formatMyt(time);
  if (shown === null) return { zh: "没填，按提交的时间算", en: "Not given. The time you submit is used." };
  return raw(shown);
}

/** “2 行，共 3 件”。 */
export function totalsText(lines: readonly ReviewLine[]): Text {
  const count = lineCount(lines.length);
  const qty = units(lines.reduce((sum, line) => sum + line.quantity, 0));
  return { zh: `${count.zh}，共 ${qty.zh}`, en: `${count.en}, ${qty.en}` };
}

function sum(values: readonly (number | null)[]): number {
  return values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

/** 取消、交运与退货验收的复核：整张单；几行；几行共几件；退货另写还能卖与不能卖各几件。 */
export function docTotalsText(doc: DocReview): Text {
  if (doc.lines.length === 0) return { zh: "整张单", en: "Whole order" };
  const count = lineCount(doc.lines.length);
  if (doc.action === "return_received") {
    const sellable = units(sum(doc.lines.map((line) => line.sellable)));
    const unsellable = units(sum(doc.lines.map((line) => line.unsellable)));
    return {
      zh: `${count.zh}，还能卖 ${sellable.zh}，不能卖 ${unsellable.zh}`,
      en: `${count.en}, ${sellable.en} sellable, ${unsellable.en} unsellable`,
    };
  }
  if (doc.action === "cancelled" && doc.cancelStage === "notDeducted") return count;
  const qty = units(sum(doc.lines.map((line) => line.quantity)));
  if (doc.action === "cancelled") {
    return { zh: `${count.zh}，这次取消共 ${qty.zh}`, en: `${count.en}, ${qty.en} cancelled this time` };
  }
  return { zh: `${count.zh}，共 ${qty.zh}`, en: `${count.en}, ${qty.en}` };
}

/** 复核页的规格 ID 一栏：减号写无规格。 */
export function reviewModel(modelId: string): Text {
  return modelId === NO_MODEL ? { zh: "无规格", en: "No variation" } : raw(modelId);
}

function withCsrf(options: CallOptions) {
  const token = currentSession()?.csrfToken;
  return { ...options, method: "POST" as const, ...(token === undefined ? {} : { csrfToken: token }) };
}

export async function postRegister(body: RegisterBody, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(EVENTS_PATH, { ...withCsrf(options), body, idempotencyKey });
}

// ======================================================================================
// 打开时读的东西
// ======================================================================================

export function registerNotLoadedText(base: Text): Text {
  return { zh: `${base.zh}，没有读到平台和平台商品`, en: `${trimEnd(base.en)}. Platforms and listings were not loaded.` };
}

export type RegisterLoad =
  | {
      readonly kind: "ok";
      /** 启用中的 platform 入口。 */
      readonly channels: readonly PlatformChannel[];
      /** 这些入口生效的平台商品（全部读完）。 */
      readonly listings: readonly Listing[];
      /** SKU 编码；读失败时下拉先写 ID。 */
      readonly codes: SkusResult;
      /** connection_mode 为 manual 的入口（能勾平台没有给 ID）。 */
      readonly manual: ReadonlySet<string>;
    }
  | ReadFailure;

function failedWith(answer: Answer): ReadFailure {
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: registerNotLoadedText(baseFailure(answer)), requestId: answer.requestId };
}

/** 读入口，再把每个启用中的入口生效的平台商品一页一页读完，最后按 ids 读编码。 */
export async function loadRegister(options: CallOptions = {}): Promise<RegisterLoad> {
  const poolsAnswer = await request(POOLS_PATH, options);
  const pools = poolsAnswer.kind === "success" ? readPools(poolsAnswer.data) : null;
  if (pools === null) return failedWith(poolsAnswer);
  const channels = linkableChannels(platformChannels(pools));
  const listings: Listing[] = [];
  for (const channel of channels) {
    let after: string | null = null;
    for (;;) {
      const filter = { channelId: channel.channelId, skuId: null, status: "active" as const };
      const answer = await request(listingsPath(filter, after), options);
      const page = answer.kind === "success" ? readListingPage(answer.data) : null;
      if (page === null) return failedWith(answer);
      listings.push(...page.listings);
      const next = nextAfter(after, { items: page.listings, next_cursor: page.nextCursor });
      if (next === null) break;
      after = next;
    }
  }
  const codes = await fetchSkusByIds([...new Set(listings.map((listing) => listing.skuId))], options);
  return { kind: "ok", channels, listings, codes, manual: manualChannelIds(pools) };
}

// ======================================================================================
// 复核与提交键
// ======================================================================================

/** 结果未知时只许同键重试，没有放弃（第 4.3 节）。 */
export const REGISTER_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: true };

export type RegisterStage = "form" | "review";

/** 服务端 422 的 details.field 落在表单的哪一格（取消、交运与退货验收的单据 ID 或平台没有给 ID）。 */
export type DocumentField = "documentId" | "noPlatformId";

/** 登记下一步每行填的件数格子。 */
export type NextCountCell = "quantity" | "cancelledTotal" | "sellable" | "unsellable";

/**
 * 422 回到表单：`field` 标在那一格；`line` 标在登记下一步的某一行的件数格（`index` 按 `draft.doc.lines`）；
 * `mismatch` 是表单没有那一格（订单的状态和选的不一样），写在表单上面，不替管理员改选择。
 */
export type FormProblem =
  | { readonly kind: "field"; readonly field: DocumentField; readonly text: Text; readonly requestId: string | null }
  | {
      readonly kind: "line";
      readonly index: number;
      readonly cell: NextCountCell;
      readonly text: Text;
      readonly requestId: string | null;
    }
  | { readonly kind: "mismatch"; readonly requestId: string | null };

/** POSSIBLE_DUPLICATE 的 details.events 里的一次。 */
export interface DuplicateEvent {
  readonly eventRowId: string;
  /** 服务端原文（带 Z 的 UTC）；页面用 TimeText 按 UTC+8 显示。 */
  readonly platformTime: string;
}

export interface RegisterState {
  readonly draft: Draft;
  readonly stage: RegisterStage;
  /** 点过下一步之后，字段下面一直标着错误。 */
  readonly showErrors: boolean;
  /** 复核的内容；在表单上为 null。 */
  readonly prepared: Prepared | null;
  readonly submission: SubmissionState;
  /** 被拒或没有生效的那一句；留在复核页。 */
  readonly rejection: Rejection | null;
  /** 422 带回表单的一处；没有为 null。 */
  readonly formProblem: FormProblem | null;
  /** POSSIBLE_DUPLICATE 列出的已登记的那几次；没有为 null。 */
  readonly duplicate: readonly DuplicateEvent[] | null;
  /** 勾了已核对、不是重复。 */
  readonly duplicateChecked: boolean;
}

export function openRegister(channels: readonly PlatformChannel[], ids: IdSource = defaultIds): RegisterState {
  return {
    draft: emptyDraft(channels),
    stage: "form",
    showErrors: false,
    prepared: null,
    submission: open(REGISTER_SUBMISSION, ids),
    rejection: null,
    formProblem: null,
    duplicate: null,
    duplicateChecked: false,
  };
}

/** 改了表单：只在表单上能改；键发出过（确定没有生效、会话类拒绝之后）换新键。标在格子上的 422 清掉，表单上面那句留着。 */
export function editDraft(state: RegisterState, draft: Draft, ids: IdSource = defaultIds): RegisterState {
  if (state.stage !== "form" || isLocked(state.submission)) return state;
  const formProblem = state.formProblem?.kind === "mismatch" ? state.formProblem : null;
  return { ...state, draft, submission: edit(state.submission, ids), rejection: null, formProblem };
}

/** 点下一步：有一处不对就留在表单上、全部标出来；都对才进复核。 */
export function toReview(
  state: RegisterState,
  channels: readonly PlatformChannel[],
  choices: readonly ListingChoice[],
  manual: ReadonlySet<string> = NO_MANUAL,
): RegisterState {
  if (state.stage !== "form") return state;
  const result = prepareDraft(state.draft, channels, choices, manual);
  if (result.kind === "invalid") return { ...state, showErrors: true };
  return {
    ...state,
    stage: "review",
    prepared: result.prepared,
    rejection: null,
    formProblem: null,
    duplicate: null,
    duplicateChecked: false,
  };
}

/** 表单上显示的单据字段错误：浏览器里的检查（点过下一步之后）加上 422 标在格子上的那一处。 */
export function shownDocumentErrors(state: RegisterState, errors: DraftErrors | null): DocumentErrors | null {
  const base = errors?.document ?? null;
  const problem = state.formProblem;
  if (problem?.kind !== "field") return base;
  const merged: DocumentErrors = base ?? { documentId: null, noPlatformId: null, lines: [] };
  return problem.field === "documentId" ? { ...merged, documentId: problem.text } : { ...merged, noPlatformId: problem.text };
}

export interface ReviewControls {
  /** 提交按钮（结果未知时是用同一提交重试）。 */
  readonly submit: boolean;
  /** 在路上：按钮写提交中、不能点。 */
  readonly busy: boolean;
  /** 结果未知：只许同键重试与去平台订单看。 */
  readonly unknown: boolean;
  /** 返回修改：在路上时禁用，结果未知时不显示。 */
  readonly back: "shown" | "disabled" | "hidden";
  /** 作废：在路上与结果未知时不显示。 */
  readonly discard: boolean;
}

export function reviewControls(state: RegisterState): ReviewControls {
  const phase = state.submission.phase;
  const busy = phase === "submitting" || phase === "waiting";
  const unknown = phase === "unknown";
  return {
    submit: true,
    busy,
    unknown,
    back: unknown ? "hidden" : busy ? "disabled" : "shown",
    discard: !busy && !unknown,
  };
}

/** 返回修改：提交键不变；可能重复的勾选清掉；在路上与结果未知时不动。 */
export function backToForm(state: RegisterState): RegisterState {
  if (state.stage !== "review" || isLocked(state.submission)) return state;
  return { ...state, stage: "form", prepared: null, rejection: null, duplicate: null, duplicateChecked: false };
}

/** 勾或不勾已核对、不是重复：只在列出可能重复、没有在路上时。 */
export function checkDuplicate(state: RegisterState, checked: boolean): RegisterState {
  if (state.duplicate === null || isLocked(state.submission)) return state;
  return { ...state, duplicateChecked: checked };
}

/** 列出了可能重复、还没勾已核对：仍然登记不能点。 */
export function duplicateBlocked(state: RegisterState): boolean {
  return state.duplicate !== null && !state.duplicateChecked;
}

/** 作废（已经过了对话框）：清空草稿、换新键；在路上与结果未知时不动。 */
export function discardDraft(
  state: RegisterState,
  channels: readonly PlatformChannel[],
  ids: IdSource = defaultIds,
): RegisterState {
  if (isLocked(state.submission)) return state;
  return openRegister(channels, ids);
}

/**
 * 发出（或同键重发）这次提交；请求用 `submission.key`，正文用 `prepared.body`。不能发为 null。
 * 列出了可能重复时要先勾已核对；再交的正文带 `confirm_possible_duplicate` 为真。POSSIBLE_DUPLICATE 是确定的业务结果，
 * 那时已换了新键，所以再交是新的一次提交、新键。
 */
export function startSubmit(state: RegisterState): RegisterState | null {
  const phase = state.submission.phase;
  if (state.stage !== "review" || state.prepared === null || phase === "submitting") return null;
  if (duplicateBlocked(state)) return null;
  const prepared: Prepared =
    state.duplicate === null
      ? state.prepared
      : { ...state.prepared, body: { ...state.prepared.body, confirm_possible_duplicate: true } };
  return {
    ...state,
    prepared,
    submission: submit(state.submission),
    rejection: null,
    duplicate: null,
    duplicateChecked: false,
  };
}

/**
 * 得到一次回答：成功与确定的业务结果换新键（lib/submission.ts）。422 的 details.field 是单据 ID 或平台没有给 ID 的
 * 回到表单；POSSIBLE_DUPLICATE 列出已登记的那几次；别的被拒写一句，内容不丢。
 */
export function answered(state: RegisterState, answer: Answer, ids: IdSource = defaultIds): RegisterState {
  const submission = receive(state.submission, answer, ids);
  if (answer.kind === "business") {
    const problem = documentFieldProblem(answer.error, state.draft, answer.requestId);
    if (problem !== null) {
      return {
        ...state,
        submission,
        stage: "form",
        showErrors: true,
        prepared: null,
        rejection: null,
        formProblem: problem,
        duplicate: null,
        duplicateChecked: false,
      };
    }
  }
  const action = state.prepared?.body.action ?? state.draft.action;
  return {
    ...state,
    submission,
    rejection: registerRejection(answer, action),
    duplicate: possibleDuplicates(answer),
    duplicateChecked: false,
  };
}

const SERVER_FIELDS: Readonly<Record<string, DocumentAction>> = {
  refund_id: "cancelled",
  package_id: "shipped",
  return_id: "return_received",
};

const NO_ID_REFUSED: Readonly<Record<DocumentAction, Text>> = {
  cancelled: {
    zh: "这张单现在不能勾“平台没有给 ID”。请到平台订单里核对是不是已扣库存，也核对这个平台是不是人工模式",
    en: "You cannot tick “The platform gave no ID” for this order now. Check in Platform orders whether stock was deducted, and whether this platform is in manual mode",
  },
  shipped: {
    zh: "这个平台现在不是人工模式，不能勾“平台没有给 ID”",
    en: "This platform is not in manual mode now, so you cannot tick “The platform gave no ID”",
  },
  return_received: {
    zh: "这个平台现在不是人工模式，不能勾“平台没有给 ID”",
    en: "This platform is not in manual mode now, so you cannot tick “The platform gave no ID”",
  },
};

/**
 * 422 的 details.field 为 refund_id、package_id、return_id、no_platform_id 时回到表单的哪里；别的为 null（留在复核页写一句）。
 * 表单上有那一格就标在那一格；没有那一格（例如选了还没扣库存、服务端却要退款 ID）写在表单上面。
 */
export function documentFieldProblem(error: ApiError, draft: Draft, requestId: string | null): FormProblem | null {
  if (error.code !== "INVALID_REQUEST" || !isRecord(error.details)) return null;
  const field = error.details.field;
  if (!isText(field) || !isDocumentAction(draft.action)) return null;
  const action = draft.action;
  const doc = draft.doc;
  if (field === "no_platform_id") {
    if (!doc.noPlatformId) return null;
    return { kind: "field", field: "noPlatformId", text: NO_ID_REFUSED[action], requestId };
  }
  const wanted = Object.hasOwn(SERVER_FIELDS, field) ? SERVER_FIELDS[field] : undefined;
  if (wanted === undefined) return null;
  if (wanted !== action) return { kind: "mismatch", requestId };
  if (!hasDocumentId(action, doc)) return { kind: "mismatch", requestId };
  // 勾了平台没有给 ID 时那一格锁着、没有提交 ID：服务端却说这一格不对，留在复核页附原文。
  if (doc.noPlatformId) return null;
  return { kind: "field", field: "documentId", text: documentIdRequired(action, false), requestId };
}

/** POSSIBLE_DUPLICATE 的 details.events；别的回答为 null。形状不对的几项略过（仍要核对、勾选）。 */
export function possibleDuplicates(answer: Answer): readonly DuplicateEvent[] | null {
  if (answer.kind !== "business" || answer.error.code !== POSSIBLE_DUPLICATE) return null;
  const details = answer.error.details;
  const events = isRecord(details) && Array.isArray(details.events) ? (details.events as unknown[]) : [];
  const found: DuplicateEvent[] = [];
  for (const item of events) {
    if (isRecord(item) && isText(item.event_row_id) && isText(item.platform_time)) {
      found.push({ eventRowId: item.event_row_id, platformTime: item.platform_time });
    }
  }
  return found;
}

export const POSSIBLE_DUPLICATE = "POSSIBLE_DUPLICATE";

export const MISMATCH_TEXT: { readonly title: Text; readonly detail: Text } = {
  title: {
    zh: "没有登记：订单的状态和选的不一样",
    en: "Not entered: the order status does not match what you chose",
  },
  detail: {
    zh: "请到平台订单里核对这张单现在是不是已扣库存，再选“订单现在”。",
    en: "Check in Platform orders whether stock has been deducted for this order, then choose “The order now” again.",
  },
};

// ======================================================================================
// 被拒
// ======================================================================================

export interface Rejection {
  readonly tone: "error" | "warning";
  readonly title: Text;
  readonly detail: Text | null;
  readonly requestId: string | null;
  /** 给去平台订单（列表）的链接。 */
  readonly ordersLink: boolean;
  /** 按钮写再提交一次。 */
  readonly resubmit: boolean;
}

const NOT_ENTERED: Text = { zh: "没有登记", en: "Not entered" };

function notEntered(reason: Text): Text {
  return { zh: `${NOT_ENTERED.zh}：${reason.zh}`, en: `${NOT_ENTERED.en}: ${lowerFirst(reason.en)}` };
}

function rejection(title: Text, detail: Text | null, requestId: string | null, extra: Partial<Rejection> = {}): Rejection {
  return {
    tone: extra.tone ?? "error",
    title,
    detail,
    requestId,
    ordersLink: extra.ordersLink ?? false,
    resubmit: extra.resubmit ?? false,
  };
}

/** 动作名（含 CORE-TASK-179 的三个）：英文写在句中时小写。 */
function actionInSentence(action: string): Text {
  const label = actionLabel(action);
  return { zh: label.zh, en: label.en.toLowerCase() };
}

function article(word: string): string {
  return /^[aeiou]/i.test(word) ? "an" : "a";
}

/** missing_prior_action：要先登记 `missing` 这一步。 */
export function missingPriorText(missing: string, action: string): { readonly title: Text; readonly detail: Text } {
  const prior = actionLabel(missing);
  const priorLower = actionInSentence(missing);
  const current = actionInSentence(action);
  return {
    title: {
      zh: `${NOT_ENTERED.zh}：要先登记“${prior.zh}”`,
      en: `${NOT_ENTERED.en}: enter “${prior.en}” first`,
    },
    detail: {
      zh: `这张单还没有登记${priorLower.zh}，不能直接登记${current.zh}。`,
      en: `This order has no ${priorLower.en} entry, so ${article(current.en)} ${current.en} cannot be entered yet.`,
    },
  };
}

export const ORDER_NOT_FOUND_TEXT: { readonly title: Text; readonly detail: Text } = {
  title: notEntered({ zh: "没有这张平台订单", en: "This platform order does not exist" }),
  detail: {
    zh: "先登记“新订单”。也核对一下平台和订单号有没有填错。",
    en: "Enter “New order” first. Also check the platform and the order ID.",
  },
};

export const ORDER_HELD_TEXT: { readonly title: Text; readonly detail: Text } = {
  title: notEntered({ zh: "这张单在待处理", en: "This order is held" }),
  detail: { zh: "先到订单里处理好，再登记后面的动作。", en: "Handle it in the order first, then enter later events." },
};

export const AUTO_EVENTS_TEXT: { readonly title: Text; readonly detail: Text } = {
  title: notEntered({ zh: "这张单由平台自动更新", en: "The platform updates this order automatically" }),
  detail: {
    zh: "已有自动来的事件，人工只能登记退货验收。",
    en: "It already has automatic events. The only event you can enter is return received.",
  },
};

export const EVENTS_PENDING_TEXT: { readonly title: Text; readonly detail: Text } = {
  title: notEntered({ zh: "这张单还有没处理完的事件", en: "This order has events still being processed" }),
  detail: { zh: "过几分钟再提交，内容还在。", en: "Submit again in a few minutes. Your entries are kept." },
};

const DUPLICATE_DETAILS: Readonly<Record<DocumentAction, Text>> = {
  cancelled: {
    zh: "这张单在前后 24 小时内登记过件数相同的取消，当时也没有退款 ID。",
    en: "A cancellation with the same quantities, also without a refund ID, was entered for this order within 24 hours.",
  },
  shipped: {
    zh: "这张单在前后 24 小时内登记过件数相同的交运，当时也没有包裹 ID。",
    en: "A dispatch with the same quantities, also without a package ID, was entered for this order within 24 hours.",
  },
  return_received: {
    zh: "这张单在前后 24 小时内登记过件数相同的退货验收，当时也没有退货 ID。",
    en: "A return received entry with the same quantities, also without a return ID, was entered for this order within 24 hours.",
  },
};

/** POSSIBLE_DUPLICATE：可能已经登记过。 */
export function possibleDuplicateText(action: string): { readonly title: Text; readonly detail: Text | null } {
  return {
    title: notEntered({ zh: "可能已经登记过", en: "This may already be recorded" }),
    detail: isDocumentAction(action) ? DUPLICATE_DETAILS[action] : null,
  };
}

export const CHANNEL_INACTIVE_TEXT: Text = notEntered({
  zh: "这个平台入口已停用",
  en: "This platform channel is inactive",
});

const NOT_APPLIED_TITLE: Text = { zh: "服务暂时不可用，没有登记", en: "Service unavailable. Nothing was entered." };
const KEPT: Text = { zh: "填的内容还在，可以再提交。", en: "Your entries are still here. You can submit again." };

/** 422 的 details 只带 channel_id：这个平台入口已停用。 */
export function isChannelInactive(error: ApiError): boolean {
  if (error.code !== "INVALID_REQUEST" || !isRecord(error.details)) return false;
  const keys = Object.keys(error.details);
  return keys.length === 1 && keys[0] === "channel_id";
}

function rawDetail(error: ApiError): Text {
  return raw(error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`);
}

/** 被拒与没有生效时复核页上的一句；成功、进行中与结果未知为 null（结果未知看提交键的阶段）。 */
export function registerRejection(answer: Answer, action: string): Rejection | null {
  switch (answer.kind) {
    case "success":
    case "inProgress":
    case "unknown":
      return null;
    case "notApplied": {
      const title = answer.code === "UNAVAILABLE" ? NOT_APPLIED_TITLE : errorText(answer.code);
      return rejection(title, KEPT, answer.requestId);
    }
    case "session":
      return rejection(errorText(answer.status === 401 ? "not_authenticated" : answer.detail), null, answer.requestId);
    case "business": {
      const { error, requestId } = answer;
      if (error.code === "PLATFORM_ORDER_NOT_FOUND") {
        return rejection(ORDER_NOT_FOUND_TEXT.title, ORDER_NOT_FOUND_TEXT.detail, requestId);
      }
      if (error.code === POSSIBLE_DUPLICATE) {
        const text = possibleDuplicateText(action);
        return rejection(text.title, text.detail, requestId);
      }
      if (error.code === "STATE_CONFLICT" && isRecord(error.details)) {
        const { reason, missing } = error.details;
        if (reason === "missing_prior_action" && isText(missing)) {
          const text = missingPriorText(missing, action);
          return rejection(text.title, text.detail, requestId);
        }
        if (reason === "order_held") {
          return rejection(ORDER_HELD_TEXT.title, ORDER_HELD_TEXT.detail, requestId, { ordersLink: true });
        }
        if (reason === "auto_events_exist") {
          return rejection(AUTO_EVENTS_TEXT.title, AUTO_EVENTS_TEXT.detail, requestId, { ordersLink: true });
        }
        if (reason === "events_pending") {
          return rejection(EVENTS_PENDING_TEXT.title, EVENTS_PENDING_TEXT.detail, requestId, { resubmit: true });
        }
      }
      if (isChannelInactive(error)) return rejection(CHANNEL_INACTIVE_TEXT, null, requestId);
      const detail = error.code === "INVALID_REQUEST" ? rawDetail(error) : null;
      return rejection(errorText(error.code), detail, requestId);
    }
  }
}

export const REGISTER_UNKNOWN: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "不知道这次登记有没有生效", en: "We do not know if this entry went through" },
  detail: {
    zh: "用同一提交重试是安全的：已经生效就显示当时的结果，没有生效就执行一次。",
    en: "Retrying the same submission is safe. If it went through, you see that result. If not, it runs once.",
  },
};

export const ORDERS_LINK: Text = { zh: "去平台订单", en: "Go to platform orders" };
export const CHECK_ORDERS_LINK: Text = { zh: "去平台订单看有没有登记上", en: "Check platform orders for this entry" };

/** 被拒与结果未知时去平台订单：列表（订单号不进网址）。 */
export function ordersListHref(): string {
  return platformOrdersHref(NO_FILTER);
}

// ======================================================================================
// 成功：去订单详情，提示带过去
// ======================================================================================

export interface RegisteredNotice {
  readonly tone: "success" | "warning" | "info";
  readonly title: Text;
  readonly detail: Text | null;
  /** 带重放标记的另写这次提交之前已成功。 */
  readonly replayed: boolean;
}

const HELD_DETAIL: Text = {
  zh: `还没扣库存。看下面的“${HELD_TITLE.zh}”。`,
  en: `Nothing deducted yet. See “${HELD_TITLE.en}” below.`,
};

const APPLIED_DETAIL: Readonly<Record<RegisterAction, Text>> = {
  created: {
    zh: "付款后再登记“待发货”，才会扣库存。",
    en: "Stock is deducted only when you enter “Ready to ship” after payment.",
  },
  ready_to_ship: { zh: "库存已扣，订单已确认。", en: "Stock deducted. The order is confirmed." },
  cancelled: { zh: "取消的件已放回库存。", en: "The cancelled units are back in stock." },
  shipped: { zh: "这个包裹的件已记为寄出。", en: "The units in this package are recorded as sent." },
  return_received: {
    zh: "退回的件已按还能卖、不能卖记入库存。",
    en: "Returned units are recorded in stock as sellable or unsellable.",
  },
};

/** 各行的件数（新订单、交运、已扣库存的取消是件数，退货验收是两个件数之和）；没有件数的为 null。 */
function lineUnits(line: object): number | null {
  const record = line as Record<string, unknown>;
  const { quantity, sellable_quantity, unsellable_quantity } = record;
  if (typeof quantity === "number") return quantity;
  if (typeof sellable_quantity === "number" && typeof unsellable_quantity === "number") {
    return sellable_quantity + unsellable_quantity;
  }
  return null;
}

/** 已登记的是什么：有行的另写几行（有件数的再写共几件）；整张单取消写整张单。 */
function enteredWhat(body: RegisterBody): Text {
  const action = actionInSentence(body.action);
  const payload = body.payload;
  if (!("lines" in payload) || payload.lines === undefined) {
    if (body.action !== "cancelled") return action;
    return { zh: `${action.zh}，整张单`, en: `${action.en}, whole order` };
  }
  const lines: readonly object[] = payload.lines;
  const count = lineCount(lines.length);
  const each = lines.map(lineUnits);
  if (each.some((n) => n === null)) return { zh: `${action.zh}，${count.zh}`, en: `${action.en}, ${count.en}` };
  const qty = units(sum(each));
  return { zh: `${action.zh}，${count.zh}，共 ${qty.zh}`, en: `${action.en}, ${count.en}, ${qty.en}` };
}

/** 进了待处理的原因。 */
function heldReasonText(resultCode: string | null, stage: string): Text | null {
  if (resultCode === null) return null;
  if (resultCode === "INSUFFICIENT_STOCK") return { zh: NOT_ENOUGH_STOCK.zh, en: "there is not enough stock" };
  if (resultCode === "unmapped") return { zh: "有平台商品没挂上 SKU", en: "a listing is not linked to a SKU" };
  const view = resultCodeView(resultCode, stage);
  const name = view.name ?? raw(view.code);
  return { zh: name.zh, en: lowerFirst(name.en) };
}

/** 按 result 与 result_code 分四种（标记名用 api/platformOrders.ts 的）。 */
export function registeredNotice(
  body: RegisterBody,
  result: string | null,
  resultCode: string | null,
  stage: string,
  replayed: boolean,
): RegisteredNotice {
  switch (result) {
    case "applied": {
      const what = enteredWhat(body);
      return {
        tone: "success",
        title: { zh: `已登记：${what.zh}`, en: `Entered: ${what.en}` },
        detail: APPLIED_DETAIL[body.action],
        replayed,
      };
    }
    case "held": {
      const reason = heldReasonText(resultCode, stage);
      const title: Text =
        reason === null
          ? { zh: "已登记，订单在待处理", en: "Entered. The order is held" }
          : { zh: `已登记，但${reason.zh}，订单在待处理`, en: `Entered, but ${reason.en}. The order is held` };
      return { tone: "warning", title, detail: HELD_DETAIL, replayed };
    }
    case "attention": {
      const view = resultCode === null ? null : resultCodeView(resultCode, stage);
      const name = view === null ? null : (view.name ?? raw(view.code));
      const title: Text =
        name === null
          ? { zh: "已登记，但这一步没有生效", en: "Entered, but it had no effect" }
          : { zh: `已登记，但这一步没有生效：${name.zh}`, en: `Entered, but it had no effect: ${lowerFirst(name.en)}` };
      return {
        tone: "warning",
        title,
        detail: { zh: "照卖家后台核对。", en: "Check it against the seller center." },
        replayed,
      };
    }
    case "ignored":
      return {
        tone: "info",
        title: { zh: "这一步之前已经做过，没有再改一遍", en: "This step was already done. Nothing changed a second time" },
        detail: null,
        replayed,
      };
    default: {
      const what = enteredWhat(body);
      return { tone: "info", title: { zh: `已登记：${what.zh}`, en: `Entered: ${what.en}` }, detail: null, replayed };
    }
  }
}

export type RegisterSuccess =
  | { readonly kind: "order"; readonly platformOrderRowId: string; readonly href: string; readonly notice: RegisteredNotice }
  /** 回答里没有订单：去列表，不带提示。 */
  | { readonly kind: "list"; readonly href: string };

/** 200 的 `data`：`{"event_row_id", "result", "result_code", "platform_order"}`；路径用 platform_order 的行 ID。 */
export function registerSuccess(answer: Answer, body: RegisterBody): RegisterSuccess | null {
  if (answer.kind !== "success") return null;
  const data: Record<string, unknown> = isRecord(answer.data) ? answer.data : {};
  const order = isRecord(data.platform_order) ? data.platform_order : null;
  const rowId = order !== null && isText(order.platform_order_row_id) ? order.platform_order_row_id : null;
  if (order === null || rowId === null) return { kind: "list", href: ordersListHref() };
  const result = isText(data.result) ? data.result : null;
  const resultCode = isText(data.result_code) ? data.result_code : null;
  const stage = isText(order.stage) ? order.stage : "";
  return {
    kind: "order",
    platformOrderRowId: rowId,
    href: platformOrderHref(rowId),
    notice: registeredNotice(body, result, resultCode, stage, answer.replayed),
  };
}

// 登记成功后带到订单详情的那一句：只在内存里，订单页打开时取走，只在同一张订单显示。
let registered: { readonly platformOrderRowId: string; readonly notice: RegisteredNotice } | null = null;

export function keepRegistered(platformOrderRowId: string, notice: RegisteredNotice): void {
  registered = { platformOrderRowId, notice };
}

/** 看一眼（不取走）：只有同一张订单才给。 */
export function peekRegistered(platformOrderRowId: string): RegisteredNotice | null {
  return registered !== null && registered.platformOrderRowId === platformOrderRowId ? registered.notice : null;
}

/** 取走：不管是不是这张订单都清掉；同一张才返回。 */
export function takeRegistered(platformOrderRowId: string): RegisteredNotice | null {
  const notice = peekRegistered(platformOrderRowId);
  registered = null;
  return notice;
}

// ======================================================================================
// 离开前要不要问
// ======================================================================================

/** `draft`：填了还没提交；`pending`：提交中或结果未知，不知道有没有登记上。 */
export type LeaveAsk = "draft" | "pending";

export interface LeaveInput {
  readonly filled: boolean;
  readonly submission: SubmissionState;
  /** 已成功、正要去订单详情。 */
  readonly succeeded: boolean;
}

export function leaveAsk(input: LeaveInput): LeaveAsk | null {
  if (input.succeeded) return null;
  if (isLocked(input.submission)) return "pending";
  return input.filled ? "draft" : null;
}

/** 人工登记页的 RegisterState 要不要问：在复核页也算填了。 */
export function registerLeaveAsk(state: RegisterState, succeeded: boolean): LeaveAsk | null {
  return leaveAsk({ filled: state.stage === "review" || draftFilled(state.draft), submission: state.submission, succeeded });
}

// 现在要不要问：人工登记页写，App 的站内跳转与关闭、刷新前的提示读；页面卸载时清掉。
let leaveGuard: LeaveAsk | null = null;

export function setLeaveGuard(ask: LeaveAsk | null): void {
  leaveGuard = ask;
}

export function currentLeaveGuard(): LeaveAsk | null {
  return leaveGuard;
}

export function clearLeaveGuard(): void {
  leaveGuard = null;
}

export interface LeaveDialogText {
  readonly title: Text;
  readonly body: Text;
  readonly stay: Text;
  readonly leave: Text;
}

export function leaveDialogText(ask: LeaveAsk): LeaveDialogText {
  return {
    title: { zh: "离开这一页？", en: "Leave this page?" },
    body:
      ask === "pending"
        ? {
            zh: "不知道这次有没有登记上。离开后到平台订单里看。",
            en: "We do not know if this entry went through. After you leave, check it in Platform orders.",
          }
        : { zh: "填的内容还没提交，离开就没了。", en: "Your entries are not submitted and will be lost." },
    stay: { zh: "留下继续填", en: "Stay" },
    leave: { zh: "离开", en: "Leave" },
  };
}

/** 人工登记页的地址（别的页面上的去人工登记）。 */
export function registerHref(): string {
  return pathFor("platformOrderRegister");
}

export const GO_REGISTER: Text = { zh: "去人工登记", en: "Go to manual entry" };

// ======================================================================================
// 从订单详情登记下一步（CORE-TASK-180；第 2.1、2.4 节，契约 §5.10 第 4 步）
// ======================================================================================

/** 登记下一步能有的动作；新订单只能从原来的登记页登记。 */
export type NextAction = Exclude<RegisterAction, "created">;

/** 自动来的事件的来源。 */
const AUTO_SOURCES: ReadonlySet<string> = new Set(["webhook", "pull"]);

/** 判能登记什么要用的那几项（订单详情）。 */
export interface NextOrderFacts {
  readonly stage: string;
  readonly readyAt: string | null;
  readonly events: readonly { readonly source: string }[];
}

export function hasAutoEvents(order: NextOrderFacts): boolean {
  return order.events.some((event) => AUTO_SOURCES.has(event.source));
}

/**
 * 能登记哪几个动作（照 REGISTER_ACTIONS 的顺序）：未付款是待发货、取消；待处理是取消，`ready_at` 为空时另有待发货；
 * 已确认是取消、交运、退货验收；已取消与认不得的阶段没有。有自动来的事件的，只有已确认时能登记退货验收。
 * 只决定显示，能不能做由服务端判。
 */
export function nextActions(order: NextOrderFacts): readonly NextAction[] {
  let actions: readonly NextAction[];
  switch (order.stage) {
    case "unpaid":
      actions = ["ready_to_ship", "cancelled"];
      break;
    case "held":
      actions = order.readyAt === null ? ["ready_to_ship", "cancelled"] : ["cancelled"];
      break;
    case "committed":
      actions = ["cancelled", "shipped", "return_received"];
      break;
    default:
      actions = [];
  }
  return hasAutoEvents(order) ? actions.filter((action) => action === "return_received") : actions;
}

/** 入口启用中（GET pools 的 status 为 active）；读不到这个入口的不算。 */
export function channelActive(channels: readonly PlatformChannel[], channelId: string): boolean {
  return findChannel(channels, channelId)?.active === true;
}

/** 订单详情上的登记下一步：没有为 null；待处理是白底（主按钮留给重试或继续处理），别的是主按钮。 */
export type NextButton = "primary" | "plain" | null;

export function nextButton(
  order: NextOrderFacts & { readonly channelId: string },
  channels: readonly PlatformChannel[],
): NextButton {
  if (!channelActive(channels, order.channelId) || nextActions(order).length === 0) return null;
  return order.stage === "held" ? "plain" : "primary";
}

export const NEXT_QUERY = "platform_order_row_id";

/** 登记下一步的网址：只带订单的行 ID，订单号不进网址。 */
export function registerNextHref(platformOrderRowId: string): string {
  return `${registerHref()}?${new URLSearchParams({ [NEXT_QUERY]: platformOrderRowId }).toString()}`;
}

/** 查询串里的行 ID：只有一个、合 ID 形状才算；不然为 null（显示原来的登记页）。 */
export function readNextQuery(search: string): string | null {
  const values = new URLSearchParams(search).getAll(NEXT_QUERY);
  if (values.length !== 1) return null;
  const value = values[0] ?? "";
  return isAdminId(value) ? value : null;
}

// --- 打开时读的东西 ---

export type NextLoad =
  | {
      readonly kind: "ok";
      readonly order: OrderDetail;
      /** 各池里的 platform 入口（含停用的）。 */
      readonly channels: readonly PlatformChannel[];
      /** connection_mode 为 manual 的入口（能勾平台没有给 ID）。 */
      readonly manual: ReadonlySet<string>;
      /** 各行的 SKU 编码；读失败时先写 ID。 */
      readonly codes: SkusResult;
    }
  | { readonly kind: "notFound" }
  | ReadFailure;

function orderFailedWith(answer: Answer): ReadFailure {
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: orderNotLoadedText(baseFailure(answer)), requestId: answer.requestId };
}

/** 读入口与这张订单，再按 ids 读各行的编码；行 ID 不合 ID 形状的不发请求，当作没有这张订单。 */
export async function loadNext(platformOrderRowId: string, options: CallOptions = {}): Promise<NextLoad> {
  if (!isAdminId(platformOrderRowId)) return { kind: "notFound" };
  const poolsAnswer = await request(POOLS_PATH, options);
  const pools = poolsAnswer.kind === "success" ? readPools(poolsAnswer.data) : null;
  if (pools === null) return orderFailedWith(poolsAnswer);
  const answer = await request(platformOrderPath(platformOrderRowId), options);
  if (answer.kind === "business" && answer.status === 404) return { kind: "notFound" };
  const order = answer.kind === "success" ? readOrderDetail(answer.data) : null;
  if (order === null) return orderFailedWith(answer);
  const codes = await fetchSkusByIds(lineSkuIds(order.lines), options);
  return { kind: "ok", order, channels: platformChannels(pools), manual: manualChannelIds(pools), codes };
}

export const NEXT_CHANNEL_INACTIVE: Text = {
  zh: "这个平台已停用，不能登记",
  en: "This platform is inactive. Nothing can be entered.",
};

/** 没有能登记的动作时的一句。 */
export function nothingToEnterText(order: NextOrderFacts): Text {
  if (order.stage === "cancelled") {
    return { zh: "这张单已取消，没有要登记的", en: "This order is cancelled. There is nothing to enter" };
  }
  if (hasAutoEvents(order)) {
    return {
      zh: "这张单由平台自动更新，没有要登记的",
      en: "The platform updates this order automatically. There is nothing to enter",
    };
  }
  return { zh: "这张单没有要登记的", en: "There is nothing to enter for this order" };
}

/** 读到订单之后显示什么：入口已停用与没有能登记的动作都不显示表单。 */
export type NextView =
  | { readonly kind: "form"; readonly actions: readonly NextAction[] }
  | { readonly kind: "inactive"; readonly text: Text }
  | { readonly kind: "nothing"; readonly text: Text };

export function nextView(order: OrderDetail, channels: readonly PlatformChannel[]): NextView {
  if (!channelActive(channels, order.channelId)) return { kind: "inactive", text: NEXT_CHANNEL_INACTIVE };
  const actions = nextActions(order);
  if (actions.length === 0) return { kind: "nothing", text: nothingToEnterText(order) };
  return { kind: "form", actions };
}

// --- 草稿：平台、订单号与各行从订单带出 ---

/** 取消按阶段就知道扣没扣过库存：已确认的扣过，未付款与待处理的没扣。 */
export function stageCancel(stage: string): CancelStage {
  return stage === "committed" ? "deducted" : "notDeducted";
}

/** 各行带出平台行 ID，件数都空着（不预填）。 */
export function nextDocument(order: Pick<OrderDetail, "stage" | "lines">): DocumentDraft {
  return {
    cancelStage: stageCancel(order.stage),
    cancelScope: "whole",
    documentId: "",
    noPlatformId: false,
    lines: order.lines.map((line, i) => ({ ...emptyDocLine(i + 1), lineId: line.platformLineId })),
  };
}

export function nextDraft(order: OrderDetail, action: NextAction): Draft {
  return {
    channelId: order.channelId,
    orderId: order.platformOrderId,
    action,
    lines: [emptyLine(1)],
    doc: nextDocument(order),
    platformTime: "",
  };
}

export interface NextState {
  readonly reg: RegisterState;
  /** 选过动作了；只有一个能登记的动作时打开就选好，别的时候不替管理员选。 */
  readonly picked: boolean;
}

export function openNext(order: OrderDetail, actions: readonly NextAction[], ids: IdSource = defaultIds): NextState {
  const reg = openRegister([], ids);
  return { reg: { ...reg, draft: nextDraft(order, actions[0] ?? "cancelled") }, picked: actions.length === 1 };
}

/** 选动作：换了动作就重新带出各行，件数、单据 ID 与发生时间清空。 */
export function pickNext(state: NextState, order: OrderDetail, action: NextAction, ids: IdSource = defaultIds): NextState {
  if (state.picked && state.reg.draft.action === action) return state;
  const reg = editDraft(state.reg, nextDraft(order, action), ids);
  return reg === state.reg ? state : { reg, picked: true };
}

export function editNext(state: NextState, change: (draft: Draft) => Draft, ids: IdSource = defaultIds): NextState {
  const reg = editDraft(state.reg, change(state.reg.draft), ids);
  return reg === state.reg ? state : { ...state, reg };
}

function nextLineFilled(line: DocLine): boolean {
  return [line.quantity, line.cancelledTotal, line.sellable, line.unsellable].some((value) => value.trim() !== "");
}

/** 填了内容：发生时间、单据 ID、勾了平台没有给 ID 或任何一行填了件数。带出的平台行 ID 与选的动作不算。 */
export function nextFilled(draft: Draft): boolean {
  const doc = draft.doc;
  return draft.platformTime.trim() !== "" || doc.documentId.trim() !== "" || doc.noPlatformId || doc.lines.some(nextLineFilled);
}

/** 登记下一步的 RegisterState 要不要问：在复核页也算填了。 */
export function nextLeaveAsk(state: NextState, succeeded: boolean): LeaveAsk | null {
  const reg = state.reg;
  return leaveAsk({ filled: reg.stage === "review" || nextFilled(reg.draft), submission: reg.submission, succeeded });
}

// --- 检查：空着的行不算，至少填一行，件数不超过这一行的件数 ---

export const ACTION_REQUIRED: Text = { zh: "请选发生了什么", en: "Choose what happened" };
export const NO_LINE_FILLED: Text = { zh: "至少填一行的件数", en: "Enter a quantity on at least one line" };

export function overLineText(quantity: number): Text {
  const n = units(quantity);
  return { zh: `不能超过这一行的件数 ${n.zh}`, en: `Cannot be more than the ${n.en} on this line` };
}

export function returnOverLineText(quantity: number): Text {
  const n = units(quantity);
  return {
    zh: `还能卖与不能卖相加不能超过这一行的件数 ${n.zh}`,
    en: `Sellable plus unsellable cannot be more than the ${n.en} on this line`,
  };
}

export interface NextErrors {
  readonly action: Text | null;
  /** 一行都没填。 */
  readonly noLines: Text | null;
  readonly platformTime: Text | null;
  /** 各行按 `draft.doc.lines` 的顺序；空着的行没有错误。待发货与整张单取消的行为空。 */
  readonly document: DocumentErrors;
}

/** 退货验收一格填了、另一格空着的算 0；别的不动。 */
function normalizedLine(action: DocumentAction, line: DocLine): DocLine {
  if (action !== "return_received") return line;
  const sellable = line.sellable.trim();
  const unsellable = line.unsellable.trim();
  if (sellable === "" && unsellable === "") return line;
  return { ...line, sellable: sellable === "" ? "0" : line.sellable, unsellable: unsellable === "" ? "0" : line.unsellable };
}

/** 进正文的那几行（填了件数的；退货验收空着的那一格换成 0）。 */
function filledDocument(action: DocumentAction, doc: DocumentDraft): DocumentDraft {
  return { ...doc, lines: doc.lines.filter(nextLineFilled).map((line) => normalizedLine(action, line)) };
}

/** 交运的件数、累计已取消、退货两格相加超过这一行的件数时标出来。 */
function overLine(action: DocumentAction, line: DocLine, quantity: number): Partial<DocLineErrors> {
  if (action === "shipped") {
    const shipped = parseRegisterQuantity(line.quantity);
    return shipped !== null && shipped > quantity ? { quantity: overLineText(quantity) } : {};
  }
  if (action === "return_received") {
    const sellable = parseReturnQuantity(line.sellable);
    const unsellable = parseReturnQuantity(line.unsellable);
    if (sellable === null || unsellable === null || sellable + unsellable <= quantity) return {};
    const text = returnOverLineText(quantity);
    return { sellable: text, unsellable: text };
  }
  const total = parseRegisterQuantity(line.cancelledTotal);
  return total !== null && total > quantity ? { cancelledTotal: overLineText(quantity) } : {};
}

function withExtra(own: DocLineErrors, extra: Partial<DocLineErrors>): DocLineErrors {
  return {
    lineId: own.lineId ?? extra.lineId ?? null,
    quantity: own.quantity ?? extra.quantity ?? null,
    cancelledTotal: own.cancelledTotal ?? extra.cancelledTotal ?? null,
    sellable: own.sellable ?? extra.sellable ?? null,
    unsellable: own.unsellable ?? extra.unsellable ?? null,
  };
}

const NO_DOCUMENT_ERRORS: DocumentErrors = { documentId: null, noPlatformId: null, lines: [] };

/** 全查一遍。`manualMode`：这个平台是人工模式（才能勾平台没有给 ID）。 */
export function nextErrors(state: NextState, order: OrderDetail, manualMode: boolean): NextErrors {
  const { draft } = state.reg;
  const action = draft.action;
  const platformTime = platformTimeUtc(draft.platformTime).kind === "invalid" ? PLATFORM_TIME_RANGE : null;
  const base = { action: state.picked ? null : ACTION_REQUIRED, platformTime };
  if (!state.picked || !isDocumentAction(action)) return { ...base, noLines: null, document: NO_DOCUMENT_ERRORS };
  const doc = draft.doc;
  const filled = filledDocument(action, doc);
  const checked = documentErrors(action, filled, manualMode);
  if (!hasDocLines(action, doc)) return { ...base, noLines: null, document: checked };
  let at = 0;
  const lines = doc.lines.map((line) => {
    if (!nextLineFilled(line)) return NO_DOC_LINE_ERRORS;
    const own = checked.lines[at] ?? NO_DOC_LINE_ERRORS;
    const normalized = filled.lines[at] ?? line;
    at += 1;
    const orderLine = order.lines.find((candidate) => candidate.platformLineId === line.lineId);
    return orderLine === undefined ? own : withExtra(own, overLine(action, normalized, orderLine.quantity));
  });
  return {
    ...base,
    noLines: filled.lines.length === 0 ? NO_LINE_FILLED : null,
    document: { ...checked, lines },
  };
}

export function hasNextErrors(errors: NextErrors): boolean {
  if (errors.action !== null || errors.noLines !== null || errors.platformTime !== null) return true;
  return hasDocumentErrors(errors.document);
}

/** 这个动作每行填的件数格子：已确认的取消两格，未付款与待处理的只取消几件一格（累计已取消）；整张单取消没有。 */
export function nextCountCells(action: DocumentAction, doc: DocumentDraft): readonly NextCountCell[] {
  if (!hasDocLines(action, doc)) return [];
  if (action === "shipped") return ["quantity"];
  if (action === "return_received") return ["sellable", "unsellable"];
  return doc.cancelStage === "notDeducted" ? ["cancelledTotal"] : ["quantity", "cancelledTotal"];
}

function cellError(cell: NextCountCell, text: Text): Partial<DocLineErrors> {
  switch (cell) {
    case "quantity":
      return { quantity: text };
    case "cancelledTotal":
      return { cancelledTotal: text };
    case "sellable":
      return { sellable: text };
    case "unsellable":
      return { unsellable: text };
  }
}

/** 表单上显示的单据字段错误：浏览器里的检查（点过下一步之后）加上 422 标在格子上的那一处。 */
export function shownNextDocumentErrors(state: NextState, errors: NextErrors | null): DocumentErrors | null {
  const problem = state.reg.formProblem;
  if (problem?.kind === "line") {
    const base = errors?.document ?? NO_DOCUMENT_ERRORS;
    const lines = state.reg.draft.doc.lines.map((_, i) => {
      const own = base.lines[i] ?? NO_DOC_LINE_ERRORS;
      return i === problem.index ? withExtra(own, cellError(problem.cell, problem.text)) : own;
    });
    return { ...base, lines };
  }
  const asDraft: DraftErrors | null =
    errors === null ? null : { channel: null, orderId: null, platformTime: null, lines: [], document: errors.document };
  return shownDocumentErrors(state.reg, asDraft);
}

/** 正文里各行的键对应的件数格。 */
const SERVER_LINE_CELLS: Readonly<Record<string, NextCountCell>> = {
  quantity: "quantity",
  cancelled_total: "cancelledTotal",
  sellable_quantity: "sellable",
  unsellable_quantity: "unsellable",
};

const LINE_CELL_FORMAT: Readonly<Record<NextCountCell, Text>> = {
  quantity: QUANTITY_FORMAT,
  cancelledTotal: QUANTITY_FORMAT,
  sellable: RETURN_QUANTITY_FORMAT,
  unsellable: RETURN_QUANTITY_FORMAT,
};

/** 单据 ID 与平台没有给 ID：表单上有这几格（有没有那一格由 documentFieldProblem 判）。 */
const NEXT_DOCUMENT_FIELDS: ReadonlySet<string> = new Set(["refund_id", "package_id", "return_id", "no_platform_id"]);

/**
 * 登记下一步的 422 回到表单的哪里（平台、订单号与平台行 ID 都是带出的，不能改）：
 * - 只带 channel_id 的（入口已停用）与没有 details.field 的为 null，留在复核页照那里的文字写；
 * - 单据 ID 与平台没有给 ID 照 documentFieldProblem；
 * - `payload.lines[i].<件数>`：i 按正文里的行（只有填了的行），换回 `draft.doc.lines` 里第 i 个填了的行，这张表单有那一格才标在那一格；
 * - 别的（channel_id、platform_order_id、平台行 ID、payload、lines 与认不得的）都是这张表单没有的一格：订单刚有变化。
 */
export function nextFieldProblem(error: ApiError, draft: Draft, requestId: string | null): FormProblem | null {
  if (error.code !== "INVALID_REQUEST" || !isRecord(error.details) || isChannelInactive(error)) return null;
  const field = error.details.field;
  if (!isText(field)) return null;
  if (NEXT_DOCUMENT_FIELDS.has(field)) return documentFieldProblem(error, draft, requestId);
  const mismatch: FormProblem = { kind: "mismatch", requestId };
  const match = /^payload\.lines\[(\d+)\]\.([a-z_]+)$/.exec(field);
  if (match === null || !isDocumentAction(draft.action)) return mismatch;
  const key = match[2] ?? "";
  const cell = Object.hasOwn(SERVER_LINE_CELLS, key) ? SERVER_LINE_CELLS[key] : undefined;
  if (cell === undefined || !nextCountCells(draft.action, draft.doc).includes(cell)) return mismatch;
  const filled = draft.doc.lines.flatMap((line, index) => (nextLineFilled(line) ? [index] : []));
  const index = filled[Number(match[1])];
  if (index === undefined) return mismatch;
  return { kind: "line", index, cell, text: LINE_CELL_FORMAT[cell], requestId };
}

/** 登记下一步得到一次回答：422 先按这张表单归类（nextFieldProblem），回到表单；别的同 answered。 */
export function answeredNext(state: NextState, answer: Answer, ids: IdSource = defaultIds): NextState {
  const reg = state.reg;
  const problem = answer.kind === "business" ? nextFieldProblem(answer.error, reg.draft, answer.requestId) : null;
  if (problem === null) return { ...state, reg: answered(reg, answer, ids) };
  return {
    ...state,
    reg: {
      ...reg,
      submission: receive(reg.submission, answer, ids),
      stage: "form",
      showErrors: true,
      prepared: null,
      rejection: null,
      formProblem: problem,
      duplicate: null,
      duplicateChecked: false,
    },
  };
}

export type NextPrepareResult =
  | { readonly kind: "invalid"; readonly errors: NextErrors }
  | { readonly kind: "ready"; readonly prepared: Prepared };

/** 检查通过才拼正文：平台与订单号取带出的；空着的行不进正文；退货验收空着的那一格是 0。 */
export function prepareNext(state: NextState, order: OrderDetail, manualMode: boolean): NextPrepareResult {
  const errors = nextErrors(state, order, manualMode);
  if (hasNextErrors(errors)) return { kind: "invalid", errors };
  const { draft } = state.reg;
  const time = platformTimeUtc(draft.platformTime);
  const timeKey = time.kind === "ok" ? { platform_time: time.utc } : {};
  const base = { channel_id: draft.channelId, platform_order_id: draft.orderId };
  if (!isDocumentAction(draft.action)) {
    const body: RegisterBody = { ...base, action: draft.action, payload: { ...timeKey } };
    return { kind: "ready", prepared: { body, lines: [], doc: null } };
  }
  const doc = documentPayload(draft.action, filledDocument(draft.action, draft.doc), manualMode);
  const body: RegisterBody = {
    ...base,
    action: draft.action,
    payload: { ...doc.payload, ...timeKey },
    ...(doc.noPlatformId ? { no_platform_id: true as const } : {}),
  };
  return { kind: "ready", prepared: { body, lines: [], doc: doc.review } };
}

/** 点下一步：有一处不对就留在表单上、全部标出来；都对才进复核。 */
export function nextToReview(state: NextState, order: OrderDetail, manualMode: boolean): NextState {
  const reg = state.reg;
  if (reg.stage !== "form") return state;
  const result = prepareNext(state, order, manualMode);
  if (result.kind === "invalid") return { ...state, reg: { ...reg, showErrors: true } };
  return {
    ...state,
    reg: {
      ...reg,
      stage: "review",
      prepared: result.prepared,
      rejection: null,
      formProblem: null,
      duplicate: null,
      duplicateChecked: false,
    },
  };
}

/** 422 指到这张表单没有的一格：订单刚有变化。 */
export const ORDER_CHANGED_TEXT: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "没有登记：这张单刚有变化", en: "Not entered: this order has just changed" },
  detail: {
    zh: "重新读取订单，看清现在到了哪一步再登记。",
    en: "Reload the order to see where it is now, then enter again.",
  },
};

export const RELOAD_CLEARS: Text = {
  zh: "重新读取订单会清空填的内容。",
  en: "Reloading the order clears what you entered.",
};
