// 目录导入：选文件（docs/ADMIN_FRONTEND.md 第 2.2 节“目录导入”一行，第 4.2、4.3、4.6、4.7、5 节；契约 §2.3）。
// 选好就在浏览器里读出并解析，写明几行、几个商品；文件内容只放内存，选完把文件框清空，好让改过的同一个文件能再选一次；
// 换了文件，先选的那次才读完的结果丢掉。不发请求的几种问题、正文的拼法与回答的解析都在 api/catalogImports.ts，这里只接线。
// 预览成功后打开导入页（CatalogImportPage）；结果未知时可用同一提交重试，或重新选文件（换新提交键，预览不写目录）。
// 外观照 docs/design/admin-catalog-import/ 的 ImportNew、ImportNewPhone、ImportNewStates；样式在 styles.css。

import { useId, useRef, useState, type ChangeEvent } from "react";
import { flushSync } from "react-dom";

import { resendsSentBody } from "../../api/catalog";
import {
  PREVIEW_SUBMISSION,
  fileProblemText,
  fileSizeProblem,
  fileSummaryText,
  importHref,
  postPreview,
  previewOutcome,
  readImportFile,
  type FileResult,
  type PreviewBody,
  type PreviewOutcome,
} from "../../api/catalogImports";
import { Notice } from "../../components/display";
import { submitButtonView } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { abandon, canAbandon, edit, isLocked, open, type SubmissionState } from "../../lib/submission";
import { deliver } from "./SkuPage";

export const IMPORT_TITLE: Text = { zh: "目录导入", en: "Catalog import" };

const INTRO: Text = {
  zh: "用 CSV 文件一次新建多个商品和 SKU。先预览，看过每一行再确认，预览时不会新建任何东西。",
  en: "Create many products and SKUs at once from a CSV file. Preview first, check each row, then confirm. A preview does not create anything.",
};
const INTRO_EXISTING: Text = {
  zh: "要改现有的 SKU，或给现有商品加 SKU，到商品与 SKU 页去做。",
  en: "To change a SKU or add one to an existing product, use Products and SKUs.",
};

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
  zh: "预览不会新建商品。重试或重新选文件都可以。",
  en: "A preview does not create products. You can retry or choose the file again.",
};
const UNREAD_TITLE: Text = { zh: "预览已完成，但没能打开结果", en: "The preview is done, but it could not be opened" };
const UNREAD_DETAIL: Text = {
  zh: "预览不会新建商品：再预览一次就行。",
  en: "A preview does not create products. Preview the file again.",
};

const FORMAT_TITLE: Text = { zh: "文件怎么写", en: "How to write the file" };
const FORMAT_INTRO: Text = {
  zh: "第一行写列名，照下面一字不差，先后不限。下面每行一个 SKU，一次最多 100 行。存成 UTF-8 编码的 CSV。",
  en: "Put the column names in the first row, spelled exactly as below, in any order. Then one SKU per row, up to 100 rows at a time. Save the file as CSV in UTF-8.",
};
const COLUMN: Text = { zh: "列名", en: "Column" };
const NEEDED: Text = { zh: "要不要填", en: "Needed?" };
const WHAT: Text = { zh: "填什么", en: "What to enter" };
const EXAMPLE: Text = { zh: "例子", en: "Example" };
const REQUIRED: Text = { zh: "必填", en: "Required" };
const OPTIONAL: Text = { zh: "可留空", en: "Optional" };

interface FormatRow {
  readonly column: string;
  readonly required: boolean;
  readonly what: Text;
  readonly example: string;
}

// 列名、例子与 CSV 的内容不翻译。
const FORMAT_ROWS: readonly FormatRow[] = [
  {
    column: "external_ref",
    required: true,
    what: {
      zh: "这一行的编号，自己编，每行不同。只用英文字母、数字和 . _ : -",
      en: "Your own reference for this row, different on every row. Use only English letters, digits and . _ : -",
    },
    example: "hat-red",
  },
  {
    column: "product_ref",
    required: true,
    what: {
      zh: "商品的编号，自己编。同一个商品的几行填同一个。能用的字符同上",
      en: "Your own reference for the product. Use the same one on every row of that product. Same characters as above",
    },
    example: "hat",
  },
  {
    column: "product_name",
    required: true,
    what: {
      zh: "商品名称，用英文。同一个商品的几行要写得一样",
      en: "Product name in English. Must be identical on every row of the same product",
    },
    example: "Demo bucket hat",
  },
  {
    column: "sku_code",
    required: true,
    what: {
      zh: "SKU 编码，最多 64 个字符。只用英文字母、数字和符号",
      en: "SKU code, up to 64 characters. English letters, digits and symbols only",
    },
    example: "DEMO-HAT-RED",
  },
  {
    column: "sku_name",
    required: true,
    what: { zh: "SKU 名称，用英文", en: "SKU name in English" },
    example: "Demo bucket hat, red",
  },
  {
    column: "barcode",
    required: false,
    what: {
      zh: "条码。在表格软件里先把这一列设成文本，不然长数字会存成 9.55E+12 这样",
      en: "Barcode. Set this column to text in your spreadsheet first, or long numbers are saved like 9.55E+12",
    },
    example: "9550000000079",
  },
  {
    column: "reference_price",
    required: false,
    what: { zh: "参考价：币种、空格、金额", en: "Reference price: currency, a space, then the amount" },
    example: "MYR 35.00",
  },
];

type Picked =
  | { readonly kind: "none" }
  | { readonly kind: "reading"; readonly name: string }
  | { readonly kind: "read"; readonly name: string; readonly result: FileResult };

const NONE: PreviewOutcome = { kind: "none" };

function inFlight(submission: SubmissionState): boolean {
  return submission.phase === "submitting" || submission.phase === "waiting";
}

/** 预览之后表单上方：结果未知、被拒、预览了却打不开。 */
interface PreviewNoticeProps {
  readonly outcome: PreviewOutcome;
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
                <th scope="col">{t(NEEDED)}</th>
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
                  <td className="nowrap">{t(row.required ? REQUIRED : OPTIONAL)}</td>
                  <td>{t(row.what)}</td>
                  <td>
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
                <span className="catalog-muted">{t(row.required ? REQUIRED : OPTIONAL)}</span>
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

export interface CatalogImportNewPageProps {
  readonly onNavigate: (to: string) => void;
}

export function CatalogImportNewPage({ onNavigate }: CatalogImportNewPageProps) {
  const { t } = useLang();
  const baseId = useId();
  const inputId = `${baseId}-file`;
  const statusId = `${baseId}-status`;
  const chooseTitleId = `${baseId}-choose`;
  const formatTitleId = `${baseId}-format`;
  const fileInput = useRef<HTMLInputElement>(null);
  // 第几次选文件：只收最近一次读出来的。
  const readSeq = useRef(0);
  const [picked, setPicked] = useState<Picked>({ kind: "none" });
  const [submission, setSubmission] = useState(() => open(PREVIEW_SUBMISSION));
  // 发出过的正文：同一提交重试时原样再发。
  const [sentBody, setSentBody] = useState<PreviewBody | null>(null);
  const [outcome, setOutcome] = useState<PreviewOutcome>(NONE);

  const locked = isLocked(submission);

  function choose(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    // 清空文件框：改过的同一个文件能再选一次。文件内容只放内存。
    input.value = "";
    if (file === undefined || locked) return;
    readSeq.current += 1;
    const mine = readSeq.current;
    // 换了文件：键发出过（确定未生效、会话类拒绝之后）就换新键，发出过的正文作废。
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
    const arrived = (result: FileResult) => {
      // 换了文件之后才读完的丢掉。
      if (mine === readSeq.current) setPicked({ kind: "read", name, result });
    };
    void file.arrayBuffer().then(
      (buffer) => arrived(readImportFile(new Uint8Array(buffer))),
      () => arrived({ ok: false, problem: { kind: "unreadable" } }),
    );
  }

  async function send(body: PreviewBody, from: SubmissionState) {
    setSentBody(body);
    setOutcome(NONE);
    const answer = await deliver(from, setSubmission, (key) => postPreview(body, key));
    if (answer === null) return;
    const next = previewOutcome(answer);
    if (next.kind === "opened") {
      onNavigate(importHref(next.importId));
      return;
    }
    setOutcome(next);
  }

  const ready = picked.kind === "read" && picked.result.ok ? picked.result : null;

  function preview() {
    if (inFlight(submission)) return;
    if (resendsSentBody(submission) && sentBody !== null) {
      void send(sentBody, submission);
      return;
    }
    if (ready !== null) void send(ready.body, submission);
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

  const problem = picked.kind === "read" && !picked.result.ok ? fileProblemText(picked.result.problem) : null;
  const view = submitButtonView({ phase: submission.phase, canAbandon: false, label: PREVIEW, busyLabel: PREVIEWING });
  const resendable = resendsSentBody(submission) && sentBody !== null;
  const unknown = submission.phase === "unknown";

  return (
    <>
      <h1 className="page-title">{t(IMPORT_TITLE)}</h1>
      <div className="import-intro">
        <div>{t(INTRO)}</div>
        <div>{t(INTRO_EXISTING)}</div>
      </div>

      <section className="sku-section" aria-labelledby={chooseTitleId}>
        <div className="sku-section-head">
          <h2 id={chooseTitleId}>{t(CHOOSE_TITLE)}</h2>
        </div>
        <PreviewNotice outcome={outcome} submission={submission} />
        <div className={problem === null ? "import-file" : "import-file import-file-error"}>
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
                {ready !== null && (
                  <div className="catalog-muted">{t(fileSummaryText(ready.rowCount, ready.productCount))}</div>
                )}
              </>
            )}
          </div>
        </div>
        {problem !== null && <Notice kind="error" title={t(problem.title)} detail={t(problem.detail)} />}
        <div className="import-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={view.disabled || (ready === null && !resendable)}
            onClick={preview}
          >
            {t(view.label)}
          </button>
          {unknown && (
            <button type="button" className="btn" onClick={chooseAgain}>
              {t(CHOOSE_AGAIN)}
            </button>
          )}
        </div>
      </section>

      <FormatGuide titleId={formatTitleId} />
    </>
  );
}
