// 自写路由（docs/ADMIN_FRONTEND.md 第 1.1、2.1、3.1 节）：`history.pushState` 与 `popstate`，
// 一张路径模式 → 页面的表，都在 `/admin/` 下。页面组件由 App 按页面名接上。

export const ADMIN_PREFIX = "/admin/";
/** `/admin/`、未知路径与不合格的 `next` 都回这里。 */
export const HOME_PATH = "/admin/stock";
export const LOGIN_PATH = "/admin/login";

/** 页面名 → 路径模式（`/admin/` 之后；`:名字` 是路径参数）。查询串里的参数由页面自己读。 */
export const PAGES = {
  login: "login",
  stock: "stock",
  stockSku: "stock/:sku_id",
  catalog: "catalog",
  catalogProduct: "catalog/products/:product_id",
  catalogSku: "catalog/skus/:sku_id",
  catalogImportNew: "catalog/imports/new",
  catalogImport: "catalog/imports/:import_id",
  listings: "listings",
  listingsFromPlatform: "listings/from-platform",
  stockImportNew: "stock-imports/new",
  stockImport: "stock-imports/:import_id",
  goLive: "go-live",
  receiptNew: "receipts/new",
  adjustmentNew: "adjustments/new",
  correctionNew: "corrections/new",
  countNew: "counts/new",
  count: "counts/:count_id",
  platformOrders: "platform-orders",
  platformOrderRegister: "platform-orders/register",
  platformOrder: "platform-orders/:platform_order_row_id",
  platformOrderCorrectionNew: "platform-orders/:platform_order_row_id/corrections/new",
  manualChecks: "manual-checks",
  connections: "connections",
  alerts: "alerts",
  reconciliations: "reconciliations",
  invariants: "invariants",
  auditLedger: "audit/ledger",
  auditCatalogChanges: "audit/catalog-changes",
  auditAllocationChanges: "audit/allocation-changes",
  auditPlatformOps: "audit/platform-ops",
  auditLogins: "audit/logins",
} as const;

export type PageName = keyof typeof PAGES;

export type Resolved =
  | { kind: "page"; page: PageName; params: Record<string, string> }
  /** 页面用 `replaceState` 换到 `to`，不留历史。 */
  | { kind: "redirect"; to: string };

/** 一个路径模式与 `/admin/` 之后的各段比；对上时给出路径参数（已解码）。 */
export function matchPattern(pattern: string, segments: readonly string[]): Record<string, string> | null {
  const parts = pattern.split("/");
  if (parts.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (const [i, part] of parts.entries()) {
    const segment = segments[i] ?? "";
    if (part.startsWith(":")) {
      if (segment === "") return null;
      let value: string;
      try {
        value = decodeURIComponent(segment);
      } catch {
        return null;
      }
      params[part.slice(1)] = value;
    } else if (part !== segment) {
      return null;
    }
  }
  return params;
}

// 固定段比参数段优先：`catalog/imports/new` 不当成 `import_id` 为 `new`。
function specificity(pattern: string): string {
  return pattern
    .split("/")
    .map((part) => (part.startsWith(":") ? "0" : "1"))
    .join("");
}

const ORDERED = (Object.entries(PAGES) as [PageName, string][]).sort(([, a], [, b]) =>
  specificity(b).localeCompare(specificity(a)),
);

/** 地址栏的路径 → 页面；`/admin/` 与未知路径回总览。末尾多一个斜杠照认。 */
export function resolve(pathname: string): Resolved {
  if (!pathname.startsWith(ADMIN_PREFIX)) return { kind: "redirect", to: HOME_PATH };
  let rest = pathname.slice(ADMIN_PREFIX.length);
  if (rest.endsWith("/")) rest = rest.slice(0, -1);
  if (rest === "") return { kind: "redirect", to: HOME_PATH };
  const segments = rest.split("/");
  for (const [page, pattern] of ORDERED) {
    const params = matchPattern(pattern, segments);
    if (params !== null) return { kind: "page", page, params };
  }
  return { kind: "redirect", to: HOME_PATH };
}

/** 拼一个页面的路径；路径参数经 `encodeURIComponent`。缺参数是页面缺陷，直接抛出。 */
export function pathFor(page: PageName, params: Record<string, string> = {}): string {
  const parts = PAGES[page].split("/").map((part) => {
    if (!part.startsWith(":")) return part;
    const value = params[part.slice(1)];
    if (value === undefined || value === "") throw new Error(`${page} 缺路径参数 ${part.slice(1)}`);
    return encodeURIComponent(value);
  });
  return ADMIN_PREFIX + parts.join("/");
}

// 只用来把 `next` 当成同源路径解析；不会发出请求。
const PROBE_ORIGIN = "https://admin.invalid";

/**
 * 登录后回哪里（第 3.1 节，防开放跳转）：`next` 只接受以 `/admin/` 开头、不以 `//` 开头的路径，否则回 `/admin/stock`。
 * 另外拒绝反斜杠与控制字符，并且解析（含 `..`）之后仍须同源、仍在 `/admin/` 下；回登录页本身也改回总览。
 */
export function safeNext(next: string | null | undefined): string {
  if (typeof next !== "string") return HOME_PATH;
  if (!next.startsWith(ADMIN_PREFIX) || next.startsWith("//")) return HOME_PATH;
  for (const ch of next) {
    const code = ch.charCodeAt(0);
    if (ch === "\\" || code < 0x20 || code === 0x7f) return HOME_PATH;
  }
  let url: URL;
  try {
    url = new URL(next, PROBE_ORIGIN);
  } catch {
    return HOME_PATH;
  }
  if (url.origin !== PROBE_ORIGIN) return HOME_PATH;
  if (!url.pathname.startsWith(ADMIN_PREFIX) || url.pathname.startsWith("//")) return HOME_PATH;
  if (url.pathname === LOGIN_PATH || url.pathname === `${LOGIN_PATH}/`) return HOME_PATH;
  return url.pathname + url.search + url.hash;
}

/** 去登录页，带上当前路径作 `next`。 */
export function loginHref(current: string): string {
  return `${LOGIN_PATH}?${new URLSearchParams({ next: current }).toString()}`;
}

/** 路由用到的那一点 `window`；测试传假的。 */
export interface RouterWindow {
  readonly location: { readonly pathname: string; readonly search: string };
  readonly history: {
    pushState(data: unknown, unused: string, url: string): void;
    replaceState(data: unknown, unused: string, url: string): void;
  };
  addEventListener(type: "popstate", listener: () => void): void;
  removeEventListener(type: "popstate", listener: () => void): void;
}

export interface RouteLocation {
  pathname: string;
  search: string;
}

export interface AppHistory {
  /** 当前地址。 */
  current(): RouteLocation;
  /** 站内跳转：`pushState`（`replace` 时 `replaceState`），再通知订阅者。`to` 必须在 `/admin/` 下。 */
  navigate(to: string, options?: { replace?: boolean }): void;
  /** 地址变了（站内跳转或浏览器前进后退）时调用 `listener`；返回取消订阅。 */
  subscribe(listener: (location: RouteLocation) => void): () => void;
}

export function createAppHistory(win: RouterWindow = window): AppHistory {
  const listeners = new Set<(location: RouteLocation) => void>();
  const current = (): RouteLocation => ({ pathname: win.location.pathname, search: win.location.search });
  const notify = () => {
    const location = current();
    for (const listener of listeners) listener(location);
  };

  return {
    current,
    navigate(to, options = {}) {
      if (!to.startsWith(ADMIN_PREFIX) || to.startsWith("//")) {
        throw new Error(`站内跳转只去 ${ADMIN_PREFIX} 下：${to}`);
      }
      if (options.replace === true) {
        win.history.replaceState(null, "", to);
      } else {
        win.history.pushState(null, "", to);
      }
      notify();
    },
    subscribe(listener) {
      if (listeners.size === 0) win.addEventListener("popstate", notify);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) win.removeEventListener("popstate", notify);
      };
    },
  };
}
