// 一张盘点单（/admin/counts/{count_id}；docs/ADMIN_FRONTEND.md 第 2.2 节“盘点”一行，第 4.2、4.3、5 节；契约 §6.6、§8.3）：
// 标题旁写状态，下面是开单时间与备注；未确认时有停止交运的提示、填点到的数（每行 SkuPicker、架上件数、不可售件数，
// 手机上每行一张卡片）与已提交的 SKU 表（每行可重新点）。分次提交，每批一个新键；结果未知只许同键重试。
// 已确认、已取消的只读地显示同一张表；确认与取消由 CORE-TASK-177 做。池不是 live 时不显示表单。
// 检查、正文、回答与页面状态都在 api/counts.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-counts-orders/ 的 Count、CountPhone（确认盘点一块除外）与 CountStates 里提交与读取的几格；
// 样式在 styles.css。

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

import {
  COUNT_NOT_FOUND_TEXT,
  COUNT_PROBLEM,
  EMPTY_FORM_PROBLEM,
  INITIAL_COUNT_PAGE,
  MERGED_NOTICE,
  NOT_LIVE_NOTICE,
  REPLAYED_NOTICE,
  SKU_NOT_FOUND_NOTICE,
  SUBMIT_SUBMISSION,
  SUBMIT_UNKNOWN_HINT,
  addRow,
  applyRowLookups,
  buildSubmitBody,
  canAddRow,
  canRemoveRow,
  checkCountForm,
  countCodeProblemText,
  countGate,
  countNewHref,
  countPageReducer,
  countSkuIds,
  countStatusLabel,
  countSummary,
  diffText,
  diffTone,
  fetchCount,
  gateNotLive,
  inboxNotice,
  lineMarkText,
  lineSkuCell,
  postSubmitCount,
  recountSku,
  removeRow,
  rowsToLookUp,
  setRowCode,
  setRowShelf,
  setRowUnsellable,
  shelfFigures,
  showsStopShipping,
  showsSubmitForm,
  skuLabels,
  skuLimitNotice,
  stateConflictNotice,
  submitStep,
  submittedNotice,
  summaryText,
  unsellableFigures,
  type CountForm,
  type CountGate,
  type CountLine,
  type CountPageState,
  type LineFigures,
  type StockCount,
  type SubmitBody,
} from "../../api/counts";
import { fetchSkusByIds } from "../../api/listings";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { isPlainClick, resendsSentBody } from "../../api/stock";
import { CODES_NOT_LOADED, NO_POOL, fetchCurrentPool, goLiveHref, type SkuCodes } from "../../api/stockImports";
import { enrichIds, lineSkuFromPicked, lookupFromAnswer, type LineLookup, type LineSku } from "../../api/stockOps";
import { Notice, TimeText } from "../../components/display";
import { SkuPicker, SubmitButton, UNKNOWN_NOTICE, skuLookupPath, type PickedSku } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { request } from "../../lib/request";
import { edit, isLocked, open, receive, submit, type SubmissionState } from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";
import { StopShippingNotice } from "./StopShippingNotice";

export const COUNT_TITLE: Text = { zh: "盘点单", en: "Stock count" };

const BACK: Text = { zh: "返回盘点", en: "Back to stock counts" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const GO_LIVE: Text = { zh: "去期初与上线切换", en: "Go to opening and go-live" };
const OPENED_AT: Text = { zh: "开单时间", en: "Opened" };
const NOTE: Text = { zh: "备注", en: "Note" };
const DASH = "—";

const FORM_TITLE: Text = { zh: "填点到的数", en: "Enter what you counted" };
const FORM_INTRO: Text = {
  zh: "架上件数：架上能卖的，加上已付款还没寄走的。不可售件数：坏的、待检查的。架上没有就填 0。",
  en: "On shelf: units you can sell, plus paid units not yet sent. Unavailable: damaged units or units to be checked. If there are none, enter 0.",
};
const ROW: Text = { zh: "行", en: "Row" };
const SKU_CODE: Text = { zh: "SKU 编码", en: "SKU code" };
const SHELF_COUNT: Text = { zh: "架上件数", en: "On shelf" };
const UNSELLABLE_COUNT: Text = { zh: "不可售件数", en: "Unavailable" };
const ACTIONS: Text = { zh: "操作", en: "Actions" };
const REMOVE: Text = { zh: "移除", en: "Remove" };
const ADD_ROW: Text = { zh: "加一行", en: "Add row" };
const SUBMIT: Text = { zh: "提交点到的数", en: "Submit counts" };
const SUBMIT_HINT: Text = { zh: "可以分几次提交。这一步不改账。", en: "You can submit in several batches. This does not change stock." };

const SUBMITTED_TITLE: Text = { zh: "已提交的 SKU", en: "SKUs submitted" };
const SUBMITTED_HINT_OPEN: Text = {
  zh: "“账上”是提交那一刻的数。点错了就重新点，新的数换掉旧的。",
  en: "“Book” is the number when you submitted. If you miscounted, count again. The new number replaces the old one.",
};
const SUBMITTED_HINT_CLOSED: Text = { zh: "“账上”是提交那一刻的数。", en: "“Book” is the number when you submitted." };
const NO_LINES: Text = { zh: "还没有提交任何 SKU。", en: "No SKUs submitted yet." };
const SKU: Text = { zh: "SKU", en: "SKU" };
const ON_SHELF: Text = { zh: "架上", en: "On shelf" };
const UNAVAILABLE: Text = { zh: "不可售", en: "Unavailable" };
const BOOK: Text = { zh: "账上", en: "Book" };
const COUNTED: Text = { zh: "点到", en: "Counted" };
const DIFF: Text = { zh: "差", en: "Diff" };
const SUBMITTED_AT: Text = { zh: "提交时间", en: "Submitted" };
const COUNT_AGAIN: Text = { zh: "重新点", en: "Count again" };
const BOOK_SHELF: Text = { zh: "账上架上", en: "Book on shelf" };
const COUNTED_SHELF: Text = { zh: "点到架上", en: "Counted on shelf" };
const BOOK_UNAVAILABLE: Text = { zh: "账上不可售", en: "Book unavailable" };
const COUNTED_UNAVAILABLE: Text = { zh: "点到不可售", en: "Counted unavailable" };

function rowText(n: number): Text {
  return { zh: `第 ${String(n)} 行`, en: `Row ${String(n)}` };
}

function rowCodeLabel(n: number): Text {
  return { zh: `第 ${String(n)} 行 SKU 编码`, en: `Row ${String(n)} SKU code` };
}

function removeRowLabel(n: number): Text {
  return { zh: `移除第 ${String(n)} 行`, en: `Remove row ${String(n)}` };
}

function countAgainLabel(code: string): Text {
  return { zh: `重新点 ${code}`, en: `Count ${code} again` };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function Diff({ value }: { readonly value: number }) {
  const tone = diffTone(value);
  if (tone === "zero") return <>{diffText(value)}</>;
  return <b className={`count-diff count-diff-${tone}`}>{diffText(value)}</b>;
}

// --- 填点到的数 ---

interface RowsTableProps {
  readonly baseId: string;
  readonly state: CountPageState;
  readonly locked: boolean;
  readonly onCode: (key: number, code: string) => void;
  readonly onShelf: (key: number, value: string) => void;
  readonly onUnsellable: (key: number, value: string) => void;
  readonly onPick: (key: number, sku: PickedSku | null) => void;
  readonly onRemove: (key: number) => void;
}

/** 桌面是表格；手机上 styles.css 把每行排成一张卡片，不左右滑。 */
function RowsTable({ baseId, state, locked, onCode, onShelf, onUnsellable, onPick, onRemove }: RowsTableProps) {
  const { t } = useLang();
  const { form, marks } = state;
  const check = state.showErrors ? checkCountForm(form) : null;
  const removable = canRemoveRow(form) && !locked;
  return (
    <div className="table-card stock-lines">
      <table className="sku-table stock-lines-table count-lines-table">
        <thead>
          <tr>
            <th scope="col" className="stock-lines-no">
              {t(ROW)}
            </th>
            <th scope="col" className="stock-lines-sku">
              {t(SKU_CODE)}
            </th>
            <th scope="col" className="num stock-lines-qty">
              {t(SHELF_COUNT)}
            </th>
            <th scope="col" className="num stock-lines-qty">
              {t(UNSELLABLE_COUNT)}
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
            const rowCheck = check?.rows[i];
            const mark = marks[row.key];
            const codeError =
              rowCheck?.code != null ? countCodeProblemText(rowCheck.code) : mark !== undefined ? lineMarkText(mark) : null;
            const counts: readonly [string, Text, string, boolean, (key: number, value: string) => void][] = [
              ["shelf", SHELF_COUNT, row.shelf, rowCheck?.shelf === true, onShelf],
              ["unsellable", UNSELLABLE_COUNT, row.unsellable, rowCheck?.unsellable === true, onUnsellable],
            ];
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
                </td>
                {counts.map(([name, label, value, invalid, onValue]) => {
                  const inputId = `${id}-${name}`;
                  const errorId = `${inputId}-error`;
                  return (
                    <td key={name} className={`num stock-lines-qty count-lines-${name}`}>
                      <label htmlFor={inputId} className="stock-lines-qty-label count-lines-label">
                        <span className="visually-hidden">{t(rowText(n))} </span>
                        {t(label)}
                      </label>
                      <input
                        id={inputId}
                        className="stock-lines-input"
                        type="text"
                        inputMode="numeric"
                        autoComplete="off"
                        value={value}
                        readOnly={locked}
                        aria-invalid={invalid ? true : undefined}
                        aria-describedby={invalid ? errorId : undefined}
                        onChange={(event) => onValue(row.key, event.target.value)}
                      />
                      {invalid && (
                        <div id={errorId} className="field-error stock-lines-error">
                          {t(COUNT_PROBLEM)}
                        </div>
                      )}
                    </td>
                  );
                })}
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

// --- 提交之后的提示 ---

function OutcomeNotice({ state, submission }: { readonly state: CountPageState; readonly submission: SubmissionState }) {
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
  const outcome = state.outcome;
  const error = (notice: { readonly title: Text; readonly detail: Text }, requestId: string | null) => (
    <Notice kind="error" title={t(notice.title)} detail={t(notice.detail)} requestId={requestId} />
  );
  switch (outcome.kind) {
    case "none":
    case "stateConflict":
      return null;
    case "submitted": {
      const notice = submittedNotice(outcome.skus);
      return (
        <>
          {outcome.replayed && <Notice kind="info" title={t(REPLAYED_NOTICE.title)} detail={t(REPLAYED_NOTICE.detail)} />}
          <Notice kind="success" title={t(notice.title)} detail={t(notice.detail)} />
        </>
      );
    }
    case "inbox":
      // 去平台订单的链接由 CORE-TASK-141 加。
      return (
        <div className="count-inbox">
          {error(inboxNotice(outcome.skuIds.length), outcome.requestId)}
          {outcome.skuIds.length > 0 && (
            <ul className="count-inbox-skus">
              {skuLabels(outcome.skuIds, state.form, state.codes).map((label, i) => (
                <li key={outcome.skuIds[i] ?? label}>{label}</li>
              ))}
            </ul>
          )}
        </div>
      );
    case "skuLimit":
      return error(skuLimitNotice(outcome.skuCount, outcome.limit), outcome.requestId);
    case "merged":
      return error(MERGED_NOTICE, outcome.requestId);
    case "skuNotFound":
      return error(SKU_NOT_FOUND_NOTICE, outcome.requestId);
    case "rejected":
      return error(outcome, outcome.requestId);
  }
}

// --- 已提交的 SKU ---

interface SubmittedProps {
  readonly count: StockCount;
  readonly codes: SkuCodes;
  /** 未确认且表单可用时有重新点。 */
  readonly recount: boolean;
  readonly recountDisabled: boolean;
  readonly onRecount: (sku: LineSku) => void;
  readonly onRetryCodes: () => void;
}

function SkuName({ skuId, codes }: { readonly skuId: string; readonly codes: SkuCodes }) {
  const cell = lineSkuCell(skuId, codes);
  if (cell.kind === "id") return <span className="import-code">{skuId}</span>;
  return (
    <>
      <span className="count-sku-code">{cell.code}</span>
      <span className="stock-sku-name">{cell.name}</span>
    </>
  );
}

function SubmittedSkus({ count, codes, recount, recountDisabled, onRecount, onRetryCodes }: SubmittedProps) {
  const { t } = useLang();
  const summary = countSummary(count);
  const open = count.status === "open";

  function recountButton(line: CountLine) {
    const sku = recountSku(line.skuId, codes);
    const label = sku === null ? COUNT_AGAIN : countAgainLabel(sku.skuCode);
    return (
      <button
        type="button"
        className="btn-link count-again"
        disabled={recountDisabled || sku === null}
        aria-label={t(label)}
        onClick={() => {
          if (sku !== null) onRecount(sku);
        }}
      >
        {t(COUNT_AGAIN)}
      </button>
    );
  }

  const groups = (line: CountLine): readonly [string, LineFigures, Text, Text][] => [
    ["shelf", shelfFigures(line), BOOK_SHELF, COUNTED_SHELF],
    ["unsellable", unsellableFigures(line), BOOK_UNAVAILABLE, COUNTED_UNAVAILABLE],
  ];

  return (
    <section className="sku-section">
      <div className="sku-section-head">
        <h2>{t(SUBMITTED_TITLE)}</h2>
        {summary.skus > 0 && <span className="sku-status">{t(summaryText(summary.skus, summary.withDiff))}</span>}
      </div>
      <p className="count-hint">{t(open && recount ? SUBMITTED_HINT_OPEN : SUBMITTED_HINT_CLOSED)}</p>
      {codes.kind === "failed" && (
        <Notice
          kind="warning"
          title={t(CODES_NOT_LOADED)}
          requestId={codes.requestId}
          action={{ label: t(RETRY), onClick: onRetryCodes }}
        />
      )}
      {count.lines.length === 0 ? (
        <div className="table-card">
          <div className="table-message">{t(NO_LINES)}</div>
        </div>
      ) : (
        <div className="table-card count-lines">
          <div className="table-scroll count-lines-scroll">
            <table className="sku-table count-submitted-table">
              <caption className="visually-hidden">{t(SUBMITTED_TITLE)}</caption>
              <thead>
                <tr>
                  <th scope="col" rowSpan={2} className="count-submitted-sku">
                    {t(SKU)}
                  </th>
                  <th scope="colgroup" colSpan={3} className="group-start count-group">
                    {t(ON_SHELF)}
                  </th>
                  <th scope="colgroup" colSpan={3} className="group-start count-group">
                    {t(UNAVAILABLE)}
                  </th>
                  <th scope="col" rowSpan={2} className="group-start">
                    {t(SUBMITTED_AT)}
                    {t(MYT_LABEL)}
                  </th>
                  {recount && (
                    <th scope="col" rowSpan={2}>
                      {t(ACTIONS)}
                    </th>
                  )}
                </tr>
                <tr>
                  {["shelf", "unsellable"].map((group) => (
                    <SubHeads key={group} />
                  ))}
                </tr>
              </thead>
              <tbody>
                {count.lines.map((line) => (
                  <tr key={line.skuId}>
                    <th scope="row" className="count-submitted-sku">
                      <SkuName skuId={line.skuId} codes={codes} />
                    </th>
                    {groups(line).map(([name, figures]) => (
                      <FigureCells key={name} figures={figures} />
                    ))}
                    <td className="group-start">
                      <TimeText value={line.submittedAt} />
                    </td>
                    {recount && <td>{recountButton(line)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="count-cards">
            {count.lines.map((line) => (
              <li key={line.skuId} className="count-card">
                <div className="count-card-head">
                  <div className="count-card-sku">
                    <SkuName skuId={line.skuId} codes={codes} />
                  </div>
                  {recount && recountButton(line)}
                </div>
                {groups(line).map(([name, figures, bookLabel, countedLabel]) => (
                  <dl key={name} className="count-card-grid">
                    <div>
                      <dt>{t(bookLabel)}</dt>
                      <dd>{figures.book}</dd>
                    </div>
                    <div>
                      <dt>{t(countedLabel)}</dt>
                      <dd>{figures.counted}</dd>
                    </div>
                    <div>
                      <dt>{t(DIFF)}</dt>
                      <dd>
                        <Diff value={figures.diff} />
                      </dd>
                    </div>
                  </dl>
                ))}
                <div className="count-card-time">
                  {t(SUBMITTED_AT)}
                  {t(MYT_LABEL)} <TimeText value={line.submittedAt} />
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function SubHeads() {
  const { t } = useLang();
  return (
    <>
      <th scope="col" className="num group-start">
        {t(BOOK)}
      </th>
      <th scope="col" className="num">
        {t(COUNTED)}
      </th>
      <th scope="col" className="num">
        {t(DIFF)}
      </th>
    </>
  );
}

function FigureCells({ figures }: { readonly figures: LineFigures }) {
  return (
    <>
      <td className="num group-start">{figures.book}</td>
      <td className="num">{figures.counted}</td>
      <td className="num">
        <Diff value={figures.diff} />
      </td>
    </>
  );
}

// --- 页面 ---

export interface CountPageProps {
  readonly countId: string;
  readonly onNavigate: (to: string) => void;
}

export function CountPage({ countId, onNavigate }: CountPageProps) {
  const { t } = useLang();
  const baseId = useId();
  const [state, dispatch] = useReducer(countPageReducer, INITIAL_COUNT_PAGE);
  const [gate, setGate] = useState<CountGate>({ kind: "loading" });
  const [submission, setSubmission] = useState<SubmissionState>(() => open(SUBMIT_SUBMISSION));
  // 提交前在查还没查到的编码：表单不能改。
  const [checking, setChecking] = useState(false);
  const alive = useRef(true);
  const seq = useRef(INITIAL_COUNT_PAGE.seq);
  const codesSeq = useRef(INITIAL_COUNT_PAGE.codesSeq);
  const gateSeq = useRef(1);

  function readCodes(count: StockCount, mine: number) {
    void fetchSkusByIds(countSkuIds(count)).then((result) => {
      if (!alive.current) return;
      const codes: SkuCodes = result.kind === "ok" ? { kind: "ok", skus: result.skus } : { kind: "failed", requestId: result.requestId };
      dispatch({ type: "codesArrived", seq: mine, codes });
    });
  }

  /** 换了已提交的表就重读编码；迟到的回答丢掉。 */
  function loadCodes(count: StockCount) {
    codesSeq.current += 1;
    const mine = codesSeq.current;
    dispatch({ type: "codesRead", seq: mine });
    readCodes(count, mine);
  }

  function readCount(mine: number) {
    void fetchCount(countId).then((result) => {
      if (!alive.current || seq.current !== mine) return;
      dispatch({ type: "arrived", seq: mine, result });
      if (result.kind === "ok") loadCodes(result.count);
    });
  }

  function readGate(mine: number) {
    void fetchCurrentPool().then((result) => {
      if (alive.current && gateSeq.current === mine) setGate(countGate(result));
    });
  }

  const onOpen = useEffectEvent(() => {
    readCount(INITIAL_COUNT_PAGE.seq);
    readGate(1);
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      // 在路上的请求不再处理，也不再同键重发。
      alive.current = false;
    };
  }, []);

  // 重新点：把光标移到那一行的架上件数。
  const focus = state.focus;
  useEffect(() => {
    if (focus === null) return;
    document.getElementById(`${baseId}-${String(focus.key)}-shelf`)?.focus();
  }, [focus, baseId]);

  function reread() {
    seq.current += 1;
    const mine = seq.current;
    dispatch({ type: "read", seq: mine });
    readCount(mine);
  }

  function loadGate() {
    gateSeq.current += 1;
    setGate({ kind: "loading" });
    readGate(gateSeq.current);
  }

  const load = state.load;
  const count = load.kind === "ok" ? load.count : null;
  const locked = isLocked(submission) || checking;
  const form = state.form;

  function change(next: CountForm) {
    if (locked) return;
    // 键发出过（确定未生效、会话类拒绝之后）再改内容就换新键。
    setSubmission((current) => (isLocked(current) ? current : edit(current)));
    dispatch({ type: "form", form: next });
  }

  /** 查到一个 SKU：已合并的按 ids 补上合并到的编码。 */
  function found(sku: LineSku) {
    if (sku.mergedIntoId === null) return;
    void fetchSkusByIds(enrichIds(sku)).then((result) => {
      if (alive.current && result.kind === "ok") dispatch({ type: "enriched", read: result.skus });
    });
  }

  function pick(key: number, picked: PickedSku | null) {
    if (picked === null) return;
    const sku = lineSkuFromPicked(picked);
    dispatch({ type: "picked", key, sku });
    found(sku);
  }

  function recount(sku: LineSku) {
    if (locked) return;
    setSubmission((current) => (isLocked(current) ? current : edit(current)));
    dispatch({ type: "recount", sku });
  }

  /** 发出一次提交（或同键重发），处理到得出这次的结果为止。 */
  async function send(body: SubmitBody, from: SubmissionState, sentForm: CountForm) {
    let current = submit(from);
    setSubmission(current);
    dispatch({ type: "sent", body });
    for (;;) {
      let answer = await postSubmitCount(countId, body, current.key);
      if (!alive.current) return;
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载、丢弃表单（第 3.3 节）。
          window.location.reload();
          return;
        }
        if (!alive.current) return;
        if (recovery.kind === "resend") answer = await postSubmitCount(countId, body, current.key);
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
      const result = submitStep(sentForm, body.skus.length, answer);
      dispatch({ type: "answered", step: result });
      if (result.count !== null) {
        // 在读的单作废，用回答换掉。
        seq.current += 1;
        loadCodes(result.count);
      }
      if (result.reread) reread();
      if (result.notFound) seq.current += 1;
      if (result.poolNotLive) setGate((old) => gateNotLive(old));
      if (result.mergedTargets.length > 0) {
        void fetchSkusByIds(result.mergedTargets).then((read) => {
          if (!alive.current || read.kind !== "ok") return;
          dispatch({ type: "mergedCodes", codes: new Map([...read.skus].map(([id, sku]) => [id, sku.skuCode])) });
        });
      }
      return;
    }
  }

  /** 提交前把还没查到的编码查一遍（一个一个查），这样没有这个编码与没读到分得开。 */
  async function lookUpPending(start: CountForm): Promise<CountForm | null> {
    const pending = rowsToLookUp(start);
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
    return applyRowLookups(start, results);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (count === null || !showsSubmitForm(count, gate) || checking) return;
    if (submission.phase === "submitting" || submission.phase === "waiting") return;
    if (resendsSentBody(submission) && state.sentBody !== null) {
      void send(state.sentBody, submission, form);
      return;
    }
    const checked = await lookUpPending(form);
    if (checked === null) return;
    const result = buildSubmitBody(checked);
    if (result.kind === "invalid") {
      dispatch({ type: "invalid" });
      return;
    }
    void send(result.body, submission, checked);
  }

  function go(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  }

  const back = countNewHref();
  const backLink = (
    <a className="back-link" href={back} onClick={(event) => go(event, back)}>
      {t(BACK)}
    </a>
  );

  if (count === null) {
    let body: ReactNode;
    switch (load.kind) {
      case "notFound":
        body = (
          <div className="notice notice-error" role="alert">
            <div className="notice-body">
              <div className="notice-title">{t(COUNT_NOT_FOUND_TEXT)}</div>
            </div>
            <a className="banner-link" href={back} onClick={(event) => go(event, back)}>
              {t(BACK)}
            </a>
          </div>
        );
        break;
      case "failed":
        // 读失败：不显示表单。
        body = <Notice kind="error" title={t(load.text)} requestId={load.requestId} action={{ label: t(RETRY), onClick: reread }} />;
        break;
      default:
        body = (
          <div className="table-card">
            <div className="table-message" role="status">
              {t(LOADING)}
            </div>
          </div>
        );
        break;
    }
    return (
      <>
        {backLink}
        <h1 className="page-title">{t(COUNT_TITLE)}</h1>
        {state.outcome.kind === "stateConflict" && <StateConflictNotice status={null} requestId={state.outcome.requestId} />}
        {body}
      </>
    );
  }

  const status = countStatusLabel(count.status);
  const formShown = showsSubmitForm(count, gate);
  const check = state.showErrors ? checkCountForm(form) : null;

  let formBlock: ReactNode = null;
  if (count.status === "open") {
    switch (gate.kind) {
      case "loading":
        formBlock = (
          <div className="table-card">
            <div className="table-message" role="status">
              {t(LOADING)}
            </div>
          </div>
        );
        break;
      case "failed":
        formBlock = (
          <Notice kind="error" title={t(gate.text)} requestId={gate.requestId} action={{ label: t(RETRY), onClick: loadGate }} />
        );
        break;
      case "noPool":
        formBlock = <Notice kind="info" title={t(NO_POOL)} />;
        break;
      case "notLive":
        formBlock = (
          <section className="sku-section">
            <Notice kind="info" title={t(NOT_LIVE_NOTICE.title)} detail={t(NOT_LIVE_NOTICE.detail)} />
            <div className="stock-ops-link">
              <a href={goLiveHref()} onClick={(event) => go(event, goLiveHref())}>
                {t(GO_LIVE)}
              </a>
            </div>
          </section>
        );
        break;
      case "live":
        formBlock = (
          <section className="sku-section">
            <div className="sku-section-head">
              <h2>{t(FORM_TITLE)}</h2>
            </div>
            <p className="count-hint">{t(FORM_INTRO)}</p>
            <OutcomeNotice state={state} submission={submission} />
            <form className="stock-ops-form" noValidate onSubmit={(event) => void save(event)}>
              <RowsTable
                baseId={baseId}
                state={state}
                locked={locked}
                onCode={(key, code) => change(setRowCode(form, key, code))}
                onShelf={(key, value) => change(setRowShelf(form, key, value))}
                onUnsellable={(key, value) => change(setRowUnsellable(form, key, value))}
                onPick={pick}
                onRemove={(key) => change(removeRow(form, key))}
              />
              {check?.empty === true && <div className="field-error">{t(EMPTY_FORM_PROBLEM)}</div>}
              <div className="stock-ops-add">
                <button type="button" className="btn" disabled={locked || !canAddRow(form)} onClick={() => change(addRow(form))}>
                  {t(ADD_ROW)}
                </button>
              </div>
              <div className="stock-ops-actions">
                {checking ? <SubmitButton label={SUBMIT} busy /> : <SubmitButton label={SUBMIT} submission={submission} />}
                <span className="count-submit-hint">{t(SUBMIT_HINT)}</span>
              </div>
              {submission.phase === "unknown" && <p className="import-hint">{t(SUBMIT_UNKNOWN_HINT)}</p>}
            </form>
          </section>
        );
        break;
    }
  }

  return (
    <>
      {backLink}
      <div className="sku-heading">
        <h1 className="page-title">{t(COUNT_TITLE)}</h1>
        <span className={`badge badge-${status.tone}`}>{t(status.text)}</span>
      </div>
      <dl className="count-meta">
        <div>
          <dt>
            {t(OPENED_AT)}
            {t(MYT_LABEL)}
          </dt>
          <dd>
            <TimeText value={count.createdAt} />
          </dd>
        </div>
        <div>
          <dt>{t(NOTE)}</dt>
          <dd>{count.note ?? DASH}</dd>
        </div>
      </dl>
      {state.outcome.kind === "stateConflict" && (
        <StateConflictNotice status={count.status === "open" ? null : count.status} requestId={state.outcome.requestId} />
      )}
      {showsStopShipping(count) && <StopShippingNotice />}
      {formBlock}
      <SubmittedSkus
        count={count}
        codes={state.codes}
        recount={formShown}
        recountDisabled={locked}
        onRecount={recount}
        onRetryCodes={() => loadCodes(count)}
      />
    </>
  );
}

function StateConflictNotice({ status, requestId }: { readonly status: string | null; readonly requestId: string | null }) {
  const { t } = useLang();
  const notice = stateConflictNotice(status);
  return <Notice kind="info" title={t(notice.title)} detail={t(notice.detail)} requestId={requestId} />;
}
