import { describe, expect, it } from "vitest";

import type { Answer } from "../lib/request";
import type { IdSource } from "../lib/submission";
import {
  ADAPTER_MISSING,
  ALREADY_DISCONNECTED,
  AUTHORIZE_REDIRECT_PATH,
  AUTH_FAILED_NOTICE,
  AUTO_CHECK_LABELS,
  BAD_REDIRECT,
  CAPABILITY_MISSING_REJECTION,
  CHANNEL_INACTIVE,
  CHECKS_INCOMPLETE,
  CONNECTIONS_PATH,
  EVENTS_AFTER_CHECK_REJECTION,
  INACTIVE_NOTICE,
  KEY_MISSING,
  MANUAL_CHECK_OVERDUE_REJECTION,
  MODE_CHANNEL_INACTIVE_REJECTION,
  MODE_LABELS,
  MODE_UNCHANGED_REJECTION,
  NO_CHECKS,
  OAUTH_NOTICES,
  REVOKED_NOTICE,
  abandonUnknown,
  autoCheckLinks,
  buildModeBody,
  closeModeDialog,
  editModeReason,
  manualCheckHref,
  manualEntryHref,
  modeAction,
  modeAnswered,
  modeConfirmEnabled,
  modeDialogText,
  modeErrors,
  modeOutcome,
  modePath,
  modeRejection,
  modeSwitchedNotice,
  openModeDialog,
  postMode,
  putSwitched,
  startMode,
  toggleCheck,
  authorizeAnswered,
  authorizeOutcome,
  authorizePath,
  authorizeTarget,
  buildDisconnectBody,
  capabilityRows,
  cardActions,
  cardDisplay,
  closeDisconnect,
  disconnectAnswered,
  disconnectDialogText,
  disconnectPath,
  disconnectedNotice,
  editReason,
  fetchConnections,
  openCard,
  openDisconnect,
  postAuthorize,
  postDisconnect,
  readConnection,
  readConnections,
  readOauthReturn,
  reasonError,
  redirectFrom,
  replaceConnection,
  startAuthorize,
  startDisconnect,
  statusBadge,
  unknownAction,
  type CardState,
  type Connection,
} from "./connections";

// --- 小工具 ---

function counterIds(): IdSource {
  let n = 0;
  return {
    key: () => {
      n += 1;
      return `key-${String(n)}`;
    },
    ref: () => "ref",
  };
}

const ORIGIN = "https://admin.example.com";
const REDIRECT = `${AUTHORIZE_REDIRECT_PATH}?oauth_state_id=ost_01JFZ8M3Q7K2V9T4X6B0C5D1EH`;

const ALL_AVAILABLE = {
  read_models: "available",
  read_stock: "available",
  write_stock: "available",
  read_orders: "available",
  webhook: "available",
};
const ALL_UNAVAILABLE = {
  read_models: "unavailable",
  read_stock: "unavailable",
  write_stock: "unavailable",
  read_orders: "unavailable",
  webhook: "unavailable",
};

function rawConnection(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    channel_id: "ch_01SHOPEE",
    platform: "shopee",
    platform_shop_id: "123456",
    channel_status: "active",
    mode: "manual",
    mode_changed_at: "2026-12-01T00:00:00.000000Z",
    takeover_at: null,
    status: "not_connected",
    app_profile: "self_seller",
    capabilities: ALL_UNAVAILABLE,
    auto_sync: false,
    has_token: false,
    access_expires_at: null,
    refresh_expires_at: null,
    last_refreshed_at: null,
    last_synced_at: null,
    pull_cursor: null,
    inbox_backlog: 0,
    oldest_pending_received_at: null,
    ...extra,
  };
}

const NOT_CONNECTED_RAW = rawConnection();
const CONNECTED_RAW = rawConnection({
  channel_id: "ch_02TIKTOK",
  platform: "tiktok_shop",
  platform_shop_id: "7495012388",
  mode: "auto",
  mode_changed_at: "2026-12-28T08:20:07.000000Z",
  status: "active",
  capabilities: ALL_AVAILABLE,
  has_token: true,
  access_expires_at: "2026-12-31T02:15:30.000000Z",
  refresh_expires_at: "2027-06-26T02:15:30.000000Z",
  last_synced_at: "2026-12-30T01:55:12.000000Z",
  pull_cursor: "2026-12-30T01:50:00.000000Z",
  inbox_backlog: 3,
  oldest_pending_received_at: "2026-12-30T01:40:00.000000Z",
});
const AUTH_FAILED_RAW = rawConnection({ channel_id: "ch_03", status: "auth_failed", mode: "auto", capabilities: ALL_AVAILABLE });
const INACTIVE_RAW = rawConnection({ channel_id: "ch_04", channel_status: "inactive", status: "active" });

function parsed(raw: Record<string, unknown>): Connection {
  const connection = readConnection(raw);
  if (connection === null) throw new Error("没解析出来");
  return connection;
}

const NOT_CONNECTED = parsed(NOT_CONNECTED_RAW);
const CONNECTED = parsed(CONNECTED_RAW);
const AUTH_FAILED = parsed(AUTH_FAILED_RAW);
const INACTIVE = parsed(INACTIVE_RAW);

function success(data: unknown, replayed = false): Answer {
  return { kind: "success", status: 200, data, requestId: "req_ok", replayed };
}

function business(status: number, code: string, details: unknown = null): Answer {
  return { kind: "business", status, error: { code, message: "m", retryable: false, details }, requestId: "req_biz", replayed: false };
}

function unavailable(reason: string | null): Answer {
  return {
    kind: "notApplied",
    status: 503,
    code: "UNAVAILABLE",
    error: { code: "UNAVAILABLE", message: "m", retryable: true, details: reason === null ? null : { reason } },
    requestId: "req_503",
    retryAfterSeconds: null,
  };
}

const UNKNOWN: Answer = { kind: "unknown", status: 500, reason: "server_error", requestId: "req_500" };

function sending(state: CardState): CardState {
  const start = startDisconnect(state);
  if (start.kind !== "send") throw new Error(`没发出：${start.kind}`);
  return start.state;
}

function authorizing(state: CardState): CardState {
  const start = startAuthorize(state);
  if (start.kind !== "send") throw new Error("没发出");
  return start.state;
}

// --- 列表 ---

describe("连接列表的解析", () => {
  it("没有连接、已连接、授权失效、入口已停用各一条都解析得出", () => {
    const list = readConnections({ items: [NOT_CONNECTED_RAW, CONNECTED_RAW, AUTH_FAILED_RAW, INACTIVE_RAW] });
    expect(list?.map((c) => [c.channelId, c.status, c.channelStatus])).toEqual([
      ["ch_01SHOPEE", "not_connected", "active"],
      ["ch_02TIKTOK", "active", "active"],
      ["ch_03", "auth_failed", "active"],
      ["ch_04", "active", "inactive"],
    ]);
    expect(CONNECTED).toMatchObject({
      platform: "tiktok_shop",
      platformShopId: "7495012388",
      mode: "auto",
      modeChangedAt: "2026-12-28T08:20:07.000000Z",
      refreshExpiresAt: "2027-06-26T02:15:30.000000Z",
      lastSyncedAt: "2026-12-30T01:55:12.000000Z",
      inboxBacklog: 3,
      oldestPendingReceivedAt: "2026-12-30T01:40:00.000000Z",
    });
    expect(NOT_CONNECTED).toMatchObject({ refreshExpiresAt: null, lastSyncedAt: null, inboxBacklog: 0 });
  });

  it("不读令牌有关的字段，也不读 pull_cursor", () => {
    const keys = Object.keys(CONNECTED);
    expect(keys.some((key) => /token/i.test(key))).toBe(false);
    expect(keys.some((key) => /cursor/i.test(key))).toBe(false);
  });

  it("没有项是空列表", () => {
    expect(readConnections({ items: [] })).toEqual([]);
  });

  it("形状不对当作读失败：整个列表为 null", () => {
    expect(readConnections(null)).toBeNull();
    expect(readConnections({})).toBeNull();
    expect(readConnections({ items: {} })).toBeNull();
    expect(readConnections({ items: [NOT_CONNECTED_RAW, { channel_id: "x" }] })).toBeNull();
    expect(readConnections({ items: [rawConnection({ mode_changed_at: null })] })).toBeNull();
    expect(readConnections({ items: [rawConnection({ inbox_backlog: "3" })] })).toBeNull();
    expect(readConnections({ items: [rawConnection({ inbox_backlog: -1 })] })).toBeNull();
    expect(readConnections({ items: [rawConnection({ capabilities: { read_models: "available" } })] })).toBeNull();
    expect(readConnections({ items: [rawConnection({ refresh_expires_at: 5 })] })).toBeNull();
  });

  it("fetchConnections：200 而形状不对给读失败，不给旧数据", async () => {
    const send = (): Promise<Response> =>
      Promise.resolve(new Response(JSON.stringify({ data: { items: [{ bad: true }] }, request_id: "req_x" }), { status: 200 }));
    const result = await fetchConnections({ fetch: send as unknown as typeof fetch });
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.requestId).toBe("req_x");
    expect(result.text.zh).toContain("没有读到连接");
    expect(result.text.en).toContain("Connections were not loaded.");
  });

  it("fetchConnections：读的是 GET connections", async () => {
    const urls: string[] = [];
    const send = (url: string): Promise<Response> => {
      urls.push(url);
      return Promise.resolve(new Response(JSON.stringify({ data: { items: [CONNECTED_RAW] }, request_id: "r" }), { status: 200 }));
    };
    const result = await fetchConnections({ fetch: send as unknown as typeof fetch });
    expect(urls).toEqual([CONNECTIONS_PATH]);
    expect(result.kind === "ok" ? result.connections.length : -1).toBe(1);
  });

  it("用断开回答里的连接只换掉同一入口的那一张", () => {
    const after = { ...CONNECTED, status: "not_connected" };
    const list = replaceConnection([NOT_CONNECTED, CONNECTED], after);
    expect(list[0]).toBe(NOT_CONNECTED);
    expect(list[1]).toBe(after);
  });
});

// --- 卡片显示 ---

describe("卡片显示什么", () => {
  it("四种连接状态各有标签，认不得的照原文", () => {
    expect(statusBadge("not_connected").text).toEqual({ zh: "没有连接", en: "Not connected" });
    expect(statusBadge("active")).toEqual({ tone: "success", text: { zh: "已连接", en: "Connected" } });
    expect(statusBadge("auth_failed").text).toEqual({ zh: "授权失效", en: "Authorization failed" });
    expect(statusBadge("revoked").text).toEqual({ zh: "授权被撤销", en: "Authorization revoked" });
    expect(statusBadge("weird")).toEqual({ tone: "neutral", text: { zh: "weird", en: "weird" } });
  });

  it("五项权限按顺序，可用、不可用、申请中，认不得的照原文", () => {
    const connection = parsed(
      rawConnection({
        capabilities: { read_models: "available", read_stock: "unavailable", write_stock: "pending", read_orders: "odd", webhook: "available" },
      }),
    );
    const rows = capabilityRows(connection);
    expect(rows.map((row) => row.key)).toEqual(["read_models", "read_stock", "write_stock", "read_orders", "webhook"]);
    expect(rows.map((row) => row.value.text.zh)).toEqual(["可用", "不可用", "申请中", "odd", "可用"]);
    expect(rows.map((row) => row.value.text.en)).toEqual(["Available", "Not available", "Pending", "odd", "Available"]);
    expect(rows.map((row) => row.value.tone)).toEqual(["success", null, "warning", null, "success"]);
  });

  it("自动模式写还没处理的平台通知，不为 0 时带最早一条；人工模式不写", () => {
    expect(cardDisplay(CONNECTED).inbox).toEqual({ count: 3, oldest: "2026-12-30T01:40:00.000000Z" });
    const zero = parsed(rawConnection({ mode: "auto", oldest_pending_received_at: "2026-12-30T01:40:00.000000Z" }));
    expect(cardDisplay(zero).inbox).toEqual({ count: 0, oldest: null });
    expect(cardDisplay(NOT_CONNECTED).inbox).toBeNull();
  });

  it("授权失效与被撤销写停在最近读到的时间；入口已停用另写一句", () => {
    expect(cardDisplay(AUTH_FAILED).authProblem).toBe(AUTH_FAILED_NOTICE);
    expect(cardDisplay(parsed(rawConnection({ status: "revoked" }))).authProblem).toBe(REVOKED_NOTICE);
    expect(AUTH_FAILED_NOTICE.detail.zh).toContain("重新授权后自动接着走");
    expect(cardDisplay(CONNECTED).authProblem).toBeNull();
    expect(cardDisplay(INACTIVE).inactive).toBe(true);
    expect(cardDisplay(CONNECTED).inactive).toBe(false);
  });
});

// --- 按钮 ---

describe("每种状态给哪几个按钮、哪个是主按钮", () => {
  it("没有连接：去授权是主按钮，没有断开", () => {
    expect(cardActions(NOT_CONNECTED)).toEqual({
      authorize: "authorize",
      authorizeEnabled: true,
      authorizePrimary: true,
      disconnect: false,
    });
  });

  it("已连接：重新授权不是主按钮，有断开", () => {
    expect(cardActions(CONNECTED)).toEqual({
      authorize: "reauthorize",
      authorizeEnabled: true,
      authorizePrimary: false,
      disconnect: true,
    });
  });

  it("授权失效与被撤销：重新授权是主按钮，有断开", () => {
    const revoked = parsed(rawConnection({ status: "revoked" }));
    for (const connection of [AUTH_FAILED, revoked]) {
      expect(cardActions(connection)).toEqual({
        authorize: "reauthorize",
        authorizeEnabled: true,
        authorizePrimary: true,
        disconnect: true,
      });
    }
  });

  it("入口已停用：不能授权、没有主按钮；还连着的可以断开，没有连接的没有断开", () => {
    expect(cardActions(INACTIVE)).toEqual({
      authorize: "reauthorize",
      authorizeEnabled: false,
      authorizePrimary: false,
      disconnect: true,
    });
    const inactiveNotConnected = parsed(rawConnection({ channel_status: "inactive" }));
    expect(cardActions(inactiveNotConnected)).toEqual({
      authorize: "authorize",
      authorizeEnabled: false,
      authorizePrimary: false,
      disconnect: false,
    });
  });

  it("认不得的状态：重新授权、不是主按钮，可以断开", () => {
    expect(cardActions(parsed(rawConnection({ status: "weird" })))).toMatchObject({
      authorize: "reauthorize",
      authorizePrimary: false,
      disconnect: true,
    });
  });
});

// --- 授权跳转 ---

describe("授权跳转只接受规定开头的同源路径", () => {
  it("规定的路径照原样跳", () => {
    expect(authorizeTarget(REDIRECT, ORIGIN)).toBe(REDIRECT);
    expect(redirectFrom({ oauth_state_id: "ost_1", expires_at: "x", redirect_path: REDIRECT }, ORIGIN)).toBe(REDIRECT);
  });

  it("别的一律不跳", () => {
    const bad: unknown[] = [
      undefined,
      null,
      42,
      "",
      "https://evil.example.com/api/v1/admin/connections/authorize-redirect?oauth_state_id=x",
      `${ORIGIN}${REDIRECT}`,
      "//evil.example.com/api/v1/admin/connections/authorize-redirect",
      "/api/v1/admin/connections/authorize-redirectX?oauth_state_id=x",
      "/api/v1/admin/connections/authorize-redirect/../../session",
      "/api/v1/admin/connections/authorize-redirect#frag",
      "/api/v1/admin/connections/authorize-redirect?x=1\\evil",
      "/api/v1/admin/connections/authorize-redirect?x=\n1",
      "/api/v1/admin/connections",
      "/admin/connections?oauth=authorized",
      "javascript:alert(1)",
    ];
    for (const value of bad) expect(authorizeTarget(value, ORIGIN)).toBeNull();
    expect(redirectFrom(null, ORIGIN)).toBeNull();
    expect(redirectFrom({ redirect_path: "https://evil.example.com/" }, ORIGIN)).toBeNull();
  });

  it("成功而路径合规定：给出跳转地址，换新提交键", () => {
    const state = authorizing(openCard(counterIds()));
    const result = authorizeAnswered(state, success({ redirect_path: REDIRECT }), ORIGIN, counterIds());
    expect(result.redirect).toBe(REDIRECT);
    expect(result.state.outcome.kind).toBe("none");
    expect(result.state.authorize.phase).toBe("editing");
    expect(result.state.authorize.keySent).toBe(false);
  });

  it("成功而路径不合规定：不跳，当作页面缺陷写出来并带请求编号", () => {
    const state = authorizing(openCard(counterIds()));
    const result = authorizeAnswered(state, success({ redirect_path: "https://evil.example.com/" }), ORIGIN);
    expect(result.redirect).toBeNull();
    expect(result.state.outcome).toEqual({
      kind: "rejected",
      title: BAD_REDIRECT.title,
      detail: BAD_REDIRECT.detail,
      requestId: "req_ok",
    });
  });

  it("发起授权的正文是空对象，发到这个入口的 authorize", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: { redirect_path: REDIRECT }, request_id: "r" }), { status: 201 }));
    };
    await postAuthorize("ch_01SHOPEE", "key-9", { fetch: send as unknown as typeof fetch });
    expect(calls[0]?.url).toBe(authorizePath("ch_01SHOPEE"));
    expect(calls[0]?.url).toBe("/api/v1/admin/connections/ch_01SHOPEE/authorize");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe("{}");
    expect((calls[0]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("key-9");
  });
});

// --- 授权回来 ---

describe("从平台授权回来的 oauth 参数", () => {
  it("三种值各有提示，去掉参数后的地址不带 oauth", () => {
    expect(readOauthReturn("/admin/connections", "?oauth=authorized")).toEqual({
      result: "authorized",
      cleanHref: "/admin/connections",
    });
    expect(readOauthReturn("/admin/connections", "?oauth=failed")).toEqual({ result: "failed", cleanHref: "/admin/connections" });
    expect(readOauthReturn("/admin/connections", "?oauth=expired")).toEqual({ result: "expired", cleanHref: "/admin/connections" });
    expect(OAUTH_NOTICES.authorized).toMatchObject({ kind: "success", title: { zh: "授权好了", en: "Authorized" } });
    expect(OAUTH_NOTICES.failed).toMatchObject({ kind: "error", title: { zh: "授权没有成功", en: "Authorization failed" } });
    expect(OAUTH_NOTICES.expired.kind).toBe("warning");
    expect(OAUTH_NOTICES.expired.title.en).toBe("This authorization took too long and has expired");
  });

  it("未知值不显示提示，但参数照样去掉；别的参数与 # 留着", () => {
    expect(readOauthReturn("/admin/connections", "?oauth=hacked&x=1", "#top")).toEqual({
      result: null,
      cleanHref: "/admin/connections?x=1#top",
    });
    expect(readOauthReturn("/admin/connections", "?oauth=authorized&oauth=failed")).toEqual({
      result: null,
      cleanHref: "/admin/connections",
    });
    expect(readOauthReturn("/admin/connections", "?a=b&oauth=expired").cleanHref).toBe("/admin/connections?a=b");
  });

  it("没有 oauth 参数：不显示，不改地址", () => {
    expect(readOauthReturn("/admin/connections", "")).toEqual({ result: null, cleanHref: null });
    expect(readOauthReturn("/admin/connections", "?x=1")).toEqual({ result: null, cleanHref: null });
  });
});

// --- 被拒的文字 ---

describe("发起授权被拒", () => {
  it("503 adapter_missing：对接的程序还没上线，继续用人工登记，带请求编号", () => {
    expect(authorizeOutcome(unavailable("adapter_missing"))).toEqual({
      kind: "rejected",
      title: ADAPTER_MISSING.title,
      detail: ADAPTER_MISSING.detail,
      requestId: "req_503",
    });
    expect(ADAPTER_MISSING.title.zh).toBe("还不能授权：和平台对接的程序还没上线");
    expect(ADAPTER_MISSING.detail.zh).toBe("上线之前继续用人工登记。");
    expect(ADAPTER_MISSING.title.en).toBe("Cannot authorize yet: the platform integration is not live");
    expect(ADAPTER_MISSING.detail.en).toBe("Keep using manual entry until then.");
  });

  it("503 token_key_missing：服务器缺少保存授权用的密钥，带请求编号", () => {
    expect(authorizeOutcome(unavailable("token_key_missing"))).toEqual({
      kind: "rejected",
      title: KEY_MISSING.title,
      detail: KEY_MISSING.detail,
      requestId: "req_503",
    });
    expect(KEY_MISSING.title.zh).toBe("还不能授权：服务器缺少保存授权用的密钥");
    expect(KEY_MISSING.title.en).toBe("Cannot authorize yet: the server has no key for storing authorizations");
  });

  it("503 别的原因照通用的写；结果确定未生效，键不变", () => {
    const outcome = authorizeOutcome(unavailable(null));
    expect(outcome.kind === "rejected" ? outcome.title.zh : "").toContain("服务暂时不可用");
    const state = authorizing(openCard(counterIds()));
    const result = authorizeAnswered(state, unavailable("adapter_missing"), ORIGIN);
    expect(result.state.authorize.key).toBe(state.authorize.key);
    expect(result.state.authorize.phase).toBe("notApplied");
  });

  it("422 入口已停用：写不能授权并重新读取", () => {
    const state = authorizing(openCard(counterIds()));
    const answer = business(422, "INVALID_REQUEST", { channel_id: "ch_01SHOPEE" });
    const result = authorizeAnswered(state, answer, ORIGIN);
    expect(result.refresh).toBe(true);
    expect(result.state.outcome).toMatchObject({ kind: "rejected", title: CHANNEL_INACTIVE });
  });
});

// --- 断开 ---

describe("断开", () => {
  it("原因规则同 reasonProblem：不合格标出、不发请求；合格去首尾空白", () => {
    expect(buildDisconnectBody("   ")).toEqual({ kind: "invalid", problem: "required" });
    expect(buildDisconnectBody("a\tb")).toEqual({ kind: "invalid", problem: "control" });
    expect(buildDisconnectBody("x".repeat(501))).toEqual({ kind: "invalid", problem: "tooLong" });
    expect(buildDisconnectBody(" 换店 ")).toEqual({ kind: "ready", body: { reason: "换店" } });

    const state = openDisconnect(openCard(counterIds()));
    const start = startDisconnect(state);
    expect(start.kind).toBe("invalid");
    if (start.kind !== "invalid") return;
    expect(start.state.disconnect.keySent).toBe(false);
    expect(reasonError(start.state)?.zh).toBe("请填原因");
    expect(reasonError(editReason(start.state, "换店"))).toBeNull();
  });

  it("对话框写后果：模式不变、没做完的授权作废、自己去卖家后台撤掉", () => {
    const text = disconnectDialogText(CONNECTED);
    expect(text.title).toEqual({ zh: "断开 TikTok Shop？", en: "Disconnect TikTok Shop?" });
    expect(text.body.zh).toContain("不再收订单");
    expect(text.points.map((point) => point.zh)).toEqual([
      "模式不变，还是自动模式",
      "没做完的授权一起作废",
      "还要自己去卖家后台撤掉授权",
    ]);
    expect(text.points[0]?.en).toBe("The mode stays automatic");
  });

  it("成功：用回答里的连接换掉这一张，写已断开、还是原来的模式；换新键、清空原因", () => {
    const after = { ...CONNECTED_RAW, status: "not_connected", refresh_expires_at: null, capabilities: ALL_UNAVAILABLE };
    let state = editReason(openDisconnect(openCard(counterIds())), "换店");
    state = sending(state);
    const result = disconnectAnswered(state, success(after), "auto", counterIds());
    expect(result.connection?.status).toBe("not_connected");
    expect(result.refresh).toBe(false);
    expect(result.state.dialogOpen).toBe(false);
    expect(result.state.reason).toBe("");
    expect(result.state.disconnect.keySent).toBe(false);
    expect(result.state.outcome).toEqual({ kind: "disconnected", notice: disconnectedNotice("auto"), replayed: false });
    expect(disconnectedNotice("auto").title).toEqual({ zh: "已断开，还是自动模式", en: "Disconnected, still in automatic mode" });
    expect(disconnectedNotice("manual").title.zh).toBe("已断开，还是人工模式");
  });

  it("带重放标记的另写这次提交之前已成功", () => {
    const state = sending(editReason(openDisconnect(openCard(counterIds())), "换店"));
    const result = disconnectAnswered(state, success(CONNECTED_RAW, true), "auto");
    expect(result.state.outcome).toMatchObject({ kind: "disconnected", replayed: true });
  });

  it("成功而回答形状不对：重新读取", () => {
    const state = sending(editReason(openDisconnect(openCard(counterIds())), "换店"));
    const result = disconnectAnswered(state, success({ nope: true }), "manual");
    expect(result.connection).toBeNull();
    expect(result.refresh).toBe(true);
  });

  it("STATE_CONFLICT 的 not_connected 当作已经断开，重新读取；中英文字都有", () => {
    const state = sending(editReason(openDisconnect(openCard(counterIds())), "换店"));
    const answer = business(409, "STATE_CONFLICT", { reason: "not_connected" });
    const result = disconnectAnswered(state, answer, "auto");
    expect(result.refresh).toBe(true);
    expect(result.state.outcome).toEqual({ kind: "alreadyDisconnected" });
    expect(result.state.dialogOpen).toBe(false);
    expect(ALREADY_DISCONNECTED.title).toEqual({ zh: "已经断开了", en: "Already disconnected" });
    expect(ALREADY_DISCONNECTED.detail.zh).toContain("页面已重新读取");
    expect(ALREADY_DISCONNECTED.detail.en).toContain("The page has been reloaded.");
  });

  it("别的 STATE_CONFLICT 不当作已经断开", () => {
    const state = sending(editReason(openDisconnect(openCard(counterIds())), "换店"));
    const result = disconnectAnswered(state, business(409, "STATE_CONFLICT", { reason: "other" }), "auto");
    expect(result.refresh).toBe(false);
    expect(result.state.outcome.kind).toBe("rejected");
    expect(result.state.reason).toBe("换店");
  });

  it("确定未生效：原因留着，再点用同一键、同一份正文", () => {
    const ids = counterIds();
    const state = sending(editReason(openDisconnect(openCard(ids)), "换店"));
    const key = state.disconnect.key;
    const after = disconnectAnswered(state, unavailable(null), "auto", ids).state;
    expect(after.reason).toBe("换店");
    const again = startDisconnect(openDisconnect(after));
    expect(again.kind).toBe("send");
    if (again.kind !== "send") return;
    expect(again.state.disconnect.key).toBe(key);
    expect(again.body).toEqual({ reason: "换店" });
  });

  it("断开发到这个入口的 disconnect，正文只有原因", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: CONNECTED_RAW, request_id: "r" }), { status: 200 }));
    };
    await postDisconnect("ch_02TIKTOK", { reason: "换店" }, "key-3", { fetch: send as unknown as typeof fetch });
    expect(calls[0]?.url).toBe(disconnectPath("ch_02TIKTOK"));
    expect(calls[0]?.init.body).toBe(JSON.stringify({ reason: "换店" }));
  });

  it("提交中不能关对话框", () => {
    const state = sending(editReason(openDisconnect(openCard(counterIds())), "换店"));
    expect(closeDisconnect(state).dialogOpen).toBe(true);
  });
});

// --- 结果未知 ---

describe("结果未知", () => {
  it("断开结果未知：锁定，可用同一提交重试；放弃后换新提交键、原因保留", () => {
    const ids = counterIds();
    const state = sending(editReason(openDisconnect(openCard(ids)), "换店"));
    const key = state.disconnect.key;
    const unknown = disconnectAnswered(state, UNKNOWN, "auto", ids).state;
    expect(unknownAction(unknown)).toBe("disconnect");
    expect(unknown.dialogOpen).toBe(false);
    // 锁着：改不了原因。
    expect(editReason(unknown, "别的").reason).toBe("换店");
    // 同一提交重试：同键、同正文。
    const retry = startDisconnect(unknown);
    expect(retry.kind === "send" ? [retry.state.disconnect.key, retry.body] : null).toEqual([key, { reason: "换店" }]);

    const abandoned = abandonUnknown(unknown, ids);
    expect(abandoned.disconnect.key).not.toBe(key);
    expect(abandoned.disconnect.phase).toBe("editing");
    expect(abandoned.disconnect.keySent).toBe(false);
    expect(abandoned.reason).toBe("换店");
    expect(abandoned.sentBody).toBeNull();
    expect(unknownAction(abandoned)).toBeNull();
  });

  it("授权结果未知：同一提交重试用同键；放弃后换新键", () => {
    const ids = counterIds();
    const state = authorizing(openCard(ids));
    const key = state.authorize.key;
    const unknown = authorizeAnswered(state, UNKNOWN, ORIGIN, ids).state;
    expect(unknownAction(unknown)).toBe("authorize");
    const retry = startAuthorize(unknown);
    expect(retry.kind === "send" ? retry.state.authorize.key : null).toBe(key);
    const abandoned = abandonUnknown(unknown, ids);
    expect(abandoned.authorize.key).not.toBe(key);
    expect(abandoned.authorize.phase).toBe("editing");
  });

  it("两样提交互不混用：授权结果未知时不能断开", () => {
    const unknown = authorizeAnswered(authorizing(openCard(counterIds())), UNKNOWN, ORIGIN).state;
    expect(openDisconnect(unknown).dialogOpen).toBe(false);
    expect(startDisconnect(editReason(unknown, "换店")).kind).toBe("blocked");
  });
});

// --- 切换模式 ---

const MANUAL_CONNECTED = parsed(rawConnection({ channel_id: "ch_05", status: "active", capabilities: ALL_AVAILABLE }));
const MANUAL_AUTH_FAILED = parsed(rawConnection({ channel_id: "ch_06", status: "auth_failed", capabilities: ALL_AVAILABLE }));
const AUTO_NOT_CONNECTED = parsed(rawConnection({ channel_id: "ch_07", mode: "auto" }));
const AUTO_INACTIVE = parsed(rawConnection({ channel_id: "ch_08", mode: "auto", channel_status: "inactive", status: "active" }));

const TAKEOVER = "2026-12-30T02:02:11.000000Z";

function readyAuto(ids: IdSource = counterIds()): CardState {
  let state = openModeDialog(openCard(ids), "auto", ids);
  state = toggleCheck(state, "entryStopped", true);
  state = toggleCheck(state, "checkedAfterStop", true);
  return editModeReason(state, "交接", ids);
}

function readyManual(ids: IdSource = counterIds()): CardState {
  return editModeReason(openModeDialog(openCard(ids), "manual", ids), "平台出问题", ids);
}

function switching(state: CardState): CardState {
  const start = startMode(state);
  if (start.kind !== "send") throw new Error(`没发出：${start.kind}`);
  return start.state;
}

describe("切换模式：哪种状态能不能切换", () => {
  it("按现在的模式二选一，按钮文字中英都有", () => {
    expect(modeAction(MANUAL_CONNECTED).target).toBe("auto");
    expect(modeAction(CONNECTED).target).toBe("manual");
    expect(modeAction(parsed(rawConnection({ mode: "weird" }))).target).toBe("manual");
    expect(MODE_LABELS.auto).toEqual({ zh: "切到自动模式", en: "Switch to automatic" });
    expect(MODE_LABELS.manual).toEqual({ zh: "切到人工模式", en: "Switch to manual" });
  });

  it("切到自动：没有连接、授权失效、入口已停用不能点，已连接能点", () => {
    expect(modeAction(NOT_CONNECTED)).toEqual({ target: "auto", enabled: false });
    expect(modeAction(MANUAL_AUTH_FAILED)).toEqual({ target: "auto", enabled: false });
    expect(modeAction(INACTIVE)).toEqual({ target: "auto", enabled: false });
    expect(modeAction(MANUAL_CONNECTED)).toEqual({ target: "auto", enabled: true });
    expect(modeAction(parsed(rawConnection({ status: "revoked" }))).enabled).toBe(false);
  });

  it("切到人工：没有连接、授权失效、入口已停用、已连接都能点", () => {
    expect(modeAction(AUTO_NOT_CONNECTED)).toEqual({ target: "manual", enabled: true });
    expect(modeAction(AUTH_FAILED)).toEqual({ target: "manual", enabled: true });
    expect(modeAction(AUTO_INACTIVE)).toEqual({ target: "manual", enabled: true });
    expect(modeAction(CONNECTED)).toEqual({ target: "manual", enabled: true });
  });

  it("入口已停用的说明写不能切到自动", () => {
    expect(INACTIVE_NOTICE.detail.zh).toBe("不能授权，也不能切到自动模式。还连着的可以断开。");
    expect(INACTIVE_NOTICE.detail.en).toBe(
      "It cannot be authorized or switched to automatic. If still connected, you can disconnect it.",
    );
  });

  it("读到接管点；不是字符串或 null 当作形状不对", () => {
    expect(parsed(rawConnection({ takeover_at: TAKEOVER })).takeoverAt).toBe(TAKEOVER);
    expect(NOT_CONNECTED.takeoverAt).toBeNull();
    expect(readConnection(rawConnection({ takeover_at: 5 }))).toBeNull();
  });
});

describe("切换模式：勾选与原因", () => {
  it("切到自动：两项都勾上才能点确认；切到人工不看勾选", () => {
    expect(modeConfirmEnabled("auto", NO_CHECKS)).toBe(false);
    expect(modeConfirmEnabled("auto", { entryStopped: true, checkedAfterStop: false })).toBe(false);
    expect(modeConfirmEnabled("auto", { entryStopped: false, checkedAfterStop: true })).toBe(false);
    expect(modeConfirmEnabled("auto", { entryStopped: true, checkedAfterStop: true })).toBe(true);
    expect(modeConfirmEnabled("manual", NO_CHECKS)).toBe(true);
  });

  it("勾选没全或原因没填好时不能提交", () => {
    const both = { entryStopped: true, checkedAfterStop: true };
    expect(buildModeBody("auto", { entryStopped: true, checkedAfterStop: false }, "交接")).toEqual({
      kind: "invalid",
      problems: { checks: true, reason: null },
    });
    expect(buildModeBody("auto", NO_CHECKS, "  ")).toEqual({ kind: "invalid", problems: { checks: true, reason: "required" } });
    expect(buildModeBody("auto", both, "  ")).toEqual({ kind: "invalid", problems: { checks: false, reason: "required" } });
    expect(buildModeBody("auto", both, "a\u0007b")).toEqual({ kind: "invalid", problems: { checks: false, reason: "control" } });
    expect(buildModeBody("auto", both, "x".repeat(501))).toEqual({
      kind: "invalid",
      problems: { checks: false, reason: "tooLong" },
    });
    expect(buildModeBody("auto", both, "x".repeat(500)).kind).toBe("ready");
    expect(buildModeBody("manual", NO_CHECKS, "")).toEqual({ kind: "invalid", problems: { checks: false, reason: "required" } });
  });

  it("正文只有 mode 与 reason 两个键，原因去首尾空白", () => {
    const auto = buildModeBody("auto", { entryStopped: true, checkedAfterStop: true }, " 交接 ");
    expect(auto).toEqual({ kind: "ready", body: { mode: "auto", reason: "交接" } });
    if (auto.kind === "ready") expect(Object.keys(auto.body).sort()).toEqual(["mode", "reason"]);
    const manual = buildModeBody("manual", NO_CHECKS, "平台出问题");
    expect(manual).toEqual({ kind: "ready", body: { mode: "manual", reason: "平台出问题" } });
    if (manual.kind === "ready") expect(Object.keys(manual.body).sort()).toEqual(["mode", "reason"]);
  });

  it("不合格时标出、不发请求；改对就消失", () => {
    const ids = counterIds();
    const opened = editModeReason(openModeDialog(openCard(ids), "auto", ids), "交接", ids);
    const start = startMode(opened);
    expect(start.kind).toBe("invalid");
    if (start.kind !== "invalid") return;
    expect(start.state.mode.keySent).toBe(false);
    expect(modeErrors(start.state)).toEqual({ checks: CHECKS_INCOMPLETE, reason: null });
    let fixed = toggleCheck(start.state, "entryStopped", true);
    fixed = toggleCheck(fixed, "checkedAfterStop", true);
    expect(modeErrors(fixed)).toEqual({ checks: null, reason: null });

    const blank = startMode(openModeDialog(openCard(ids), "manual", ids));
    expect(blank.kind).toBe("invalid");
    if (blank.kind !== "invalid") return;
    expect(modeErrors(blank.state).checks).toBeNull();
    expect(modeErrors(blank.state).reason?.zh).toBe("请填原因");
    expect(modeErrors(editModeReason(blank.state, "平台出问题")).reason).toBeNull();
  });

  it("切到人工不看勾选：不勾也发得出去", () => {
    const start = startMode(readyManual());
    expect(start.kind === "send" ? start.body : null).toEqual({ mode: "manual", reason: "平台出问题" });
  });

  it("切换发到这个入口的 mode，正文只有 mode 与 reason", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: CONNECTED_RAW, request_id: "r" }), { status: 200 }));
    };
    await postMode("ch_05", { mode: "auto", reason: "交接" }, "key-7", { fetch: send as unknown as typeof fetch });
    expect(calls[0]?.url).toBe(modePath("ch_05"));
    expect(calls[0]?.url).toBe("/api/v1/admin/connections/ch_05/mode");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe(JSON.stringify({ mode: "auto", reason: "交接" }));
    expect((calls[0]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("key-7");
  });
});

describe("切换模式：对话框", () => {
  it("去人工登记、去人工核对的地址", () => {
    expect(manualEntryHref()).toBe("/admin/platform-orders/register");
    expect(manualCheckHref()).toBe("/admin/manual-checks");
    expect(autoCheckLinks()).toEqual([
      { label: { zh: "去人工登记", en: "Go to manual entry" }, href: "/admin/platform-orders/register" },
      { label: { zh: "去人工核对", en: "Go to manual check" }, href: "/admin/manual-checks" },
    ]);
  });

  it("切到自动：两件事逐项勾选，写明切换后马上对账、跑完之前不写库存", () => {
    const text = modeDialogText(MANUAL_CONNECTED, "auto");
    expect(text.title).toEqual({ zh: "把 Shopee 切到自动模式？", en: "Switch Shopee to automatic mode?" });
    expect(text.checksTitle).toEqual({ zh: "切换之前先做完这两件事", en: "Do these two things first" });
    expect(AUTO_CHECK_LABELS.entryStopped.zh).toBe("已经停止人工登记；录到一半的，都提交了或放弃了");
    expect(AUTO_CHECK_LABELS.checkedAfterStop.en).toBe("A manual check was done after manual entry stopped");
    expect(text.after).toEqual({
      zh: "切换后要马上发起一次对账。对账跑完之前，不会往 Shopee 写库存。",
      en: "Run a reconciliation right after switching. Stock is not sent to Shopee until it finishes.",
    });
    expect(text.points).toEqual([]);
  });

  it("切到人工：不用勾选，写后果", () => {
    const text = modeDialogText(CONNECTED, "manual");
    expect(text.title).toEqual({ zh: "把 TikTok Shop 切到人工模式？", en: "Switch TikTok Shop to manual mode?" });
    expect(text.checksTitle).toBeNull();
    expect(text.after).toBeNull();
    expect(text.body.zh).toContain("订单不再自动进来");
    expect(text.points.map((point) => point.zh)).toEqual([
      "库存不再自动写过去，要自己去卖家后台改",
      "各 SKU 以前确认过的配额都清掉，要逐个重新确认",
    ]);
    expect(text.points[1]?.en).toBe("Earlier quota confirmations are cleared. Confirm each SKU again");
  });

  it("先不切换：关掉对话框，勾选与原因留着；方向变了重新勾选", () => {
    const ids = counterIds();
    const closed = closeModeDialog(readyAuto(ids));
    expect(closed.modeDialogOpen).toBe(false);
    expect(closed.modeReason).toBe("交接");
    expect(closed.modeChecks).toEqual({ entryStopped: true, checkedAfterStop: true });
    const reopened = openModeDialog(closed, "auto", ids);
    expect(reopened.modeChecks).toEqual({ entryStopped: true, checkedAfterStop: true });
    const other = openModeDialog(closed, "manual", ids);
    expect(other.modeTarget).toBe("manual");
    expect(other.modeChecks).toEqual(NO_CHECKS);
  });

  it("提交中不能关对话框，勾选与原因也改不了", () => {
    const state = switching(readyAuto());
    expect(closeModeDialog(state).modeDialogOpen).toBe(true);
    expect(toggleCheck(state, "entryStopped", false).modeChecks.entryStopped).toBe(true);
    expect(editModeReason(state, "别的").modeReason).toBe("交接");
  });
});

describe("切换模式：成功", () => {
  it("切到自动：用回答里的连接换掉这一张，提示写平台、接管点（马来西亚时间）与去发起对账；清空填的内容", () => {
    const ids = counterIds();
    const state = switching(readyAuto(ids));
    const after = rawConnection({
      channel_id: "ch_05",
      status: "active",
      mode: "auto",
      capabilities: ALL_AVAILABLE,
      takeover_at: TAKEOVER,
    });
    const result = modeAnswered(state, success(after), MANUAL_CONNECTED, ids);
    expect(result.connection?.mode).toBe("auto");
    expect(result.refresh).toBe(false);
    expect(result.switched).toEqual({
      channelId: "ch_05",
      replayed: false,
      notice: {
        title: { zh: "Shopee 已切到自动模式", en: "Shopee is now in automatic mode" },
        detail: {
          zh: "从 2026-12-30 10:02:11（UTC+8）起，订单自动进来。现在去发起一次对账，跑完之前不会往 Shopee 写库存。",
          en: "Orders come in automatically from 2026-12-30 10:02:11 (UTC+8). Run a reconciliation now. Stock is not sent to Shopee until it finishes.",
        },
      },
    });
    expect(result.state.modeDialogOpen).toBe(false);
    expect(result.state.modeReason).toBe("");
    expect(result.state.modeChecks).toEqual(NO_CHECKS);
    expect(result.state.mode.keySent).toBe(false);
    expect(result.state.outcome.kind).toBe("none");
  });

  it("切到人工：写已切到人工模式、从现在起照卖家后台登记", () => {
    const after = { ...CONNECTED_RAW, mode: "manual" };
    const result = modeAnswered(switching(readyManual()), success(after), CONNECTED);
    expect(result.switched?.notice).toEqual({
      title: { zh: "TikTok Shop 已切到人工模式", en: "TikTok Shop is now in manual mode" },
      detail: { zh: "从现在起照卖家后台登记。", en: "From now on, enter orders by hand from Seller Centre." },
    });
  });

  it("带重放标记的另写这次提交之前已成功", () => {
    const after = { ...CONNECTED_RAW, mode: "manual" };
    const result = modeAnswered(switching(readyManual()), success(after, true), CONNECTED);
    expect(result.switched?.replayed).toBe(true);
  });

  it("成功而回答形状不对：照这次的方向写提示，重新读取", () => {
    const result = modeAnswered(switching(readyAuto()), success({ nope: true }), MANUAL_CONNECTED);
    expect(result.connection).toBeNull();
    expect(result.refresh).toBe(true);
    expect(result.switched?.notice.title.zh).toBe("Shopee 已切到自动模式");
    expect(result.switched?.notice.detail.zh).toContain("订单从现在起自动进来");
  });

  it("接管点不合格式照原文写", () => {
    const notice = modeSwitchedNotice({ ...MANUAL_CONNECTED, mode: "auto", takeoverAt: "yesterday" });
    expect(notice.detail.zh).toContain("从 yesterday（UTC+8）起");
  });

  it("页面上的提示同一入口只留最近一条", () => {
    const a = { channelId: "a", notice: modeSwitchedNotice(MANUAL_CONNECTED), replayed: false };
    const b = { channelId: "b", notice: modeSwitchedNotice(CONNECTED), replayed: false };
    const a2 = { ...a, replayed: true };
    expect(putSwitched(putSwitched(putSwitched([], a), b), a2)).toEqual([b, a2]);
  });
});

describe("切换模式：被拒", () => {
  function rejectedWith(answer: Answer, state: CardState = switching(readyAuto()), connection = MANUAL_CONNECTED) {
    return modeAnswered(state, answer, connection);
  }

  it("MANUAL_CHECK_OVERDUE：人工核对已逾期，先做一次核对再回来，给去人工核对；填的内容留着", () => {
    const result = rejectedWith(business(409, "MANUAL_CHECK_OVERDUE", { channel_id: "ch_05" }));
    expect(result.state.outcome).toEqual({
      kind: "modeRejected",
      tone: "error",
      title: { zh: "人工核对已逾期，还不能切换", en: "Cannot switch yet: the manual check is overdue" },
      detail: { zh: "先做一次人工核对，再回来切换。", en: "Do a manual check, then come back and switch." },
      link: { label: { zh: "去人工核对", en: "Go to manual check" }, href: "/admin/manual-checks" },
      requestId: "req_biz",
    });
    expect(result.refresh).toBe(false);
    expect(result.state.modeDialogOpen).toBe(false);
    expect(result.state.modeReason).toBe("交接");
    expect(result.state.modeChecks).toEqual({ entryStopped: true, checkedAfterStop: true });
    expect(modeRejection(business(409, "MANUAL_CHECK_OVERDUE", { channel_id: "ch_05" }), "auto")).toBe(
      MANUAL_CHECK_OVERDUE_REJECTION,
    );
  });

  it("manual_events_after_check：上次核对之后又登记过订单，先停止登记再核对，给去人工核对", () => {
    const answer = business(409, "STATE_CONFLICT", { reason: "manual_events_after_check" });
    expect(modeRejection(answer, "auto")).toBe(EVENTS_AFTER_CHECK_REJECTION);
    expect(EVENTS_AFTER_CHECK_REJECTION.title).toEqual({
      zh: "上次核对之后又登记过订单，还不能切换",
      en: "Cannot switch yet: orders were entered after the last check",
    });
    expect(EVENTS_AFTER_CHECK_REJECTION.detail).toEqual({
      zh: "先停止登记，再做一次人工核对。",
      en: "Stop manual entry, then do another manual check.",
    });
    expect(EVENTS_AFTER_CHECK_REJECTION.link?.href).toBe("/admin/manual-checks");
    expect(rejectedWith(answer).refresh).toBe(false);
  });

  it("not_connected：还没有连接，先授权；重新读取", () => {
    const answer = business(409, "STATE_CONFLICT", { reason: "not_connected" });
    const rejection = modeRejection(answer, "auto");
    expect(rejection?.title).toEqual({ zh: "还没有连接，不能切到自动模式", en: "Cannot switch to automatic: not connected" });
    expect(rejection?.detail).toEqual({ zh: "先授权。", en: "Authorize first." });
    expect(rejection?.link).toBeNull();
    expect(rejectedWith(answer).refresh).toBe(true);
    expect(modeRejection(answer, "manual")?.title.en).toBe("Cannot switch: not connected");
  });

  it("capability_missing：平台还没给读平台订单的权限；重新读取", () => {
    const answer = business(409, "STATE_CONFLICT", { reason: "capability_missing" });
    expect(modeRejection(answer, "auto")).toBe(CAPABILITY_MISSING_REJECTION);
    expect(CAPABILITY_MISSING_REJECTION.title).toEqual({
      zh: "平台还没给“读平台订单”的权限，不能切到自动模式",
      en: "Cannot switch to automatic: the platform has not granted “Read orders”",
    });
    expect(rejectedWith(answer).refresh).toBe(true);
  });

  it("mode_unchanged：已经是这个模式了；重新读取", () => {
    const answer = business(409, "STATE_CONFLICT", { reason: "mode_unchanged" });
    expect(modeRejection(answer, "manual")).toBe(MODE_UNCHANGED_REJECTION);
    expect(MODE_UNCHANGED_REJECTION.tone).toBe("info");
    expect(MODE_UNCHANGED_REJECTION.title).toEqual({ zh: "已经是这个模式了", en: "Already in this mode" });
    expect(MODE_UNCHANGED_REJECTION.detail?.en).toBe("Someone else may have just switched it. The page has been reloaded.");
    const result = rejectedWith(answer, switching(readyManual()), CONNECTED);
    expect(result.refresh).toBe(true);
    expect(result.state.outcome).toMatchObject({ kind: "modeRejected", tone: "info" });
  });

  it("422 带 channel_id：这个平台入口已停用；重新读取", () => {
    const answer = business(422, "INVALID_REQUEST", { channel_id: "ch_05" });
    expect(modeRejection(answer, "auto")).toBe(MODE_CHANNEL_INACTIVE_REJECTION);
    expect(MODE_CHANNEL_INACTIVE_REJECTION.title).toEqual({
      zh: "这个平台入口已停用，不能切到自动模式",
      en: "This platform channel is inactive and cannot be switched to automatic",
    });
    expect(rejectedWith(answer).refresh).toBe(true);
    // 字段不对的 422 不是入口停用：照通用的写，附原文。
    const field = business(422, "INVALID_REQUEST", { field: "reason" });
    expect(modeRejection(field, "auto")).toBeNull();
    expect(modeOutcome(field, "auto").kind).toBe("rejected");
  });

  it("其余的码照 errorText 写，填的内容保留，再交换了新键", () => {
    const state = switching(readyAuto());
    const result = rejectedWith(business(403, "FORBIDDEN"), state);
    expect(result.state.outcome.kind).toBe("rejected");
    expect(result.refresh).toBe(false);
    expect(result.state.modeReason).toBe("交接");
    expect(result.state.mode.key).not.toBe(state.mode.key);
    expect(modeRejection(business(409, "STATE_CONFLICT", { reason: "other" }), "auto")).toBeNull();
  });

  it("确定未生效：填的内容留着，再点用同一键、同一份正文；去掉勾选就不发", () => {
    const ids = counterIds();
    const state = switching(readyAuto(ids));
    const key = state.mode.key;
    const after = modeAnswered(state, unavailable(null), MANUAL_CONNECTED, ids).state;
    expect(after.modeReason).toBe("交接");
    const again = startMode(openModeDialog(after, "auto", ids));
    expect(again.kind === "send" ? [again.state.mode.key, again.body] : null).toEqual([key, { mode: "auto", reason: "交接" }]);
    expect(startMode(toggleCheck(after, "entryStopped", false)).kind).toBe("invalid");
  });
});

describe("切换模式：结果未知", () => {
  it("锁定，可用同一提交重试；放弃后换新键，填的内容还在", () => {
    const ids = counterIds();
    const state = switching(readyAuto(ids));
    const key = state.mode.key;
    const unknown = modeAnswered(state, UNKNOWN, MANUAL_CONNECTED, ids).state;
    expect(unknownAction(unknown)).toBe("mode");
    expect(unknown.modeDialogOpen).toBe(false);
    expect(editModeReason(unknown, "别的").modeReason).toBe("交接");
    expect(toggleCheck(unknown, "entryStopped", false).modeChecks.entryStopped).toBe(true);

    const retry = startMode(unknown);
    expect(retry.kind === "send" ? [retry.state.mode.key, retry.body] : null).toEqual([key, { mode: "auto", reason: "交接" }]);

    const abandoned = abandonUnknown(unknown, ids);
    expect(abandoned.mode.key).not.toBe(key);
    expect(abandoned.mode.phase).toBe("editing");
    expect(abandoned.modeSentBody).toBeNull();
    expect(abandoned.modeReason).toBe("交接");
    expect(abandoned.modeChecks).toEqual({ entryStopped: true, checkedAfterStop: true });
    expect(unknownAction(abandoned)).toBeNull();
  });

  it("切换在路上或结果未知时，授权与断开都先不能做；反过来也一样", () => {
    const inFlight = switching(readyAuto());
    expect(startAuthorize(inFlight).kind).toBe("blocked");
    expect(openDisconnect(inFlight).dialogOpen).toBe(false);
    const unknown = modeAnswered(inFlight, UNKNOWN, MANUAL_CONNECTED).state;
    expect(startAuthorize(unknown).kind).toBe("blocked");
    expect(startDisconnect(editReason(unknown, "换店")).kind).toBe("blocked");

    const authorizeUnknown = authorizeAnswered(authorizing(readyAuto()), UNKNOWN, ORIGIN).state;
    expect(openModeDialog(closeModeDialog(authorizeUnknown), "auto").modeDialogOpen).toBe(false);
    expect(startMode(authorizeUnknown).kind).toBe("blocked");
  });
});
