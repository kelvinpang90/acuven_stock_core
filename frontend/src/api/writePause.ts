// 自动写平台的暂停与恢复（docs/ADMIN_FRONTEND.md 0.10 第 2.2 节“连接”一行、第 2.3 节按状态禁用，第 4.1–4.4 节；
// PLATFORM_CHANNELS 第 5 节）：读 GET write-pause、暂停 POST write-pause/set、恢复 POST write-pause/clear（CORE-TASK-151，
// 都在 /api/v1/admin 下）。整个租户一行，两个平台一起停；停的只是往平台写库存，读平台、收订单、人工登记照常。
// 已暂停时再暂停不改原来的原因、人与时间（服务端 409 already_paused），所以已暂停只给恢复、没暂停只给暂停，读失败两个都不给。
// 恢复之前要先对账、处理完差异，服务端不查，这里也不替管理员判断，只在对话框里提醒。
// 解析、给哪个按钮、正文、对话框的文字、回答的归类与提交的状态都是导出的纯函数（writePause.test.ts），组件只接线。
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
import { currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import { baseFailure, reasonProblem, reasonProblemText, type ReadFailure, type ReasonProblem } from "./stock";

export const WRITE_PAUSE_PATH = "/api/v1/admin/write-pause";
export const WRITE_PAUSE_SET_PATH = `${WRITE_PAUSE_PATH}/set`;
export const WRITE_PAUSE_CLEAR_PATH = `${WRITE_PAUSE_PATH}/clear`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value !== "");
}

function stripEnd(en: string): string {
  return en.replace(/[.。]+$/, "");
}

// ======================================================================================
// 状态的解析（app/services/platform_write_pause.py 的 write_pause_representation）
// ======================================================================================

export interface WritePause {
  readonly paused: boolean;
  /** 暂停的账号；运行手册用 SQL 设上的为 null（写系统账号）。 */
  readonly setActorRef: string | null;
  /** 服务端原文（带 Z 的 UTC）；没有为 null。 */
  readonly setAt: string | null;
  /** 暂停时填的原因，不翻译；没有为 null。 */
  readonly setReason: string | null;
  readonly clearedActorRef: string | null;
  readonly clearedAt: string | null;
  readonly clearedReason: string | null;
}

/** GET 与两个写接口成功的 `data`：七个键都要有，paused 是布尔，其余是文本或 null；形状不对为 null。 */
export function readWritePause(data: unknown): WritePause | null {
  if (!isRecord(data) || typeof data.paused !== "boolean") return null;
  const { set_actor_ref, set_at, set_reason, cleared_actor_ref, cleared_at, cleared_reason } = data;
  if (!isTextOrNull(set_actor_ref) || !isTextOrNull(set_at) || !isTextOrNull(set_reason)) return null;
  if (!isTextOrNull(cleared_actor_ref) || !isTextOrNull(cleared_at) || !isTextOrNull(cleared_reason)) return null;
  return {
    paused: data.paused,
    setActorRef: set_actor_ref,
    setAt: set_at,
    setReason: set_reason,
    clearedActorRef: cleared_actor_ref,
    clearedAt: cleared_at,
    clearedReason: cleared_reason,
  };
}

export function writePauseNotLoadedText(base: Text): Text {
  return {
    zh: `${base.zh}，没有读到自动写平台的状态`,
    en: `${stripEnd(base.en)}. The automatic update status was not loaded.`,
  };
}

export type WritePauseResult = { readonly kind: "ok"; readonly pause: WritePause } | ReadFailure;

export async function fetchWritePause(options: CallOptions = {}): Promise<WritePauseResult> {
  const answer = await request(WRITE_PAUSE_PATH, options);
  const pause = answer.kind === "success" ? readWritePause(answer.data) : null;
  if (pause === null) {
    // 读请求得到 401：弹出重新登录；这一块照样写读失败，登录后点重试。
    if (sessionRejection(answer) === "relogin") requestRelogin();
    return { kind: "failed", text: writePauseNotLoadedText(baseFailure(answer)), requestId: answer.requestId };
  }
  return { kind: "ok", pause };
}

// ======================================================================================
// 这一块显示什么、给哪个按钮
// ======================================================================================

/** 连接页上这一块的读取状态：读失败不当作照常。 */
export type PauseView = { readonly kind: "loading" } | { readonly kind: "ok"; readonly pause: WritePause } | ReadFailure;

export type PauseAction = "pause" | "resume";

/** 已暂停只给恢复，没暂停只给暂停；读取中与读失败两个都不给（null）。 */
export function pauseAction(view: PauseView): PauseAction | null {
  if (view.kind !== "ok") return null;
  return view.pause.paused ? "resume" : "pause";
}

/** 一个平台入口都没有时不显示这一块；连接还没读到或读失败（为 null）照样显示，这一块自己读。 */
export function showWritePauseCard(connectionCount: number | null): boolean {
  return connectionCount !== 0;
}

export type PauseTone = "success" | "warning";

export interface PauseBadge {
  readonly tone: PauseTone;
  readonly text: Text;
}

export const RUNNING_BADGE: PauseBadge = { tone: "success", text: { zh: "照常", en: "Running" } };
export const PAUSED_BADGE: PauseBadge = { tone: "warning", text: { zh: "已暂停", en: "Paused" } };

export function pauseBadge(pause: WritePause): PauseBadge {
  return pause.paused ? PAUSED_BADGE : RUNNING_BADGE;
}

export const WRITE_PAUSE_TITLE: Text = { zh: "自动写平台", en: "Automatic platform updates" };

export const RUNNING_TEXT: Text = {
  zh: "自动模式的平台，配额一变就把新的数写过去。发现写错了，先在这里停下来，两个平台一起停。",
  en: "For platforms in automatic mode, every quota change is sent to the platform. If wrong numbers are being sent, pause here first. This pauses both platforms.",
};

export const PAUSED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "自动写平台已暂停", en: "Automatic platform updates are paused" },
  detail: {
    zh: "现在不往平台写库存。读平台、收订单、人工登记照常。",
    en: "Stock is not being sent to the platforms. Reading, incoming orders and manual entry continue.",
  },
};

/** 谁暂停的为空：运行手册用 SQL 设上的，写系统账号。 */
export const SYSTEM_ACCOUNT: Text = { zh: "系统账号", en: "System account" };

export const ACTION_LABELS: Readonly<Record<PauseAction, Text>> = {
  pause: { zh: "暂停自动写平台", en: "Pause automatic updates" },
  resume: { zh: "恢复自动写平台", en: "Resume automatic updates" },
};

// ======================================================================================
// 对话框：正文只有 reason，原因规则同 api/stock.ts 的 reasonProblem
// ======================================================================================

export interface WritePauseBody {
  readonly reason: string;
}

export type WritePauseBodyResult =
  | { readonly kind: "invalid"; readonly problem: ReasonProblem }
  | { readonly kind: "ready"; readonly body: WritePauseBody };

/** 原因去首尾空白后 1 到 500 个字符、没有控制字符；不合格不发请求。 */
export function buildWritePauseBody(reason: string): WritePauseBodyResult {
  const problem = reasonProblem(reason);
  if (problem !== null) return { kind: "invalid", problem };
  return { kind: "ready", body: { reason: reason.trim() } };
}

export interface PauseDialogText {
  readonly title: Text;
  readonly body: Text;
  /** 恢复：给去对账；暂停没有。 */
  readonly reconcileLink: boolean;
  readonly cancel: Text;
  readonly confirm: Text;
  readonly busy: Text;
  /** 暂停的确认按钮是红色的，恢复是主按钮。 */
  readonly danger: boolean;
}

export const PAUSE_DIALOG: Readonly<Record<PauseAction, PauseDialogText>> = {
  pause: {
    title: { zh: "暂停自动写平台？", en: "Pause automatic platform updates?" },
    body: {
      zh: "两个平台都停。读平台、收订单、人工登记照常。",
      en: "This pauses both platforms. Reading, incoming orders and manual entry continue.",
    },
    reconcileLink: false,
    cancel: { zh: "先不暂停", en: "Keep running" },
    confirm: { zh: "确认暂停", en: "Pause" },
    busy: { zh: "正在暂停…", en: "Pausing…" },
    danger: true,
  },
  resume: {
    title: { zh: "恢复自动写平台？", en: "Resume automatic platform updates?" },
    body: {
      zh: "恢复之前，先发起一次对账，等它跑完，把差异处理掉。系统不会替你检查这一条。",
      en: "Before resuming, run a reconciliation, wait for it to finish and resolve the discrepancies. The system does not check this for you.",
    },
    reconcileLink: true,
    cancel: { zh: "先不恢复", en: "Stay paused" },
    confirm: { zh: "确认恢复", en: "Resume" },
    busy: { zh: "正在恢复…", en: "Resuming…" },
    danger: false,
  },
};

// ======================================================================================
// 回答的归类
// ======================================================================================

const ALREADY_PAUSED = "already_paused";
const NOT_PAUSED = "not_paused";

function details(error: ApiError): Record<string, unknown> | null {
  return isRecord(error.details) ? error.details : null;
}

/** 409 STATE_CONFLICT 的 already_paused（暂停时）与 not_paused（恢复时）：当作已经达到目的。 */
export function isAlreadyDone(answer: Answer, action: PauseAction): boolean {
  if (answer.kind !== "business" || answer.error.code !== "STATE_CONFLICT") return false;
  const reason = details(answer.error)?.reason;
  return reason === (action === "pause" ? ALREADY_PAUSED : NOT_PAUSED);
}

export const ALREADY_DONE_NOTICE: Readonly<Record<PauseAction, { readonly title: Text; readonly detail: Text }>> = {
  pause: {
    title: { zh: "自动写平台已经暂停了", en: "Automatic updates are already paused" },
    detail: {
      zh: "可能是别人刚做的，页面已重新读取。",
      en: "Someone else may have just done this. The page has been reloaded.",
    },
  },
  resume: {
    title: { zh: "自动写平台已经恢复了", en: "Automatic updates are already running" },
    detail: {
      zh: "可能是别人刚做的，页面已重新读取。",
      en: "Someone else may have just done this. The page has been reloaded.",
    },
  },
};

/** 422 INVALID_REQUEST：浏览器里已经查过原因，只剩一种情形，这个租户还没有平台入口。 */
export const NO_CHANNEL_TEXT: Readonly<Record<PauseAction, Text>> = {
  pause: {
    zh: "还没有平台入口，不能暂停",
    en: "No platform channels yet, so automatic updates cannot be paused",
  },
  resume: {
    zh: "还没有平台入口，不能恢复",
    en: "No platform channels yet, so automatic updates cannot be resumed",
  },
};

export type PauseOutcome =
  | { readonly kind: "none" }
  /** 成功：带重放标记的另写这次提交之前已成功。 */
  | { readonly kind: "done"; readonly action: PauseAction; readonly replayed: boolean }
  /** already_paused、not_paused：已经是这个状态，重新读取。 */
  | { readonly kind: "alreadyDone"; readonly action: PauseAction }
  /** 被拒、确定未生效与会话类拒绝。 */
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

export const NO_PAUSE_OUTCOME: PauseOutcome = { kind: "none" };

function rawDetail(error: ApiError): Text {
  const raw = error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`;
  return { zh: raw, en: raw };
}

/** 得到一次回答之后这一块上面写什么。进行中与结果未知看提交键的阶段，这里不写。 */
export function pauseOutcome(answer: Answer, action: PauseAction): PauseOutcome {
  switch (answer.kind) {
    case "success":
      return { kind: "done", action, replayed: answer.replayed };
    case "business": {
      const { error, requestId } = answer;
      if (isAlreadyDone(answer, action)) return { kind: "alreadyDone", action };
      if (error.code === "INVALID_REQUEST") {
        return { kind: "rejected", title: NO_CHANNEL_TEXT[action], detail: rawDetail(error), requestId };
      }
      return { kind: "rejected", title: errorText(error.code), detail: null, requestId };
    }
    case "notApplied":
      return { kind: "rejected", title: errorText(answer.code), detail: null, requestId: answer.requestId };
    case "session":
      return {
        kind: "rejected",
        title: errorText(answer.status === 401 ? "not_authenticated" : answer.detail),
        detail: null,
        requestId: answer.requestId,
      };
    case "inProgress":
    case "unknown":
      return NO_PAUSE_OUTCOME;
  }
}

// ======================================================================================
// 提交的状态：暂停与恢复共用一个提交键状态机
// ======================================================================================

/** 结果未知时可以用同一提交重试，也可以放弃（第 4.3 节）；没有业务引用。 */
export const WRITE_PAUSE_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };

export interface SentPause {
  readonly action: PauseAction;
  readonly body: WritePauseBody;
}

export interface PauseState {
  readonly submission: SubmissionState;
  /** 对话框是暂停还是恢复（打开时按读到的状态定）。 */
  readonly action: PauseAction;
  /** 对话框里填的原因。 */
  readonly reason: string;
  /** 点过确认而原因不合格：字段下面一直标着，改对就消失。 */
  readonly showReasonError: boolean;
  /** 发出过的那一次：确定未生效、会话类拒绝与结果未知之后同键重发用它。 */
  readonly sent: SentPause | null;
  readonly dialogOpen: boolean;
  readonly outcome: PauseOutcome;
}

export function openPause(ids: IdSource = defaultIds): PauseState {
  return {
    submission: open(WRITE_PAUSE_SUBMISSION, ids),
    action: "pause",
    reason: "",
    showReasonError: false,
    sent: null,
    dialogOpen: false,
    outcome: NO_PAUSE_OUTCOME,
  };
}

/** 请求在路上（提交中或等着同键重发）。 */
export function pauseBusy(state: PauseState): boolean {
  const phase = state.submission.phase;
  return phase === "submitting" || phase === "waiting";
}

/** 结果未知：这一块给用同一提交重试与放弃这次提交。 */
export function pauseUnknown(state: PauseState): boolean {
  return state.submission.phase === "unknown";
}

/** 原因字段下面的错误。 */
export function pauseReasonError(state: PauseState): Text | null {
  if (!state.showReasonError) return null;
  const problem = reasonProblem(state.reason);
  return problem === null ? null : reasonProblemText(problem);
}

/** 点了暂停或恢复：打开对话框；在路上或结果未知时不打开。换了方向而键发出过的换新键，原因留着。 */
export function openPauseDialog(state: PauseState, action: PauseAction, ids: IdSource = defaultIds): PauseState {
  if (isLocked(state.submission)) return state;
  if (action === state.action) return { ...state, dialogOpen: true };
  return {
    ...state,
    submission: edit(state.submission, ids),
    action,
    showReasonError: false,
    sent: null,
    dialogOpen: true,
  };
}

/** 先不暂停、先不恢复：关掉对话框，填的原因留着。提交中不能关。 */
export function closePauseDialog(state: PauseState): PauseState {
  if (pauseBusy(state)) return state;
  return { ...state, dialogOpen: false };
}

/** 改了原因：锁着时不动；键发出过（确定未生效、会话类拒绝之后）换新键。 */
export function editPauseReason(state: PauseState, reason: string, ids: IdSource = defaultIds): PauseState {
  if (isLocked(state.submission)) return state;
  return {
    ...state,
    reason,
    submission: edit(state.submission, ids),
    sent: state.submission.keySent ? null : state.sent,
  };
}

export type PauseStart =
  | { readonly kind: "blocked" }
  /** 原因不合格：标出来，不发请求。 */
  | { readonly kind: "invalid"; readonly state: PauseState }
  | { readonly kind: "send"; readonly state: PauseState; readonly sent: SentPause };

/** 对话框里点确认（结果未知时是用同一提交重试）：表单没改过就同键重发发出过的那一次。 */
export function startPause(state: PauseState): PauseStart {
  if (pauseBusy(state)) return { kind: "blocked" };
  const phase = state.submission.phase;
  const resend = state.submission.keySent && (phase === "notApplied" || phase === "session" || phase === "unknown");
  let sent = resend ? state.sent : null;
  if (sent === null) {
    if (phase === "unknown") return { kind: "blocked" };
    const result = buildWritePauseBody(state.reason);
    if (result.kind === "invalid") return { kind: "invalid", state: { ...state, showReasonError: true } };
    sent = { action: state.action, body: result.body };
  }
  return {
    kind: "send",
    sent,
    state: { ...state, showReasonError: false, submission: submit(state.submission), sent, outcome: NO_PAUSE_OUTCOME },
  };
}

export interface PauseAnswered {
  readonly state: PauseState;
  /** 成功且回答的形状对：用它换上这一块的状态。 */
  readonly pause: WritePause | null;
  /** 要重新读取：已经是这个状态（可能是别人刚做的），或成功而回答的形状不对。 */
  readonly refresh: boolean;
}

/** 得到一次回答。等着重发时对话框留着，别的回答都关掉对话框。 */
export function pauseAnswered(state: PauseState, answer: Answer, ids: IdSource = defaultIds): PauseAnswered {
  const action = state.sent?.action ?? state.action;
  const submission = receive(state.submission, answer, ids);
  if (submission.phase === "waiting") return { state: { ...state, submission }, pause: null, refresh: false };
  if (submission.phase === "unknown") {
    return { state: { ...state, submission, dialogOpen: false }, pause: null, refresh: false };
  }
  const outcome = pauseOutcome(answer, action);
  if (answer.kind === "success" || isAlreadyDone(answer, action)) {
    // 达到了目的：原因清空，下一次是新的提交（成功与确定的业务结果已换新键）。
    const pause = answer.kind === "success" ? readWritePause(answer.data) : null;
    return {
      state: { ...state, submission, reason: "", showReasonError: false, sent: null, dialogOpen: false, outcome },
      pause,
      refresh: pause === null,
    };
  }
  // 确定的业务结果已换新键：再交是新的一次提交，按对话框里现在的原因拼。原因留着。
  const sent = answer.kind === "business" ? null : state.sent;
  return { state: { ...state, submission, sent, dialogOpen: false, outcome }, pause: null, refresh: false };
}

/** `REQUEST_IN_PROGRESS` 之后等够了：同键重发。 */
export function resendPause(state: PauseState): PauseState {
  return { ...state, submission: submit(state.submission) };
}

/** 结果未知后放弃：解锁、换新键，填的原因留着；页面接着重新读取。 */
export function abandonPause(state: PauseState, ids: IdSource = defaultIds): PauseState {
  if (!canAbandon(state.submission)) return state;
  return { ...state, submission: abandon(state.submission, ids), sent: null, outcome: NO_PAUSE_OUTCOME };
}

export const PAUSE_DISCARD_HINT: Text = {
  zh: "放弃后会重新读取：先看上面的状态变了没有，再决定要不要再做一次。填的原因留着。",
  en: "Discarding reloads the status. Check whether it has changed before you try again. Your reason is kept.",
};

// ======================================================================================
// 发请求
// ======================================================================================

export function writePausePath(action: PauseAction): string {
  return action === "pause" ? WRITE_PAUSE_SET_PATH : WRITE_PAUSE_CLEAR_PATH;
}

export async function postWritePause(sent: SentPause, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  const csrf = currentSession()?.csrfToken;
  return request(writePausePath(sent.action), {
    ...options,
    method: "POST",
    ...(csrf === undefined ? {} : { csrfToken: csrf }),
    body: sent.body,
    idempotencyKey,
  });
}
