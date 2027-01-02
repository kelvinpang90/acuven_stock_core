// 审计记录的登录记录（CORE-TASK-189；docs/ADMIN_FRONTEND.md 第 2.8 节，docs/ADMIN_AUTH.md 第 5.6 节）：CORE-TASK-188 的
// GET login-attempts（outcome、after、limit），只读。记录的解析、五种 outcome 的写法与查询串、账号与来源的写法都是导出的纯函数
// （loginAttempts.test.ts），列表状态沿用 api/audit.ts 的 startAuditLoad、auditArrived、isEmptyFirstPage，页面只接线。
// 标签条打开时滚到当前标签的算法（pages/audit/AuditTabs.tsx 用）也在这里，五个标签页都用它。

import type { Text } from "../lib/lang";
import { pageParams } from "../lib/paging";
import { request } from "../lib/request";
import { pathFor } from "../lib/router";
import {
  failed,
  isInt,
  isRecord,
  isText,
  isTextOrNull,
  raw,
  readChangePage,
  readId,
  type AuditResult,
  type ChangePage,
} from "./audit";
import type { CallOptions } from "./session";

export const LOGIN_ATTEMPTS_PATH = "/api/v1/admin/login-attempts";

// ======================================================================================
// 五种结果、读一页的路径
// ======================================================================================

/** 五种结果，取值以 docs/ADMIN_AUTH.md 第 5.6 节为准；下拉按这个先后。 */
export const LOGIN_OUTCOMES = ["success", "bad_password", "unknown_user", "disabled", "locked"] as const;
export type LoginOutcome = (typeof LOGIN_OUTCOMES)[number];

export function isLoginOutcome(value: string): value is LoginOutcome {
  return (LOGIN_OUTCOMES as readonly string[]).includes(value);
}

/** 一页登录记录：outcome 为 null 时不带（看全部）；游标原样作 `after`。 */
export function loginAttemptsPath(outcome: LoginOutcome | null, after: string | null): string {
  const params = outcome === null ? undefined : new URLSearchParams({ outcome });
  return `${LOGIN_ATTEMPTS_PATH}?${pageParams(after, params).toString()}`;
}

// ======================================================================================
// 记录的解析：形状不对整页当作读失败
// ======================================================================================

/** 一条登录记录（docs/ADMIN_AUTH.md 第 5.6 节“每条”）。 */
export interface LoginAttempt {
  readonly id: string;
  /** UTC 原文，页面用 TimeText 显示。 */
  readonly occurredAt: string;
  /** 原码；认不出的也留着，照原文写。 */
  readonly outcome: string;
  /** 认出了账号的才有，否则为 null。 */
  readonly username: string | null;
  /** 来源编号：只是一个行号，与地址没有关系。 */
  readonly sourceNo: number;
  /** 和这次请求同一个来源。 */
  readonly sameSource: boolean;
}

export function readLoginAttempt(value: unknown): LoginAttempt | null {
  if (!isRecord(value)) return null;
  const { occurred_at, outcome, username, source_no, same_source } = value;
  const id = readId(value.id);
  if (id === null || !isText(occurred_at) || !isText(outcome)) return null;
  if (!isTextOrNull(username) || !isInt(source_no) || typeof same_source !== "boolean") return null;
  return { id, occurredAt: occurred_at, outcome, username, sourceNo: source_no, sameSource: same_source };
}

/** GET login-attempts 的 `data`（`{"items", "next_cursor"}`）；有一条形状不对整页为 null（读失败）。 */
export function readLoginAttemptPage(data: unknown): ChangePage<LoginAttempt> | null {
  return readChangePage(data, readLoginAttempt);
}

// ======================================================================================
// 结果、账号与来源的写法
// ======================================================================================

/** 五种的写法（视觉稿 LoginRecordsStates 的表）。 */
export const OUTCOME_NAMES: Readonly<Record<LoginOutcome, Text>> = {
  success: { zh: "登录成功", en: "Signed in" },
  bad_password: { zh: "密码不对", en: "Wrong password" },
  unknown_user: { zh: "没有这个用户名", en: "No such username" },
  disabled: { zh: "账号已停用", en: "Account disabled" },
  locked: { zh: "锁定中，没有核对", en: "Locked, not checked" },
};

export interface OutcomeView {
  readonly text: Text;
  /** 悬停显示的原码。 */
  readonly code: string;
  /** 没成功的四种：红字。 */
  readonly failed: boolean;
  /** 认不出的为假：照原文写（等宽），不标红。 */
  readonly known: boolean;
}

export function outcomeView(outcome: string): OutcomeView {
  if (!isLoginOutcome(outcome)) return { text: raw(outcome), code: outcome, failed: false, known: false };
  return { text: OUTCOME_NAMES[outcome], code: outcome, failed: outcome !== "success", known: true };
}

/** `username` 为 null（没有这个用户名、锁定中）写减号。 */
export const NO_USERNAME: Text = { zh: "—", en: "—" };

export function usernameText(username: string | null): Text {
  return username === null ? NO_USERNAME : raw(username);
}

/** 手机卡片上账号前面那几个字。 */
export const ACCOUNT_LABEL: Text = { zh: "账号：", en: "Account: " };

/** 来源只写编号，不写地址。 */
export function sourceText(sourceNo: number): Text {
  return { zh: `来源 ${String(sourceNo)}`, en: `Source ${String(sourceNo)}` };
}

export const SAME_SOURCE: Text = { zh: "和你现在同一个来源", en: "Same source as you now" };

// ======================================================================================
// 筛选与查询串
// ======================================================================================

export const ALL_OUTCOMES: Text = { zh: "全部", en: "All" };

/** 网址里的 `outcome`：只收五种之一，别的（含不带）当作全部、请求不带 outcome。 */
export function readLoginQuery(search: string): LoginOutcome | null {
  const outcome = new URLSearchParams(search).get("outcome");
  return outcome !== null && isLoginOutcome(outcome) ? outcome : null;
}

/** 下拉选的值：全部是空串，别的不在五种之内的也当作全部。 */
export function outcomeFromSelect(value: string): LoginOutcome | null {
  return isLoginOutcome(value) ? value : null;
}

export function loginAttemptsHref(outcome: LoginOutcome | null): string {
  const base = pathFor("auditLogins");
  return outcome === null ? base : `${base}?${new URLSearchParams({ outcome }).toString()}`;
}

/** 第一页就没有时那一句；筛选后的另给看全部。 */
export function loginEmptyText(outcome: LoginOutcome | null): Text {
  return outcome === null
    ? { zh: "还没有登录记录。", en: "No sign-ins yet." }
    : { zh: "没有这种结果的记录。", en: "No records with this result." };
}

// ======================================================================================
// 读一页
// ======================================================================================

/** 一页登录记录；没有平台名与 SKU 编码，channels 给空数组、codes 给空表。 */
export async function fetchLoginAttempts(
  outcome: LoginOutcome | null,
  after: string | null,
  options: CallOptions = {},
): Promise<AuditResult<LoginAttempt>> {
  const answer = await request(loginAttemptsPath(outcome, after), options);
  const page = answer.kind === "success" ? readLoginAttemptPage(answer.data) : null;
  if (page === null) return failed(answer);
  return { kind: "ok", page: { ...page, channels: [], codes: new Map() } };
}

// ======================================================================================
// 标签条：打开时把当前标签滚进可见范围（只滚标签条自己）
// ======================================================================================

export interface ScrollBox {
  readonly scrollLeft: number;
  readonly clientWidth: number;
  readonly scrollWidth: number;
}

/** 当前标签在标签条内容里的左右边（相对内容的起点，已加上 scrollLeft）。 */
export interface TabSpan {
  readonly start: number;
  readonly end: number;
}

/**
 * 标签条该滚到哪：当前标签（连同两边 `margin`）已经都看得见就不动；在右边露不全就滚到它的右边刚好露出，在左边就滚到它的
 * 左边刚好露出；比标签条还宽的对齐左边。结果夹在 0 与能滚的最大值之间，放得下的标签条总是 0。
 */
export function tabScrollLeft(box: ScrollBox, tab: TabSpan, margin: number): number {
  const max = Math.max(0, box.scrollWidth - box.clientWidth);
  const start = tab.start - margin;
  const end = tab.end + margin;
  let next = box.scrollLeft;
  if (end - start > box.clientWidth || start < box.scrollLeft) next = start;
  else if (end > box.scrollLeft + box.clientWidth) next = end - box.clientWidth;
  return Math.min(max, Math.max(0, next));
}
