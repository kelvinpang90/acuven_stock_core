// 登录后的外壳（docs/ADMIN_FRONTEND.md 第 1.3、2.1、3.3、4.7 节）：左侧导航、顶栏、横幅区；手机上导航与账号收进菜单。
// 外观照 docs/design/admin-login-shell/ 的 Shell、ShellPhone、MenuPhone、Expiring、ExpiringPhone，导航分组与横幅照 ShellFull；
// 样式在 styles.css。

import { createContext, useContext, useId, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";

import { SIGN_OUT_FAILED_DETAIL, expiryText, expiryWarning, isExpiring, type Session } from "../api/session";
import { otherLang, useLang, type Lang, type Text } from "../lib/lang";
import { pathFor, type PageName } from "../lib/router";
import { Notice } from "./display";

export const BRAND = "Acuven Stock Core";

// 按钮上写的是另一种语言自己的名字，不翻译。
const LANG_NAME: Readonly<Record<Lang, string>> = { zh: "中文", en: "English" };
const LANG_ATTR: Readonly<Record<Lang, string>> = { zh: "zh-CN", en: "en" };

/** 切换语言（第 4.7 节）：只换文字，填的内容不变，不发请求。 */
export function LangButton({ className }: { readonly className: string }) {
  const { lang, switchLang } = useLang();
  const other = otherLang(lang);
  return (
    <button type="button" className={className} lang={LANG_ATTR[other]} onClick={switchLang}>
      {LANG_NAME[other]}
    </button>
  );
}

export interface NavItem {
  readonly page: PageName;
  readonly label: Text;
}

export interface NavGroup {
  readonly label: Text;
  readonly items: readonly NavItem[];
}

/** 只列已有的页面；分组照第 2.1 节，后面的页面任务往这里加。总览一项是库存总览页（`/admin/stock`）。 */
export const NAV: readonly NavGroup[] = [
  {
    label: { zh: "总览", en: "Overview" },
    items: [{ page: "stock", label: { zh: "库存总览", en: "Stock overview" } }],
  },
  {
    label: { zh: "目录", en: "Catalog" },
    items: [
      { page: "catalog", label: { zh: "商品与 SKU", en: "Products and SKUs" } },
      // 选文件页与一次导入的页都标这一项。
      { page: "catalogImportNew", label: { zh: "目录导入", en: "Catalog import" } },
      { page: "listings", label: { zh: "平台商品", en: "Platform listings" } },
    ],
  },
  {
    label: { zh: "库存", en: "Stock" },
    items: [
      // 上线切换页；导入期初的选文件页与一次导入的页也标这一项。
      { page: "goLive", label: { zh: "期初与上线切换", en: "Opening and go-live" } },
      { page: "receiptNew", label: { zh: "收货", en: "Receiving" } },
      { page: "adjustmentNew", label: { zh: "不可售与报损", en: "Unavailable stock" } },
      // 盘点首页；一张盘点单的页也标这一项。
      { page: "countNew", label: { zh: "盘点", en: "Stock count" } },
    ],
  },
  {
    label: { zh: "平台订单", en: "Platform orders" },
    items: [
      // 列表页；一张平台订单的页也标这一项。
      { page: "platformOrders", label: { zh: "平台订单", en: "Platform orders" } },
      { page: "platformOrderRegister", label: { zh: "人工登记", en: "Manual entry" } },
      { page: "manualChecks", label: { zh: "人工核对", en: "Manual check" } },
    ],
  },
  {
    label: { zh: "平台", en: "Platforms" },
    items: [
      { page: "connections", label: { zh: "连接", en: "Connections" } },
      { page: "alerts", label: { zh: "告警", en: "Alerts" } },
      { page: "reconciliations", label: { zh: "对账", en: "Reconciliation" } },
      { page: "invariants", label: { zh: "不变量自查", en: "Invariant checks" } },
    ],
  },
  {
    label: { zh: "审计", en: "Audit" },
    // 流水页；更正页也标这一项。
    items: [{ page: "auditLedger", label: { zh: "审计记录", en: "Audit log" } }],
  },
];

const NavigateContext = createContext<((to: string) => void) | null>(null);

/**
 * 外壳里的站内跳转（同 Layout 的 `onNavigate`，人工登记没登记完时先问）：给不经页面传 `onNavigate` 的小组件用，
 * 例如盘点页上点数之前的提示。外壳之外用为页面缺陷，直接抛出。
 */
export function useShellNavigate(): (to: string) => void {
  const navigate = useContext(NavigateContext);
  if (navigate === null) {
    throw new Error("useShellNavigate 要在 Layout 里面用");
  }
  return navigate;
}

const MAIN_NAV: Text = { zh: "主导航", en: "Main navigation" };
const MENU: Text = { zh: "菜单", en: "Menu" };
const CLOSE_MENU: Text = { zh: "收起", en: "Close" };
const SIGN_OUT: Text = { zh: "退出", en: "Sign out" };

/** 带修饰键或不是左键的点击交给浏览器（新标签页打开等）。 */
function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

// 到期提示只看浏览器时钟（第 4.4 节）；每 15 秒看一次就够。
const CLOCK_TICK_MS = 15_000;

function subscribeClock(listener: () => void): () => void {
  const timer = setInterval(listener, CLOCK_TICK_MS);
  return () => {
    clearInterval(timer);
  };
}

function readNow(): number {
  return Date.now();
}

function useExpiring(expiresAt: string): boolean {
  return useSyncExternalStore(subscribeClock, () => isExpiring(expiresAt, readNow()));
}

export interface BannerProps {
  readonly kind: "error" | "warning";
  readonly title: string;
  readonly linkLabel: string;
  /** 站内路径，例如告警页。 */
  readonly href: string;
  readonly onNavigate: (to: string) => void;
}

/** 横幅区的一条（第 2.1 节）：提示条加一个去处理的链接。内容由后面的页面任务给。 */
export function Banner({ kind, title, linkLabel, href, onNavigate }: BannerProps) {
  return (
    <div className={`notice notice-${kind}`} role="status">
      <div className="notice-body">
        <div className="notice-title">{title}</div>
      </div>
      <a
        className="banner-link"
        href={href}
        onClick={(event) => {
          if (!isPlainClick(event)) return;
          event.preventDefault();
          onNavigate(href);
        }}
      >
        {linkLabel}
      </a>
    </div>
  );
}

export interface SignOutError {
  readonly title: Text;
  readonly requestId: string | null;
}

export interface LayoutProps {
  readonly session: Session;
  /** 当前页面，导航里标出来。 */
  readonly current: PageName;
  readonly title: string;
  /** 页面自己写标题那一行（标题旁边还有读取时间与按钮，例如库存总览）：外壳不再写 `<h1>`。 */
  readonly ownHeading?: boolean | undefined;
  /** 站内跳转（`pushState`）。 */
  readonly onNavigate: (to: string) => void;
  readonly onSignOut: () => void;
  readonly signingOut: boolean;
  /** 退出没成功（503、网络错误等）：留在原页显示，可以再点。 */
  readonly signOutError: SignOutError | null;
  /** 横幅区：每次切换页面时由页面刷新，不轮询。 */
  readonly banners?: ReactNode;
  readonly children: ReactNode;
}

export function Layout({
  session,
  current,
  title,
  ownHeading,
  onNavigate,
  onSignOut,
  signingOut,
  signOutError,
  banners,
  children,
}: LayoutProps) {
  const { t } = useLang();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuId = useId();
  const expiring = useExpiring(session.expiresAt);
  const warning = expiryWarning(session.expiresAt);
  const expiry = t(expiryText(session.expiresAt));

  function signOut() {
    // 手机上菜单盖住了页面，收起来才看得到退出失败的提示。
    setMenuOpen(false);
    onSignOut();
  }

  const nav = (
    <nav className="nav" aria-label={t(MAIN_NAV)}>
      {NAV.map((group) => (
        <div className="nav-group" key={group.label.en}>
          <div className="nav-group-label">{t(group.label)}</div>
          {group.items.map((item) => {
            const href = pathFor(item.page);
            return (
              <a
                key={item.page}
                className="nav-link"
                href={href}
                aria-current={item.page === current ? "page" : undefined}
                onClick={(event) => {
                  if (!isPlainClick(event)) return;
                  event.preventDefault();
                  setMenuOpen(false);
                  onNavigate(href);
                }}
              >
                {t(item.label)}
              </a>
            );
          })}
        </div>
      ))}
    </nav>
  );

  const classes = ["shell", expiring ? "shell-expiring" : null, menuOpen ? "shell-menu-open" : null]
    .filter((x) => x !== null)
    .join(" ");

  return (
    <div className={classes}>
      <header className="shell-header">
        <div className="shell-bar">
          <div className="brand">{BRAND}</div>
          <div className="shell-expiry">{expiring ? t(warning.lead) + t(warning.tail) : expiry}</div>
          <div className="shell-user">{session.username}</div>
          <LangButton className="bar-button shell-wide" />
          <button type="button" className="bar-button shell-wide" disabled={signingOut} onClick={signOut}>
            {t(SIGN_OUT)}
          </button>
          <button
            type="button"
            className="shell-menu-button"
            aria-expanded={menuOpen}
            aria-controls={menuId}
            onClick={() => setMenuOpen((open) => !open)}
          >
            {t(menuOpen ? CLOSE_MENU : MENU)}
          </button>
        </div>
        {expiring && (
          <div className="shell-expiry-phone">
            {t(warning.lead)}
            <span className="nowrap-chunk">{t(warning.tail)}</span>
          </div>
        )}
      </header>

      {menuOpen && (
        <div className="shell-menu" id={menuId}>
          <div className="shell-menu-account">
            <div>
              <div className="shell-menu-user">{session.username}</div>
              <div className="shell-menu-expiry">{expiry}</div>
            </div>
            <div className="shell-menu-actions">
              <LangButton className="btn" />
              <button type="button" className="btn" disabled={signingOut} onClick={signOut}>
                {t(SIGN_OUT)}
              </button>
            </div>
          </div>
          <div className="shell-menu-nav">{nav}</div>
        </div>
      )}

      <div className="shell-body">
        <aside className="shell-side">{nav}</aside>
        <main className="shell-main">
          {signOutError !== null && (
            <Notice
              kind="error"
              title={t(signOutError.title)}
              detail={t(SIGN_OUT_FAILED_DETAIL)}
              requestId={signOutError.requestId}
            />
          )}
          {banners !== undefined && banners !== null && <div className="banner-area">{banners}</div>}
          {ownHeading !== true && <h1 className="page-title">{title}</h1>}
          <NavigateContext value={onNavigate}>{children}</NavigateContext>
        </main>
      </div>
    </div>
  );
}
