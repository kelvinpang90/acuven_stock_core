// 对账与不变量自查（docs/ADMIN_FRONTEND.md 0.10 第 2.2 节“对账”“不变量自查”两行，第 4.1–4.7 节；PLATFORM_CHANNELS 第 7 节；
// 契约 §4.4）：读 GET reconciliations?after=&limit=、马上对账 POST reconciliations（CORE-TASK-125），自查 GET ops/invariants
// （CORE-TASK-104）；SKU 编码用 GET skus?ids= 换，平台入口取 GET pools，都在 /api/v1/admin 下。
// 对账只记几处差异，每一处是什么在告警里看；没有结束时间的写还没结束（中途出错的那次永远没有结束时间），不用浏览器时钟判断。
// 马上对账不弹框、正文是空对象，202 之后不轮询。自查的违反项照原样表格化，认不出的 check 与键照原文按键值对显示。
// 解析、文字、判断、正文与回答的归类都是导出的纯函数（platformChecks.test.ts），页面只接线。文字返回中英两份（Text）。

import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { pageParams } from "../lib/paging";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import {
  abandon,
  canAbandon,
  defaultIds,
  isLocked,
  open,
  receive,
  submit,
  type IdSource,
  type SubmissionConfig,
  type SubmissionState,
} from "../lib/submission";
import { alertsHref } from "./alerts";
import { fetchSkusByIds, platformChannels, type PlatformChannel, type SkusResult } from "./listings";
import { currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import {
  POOLS_PATH,
  baseFailure,
  notLoadedText,
  platformName,
  readPools,
  skuPagePath,
  type ListResult,
  type ReadFailure,
} from "./stock";

export const RECONCILIATIONS_PATH = "/api/v1/admin/reconciliations";
export const INVARIANTS_PATH = "/api/v1/admin/ops/invariants";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function raw(value: string): Text {
  return { zh: value, en: value };
}

function stripEnd(en: string): string {
  return en.replace(/[.。]+$/, "");
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** 可为空的文本：null 或不带为 null，形状不对为 undefined。 */
function optionalText(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return isText(value) ? value : undefined;
}

function failedWith(answer: Answer, text: (base: Text) => Text): ReadFailure {
  // 读请求得到 401：弹出重新登录；页面照样写读失败，登录后点重试。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: text(baseFailure(answer)), requestId: answer.requestId };
}

// ======================================================================================
// 站内地址：连接页切到自动之后的去对账，告警页的去看告警与去自查页
// ======================================================================================

/** 对账页。 */
export function reconciliationsHref(): string {
  return pathFor("reconciliations");
}

/** 不变量自查页。 */
export function invariantsHref(): string {
  return pathFor("invariants");
}

/** 对账页下面的去看告警：未确认的告警（缺省的标签）。 */
export function reconcileAlertsHref(): string {
  return alertsHref("unacked");
}

export const GO_RECONCILE: Text = { zh: "去对账", en: "Go to reconciliation" };

/** 连接页切换成功的提示：这个入口现在是自动模式（切到自动之后）才在右边给去对账。 */
export function showReconcileLink(
  connections: readonly { readonly channelId: string; readonly mode: string }[] | null,
  channelId: string,
): boolean {
  return connections?.some((connection) => connection.channelId === channelId && connection.mode === "auto") ?? false;
}
export const GO_ALERTS: Text = { zh: "去看告警", en: "View alerts" };

// ======================================================================================
// 对账记录的解析（app/api/admin_platform_ops.py 的 _reconciliation_representation）
// ======================================================================================

export interface Reconciliation {
  readonly runId: string;
  readonly trigger: string;
  /** 人工发起的账号；每天自动的为 null。 */
  readonly actorRef: string | null;
  /** 服务端原文（带 Z 的 UTC）；页面用 TimeText 按 UTC+8 显示。 */
  readonly startedAt: string;
  /** 为 null 是还没结束（中途出错的那次永远为 null）。 */
  readonly finishedAt: string | null;
  /** 结束了才有；还没结束为 null。 */
  readonly discrepancyCount: number | null;
}

export function readReconciliation(value: unknown): Reconciliation | null {
  if (!isRecord(value)) return null;
  const { run_id, trigger, started_at } = value;
  if (!isText(run_id) || !isText(trigger) || !isText(started_at)) return null;
  const actorRef = optionalText(value.actor_ref);
  const finishedAt = optionalText(value.finished_at);
  const count = value.discrepancy_count ?? null;
  if (actorRef === undefined || finishedAt === undefined) return null;
  if (count !== null && (!isInt(count) || count < 0)) return null;
  return { runId: run_id, trigger, actorRef, startedAt: started_at, finishedAt, discrepancyCount: count };
}

export interface ReconciliationsPage {
  readonly items: readonly Reconciliation[];
  /** 不透明文本，原样作下一页的 `after`。 */
  readonly nextCursor: string | null;
}

/** `data`：`{"items", "next_cursor"}`；形状不对为 null。 */
export function readReconciliationsPage(data: unknown): ReconciliationsPage | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const next = data.next_cursor;
  if (next !== null && !isText(next)) return null;
  const items: Reconciliation[] = [];
  for (const item of data.items) {
    const run = readReconciliation(item);
    if (run === null) return null;
    items.push(run);
  }
  return { items, nextCursor: next };
}

/** 一页对账：第一页不带 `after`，游标原样带回。 */
export function reconciliationsPath(after: string | null): string {
  return `${RECONCILIATIONS_PATH}?${pageParams(after).toString()}`;
}

export type ReconciliationsResult = ListResult<Reconciliation>;

export async function fetchReconciliations(after: string | null, options: CallOptions = {}): Promise<ReconciliationsResult> {
  const answer = await request(reconciliationsPath(after), options);
  const page = answer.kind === "success" ? readReconciliationsPage(answer.data) : null;
  if (page === null) return failedWith(answer, notLoadedText);
  return { kind: "ok", items: page.items, nextCursor: page.nextCursor };
}

// ======================================================================================
// 对账每一行写什么
// ======================================================================================

/** 取值以 app/models/platform_ops.py 的 TRIGGERS 为准。 */
const MANUAL = "manual";
const SCHEDULED = "scheduled";

const MANUAL_TEXT: Text = { zh: "人工", en: "Manual" };
const SCHEDULED_TEXT: Text = { zh: "每天自动", en: "Daily run" };

export interface TriggerView {
  readonly text: Text;
  /** 人工发起的账号（等宽写在下面一行）；没有为 null。 */
  readonly actorRef: string | null;
}

/** 怎么发起的：manual 写人工并写账号，scheduled 写每天自动，认不出的照原文。 */
export function triggerView(run: Pick<Reconciliation, "trigger" | "actorRef">): TriggerView {
  if (run.trigger === MANUAL) return { text: MANUAL_TEXT, actorRef: run.actorRef };
  if (run.trigger === SCHEDULED) return { text: SCHEDULED_TEXT, actorRef: null };
  return { text: raw(run.trigger), actorRef: run.actorRef };
}

export const NOT_FINISHED: Text = { zh: "还没结束", en: "Not finished" };

/** 没有结束时间：还没结束。只看接口给的 finished_at，不用浏览器时钟。 */
export function isFinished(run: Pick<Reconciliation, "finishedAt">): boolean {
  return run.finishedAt !== null;
}

export const NO_DISCREPANCY: Text = { zh: "没有差异", en: "None" };

/** 差异一列：0 写没有差异，别的写几处；还没结束为 null（页面写减号）。 */
export function discrepancyText(run: Pick<Reconciliation, "finishedAt" | "discrepancyCount">): Text | null {
  if (run.finishedAt === null || run.discrepancyCount === null) return null;
  const n = run.discrepancyCount;
  if (n === 0) return NO_DISCREPANCY;
  return { zh: `${String(n)} 处`, en: String(n) };
}

/** 有差异：页面标红。 */
export function hasDiscrepancy(run: Pick<Reconciliation, "finishedAt" | "discrepancyCount">): boolean {
  return run.finishedAt !== null && run.discrepancyCount !== null && run.discrepancyCount > 0;
}

export const NOT_FINISHED_NOTE: Text = {
  zh: "超过 15 分钟还没结束的，多半是中途出错了，可以再发起一次。",
  en: "A run still not finished after 15 minutes most likely failed partway. You can start another one.",
};
export const COUNT_ONLY_NOTE: Text = {
  zh: "这里只记有几处差异。每一处是什么，去告警里看。",
  en: "This page only counts discrepancies. See Alerts for what each one is.",
};
export const NO_RECONCILIATIONS: Text = {
  zh: "还没有对过账。点“马上对账”，或等每天自动的那一次。",
  en: "No reconciliations yet. Select “Reconcile now” or wait for the daily run.",
};

// ======================================================================================
// 马上对账：正文、回答的归类与提交键
// ======================================================================================

/** 结果未知时可以用同一提交重试，也可以放弃（第 4.3 节）；没有业务引用。 */
export const RECONCILE_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };

/** 正文总是空对象。 */
export function reconcileBody(): Record<string, never> {
  return {};
}

function withCsrf(options: CallOptions) {
  const token = currentSession()?.csrfToken;
  return { ...options, method: "POST" as const, ...(token === undefined ? {} : { csrfToken: token }) };
}

export async function postReconcile(idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(RECONCILIATIONS_PATH, { ...withCsrf(options), body: reconcileBody(), idempotencyKey });
}

/** 409 STATE_CONFLICT 的 reconcile_pending：15 分钟内刚人工发起过一次、还没跑完。 */
export function isReconcilePending(answer: Answer): boolean {
  if (answer.kind !== "business" || answer.status !== 409 || answer.error.code !== "STATE_CONFLICT") return false;
  const details = answer.error.details;
  return isRecord(details) && details.reason === "reconcile_pending";
}

export const STARTED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "已发起对账，一分钟内开始", en: "Reconciliation requested. It starts within a minute." },
  detail: { zh: "过一会儿点“重新读取”看结果。", en: "Select “Reload” shortly to see the result." },
};
export const PENDING_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "15 分钟内刚发起过一次", en: "One was already started in the last 15 minutes" },
  detail: { zh: "等它跑完，或过一会儿再发起。", en: "Wait for it to finish, or try again later." },
};
export const NO_CHANNEL_TITLE: Text = {
  zh: "还没有平台入口，不能对账",
  en: "No platform channels yet, so nothing to reconcile",
};
export const ABANDONED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "这次对账可能已经发起", en: "This reconciliation may already have started" },
  detail: {
    zh: "列表已重新读取，看最上面有没有刚发起的那一次。",
    en: "The list has been reloaded. Check whether the run you started is at the top.",
  },
};
const NOT_STARTED: Text = { zh: "服务暂时不可用，没有发起对账", en: "Service unavailable. Reconciliation was not started." };
const START_AGAIN: Text = { zh: "可以再点“马上对账”。", en: "You can select “Reconcile now” again." };

export type ReconcileOutcome =
  | { readonly kind: "none" }
  /** 202：已发起。带重放标记的另写这次提交之前已成功。 */
  | { readonly kind: "started"; readonly replayed: boolean }
  /** 409 reconcile_pending：提示等它跑完。 */
  | { readonly kind: "pending"; readonly requestId: string | null }
  /** 结果未知后放弃：可能已经发起。 */
  | { readonly kind: "abandoned" }
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

export const NO_RECONCILE_OUTCOME: ReconcileOutcome = { kind: "none" };

function rawDetail(error: ApiError): Text {
  return raw(error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`);
}

function sessionTitle(answer: Extract<Answer, { kind: "session" }>): Text {
  return errorText(answer.status === 401 ? "not_authenticated" : answer.detail);
}

/** 得到一次回答之后上方写什么。进行中与结果未知看提交键的阶段，这里不写。 */
export function reconcileOutcome(answer: Answer): ReconcileOutcome {
  switch (answer.kind) {
    case "success":
      return { kind: "started", replayed: answer.replayed };
    case "business": {
      const { error, requestId } = answer;
      if (isReconcilePending(answer)) return { kind: "pending", requestId };
      // 只有一种情形会得到 422：这个租户还没有平台入口。
      if (error.code === "INVALID_REQUEST") return { kind: "rejected", title: NO_CHANNEL_TITLE, detail: null, requestId };
      const detail = answer.status === 422 ? rawDetail(error) : null;
      return { kind: "rejected", title: errorText(error.code), detail, requestId };
    }
    case "notApplied": {
      const title = answer.code === "UNAVAILABLE" ? NOT_STARTED : errorText(answer.code);
      return { kind: "rejected", title, detail: START_AGAIN, requestId: answer.requestId };
    }
    case "session":
      return { kind: "rejected", title: sessionTitle(answer), detail: null, requestId: answer.requestId };
    case "inProgress":
    case "unknown":
      return NO_RECONCILE_OUTCOME;
  }
}

export interface ReconcileState {
  readonly submission: SubmissionState;
  readonly outcome: ReconcileOutcome;
}

export function openReconcile(ids: IdSource = defaultIds): ReconcileState {
  return { submission: open(RECONCILE_SUBMISSION, ids), outcome: NO_RECONCILE_OUTCOME };
}

/** 点马上对账（结果未知时是用同一提交重试）：在路上的不再发；别的用当前的键（确定的结果之后已换新键）。 */
export function startReconcile(state: ReconcileState): ReconcileState | null {
  const phase = state.submission.phase;
  if (phase === "submitting" || phase === "waiting") return null;
  return { submission: submit(state.submission), outcome: NO_RECONCILE_OUTCOME };
}

/** `REQUEST_IN_PROGRESS` 之后等够了：同键重发；已不在等就不动。 */
export function resendReconcile(state: ReconcileState): ReconcileState | null {
  if (state.submission.phase !== "waiting") return null;
  return { ...state, submission: submit(state.submission) };
}

/**
 * 得到一次回答：成功与确定的业务结果换新键；确定未生效、会话类拒绝与结果未知留着同一个键；进行中等着同键重发。
 * 发起之后不轮询、不自动重新读取：提示里给“重新读取”，由管理员点。
 */
export function reconcileAnswered(state: ReconcileState, answer: Answer, ids: IdSource = defaultIds): ReconcileState {
  if (state.submission.phase !== "submitting") return state;
  const submission = receive(state.submission, answer, ids);
  if (submission.phase === "waiting") return { ...state, submission };
  return { submission, outcome: reconcileOutcome(answer) };
}

/** 结果未知后放弃：解锁、换新键，写可能已经发起；页面接着重新读取列表。 */
export function abandonReconcile(state: ReconcileState, ids: IdSource = defaultIds): ReconcileState {
  if (!canAbandon(state.submission)) return state;
  return { submission: abandon(state.submission, ids), outcome: { kind: "abandoned" } };
}

/** 提交中、等着重发或结果未知：马上对账锁着（结果未知时按钮是用同一提交重试）。 */
export function reconcileLocked(state: ReconcileState): boolean {
  return isLocked(state.submission);
}

// ======================================================================================
// 不变量自查的解析（app/api/ops.py：checked_at、ok、violation_count、至多 100 项 violations）
// ======================================================================================

export interface InvariantReport {
  /** 服务端原文（带 Z 的 UTC）：这次检查的数据库时间。 */
  readonly checkedAt: string;
  /** 违反的总数，可能大于列出的条数。 */
  readonly violationCount: number;
  /** 原样的违反项（对象）。 */
  readonly violations: readonly Readonly<Record<string, unknown>>[];
}

/** `data` 的形状不对为 null；违反项只要求是对象，里面的键照原文留着。 */
export function readInvariantReport(data: unknown): InvariantReport | null {
  if (!isRecord(data)) return null;
  const { checked_at, violation_count, violations } = data;
  if (!isText(checked_at) || !isInt(violation_count) || violation_count < 0 || !Array.isArray(violations)) return null;
  const items: Readonly<Record<string, unknown>>[] = [];
  for (const item of violations) {
    if (!isRecord(item)) return null;
    items.push(item);
  }
  return { checkedAt: checked_at, violationCount: violation_count, violations: items };
}

export type InvariantsResult = { readonly kind: "ok"; readonly report: InvariantReport } | ReadFailure;

export function invariantsNotLoadedText(base: Text): Text {
  return { zh: `${base.zh}，没有查成`, en: `${stripEnd(base.en)}. The check did not run.` };
}

export async function fetchInvariants(options: CallOptions = {}): Promise<InvariantsResult> {
  const answer = await request(INVARIANTS_PATH, options);
  const report = answer.kind === "success" ? readInvariantReport(answer.data) : null;
  if (report === null) return failedWith(answer, invariantsNotLoadedText);
  return { kind: "ok", report };
}

// ======================================================================================
// 六项（app/domain/invariants.py 的 CHECKS，按契约的编号顺序）
// ======================================================================================

export const INVARIANT_CHECKS = [
  "ledger_totals",
  "reserved_vs_orders",
  "pending_dispatch_vs_orders",
  "order_commit_state",
  "merged_sku_lines",
  "channel_pending_vs_orders",
] as const;
export type InvariantCheck = (typeof INVARIANT_CHECKS)[number];

export function isInvariantCheck(check: string): check is InvariantCheck {
  return (INVARIANT_CHECKS as readonly string[]).includes(check);
}

/** 下面“查了哪六项”的大白话。 */
export const CHECK_DESCRIPTIONS: Readonly<Record<InvariantCheck, Text>> = {
  ledger_totals: {
    zh: "账面、预留、不可售、待发，等于流水加起来的数",
    en: "Book balance, reserved, unavailable and awaiting dispatch equal the ledger totals",
  },
  reserved_vs_orders: {
    zh: "已预留的件数，等于没付款订单占着的件数",
    en: "Reserved units equal units held by unpaid orders",
  },
  pending_dispatch_vs_orders: {
    zh: "已付款待发的件数，等于订单里还没寄的件数",
    en: "Units paid and awaiting dispatch equal unsent units on orders",
  },
  order_commit_state: { zh: "每张订单的状态，和它每一行对得上", en: "Each order's status agrees with its lines" },
  merged_sku_lines: {
    zh: "同一订单里相同 SKU 的行没有算重",
    en: "Lines with the same SKU in one order are not counted twice",
  },
  channel_pending_vs_orders: {
    zh: "平台已售未扣的件数，等于平台订单占着的件数",
    en: "Platform units sold but not deducted equal units held by platform orders",
  },
};

/** 违反项表里“哪一项”的名字（不含第 1 项：它按量各写一行）。 */
const CHECK_NAMES: Readonly<Record<Exclude<InvariantCheck, "ledger_totals">, Text>> = {
  reserved_vs_orders: { zh: "已预留的件数", en: "Reserved units" },
  pending_dispatch_vs_orders: { zh: "已付款待发的件数", en: "Units paid, awaiting dispatch" },
  order_commit_state: { zh: "每张订单的状态", en: "Order status" },
  merged_sku_lines: { zh: "相同 SKU 的行", en: "Lines with the same SKU" },
  channel_pending_vs_orders: { zh: "平台已售未扣的件数", en: "Platform units sold, not yet deducted" },
};

export type CheckStatus = "match" | "mismatch" | "incomplete";

export const CHECK_STATUS_TEXT: Readonly<Record<CheckStatus, Text>> = {
  match: { zh: "一致", en: "Match" },
  mismatch: { zh: "对不上", en: "Mismatch" },
  incomplete: { zh: "没列全", en: "Not fully listed" },
};

export interface CheckLine {
  readonly check: InvariantCheck;
  readonly description: Text;
  readonly status: CheckStatus;
}

/**
 * 六项各写什么：列出的违反项里有这一项的写对不上；没有的，总数大于列出的条数时写没列全（没列到的可能就在这一项），
 * 否则写一致。
 */
export function checkLines(report: Pick<InvariantReport, "violationCount" | "violations">): CheckLine[] {
  const listed = new Set(report.violations.map((violation) => violation.check));
  const truncated = report.violationCount > report.violations.length;
  return INVARIANT_CHECKS.map((check) => {
    const status: CheckStatus = listed.has(check) ? "mismatch" : truncated ? "incomplete" : "match";
    return { check, description: CHECK_DESCRIPTIONS[check], status };
  });
}

export type ReportSummary =
  | { readonly kind: "allMatch"; readonly title: Text }
  | { readonly kind: "mismatch"; readonly title: Text; readonly detail: Text };

export const ALL_MATCH_TITLE: Text = { zh: "六项都一致", en: "All six checks match" };
export const DEVELOPER_DETAIL: Text = {
  zh: "这是程序的问题，不是操作的问题。先别用盘点或更正去凑数，把这一页截图发给开发。",
  en: "This is a software fault, not a user error. Do not use counts or corrections to make the numbers fit. Send a screenshot of this page to the developer.",
};

/** 上方的提示：全部一致写六项都一致；有对不上的写几处（没列全时写只列出前几处），提醒先别凑数、截图发给开发。 */
export function reportSummary(report: Pick<InvariantReport, "violationCount" | "violations">): ReportSummary {
  const n = report.violationCount;
  if (n === 0) return { kind: "allMatch", title: ALL_MATCH_TITLE };
  const shown = report.violations.length;
  const title: Text =
    n > shown
      ? {
          zh: `有 ${String(n)} 处对不上，只列出前 ${String(shown)} 处`,
          en: `${String(n)} mismatches. Only the first ${String(shown)} are listed`,
        }
      : { zh: `有 ${String(n)} 处对不上`, en: `${String(n)} ${plural(n, "mismatch", "mismatches")} found` };
  return { kind: "mismatch", title, detail: DEVELOPER_DETAIL };
}

export function checkedAtText(shown: string): Text {
  return { zh: `检查时间 ${shown}（UTC+8）`, en: `Checked ${shown} (UTC+8)` };
}

// ======================================================================================
// 违反项变成表里的行
// ======================================================================================

/** 键值对的原文：文本照原样，别的写成 JSON。 */
export function rawValue(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
}

export interface RawPair {
  readonly key: string;
  readonly value: string;
}

/** 应该是、现在是的一格：数字，前面可带说明（流水条数、最后一条流水的版本、余额版本）。 */
export interface CellValue {
  readonly label: Text | null;
  readonly value: string;
}

export type ViolationRow =
  /** 件数类：SKU（与平台）、应该是、现在是。 */
  | {
      readonly kind: "quantity";
      readonly check: InvariantCheck;
      readonly name: Text;
      readonly skuId: string | null;
      /** 第 6 项的入口；别的为 null（页面写减号）。 */
      readonly channelId: string | null;
      readonly expected: CellValue;
      readonly actual: CellValue;
      /** 认不出的键，照原文。 */
      readonly extras: readonly RawPair[];
    }
  /** 第 4、5 项：没有应该是与现在是，写订单引用、预留状态与行号。 */
  | {
      readonly kind: "order";
      readonly check: InvariantCheck;
      readonly name: Text;
      readonly orderRef: string | null;
      readonly status: string | null;
      readonly lineRefs: readonly string[];
      readonly extras: readonly RawPair[];
    }
  /** 认不出的 check 或形状不对：哪一项写原文，全部键值对照原文。 */
  | { readonly kind: "raw"; readonly name: Text; readonly pairs: readonly RawPair[] };

const QUANTITY_KEYS = ["stock_balance", "reserved", "unavailable", "paid_pending_dispatch"] as const;
type QuantityKey = (typeof QUANTITY_KEYS)[number];

const LEDGER_QUANTITY_NAMES: Readonly<Record<QuantityKey, Text>> = {
  stock_balance: { zh: "账面（按流水算）", en: "Book balance (from ledger)" },
  reserved: { zh: "已预留（按流水算）", en: "Reserved (from ledger)" },
  unavailable: { zh: "不可售（按流水算）", en: "Unavailable (from ledger)" },
  paid_pending_dispatch: { zh: "已付款待发（按流水算）", en: "Paid, awaiting dispatch (from ledger)" },
};
export const ENTRY_COUNT_LABEL: Text = { zh: "流水条数", en: "Ledger entries" };
export const LAST_VERSION_LABEL: Text = { zh: "最后一条流水的版本", en: "Last ledger entry version" };
export const BALANCE_VERSION_LABEL: Text = { zh: "余额版本", en: "Balance version" };

const LEDGER_EXPECTED_KEYS: readonly string[] = [...QUANTITY_KEYS, "entry_count", "max_balance_version_after"];
const LEDGER_ACTUAL_KEYS: readonly string[] = [...QUANTITY_KEYS, "balance_version"];

function plainCell(value: number): CellValue {
  return { label: null, value: String(value) };
}

function pairsOf(violation: Readonly<Record<string, unknown>>, skip: readonly string[], prefix = ""): RawPair[] {
  return Object.entries(violation)
    .filter(([key]) => !skip.includes(key))
    .map(([key, value]) => ({ key: `${prefix}${key}`, value: rawValue(value) }));
}

function rawRow(violation: Readonly<Record<string, unknown>>): ViolationRow {
  const check = violation.check;
  const name = typeof check === "string" ? raw(check) : raw(rawValue(check ?? null));
  return { kind: "raw", name, pairs: pairsOf(violation, ["check"]) };
}

/** 第 1 项：四个量各比各的，流水条数与最后一条流水的版本都和余额版本比；不相等的每个各一行。 */
function ledgerRows(violation: Readonly<Record<string, unknown>>): ViolationRow[] | null {
  const { expected, actual } = violation;
  const skuId = optionalText(violation.sku_id);
  if (!isRecord(expected) || !isRecord(actual) || skuId === undefined) return null;
  for (const key of LEDGER_EXPECTED_KEYS) if (!isInt(expected[key])) return null;
  for (const key of LEDGER_ACTUAL_KEYS) if (!isInt(actual[key])) return null;
  const extras = [
    ...pairsOf(violation, ["check", "pool_id", "sku_id", "expected", "actual"]),
    ...pairsOf(expected, LEDGER_EXPECTED_KEYS, "expected."),
    ...pairsOf(actual, LEDGER_ACTUAL_KEYS, "actual."),
  ];
  const base = { kind: "quantity" as const, check: "ledger_totals" as const, skuId, channelId: null, extras };
  const rows: ViolationRow[] = [];
  for (const key of QUANTITY_KEYS) {
    const want = expected[key] as number;
    const have = actual[key] as number;
    if (want !== have) {
      rows.push({ ...base, name: LEDGER_QUANTITY_NAMES[key], expected: plainCell(want), actual: plainCell(have) });
    }
  }
  const version = actual.balance_version as number;
  const versionCell: CellValue = { label: BALANCE_VERSION_LABEL, value: String(version) };
  const entryCount = expected.entry_count as number;
  if (entryCount !== version) {
    rows.push({ ...base, name: ENTRY_COUNT_LABEL, expected: plainCell(entryCount), actual: versionCell });
  }
  const lastVersion = expected.max_balance_version_after as number;
  if (lastVersion !== version) {
    rows.push({ ...base, name: LAST_VERSION_LABEL, expected: plainCell(lastVersion), actual: versionCell });
  }
  return rows.length === 0 ? null : rows;
}

/** 第 2、3、6 项：应该是与现在是都是整数。 */
function quantityRow(
  check: "reserved_vs_orders" | "pending_dispatch_vs_orders" | "channel_pending_vs_orders",
  violation: Readonly<Record<string, unknown>>,
): ViolationRow | null {
  const { expected, actual } = violation;
  const skuId = optionalText(violation.sku_id);
  const withChannel = check === "channel_pending_vs_orders";
  const channelId = withChannel ? optionalText(violation.channel_id) : null;
  if (!isInt(expected) || !isInt(actual) || skuId === undefined || channelId === undefined) return null;
  const known = ["check", "pool_id", "sku_id", "expected", "actual", ...(withChannel ? ["channel_id"] : [])];
  return {
    kind: "quantity",
    check,
    name: CHECK_NAMES[check],
    skuId,
    channelId,
    expected: plainCell(expected),
    actual: plainCell(actual),
    extras: pairsOf(violation, known),
  };
}

/** 第 4、5 项：订单引用、预留状态与 line_refs。 */
function orderRow(check: "order_commit_state" | "merged_sku_lines", violation: Readonly<Record<string, unknown>>): ViolationRow | null {
  const orderRef = optionalText(violation.order_ref);
  const status = optionalText(violation.status);
  const refs: unknown = violation.line_refs;
  if (orderRef === undefined || status === undefined || !Array.isArray(refs)) return null;
  const lineRefs: string[] = [];
  for (const ref of refs as unknown[]) {
    if (typeof ref !== "string") return null;
    lineRefs.push(ref);
  }
  return {
    kind: "order",
    check,
    name: CHECK_NAMES[check],
    orderRef,
    status,
    lineRefs,
    extras: pairsOf(violation, ["check", "reservation_id", "order_ref", "status", "line_refs"]),
  };
}

/** 一项违反变成表里的几行（第 1 项不相等的每个量各一行）；认不出的 check 与形状不对的照原文一行，不丢。 */
export function violationRows(violation: Readonly<Record<string, unknown>>): ViolationRow[] {
  const check = violation.check;
  const rows = typeof check === "string" && isInvariantCheck(check) ? knownRows(check, violation) : null;
  return rows ?? [rawRow(violation)];
}

function knownRows(check: InvariantCheck, violation: Readonly<Record<string, unknown>>): ViolationRow[] | null {
  switch (check) {
    case "ledger_totals":
      return ledgerRows(violation);
    case "reserved_vs_orders":
    case "pending_dispatch_vs_orders":
    case "channel_pending_vs_orders": {
      const row = quantityRow(check, violation);
      return row === null ? null : [row];
    }
    case "order_commit_state":
    case "merged_sku_lines": {
      const row = orderRow(check, violation);
      return row === null ? null : [row];
    }
  }
}

/** 列出的全部违反项变成的行，按接口给的先后。 */
export function reportRows(report: Pick<InvariantReport, "violations">): ViolationRow[] {
  return report.violations.flatMap(violationRows);
}

/** 订单类的一格：预留状态与行号。 */
export function orderStateText(row: Extract<ViolationRow, { kind: "order" }>): Text {
  const status = row.status ?? "—";
  const lines = row.lineRefs.length === 0 ? "—" : row.lineRefs.join(", ");
  return { zh: `预留状态 ${status}；行 ${lines}`, en: `Reservation status ${status}; lines ${lines}` };
}

/** 这些行里的 `sku_id`，去重、按出现的先后。 */
export function rowSkuIds(rows: readonly ViolationRow[]): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    if (row.kind === "quantity" && row.skuId !== null && !ids.includes(row.skuId)) ids.push(row.skuId);
  }
  return ids;
}

/** 这些行里有平台入口：要读 GET pools 换平台名。 */
export function rowsNeedChannels(rows: readonly ViolationRow[]): boolean {
  return rows.some((row) => row.kind === "quantity" && row.channelId !== null);
}

/** SKU 的链接：配额页。 */
export function violationSkuHref(skuId: string): string {
  return skuPagePath(skuId);
}

/** 平台一列：按 GET pools 换成平台名；读不到入口或入口没有平台时写 `channel_id`。 */
export function violationPlatform(channels: readonly PlatformChannel[] | null, channelId: string): Text {
  const platform = channels?.find((candidate) => candidate.channelId === channelId)?.platform ?? null;
  return platform === null ? raw(channelId) : platformName(platform);
}

/** 读这几个 SKU 的编码；一个也没有时不发请求。 */
export async function fetchViolationSkuCodes(skuIds: readonly string[], options: CallOptions = {}): Promise<SkusResult> {
  return fetchSkusByIds(skuIds, options);
}

export type CheckChannelsResult = { readonly kind: "ok"; readonly channels: readonly PlatformChannel[] } | ReadFailure;

/** 平台入口（含停用的），按 `channel_id` 升序；读失败时页面写 `channel_id`。 */
export async function fetchCheckChannels(options: CallOptions = {}): Promise<CheckChannelsResult> {
  const answer = await request(POOLS_PATH, options);
  const pools = answer.kind === "success" ? readPools(answer.data) : null;
  if (pools === null) return failedWith(answer, (base) => base);
  return { kind: "ok", channels: platformChannels(pools) };
}
