// 路由表加外壳（docs/ADMIN_FRONTEND.md 第 2.1、3.1、3.3 节）。打开任何页面先读会话：401 去登录页并带 `next`；
// 503、网络错误等不当作没登录，页面先不显示，给“重试”。会话只在 api/session.ts 的内存里。

import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";

import {
  CHECK_FAILED_DETAIL,
  checkSession,
  currentSession,
  dismissRelogin,
  loginNext,
  logout,
  reloginRequested,
  subscribeRelogin,
  subscribeSession,
  type Session,
  type SessionCheck,
} from "./api/session";
import { bannerReadKey } from "./api/banners";
import { clearLeaveGuard, currentLeaveGuard, leaveDialogText, readNextQuery, type LeaveAsk } from "./api/manualEvents";
import { clearStockOpsDrafts } from "./api/stockOps";
import { Banners } from "./components/Banners";
import { Layout, type SignOutError } from "./components/Layout";
import { ReloginDialog } from "./components/ReloginDialog";
import { Notice } from "./components/display";
import { ConfirmDialog } from "./components/form";
import { LangProvider, useLang, type Text } from "./lib/lang";
import { HOME_PATH, createAppHistory, loginHref, resolve, type PageName } from "./lib/router";
import { ALERTS_TITLE, AlertsPage } from "./pages/alerts/AlertsPage";
import { INVARIANTS_TITLE, InvariantsPage } from "./pages/alerts/InvariantsPage";
import { RECONCILIATIONS_TITLE, ReconciliationsPage } from "./pages/alerts/ReconciliationsPage";
import { ALLOCATION_CHANGES_TITLE, AllocationChangesPage } from "./pages/audit/AllocationChangesPage";
import { CATALOG_CHANGES_TITLE, CatalogChangesPage } from "./pages/audit/CatalogChangesPage";
import { LOGIN_ATTEMPTS_TITLE, LoginAttemptsPage } from "./pages/audit/LoginAttemptsPage";
import { PLATFORM_OPS_TITLE, PlatformOpsPage } from "./pages/audit/PlatformOpsPage";
import { IMPORT_TITLE, CatalogImportNewPage } from "./pages/catalog/CatalogImportNewPage";
import { CatalogImportPage } from "./pages/catalog/CatalogImportPage";
import { CATALOG_TITLE, CatalogSearchPage } from "./pages/catalog/CatalogSearchPage";
import { CONNECTIONS_TITLE, ConnectionsPage } from "./pages/connections/ConnectionsPage";
import { PRODUCT_PAGE_TITLE, ProductPage } from "./pages/catalog/ProductPage";
import { SKU_PAGE_TITLE, SkuPage } from "./pages/catalog/SkuPage";
import { LISTINGS_TITLE, ListingsPage } from "./pages/listings/ListingsPage";
import { PLATFORM_MODELS_TITLE, PlatformModelsPage } from "./pages/listings/PlatformModelsPage";
import { COUNT_TITLE, CountPage } from "./pages/counts/CountPage";
import { COUNTS_TITLE, CountNewPage } from "./pages/counts/CountNewPage";
import { LoginFrame, LoginPage } from "./pages/login/LoginPage";
import { MANUAL_CHECKS_TITLE, ManualChecksPage } from "./pages/manualChecks/ManualChecksPage";
import { EVENT_CORRECTION_TITLE, EventCorrectionPage } from "./pages/platformOrders/EventCorrectionPage";
import { PLATFORM_ORDER_TITLE, PlatformOrderPage } from "./pages/platformOrders/PlatformOrderPage";
import { PLATFORM_ORDERS_TITLE, PlatformOrdersPage } from "./pages/platformOrders/PlatformOrdersPage";
import { REGISTER_NEXT_TITLE, RegisterNextPage } from "./pages/platformOrders/RegisterNextPage";
import { REGISTER_TITLE, RegisterPage } from "./pages/platformOrders/RegisterPage";
import { SKU_ALLOCATION_TITLE, SkuAllocationPage } from "./pages/stock/SkuAllocationPage";
import { STOCK_OVERVIEW_TITLE, StockOverviewPage } from "./pages/stock/StockOverviewPage";
import { GO_LIVE_TITLE, GoLivePage } from "./pages/stockImports/GoLivePage";
import { STOCK_IMPORT_TITLE, StockImportNewPage } from "./pages/stockImports/StockImportNewPage";
import { StockImportPage } from "./pages/stockImports/StockImportPage";
import { ADJUSTMENT_TITLE, AdjustmentPage } from "./pages/stockOps/AdjustmentPage";
import { CORRECTION_TITLE, CorrectionPage } from "./pages/stockOps/CorrectionPage";
import { LEDGER_TITLE, LedgerPage } from "./pages/stockOps/LedgerPage";
import { RECEIPT_TITLE, ReceiptPage } from "./pages/stockOps/ReceiptPage";

const CHECKING: Text = { zh: "正在确认登录状态…", en: "Checking your sign-in…" };
const RETRY: Text = { zh: "重试", en: "Retry" };

interface PageContext {
  /** 路径参数（已解码）。 */
  readonly params: Readonly<Record<string, string>>;
  /** 地址栏的查询串（含 `?`，没有为空串）：列表页的筛选条件。 */
  readonly search: string;
  /** 站内跳转（`pushState`）。 */
  readonly navigate: (to: string) => void;
}

interface PageDef {
  readonly title: Text;
  /** 页面自己写标题那一行（见 Layout 的 `ownHeading`）。 */
  readonly ownHeading?: boolean;
  /** 导航里标出的那一项；不给时是页面自己。 */
  readonly nav?: PageName;
  /** 同一路径按查询串换成另一页时的标题与导航（人工登记带 platform_order_row_id 是登记下一步）；不换为 null。 */
  readonly bySearch?: (search: string) => { readonly title: Text; readonly nav: PageName } | null;
  readonly render: (context: PageContext) => ReactNode;
}

/** 已经做好的页面。路由表（lib/router.ts）里别的页面做好之前回总览。 */
const BUILT: Partial<Record<PageName, PageDef>> = {
  stock: {
    title: STOCK_OVERVIEW_TITLE,
    ownHeading: true,
    render: ({ navigate }) => <StockOverviewPage onNavigate={navigate} />,
  },
  stockSku: {
    title: SKU_ALLOCATION_TITLE,
    ownHeading: true,
    nav: "stock",
    render: ({ params, navigate }) => {
      const skuId = params.sku_id ?? "";
      // 换了 SKU 就换一份页面状态（表单、提交键与两块列表）。
      return <SkuAllocationPage key={skuId} skuId={skuId} onNavigate={navigate} />;
    },
  },
  catalog: {
    title: CATALOG_TITLE,
    ownHeading: true,
    render: ({ search, navigate }) => <CatalogSearchPage search={search} onNavigate={navigate} />,
  },
  catalogProduct: {
    title: PRODUCT_PAGE_TITLE,
    ownHeading: true,
    nav: "catalog",
    render: ({ params, navigate }) => {
      const productId = params.product_id ?? "";
      // 换了商品就换一份页面状态（三个表单与三个提交键）。
      return <ProductPage key={productId} productId={productId} onNavigate={navigate} />;
    },
  },
  catalogSku: {
    title: SKU_PAGE_TITLE,
    ownHeading: true,
    nav: "catalog",
    render: ({ params, navigate }) => {
      const skuId = params.sku_id ?? "";
      // 换了 SKU 就换一份页面状态（表单与两个提交键）。
      return <SkuPage key={skuId} skuId={skuId} onNavigate={navigate} />;
    },
  },
  catalogImportNew: {
    title: IMPORT_TITLE,
    ownHeading: true,
    render: ({ navigate }) => <CatalogImportNewPage onNavigate={navigate} />,
  },
  catalogImport: {
    title: IMPORT_TITLE,
    ownHeading: true,
    nav: "catalogImportNew",
    render: ({ params, navigate }) => {
      const importId = params.import_id ?? "";
      // 换了导入就换一份页面状态（读到的内容、确认的提交键与筛选）。
      return <CatalogImportPage key={importId} importId={importId} onNavigate={navigate} />;
    },
  },
  listings: {
    title: LISTINGS_TITLE,
    ownHeading: true,
    render: ({ search, navigate }) => <ListingsPage search={search} onNavigate={navigate} />,
  },
  listingsFromPlatform: {
    title: PLATFORM_MODELS_TITLE,
    ownHeading: true,
    nav: "listings",
    // 换平台不换页面状态：页面自己清掉读到的列表；读到的只在这一份页面状态里，刷新就没了。
    render: ({ search, navigate }) => <PlatformModelsPage search={search} onNavigate={navigate} />,
  },
  goLive: {
    title: GO_LIVE_TITLE,
    ownHeading: true,
    render: ({ navigate }) => <GoLivePage onNavigate={navigate} />,
  },
  stockImportNew: {
    title: STOCK_IMPORT_TITLE,
    ownHeading: true,
    nav: "goLive",
    render: ({ navigate }) => <StockImportNewPage onNavigate={navigate} />,
  },
  stockImport: {
    title: STOCK_IMPORT_TITLE,
    ownHeading: true,
    nav: "goLive",
    render: ({ params, navigate }) => {
      const importId = params.import_id ?? "";
      // 换了导入就换一份页面状态（读到的内容、编码、确认的提交键与筛选）。
      return <StockImportPage key={importId} importId={importId} onNavigate={navigate} />;
    },
  },
  receiptNew: {
    title: RECEIPT_TITLE,
    ownHeading: true,
    render: ({ navigate }) => <ReceiptPage onNavigate={navigate} />,
  },
  adjustmentNew: {
    title: ADJUSTMENT_TITLE,
    ownHeading: true,
    render: ({ navigate }) => <AdjustmentPage onNavigate={navigate} />,
  },
  countNew: {
    title: COUNTS_TITLE,
    ownHeading: true,
    // 换筛选不换页面状态：填的备注与提交键留着，列表自己回到第一页。
    render: ({ search, navigate }) => <CountNewPage search={search} onNavigate={navigate} />,
  },
  count: {
    title: COUNT_TITLE,
    ownHeading: true,
    nav: "countNew",
    render: ({ params, navigate }) => {
      const countId = params.count_id ?? "";
      // 换了盘点单就换一份页面状态（读到的内容、填的行与提交键）。
      return <CountPage key={countId} countId={countId} onNavigate={navigate} />;
    },
  },
  platformOrders: {
    title: PLATFORM_ORDERS_TITLE,
    ownHeading: true,
    // 换筛选不换页面状态：列表自己回到第一页（换 key）。
    render: ({ search, navigate }) => <PlatformOrdersPage search={search} onNavigate={navigate} />,
  },
  platformOrderRegister: {
    title: REGISTER_TITLE,
    ownHeading: true,
    // 带合格的 platform_order_row_id 是登记下一步（导航标平台订单）；不合格的当作没有，显示原来的登记页。
    bySearch: (search) =>
      readNextQuery(search) === null ? null : { title: REGISTER_NEXT_TITLE, nav: "platformOrders" },
    // 草稿只在这一份页面状态里：离开（含浏览器后退）就丢掉。换了订单就换一份页面状态。
    render: ({ search, navigate }) => {
      const rowId = readNextQuery(search);
      if (rowId === null) return <RegisterPage onNavigate={navigate} />;
      return <RegisterNextPage key={rowId} platformOrderRowId={rowId} onNavigate={navigate} />;
    },
  },
  platformOrder: {
    title: PLATFORM_ORDER_TITLE,
    ownHeading: true,
    nav: "platformOrders",
    render: ({ params, navigate }) => {
      const rowId = params.platform_order_row_id ?? "";
      // 换了订单就换一份页面状态（读到的内容与编码）。
      return <PlatformOrderPage key={rowId} platformOrderRowId={rowId} onNavigate={navigate} />;
    },
  },
  platformOrderCorrectionNew: {
    title: EVENT_CORRECTION_TITLE,
    ownHeading: true,
    nav: "platformOrders",
    // 草稿只在这一份页面状态里：离开（含浏览器后退）就丢掉。换了订单或要改正的那一条就换一份页面状态。
    render: ({ params, search, navigate }) => {
      const rowId = params.platform_order_row_id ?? "";
      return (
        <EventCorrectionPage key={`${rowId}${search}`} platformOrderRowId={rowId} search={search} onNavigate={navigate} />
      );
    },
  },
  manualChecks: {
    title: MANUAL_CHECKS_TITLE,
    ownHeading: true,
    render: ({ navigate }) => <ManualChecksPage onNavigate={navigate} />,
  },
  connections: {
    title: CONNECTIONS_TITLE,
    ownHeading: true,
    // 从平台授权回来带的 oauth 由页面自己读、显示后去掉。
    render: ({ navigate }) => <ConnectionsPage onNavigate={navigate} />,
  },
  alerts: {
    title: ALERTS_TITLE,
    // 换标签不换页面状态：确认中的行与记决定的表单留着，列表自己回到第一页。
    render: ({ search, navigate }) => <AlertsPage search={search} onNavigate={navigate} />,
  },
  reconciliations: {
    title: RECONCILIATIONS_TITLE,
    ownHeading: true,
    render: ({ navigate }) => <ReconciliationsPage onNavigate={navigate} />,
  },
  invariants: {
    title: INVARIANTS_TITLE,
    ownHeading: true,
    render: ({ navigate }) => <InvariantsPage onNavigate={navigate} />,
  },
  auditLedger: {
    title: LEDGER_TITLE,
    ownHeading: true,
    // 换了筛选条件（含更正后回来）就换一份页面状态：不留旧内容，起点重新算。
    render: ({ search, navigate }) => <LedgerPage key={search} search={search} onNavigate={navigate} />,
  },
  auditCatalogChanges: {
    title: CATALOG_CHANGES_TITLE,
    ownHeading: true,
    nav: "auditLedger",
    // 换了筛选就换一份页面状态：不留旧内容，回到第一页。
    render: ({ search, navigate }) => <CatalogChangesPage key={search} search={search} onNavigate={navigate} />,
  },
  auditAllocationChanges: {
    title: ALLOCATION_CHANGES_TITLE,
    ownHeading: true,
    nav: "auditLedger",
    render: ({ search, navigate }) => <AllocationChangesPage key={search} search={search} onNavigate={navigate} />,
  },
  auditPlatformOps: {
    title: PLATFORM_OPS_TITLE,
    ownHeading: true,
    nav: "auditLedger",
    // 换了做了什么就换一份页面状态：不留旧内容，回到第一页。
    render: ({ search, navigate }) => <PlatformOpsPage key={search} search={search} onNavigate={navigate} />,
  },
  auditLogins: {
    title: LOGIN_ATTEMPTS_TITLE,
    ownHeading: true,
    nav: "auditLedger",
    // 换了结果就换一份页面状态：不留旧内容，回到第一页。
    render: ({ search, navigate }) => <LoginAttemptsPage key={search} search={search} onNavigate={navigate} />,
  },
  correctionNew: {
    title: CORRECTION_TITLE,
    ownHeading: true,
    nav: "auditLedger",
    // 换了要更正的那一条就换一份页面状态（表单与提交键）。
    render: ({ search, navigate }) => <CorrectionPage key={search} search={search} onNavigate={navigate} />,
  },
};

type CheckState =
  | { readonly kind: "checking" }
  | { readonly kind: "done" }
  | { readonly kind: "failed"; readonly text: Text; readonly requestId: string | null };

function checkState(check: SessionCheck): CheckState {
  return check.kind === "failed" ? check : { kind: "done" };
}

type View =
  | { readonly kind: "checking" }
  | { readonly kind: "checkFailed"; readonly text: Text; readonly requestId: string | null }
  /** `replaceState` 换到 `to`。 */
  | { readonly kind: "redirect"; readonly to: string }
  | { readonly kind: "login"; readonly next: string }
  | {
      readonly kind: "page";
      readonly session: Session;
      readonly page: PageName;
      readonly params: Readonly<Record<string, string>>;
      readonly def: PageDef;
    };

function decide(check: CheckState, session: Session | null, pathname: string, search: string): View {
  if (check.kind === "checking") return check;
  if (check.kind === "failed") return { kind: "checkFailed", text: check.text, requestId: check.requestId };
  const route = resolve(pathname);
  if (route.kind === "redirect") return route;
  if (route.page === "login") {
    const next = loginNext(new URLSearchParams(search).get("next"));
    return session === null ? { kind: "login", next } : { kind: "redirect", to: next };
  }
  if (session === null) return { kind: "redirect", to: loginHref(pathname + search) };
  const def = BUILT[route.page];
  return def === undefined
    ? { kind: "redirect", to: HOME_PATH }
    : { kind: "page", session, page: route.page, params: route.params, def };
}

function readHref(): string {
  return window.location.pathname + window.location.search;
}

function splitHref(href: string): { pathname: string; search: string } {
  const at = href.indexOf("?");
  return at < 0 ? { pathname: href, search: "" } : { pathname: href.slice(0, at), search: href.slice(at) };
}

function Root() {
  const { t } = useLang();
  const [appHistory] = useState(() => createAppHistory());
  const subscribeHistory = useCallback((listener: () => void) => appHistory.subscribe(listener), [appHistory]);
  const href = useSyncExternalStore(subscribeHistory, readHref);
  const session = useSyncExternalStore(subscribeSession, currentSession);
  const relogin = useSyncExternalStore(subscribeRelogin, reloginRequested);
  const [check, setCheck] = useState<CheckState>({ kind: "checking" });
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<SignOutError | null>(null);
  // 人工登记没登记完时点了站内跳转：先问离开这一页。
  const [leaving, setLeaving] = useState<{ readonly to: string; readonly ask: LeaveAsk } | null>(null);

  useEffect(() => {
    let live = true;
    void checkSession().then((result) => {
      if (live) setCheck(checkState(result));
    });
    return () => {
      live = false;
    };
  }, []);

  const { pathname, search } = splitHref(href);
  const view = decide(check, session, pathname, search);
  const redirectTo = view.kind === "redirect" ? view.to : null;

  useEffect(() => {
    if (redirectTo !== null) appHistory.navigate(redirectTo, { replace: true });
  }, [appHistory, redirectTo]);

  function retryCheck() {
    setCheck({ kind: "checking" });
    void checkSession().then((result) => setCheck(checkState(result)));
  }

  function go(to: string) {
    setSignOutError(null);
    appHistory.navigate(to);
  }

  /** 站内跳转：人工登记页记着要问时先弹离开这一页（api/manualEvents.ts）。 */
  function navigate(to: string) {
    const ask = currentLeaveGuard();
    if (ask !== null) {
      setLeaving({ to, ask });
      return;
    }
    go(to);
  }

  function leave() {
    if (leaving === null) return;
    const { to } = leaving;
    setLeaving(null);
    clearLeaveGuard();
    go(to);
  }

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    const result = await logout();
    setSigningOut(false);
    switch (result.kind) {
      case "signedOut":
        // 内存已清空：路由随之去登录页，页面数据随页面一起卸掉；收货与不可售与报损留下的表单也清掉。
        clearStockOpsDrafts();
        dismissRelogin();
        // 退出登录不问离开这一页；人工登记页卸载时自己清掉标记。
        setLeaving(null);
        return;
      case "switched":
        // 重载丢弃表单：不再弹关闭、刷新前的提示。
        clearLeaveGuard();
        window.location.reload();
        return;
      case "failed":
        setSignOutError({ title: result.text, requestId: result.requestId });
        return;
    }
  }

  function reloginDone(outcome: "same" | "switched") {
    if (outcome === "same") {
      dismissRelogin();
    } else {
      // 换了别的账号：重载当前路径、丢弃表单，不以另一个人的身份重发。
      clearLeaveGuard();
      window.location.reload();
    }
  }

  switch (view.kind) {
    case "checking":
      return (
        <LoginFrame>
          <div className="session-checking" role="status">
            {t(CHECKING)}
          </div>
        </LoginFrame>
      );
    case "checkFailed":
      return (
        <LoginFrame>
          <Notice
            kind="error"
            title={t(view.text)}
            detail={t(CHECK_FAILED_DETAIL)}
            requestId={view.requestId}
            action={{ label: t(RETRY), onClick: retryCheck }}
          />
        </LoginFrame>
      );
    case "redirect":
      return null;
    case "login": {
      const next = view.next;
      return <LoginPage onSignedIn={() => appHistory.navigate(next, { replace: true })} />;
    }
    case "page": {
      const leaveText = leaving === null ? null : leaveDialogText(leaving.ask);
      const shown = view.def.bySearch?.(search) ?? view.def;
      // 横条（第 2.1 节）：已登录才到这里；换了路径就换一份、读一次，只换查询串不重读。
      const bannerKey = bannerReadKey(true, view.page, pathname);
      return (
        <>
          <Layout
            session={view.session}
            current={shown.nav ?? view.page}
            title={t(shown.title)}
            ownHeading={view.def.ownHeading}
            onNavigate={navigate}
            onSignOut={() => void signOut()}
            signingOut={signingOut}
            signOutError={signOutError}
            banners={
              bannerKey === null ? undefined : <Banners key={bannerKey} page={view.page} onNavigate={navigate} />
            }
          >
            {view.def.render({ params: view.params, search, navigate })}
          </Layout>
          <ReloginDialog
            open={relogin}
            username={view.session.username}
            onSignedIn={reloginDone}
            onDismiss={dismissRelogin}
          />
          <ConfirmDialog
            open={leaveText !== null}
            title={leaveText === null ? "" : t(leaveText.title)}
            body={leaveText === null ? undefined : <p>{t(leaveText.body)}</p>}
            confirmLabel={leaveText === null ? "" : t(leaveText.leave)}
            cancelLabel={leaveText === null ? "" : t(leaveText.stay)}
            onConfirm={leave}
            onCancel={() => setLeaving(null)}
          />
        </>
      );
    }
  }
}

export default function App() {
  return (
    <LangProvider>
      <Root />
    </LangProvider>
  );
}
