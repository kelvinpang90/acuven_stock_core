// 人工核对（docs/ADMIN_FRONTEND.md 第 2.2 节“人工核对”一行，第 4.2、4.3、4.4、4.6 节；契约 §3.2 的 manual_checks 与
// 人工核对逾期规则；PLATFORM_CHANNELS 第 6.2 节第 3 条）：平台与模式取 GET pools（CORE-TASK-100），每个 platform 入口
// 一栏，读这个入口的 GET manual-checks?channel_id=&after=&limit=（带 overdue）、记一次 POST manual-checks（CORE-TASK-109），
// 都在 /api/v1/admin 下。
// 逾期只用服务端给的 overdue，这里没有据时钟判逾期的逻辑；浏览器时钟只用于“填到现在”。
// 一栏显示什么（自动模式、已停用、没有连接、从没核对过）、浏览器里的检查、正文、回答的归类、一栏的读取状态与表单的状态
// 都是导出的纯函数（manualChecks.test.ts），页面只接线。文字返回中英两份（Text），不返回选好语言的字符串。

import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { currentAfter, firstPage, loaded, pageParams, type Pager } from "../lib/paging";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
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
import { formatMyt, localInputToRfc3339, rfc3339ToLocalInput } from "../lib/time";
import { REASON_TOO_LONG, checkReason } from "./catalog";
import { NO_FILTER, platformOrdersHref } from "./platformOrders";
import { currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import { POOLS_PATH, baseFailure, platformName, readPools, type PoolInfo, type ReadFailure } from "./stock";
import { noteProblemText, type NoteProblem } from "./stockOps";

export const MANUAL_CHECKS_PATH = "/api/v1/admin/manual-checks";

/** 这个入口的一页；第一页不带 `after`，游标原样带回。 */
export function manualChecksPath(channelId: string, after: string | null): string {
  return `${MANUAL_CHECKS_PATH}?${pageParams(after, new URLSearchParams({ channel_id: channelId })).toString()}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function stripEnd(en: string): string {
  return en.replace(/[.。]+$/, "");
}

// ======================================================================================
// 平台入口与模式（GET pools）
// ======================================================================================

// 取值以 app/domain 为准：channels.py 的入口种类，allocations.py 的连接模式，catalog.py 的状态。
const PLATFORM_KIND = "platform";
const AUTO_MODE = "auto";
const ACTIVE = "active";

export interface CheckChannel {
  readonly channelId: string;
  /** 平台的原值；没有时用 `channel_id`。 */
  readonly platform: string;
  readonly status: string;
  /** `connection_mode`；没有连接为 null。 */
  readonly connectionMode: string | null;
}

/** 各池里的 platform 入口（含停用的），按 `channel_id` 升序。 */
export function checkChannels(pools: readonly PoolInfo[]): CheckChannel[] {
  const channels: CheckChannel[] = [];
  for (const pool of pools) {
    for (const channel of pool.channels) {
      if (channel.kind !== PLATFORM_KIND) continue;
      channels.push({
        channelId: channel.channelId,
        platform: channel.platform ?? channel.channelId,
        status: channel.status,
        connectionMode: channel.connectionMode,
      });
    }
  }
  return channels.sort((a, b) => (a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0));
}

export function channelTitle(channel: CheckChannel): Text {
  return platformName(channel.platform);
}

/**
 * 一栏按哪种显示：停用的（status 不是 active）与自动模式（connection_mode 为 auto）只列以前的核对；
 * 没有连接（connection_mode 为空）与别的模式照人工模式显示。
 */
export type ChannelMode = "manual" | "auto" | "inactive";

export function channelMode(channel: CheckChannel): ChannelMode {
  if (channel.status !== ACTIVE) return "inactive";
  if (channel.connectionMode === AUTO_MODE) return "auto";
  return "manual";
}

export type ChannelsResult = { readonly kind: "ok"; readonly channels: readonly CheckChannel[] } | ReadFailure;

export function channelsNotLoadedText(base: Text): Text {
  return { zh: `${base.zh}，没有读到平台入口`, en: `${stripEnd(base.en)}. The platform channels were not loaded.` };
}

function failedWith(answer: Answer, text: (base: Text) => Text): ReadFailure {
  // 读请求得到 401：弹出重新登录；这一块照样写读失败，登录后点重试。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: text(baseFailure(answer)), requestId: answer.requestId };
}

export async function fetchCheckChannels(options: CallOptions = {}): Promise<ChannelsResult> {
  const answer = await request(POOLS_PATH, options);
  const pools = answer.kind === "success" ? readPools(answer.data) : null;
  if (pools === null) return failedWith(answer, channelsNotLoadedText);
  return { kind: "ok", channels: checkChannels(pools) };
}

// ======================================================================================
// 核对记录（GET manual-checks）
// ======================================================================================

export interface ManualCheck {
  readonly manualCheckId: string;
  /** 服务端原文（带 Z 的 UTC）；页面用 TimeText 按 UTC+8 显示。 */
  readonly checkedFrom: string;
  readonly checkedUntil: string;
  readonly foundDiscrepancy: boolean;
  /** 没填为 null。管理员填的，不翻译。 */
  readonly note: string | null;
}

export interface ChecksPage {
  readonly items: readonly ManualCheck[];
  /** 不透明文本，原样作下一页的 `after`。 */
  readonly nextCursor: string | null;
  /** 这个入口的人工核对是否逾期：服务端判的。 */
  readonly overdue: boolean;
}

function readCheck(value: unknown): ManualCheck | null {
  if (!isRecord(value)) return null;
  const { manual_check_id, checked_from, checked_until, found_discrepancy, note } = value;
  if (!isText(manual_check_id) || !isText(checked_from) || !isText(checked_until)) return null;
  if (typeof found_discrepancy !== "boolean") return null;
  if (note !== undefined && note !== null && typeof note !== "string") return null;
  return {
    manualCheckId: manual_check_id,
    checkedFrom: checked_from,
    checkedUntil: checked_until,
    foundDiscrepancy: found_discrepancy,
    note: typeof note === "string" && note !== "" ? note : null,
  };
}

/** `data`：`{"items", "next_cursor", "overdue"}`；形状不对（含没有布尔的 overdue）为 null。 */
export function readChecksPage(data: unknown): ChecksPage | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const { next_cursor, overdue } = data;
  if (!(next_cursor === null || isText(next_cursor)) || typeof overdue !== "boolean") return null;
  const items: ManualCheck[] = [];
  for (const raw of data.items) {
    const check = readCheck(raw);
    if (check === null) return null;
    items.push(check);
  }
  return { items, nextCursor: next_cursor, overdue };
}

export function checksNotLoadedText(base: Text): Text {
  return { zh: `${base.zh}，没有读到核对记录`, en: `${stripEnd(base.en)}. The checks were not loaded.` };
}

export type ChecksResult = { readonly kind: "ok"; readonly page: ChecksPage } | ReadFailure;

export async function fetchChecks(channelId: string, after: string | null, options: CallOptions = {}): Promise<ChecksResult> {
  const answer = await request(manualChecksPath(channelId, after), options);
  const page = answer.kind === "success" ? readChecksPage(answer.data) : null;
  if (page === null) return failedWith(answer, checksNotLoadedText);
  return { kind: "ok", page };
}

// ======================================================================================
// 一栏的读取：第一页与 overdue 同一次读到；翻页时上次核对到与逾期不变
// ======================================================================================

/** 第一页读到的：逾期与上次核对到（第一页第一条的 checked_until；从没核对过为 null）。 */
export interface ColumnHead {
  readonly overdue: boolean;
  readonly lastUntil: string | null;
}

export type ColumnView =
  | { readonly kind: "loading" }
  | { readonly kind: "ok"; readonly items: readonly ManualCheck[] }
  | ReadFailure;

export interface ChecksColumn {
  /** 第几次读：只收最近一次的回答。 */
  readonly seq: number;
  readonly pager: Pager;
  readonly view: ColumnView;
  /** 还没读到第一页（或成功记下之后要重读）为 null。 */
  readonly head: ColumnHead | null;
}

export const INITIAL_COLUMN: ChecksColumn = { seq: 1, pager: firstPage(), view: { kind: "loading" }, head: null };

/** 第一页的逾期与上次核对到。 */
export function pageHead(page: ChecksPage): ColumnHead {
  return { overdue: page.overdue, lastUntil: page.items[0]?.checkedUntil ?? null };
}

/**
 * 翻页、重试或重读：换成 `pager` 的当前页，清掉旧的列表；`seq` 由页面给，只收这一次的回答。`stale`：刚记下一次核对，
 * 之前读到的逾期与上次核对到不再作数，等重读到第一页再写。
 */
export function startColumnLoad(state: ChecksColumn, pager: Pager, seq: number, stale = false): ChecksColumn {
  return { seq, pager, view: { kind: "loading" }, head: stale ? null : state.head };
}

/** 第 `seq` 次读得到回答；不是最近一次的丢掉。读的是第一页时，逾期与上次核对到一起换成这次的。 */
export function columnArrived(state: ChecksColumn, seq: number, result: ChecksResult): ChecksColumn {
  if (seq !== state.seq) return state;
  if (result.kind !== "ok") return { ...state, view: result };
  const after = currentAfter(state.pager);
  const page = result.page;
  const head = after === null ? pageHead(page) : state.head;
  return {
    ...state,
    pager: loaded(state.pager, after, { items: page.items, next_cursor: page.nextCursor }),
    view: { kind: "ok", items: page.items },
    head,
  };
}

/** 整栏换成读失败与重试：还没有读到过第一页（或要重读的第一页）时。读到过之后翻页失败只换掉列表那一块。 */
export function columnFailed(state: ChecksColumn): ReadFailure | null {
  return state.view.kind === "failed" && state.head === null ? state.view : null;
}

export type BadgeTone = "error" | "warning" | "success" | "info" | "neutral";

export interface Badge {
  readonly tone: BadgeTone;
  readonly text: Text;
}

export const OVERDUE_BADGE: Badge = { tone: "error", text: { zh: "已逾期", en: "Overdue" } };
export const NOT_OVERDUE_BADGE: Badge = { tone: "success", text: { zh: "没有逾期", en: "Not overdue" } };
export const AUTO_BADGE: Badge = { tone: "info", text: { zh: "自动模式", en: "Automatic mode" } };
export const INACTIVE_BADGE: Badge = { tone: "neutral", text: { zh: "已停用", en: "Inactive" } };

export const AUTO_LINE: Text = {
  zh: "平台自动更新，不用人工核对。以前的核对记录在下面。",
  en: "This platform updates automatically and needs no manual check. Earlier checks are below.",
};
export const INACTIVE_LINE: Text = {
  zh: "这个平台入口已停用，不能再记核对。以前的核对记录在下面。",
  en: "This platform channel is inactive, so no new checks can be recorded. Earlier checks are below.",
};
export const NEVER_CHECKED_LINE: Text = {
  zh: "还没有核对过。“从”填开始人工登记的时间。",
  en: "No checks yet. In “From”, enter when manual entry began.",
};

export const OVERDUE_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "核对已逾期", en: "The check is overdue" },
  detail: {
    zh: "记一次核对之前：不能给别的平台加配额，不能把这个平台切到自动，取消的单不加回配额。",
    en: "Until you record a check, you cannot add quota on other platforms or switch this platform to automatic, and cancelled orders do not return quota.",
  },
};

export interface ChannelDisplay {
  readonly mode: ChannelMode;
  /** 标题旁边：人工模式是逾期与否（还没读到第一页为 null，不写成没有逾期）；另两种是模式。 */
  readonly badge: Badge | null;
  /** 已逾期的后果那一块。 */
  readonly overdueNotice: boolean;
  readonly showForm: boolean;
  /** 上次核对到（服务端原文）；只在人工模式、核对过时有。 */
  readonly lastUntil: string | null;
  /** 标题下面一句；人工模式核对过时没有（写上次核对到）。 */
  readonly line: Text | null;
}

/** 一栏显示什么。逾期只看第一页回答里的 `overdue`。 */
export function channelDisplay(channel: CheckChannel, head: ColumnHead | null): ChannelDisplay {
  const mode = channelMode(channel);
  if (mode === "auto") {
    return { mode, badge: AUTO_BADGE, overdueNotice: false, showForm: false, lastUntil: null, line: AUTO_LINE };
  }
  if (mode === "inactive") {
    return { mode, badge: INACTIVE_BADGE, overdueNotice: false, showForm: false, lastUntil: null, line: INACTIVE_LINE };
  }
  if (head === null) {
    return { mode, badge: null, overdueNotice: false, showForm: false, lastUntil: null, line: null };
  }
  return {
    mode,
    badge: head.overdue ? OVERDUE_BADGE : NOT_OVERDUE_BADGE,
    overdueNotice: head.overdue,
    showForm: true,
    lastUntil: head.lastUntil,
    line: head.lastUntil === null ? NEVER_CHECKED_LINE : null,
  };
}

export const NO_CHECKS: Text = { zh: "还没有核对记录。", en: "No checks yet." };

export const DISCREPANCY_LABELS: Readonly<Record<"none" | "found", Text>> = {
  none: { zh: "没有差异", en: "No differences" },
  found: { zh: "有差异", en: "Differences found" },
};

/** 最近的核对里每一条右边的标记：有差异黄色，没有差异绿色。 */
export function discrepancyBadge(found: boolean): Badge {
  return found ? { tone: "warning", text: DISCREPANCY_LABELS.found } : { tone: "success", text: DISCREPANCY_LABELS.none };
}

// ======================================================================================
// 表单与浏览器里的检查
// ======================================================================================

export type Discrepancy = "none" | "found";

export interface CheckForm {
  /** `datetime-local` 的值（按 UTC+8 理解）；没填为空串。 */
  readonly from: string;
  readonly until: string;
  /** 有没有差异：不预先选好。 */
  readonly discrepancy: Discrepancy | null;
  readonly note: string;
}

export const EMPTY_CHECK_FORM: CheckForm = { from: "", until: "", discrepancy: null, note: "" };

/** “从”的缺省：上次的 checked_until（马来西亚时间）；从没核对过为空。 */
export function defaultFrom(head: ColumnHead): string {
  return head.lastUntil === null ? "" : (rfc3339ToLocalInput(head.lastUntil) ?? "");
}

const FILL_NOW_BACK_MS = 60_000;

/** “填到现在”：给定时刻减 1 分钟，按马来西亚时间写成输入框的值（带秒）。 */
export function fillNowValue(nowMs: number): string {
  return rfc3339ToLocalInput(new Date(nowMs - FILL_NOW_BACK_MS).toISOString()) ?? "";
}

/** 两个时间都不早于 2000-01-01T00:00:00Z（服务端的下限）。 */
const TIME_MIN_MS = Date.UTC(2000, 0, 1);

export const TIME_REQUIRED: Text = { zh: "请填时间", en: "Enter a date and time" };
export const TIME_INVALID: Text = { zh: "时间没填对", en: "Enter a valid date and time" };
export const TIME_TOO_EARLY: Text = {
  zh: "不能早于 2000 年 1 月 1 日",
  en: "It cannot be earlier than 1 January 2000",
};
export const FROM_NOT_BEFORE_UNTIL: Text = { zh: "要早于“核对到”的时间", en: "Must be earlier than “Checked until”" };
export const DISCREPANCY_REQUIRED: Text = { zh: "请选有没有差异", en: "Choose whether there were differences" };
export const UNTIL_TOO_LATE: Text = {
  zh: "结束时间不能晚于服务器当前时间",
  en: "The end time cannot be later than the current server time",
};

type TimeCheck = { readonly ok: true; readonly rfc3339: string; readonly ms: number } | { readonly ok: false; readonly error: Text };

function checkTime(raw: string): TimeCheck {
  const value = raw.trim();
  if (value === "") return { ok: false, error: TIME_REQUIRED };
  const rfc3339 = localInputToRfc3339(value);
  const ms = rfc3339 === null ? Number.NaN : Date.parse(rfc3339);
  if (rfc3339 === null || Number.isNaN(ms)) return { ok: false, error: TIME_INVALID };
  if (ms < TIME_MIN_MS) return { ok: false, error: TIME_TOO_EARLY };
  return { ok: true, rfc3339, ms };
}

function noteProblem(note: string): NoteProblem | null {
  const checked = checkReason(note);
  if (checked.ok) return null;
  return checked.error === REASON_TOO_LONG ? "tooLong" : "control";
}

export interface CheckErrors {
  readonly from: Text | null;
  readonly until: Text | null;
  readonly discrepancy: Text | null;
  readonly note: Text | null;
}

export const NO_CHECK_ERRORS: CheckErrors = { from: null, until: null, discrepancy: null, note: null };

/** 全查一遍：每一处的错误都标出来。 */
export function checkErrors(form: CheckForm): CheckErrors {
  const from = checkTime(form.from);
  const until = checkTime(form.until);
  let fromError = from.ok ? null : from.error;
  if (from.ok && until.ok && from.ms >= until.ms) fromError = FROM_NOT_BEFORE_UNTIL;
  const note = noteProblem(form.note);
  return {
    from: fromError,
    until: until.ok ? null : until.error,
    discrepancy: form.discrepancy === null ? DISCREPANCY_REQUIRED : null,
    note: note === null ? null : noteProblemText(note),
  };
}

export function hasCheckErrors(errors: CheckErrors): boolean {
  return errors.from !== null || errors.until !== null || errors.discrepancy !== null || errors.note !== null;
}

/** `POST manual-checks` 的正文：两个时间带 +08:00，没填的说明不带键。 */
export interface ManualCheckBody {
  readonly channel_id: string;
  readonly checked_from: string;
  readonly checked_until: string;
  readonly found_discrepancy: boolean;
  readonly note?: string;
}

export type CheckBodyResult =
  | { readonly kind: "invalid"; readonly errors: CheckErrors }
  | { readonly kind: "ready"; readonly body: ManualCheckBody };

/** 检查通过才拼正文；有一处不对就不发请求。 */
export function buildCheckBody(channelId: string, form: CheckForm): CheckBodyResult {
  const errors = checkErrors(form);
  const from = localInputToRfc3339(form.from.trim());
  const until = localInputToRfc3339(form.until.trim());
  if (hasCheckErrors(errors) || from === null || until === null || form.discrepancy === null) {
    return { kind: "invalid", errors };
  }
  const note = checkReason(form.note);
  return {
    kind: "ready",
    body: {
      channel_id: channelId,
      checked_from: from,
      checked_until: until,
      found_discrepancy: form.discrepancy === "found",
      ...(note.ok && note.value !== null ? { note: note.value } : {}),
    },
  };
}

function withCsrf(options: CallOptions) {
  const token = currentSession()?.csrfToken;
  return { ...options, method: "POST" as const, ...(token === undefined ? {} : { csrfToken: token }) };
}

export async function postManualCheck(body: ManualCheckBody, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(MANUAL_CHECKS_PATH, { ...withCsrf(options), body, idempotencyKey });
}

// ======================================================================================
// 回答的归类
// ======================================================================================

/** 结果未知时可以用同一提交重试，也可以放弃（第 4.3 节）；没有业务引用。 */
export const CHECK_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };

export const CHANNEL_INACTIVE_TITLE: Text = {
  zh: "没有记下：这个平台入口已停用",
  en: "Not recorded: this platform channel is inactive",
};
const NOT_APPLIED_TITLE: Text = { zh: "服务暂时不可用，没有记下", en: "Service unavailable. Nothing was recorded." };
const KEPT: Text = { zh: "填的内容还在，可以再提交。", en: "Your entries are still here. You can submit again." };
const DISCREPANCY_NEXT: Text = {
  zh: "漏登记的订单、取消或交运，去人工登记补上。",
  en: "Enter any missed orders, cancellations or dispatches in manual entry.",
};

/** 422 的 details 带 channel_id 而没有 field，或 409 STATE_CONFLICT 的 channel_not_active：入口已停用。 */
export function isChannelInactive(error: ApiError): boolean {
  if (!isRecord(error.details)) return false;
  if (error.code === "INVALID_REQUEST") return !("field" in error.details) && isText(error.details.channel_id);
  return error.code === "STATE_CONFLICT" && error.details.reason === "channel_not_active";
}

/** 422 的 details.field 为 checked_until：结束时间晚于服务器当前时间，标在“核对到”。 */
export function isUntilTooLate(error: ApiError): boolean {
  return error.code === "INVALID_REQUEST" && isRecord(error.details) && error.details.field === "checked_until";
}

function rawDetail(error: ApiError): Text {
  const raw = error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`;
  return { zh: raw, en: raw };
}

export type CheckOutcome =
  | { readonly kind: "none" }
  | {
      readonly kind: "recorded";
      readonly title: Text;
      readonly detail: Text;
      /** 有差异：给去人工登记。 */
      readonly discrepancy: boolean;
      /** 带重放标记：另写这次提交之前已成功。 */
      readonly replayed: boolean;
    }
  /** 标在“核对到”下面，不另写提示条。 */
  | { readonly kind: "untilTooLate"; readonly requestId: string | null }
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

export const NO_CHECK_OUTCOME: CheckOutcome = { kind: "none" };

export function recordedTitle(name: Text, discrepancy: boolean): Text {
  return discrepancy
    ? { zh: `已记下 ${name.zh} 的核对，有差异`, en: `${name.en} check recorded, with differences` }
    : { zh: `已记下 ${name.zh} 的核对`, en: `${name.en} check recorded` };
}

/** “核对到 2026-12-30 09:58:00（UTC+8）。” */
export function checkedUntilText(until: string): Text {
  const shown = formatMyt(until) ?? until;
  return { zh: `核对到 ${shown}（UTC+8）。`, en: `Checked until ${shown} (UTC+8).` };
}

function recordedUntil(answer: Extract<Answer, { kind: "success" }>, body: ManualCheckBody): string {
  const data = answer.data;
  return isRecord(data) && isText(data.checked_until) ? data.checked_until : body.checked_until;
}

/** 得到一次回答之后这一栏写什么。进行中与结果未知看提交键的阶段，这里不写。 */
export function checkOutcome(answer: Answer, body: ManualCheckBody, name: Text): CheckOutcome {
  switch (answer.kind) {
    case "success": {
      const until = checkedUntilText(recordedUntil(answer, body));
      const found = body.found_discrepancy;
      return {
        kind: "recorded",
        title: recordedTitle(name, found),
        detail: found ? { zh: `${until.zh}${DISCREPANCY_NEXT.zh}`, en: `${until.en} ${DISCREPANCY_NEXT.en}` } : until,
        discrepancy: found,
        replayed: answer.replayed,
      };
    }
    case "business": {
      const { error, requestId } = answer;
      if (isUntilTooLate(error)) return { kind: "untilTooLate", requestId };
      if (isChannelInactive(error)) return { kind: "rejected", title: CHANNEL_INACTIVE_TITLE, detail: null, requestId };
      const detail = error.code === "INVALID_REQUEST" ? rawDetail(error) : null;
      return { kind: "rejected", title: errorText(error.code), detail, requestId };
    }
    case "notApplied": {
      const title = answer.code === "UNAVAILABLE" ? NOT_APPLIED_TITLE : errorText(answer.code);
      return { kind: "rejected", title, detail: KEPT, requestId: answer.requestId };
    }
    case "session":
      return {
        kind: "rejected",
        title: errorText(answer.status === 401 ? "not_authenticated" : answer.detail),
        detail: null,
        requestId: answer.requestId,
      };
    case "inProgress":
    case "unknown":
      return NO_CHECK_OUTCOME;
  }
}

/** 结果未知时按钮下面那句。 */
export const CHECK_DISCARD_HINT: Text = {
  zh: "放弃后会重读最近的核对：先看里面有没有这一次，再决定要不要再记。填的内容留着。",
  en: "Discarding reloads the recent checks. Look there for this check before you record it again. Your entries are kept.",
};

// ======================================================================================
// 表单的状态（提交键、填的内容与提交的结果）
// ======================================================================================

export interface CheckFormState {
  readonly form: CheckForm;
  /** “从”还是自动填的（没人改过）：读到第一页时换成上次核对到。 */
  readonly fromAuto: boolean;
  /** 点过记一次核对而有不对的：字段下面一直标着，改对就消失。 */
  readonly showErrors: boolean;
  readonly submission: SubmissionState;
  /** 发出过的那份正文：确定未生效、会话类拒绝与结果未知之后同键重发用它。 */
  readonly sentBody: ManualCheckBody | null;
  readonly outcome: CheckOutcome;
}

export function openCheckForm(ids: IdSource = defaultIds): CheckFormState {
  return {
    form: EMPTY_CHECK_FORM,
    fromAuto: true,
    showErrors: false,
    submission: open(CHECK_SUBMISSION, ids),
    sentBody: null,
    outcome: NO_CHECK_OUTCOME,
  };
}

/** 读到第一页：“从”还是自动填的、表单没有锁着，就换成上次核对到。 */
export function prefillFrom(state: CheckFormState, head: ColumnHead): CheckFormState {
  if (!state.fromAuto || isLocked(state.submission)) return state;
  const from = defaultFrom(head);
  return from === state.form.from ? state : { ...state, form: { ...state.form, from } };
}

/** 改了表单：锁着时不动；键发出过（确定未生效、会话类拒绝之后）换新键。改了“核对到”就去掉服务端标的那一句。 */
export function editCheckForm(state: CheckFormState, form: CheckForm, ids: IdSource = defaultIds): CheckFormState {
  if (isLocked(state.submission)) return state;
  const outcome = state.outcome.kind === "untilTooLate" && form.until !== state.form.until ? NO_CHECK_OUTCOME : state.outcome;
  return {
    ...state,
    form,
    fromAuto: state.fromAuto && form.from === state.form.from,
    submission: edit(state.submission, ids),
    sentBody: state.submission.keySent ? null : state.sentBody,
    outcome,
  };
}

/** 点了“填到现在”：`nowMs` 是浏览器时钟。 */
export function fillUntilNow(state: CheckFormState, nowMs: number, ids: IdSource = defaultIds): CheckFormState {
  return editCheckForm(state, { ...state.form, until: fillNowValue(nowMs) }, ids);
}

/** 字段下面显示的错误：浏览器里的检查（点过之后），加上服务端说“核对到”太晚。 */
export function shownErrors(state: CheckFormState): CheckErrors {
  const errors = state.showErrors ? checkErrors(state.form) : NO_CHECK_ERRORS;
  return state.outcome.kind === "untilTooLate" ? { ...errors, until: UNTIL_TOO_LATE } : errors;
}

export type SubmitStart =
  /** 在路上，或这栏不能记。 */
  | { readonly kind: "blocked" }
  /** 有不对的：全部标出，不发请求。 */
  | { readonly kind: "invalid"; readonly state: CheckFormState }
  | { readonly kind: "send"; readonly state: CheckFormState; readonly body: ManualCheckBody };

/** 点记一次核对（结果未知时是用同一提交重试）：表单没改过就同键重发发出过的正文。 */
export function startCheckSubmit(state: CheckFormState, channelId: string): SubmitStart {
  const phase = state.submission.phase;
  if (phase === "submitting" || phase === "waiting") return { kind: "blocked" };
  const resend = state.submission.keySent && (phase === "notApplied" || phase === "session" || phase === "unknown");
  let body = resend ? state.sentBody : null;
  if (body === null) {
    if (phase === "unknown") return { kind: "blocked" };
    const result = buildCheckBody(channelId, state.form);
    if (result.kind === "invalid") return { kind: "invalid", state: { ...state, showErrors: true } };
    body = result.body;
  }
  // 发出过就不再自动换“从”：放弃或被拒之后重读第一页，填的内容原样留着。
  return {
    kind: "send",
    body,
    state: {
      ...state,
      fromAuto: false,
      showErrors: false,
      submission: submit(state.submission),
      sentBody: body,
      outcome: NO_CHECK_OUTCOME,
    },
  };
}

/** `REQUEST_IN_PROGRESS` 之后等够了：同键重发。 */
export function resendCheck(state: CheckFormState): CheckFormState {
  return { ...state, submission: submit(state.submission) };
}

export interface CheckAnswered {
  readonly state: CheckFormState;
  /** 记下了：重读这一栏的第一页（之前的逾期不再作数）。 */
  readonly reload: boolean;
}

/**
 * 得到一次回答。成功：“从”换成这次核对到的时间，其余清空，重读第一页。别的回答填的内容都保留。
 */
export function checkAnswered(
  state: CheckFormState,
  answer: Answer,
  name: Text,
  ids: IdSource = defaultIds,
): CheckAnswered {
  const submission = receive(state.submission, answer, ids);
  const body = state.sentBody;
  if (submission.phase === "waiting" || body === null) return { state: { ...state, submission }, reload: false };
  const outcome = checkOutcome(answer, body, name);
  if (answer.kind === "success") {
    const from = rfc3339ToLocalInput(body.checked_until) ?? "";
    return {
      state: {
        form: { ...EMPTY_CHECK_FORM, from },
        fromAuto: false,
        showErrors: false,
        submission,
        sentBody: null,
        outcome,
      },
      reload: true,
    };
  }
  // 确定的业务结果已换新键：再交是新的一次提交，按表单现在的内容拼。
  const sentBody = answer.kind === "business" ? null : body;
  return { state: { ...state, submission, sentBody, outcome }, reload: false };
}

/** 结果未知后放弃：解锁、换新键，填的内容留着；页面接着重读这一栏的第一页。 */
export function abandonCheck(state: CheckFormState, ids: IdSource = defaultIds): CheckFormState {
  if (!canAbandon(state.submission)) return state;
  return {
    ...state,
    fromAuto: false,
    submission: abandon(state.submission, ids),
    sentBody: null,
    outcome: NO_CHECK_OUTCOME,
  };
}

/** 提交中、等着重发或结果未知：这一栏的表单锁着（只锁这一栏）。 */
export function formLocked(state: CheckFormState): boolean {
  return isLocked(state.submission);
}

// ======================================================================================
// 站内链接
// ======================================================================================

export function platformOrdersLink(): string {
  return platformOrdersHref(NO_FILTER);
}

export function manualEntryLink(): string {
  return pathFor("platformOrderRegister");
}
