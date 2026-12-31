// 平台连接（docs/ADMIN_FRONTEND.md 第 2.2 节“连接”一行，第 4.1、4.2、4.3、4.4 节；PLATFORM_CHANNELS 第 2 节）：
// 读 GET connections、发起授权 POST connections/{channel_id}/authorize、断开 POST connections/{channel_id}/disconnect
// （CORE-TASK-116，都在 /api/v1/admin 下）。列表不分页，按 channel_id 升序，含已停用的入口。
// 切换模式 POST connections/{channel_id}/mode（CORE-TASK-155；CORE-TASK-181，PRODUCTION_RUNBOOK 第 1.7 节，
// PLATFORM_CHANNELS 第 6.2 节第 5 条）也在这里。自动写平台的暂停与恢复（CORE-TASK-147）不在这里。
// 接口只说有没有存着授权，这里也不读。
// 列表与一张卡片的解析、卡片显示什么、每种状态给哪几个按钮、授权跳转的检查、从平台授权回来的提示、
// 切换模式的勾选、正文与提示、回答的归类与卡片上三样提交的状态都是导出的纯函数（connections.test.ts），页面只接线。
// 文字返回中英两份（Text），不返回选好语言的字符串。

import { errorText } from "../lib/errorText";
import type { Text } from "../lib/lang";
import { request, type Answer, type ApiError } from "../lib/request";
import { pathFor } from "../lib/router";
import { formatMyt } from "../lib/time";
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
import { currentSession, requestRelogin, sessionRejection, type CallOptions } from "./session";
import {
  baseFailure,
  modeLabel,
  platformName,
  reasonProblem,
  reasonProblemText,
  type ReadFailure,
  type ReasonProblem,
} from "./stock";

export const CONNECTIONS_PATH = "/api/v1/admin/connections";
/** 发起授权成功后只往这里整页跳（同源，再由服务端 303 到平台）。 */
export const AUTHORIZE_REDIRECT_PATH = `${CONNECTIONS_PATH}/authorize-redirect`;

export function authorizePath(channelId: string): string {
  return `${CONNECTIONS_PATH}/${encodeURIComponent(channelId)}/authorize`;
}

export function disconnectPath(channelId: string): string {
  return `${CONNECTIONS_PATH}/${encodeURIComponent(channelId)}/disconnect`;
}

export function modePath(channelId: string): string {
  return `${CONNECTIONS_PATH}/${encodeURIComponent(channelId)}/mode`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || isText(value);
}

function stripEnd(en: string): string {
  return en.replace(/[.。]+$/, "");
}

// ======================================================================================
// 列表的解析（GET connections）
// ======================================================================================

// 取值以 app/ 为准：models/platform_ops.py 的模式与连接状态，domain/platform_auth.py 的五项权限与取值，
// domain/catalog.py 的入口状态。
const ACTIVE = "active";
const MANUAL = "manual";
const AUTO = "auto";
export const NOT_CONNECTED = "not_connected";
const AUTH_FAILED = "auth_failed";
const REVOKED = "revoked";

export const CAPABILITY_KEYS = ["read_models", "read_stock", "write_stock", "read_orders", "webhook"] as const;
export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

export interface Connection {
  readonly channelId: string;
  /** 平台的原值。 */
  readonly platform: string;
  readonly platformShopId: string;
  /** 入口自己的 `active` / `inactive`。 */
  readonly channelStatus: string;
  readonly mode: string;
  /** 上次切换模式（服务端原文）；接口总会给。 */
  readonly modeChangedAt: string;
  /** 接管点：切到自动之后订单从这一刻起自动进来（服务端原文）；没切到过自动为 null。 */
  readonly takeoverAt: string | null;
  /** `not_connected`、`active`、`auth_failed`、`revoked`；认不得的原样留着。 */
  readonly status: string;
  /** 五项权限的原值。 */
  readonly capabilities: Readonly<Record<CapabilityKey, string>>;
  /** 授权到期：可以重新刷新的那个期限；没有为 null。 */
  readonly refreshExpiresAt: string | null;
  /** 最近从平台读到；没有为 null。 */
  readonly lastSyncedAt: string | null;
  /** 还没处理的平台通知条数。 */
  readonly inboxBacklog: number;
  /** 其中最早一条收到的时间；没有为 null。 */
  readonly oldestPendingReceivedAt: string | null;
}

function readCapabilities(value: unknown): Record<CapabilityKey, string> | null {
  if (!isRecord(value)) return null;
  const capabilities: Partial<Record<CapabilityKey, string>> = {};
  for (const key of CAPABILITY_KEYS) {
    const raw = value[key];
    if (!isText(raw)) return null;
    capabilities[key] = raw;
  }
  return capabilities as Record<CapabilityKey, string>;
}

/** 列表里的一项，也是断开成功的 `data`；形状不对为 null。 */
export function readConnection(value: unknown): Connection | null {
  if (!isRecord(value)) return null;
  const { channel_id, platform, platform_shop_id, channel_status, mode, mode_changed_at, status } = value;
  if (!isText(channel_id) || !isText(platform) || !isText(platform_shop_id) || !isText(channel_status)) return null;
  if (!isText(mode) || !isText(mode_changed_at) || !isText(status)) return null;
  const { takeover_at, refresh_expires_at, last_synced_at, inbox_backlog, oldest_pending_received_at } = value;
  if (!isTextOrNull(takeover_at)) return null;
  if (!isTextOrNull(refresh_expires_at) || !isTextOrNull(last_synced_at)) return null;
  if (!isTextOrNull(oldest_pending_received_at)) return null;
  if (typeof inbox_backlog !== "number" || !Number.isInteger(inbox_backlog) || inbox_backlog < 0) return null;
  const capabilities = readCapabilities(value.capabilities);
  if (capabilities === null) return null;
  return {
    channelId: channel_id,
    platform,
    platformShopId: platform_shop_id,
    channelStatus: channel_status,
    mode,
    modeChangedAt: mode_changed_at,
    takeoverAt: takeover_at,
    status,
    capabilities,
    refreshExpiresAt: refresh_expires_at,
    lastSyncedAt: last_synced_at,
    inboxBacklog: inbox_backlog,
    oldestPendingReceivedAt: oldest_pending_received_at,
  };
}

/** `data`：`{"items": [...]}`；有一项形状不对整个当作读失败（null）。 */
export function readConnections(data: unknown): Connection[] | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const connections: Connection[] = [];
  for (const raw of data.items) {
    const connection = readConnection(raw);
    if (connection === null) return null;
    connections.push(connection);
  }
  return connections;
}

export function connectionsNotLoadedText(base: Text): Text {
  return { zh: `${base.zh}，没有读到连接`, en: `${stripEnd(base.en)}. Connections were not loaded.` };
}

export type ConnectionsResult = { readonly kind: "ok"; readonly connections: readonly Connection[] } | ReadFailure;

export async function fetchConnections(options: CallOptions = {}): Promise<ConnectionsResult> {
  const answer = await request(CONNECTIONS_PATH, options);
  const connections = answer.kind === "success" ? readConnections(answer.data) : null;
  if (connections === null) {
    // 读请求得到 401：弹出重新登录；页面照样写读失败，登录后点重试。
    if (sessionRejection(answer) === "relogin") requestRelogin();
    return { kind: "failed", text: connectionsNotLoadedText(baseFailure(answer)), requestId: answer.requestId };
  }
  return { kind: "ok", connections };
}

/** 用断开或切换模式回答里的连接换掉同一入口的那一项；别的不动。 */
export function replaceConnection(connections: readonly Connection[], next: Connection): Connection[] {
  return connections.map((connection) => (connection.channelId === next.channelId ? next : connection));
}

export const NO_CHANNELS: Text = {
  zh: "还没有平台入口。这是在服务器上建的，请找开发。",
  en: "No platform channels yet. They are set up on the server. Contact the developer.",
};

// ======================================================================================
// 一张卡片显示什么
// ======================================================================================

export type BadgeTone = "error" | "warning" | "success" | "info" | "neutral";

export interface Badge {
  readonly tone: BadgeTone;
  readonly text: Text;
}

const STATUS_BADGES: Readonly<Record<string, Badge>> = {
  [NOT_CONNECTED]: { tone: "info", text: { zh: "没有连接", en: "Not connected" } },
  [ACTIVE]: { tone: "success", text: { zh: "已连接", en: "Connected" } },
  [AUTH_FAILED]: { tone: "error", text: { zh: "授权失效", en: "Authorization failed" } },
  [REVOKED]: { tone: "error", text: { zh: "授权被撤销", en: "Authorization revoked" } },
};

/** 连接状态的标签；认不得的照原文。 */
export function statusBadge(status: string): Badge {
  const badge = Object.hasOwn(STATUS_BADGES, status) ? STATUS_BADGES[status] : undefined;
  return badge ?? { tone: "neutral", text: { zh: status, en: status } };
}

/** 模式的标签；认不得的照原文。 */
export function modeBadge(mode: string): Badge {
  return { tone: "info", text: modeLabel(mode) ?? { zh: mode, en: mode } };
}

export const CAPABILITY_LABELS: Readonly<Record<CapabilityKey, Text>> = {
  read_models: { zh: "读平台商品", en: "Read listings" },
  read_stock: { zh: "读平台库存", en: "Read stock" },
  write_stock: { zh: "往平台写库存", en: "Write stock" },
  read_orders: { zh: "读平台订单", en: "Read orders" },
  webhook: { zh: "收平台通知", en: "Receive notifications" },
};

/** 一项权限的值：可用、申请中用标签，不可用与认不得的写灰字。 */
export interface CapabilityValue {
  readonly text: Text;
  /** 不用标签为 null。 */
  readonly tone: BadgeTone | null;
}

const CAPABILITY_VALUES: Readonly<Record<string, CapabilityValue>> = {
  available: { text: { zh: "可用", en: "Available" }, tone: "success" },
  unavailable: { text: { zh: "不可用", en: "Not available" }, tone: null },
  pending: { text: { zh: "申请中", en: "Pending" }, tone: "warning" },
};

/** 认不得的照原文。 */
export function capabilityValue(value: string): CapabilityValue {
  const known = Object.hasOwn(CAPABILITY_VALUES, value) ? CAPABILITY_VALUES[value] : undefined;
  return known ?? { text: { zh: value, en: value }, tone: null };
}

export interface CapabilityRow {
  readonly key: CapabilityKey;
  readonly label: Text;
  readonly value: CapabilityValue;
}

export function capabilityRows(connection: Connection): CapabilityRow[] {
  return CAPABILITY_KEYS.map((key) => ({
    key,
    label: CAPABILITY_LABELS[key],
    value: capabilityValue(connection.capabilities[key]),
  }));
}

export interface CardNotice {
  readonly title: Text;
  readonly detail: Text;
}

export const INACTIVE_NOTICE: CardNotice = {
  title: { zh: "这个平台入口已停用", en: "This platform channel is inactive" },
  detail: {
    zh: "不能授权，也不能切到自动模式。还连着的可以断开。",
    en: "It cannot be authorized or switched to automatic. If still connected, you can disconnect it.",
  },
};

const STOPPED: Text = {
  zh: "订单和库存都停在最近读到的时间。重新授权后自动接着走。",
  en: "Orders and stock have stopped at the last read time. They resume after you authorize again.",
};

export const AUTH_FAILED_NOTICE: CardNotice = {
  title: { zh: "平台不认这次授权了", en: "The platform no longer accepts this authorization" },
  detail: STOPPED,
};

export const REVOKED_NOTICE: CardNotice = {
  title: { zh: "平台那边撤销了授权", en: "The authorization was revoked on the platform" },
  detail: STOPPED,
};

/** 自动模式下还没处理的平台通知。 */
export interface InboxLine {
  readonly count: number;
  /** 不为 0 时最早一条的时间（服务端原文）；为 0 或没给为 null。 */
  readonly oldest: string | null;
}

export interface CardDisplay {
  readonly name: Text;
  readonly mode: Badge;
  readonly status: Badge;
  /** 入口已停用的说明。 */
  readonly inactive: boolean;
  /** 授权失效与被撤销的说明；别的为 null。 */
  readonly authProblem: CardNotice | null;
  /** 只在自动模式有。 */
  readonly inbox: InboxLine | null;
}

export function cardDisplay(connection: Connection): CardDisplay {
  const authProblem =
    connection.status === AUTH_FAILED ? AUTH_FAILED_NOTICE : connection.status === REVOKED ? REVOKED_NOTICE : null;
  const inbox =
    connection.mode === AUTO
      ? {
          count: connection.inboxBacklog,
          oldest: connection.inboxBacklog > 0 ? connection.oldestPendingReceivedAt : null,
        }
      : null;
  return {
    name: platformName(connection.platform),
    mode: modeBadge(connection.mode),
    status: statusBadge(connection.status),
    inactive: connection.channelStatus !== ACTIVE,
    authProblem,
    inbox,
  };
}

/** “还没处理的平台通知：3 条”；最早一条的时间由页面接在后面。 */
export function inboxCountText(count: number): Text {
  return { zh: `还没处理的平台通知：${String(count)} 条`, en: `Platform notifications waiting: ${String(count)}` };
}

export const INBOX_OLDEST: Text = { zh: "，最早一条 ", en: ". Oldest " };

// ======================================================================================
// 每种状态给哪几个按钮、哪个是主按钮
// ======================================================================================

export type AuthorizeKind = "authorize" | "reauthorize";

export interface CardActions {
  /** 没有连接是去授权，其余是重新授权。 */
  readonly authorize: AuthorizeKind;
  /** 入口已停用时不能授权（按钮显示、禁用）。 */
  readonly authorizeEnabled: boolean;
  /** 授权按钮是不是主按钮：没有连接、授权失效与被撤销时是；入口已停用时不是。 */
  readonly authorizePrimary: boolean;
  /** 断开只在 status 不是 not_connected 时给；已停用的入口还连着的也可以断开。 */
  readonly disconnect: boolean;
}

export function cardActions(connection: Connection): CardActions {
  const active = connection.channelStatus === ACTIVE;
  const notConnected = connection.status === NOT_CONNECTED;
  const broken = connection.status === AUTH_FAILED || connection.status === REVOKED;
  return {
    authorize: notConnected ? "authorize" : "reauthorize",
    authorizeEnabled: active,
    authorizePrimary: active && (notConnected || broken),
    disconnect: !notConnected,
  };
}

export const AUTHORIZE_LABELS: Readonly<Record<AuthorizeKind, Text>> = {
  authorize: { zh: "去授权", en: "Authorize" },
  reauthorize: { zh: "重新授权", en: "Authorize again" },
};

// ======================================================================================
// 发起授权：正文是空对象；只往规定开头的同源路径整页跳
// ======================================================================================

export type AuthorizeBody = Record<string, never>;

export const AUTHORIZE_BODY: AuthorizeBody = {};

function hasControlOrBackslash(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (ch === "\\" || code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * 发起授权回答里的 `redirect_path`：以 `/api/v1/admin/connections/authorize-redirect` 开头（后面只能是查询串）、
 * 按 `origin` 解析后仍同源、路径不变，才给出要跳的地址；别的一律 null（页面缺陷，不跳）。
 */
export function authorizeTarget(redirectPath: unknown, origin: string): string | null {
  if (typeof redirectPath !== "string" || hasControlOrBackslash(redirectPath)) return null;
  if (!redirectPath.startsWith(AUTHORIZE_REDIRECT_PATH)) return null;
  const rest = redirectPath.slice(AUTHORIZE_REDIRECT_PATH.length);
  if (rest !== "" && !rest.startsWith("?")) return null;
  let url: URL;
  try {
    url = new URL(redirectPath, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin || url.pathname !== AUTHORIZE_REDIRECT_PATH || url.hash !== "") return null;
  return url.pathname + url.search;
}

/** 发起授权成功的 `data` 里取要跳的地址；不合规定为 null。 */
export function redirectFrom(data: unknown, origin: string): string | null {
  return isRecord(data) ? authorizeTarget(data.redirect_path, origin) : null;
}

// ======================================================================================
// 从平台授权回来：?oauth=authorized|failed|expired
// ======================================================================================

export type OauthResult = "authorized" | "failed" | "expired";

const OAUTH_PARAM = "oauth";

export interface OauthReturn {
  /** 要显示的提示；没有这个参数或别的值为 null。 */
  readonly result: OauthResult | null;
  /** 去掉 `oauth` 之后的地址（路径、其余查询串与 #）；地址里没有 `oauth` 时为 null（不用改地址）。 */
  readonly cleanHref: string | null;
}

function isOauthResult(value: string): value is OauthResult {
  return value === "authorized" || value === "failed" || value === "expired";
}

/** 读打开时地址里的 `oauth`；有这个参数就去掉（值认不得也去掉，只是不显示）。 */
export function readOauthReturn(pathname: string, search: string, hash = ""): OauthReturn {
  const params = new URLSearchParams(search);
  if (!params.has(OAUTH_PARAM)) return { result: null, cleanHref: null };
  const values = params.getAll(OAUTH_PARAM);
  const value = values.length === 1 ? (values[0] ?? "") : "";
  params.delete(OAUTH_PARAM);
  const rest = params.toString();
  return {
    result: isOauthResult(value) ? value : null,
    cleanHref: `${pathname}${rest === "" ? "" : `?${rest}`}${hash}`,
  };
}

export interface OauthNotice {
  readonly kind: "success" | "error" | "warning";
  readonly title: Text;
  readonly detail: Text;
}

export const OAUTH_NOTICES: Readonly<Record<OauthResult, OauthNotice>> = {
  authorized: {
    kind: "success",
    title: { zh: "授权好了", en: "Authorized" },
    detail: { zh: "平台权限和最近读到的时间过一会儿才更新。", en: "Permissions and the last read time update shortly." },
  },
  failed: {
    kind: "error",
    title: { zh: "授权没有成功", en: "Authorization failed" },
    detail: {
      zh: "再点一次“去授权”。还是不行，把发生的时间发给开发。",
      en: "Select “Authorize” again. If it still fails, send the time it happened to the developer.",
    },
  },
  expired: {
    kind: "warning",
    title: { zh: "这次授权放太久了，已经作废", en: "This authorization took too long and has expired" },
    detail: {
      zh: "再点一次“去授权”，在平台上尽快点同意。",
      en: "Select “Authorize” again and approve it on the platform promptly.",
    },
  },
};

// ======================================================================================
// 断开：原因必填，规则同 api/stock.ts 的 reasonProblem
// ======================================================================================

export interface DisconnectBody {
  readonly reason: string;
}

export type DisconnectBodyResult =
  | { readonly kind: "invalid"; readonly problem: ReasonProblem }
  | { readonly kind: "ready"; readonly body: DisconnectBody };

/** 原因去首尾空白后 1 到 500 个字符、没有控制字符；不合格不发请求。 */
export function buildDisconnectBody(reason: string): DisconnectBodyResult {
  const problem = reasonProblem(reason);
  if (problem !== null) return { kind: "invalid", problem };
  return { kind: "ready", body: { reason: reason.trim() } };
}

export function reasonErrorText(problem: ReasonProblem): Text {
  return reasonProblemText(problem);
}

function modeWord(mode: string): Text | null {
  if (mode === AUTO) return { zh: "自动模式", en: "automatic" };
  if (mode === MANUAL) return { zh: "人工模式", en: "manual" };
  return null;
}

export interface DisconnectDialogText {
  readonly title: Text;
  readonly body: Text;
  readonly points: readonly Text[];
}

/** 断开对话框里的后果。 */
export function disconnectDialogText(connection: Connection): DisconnectDialogText {
  const name = platformName(connection.platform);
  const word = modeWord(connection.mode);
  const modePoint: Text =
    word === null
      ? { zh: `模式不变（${connection.mode}）`, en: `The mode stays as it is (${connection.mode})` }
      : { zh: `模式不变，还是${word.zh}`, en: `The mode stays ${word.en}` };
  return {
    title: { zh: `断开 ${name.zh}？`, en: `Disconnect ${name.en}?` },
    body: {
      zh: "会删掉这里存的授权。之后不再收订单，也不再写库存。",
      en: "This deletes the authorization stored here. Orders stop coming in and stock is no longer sent.",
    },
    points: [
      modePoint,
      { zh: "没做完的授权一起作废", en: "Any unfinished authorization is cancelled" },
      { zh: "还要自己去卖家后台撤掉授权", en: "You still need to revoke it in Seller Centre" },
    ],
  };
}

const REVOKE_IN_SELLER_CENTRE: Text = {
  zh: "还要去卖家后台把授权撤掉。",
  en: "Remember to revoke the authorization in Seller Centre.",
};

/** 断开成功后卡片上的提示：已断开、还是原来的模式。 */
export function disconnectedNotice(mode: string): CardNotice {
  if (mode === AUTO) {
    return {
      title: { zh: "已断开，还是自动模式", en: "Disconnected, still in automatic mode" },
      detail: {
        zh: `要改回人工登记，另外切到人工模式。${REVOKE_IN_SELLER_CENTRE.zh}`,
        en: `To go back to manual entry, also switch to manual mode. ${REVOKE_IN_SELLER_CENTRE.en}`,
      },
    };
  }
  if (mode === MANUAL) {
    return { title: { zh: "已断开，还是人工模式", en: "Disconnected, still in manual mode" }, detail: REVOKE_IN_SELLER_CENTRE };
  }
  return {
    title: { zh: `已断开，模式不变（${mode}）`, en: `Disconnected. The mode is unchanged (${mode})` },
    detail: REVOKE_IN_SELLER_CENTRE,
  };
}

export const ALREADY_DISCONNECTED: CardNotice = {
  title: { zh: "已经断开了", en: "Already disconnected" },
  detail: {
    zh: "可能是别人刚断开的，页面已重新读取。",
    en: "Someone else may have just done this. The page has been reloaded.",
  },
};

// ======================================================================================
// 回答的归类
// ======================================================================================

export const ADAPTER_MISSING: CardNotice = {
  title: {
    zh: "还不能授权：和平台对接的程序还没上线",
    en: "Cannot authorize yet: the platform integration is not live",
  },
  detail: { zh: "上线之前继续用人工登记。", en: "Keep using manual entry until then." },
};

export const KEY_MISSING: CardNotice = {
  title: {
    zh: "还不能授权：服务器缺少保存授权用的密钥",
    en: "Cannot authorize yet: the server has no key for storing authorizations",
  },
  detail: { zh: "把请求编号发给开发。", en: "Send the request ID to the developer." },
};

export const BAD_REDIRECT: CardNotice = {
  title: {
    zh: "服务器给的授权地址不对，没有跳过去（页面缺陷）",
    en: "The authorization address from the server is not valid, so the page did not go there (page defect)",
  },
  detail: { zh: "把请求编号发给开发。", en: "Send the request ID to the developer." },
};

export const CHANNEL_INACTIVE: Text = {
  zh: "这个平台入口已停用，不能授权",
  en: "This platform channel is inactive and cannot be authorized",
};

function details(error: ApiError | null): Record<string, unknown> | null {
  return error !== null && isRecord(error.details) ? error.details : null;
}

/** 422 的 details 带 channel_id 而没有 field：入口不是启用中的平台入口（发起授权时入口已停用）。 */
function isChannelInactive(error: ApiError): boolean {
  const found = details(error);
  return error.code === "INVALID_REQUEST" && found !== null && !("field" in found) && isText(found.channel_id);
}

/** 断开得到 409 STATE_CONFLICT 的 not_connected：当作已经断开。 */
export function isAlreadyDisconnected(answer: Answer): boolean {
  if (answer.kind !== "business" || answer.error.code !== "STATE_CONFLICT") return false;
  return details(answer.error)?.reason === NOT_CONNECTED;
}

function rawDetail(error: ApiError): Text {
  const raw = error.details === null ? error.message : `${error.message} ${JSON.stringify(error.details)}`;
  return { zh: raw, en: raw };
}

export type CardOutcome =
  | { readonly kind: "none" }
  /** 断开成功：`replayed` 时另写这次提交之前已成功。 */
  | { readonly kind: "disconnected"; readonly notice: CardNotice; readonly replayed: boolean }
  | { readonly kind: "alreadyDisconnected" }
  /** 被拒、确定未生效与会话类拒绝。 */
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null }
  /** 切换模式特有的被拒：有的给去人工核对。 */
  | {
      readonly kind: "modeRejected";
      readonly tone: "error" | "info";
      readonly title: Text;
      readonly detail: Text | null;
      readonly link: ModeLink | null;
      readonly requestId: string | null;
    };

export const NO_OUTCOME: CardOutcome = { kind: "none" };

function rejected(title: Text, detail: Text | null, requestId: string | null): CardOutcome {
  return { kind: "rejected", title, detail, requestId };
}

/** 两样操作共有的：确定的业务结果、确定未生效与会话类拒绝。 */
function commonRejection(answer: Answer): CardOutcome {
  switch (answer.kind) {
    case "business": {
      const { error, requestId } = answer;
      return rejected(errorText(error.code), error.code === "INVALID_REQUEST" ? rawDetail(error) : null, requestId);
    }
    case "notApplied":
      return rejected(errorText(answer.code), null, answer.requestId);
    case "session":
      return rejected(errorText(answer.status === 401 ? "not_authenticated" : answer.detail), null, answer.requestId);
    case "success":
    case "inProgress":
    case "unknown":
      return NO_OUTCOME;
  }
}

/** 发起授权没有跳走时卡片上写什么。503 按 details.reason 分两种，都带请求编号。 */
export function authorizeOutcome(answer: Answer): CardOutcome {
  if (answer.kind === "success") return rejected(BAD_REDIRECT.title, BAD_REDIRECT.detail, answer.requestId);
  if (answer.kind === "notApplied" && answer.code === "UNAVAILABLE") {
    const reason = details(answer.error)?.reason;
    if (reason === "adapter_missing") return rejected(ADAPTER_MISSING.title, ADAPTER_MISSING.detail, answer.requestId);
    if (reason === "token_key_missing") return rejected(KEY_MISSING.title, KEY_MISSING.detail, answer.requestId);
  }
  if (answer.kind === "business" && isChannelInactive(answer.error)) {
    return rejected(CHANNEL_INACTIVE, null, answer.requestId);
  }
  return commonRejection(answer);
}

/** 断开之后卡片上写什么。`mode` 取回答里的连接，没有时取原来的。 */
export function disconnectOutcome(answer: Answer, mode: string): CardOutcome {
  if (answer.kind === "success") return { kind: "disconnected", notice: disconnectedNotice(mode), replayed: answer.replayed };
  if (isAlreadyDisconnected(answer)) return { kind: "alreadyDisconnected" };
  return commonRejection(answer);
}

// ======================================================================================
// 切换模式：按钮、对话框、正文、成功的提示与被拒
// ======================================================================================

export type TargetMode = "auto" | "manual";

export interface ModeAction {
  /** 现在是人工模式给切到自动；自动模式与认不得的给切到人工。 */
  readonly target: TargetMode;
  /** 切到自动要 status 与 channel_status 都是 active；切到人工总能点。 */
  readonly enabled: boolean;
}

export function modeAction(connection: Connection): ModeAction {
  if (connection.mode !== MANUAL) return { target: "manual", enabled: true };
  return { target: "auto", enabled: connection.status === ACTIVE && connection.channelStatus === ACTIVE };
}

export const MODE_LABELS: Readonly<Record<TargetMode, Text>> = {
  auto: { zh: "切到自动模式", en: "Switch to automatic" },
  manual: { zh: "切到人工模式", en: "Switch to manual" },
};

/** 切到自动之前逐项勾选的两件事（运行手册第 1.7 节的前两步）。服务端只能查核对时间，这里不替管理员判断。 */
export const AUTO_CHECK_KEYS = ["entryStopped", "checkedAfterStop"] as const;
export type AutoCheckKey = (typeof AUTO_CHECK_KEYS)[number];
export type AutoChecks = Readonly<Record<AutoCheckKey, boolean>>;

export const NO_CHECKS: AutoChecks = { entryStopped: false, checkedAfterStop: false };

export const AUTO_CHECK_LABELS: Readonly<Record<AutoCheckKey, Text>> = {
  entryStopped: {
    zh: "已经停止人工登记；录到一半的，都提交了或放弃了",
    en: "Manual entry has stopped, and every half-finished entry was submitted or discarded",
  },
  checkedAfterStop: {
    zh: "停止登记之后，又做了一次人工核对",
    en: "A manual check was done after manual entry stopped",
  },
};

export function checksComplete(checks: AutoChecks): boolean {
  return AUTO_CHECK_KEYS.every((key) => checks[key]);
}

/** 对话框里的确认按钮能不能点：切到自动要两项都勾上；切到人工不看勾选。原因在点了之后查。 */
export function modeConfirmEnabled(target: TargetMode, checks: AutoChecks): boolean {
  return target === "manual" || checksComplete(checks);
}

export function manualEntryHref(): string {
  return pathFor("platformOrderRegister");
}

export function manualCheckHref(): string {
  return pathFor("manualChecks");
}

export interface ModeLink {
  readonly label: Text;
  readonly href: string;
}

const GO_MANUAL_ENTRY: Text = { zh: "去人工登记", en: "Go to manual entry" };
const GO_MANUAL_CHECK: Text = { zh: "去人工核对", en: "Go to manual check" };

export function manualCheckLink(): ModeLink {
  return { label: GO_MANUAL_CHECK, href: manualCheckHref() };
}

/** 切到自动的对话框里勾选下面的两个链接。 */
export function autoCheckLinks(): ModeLink[] {
  return [{ label: GO_MANUAL_ENTRY, href: manualEntryHref() }, manualCheckLink()];
}

/** 正文只有这两个键。 */
export interface ModeBody {
  readonly mode: TargetMode;
  readonly reason: string;
}

export interface ModeProblems {
  /** 切到自动而两项没有都勾上。 */
  readonly checks: boolean;
  readonly reason: ReasonProblem | null;
}

export type ModeBodyResult =
  | { readonly kind: "invalid"; readonly problems: ModeProblems }
  | { readonly kind: "ready"; readonly body: ModeBody };

/** 切到自动要两项都勾上；原因规则同 reasonProblem。不合格不发请求。 */
export function buildModeBody(target: TargetMode, checks: AutoChecks, reason: string): ModeBodyResult {
  const incomplete = !modeConfirmEnabled(target, checks);
  const problem = reasonProblem(reason);
  if (incomplete || problem !== null) return { kind: "invalid", problems: { checks: incomplete, reason: problem } };
  return { kind: "ready", body: { mode: target, reason: reason.trim() } };
}

export const CHECKS_INCOMPLETE: Text = {
  zh: "两件事都做完、都勾上才能切换",
  en: "Finish both things and tick them before switching.",
};

export interface ModeDialogText {
  readonly title: Text;
  readonly body: Text;
  /** 切到人工的后果；切到自动为空。 */
  readonly points: readonly Text[];
  /** 切到自动：逐项勾选上面的小标题；切到人工为 null。 */
  readonly checksTitle: Text | null;
  /** 切到自动：切换之后马上对账；切到人工为 null。 */
  readonly after: Text | null;
}

export function modeDialogText(connection: Connection, target: TargetMode): ModeDialogText {
  const name = platformName(connection.platform);
  if (target === "auto") {
    return {
      title: { zh: `把 ${name.zh} 切到自动模式？`, en: `Switch ${name.en} to automatic mode?` },
      body: {
        zh: `切换之后，${name.zh} 的订单自动进来，配额自动写过去，不用再人工登记。`,
        en: `After switching, ${name.en} orders come in and quotas are sent automatically. Manual entry is no longer needed.`,
      },
      points: [],
      checksTitle: { zh: "切换之前先做完这两件事", en: "Do these two things first" },
      after: {
        zh: `切换后要马上发起一次对账。对账跑完之前，不会往 ${name.zh} 写库存。`,
        en: `Run a reconciliation right after switching. Stock is not sent to ${name.en} until it finishes.`,
      },
    };
  }
  return {
    title: { zh: `把 ${name.zh} 切到人工模式？`, en: `Switch ${name.en} to manual mode?` },
    body: {
      zh: "切换之后，订单不再自动进来，要照卖家后台一步一步登记。",
      en: "After switching, orders no longer come in automatically. Enter each step by hand from Seller Centre.",
    },
    points: [
      { zh: "库存不再自动写过去，要自己去卖家后台改", en: "Stock is no longer sent. Change it in Seller Centre yourself" },
      {
        zh: "各 SKU 以前确认过的配额都清掉，要逐个重新确认",
        en: "Earlier quota confirmations are cleared. Confirm each SKU again",
      },
    ],
    checksTitle: null,
    after: null,
  };
}

/** 切换成功：连接页卡片上面的提示。 */
export interface ModeSwitched {
  readonly channelId: string;
  readonly notice: CardNotice;
  /** 带重放标记：另写这次提交之前已成功。 */
  readonly replayed: boolean;
}

/** 切换成功后的提示，按回答里的连接写；接管点按马来西亚时间写。 */
export function modeSwitchedNotice(connection: Connection): CardNotice {
  const name = platformName(connection.platform);
  if (connection.mode === AUTO) {
    const takeover = connection.takeoverAt === null ? null : (formatMyt(connection.takeoverAt) ?? connection.takeoverAt);
    const from: Text =
      takeover === null
        ? { zh: "订单从现在起自动进来。", en: "Orders now come in automatically." }
        : { zh: `从 ${takeover}（UTC+8）起，订单自动进来。`, en: `Orders come in automatically from ${takeover} (UTC+8).` };
    return {
      title: { zh: `${name.zh} 已切到自动模式`, en: `${name.en} is now in automatic mode` },
      detail: {
        zh: `${from.zh}现在去发起一次对账，跑完之前不会往 ${name.zh} 写库存。`,
        en: `${from.en} Run a reconciliation now. Stock is not sent to ${name.en} until it finishes.`,
      },
    };
  }
  return {
    title: { zh: `${name.zh} 已切到人工模式`, en: `${name.en} is now in manual mode` },
    detail: { zh: "从现在起照卖家后台登记。", en: "From now on, enter orders by hand from Seller Centre." },
  };
}

/** 页面上的成功提示：同一入口只留最近的一条，新的排在后面。 */
export function putSwitched(list: readonly ModeSwitched[], next: ModeSwitched): ModeSwitched[] {
  return [...list.filter((item) => item.channelId !== next.channelId), next];
}

export interface ModeRejection {
  readonly tone: "error" | "info";
  readonly title: Text;
  readonly detail: Text | null;
  /** 去处理的链接（去人工核对）；没有为 null。 */
  readonly link: ModeLink | null;
  /** 连接刚变了：重新读取列表。 */
  readonly refresh: boolean;
}

export const MANUAL_CHECK_OVERDUE_REJECTION: ModeRejection = {
  tone: "error",
  title: { zh: "人工核对已逾期，还不能切换", en: "Cannot switch yet: the manual check is overdue" },
  detail: { zh: "先做一次人工核对，再回来切换。", en: "Do a manual check, then come back and switch." },
  link: manualCheckLink(),
  refresh: false,
};

export const EVENTS_AFTER_CHECK_REJECTION: ModeRejection = {
  tone: "error",
  title: { zh: "上次核对之后又登记过订单，还不能切换", en: "Cannot switch yet: orders were entered after the last check" },
  detail: { zh: "先停止登记，再做一次人工核对。", en: "Stop manual entry, then do another manual check." },
  link: manualCheckLink(),
  refresh: false,
};

const AUTHORIZE_FIRST: Text = { zh: "先授权。", en: "Authorize first." };

function notConnectedRejection(target: TargetMode): ModeRejection {
  const title: Text =
    target === "auto"
      ? { zh: "还没有连接，不能切到自动模式", en: "Cannot switch to automatic: not connected" }
      : { zh: "还没有连接，不能切换", en: "Cannot switch: not connected" };
  return { tone: "error", title, detail: AUTHORIZE_FIRST, link: null, refresh: true };
}

export const CAPABILITY_MISSING_REJECTION: ModeRejection = {
  tone: "error",
  title: {
    zh: "平台还没给“读平台订单”的权限，不能切到自动模式",
    en: "Cannot switch to automatic: the platform has not granted “Read orders”",
  },
  detail: null,
  link: null,
  refresh: true,
};

export const MODE_UNCHANGED_REJECTION: ModeRejection = {
  tone: "info",
  title: { zh: "已经是这个模式了", en: "Already in this mode" },
  detail: {
    zh: "可能是别人刚切过，页面已重新读取。",
    en: "Someone else may have just switched it. The page has been reloaded.",
  },
  link: null,
  refresh: true,
};

export const MODE_CHANNEL_INACTIVE_REJECTION: ModeRejection = {
  tone: "error",
  title: {
    zh: "这个平台入口已停用，不能切到自动模式",
    en: "This platform channel is inactive and cannot be switched to automatic",
  },
  detail: { zh: "页面已重新读取。", en: "The page has been reloaded." },
  link: null,
  refresh: true,
};

/** 切换模式特有的六种被拒；别的（含其余的码）为 null，照通用的写。 */
export function modeRejection(answer: Answer, target: TargetMode): ModeRejection | null {
  if (answer.kind !== "business") return null;
  const { error } = answer;
  if (error.code === "MANUAL_CHECK_OVERDUE") return MANUAL_CHECK_OVERDUE_REJECTION;
  if (isChannelInactive(error)) return MODE_CHANNEL_INACTIVE_REJECTION;
  if (error.code !== "STATE_CONFLICT") return null;
  switch (details(error)?.reason) {
    case "manual_events_after_check":
      return EVENTS_AFTER_CHECK_REJECTION;
    case NOT_CONNECTED:
      return notConnectedRejection(target);
    case "capability_missing":
      return CAPABILITY_MISSING_REJECTION;
    case "mode_unchanged":
      return MODE_UNCHANGED_REJECTION;
    default:
      return null;
  }
}

/** 切换没有成功时卡片上写什么。 */
export function modeOutcome(answer: Answer, target: TargetMode): CardOutcome {
  if (answer.kind === "success") return NO_OUTCOME;
  const rejection = modeRejection(answer, target);
  if (rejection !== null) {
    return {
      kind: "modeRejected",
      tone: rejection.tone,
      title: rejection.title,
      detail: rejection.detail,
      link: rejection.link,
      requestId: answer.requestId,
    };
  }
  return commonRejection(answer);
}

// ======================================================================================
// 卡片上三样提交的状态：每张卡片各一份，互不影响
// ======================================================================================

/** 结果未知时可以用同一提交重试，也可以放弃；没有业务引用。 */
export const CONNECTION_SUBMISSION: SubmissionConfig = { refKind: null, sameKeyOnly: false };

export interface CardState {
  readonly authorize: SubmissionState;
  readonly disconnect: SubmissionState;
  /** 断开对话框里填的原因。 */
  readonly reason: string;
  /** 点过确认断开而原因不合格：字段下面一直标着，改对就消失。 */
  readonly showReasonError: boolean;
  /** 发出过的断开正文：确定未生效、会话类拒绝与结果未知之后同键重发用它。 */
  readonly sentBody: DisconnectBody | null;
  readonly dialogOpen: boolean;
  readonly mode: SubmissionState;
  /** 切换对话框是往哪个模式切（打开时按卡片定）。 */
  readonly modeTarget: TargetMode;
  readonly modeChecks: AutoChecks;
  /** 切换对话框里填的原因。 */
  readonly modeReason: string;
  /** 点过确认切换而有不合格的：标着，改对就消失。 */
  readonly showModeErrors: boolean;
  /** 发出过的切换正文：确定未生效、会话类拒绝与结果未知之后同键重发用它。 */
  readonly modeSentBody: ModeBody | null;
  readonly modeDialogOpen: boolean;
  readonly outcome: CardOutcome;
}

export function openCard(ids: IdSource = defaultIds): CardState {
  return {
    authorize: open(CONNECTION_SUBMISSION, ids),
    disconnect: open(CONNECTION_SUBMISSION, ids),
    reason: "",
    showReasonError: false,
    sentBody: null,
    dialogOpen: false,
    mode: open(CONNECTION_SUBMISSION, ids),
    modeTarget: "auto",
    modeChecks: NO_CHECKS,
    modeReason: "",
    showModeErrors: false,
    modeSentBody: null,
    modeDialogOpen: false,
    outcome: NO_OUTCOME,
  };
}

function inFlight(state: SubmissionState): boolean {
  return state.phase === "submitting" || state.phase === "waiting";
}

/** 这张卡片有一样在路上：别的按钮都先不能点。 */
export function cardBusy(state: CardState): boolean {
  return inFlight(state.authorize) || inFlight(state.disconnect) || inFlight(state.mode);
}

export type CardAction = "authorize" | "disconnect" | "mode";

/** 结果未知的是哪一样；没有为 null。 */
export function unknownAction(state: CardState): CardAction | null {
  if (state.authorize.phase === "unknown") return "authorize";
  if (state.disconnect.phase === "unknown") return "disconnect";
  if (state.mode.phase === "unknown") return "mode";
  return null;
}

/** 除了 `action` 之外还有一样结果未知：先处理那一样。 */
function otherUnknown(state: CardState, action: CardAction): boolean {
  const unknown = unknownAction(state);
  return unknown !== null && unknown !== action;
}

/** 原因字段下面的错误。 */
export function reasonError(state: CardState): Text | null {
  if (!state.showReasonError) return null;
  const problem = reasonProblem(state.reason);
  return problem === null ? null : reasonErrorText(problem);
}

/** 点了断开：打开对话框；有一样在路上或结果未知时不打开。 */
export function openDisconnect(state: CardState): CardState {
  if (cardBusy(state) || unknownAction(state) !== null) return state;
  return { ...state, dialogOpen: true };
}

/** 先不断开：关掉对话框，填的原因留着。提交中不能关。 */
export function closeDisconnect(state: CardState): CardState {
  if (inFlight(state.disconnect)) return state;
  return { ...state, dialogOpen: false };
}

/** 改了原因：锁着时不动；键发出过（确定未生效、会话类拒绝之后）换新键。 */
export function editReason(state: CardState, reason: string, ids: IdSource = defaultIds): CardState {
  if (isLocked(state.disconnect)) return state;
  return {
    ...state,
    reason,
    disconnect: edit(state.disconnect, ids),
    sentBody: state.disconnect.keySent ? null : state.sentBody,
  };
}

export type AuthorizeStart = { readonly kind: "blocked" } | { readonly kind: "send"; readonly state: CardState };

/** 点去授权或重新授权（结果未知时是用同一提交重试）；正文总是空对象。 */
export function startAuthorize(state: CardState): AuthorizeStart {
  if (cardBusy(state) || otherUnknown(state, "authorize")) return { kind: "blocked" };
  return { kind: "send", state: { ...state, authorize: submit(state.authorize), outcome: NO_OUTCOME } };
}

export interface AuthorizeAnswered {
  readonly state: CardState;
  /** 合规定的跳转地址：页面用 location.assign 整页跳过去。 */
  readonly redirect: string | null;
  /** 要重新读取列表（入口刚停用）。 */
  readonly refresh: boolean;
}

/** 发起授权得到一次回答；`origin` 是页面自己的源。 */
export function authorizeAnswered(
  state: CardState,
  answer: Answer,
  origin: string,
  ids: IdSource = defaultIds,
): AuthorizeAnswered {
  const authorize = receive(state.authorize, answer, ids);
  if (authorize.phase === "waiting" || authorize.phase === "unknown") {
    return { state: { ...state, authorize }, redirect: null, refresh: false };
  }
  const redirect = answer.kind === "success" ? redirectFrom(answer.data, origin) : null;
  const outcome = redirect === null ? authorizeOutcome(answer) : NO_OUTCOME;
  const refresh = answer.kind === "business" && isChannelInactive(answer.error);
  return { state: { ...state, authorize, outcome }, redirect, refresh };
}

export type DisconnectStart =
  | { readonly kind: "blocked" }
  /** 原因不合格：标出来，不发请求。 */
  | { readonly kind: "invalid"; readonly state: CardState }
  | { readonly kind: "send"; readonly state: CardState; readonly body: DisconnectBody };

/** 对话框里点确认断开（结果未知时是用同一提交重试）：表单没改过就同键重发发出过的正文。 */
export function startDisconnect(state: CardState): DisconnectStart {
  if (cardBusy(state) || otherUnknown(state, "disconnect")) return { kind: "blocked" };
  const phase = state.disconnect.phase;
  const resend = state.disconnect.keySent && (phase === "notApplied" || phase === "session" || phase === "unknown");
  let body = resend ? state.sentBody : null;
  if (body === null) {
    if (phase === "unknown") return { kind: "blocked" };
    const result = buildDisconnectBody(state.reason);
    if (result.kind === "invalid") return { kind: "invalid", state: { ...state, showReasonError: true } };
    body = result.body;
  }
  return {
    kind: "send",
    body,
    state: {
      ...state,
      showReasonError: false,
      disconnect: submit(state.disconnect),
      sentBody: body,
      outcome: NO_OUTCOME,
    },
  };
}

export interface DisconnectAnswered {
  readonly state: CardState;
  /** 断开成功且回答里的连接形状对：用它换掉这一张卡片。 */
  readonly connection: Connection | null;
  /** 要重新读取列表：已经断开（not_connected），或成功而回答的形状不对。 */
  readonly refresh: boolean;
}

/** 断开得到一次回答；`mode` 是卡片上原来的模式。等着重发时对话框留着，别的回答都关掉对话框。 */
export function disconnectAnswered(
  state: CardState,
  answer: Answer,
  mode: string,
  ids: IdSource = defaultIds,
): DisconnectAnswered {
  const disconnect = receive(state.disconnect, answer, ids);
  if (disconnect.phase === "waiting") return { state: { ...state, disconnect }, connection: null, refresh: false };
  if (disconnect.phase === "unknown") {
    return { state: { ...state, disconnect, dialogOpen: false }, connection: null, refresh: false };
  }
  if (answer.kind === "success") {
    const connection = readConnection(answer.data);
    const outcome = disconnectOutcome(answer, connection?.mode ?? mode);
    return {
      state: { ...state, disconnect, reason: "", showReasonError: false, sentBody: null, dialogOpen: false, outcome },
      connection,
      refresh: connection === null,
    };
  }
  if (isAlreadyDisconnected(answer)) {
    return {
      state: { ...state, disconnect, reason: "", sentBody: null, dialogOpen: false, outcome: { kind: "alreadyDisconnected" } },
      connection: null,
      refresh: true,
    };
  }
  // 确定的业务结果已换新键：再交是新的一次提交，按对话框里现在的原因拼。原因都留着。
  const sentBody = answer.kind === "business" ? null : state.sentBody;
  return {
    state: { ...state, disconnect, sentBody, dialogOpen: false, outcome: disconnectOutcome(answer, mode) },
    connection: null,
    refresh: false,
  };
}

/** `REQUEST_IN_PROGRESS` 之后等够了：同键重发。 */
export function resendAuthorize(state: CardState): CardState {
  return { ...state, authorize: submit(state.authorize) };
}

export function resendDisconnect(state: CardState): CardState {
  return { ...state, disconnect: submit(state.disconnect) };
}

// --- 切换模式 ---

/** 对话框里勾选与原因下面的错误；没点过确认切换或已改对为 null。 */
export interface ModeErrors {
  readonly checks: Text | null;
  readonly reason: Text | null;
}

export function modeErrors(state: CardState): ModeErrors {
  if (!state.showModeErrors) return { checks: null, reason: null };
  const result = buildModeBody(state.modeTarget, state.modeChecks, state.modeReason);
  if (result.kind === "ready") return { checks: null, reason: null };
  const { problems } = result;
  return {
    checks: problems.checks ? CHECKS_INCOMPLETE : null,
    reason: problems.reason === null ? null : reasonErrorText(problems.reason),
  };
}

/** 点了切到自动或切到人工：打开对话框；有一样在路上或结果未知时不打开。方向变了就重新勾选，键发出过的换新键。 */
export function openModeDialog(state: CardState, target: TargetMode, ids: IdSource = defaultIds): CardState {
  if (cardBusy(state) || unknownAction(state) !== null) return state;
  if (target === state.modeTarget) return { ...state, modeDialogOpen: true };
  return {
    ...state,
    mode: edit(state.mode, ids),
    modeTarget: target,
    modeChecks: NO_CHECKS,
    showModeErrors: false,
    modeSentBody: null,
    modeDialogOpen: true,
  };
}

/** 先不切换：关掉对话框，勾选与原因留着。提交中不能关。 */
export function closeModeDialog(state: CardState): CardState {
  if (inFlight(state.mode)) return state;
  return { ...state, modeDialogOpen: false };
}

/** 勾上或去掉一项；锁着时不动。勾选不进正文，键不变。 */
export function toggleCheck(state: CardState, key: AutoCheckKey, checked: boolean): CardState {
  if (isLocked(state.mode)) return state;
  return { ...state, modeChecks: { ...state.modeChecks, [key]: checked } };
}

/** 改了切换的原因：锁着时不动；键发出过的换新键。 */
export function editModeReason(state: CardState, reason: string, ids: IdSource = defaultIds): CardState {
  if (isLocked(state.mode)) return state;
  return {
    ...state,
    modeReason: reason,
    mode: edit(state.mode, ids),
    modeSentBody: state.mode.keySent ? null : state.modeSentBody,
  };
}

export type ModeStart =
  | { readonly kind: "blocked" }
  /** 勾选没全、原因不合格：标出来，不发请求。 */
  | { readonly kind: "invalid"; readonly state: CardState }
  | { readonly kind: "send"; readonly state: CardState; readonly body: ModeBody };

/** 对话框里点确认切换（结果未知时是用同一提交重试）：表单没改过就同键重发发出过的正文。 */
export function startMode(state: CardState): ModeStart {
  if (cardBusy(state) || otherUnknown(state, "mode")) return { kind: "blocked" };
  const phase = state.mode.phase;
  const resend = state.mode.keySent && (phase === "notApplied" || phase === "session" || phase === "unknown");
  let body = resend ? state.modeSentBody : null;
  if (body === null) {
    if (phase === "unknown") return { kind: "blocked" };
    const result = buildModeBody(state.modeTarget, state.modeChecks, state.modeReason);
    if (result.kind === "invalid") return { kind: "invalid", state: { ...state, showModeErrors: true } };
    body = result.body;
  } else if (phase !== "unknown" && !modeConfirmEnabled(body.mode, state.modeChecks)) {
    // 同键重发之前去掉了勾选：照样不发。
    return { kind: "invalid", state: { ...state, showModeErrors: true } };
  }
  return {
    kind: "send",
    body,
    state: { ...state, showModeErrors: false, mode: submit(state.mode), modeSentBody: body, outcome: NO_OUTCOME },
  };
}

export interface ModeAnswered {
  readonly state: CardState;
  /** 切换成功且回答里的连接形状对：用它换掉这一张卡片。 */
  readonly connection: Connection | null;
  /** 切换成功：页面在卡片上面写的提示。 */
  readonly switched: ModeSwitched | null;
  /** 要重新读取列表：连接刚变了（没有连接、缺权限、已经是这个模式、入口已停用），或成功而回答的形状不对。 */
  readonly refresh: boolean;
}

/** 切换得到一次回答；`connection` 是卡片上原来的连接。等着重发时对话框留着，别的回答都关掉对话框。 */
export function modeAnswered(
  state: CardState,
  answer: Answer,
  connection: Connection,
  ids: IdSource = defaultIds,
): ModeAnswered {
  const mode = receive(state.mode, answer, ids);
  if (mode.phase === "waiting") return { state: { ...state, mode }, connection: null, switched: null, refresh: false };
  if (mode.phase === "unknown") {
    return { state: { ...state, mode, modeDialogOpen: false }, connection: null, switched: null, refresh: false };
  }
  if (answer.kind === "success") {
    const next = readConnection(answer.data);
    // 回答的形状不对：照这次切的方向写，接管点不知道，重新读取。
    const shown = next ?? { ...connection, mode: state.modeTarget, takeoverAt: null };
    return {
      state: {
        ...state,
        mode,
        modeChecks: NO_CHECKS,
        modeReason: "",
        showModeErrors: false,
        modeSentBody: null,
        modeDialogOpen: false,
        outcome: NO_OUTCOME,
      },
      connection: next,
      switched: { channelId: connection.channelId, notice: modeSwitchedNotice(shown), replayed: answer.replayed },
      refresh: next === null,
    };
  }
  // 确定的业务结果已换新键：再交是新的一次提交，按对话框里现在填的拼。勾选与原因都留着。
  const modeSentBody = answer.kind === "business" ? null : state.modeSentBody;
  return {
    state: { ...state, mode, modeSentBody, modeDialogOpen: false, outcome: modeOutcome(answer, state.modeTarget) },
    connection: null,
    switched: null,
    refresh: modeRejection(answer, state.modeTarget)?.refresh ?? false,
  };
}

export function resendMode(state: CardState): CardState {
  return { ...state, mode: submit(state.mode) };
}

/** 结果未知后放弃：解锁、换新键，填的内容留着；页面接着重新读取列表。 */
export function abandonUnknown(state: CardState, ids: IdSource = defaultIds): CardState {
  if (canAbandon(state.authorize)) return { ...state, authorize: abandon(state.authorize, ids), outcome: NO_OUTCOME };
  if (canAbandon(state.disconnect)) {
    return { ...state, disconnect: abandon(state.disconnect, ids), sentBody: null, outcome: NO_OUTCOME };
  }
  if (canAbandon(state.mode)) {
    return { ...state, mode: abandon(state.mode, ids), modeSentBody: null, outcome: NO_OUTCOME };
  }
  return state;
}

export const DISCARD_HINT: Text = {
  zh: "放弃后会重新读取连接：先看这张卡片变了没有，再决定要不要再做一次。填的原因留着。",
  en: "Discarding reloads the connections. Check whether this card has changed before you try again. Your reason is kept.",
};

// ======================================================================================
// 发请求
// ======================================================================================

function writeOptions(options: CallOptions) {
  const csrf = currentSession()?.csrfToken;
  return { ...options, method: "POST" as const, ...(csrf === undefined ? {} : { csrfToken: csrf }) };
}

export async function postAuthorize(channelId: string, idempotencyKey: string, options: CallOptions = {}): Promise<Answer> {
  return request(authorizePath(channelId), { ...writeOptions(options), body: AUTHORIZE_BODY, idempotencyKey });
}

export async function postDisconnect(
  channelId: string,
  body: DisconnectBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(disconnectPath(channelId), { ...writeOptions(options), body, idempotencyKey });
}

export async function postMode(
  channelId: string,
  body: ModeBody,
  idempotencyKey: string,
  options: CallOptions = {},
): Promise<Answer> {
  return request(modePath(channelId), { ...writeOptions(options), body, idempotencyKey });
}
