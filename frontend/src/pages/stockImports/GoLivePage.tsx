// 期初与上线切换（docs/ADMIN_FRONTEND.md 第 2.2 节“期初与上线切换”一行，第 4.2、4.3、4.4、4.7、5 节；契约 §6.3 的池切 live
// 与池的查询；docs/PLATFORM_CHANNELS.md 第 6.1 节）：打开时读池，写名称、状态与建立或上线时间；读取中与读失败都不显示步骤与按钮。
// 初始化时列上线之前的四步，导入期初从第 3 步进去；点切换上线弹出确认框，确认后发 go-live（没有请求体），发送中两个按钮都禁用、
// 关不掉。成功直接用回答里的池显示接下来的三步，没有导入期初与切换上线；确定没有生效与结果未知写在第 4 步里，结果未知可放弃，
// 放弃后换新提交键并重读池。判断都在 api/stockImports.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-go-live/ 的 GoLive、GoLivePhone、GoLiveConfirm、GoLiveConfirmPhone、GoLiveDone、GoLiveDonePhone、
// GoLiveStates；样式在 styles.css。

import { useEffect, useReducer, useRef, useState, type ReactNode } from "react";

import { GO_REGISTER, registerHref } from "../../api/manualEvents";
import {
  ALREADY_WENT_LIVE,
  GO_LIVE_DISCARD_HINT,
  GO_LIVE_SUBMISSION,
  GO_LIVE_UNKNOWN,
  INITIAL_GO_LIVE_PAGE,
  NO_POOL,
  WENT_LIVE_NOTICE,
  fetchCurrentPool,
  goLivePageReducer,
  goLiveStep,
  goLiveView,
  isLive,
  poolStatusLabel,
  postGoLive,
  stockImportNewHref,
  stockOverviewHref,
  type GoLiveFailure,
  type Pool,
} from "../../api/stockImports";
import { Notice, TimeText } from "../../components/display";
import { ABANDON, ConfirmDialog, submitButtonView } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { abandon, canAbandon, open, type SubmissionState } from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";
import { deliver, navigateOnPlainClick } from "../catalog/SkuPage";

export const GO_LIVE_TITLE: Text = { zh: "期初与上线切换", en: "Opening and go-live" };

const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const INTRO: Text = {
  zh: "库存池上线之前，先把仓里现有的货记进来。照下面的顺序做。",
  en: "Before the stock pool goes live, record what is already in the warehouse. Follow these steps in order.",
};

const POOL: Text = { zh: "库存池", en: "Stock pool" };
const STATUS: Text = { zh: "状态", en: "Status" };
const CREATED_AT: Text = { zh: "建立时间", en: "Created" };
const WENT_LIVE_AT: Text = { zh: "上线时间", en: "Went live" };

const BEFORE_TITLE: Text = { zh: "上线之前", en: "Before go-live" };
const STOP_SELLING: Text = { zh: "停止销售", en: "Stop selling" };
const STOP_SELLING_TEXT: Text = {
  zh: "在 Shopee 和 TikTok Shop 的卖家后台暂停销售，或把库存改成 0。从清点到恢复销售，中间都不要卖。",
  en: "Pause sales in Seller Centre on Shopee and TikTok Shop, or set the stock there to 0. Do not sell anything between the count and the restart.",
};
const COUNT: Text = { zh: "清点仓里的全部实物", en: "Count everything in the warehouse" };
const COUNT_TEXT: Text = { zh: "已经卖出、还没寄走的也要点进去。", en: "Include units already sold but not yet shipped." };
const IMPORT: Text = { zh: "导入期初", en: "Import opening stock" };
const IMPORT_TEXT: Text = {
  zh: "把点到的件数按 SKU 导入，可以分几次。导完到库存总览核对账面。",
  en: "Import the counted quantity for each SKU, in several files if needed. Then check the book balances in Stock overview.",
};
const TO_OVERVIEW: Text = { zh: "去库存总览", en: "Go to stock overview" };
const GO_LIVE: Text = { zh: "切换上线", en: "Go live" };
const GO_LIVE_TEXT: Text = {
  zh: "切换后不能退回，也不能再导入期初。没有导过期初的 SKU 从 0 件开始。",
  en: "After this you cannot go back or import opening stock. SKUs without opening stock start at 0.",
};
const GOING_LIVE: Text = { zh: "切换中…", en: "Going live…" };

const CONFIRM_TITLE: Text = { zh: "把这个库存池切换为上线？", en: "Take this stock pool live?" };
const CONFIRM_NO_RETURN: Text = {
  zh: "切换后不能回到初始化，期初导入一律被拒绝。",
  en: "You cannot return to setup afterwards, and opening stock imports will be refused.",
};
const CONFIRM_ZERO: Text = {
  zh: "没有导过期初的 SKU 从 0 件开始，以后靠收货或盘点改。",
  en: "SKUs without opening stock start at 0. Use receipts or stock counts to change them later.",
};
const CONFIRM: Text = { zh: "确认切换", en: "Go live" };
const NOT_NOW: Text = { zh: "先不切换", en: "Not now" };

const AFTER_TITLE: Text = { zh: "接下来", en: "Next steps" };
// 动作名同人工登记页（OtherLinks 第三格）。
const ENTER_ORDERS: Text = { zh: "登记还没寄走的平台订单", en: "Enter platform orders that have not been sent" };
const ENTER_ORDERS_TEXT: Text = {
  zh: "已付款、未发货的每一单，登记“新订单”和“待发货”两步，账上才会扣掉这些件。未付款的只登记“新订单”。",
  en: "For each paid order not yet sent, enter both “New order” and “Ready to ship”, so the units are deducted. For unpaid orders, enter only “New order”.",
};
const SET_QUOTAS: Text = { zh: "设安全库存和配额", en: "Set safety stock and quotas" };
const SET_QUOTAS_TEXT: Text = {
  zh: "在库存总览里点开每个 SKU 来设，设完看未分配有没有小于 0。",
  en: "Open each SKU from Stock overview to set them, then check that unallocated stock is not below 0.",
};
const RESTART: Text = { zh: "恢复销售", en: "Start selling again" };
const RESTART_TEXT: Text = {
  zh: "到卖家后台把每个 SKU 的库存改成这里的配额，核对一致后再开卖。",
  en: "In Seller Centre, set the stock of each SKU to its quota here. Start selling once they match.",
};

function inFlight(submission: SubmissionState): boolean {
  return submission.phase === "submitting" || submission.phase === "waiting";
}

interface NavigateProps {
  readonly onNavigate: (to: string) => void;
}

function PoolMeta({ pool }: { readonly pool: Pool }) {
  const { t } = useLang();
  const status = poolStatusLabel(pool);
  const live = isLive(pool);
  const time = live ? pool.wentLiveAt : pool.createdAt;
  return (
    <dl className="catalog-meta">
      <div>
        <dt>{t(POOL)}</dt>
        {/* 池的名称是服务端给的，不翻译；没有名称写 ID。 */}
        <dd>{pool.name === null || pool.name === "" ? pool.poolId : pool.name}</dd>
      </div>
      <div>
        <dt>{t(STATUS)}</dt>
        <dd>
          <span className={`badge badge-${status.tone}`}>{t(status.text)}</span>
        </dd>
      </div>
      {time !== null && (
        <div>
          <dt>
            {t(live ? WENT_LIVE_AT : CREATED_AT)}
            {t(MYT_LABEL)}
          </dt>
          <dd>
            <TimeText value={time} />
          </dd>
        </div>
      )}
    </dl>
  );
}

interface StepProps {
  readonly number: number;
  readonly title: Text;
  readonly text: Text;
  readonly children?: ReactNode;
}

function Step({ number, title, text, children }: StepProps) {
  const { t } = useLang();
  return (
    <li className="go-live-step">
      <span className="go-live-step-number" aria-hidden="true">
        {number}
      </span>
      <div className="go-live-step-body">
        <div className="go-live-step-title">{t(title)}</div>
        <div>{t(text)}</div>
        {children}
      </div>
    </li>
  );
}

function OverviewLink({ onNavigate }: NavigateProps) {
  const { t } = useLang();
  const href = stockOverviewHref();
  return (
    <a className="catalog-text-link" href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
      {t(TO_OVERVIEW)}
    </a>
  );
}

interface BeforeStepsProps extends NavigateProps {
  readonly submission: SubmissionState;
  readonly failure: GoLiveFailure | null;
  /** 点切换上线：弹出确认框。 */
  readonly onGoLive: () => void;
  /** 结果未知后用同一提交重试。 */
  readonly onRetry: () => void;
  readonly onDiscard: () => void;
}

/** 初始化：上线之前的四步。第 4 步里写没有切换与结果未知。 */
function BeforeSteps({ submission, failure, onGoLive, onRetry, onDiscard, onNavigate }: BeforeStepsProps) {
  const { t } = useLang();
  const importHref = stockImportNewHref();
  const unknown = submission.phase === "unknown";
  const view = submitButtonView({
    phase: submission.phase,
    canAbandon: canAbandon(submission),
    label: GO_LIVE,
    busyLabel: GOING_LIVE,
  });
  return (
    <section className="sku-section">
      <div className="sku-section-head">
        <h2>{t(BEFORE_TITLE)}</h2>
      </div>
      <ol className="go-live-steps">
        <Step number={1} title={STOP_SELLING} text={STOP_SELLING_TEXT} />
        <Step number={2} title={COUNT} text={COUNT_TEXT} />
        <Step number={3} title={IMPORT} text={IMPORT_TEXT}>
          <div className="import-actions go-live-step-actions">
            <a className="btn btn-primary" href={importHref} onClick={navigateOnPlainClick(importHref, onNavigate)}>
              {t(IMPORT)}
            </a>
            <OverviewLink onNavigate={onNavigate} />
          </div>
        </Step>
        <Step number={4} title={GO_LIVE} text={GO_LIVE_TEXT}>
          <div className="go-live-step-extra">
            {unknown && (
              <Notice
                kind="warning"
                title={t(GO_LIVE_UNKNOWN.title)}
                detail={t(GO_LIVE_UNKNOWN.detail)}
                requestId={submission.last?.requestId ?? null}
              />
            )}
            {!unknown && failure !== null && (
              <Notice kind="error" title={t(failure.text)} requestId={failure.requestId} />
            )}
            <div className="import-actions">
              <button
                type="button"
                className={view.retry ? "btn btn-primary" : "btn"}
                disabled={view.disabled}
                onClick={view.retry ? onRetry : onGoLive}
              >
                {t(view.label)}
              </button>
              {view.abandon && (
                <button type="button" className="btn" onClick={onDiscard}>
                  {t(ABANDON)}
                </button>
              )}
            </div>
            {view.abandon && <p className="import-hint">{t(GO_LIVE_DISCARD_HINT)}</p>}
          </div>
        </Step>
      </ol>
    </section>
  );
}

/** 已上线：接下来的三步；没有导入期初与切换上线。 */
function AfterSteps({ onNavigate }: NavigateProps) {
  const { t } = useLang();
  return (
    <section className="sku-section">
      <div className="sku-section-head">
        <h2>{t(AFTER_TITLE)}</h2>
      </div>
      <ol className="go-live-steps">
        <Step number={1} title={ENTER_ORDERS} text={ENTER_ORDERS_TEXT}>
          <div className="go-live-step-actions">
            <a className="catalog-text-link" href={registerHref()} onClick={navigateOnPlainClick(registerHref(), onNavigate)}>
              {t(GO_REGISTER)}
            </a>
          </div>
        </Step>
        <Step number={2} title={SET_QUOTAS} text={SET_QUOTAS_TEXT}>
          <div className="go-live-step-actions">
            <OverviewLink onNavigate={onNavigate} />
          </div>
        </Step>
        <Step number={3} title={RESTART} text={RESTART_TEXT} />
      </ol>
    </section>
  );
}

export interface GoLivePageProps {
  readonly onNavigate: (to: string) => void;
}

export function GoLivePage({ onNavigate }: GoLivePageProps) {
  const { t } = useLang();
  const [state, dispatch] = useReducer(goLivePageReducer, INITIAL_GO_LIVE_PAGE);
  const [submission, setSubmission] = useState(() => open(GO_LIVE_SUBMISSION));
  const [confirming, setConfirming] = useState(false);
  const seq = useRef(INITIAL_GO_LIVE_PAGE.seq);

  useEffect(() => {
    const first = INITIAL_GO_LIVE_PAGE.seq;
    void fetchCurrentPool().then((result) => {
      dispatch({ type: "arrived", seq: first, result });
    });
  }, []);

  function load() {
    seq.current += 1;
    const mine = seq.current;
    dispatch({ type: "read", seq: mine });
    void fetchCurrentPool().then((result) => {
      dispatch({ type: "arrived", seq: mine, result });
    });
  }

  async function goLive(poolId: string) {
    if (inFlight(submission)) return;
    dispatch({ type: "sent" });
    const answer = await deliver(submission, setSubmission, (key) => postGoLive(poolId, key));
    // 有了结果（含没有生效与结果未知）就关掉对话框，写在第 4 步里。
    setConfirming(false);
    if (answer === null) return;
    const step = goLiveStep(answer);
    dispatch({ type: "answered", step });
    if (step.kind === "reread") load();
  }

  /** 结果未知后放弃这次提交：换新提交键，重读池，按读到的显示。 */
  function discard() {
    setSubmission((current) => (canAbandon(current) ? abandon(current) : current));
    load();
  }

  const view = goLiveView(state);
  let body: ReactNode;
  switch (view.kind) {
    case "loading":
      body = (
        <div className="table-message import-loading" role="status">
          {t(LOADING)}
        </div>
      );
      break;
    case "failed":
      // 读失败：不知道是否已上线，步骤与按钮都不显示。
      body = <Notice kind="error" title={t(view.text)} requestId={view.requestId} action={{ label: t(RETRY), onClick: load }} />;
      break;
    case "noPool":
      body = <div className="table-message import-loading">{t(NO_POOL)}</div>;
      break;
    case "before": {
      const { pool } = view;
      const busy = inFlight(submission);
      body = (
        <>
          <p className="go-live-intro">{t(INTRO)}</p>
          <PoolMeta pool={pool} />
          <BeforeSteps
            submission={submission}
            failure={state.failure}
            onGoLive={() => setConfirming(true)}
            onRetry={() => void goLive(pool.poolId)}
            onDiscard={discard}
            onNavigate={onNavigate}
          />
          <ConfirmDialog
            open={confirming}
            busy={busy}
            title={t(CONFIRM_TITLE)}
            body={
              <div className="go-live-confirm">
                <p>{t(CONFIRM_NO_RETURN)}</p>
                <p>{t(CONFIRM_ZERO)}</p>
              </div>
            }
            confirmLabel={t(busy ? GOING_LIVE : CONFIRM)}
            cancelLabel={t(NOT_NOW)}
            onConfirm={() => void goLive(pool.poolId)}
            onCancel={() => setConfirming(false)}
          />
        </>
      );
      break;
    }
    case "after":
      body = (
        <>
          {view.notice === "switched" && (
            <Notice kind="success" title={t(WENT_LIVE_NOTICE.title)} detail={t(WENT_LIVE_NOTICE.detail)} />
          )}
          {view.notice === "replayed" && <Notice kind="info" title={t(ALREADY_WENT_LIVE)} />}
          <PoolMeta pool={view.pool} />
          <AfterSteps onNavigate={onNavigate} />
        </>
      );
      break;
  }

  return (
    <>
      <h1 className="page-title">{t(GO_LIVE_TITLE)}</h1>
      {body}
    </>
  );
}
