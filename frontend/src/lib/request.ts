// 页面统一经这里发请求，并把回答归成六类（docs/ADMIN_FRONTEND.md 第 3.2 节、第 4.1 节）。

export const TIMEOUT_MS = 30_000;

/** `/v1` 错误形状里的 `error`。 */
export interface ApiError {
  code: string;
  message: string;
  retryable: boolean;
  details: unknown;
}

export type UnknownReason = "server_error" | "timeout" | "network" | "unrecognized";

export type Answer =
  /** 2xx：`data` 是 `{"data", "request_id"}` 的 `data`；登录三件是整个平的 JSON；204 为 null。 */
  | { kind: "success"; status: number; data: unknown; requestId: string | null; replayed: boolean }
  /** 会话类拒绝：`{"detail": …}`（第 3 节）。 */
  | { kind: "session"; status: number; detail: string; requestId: string | null }
  /** 确定的业务结果：换新提交键（第 5 节）。 */
  | { kind: "business"; status: number; error: ApiError; requestId: string | null; replayed: boolean }
  /** 409 `REQUEST_IN_PROGRESS`：等 `Retry-After` 秒后同键重发。 */
  | { kind: "inProgress"; status: number; error: ApiError; requestId: string | null; retryAfterSeconds: number | null }
  /** 确定未生效：可同键重试。`code` 是 `/v1` 的错误码或 `detail` 的值。 */
  | {
      kind: "notApplied";
      status: number;
      code: string;
      error: ApiError | null;
      requestId: string | null;
      retryAfterSeconds: number | null;
    }
  /** 结果未知（第 4.3 节）。 */
  | { kind: "unknown"; status: number | null; reason: UnknownReason; requestId: string | null };

/** `classify` 只读响应头；`Headers` 就满足。 */
export interface HeaderSource {
  get(name: string): string | null;
}

const BUSINESS_STATUSES: ReadonlySet<number> = new Set([400, 403, 404, 405, 409, 413, 422]);
// 会话依赖与登录接口在进入接口之前给出、确定没有执行的 503（ADMIN_AUTH 第 5.1 节）。
const NOT_APPLIED_DETAILS: ReadonlySet<string> = new Set(["database_unreachable", "login_busy"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readApiError(body: unknown): ApiError | null {
  if (!isRecord(body) || !isRecord(body.error)) return null;
  const { code, message, retryable, details } = body.error;
  if (typeof code !== "string" || typeof message !== "string" || typeof retryable !== "boolean") {
    return null;
  }
  return { code, message, retryable, details: details ?? null };
}

function readDetail(body: unknown): string | null {
  if (!isRecord(body) || typeof body.detail !== "string") return null;
  return body.detail;
}

function readRequestId(body: unknown, headers: HeaderSource): string | null {
  if (isRecord(body) && typeof body.request_id === "string") return body.request_id;
  return headers.get("X-Request-ID");
}

function readRetryAfter(headers: HeaderSource): number | null {
  const raw = headers.get("Retry-After")?.trim();
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : null;
}

function unknownAnswer(status: number, requestId: string | null): Answer {
  return { kind: "unknown", status, reason: status >= 500 ? "server_error" : "unrecognized", requestId };
}

/**
 * 把一次回答归类。`body` 是解析后的 JSON；没有正文为 `undefined`，不是 JSON 时传原文。
 */
export function classify(status: number, body: unknown, headers: HeaderSource): Answer {
  const requestId = readRequestId(body, headers);
  const replayed = headers.get("Idempotency-Replayed")?.trim().toLowerCase() === "true";

  if (status >= 200 && status < 300) {
    if (status === 204 && body === undefined) {
      return { kind: "success", status, data: null, requestId, replayed };
    }
    if (!isRecord(body)) return unknownAnswer(status, requestId);
    const data = "data" in body && "request_id" in body ? body.data : body;
    return { kind: "success", status, data, requestId, replayed };
  }

  const error = readApiError(body);
  if (error !== null) {
    if (status === 409 && error.code === "REQUEST_IN_PROGRESS") {
      return { kind: "inProgress", status, error, requestId, retryAfterSeconds: readRetryAfter(headers) };
    }
    if ((status === 503 && error.code === "UNAVAILABLE") || (status === 429 && error.code === "RATE_LIMITED")) {
      return {
        kind: "notApplied",
        status,
        code: error.code,
        error,
        requestId,
        retryAfterSeconds: readRetryAfter(headers),
      };
    }
    if (BUSINESS_STATUSES.has(status)) {
      return { kind: "business", status, error, requestId, replayed };
    }
    return unknownAnswer(status, requestId);
  }

  const detail = readDetail(body);
  if (detail !== null) {
    if (status === 503 && NOT_APPLIED_DETAILS.has(detail)) {
      return {
        kind: "notApplied",
        status,
        code: detail,
        error: null,
        requestId,
        retryAfterSeconds: readRetryAfter(headers),
      };
    }
    if (status >= 400 && status < 500) {
      return { kind: "session", status, detail, requestId };
    }
  }

  return unknownAnswer(status, requestId);
}

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RequestOptions {
  method?: Method;
  /** 写请求的正文，按 JSON 发出。 */
  body?: unknown;
  /** 内存里的 CSRF 令牌；登录请求还没有，不传。 */
  csrfToken?: string;
  /** 提交键（第 4.2 节）。 */
  idempotencyKey?: string;
  /** 测试注入。 */
  fetch?: typeof fetch;
  /** 测试注入；默认 30 秒。 */
  timeoutMs?: number;
}

/** 拼 `fetch` 的选项（不含 `signal`）。不带 `X-Request-ID`：服务端一律生成。 */
export function buildInit(options: RequestOptions = {}): RequestInit {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  const init: RequestInit = { method, credentials: "same-origin", cache: "no-store", headers };
  if (method === "GET") return init;

  headers["Content-Type"] = "application/json";
  if (options.csrfToken !== undefined) headers["X-CSRF-Token"] = options.csrfToken;
  if (options.idempotencyKey !== undefined) headers["Idempotency-Key"] = options.idempotencyKey;
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  return init;
}

function parseBody(text: string): unknown {
  if (text === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return text;
  }
}

/** 发一个同源请求并归类回答。超时、网络中断都归为结果未知，不抛出。 */
export async function request(path: string, options: RequestOptions = {}): Promise<Answer> {
  if (!path.startsWith("/api/v1/")) {
    throw new Error(`后台只发 /api/v1/ 下的相对路径：${path}`);
  }
  const send = options.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? TIMEOUT_MS);

  try {
    const response = await send(path, { ...buildInit(options), signal: controller.signal });
    const text = await response.text();
    return classify(response.status, parseBody(text), response.headers);
  } catch {
    return { kind: "unknown", status: null, reason: timedOut ? "timeout" : "network", requestId: null };
  } finally {
    clearTimeout(timer);
  }
}
