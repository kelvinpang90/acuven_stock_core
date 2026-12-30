// 收货与不可售与报损共用的一页（docs/ADMIN_FRONTEND.md 第 2.2、4.2、4.3、4.4、4.5、4.7、5 节；契约 §6.2、§6.4、§6.5）：
// 打开时读池（不是 live 不显示表单），每行一个 SKU 与件数的表格（手机上每行一张卡片），原因、备注与时间，各种提示，
// 成功后写后的各量。离开这一页时按 api/stockOps.ts 的 keepsDraft 留下整张表单，回来原样恢复。
// 正文、检查、回答与保留的判断都在 api/stockOps.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-stock-ops/ 的 Receipt、ReceiptPhone、ReceiptDone、ReceiptDonePhone、Adjustment、
// AdjustmentPhone、StockFormStates；样式在 styles.css。结果未知与 BUSINESS_REF_CONFLICT 时给看流水的链接
// （api/stockOps.ts 的 ledgerSkus，最多 5 个 SKU，时间选最近 7 天；离开时表单照 keepsDraft 留下，回来还是那一笔）。

import {
  useEffect,
  useEffectEvent,
  useId,
  useReducer,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
} from "react";

import { ledgerLinkText, skuLedgerHref } from "../../api/ledger";
import { fetchSkusByIds } from "../../api/listings";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { isPlainClick, resendsSentBody } from "../../api/stock";
import { NO_POOL, fetchCurrentPool, goLiveHref } from "../../api/stockImports";
import {
  ACTION_PROBLEM,
  ADJUSTMENT_ACTIONS,
  BALANCE_NOT_LOADED,
  DONE_UNREAD_NOTICE,
  MERGED_NOTICE,
  QUANTITY_PROBLEM,
  REASON_CODES,
  REASON_PROBLEM,
  REF_CONFLICT_NOTICE,
  REPLAYED_NOTICE,
  SKU_NOT_FOUND_NOTICE,
  TIME_PROBLEM,
  UNKNOWN_HINT,
  addLine,
  anyBalanceFailed,
  applyLookups,
  answerStep,
  buildBody,
  canAddLine,
  canRemoveLine,
  checkForm,
  codeProblemText,
  countText,
  currentFigure,
  currentLabel,
  docLineSku,
  doneNotice,
  doneQuantityText,
  draftEpoch,
  enrichIds,
  exceedsNotice,
  fetchBalances,
  initialPage,
  leavePage,
  ledgerSkus,
  lineMarkText,
  lineSku,
  lineSkuFromPicked,
  lineWarning,
  linesPageReducer,
  linesSummary,
  linesToLookUp,
  lookupFromAnswer,
  noteProblemText,
  notLiveNotice,
  postStockBody,
  readDraft,
  reasonName,
  removeLine,
  sentAction,
  setAction,
  setLineCode,
  setLineQuantity,
  stockOpsGate,
  stockSkuHref,
  submissionConfig,
  type AdjustmentAction,
  type DocKind,
  type LineLookup,
  type LineSku,
  type LinesForm,
  type LinesPageState,
  type Outcome,
  type PoolGate,
  type StockAction,
  type StockBody,
  type StockDocument,
} from "../../api/stockOps";
import { Notice, TimeText } from "../../components/display";
import { FormField, SkuPicker, SubmitButton, UNKNOWN_NOTICE, skuLookupPath, type PickedSku } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { request } from "../../lib/request";
import {
  abandon,
  canAbandon,
  edit,
  isLocked,
  open,
  receive,
  submit,
  type SubmissionState,
} from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";

const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const GO_LIVE: Text = { zh: "去期初与上线切换", en: "Go to opening and go-live" };

const ROW: Text = { zh: "行", en: "Row" };
const SKU_CODE: Text = { zh: "SKU 编码", en: "SKU code" };
const QUANTITY: Text = { zh: "件数", en: "Quantity" };
const ACTIONS: Text = { zh: "操作", en: "Actions" };
const REMOVE: Text = { zh: "移除", en: "Remove" };
const ADD_ROW: Text = { zh: "加一行", en: "Add row" };
const NOTE_OPTIONAL: Text = { zh: "备注（可不填）", en: "Note (optional)" };
const TIME_HINT: Text = { zh: "不填就记提交的时间。", en: "If empty, the time you submit is used." };
const NOTE_HINT: Readonly<Record<DocKind, Text>> = {
  receipt: {
    zh: "例如供应商的单号。不写顾客姓名、电话、地址。",
    en: "For example, the supplier’s order number. Do not enter customer names, phone numbers or addresses.",
  },
  adjustment: {
    zh: "不写顾客姓名、电话、地址。",
    en: "Do not enter customer names, phone numbers or addresses.",
  },
};
const REASON_LABEL: Readonly<Record<DocKind, Text>> = {
  receipt: { zh: "原因（可不选）", en: "Reason (optional)" },
  adjustment: { zh: "原因", en: "Reason" },
};
const REASON_EMPTY: Readonly<Record<DocKind, Text>> = {
  receipt: { zh: "不选", en: "None" },
  adjustment: { zh: "请选一个", en: "Choose one" },
};
const TIME_LABEL: Readonly<Record<DocKind, Text>> = {
  receipt: { zh: "到货时间（UTC+8，可不填）", en: "Arrived at (UTC+8, optional)" },
  adjustment: { zh: "发生时间（UTC+8，可不填）", en: "Happened at (UTC+8, optional)" },
};
const FORM_TITLE: Readonly<Record<DocKind, Text>> = {
  receipt: { zh: "到了哪些货", en: "What arrived" },
  adjustment: { zh: "新的一笔", en: "New entry" },
};
const ACTION_LEGEND: Text = { zh: "要做什么", en: "Action" };

const ACTION_TEXT: Readonly<Record<AdjustmentAction, { readonly name: Text; readonly detail: Text }>> = {
  mark_unavailable: {
    name: { zh: "标不可售", en: "Mark unavailable" },
    detail: {
      zh: "坏了或要检查的货，先不卖。件数不能超过可用。",
      en: "Damaged or waiting for a check, so not for sale. Cannot be more than available.",
    },
  },
  restore_available: {
    name: { zh: "恢复可售", en: "Restore to available" },
    detail: {
      zh: "检查过能卖的，放回可用。件数不能超过不可售。",
      en: "Checked and fine to sell again. Cannot be more than unavailable.",
    },
  },
  write_off: {
    name: { zh: "报损", en: "Write off" },
    detail: {
      zh: "已经扔掉或丢了的货，从账面扣掉。只能从不可售里扣，还在可用里的先标不可售。",
      en: "Thrown away or lost, so taken off the book balance. Only from unavailable stock: mark it unavailable first.",
    },
  },
};

const SUBMIT_RECEIPT: Text = { zh: "提交收货", en: "Submit receipt" };
const SUBMIT_PLAIN: Text = { zh: "提交", en: "Submit" };

const AFTER_TITLE: Readonly<Record<DocKind, Text>> = {
  receipt: { zh: "入账之后", en: "After this receipt" },
  adjustment: { zh: "记账之后", en: "After this entry" },
};
const DONE_QUANTITY: Readonly<Record<DocKind, Text>> = {
  receipt: { zh: "收了", en: "Received" },
  adjustment: { zh: "件数", en: "Quantity" },
};
const DOC_NUMBER: Readonly<Record<DocKind, Text>> = {
  receipt: { zh: "收货单号", en: "Receipt number" },
  adjustment: { zh: "单号", en: "Entry number" },
};
const RECORDED_AT: Text = { zh: "入账时间", en: "Recorded" };
const AGAIN: Readonly<Record<DocKind, Text>> = {
  receipt: { zh: "再收一批", en: "Record another receipt" },
  adjustment: { zh: "再记一笔", en: "Record another entry" },
};
const MISTAKE: Text = {
  zh: "录错了？点开 SKU 看它的流水，找到这一笔来更正。",
  en: "Made a mistake? Open the SKU, view its ledger and correct this entry.",
};

const SKU: Text = { zh: "SKU", en: "SKU" };
const STOCK_BALANCE: Text = { zh: "账面", en: "Book balance" };
const RESERVED: Text = { zh: "已预留", en: "Reserved" };
const UNAVAILABLE: Text = { zh: "不可售", en: "Unavailable" };
const PAID_PENDING: Text = { zh: "已付款待发", en: "Paid, awaiting dispatch" };
const AVAILABLE: Text = { zh: "可用", en: "Available" };

function rowText(n: number): Text {
  return { zh: `第 ${String(n)} 行`, en: `Row ${String(n)}` };
}

function rowCodeLabel(n: number): Text {
  return { zh: `第 ${String(n)} 行 SKU 编码`, en: `Row ${String(n)} SKU code` };
}

function removeRowLabel(n: number): Text {
  return { zh: `移除第 ${String(n)} 行`, en: `Remove row ${String(n)}` };
}

function submitLabel(kind: DocKind, action: AdjustmentAction | null): Text {
  if (kind === "receipt") return SUBMIT_RECEIPT;
  return action === null ? SUBMIT_PLAIN : ACTION_TEXT[action].name;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// --- 每行一个 SKU ---

interface LinesTableProps {
  readonly kind: DocKind;
  readonly state: LinesPageState;
  readonly action: StockAction | null;
  readonly locked: boolean;
  readonly onCode: (key: number, code: string) => void;
  readonly onQuantity: (key: number, quantity: string) => void;
  readonly onPick: (key: number, sku: PickedSku | null) => void;
  readonly onRemove: (key: number) => void;
}

/** 桌面是表格；手机上 styles.css 把每行排成一张卡片，不左右滑。 */
function LinesTable({ kind, state, action, locked, onCode, onQuantity, onPick, onRemove }: LinesTableProps) {
  const { t } = useLang();
  const baseId = useId();
  const { form, marks, balances } = state;
  const check = state.showErrors ? checkForm(kind, form) : null;
  const removable = canRemoveLine(form) && !locked;
  return (
    <div className="table-card stock-lines">
      <table className="sku-table stock-lines-table">
        <thead>
          <tr>
            <th scope="col" className="stock-lines-no">
              {t(ROW)}
            </th>
            <th scope="col" className="stock-lines-sku">
              {t(SKU_CODE)}
            </th>
            <th scope="col" className="num">
              {t(currentLabel(action))}
            </th>
            <th scope="col" className="num stock-lines-qty">
              {t(QUANTITY)}
            </th>
            <th scope="col" className="stock-lines-remove">
              {t(ACTIONS)}
            </th>
          </tr>
        </thead>
        <tbody>
          {form.rows.map((row, i) => {
            const n = i + 1;
            const id = `${baseId}-${String(row.key)}`;
            const qtyId = `${id}-qty`;
            const qtyErrorId = `${qtyId}-error`;
            const sku = lineSku(row);
            const mark = marks[row.key];
            const lineCheck = check?.lines[i];
            const codeError =
              lineCheck?.code != null
                ? codeProblemText(lineCheck.code)
                : mark !== undefined && mark.kind !== "exceeds"
                  ? lineMarkText(mark)
                  : null;
            const qtyError =
              lineCheck?.quantity === true ? QUANTITY_PROBLEM : mark?.kind === "exceeds" ? lineMarkText(mark) : null;
            const warning = sku === null ? null : lineWarning(sku);
            const figure = sku === null ? null : currentFigure(balances[sku.skuId], action);
            const loadingFigure = sku !== null && balances[sku.skuId]?.kind === "loading";
            const figureText = figure !== null ? String(figure) : loadingFigure ? "…" : "—";
            return (
              <tr key={row.key}>
                <th scope="row" className="stock-lines-no">
                  <span className="stock-lines-no-desk">{n}</span>
                  <span className="stock-lines-no-phone">{t(rowText(n))}</span>
                </th>
                <td className="stock-lines-sku">
                  <SkuPicker
                    id={id}
                    label={t(rowCodeLabel(n))}
                    value={row.code}
                    readOnly={locked}
                    lookupOnMount
                    error={codeError === null ? null : t(codeError)}
                    onChange={(code) => onCode(row.key, code)}
                    onPick={(picked) => onPick(row.key, picked)}
                    onSession={(detail) => {
                      if (detail === "not_authenticated") requestRelogin();
                    }}
                  />
                  {warning !== null && <div className="field-hint">{t(warning)}</div>}
                </td>
                <td className="num stock-lines-now">
                  <span className="stock-lines-now-label">{t(currentLabel(action))} </span>
                  {figureText}
                </td>
                <td className="num stock-lines-qty">
                  <label htmlFor={qtyId} className="stock-lines-qty-label">
                    <span className="visually-hidden">{t(rowText(n))} </span>
                    {t(QUANTITY)}
                  </label>
                  <input
                    id={qtyId}
                    className="stock-lines-input"
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    value={row.quantity}
                    readOnly={locked}
                    aria-invalid={qtyError !== null ? true : undefined}
                    aria-describedby={qtyError !== null ? qtyErrorId : undefined}
                    onChange={(event) => onQuantity(row.key, event.target.value)}
                  />
                  {qtyError !== null && (
                    <div id={qtyErrorId} className="field-error stock-lines-error">
                      {t(qtyError)}
                    </div>
                  )}
                </td>
                <td className="stock-lines-remove">
                  <button
                    type="button"
                    className="btn-link"
                    disabled={!removable}
                    aria-label={t(removeRowLabel(n))}
                    onClick={() => onRemove(row.key)}
                  >
                    {t(REMOVE)}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// --- 动作三选一 ---

interface ActionPickerProps {
  readonly value: AdjustmentAction | null;
  readonly locked: boolean;
  readonly error: boolean;
  readonly onChange: (action: AdjustmentAction) => void;
}

function ActionPicker({ value, locked, error, onChange }: ActionPickerProps) {
  const { t } = useLang();
  const name = useId();
  return (
    <fieldset className="stock-actions">
      <legend className="field-label">{t(ACTION_LEGEND)}</legend>
      <div className="stock-actions-row">
        {ADJUSTMENT_ACTIONS.map((action) => {
          const text = ACTION_TEXT[action];
          const checked = value === action;
          return (
            <label key={action} className={checked ? "stock-action stock-action-checked" : "stock-action"}>
              <input
                type="radio"
                name={name}
                value={action}
                checked={checked}
                disabled={locked}
                onChange={() => onChange(action)}
              />
              <span className="stock-action-body">
                <span className="stock-action-name">{t(text.name)}</span>
                <span className="stock-action-detail">{t(text.detail)}</span>
              </span>
            </label>
          );
        })}
      </div>
      {error && <div className="field-error">{t(ACTION_PROBLEM)}</div>}
    </fieldset>
  );
}

// --- 看流水的链接 ---

/** 每个 SKU 一个链接，打开后已选好这个 SKU、时间是最近 7 天；站内跳转，不开新窗口。 */
function LedgerLinks({ form, onNavigate }: { readonly form: LinesForm; readonly onNavigate: (to: string) => void }) {
  const { t } = useLang();
  const skus = ledgerSkus(form);
  if (skus.length === 0) return null;
  return (
    <div className="stock-ops-link stock-ledger-links">
      {skus.map((sku) => {
        const href = skuLedgerHref(sku.skuId, "7d");
        return (
          <a
            key={sku.skuId}
            href={href}
            onClick={(event) => {
              if (!isPlainClick(event)) return;
              event.preventDefault();
              onNavigate(href);
            }}
          >
            {t(ledgerLinkText(sku.skuCode))}
          </a>
        );
      })}
    </div>
  );
}

// --- 表单上方的提示 ---

interface OutcomeNoticeProps {
  readonly outcome: Outcome;
  readonly submission: SubmissionState;
  readonly form: LinesForm;
  readonly onNavigate: (to: string) => void;
}

function OutcomeNotice({ outcome, submission, form, onNavigate }: OutcomeNoticeProps) {
  const { t } = useLang();
  if (submission.phase === "unknown") {
    return (
      <Notice
        kind="warning"
        title={t(UNKNOWN_NOTICE.title)}
        detail={t(UNKNOWN_NOTICE.detail)}
        requestId={submission.last?.requestId ?? null}
      />
    );
  }
  const error = (notice: { readonly title: Text; readonly detail: Text }, requestId: string | null) => (
    <Notice kind="error" title={t(notice.title)} detail={t(notice.detail)} requestId={requestId} />
  );
  switch (outcome.kind) {
    case "none":
    case "done":
    case "doneUnread":
    case "poolNotLive":
      return null;
    case "exceeds":
      return error(exceedsNotice(outcome.action, outcome.rows), outcome.requestId);
    case "merged":
      return error(MERGED_NOTICE, outcome.requestId);
    case "skuNotFound":
      return error(SKU_NOT_FOUND_NOTICE, outcome.requestId);
    case "refConflict":
      // 每个 SKU 一个看流水的链接（api/stockOps.ts 的 ledgerSkus）。
      return (
        <>
          {error(REF_CONFLICT_NOTICE, outcome.requestId)}
          <LedgerLinks form={form} onNavigate={onNavigate} />
        </>
      );
    case "rejected":
      return error(outcome, outcome.requestId);
  }
}

// --- 成功之后 ---

interface DoneViewProps {
  readonly kind: DocKind;
  readonly action: StockAction;
  readonly doc: StockDocument;
  readonly replayed: boolean;
  readonly form: LinesForm;
  readonly onNavigate: (to: string) => void;
  readonly onRestart: () => void;
}

function DoneView({ kind, action, doc, replayed, form, onNavigate, onRestart }: DoneViewProps) {
  const { t } = useLang();
  const notice = doneNotice(action, doc);

  function go(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  }

  const figures = (line: StockDocument["lines"][number]): readonly [Text, number, boolean][] => [
    [STOCK_BALANCE, line.stockBalance, false],
    [RESERVED, line.reserved, false],
    [UNAVAILABLE, line.unavailable, false],
    [PAID_PENDING, line.paidPendingDispatch, false],
    [AVAILABLE, line.available, true],
  ];

  return (
    <>
      {replayed && <Notice kind="info" title={t(REPLAYED_NOTICE.title)} detail={t(REPLAYED_NOTICE.detail)} />}
      <Notice kind="success" title={t(notice.title)} detail={t(notice.detail)} />
      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(AFTER_TITLE[kind])}</h2>
        </div>
        <div className="table-card stock-done">
          <div className="table-scroll stock-done-table">
            <table className="sku-table">
              <caption className="visually-hidden">{t(AFTER_TITLE[kind])}</caption>
              <thead>
                <tr>
                  <th scope="col">{t(SKU)}</th>
                  <th scope="col" className="num">
                    {t(DONE_QUANTITY[kind])}
                  </th>
                  {figures(doc.lines[0] ?? EMPTY_LINE).map(([label]) => (
                    <th key={label.en} scope="col" className="num">
                      {t(label)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {doc.lines.map((line) => {
                  const sku = docLineSku(form, line.skuId);
                  const href = stockSkuHref(line.skuId);
                  return (
                    <tr key={line.lineRef}>
                      <th scope="row" className="stock-sku">
                        <a href={href} onClick={(event) => go(event, href)}>
                          {sku.code}
                        </a>
                        {sku.name !== null && <div className="stock-sku-name">{sku.name}</div>}
                      </th>
                      <td className="num stock-done-strong">{doneQuantityText(action, line.quantity)}</td>
                      {figures(line).map(([label, value, strong]) => (
                        <td key={label.en} className={strong ? "num stock-done-strong" : "num"}>
                          {value}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <ul className="stock-done-cards">
            {doc.lines.map((line) => {
              const sku = docLineSku(form, line.skuId);
              const href = stockSkuHref(line.skuId);
              return (
                <li key={line.lineRef} className="stock-done-card">
                  <div className="stock-done-card-head">
                    <a className="stock-done-code" href={href} onClick={(event) => go(event, href)}>
                      {sku.code}
                    </a>
                    <span className="stock-done-strong">{doneQuantityText(action, line.quantity)}</span>
                  </div>
                  {sku.name !== null && <div className="stock-sku-name">{sku.name}</div>}
                  <dl className="stock-done-grid">
                    {figures(line).map(([label, value, strong]) => (
                      <div key={label.en}>
                        <dt>{t(label)}</dt>
                        <dd className={strong ? "stock-done-strong" : undefined}>{value}</dd>
                      </div>
                    ))}
                  </dl>
                </li>
              );
            })}
          </ul>
        </div>
        <dl className="stock-done-meta">
          <div>
            <dt>{t(DOC_NUMBER[kind])}</dt>
            <dd className="import-code">{doc.ref}</dd>
          </div>
          <div>
            <dt>
              {t(RECORDED_AT)}
              {t(MYT_LABEL)}
            </dt>
            <dd>
              <TimeText value={doc.createdAt} />
            </dd>
          </div>
        </dl>
        <div>
          <button type="button" className="btn btn-primary" onClick={onRestart}>
            {t(AGAIN[kind])}
          </button>
        </div>
        <p className="import-hint">{t(MISTAKE)}</p>
      </section>
    </>
  );
}

const EMPTY_LINE: StockDocument["lines"][number] = {
  lineRef: "",
  skuId: "",
  quantity: 0,
  entryId: "",
  stockBalance: 0,
  reserved: 0,
  unavailable: 0,
  paidPendingDispatch: 0,
  available: 0,
};

// --- 页面 ---

export interface StockOpsPageProps {
  readonly kind: DocKind;
  readonly title: Text;
  readonly intro: Text;
  /** 站内跳转（`pushState`）。 */
  readonly onNavigate: (to: string) => void;
}

export function StockOpsPage({ kind, title, intro, onNavigate }: StockOpsPageProps) {
  const { t } = useLang();
  const fieldId = useId();
  const [openedEpoch] = useState(draftEpoch);
  // 离开前留下的那一笔：回到这一页时原样恢复（第 4.3 节）。
  const [restored] = useState(() => readDraft(kind));
  const [gate, setGate] = useState<PoolGate>({ kind: "loading" });
  const [state, dispatch] = useReducer(linesPageReducer, restored?.page ?? initialPage());
  const [submission, setSubmission] = useState(() => restored?.submission ?? open(submissionConfig(kind)));
  // 提交前在查还没查到的编码：表单不能改。
  const [checking, setChecking] = useState(false);
  const alive = useRef(true);
  const balanceSeq = useRef(0);
  const gateSeq = useRef(1);

  const poolId = gate.kind === "ready" ? gate.poolId : null;

  useEffect(() => {
    void fetchCurrentPool().then((result) => {
      if (gateSeq.current === 1) setGate(stockOpsGate(result));
    });
  }, []);

  const onLeave = useEffectEvent(() => {
    leavePage(kind, { page: state, submission }, openedEpoch);
  });

  useEffect(() => {
    alive.current = true;
    return () => {
      // 在路上的请求不再处理，也不再同键重发；离开时的样子由 leavePage 留下。
      alive.current = false;
      onLeave();
    };
  }, []);

  function loadGate() {
    gateSeq.current += 1;
    const seq = gateSeq.current;
    setGate({ kind: "loading" });
    void fetchCurrentPool().then((result) => {
      if (gateSeq.current === seq) setGate(stockOpsGate(result));
    });
  }

  function readBalances(skuIds: readonly string[]) {
    if (poolId === null || skuIds.length === 0) return;
    balanceSeq.current += 1;
    const seq = balanceSeq.current;
    dispatch({ type: "balanceRead", skuIds, seq });
    void fetchBalances(poolId, skuIds).then((result) => {
      dispatch({ type: "balanceArrived", skuIds, seq, result });
    });
  }

  /** 查到一个 SKU：读它现在的数，按 ids 补上商品停用与合并到的编码。 */
  function found(sku: LineSku) {
    readBalances([sku.skuId]);
    void fetchSkusByIds(enrichIds(sku)).then((result) => {
      if (result.kind === "ok") dispatch({ type: "enriched", read: result.skus });
    });
  }

  const locked = isLocked(submission) || checking;
  const form = state.form;
  const action: StockAction | null = kind === "receipt" ? "receipt" : form.action;

  function change(next: LinesForm) {
    if (locked) return;
    // 键发出过（确定未生效、会话类拒绝之后）再改内容就换新键；单据引用不变。
    setSubmission((current) => (isLocked(current) ? current : edit(current)));
    dispatch({ type: "form", form: next });
  }

  function pick(key: number, picked: PickedSku | null) {
    if (picked === null) return;
    const sku = lineSkuFromPicked(picked);
    dispatch({ type: "picked", key, sku });
    found(sku);
  }

  /** 发出一次提交（或同键重发），处理到得出这次的结果为止。 */
  async function send(body: StockBody, from: SubmissionState, sentForm: LinesForm) {
    let current = submit(from);
    setSubmission(current);
    dispatch({ type: "sent", body, ref: current.ref ?? "" });
    for (;;) {
      let answer = await postStockBody(body, current.key);
      if (!alive.current) return;
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载、丢弃表单（第 3.3 节）。
          window.location.reload();
          return;
        }
        if (recovery.kind === "resend") answer = await postStockBody(body, current.key);
        if (!alive.current) return;
      }
      if (sessionRejection(answer) === "relogin") requestRelogin();
      current = receive(current, answer);
      setSubmission(current);
      if (current.phase === "waiting") {
        await delay((current.retryAfterSeconds ?? 1) * 1000);
        if (!alive.current) return;
        current = submit(current);
        setSubmission(current);
        continue;
      }
      const result = answerStep(kind, sentForm, sentAction(kind, body), answer);
      dispatch({ type: "answered", step: result });
      if (result.outcome.kind === "poolNotLive") setGate({ kind: "notLive" });
      readBalances(result.reread);
      if (result.mergedTargets.length > 0) {
        void fetchSkusByIds(result.mergedTargets).then((read) => {
          if (read.kind !== "ok") return;
          const codes = new Map([...read.skus].map(([id, sku]) => [id, sku.skuCode]));
          dispatch({ type: "mergedCodes", codes });
        });
      }
      return;
    }
  }

  /** 提交前把还没查到的编码查一遍（一个一个查），这样没有这个编码与没读到分得开。 */
  async function lookUpPending(start: LinesForm): Promise<LinesForm | null> {
    const pending = linesToLookUp(start);
    if (pending.length === 0) return start;
    setChecking(true);
    const results: LineLookup[] = [];
    for (const item of pending) {
      const answer = await request(skuLookupPath(item.code));
      if (!alive.current) return null;
      results.push({ key: item.key, lookup: lookupFromAnswer(item.code, answer) });
    }
    setChecking(false);
    dispatch({ type: "lookups", results });
    for (const { lookup } of results) {
      if (lookup.kind === "found") found(lookup.sku);
    }
    // 查的时候表单锁着，`start` 仍是现在的内容。
    return applyLookups(start, results);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (poolId === null || checking) return;
    if (submission.phase === "submitting" || submission.phase === "waiting") return;
    if (resendsSentBody(submission) && state.sentBody !== null) {
      void send(state.sentBody, submission, form);
      return;
    }
    const checked = await lookUpPending(form);
    if (checked === null) return;
    const result = buildBody(kind, poolId, submission.ref ?? "", checked);
    if (result.kind === "invalid") {
      dispatch({ type: "invalid" });
      return;
    }
    void send(result.body, submission, checked);
  }

  function discard() {
    // 放弃：解锁、换新提交键，单据引用不变，填的内容留着（第 4.3 节）。
    setSubmission((current) => (canAbandon(current) ? abandon(current) : current));
    dispatch({ type: "abandoned" });
  }

  function goLive(event: MouseEvent<HTMLAnchorElement>) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(goLiveHref());
  }

  const head = (
    <>
      <h1 className="page-title">{t(title)}</h1>
      <p className="go-live-intro">{t(intro)}</p>
    </>
  );

  if (gate.kind !== "ready") {
    let body: ReactNode = null;
    switch (gate.kind) {
      case "loading":
        body = (
          <div className="table-message import-loading" role="status">
            {t(LOADING)}
          </div>
        );
        break;
      case "failed":
        // 读失败：不显示表单。
        body = (
          <Notice
            kind="error"
            title={t(gate.text)}
            requestId={gate.requestId}
            action={{ label: t(RETRY), onClick: loadGate }}
          />
        );
        break;
      case "noPool":
        body = <Notice kind="info" title={t(NO_POOL)} />;
        break;
      case "notLive": {
        const notice = notLiveNotice(kind);
        body = (
          <section className="sku-section">
            <Notice kind="info" title={t(notice.title)} detail={t(notice.detail)} />
            <div className="stock-ops-link">
              <a href={goLiveHref()} onClick={goLive}>
                {t(GO_LIVE)}
              </a>
            </div>
          </section>
        );
        break;
      }
    }
    return (
      <>
        {head}
        {body}
      </>
    );
  }

  const outcome = state.outcome;
  if (outcome.kind === "done") {
    return (
      <>
        {head}
        <DoneView
          kind={kind}
          action={outcome.action}
          doc={outcome.doc}
          replayed={outcome.replayed}
          form={form}
          onNavigate={onNavigate}
          onRestart={() => dispatch({ type: "restart" })}
        />
      </>
    );
  }
  if (outcome.kind === "doneUnread") {
    return (
      <>
        {head}
        <Notice
          kind="warning"
          title={t(DONE_UNREAD_NOTICE.title)}
          detail={t(DONE_UNREAD_NOTICE.detail)}
          requestId={outcome.requestId}
        />
        <div>
          <button type="button" className="btn btn-primary" onClick={() => dispatch({ type: "restart" })}>
            {t(AGAIN[kind])}
          </button>
        </div>
      </>
    );
  }

  const check = state.showErrors ? checkForm(kind, form) : null;
  const summary = linesSummary(form);
  const reasonId = `${fieldId}-reason`;
  const noteId = `${fieldId}-note`;
  const timeId = `${fieldId}-time`;
  const reasonCodes = action === null ? [] : REASON_CODES[action];
  const reasonError = check?.reason === true ? REASON_PROBLEM : null;
  const noteError = check?.note != null ? noteProblemText(check.note) : null;
  const timeError = check?.occurredAt === true ? TIME_PROBLEM : null;
  const label = submitLabel(kind, form.action);

  return (
    <>
      {head}
      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(FORM_TITLE[kind])}</h2>
        </div>
        <OutcomeNotice outcome={outcome} submission={submission} form={form} onNavigate={onNavigate} />
        <form className="stock-ops-form" noValidate onSubmit={(event) => void save(event)}>
          {kind === "adjustment" && (
            <ActionPicker
              value={form.action}
              locked={locked}
              error={check?.action === true}
              onChange={(next) => change(setAction(form, next))}
            />
          )}
          <LinesTable
            kind={kind}
            state={state}
            action={action}
            locked={locked}
            onCode={(key, code) => change(setLineCode(form, key, code))}
            onQuantity={(key, quantity) => change(setLineQuantity(form, key, quantity))}
            onPick={pick}
            onRemove={(key) => change(removeLine(form, key))}
          />
          {anyBalanceFailed(state) && <div className="field-hint">{t(BALANCE_NOT_LOADED)}</div>}
          <div className="stock-ops-add">
            <button type="button" className="btn" disabled={locked || !canAddLine(form)} onClick={() => change(addLine(form))}>
              {t(ADD_ROW)}
            </button>
          </div>
          <div className="stock-ops-fields">
            <FormField id={reasonId} label={t(REASON_LABEL[kind])} error={reasonError === null ? null : t(reasonError)}>
              {(control) => (
                <select
                  {...control}
                  value={form.reason}
                  disabled={locked}
                  onChange={(event) => change({ ...form, reason: event.target.value })}
                >
                  <option value="">{t(REASON_EMPTY[kind])}</option>
                  {reasonCodes.map((code) => (
                    <option key={code} value={code}>
                      {t(reasonName(code))}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
            <FormField
              id={noteId}
              label={t(NOTE_OPTIONAL)}
              hint={t(NOTE_HINT[kind])}
              error={noteError === null ? null : t(noteError)}
            >
              {(control) => (
                <input
                  {...control}
                  type="text"
                  value={form.note}
                  readOnly={locked}
                  autoComplete="off"
                  onChange={(event) => change({ ...form, note: event.target.value })}
                />
              )}
            </FormField>
            <FormField
              id={timeId}
              label={t(TIME_LABEL[kind])}
              hint={t(TIME_HINT)}
              error={timeError === null ? null : t(timeError)}
            >
              {(control) => (
                <input
                  {...control}
                  type="datetime-local"
                  step={1}
                  value={form.occurredAt}
                  readOnly={locked}
                  onChange={(event) => change({ ...form, occurredAt: event.target.value })}
                />
              )}
            </FormField>
          </div>
          <div className="stock-ops-actions">
            {checking ? (
              <SubmitButton label={label} busy />
            ) : (
              <SubmitButton label={label} submission={submission} onAbandon={discard} />
            )}
            <b className="stock-ops-summary">{t(countText(summary.skus, summary.units))}</b>
          </div>
          {submission.phase === "unknown" && (
            <>
              <p className="import-hint">{t(UNKNOWN_HINT)}</p>
              <LedgerLinks form={form} onNavigate={onNavigate} />
            </>
          )}
        </form>
      </section>
    </>
  );
}
