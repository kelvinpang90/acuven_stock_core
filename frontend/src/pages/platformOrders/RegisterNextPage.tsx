// 从订单详情登记下一步（/admin/platform-orders/register?platform_order_row_id=；docs/ADMIN_FRONTEND.md 第 2.1、2.4、4.2、
// 4.3、4.7、5 节，契约 §5.10 第 4 步的阶段判定与后台的人工操作）：打开时重读订单（读失败给重试、不显示表单；不存在写没有
// 这张订单）；入口已停用、没有能登记的动作都不显示表单，写明并给返回订单。上面写平台、订单号与阶段，都不能改；动作只列能
// 登记的，只有一个时直接选好。各行从订单带出平台行 ID、SKU、件数与已取消，只填这一步的件数（不预填）；取消按阶段知道扣没扣过
// 库存，不再问。单据 ID、平台没有给 ID 与发生时间用 DocumentFields，复核、提交、被拒、可能重复与离开提醒用 RegisterReview 与
// api/manualEvents.ts 写好的。复核里作废回到订单详情；成功后回订单详情，提示与人工登记相同。被拒的另给重新读取订单（填的
// 内容会清空）；422 指到这张表单没有的一格时写订单刚有变化。
// 判断、正文与回答的归类都在 api/manualEvents.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-counts-orders/ 的 RegisterNext、RegisterNextPhone、RegisterForms 里从订单详情进来的两格与
// RegisterStates 里从订单详情进来的几格；样式在 styles.css。

import { useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";

import { CODES_NOT_LOADED, channelName, type SkusResult } from "../../api/listings";
import {
  ACTION_HINTS,
  ORDER_CHANGED_TEXT,
  RELOAD_CLEARS,
  answeredNext,
  backToForm,
  checkDuplicate,
  clearLeaveGuard,
  currentLeaveGuard,
  docLineErrorsAt,
  editNext,
  isDocumentAction,
  keepRegistered,
  loadNext,
  nextCountCells,
  nextErrors,
  nextLeaveAsk,
  nextToReview,
  nextView,
  openNext,
  pickNext,
  postRegister,
  registerSuccess,
  setLeaveGuard,
  shownNextDocumentErrors,
  startSubmit,
  updateDocLine,
  type DocLine,
  type DocumentAction,
  type DocumentDraft,
  type DocumentErrors,
  type NextAction,
  type NextCountCell,
  type NextLoad,
  type NextState,
} from "../../api/manualEvents";
import {
  NOT_LINKED,
  NO_FILTER,
  RELOAD_ORDER,
  actionLabel,
  lineSkuCell,
  platformOrderHref,
  platformOrdersHref,
  type OrderDetail,
  type OrderLine,
} from "../../api/platformOrders";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { isPlainClick } from "../../api/stock";
import { Notice } from "../../components/display";
import { ConfirmDialog, FormField } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { isLocked } from "../../lib/submission";
import { navigateOnPlainClick } from "../catalog/SkuPage";
import {
  CANCELLED_TOTAL,
  CANCEL_QUANTITY,
  DocumentFields,
  LINE_ID,
  PACKAGE_QUANTITY,
  SELLABLE,
  UNSELLABLE,
} from "./DocumentFields";
import { StageBadge } from "./PlatformOrdersPage";
import {
  DETAILS_TITLE,
  DISCARD,
  DISCARD_DIALOG,
  LOADING,
  NEXT,
  NO_PERSONAL,
  READY_TEXT,
  RETRY,
  TIME,
  TIME_HINT,
  WHAT_HAPPENED,
} from "./RegisterPage";
import { RegisterReview } from "./RegisterReview";

export const REGISTER_NEXT_TITLE: Text = { zh: "登记下一步", en: "Enter next event" };

const BACK_TO_ORDER: Text = { zh: "返回订单", en: "Back to order" };
const BACK_TO_ORDERS: Text = { zh: "返回平台订单", en: "Back to platform orders" };
const NOT_FOUND: Text = { zh: "没有这张订单", en: "There is no such order" };
const WHICH_ORDER: Text = { zh: "哪张单", en: "Which order" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const ORDER_ID: Text = { zh: "平台订单号", en: "Platform order ID" };
const STAGE: Text = { zh: "阶段", en: "Stage" };
const SKU: Text = { zh: "SKU", en: "SKU" };
const QUANTITY: Text = { zh: "件数", en: "Quantity" };
const CANCELLED: Text = { zh: "已取消", en: "Cancelled" };
const LINES_HINTS: Readonly<Record<"cancelled" | "shipped" | "return_received", Text>> = {
  cancelled: { zh: "没取消的行空着。", en: "Leave lines that were not cancelled empty." },
  shipped: {
    zh: "不在这个包裹里的行空着。分几个包裹寄的，一个包裹登记一次。",
    en: "Leave lines that are not in this package empty. If the order went out in several packages, enter each one separately.",
  },
  return_received: {
    zh: "没退的行空着。两格只填一格的，另一格算 0。",
    en: "Leave lines with no returns empty. If you fill in only one of the two, the other counts as 0.",
  },
};

function units(n: number): Text {
  return { zh: `${String(n)} 件`, en: n === 1 ? "1 unit" : `${String(n)} units` };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// --- 各行：带出的行，只填这一步的件数 ---

type CountKey = NextCountCell;

/** 这个动作每行填的件数格子（nextCountCells）与各格的名字；交运的件数是这个包裹里的。 */
function countFields(action: DocumentAction, doc: DocumentDraft): readonly { readonly key: CountKey; readonly label: Text }[] {
  const labels: Readonly<Record<CountKey, Text>> = {
    quantity: action === "shipped" ? PACKAGE_QUANTITY : CANCEL_QUANTITY,
    cancelledTotal: CANCELLED_TOTAL,
    sellable: SELLABLE,
    unsellable: UNSELLABLE,
  };
  return nextCountCells(action, doc).map((key) => ({ key, label: labels[key] }));
}

function countPatch(key: CountKey, value: string): Partial<Omit<DocLine, "key">> {
  switch (key) {
    case "quantity":
      return { quantity: value };
    case "cancelledTotal":
      return { cancelledTotal: value };
    case "sellable":
      return { sellable: value };
    case "unsellable":
      return { unsellable: value };
  }
}

function SkuText({ line, codes, card }: { readonly line: OrderLine; readonly codes: SkusResult; readonly card: boolean }) {
  const { t } = useLang();
  const cell = lineSkuCell(line, codes);
  if (cell.kind === "notLinked") return <span className="po-not-linked">{t(NOT_LINKED)}</span>;
  if (cell.kind !== "code") return <span className="import-code">{cell.skuId}</span>;
  return (
    <>
      {cell.code}
      {!card && cell.name !== null && <span className="po-sub">{cell.name}</span>}
    </>
  );
}

function skuName(line: OrderLine, codes: SkusResult): string | null {
  const cell = lineSkuCell(line, codes);
  return cell.kind === "code" ? cell.name : null;
}

/** 桌面表格里的件数格：label 只给读屏。 */
function CountInput({
  id,
  label,
  value,
  error,
  onChange,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly error: string | null;
  readonly onChange: (value: string) => void;
}) {
  const errorId = `${id}-error`;
  return (
    <div className="field register-next-input">
      <label htmlFor={id} className="visually-hidden">
        {label}
      </label>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        value={value}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={error === null ? undefined : errorId}
        onChange={(event) => onChange(event.target.value)}
      />
      {error !== null && (
        <div id={errorId} className="field-error">
          {error}
        </div>
      )}
    </div>
  );
}

interface LinesProps {
  readonly action: DocumentAction;
  readonly doc: DocumentDraft;
  readonly order: OrderDetail;
  readonly codes: SkusResult;
  readonly errors: DocumentErrors | null;
  readonly onChange: (key: number, patch: Partial<Omit<DocLine, "key">>) => void;
}

function NextLines({ action, doc, order, codes, errors, onChange }: LinesProps) {
  const { t } = useLang();
  const id = useId();
  const fields = countFields(action, doc);
  const rows = doc.lines.flatMap((line, index) => {
    const orderLine = order.lines.find((candidate) => candidate.platformLineId === line.lineId);
    return orderLine === undefined ? [] : [{ line, index, orderLine }];
  });
  const shown = (text: Text | null) => (text === null ? null : t(text));

  return (
    <>
      {codes.kind !== "ok" && <Notice kind="warning" title={t(CODES_NOT_LOADED)} />}
      <div className="po-block">
        <div className="table-card po-lines-table-card">
          <div className="table-scroll">
            <table className="sku-table po-detail-table register-next-table">
              <thead>
                <tr>
                  <th scope="col">{t(LINE_ID)}</th>
                  <th scope="col">{t(SKU)}</th>
                  <th scope="col" className="num">
                    {t(QUANTITY)}
                  </th>
                  <th scope="col" className="num">
                    {t(CANCELLED)}
                  </th>
                  {fields.map((field) => (
                    <th key={field.key} scope="col" className="num">
                      {t(field.label)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map(({ line, index, orderLine }) => {
                  const e = docLineErrorsAt(errors, index);
                  return (
                    <tr key={line.key}>
                      <th scope="row" className="sku-id">
                        {line.lineId}
                      </th>
                      <td>
                        <SkuText line={orderLine} codes={codes} card={false} />
                      </td>
                      <td className="num po-strong">{orderLine.quantity}</td>
                      <td className="num">{orderLine.cancelledQty}</td>
                      {fields.map((field) => (
                        <td key={field.key} className="num">
                          <CountInput
                            id={`${id}-t-${String(line.key)}-${field.key}`}
                            label={`${t(field.label)} · ${t(LINE_ID)} ${line.lineId}`}
                            value={line[field.key]}
                            error={shown(e[field.key])}
                            onChange={(value) => onChange(line.key, countPatch(field.key, value))}
                          />
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        <ul className="po-cards po-detail-cards">
          {rows.map(({ line, index, orderLine }) => {
            const e = docLineErrorsAt(errors, index);
            const name = skuName(orderLine, codes);
            return (
              <li key={line.key} className="po-card register-next-card">
                <div className="po-card-head">
                  <b className="po-card-title">
                    <SkuText line={orderLine} codes={codes} card />
                  </b>
                  <span className="po-card-qty">{t(units(orderLine.quantity))}</span>
                </div>
                {name !== null && <div className="po-card-sub">{name}</div>}
                <dl className="po-card-grid">
                  <div>
                    <dt>{t(LINE_ID)}</dt>
                    <dd className="sku-id">{line.lineId}</dd>
                  </div>
                  <div>
                    <dt>{t(CANCELLED)}</dt>
                    <dd>{orderLine.cancelledQty}</dd>
                  </div>
                </dl>
                {fields.map((field) => (
                  <FormField
                    key={field.key}
                    id={`${id}-c-${String(line.key)}-${field.key}`}
                    label={t(field.label)}
                    error={shown(e[field.key])}
                  >
                    {(control) => (
                      <input
                        {...control}
                        type="text"
                        inputMode="numeric"
                        autoComplete="off"
                        value={line[field.key]}
                        onChange={(event) => onChange(line.key, countPatch(field.key, event.target.value))}
                      />
                    )}
                  </FormField>
                ))}
              </li>
            );
          })}
        </ul>
      </div>
      <p className="po-hint">{t(LINES_HINTS[action])}</p>
    </>
  );
}

// --- 表单 ---

type Loaded = Extract<NextLoad, { readonly kind: "ok" }>;

interface FormProps {
  readonly state: NextState;
  readonly load: Loaded;
  readonly actions: readonly NextAction[];
  readonly onPick: (action: NextAction) => void;
  readonly onChange: (change: (state: NextState) => NextState) => void;
  readonly onNext: () => void;
  readonly onDiscard: () => void;
  readonly onReload: () => void;
}

function NextForm({ state, load, actions, onPick, onChange, onNext, onDiscard, onReload }: FormProps) {
  const { t } = useLang();
  const id = useId();
  const { order, channels, codes } = load;
  const manualMode = load.manual.has(order.channelId);
  const { reg, picked } = state;
  const { draft } = reg;
  const errors = reg.showErrors ? nextErrors(state, order, manualMode) : null;
  const docErrors = shownNextDocumentErrors(state, errors);
  const shown = (text: Text | null | undefined) => (text == null ? null : t(text));
  const problem = reg.formProblem;
  const actionErrorId = `${id}-action-error`;

  const timeField = (
    <FormField id={`${id}-time`} label={t(TIME)} hint={t(TIME_HINT)} error={shown(errors?.platformTime)}>
      {(control) => (
        <input
          {...control}
          type="datetime-local"
          value={draft.platformTime}
          onChange={(event) => {
            const platformTime = event.target.value;
            onChange((current) => editNext(current, (d) => ({ ...d, platformTime })));
          }}
        />
      )}
    </FormField>
  );

  const buttons = (
    <>
      {errors?.noLines != null && <Notice kind="error" title={t(errors.noLines)} />}
      <div className="button-row register-buttons">
        <button type="button" className="btn btn-primary" onClick={onNext}>
          {t(NEXT)}
        </button>
        <button type="button" className="btn" onClick={onDiscard}>
          {t(DISCARD)}
        </button>
      </div>
    </>
  );

  return (
    <>
      <h1 className="page-title">{t(REGISTER_NEXT_TITLE)}</h1>
      <Notice kind="info" title={t(NO_PERSONAL.title)} detail={t(NO_PERSONAL.detail)} />
      {problem?.kind === "mismatch" && (
        <Notice
          kind="error"
          title={t(ORDER_CHANGED_TEXT.title)}
          detail={`${t(ORDER_CHANGED_TEXT.detail)} ${t(RELOAD_CLEARS)}`}
          requestId={problem.requestId}
          action={{ label: t(RELOAD_ORDER), onClick: onReload }}
        />
      )}
      {problem !== null && problem.kind !== "mismatch" && (
        <div className="register-reload">
          <button type="button" className="btn" onClick={onReload}>
            {t(RELOAD_ORDER)}
          </button>
          <span className="po-hint">{t(RELOAD_CLEARS)}</span>
        </div>
      )}
      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(WHICH_ORDER)}</h2>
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
            <dt>{t(STAGE)}</dt>
            <dd>
              <StageBadge stage={order.stage} />
            </dd>
          </div>
        </dl>
        <fieldset className="register-actions" aria-describedby={errors?.action == null ? undefined : actionErrorId}>
          <legend>{t(WHAT_HAPPENED)}</legend>
          <div className="register-action-grid register-next-actions">
            {actions.map((action) => {
              const checked = picked && draft.action === action;
              return (
                <label key={action} className={checked ? "register-action register-action-checked" : "register-action"}>
                  <input
                    type="radio"
                    name={`${id}-action`}
                    value={action}
                    checked={checked}
                    onChange={() => onPick(action)}
                  />
                  <span>
                    <b className="register-action-name">{t(actionLabel(action))}</b>
                    <span className="register-action-hint">{t(ACTION_HINTS[action])}</span>
                  </span>
                </label>
              );
            })}
          </div>
          {errors?.action != null && (
            <div id={actionErrorId} className="field-error register-next-action-error">
              {t(errors.action)}
            </div>
          )}
        </fieldset>
        {!picked && buttons}
      </section>

      {picked && (
        <section className="sku-section">
          <div className="sku-section-head">
            <h2>{t(DETAILS_TITLE[draft.action])}</h2>
          </div>
          {isDocumentAction(draft.action) ? (
            <DocumentFields
              action={draft.action}
              doc={draft.doc}
              errors={docErrors}
              manualMode={manualMode}
              timeField={timeField}
              stageFixed
              onChange={(change) => onChange((current) => editNext(current, (d) => ({ ...d, doc: change(d.doc) })))}
              lines={
                <NextLines
                  action={draft.action}
                  doc={draft.doc}
                  order={order}
                  codes={codes}
                  errors={docErrors}
                  onChange={(key, patch) =>
                    onChange((current) => editNext(current, (d) => ({ ...d, doc: updateDocLine(d.doc, key, patch) })))
                  }
                />
              }
            />
          ) : (
            <>
              <p className="register-text">{t(READY_TEXT)}</p>
              <div className="register-time">{timeField}</div>
            </>
          )}
          {buttons}
        </section>
      )}
    </>
  );
}

// --- 读到之后：表单与复核 ---

interface FlowProps {
  readonly load: Loaded;
  readonly actions: readonly NextAction[];
  readonly backLink: ReactNode;
  readonly onNavigate: (to: string) => void;
  readonly onReload: () => void;
}

function NextFlow({ load, actions, backLink, onNavigate, onReload }: FlowProps) {
  const { t } = useLang();
  const { order, channels } = load;
  const manualMode = load.manual.has(order.channelId);
  const orderHref = platformOrderHref(order.platformOrderRowId);
  const [state, setState] = useState<NextState>(() => openNext(order, actions));
  const [discarding, setDiscarding] = useState(false);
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
    setLeaveGuard(nextLeaveAsk(state, succeeded.current));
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

  function setReg(reg: NextState["reg"]) {
    setState((current) => ({ ...current, reg }));
  }

  /** 发出（或同键重发）这次提交，处理 csrf_failed 与 REQUEST_IN_PROGRESS，直到得出这次的结果。 */
  async function submitEntry() {
    const started = startSubmit(state.reg);
    if (started === null || started.prepared === null) return;
    const body = started.prepared.body;
    let current = started;
    setReg(current);
    for (;;) {
      const key = current.submission.key;
      let answer = await postRegister(body, key);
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
        if (recovery.kind === "resend") answer = await postRegister(body, key);
        if (!alive.current) return;
      }
      if (sessionRejection(answer) === "relogin") requestRelogin();
      // 订单已经变了、回答是 ignored 的也照成功处理：提示写之前已经做过。
      const done = registerSuccess(answer, body);
      if (done !== null) {
        succeeded.current = true;
        clearLeaveGuard();
        if (done.kind === "order") keepRegistered(done.platformOrderRowId, done.notice);
        onNavigate(done.kind === "order" ? done.href : orderHref);
        return;
      }
      // 422 按这张表单归类：指到表单没有的一格写订单刚有变化，件数格换回填了的那一行。
      const next = answeredNext({ ...state, reg: current }, answer);
      current = next.reg;
      setReg(current);
      if (current.submission.phase !== "waiting") return;
      await delay((current.submission.retryAfterSeconds ?? 1) * 1000);
      if (!alive.current) return;
      const again = startSubmit(current);
      if (again === null) return;
      current = again;
      setReg(current);
    }
  }

  /** 结果未知时去平台订单看有没有登记上：这个链接不问。 */
  function checkOrders(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    clearLeaveGuard();
    onNavigate(href);
  }

  /** 作废（已经过了对话框）：复核里回到订单详情；表单上清空、重新带出各行。在路上与结果未知时不动。 */
  function discard() {
    setDiscarding(false);
    if (isLocked(state.reg.submission)) return;
    if (state.reg.stage === "review") {
      succeeded.current = true;
      clearLeaveGuard();
      onNavigate(orderHref);
      return;
    }
    setState(openNext(order, actions));
  }

  return (
    <>
      {backLink}
      {state.reg.stage === "review" ? (
        <RegisterReview
          state={state.reg}
          channels={channels}
          onSubmit={() => void submitEntry()}
          onBack={() => setState((current) => ({ ...current, reg: backToForm(current.reg) }))}
          onDiscard={() => setDiscarding(true)}
          onCheckDuplicate={(checked) => setState((current) => ({ ...current, reg: checkDuplicate(current.reg, checked) }))}
          onNavigate={onNavigate}
          onCheckOrders={checkOrders}
          onReload={onReload}
        />
      ) : (
        <NextForm
          state={state}
          load={load}
          actions={actions}
          onPick={(action) => setState((current) => pickNext(current, order, action))}
          onChange={setState}
          onNext={() => setState((current) => nextToReview(current, order, manualMode))}
          onDiscard={() => setDiscarding(true)}
          onReload={onReload}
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

export interface RegisterNextPageProps {
  readonly platformOrderRowId: string;
  readonly onNavigate: (to: string) => void;
}

type LoadView = { readonly kind: "loading" } | NextLoad;

export function RegisterNextPage({ platformOrderRowId, onNavigate }: RegisterNextPageProps) {
  const { t } = useLang();
  const [load, setLoad] = useState<LoadView>({ kind: "loading" });
  // 第几次读：只收最近一次的回答；也当表单的 key，重新读取后表单从头来。
  const [seq, setSeq] = useState(1);
  const latest = useRef(1);

  // 打开时读一次订单、入口与各行的编码；换了订单由 App 换 key。
  useEffect(() => {
    const first = 1;
    void loadNext(platformOrderRowId).then((result) => {
      if (latest.current === first) setLoad(result);
    });
  }, [platformOrderRowId]);

  /** 重试与重新读取订单：读取中不留旧内容，填的内容清空。 */
  function reload() {
    latest.current += 1;
    const mine = latest.current;
    setSeq(mine);
    setLoad({ kind: "loading" });
    void loadNext(platformOrderRowId).then((result) => {
      if (latest.current === mine) setLoad(result);
    });
  }

  const orderHref = platformOrderHref(platformOrderRowId);
  const ordersHref = platformOrdersHref(NO_FILTER);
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
  const title = <h1 className="page-title">{t(REGISTER_NEXT_TITLE)}</h1>;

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
    // 订单没读到：不显示表单。
    return (
      <>
        {backToOrder}
        {title}
        <Notice kind="error" title={t(load.text)} requestId={load.requestId} action={{ label: t(RETRY), onClick: reload }} />
        {linkBelow(ordersHref, BACK_TO_ORDERS)}
      </>
    );
  }
  if (load.kind === "notFound") {
    return (
      <>
        {backToOrder}
        {title}
        <Notice kind="error" title={t(NOT_FOUND)} />
        {linkBelow(ordersHref, BACK_TO_ORDERS)}
      </>
    );
  }

  const view = nextView(load.order, load.channels);
  if (view.kind !== "form") {
    // 入口已停用或没有能登记的动作：不显示表单。
    return (
      <>
        {title}
        <Notice kind={view.kind === "inactive" ? "warning" : "info"} title={t(view.text)} />
        {linkBelow(orderHref, BACK_TO_ORDER)}
      </>
    );
  }
  return (
    <NextFlow key={seq} load={load} actions={view.actions} backLink={backToOrder} onNavigate={onNavigate} onReload={reload} />
  );
}
