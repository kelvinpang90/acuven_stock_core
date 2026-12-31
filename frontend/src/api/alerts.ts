// 告警页（docs/ADMIN_FRONTEND.md 0.10 第 2.2 节“告警”一行，第 4.1–4.7、5 节；PLATFORM_CHANNELS 第 8 节）：
// 读 GET alerts?acked=&after=&limit=、确认 POST alerts/{alert_id}/ack、记“继续卖还是先停” POST incident-decisions
// （CORE-TASK-125），SKU 编码用 GET skus?ids= 换，平台入口取 GET pools，都在 /api/v1/admin 下。
// 未确认（缺省）与已确认两个标签放在查询串的 acked；八种告警的名称、说明与点进去的地方照视觉稿 AlertStates 的表，
// 认不出的种类照原文。确认每行各用各的提交键，一行提交中或结果未知时别的行照常。决定只是记录，不会真的停售。
// 解析、文字、去处、正文与回答的归类都是导出的纯函数（alerts.test.ts），页面只接线。文字返回中英两份（Text）。

import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { pageParams } from "../lib/paging";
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
import { fetchSkusByIds, platformChannels, type PlatformChannel, type SkusResult } from "./listings";
import { platformOrderHref, resultCodeView } from "./platformOrders";
import { currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import {
  POOLS_PATH,
  baseFailure,
  notLoadedText,
  platformName,
  readPools,
  reasonProblem,
  reasonProblemText,
  skuPagePath,
  type ListResult,
  type ReadFailure,
} from "./stock";

export const ALERTS_PATH = "/api/v1/admin/alerts";
export const INCIDENT_DECISIONS_PATH = "/api/v1/admin/incident-decisions";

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

// ======================================================================================
// 标签与查询串
// ======================================================================================

export type AlertsTab = "unacked" | "acked";

export const ACKED_PARAM = "acked";

/** 查询串里的 acked 只认 `true` 与 `false`；`true` 是已确认，别的（含不带、认不出的值）都是未确认。 */
export function readAlertsQuery(search: string): AlertsTab {
  return new URLSearchParams(search).get(ACKED_PARAM) === "true" ? "acked" : "unacked";
}

/** 标签的站内地址：未确认是缺省，不带查询串；已确认带 `acked=true`。 */
export function alertsHref(tab: AlertsTab): string {
  const base = pathFor("alerts");
  return tab === "acked" ? `${base}?${new URLSearchParams({ [ACKED_PARAM]: "true" }).toString()}` : base;
}

export const TABS: readonly { readonly tab: AlertsTab; readonly label: Text }[] = [
  { tab: "unacked", label: { zh: "未确认", en: "Unacknowledged" } },
  { tab: "acked", label: { zh: "已确认", en: "Acknowledged" } },
];

/** 一页告警：acked 总是写明；第一页不带 `after`，游标原样带回。 */
export function alertsPath(tab: AlertsTab, after: string | null): string {
  const params = new URLSearchParams({ [ACKED_PARAM]: tab === "acked" ? "true" : "false" });
  return `${ALERTS_PATH}?${pageParams(after, params).toString()}`;
}

export function ackPath(alertId: string): string {
  return `${ALERTS_PATH}/${encodeURIComponent(alertId)}/ack`;
}

export function emptyAlertsText(tab: AlertsTab): Text {
  return tab === "acked"
    ? { zh: "还没有确认过的告警。", en: "No acknowledged alerts yet." }
    : { zh: "没有未确认的告警。", en: "No unacknowledged alerts." };
}

// ======================================================================================
// 告警的解析（app/services/platform_alerts.py 的 alert_representation）
// ======================================================================================

export interface Alert {
  readonly alertId: string;
  readonly kind: string;
  readonly channelId: string | null;
  /** 入口的平台；订单类的告警不带入口，为 null。 */
  readonly platform: string | null;
  readonly skuId: string | null;
  readonly platformOrderRowId: string | null;
  readonly orderRef: string | null;
  /** 不是对象（含 null）为 null。 */
  readonly detail: Readonly<Record<string, unknown>> | null;
  /** 服务端原文（带 Z 的 UTC）；页面用 TimeText 按 UTC+8 显示。 */
  readonly createdAt: string;
  readonly notifyCount: number;
  /** 不为空就是超时没处理。 */
  readonly escalatedAt: string | null;
  readonly ackedAt: string | null;
  readonly ackedActorRef: string | null;
}

/** 可为空的文本：null 或不带为 null，形状不对为 undefined。 */
function optionalText(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return isText(value) ? value : undefined;
}

export function readAlert(value: unknown): Alert | null {
  if (!isRecord(value)) return null;
  const { alert_id, kind, created_at, notify_count } = value;
  if (!isText(alert_id) || !isText(kind) || !isText(created_at)) return null;
  if (!isInt(notify_count) || notify_count < 0) return null;
  const channelId = optionalText(value.channel_id);
  const platform = optionalText(value.platform);
  const skuId = optionalText(value.sku_id);
  const platformOrderRowId = optionalText(value.platform_order_row_id);
  const orderRef = optionalText(value.order_ref);
  const escalatedAt = optionalText(value.escalated_at);
  const ackedAt = optionalText(value.acked_at);
  const ackedActorRef = optionalText(value.acked_actor_ref);
  if (
    channelId === undefined ||
    platform === undefined ||
    skuId === undefined ||
    platformOrderRowId === undefined ||
    orderRef === undefined ||
    escalatedAt === undefined ||
    ackedAt === undefined ||
    ackedActorRef === undefined
  ) {
    return null;
  }
  return {
    alertId: alert_id,
    kind,
    channelId,
    platform,
    skuId,
    platformOrderRowId,
    orderRef,
    detail: isRecord(value.detail) ? value.detail : null,
    createdAt: created_at,
    notifyCount: notify_count,
    escalatedAt,
    ackedAt,
    ackedActorRef,
  };
}

export interface AlertsPage {
  readonly items: readonly Alert[];
  /** 不透明文本，原样作下一页的 `after`。 */
  readonly nextCursor: string | null;
}

/** `data`：`{"items", "next_cursor"}`；形状不对为 null。 */
export function readAlertsPage(data: unknown): AlertsPage | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const next = data.next_cursor;
  if (next !== null && !isText(next)) return null;
  const items: Alert[] = [];
  for (const item of data.items) {
    const alert = readAlert(item);
    if (alert === null) return null;
    items.push(alert);
  }
  return { items, nextCursor: next };
}

// ======================================================================================
// 八种告警的名称与说明（视觉稿 AlertStates 的表）
// ======================================================================================

/** 取值以 app/domain/platform_auth.py 的 ALERT_KINDS 为准。 */
export const ALERT_KINDS = [
  "auth_failed",
  "core_rejected",
  "inbox_stuck",
  "publish_failed",
  "readback_mismatch",
  "over_allocated",
  "reconcile_discrepancy",
  "invariant_violation",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export function isAlertKind(kind: string): kind is AlertKind {
  return (ALERT_KINDS as readonly string[]).includes(kind);
}

const KIND_NAMES: Readonly<Record<AlertKind, Text>> = {
  auth_failed: { zh: "平台授权失效", en: "Platform authorization failed" },
  core_rejected: { zh: "订单没扣成库存", en: "Order could not deduct stock" },
  inbox_stuck: { zh: "平台通知卡住了", en: "Platform notifications stuck" },
  publish_failed: { zh: "库存没写到平台", en: "Stock not sent to platform" },
  readback_mismatch: { zh: "平台上的数和配额不一样", en: "Platform stock differs from quota" },
  over_allocated: { zh: "分出去的比能卖的多", en: "More allocated than available" },
  reconcile_discrepancy: { zh: "对账发现差异", en: "Reconciliation discrepancy" },
  invariant_violation: { zh: "账对不上", en: "Invariant check failed" },
};

/** 告警的名称；认不出的种类照原文。 */
export function alertName(kind: string): Text {
  return isAlertKind(kind) ? KIND_NAMES[kind] : raw(kind);
}

export const AUTH_FAILED_LINE: Text = {
  zh: "平台不认授权了，订单和库存都停了",
  en: "Authorization not accepted. Orders and stock have stopped",
};
export const PUBLISH_REJECTED: Text = { zh: "平台拒绝了这次写入", en: "The platform rejected the update" };
export const PUBLISH_UNKNOWN: Text = { zh: "不知道写成没有", en: "We do not know if the update went through" };

/** 对账的四种差异（app/services/platform_reconcile.py 的 code）。 */
const DISCREPANCY_TEXT: Readonly<Record<string, Text>> = {
  pending_events: { zh: "平台有新动作，这里还没处理", en: "New platform activity not processed here" },
  cancelled_mismatch: { zh: "平台上已取消，这里没取消", en: "Cancelled on the platform, not here" },
  shipped_mismatch: { zh: "平台上已交运，这里没交运", en: "Dispatched on the platform, not here" },
  missing_on_platform: { zh: "这里有这张订单，平台上找不到", en: "Order exists here but not on the platform" },
};

/** 名称下面一行：一句话，后面可附原码（等宽）。两样都可能没有其中之一。 */
export interface AlertDetail {
  readonly text: Text | null;
  readonly code: string | null;
}

function intOf(detail: Readonly<Record<string, unknown>>, key: string): number | null {
  const value = detail[key];
  return isInt(value) ? value : null;
}

function textOf(detail: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = detail[key];
  return isText(value) ? value : null;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function stuckText(detail: Readonly<Record<string, unknown>>): Text | null {
  const events = intOf(detail, "event_count");
  if (events !== null) {
    return {
      zh: `有 ${String(events)} 条通知一直没处理完`,
      en: `${String(events)} ${plural(events, "notification", "notifications")} still not processed`,
    };
  }
  const orders = intOf(detail, "order_count");
  if (orders !== null) {
    return {
      zh: `有 ${String(orders)} 张新订单一直没处理完`,
      en: `${String(orders)} new ${plural(orders, "order", "orders")} still not processed`,
    };
  }
  return null;
}

function publishText(result: string): Text {
  if (result === "failed") return PUBLISH_REJECTED;
  if (result === "unknown") return PUBLISH_UNKNOWN;
  return raw(result);
}

/**
 * 名称下面一行写什么。平台授权失效是固定的一句；别的用 detail，detail 为空或缺键时为 null（只写名称）；
 * 认不出的种类为 null。
 */
export function alertDetail(alert: Pick<Alert, "kind" | "detail">): AlertDetail | null {
  if (alert.kind === "auth_failed") return { text: AUTH_FAILED_LINE, code: null };
  const detail = alert.detail;
  if (detail === null) return null;
  switch (alert.kind) {
    case "core_rejected": {
      const code = textOf(detail, "result_code");
      if (code === null) return null;
      return { text: resultCodeView(code, "held").name, code };
    }
    case "inbox_stuck": {
      const text = stuckText(detail);
      return text === null ? null : { text, code: null };
    }
    case "publish_failed": {
      const result = textOf(detail, "result");
      if (result === null) return null;
      return { text: publishText(result), code: textOf(detail, "error_code") };
    }
    case "readback_mismatch": {
      const quota = intOf(detail, "quota");
      const onPlatform = intOf(detail, "platform_quantity");
      if (quota === null || onPlatform === null) return null;
      const text = {
        zh: `配额 ${String(quota)}，平台上是 ${String(onPlatform)}`,
        en: `Quota ${String(quota)}, platform shows ${String(onPlatform)}`,
      };
      return { text, code: null };
    }
    case "over_allocated": {
      const unallocated = intOf(detail, "unallocated");
      if (unallocated === null) return null;
      return { text: { zh: `未分配 ${String(unallocated)}`, en: `Unallocated ${String(unallocated)}` }, code: null };
    }
    case "reconcile_discrepancy": {
      const code = textOf(detail, "code");
      if (code === null) return null;
      const text = Object.hasOwn(DISCREPANCY_TEXT, code) ? DISCREPANCY_TEXT[code] : undefined;
      return text === undefined ? { text: null, code } : { text, code: null };
    }
    case "invariant_violation": {
      const n = intOf(detail, "violation_count");
      if (n === null) return null;
      const text = { zh: `自查出 ${String(n)} 处`, en: `${String(n)} ${plural(n, "mismatch", "mismatches")} found` };
      return { text, code: null };
    }
    default:
      return null;
  }
}

export const OVERDUE_BADGE: Text = { zh: "超时没处理", en: "Overdue" };

/** escalated_at 不为空：超时没处理。 */
export function isOverdue(alert: Alert): boolean {
  return alert.escalatedAt !== null;
}

export function notifyCountText(n: number): Text {
  return { zh: `${String(n)} 次`, en: `${String(n)} ${plural(n, "time", "times")}` };
}

// ======================================================================================
// 平台与订单
// ======================================================================================

/** order_ref 的开头（app/domain/platform_events.py 的 PLATFORM_PREFIXES）→ 平台。 */
const ORDER_REF_PLATFORMS: Readonly<Record<string, string>> = { shp: "shopee", tts: "tiktok_shop" };
const REF_SEPARATOR = ":";

/** 按 order_ref 的开头认平台；认不出或没有为 null。 */
export function orderRefPlatform(orderRef: string | null): string | null {
  if (orderRef === null) return null;
  const head = orderRef.split(REF_SEPARATOR)[0] ?? "";
  return Object.hasOwn(ORDER_REF_PLATFORMS, head) ? (ORDER_REF_PLATFORMS[head] ?? null) : null;
}

/** 订单写 order_ref 的最后一段（平台订单号）。 */
export function orderRefTail(orderRef: string): string {
  const parts = orderRef.split(REF_SEPARATOR);
  const tail = parts[parts.length - 1] ?? "";
  return tail === "" ? orderRef : tail;
}

/** 平台一列：取 platform；为空而 order_ref 不为空的按开头认；都没有为 null（页面写减号）。 */
export function alertPlatform(alert: Pick<Alert, "platform" | "orderRef">): Text | null {
  if (alert.platform !== null) return platformName(alert.platform);
  const fromRef = orderRefPlatform(alert.orderRef);
  return fromRef === null ? null : platformName(fromRef);
}

// ======================================================================================
// 点进去的地方
// ======================================================================================

export const CONNECTIONS_LABEL: Text = { zh: "连接页", en: "Connections" };
export const INVARIANTS_LABEL: Text = { zh: "不变量自查", en: "Invariant checks" };

export type AlertTarget =
  /** 这张平台订单：写订单号（order_ref 的最后一段；没有 order_ref 时写 ID）。 */
  | { readonly kind: "order"; readonly href: string; readonly label: string }
  /** 这个 SKU 的配额页：写 SKU 编码，没读到写 ID（`skuLabel`）。 */
  | { readonly kind: "sku"; readonly href: string; readonly skuId: string }
  | { readonly kind: "connections"; readonly href: string }
  /** 不变量自查页。 */
  | { readonly kind: "invariants"; readonly href: string }
  /** 没有去处：页面写减号。 */
  | { readonly kind: "none" };

/**
 * 按这一条有什么决定去处：有 platform_order_row_id 的去这张平台订单，有 sku_id 的去这个 SKU 的配额页；
 * 平台授权失效与只有入口的平台通知卡住了去连接页；账对不上去不变量自查页。认不出的种类有订单或 SKU 的照样去，只有入口的不给链接。
 */
export function alertTarget(
  alert: Pick<Alert, "kind" | "skuId" | "platformOrderRowId" | "orderRef" | "channelId">,
): AlertTarget {
  if (alert.platformOrderRowId !== null) {
    const label = alert.orderRef === null ? alert.platformOrderRowId : orderRefTail(alert.orderRef);
    return { kind: "order", href: platformOrderHref(alert.platformOrderRowId), label };
  }
  if (alert.skuId !== null) return { kind: "sku", href: skuPagePath(alert.skuId), skuId: alert.skuId };
  if (alert.kind === "auth_failed" || alert.kind === "inbox_stuck") {
    return { kind: "connections", href: pathFor("connections") };
  }
  if (alert.kind === "invariant_violation") return { kind: "invariants", href: pathFor("invariants") };
  return { kind: "none" };
}

/** SKU 的链接文字：读到的编码；没读到写 ID。 */
export function skuLabel(codes: ReadonlyMap<string, string>, skuId: string): string {
  return codes.get(skuId) ?? skuId;
}

// ======================================================================================
// 读一页（连同这一页 SKU 的编码）
// ======================================================================================

/** 这一页的 `sku_id`，去重、按出现的先后。 */
export function alertSkuIds(alerts: readonly Alert[]): string[] {
  const ids: string[] = [];
  for (const alert of alerts) {
    if (alert.skuId !== null && !ids.includes(alert.skuId)) ids.push(alert.skuId);
  }
  return ids;
}

/** 读到的编码并进已有的；读失败的不动（页面写 ID）。 */
export function mergeCodes(codes: ReadonlyMap<string, string>, result: SkusResult): ReadonlyMap<string, string> {
  if (result.kind !== "ok" || result.skus.size === 0) return codes;
  const merged = new Map(codes);
  for (const [skuId, sku] of result.skus) merged.set(skuId, sku.skuCode);
  return merged;
}

function failedWith(answer: Answer, text: (base: Text) => Text): ReadFailure {
  // 读请求得到 401：弹出重新登录；页面照样写读失败，登录后点重试。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: text(baseFailure(answer)), requestId: answer.requestId };
}

export type AlertsResult = ListResult<Alert>;

export async function fetchAlertsPage(tab: AlertsTab, after: string | null, options: CallOptions = {}): Promise<AlertsResult> {
  const answer = await request(alertsPath(tab, after), options);
  const page = answer.kind === "success" ? readAlertsPage(answer.data) : null;
  if (page === null) return failedWith(answer, notLoadedText);
  return { kind: "ok", items: page.items, nextCursor: page.nextCursor };
}

/** 读这几个 SKU 的编码；一个也没有时不发请求。 */
export async function fetchAlertSkuCodes(skuIds: readonly string[], options: CallOptions = {}): Promise<SkusResult> {
  return fetchSkusByIds(skuIds, options);
}

// ======================================================================================
// 确认：每行各用各的提交键
// ======================================================================================

/** 结果未知时可以用同一提交重试，也可以放弃（第 4.3 节）；没有业务引用。 */
export const ACK_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };

export interface AckRow {
  /** 点确认时的这一条：重新读取后不在这一页了也照它显示。 */
  readonly alert: Alert;
  readonly submission: SubmissionState;
}

/** 按 alert_id。只放点过确认、还没有确定结果的行。 */
export type AckRows = ReadonlyMap<string, AckRow>;

export const NO_ACK_ROWS: AckRows = new Map();

function withRow(rows: AckRows, row: AckRow): AckRows {
  const next = new Map(rows);
  next.set(row.alert.alertId, row);
  return next;
}

function withoutRow(rows: AckRows, alertId: string): AckRows {
  if (!rows.has(alertId)) return rows;
  const next = new Map(rows);
  next.delete(alertId);
  return next;
}

/** 提交中、等着重发或结果未知：这一行锁着，重新读取之后不在这一页了也留在表里。 */
export function ackPending(row: AckRow | undefined): boolean {
  return row !== undefined && isLocked(row.submission);
}

export type AckStart = { readonly rows: AckRows; readonly key: string } | null;

/**
 * 点这一行的确认（结果未知时是用同一提交重试）：在路上的不再发；确定未生效、会话类拒绝与结果未知之后用同一个键，
 * 别的开一个新键。正文总是空对象。
 */
export function startAck(rows: AckRows, alert: Alert, ids: IdSource = defaultIds): AckStart {
  const row = rows.get(alert.alertId);
  if (row !== undefined && (row.submission.phase === "submitting" || row.submission.phase === "waiting")) return null;
  const submission = submit(row === undefined ? open(ACK_SUBMISSION, ids) : row.submission);
  return { rows: withRow(rows, { alert: row?.alert ?? alert, submission }), key: submission.key };
}

/** `REQUEST_IN_PROGRESS` 之后等够了：同键重发；这一行已不在等就不动。 */
export function resendAck(rows: AckRows, alertId: string): AckStart {
  const row = rows.get(alertId);
  if (row?.submission.phase !== "waiting") return null;
  const submission = submit(row.submission);
  return { rows: withRow(rows, { ...row, submission }), key: submission.key };
}

/** 409 STATE_CONFLICT 的 already_acked：已经有人确认过了，当作成功。 */
export function isAlreadyAcked(answer: Answer): boolean {
  if (answer.kind !== "business" || answer.status !== 409 || answer.error.code !== "STATE_CONFLICT") return false;
  const details = answer.error.details;
  return isRecord(details) && details.reason === "already_acked";
}

export type AckOutcome =
  | { readonly kind: "acked"; readonly replayed: boolean }
  | { readonly kind: "alreadyAcked" }
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

export const ACKED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "已确认，不再提醒", en: "Acknowledged. No more reminders." },
  detail: {
    zh: "问题还没处理的，点 SKU 或订单进去处理。",
    en: "If the problem is not fixed yet, open the SKU or order.",
  },
};
export const ALREADY_ACKED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "这条已经有人确认过了", en: "Already acknowledged by someone else" },
  detail: { zh: "页面已重新读取。", en: "The page has been reloaded." },
};
const NOT_ACKED: Text = { zh: "服务暂时不可用，没有确认", en: "Service unavailable. Not acknowledged." };
const ACK_AGAIN: Text = { zh: "可以再点确认。", en: "You can select Acknowledge again." };

function rawDetail(error: ApiError): Text {
  return raw(error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`);
}

function sessionTitle(answer: Extract<Answer, { kind: "session" }>): Text {
  return errorText(answer.status === 401 ? "not_authenticated" : answer.detail);
}

/** 确认得到一次回答之后页面上方写什么；进行中与结果未知写在这一行里，这里为 null。 */
export function ackOutcome(answer: Answer): AckOutcome | null {
  switch (answer.kind) {
    case "success":
      return { kind: "acked", replayed: answer.replayed };
    case "business": {
      if (isAlreadyAcked(answer)) return { kind: "alreadyAcked" };
      const { error, requestId } = answer;
      const detail = error.code === "INVALID_REQUEST" ? rawDetail(error) : null;
      return { kind: "rejected", title: errorText(error.code), detail, requestId };
    }
    case "notApplied": {
      const title = answer.code === "UNAVAILABLE" ? NOT_ACKED : errorText(answer.code);
      return { kind: "rejected", title, detail: ACK_AGAIN, requestId: answer.requestId };
    }
    case "session":
      return { kind: "rejected", title: sessionTitle(answer), detail: null, requestId: answer.requestId };
    case "inProgress":
    case "unknown":
      return null;
  }
}

export interface AckAnswered {
  readonly rows: AckRows;
  /** 页面上方的提示；null 不换。 */
  readonly outcome: AckOutcome | null;
  /** 确认了（含已经有人确认过）：重新读取这一页。 */
  readonly reload: boolean;
}

/**
 * 这一行得到一次回答。确认了、已经有人确认过与别的确定结果：这一行不再留着（下次点确认是新的提交键）；
 * 确定未生效、会话类拒绝与结果未知留着同一个键；进行中等着同键重发。别的行不动。
 */
export function ackAnswered(rows: AckRows, alertId: string, answer: Answer, ids: IdSource = defaultIds): AckAnswered {
  const row = rows.get(alertId);
  if (row?.submission.phase !== "submitting") return { rows, outcome: null, reload: false };
  const submission = receive(row.submission, answer, ids);
  const outcome = ackOutcome(answer);
  if (answer.kind === "success" || answer.kind === "business") {
    const reload = answer.kind === "success" || outcome?.kind === "alreadyAcked";
    return { rows: withoutRow(rows, alertId), outcome, reload };
  }
  return { rows: withRow(rows, { ...row, submission }), outcome, reload: false };
}

/** 结果未知后放弃：这一行不再留着；页面接着重新读取这一页。 */
export function abandonAck(rows: AckRows, alertId: string): AckRows {
  const row = rows.get(alertId);
  if (row === undefined || !canAbandon(row.submission)) return rows;
  return withoutRow(rows, alertId);
}

/**
 * 表里的行：未确认的这一页，加上提交中或结果未知、重新读取之后不在这一页的行；按发生时间、alert_id 倒序（最新的在最上面）。
 * 已确认的标签只列这一页。
 */
export function displayAlerts(items: readonly Alert[], rows: AckRows, tab: AlertsTab): Alert[] {
  if (tab === "acked") return [...items];
  const shown = new Set(items.map((alert) => alert.alertId));
  const extras = [...rows.values()]
    .filter((row) => ackPending(row) && !shown.has(row.alert.alertId))
    .map((row) => row.alert);
  if (extras.length === 0) return [...items];
  return [...items, ...extras].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
    return a.alertId < b.alertId ? 1 : a.alertId > b.alertId ? -1 : 0;
  });
}

function withCsrf(options: CallOptions) {
  const token = currentSession()?.csrfToken;
  return { ...options, method: "POST" as const, ...(token === undefined ? {} : { csrfToken: token }) };
}

/** 确认一条：正文是空对象。 */
export async function postAck(alertId: string, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(ackPath(alertId), { ...withCsrf(options), body: {}, idempotencyKey });
}

// ======================================================================================
// 继续卖还是先停：平台入口（GET pools）
// ======================================================================================

export type DecisionChannelsResult = { readonly kind: "ok"; readonly channels: readonly PlatformChannel[] } | ReadFailure;

export function decisionChannelsNotLoadedText(base: Text): Text {
  return { zh: `${base.zh}，没有读到平台入口`, en: `${stripEnd(base.en)}. The platform channels were not loaded.` };
}

/** 平台取 GET pools 的 platform 入口（含停用的），按 `channel_id` 升序。 */
export async function fetchDecisionChannels(options: CallOptions = {}): Promise<DecisionChannelsResult> {
  const answer = await request(POOLS_PATH, options);
  const pools = answer.kind === "success" ? readPools(answer.data) : null;
  if (pools === null) return failedWith(answer, decisionChannelsNotLoadedText);
  return { kind: "ok", channels: platformChannels(pools) };
}

/** 下拉里一个入口的名字：平台名；没有平台时写 `channel_id`。 */
export function decisionChannelText(channel: PlatformChannel): Text {
  return platformName(channel.platform ?? channel.channelId);
}

// ======================================================================================
// 继续卖还是先停：表单、检查与正文
// ======================================================================================

export const DECISIONS = ["continue_selling", "stop_selling"] as const;
export type Decision = (typeof DECISIONS)[number];

export const DECISION_LABELS: Readonly<Record<Decision, { readonly name: Text; readonly hint: Text }>> = {
  continue_selling: {
    name: { zh: "继续卖", en: "Keep selling" },
    hint: { zh: "问题不大，边卖边查", en: "Minor issue, investigate while selling" },
  },
  stop_selling: {
    name: { zh: "先停售", en: "Stop selling" },
    hint: { zh: "怕超卖，先停下来", en: "Risk of overselling, stop first" },
  },
};

/** 下拉里“两个平台都算”的值：正文不带 channel_id。 */
export const BOTH_PLATFORMS = "";

export interface DecisionForm {
  /** 不预先选好。 */
  readonly decision: Decision | null;
  /** 选中的 `channel_id`；两个平台都算为 `BOTH_PLATFORMS`。 */
  readonly channelId: string;
  readonly reason: string;
}

export const EMPTY_DECISION_FORM: DecisionForm = { decision: null, channelId: BOTH_PLATFORMS, reason: "" };

export const DECISION_REQUIRED: Text = { zh: "请选继续卖还是先停售", en: "Choose keep selling or stop selling" };

export interface DecisionErrors {
  readonly decision: Text | null;
  readonly reason: Text | null;
}

export const NO_DECISION_ERRORS: DecisionErrors = { decision: null, reason: null };

/** 全查一遍：决定没选、原因不合 reasonProblem 的规则都标出来。 */
export function decisionErrors(form: DecisionForm): DecisionErrors {
  const reason = reasonProblem(form.reason);
  return {
    decision: form.decision === null ? DECISION_REQUIRED : null,
    reason: reason === null ? null : reasonProblemText(reason),
  };
}

export function hasDecisionErrors(errors: DecisionErrors): boolean {
  return errors.decision !== null || errors.reason !== null;
}

/** `POST incident-decisions` 的正文：两个平台都算时不带 channel_id 键。 */
export interface DecisionBody {
  readonly decision: Decision;
  readonly channel_id?: string;
  readonly reason: string;
}

export type DecisionBodyResult =
  | { readonly kind: "invalid"; readonly errors: DecisionErrors }
  | { readonly kind: "ready"; readonly body: DecisionBody };

/** 检查通过才拼正文（原因去首尾空白）；有一处不对就不发请求。 */
export function buildDecisionBody(form: DecisionForm): DecisionBodyResult {
  const errors = decisionErrors(form);
  if (hasDecisionErrors(errors) || form.decision === null) return { kind: "invalid", errors };
  return {
    kind: "ready",
    body: {
      decision: form.decision,
      ...(form.channelId === BOTH_PLATFORMS ? {} : { channel_id: form.channelId }),
      reason: form.reason.trim(),
    },
  };
}

export async function postDecision(body: DecisionBody, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(INCIDENT_DECISIONS_PATH, { ...withCsrf(options), body, idempotencyKey });
}

// ======================================================================================
// 继续卖还是先停：回答的归类
// ======================================================================================

/** 结果未知时可以用同一提交重试，也可以放弃；没有业务引用。 */
export const DECISION_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };

export type DecisionOutcome =
  | { readonly kind: "none" }
  /** 记下了：标题要用平台名，页面用 `recordedTitle` 拼。带重放标记的另写这次提交之前已成功。 */
  | { readonly kind: "recorded"; readonly body: DecisionBody; readonly replayed: boolean }
  /** 结果未知后放弃：可能已经记下。 */
  | { readonly kind: "abandoned" }
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

export const NO_DECISION_OUTCOME: DecisionOutcome = { kind: "none" };

const DECISION_IN_TITLE: Readonly<Record<Decision, Text>> = {
  continue_selling: { zh: "继续卖", en: "keep selling" },
  stop_selling: { zh: "先停售", en: "stop selling" },
};
const BOTH_IN_TITLE: Text = { zh: "两个平台", en: "both platforms" };

/** 记下的那个平台：两个平台都算为 null；读不到入口时写 `channel_id`。 */
export function decisionChannelName(channels: readonly PlatformChannel[], channelId: string | undefined): Text | null {
  if (channelId === undefined) return null;
  const channel = channels.find((candidate) => candidate.channelId === channelId);
  return channel === undefined ? raw(channelId) : decisionChannelText(channel);
}

/** “决定已记下：先停售，TikTok Shop”。 */
export function recordedTitle(decision: Decision, channel: Text | null): Text {
  const what = DECISION_IN_TITLE[decision];
  const where = channel ?? BOTH_IN_TITLE;
  return { zh: `决定已记下：${what.zh}，${where.zh}`, en: `Decision recorded: ${what.en}, ${where.en}` };
}

export const RECORDED_DETAIL: Text = {
  zh: "记在审计记录的平台运营日志里。这里没有替你停售。",
  en: "Saved in the Platform operations log of the audit log. Sales have not been stopped for you.",
};
export const ABANDONED_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "这个决定可能已经记下", en: "This decision may already be recorded" },
  detail: {
    zh: "在审计记录的平台运营日志里能看到。多记一条不影响库存。填的内容还在。",
    en: "You can see it in the Platform operations log of the audit log. Recording it twice does not affect stock. Your entries are still here.",
  },
};
const NOT_RECORDED: Text = { zh: "服务暂时不可用，没有记下", en: "Service unavailable. Nothing was recorded." };
const KEPT: Text = { zh: "填的内容还在，可以再提交。", en: "Your entries are still here. You can submit again." };

/** 得到一次回答之后表单上方写什么。进行中与结果未知看提交键的阶段，这里不写。 */
export function decisionOutcome(answer: Answer, body: DecisionBody): DecisionOutcome {
  switch (answer.kind) {
    case "success":
      return { kind: "recorded", body, replayed: answer.replayed };
    case "business": {
      const { error, requestId } = answer;
      const detail = error.code === "INVALID_REQUEST" ? rawDetail(error) : null;
      return { kind: "rejected", title: errorText(error.code), detail, requestId };
    }
    case "notApplied": {
      const title = answer.code === "UNAVAILABLE" ? NOT_RECORDED : errorText(answer.code);
      return { kind: "rejected", title, detail: KEPT, requestId: answer.requestId };
    }
    case "session":
      return { kind: "rejected", title: sessionTitle(answer), detail: null, requestId: answer.requestId };
    case "inProgress":
    case "unknown":
      return NO_DECISION_OUTCOME;
  }
}

// ======================================================================================
// 继续卖还是先停：表单的状态（提交键、填的内容与提交的结果）
// ======================================================================================

export interface DecisionState {
  readonly form: DecisionForm;
  /** 点过记下决定而有不对的：字段下面一直标着，改对就消失。 */
  readonly showErrors: boolean;
  readonly submission: SubmissionState;
  /** 发出过的那份正文：确定未生效、会话类拒绝与结果未知之后同键重发用它。 */
  readonly sentBody: DecisionBody | null;
  readonly outcome: DecisionOutcome;
}

export function openDecision(ids: IdSource = defaultIds): DecisionState {
  return {
    form: EMPTY_DECISION_FORM,
    showErrors: false,
    submission: open(DECISION_SUBMISSION, ids),
    sentBody: null,
    outcome: NO_DECISION_OUTCOME,
  };
}

/** 改了表单：锁着时不动；键发出过（确定未生效、会话类拒绝之后）换新键、丢掉发出过的正文。 */
export function editDecision(state: DecisionState, form: DecisionForm, ids: IdSource = defaultIds): DecisionState {
  if (isLocked(state.submission)) return state;
  return {
    ...state,
    form,
    submission: edit(state.submission, ids),
    sentBody: state.submission.keySent ? null : state.sentBody,
  };
}

/** 字段下面显示的错误：点过记下决定之后才标。 */
export function shownDecisionErrors(state: DecisionState): DecisionErrors {
  return state.showErrors ? decisionErrors(state.form) : NO_DECISION_ERRORS;
}

export type DecisionStart =
  /** 在路上。 */
  | { readonly kind: "blocked" }
  /** 有不对的：全部标出，不发请求。 */
  | { readonly kind: "invalid"; readonly state: DecisionState }
  | { readonly kind: "send"; readonly state: DecisionState; readonly body: DecisionBody };

/** 点记下决定（结果未知时是用同一提交重试）：表单没改过就同键重发发出过的正文。 */
export function startDecisionSubmit(state: DecisionState): DecisionStart {
  const phase = state.submission.phase;
  if (phase === "submitting" || phase === "waiting") return { kind: "blocked" };
  const resend = state.submission.keySent && (phase === "notApplied" || phase === "session" || phase === "unknown");
  let body = resend ? state.sentBody : null;
  if (body === null) {
    if (phase === "unknown") return { kind: "blocked" };
    const result = buildDecisionBody(state.form);
    if (result.kind === "invalid") return { kind: "invalid", state: { ...state, showErrors: true } };
    body = result.body;
  }
  return {
    kind: "send",
    body,
    state: { ...state, showErrors: false, submission: submit(state.submission), sentBody: body, outcome: NO_DECISION_OUTCOME },
  };
}

/** `REQUEST_IN_PROGRESS` 之后等够了：同键重发。 */
export function resendDecision(state: DecisionState): DecisionState {
  return { ...state, submission: submit(state.submission) };
}

/** 得到一次回答。记下了：清空表单。别的回答填的内容都保留；确定的业务结果已换新键，再交按表单现在的内容拼。 */
export function decisionAnswered(state: DecisionState, answer: Answer, ids: IdSource = defaultIds): DecisionState {
  const submission = receive(state.submission, answer, ids);
  const body = state.sentBody;
  if (submission.phase === "waiting" || body === null) return { ...state, submission };
  const outcome = decisionOutcome(answer, body);
  if (answer.kind === "success") {
    return { form: EMPTY_DECISION_FORM, showErrors: false, submission, sentBody: null, outcome };
  }
  const sentBody = answer.kind === "business" ? null : body;
  return { ...state, submission, sentBody, outcome };
}

/** 结果未知后放弃：解锁、换新键，填的内容留着，写可能已经记下；这页没有决定的列表，不用重新读取。 */
export function abandonDecision(state: DecisionState, ids: IdSource = defaultIds): DecisionState {
  if (!canAbandon(state.submission)) return state;
  return { ...state, submission: abandon(state.submission, ids), sentBody: null, outcome: { kind: "abandoned" } };
}

/** 提交中、等着重发或结果未知：表单锁着。 */
export function decisionLocked(state: DecisionState): boolean {
  return isLocked(state.submission);
}
