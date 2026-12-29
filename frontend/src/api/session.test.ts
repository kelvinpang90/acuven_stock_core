import { afterEach, describe, expect, it } from "vitest";

import { NETWORK_ERROR_TEXT, errorText } from "../lib/errorText";
import type { Answer } from "../lib/request";
import { HOME_PATH, loginHref } from "../lib/router";
import {
  CAPTCHA_HIDDEN,
  CAPTCHA_PATH,
  EXPIRY_WARNING_MS,
  LOGIN_AUTOCOMPLETE,
  SERVICE_UNAVAILABLE,
  SESSION_PATH,
  afterRelogin,
  captchaAfterLogin,
  captchaFields,
  captchaImageArrived,
  captchaRetryable,
  checkSession,
  clearSession,
  csrfRecovery,
  currentSession,
  dismissRelogin,
  expiryText,
  expiryWarning,
  fetchCaptcha,
  isExpiring,
  login,
  loginNext,
  loginNotice,
  logout,
  logoutAfterCsrf,
  readCaptchaAnswer,
  recoverFromCsrfFailed,
  refreshCaptcha,
  rememberSession,
  reloginRequested,
  sessionRejection,
  showsCaptcha,
  startLogin,
  typeCaptcha,
  type CaptchaState,
  type LoginFailure,
  type LoginResult,
  type Session,
  type SessionCheck,
} from "./session";

afterEach(() => {
  clearSession();
  dismissRelogin();
});

// --- 假的 fetch ---

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "network";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(...replies: Reply[]) {
  const calls: Call[] = [];
  const send = (url: string, init: RequestInit = {}): Promise<Response> => {
    const raw = typeof init.body === "string" ? init.body : undefined;
    const body: unknown = raw === undefined ? undefined : JSON.parse(raw);
    calls.push({
      url,
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as Record<string, string>,
      body,
    });
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`没有为第 ${calls.length} 个请求准备回答`);
    if (reply === "network") return Promise.reject(new TypeError("Failed to fetch"));
    const text = reply.body === undefined ? null : JSON.stringify(reply.body);
    return Promise.resolve(new Response(text, { status: reply.status, headers: reply.headers ?? {} }));
  };
  return { fetch: send as unknown as typeof fetch, calls };
}

const SESSION_BODY = { username: "admin01", expires_at: "2026-12-28T13:12:40Z", csrf_token: "tok_1" };
const SESSION: Session = { username: "admin01", expiresAt: "2026-12-28T13:12:40Z", csrfToken: "tok_1" };
const OTHER_BODY = { username: "admin02", expires_at: "2026-12-28T14:00:00Z", csrf_token: "tok_9" };

const detail = (status: number, value: string): Reply => ({ status, body: { detail: value } });

// --- 读会话 ---

describe("读会话", () => {
  it("200 存三项，得到已登录", async () => {
    const { fetch, calls } = fakeFetch({ status: 200, body: SESSION_BODY });
    expect(await checkSession({ fetch })).toEqual({ kind: "signedIn", session: SESSION });
    expect(currentSession()).toEqual(SESSION);
    expect(calls).toMatchObject([{ url: SESSION_PATH, method: "GET" }]);
  });

  it("401 得到未登录并清空内存", async () => {
    rememberSession(SESSION);
    const { fetch } = fakeFetch(detail(401, "not_authenticated"));
    expect(await checkSession({ fetch })).toEqual({ kind: "signedOut" });
    expect(currentSession()).toBeNull();
  });

  it("503 database_unreachable 得到确认失败，不当作未登录", async () => {
    rememberSession(SESSION);
    const { fetch } = fakeFetch(detail(503, "database_unreachable"));
    const check = await checkSession({ fetch });
    expect(check).toMatchObject({ kind: "failed", text: errorText("database_unreachable") });
    expect(currentSession()).toEqual(SESSION);
  });

  it("网络错误得到确认失败，不当作未登录", async () => {
    const { fetch } = fakeFetch("network");
    expect(await checkSession({ fetch })).toEqual({ kind: "failed", text: NETWORK_ERROR_TEXT, requestId: null });
  });

  it("500 与正文形状不对都得到确认失败", async () => {
    const { fetch } = fakeFetch({ status: 500 }, { status: 200, body: { username: "admin01" } });
    expect(await checkSession({ fetch })).toMatchObject({ kind: "failed", text: SERVICE_UNAVAILABLE });
    expect(await checkSession({ fetch })).toMatchObject({ kind: "failed", text: SERVICE_UNAVAILABLE });
  });
});

// --- 登录 ---

describe("登录", () => {
  it("200 存三项；请求是 JSON 正文、不带 CSRF 头", async () => {
    const { fetch, calls } = fakeFetch({ status: 200, body: SESSION_BODY });
    const result = await login({ username: "admin01", password: "pw" }, { fetch });
    expect(result).toEqual({ kind: "ok", session: SESSION });
    expect(currentSession()).toEqual(SESSION);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: SESSION_PATH,
      method: "POST",
      body: { username: "admin01", password: "pw" },
      headers: { "Content-Type": "application/json" },
    });
    expect(calls[0]?.headers).not.toHaveProperty("X-CSRF-Token");
  });

  const cases: [string, Reply, LoginFailure, string | null][] = [
    ["401 invalid_credentials", detail(401, "invalid_credentials"), "invalid_credentials", null],
    [
      "401 invalid_credentials_captcha_required",
      detail(401, "invalid_credentials_captcha_required"),
      "invalid_credentials_captcha_required",
      null,
    ],
    ["403 captcha_required", detail(403, "captcha_required"), "captcha_required", null],
    ["403 captcha_invalid", detail(403, "captcha_invalid"), "captcha_invalid", null],
    ["403 captcha_expired", detail(403, "captcha_expired"), "captcha_expired", null],
    ["429 login_locked", detail(429, "login_locked"), "login_locked", null],
    ["503 login_busy", detail(503, "login_busy"), "login_busy", null],
    ["503 database_unreachable", detail(503, "database_unreachable"), "database_unreachable", null],
    ["403 cross_site_request", detail(403, "cross_site_request"), "refused", "cross_site_request"],
    ["415", detail(415, "unsupported_media_type"), "refused", "unsupported_media_type"],
    ["422", detail(422, "invalid_request"), "refused", "invalid_request"],
    ["网络错误", "network", "network", null],
    ["500", { status: 500, body: { detail: "boom" } }, "unavailable", null],
    ["502 不是 JSON", { status: 502 }, "unavailable", null],
    ["200 缺字段", { status: 200, body: { username: "admin01" } }, "unavailable", null],
  ];

  it.each(cases)("%s", async (_name, reply, reason, raw) => {
    const { fetch } = fakeFetch(reply);
    const result = await login({ username: "admin01", password: "pw" }, { fetch });
    expect(result).toMatchObject({ kind: "failed", reason, detail: raw });
    expect(currentSession()).toBeNull();
  });
});

// --- 登录的提示 ---

function failed(reason: LoginFailure, raw: string | null = null, requestId: string | null = null): LoginResult {
  return { kind: "failed", reason, detail: raw, requestId };
}

describe("登录的提示：标题与说明", () => {
  it("用户名或密码错误：只有标题", () => {
    expect(loginNotice(failed("invalid_credentials"))).toEqual({
      kind: "error",
      title: { zh: "用户名或密码错误", en: "Wrong username or password" },
      detail: null,
      requestId: null,
    });
  });

  it("错满 3 次：标题仍是用户名或密码错误，说明是已经错了至少 3 次那一句", () => {
    expect(loginNotice(failed("invalid_credentials_captcha_required"))).toEqual({
      kind: "error",
      title: { zh: "用户名或密码错误", en: "Wrong username or password" },
      detail: {
        zh: "已经错了至少 3 次，请填验证码后再登录。",
        en: "At least 3 failed attempts. Enter the code in the image to sign in.",
      },
      requestId: null,
    });
  });

  it("要验证码", () => {
    expect(loginNotice(failed("captcha_required"))).toEqual({
      kind: "error",
      title: { zh: "请填验证码后再登录", en: "Enter the code in the image to sign in" },
      detail: null,
      requestId: null,
    });
  });

  it.each(["captcha_invalid", "captcha_expired"] as const)("%s 不在上方提示，只写在验证码一栏下面", (reason) => {
    expect(loginNotice(failed(reason))).toBeNull();
  });

  it("锁定：标题与说明分两行；errorText 里 login_locked 的整句不变", () => {
    expect(loginNotice(failed("login_locked"))).toEqual({
      kind: "error",
      title: { zh: "登录尝试过多，已锁定", en: "Too many attempts. Sign-in is locked." },
      detail: {
        zh: "最早一次失败满 60 分钟后自动解除",
        en: "Unlocks 60 minutes after the earliest failed attempt.",
      },
      requestId: null,
    });
    expect(errorText("login_locked")).toEqual({
      zh: "登录尝试过多，已锁定；最早一次失败满 60 分钟后自动解除",
      en: "Too many attempts. Sign-in is locked. Unlocks 60 minutes after the earliest failed attempt.",
    });
  });

  it("登录的人太多：警告", () => {
    expect(loginNotice(failed("login_busy"))).toEqual({
      kind: "warning",
      title: { zh: "登录的人太多，请稍后再试", en: "Too many people are signing in. Try again shortly." },
      detail: null,
      requestId: null,
    });
  });

  it("数据库连不上", () => {
    expect(loginNotice(failed("database_unreachable"))).toEqual({
      kind: "error",
      title: { zh: "服务暂时不可用", en: "Service unavailable" },
      detail: null,
      requestId: null,
    });
  });

  it("请求被拒绝：detail 原样附在后面", () => {
    expect(loginNotice(failed("refused", "cross_site_request", "req_7"))).toEqual({
      kind: "error",
      title: { zh: "请求被拒绝", en: "Request refused" },
      detail: { zh: "cross_site_request", en: "cross_site_request" },
      requestId: "req_7",
    });
  });

  it("网络错误", () => {
    expect(loginNotice(failed("network"))).toEqual({
      kind: "error",
      title: { zh: "连不上服务器", en: "Cannot reach the server" },
      detail: null,
      requestId: null,
    });
  });

  it("表里没有的回答：服务暂时不可用，带请求编号", () => {
    expect(loginNotice(failed("unavailable", null, "req_8"))).toEqual({
      kind: "error",
      title: { zh: "服务暂时不可用", en: "Service unavailable" },
      detail: null,
      requestId: "req_8",
    });
  });

  it("成功与还没提交过：没有提示", () => {
    expect(loginNotice(null)).toBeNull();
    expect(loginNotice({ kind: "ok", session: SESSION })).toBeNull();
  });
});

// --- 验证码一栏 ---

const CAPTCHA_REASONS = [
  "invalid_credentials_captcha_required",
  "captcha_required",
  "captcha_invalid",
  "captcha_expired",
] as const;

const ALL_REASONS: LoginFailure[] = [
  ...CAPTCHA_REASONS,
  "invalid_credentials",
  "login_locked",
  "login_busy",
  "database_unreachable",
  "refused",
  "network",
  "unavailable",
];

const OTHER_REASONS = ALL_REASONS.filter((reason) => !(CAPTCHA_REASONS as readonly string[]).includes(reason));

const READY: CaptchaState = {
  shown: true,
  image: { kind: "ready", id: "cap_1", src: "data:image/png;base64,AAAA" },
  answer: "72946",
  fieldError: null,
  seq: 1,
};

describe("验证码一栏：要不要显示", () => {
  it.each(CAPTCHA_REASONS)("%s 显示验证码一栏并取一张", (reason) => {
    expect(showsCaptcha(failed(reason))).toBe(true);
    const step = captchaAfterLogin(CAPTCHA_HIDDEN, failed(reason));
    expect(step.fetchImage).toBe(true);
    expect(step.state).toMatchObject({ shown: true, image: { kind: "loading" }, answer: "", seq: 1 });
  });

  it.each(OTHER_REASONS)("没显示时 %s 不显示、不取图", (reason) => {
    expect(showsCaptcha(failed(reason))).toBe(false);
    expect(captchaAfterLogin(CAPTCHA_HIDDEN, failed(reason))).toEqual({ state: CAPTCHA_HIDDEN, fetchImage: false });
  });

  it("成功不显示", () => {
    expect(showsCaptcha({ kind: "ok", session: SESSION })).toBe(false);
  });

  it("验证码不对与过期写在一栏下面，其余不写", () => {
    expect(captchaAfterLogin(READY, failed("captcha_invalid")).state.fieldError).toBe("captcha_invalid");
    expect(captchaAfterLogin(READY, failed("captcha_expired")).state.fieldError).toBe("captcha_expired");
    expect(captchaAfterLogin({ ...READY, fieldError: "captcha_invalid" }, failed("invalid_credentials")).state.fieldError).toBeNull();
  });
});

describe("验证码一栏：显示之后", () => {
  it.each(ALL_REASONS)("得到 %s 都清空答案、换一张", (reason) => {
    const step = captchaAfterLogin(READY, failed(reason));
    expect(step.fetchImage).toBe(true);
    expect(step.state).toMatchObject({ shown: true, image: { kind: "loading" }, answer: "", seq: 2 });
  });

  it("登录成功后收起", () => {
    const step = captchaAfterLogin(READY, { kind: "ok", session: SESSION });
    expect(step.fetchImage).toBe(false);
    expect(step.state).toMatchObject({ shown: false, image: null, answer: "" });
  });

  it("换一张：清空答案、取新图；没显示时什么都不做", () => {
    expect(refreshCaptcha(READY)).toMatchObject({ fetchImage: true, state: { answer: "", seq: 2 } });
    expect(refreshCaptcha(CAPTCHA_HIDDEN)).toEqual({ state: CAPTCHA_HIDDEN, fetchImage: false });
  });

  it("晚到的旧图与收起之后到的图都丢掉", () => {
    const loading = captchaAfterLogin(READY, failed("invalid_credentials")).state;
    const image = { kind: "ready", id: "cap_2", src: "data:image/png;base64,BBBB" } as const;
    expect(captchaImageArrived(loading, 1, image)).toBe(loading);
    expect(captchaImageArrived(loading, 2, image).image).toEqual(image);
    expect(captchaImageArrived(CAPTCHA_HIDDEN, 0, image)).toBe(CAPTCHA_HIDDEN);
  });
});

describe("验证码图片", () => {
  it("200 得到图片；请求是 POST、JSON 类型、不带正文", async () => {
    const { fetch, calls } = fakeFetch({
      status: 200,
      body: { captcha_id: "cap_1", image: "data:image/png;base64,AAAA" },
    });
    expect(await fetchCaptcha({ fetch })).toEqual({ kind: "ready", id: "cap_1", src: "data:image/png;base64,AAAA" });
    expect(calls).toMatchObject([
      { url: CAPTCHA_PATH, method: "POST", headers: { "Content-Type": "application/json" }, body: undefined },
    ]);
  });

  it.each<[string, Reply]>([
    ["503 login_busy", detail(503, "login_busy")],
    ["网络错误", "network"],
    ["403", detail(403, "cross_site_request")],
    ["形状不对", { status: 200, body: { captcha_id: "cap_1", image: "https://x.invalid/a.png" } }],
  ])("%s 得到没读出来，可重试", async (_name, reply) => {
    const { fetch } = fakeFetch(reply);
    const image = await fetchCaptcha({ fetch });
    expect(image).toEqual({ kind: "failed" });
    const loading = refreshCaptcha(READY).state;
    expect(captchaRetryable(captchaImageArrived(loading, loading.seq, image))).toBe(true);
  });

  it("读到图片时不是可重试", () => {
    expect(captchaRetryable(READY)).toBe(false);
    expect(captchaRetryable(CAPTCHA_HIDDEN)).toBe(false);
  });

  it("readCaptchaAnswer 只认成功", () => {
    const answer: Answer = { kind: "notApplied", status: 503, code: "login_busy", error: null, requestId: null, retryAfterSeconds: null };
    expect(readCaptchaAnswer(answer)).toEqual({ kind: "failed" });
  });
});

describe("请求体里的验证码字段", () => {
  const form = { username: "admin01", password: "pw" };

  it("有编号也填了答案：两个都带", () => {
    expect(startLogin(form, READY).body).toEqual({
      username: "admin01",
      password: "pw",
      captcha_id: "cap_1",
      captcha_answer: "72946",
    });
  });

  it.each<[string, CaptchaState]>([
    ["没显示", CAPTCHA_HIDDEN],
    ["没填答案", typeCaptcha(READY, "")],
    ["只有空白", typeCaptcha(READY, "   ")],
    ["图片还在读", { ...READY, image: { kind: "loading" } }],
    ["图片没读出来", { ...READY, image: { kind: "failed" } }],
  ])("%s：两个字段都不带", (_name, state) => {
    expect(captchaFields(state)).toBeNull();
    const body = startLogin(form, state).body;
    expect(Object.keys(body).sort()).toEqual(["password", "username"]);
  });

  it("答案去掉首尾空白", () => {
    expect(captchaFields(typeCaptcha(READY, " 72946 "))).toEqual({ captcha_id: "cap_1", captcha_answer: "72946" });
  });
});

// --- 登录表单 ---

describe("登录后回哪里", () => {
  it("接受 /admin/ 下的路径，带查询串与 #", () => {
    expect(loginNext("/admin/stock/sku_1")).toBe("/admin/stock/sku_1");
    expect(loginNext("/admin/platform-orders?stage=held")).toBe("/admin/platform-orders?stage=held");
    expect(loginNext("/admin/stock#top")).toBe("/admin/stock#top");
    expect(loginNext("/admin/")).toBe("/admin/");
  });

  it("化掉 /admin/ 之内的 . 与 ..", () => {
    expect(loginNext("/admin/catalog/../stock")).toBe("/admin/stock");
    expect(loginNext("/admin/./stock")).toBe("/admin/stock");
    expect(loginNext("/admin/stock/%2E%2E/alerts")).toBe("/admin/alerts");
    expect(loginNext("/admin/stock/..")).toBe("/admin/");
  });

  it.each([
    "https://evil.example/admin/stock",
    "http://evil.example",
    "//evil.example/admin/",
    "///evil.example",
    "/\\evil.example",
    "javascript:alert(1)",
    "/admin",
    "/stock",
    "/api/v1/admin/session",
    "admin/stock",
    "",
    "/admin/../evil",
    "/admin/..",
    "/admin/..//evil.example",
    "/admin/%2e%2e//evil.example",
    "/admin/.%2E/evil",
    "/admin/\\\\evil.example",
    "/admin/\tstock",
    "/admin/\nstock",
    "/admin/login",
    "/admin/login/",
    "/admin/stock/../login",
    "/admin/login?next=/admin/stock",
  ])("%j 退回 /admin/stock", (next) => {
    expect(loginNext(next)).toBe(HOME_PATH);
  });

  it("没有 next 退回 /admin/stock", () => {
    expect(loginNext(null)).toBe(HOME_PATH);
    expect(loginNext(undefined)).toBe(HOME_PATH);
  });

  it("loginHref 带上的 next 原样回来", () => {
    const current = "/admin/platform-orders?stage=held&channel_id=ch_1";
    const href = loginHref(current);
    const next = new URLSearchParams(href.slice(href.indexOf("?"))).get("next");
    expect(loginNext(next)).toBe(current);
  });
});

describe("登录表单", () => {
  it("用户名与密码的 autocomplete", () => {
    expect(LOGIN_AUTOCOMPLETE).toEqual({ username: "username", password: "current-password" });
  });

  it("提交后密码从状态里清掉，用户名留着；请求体里是原来的密码", () => {
    const { body, form } = startLogin({ username: "admin01", password: "secret" }, CAPTCHA_HIDDEN);
    expect(form).toEqual({ username: "admin01", password: "" });
    expect(body.password).toBe("secret");
  });
});

// --- 401 与 csrf_failed ---

function sessionAnswer(status: number, value: string): Answer {
  return { kind: "session", status, detail: value, requestId: null };
}

describe("页面得到会话类拒绝", () => {
  it("401 not_authenticated 弹重新登录，403 csrf_failed 重新读会话，其余不管", () => {
    expect(sessionRejection(sessionAnswer(401, "not_authenticated"))).toBe("relogin");
    expect(sessionRejection(sessionAnswer(403, "csrf_failed"))).toBe("csrf");
    expect(sessionRejection(sessionAnswer(403, "cross_site_request"))).toBeNull();
    expect(sessionRejection({ kind: "success", status: 200, data: null, requestId: null, replayed: false })).toBeNull();
  });

  it("重新登录后：同一个人只关对话框，换了账号就重载", () => {
    expect(afterRelogin("admin01", SESSION)).toBe("same");
    expect(afterRelogin("admin02", SESSION)).toBe("switched");
    expect(afterRelogin(null, SESSION)).toBe("switched");
  });
});

describe("csrf_failed 之后", () => {
  const signedIn = (session: Session): SessionCheck => ({ kind: "signedIn", session });

  it("用户名相同才同键重发", () => {
    expect(csrfRecovery("admin01", signedIn(SESSION))).toEqual({ kind: "resend", session: SESSION });
  });

  it("用户名不同不重发，按换了账号处理", () => {
    expect(csrfRecovery("admin02", signedIn(SESSION))).toEqual({ kind: "switched" });
  });

  it("重新读会话得到 401：按重新登录处理", () => {
    expect(csrfRecovery("admin01", { kind: "signedOut" })).toEqual({ kind: "relogin" });
  });

  it("重新读会话得到别的失败：不重发，显示会话校验失败", () => {
    expect(csrfRecovery("admin01", { kind: "failed", text: NETWORK_ERROR_TEXT, requestId: "req_3" })).toEqual({
      kind: "failed",
      text: { zh: "会话校验失败，请刷新页面", en: "Session check failed. Refresh the page." },
      requestId: "req_3",
    });
  });

  it("用户名相同：更新内存里的令牌", async () => {
    rememberSession({ ...SESSION, csrfToken: "old" });
    const { fetch } = fakeFetch({ status: 200, body: SESSION_BODY });
    expect(await recoverFromCsrfFailed({ fetch })).toEqual({ kind: "resend", session: SESSION });
    expect(currentSession()?.csrfToken).toBe("tok_1");
  });

  it("用户名变了：不更新内存", async () => {
    rememberSession(SESSION);
    const { fetch } = fakeFetch({ status: 200, body: OTHER_BODY });
    expect(await recoverFromCsrfFailed({ fetch })).toEqual({ kind: "switched" });
    expect(currentSession()).toEqual(SESSION);
  });

  it("得到 401：弹出重新登录", async () => {
    rememberSession(SESSION);
    const { fetch } = fakeFetch(detail(401, "not_authenticated"));
    expect(await recoverFromCsrfFailed({ fetch })).toEqual({ kind: "relogin" });
    expect(reloginRequested()).toBe(true);
  });

  it("得到 503：不重发、不弹重新登录", async () => {
    rememberSession(SESSION);
    const { fetch } = fakeFetch(detail(503, "database_unreachable"));
    expect(await recoverFromCsrfFailed({ fetch })).toMatchObject({ kind: "failed", text: errorText("csrf_failed") });
    expect(reloginRequested()).toBe(false);
    expect(currentSession()).toEqual(SESSION);
  });
});

// --- 退出 ---

describe("退出", () => {
  it.each<[string, Reply]>([
    ["204", { status: 204 }],
    ["401", detail(401, "not_authenticated")],
  ])("%s 清空内存", async (_name, reply) => {
    rememberSession(SESSION);
    const { fetch, calls } = fakeFetch(reply);
    expect(await logout({ fetch })).toEqual({ kind: "signedOut" });
    expect(currentSession()).toBeNull();
    expect(calls).toMatchObject([{ url: SESSION_PATH, method: "DELETE", headers: { "X-CSRF-Token": "tok_1" } }]);
  });

  it.each<[string, Reply]>([
    ["503", detail(503, "database_unreachable")],
    ["网络错误", "network"],
    ["500", { status: 500 }],
  ])("%s 不清空，留在原页", async (_name, reply) => {
    rememberSession(SESSION);
    const { fetch } = fakeFetch(reply);
    expect(await logout({ fetch })).toMatchObject({ kind: "failed" });
    expect(currentSession()).toEqual(SESSION);
  });

  it("csrf_failed 且用户名相同：更新令牌再退出一次", async () => {
    rememberSession({ ...SESSION, csrfToken: "old" });
    const { fetch, calls } = fakeFetch(detail(403, "csrf_failed"), { status: 200, body: SESSION_BODY }, { status: 204 });
    expect(await logout({ fetch })).toEqual({ kind: "signedOut" });
    expect(currentSession()).toBeNull();
    expect(calls.map((call) => [call.method, call.headers["X-CSRF-Token"]])).toEqual([
      ["DELETE", "old"],
      ["GET", undefined],
      ["DELETE", "tok_1"],
    ]);
  });

  it("csrf_failed 且用户名变了：不再退出，按换了账号处理", async () => {
    rememberSession(SESSION);
    const { fetch, calls } = fakeFetch(detail(403, "csrf_failed"), { status: 200, body: OTHER_BODY });
    expect(await logout({ fetch })).toEqual({ kind: "switched" });
    expect(calls).toHaveLength(2);
  });

  it("csrf_failed 后读会话得到 401：按已退出处理", async () => {
    rememberSession(SESSION);
    const { fetch } = fakeFetch(detail(403, "csrf_failed"), detail(401, "not_authenticated"));
    expect(await logout({ fetch })).toEqual({ kind: "signedOut" });
    expect(currentSession()).toBeNull();
  });

  it("csrf_failed 后读会话失败：不清空", async () => {
    rememberSession(SESSION);
    const { fetch } = fakeFetch(detail(403, "csrf_failed"), "network");
    expect(await logout({ fetch })).toEqual({ kind: "failed", text: NETWORK_ERROR_TEXT, requestId: null });
    expect(currentSession()).toEqual(SESSION);
  });

  it("更新令牌后还是 csrf_failed：不再试，不清空", async () => {
    rememberSession(SESSION);
    const { fetch, calls } = fakeFetch(
      detail(403, "csrf_failed"),
      { status: 200, body: SESSION_BODY },
      detail(403, "csrf_failed"),
    );
    expect(await logout({ fetch })).toMatchObject({ kind: "failed", text: errorText("csrf_failed") });
    expect(calls).toHaveLength(3);
    expect(currentSession()).toEqual(SESSION);
  });

  it("logoutAfterCsrf 的四种结果", () => {
    expect(logoutAfterCsrf("admin01", { kind: "signedIn", session: SESSION })).toEqual({ kind: "retry", session: SESSION });
    expect(logoutAfterCsrf("admin02", { kind: "signedIn", session: SESSION })).toEqual({ kind: "switched" });
    expect(logoutAfterCsrf("admin01", { kind: "signedOut" })).toEqual({ kind: "signedOut" });
    expect(logoutAfterCsrf("admin01", { kind: "failed", text: SERVICE_UNAVAILABLE, requestId: null })).toEqual({
      kind: "failed",
      text: SERVICE_UNAVAILABLE,
      requestId: null,
    });
  });
});

// --- 会话到期 ---

describe("会话到期", () => {
  const expiresAt = "2026-12-28T13:12:40Z";
  const end = Date.parse(expiresAt);

  it("离到期 10 分钟起变成警告", () => {
    expect(isExpiring(expiresAt, end - EXPIRY_WARNING_MS - 1)).toBe(false);
    expect(isExpiring(expiresAt, end - EXPIRY_WARNING_MS)).toBe(true);
    expect(isExpiring(expiresAt, end + 1)).toBe(true);
    expect(isExpiring("not a time", end)).toBe(false);
  });

  it("顶栏的文字按马来西亚时间", () => {
    expect(expiryText(expiresAt)).toEqual({
      zh: "会话到期 2026-12-28 21:12:40（UTC+8）",
      en: "Session ends 2026-12-28 21:12:40 (UTC+8)",
    });
    const warning = expiryWarning(expiresAt);
    expect(warning.lead.zh + warning.tail.zh).toBe("会话将于 2026-12-28 21:12:40 到期，请先保存手头的操作");
    expect(warning.lead.en + warning.tail.en).toBe("Session ends 2026-12-28 21:12:40. Save your work first.");
  });
});
