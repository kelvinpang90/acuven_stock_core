// 导入期初：选文件（docs/ADMIN_FRONTEND.md 第 2.2 节“期初与上线切换”一行，第 4.2、4.3、4.6、4.7、5 节；契约 §6.3）。
// 打开时读池：已上线不显示选文件，写库存池已上线；读失败也不显示。选好就在浏览器里读出并逐行检查，写明几个 SKU、共几件；
// 文件内容只放内存，选完把文件框清空，后选的盖过先选的。点预览后按文件里的先后逐个查编码换成 sku_id，查完才发预览；
// 中途断了停下给重试，接着查没查到的。查的过程中不能换文件；换了文件全部作废，迟到的回答丢掉。
// 读法、检查、查编码与正文的拼法都在 api/stockImports.ts，这里只接线。预览成功后打开导入页（StockImportPage）；
// 结果未知时可用同一提交重试，或重新选文件（换新提交键，预览不改库存）。标题上面是返回期初与上线切换（GoLivePage）。
// 外观照 docs/design/admin-go-live/ 的 StockImportNew、StockImportNewPhone、StockImportNewStates；样式在 styles.css。

import { useEffect, useId, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { resendsSentBody } from "../../api/catalog";
import { fileSizeProblem } from "../../api/catalogImports";
import {
  LOOKUP_STOPPED,
  MISSING_DETAIL,
  NO_POOL,
  STOCK_PREVIEW_SUBMISSION,
  fetchCurrentPool,
  goLiveHref,
  lookupCountText,
  missingItemText,
  missingTitle,
  openingSummaryText,
  poolGate,
  postStockPreview,
  previewBody,
  readOpeningFile,
  runLookups,
  startLookups,
  stockFileProblemText,
  stockImportHref,
  stockPreviewOutcome,
  type LookupProgress,
  type MissingCode,
  type OpeningRow,
  type PoolGate,
  type StockFileResult,
  type StockPreviewBody,
  type StockPreviewOutcome,
} from "../../api/stockImports";
import { Notice } from "../../components/display";
import { submitButtonView } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { abandon, canAbandon, edit, isLocked, open, type SubmissionState } from "../../lib/submission";
import { deliver, navigateOnPlainClick } from "../catalog/SkuPage";
import { PoolLiveNotice } from "./PoolLiveNotice";

export const STOCK_IMPORT_TITLE: Text = { zh: "导入期初", en: "Import opening stock" };
/** 回上线切换页（GoLivePage）：选文件页在标题上面，导入页在导入结果的按钮里。 */
export const BACK_TO_GO_LIVE: Text = { zh: "返回期初与上线切换", en: "Back to opening and go-live" };

const INTRO: Text = {
  zh: "用 CSV 文件把每个 SKU 的实物件数记成期初。先预览，看过每一行再确认，预览时不会改库存。",
  en: "Record the physical quantity of each SKU as opening stock from a CSV file. Preview first, check each row, then confirm. A preview does not change stock.",
};
const INTRO_COUNT: Text = {
  zh: "件数填仓里点到的全部实物，已经卖出、还没寄走的也算在内。",
  en: "Enter everything you counted in the warehouse, including units already sold but not yet shipped.",
};

const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const CHOOSE_TITLE: Text = { zh: "选文件", en: "Choose file" };
const CHOOSE: Text = { zh: "选文件", en: "Choose file" };
const CHOOSE_ANOTHER: Text = { zh: "换一个文件", en: "Choose another file" };
const NO_FILE: Text = { zh: "还没有选文件", en: "No file chosen" };
const READING: Text = { zh: "正在读取…", en: "Reading…" };
const PREVIEW: Text = { zh: "预览这个文件", en: "Preview this file" };
const PREVIEWING: Text = { zh: "预览中…", en: "Previewing…" };
const CHOOSE_AGAIN: Text = { zh: "重新选文件", en: "Choose file again" };
const UNKNOWN_TITLE: Text = { zh: "不知道这次预览有没有成功", en: "We do not know if this preview went through" };
const UNKNOWN_DETAIL: Text = {
  zh: "预览不会改库存。重试或重新选文件都可以。",
  en: "A preview does not change stock. You can retry or choose the file again.",
};
const UNREAD_TITLE: Text = { zh: "预览已完成，但没能打开结果", en: "The preview is done, but it could not be opened" };
const UNREAD_DETAIL: Text = {
  zh: "预览不会改库存：再预览一次就行。",
  en: "A preview does not change stock. Preview the file again.",
};

const FORMAT_TITLE: Text = { zh: "文件怎么写", en: "How to write the file" };
const FORMAT_INTRO: Text = {
  zh: "两列都要填。第一行写列名，照下面一字不差，先后不限。下面每行一个 SKU，一次最多 100 行，多了就分几个文件。存成 UTF-8 编码的 CSV。",
  en: "Both columns are required. Put the column names in the first row, spelled exactly as below, in any order. Then one SKU per row, up to 100 rows at a time. If you have more, use several files. Save the file as CSV in UTF-8.",
};
const COLUMN: Text = { zh: "列名", en: "Column" };
const WHAT: Text = { zh: "填什么", en: "What to enter" };
const EXAMPLE: Text = { zh: "例子", en: "Example" };

interface FormatRow {
  readonly column: string;
  readonly what: Text;
  readonly example: string;
}

// 列名、例子与 CSV 的内容不翻译。
const FORMAT_ROWS: readonly FormatRow[] = [
  {
    column: "sku_code",
    what: {
      zh: "SKU 编码，和商品与 SKU 页上的一样，不分大小写。每个 SKU 只写一行",
      en: "SKU code as shown in Products and SKUs. Upper or lower case both work. One row per SKU",
    },
    example: "DEMO-TEE-BLK-M",
  },
  {
    column: "quantity",
    what: {
      zh: "仓内实物件数，0 到 1000000 的整数，不写千位逗号",
      en: "Physical quantity in the warehouse. A whole number from 0 to 1000000, without thousands separators",
    },
    example: "120",
  },
];

type Picked =
  | { readonly kind: "none" }
  | { readonly kind: "reading"; readonly name: string }
  | { readonly kind: "read"; readonly name: string; readonly result: StockFileResult };

/** 查编码到了哪一步；换了文件回到 idle。 */
type Lookups =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly index: number; readonly total: number }
  | { readonly kind: "stopped"; readonly progress: LookupProgress; readonly requestId: string | null }
  | { readonly kind: "notFound"; readonly missing: readonly MissingCode[] }
  | { readonly kind: "done"; readonly skuIds: readonly string[] };

const IDLE: Lookups = { kind: "idle" };
const NONE: StockPreviewOutcome = { kind: "none" };

function inFlight(submission: SubmissionState): boolean {
  return submission.phase === "submitting" || submission.phase === "waiting";
}

interface ListNoticeProps {
  readonly title: string;
  readonly items: readonly string[];
  readonly detail: string | null;
}

/** 文件框下面的错误：有问题的行或找不到的编码逐条列出。 */
function ListNotice({ title, items, detail }: ListNoticeProps) {
  return (
    <div className="notice notice-error" role="alert">
      <div className="notice-body">
        <div className="notice-title">{title}</div>
        {items.length > 0 && (
          <ul className="notice-list">
            {items.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        )}
        {detail !== null && <div className={items.length > 0 ? "notice-list-after" : undefined}>{detail}</div>}
      </div>
    </div>
  );
}

/** 预览之后表单上方：结果未知、被拒、预览了却打不开。 */
interface PreviewNoticeProps {
  readonly outcome: StockPreviewOutcome;
  readonly submission: SubmissionState;
}

function PreviewNotice({ outcome, submission }: PreviewNoticeProps) {
  const { t } = useLang();
  if (submission.phase === "unknown") {
    return (
      <Notice
        kind="warning"
        title={t(UNKNOWN_TITLE)}
        detail={t(UNKNOWN_DETAIL)}
        requestId={submission.last?.requestId ?? null}
      />
    );
  }
  switch (outcome.kind) {
    case "rejected": {
      const { title, detail, requestId } = outcome.rejection;
      return <Notice kind="error" title={t(title)} detail={detail === null ? undefined : t(detail)} requestId={requestId} />;
    }
    case "unread":
      return <Notice kind="warning" title={t(UNREAD_TITLE)} detail={t(UNREAD_DETAIL)} requestId={outcome.requestId} />;
    case "opened":
    case "poolLive":
    case "none":
      return null;
  }
}

function FormatGuide({ titleId }: { readonly titleId: string }) {
  const { t } = useLang();
  return (
    <section className="sku-section" aria-labelledby={titleId}>
      <div className="sku-section-head">
        <h2 id={titleId}>{t(FORMAT_TITLE)}</h2>
      </div>
      <p className="catalog-note">{t(FORMAT_INTRO)}</p>
      <div className="table-card import-format">
        <div className="table-scroll import-format-table">
          <table className="sku-table">
            <thead>
              <tr>
                <th scope="col">{t(COLUMN)}</th>
                <th scope="col">{t(WHAT)}</th>
                <th scope="col">{t(EXAMPLE)}</th>
              </tr>
            </thead>
            <tbody>
              {FORMAT_ROWS.map((row) => (
                <tr key={row.column}>
                  <th scope="row" className="nowrap">
                    <code className="import-code">{row.column}</code>
                  </th>
                  <td>{t(row.what)}</td>
                  <td className="nowrap">
                    <code className="import-code">{row.example}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="import-format-list">
          {FORMAT_ROWS.map((row) => (
            <li key={row.column}>
              <div className="import-format-head">
                <b>
                  <code className="import-code">{row.column}</code>
                </b>
              </div>
              <div>{t(row.what)}</div>
              <div className="catalog-muted">
                {t(EXAMPLE)} <code className="import-code">{row.example}</code>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export interface StockImportNewPageProps {
  readonly onNavigate: (to: string) => void;
}

export function StockImportNewPage({ onNavigate }: StockImportNewPageProps) {
  const { t } = useLang();
  const baseId = useId();
  const inputId = `${baseId}-file`;
  const statusId = `${baseId}-status`;
  const chooseTitleId = `${baseId}-choose`;
  const formatTitleId = `${baseId}-format`;
  const fileInput = useRef<HTMLInputElement>(null);
  // 第几次读池：只收最近一次的回答。
  const poolSeq = useRef(1);
  // 第几次选文件：只收最近一次读出来的，查编码的回答也按它丢掉迟到的。
  const fileSeq = useRef(0);
  const [gate, setGate] = useState<PoolGate>({ kind: "loading" });
  const [picked, setPicked] = useState<Picked>({ kind: "none" });
  const [lookups, setLookups] = useState<Lookups>(IDLE);
  const [submission, setSubmission] = useState(() => open(STOCK_PREVIEW_SUBMISSION));
  // 发出过的正文：同一提交重试时原样再发。
  const [sentBody, setSentBody] = useState<StockPreviewBody | null>(null);
  const [outcome, setOutcome] = useState<StockPreviewOutcome>(NONE);

  useEffect(() => {
    const first = poolSeq.current;
    void fetchCurrentPool().then((result) => {
      if (first === poolSeq.current) setGate(poolGate(result));
    });
  }, []);

  function loadPool() {
    poolSeq.current += 1;
    const mine = poolSeq.current;
    setGate({ kind: "loading" });
    void fetchCurrentPool().then((result) => {
      if (mine === poolSeq.current) setGate(poolGate(result));
    });
  }

  const lookingUp = lookups.kind === "running";
  // 提交中、结果未知与查编码时都不能换文件。
  const locked = isLocked(submission) || lookingUp;

  function choose(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    // 清空文件框：改过的同一个文件能再选一次。文件内容只放内存。
    input.value = "";
    if (file === undefined || locked) return;
    fileSeq.current += 1;
    const mine = fileSeq.current;
    // 换了文件：查到的编码全部作废；键发出过（确定未生效、会话类拒绝之后）就换新键，发出过的正文作废。
    setLookups(IDLE);
    setSubmission((current) => (isLocked(current) ? current : edit(current)));
    setSentBody(null);
    setOutcome(NONE);
    const name = file.name;
    const tooLarge = fileSizeProblem(file.size);
    if (tooLarge !== null) {
      setPicked({ kind: "read", name, result: { ok: false, problem: tooLarge } });
      return;
    }
    setPicked({ kind: "reading", name });
    const arrived = (result: StockFileResult) => {
      // 换了文件之后才读完的丢掉。
      if (mine === fileSeq.current) setPicked({ kind: "read", name, result });
    };
    void file.arrayBuffer().then(
      (buffer) => arrived(readOpeningFile(new Uint8Array(buffer))),
      () => arrived({ ok: false, problem: { kind: "unreadable" } }),
    );
  }

  async function send(body: StockPreviewBody, from: SubmissionState) {
    setSentBody(body);
    setOutcome(NONE);
    const answer = await deliver(from, setSubmission, (key) => postStockPreview(body, key));
    if (answer === null) return;
    const next = stockPreviewOutcome(answer);
    if (next.kind === "opened") {
      onNavigate(stockImportHref(next.importId));
      return;
    }
    setOutcome(next);
  }

  /** 从 `from` 接着查编码；全部查到才发预览。 */
  async function lookUpAndSend(rows: readonly OpeningRow[], from: LookupProgress, poolId: string, at: SubmissionState) {
    const mine = fileSeq.current;
    setOutcome(NONE);
    const result = await runLookups(rows, from, {
      isCurrent: () => mine === fileSeq.current,
      onLookup: (index) => setLookups({ kind: "running", index, total: rows.length }),
    });
    if (result === null) return;
    switch (result.kind) {
      case "stopped":
        setLookups({ kind: "stopped", progress: result.progress, requestId: result.requestId });
        return;
      case "notFound":
        setLookups({ kind: "notFound", missing: result.missing });
        return;
      case "done":
        setLookups({ kind: "done", skuIds: result.skuIds });
        await send(previewBody(poolId, rows, result.skuIds), at);
        return;
    }
  }

  const ready = picked.kind === "read" && picked.result.ok ? picked.result : null;
  const resendable = resendsSentBody(submission) && sentBody !== null;

  function preview() {
    if (inFlight(submission) || lookingUp) return;
    if (resendsSentBody(submission) && sentBody !== null) {
      void send(sentBody, submission);
      return;
    }
    if (ready === null || gate.kind !== "ready") return;
    switch (lookups.kind) {
      case "done":
        void send(previewBody(gate.poolId, ready.rows, lookups.skuIds), submission);
        return;
      case "stopped":
        void lookUpAndSend(ready.rows, lookups.progress, gate.poolId, submission);
        return;
      case "idle":
        void lookUpAndSend(ready.rows, startLookups(ready.rows), gate.poolId, submission);
        return;
      case "notFound":
        return;
    }
  }

  /** 结果未知后重新选文件：放弃这次提交（换新键），再打开选文件的框。 */
  function chooseAgain() {
    // 先让文件框解锁，才能在这次点击里打开它。
    flushSync(() => {
      setSubmission((current) => (canAbandon(current) ? abandon(current) : current));
      setSentBody(null);
      setOutcome(NONE);
    });
    fileInput.current?.click();
  }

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
      // 读失败：不显示选文件。
      body = (
        <Notice kind="error" title={t(gate.text)} requestId={gate.requestId} action={{ label: t(RETRY), onClick: loadPool }} />
      );
      break;
    case "noPool":
      body = <div className="table-message import-loading">{t(NO_POOL)}</div>;
      break;
    case "live":
      body = <PoolLiveNotice />;
      break;
    case "ready":
      break;
  }

  const backHref = goLiveHref();
  const goLiveLink = (
    <a className="back-link" href={backHref} onClick={navigateOnPlainClick(backHref, onNavigate)}>
      {t(BACK_TO_GO_LIVE)}
    </a>
  );

  if (body !== null || outcome.kind === "poolLive") {
    return (
      <>
        {goLiveLink}
        <h1 className="page-title">{t(STOCK_IMPORT_TITLE)}</h1>
        <div className="import-intro">
          <div>{t(INTRO)}</div>
          <div>{t(INTRO_COUNT)}</div>
        </div>
        {body ?? <PoolLiveNotice />}
      </>
    );
  }

  const fileProblem = picked.kind === "read" && !picked.result.ok ? stockFileProblemText(picked.result.problem) : null;
  const missing = lookups.kind === "notFound" ? lookups.missing : null;
  const view = submitButtonView({ phase: submission.phase, canAbandon: false, label: PREVIEW, busyLabel: PREVIEWING });
  const label = lookingUp ? PREVIEWING : view.label;
  const disabled = view.disabled || lookingUp || (!resendable && (ready === null || missing !== null));
  const unknown = submission.phase === "unknown";
  const stopped = lookups.kind === "stopped" ? lookups : null;

  return (
    <>
      {goLiveLink}
      <h1 className="page-title">{t(STOCK_IMPORT_TITLE)}</h1>
      <div className="import-intro">
        <div>{t(INTRO)}</div>
        <div>{t(INTRO_COUNT)}</div>
      </div>

      <section className="sku-section" aria-labelledby={chooseTitleId}>
        <div className="sku-section-head">
          <h2 id={chooseTitleId}>{t(CHOOSE_TITLE)}</h2>
        </div>
        {stopped !== null && (
          <Notice
            kind="error"
            title={t(LOOKUP_STOPPED.title)}
            detail={t(LOOKUP_STOPPED.detail)}
            requestId={stopped.requestId}
            action={{ label: t(RETRY), onClick: preview }}
          />
        )}
        <PreviewNotice outcome={outcome} submission={submission} />
        <div className={fileProblem === null && missing === null ? "import-file" : "import-file import-file-error"}>
          <input
            ref={fileInput}
            id={inputId}
            type="file"
            accept=".csv,text/csv"
            className="visually-hidden import-file-input"
            disabled={locked}
            aria-describedby={statusId}
            onChange={choose}
          />
          <label htmlFor={inputId} className="btn import-file-button">
            {t(picked.kind === "none" ? CHOOSE : CHOOSE_ANOTHER)}
          </label>
          <div id={statusId} className="import-file-status" role={picked.kind === "reading" ? "status" : undefined}>
            {picked.kind === "none" ? (
              <span className="catalog-muted">{t(NO_FILE)}</span>
            ) : (
              <>
                <div className="import-file-name">{picked.name}</div>
                {picked.kind === "reading" && <div className="catalog-muted">{t(READING)}</div>}
                {ready !== null && missing === null && (
                  <div className="catalog-muted">{t(openingSummaryText(ready.skuCount, ready.units))}</div>
                )}
              </>
            )}
          </div>
        </div>
        {fileProblem !== null && (
          <ListNotice
            title={t(fileProblem.title)}
            items={fileProblem.items.map((item) => t(item))}
            detail={fileProblem.detail === null ? null : t(fileProblem.detail)}
          />
        )}
        {missing !== null && (
          <ListNotice
            title={t(missingTitle(missing.length))}
            items={missing.map((item) => t(missingItemText(item)))}
            detail={t(MISSING_DETAIL)}
          />
        )}
        {lookups.kind === "running" && (
          <div className="stock-lookup" role="status">
            {t(lookupCountText(lookups.index, lookups.total))}
          </div>
        )}
        {stopped === null && (
          <div className="import-actions">
            <button type="button" className="btn btn-primary" disabled={disabled} onClick={preview}>
              {t(label)}
            </button>
            {unknown && (
              <button type="button" className="btn" onClick={chooseAgain}>
                {t(CHOOSE_AGAIN)}
              </button>
            )}
          </div>
        )}
      </section>

      <FormatGuide titleId={formatTitleId} />
    </>
  );
}
