// 登录与会话（docs/ADMIN_FRONTEND.md 第 3 节；docs/ADMIN_AUTH.md 第 5 节）：读会话、登录、取验证码、退出四个调用，
// 回答的解析，验证码一栏与 401、403 的判断。判断都是导出的纯函数（session.test.ts），组件只接线。
// 会话三项（用户名、到期时间、CSRF 令牌）只放在这个模块的内存里，不写任何存储；刷新页面靠重新读会话。

import { NETWORK_ERROR_TEXT, errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { request, type Answer, type RequestOptions } from "../lib/request";
import { ADMIN_PREFIX, HOME_PATH, LOGIN_PATH } from "../lib/router";
import { MYT_LABEL, formatMyt, parseRfc3339 } from "../lib/time";

export const SESSION_PATH = "/api/v1/admin/session";
export const CAPTCHA_PATH = "/api/v1/admin/session/captcha";

export interface Session {
  readonly username: string;
  /** 服务端给的 UTC 时间，形如 `2026-11-23T20:00:00Z`。 */
  readonly expiresAt: string;
  readonly csrfToken: string;
}

/** 测试注入 `fetch` 与超时。 */
export type CallOptions = Pick<RequestOptions, "fetch" | "timeoutMs">;

/** 登录回答里没有对应行（500 等）、读会话或退出得到别的失败时显示。 */
export const SERVICE_UNAVAILABLE: Text = { zh: "服务暂时不可用", en: "Service unavailable" };

// --- 内存里的会话 ---

let current: Session | null = null;
const sessionListeners = new Set<() => void>();

export function currentSession(): Session | null {
  return current;
}

/** 会话变了（登录、重新读到、退出）时调用 `listener`；返回取消订阅。给 `useSyncExternalStore` 用。 */
export function subscribeSession(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

export function rememberSession(session: Session | null): void {
  current = session;
  for (const listener of sessionListeners) listener();
}

export function clearSession(): void {
  rememberSession(null);
}

// --- 重新登录的对话框（第 3.3 节） ---

let reloginOpen = false;
const reloginListeners = new Set<() => void>();

export function reloginRequested(): boolean {
  return reloginOpen;
}

export function subscribeRelogin(listener: () => void): () => void {
  reloginListeners.add(listener);
  return () => {
    reloginListeners.delete(listener);
  };
}

function setRelogin(open: boolean): void {
  if (reloginOpen === open) return;
  reloginOpen = open;
  for (const listener of reloginListeners) listener();
}

/** 页面得到 401 `not_authenticated`：弹出重新登录，页面与提交键不动。 */
export function requestRelogin(): void {
  setRelogin(true);
}

/** 登录成功或点了“先不登录”：只关掉对话框。 */
export function dismissRelogin(): void {
  setRelogin(false);
}

// --- 回答的解析 ---

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 登录与读会话的 200 正文 `{"username", "expires_at", "csrf_token"}`；形状不对为 null。 */
export function readSession(data: unknown): Session | null {
  if (!isRecord(data)) return null;
  const { username, expires_at, csrf_token } = data;
  if (typeof username !== "string" || username === "") return null;
  if (typeof expires_at !== "string" || expires_at === "") return null;
  if (typeof csrf_token !== "string" || csrf_token === "") return null;
  return { username, expiresAt: expires_at, csrfToken: csrf_token };
}

function isNetwork(answer: Answer): boolean {
  return answer.kind === "unknown" && (answer.reason === "network" || answer.reason === "timeout");
}

/** 读会话或退出没有得到确定回答时提示的标题。 */
function failureText(answer: Answer): Text {
  if (isNetwork(answer)) return NETWORK_ERROR_TEXT;
  if (answer.kind === "notApplied" && answer.code === "database_unreachable") return errorText("database_unreachable");
  return SERVICE_UNAVAILABLE;
}

// --- 读会话 ---

export type SessionCheck =
  | { readonly kind: "signedIn"; readonly session: Session }
  /** 401：没登录，去登录页。 */
  | { readonly kind: "signedOut" }
  /** 503、网络错误等：没有确认到，不当作没登录，页面先不显示。 */
  | { readonly kind: "failed"; readonly text: Text; readonly requestId: string | null };

/** 打开页面确认失败时，提示条标题下面那一行。 */
export const CHECK_FAILED_DETAIL: Text = {
  zh: "没有确认到登录状态，页面先不显示。",
  en: "Your sign-in could not be checked, so this page is not shown yet.",
};

export function readSessionCheck(answer: Answer): SessionCheck {
  if (answer.kind === "success") {
    const session = readSession(answer.data);
    if (session !== null) return { kind: "signedIn", session };
    return { kind: "failed", text: SERVICE_UNAVAILABLE, requestId: answer.requestId };
  }
  if (answer.kind === "session" && answer.status === 401) return { kind: "signedOut" };
  return { kind: "failed", text: failureText(answer), requestId: answer.requestId };
}

/** `GET /api/v1/admin/session`，只读不改内存。 */
export async function fetchSessionCheck(options: CallOptions = {}): Promise<SessionCheck> {
  return readSessionCheck(await request(SESSION_PATH, options));
}

/** 打开页面时读会话：200 存进内存，401 清空，别的失败内存不动。 */
export async function checkSession(options: CallOptions = {}): Promise<SessionCheck> {
  const check = await fetchSessionCheck(options);
  if (check.kind === "signedIn") rememberSession(check.session);
  if (check.kind === "signedOut") clearSession();
  return check;
}

// --- 登录 ---

export type LoginFailure =
  | "invalid_credentials"
  | "invalid_credentials_captcha_required"
  | "captcha_required"
  | "captcha_invalid"
  | "captcha_expired"
  | "login_locked"
  | "login_busy"
  | "database_unreachable"
  /** 403 `cross_site_request`、415、422：页面不会这样发，出现即缺陷。 */
  | "refused"
  | "network"
  /** 表里没有的回答（500 等）。 */
  | "unavailable";

export type LoginResult =
  | { readonly kind: "ok"; readonly session: Session }
  | {
      readonly kind: "failed";
      readonly reason: LoginFailure;
      /** `refused` 时是服务端 `detail` 的原文，附在提示后面；其余为 null。 */
      readonly detail: string | null;
      readonly requestId: string | null;
    };

const CREDENTIAL_DETAILS = ["invalid_credentials", "invalid_credentials_captcha_required"] as const;
const CAPTCHA_DETAILS = ["captcha_required", "captcha_invalid", "captcha_expired"] as const;

function oneOf<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

function loginFailed(reason: LoginFailure, requestId: string | null, detail: string | null = null): LoginResult {
  return { kind: "failed", reason, detail, requestId };
}

/** 登录回答按第 3.1 节的表归类。 */
export function readLoginAnswer(answer: Answer): LoginResult {
  switch (answer.kind) {
    case "success": {
      const session = readSession(answer.data);
      return session === null ? loginFailed("unavailable", answer.requestId) : { kind: "ok", session };
    }
    case "session": {
      const { status, detail, requestId } = answer;
      if (status === 401 && oneOf(CREDENTIAL_DETAILS, detail)) return loginFailed(detail, requestId);
      if (status === 403 && oneOf(CAPTCHA_DETAILS, detail)) return loginFailed(detail, requestId);
      if (status === 429 && detail === "login_locked") return loginFailed("login_locked", requestId);
      if ((status === 403 && detail === "cross_site_request") || status === 415 || status === 422) {
        return loginFailed("refused", requestId, detail);
      }
      return loginFailed("unavailable", requestId);
    }
    case "notApplied":
      if (answer.code === "login_busy" || answer.code === "database_unreachable") {
        return loginFailed(answer.code, answer.requestId);
      }
      return loginFailed("unavailable", answer.requestId);
    case "unknown":
      return loginFailed(isNetwork(answer) ? "network" : "unavailable", answer.requestId);
    case "business":
    case "inProgress":
      return loginFailed("unavailable", answer.requestId);
  }
}

/** 登录表单上方的提示：标题加可有可无的一行说明。 */
export interface LoginNotice {
  readonly kind: "warning" | "error";
  readonly title: Text;
  readonly detail: Text | null;
  readonly requestId: string | null;
}

const LOCKED_TITLE: Text = { zh: "登录尝试过多，已锁定", en: "Too many attempts. Sign-in is locked." };
const LOCKED_DETAIL: Text = {
  zh: "最早一次失败满 60 分钟后自动解除",
  en: "Unlocks 60 minutes after the earliest failed attempt.",
};

/** 没有提示时为 null：成功、还没提交过，以及验证码不对或过期（只写在验证码一栏下面）。 */
export function loginNotice(result: LoginResult | null): LoginNotice | null {
  if (result === null || result.kind === "ok") return null;
  const error = (title: Text, detail: Text | null = null, requestId: string | null = null): LoginNotice => ({
    kind: "error",
    title,
    detail,
    requestId,
  });
  switch (result.reason) {
    case "invalid_credentials":
      return error(errorText("invalid_credentials"));
    case "invalid_credentials_captcha_required":
      return error(errorText("invalid_credentials"), errorText("invalid_credentials_captcha_required"));
    case "captcha_required":
      return error(errorText("captcha_required"));
    case "captcha_invalid":
    case "captcha_expired":
      return null;
    case "login_locked":
      return error(LOCKED_TITLE, LOCKED_DETAIL);
    case "login_busy":
      return { kind: "warning", title: errorText("login_busy"), detail: null, requestId: null };
    case "database_unreachable":
      return error(errorText("database_unreachable"));
    case "refused": {
      const raw = result.detail ?? "";
      return error(errorText("cross_site_request"), raw === "" ? null : { zh: raw, en: raw }, result.requestId);
    }
    case "network":
      return error(NETWORK_ERROR_TEXT);
    case "unavailable":
      return error(SERVICE_UNAVAILABLE, null, result.requestId);
  }
}

// --- 验证码一栏（第 3.1 节） ---

/** 输入框最多 16 个字符（ADMIN_AUTH 第 5.1 节）。 */
export const CAPTCHA_MAX_LENGTH = 16;

export type CaptchaImage =
  | { readonly kind: "loading" }
  /** `src` 是响应里的 `data:` 文本，只在内存里。 */
  | { readonly kind: "ready"; readonly id: string; readonly src: string }
  /** 网络错误、503 等：显示“图片没读出来”，按钮变成“重试”。 */
  | { readonly kind: "failed" };

export interface CaptchaState {
  readonly shown: boolean;
  /** 显示着时的图片；没显示为 null。 */
  readonly image: CaptchaImage | null;
  readonly answer: string;
  /** 验证码一栏下面的提示。 */
  readonly fieldError: "captcha_invalid" | "captcha_expired" | null;
  /** 第几次取图：晚到的旧图丢掉。 */
  readonly seq: number;
}

export const CAPTCHA_HIDDEN: CaptchaState = { shown: false, image: null, answer: "", fieldError: null, seq: 0 };

/** 这几种回答要显示验证码一栏。 */
export function showsCaptcha(result: LoginResult): boolean {
  if (result.kind === "ok") return false;
  return result.reason === "invalid_credentials_captcha_required" || oneOf(CAPTCHA_DETAILS, result.reason);
}

export interface CaptchaStep {
  readonly state: CaptchaState;
  /** 要不要取一张新图（`state.seq` 是这一次的编号）。 */
  readonly fetchImage: boolean;
}

function withNewImage(state: CaptchaState, fieldError: CaptchaState["fieldError"]): CaptchaStep {
  return {
    state: { shown: true, image: { kind: "loading" }, answer: "", fieldError, seq: state.seq + 1 },
    fetchImage: true,
  };
}

/**
 * 每次登录得到回答之后：成功就收起；显示着、或回答要求显示时，清空并换一张（每张只能用一次）；
 * 平时不显示，也不取图。
 */
export function captchaAfterLogin(state: CaptchaState, result: LoginResult): CaptchaStep {
  if (result.kind === "ok") return { state: { ...CAPTCHA_HIDDEN, seq: state.seq }, fetchImage: false };
  if (!state.shown && !showsCaptcha(result)) return { state, fetchImage: false };
  const fieldError = result.reason === "captcha_invalid" || result.reason === "captcha_expired" ? result.reason : null;
  return withNewImage(state, fieldError);
}

/** 点了“换一张”或“重试”。 */
export function refreshCaptcha(state: CaptchaState): CaptchaStep {
  if (!state.shown) return { state, fetchImage: false };
  return withNewImage(state, null);
}

export function typeCaptcha(state: CaptchaState, answer: string): CaptchaState {
  return { ...state, answer };
}

/** 取到（或没取到）第 `seq` 次的图；不是最新一次、或已经收起的丢掉。 */
export function captchaImageArrived(state: CaptchaState, seq: number, image: CaptchaImage): CaptchaState {
  if (!state.shown || seq !== state.seq) return state;
  return { ...state, image };
}

/** 图片的位置显示“图片没读出来”，按钮是“重试”而不是“换一张”。 */
export function captchaRetryable(state: CaptchaState): boolean {
  return state.image?.kind === "failed";
}

/** `POST /api/v1/admin/session/captcha` 的回答：200 `{"captcha_id", "image"}`，别的都算没读出来。 */
export function readCaptchaAnswer(answer: Answer): CaptchaImage {
  if (answer.kind !== "success" || !isRecord(answer.data)) return { kind: "failed" };
  const { captcha_id, image } = answer.data;
  if (typeof captcha_id !== "string" || captcha_id === "") return { kind: "failed" };
  if (typeof image !== "string" || !image.startsWith("data:image/")) return { kind: "failed" };
  return { kind: "ready", id: captcha_id, src: image };
}

export async function fetchCaptcha(options: CallOptions = {}): Promise<CaptchaImage> {
  return readCaptchaAnswer(await request(CAPTCHA_PATH, { ...options, method: "POST" }));
}

/** 有图片、也填了答案时才带两个字段；否则两个都不带（不发空串，那会是 422）。 */
export function captchaFields(state: CaptchaState): { captcha_id: string; captcha_answer: string } | null {
  if (!state.shown || state.image?.kind !== "ready") return null;
  const answer = state.answer.trim();
  if (answer === "") return null;
  return { captcha_id: state.image.id, captcha_answer: answer };
}

// --- 登录后回哪里 ---

function isDot(segment: string): boolean {
  return segment === "." || segment === "%2e";
}

function isDotDot(segment: string): boolean {
  return segment === ".." || segment === ".%2e" || segment === "%2e." || segment === "%2e%2e";
}

/**
 * 登录后回哪里（第 3.1 节，防开放跳转）：`next` 只接受以 `/admin/` 开头、不以 `//` 开头的站内路径，否则回 `/admin/stock`。
 * 另外拒绝反斜杠与控制字符；路径里的 `.`、`..`（含 `%2e` 写法）照浏览器的规则化掉之后仍须在 `/admin/` 下、
 * 仍不以 `//` 开头；回登录页本身也改回总览。只做字符串处理，不拿任何绝对地址作基准解析。
 */
export function loginNext(next: string | null | undefined): string {
  if (typeof next !== "string") return HOME_PATH;
  if (!next.startsWith(ADMIN_PREFIX) || next.startsWith("//")) return HOME_PATH;
  for (const ch of next) {
    const code = ch.charCodeAt(0);
    if (ch === "\\" || code < 0x20 || code === 0x7f) return HOME_PATH;
  }
  const cut = next.search(/[?#]/);
  const path = cut < 0 ? next : next.slice(0, cut);
  const tail = cut < 0 ? "" : next.slice(cut);
  const segments = path.split("/");
  const kept: string[] = [];
  for (const [i, segment] of segments.entries()) {
    const lower = segment.toLowerCase();
    const last = i === segments.length - 1;
    if (isDot(lower)) {
      if (last) kept.push("");
    } else if (isDotDot(lower)) {
      // 第一项是开头斜杠前的空串，不弹掉。
      if (kept.length > 1) kept.pop();
      if (last) kept.push("");
    } else {
      kept.push(segment);
    }
  }
  const pathname = kept.join("/");
  if (!pathname.startsWith(ADMIN_PREFIX) || pathname.startsWith("//")) return HOME_PATH;
  if (pathname === LOGIN_PATH || pathname === `${LOGIN_PATH}/`) return HOME_PATH;
  return pathname + tail;
}

// --- 登录表单 ---

/** 用户名与密码输入框的 `autocomplete`。 */
export const LOGIN_AUTOCOMPLETE = { username: "username", password: "current-password" } as const;
export const USERNAME_MAX_LENGTH = 64;
export const PASSWORD_MAX_LENGTH = 256;

export interface LoginForm {
  readonly username: string;
  readonly password: string;
}

export const EMPTY_LOGIN_FORM: LoginForm = { username: "", password: "" };

export interface LoginBody {
  readonly username: string;
  readonly password: string;
  readonly captcha_id?: string;
  readonly captcha_answer?: string;
}

/** 提交：拼请求体，同时给出清掉密码的表单（提交后立即清空内存里的密码；用户名留着）。 */
export function startLogin(form: LoginForm, captcha: CaptchaState): { body: LoginBody; form: LoginForm } {
  const fields = captchaFields(captcha);
  return {
    body: { username: form.username, password: form.password, ...(fields ?? {}) },
    form: { ...form, password: "" },
  };
}

/** `POST /api/v1/admin/session`；200 时把会话三项存进内存。 */
export async function login(body: LoginBody, options: CallOptions = {}): Promise<LoginResult> {
  const result = readLoginAnswer(await request(SESSION_PATH, { ...options, method: "POST", body }));
  if (result.kind === "ok") rememberSession(result.session);
  return result;
}

// --- 401 与 403 csrf_failed（第 3.3 节） ---

export type SessionRejection = "relogin" | "csrf" | null;

/** 页面的写请求得到会话类拒绝时怎么办：401 `not_authenticated` 弹重新登录，403 `csrf_failed` 重新读会话。 */
export function sessionRejection(answer: Answer): SessionRejection {
  if (answer.kind !== "session") return null;
  if (answer.status === 401 && answer.detail === "not_authenticated") return "relogin";
  if (answer.status === 403 && answer.detail === "csrf_failed") return "csrf";
  return null;
}

/** 重新登录成功后：同一个人只关对话框、由管理员再点一次提交；换了账号就重载当前路径、丢弃表单。 */
export function afterRelogin(previousUsername: string | null, session: Session): "same" | "switched" {
  return previousUsername !== null && previousUsername === session.username ? "same" : "switched";
}

export type CsrfRecovery =
  /** 用户名相同：已更新令牌，用同一个提交键自动重发一次。 */
  | { readonly kind: "resend"; readonly session: Session }
  /** 用户名变了（别的标签页换了账号）：不重发，重载、丢弃表单。 */
  | { readonly kind: "switched" }
  /** 重新读会话得到 401：按重新登录处理，页面与提交键不动。 */
  | { readonly kind: "relogin" }
  /** 别的失败：不重发，保留表单，显示会话校验失败。 */
  | { readonly kind: "failed"; readonly text: Text; readonly requestId: string | null };

export function csrfRecovery(previousUsername: string | null, check: SessionCheck): CsrfRecovery {
  switch (check.kind) {
    case "signedIn":
      return previousUsername !== null && check.session.username === previousUsername
        ? { kind: "resend", session: check.session }
        : { kind: "switched" };
    case "signedOut":
      return { kind: "relogin" };
    case "failed":
      return { kind: "failed", text: errorText("csrf_failed"), requestId: check.requestId };
  }
}

/** 页面得到 403 `csrf_failed`：重新读会话并按 `csrfRecovery` 更新内存或弹出重新登录；重发由页面做。 */
export async function recoverFromCsrfFailed(options: CallOptions = {}): Promise<CsrfRecovery> {
  const recovery = csrfRecovery(current?.username ?? null, await fetchSessionCheck(options));
  if (recovery.kind === "resend") rememberSession(recovery.session);
  if (recovery.kind === "relogin") requestRelogin();
  return recovery;
}

// --- 退出 ---

/** 退出没成功时提示条标题下面那一行。 */
export const SIGN_OUT_FAILED_DETAIL: Text = {
  zh: "还没有退出，可以再点一次“退出”。",
  en: "You are still signed in. Select Sign out again.",
};

export type LogoutAnswer =
  | { readonly kind: "signedOut" }
  | { readonly kind: "csrfFailed" }
  | { readonly kind: "failed"; readonly text: Text; readonly requestId: string | null };

/** `DELETE` 的回答：204 与 401 都算已退出；403 `csrf_failed` 要先重新读会话；别的留在原页。 */
export function readLogoutAnswer(answer: Answer): LogoutAnswer {
  if (answer.kind === "success") return { kind: "signedOut" };
  if (answer.kind === "session" && answer.status === 401) return { kind: "signedOut" };
  if (answer.kind === "session" && answer.status === 403 && answer.detail === "csrf_failed") {
    return { kind: "csrfFailed" };
  }
  return { kind: "failed", text: failureText(answer), requestId: answer.requestId };
}

export type LogoutStep =
  /** 用户名相同：更新令牌，再退出一次。 */
  | { readonly kind: "retry"; readonly session: Session }
  /** 用户名变了：按换了别的账号处理（重载）。 */
  | { readonly kind: "switched" }
  /** 读会话得到 401：按已退出处理。 */
  | { readonly kind: "signedOut" }
  | { readonly kind: "failed"; readonly text: Text; readonly requestId: string | null };

/** 退出得到 403 `csrf_failed` 之后重新读会话，按结果决定下一步。 */
export function logoutAfterCsrf(previousUsername: string | null, check: SessionCheck): LogoutStep {
  switch (check.kind) {
    case "signedIn":
      return previousUsername !== null && check.session.username === previousUsername
        ? { kind: "retry", session: check.session }
        : { kind: "switched" };
    case "signedOut":
      return { kind: "signedOut" };
    case "failed":
      return { kind: "failed", text: check.text, requestId: check.requestId };
  }
}

export type LogoutResult =
  /** 内存已清空，回登录页。 */
  | { readonly kind: "signedOut" }
  /** 重载当前路径。 */
  | { readonly kind: "switched" }
  /** 留在原页，显示提示，可以再点。内存不动。 */
  | { readonly kind: "failed"; readonly text: Text; readonly requestId: string | null };

async function deleteSession(options: CallOptions): Promise<LogoutAnswer> {
  const token = current?.csrfToken;
  const answer = await request(SESSION_PATH, {
    ...options,
    method: "DELETE",
    ...(token === undefined ? {} : { csrfToken: token }),
  });
  return readLogoutAnswer(answer);
}

/** `DELETE /api/v1/admin/session`，含 `csrf_failed` 之后重新读会话、最多再退出一次。 */
export async function logout(options: CallOptions = {}): Promise<LogoutResult> {
  let answer = await deleteSession(options);
  if (answer.kind === "csrfFailed") {
    const step = logoutAfterCsrf(current?.username ?? null, await fetchSessionCheck(options));
    switch (step.kind) {
      case "retry":
        rememberSession(step.session);
        answer = await deleteSession(options);
        break;
      case "switched":
        return { kind: "switched" };
      case "signedOut":
        answer = { kind: "signedOut" };
        break;
      case "failed":
        return step;
    }
  }
  switch (answer.kind) {
    case "signedOut":
      clearSession();
      return { kind: "signedOut" };
    case "csrfFailed":
      // 更新令牌后还是 csrf_failed：不再试。
      return { kind: "failed", text: errorText("csrf_failed"), requestId: null };
    case "failed":
      return answer;
  }
}

// --- 会话到期（第 3.3 节；只用于提示，以服务端的 401 为准） ---

export const EXPIRY_WARNING_MS = 10 * 60 * 1000;

/** 离到期 10 分钟起（含已经过了到期时刻）顶栏变成警告色。时间读不出时不警告。 */
export function isExpiring(expiresAt: string, nowMs: number): boolean {
  const date = parseRfc3339(expiresAt);
  return date !== null && date.getTime() - nowMs <= EXPIRY_WARNING_MS;
}

function shownTime(expiresAt: string): string {
  return formatMyt(expiresAt) ?? expiresAt;
}

/** 平时顶栏写的到期时间（第 4.4 节的格式）。 */
export function expiryText(expiresAt: string): Text {
  const shown = shownTime(expiresAt);
  return { zh: `会话到期 ${shown}${MYT_LABEL.zh}`, en: `Session ends ${shown}${MYT_LABEL.en}` };
}

/** 最后 10 分钟的警告；手机上两半各自不断行，所以分成两段。 */
export function expiryWarning(expiresAt: string): { readonly lead: Text; readonly tail: Text } {
  const shown = shownTime(expiresAt);
  return {
    lead: { zh: `会话将于 ${shown} 到期，`, en: `Session ends ${shown}. ` },
    tail: { zh: "请先保存手头的操作", en: "Save your work first." },
  };
}
