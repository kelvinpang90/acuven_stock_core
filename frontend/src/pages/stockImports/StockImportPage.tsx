// 一次导入期初（docs/ADMIN_FRONTEND.md 第 2.2 节“期初与上线切换”一行，第 4.2、4.3、4.4、4.7、5 节；契约 §6.3）：
// 打开时用 GET 读（刷新或存下网址再打开都一样），不另查池的状态。等待确认时写汇总、确认按钮与逐行结果；确认没有请求体，
// 结果未知只许同键重试；确认成功直接用回答显示结果，不再读一次。过期（或确认得到 IMPORT_EXPIRED 后重读）写预览已过有效期、
// 库存没有变；确认得到 POOL_ALREADY_LIVE 换成库存池已上线那一块；两种情形逐行结果照样显示。
// 已确认的按逐行结果写已记期初（给看库存的链接）、0 件不记、没有记、跳过。服务端只给 sku_id：编码与名称另读一次，
// 读不到时先写 ID，上面给只重读编码的重试。逐行结果可筛，筛选只放内存。导入结果的按钮里有返回期初与上线切换（GoLivePage）。
// 判断、计数与说明都在 api/stockImports.ts 的纯函数里，这里只接线。桌面是表格，手机每行一张卡片，由 styles.css 切换。
// 外观照 docs/design/admin-go-live/ 的 StockImportPreview、StockImportPreviewPhone、StockImportStates、StockImportDone、
// StockImportDonePhone。

import { useEffect, useId, useReducer, useRef, useState, type Dispatch, type ReactNode } from "react";

import { catalogSkuHref, stockSkuHref } from "../../api/catalog";
import {
  CODES_NOT_LOADED,
  EXPIRED_NOTICE,
  INITIAL_IMPORT_PAGE,
  IRREVERSIBLE,
  NONE_RECORDED,
  NOT_VALID,
  PARTIAL_DETAIL,
  PREVIEW_FILTERS,
  REPLAYED_NOTICE,
  RESULT_FILTERS,
  STOCK_CONFIRM_SUBMISSION,
  confirmLabel,
  confirmStep,
  doneFigures,
  doneKind,
  fetchImportSkus,
  fetchStockImport,
  filterRows,
  goLiveHref,
  importPageReducer,
  importStatusText,
  noRowsText,
  noneRecordedDetail,
  notRecordedTitle,
  postStockConfirm,
  previewFigures,
  previewPlanText,
  previewRowViews,
  previewTitle,
  readRowFilter,
  rechooseButton,
  recordedText,
  resultCounts,
  resultRowViews,
  rowLabelText,
  showsConfirm,
  stockImportNewHref,
  unitsText,
  type ConfirmNotice,
  type Figure,
  type ImportPageAction,
  type ResultCounts,
  type RowDetail,
  type RowFilter,
  type RowView,
  type SkuCell,
  type StockImport,
} from "../../api/stockImports";
import { Notice, TimeText } from "../../components/display";
import { submitButtonView } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { isLocked, open, type SubmissionState } from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";
import { deliver, navigateOnPlainClick } from "../catalog/SkuPage";
import { PoolLiveNotice } from "./PoolLiveNotice";
import { BACK_TO_GO_LIVE, STOCK_IMPORT_TITLE } from "./StockImportNewPage";

const BACK: Text = { zh: "返回选文件", en: "Back to choose file" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const NOT_FOUND: Text = { zh: "这次导入不存在", en: "This import does not exist" };

const IMPORTING: Text = { zh: "导入中…", en: "Importing…" };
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
const IMPORT_ANOTHER: Text = { zh: "再导入一个文件", en: "Import another file" };

const IMPORT_ID: Text = { zh: "导入 ID", en: "Import ID" };
const PREVIEWED_AT: Text = { zh: "预览时间", en: "Previewed" };
const VALID_UNTIL: Text = { zh: "有效到", en: "Valid until" };
const CONFIRMED_AT: Text = { zh: "确认时间", en: "Confirmed" };

const ROWS_TITLE: Text = { zh: "逐行结果", en: "Results by row" };
const SHOW: Text = { zh: "显示", en: "Show" };
const ROWS_HINT: Text = {
  zh: "行号照表格软件里的算，列名是第 1 行。文件里有空行时会对不上，请按 SKU 编码找。",
  en: "Row numbers match your spreadsheet: the column names are row 1. If the file has empty rows the numbers will be off, so look for the SKU code.",
};
const ROW: Text = { zh: "行", en: "Row" };
const SKU: Text = { zh: "SKU", en: "SKU" };
const QUANTITY: Text = { zh: "件数", en: "Quantity" };
const RESULT: Text = { zh: "结果", en: "Result" };
const DETAILS: Text = { zh: "说明", en: "Details" };
const DETAILS_LINKS: Text = { zh: "说明与链接", en: "Details and links" };
const VIEW_STOCK: Text = { zh: "看库存", en: "View stock" };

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

interface SkuViewProps extends NavigateProps {
  readonly cell: SkuCell;
  /** 手机卡片上的编码大一号。 */
  readonly card: boolean;
}

/** 编码链到目录的 SKU 页，下面写名称；没读到或目录里没有的写 ID、不带链接；sku_id 为 null 写未填对。 */
function SkuCode({ cell, card, onNavigate }: SkuViewProps) {
  const { t } = useLang();
  switch (cell.kind) {
    case "invalid":
      return <span className="catalog-muted">{t(NOT_VALID)}</span>;
    case "id":
      return <code className={card ? "import-code import-card-ref" : "import-code"}>{cell.skuId}</code>;
    case "code": {
      const href = catalogSkuHref(cell.skuId);
      return (
        <a
          className={card ? "catalog-card-code" : "catalog-code"}
          href={href}
          onClick={navigateOnPlainClick(href, onNavigate)}
        >
          {cell.code}
        </a>
      );
    }
  }
}

function SkuName({ cell }: { readonly cell: SkuCell }) {
  // SKU 名称是服务端的英文基本名称，不翻译。
  return cell.kind === "code" ? <div className="stock-sku-name">{cell.name}</div> : null;
}

function QuantityText({ quantity }: { readonly quantity: number | null }) {
  const { t } = useLang();
  return quantity === null ? <span className="catalog-muted">{t(NOT_VALID)}</span> : <>{quantity}</>;
}

function DetailView({ detail, onNavigate }: NavigateProps & { readonly detail: RowDetail }) {
  const { t } = useLang();
  switch (detail.kind) {
    case "none":
      return null;
    case "text":
      return <>{t(detail.text)}</>;
    case "stock":
      return (
        <span className="import-links">
          <TextLink href={stockSkuHref(detail.skuId)} label={VIEW_STOCK} className="catalog-code" onNavigate={onNavigate} />
        </span>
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
        <table className="sku-table stock-rows-table">
          <caption className="visually-hidden">{t(ROWS_TITLE)}</caption>
          <thead>
            <tr>
              <th scope="col">{t(ROW)}</th>
              <th scope="col">{t(SKU)}</th>
              <th scope="col" className="num">
                {t(QUANTITY)}
              </th>
              <th scope="col" className="stock-result">
                {t(RESULT)}
              </th>
              <th scope="col">{t(confirmed ? DETAILS_LINKS : DETAILS)}</th>
            </tr>
          </thead>
          {rows.length > 0 && (
            <tbody>
              {rows.map((row) => (
                <tr key={row.index}>
                  <th scope="row">{row.number}</th>
                  <td className="stock-sku">
                    <SkuCode cell={row.sku} card={false} onNavigate={onNavigate} />
                    <SkuName cell={row.sku} />
                  </td>
                  <td className="num">
                    <QuantityText quantity={row.quantity} />
                  </td>
                  <td className="nowrap stock-result">
                    <Badge view={row} />
                  </td>
                  <td>
                    <DetailView detail={row.detail} onNavigate={onNavigate} />
                  </td>
                </tr>
              ))}
            </tbody>
          )}
        </table>
      </div>
      {rows.length > 0 && (
        <ul className="catalog-cards">
          {rows.map((row) => (
            <li key={row.index} className="catalog-card import-card">
              <div className="catalog-card-head">
                <SkuCode cell={row.sku} card onNavigate={onNavigate} />
                <Badge view={row} />
              </div>
              <SkuName cell={row.sku} />
              <div className="stock-card-line">
                <span className="catalog-muted">{t(rowLabelText(row.index))}</span>
                <b className="stock-card-qty">
                  {row.quantity === null ? t(NOT_VALID) : t(unitsText(row.quantity))}
                </b>
              </div>
              {row.detail.kind !== "none" && (
                <div className="import-card-detail">
                  <DetailView detail={row.detail} onNavigate={onNavigate} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {rows.length === 0 && <div className="table-message">{t(noRowsText(filter))}</div>}
    </div>
  );
}

function Figures({ items }: { readonly items: readonly Figure[] }) {
  const { t } = useLang();
  return (
    <dl className="import-figures stock-figures">
      {items.map((item) => (
        <div key={item.label.en}>
          <dt>{t(item.label)}</dt>
          <dd>{item.count}</dd>
        </div>
      ))}
    </dl>
  );
}

function Meta({ imp }: { readonly imp: StockImport }) {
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
  readonly imp: StockImport;
  readonly submission: SubmissionState;
  readonly notice: ConfirmNotice;
  readonly onConfirm: () => void;
}

/** 等待确认或已过期：汇总、确认按钮与重新选文件；确认时得知池已上线换成那一块。 */
function PreviewPart({ imp, submission, notice, onConfirm, onNavigate }: PreviewPartProps) {
  const { t } = useLang();
  const titleId = useId();
  const confirmable = showsConfirm(imp, notice);
  const poolLive = notice.kind === "poolLive";
  const locked = isLocked(submission);
  const unknown = submission.phase === "unknown";
  const view = submitButtonView({ phase: submission.phase, label: confirmLabel(imp), busyLabel: IMPORTING });
  const rechoose = rechooseButton(imp);
  const expired = imp.status === "expired";
  const plain = !expired && !poolLive;

  return (
    <>
      {poolLive && <PoolLiveNotice />}
      <section className="sku-section" aria-labelledby={plain ? titleId : undefined}>
        {expired && <Notice kind="error" title={t(EXPIRED_NOTICE.title)} detail={t(EXPIRED_NOTICE.detail)} />}
        {plain && (
          <>
            <div className="sku-section-head">
              <h2 id={titleId}>{t(previewTitle(imp))}</h2>
            </div>
            <p className="catalog-note">{t(previewPlanText(imp))}</p>
            {/* 不弹确认框：旁边写明记下后不能撤销与记错了怎么改。 */}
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
        {(confirmable || (!locked && !poolLive)) && (
          <div className="import-actions">
            {confirmable && (
              <button type="button" className="btn btn-primary" disabled={view.disabled} onClick={onConfirm}>
                {t(view.label)}
              </button>
            )}
            {/* 结果未知只许同键重试，没有放弃；导入中也不能走开。池已上线不能再导入。 */}
            {!locked && !poolLive && (
              <TextLink
                href={stockImportNewHref()}
                label={rechoose.fix ? FIX_AND_CHOOSE : CHOOSE_AGAIN}
                className={rechoose.primary ? "btn btn-primary" : "btn"}
                onNavigate={onNavigate}
              />
            )}
          </div>
        )}
        <Figures items={previewFigures(imp)} />
      </section>
      <Meta imp={imp} />
      {confirmable && <p className="import-hint">{t(CONFIRM_LATER)}</p>}
    </>
  );
}

interface DonePartProps extends NavigateProps {
  readonly imp: StockImport;
  readonly counts: ResultCounts;
  readonly notice: ConfirmNotice;
}

/** 已确认：记了几个 SKU、共几件，还有几行没有记，下一步。 */
function DonePart({ imp, counts, notice, onNavigate }: DonePartProps) {
  const { t } = useLang();
  const titleId = useId();
  const kind = doneKind(counts);

  return (
    <>
      {notice.kind === "replayed" && (
        <Notice kind="info" title={t(REPLAYED_NOTICE.title)} detail={t(REPLAYED_NOTICE.detail)} />
      )}
      {kind === "none" ? (
        <Notice kind="error" title={t(NONE_RECORDED)} detail={t(noneRecordedDetail(counts))} />
      ) : (
        <Notice kind="success" title={t(recordedText(counts))} />
      )}
      <section className="sku-section" aria-labelledby={kind === "partial" ? titleId : undefined}>
        {kind === "partial" && (
          <>
            <div className="sku-section-head">
              <h2 id={titleId}>{t(notRecordedTitle(counts))}</h2>
            </div>
            <p className="catalog-note">{t(PARTIAL_DETAIL)}</p>
          </>
        )}
        {/* 全部记了时返回期初与上线切换在前、是主按钮；还有没记的时再导入在前。一个都没记成时只有再导入。 */}
        <div className="import-actions">
          {kind === "all" && (
            <TextLink href={goLiveHref()} label={BACK_TO_GO_LIVE} className="btn btn-primary" onNavigate={onNavigate} />
          )}
          <TextLink
            href={stockImportNewHref()}
            label={IMPORT_ANOTHER}
            className={kind === "all" ? "btn" : "btn btn-primary"}
            onNavigate={onNavigate}
          />
          {kind === "partial" && (
            <TextLink href={goLiveHref()} label={BACK_TO_GO_LIVE} className="btn" onNavigate={onNavigate} />
          )}
        </div>
        <Figures items={doneFigures(counts)} />
      </section>
      <Meta imp={imp} />
    </>
  );
}

/** 第几次读：只收最近一次的回答。 */
interface Counter {
  current: number;
}

/** 只重读编码与名称；逐行结果不动。 */
function readCodes(imp: StockImport, codesSeq: Counter, dispatch: Dispatch<ImportPageAction>) {
  codesSeq.current += 1;
  const mine = codesSeq.current;
  dispatch({ type: "codesRead", seq: mine });
  void fetchImportSkus(imp).then((codes) => {
    dispatch({ type: "codesArrived", seq: mine, codes });
  });
}

/** 读这次导入（第 `mine` 次）；读到了再读编码。 */
function readImport(
  importId: string,
  mine: number,
  seq: Counter,
  codesSeq: Counter,
  dispatch: Dispatch<ImportPageAction>,
) {
  void fetchStockImport(importId).then((result) => {
    dispatch({ type: "arrived", seq: mine, result });
    if (result.kind === "ok" && mine === seq.current) readCodes(result.imp, codesSeq, dispatch);
  });
}

export interface StockImportPageProps {
  readonly importId: string;
  readonly onNavigate: (to: string) => void;
}

export function StockImportPage({ importId, onNavigate }: StockImportPageProps) {
  const { t } = useLang();
  const filterId = useId();
  const [state, dispatch] = useReducer(importPageReducer, INITIAL_IMPORT_PAGE);
  const [submission, setSubmission] = useState(() => open(STOCK_CONFIRM_SUBMISSION));
  // 逐行结果的筛选只放内存。
  const [filter, setFilter] = useState<RowFilter>("all");
  const seq = useRef(INITIAL_IMPORT_PAGE.seq);
  const codesSeq = useRef(0);

  useEffect(() => {
    readImport(importId, INITIAL_IMPORT_PAGE.seq, seq, codesSeq, dispatch);
  }, [importId]);

  function load() {
    seq.current += 1;
    const mine = seq.current;
    dispatch({ type: "read", seq: mine });
    readImport(importId, mine, seq, codesSeq, dispatch);
  }

  async function confirm() {
    if (inFlight(submission)) return;
    dispatch({ type: "confirmSent" });
    const answer = await deliver(submission, setSubmission, (key) => postStockConfirm(importId, key));
    if (answer === null) return;
    const step = confirmStep(answer);
    dispatch({ type: "confirmed", step });
    if (step.kind === "done") setFilter("all");
    // IMPORT_EXPIRED：重读，按读到的写已过有效期。
    if (step.kind === "reread") load();
  }

  const newHref = stockImportNewHref();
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
        <h1 className="page-title">{t(STOCK_IMPORT_TITLE)}</h1>
        {body}
      </>
    );
  }

  const { imp } = loaded;
  const { codes } = state;
  const status = importStatusText(imp);
  const confirmed = imp.status === "confirmed";
  const rows = confirmed ? resultRowViews(imp, codes) : previewRowViews(imp, codes);
  const filters = confirmed ? RESULT_FILTERS : PREVIEW_FILTERS;
  const shownFilter = readRowFilter(filter, filters);

  return (
    <>
      {back}
      <div className="sku-heading">
        <h1 className="page-title">{t(STOCK_IMPORT_TITLE)}</h1>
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
      {codes.kind === "failed" && (
        <Notice
          kind="warning"
          title={t(CODES_NOT_LOADED)}
          requestId={codes.requestId}
          action={{ label: t(RETRY), onClick: () => readCodes(imp, codesSeq, dispatch) }}
        />
      )}
      <RowsList rows={filterRows(rows, shownFilter)} confirmed={confirmed} filter={shownFilter} onNavigate={onNavigate} />
    </>
  );
}
