// 对账（/admin/reconciliations；docs/ADMIN_FRONTEND.md 0.10 第 2.2 节“对账”一行，第 4.1–4.7、5 节；PLATFORM_CHANNELS 第 7 节）：
// 每次对账一行（最新的在最上面），写开始时间、怎么发起的、结束时间与差异几处，用 Pager 翻页，迟到的回答丢掉。没有结束时间的写
// 还没结束，表下写明超过 15 分钟的多半是中途出错、可以再发起；只记几处，每一处是什么去告警里看。
// 马上对账不弹框、正文是空对象；202 之后写已发起、给重新读取，不轮询。结果未知时可用同一提交重试，也可放弃（放弃后重新读取）。
// 桌面是表格，手机每次一张卡片（不左右滑），由 styles.css 的媒体查询切换。
// 解析、文字与提交键的转移都在 api/platformChecks.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 Reconciliations、ReconciliationsPhone 与 AlertStates 里对账的几格。

import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import {
  ABANDONED_NOTICE,
  COUNT_ONLY_NOTE,
  GO_ALERTS,
  NOT_FINISHED,
  NOT_FINISHED_NOTE,
  NO_RECONCILIATIONS,
  PENDING_NOTICE,
  STARTED_NOTICE,
  abandonReconcile,
  discrepancyText,
  fetchReconciliations,
  hasDiscrepancy,
  openReconcile,
  postReconcile,
  reconcileAlertsHref,
  reconcileAnswered,
  resendReconcile,
  startReconcile,
  triggerView,
  type ReconcileOutcome,
  type ReconcileState,
  type Reconciliation,
} from "../../api/platformChecks";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { REPLAYED_TEXT, initialList, listArrived, startListLoad, type ListState } from "../../api/stock";
import { Notice, TimeText } from "../../components/display";
import { ABANDON, UNKNOWN_NOTICE, submitButtonView } from "../../components/form";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, firstPage, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { canAbandon } from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";
import { navigateOnPlainClick } from "../catalog/SkuPage";

export const RECONCILIATIONS_TITLE: Text = { zh: "对账", en: "Reconciliation" };

const INTRO: Text = {
  zh: "把平台上的订单和库存，与这里的账对一遍。每天自动一次，也可以马上对。人工模式的平台读不到，只查配额和账本身。",
  en: "Compares platform orders and stock with the records here. Runs once a day, or on demand. Platforms in manual mode cannot be read, so only quotas and the books are checked.",
};
const RECONCILE_NOW: Text = { zh: "马上对账", en: "Reconcile now" };
const REQUESTING: Text = { zh: "发起中…", en: "Requesting…" };
const RELOAD: Text = { zh: "重新读取", en: "Reload" };
const COL_STARTED: Text = { zh: "开始时间", en: "Started" };
const COL_TRIGGER: Text = { zh: "怎么发起的", en: "Started by" };
const COL_FINISHED: Text = { zh: "结束时间", en: "Finished" };
const COL_DISCREPANCIES: Text = { zh: "差异", en: "Discrepancies" };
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

// --- 每一格 ---

function TriggerCell({ run }: { readonly run: Reconciliation }) {
  const { t } = useLang();
  const view = triggerView(run);
  return (
    <>
      {t(view.text)}
      {view.actorRef !== null && (
        <div className="recon-actor">
          <span className="po-code">{view.actorRef}</span>
        </div>
      )}
    </>
  );
}

function FinishedCell({ run }: { readonly run: Reconciliation }) {
  const { t } = useLang();
  if (run.finishedAt === null) return <span className="recon-not-finished">{t(NOT_FINISHED)}</span>;
  return <TimeText value={run.finishedAt} />;
}

function DiscrepancyCell({ run }: { readonly run: Reconciliation }) {
  const { t } = useLang();
  const text = discrepancyText(run);
  if (text === null) return <span className="catalog-muted">{DASH}</span>;
  return hasDiscrepancy(run) ? <b className="recon-discrepancy">{t(text)}</b> : <>{t(text)}</>;
}

// --- 表格与卡片 ---

function RunTable({ runs }: { readonly runs: readonly Reconciliation[] }) {
  const { t } = useLang();
  return (
    <div className="table-scroll po-table-scroll">
      <table className="sku-table po-table recon-table">
        <caption className="visually-hidden">{t(RECONCILIATIONS_TITLE)}</caption>
        <thead>
          <tr>
            <th scope="col">{t(withMyt(COL_STARTED))}</th>
            <th scope="col">{t(COL_TRIGGER)}</th>
            <th scope="col">{t(withMyt(COL_FINISHED))}</th>
            <th scope="col">{t(COL_DISCREPANCIES)}</th>
          </tr>
        </thead>
        {runs.length > 0 && (
          <tbody>
            {runs.map((run) => (
              <tr key={run.runId}>
                <th scope="row" className="nowrap recon-started">
                  <TimeText value={run.startedAt} />
                </th>
                <td>
                  <TriggerCell run={run} />
                </td>
                <td className="nowrap">
                  <FinishedCell run={run} />
                </td>
                <td className="nowrap">
                  <DiscrepancyCell run={run} />
                </td>
              </tr>
            ))}
          </tbody>
        )}
      </table>
    </div>
  );
}

/** 手机：每次一张卡片，不左右滑。 */
function RunCards({ runs }: { readonly runs: readonly Reconciliation[] }) {
  const { t } = useLang();
  return (
    <ul className="po-cards">
      {runs.map((run) => (
        <li key={run.runId} className="po-card recon-card">
          <div className="po-card-head">
            <b className="po-card-title">
              <TimeText value={run.startedAt} />
            </b>
            <span className="po-card-qty">
              <DiscrepancyCell run={run} />
            </span>
          </div>
          <div className="po-card-sub">
            <TriggerCell run={run} />
          </div>
          <dl className="recon-card-finished">
            <dt>{t(withMyt(COL_FINISHED))}</dt>
            <dd>
              <FinishedCell run={run} />
            </dd>
          </dl>
        </li>
      ))}
    </ul>
  );
}

// --- 提示 ---

function OutcomeNotice({ outcome, onReload }: { readonly outcome: ReconcileOutcome; readonly onReload: () => void }) {
  const { t } = useLang();
  switch (outcome.kind) {
    case "none":
      return null;
    case "started":
      return (
        <>
          <Notice
            kind="success"
            title={t(STARTED_NOTICE.title)}
            detail={t(STARTED_NOTICE.detail)}
            action={{ label: t(RELOAD), onClick: onReload }}
          />
          {outcome.replayed && <Notice kind="info" title={t(REPLAYED_TEXT)} />}
        </>
      );
    case "pending":
      return <Notice kind="warning" title={t(PENDING_NOTICE.title)} detail={t(PENDING_NOTICE.detail)} />;
    case "abandoned":
      return <Notice kind="info" title={t(ABANDONED_NOTICE.title)} detail={t(ABANDONED_NOTICE.detail)} />;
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

export interface ReconciliationsPageProps {
  readonly onNavigate: (to: string) => void;
}

export function ReconciliationsPage({ onNavigate }: ReconciliationsPageProps) {
  const { t } = useLang();
  const [list, setList] = useState<ListState<Reconciliation>>(() => initialList());
  const [start, setStart] = useState<ReconcileState>(() => openReconcile());
  const seq = useRef(1);
  const alive = useRef(true);
  // 异步的发起里读最新的。
  const startRef = useRef<ReconcileState>(start);

  function commitStart(next: ReconcileState) {
    startRef.current = next;
    setStart(next);
  }

  /** 发出读 `target` 的当前页；只收最近一次的回答。 */
  function read(target: PagerState, mine: number) {
    void fetchReconciliations(currentAfter(target)).then((result) => {
      if (!alive.current || seq.current !== mine) return;
      setList((current) => listArrived(current, mine, result));
    });
  }

  /** 翻页、重试与重新读取：换成 `target` 的当前页，读取中不留旧内容。 */
  function load(target: PagerState) {
    seq.current += 1;
    const mine = seq.current;
    setList(startListLoad(target, mine));
    read(target, mine);
  }

  // 打开时读第一页（initialList 的 seq 为 1）；之后的读取都由点击发起，不自动刷新。
  const onOpen = useEffectEvent(() => {
    read(firstPage(), 1);
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      // 在路上的请求不再处理，也不再同键重发。
      alive.current = false;
    };
  }, []);

  /** 发出一次马上对账（或同键重发），处理到得出这次的结果为止。不轮询。 */
  async function send() {
    for (;;) {
      const key = startRef.current.submission.key;
      let answer = await postReconcile(key);
      if (!alive.current) return;
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载（第 3.3 节）。
          window.location.reload();
          return;
        }
        if (!alive.current) return;
        if (recovery.kind === "resend") answer = await postReconcile(key);
        if (!alive.current) return;
      }
      if (sessionRejection(answer) === "relogin") requestRelogin();
      const next = reconcileAnswered(startRef.current, answer);
      commitStart(next);
      if (next.submission.phase !== "waiting") return;
      await delay((next.submission.retryAfterSeconds ?? 1) * 1000);
      if (!alive.current) return;
      const resend = resendReconcile(startRef.current);
      if (resend === null) return;
      commitStart(resend);
    }
  }

  function reconcile() {
    const next = startReconcile(startRef.current);
    if (next === null) return;
    commitStart(next);
    void send();
  }

  function discard() {
    // 放弃：换新键、写可能已经发起；重新读取第一页，看最上面有没有这一次。
    commitStart(abandonReconcile(startRef.current));
    load(firstPage());
  }

  const view = list.view;
  const loading = view.kind === "loading";
  const runs = view.kind === "ok" ? view.items : [];
  const button = submitButtonView({
    phase: start.submission.phase,
    canAbandon: canAbandon(start.submission),
    label: RECONCILE_NOW,
    busyLabel: REQUESTING,
  });
  const alertsHref = reconcileAlertsHref();

  let message: ReactNode = null;
  if (loading) {
    message = (
      <div className="table-message" role="status">
        {t(LOADING)}
      </div>
    );
  } else if (view.kind === "ok" && runs.length === 0) {
    message = <div className="table-message">{t(NO_RECONCILIATIONS)}</div>;
  }

  return (
    <>
      <div className="page-head recon-head">
        <h1 className="page-title">{t(RECONCILIATIONS_TITLE)}</h1>
        <button type="button" className="btn btn-primary recon-start" disabled={button.disabled} onClick={reconcile}>
          {t(button.label)}
        </button>
      </div>
      <p className="recon-intro">{t(INTRO)}</p>
      {button.retry && (
        <div className="recon-unknown">
          <Notice kind="warning" title={t(UNKNOWN_NOTICE.title)} detail={t(UNKNOWN_NOTICE.detail)} />
          {button.abandon && (
            <div className="button-row">
              <button type="button" className="btn" onClick={discard}>
                {t(ABANDON)}
              </button>
            </div>
          )}
        </div>
      )}
      <OutcomeNotice outcome={start.outcome} onReload={() => load(firstPage())} />
      {view.kind === "failed" ? (
        <Notice
          kind="error"
          title={t(view.text)}
          requestId={view.requestId}
          action={{ label: t(RETRY), onClick: () => load(list.pager) }}
        />
      ) : (
        <div className="table-card po-frame">
          <RunTable runs={runs} />
          {runs.length > 0 && <RunCards runs={runs} />}
          {message}
          <Pager
            pager={list.pager}
            disabled={loading}
            onPrev={() => load(goPrev(list.pager))}
            onNext={() => load(goNext(list.pager))}
          />
        </div>
      )}
      <div className="recon-notes">
        <p>{t(NOT_FINISHED_NOTE)}</p>
        <p>{t(COUNT_ONLY_NOTE)}</p>
      </div>
      <div className="recon-links">
        <a className="recon-link" href={alertsHref} onClick={navigateOnPlainClick(alertsHref, onNavigate)}>
          {t(GO_ALERTS)}
        </a>
      </div>
    </>
  );
}
