// 告警页（/admin/alerts；docs/ADMIN_FRONTEND.md 0.10 第 2.2 节“告警”一行，第 4.1–4.7、5.1 节；PLATFORM_CHANNELS 第 8 节）：
// 未确认（缺省）与已确认两个标签（查询串的 acked），用 Pager 翻页，最新的在最上面，迟到的回答丢掉。每条写名称与说明、平台、
// SKU 或订单（可点进去）、发生时间、提醒过几次，超时没处理的另标；已确认的最后一列是确认的时间与人。
// 未确认的每行一个确认按钮（不弹框），各用各的提交键：一行提交中或结果未知时别的行照常，这样的行重新读取之后不在这一页了
// 也留在表里，直到有结果或放弃。确认了（含已经有人确认过）重新读取这一页。下方是记“继续卖还是先停”（IncidentDecisionForm）。
// 桌面是表格，手机每条一张卡片（不左右滑），由 styles.css 的媒体查询切换。
// 解析、文字、去处与确认的状态都在 api/alerts.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 Alerts、AlertsPhone 与 AlertStates 里告警的几格。

import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";

import {
  ACKED_NOTICE,
  ALREADY_ACKED_NOTICE,
  CONNECTIONS_LABEL,
  INVARIANTS_LABEL,
  NO_ACK_ROWS,
  OVERDUE_BADGE,
  TABS,
  abandonAck,
  ackAnswered,
  alertDetail,
  alertName,
  alertPlatform,
  alertSkuIds,
  alertTarget,
  alertsHref,
  displayAlerts,
  emptyAlertsText,
  fetchAlertSkuCodes,
  fetchAlertsPage,
  isOverdue,
  mergeCodes,
  notifyCountText,
  postAck,
  readAlertsQuery,
  resendAck,
  skuLabel,
  startAck,
  type AckOutcome,
  type AckRows,
  type Alert,
  type AlertsTab,
} from "../../api/alerts";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { REPLAYED_TEXT, initialList, listArrived, startListLoad, type ListState } from "../../api/stock";
import { Notice, TimeText } from "../../components/display";
import { ABANDON, submitButtonView } from "../../components/form";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, firstPage, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { canAbandon } from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";
import { navigateOnPlainClick } from "../catalog/SkuPage";
import { IncidentDecisionForm } from "./IncidentDecisionForm";

export const ALERTS_TITLE: Text = { zh: "告警", en: "Alerts" };

const INTRO: Text = {
  zh: "没确认的，每 15 分钟再提醒一次；满 1 小时标成“超时没处理”。确认只表示看到了，问题还要自己去处理。",
  en: "Unacknowledged alerts repeat every 15 minutes and become “Overdue” after 1 hour. Acknowledging only means you have seen it. You still need to fix the problem.",
};
const COL_ALERT: Text = { zh: "告警", en: "Alert" };
const COL_PLATFORM: Text = { zh: "平台", en: "Platform" };
const COL_TARGET: Text = { zh: "SKU 或订单", en: "SKU or order" };
const COL_CREATED: Text = { zh: "发生时间", en: "Happened at" };
const COL_NOTIFIED: Text = { zh: "提醒过", en: "Notified" };
const COL_ACTIONS: Text = { zh: "操作", en: "Actions" };
const COL_ACKED: Text = { zh: "确认时间", en: "Acknowledged" };
const ACK: Text = { zh: "确认", en: "Acknowledge" };
const ACKING: Text = { zh: "确认中…", en: "Acknowledging…" };
const ACK_UNKNOWN: Text = {
  zh: "不知道这次确认有没有生效",
  en: "We do not know if this acknowledgement went through",
};
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const DASH = "—";

function withMyt(label: Text): Text {
  return { zh: `${label.zh}${MYT_LABEL.zh}`, en: `${label.en}${MYT_LABEL.en}` };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

interface NavigateProps {
  readonly onNavigate: (to: string) => void;
}

// --- 每一格 ---

function AlertDetailLine({ alert }: { readonly alert: Alert }) {
  const { t } = useLang();
  const detail = alertDetail(alert);
  if (detail === null) return null;
  return (
    <div className="alert-detail">
      {detail.text !== null && t(detail.text)}
      {detail.text !== null && detail.code !== null && " "}
      {detail.code !== null && <span className="po-code">{detail.code}</span>}
    </div>
  );
}

function PlatformText({ alert }: { readonly alert: Alert }) {
  const { t } = useLang();
  const platform = alertPlatform(alert);
  return platform === null ? <span className="catalog-muted">{DASH}</span> : <>{t(platform)}</>;
}

function TargetLink({ alert, codes, onNavigate }: NavigateProps & { readonly alert: Alert; readonly codes: ReadonlyMap<string, string> }) {
  const { t } = useLang();
  const target = alertTarget(alert);
  switch (target.kind) {
    case "order":
      return (
        <a className="alert-target" href={target.href} onClick={navigateOnPlainClick(target.href, onNavigate)}>
          {target.label}
        </a>
      );
    case "sku":
      return (
        <a className="alert-target" href={target.href} onClick={navigateOnPlainClick(target.href, onNavigate)}>
          {skuLabel(codes, target.skuId)}
        </a>
      );
    case "connections":
      return (
        <a className="alert-target" href={target.href} onClick={navigateOnPlainClick(target.href, onNavigate)}>
          {t(CONNECTIONS_LABEL)}
        </a>
      );
    case "invariants":
      return (
        <a className="alert-target" href={target.href} onClick={navigateOnPlainClick(target.href, onNavigate)}>
          {t(INVARIANTS_LABEL)}
        </a>
      );
    case "none":
      return <span className="catalog-muted">{DASH}</span>;
  }
}

function OverdueBadge() {
  const { t } = useLang();
  return <span className="badge badge-error">{t(OVERDUE_BADGE)}</span>;
}

function AckedCell({ alert }: { readonly alert: Alert }) {
  if (alert.ackedAt === null) return <span className="catalog-muted">{DASH}</span>;
  return (
    <>
      <TimeText value={alert.ackedAt} />
      {alert.ackedActorRef !== null && (
        <div className="alert-actor">
          <span className="po-code">{alert.ackedActorRef}</span>
        </div>
      )}
    </>
  );
}

interface AckCellProps {
  readonly alert: Alert;
  readonly rows: AckRows;
  /** 这一条名称的 id：几个确认按钮读出来各是哪一条。 */
  readonly describedBy: string;
  readonly onAck: (alert: Alert) => void;
  readonly onAbandon: (alertId: string) => void;
}

/** 确认按钮；提交中锁着，结果未知时是用同一提交重试与放弃这次提交。 */
function AckCell({ alert, rows, describedBy, onAck, onAbandon }: AckCellProps) {
  const { t } = useLang();
  const row = rows.get(alert.alertId);
  const view = submitButtonView({
    phase: row?.submission.phase,
    canAbandon: row !== undefined && canAbandon(row.submission),
    label: ACK,
    busyLabel: ACKING,
  });
  return (
    <div className="alert-ack">
      {view.retry && <div className="alert-ack-unknown">{t(ACK_UNKNOWN)}</div>}
      <div className="alert-ack-buttons">
        <button
          type="button"
          className="btn"
          aria-describedby={describedBy}
          disabled={view.disabled}
          onClick={() => onAck(alert)}
        >
          {t(view.label)}
        </button>
        {view.abandon && (
          <button type="button" className="btn" aria-describedby={describedBy} onClick={() => onAbandon(alert.alertId)}>
            {t(ABANDON)}
          </button>
        )}
      </div>
    </div>
  );
}

// --- 表格与卡片 ---

interface RowsProps extends NavigateProps {
  readonly tab: AlertsTab;
  readonly alerts: readonly Alert[];
  readonly codes: ReadonlyMap<string, string>;
  readonly rows: AckRows;
  readonly onAck: (alert: Alert) => void;
  readonly onAbandon: (alertId: string) => void;
}

function AlertTable({ tab, alerts, codes, rows, onAck, onAbandon, onNavigate }: RowsProps) {
  const { t } = useLang();
  const id = useId();
  return (
    <div className="table-scroll po-table-scroll">
      <table className="sku-table po-table alerts-table">
        <caption className="visually-hidden">{t(ALERTS_TITLE)}</caption>
        <thead>
          <tr>
            <th scope="col">{t(COL_ALERT)}</th>
            <th scope="col">{t(COL_PLATFORM)}</th>
            <th scope="col">{t(COL_TARGET)}</th>
            <th scope="col">{t(withMyt(COL_CREATED))}</th>
            <th scope="col">{t(COL_NOTIFIED)}</th>
            <th scope="col">{t(tab === "acked" ? withMyt(COL_ACKED) : COL_ACTIONS)}</th>
          </tr>
        </thead>
        {alerts.length > 0 && (
          <tbody>
            {alerts.map((alert) => {
              const nameId = `${id}-${alert.alertId}`;
              return (
                <tr key={alert.alertId}>
                  <th scope="row" className="alerts-name-cell">
                    <b id={nameId}>{t(alertName(alert.kind))}</b>
                    <AlertDetailLine alert={alert} />
                  </th>
                  <td className="nowrap">
                    <PlatformText alert={alert} />
                  </td>
                  <td className="nowrap">
                    <TargetLink alert={alert} codes={codes} onNavigate={onNavigate} />
                  </td>
                  <td className="nowrap">
                    <TimeText value={alert.createdAt} />
                  </td>
                  <td className="nowrap">
                    {t(notifyCountText(alert.notifyCount))}
                    {isOverdue(alert) && (
                      <div className="alert-overdue">
                        <OverdueBadge />
                      </div>
                    )}
                  </td>
                  <td>
                    {tab === "acked" ? (
                      <AckedCell alert={alert} />
                    ) : (
                      <AckCell alert={alert} rows={rows} describedBy={nameId} onAck={onAck} onAbandon={onAbandon} />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        )}
      </table>
    </div>
  );
}

/** 手机：每条一张卡片，不左右滑。 */
function AlertCards({ tab, alerts, codes, rows, onAck, onAbandon, onNavigate }: RowsProps) {
  const { t } = useLang();
  const id = useId();
  return (
    <ul className="po-cards">
      {alerts.map((alert) => {
        const nameId = `${id}-${alert.alertId}`;
        return (
          <li key={alert.alertId} className="po-card alert-card">
            <div className="po-card-head">
              <b id={nameId} className="po-card-title">
                {t(alertName(alert.kind))}
              </b>
              {isOverdue(alert) && <OverdueBadge />}
            </div>
            <AlertDetailLine alert={alert} />
            <dl className="po-card-grid">
              <div>
                <dt>{t(COL_PLATFORM)}</dt>
                <dd>
                  <PlatformText alert={alert} />
                </dd>
              </div>
              <div>
                <dt>{t(COL_TARGET)}</dt>
                <dd>
                  <TargetLink alert={alert} codes={codes} onNavigate={onNavigate} />
                </dd>
              </div>
              <div>
                <dt>{t(withMyt(COL_CREATED))}</dt>
                <dd>
                  <TimeText value={alert.createdAt} />
                </dd>
              </div>
              <div>
                <dt>{t(COL_NOTIFIED)}</dt>
                <dd>{t(notifyCountText(alert.notifyCount))}</dd>
              </div>
              {tab === "acked" && (
                <div>
                  <dt>{t(withMyt(COL_ACKED))}</dt>
                  <dd>
                    <AckedCell alert={alert} />
                  </dd>
                </div>
              )}
            </dl>
            {tab === "unacked" && (
              <AckCell alert={alert} rows={rows} describedBy={nameId} onAck={onAck} onAbandon={onAbandon} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

// --- 标签与提示 ---

function Tabs({ tab, onNavigate }: NavigateProps & { readonly tab: AlertsTab }) {
  const { t } = useLang();
  return (
    <nav className="audit-tabs po-tabs" aria-label={t(ALERTS_TITLE)}>
      {TABS.map((item) => {
        const href = alertsHref(item.tab);
        return (
          <a
            key={item.tab}
            className="audit-tab"
            href={href}
            aria-current={item.tab === tab ? "page" : undefined}
            onClick={navigateOnPlainClick(href, onNavigate)}
          >
            {t(item.label)}
          </a>
        );
      })}
    </nav>
  );
}

function AckNotice({ outcome }: { readonly outcome: AckOutcome }) {
  const { t } = useLang();
  switch (outcome.kind) {
    case "acked":
      return (
        <>
          <Notice kind="success" title={t(ACKED_NOTICE.title)} detail={t(ACKED_NOTICE.detail)} />
          {outcome.replayed && <Notice kind="info" title={t(REPLAYED_TEXT)} />}
        </>
      );
    case "alreadyAcked":
      return <Notice kind="info" title={t(ALREADY_ACKED_NOTICE.title)} detail={t(ALREADY_ACKED_NOTICE.detail)} />;
    case "rejected":
      return (
        <Notice
          kind="error"
          title={t(outcome.title)}
          detail={outcome.detail === null ? undefined : t(outcome.detail)}
          requestId={outcome.requestId}
        />
      );
  }
}

// --- 页面 ---

export interface AlertsPageProps {
  /** 地址栏的查询串：acked。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

/** 读到的列表连同它是哪个标签的：换了标签、新的一页还没到时按读取中显示。 */
interface ShownList {
  readonly tab: AlertsTab;
  readonly list: ListState<Alert>;
}

export function AlertsPage({ search, onNavigate }: AlertsPageProps) {
  const { t } = useLang();
  const tab = readAlertsQuery(search);
  const [shown, setShown] = useState<ShownList>(() => ({ tab, list: initialList() }));
  const [codes, setCodes] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [rows, setRows] = useState<AckRows>(NO_ACK_ROWS);
  const [notice, setNotice] = useState<AckOutcome | null>(null);
  const seq = useRef(0);
  const alive = useRef(true);
  // 异步的确认里读最新的：几行各自在路上，每次转移都从最新的行算起。
  const rowsRef = useRef<AckRows>(NO_ACK_ROWS);
  const codesRef = useRef<ReadonlyMap<string, string>>(new Map());
  const tabRef = useRef<AlertsTab>(tab);
  const pagerRef = useRef<PagerState>(firstPage());

  function commitRows(next: AckRows) {
    rowsRef.current = next;
    setRows(next);
  }

  function readCodes(alerts: readonly Alert[]) {
    const missing = alertSkuIds(alerts).filter((skuId) => !codesRef.current.has(skuId));
    if (missing.length === 0) return;
    void fetchAlertSkuCodes(missing).then((result) => {
      if (!alive.current) return;
      // 没读到的写 ID。
      codesRef.current = mergeCodes(codesRef.current, result);
      setCodes(codesRef.current);
    });
  }

  /** 发出读 `target` 的当前页；只收最近一次的回答。 */
  function read(listTab: AlertsTab, target: PagerState, mine: number) {
    void fetchAlertsPage(listTab, currentAfter(target)).then((result) => {
      if (!alive.current || seq.current !== mine) return;
      setShown((current) => {
        const same = current.tab === listTab && current.list.seq === mine;
        const base = same ? current.list : startListLoad<Alert>(target, mine);
        return { tab: listTab, list: listArrived(base, mine, result) };
      });
      if (result.kind === "ok") readCodes(result.items);
    });
  }

  /** 翻页、重试与重新读取：换成 `target` 的当前页，读取中不留旧内容。 */
  function load(target: PagerState) {
    seq.current += 1;
    const mine = seq.current;
    const listTab = tabRef.current;
    pagerRef.current = target;
    setShown({ tab: listTab, list: startListLoad(target, mine) });
    read(listTab, target, mine);
  }

  useEffect(() => {
    alive.current = true;
    return () => {
      // 在路上的请求不再处理，也不再同键重发。
      alive.current = false;
    };
  }, []);

  const onTab = useEffectEvent((next: AlertsTab) => {
    // 换了标签的读取中由渲染时按标签不同判出，这里只发请求。
    seq.current += 1;
    tabRef.current = next;
    pagerRef.current = firstPage();
    read(next, pagerRef.current, seq.current);
  });

  // 打开与换标签：回到第一页。确认中的行与上方的提示留着。
  useEffect(() => {
    onTab(tab);
  }, [tab]);

  /** 这一行发出一次确认（或同键重发），处理到得出这次的结果为止；别的行照常。 */
  async function sendAck(alertId: string, firstKey: string) {
    let key = firstKey;
    for (;;) {
      let answer = await postAck(alertId, key);
      if (!alive.current) return;
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载（第 3.3 节）。
          window.location.reload();
          return;
        }
        if (!alive.current) return;
        if (recovery.kind === "resend") answer = await postAck(alertId, key);
        if (!alive.current) return;
      }
      if (sessionRejection(answer) === "relogin") requestRelogin();
      const result = ackAnswered(rowsRef.current, alertId, answer);
      commitRows(result.rows);
      if (result.outcome !== null) setNotice(result.outcome);
      const row = result.rows.get(alertId);
      if (row?.submission.phase === "waiting") {
        await delay((row.submission.retryAfterSeconds ?? 1) * 1000);
        if (!alive.current) return;
        const resend = resendAck(rowsRef.current, alertId);
        if (resend === null) return;
        commitRows(resend.rows);
        key = resend.key;
        continue;
      }
      // 确认了（含已经有人确认过）：重新读取这一页。
      if (result.reload) load(pagerRef.current);
      return;
    }
  }

  function ack(alert: Alert) {
    const start = startAck(rowsRef.current, alert);
    if (start === null) return;
    commitRows(start.rows);
    void sendAck(alert.alertId, start.key);
  }

  function discard(alertId: string) {
    // 放弃：这一行不再留着；重新读取这一页，看它还在不在未确认里。
    commitRows(abandonAck(rowsRef.current, alertId));
    load(pagerRef.current);
  }

  const list = shown.tab === tab ? shown.list : initialList<Alert>();
  const view = list.view;
  const loading = view.kind === "loading";
  const alerts = displayAlerts(view.kind === "ok" ? view.items : [], rows, tab);
  const rowsProps = { tab, alerts, codes, rows, onAck: ack, onAbandon: discard, onNavigate };

  let message: ReactNode = null;
  if (loading) {
    message = (
      <div className="table-message" role="status">
        {t(LOADING)}
      </div>
    );
  } else if (view.kind === "ok" && alerts.length === 0) {
    message = <div className="table-message">{t(emptyAlertsText(tab))}</div>;
  }

  return (
    <>
      <p className="alerts-intro">{t(INTRO)}</p>
      <Tabs tab={tab} onNavigate={onNavigate} />
      {notice !== null && <AckNotice outcome={notice} />}
      {view.kind === "failed" && (
        <Notice
          kind="error"
          title={t(view.text)}
          requestId={view.requestId}
          action={{ label: t(RETRY), onClick: () => load(list.pager) }}
        />
      )}
      {/* 读失败时只剩确认中或结果未知、留在表里的行。 */}
      {(view.kind !== "failed" || alerts.length > 0) && (
        <div className="table-card po-frame">
          <AlertTable {...rowsProps} />
          {alerts.length > 0 && <AlertCards {...rowsProps} />}
          {message}
          {view.kind !== "failed" && (
            <Pager
              pager={list.pager}
              disabled={loading}
              onPrev={() => load(goPrev(list.pager))}
              onNext={() => load(goNext(list.pager))}
            />
          )}
        </div>
      )}
      <IncidentDecisionForm />
    </>
  );
}
