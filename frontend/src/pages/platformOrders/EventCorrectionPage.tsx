// 改正经过里没生效的一条（/admin/platform-orders/{platform_order_row_id}/corrections/new?event_row_id=；docs/ADMIN_FRONTEND.md
// 0.11 第 2.5、4.2、4.3、4.7、5 节，契约 §5.10 的改正事件；CORE-TASK-186）：打开时读订单详情与 GET pools（取 connection_mode），
// 再判一次能不能改正，不能就不显示表单、写原因并给返回订单；event_row_id 没有或格式不对的当作这一条不在这张单里。读失败给重试。
// 上面写平台、平台订单号、动作（不能改）、第几条、收到时间与为什么没生效；表单用 DocumentFields（stageFixed），照原来那条
// 填好，每行平台行 ID 下面写 SKU、买了几件与已取消几件，或订单里没有这一行；平台没有给 ID 只在人工模式时显示。下一步到
// EventCorrectionReview。作废先弹框，确认后恢复成照原来那条填好的样子、留在表单页。动过、提交中或结果未知时离开先问，没动过的
// 不问（api/manualEvents.ts 的离开提醒）。成功后回订单详情，那一句只在内存里带过去（api/eventCorrections.ts 的 keepCorrected）。
// 被拒写在这一页：already_corrected 重读订单再写看第几条；422 标到格子的回到表单。
// 判断、正文与回答的归类都在 api/eventCorrections.ts 的纯函数里，这里只接线。平台订单号与单据 ID 只在请求体里。
// 外观照 docs/design/admin-amend-models-ops/ 的 Amendment、AmendmentPhone 与 AmendmentStates；样式在 styles.css。

import { useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";

import {
  addCorrectionLine,
  backToCorrectionForm,
  checkCorrectionDuplicate,
  correctBlockText,
  correctedResult,
  correctionAnswered,
  correctionComparison,
  correctionConflictReason,
  correctionErrors,
  correctionLeaveAsk,
  correctionView,
  correctorLinkText,
  discardCorrection,
  editCorrection,
  keepCorrected,
  lineCodeOf,
  notAppliedText,
  openCorrection,
  orderLineHint,
  postCorrection,
  readCorrectionQuery,
  shownCorrectionErrors,
  startCorrectionSubmit,
  toCorrectionReview,
  type CorrectionConflictReason,
  type CorrectionDraft,
  type CorrectionState,
  type CorrectionView,
} from "../../api/eventCorrections";
import { channelName } from "../../api/listings";
import {
  ORDERS_LINK,
  clearLeaveGuard,
  currentLeaveGuard,
  loadNext,
  ordersListHref,
  setLeaveGuard,
  type NextLoad,
} from "../../api/manualEvents";
import {
  ORDER_NOT_FOUND,
  actionLabel,
  fetchOrder,
  platformOrderHref,
  type OrderEvent,
} from "../../api/platformOrders";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { isPlainClick } from "../../api/stock";
import { Notice, TimeText } from "../../components/display";
import { ConfirmDialog, FormField } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { MYT_LABEL } from "../../lib/time";
import { navigateOnPlainClick } from "../catalog/SkuPage";
import { DocumentFields } from "./DocumentFields";
import { EventCorrectionReview, type RejectionLink } from "./EventCorrectionReview";
import { DETAILS_TITLE, LOADING, NEXT, NO_PERSONAL, RETRY, TIME, TIME_HINT } from "./RegisterPage";

export const EVENT_CORRECTION_TITLE: Text = { zh: "改正这一步", en: "Amend this event" };

const INTRO: Text = {
  zh: "照卖家后台把错的改过来，没错的不用动。改正会另记一条，原来那条留着。",
  en: "Correct what is wrong against the seller center and leave the rest. The amendment is recorded as a new entry; the original stays.",
};
const BACK_TO_ORDER: Text = { zh: "返回订单", en: "Back to order" };
const WHICH_ENTRY: Text = { zh: "改的是哪一条", en: "Entry being amended" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const ORDER_ID: Text = { zh: "平台订单号", en: "Platform order ID" };
const ACTION_FIXED: Text = { zh: "动作（不能改）", en: "Event (cannot be changed)" };
const ENTRY: Text = { zh: "第几条", en: "Entry" };
const RECEIVED: Text = { zh: "收到时间", en: "Received" };
const WHY: Text = { zh: "为什么没生效", en: "Why it was not applied" };
const PREFILLED: Text = { zh: "已经照原来那条填好了。", en: "Filled in from the original entry." };
const DISCARD: Text = { zh: "作废", en: "Discard entry" };
const DISCARD_DIALOG: { readonly title: Text; readonly body: Text; readonly keep: Text; readonly go: Text } = {
  title: { zh: "作废这次改正？", en: "Discard this amendment?" },
  body: {
    zh: "改过的地方会恢复成原来的，什么都不会提交。",
    en: "Your changes go back to the original values and nothing is submitted.",
  },
  keep: { zh: "先不作废", en: "Keep it" },
  go: { zh: "作废", en: "Discard entry" },
};
const DASH = "—";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type Loaded = Extract<NextLoad, { readonly kind: "ok" }>;
type FormView = Extract<CorrectionView, { readonly kind: "form" }>;

// --- 表单 ---

interface FormProps {
  readonly state: CorrectionState;
  readonly load: Loaded;
  readonly view: FormView;
  readonly onChange: (draft: (current: CorrectionDraft) => CorrectionDraft) => void;
  readonly onNext: () => void;
  readonly onDiscard: () => void;
}

function CorrectionForm({ state, load, view, onChange, onNext, onDiscard }: FormProps) {
  const { t } = useLang();
  const id = useId();
  const { order, channels, codes } = load;
  const manualMode = load.manual.has(order.channelId);
  const { target, draft, prefilled } = state;
  const errors = state.showErrors ? correctionErrors(target, draft, manualMode) : null;
  const docErrors = shownCorrectionErrors(state, errors);
  const problem = state.formProblem;
  const why = notAppliedText(view.event.resultCode, order.stage);

  const timeField = (
    <FormField
      id={`${id}-time`}
      label={t(TIME)}
      hint={t(TIME_HINT)}
      error={errors?.platformTime == null ? null : t(errors.platformTime)}
    >
      {(control) => (
        <input
          {...control}
          type="datetime-local"
          value={draft.platformTime}
          onChange={(event) => {
            const platformTime = event.target.value;
            onChange((current) => ({ ...current, platformTime }));
          }}
        />
      )}
    </FormField>
  );

  return (
    <>
      <h1 className="page-title">{t(EVENT_CORRECTION_TITLE)}</h1>
      <p className="po-intro">{t(INTRO)}</p>
      <Notice kind="info" title={t(NO_PERSONAL.title)} detail={t(NO_PERSONAL.detail)} />
      {problem?.kind === "payload" && <Notice kind="error" title={t(problem.text)} requestId={problem.requestId} />}
      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(WHICH_ENTRY)}</h2>
        </div>
        <dl className="po-facts">
          <div>
            <dt>{t(PLATFORM)}</dt>
            <dd>{t(channelName(channels, order.channelId))}</dd>
          </div>
          <div>
            <dt>{t(ORDER_ID)}</dt>
            <dd>
              <b>{order.platformOrderId}</b>
            </dd>
          </div>
          <div>
            <dt>{t(ACTION_FIXED)}</dt>
            <dd>
              <b>{t(actionLabel(target.action))}</b>
            </dd>
          </div>
          <div>
            <dt>{t(ENTRY)}</dt>
            <dd>{view.seq}</dd>
          </div>
          <div>
            <dt>
              {t(RECEIVED)}
              {t(MYT_LABEL)}
            </dt>
            <dd>
              <TimeText value={view.event.receivedAt} />
            </dd>
          </div>
          <div>
            <dt>{t(WHY)}</dt>
            <dd>{why === null ? DASH : <b className="amend-why">{t(why)}</b>}</dd>
          </div>
        </dl>
      </section>
      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(DETAILS_TITLE[target.action])}</h2>
        </div>
        <p className="po-hint">{t(PREFILLED)}</p>
        <DocumentFields
          action={target.action}
          doc={draft.doc}
          errors={docErrors}
          manualMode={manualMode}
          timeField={timeField}
          stageFixed
          onChange={(change) => onChange((current) => ({ ...current, doc: change(current.doc) }))}
          lineHint={(lineId) => orderLineHint(lineId, order.lines, codes)}
          linesHint={null}
          linesNotice={
            problem?.kind === "lines" ? (
              <Notice kind="error" title={t(problem.text)} requestId={problem.requestId} />
            ) : undefined
          }
          onAddLine={(doc) => addCorrectionLine({ ...draft, doc }, prefilled).doc}
        />
        <div className="button-row register-buttons">
          <button type="button" className="btn btn-primary" onClick={onNext}>
            {t(NEXT)}
          </button>
          <button type="button" className="btn" onClick={onDiscard}>
            {t(DISCARD)}
          </button>
        </div>
      </section>
    </>
  );
}

// --- 读到之后：表单与复核 ---

interface FlowProps {
  readonly load: Loaded;
  readonly view: FormView;
  readonly backLink: ReactNode;
  readonly onNavigate: (to: string) => void;
}

function CorrectionFlow({ load, view, backLink, onNavigate }: FlowProps) {
  const { t } = useLang();
  const { order, channels, codes } = load;
  const rowId = order.platformOrderRowId;
  const manualMode = load.manual.has(order.channelId);
  const orderHref = platformOrderHref(rowId);
  const [state, setState] = useState<CorrectionState>(() => openCorrection(view.target));
  const [discarding, setDiscarding] = useState(false);
  // 最近一次回答是哪一种 STATE_CONFLICT；already_corrected 之后重读到的经过（找改正它的那一条是第几条）。
  const [conflict, setConflict] = useState<CorrectionConflictReason | null>(null);
  const [rereadEvents, setRereadEvents] = useState<readonly OrderEvent[] | null>(null);
  const alive = useRef(true);
  const succeeded = useRef(false);

  // 页面卸载时清掉要不要问的标记；之后才到的回答不跳转、也不留提示。
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearLeaveGuard();
    };
  }, []);

  // 每次渲染后记下现在要不要问（App 的站内跳转与下面关闭、刷新前的提示读它）。
  useEffect(() => {
    setLeaveGuard(correctionLeaveAsk(state, succeeded.current));
  });

  // 关闭与刷新用浏览器自己的提示。
  useEffect(() => {
    function warn(event: BeforeUnloadEvent) {
      if (currentLeaveGuard() === null) return;
      event.preventDefault();
    }
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
    };
  }, []);

  /** already_corrected：重读订单，找改正它的那一条是第几条；读不到照旧写看改正它的那一条。 */
  function rereadOrder() {
    setRereadEvents(null);
    void fetchOrder(rowId).then((result) => {
      if (alive.current && result.kind === "ok") setRereadEvents(result.order.events);
    });
  }

  /** 发出（或同键重发）这次提交，处理 csrf_failed 与 REQUEST_IN_PROGRESS，直到得出这次的结果。 */
  async function submitCorrection() {
    const started = startCorrectionSubmit(state);
    if (started === null) return;
    let current = started;
    setState(current);
    setConflict(null);
    for (;;) {
      const body = current.prepared?.body;
      if (body === undefined) return;
      const key = current.submission.key;
      let answer = await postCorrection(rowId, body, key);
      if (!alive.current) return;
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载、丢弃表单（第 3.3 节）。
          clearLeaveGuard();
          window.location.reload();
          return;
        }
        if (!alive.current) return;
        if (recovery.kind === "resend") answer = await postCorrection(rowId, body, key);
        if (!alive.current) return;
      }
      if (sessionRejection(answer) === "relogin") requestRelogin();
      const done = correctedResult(answer);
      if (done !== null) {
        // 成功：回订单详情（详情照常重读），那一句只在内存里带过去。
        succeeded.current = true;
        clearLeaveGuard();
        keepCorrected(rowId, done);
        onNavigate(orderHref);
        return;
      }
      current = correctionAnswered(current, answer);
      setState(current);
      const reason = correctionConflictReason(answer);
      setConflict(reason);
      if (reason === "already_corrected") rereadOrder();
      // events_pending、not_correctable 等确定的结果不自动重试；只有 REQUEST_IN_PROGRESS 等够了同键重发。
      if (current.submission.phase !== "waiting") return;
      await delay((current.submission.retryAfterSeconds ?? 1) * 1000);
      if (!alive.current) return;
      const again = startCorrectionSubmit(current);
      if (again === null) return;
      current = again;
      setState(current);
    }
  }

  /** 结果未知时回订单看有没有新的一条：这个链接不问。 */
  function checkOrder(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    clearLeaveGuard();
    onNavigate(href);
  }

  /** 作废（已经过了弹框）：恢复成照原来那条填好的样子，留在表单页，什么都不提交。 */
  function discard() {
    setDiscarding(false);
    setState((current) => discardCorrection(current));
  }

  const rejection = state.rejection;
  let rejectionLink: RejectionLink | null = null;
  if (rejection !== null) {
    if (conflict === "already_corrected") {
      rejectionLink = { label: correctorLinkText(rejection.correctedBy, rereadEvents), href: orderHref };
    } else if (rejection.orderLink) {
      rejectionLink = { label: BACK_TO_ORDER, href: orderHref };
    } else if (rejection.ordersLink) {
      rejectionLink = { label: ORDERS_LINK, href: ordersListHref() };
    }
  }
  const comparison = correctionComparison(state, lineCodeOf(order.lines, codes));

  return (
    <>
      {backLink}
      {state.stage === "review" && comparison !== null ? (
        <EventCorrectionReview
          state={state}
          platform={channelName(channels, order.channelId)}
          platformOrderId={order.platformOrderId}
          seq={view.seq}
          comparison={comparison}
          rejectionLink={rejectionLink}
          orderHref={orderHref}
          onSubmit={() => void submitCorrection()}
          onBack={() => setState((current) => backToCorrectionForm(current))}
          onDiscard={() => setDiscarding(true)}
          onCheckDuplicate={(checked) => setState((current) => checkCorrectionDuplicate(current, checked))}
          onNavigate={onNavigate}
          onCheckOrder={checkOrder}
        />
      ) : (
        <CorrectionForm
          state={state}
          load={load}
          view={view}
          onChange={(change) => setState((current) => editCorrection(current, change(current.draft)))}
          onNext={() => setState((current) => toCorrectionReview(current, manualMode))}
          onDiscard={() => setDiscarding(true)}
        />
      )}
      <ConfirmDialog
        open={discarding}
        title={t(DISCARD_DIALOG.title)}
        body={<p>{t(DISCARD_DIALOG.body)}</p>}
        confirmLabel={t(DISCARD_DIALOG.go)}
        cancelLabel={t(DISCARD_DIALOG.keep)}
        onConfirm={discard}
        onCancel={() => setDiscarding(false)}
      />
    </>
  );
}

// --- 页面 ---

export interface EventCorrectionPageProps {
  readonly platformOrderRowId: string;
  /** 地址栏的查询串：只读 event_row_id。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

type LoadView = { readonly kind: "loading" } | NextLoad;

export function EventCorrectionPage({ platformOrderRowId, search, onNavigate }: EventCorrectionPageProps) {
  const { t } = useLang();
  const [load, setLoad] = useState<LoadView>({ kind: "loading" });
  const latest = useRef(1);
  const eventRowId = readCorrectionQuery(search);

  // 打开时读一次订单、入口（connection_mode）与各行的编码；换了订单或那一条由 App 换 key。
  useEffect(() => {
    const first = 1;
    void loadNext(platformOrderRowId).then((result) => {
      if (latest.current === first) setLoad(result);
    });
  }, [platformOrderRowId]);

  /** 读失败后重试：读取中不留旧内容。 */
  function reload() {
    latest.current += 1;
    const mine = latest.current;
    setLoad({ kind: "loading" });
    void loadNext(platformOrderRowId).then((result) => {
      if (latest.current === mine) setLoad(result);
    });
  }

  const orderHref = platformOrderHref(platformOrderRowId);
  const ordersHref = ordersListHref();
  const backToOrder = (
    <a className="back-link" href={orderHref} onClick={navigateOnPlainClick(orderHref, onNavigate)}>
      {t(BACK_TO_ORDER)}
    </a>
  );
  const linkBelow = (href: string, text: Text) => (
    <div className="stock-ops-link">
      <a href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
        {t(text)}
      </a>
    </div>
  );
  const title = <h1 className="page-title">{t(EVENT_CORRECTION_TITLE)}</h1>;

  if (load.kind === "loading") {
    return (
      <>
        {backToOrder}
        {title}
        <div className="table-card">
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        </div>
      </>
    );
  }
  if (load.kind === "failed") {
    // 没读到：不显示表单。
    return (
      <>
        {backToOrder}
        {title}
        <Notice kind="error" title={t(load.text)} requestId={load.requestId} action={{ label: t(RETRY), onClick: reload }} />
      </>
    );
  }
  if (load.kind === "notFound") {
    return (
      <>
        {title}
        <Notice kind="error" title={t(ORDER_NOT_FOUND)} />
        {linkBelow(ordersHref, ORDERS_LINK)}
      </>
    );
  }

  const view = correctionView(load.order, eventRowId);
  if (view.kind === "blocked") {
    // 打开时就不能改正：不显示表单，写原因并给返回订单。
    const text = correctBlockText(view.block);
    return (
      <>
        {backToOrder}
        {title}
        <Notice kind="info" title={t(text.title)} detail={t(text.detail)} />
        {linkBelow(orderHref, BACK_TO_ORDER)}
      </>
    );
  }
  return <CorrectionFlow load={load} view={view} backLink={backToOrder} onNavigate={onNavigate} />;
}
