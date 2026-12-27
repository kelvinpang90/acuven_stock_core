// 写表单的提交键状态机（docs/ADMIN_FRONTEND.md 第 4.2、4.3、4.5 节；契约 §7.1“后台表单防重复”）。
// 纯函数：每次转移返回新的状态；新键与新引用由注入的生成器给。不合规则的转移是页面缺陷，直接抛出。

import { newBusinessRef, newSubmissionKey, type RefKind } from "./refs";
import type { Answer } from "./request";

/** `REQUEST_IN_PROGRESS` 之后同键重发的上限；用完显示“仍在处理，请稍后用同一提交重试”。 */
export const MAX_IN_PROGRESS_RESENDS = 5;
/** 409 `REQUEST_IN_PROGRESS` 没带 `Retry-After` 时等多久（秒）。 */
export const DEFAULT_RETRY_AFTER_SECONDS = 1;

export interface SubmissionConfig {
  /** 表单带的页面生成业务引用（第 4.5 节）；没有的为 null。 */
  refKind: RefKind | null;
  /**
   * 结果未知时只许同键重试、没有“放弃”（第 4.3 节）：盘点的提交实数与确认、期初确认、目录导入确认，
   * 以及平台订单的人工操作。
   */
  sameKeyOnly: boolean;
}

export interface IdSource {
  key(): string;
  ref(kind: RefKind): string;
}

export const defaultIds: IdSource = {
  key: () => newSubmissionKey(),
  ref: (kind) => newBusinessRef(kind),
};

/**
 * - `editing`：可改、可提交。
 * - `submitting`：请求在路上，锁定。
 * - `waiting`：得到 `REQUEST_IN_PROGRESS`，等 `retryAfterSeconds` 秒后同键重发，锁定。
 * - `notApplied`：确定未生效，可同键重试，不锁定。
 * - `session`：会话类拒绝（第 3.3 节），键不变，由页面重新登录或重取令牌后再提交。
 * - `unknown`：结果未知，锁定；只能同键重试，或（允许时）放弃。
 */
export type Phase = "editing" | "submitting" | "waiting" | "notApplied" | "session" | "unknown";

export interface SubmissionState {
  readonly config: SubmissionConfig;
  /** 这次提交的 `Idempotency-Key`。 */
  readonly key: string;
  /** 这次提交的业务引用；表单不带引用时为 null。 */
  readonly ref: string | null;
  readonly phase: Phase;
  /** 这个键已经随请求发出过：发出过的键不再配改过的内容。 */
  readonly keySent: boolean;
  /** `REQUEST_IN_PROGRESS` 之后已同键重发的次数。 */
  readonly resends: number;
  /** `waiting` 时等多久再重发（秒）；其余为 null。 */
  readonly retryAfterSeconds: number | null;
  /** 最近一次回答，页面据此显示提示（含 `Idempotency-Replayed`）。 */
  readonly last: Answer | null;
}

function fresh(config: SubmissionConfig, ids: IdSource, last: Answer | null): SubmissionState {
  return {
    config,
    key: ids.key(),
    ref: config.refKind === null ? null : ids.ref(config.refKind),
    phase: "editing",
    keySent: false,
    resends: 0,
    retryAfterSeconds: null,
    last,
  };
}

/** 新键、引用不变、回到可改。 */
function rekey(state: SubmissionState, ids: IdSource, last: Answer | null): SubmissionState {
  return { ...state, key: ids.key(), phase: "editing", keySent: false, resends: 0, retryAfterSeconds: null, last };
}

/** 表单打开：生成提交键与业务引用。 */
export function open(config: SubmissionConfig, ids: IdSource = defaultIds): SubmissionState {
  return fresh(config, ids, null);
}

/** 表单内容改动。键还没发出过就不变；发出过（确定未生效、会话类拒绝之后）换新键，引用不变。 */
export function edit(state: SubmissionState, ids: IdSource = defaultIds): SubmissionState {
  if (isLocked(state)) {
    throw new Error(`表单锁定时不能改内容（${state.phase}）`);
  }
  return state.keySent ? rekey(state, ids, state.last) : state;
}

/** 发出（或同键重发）一次提交；请求用 `state.key`。 */
export function submit(state: SubmissionState): SubmissionState {
  if (state.phase === "submitting") {
    throw new Error("提交中不能再提交");
  }
  const resends = state.phase === "waiting" ? state.resends + 1 : 0;
  return { ...state, phase: "submitting", keySent: true, resends, retryAfterSeconds: null };
}

/** 得到一次回答。 */
export function receive(state: SubmissionState, answer: Answer, ids: IdSource = defaultIds): SubmissionState {
  if (state.phase !== "submitting") {
    throw new Error(`没有在路上的提交（${state.phase}）`);
  }
  switch (answer.kind) {
    case "success":
      return fresh(state.config, ids, answer);
    case "business":
      // 同键换了内容是页面缺陷：换新键、不自动重发。引用不变：若旧键那次其实已生效，
      // 再交会得到原结果或 BUSINESS_REF_CONFLICT，而不是重复入账。
      if (answer.error.code === "IDEMPOTENCY_CONFLICT") return rekey(state, ids, answer);
      return fresh(state.config, ids, answer);
    case "inProgress":
      if (state.resends >= MAX_IN_PROGRESS_RESENDS) {
        return { ...state, phase: "unknown", last: answer };
      }
      return {
        ...state,
        phase: "waiting",
        retryAfterSeconds: answer.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS,
        last: answer,
      };
    case "notApplied":
      return { ...state, phase: "notApplied", last: answer };
    case "session":
      return { ...state, phase: "session", last: answer };
    case "unknown":
      return { ...state, phase: "unknown", last: answer };
  }
}

/** 结果未知后“放弃这次提交”：解锁、换新键，保留业务引用（第 4.3 节）。 */
export function abandon(state: SubmissionState, ids: IdSource = defaultIds): SubmissionState {
  if (!canAbandon(state)) {
    throw new Error(`这次提交不能放弃（${state.phase}）`);
  }
  return rekey(state, ids, null);
}

/** 字段只读、按钮不能改内容。 */
export function isLocked(state: SubmissionState): boolean {
  return state.phase === "submitting" || state.phase === "waiting" || state.phase === "unknown";
}

/** 结果未知且这类表单允许放弃。 */
export function canAbandon(state: SubmissionState): boolean {
  return state.phase === "unknown" && !state.config.sameKeyOnly;
}

/** 结果未知且只允许同键重试（按钮只有“用同一提交重试”）。 */
export function sameKeyRetryOnly(state: SubmissionState): boolean {
  return state.phase === "unknown" && state.config.sameKeyOnly;
}

/** 页面要在 `retryAfterSeconds` 秒后自动调用 `submit` 同键重发。 */
export function shouldResend(state: SubmissionState): boolean {
  return state.phase === "waiting";
}
