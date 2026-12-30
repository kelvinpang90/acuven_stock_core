// 人工登记（docs/ADMIN_FRONTEND.md 第 2.4 节；PLATFORM_CHANNELS 第 6.2 节第 2、4 条；契约 §5.10 后台的人工操作）：
// 一次登记一个动作，先复核再提交（CORE-TASK-106 的 POST platform-orders/events）。平台取 GET pools 里启用中的 platform 入口，
// 平台商品取 GET listings?channel_id=&status=active（全部读完），SKU 编码按 ids 读。本任务只有新订单与待发货两个动作，
// 取消、交运与退货验收由 CORE-TASK-179 加，从订单详情进来的登记下一步由 CORE-TASK-180 加。
// 草稿、浏览器里的检查、正文（payload 照 app/domain/platform_events.py 的 parse_payload）、复核与提交键、回答的归类、
// 登记成功后带到订单详情的提示、离开前要不要问都是导出的纯函数或模块变量（manualEvents.test.ts），页面只接线。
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
  platformOrderHref,
  platformOrdersHref,
  resultCodeView,
} from "./platformOrders";
import { currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import { POOLS_PATH, baseFailure, readPools, type ReadFailure } from "./stock";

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

/** 本任务的两个动作；另三个由 CORE-TASK-179 加。 */
export const REGISTER_ACTIONS = ["created", "ready_to_ship"] as const;
export type RegisterAction = (typeof REGISTER_ACTIONS)[number];

export const ACTION_HINTS: Readonly<Record<RegisterAction, Text>> = {
  created: { zh: "平台上刚出现的单", en: "Just placed on the platform" },
  ready_to_ship: { zh: "已付款，要扣库存", en: "Paid. Deducts stock" },
};

export function isRegisterAction(value: string): value is RegisterAction {
  return (REGISTER_ACTIONS as readonly string[]).includes(value);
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
  /** 新订单的行；待发货不用。 */
  readonly lines: readonly DraftLine[];
  /** `datetime-local` 的值（按 UTC+8 理解）；没填为空串。 */
  readonly platformTime: string;
}

/** 新订单一次最多 100 行。 */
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
    platformTime: "",
  };
}

/** 换动作：保留平台与订单号，别的清空。 */
export function withAction(draft: Draft, action: RegisterAction): Draft {
  if (action === draft.action) return draft;
  return { channelId: draft.channelId, orderId: draft.orderId, action, lines: [emptyLine(1)], platformTime: "" };
}

/** 换平台：清空选好的平台商品（自己填的 ID 留着）。 */
export function withChannel(draft: Draft, channelId: string): Draft {
  if (channelId === draft.channelId) return draft;
  const lines = draft.lines.map((line) =>
    line.listing === "" || line.listing === OWN_IDS ? line : { ...line, listing: "" },
  );
  return { ...draft, channelId, lines };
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

/** 填了内容：订单号、发生时间或任何一行有东西。平台与动作是预选的，不算。 */
export function draftFilled(draft: Draft): boolean {
  if (draft.orderId.trim() !== "" || draft.platformTime.trim() !== "") return true;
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

export interface DraftErrors {
  readonly channel: Text | null;
  readonly orderId: Text | null;
  readonly platformTime: Text | null;
  /** 按 `draft.lines` 的顺序；待发货为空。 */
  readonly lines: readonly LineErrors[];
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

/** 全查一遍：每一处的错误都标出来。`choices` 是这个平台的下拉。 */
export function draftErrors(
  draft: Draft,
  channels: readonly PlatformChannel[],
  choices: readonly ListingChoice[],
): DraftErrors {
  const channelOk = linkableChannels(channels).some((channel) => channel.channelId === draft.channelId);
  const lines =
    draft.action === "created" ? draft.lines.map((line, i) => lineErrors(line, i, draft.lines, choices)) : [];
  return {
    channel: channelOk ? null : CHANNEL_REQUIRED,
    orderId: idError(idProblem(draft.orderId), ORDER_ID_REQUIRED),
    platformTime: platformTimeUtc(draft.platformTime).kind === "invalid" ?PLATFORM_TIME_RANGE : null,
    lines,
  };
}

export function hasDraftErrors(errors: DraftErrors): boolean {
  if (errors.channel !== null || errors.orderId !== null || errors.platformTime !== null) return true;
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

/** 新订单：`lines` 必填、`platform_time` 可选；待发货只有可选的 `platform_time`。没填的不带键。 */
export type RegisterPayload =
  | { readonly lines: readonly CreatedLinePayload[]; readonly platform_time?: string }
  | { readonly platform_time?: string };

export interface RegisterBody {
  readonly channel_id: string;
  readonly platform_order_id: string;
  readonly action: RegisterAction;
  readonly payload: RegisterPayload;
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
  readonly lines: readonly ReviewLine[];
}

export type PrepareResult =
  | { readonly kind: "invalid"; readonly errors: DraftErrors }
  | { readonly kind: "ready"; readonly prepared: Prepared };

/** 检查通过才拼正文：订单号与行里的 ID 去首尾空白；选的平台商品用它原来的两个 ID。 */
export function prepareDraft(
  draft: Draft,
  channels: readonly PlatformChannel[],
  choices: readonly ListingChoice[],
): PrepareResult {
  const errors = draftErrors(draft, channels, choices);
  if (hasDraftErrors(errors)) return { kind: "invalid", errors };
  const time = platformTimeUtc(draft.platformTime);
  const timeKey = time.kind === "ok" ? { platform_time: time.utc } : {};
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
  return {
    kind: "ready",
    prepared: {
      body: { channel_id: draft.channelId, platform_order_id: draft.orderId.trim(), action: draft.action, payload },
      lines,
    },
  };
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
  return { kind: "ok", channels, listings, codes };
}

// ======================================================================================
// 复核与提交键
// ======================================================================================

/** 结果未知时只许同键重试，没有放弃（第 4.3 节）。 */
export const REGISTER_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: true };

export type RegisterStage = "form" | "review";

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
}

export function openRegister(channels: readonly PlatformChannel[], ids: IdSource = defaultIds): RegisterState {
  return {
    draft: emptyDraft(channels),
    stage: "form",
    showErrors: false,
    prepared: null,
    submission: open(REGISTER_SUBMISSION, ids),
    rejection: null,
  };
}

/** 改了表单：只在表单上能改；键发出过（确定没有生效、会话类拒绝之后）换新键。 */
export function editDraft(state: RegisterState, draft: Draft, ids: IdSource = defaultIds): RegisterState {
  if (state.stage !== "form" || isLocked(state.submission)) return state;
  return { ...state, draft, submission: edit(state.submission, ids), rejection: null };
}

/** 点下一步：有一处不对就留在表单上、全部标出来；都对才进复核。 */
export function toReview(
  state: RegisterState,
  channels: readonly PlatformChannel[],
  choices: readonly ListingChoice[],
): RegisterState {
  if (state.stage !== "form") return state;
  const result = prepareDraft(state.draft, channels, choices);
  if (result.kind === "invalid") return { ...state, showErrors: true };
  return { ...state, stage: "review", prepared: result.prepared, rejection: null };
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

/** 返回修改：提交键不变；在路上与结果未知时不动。 */
export function backToForm(state: RegisterState): RegisterState {
  if (state.stage !== "review" || isLocked(state.submission)) return state;
  return { ...state, stage: "form", prepared: null, rejection: null };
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

/** 发出（或同键重发）这次提交；请求用 `submission.key`，正文用 `prepared.body`。不能发为 null。 */
export function startSubmit(state: RegisterState): RegisterState | null {
  const phase = state.submission.phase;
  if (state.stage !== "review" || state.prepared === null || phase === "submitting") return null;
  return { ...state, submission: submit(state.submission), rejection: null };
}

/** 得到一次回答：成功与确定的业务结果换新键（lib/submission.ts）；被拒的写一句，内容不丢。 */
export function answered(state: RegisterState, answer: Answer, ids: IdSource = defaultIds): RegisterState {
  const submission = receive(state.submission, answer, ids);
  const action = state.prepared?.body.action ?? state.draft.action;
  return { ...state, submission, rejection: registerRejection(answer, action) };
}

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
};

/** 已登记的是什么：新订单另写几行共几件。 */
function enteredWhat(body: RegisterBody): Text {
  const action = actionInSentence(body.action);
  const payload = body.payload;
  if (!("lines" in payload)) return action;
  const total = payload.lines.reduce((sum, line) => sum + line.quantity, 0);
  const count = lineCount(payload.lines.length);
  const qty = units(total);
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
