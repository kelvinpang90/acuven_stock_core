// 连接（/admin/connections；docs/ADMIN_FRONTEND.md 第 2.2 节“连接”一行；PLATFORM_CHANNELS 第 2 节）：上面一句说明，
// 从平台授权回来（?oauth=authorized|failed|expired）的提示，下面每个平台入口一张卡片（ConnectionCard.tsx），桌面两张并排，
// 手机上下排。读 GET connections（不分页）；读失败给重试，不留旧数据。切换模式成功的提示写在卡片上面，切到自动之后右边给去对账。
// 判断都在 api/connections.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 Connections、ConnectionsPhone 与 ConnectionStates 里授权回来、读取与
// 切到自动之后的几格；样式在 styles.css。卡片下面是自动写平台一块（../ops/WritePauseCard.tsx，自己读、自己重试），
// 一个平台入口都没有时不显示。

import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import {
  NO_CHANNELS,
  OAUTH_NOTICES,
  fetchConnections,
  putSwitched,
  readOauthReturn,
  replaceConnection,
  type Connection,
  type ConnectionsResult,
  type ModeSwitched,
  type OauthResult,
} from "../../api/connections";
import { GO_RECONCILE, reconciliationsHref, showReconcileLink } from "../../api/platformChecks";
import { REPLAYED_TEXT } from "../../api/stock";
import { showWritePauseCard } from "../../api/writePause";
import { Notice } from "../../components/display";
import { useLang, type Text } from "../../lib/lang";
import { LinkNotice } from "../catalog/SkuPage";
import { WritePauseCard } from "../ops/WritePauseCard";
import { ConnectionCard } from "./ConnectionCard";

export const CONNECTIONS_TITLE: Text = { zh: "连接", en: "Connections" };

const INTRO: Text = {
  zh: "两个平台的店接上了没有、订单和库存是自动走还是人工登记。",
  en: "Whether each platform shop is connected, and whether orders and stock run automatically or are entered by hand.",
};
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };

type ConnectionsView = { readonly kind: "loading" } | ConnectionsResult;

/** 打开时地址里的 oauth：显示哪一条提示，去掉它之后的地址。 */
function readLocationOauth() {
  return readOauthReturn(window.location.pathname, window.location.search, window.location.hash);
}

export interface ConnectionsPageProps {
  readonly onNavigate: (to: string) => void;
}

export function ConnectionsPage({ onNavigate }: ConnectionsPageProps) {
  const { t } = useLang();
  const reconcileHref = reconciliationsHref();
  const [view, setView] = useState<ConnectionsView>({ kind: "loading" });
  const [oauth] = useState<OauthResult | null>(() => readLocationOauth().result);
  const [switched, setSwitched] = useState<readonly ModeSwitched[]>([]);
  const seq = useRef(1);
  const alive = useRef(true);

  function read(mine: number) {
    void fetchConnections().then((result) => {
      // 卸载后、重读之后迟到的回答丢掉。
      if (alive.current && seq.current === mine) setView(result);
    });
  }

  const onOpen = useEffectEvent(() => {
    // 显示过提示就把 oauth 从地址里去掉：刷新不再出现。
    const cleanHref = readLocationOauth().cleanHref;
    if (cleanHref !== null) window.history.replaceState(window.history.state, "", cleanHref);
    read(1);
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      alive.current = false;
    };
  }, []);

  /** 重试：读取中，不留旧数据。 */
  function reload() {
    seq.current += 1;
    setView({ kind: "loading" });
    read(seq.current);
  }

  /** 卡片要的重新读取：卡片留着（各自的提交与提示不丢），读到就换上；读失败照样换成读失败与重试。 */
  function refresh() {
    seq.current += 1;
    read(seq.current);
  }

  function replace(next: Connection) {
    setView((current) =>
      current.kind === "ok" ? { kind: "ok", connections: replaceConnection(current.connections, next) } : current,
    );
  }

  function addSwitched(next: ModeSwitched) {
    setSwitched((current) => putSwitched(current, next));
  }

  let body: ReactNode;
  switch (view.kind) {
    case "loading":
      body = (
        <div className="table-card">
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        </div>
      );
      break;
    case "failed":
      body = (
        <Notice kind="error" title={t(view.text)} requestId={view.requestId} action={{ label: t(RETRY), onClick: reload }} />
      );
      break;
    case "ok":
      body =
        view.connections.length === 0 ? (
          <div className="table-card">
            <div className="table-message">{t(NO_CHANNELS)}</div>
          </div>
        ) : (
          <div className="conn-cards">
            {view.connections.map((connection) => (
              <ConnectionCard
                key={connection.channelId}
                connection={connection}
                onReplace={replace}
                onSwitched={addSwitched}
                onRefresh={refresh}
              />
            ))}
          </div>
        );
      break;
  }

  const notice = oauth === null ? null : OAUTH_NOTICES[oauth];

  return (
    <>
      <h1 className="page-title">{t(CONNECTIONS_TITLE)}</h1>
      <p className="conn-intro">{t(INTRO)}</p>
      {notice !== null && <Notice kind={notice.kind} title={t(notice.title)} detail={t(notice.detail)} />}
      {switched.map((item) => (
        <div key={item.channelId} className="conn-switched">
          {showReconcileLink(view.kind === "ok" ? view.connections : null, item.channelId) ? (
            // 切到自动之后：右边给去对账（站内跳转，不开新窗口）。
            <LinkNotice
              kind="success"
              title={t(item.notice.title)}
              detail={t(item.notice.detail)}
              linkLabel={t(GO_RECONCILE)}
              href={reconcileHref}
              onNavigate={onNavigate}
            />
          ) : (
            <Notice kind="success" title={t(item.notice.title)} detail={t(item.notice.detail)} />
          )}
          {item.replayed && <Notice kind="info" title={t(REPLAYED_TEXT)} />}
        </div>
      ))}
      {body}
      {showWritePauseCard(view.kind === "ok" ? view.connections.length : null) && (
        <WritePauseCard onNavigate={onNavigate} />
      )}
    </>
  );
}
