import { describe, expect, it, vi } from "vitest";

import { TIMEOUT_MS, buildInit, classify, request } from "./request";

const NO_HEADERS = new Headers();

function v1Error(code: string, details: unknown = null): unknown {
  return { error: { code, message: "english", retryable: false, details }, request_id: "req_1" };
}

describe("classify：成功", () => {
  it("{data, request_id} 取 data", () => {
    expect(classify(200, { data: { x: 1 }, request_id: "req_1" }, NO_HEADERS)).toEqual({
      kind: "success",
      status: 200,
      data: { x: 1 },
      requestId: "req_1",
      replayed: false,
    });
  });

  it("登录三件是平的 JSON", () => {
    const body = { username: "kelvin", expires_at: "2026-11-24T12:00:00.000000Z", csrf_token: "t" };
    expect(classify(200, body, NO_HEADERS)).toMatchObject({ kind: "success", data: body });
  });

  it("204 无正文", () => {
    expect(classify(204, undefined, NO_HEADERS)).toMatchObject({ kind: "success", data: null });
  });

  it("读出 Idempotency-Replayed", () => {
    const headers = new Headers({ "Idempotency-Replayed": "true" });
    expect(classify(201, { data: {}, request_id: "req_1" }, headers)).toMatchObject({
      kind: "success",
      replayed: true,
    });
  });
});

describe("classify：会话类拒绝", () => {
  it("detail 形状的 401", () => {
    const headers = new Headers({ "X-Request-ID": "req_h" });
    expect(classify(401, { detail: "not_authenticated" }, headers)).toEqual({
      kind: "session",
      status: 401,
      detail: "not_authenticated",
      requestId: "req_h",
    });
  });

  it("403 csrf_failed", () => {
    expect(classify(403, { detail: "csrf_failed" }, NO_HEADERS)).toMatchObject({
      kind: "session",
      status: 403,
      detail: "csrf_failed",
    });
  });

  it("登录的 429 login_locked", () => {
    expect(classify(429, { detail: "login_locked" }, NO_HEADERS)).toMatchObject({ kind: "session" });
  });
});

describe("classify：确定的业务结果", () => {
  it.each([400, 403, 404, 405, 413, 422])("/v1 形状的 %i", (status) => {
    expect(classify(status, v1Error("SOME_CODE"), NO_HEADERS)).toMatchObject({
      kind: "business",
      status,
      error: { code: "SOME_CODE" },
      requestId: "req_1",
    });
  });

  it("除 REQUEST_IN_PROGRESS 以外的 409", () => {
    const details = { lines: [{ sku_id: "sku_1" }] };
    expect(classify(409, v1Error("INSUFFICIENT_STOCK", details), NO_HEADERS)).toEqual({
      kind: "business",
      status: 409,
      error: { code: "INSUFFICIENT_STOCK", message: "english", retryable: false, details },
      requestId: "req_1",
      replayed: false,
    });
    expect(classify(409, v1Error("IDEMPOTENCY_CONFLICT"), NO_HEADERS)).toMatchObject({ kind: "business" });
  });

  it("403 FORBIDDEN（/v1 形状）", () => {
    expect(classify(403, v1Error("FORBIDDEN"), NO_HEADERS)).toMatchObject({
      kind: "business",
      error: { code: "FORBIDDEN" },
    });
  });

  it("重放的拒绝也读出 Idempotency-Replayed", () => {
    const headers = new Headers({ "Idempotency-Replayed": "true" });
    expect(classify(409, v1Error("STATE_CONFLICT"), headers)).toMatchObject({ kind: "business", replayed: true });
  });
});

describe("classify：进行中", () => {
  it("409 REQUEST_IN_PROGRESS 读出 Retry-After", () => {
    const headers = new Headers({ "Retry-After": "3" });
    expect(classify(409, v1Error("REQUEST_IN_PROGRESS"), headers)).toMatchObject({
      kind: "inProgress",
      retryAfterSeconds: 3,
      requestId: "req_1",
    });
  });

  it("没有或看不懂 Retry-After 时为 null", () => {
    expect(classify(409, v1Error("REQUEST_IN_PROGRESS"), NO_HEADERS)).toMatchObject({
      kind: "inProgress",
      retryAfterSeconds: null,
    });
    const headers = new Headers({ "Retry-After": "soon" });
    expect(classify(409, v1Error("REQUEST_IN_PROGRESS"), headers)).toMatchObject({ retryAfterSeconds: null });
  });
});

describe("classify：确定未生效", () => {
  it("503 UNAVAILABLE", () => {
    expect(classify(503, v1Error("UNAVAILABLE"), NO_HEADERS)).toMatchObject({
      kind: "notApplied",
      status: 503,
      code: "UNAVAILABLE",
      requestId: "req_1",
    });
  });

  it("429 RATE_LIMITED 读出 Retry-After", () => {
    const headers = new Headers({ "Retry-After": "10" });
    expect(classify(429, v1Error("RATE_LIMITED"), headers)).toMatchObject({
      kind: "notApplied",
      code: "RATE_LIMITED",
      retryAfterSeconds: 10,
    });
  });

  it("会话依赖给出的 503 database_unreachable", () => {
    expect(classify(503, { detail: "database_unreachable" }, NO_HEADERS)).toEqual({
      kind: "notApplied",
      status: 503,
      code: "database_unreachable",
      error: null,
      requestId: null,
      retryAfterSeconds: null,
    });
  });

  it("登录的 503 login_busy", () => {
    expect(classify(503, { detail: "login_busy" }, NO_HEADERS)).toMatchObject({
      kind: "notApplied",
      code: "login_busy",
    });
  });
});

describe("classify：结果未知", () => {
  it("500", () => {
    expect(classify(500, v1Error("INTERNAL_ERROR"), NO_HEADERS)).toEqual({
      kind: "unknown",
      status: 500,
      reason: "server_error",
      requestId: "req_1",
    });
  });

  it("其他 5xx，含不是 UNAVAILABLE 的 503 与正文不是 JSON 的 502", () => {
    expect(classify(503, v1Error("SOMETHING"), NO_HEADERS)).toMatchObject({ kind: "unknown" });
    expect(classify(502, "<html>Bad Gateway</html>", NO_HEADERS)).toMatchObject({
      kind: "unknown",
      reason: "server_error",
    });
    expect(classify(504, undefined, NO_HEADERS)).toMatchObject({ kind: "unknown" });
    expect(classify(500, { detail: "boom" }, NO_HEADERS)).toMatchObject({ kind: "unknown" });
  });

  it("正文不是两种形状之一", () => {
    expect(classify(409, { oops: true }, NO_HEADERS)).toMatchObject({ kind: "unknown", reason: "unrecognized" });
    expect(classify(404, "Not Found", NO_HEADERS)).toMatchObject({ kind: "unknown", reason: "unrecognized" });
    expect(classify(422, { detail: [{ loc: ["body"] }] }, NO_HEADERS)).toMatchObject({ kind: "unknown" });
    expect(classify(409, { error: { code: "X" } }, NO_HEADERS)).toMatchObject({ kind: "unknown" });
    expect(classify(200, "ok", NO_HEADERS)).toMatchObject({ kind: "unknown" });
    expect(classify(200, undefined, NO_HEADERS)).toMatchObject({ kind: "unknown" });
  });

  it("/v1 形状但状态码不在业务结果之列", () => {
    expect(classify(401, v1Error("UNAUTHORIZED"), NO_HEADERS)).toMatchObject({ kind: "unknown" });
  });
});

describe("buildInit", () => {
  it("读请求：同源凭据、不缓存，不带写请求的头", () => {
    expect(buildInit()).toEqual({ method: "GET", credentials: "same-origin", cache: "no-store", headers: {} });
  });

  it("写请求带 Content-Type、X-CSRF-Token 与 Idempotency-Key，不带 X-Request-ID", () => {
    const init = buildInit({ method: "POST", body: { a: 1 }, csrfToken: "tok", idempotencyKey: "adm:K" });
    expect(init).toEqual({
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": "tok", "Idempotency-Key": "adm:K" },
      body: '{"a":1}',
    });
  });

  it("登录请求还没有令牌与提交键", () => {
    const init = buildInit({ method: "POST", body: { username: "u", password: "p" } });
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
  });
});

describe("request", () => {
  it("发出 buildInit 的选项并归类回答", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ data: { ok: true }, request_id: "req_9" }), {
        status: 200,
        headers: { "Idempotency-Replayed": "true" },
      }),
    );
    const answer = await request("/api/v1/admin/receipts", {
      method: "POST",
      body: { lines: [] },
      csrfToken: "tok",
      idempotencyKey: "adm:K",
      fetch: fetchMock,
    });
    expect(answer).toEqual({ kind: "success", status: 200, data: { ok: true }, requestId: "req_9", replayed: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [path, init] = fetchMock.mock.calls[0] ?? ["", undefined];
    expect(path).toBe("/api/v1/admin/receipts");
    expect(init).toMatchObject({ method: "POST", credentials: "same-origin", cache: "no-store", body: '{"lines":[]}' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.headers).not.toHaveProperty("X-Request-ID");
  });

  it("204 无正文", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const answer = await request("/api/v1/admin/session", { method: "DELETE", csrfToken: "t", fetch: fetchMock });
    expect(answer).toMatchObject({ kind: "success", status: 204, data: null });
  });

  it("正文不是 JSON 时归为结果未知", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("Internal Server Error", { status: 500 }));
    expect(await request("/api/v1/admin/pools", { fetch: fetchMock })).toMatchObject({ kind: "unknown", status: 500 });
  });

  it("网络错误归为结果未知", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await request("/api/v1/admin/pools", { fetch: fetchMock })).toEqual({
      kind: "unknown",
      status: null,
      reason: "network",
      requestId: null,
    });
  });

  it("超时后中止请求，归为结果未知", async () => {
    const fetchMock = vi.fn<typeof fetch>((_path, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    });
    const answer = await request("/api/v1/admin/pools", { fetch: fetchMock, timeoutMs: 5 });
    expect(answer).toMatchObject({ kind: "unknown", status: null, reason: "timeout" });
  });

  it("默认超时是 30 秒", () => {
    expect(TIMEOUT_MS).toBe(30_000);
  });

  it("只发 /api/v1/ 下的相对路径", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    await expect(request("https://example.test/api/v1/x", { fetch: fetchMock })).rejects.toThrow();
    await expect(request("/admin/stock", { fetch: fetchMock })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
