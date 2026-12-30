// 人工登记（/admin/platform-orders/register；docs/ADMIN_FRONTEND.md 第 2.4、4.2、4.3、4.4、4.7、5 节；PLATFORM_CHANNELS
// 第 6.2 节第 2、4 条）：平台（只列启用中的 platform 入口）、平台订单号、发生了什么（新订单、待发货、取消、交运、退货验收），
// 新订单填 1 到 100 行；取消、交运与退货验收的字段在 DocumentFields（平台没有给 ID 只在人工模式的平台显示）；都可填平台上的
// 发生时间。点下一步全查一遍，都对才换成复核（RegisterReview，同一个网址）；422 的 details.field 是单据 ID 或平台没有给 ID 时
// 回到表单标在那一格，表单没有那一格时在表单上面写订单的状态和选的不一样。
// 成功后去订单详情，提示经 api/manualEvents.ts 带过去。填了内容还没提交、提交中与结果未知时，站内跳转先问（App 读
// api/manualEvents.ts 的标记），关闭与刷新用浏览器自己的提示；卸载时清掉标记，离开之后才到的回答不跳转、也不留提示。
// 草稿只在内存里。判断、正文与回答的归类都在 api/manualEvents.ts 的纯函数里，这里只接线。
// 动作下面一句指路：登记过的单从订单详情点登记下一步（RegisterNextPage，CORE-TASK-180），链到平台订单列表。
// 外观照 docs/design/admin-counts-orders/ 的 Register、RegisterPhone、RegisterForms（从订单详情进来的两格除外）、
// RegisterStates 里有几处没填对与除从订单详情进来以外的几格；样式在 styles.css。

import { useEffect, useId, useRef, useState, type MouseEvent } from "react";

import { CODES_NOT_LOADED, channelName, type PlatformChannel } from "../../api/listings";
import {
  ACTION_HINTS,
  LINES_MAX,
  MISMATCH_TEXT,
  OWN_IDS,
  REGISTER_ACTIONS,
  addLine,
  answered,
  backToForm,
  checkDuplicate,
  clearLeaveGuard,
  currentLeaveGuard,
  discardDraft,
  draftErrors,
  editDraft,
  isDocumentAction,
  isRegisterAction,
  keepRegistered,
  lineErrorsAt,
  listingChoices,
  listingIdsHint,
  loadRegister,
  openRegister,
  ordersListHref,
  postRegister,
  registerLeaveAsk,
  registerSuccess,
  removeLine,
  setLeaveGuard,
  shownDocumentErrors,
  startSubmit,
  toReview,
  updateLine,
  withAction,
  withChannel,
  type Draft,
  type DraftErrors,
  type DraftLine,
  type ListingChoice,
  type RegisterLoad,
  type RegisterState,
} from "../../api/manualEvents";
import { actionLabel } from "../../api/platformOrders";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { isPlainClick } from "../../api/stock";
import { Notice } from "../../components/display";
import { ConfirmDialog, FormField } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { navigateOnPlainClick } from "../catalog/SkuPage";
import { DocumentFields } from "./DocumentFields";
import { RegisterReview } from "./RegisterReview";

export const REGISTER_TITLE: Text = { zh: "人工登记", en: "Manual entry" };

const INTRO: Text = {
  zh: "平台订单还不会自动进来时，照卖家后台一步一步登记。一次登记一个动作。",
  en: "While platform orders do not arrive automatically, enter them here step by step from the seller center. One event at a time.",
};
// 带 export 的几句登记下一步（RegisterNextPage）也用。
export const NO_PERSONAL: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "只填平台给的编号和件数", en: "Enter only platform IDs and quantities" },
  detail: { zh: "不要填顾客的姓名、电话、地址。", en: "Do not enter customer names, phone numbers or addresses." },
};
export const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
export const RETRY: Text = { zh: "重试", en: "Retry" };
const NO_CHANNELS: Text = { zh: "还没有启用的平台入口。", en: "No active platform channels yet." };
const WHICH_ORDER: Text = { zh: "哪张单", en: "Which order" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const ORDER_ID: Text = { zh: "平台订单号", en: "Platform order ID" };
export const WHAT_HAPPENED: Text = { zh: "发生了什么", en: "What happened" };
const NEXT_POINTER: Text = {
  zh: "登记过的单，从订单详情点“登记下一步”，各行会自动带出来。",
  en: "For an order already entered, open it and choose “Enter next event”. Its lines are filled in for you.",
};
const GO_ORDERS: Text = { zh: "去平台订单", en: "Go to platform orders" };
export const DETAILS_TITLE: Readonly<Record<Draft["action"], Text>> = {
  created: { zh: "新订单的内容", en: "New order details" },
  ready_to_ship: { zh: "待发货的内容", en: "Ready to ship details" },
  cancelled: { zh: "取消的内容", en: "Cancellation details" },
  shipped: { zh: "交运的内容", en: "Dispatch details" },
  return_received: { zh: "退货验收的内容", en: "Return received details" },
};
const LINES_HINT: Text = {
  zh: "平台行 ID 照卖家后台填。同一张单以后再登记，同一行要填一样的。",
  en: "Copy the platform line ID from the seller center. Use the same ID for the same line in later entries.",
};
export const READY_TEXT: Text = {
  zh: "订单已付款、可以寄了。提交后扣库存。不用填行。",
  en: "The order is paid and ready to send. Submitting deducts stock. No lines needed.",
};
const REMOVE: Text = { zh: "移除", en: "Remove" };
const ADD_LINE: Text = { zh: "加一行", en: "Add row" };
const LINE_ID: Text = { zh: "平台行 ID", en: "Platform line ID" };
const LISTING: Text = { zh: "平台商品（按 SKU 选）", en: "Platform listing (by SKU)" };
const CHOOSE: Text = { zh: "请选", en: "Choose" };
const OWN_OPTION: Text = { zh: "没挂上 SKU，自己填 ID", en: "Not linked, enter IDs" };
const ITEM_ID: Text = { zh: "平台商品 ID", en: "Platform item ID" };
const MODEL_ID: Text = { zh: "规格 ID", en: "Variation ID" };
const MODEL_HINT: Text = { zh: "没有规格就填减号 -", en: "If there is none, enter a hyphen -" };
const OWN_HINT: Text = {
  zh: "可以登记，但订单会停在待处理，挂上 SKU 之后再继续。",
  en: "You can enter it, but the order will be held until you link the listing to a SKU.",
};
const QUANTITY: Text = { zh: "件数", en: "Quantity" };
export const TIME: Text = { zh: "平台上的发生时间（UTC+8，可不填）", en: "Time on the platform (UTC+8, optional)" };
export const TIME_HINT: Text = {
  zh: "照卖家后台填。不填就按提交的时间算。",
  en: "Copy it from the seller center. If empty, the time you submit is used.",
};
export const NEXT: Text = { zh: "下一步：复核", en: "Next: review" };
export const DISCARD: Text = { zh: "作废", en: "Discard entry" };
export const DISCARD_DIALOG: { readonly title: Text; readonly body: Text; readonly keep: Text; readonly go: Text } = {
  title: { zh: "作废这次登记？", en: "Discard this entry?" },
  body: { zh: "填的内容会清空，什么都不会登记。", en: "The form is cleared and nothing is entered." },
  keep: { zh: "先不作废", en: "Keep it" },
  go: { zh: "作废", en: "Discard entry" },
};

function rowTitle(n: number): Text {
  return { zh: `第 ${String(n)} 行`, en: `Row ${String(n)}` };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// --- 一行 ---

interface LineProps {
  readonly line: DraftLine;
  readonly index: number;
  readonly count: number;
  readonly choices: readonly ListingChoice[];
  readonly errors: DraftErrors | null;
  readonly onChange: (key: number, change: Partial<Omit<DraftLine, "key">>) => void;
  readonly onRemove: (key: number) => void;
}

function LineCard({ line, index, count, choices, errors, onChange, onRemove }: LineProps) {
  const { t } = useLang();
  const id = useId();
  const own = line.listing === OWN_IDS;
  const chosen = choices.find((choice) => choice.listingId === line.listing);
  const e = lineErrorsAt(errors, index);
  const shown = (text: Text | null) => (text === null ? null : t(text));
  return (
    <li className="register-line">
      <div className="register-line-head">
        <b>{t(rowTitle(index + 1))}</b>
        <button type="button" className="btn-link" disabled={count <= 1} onClick={() => onRemove(line.key)}>
          {t(REMOVE)}
        </button>
      </div>
      <div className={own ? "register-line-grid register-line-grid-own" : "register-line-grid"}>
        <FormField id={`${id}-line`} label={t(LINE_ID)} error={shown(e.lineId)}>
          {(control) => (
            <input
              {...control}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={line.lineId}
              onChange={(event) => onChange(line.key, { lineId: event.target.value })}
            />
          )}
        </FormField>
        <FormField
          id={`${id}-listing`}
          label={t(LISTING)}
          hint={chosen === undefined ? null : t(listingIdsHint(chosen.itemId, chosen.modelId))}
          error={shown(e.listing)}
        >
          {(control) => (
            <select {...control} value={line.listing} onChange={(event) => onChange(line.key, { listing: event.target.value })}>
              <option value="">{t(CHOOSE)}</option>
              {choices.map((choice) => (
                <option key={choice.listingId} value={choice.listingId}>
                  {choice.label}
                </option>
              ))}
              <option value={OWN_IDS}>{t(OWN_OPTION)}</option>
            </select>
          )}
        </FormField>
        {own && (
          <>
            <FormField id={`${id}-item`} label={t(ITEM_ID)} error={shown(e.itemId)}>
              {(control) => (
                <input
                  {...control}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={line.itemId}
                  onChange={(event) => onChange(line.key, { itemId: event.target.value })}
                />
              )}
            </FormField>
            <FormField id={`${id}-model`} label={t(MODEL_ID)} hint={t(MODEL_HINT)} error={shown(e.modelId)}>
              {(control) => (
                <input
                  {...control}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={line.modelId}
                  onChange={(event) => onChange(line.key, { modelId: event.target.value })}
                />
              )}
            </FormField>
          </>
        )}
        <FormField id={`${id}-qty`} label={t(QUANTITY)} error={shown(e.quantity)}>
          {(control) => (
            <input
              {...control}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={line.quantity}
              onChange={(event) => onChange(line.key, { quantity: event.target.value })}
            />
          )}
        </FormField>
      </div>
      {own && <p className="po-hint">{t(OWN_HINT)}</p>}
    </li>
  );
}

// --- 表单 ---

interface FormProps {
  readonly state: RegisterState;
  readonly channels: readonly PlatformChannel[];
  readonly choices: readonly ListingChoice[];
  readonly codesFailed: boolean;
  /** connection_mode 为 manual 的入口。 */
  readonly manual: ReadonlySet<string>;
  readonly onDraft: (change: (draft: Draft) => Draft) => void;
  readonly onNext: () => void;
  readonly onDiscard: () => void;
  readonly onNavigate: (to: string) => void;
}

function RegisterForm({ state, channels, choices, codesFailed, manual, onDraft, onNext, onDiscard, onNavigate }: FormProps) {
  const { t } = useLang();
  const id = useId();
  const ordersHref = ordersListHref();
  const { draft } = state;
  const errors = state.showErrors ? draftErrors(draft, channels, choices, manual) : null;
  const docErrors = shownDocumentErrors(state, errors);
  const shown = (text: Text | null | undefined) => (text == null ? null : t(text));
  const problem = state.formProblem;

  const timeField = (
    <FormField id={`${id}-time`} label={t(TIME)} hint={t(TIME_HINT)} error={shown(errors?.platformTime)}>
      {(control) => (
        <input
          {...control}
          type="datetime-local"
          value={draft.platformTime}
          onChange={(event) => {
            const platformTime = event.target.value;
            onDraft((current) => ({ ...current, platformTime }));
          }}
        />
      )}
    </FormField>
  );

  return (
    <>
      <h1 className="page-title">{t(REGISTER_TITLE)}</h1>
      <p className="po-intro">{t(INTRO)}</p>
      <Notice kind="info" title={t(NO_PERSONAL.title)} detail={t(NO_PERSONAL.detail)} />
      {problem?.kind === "mismatch" && (
        <Notice
          kind="error"
          title={t(MISMATCH_TEXT.title)}
          detail={t(MISMATCH_TEXT.detail)}
          requestId={problem.requestId}
        />
      )}
      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(WHICH_ORDER)}</h2>
        </div>
        <div className="register-order">
          <FormField id={`${id}-channel`} label={t(PLATFORM)} error={shown(errors?.channel)}>
            {(control) => (
              <select
                {...control}
                value={draft.channelId}
                onChange={(event) => {
                  const channelId = event.target.value;
                  onDraft((current) => withChannel(current, channelId));
                }}
              >
                {channels.map((channel) => (
                  <option key={channel.channelId} value={channel.channelId}>
                    {t(channelName(channels, channel.channelId))}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField id={`${id}-order`} label={t(ORDER_ID)} error={shown(errors?.orderId)}>
            {(control) => (
              <input
                {...control}
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={draft.orderId}
                onChange={(event) => {
                  const orderId = event.target.value;
                  onDraft((current) => ({ ...current, orderId }));
                }}
              />
            )}
          </FormField>
        </div>
        <fieldset className="register-actions">
          <legend>{t(WHAT_HAPPENED)}</legend>
          <div className="register-action-grid">
            {REGISTER_ACTIONS.map((action) => {
              const checked = draft.action === action;
              return (
                <label key={action} className={checked ? "register-action register-action-checked" : "register-action"}>
                  <input
                    type="radio"
                    name={`${id}-action`}
                    value={action}
                    checked={checked}
                    onChange={(event) => {
                      const value = event.target.value;
                      if (isRegisterAction(value)) onDraft((current) => withAction(current, value));
                    }}
                  />
                  <span>
                    <b className="register-action-name">{t(actionLabel(action))}</b>
                    <span className="register-action-hint">{t(ACTION_HINTS[action])}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
        <p className="po-hint">
          {t(NEXT_POINTER)}{" "}
          <a className="register-pointer-link" href={ordersHref} onClick={navigateOnPlainClick(ordersHref, onNavigate)}>
            {t(GO_ORDERS)}
          </a>
        </p>
      </section>

      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(DETAILS_TITLE[draft.action])}</h2>
        </div>
        {draft.action === "created" ? (
          <>
            <p className="po-hint">{t(LINES_HINT)}</p>
            {codesFailed && <Notice kind="warning" title={t(CODES_NOT_LOADED)} />}
            <ul className="register-lines">
              {draft.lines.map((line, index) => (
                <LineCard
                  key={line.key}
                  line={line}
                  index={index}
                  count={draft.lines.length}
                  choices={choices}
                  errors={errors}
                  onChange={(key, change) => onDraft((current) => updateLine(current, key, change))}
                  onRemove={(key) => onDraft((current) => removeLine(current, key))}
                />
              ))}
            </ul>
            <div>
              <button
                type="button"
                className="btn"
                disabled={draft.lines.length >= LINES_MAX}
                onClick={() => onDraft(addLine)}
              >
                {t(ADD_LINE)}
              </button>
            </div>
          </>
        ) : isDocumentAction(draft.action) ? (
          <DocumentFields
            action={draft.action}
            doc={draft.doc}
            errors={docErrors}
            manualMode={manual.has(draft.channelId)}
            timeField={timeField}
            onChange={(change) => onDraft((current) => ({ ...current, doc: change(current.doc) }))}
          />
        ) : (
          <p className="register-text">{t(READY_TEXT)}</p>
        )}
        {!isDocumentAction(draft.action) && <div className="register-time">{timeField}</div>}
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

type Loaded = Extract<RegisterLoad, { readonly kind: "ok" }>;

function RegisterFlow({ load, onNavigate }: { readonly load: Loaded; readonly onNavigate: (to: string) => void }) {
  const { t } = useLang();
  const { channels } = load;
  const [state, setState] = useState<RegisterState>(() => openRegister(channels));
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
    setLeaveGuard(registerLeaveAsk(state, succeeded.current));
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

  const choices = listingChoices(load.listings, state.draft.channelId, load.codes);

  function changeDraft(change: (draft: Draft) => Draft) {
    setState((current) => editDraft(current, change(current.draft)));
  }

  /** 发出（或同键重发）这次提交，处理 csrf_failed 与 REQUEST_IN_PROGRESS，直到得出这次的结果。 */
  async function submitEntry() {
    const started = startSubmit(state);
    if (started === null || started.prepared === null) return;
    const body = started.prepared.body;
    let current = started;
    setState(current);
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
      const done = registerSuccess(answer, body);
      if (done !== null) {
        succeeded.current = true;
        clearLeaveGuard();
        if (done.kind === "order") keepRegistered(done.platformOrderRowId, done.notice);
        onNavigate(done.href);
        return;
      }
      current = answered(current, answer);
      setState(current);
      if (current.submission.phase !== "waiting") return;
      await delay((current.submission.retryAfterSeconds ?? 1) * 1000);
      if (!alive.current) return;
      const again = startSubmit(current);
      if (again === null) return;
      current = again;
      setState(current);
    }
  }

  /** 结果未知时去平台订单看有没有登记上：这个链接不问。 */
  function checkOrders(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    clearLeaveGuard();
    onNavigate(href);
  }

  if (channels.length === 0) {
    return (
      <>
        <h1 className="page-title">{t(REGISTER_TITLE)}</h1>
        <div className="table-card">
          <div className="table-message">{t(NO_CHANNELS)}</div>
        </div>
      </>
    );
  }

  return (
    <>
      {state.stage === "review" ? (
        <RegisterReview
          state={state}
          channels={channels}
          onSubmit={() => void submitEntry()}
          onBack={() => setState((current) => backToForm(current))}
          onDiscard={() => setDiscarding(true)}
          onCheckDuplicate={(checked) => setState((current) => checkDuplicate(current, checked))}
          onNavigate={onNavigate}
          onCheckOrders={checkOrders}
        />
      ) : (
        <RegisterForm
          state={state}
          channels={channels}
          choices={choices}
          codesFailed={load.codes.kind !== "ok"}
          manual={load.manual}
          onDraft={changeDraft}
          onNext={() => setState((current) => toReview(current, channels, choices, load.manual))}
          onDiscard={() => setDiscarding(true)}
          onNavigate={onNavigate}
        />
      )}
      <ConfirmDialog
        open={discarding}
        title={t(DISCARD_DIALOG.title)}
        body={<p>{t(DISCARD_DIALOG.body)}</p>}
        confirmLabel={t(DISCARD_DIALOG.go)}
        cancelLabel={t(DISCARD_DIALOG.keep)}
        onConfirm={() => {
          setDiscarding(false);
          setState((current) => discardDraft(current, channels));
        }}
        onCancel={() => setDiscarding(false)}
      />
    </>
  );
}

// --- 页面 ---

export interface RegisterPageProps {
  readonly onNavigate: (to: string) => void;
}

type LoadView = { readonly kind: "loading" } | RegisterLoad;

export function RegisterPage({ onNavigate }: RegisterPageProps) {
  const { t } = useLang();
  const [load, setLoad] = useState<LoadView>({ kind: "loading" });
  const seq = useRef(1);

  // 打开时读一次平台、平台商品与 SKU 编码。
  useEffect(() => {
    const first = 1;
    void loadRegister().then((result) => {
      if (seq.current === first) setLoad(result);
    });
  }, []);

  function reload() {
    seq.current += 1;
    const mine = seq.current;
    setLoad({ kind: "loading" });
    void loadRegister().then((result) => {
      if (seq.current === mine) setLoad(result);
    });
  }

  if (load.kind === "ok") return <RegisterFlow load={load} onNavigate={onNavigate} />;
  return (
    <>
      <h1 className="page-title">{t(REGISTER_TITLE)}</h1>
      {load.kind === "loading" ? (
        <div className="table-card">
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        </div>
      ) : (
        // 平台或平台商品没读到：不显示表单。
        <Notice kind="error" title={t(load.text)} requestId={load.requestId} action={{ label: t(RETRY), onClick: reload }} />
      )}
    </>
  );
}
