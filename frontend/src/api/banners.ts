// 页面顶上的横条（docs/ADMIN_FRONTEND.md 0.10 第 2.1 节横幅区）：有未确认的告警（GET alerts?acked=false&limit=1 有没有项，
// 不数条数，CORE-TASK-125）；哪个平台的人工核对已逾期（GET connections 里 mode 为 manual 且 channel_status 为 active 的入口，
// CORE-TASK-116，各读一次 GET manual-checks?channel_id=&limit=1 的 overdue，CORE-TASK-109）；自动写平台已暂停
// （GET write-pause，CORE-TASK-151）。都在 /api/v1/admin 下。
// 打开与切换页面时读一次，不轮询；只换查询串不重读。三条各读各的：读失败的那一条不显示、也不报错；迟到的回答丢掉。
// 横条指向的那一页自己不显示这一条，也不读它（刚处理完不会还挂着旧的）。逾期只用服务端的 overdue，不在浏览器算。
// 判断都是导出的纯函数（banners.test.ts），组件只接线。文字返回中英两份（Text）。

import type { Text } from "../lib/lang";
import { request } from "../lib/request";
import { pathFor, type PageName } from "../lib/router";
import { ALERTS_PATH, alertsHref } from "./alerts";
import { fetchConnections, type Connection } from "./connections";
import { MANUAL_CHECKS_PATH } from "./manualChecks";
import { requestRelogin, sessionRejection, type CallOptions } from "./session";
import { platformName } from "./stock";
import { fetchWritePause } from "./writePause";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ======================================================================================
// 什么时候读、读哪几条
// ======================================================================================

export type BannerKind = "alerts" | "manualCheck" | "writePause";

/** 横条指向的那一页：告警页、人工核对页、连接页。 */
const BANNER_PAGES: Readonly<Record<BannerKind, PageName>> = {
  alerts: "alerts",
  manualCheck: "manualChecks",
  writePause: "connections",
};

/** 这一页自己不显示（也不读）的那一条；别的页面为 null。 */
export function hiddenBanner(page: PageName): BannerKind | null {
  for (const kind of Object.keys(BANNER_PAGES) as BannerKind[]) {
    if (BANNER_PAGES[kind] === page) return kind;
  }
  return null;
}

export type BannerReads = Readonly<Record<BannerKind, boolean>>;

/** 这一页要读哪几条：指向这一页的那一条不读。 */
export function bannerReads(page: PageName): BannerReads {
  const hidden = hiddenBanner(page);
  return { alerts: hidden !== "alerts", manualCheck: hidden !== "manualCheck", writePause: hidden !== "writePause" };
}

/**
 * 什么时候重读：返回的值变了才读一次。只看路径（切换页面），不看查询串（换筛选、换标签不重读）；
 * 没有登录或在登录页为 null（不读）。
 */
export function bannerReadKey(signedIn: boolean, page: PageName, pathname: string): string | null {
  if (!signedIn || page === "login") return null;
  return pathname;
}

// ======================================================================================
// 三条读到的结果
// ======================================================================================

/** 人工核对已逾期的平台入口。 */
export interface OverdueChannel {
  readonly channelId: string;
  readonly platform: string;
}

/** 三条读到的：为 null 是还没读到、读失败或这一页不读，都不显示。 */
export interface BannerValues {
  readonly alerts: boolean | null;
  /** 逾期的入口（按 channel_id 升序）；读失败的入口不在里面。 */
  readonly overdue: readonly OverdueChannel[] | null;
  readonly paused: boolean | null;
}

export interface BannersState extends BannerValues {
  /** 这些结果是第几次读到的。 */
  readonly seq: number;
}

export const NO_BANNERS: BannersState = { seq: 0, alerts: null, overdue: null, paused: null };

/**
 * 第 `seq` 次读的一条到了：不是最近一次（`latestSeq`）的丢掉；是最近一次而状态还是上一次的，先清空再放进去。
 */
export function bannerArrived(
  state: BannersState,
  seq: number,
  latestSeq: number,
  part: Partial<BannerValues>,
): BannersState {
  if (seq !== latestSeq) return state;
  const base = state.seq === seq ? state : { ...NO_BANNERS, seq };
  return { ...base, ...part };
}

/** GET alerts 的 `data`：items 有没有项；形状不对为 null（不显示）。 */
export function readHasItems(data: unknown): boolean | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  return data.items.length > 0;
}

/** GET manual-checks 的 `data` 里服务端判的 overdue；不是布尔为 null（这个入口不显示）。 */
export function readOverdue(data: unknown): boolean | null {
  if (!isRecord(data) || typeof data.overdue !== "boolean") return null;
  return data.overdue;
}

/** 要读逾期的入口：只看人工模式且启用的；自动模式与已停用的不读。 */
export function overdueCandidates(connections: readonly Connection[]): OverdueChannel[] {
  return connections
    .filter((connection) => connection.mode === "manual" && connection.channelStatus === "active")
    .map((connection) => ({ channelId: connection.channelId, platform: connection.platform }));
}

/** 每个入口读到的 overdue（null 是读失败）：只留为真的，按原来的先后。 */
export function overdueChannels(
  candidates: readonly OverdueChannel[],
  results: readonly (boolean | null)[],
): OverdueChannel[] {
  return candidates.filter((_, i) => results[i] === true);
}

// ======================================================================================
// 显示哪几条
// ======================================================================================

export interface BannerItem {
  readonly key: string;
  readonly kind: "error" | "warning";
  readonly title: Text;
  readonly linkLabel: Text;
  readonly href: string;
}

export const ALERTS_BANNER: Text = { zh: "有未确认的告警", en: "There are unacknowledged alerts" };
export const PAUSED_BANNER: Text = { zh: "自动写平台已暂停", en: "Automatic platform updates are paused" };
export const GO_ALERTS: Text = { zh: "去看告警", en: "View alerts" };
export const GO_MANUAL_CHECK: Text = { zh: "去做人工核对", en: "Go to manual check" };
export const GO_CONNECTIONS: Text = { zh: "去连接页", en: "Go to connections" };

export function overdueBannerText(platform: string): Text {
  const name = platformName(platform);
  return { zh: `${name.zh} 人工核对已逾期`, en: `${name.en} manual check is overdue` };
}

/** 读到的结果里要显示的横条：告警、逾期（每个入口一条）、已暂停；指向这一页的那一条不显示；没有要提醒的为空。 */
export function bannerItems(values: BannerValues, page: PageName): BannerItem[] {
  const hidden = hiddenBanner(page);
  const items: BannerItem[] = [];
  if (values.alerts === true && hidden !== "alerts") {
    items.push({ key: "alerts", kind: "error", title: ALERTS_BANNER, linkLabel: GO_ALERTS, href: alertsHref("unacked") });
  }
  if (values.overdue !== null && hidden !== "manualCheck") {
    for (const channel of values.overdue) {
      items.push({
        key: `overdue-${channel.channelId}`,
        kind: "warning",
        title: overdueBannerText(channel.platform),
        linkLabel: GO_MANUAL_CHECK,
        href: pathFor("manualChecks"),
      });
    }
  }
  if (values.paused === true && hidden !== "writePause") {
    items.push({
      key: "writePause",
      kind: "warning",
      title: PAUSED_BANNER,
      linkLabel: GO_CONNECTIONS,
      href: pathFor("connections"),
    });
  }
  return items;
}

// ======================================================================================
// 发请求：读失败都给 null（不显示），401 照样弹重新登录
// ======================================================================================

export function unackedAlertsPath(): string {
  return `${ALERTS_PATH}?${new URLSearchParams({ acked: "false", limit: "1" }).toString()}`;
}

export function overduePath(channelId: string): string {
  return `${MANUAL_CHECKS_PATH}?${new URLSearchParams({ channel_id: channelId, limit: "1" }).toString()}`;
}

async function readData<T>(path: string, read: (data: unknown) => T | null, options: CallOptions): Promise<T | null> {
  const answer = await request(path, options);
  if (answer.kind === "success") return read(answer.data);
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return null;
}

export async function fetchHasUnackedAlerts(options: CallOptions = {}): Promise<boolean | null> {
  return readData(unackedAlertsPath(), readHasItems, options);
}

/** 先读连接，再给每个人工模式且启用的入口各读一次逾期（V1 两个入口，最多两次）；连接读失败为 null。 */
export async function fetchOverdueChannels(options: CallOptions = {}): Promise<OverdueChannel[] | null> {
  const connections = await fetchConnections(options);
  if (connections.kind !== "ok") return null;
  const candidates = overdueCandidates(connections.connections);
  const results = await Promise.all(
    candidates.map((channel) => readData(overduePath(channel.channelId), readOverdue, options)),
  );
  return overdueChannels(candidates, results);
}

export async function fetchPaused(options: CallOptions = {}): Promise<boolean | null> {
  const result = await fetchWritePause(options);
  return result.kind === "ok" ? result.pause.paused : null;
}
