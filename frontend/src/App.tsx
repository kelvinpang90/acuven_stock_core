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
import { Layout, type SignOutError } from "./components/Layout";
import { ReloginDialog } from "./components/ReloginDialog";
import { Notice } from "./components/display";
import { LangProvider, useLang, type Text } from "./lib/lang";
import { HOME_PATH, createAppHistory, loginHref, resolve, type PageName } from "./lib/router";
import { LoginFrame, LoginPage } from "./pages/login/LoginPage";

const CHECKING: Text = { zh: "正在确认登录状态…", en: "Checking your sign-in…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const NOT_BUILT: Text = { zh: "这一页还在建设中。", en: "This page is not built yet." };

/** 总览的占位，等总览页的任务换掉。 */
function Placeholder() {
  const { t } = useLang();
  return <div className="placeholder-card">{t(NOT_BUILT)}</div>;
}

interface PageDef {
  readonly title: Text;
  readonly render: () => ReactNode;
}

/** 已经做好的页面。路由表（lib/router.ts）里别的页面做好之前回总览。 */
const BUILT: Partial<Record<PageName, PageDef>> = {
  stock: { title: { zh: "库存总览", en: "Stock overview" }, render: () => <Placeholder /> },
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
  | { readonly kind: "page"; readonly session: Session; readonly page: PageName; readonly def: PageDef };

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
  return def === undefined ? { kind: "redirect", to: HOME_PATH } : { kind: "page", session, page: route.page, def };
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

  function navigate(to: string) {
    setSignOutError(null);
    appHistory.navigate(to);
  }

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    const result = await logout();
    setSigningOut(false);
    switch (result.kind) {
      case "signedOut":
        // 内存已清空：路由随之去登录页，页面数据随页面一起卸掉。
        dismissRelogin();
        return;
      case "switched":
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
    case "page":
      return (
        <>
          <Layout
            session={view.session}
            current={view.page}
            title={t(view.def.title)}
            onNavigate={navigate}
            onSignOut={() => void signOut()}
            signingOut={signingOut}
            signOutError={signOutError}
          >
            {view.def.render()}
          </Layout>
          <ReloginDialog
            open={relogin}
            username={view.session.username}
            onSignedIn={reloginDone}
            onDismiss={dismissRelogin}
          />
        </>
      );
  }
}

export default function App() {
  return (
    <LangProvider>
      <Root />
    </LangProvider>
  );
}
