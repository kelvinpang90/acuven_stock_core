// 已确认平台订单的清除标记与记已知差异（docs/ADMIN_FRONTEND.md 0.10 第 2.2 节“平台订单与待处理”一行，第 4.1–4.3、5 节；
// 契约 §5.10 第 6 步）：POST platform-orders/{platform_order_row_id}/clear-attention（正文 reason）与 known-discrepancies
// （正文 platform_line_id 与 note），CORE-TASK-153，都在 /api/v1/admin 下。两种操作都只给已确认（committed）的订单：
// 清除标记要有标记，记已知差异每行一次、记了不能撤（接口没有撤销，也不给说明文字）。
// 给不给按钮、正文、对话框的文字、回答的归类与提交的状态都是导出的纯函数（orderOps.test.ts），组件只接线。
// 文字返回中英两份（Text），不返回选好语言的字符串。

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
import {
  flagCodes,
  flagName,
  platformOrderPath,
  readOrderDetail,
  type OrderDetail,
  type OrderLine,
  type OrderSummary,
} from "./platformOrders";
import { currentSession, type CallOptions } from "./session";
import { reasonProblem, reasonProblemText, type ReasonProblem } from "./stock";

const COMMITTED = "committed";
const DEFECT = "defect";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ======================================================================================
// 给不给按钮
// ======================================================================================

/** 清除标记：只给已确认且有标记的订单（defect 也给）；未付款、待处理、已取消都不给。 */
export function canClearAttention(order: OrderSummary): boolean {
  return order.stage === COMMITTED && order.attention !== null;
}

export type LineMark =
  /** 已经记过：照旧标已知差异，没有按钮（哪个阶段都标）。 */
  | "marked"
  /** 已确认、还没记过：给记已知差异（订单有没有标记都给）。 */
  | "markable"
  /** 别的阶段还没记过的：什么也不写。 */
  | "none";

export function lineMark(order: OrderSummary, line: OrderLine): LineMark {
  if (line.knownDiscrepancy) return "marked";
  return order.stage === COMMITTED ? "markable" : "none";
}

/** 能记已知差异的各行的 platform_line_id，照接口给的顺序。 */
export function markableLines(order: OrderDetail): string[] {
  return order.lines.filter((line) => lineMark(order, line) === "markable").map((line) => line.platformLineId);
}

// ======================================================================================
// 这张单有个标记一块
// ======================================================================================

export const FLAG_PANEL_TITLE: Text = { zh: "这张单有个标记", en: "This order has a flag" };
export const CLEAR_BUTTON: Text = { zh: "清除标记", en: "Clear flag" };
export const MARK_BUTTON: Text = { zh: "记已知差异", en: "Mark known discrepancy" };

const CHECK_THEN_CLEAR: Text = {
  zh: "请照卖家后台核对下面的经过，处理好了再清除标记。",
  en: "Check the history below against the seller center, and clear the flag once it is dealt with.",
};
const SEND_TO_DEVELOPER: Text = { zh: "请把订单号发给开发。", en: "Send the order ID to the developer." };
// 有能改正的事件时（CORE-TASK-186；OrderAmend、OrderAmendPhone）。
const CHECK_THEN_AMEND: Text = {
  zh: "先照卖家后台核对。平台给的数据不对的，点那一条的“改正”。都处理好了再清除标记。",
  en: "Check against the seller center first. If the platform sent wrong data, choose “Amend” on that entry. Clear the flag when everything is dealt with.",
};

export interface FlagPanel {
  /** 标记的名称（同 api/platformOrders.ts 的 flagName）。 */
  readonly name: Text;
  readonly codes: readonly string[];
  readonly next: Text;
}

/**
 * 已确认且有标记的订单上面一块写什么；不给清除标记的为 null（页面照旧用 orderNotice）。`correctable`：经过里有能改正的事件
 * （api/eventCorrections.ts 的 hasCorrectable），写先核对、点那一条的改正、都处理好了再清除；defect 照旧写把订单号发给开发。
 */
export function flagPanel(order: OrderSummary, correctable = false): FlagPanel | null {
  const { attention, attentionCode, stage } = order;
  if (!canClearAttention(order) || attention === null) return null;
  const next = attention === DEFECT ? SEND_TO_DEVELOPER : correctable ? CHECK_THEN_AMEND : CHECK_THEN_CLEAR;
  return {
    name: flagName(attention, attentionCode, stage),
    codes: flagCodes(attention, attentionCode),
    next,
  };
}

/**
 * 经过里的改正按钮能不能点：清除标记或记已知差异在路上、结果未知时，或待处理单的操作锁着时不能点（同 writesLocked）。
 * 改正在另一页提交，那边的状态不用管。
 */
export function correctLocked(state: OpsState, heldLocked = false): boolean {
  return writesLocked(state, heldLocked);
}

// ======================================================================================
// 正文：reason 与 note 的规则同 api/stock.ts 的 reasonProblem
// ======================================================================================

export interface ClearAttentionBody {
  readonly reason: string;
}

export interface KnownDiscrepancyBody {
  readonly platform_line_id: string;
  readonly note: string;
}

export type BodyResult<T> = { readonly kind: "invalid"; readonly problem: ReasonProblem } | { readonly kind: "ready"; readonly body: T };

/** 原因去首尾空白后 1 到 500 个字符、没有控制字符；不合格不发请求。 */
export function buildClearBody(reason: string): BodyResult<ClearAttentionBody> {
  const problem = reasonProblem(reason);
  if (problem !== null) return { kind: "invalid", problem };
  return { kind: "ready", body: { reason: reason.trim() } };
}

/** 说明的规则同原因；正文是这一行的 platform_line_id 与去首尾空白后的说明。 */
export function buildMarkBody(platformLineId: string, note: string): BodyResult<KnownDiscrepancyBody> {
  const problem = reasonProblem(note);
  if (problem !== null) return { kind: "invalid", problem };
  return { kind: "ready", body: { platform_line_id: platformLineId, note: note.trim() } };
}

const NOTE_PROBLEM_TEXT: Readonly<Record<ReasonProblem, Text>> = {
  required: { zh: "请填说明", en: "Enter the details." },
  tooLong: { zh: "说明最多 500 个字", en: "Details can be up to 500 characters." },
  control: {
    zh: "说明里不能有制表符、换行这类控制字符",
    en: "Details cannot contain control characters such as tabs or line breaks.",
  },
};

export function noteProblemText(problem: ReasonProblem): Text {
  return NOTE_PROBLEM_TEXT[problem];
}

// ======================================================================================
// 对话框
// ======================================================================================

export type OpsTarget = { readonly kind: "clear" } | { readonly kind: "mark"; readonly lineId: string };

export function sameTarget(a: OpsTarget, b: OpsTarget): boolean {
  if (a.kind === "clear" || b.kind === "clear") return a.kind === b.kind;
  return a.lineId === b.lineId;
}

export interface OpsDialogText {
  readonly title: Text;
  readonly body: Text;
  readonly label: Text;
  readonly hint: Text;
  readonly cancel: Text;
  readonly confirm: Text;
  readonly busy: Text;
}

export const CLEAR_DIALOG: OpsDialogText = {
  title: { zh: "清除这张订单的标记？", en: "Clear the flag on this order?" },
  body: {
    zh: "只把标记去掉，不改库存。清除之后，这一步不能再改正，所以先确认已经处理好。",
    en: "This only removes the flag. Stock does not change. The step can no longer be corrected afterwards, so make sure it is dealt with.",
  },
  label: { zh: "原因", en: "Reason" },
  hint: {
    zh: "必填，会写进记录。不写顾客姓名、电话、地址。",
    en: "Required. Saved in the log. Do not enter customer names, phone numbers or addresses.",
  },
  cancel: { zh: "先不清除", en: "Keep flag" },
  confirm: { zh: "确认清除", en: "Clear flag" },
  busy: { zh: "正在清除…", en: "Clearing…" },
};

export function markDialog(lineId: string): OpsDialogText {
  return {
    title: { zh: `给第 ${lineId} 行记一条已知差异？`, en: `Mark line ${lineId} as a known discrepancy?` },
    body: {
      zh: "用在查清楚了、但改不平的差异。记下之后，对账会跳过这整张订单，不只这一行。记了不能撤。",
      en: "Use this for a difference you understand but cannot fix. Reconciliation will then skip this whole order, not just this line. This cannot be undone.",
    },
    label: { zh: "说明", en: "Details" },
    hint: {
      zh: "必填。不写顾客姓名、电话、地址。",
      en: "Required. Do not enter customer names, phone numbers or addresses.",
    },
    cancel: { zh: "先不记", en: "Not now" },
    confirm: { zh: "记下", en: "Mark" },
    busy: { zh: "正在记下…", en: "Marking…" },
  };
}

export function dialogText(target: OpsTarget): OpsDialogText {
  return target.kind === "clear" ? CLEAR_DIALOG : markDialog(target.lineId);
}

// ======================================================================================
// 回答的归类
// ======================================================================================

const NOT_COMMITTED = "not_committed";
const NO_ATTENTION = "no_attention";
const ALREADY_MARKED = "already_marked";
const PLATFORM_ORDER_NOT_FOUND = "PLATFORM_ORDER_NOT_FOUND";
const NOT_FOUND = "NOT_FOUND";

const RELOADED: Text = { zh: "页面已重新读取。", en: "The page has been reloaded." };

export const CLEARED_TEXT: Text = { zh: "标记已清除", en: "Flag cleared" };

export const NO_ATTENTION_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "这张订单已经没有标记了", en: "This order no longer has a flag" },
  detail: {
    zh: "可能是别人刚清的，页面已重新读取。",
    en: "Someone else may have just cleared it. The page has been reloaded.",
  },
};

export function markedText(lineId: string): Text {
  return { zh: `已记下第 ${lineId} 行的已知差异`, en: `Line ${lineId} marked as a known discrepancy` };
}

export const ALREADY_MARKED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "这一行已经记过了", en: "This line is already marked" },
  detail: RELOADED,
};

export const LINE_NOT_FOUND_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "没有这一行", en: "This line does not exist" },
  detail: RELOADED,
};

export const NOT_COMMITTED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "订单不是已确认了", en: "The order is not confirmed" },
  detail: RELOADED,
};

export type OpsOutcome =
  | { readonly kind: "none" }
  /** 成功：带重放标记的另写这次提交之前已成功。 */
  | { readonly kind: "cleared"; readonly replayed: boolean }
  | { readonly kind: "marked"; readonly lineId: string; readonly replayed: boolean }
  /** no_attention：当作已经达到目的，可能是别人刚清的。 */
  | { readonly kind: "noAttention" }
  /** already_marked，或放弃之后重读到那一行已经记过了。 */
  | { readonly kind: "alreadyMarked"; readonly lineId: string }
  /** 404 NOT_FOUND：没有这一行。 */
  | { readonly kind: "lineNotFound"; readonly lineId: string }
  /** not_committed：两种操作一样。 */
  | { readonly kind: "notCommitted" }
  /** 别的被拒、确定未生效与会话类拒绝。 */
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

export const NO_OPS_OUTCOME: OpsOutcome = { kind: "none" };

export interface OutcomeNotice {
  readonly tone: "success" | "info" | "error";
  readonly title: Text;
  readonly detail: Text | null;
  readonly replayed: boolean;
  readonly requestId: string | null;
}

/** 页面上那一句；没有结果为 null。 */
export function outcomeNotice(outcome: OpsOutcome): OutcomeNotice | null {
  const plain = { detail: null, replayed: false, requestId: null };
  switch (outcome.kind) {
    case "none":
      return null;
    case "cleared":
      return { ...plain, tone: "success", title: CLEARED_TEXT, replayed: outcome.replayed };
    case "marked":
      return { ...plain, tone: "success", title: markedText(outcome.lineId), replayed: outcome.replayed };
    case "noAttention":
      return { ...plain, tone: "info", ...NO_ATTENTION_NOTICE };
    case "alreadyMarked":
      return { ...plain, tone: "info", ...ALREADY_MARKED_NOTICE };
    case "lineNotFound":
      return { ...plain, tone: "info", ...LINE_NOT_FOUND_NOTICE };
    case "notCommitted":
      return { ...plain, tone: "info", ...NOT_COMMITTED_NOTICE };
    case "rejected":
      return { ...plain, tone: "error", title: outcome.title, detail: outcome.detail, requestId: outcome.requestId };
  }
}

const NOT_DONE: Readonly<Record<OpsTarget["kind"], Text>> = {
  clear: { zh: "没有清除标记", en: "Flag not cleared" },
  mark: { zh: "没有记下已知差异", en: "Known discrepancy not marked" },
};

function lowerFirst(en: string): string {
  // 开头是缩写（SKU 之类）的不改。
  return /^[A-Z][a-z ]/.test(en) ? en.charAt(0).toLowerCase() + en.slice(1) : en;
}

function notDone(target: OpsTarget, base: Text): Text {
  const lead = NOT_DONE[target.kind];
  return { zh: `${lead.zh}：${base.zh}`, en: `${lead.en}: ${lowerFirst(base.en)}` };
}

/** 422 照第 5.2 节附上 `message` 与 `details` 原文（不翻译）。 */
function rawDetail(error: ApiError): Text {
  const raw = error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`;
  return { zh: raw, en: raw };
}

function conflictReason(error: ApiError): unknown {
  return error.code === "STATE_CONFLICT" && isRecord(error.details) ? error.details.reason : undefined;
}

/** 得到一次回答之后上面写什么。进行中与结果未知看提交键的阶段，这里不写；没有这张订单由页面换成没有这张订单。 */
export function opsOutcome(target: OpsTarget, answer: Answer): OpsOutcome {
  switch (answer.kind) {
    case "success":
      return target.kind === "clear"
        ? { kind: "cleared", replayed: answer.replayed }
        : { kind: "marked", lineId: target.lineId, replayed: answer.replayed };
    case "business": {
      const { error, requestId, status } = answer;
      const reason = conflictReason(error);
      if (reason === NOT_COMMITTED) return { kind: "notCommitted" };
      if (target.kind === "clear" && reason === NO_ATTENTION) return { kind: "noAttention" };
      if (target.kind === "mark" && reason === ALREADY_MARKED) return { kind: "alreadyMarked", lineId: target.lineId };
      if (target.kind === "mark" && status === 404 && error.code === NOT_FOUND) {
        return { kind: "lineNotFound", lineId: target.lineId };
      }
      const detail = error.code === "INVALID_REQUEST" ? rawDetail(error) : null;
      return { kind: "rejected", title: notDone(target, errorText(error.code)), detail, requestId };
    }
    case "notApplied":
      return { kind: "rejected", title: notDone(target, errorText(answer.code)), detail: null, requestId: answer.requestId };
    case "session":
      return {
        kind: "rejected",
        title: errorText(answer.status === 401 ? "not_authenticated" : answer.detail),
        detail: null,
        requestId: answer.requestId,
      };
    case "inProgress":
    case "unknown":
      return NO_OPS_OUTCOME;
  }
}

/** 404 PLATFORM_ORDER_NOT_FOUND：页面照订单详情已有的写没有这张订单。 */
export function isOrderNotFound(answer: Answer): boolean {
  return answer.kind === "business" && answer.status === 404 && answer.error.code === PLATFORM_ORDER_NOT_FOUND;
}

// ======================================================================================
// 提交的状态：两种操作共用一个提交键状态机
// ======================================================================================

/** 结果未知时可以用同一提交重试，也可以放弃（第 4.3 节）；没有业务引用。 */
export const ORDER_OPS_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };

export type SentOp =
  | { readonly kind: "clear"; readonly body: ClearAttentionBody }
  | { readonly kind: "mark"; readonly body: KnownDiscrepancyBody };

function sentTarget(sent: SentOp): OpsTarget {
  return sent.kind === "clear" ? { kind: "clear" } : { kind: "mark", lineId: sent.body.platform_line_id };
}

export interface OpsState {
  readonly submission: SubmissionState;
  /** 对话框是清除标记还是给哪一行记已知差异。 */
  readonly target: OpsTarget;
  /** 清除标记填的原因。 */
  readonly reason: string;
  /** 记已知差异填的说明，只属于 `noteLine` 那一行。 */
  readonly note: string;
  readonly noteLine: string | null;
  /** 点过确认而内容不合格：字段下面一直标着，改对就消失。 */
  readonly showError: boolean;
  /** 发出过的那一次：确定未生效、会话类拒绝与结果未知之后同键重发用它。 */
  readonly sent: SentOp | null;
  readonly dialogOpen: boolean;
  /** 放弃了一次记已知差异：重读后那一行已经记过了就丢掉说明。 */
  readonly abandonedLine: string | null;
  readonly outcome: OpsOutcome;
}

export function openOps(ids: IdSource = defaultIds): OpsState {
  return {
    submission: open(ORDER_OPS_SUBMISSION, ids),
    target: { kind: "clear" },
    reason: "",
    note: "",
    noteLine: null,
    showError: false,
    sent: null,
    dialogOpen: false,
    abandonedLine: null,
    outcome: NO_OPS_OUTCOME,
  };
}

/** 请求在路上（提交中或等着同键重发）。 */
export function opsBusy(state: OpsState): boolean {
  const phase = state.submission.phase;
  return phase === "submitting" || phase === "waiting";
}

/** 结果未知：给用同一提交重试与放弃这次提交。 */
export function opsUnknown(state: OpsState): boolean {
  return state.submission.phase === "unknown";
}

/**
 * 这张订单别的写操作（清除标记、记已知差异、待处理单的三个按钮与登记下一步）能不能点：两种操作之一在路上或结果未知时
 * 都不能点；待处理单的操作锁着（`heldLocked`）时同样不能点。
 */
export function writesLocked(state: OpsState, heldLocked = false): boolean {
  return isLocked(state.submission) || heldLocked;
}

/** 在路上的是哪一个：它的按钮写进行中。 */
export function busyTarget(state: OpsState): OpsTarget | null {
  return opsBusy(state) ? (state.sent === null ? state.target : sentTarget(state.sent)) : null;
}

/** 对话框里字段下面的错误：清除标记按原因写，记已知差异按说明写。 */
export function opsFieldError(state: OpsState): Text | null {
  if (!state.showError) return null;
  if (state.target.kind === "clear") {
    const problem = reasonProblem(state.reason);
    return problem === null ? null : reasonProblemText(problem);
  }
  const problem = reasonProblem(state.note);
  return problem === null ? null : noteProblemText(problem);
}

/** 对话框里输入框的内容。 */
export function opsFieldValue(state: OpsState): string {
  return state.target.kind === "clear" ? state.reason : state.note;
}

/**
 * 点了清除标记或某一行的记已知差异：打开对话框；锁着时不打开。换了操作或换了行、键发出过的换新键；
 * 说明只留给原来那一行，换了行从空白开始。
 */
export function openOpsDialog(state: OpsState, target: OpsTarget, ids: IdSource = defaultIds): OpsState {
  if (isLocked(state.submission)) return state;
  const same = sameTarget(state.target, target);
  const base: OpsState = same
    ? state
    : { ...state, submission: edit(state.submission, ids), target, showError: false, sent: null };
  if (target.kind === "mark" && state.noteLine !== target.lineId) {
    return { ...base, note: "", noteLine: target.lineId, dialogOpen: true };
  }
  return { ...base, dialogOpen: true };
}

/** 先不清除、先不记：关掉对话框，填的内容留着。提交中不能关。 */
export function closeOpsDialog(state: OpsState): OpsState {
  if (opsBusy(state)) return state;
  return { ...state, dialogOpen: false };
}

/** 改了对话框里的内容：锁着时不动；键发出过（确定未生效、会话类拒绝之后）换新键。 */
export function editOpsField(state: OpsState, value: string, ids: IdSource = defaultIds): OpsState {
  if (isLocked(state.submission)) return state;
  const changed: OpsState =
    state.target.kind === "clear" ? { ...state, reason: value } : { ...state, note: value, noteLine: state.target.lineId };
  return { ...changed, submission: edit(state.submission, ids), sent: state.submission.keySent ? null : state.sent };
}

export type OpsStart =
  | { readonly kind: "blocked" }
  /** 内容不合格：标出来，不发请求。 */
  | { readonly kind: "invalid"; readonly state: OpsState }
  | { readonly kind: "send"; readonly state: OpsState; readonly sent: SentOp };

/** 对话框里点确认（结果未知时是用同一提交重试）：没改过就同键重发发出过的那一次。 */
export function startOps(state: OpsState): OpsStart {
  if (opsBusy(state)) return { kind: "blocked" };
  const phase = state.submission.phase;
  const resend = state.submission.keySent && (phase === "notApplied" || phase === "session" || phase === "unknown");
  let sent = resend ? state.sent : null;
  if (sent === null) {
    if (phase === "unknown") return { kind: "blocked" };
    const target = state.target;
    if (target.kind === "clear") {
      const result = buildClearBody(state.reason);
      if (result.kind === "invalid") return { kind: "invalid", state: { ...state, showError: true } };
      sent = { kind: "clear", body: result.body };
    } else {
      const result = buildMarkBody(target.lineId, state.noteLine === target.lineId ? state.note : "");
      if (result.kind === "invalid") return { kind: "invalid", state: { ...state, showError: true } };
      sent = { kind: "mark", body: result.body };
    }
  }
  return {
    kind: "send",
    sent,
    state: {
      ...state,
      showError: false,
      submission: submit(state.submission),
      sent,
      abandonedLine: null,
      outcome: NO_OPS_OUTCOME,
    },
  };
}

export interface OpsAnswered {
  readonly state: OpsState;
  /** 成功而回答里的订单形状对：先用它换上整页。 */
  readonly order: OrderDetail | null;
  /** 要重新读取订单：成功、no_attention、already_marked、没有这一行与 not_committed。 */
  readonly reread: boolean;
  /** 404 PLATFORM_ORDER_NOT_FOUND：换成没有这张订单。 */
  readonly notFound: boolean;
}

/** 得到一次回答。等着重发时对话框留着，别的回答都关掉对话框。 */
export function opsAnswered(state: OpsState, answer: Answer, ids: IdSource = defaultIds): OpsAnswered {
  const target = state.sent === null ? state.target : sentTarget(state.sent);
  const submission = receive(state.submission, answer, ids);
  const none = { order: null, reread: false, notFound: false };
  if (submission.phase === "waiting") return { ...none, state: { ...state, submission } };
  if (submission.phase === "unknown") return { ...none, state: { ...state, submission, dialogOpen: false } };
  const outcome = opsOutcome(target, answer);
  const closed: OpsState = { ...state, submission, dialogOpen: false, showError: false, outcome };
  if (isOrderNotFound(answer)) return { ...none, state: { ...closed, sent: null }, notFound: true };
  switch (outcome.kind) {
    case "cleared":
    case "noAttention":
      // 达到了目的：原因清空，下一次是新的提交。
      return {
        state: { ...closed, sent: null, reason: "" },
        order: answer.kind === "success" ? readOrderDetail(answer.data) : null,
        reread: true,
        notFound: false,
      };
    case "marked":
    case "alreadyMarked":
    case "lineNotFound":
      // 这一行记过了或没有这一行：说明丢掉。
      return {
        state: { ...closed, sent: null, note: "", noteLine: null },
        order: answer.kind === "success" ? readOrderDetail(answer.data) : null,
        reread: true,
        notFound: false,
      };
    case "notCommitted":
      return { ...none, state: { ...closed, sent: null }, reread: true };
    case "none":
    case "rejected":
      break;
  }
  // 确定的业务结果已换新键：再交是新的一次提交，按对话框里现在的内容拼；填的内容留着。
  const sent = answer.kind === "business" ? null : state.sent;
  return { ...none, state: { ...closed, sent } };
}

/** `REQUEST_IN_PROGRESS` 之后等够了：同键重发。 */
export function resendOps(state: OpsState): OpsState {
  return { ...state, submission: submit(state.submission) };
}

/** 结果未知后放弃：解锁、换新键，填的内容留着（说明只留给原来那一行）；页面接着重新读取。 */
export function abandonOps(state: OpsState, ids: IdSource = defaultIds): OpsState {
  if (!canAbandon(state.submission)) return state;
  const sent = state.sent;
  return {
    ...state,
    submission: abandon(state.submission, ids),
    target: sent === null ? state.target : sentTarget(sent),
    sent: null,
    abandonedLine: sent?.kind === "mark" ? sent.body.platform_line_id : null,
    outcome: NO_OPS_OUTCOME,
  };
}

/** 重新读到订单之后：放弃过的那一行已经记过了，丢掉说明、写这一行已经记过了。在路上时不动。 */
export function opsAfterReread(state: OpsState, order: OrderDetail): OpsState {
  const lineId = state.abandonedLine;
  if (lineId === null || isLocked(state.submission)) return state;
  const line = order.lines.find((item) => item.platformLineId === lineId);
  if (line?.knownDiscrepancy !== true) return { ...state, abandonedLine: null };
  return {
    ...state,
    abandonedLine: null,
    note: state.noteLine === lineId ? "" : state.note,
    noteLine: state.noteLine === lineId ? null : state.noteLine,
    outcome: { kind: "alreadyMarked", lineId },
  };
}

export const OPS_DISCARD_HINT: Text = {
  zh: "放弃后会重新读取：先看订单变了没有，再决定要不要再做一次。填的内容留着。",
  en: "Discarding reloads the order. Check whether it has changed before you try again. What you entered is kept.",
};

// ======================================================================================
// 发请求
// ======================================================================================

export function clearAttentionPath(platformOrderRowId: string): string {
  return `${platformOrderPath(platformOrderRowId)}/clear-attention`;
}

export function knownDiscrepancyPath(platformOrderRowId: string): string {
  return `${platformOrderPath(platformOrderRowId)}/known-discrepancies`;
}

export function opsPath(platformOrderRowId: string, sent: SentOp): string {
  return sent.kind === "clear" ? clearAttentionPath(platformOrderRowId) : knownDiscrepancyPath(platformOrderRowId);
}

export async function postOrderOp(
  platformOrderRowId: string,
  sent: SentOp,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  const csrf = currentSession()?.csrfToken;
  return request(opsPath(platformOrderRowId, sent), {
    ...options,
    method: "POST",
    ...(csrf === undefined ? {} : { csrfToken: csrf }),
    body: sent.body,
    idempotencyKey,
  });
}
