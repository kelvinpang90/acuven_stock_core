// 配额页“两个平台现在的情况”（docs/ADMIN_FRONTEND.md 0.10 第 2.2 节“SKU 详情与配额”一行，第 4.1–4.4 节；契约 §3.2 的
// 人工确认与读回待核对；PLATFORM_CHANNELS 第 4、5 节与第 6.2 节第 4 条）：每个平台入口一栏，写配额、上次确认或最近写过去与
// 最近读到；人工模式待生效时确认已生效（POST channel-allocations/confirm-manual-quota，CORE-TASK-154），待核对时解除
// （POST channel-allocations/clear-review-hold，CORE-TASK-152）。数取总览这一格（api/stock.ts 解析），模式只看 GET pools 的
// connection_mode：没授权过的平台也是人工模式；为空写还没有连接、不给按钮。
// 每一栏显示什么、给哪个按钮，两种正文，回答的归类与每个平台各自的提交状态都是导出的纯函数（skuPlatform.test.ts），
// 组件只接线。文字返回中英两份（Text），不返回选好语言的字符串。

import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { request, type Answer, type ApiError } from "../lib/request";
import {
  abandon,
  canAbandon,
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
import { formatMyt } from "../lib/time";
import { currentSession, type CallOptions } from "./session";
import {
  modeLabel,
  parseQuantity,
  platformName,
  reasonProblem,
  reasonProblemText,
  type ChannelCell,
  type ChannelColumn,
  type LastRead,
  type ReasonProblem,
} from "./stock";

export const CONFIRM_MANUAL_QUOTA_PATH = "/api/v1/admin/channel-allocations/confirm-manual-quota";
export const CLEAR_REVIEW_HOLD_PATH = "/api/v1/admin/channel-allocations/clear-review-hold";

// 取值以 app/domain/allocations.py 与 app/platforms/base.py、app/services/platform_publish.py 为准。
const MANUAL = "manual";
const AUTO = "auto";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shownTime(raw: string): string {
  return formatMyt(raw) ?? raw;
}

// ======================================================================================
// 最近写过去的结果、最近读到的数
// ======================================================================================

export type Tone = "success" | "info" | "warning" | "error" | "neutral";

export interface ToneText {
  readonly tone: Tone;
  readonly text: Text;
}

const PUBLISH_RESULTS: Readonly<Record<string, ToneText>> = {
  confirmed: { tone: "success", text: { zh: "写成了", en: "Sent" } },
  failed: { tone: "error", text: { zh: "没写成", en: "Not sent" } },
  unknown: { tone: "warning", text: { zh: "不知道写成没有", en: "Unknown" } },
  unsupported: { tone: "warning", text: { zh: "平台不支持", en: "Not supported" } },
  platform_controlled: { tone: "info", text: { zh: "平台自己管", en: "Platform-managed" } },
};

/** 最近写过去的结果（视觉稿 OpsStates 的表）：failed 附平台的错误码；认不得的照原文。 */
export function publishResultText(result: string, errorCode: string | null): ToneText {
  const known = Object.hasOwn(PUBLISH_RESULTS, result) ? PUBLISH_RESULTS[result] : undefined;
  if (known === undefined) return { tone: "neutral", text: { zh: result, en: result } };
  if (result === "failed" && errorCode !== null) {
    return { tone: known.tone, text: { zh: `${known.text.zh} ${errorCode}`, en: `${known.text.en} ${errorCode}` } };
  }
  return known;
}

/** 平台回答的数：写过去的数下面另起一行。 */
export function platformAnsweredText(quantity: number): Text {
  return { zh: `平台回答 ${String(quantity)}`, en: `Platform reported ${String(quantity)}` };
}

/** 最近读到的数；读回有记录而数为空的当作没读到（为 null）。 */
export function readQuantity(read: LastRead | null): number | null {
  return read?.platformQuantity ?? null;
}

/** 读到的数与页面上现在的配额不等（不用读回里的 target_quantity）；没读到数不比。 */
export function readDiffers(read: LastRead | null, quota: number): boolean {
  const quantity = readQuantity(read);
  return quantity !== null && quantity !== quota;
}

// ======================================================================================
// 每一栏显示什么、给哪个按钮
// ======================================================================================

export const PANEL_TITLE: Text = { zh: "两个平台现在的情况", en: "Current state on each platform" };
export const ALL_TIMES_MYT: Text = { zh: "时间都是 UTC+8", en: "All times are UTC+8" };
export const NOT_CONNECTED: Text = { zh: "还没有连接", en: "Not connected" };

export const FIGURE_NAMES = {
  quota: { zh: "配额", en: "Quota" },
  confirmed: { zh: "上次确认", en: "Last confirmed" },
  published: { zh: "最近写过去", en: "Last sent" },
  read: { zh: "最近读到", en: "Last read" },
} as const satisfies Record<string, Text>;

export const NEVER_CONFIRMED: Text = { zh: "还没确认过", en: "Never confirmed" };
export const NEVER_SENT: Text = { zh: "还没写过", en: "Never sent" };
export const NEVER_READ: Text = { zh: "还没读过", en: "Never read" };
export const MANUAL_NOT_READ: Text = { zh: "人工模式不读", en: "Not read in manual mode" };
export const DIFFERS_FROM_QUOTA: Text = { zh: "和配额不一样", en: "Differs from quota" };

export const AWAITING_BADGE: ToneText = { tone: "warning", text: { zh: "待生效", en: "Awaiting confirmation" } };
export const CONFIRMED_BADGE: ToneText = { tone: "success", text: { zh: "已生效", en: "Confirmed" } };
export const REVIEW_BADGE: ToneText = { tone: "error", text: { zh: "待核对", en: "Under review" } };

export interface PublishView {
  readonly target: number;
  readonly at: string;
  readonly result: ToneText;
  /** 平台回答的数不为空、且与目标数不等时才有。 */
  readonly answered: number | null;
}

export interface ReadView {
  /** 没读到数为 null（写减号）。 */
  readonly quantity: number | null;
  readonly at: string;
  readonly differs: boolean;
}

export type CardBody =
  /** 没有连接（或认不得的模式）：只写配额。 */
  | { readonly kind: "none" }
  | { readonly kind: "manual"; readonly confirmedQuantity: number | null; readonly confirmedAt: string | null }
  /** 没有记录为 null：写减号与还没写过、还没读过。 */
  | { readonly kind: "auto"; readonly publish: PublishView | null; readonly read: ReadView | null };

/** 确认已生效要的；页面拼正文时带上。 */
export interface ConfirmRequest {
  readonly channelId: string;
  readonly skuId: string;
  readonly quota: number;
  readonly name: Text;
}

/** 解除待核对要的；`reviewSince` 是服务端原文，原样带回。 */
export interface ReleaseRequest {
  readonly channelId: string;
  readonly skuId: string;
  readonly reviewSince: string;
  readonly name: Text;
  readonly quota: number;
  /** 自动模式：解除后恢复写入，那边的数会被改成现在的配额。人工模式不写这句。 */
  readonly resumes: boolean;
  /** 最近读到的数；没有为 null。 */
  readonly readQuantity: number | null;
}

export interface CardView {
  readonly channelId: string;
  readonly name: Text;
  /** 平台名后面的灰字：人工模式、自动模式、还没有连接，认不得的照原文。 */
  readonly mode: Text;
  readonly quota: number;
  readonly badges: readonly ToneText[];
  readonly body: CardBody;
  /** 人工模式且待生效：黄条与确认的一栏；别的为 null。 */
  readonly confirm: ConfirmRequest | null;
  /** 待核对（有连接）：红条的说明；别的为 null。 */
  readonly hold: Text | null;
  /** 待核对且有 `review_since`：给解除待核对。 */
  readonly release: ReleaseRequest | null;
}

/** 待核对的红条标题。 */
export const HOLD_TITLE: Text = { zh: "平台上的数和这里对不上", en: "Platform stock does not match" };

/** 待核对的红条说明：从什么时候起不再往这个平台写这个 SKU。 */
export function holdText(name: Text, reviewSince: string | null): Text {
  if (reviewSince === null) {
    return {
      zh: `不再往 ${name.zh} 写这个 SKU。查清楚再解除。`,
      en: `Updates of this SKU to ${name.en} have stopped. Find the cause before you release it.`,
    };
  }
  const time = shownTime(reviewSince);
  return {
    zh: `${time}（UTC+8）起，不再往 ${name.zh} 写这个 SKU。查清楚再解除。`,
    en: `Updates of this SKU to ${name.en} stopped at ${time} (UTC+8). Find the cause before you release it.`,
  };
}

function cardBody(mode: string | null, cell: ChannelCell): CardBody {
  if (mode === MANUAL) {
    return { kind: "manual", confirmedQuantity: cell.manualConfirmedQuota, confirmedAt: cell.manualConfirmedAt };
  }
  if (mode !== AUTO) return { kind: "none" };
  const publish = cell.lastPublish;
  const read = cell.lastRead;
  return {
    kind: "auto",
    publish:
      publish === null
        ? null
        : {
            target: publish.targetQuantity,
            at: publish.publishedAt,
            result: publishResultText(publish.result, publish.errorCode),
            answered:
              publish.platformQuantity !== null && publish.platformQuantity !== publish.targetQuantity
                ? publish.platformQuantity
                : null,
          },
    read: read === null ? null : { quantity: readQuantity(read), at: read.readAt, differs: readDiffers(read, cell.quota) },
  };
}

/**
 * 一个平台入口这一栏。模式只看 `column.mode`（GET pools 的 connection_mode）：人工模式待生效给确认已生效，已确认过
 * （且不待生效）标已生效；有连接而待核对给解除（人工模式也给，只是不写会恢复写入）；为空写还没有连接、不给按钮。
 */
export function cardView(column: ChannelColumn, cell: ChannelCell, skuId: string): CardView {
  const mode = column.mode;
  const name = platformName(column.platform);
  const connected = mode === MANUAL || mode === AUTO;
  const badges: ToneText[] = [];
  if (mode === MANUAL && cell.awaiting) badges.push(AWAITING_BADGE);
  if (mode === MANUAL && !cell.awaiting && cell.manualConfirmedQuota !== null) badges.push(CONFIRMED_BADGE);
  if (cell.reviewHold) badges.push(REVIEW_BADGE);

  const confirm: ConfirmRequest | null =
    mode === MANUAL && cell.awaiting ? { channelId: cell.channelId, skuId, quota: cell.quota, name } : null;
  const onHold = connected && cell.reviewHold;
  const release: ReleaseRequest | null =
    onHold && cell.reviewSince !== null
      ? {
          channelId: cell.channelId,
          skuId,
          reviewSince: cell.reviewSince,
          name,
          quota: cell.quota,
          resumes: mode === AUTO,
          readQuantity: readQuantity(cell.lastRead),
        }
      : null;

  return {
    channelId: cell.channelId,
    name,
    mode: modeLabel(mode) ?? NOT_CONNECTED,
    quota: cell.quota,
    badges,
    body: cardBody(mode, cell),
    confirm,
    hold: onHold ? holdText(name, cell.reviewSince) : null,
    release,
  };
}

// ======================================================================================
// 确认已生效：0 到配额的整数，没有原因
// ======================================================================================

export const AWAITING_TITLE: Text = {
  zh: "配额改过，还没确认卖家后台也改了",
  en: "Quota changed, Seller Centre not confirmed yet",
};

export function awaitingText(quota: number): Text {
  return {
    zh: `先去卖家后台把库存改成 ${String(quota)}，再在这里确认。`,
    en: `Set the stock to ${String(quota)} in Seller Centre, then confirm here.`,
  };
}

export const CONFIRM_LABEL: Text = { zh: "卖家后台现在是", en: "Seller Centre shows" };
export const CONFIRM_BUTTON: Text = { zh: "确认已生效", en: "Confirm" };
export const CONFIRMING: Text = { zh: "正在确认…", en: "Confirming…" };

export function confirmHint(quota: number): Text {
  return {
    zh: `比 ${String(quota)} 少也可以填；不能比 ${String(quota)} 多。`,
    en: `You can enter less than ${String(quota)}, but not more.`,
  };
}

export type QuantityProblem = "format" | "exceeds";

/** 卖家后台的数：0 到配额的整数；合格为 null。 */
export function quantityProblem(raw: string, quota: number): QuantityProblem | null {
  const value = parseQuantity(raw);
  if (value === null) return "format";
  return value > quota ? "exceeds" : null;
}

export function quantityProblemText(problem: QuantityProblem, quota: number): Text {
  if (problem === "exceeds") {
    return { zh: `不能比配额 ${String(quota)} 多`, en: `Cannot be more than the quota of ${String(quota)}` };
  }
  return { zh: `要是 0 到 ${String(quota)} 的整数`, en: `Enter a whole number from 0 to ${String(quota)}.` };
}

/** `POST channel-allocations/confirm-manual-quota` 的正文。 */
export interface ConfirmBody {
  readonly channel_id: string;
  readonly sku_id: string;
  readonly manual_confirmed_quota: number;
}

export type ConfirmBodyResult =
  | { readonly kind: "invalid"; readonly problem: QuantityProblem }
  | { readonly kind: "ready"; readonly body: ConfirmBody };

/** 拼正文；填得不对不发请求。 */
export function buildConfirmBody(request: ConfirmRequest, raw: string): ConfirmBodyResult {
  const problem = quantityProblem(raw, request.quota);
  const value = parseQuantity(raw);
  if (problem !== null || value === null) return { kind: "invalid", problem: problem ?? "format" };
  return { kind: "ready", body: { channel_id: request.channelId, sku_id: request.skuId, manual_confirmed_quota: value } };
}

// ======================================================================================
// 解除待核对：对话框里填原因
// ======================================================================================

export const RELEASE_BUTTON: Text = { zh: "解除待核对", en: "Release hold" };

export interface ReleaseDialogText {
  readonly title: Text;
  readonly body: Text;
  readonly cancel: Text;
  readonly confirm: Text;
  readonly busy: Text;
}

/** 对话框的文字：自动模式写解除后恢复写入、那边的数会被改成现在的配额；有读到的数时写出它。 */
export function releaseDialogText(request: ReleaseRequest): ReleaseDialogText {
  const { name, readQuantity: read } = request;
  const quota = String(request.quota);
  let body: Text;
  if (request.resumes) {
    body =
      read === null
        ? {
            zh: `解除之后，恢复往 ${name.zh} 写这个 SKU，那边的数会被改成 ${quota}。先去卖家后台看清楚。`,
            en: `Updates of this SKU to ${name.en} resume, and the stock there becomes ${quota}. First check in Seller Centre.`,
          }
        : {
            zh: `解除之后，恢复往 ${name.zh} 写这个 SKU，那边的 ${String(read)} 会被改成 ${quota}。先去卖家后台看清楚，为什么是 ${String(read)}。`,
            en: `Updates of this SKU to ${name.en} resume, and the ${String(read)} there becomes ${quota}. First check in Seller Centre why it is ${String(read)}.`,
          };
  } else {
    body =
      read === null
        ? {
            zh: `解除之后，这个 SKU 在 ${name.zh} 上不再标待核对。先去卖家后台看清楚。`,
            en: `This SKU will no longer be under review on ${name.en}. First check in Seller Centre.`,
          }
        : {
            zh: `解除之后，这个 SKU 在 ${name.zh} 上不再标待核对。先去卖家后台看清楚，为什么是 ${String(read)}。`,
            en: `This SKU will no longer be under review on ${name.en}. First check in Seller Centre why it is ${String(read)}.`,
          };
  }
  return {
    title: { zh: `解除 ${name.zh} 的待核对？`, en: `Release the hold on ${name.en}?` },
    body,
    cancel: { zh: "先不解除", en: "Keep hold" },
    confirm: { zh: "确认解除", en: "Release hold" },
    busy: { zh: "正在解除…", en: "Releasing…" },
  };
}

/** `POST channel-allocations/clear-review-hold` 的正文。 */
export interface ReleaseBody {
  readonly channel_id: string;
  readonly sku_id: string;
  /** `review_since` 的服务端原文，不改写。 */
  readonly expected_review_since: string;
  readonly reason: string;
}

export type ReleaseBodyResult =
  | { readonly kind: "invalid"; readonly problem: ReasonProblem }
  | { readonly kind: "ready"; readonly body: ReleaseBody };

/** 原因规则同 api/stock.ts 的 reasonProblem；不合格不发请求。 */
export function buildReleaseBody(request: ReleaseRequest, reason: string): ReleaseBodyResult {
  const problem = reasonProblem(reason);
  if (problem !== null) return { kind: "invalid", problem };
  return {
    kind: "ready",
    body: {
      channel_id: request.channelId,
      sku_id: request.skuId,
      expected_review_since: request.reviewSince,
      reason: reason.trim(),
    },
  };
}

// ======================================================================================
// 回答的归类
// ======================================================================================

export type OpAction = "confirm" | "release";

export type SentOp =
  | { readonly action: "confirm"; readonly name: Text; readonly body: ConfirmBody }
  | { readonly action: "release"; readonly name: Text; readonly body: ReleaseBody };

/** 一栏上面的提示；`replayed` 为真时另写这次提交之前已成功。 */
export interface OpNotice {
  readonly tone: "success" | "info" | "warning" | "error";
  readonly title: Text;
  readonly detail: Text | null;
  readonly requestId: string | null;
  readonly replayed: boolean;
}

const RELOADED: Text = { zh: "页面已重新读取。", en: "The page has been reloaded." };

export const RELEASED_TITLE: Text = { zh: "已解除待核对", en: "Hold released" };

export function confirmedTitle(name: Text, quantity: number): Text {
  return {
    zh: `已记下：${name.zh} 卖家后台是 ${String(quantity)}`,
    en: `Saved: ${name.en} Seller Centre shows ${String(quantity)}`,
  };
}

export const NOT_MANUAL_TITLE: Text = {
  zh: "这个平台现在不是人工模式，不用确认",
  en: "This platform is not in manual mode now. No confirmation needed",
};
export const NO_ALLOCATION_TITLE: Text = {
  zh: "这个平台上还没有分过配额，不用确认",
  en: "No quota has been allocated on this platform yet. No confirmation needed",
};
export const NOT_ON_HOLD_TITLE: Text = { zh: "已经不是待核对了", en: "No longer on hold" };
export const NOT_ON_HOLD_DETAIL: Text = {
  zh: "可能是别人刚解除的，页面已重新读取。",
  en: "Someone else may have just released it. The page has been reloaded.",
};
export const REVIEW_CHANGED_TITLE: Text = { zh: "刚刚又对不上了一次", en: "It just mismatched again" };

export function exceedsTitle(quota: number | null): Text {
  if (quota === null) {
    return { zh: "配额刚被改过，这次没有记下", en: "The quota was just changed. This was not saved" };
  }
  return {
    zh: `配额刚被改成 ${String(quota)}，这次没有记下`,
    en: `The quota was just changed to ${String(quota)}. This was not saved`,
  };
}

export function exceedsDetail(quota: number | null): Text {
  if (quota === null) return RELOADED;
  return {
    zh: `先去卖家后台把库存改成 ${String(quota)}，再确认。`,
    en: `Set the stock to ${String(quota)} in Seller Centre, then confirm.`,
  };
}

export function reviewChangedDetail(reviewSince: string | null): Text {
  const tail: Text = {
    zh: "页面已重新读取，看过新的数再解除。",
    en: "The page has been reloaded. Check the new numbers before releasing.",
  };
  if (reviewSince === null) return tail;
  const time = shownTime(reviewSince);
  return {
    zh: `新的时间是 ${time}（UTC+8）。${tail.zh}`,
    en: `The new time is ${time} (UTC+8). ${tail.en}`,
  };
}

/** 409 STATE_CONFLICT 的 `details.reason`；别的为 null。 */
function conflictReason(answer: Answer): { readonly reason: string; readonly details: Record<string, unknown> } | null {
  if (answer.kind !== "business" || answer.error.code !== "STATE_CONFLICT") return null;
  const details = answer.error.details;
  if (!isRecord(details) || typeof details.reason !== "string") return null;
  return { reason: details.reason, details };
}

const CONFIRM_REASONS: readonly string[] = ["exceeds_quota", "not_manual", "no_allocation"];
const RELEASE_REASONS: readonly string[] = ["review_changed", "not_on_hold"];

/** 这次被拒是这个操作认得的 STATE_CONFLICT：写明原因并重读。 */
export function isKnownConflict(answer: Answer, action: OpAction): boolean {
  const conflict = conflictReason(answer);
  if (conflict === null) return false;
  return (action === "confirm" ? CONFIRM_REASONS : RELEASE_REASONS).includes(conflict.reason);
}

function rawDetail(error: ApiError): Text {
  const raw = error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`;
  return { zh: raw, en: raw };
}

function notice(
  tone: OpNotice["tone"],
  title: Text,
  detail: Text | null,
  requestId: string | null,
  replayed = false,
): OpNotice {
  return { tone, title, detail, requestId, replayed };
}

/** 得到一次回答之后这一栏上面写什么；进行中与结果未知看提交键的阶段，这里为 null。 */
export function opNotice(answer: Answer, sent: SentOp): OpNotice | null {
  switch (answer.kind) {
    case "success": {
      const title =
        sent.action === "confirm" ? confirmedTitle(sent.name, sent.body.manual_confirmed_quota) : RELEASED_TITLE;
      return notice("success", title, null, null, answer.replayed);
    }
    case "business": {
      const { error, requestId } = answer;
      const conflict = isKnownConflict(answer, sent.action) ? conflictReason(answer) : null;
      if (conflict !== null) {
        switch (conflict.reason) {
          case "exceeds_quota": {
            const quota = conflict.details.quota;
            const value = typeof quota === "number" && Number.isInteger(quota) ? quota : null;
            return notice("warning", exceedsTitle(value), exceedsDetail(value), requestId);
          }
          case "not_manual":
            return notice("info", NOT_MANUAL_TITLE, RELOADED, requestId);
          case "no_allocation":
            return notice("info", NO_ALLOCATION_TITLE, RELOADED, requestId);
          case "review_changed": {
            const since = conflict.details.review_since;
            return notice(
              "warning",
              REVIEW_CHANGED_TITLE,
              reviewChangedDetail(typeof since === "string" && since !== "" ? since : null),
              requestId,
            );
          }
          default:
            return notice("info", NOT_ON_HOLD_TITLE, NOT_ON_HOLD_DETAIL, requestId);
        }
      }
      if (error.code === "INVALID_REQUEST") return notice("error", errorText(error.code), rawDetail(error), requestId);
      return notice("error", errorText(error.code), null, requestId);
    }
    case "notApplied":
      return notice("error", errorText(answer.code), null, answer.requestId);
    case "session":
      return notice("error", errorText(answer.status === 401 ? "not_authenticated" : answer.detail), null, answer.requestId);
    case "inProgress":
    case "unknown":
      return null;
  }
}

// ======================================================================================
// 每个平台各自的提交状态：确认与解除共用一个提交键状态机，两个平台互不影响
// ======================================================================================

/** 结果未知时可以用同一提交重试，也可以放弃（第 4.3 节）；没有业务引用。 */
export const PLATFORM_OP_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };

export interface ChannelOps {
  readonly submission: SubmissionState;
  /** 最近在做的是确认还是解除；换了的键发出过就换新键。 */
  readonly action: OpAction;
  /** 卖家后台的数；没动过为 null，显示现在的配额（重读后跟着新的配额）。 */
  readonly quantity: string | null;
  /** 解除对话框里填的原因。 */
  readonly reason: string;
  /** 点过确认而格式不对：字段下面标着，改对就消失（超过配额的随时标）。 */
  readonly showQuantityError: boolean;
  readonly showReasonError: boolean;
  readonly dialogOpen: boolean;
  /** 发出过的那一次：确定未生效、会话类拒绝与结果未知之后同键重发用它。 */
  readonly sent: SentOp | null;
  readonly notice: OpNotice | null;
}

/** 按 `channel_id`；没有的当作刚打开。 */
export type PlatformOps = Readonly<Record<string, ChannelOps>>;

export const NO_PLATFORM_OPS: PlatformOps = {};

export function openChannelOps(ids: IdSource = defaultIds): ChannelOps {
  return {
    submission: open(PLATFORM_OP_SUBMISSION, ids),
    action: "confirm",
    quantity: null,
    reason: "",
    showQuantityError: false,
    showReasonError: false,
    dialogOpen: false,
    sent: null,
    notice: null,
  };
}

export function channelOps(ops: PlatformOps, channelId: string, ids: IdSource = defaultIds): ChannelOps {
  return Object.hasOwn(ops, channelId) ? (ops[channelId] ?? openChannelOps(ids)) : openChannelOps(ids);
}

export function withChannelOps(ops: PlatformOps, channelId: string, state: ChannelOps): PlatformOps {
  return { ...ops, [channelId]: state };
}

/** 有一个平台的提交在路上或结果未知：改配额不能提交、字段只读。 */
export function platformOpsLocked(ops: PlatformOps): boolean {
  return Object.values(ops).some((state) => isLocked(state.submission));
}

/** 请求在路上（提交中或等着同键重发）。 */
export function opBusy(state: ChannelOps): boolean {
  const phase = state.submission.phase;
  return phase === "submitting" || phase === "waiting";
}

export function opUnknown(state: ChannelOps): boolean {
  return state.submission.phase === "unknown";
}

/** 输入框里显示的数：没动过是现在的配额。 */
export function quantityInput(state: ChannelOps, quota: number): string {
  return state.quantity ?? String(quota);
}

/** 输入框下面的错误：超过配额随时标，格式不对点过确认才标。 */
export function quantityError(state: ChannelOps, quota: number): Text | null {
  const problem = quantityProblem(quantityInput(state, quota), quota);
  if (problem === null) return null;
  if (problem === "format" && !state.showQuantityError) return null;
  return quantityProblemText(problem, quota);
}

export function releaseReasonError(state: ChannelOps): Text | null {
  if (!state.showReasonError) return null;
  const problem = reasonProblem(state.reason);
  return problem === null ? null : reasonProblemText(problem);
}

/** 换成另一种操作：键发出过就换新键，发出过的那次作废。 */
function switchTo(state: ChannelOps, action: OpAction, ids: IdSource): ChannelOps {
  if (state.action === action) return state;
  return { ...state, submission: edit(state.submission, ids), action, sent: null };
}

/** 内容改了：键发出过（确定未生效、会话类拒绝之后）换新键。 */
function edited(state: ChannelOps, ids: IdSource): ChannelOps {
  return { ...state, submission: edit(state.submission, ids), sent: state.submission.keySent ? null : state.sent };
}

export function editQuantity(state: ChannelOps, raw: string, ids: IdSource = defaultIds): ChannelOps {
  if (isLocked(state.submission)) return state;
  return { ...edited(switchTo(state, "confirm", ids), ids), quantity: raw };
}

export function editReason(state: ChannelOps, reason: string, ids: IdSource = defaultIds): ChannelOps {
  if (isLocked(state.submission)) return state;
  return { ...edited(switchTo(state, "release", ids), ids), reason };
}

/** 点了解除待核对：打开对话框；锁着时不开。 */
export function openRelease(state: ChannelOps, ids: IdSource = defaultIds): ChannelOps {
  if (isLocked(state.submission)) return state;
  return { ...switchTo(state, "release", ids), dialogOpen: true };
}

/** 先不解除：关掉对话框，原因留着。提交中不能关。 */
export function closeRelease(state: ChannelOps): ChannelOps {
  if (opBusy(state)) return state;
  return { ...state, dialogOpen: false };
}

export type OpStart =
  | { readonly kind: "blocked" }
  /** 填得不对：标出来，不发请求。 */
  | { readonly kind: "invalid"; readonly state: ChannelOps }
  | { readonly kind: "send"; readonly state: ChannelOps; readonly sent: SentOp };

function resendable(state: ChannelOps, action: OpAction): SentOp | null {
  const { phase, keySent } = state.submission;
  const resend = keySent && (phase === "notApplied" || phase === "session" || phase === "unknown");
  return resend && state.sent?.action === action ? state.sent : null;
}

function sending(state: ChannelOps, sent: SentOp): OpStart {
  return {
    kind: "send",
    sent,
    state: {
      ...state,
      showQuantityError: false,
      showReasonError: false,
      submission: submit(state.submission),
      sent,
      notice: null,
    },
  };
}

/** 点确认已生效：没改过就同键重发发出过的那一次，否则按输入框里的数拼。 */
export function startConfirm(state: ChannelOps, request: ConfirmRequest, ids: IdSource = defaultIds): OpStart {
  if (opBusy(state)) return { kind: "blocked" };
  const current = switchTo(state, "confirm", ids);
  const again = resendable(current, "confirm");
  if (again !== null) return sending(current, again);
  if (opUnknown(current)) return { kind: "blocked" };
  const result = buildConfirmBody(request, quantityInput(current, request.quota));
  if (result.kind === "invalid") return { kind: "invalid", state: { ...current, showQuantityError: true } };
  return sending(current, { action: "confirm", name: request.name, body: result.body });
}

/** 对话框里点确认解除：原因不合格标出来、不发请求。 */
export function startRelease(state: ChannelOps, request: ReleaseRequest, ids: IdSource = defaultIds): OpStart {
  if (opBusy(state)) return { kind: "blocked" };
  const current = switchTo(state, "release", ids);
  const again = resendable(current, "release");
  if (again !== null) return sending(current, again);
  if (opUnknown(current)) return { kind: "blocked" };
  const result = buildReleaseBody(request, current.reason);
  if (result.kind === "invalid") return { kind: "invalid", state: { ...current, showReasonError: true } };
  return sending(current, { action: "release", name: request.name, body: result.body });
}

/** 结果未知时点用同一提交重试：原样重发发出过的那一次。 */
export function retryOp(state: ChannelOps): OpStart {
  if (!opUnknown(state) || state.sent === null) return { kind: "blocked" };
  return sending(state, state.sent);
}

export interface OpAnswered {
  readonly state: ChannelOps;
  /** 要重读这个 SKU：成功，或认得的 STATE_CONFLICT。 */
  readonly reread: boolean;
}

/** 得到一次回答。等着重发时什么都不变；别的回答关掉对话框。 */
export function opAnswered(state: ChannelOps, answer: Answer, ids: IdSource = defaultIds): OpAnswered {
  const submission = receive(state.submission, answer, ids);
  if (submission.phase === "waiting") return { state: { ...state, submission }, reread: false };
  if (submission.phase === "unknown") return { state: { ...state, submission, dialogOpen: false }, reread: false };
  const sent = state.sent;
  const shown = sent === null ? null : opNotice(answer, sent);
  const closed: ChannelOps = { ...state, submission, dialogOpen: false, notice: shown };
  if (answer.kind === "success") {
    // 达到了目的：填的清掉（数回到跟着配额），下一次是新的提交。
    const cleared = sent?.action === "confirm" ? { quantity: null } : { reason: "" };
    return { state: { ...closed, ...cleared, sent: null }, reread: true };
  }
  if (answer.kind === "business") {
    // 确定的业务结果已换新键：再交按现在填的拼；填的留着。
    return { state: { ...closed, sent: null }, reread: sent !== null && isKnownConflict(answer, sent.action) };
  }
  return { state: closed, reread: false };
}

/** `REQUEST_IN_PROGRESS` 之后等够了：同键重发。 */
export function resendOp(state: ChannelOps): ChannelOps {
  return { ...state, submission: submit(state.submission) };
}

/** 结果未知后放弃：解锁、换新键，填的留着；页面接着重读。 */
export function abandonOp(state: ChannelOps, ids: IdSource = defaultIds): ChannelOps {
  if (!canAbandon(state.submission)) return state;
  return { ...state, submission: abandon(state.submission, ids), sent: null, notice: null };
}

export const OP_DISCARD_HINT: Text = {
  zh: "放弃后会重新读取：先看上面的情况变了没有，再决定要不要再做一次。填的内容留着。",
  en: "Discarding reloads the page. Check whether the state above has changed before you try again. What you entered is kept.",
};

// ======================================================================================
// 发请求
// ======================================================================================

export function platformOpPath(action: OpAction): string {
  return action === "confirm" ? CONFIRM_MANUAL_QUOTA_PATH : CLEAR_REVIEW_HOLD_PATH;
}

export async function postPlatformOp(sent: SentOp, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  const csrf = currentSession()?.csrfToken;
  return request(platformOpPath(sent.action), {
    ...options,
    method: "POST",
    ...(csrf === undefined ? {} : { csrfToken: csrf }),
    body: sent.body,
    idempotencyKey,
  });
}
