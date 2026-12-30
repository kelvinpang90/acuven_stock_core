// 更正一条流水（docs/ADMIN_FRONTEND.md 第 2.1 节更正页的网址，第 2.2 节“更正”一行，第 4.2、4.3、5.3 节；契约 §6.7）：
// 网址带 sku_id、entry_id 与 recorded_at，打开时用 sku_id 与 from=recorded_at 读一次流水、从里面找这条；
// 左边原因与备注，右边现在与更正之后；成功后把提示放进 api/ledger.ts 的模块变量，回到从原流水起的流水。
// 找这条、能不能更正、正文、预览、回答与被拒的文字都在 api/ledger.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-stock-ops/ 的 Correction、CorrectionPhone、CorrectionStates；样式在 styles.css。
// 去盘点的链接由 CORE-TASK-140 接上，这里只写说明。

import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";

import {
  CORRECTION_DISCARD_HINT,
  CORRECTION_SUBMISSION,
  CORRECTION_UNKNOWN,
  NOT_FOUND_NOTICE,
  blockNotice,
  buildCorrectionBody,
  changeSummary,
  checkCorrection,
  correctionLookupPath,
  correctionPreview,
  correctionStep,
  correctionTarget,
  describeEntry,
  entryNotLoadedText,
  entryTypeName,
  fetchPoolId,
  ledgerFromEntry,
  ledgerHref,
  ledgerResult,
  openBlockNotice,
  postCorrection,
  putCorrectedNotice,
  readCorrectionQuery,
  redoHint,
  stockHref,
  type Block,
  type BlockNotice,
  type CorrectionBody,
  type CorrectionForm,
  type CorrectionQuery,
  type Figure,
  type LedgerEntry,
  type OpenBlock,
} from "../../api/ledger";
import { fetchSkusByIds } from "../../api/listings";
import { SERVICE_UNAVAILABLE, recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { isPlainClick, resendsSentBody, type ReadFailure } from "../../api/stock";
import { NO_POOL, fetchPool } from "../../api/stockImports";
import {
  OTHER_REASON,
  REASON_CODES,
  fetchBalances,
  noteProblemText,
  reasonName,
  type BalanceView,
} from "../../api/stockOps";
import { Notice, TimeText } from "../../components/display";
import { FormField, SubmitButton } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { request } from "../../lib/request";
import { edit, isLocked, open, receive, submit, type SubmissionState } from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";

export const CORRECTION_TITLE: Text = { zh: "更正一条流水", en: "Correct a ledger entry" };

const INTRO: Text = {
  zh: "更正会写一条相反的流水，把原来那条整条冲掉，不能只改一部分。原来那条留着。",
  en: "A correction adds an opposite entry that cancels the whole original. You cannot change only part of it. The original stays in the ledger.",
};
const BACK: Text = { zh: "返回流水", en: "Back to ledger" };
const GO_LEDGER: Text = { zh: "去流水", en: "Go to ledger" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };

const ENTRY_TITLE: Text = { zh: "要更正的这一条", en: "Entry to correct" };
const SKU: Text = { zh: "SKU", en: "SKU" };
const TYPE: Text = { zh: "类型", en: "Type" };
const RECORDED: Text = { zh: "记录时间", en: "Recorded" };
const CHANGE: Text = { zh: "变动", en: "Change" };
const DETAILS: Text = { zh: "说明", en: "Details" };
const DOCUMENT: Text = { zh: "单据", en: "Document" };

const FORM_TITLE: Text = { zh: "更正", en: "Correction" };
const REASON: Text = { zh: "原因", en: "Reason" };
const CHOOSE_ONE: Text = { zh: "请选一个", en: "Choose one" };
const REASON_PROBLEM_TEXT: Text = { zh: "请选一个原因", en: "Choose a reason" };
const NOTE_OPTIONAL: Text = { zh: "备注（可不填）", en: "Note (optional)" };
const NOTE: Text = { zh: "备注", en: "Note" };
const NOTE_HINT: Text = { zh: "不写顾客姓名、电话、地址。", en: "Do not enter customer names, phone numbers or addresses." };
const SUBMIT: Text = { zh: "更正这条流水", en: "Correct this entry" };
const SUBMITTING: Text = { zh: "更正中…", en: "Correcting…" };

const ITEM: Text = { zh: "项目", en: "Item" };
const NOW: Text = { zh: "现在", en: "Now" };
const AFTER: Text = { zh: "更正之后", en: "After" };
const PREVIEW_NOTE: Text = {
  zh: "这是预览，提交时按服务器当时的数判定。",
  en: "Preview only. The server checks again with its own numbers when you save.",
};
const BALANCE_FAILED: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "现在的数没有读到，看不了更正之后的数", en: "Current numbers were not loaded, so there is no preview" },
  detail: { zh: "不影响提交。", en: "You can still submit." },
};
const DASH = "—";
const SEPARATOR: Text = { zh: "，", en: ", " };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "notFound" }
  | { readonly kind: "noPool" }
  | ReadFailure
  | { readonly kind: "blocked"; readonly reason: OpenBlock; readonly entry: LedgerEntry }
  | { readonly kind: "ready"; readonly entry: LedgerEntry; readonly poolId: string };

type Outcome =
  | { readonly kind: "none" }
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text; readonly requestId: string | null }
  | { readonly kind: "blocked"; readonly block: Block };

const NO_OUTCOME: Outcome = { kind: "none" };

// --- 要更正的这一条 ---

function EntryCard({
  entry,
  skuCode,
  onGo,
}: {
  readonly entry: LedgerEntry;
  readonly skuCode: string | null;
  readonly onGo: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
}) {
  const { t } = useLang();
  const stock = stockHref(entry.skuId);
  const description = describeEntry(entry, new Map());
  const changes = changeSummary(entry);
  return (
    <section className="sku-section">
      <div className="sku-section-head">
        <h2>{t(ENTRY_TITLE)}</h2>
      </div>
      <dl className="correction-entry">
        <div>
          <dt>{t(SKU)}</dt>
          <dd>
            <a href={stock} onClick={(event) => onGo(event, stock)}>
              {skuCode ?? <span className="import-code">{entry.skuId}</span>}
            </a>
          </dd>
        </div>
        <div>
          <dt>{t(TYPE)}</dt>
          <dd>{t(entryTypeName(entry.entryType))}</dd>
        </div>
        <div>
          <dt>
            {t(RECORDED)}
            {t(MYT_LABEL)}
          </dt>
          <dd>
            <TimeText value={entry.recordedAt} />
          </dd>
        </div>
        <div>
          <dt>{t(CHANGE)}</dt>
          <dd>
            {changes.length === 0
              ? DASH
              : changes.map((change, i) => (
                  <span key={change.label.en}>
                    {i > 0 && t(SEPARATOR)}
                    {t(change.label)} <b>{change.delta}</b>
                  </span>
                ))}
          </dd>
        </div>
        <div>
          <dt>{t(DETAILS)}</dt>
          <dd>
            {description.text === null && description.code === null && DASH}
            {description.text !== null && t(description.text)}
            {description.text !== null && description.code !== null && " "}
            {description.code !== null && <span className="import-code">{description.code}</span>}
          </dd>
        </div>
        <div>
          <dt>{t(DOCUMENT)}</dt>
          <dd>{entry.sourceRef === null || entry.sourceRef === "" ? DASH : <span className="import-code">{entry.sourceRef}</span>}</dd>
        </div>
      </dl>
    </section>
  );
}

// --- 不能更正：写明原因与下一步 ---

function BlockView({
  notice,
  requestId,
  figures,
  ledger,
  onGo,
}: {
  readonly notice: BlockNotice;
  readonly requestId: string | null;
  /** CORRECTION_BREAKS_INVARIANTS 的 details：冲掉之后的四个量，取自服务端。 */
  readonly figures?: readonly Figure[] | undefined;
  readonly ledger: string;
  readonly onGo: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
}) {
  const { t } = useLang();
  const next = notice.next;
  return (
    <>
      <Notice kind="error" title={t(notice.title)} detail={t(notice.detail)} requestId={requestId} />
      {figures !== undefined && figures.length > 0 && (
        <dl className="correction-figures">
          {figures.map((figure) => (
            <div key={figure.label.en}>
              <dt>{t(figure.label)}</dt>
              <dd>{figure.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {next.kind === "ledger" && (
        <div className="stock-ops-link">
          <a href={ledger} onClick={(event) => onGo(event, ledger)}>
            {t(next.label)}
          </a>
        </div>
      )}
    </>
  );
}

// --- 页面 ---

export interface CorrectionPageProps {
  /** 地址栏的查询串；换了就换一份页面状态（App 按它给 key）。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

export function CorrectionPage({ search, onNavigate }: CorrectionPageProps) {
  const { t } = useLang();
  const fieldId = useId();
  const [query] = useState<CorrectionQuery | null>(() => readCorrectionQuery(search));
  const [load, setLoad] = useState<Load>(() => (query === null ? { kind: "notFound" } : { kind: "loading" }));
  const [skuCode, setSkuCode] = useState<string | null>(null);
  const [balance, setBalance] = useState<BalanceView>({ kind: "loading", seq: 0 });
  const [form, setForm] = useState<CorrectionForm>({ reason: "", note: "" });
  const [showErrors, setShowErrors] = useState(false);
  const [submission, setSubmission] = useState<SubmissionState>(() => open(CORRECTION_SUBMISSION));
  const [sentBody, setSentBody] = useState<CorrectionBody | null>(null);
  const [outcome, setOutcome] = useState<Outcome>(NO_OUTCOME);
  const alive = useRef(true);
  const loadSeq = useRef(1);
  const balanceSeq = useRef(0);

  /** 读余额；只在回答到了之后改状态（显示读取中由调用的一方负责）。 */
  async function fetchBalanceInto(poolId: string, skuId: string) {
    balanceSeq.current += 1;
    const seq = balanceSeq.current;
    const result = await fetchBalances(poolId, [skuId]);
    if (!alive.current || balanceSeq.current !== seq) return;
    const found = result.kind === "ok" ? result.balances.get(skuId) : undefined;
    setBalance(found === undefined ? { kind: "failed" } : { kind: "ok", balance: found });
  }

  function retryBalance(poolId: string, skuId: string) {
    setBalance({ kind: "loading", seq: balanceSeq.current + 1 });
    void fetchBalanceInto(poolId, skuId);
  }

  /** 读池、读一次流水找这条；期初另读池的状态。找到能更正的那条时答它的池与 SKU，好接着读余额。 */
  async function readEntry(target: CorrectionQuery, seq: number): Promise<{ poolId: string; skuId: string } | null> {
    // 每处都直接读 ref 判断是否过时，与流水页的写法一样。
    const pool = await fetchPoolId(entryNotLoadedText);
    if (!alive.current || loadSeq.current !== seq) return null;
    if (pool.kind !== "ok") {
      setLoad(pool);
      return null;
    }
    const answer = await request(correctionLookupPath(pool.poolId, target));
    if (!alive.current || loadSeq.current !== seq) return null;
    const result = ledgerResult(answer, entryNotLoadedText);
    if (result.kind === "skuNotFound") {
      setLoad({ kind: "notFound" });
      return null;
    }
    if (result.kind === "failed") {
      setLoad(result);
      return null;
    }
    const entries = result.page.entries;
    let found = correctionTarget(target, entries, null);
    if (found.kind === "needPool") {
      // 原流水是期初：池的状态没读到时照读失败给重试。
      const read = await fetchPool(pool.poolId);
      if (!alive.current || loadSeq.current !== seq) return null;
      if (read.kind !== "ok") {
        setLoad(read);
        return null;
      }
      found = correctionTarget(target, entries, read.pool.status);
    }
    switch (found.kind) {
      case "notFound":
        setLoad({ kind: "notFound" });
        return null;
      case "blocked":
        setLoad({ kind: "blocked", reason: found.reason, entry: found.entry });
        return null;
      case "needPool":
        // 带着池的状态再判不会再要读池；万一出现照读失败给重试。
        setLoad({ kind: "failed", text: entryNotLoadedText(SERVICE_UNAVAILABLE), requestId: null });
        return null;
      case "ready":
        setLoad({ kind: "ready", entry: found.entry, poolId: pool.poolId });
        return { poolId: pool.poolId, skuId: found.entry.skuId };
    }
  }

  /** 读这条，找到了再读余额（余额的初始状态就是读取中）。 */
  async function readAll(target: CorrectionQuery, seq: number) {
    const ready = await readEntry(target, seq);
    if (!alive.current || ready === null) return;
    await fetchBalanceInto(ready.poolId, ready.skuId);
  }

  const onOpen = useEffectEvent(() => {
    if (query === null) return;
    void readAll(query, 1);
    void fetchSkusByIds([query.skuId]).then((result) => {
      if (alive.current && result.kind === "ok") setSkuCode(result.skus.get(query.skuId)?.skuCode ?? null);
    });
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      // 在路上的请求不再处理，也不再同键重发。
      alive.current = false;
    };
  }, []);

  function retryLoad() {
    if (query === null) return;
    loadSeq.current += 1;
    setLoad({ kind: "loading" });
    setBalance({ kind: "loading", seq: balanceSeq.current + 1 });
    void readAll(query, loadSeq.current);
  }

  function go(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  }

  const entry = load.kind === "ready" || load.kind === "blocked" ? load.entry : null;
  const ledger = entry !== null ? ledgerFromEntry(entry) : ledgerHref(query === null ? {} : { skuId: query.skuId });
  const locked = isLocked(submission);

  function change(next: CorrectionForm) {
    if (locked) return;
    // 键发出过（确定未生效、会话类拒绝之后）再改内容就换新键。
    setSubmission((current) => (isLocked(current) ? current : edit(current)));
    setForm(next);
  }

  /** 发出一次提交（或同键重发），处理到得出这次的结果为止。 */
  async function send(original: LedgerEntry, body: CorrectionBody, from: SubmissionState) {
    let current = submit(from);
    setSubmission(current);
    setSentBody(body);
    setOutcome(NO_OUTCOME);
    for (;;) {
      let answer = await postCorrection(body, current.key);
      if (!alive.current) return;
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载、丢弃表单（第 3.3 节）。
          window.location.reload();
          return;
        }
        if (recovery.kind === "resend") answer = await postCorrection(body, current.key);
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
      const step = correctionStep(original, answer);
      switch (step.kind) {
        case "done":
          // 回到从原流水起的流水，上面写更正了哪一条（只在内存里）。
          putCorrectedNotice(step.notice);
          onNavigate(ledgerFromEntry(original));
          return;
        case "blocked":
          setOutcome({ kind: "blocked", block: step.block });
          return;
        case "notFound":
          setLoad({ kind: "notFound" });
          return;
        case "rejected":
          setOutcome(step);
          return;
        case "none":
          return;
      }
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (load.kind !== "ready") return;
    if (submission.phase === "submitting" || submission.phase === "waiting") return;
    if (resendsSentBody(submission) && sentBody !== null) {
      void send(load.entry, sentBody, submission);
      return;
    }
    const result = buildCorrectionBody(load.entry.entryId, form);
    if (result.kind === "invalid") {
      setShowErrors(true);
      return;
    }
    setShowErrors(false);
    void send(load.entry, result.body, submission);
  }

  function discard() {
    // 放弃：回到从原流水起的流水并重读，看有没有多出一条更正；填的内容不留。
    onNavigate(ledger);
  }

  const head = (
    <>
      <a className="back-link" href={ledger} onClick={(event) => go(event, ledger)}>
        {t(BACK)}
      </a>
      <h1 className="page-title">{t(CORRECTION_TITLE)}</h1>
      <p className="go-live-intro">{t(INTRO)}</p>
    </>
  );

  let body: ReactNode;
  switch (load.kind) {
    case "loading":
      body = (
        <div className="table-card">
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        </div>
      );
      break;
    case "notFound":
      body = (
        <div className="notice notice-error" role="alert">
          <div className="notice-body">
            <div className="notice-title">{t(NOT_FOUND_NOTICE.title)}</div>
            <div>{t(NOT_FOUND_NOTICE.detail)}</div>
          </div>
          <a className="banner-link" href={ledger} onClick={(event) => go(event, ledger)}>
            {t(GO_LEDGER)}
          </a>
        </div>
      );
      break;
    case "noPool":
      body = <Notice kind="info" title={t(NO_POOL)} />;
      break;
    case "failed":
      // 读失败：不显示表单。
      body = <Notice kind="error" title={t(load.text)} requestId={load.requestId} action={{ label: t(RETRY), onClick: retryLoad }} />;
      break;
    case "blocked":
      body = (
        <>
          <EntryCard entry={load.entry} skuCode={skuCode} onGo={go} />
          <section className="sku-section">
            <BlockView notice={openBlockNotice(load.reason)} requestId={null} ledger={ledger} onGo={go} />
          </section>
        </>
      );
      break;
    case "ready":
      body = (
        <>
          <EntryCard entry={load.entry} skuCode={skuCode} onGo={go} />
          <section className="sku-section">
            <div className="sku-section-head">
              <h2>{t(FORM_TITLE)}</h2>
            </div>
            {outcome.kind === "blocked" ? (
              <BlockView
                notice={blockNotice(outcome.block)}
                requestId={outcome.block.requestId}
                figures={outcome.block.kind === "breaks" ? outcome.block.figures : undefined}
                ledger={ledger}
                onGo={go}
              />
            ) : (
              <CorrectionFormView
                fieldId={fieldId}
                entry={load.entry}
                form={form}
                showErrors={showErrors}
                locked={locked}
                submission={submission}
                outcome={outcome}
                balance={balance}
                onChange={change}
                onSave={save}
                onDiscard={discard}
                onRetryBalance={() => retryBalance(load.poolId, load.entry.skuId)}
              />
            )}
          </section>
        </>
      );
      break;
  }

  return (
    <>
      {head}
      {body}
    </>
  );
}

// --- 表单：左边原因与备注，右边现在与更正之后 ---

interface CorrectionFormViewProps {
  readonly fieldId: string;
  readonly entry: LedgerEntry;
  readonly form: CorrectionForm;
  readonly showErrors: boolean;
  readonly locked: boolean;
  readonly submission: SubmissionState;
  readonly outcome: Outcome;
  readonly balance: BalanceView;
  readonly onChange: (form: CorrectionForm) => void;
  readonly onSave: (event: FormEvent<HTMLFormElement>) => void;
  readonly onDiscard: () => void;
  readonly onRetryBalance: () => void;
}

function CorrectionFormView({
  fieldId,
  entry,
  form,
  showErrors,
  locked,
  submission,
  outcome,
  balance,
  onChange,
  onSave,
  onDiscard,
  onRetryBalance,
}: CorrectionFormViewProps) {
  const { t } = useLang();
  const check = showErrors ? checkCorrection(form) : null;
  const reasonId = `${fieldId}-reason`;
  const noteId = `${fieldId}-note`;
  const reasonError = check?.reason === true ? REASON_PROBLEM_TEXT : null;
  const noteError = check?.note != null ? noteProblemText(check.note) : null;
  const unknown = submission.phase === "unknown";

  let preview: ReactNode;
  switch (balance.kind) {
    case "loading":
      preview = (
        <div className="table-card">
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        </div>
      );
      break;
    case "failed":
      // 余额读不到只换掉预览、给重试，不影响提交。
      preview = (
        <Notice
          kind="warning"
          title={t(BALANCE_FAILED.title)}
          detail={t(BALANCE_FAILED.detail)}
          action={{ label: t(RETRY), onClick: onRetryBalance }}
        />
      );
      break;
    case "ok":
      preview = (
        <>
          <div className="table-card">
            <table className="sku-table correction-preview">
              <thead>
                <tr>
                  <th scope="col">{t(ITEM)}</th>
                  <th scope="col" className="num">
                    {t(NOW)}
                  </th>
                  <th scope="col" className="num">
                    {t(AFTER)}
                  </th>
                </tr>
              </thead>
              <tbody>
                {correctionPreview(balance.balance, entry).map((row) => (
                  <tr key={row.label.en}>
                    <th scope="row">{t(row.label)}</th>
                    <td className="num">{row.now}</td>
                    <td className={row.changed ? "num correction-changed" : "num"}>{row.after}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="field-hint">{t(PREVIEW_NOTE)}</div>
        </>
      );
      break;
  }

  return (
    <>
      {unknown && <Notice kind="warning" title={t(CORRECTION_UNKNOWN.title)} detail={t(CORRECTION_UNKNOWN.detail)} requestId={submission.last?.requestId ?? null} />}
      {outcome.kind === "rejected" && (
        <Notice kind="error" title={t(outcome.title)} detail={t(outcome.detail)} requestId={outcome.requestId} />
      )}
      <div className="correction-grid">
        <form className="correction-form" noValidate onSubmit={onSave}>
          <FormField id={reasonId} label={t(REASON)} error={reasonError === null ? null : t(reasonError)}>
            {(control) => (
              <select
                {...control}
                value={form.reason}
                disabled={locked}
                onChange={(event) => onChange({ ...form, reason: event.target.value })}
              >
                <option value="">{t(CHOOSE_ONE)}</option>
                {REASON_CODES.correction.map((code) => (
                  <option key={code} value={code}>
                    {t(reasonName(code))}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField
            id={noteId}
            label={t(form.reason === OTHER_REASON ? NOTE : NOTE_OPTIONAL)}
            hint={t(NOTE_HINT)}
            error={noteError === null ? null : t(noteError)}
          >
            {(control) => (
              <input
                {...control}
                type="text"
                value={form.note}
                readOnly={locked}
                autoComplete="off"
                onChange={(event) => onChange({ ...form, note: event.target.value })}
              />
            )}
          </FormField>
          <div className="correction-actions">
            <SubmitButton label={SUBMIT} busyLabel={SUBMITTING} submission={submission} onAbandon={onDiscard} />
          </div>
          {unknown && <p className="import-hint">{t(CORRECTION_DISCARD_HINT)}</p>}
        </form>
        <div className="correction-aside">{preview}</div>
      </div>
      <p className="import-hint correction-redo">{t(redoHint(entry.entryType))}</p>
    </>
  );
}
