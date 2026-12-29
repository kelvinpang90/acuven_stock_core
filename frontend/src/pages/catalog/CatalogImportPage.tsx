// 一次目录导入（docs/ADMIN_FRONTEND.md 第 2.2 节“目录导入”一行，第 4.2、4.3、4.4、4.7、5 节；契约 §2.3）：
// 打开时用 GET 读（刷新或存下网址再打开都一样）。等待确认时写汇总、确认按钮与逐行结果；确认没有请求体，结果未知只许同键
// 重试；确认成功直接用回答显示结果，不再读一次。过期（或确认得到 IMPORT_EXPIRED 后重读）写预览已过有效期、什么都没有新建。
// 已确认的按逐行结果写已新建（链到 SKU 页与商品页）、没有新建、跳过。逐行结果可筛，筛选只放内存。
// 判断、计数与说明都在 api/catalogImports.ts 的纯函数里，这里只接线。桌面是表格，手机每行一张卡片，由 styles.css 切换。
// 外观照 docs/design/admin-catalog-import/ 的 ImportPreview、ImportPreviewPhone、ImportDone、ImportDonePhone、ImportStates。

import { Fragment, useEffect, useId, useReducer, useRef, useState, type ReactNode } from "react";

import { NOT_SET, catalogHref, catalogProductHref, catalogSkuHref } from "../../api/catalog";
import {
  CONFIRM_SUBMISSION,
  INITIAL_IMPORT_PAGE,
  PREVIEW_FILTERS,
  PREVIEW_RESULTS,
  PREVIEW_RESULT_LABELS,
  RESULT_FILTERS,
  canConfirm,
  confirmLabel,
  confirmStep,
  createdText,
  doneKind,
  fetchImport,
  filterRows,
  importNewHref,
  importPageReducer,
  importStatusText,
  noRowsText,
  noneCreatedDetail,
  notImportedTitle,
  postConfirm,
  previewPlanText,
  previewRowViews,
  previewTitle,
  readRowFilter,
  rechooseButton,
  resultCounts,
  resultRowViews,
  rowLineText,
  totalRows,
  type CatalogImport,
  type ConfirmNotice,
  type Explanation,
  type ResultCounts,
  type RowFilter,
  type RowView,
} from "../../api/catalogImports";
import { Notice, TimeText } from "../../components/display";
import { submitButtonView } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { isLocked, open, type SubmissionState } from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";
import { IMPORT_TITLE } from "./CatalogImportNewPage";
import { deliver, navigateOnPlainClick } from "./SkuPage";

const BACK: Text = { zh: "返回选文件", en: "Back to choose file" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const NOT_FOUND: Text = { zh: "这次导入不存在", en: "This import does not exist" };

const IMPORTING: Text = { zh: "导入中…", en: "Importing…" };
const IRREVERSIBLE: Text = {
  zh: "商品和 SKU 新建后不能删除，只能停用。编码用过就一直归那个 SKU。",
  en: "Products and SKUs cannot be deleted once created, only deactivated. A code belongs to its SKU for good.",
};
const CHOOSE_AGAIN: Text = { zh: "重新选文件", en: "Choose file again" };
const FIX_AND_CHOOSE: Text = { zh: "改好文件，重新选", en: "Fix the file and choose again" };
const CONFIRM_LATER: Text = {
  zh: "现在不确认也可以：记下这个页面的网址，有效期内打开就能接着确认。",
  en: "You can confirm later: keep the address of this page and open it again before the preview expires.",
};
const CONFIRM_UNKNOWN: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "不知道有没有导入", en: "We do not know if the import went through" },
  detail: {
    zh: "用同一提交重试是安全的：已经导入就显示当时的结果，没有导入就执行一次。",
    en: "Retrying the same submission is safe. If the import went through, you see that result. If not, it runs once.",
  },
};
const EXPIRED: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "预览已过有效期", en: "The preview has expired" },
  detail: { zh: "什么都没有新建。请重新选文件预览。", en: "Nothing was created. Choose the file again to preview it." },
};
const REPLAYED: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "这次导入之前已确认过", en: "This import was already confirmed" },
  detail: { zh: "下面是当时的结果，没有再新建一遍。", en: "The original result is below. Nothing was created a second time." },
};

const NONE_CREATED: Text = { zh: "一个商品都没有新建", en: "No products were created" };
const PARTIAL_DETAIL: Text = {
  zh: "在文件里删掉已新建的行，改好剩下的，再导入一次。同一个商品的行要留在一起。",
  en: "Delete the created rows from your file, fix the rest and import again. Keep all rows of the same product together.",
};
const NO_STOCK: Text = {
  zh: "新 SKU 还没有库存：上线前导入期初，上线后做收货。",
  en: "New SKUs have no stock yet: import opening stock before go-live, or record a receipt after it.",
};
const IMPORT_ANOTHER: Text = { zh: "再导入一个文件", en: "Import another file" };
const GO_CATALOG: Text = { zh: "去商品与 SKU", en: "Go to products and SKUs" };
const CREATED: Text = { zh: "已新建", en: "Created" };
const NOT_CREATED: Text = { zh: "没有新建", en: "Not created" };
const SKIPPED: Text = { zh: "跳过", en: "Skipped" };

const IMPORT_ID: Text = { zh: "导入 ID", en: "Import ID" };
const PREVIEWED_AT: Text = { zh: "预览时间", en: "Previewed" };
const VALID_UNTIL: Text = { zh: "有效到", en: "Valid until" };
const CONFIRMED_AT: Text = { zh: "确认时间", en: "Confirmed" };

const ROWS_TITLE: Text = { zh: "逐行结果", en: "Results by row" };
const SHOW: Text = { zh: "显示", en: "Show" };
const ROWS_HINT: Text = {
  zh: "行号照表格软件里的算，列名是第 1 行。文件里有空行时会对不上，请按 external_ref 找。",
  en: "Row numbers match your spreadsheet: the column names are row 1. If the file has empty rows the numbers will be off, so look for the external_ref.",
};
const ROW: Text = { zh: "行", en: "Row" };
const RESULT: Text = { zh: "结果", en: "Result" };
const DETAILS: Text = { zh: "说明", en: "Details" };
const DETAILS_LINKS: Text = { zh: "说明与链接", en: "Details and links" };
const VIEW_SKU: Text = { zh: "看 SKU", en: "View SKU" };
const VIEW_PRODUCT: Text = { zh: "看商品", en: "View product" };
const FIELD_SEPARATOR: Text = { zh: "、", en: ", " };

function inFlight(submission: SubmissionState): boolean {
  return submission.phase === "submitting" || submission.phase === "waiting";
}

interface NavigateProps {
  readonly onNavigate: (to: string) => void;
}

interface TextLinkProps extends NavigateProps {
  readonly href: string;
  readonly label: Text;
  readonly className: string;
}

function TextLink({ href, label, className, onNavigate }: TextLinkProps) {
  const { t } = useLang();
  return (
    <a className={className} href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
      {t(label)}
    </a>
  );
}

/** 列名、引用与 ID 原样显示；空的引用写“未填”。 */
function RefText({ value }: { readonly value: string | null }) {
  const { t } = useLang();
  return value === null ? <span className="catalog-muted">{t(NOT_SET)}</span> : <code className="import-code">{value}</code>;
}

function ExplanationView({ explanation, onNavigate }: NavigateProps & { readonly explanation: Explanation }) {
  const { t } = useLang();
  switch (explanation.kind) {
    case "none":
      return null;
    case "text":
      return <>{t(explanation.text)}</>;
    case "fields":
      return (
        <>
          {explanation.groups.map((group, i) => (
            <span key={i} className="import-field-line">
              {group.fields.map((field, j) => (
                <Fragment key={field}>
                  {j > 0 && t(FIELD_SEPARATOR)}
                  <code className="import-code">{field}</code>
                </Fragment>
              ))}
              {t(group.tail)}
            </span>
          ))}
        </>
      );
    case "links":
      return (
        <div className="import-links">
          <TextLink
            href={catalogSkuHref(explanation.skuId)}
            label={VIEW_SKU}
            className="catalog-code"
            onNavigate={onNavigate}
          />
          <TextLink
            href={catalogProductHref(explanation.productId)}
            label={VIEW_PRODUCT}
            className="catalog-code"
            onNavigate={onNavigate}
          />
        </div>
      );
  }
}

function Badge({ view }: { readonly view: RowView }) {
  const { t } = useLang();
  return <span className={`badge badge-${view.tone}`}>{t(view.label)}</span>;
}

interface RowsProps extends NavigateProps {
  readonly rows: readonly RowView[];
  readonly confirmed: boolean;
  readonly filter: RowFilter;
}

/** 逐行结果：桌面是表格，手机每行一张卡片，不左右滑。 */
function RowsList({ rows, confirmed, filter, onNavigate }: RowsProps) {
  const { t } = useLang();
  return (
    <div className="table-card catalog-frame">
      <div className="table-scroll catalog-table-scroll">
        <table className="sku-table import-rows-table">
          <caption className="visually-hidden">{t(ROWS_TITLE)}</caption>
          <thead>
            <tr>
              <th scope="col">{t(ROW)}</th>
              <th scope="col">external_ref</th>
              <th scope="col">product_ref</th>
              <th scope="col">{t(RESULT)}</th>
              <th scope="col">{t(confirmed ? DETAILS_LINKS : DETAILS)}</th>
            </tr>
          </thead>
          {rows.length > 0 && (
            <tbody>
              {rows.map((row) => (
                <tr key={row.index}>
                  <th scope="row">{row.number}</th>
                  <td>
                    <RefText value={row.externalRef} />
                  </td>
                  <td>
                    <RefText value={row.productRef} />
                  </td>
                  <td className="nowrap">
                    <Badge view={row} />
                  </td>
                  <td>
                    <ExplanationView explanation={row.explanation} onNavigate={onNavigate} />
                  </td>
                </tr>
              ))}
            </tbody>
          )}
        </table>
      </div>
      {rows.length > 0 && (
        <ul className="catalog-cards">
          {rows.map((row) => {
            const line = rowLineText(row.index, row.productRef);
            return (
              <li key={row.index} className="catalog-card import-card">
                <div className="catalog-card-head">
                  <b className="import-card-ref">
                    <RefText value={row.externalRef} />
                  </b>
                  <Badge view={row} />
                </div>
                <div className="catalog-muted">
                  {t(line.lead)}
                  <RefText value={line.productRef} />
                </div>
                {row.explanation.kind !== "none" && (
                  <div className="import-card-detail">
                    <ExplanationView explanation={row.explanation} onNavigate={onNavigate} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {rows.length === 0 && <div className="table-message">{t(noRowsText(filter))}</div>}
    </div>
  );
}

/** 汇总的一格：名字与行数。 */
type Figure = readonly [Text, number];

function Figures({ items }: { readonly items: readonly Figure[] }) {
  const { t } = useLang();
  return (
    <dl className={items.length > 3 ? "import-figures import-figures-six" : "import-figures"}>
      {items.map(([label, n]) => (
        <div key={label.en}>
          <dt>{t(label)}</dt>
          <dd>{n}</dd>
        </div>
      ))}
    </dl>
  );
}

function Meta({ imp }: { readonly imp: CatalogImport }) {
  const { t } = useLang();
  const confirmedAt = imp.status === "confirmed" ? imp.confirmedAt : null;
  return (
    <dl className="catalog-meta">
      <div>
        <dt>{t(IMPORT_ID)}</dt>
        <dd>{imp.importId}</dd>
      </div>
      <div>
        <dt>
          {t(PREVIEWED_AT)}
          {t(MYT_LABEL)}
        </dt>
        <dd>
          <TimeText value={imp.createdAt} />
        </dd>
      </div>
      {imp.status === "confirmed" ? (
        confirmedAt !== null && (
          <div>
            <dt>
              {t(CONFIRMED_AT)}
              {t(MYT_LABEL)}
            </dt>
            <dd>
              <TimeText value={confirmedAt} />
            </dd>
          </div>
        )
      ) : (
        <div>
          <dt>
            {t(VALID_UNTIL)}
            {t(MYT_LABEL)}
          </dt>
          <dd>
            <TimeText value={imp.expiresAt} />
          </dd>
        </div>
      )}
    </dl>
  );
}

function RejectedNotice({ notice }: { readonly notice: ConfirmNotice }) {
  const { t } = useLang();
  if (notice.kind !== "rejected") return null;
  const { title, detail, requestId } = notice.rejection;
  return <Notice kind="error" title={t(title)} detail={detail === null ? undefined : t(detail)} requestId={requestId} />;
}

interface PreviewPartProps extends NavigateProps {
  readonly imp: CatalogImport;
  readonly submission: SubmissionState;
  readonly notice: ConfirmNotice;
  readonly onConfirm: () => void;
}

/** 等待确认或已过期：汇总、确认按钮与重新选文件。 */
function PreviewPart({ imp, submission, notice, onConfirm, onNavigate }: PreviewPartProps) {
  const { t } = useLang();
  const titleId = useId();
  const total = totalRows(imp);
  const { summary } = imp;
  const confirmable = canConfirm(imp);
  const locked = isLocked(submission);
  const unknown = submission.phase === "unknown";
  const view = submitButtonView({ phase: submission.phase, label: confirmLabel(summary), busyLabel: IMPORTING });
  const rechoose = rechooseButton(imp);
  const newHref = importNewHref();
  const expired = imp.status === "expired";

  return (
    <>
      <section className="sku-section" aria-labelledby={expired ? undefined : titleId}>
        {expired ? (
          <Notice kind="error" title={t(EXPIRED.title)} detail={t(EXPIRED.detail)} />
        ) : (
          <>
            <div className="sku-section-head">
              <h2 id={titleId}>{t(previewTitle(summary, total))}</h2>
            </div>
            <p className="catalog-note">{t(previewPlanText(summary, total))}</p>
            {confirmable && <p className="catalog-note">{t(IRREVERSIBLE)}</p>}
          </>
        )}
        {unknown && (
          <Notice
            kind="warning"
            title={t(CONFIRM_UNKNOWN.title)}
            detail={t(CONFIRM_UNKNOWN.detail)}
            requestId={submission.last?.requestId ?? null}
          />
        )}
        <RejectedNotice notice={notice} />
        <div className="import-actions">
          {/* 不弹确认框：旁边写明新建后不能删除、只能停用。 */}
          {confirmable && (
            <button type="button" className="btn btn-primary" disabled={view.disabled} onClick={onConfirm}>
              {t(view.label)}
            </button>
          )}
          {/* 结果未知只许同键重试，没有放弃；导入中也不能走开。 */}
          {!locked && (
            <TextLink
              href={newHref}
              label={rechoose.fix ? FIX_AND_CHOOSE : CHOOSE_AGAIN}
              className={rechoose.primary ? "btn btn-primary" : "btn"}
              onNavigate={onNavigate}
            />
          )}
        </div>
        <Figures items={PREVIEW_RESULTS.map((result): Figure => [PREVIEW_RESULT_LABELS[result], summary.counts[result]])} />
      </section>
      <Meta imp={imp} />
      {confirmable && <p className="import-hint">{t(CONFIRM_LATER)}</p>}
    </>
  );
}

interface DonePartProps extends NavigateProps {
  readonly imp: CatalogImport;
  readonly counts: ResultCounts;
  readonly notice: ConfirmNotice;
}

/** 已确认：新建了多少、还剩几行没导入，下一步。 */
function DonePart({ imp, counts, notice, onNavigate }: DonePartProps) {
  const { t } = useLang();
  const titleId = useId();
  const kind = doneKind(counts);
  const newHref = importNewHref();
  const catalog = catalogHref();
  const notCreated = counts.failed;

  return (
    <>
      {notice.kind === "replayed" && <Notice kind="info" title={t(REPLAYED.title)} detail={t(REPLAYED.detail)} />}
      {kind === "none" ? (
        <Notice kind="error" title={t(NONE_CREATED)} detail={t(noneCreatedDetail(counts))} />
      ) : (
        <Notice kind="success" title={t(createdText(counts))} />
      )}
      <section className="sku-section" aria-labelledby={kind === "partial" ? titleId : undefined}>
        {kind === "partial" && (
          <>
            <div className="sku-section-head">
              <h2 id={titleId}>{t(notImportedTitle(counts))}</h2>
            </div>
            <p className="catalog-note">{t(PARTIAL_DETAIL)}</p>
          </>
        )}
        {kind === "all" && <p className="catalog-note">{t(NO_STOCK)}</p>}
        <div className="import-actions">
          <TextLink
            href={newHref}
            label={IMPORT_ANOTHER}
            className={kind === "all" ? "btn" : "btn btn-primary"}
            onNavigate={onNavigate}
          />
          {kind === "all" && (
            <TextLink href={catalog} label={GO_CATALOG} className="catalog-text-link" onNavigate={onNavigate} />
          )}
        </div>
        <Figures
          items={[
            [CREATED, counts.created],
            [NOT_CREATED, notCreated],
            [SKIPPED, counts.skipped],
          ]}
        />
      </section>
      <Meta imp={imp} />
    </>
  );
}

export interface CatalogImportPageProps {
  readonly importId: string;
  readonly onNavigate: (to: string) => void;
}

export function CatalogImportPage({ importId, onNavigate }: CatalogImportPageProps) {
  const { t } = useLang();
  const filterId = useId();
  const [state, dispatch] = useReducer(importPageReducer, INITIAL_IMPORT_PAGE);
  const [submission, setSubmission] = useState(() => open(CONFIRM_SUBMISSION));
  // 逐行结果的筛选只放内存。
  const [filter, setFilter] = useState<RowFilter>("all");
  const seq = useRef(INITIAL_IMPORT_PAGE.seq);

  useEffect(() => {
    const first = INITIAL_IMPORT_PAGE.seq;
    void fetchImport(importId).then((result) => {
      dispatch({ type: "arrived", seq: first, result });
    });
  }, [importId]);

  function load() {
    seq.current += 1;
    const mine = seq.current;
    dispatch({ type: "read", seq: mine });
    void fetchImport(importId).then((result) => {
      dispatch({ type: "arrived", seq: mine, result });
    });
  }

  async function confirm() {
    if (inFlight(submission)) return;
    dispatch({ type: "confirmSent" });
    const answer = await deliver(submission, setSubmission, (key) => postConfirm(importId, key));
    if (answer === null) return;
    const step = confirmStep(answer);
    dispatch({ type: "confirmed", step });
    if (step.kind === "done") setFilter("all");
    // IMPORT_EXPIRED：重读，按读到的写已过有效期。
    if (step.kind === "reread") load();
  }

  const newHref = importNewHref();
  const back = (
    <a className="back-link" href={newHref} onClick={navigateOnPlainClick(newHref, onNavigate)}>
      {t(BACK)}
    </a>
  );
  const loaded = state.load;

  if (loaded.kind !== "ok") {
    let body: ReactNode;
    switch (loaded.kind) {
      case "notFound":
        body = (
          <div className="notice notice-error" role="alert">
            <div className="notice-body">
              <div className="notice-title">{t(NOT_FOUND)}</div>
            </div>
            <a className="banner-link" href={newHref} onClick={navigateOnPlainClick(newHref, onNavigate)}>
              {t(BACK)}
            </a>
          </div>
        );
        break;
      case "failed":
        // 读失败：不显示别的内容，也不留旧内容。
        body = (
          <Notice
            kind="error"
            title={t(loaded.text)}
            requestId={loaded.requestId}
            action={{ label: t(RETRY), onClick: load }}
          />
        );
        break;
      case "loading":
        body = (
          <div className="table-message import-loading" role="status">
            {t(LOADING)}
          </div>
        );
        break;
    }
    return (
      <>
        {back}
        <h1 className="page-title">{t(IMPORT_TITLE)}</h1>
        {body}
      </>
    );
  }

  const { imp } = loaded;
  const status = importStatusText(imp);
  const confirmed = imp.status === "confirmed";
  const rows = confirmed ? resultRowViews(imp) : previewRowViews(imp);
  const filters = confirmed ? RESULT_FILTERS : PREVIEW_FILTERS;
  const shownFilter = readRowFilter(filter, filters);

  return (
    <>
      {back}
      <div className="sku-heading">
        <h1 className="page-title">{t(IMPORT_TITLE)}</h1>
        {status !== null && <span className="sku-status">{t(status)}</span>}
      </div>
      {confirmed ? (
        <DonePart imp={imp} counts={resultCounts(imp.result ?? [])} notice={state.notice} onNavigate={onNavigate} />
      ) : (
        <PreviewPart
          imp={imp}
          submission={submission}
          notice={state.notice}
          onConfirm={() => void confirm()}
          onNavigate={onNavigate}
        />
      )}
      <div className="import-rows-head">
        <div className="catalog-list-head">
          <h2>{t(ROWS_TITLE)}</h2>
          <div className="catalog-status">
            <label htmlFor={filterId}>{t(SHOW)}</label>
            <select
              id={filterId}
              value={shownFilter}
              onChange={(event) => setFilter(readRowFilter(event.target.value, filters))}
            >
              {filters.map(([value, label]) => (
                <option key={value} value={value}>
                  {t(label)}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="field-hint">{t(ROWS_HINT)}</div>
      </div>
      <RowsList rows={filterRows(rows, shownFilter)} confirmed={confirmed} filter={shownFilter} onNavigate={onNavigate} />
    </>
  );
}
