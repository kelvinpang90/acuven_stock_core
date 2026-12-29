// 库存总览（docs/ADMIN_FRONTEND.md 第 2.2、4.4、4.6、4.7、5.1 节）：每个 SKU 一行，四个量、安全库存、各平台入口的配额与
// 已售未扣、未分配与读取时间。解析、标记、筛选与迟到的回答都在 api/stock.ts 的纯函数里，这里只接线。
// 桌面是表头两行的表格，手机是每个 SKU 一张卡片，出自同一份行数据，由 styles.css 的媒体查询切换。
// 外观照 docs/design/admin-stock/ 的 StockOverview、StockOverviewPhone、StockOverviewStates；样式在 styles.css。

import { useEffect, useId, useState, type ReactNode } from "react";

import {
  INITIAL_OVERVIEW,
  fetchOverview,
  filterBySkuCode,
  isPlainClick,
  modeLabel,
  noMatchText,
  overviewArrived,
  platformName,
  skuPagePath,
  startLoad,
  type ChannelCell,
  type ChannelColumn,
  type OverviewRow,
  type OverviewState,
} from "../../api/stock";
import { Notice, Qty, TimeText } from "../../components/display";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { MYT_LABEL } from "../../lib/time";

export const STOCK_OVERVIEW_TITLE: Text = { zh: "库存总览", en: "Stock overview" };

const READ_AT: Text = { zh: "读取时间", en: "Read at" };
const RELOAD: Text = { zh: "重新读取", en: "Reload" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const FILTER: Text = { zh: "按 SKU 编码筛选", en: "Filter by SKU code" };
const FILTER_HINT: Text = { zh: "只筛当前这一页", en: "Filters this page only" };
const CLEAR_FILTER: Text = { zh: "清除筛选", en: "Clear filter" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const EMPTY: Text = { zh: "这个池还没有余额行：先做期初导入", en: "This pool has no stock yet. Import opening stock first." };
const NO_POOL: Text = { zh: "还没有库存池", en: "There is no stock pool yet." };

const SKU: Text = { zh: "SKU", en: "SKU" };
const QUANTITIES: Text = { zh: "库存量", en: "Stock quantities" };
const STOCK_BALANCE: Text = { zh: "账面", en: "Book balance" };
const RESERVED: Text = { zh: "已预留", en: "Reserved" };
const UNAVAILABLE: Text = { zh: "不可售", en: "Unavailable" };
const PAID_PENDING: Text = { zh: "已付款待发", en: "Paid, awaiting dispatch" };
const AVAILABLE: Text = { zh: "可用", en: "Available" };
const SAFETY_STOCK: Text = { zh: "安全库存", en: "Safety stock" };
const QUOTA: Text = { zh: "配额", en: "Quota" };
const PENDING: Text = { zh: "已售未扣", en: "Sold, not yet deducted" };
const UNALLOCATED: Text = { zh: "未分配", en: "Unallocated" };
const INACTIVE: Text = { zh: "停用", en: "Inactive" };

const OVER_ALLOCATED: Text = { zh: "超额", en: "Over-allocated" };
// 手机卡片上接在数字后面。
const OVER_ALLOCATED_INLINE: Text = { zh: "超额", en: "over-allocated" };
const AWAITING: Text = { zh: "待生效", en: "Awaiting confirmation" };
const UNDER_REVIEW: Text = { zh: "待核对", en: "Under review" };
const AWAITING_MEANS: Text = {
  zh: "配额改了，但还没有确认卖家后台已经设成这个数。",
  en: "The quota has changed, but nobody has confirmed that Seller Centre shows this number.",
};
const UNDER_REVIEW_MEANS: Text = {
  zh: "平台上的数与这里对不上，这个 SKU 已暂停往该平台写库存。",
  en: "The platform shows a different number. Stock updates for this SKU to that platform are paused.",
};

/** 一个入口上的待生效、待核对标记。 */
function CellBadges({ cell }: { readonly cell: ChannelCell }) {
  const { t } = useLang();
  if (!cell.awaiting && !cell.reviewHold) return null;
  return (
    <span className="stock-badges">
      {cell.awaiting && <span className="badge badge-warning">{t(AWAITING)}</span>}
      {cell.reviewHold && <span className="badge badge-error">{t(UNDER_REVIEW)}</span>}
    </span>
  );
}

/** SKU 编码链到这个 SKU 的配额页。 */
function SkuHeader({ row, onNavigate }: { readonly row: OverviewRow; readonly onNavigate: (to: string) => void }) {
  const { t } = useLang();
  const href = skuPagePath(row.skuId);
  return (
    <>
      <a
        className="stock-code"
        href={href}
        onClick={(event) => {
          if (!isPlainClick(event)) return;
          event.preventDefault();
          onNavigate(href);
        }}
      >
        {row.skuCode}
      </a>
      {row.inactive && <span className="stock-inactive">{t(INACTIVE)}</span>}
    </>
  );
}

interface RowsProps {
  readonly columns: readonly ChannelColumn[];
  readonly rows: readonly OverviewRow[];
  readonly onNavigate: (to: string) => void;
}

/** 桌面：表头两行，库存量一组、每个平台入口一组。 */
function StockTable({ columns, rows, showRows, onNavigate }: RowsProps & { readonly showRows: boolean }) {
  const { t } = useLang();
  return (
    <div className="table-scroll stock-table-scroll">
      <table className="stock-table">
        <caption className="visually-hidden">{t(STOCK_OVERVIEW_TITLE)}</caption>
        <thead>
          <tr>
            <th scope="col" rowSpan={2}>
              {t(SKU)}
            </th>
            <th scope="colgroup" colSpan={5} className="group-start">
              {t(QUANTITIES)}
            </th>
            <th scope="col" rowSpan={2} className="num group-start">
              {t(SAFETY_STOCK)}
            </th>
            {columns.map((column) => {
              const mode = modeLabel(column.mode);
              return (
                <th key={column.channelId} scope="colgroup" colSpan={2} className="group-start">
                  {t(platformName(column.platform))}
                  {mode !== null && <span className="stock-mode">{t(mode)}</span>}
                </th>
              );
            })}
            <th scope="col" rowSpan={2} className="num group-start">
              {t(UNALLOCATED)}
            </th>
          </tr>
          <tr>
            <th scope="col" className="num group-start">
              {t(STOCK_BALANCE)}
            </th>
            <th scope="col" className="num">
              {t(RESERVED)}
            </th>
            <th scope="col" className="num">
              {t(UNAVAILABLE)}
            </th>
            <th scope="col" className="num">
              {t(PAID_PENDING)}
            </th>
            <th scope="col" className="num">
              {t(AVAILABLE)}
            </th>
            {columns.map((column) => [
              <th key={`${column.channelId}-quota`} scope="col" className="num group-start">
                {t(QUOTA)}
              </th>,
              <th key={`${column.channelId}-pending`} scope="col" className="num">
                {t(PENDING)}
              </th>,
            ])}
          </tr>
        </thead>
        {showRows && (
          <tbody>
            {rows.map((row) => (
              <tr key={row.skuId}>
                <th scope="row">
                  <SkuHeader row={row} onNavigate={onNavigate} />
                </th>
                <td className="num group-start">
                  <Qty value={row.stockBalance} />
                </td>
                <td className="num">
                  <Qty value={row.reserved} />
                </td>
                <td className="num">
                  <Qty value={row.unavailable} />
                </td>
                <td className="num">
                  <Qty value={row.paidPendingDispatch} />
                </td>
                <td className="num strong">
                  <Qty value={row.available} />
                </td>
                <td className="num group-start">
                  <Qty value={row.safetyStock} />
                </td>
                {row.channels.map((cell) => [
                  <td key={`${cell.channelId}-quota`} className="num group-start">
                    <Qty value={cell.quota} />
                    <CellBadges cell={cell} />
                  </td>,
                  <td key={`${cell.channelId}-pending`} className="num">
                    <Qty value={cell.pending} />
                  </td>,
                ])}
                <td className="num strong group-start">
                  <Qty value={row.unallocated} />
                  {row.overAllocated && (
                    <span className="stock-badges">
                      <span className="badge badge-error">{t(OVER_ALLOCATED)}</span>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        )}
      </table>
    </div>
  );
}

/** 手机：每个 SKU 一张卡片，不左右滑。 */
function StockCards({ columns, rows, onNavigate }: RowsProps) {
  const { t } = useLang();
  const grid: readonly [Text, (row: OverviewRow) => number, boolean][] = [
    [STOCK_BALANCE, (row) => row.stockBalance, false],
    [RESERVED, (row) => row.reserved, false],
    [UNAVAILABLE, (row) => row.unavailable, false],
    [PAID_PENDING, (row) => row.paidPendingDispatch, false],
    [AVAILABLE, (row) => row.available, true],
    [SAFETY_STOCK, (row) => row.safetyStock, false],
  ];
  return (
    <ul className="stock-cards">
      {rows.map((row) => (
        <li key={row.skuId} className="stock-card">
          <div className="stock-card-head">
            <span className="stock-card-sku">
              <SkuHeader row={row} onNavigate={onNavigate} />
            </span>
            <span className="stock-card-unallocated">
              {t(UNALLOCATED)}{" "}
              <b>
                <Qty
                  value={row.unallocated}
                  suffix={row.overAllocated ? t(OVER_ALLOCATED_INLINE) : undefined}
                />
              </b>
            </span>
          </div>
          <dl className="stock-card-grid">
            {grid.map(([label, value, strong]) => (
              <div key={label.en}>
                <dt>{t(label)}</dt>
                <dd className={strong ? "strong" : undefined}>
                  <Qty value={value(row)} />
                </dd>
              </div>
            ))}
          </dl>
          {row.channels.map((cell, i) => {
            const column = columns[i];
            return (
              <div key={cell.channelId} className="stock-card-channel">
                <span className="stock-card-platform">{t(platformName(column?.platform ?? cell.channelId))}</span>
                <span>
                  {t(QUOTA)}{" "}
                  <b>
                    <Qty value={cell.quota} />
                  </b>
                </span>
                <span className="stock-card-pending">
                  {t(PENDING)} <Qty value={cell.pending} />
                </span>
                {(cell.awaiting || cell.reviewHold) && (
                  <span className="stock-card-badges">
                    <CellBadges cell={cell} />
                  </span>
                )}
              </div>
            );
          })}
        </li>
      ))}
    </ul>
  );
}

export function StockOverviewPage({ onNavigate }: { readonly onNavigate: (to: string) => void }) {
  const { t } = useLang();
  const filterId = useId();
  const [state, setState] = useState<OverviewState>(INITIAL_OVERVIEW);
  // 自由文本：只在内存里，不进查询串；翻页与重新读取后仍在。
  const [filter, setFilter] = useState("");

  useEffect(() => {
    const seq = INITIAL_OVERVIEW.seq;
    void fetchOverview(null).then((result) => {
      setState((current) => overviewArrived(current, seq, result));
    });
  }, []);

  function load(pager: PagerState) {
    const next = startLoad(state, pager);
    setState(next);
    void fetchOverview(currentAfter(pager)).then((result) => {
      setState((current) => overviewArrived(current, next.seq, result));
    });
  }

  const view = state.view;
  const loading = view.kind === "loading";
  const overview = view.kind === "ok" ? view.overview : null;
  const columns = overview?.columns ?? [];
  const filtered = filterBySkuCode(overview?.rows ?? [], filter);
  const rows = filtered.kind === "noMatch" ? [] : filtered.rows;

  let message: ReactNode = null;
  if (loading) {
    message = (
      <div className="table-message" role="status">
        {t(LOADING)}
      </div>
    );
  } else if (view.kind === "noPool") {
    message = <div className="table-message">{t(NO_POOL)}</div>;
  } else if (filtered.kind === "noMatch") {
    message = (
      <div className="table-message">
        {t(noMatchText(filtered.query))}
        <button type="button" className="btn" onClick={() => setFilter("")}>
          {t(CLEAR_FILTER)}
        </button>
      </div>
    );
  } else if (overview !== null && rows.length === 0) {
    // CORE-TASK-148 接上到期初页的链接。
    message = <div className="table-message">{t(EMPTY)}</div>;
  }

  return (
    <>
      <div className="page-head">
        <h1 className="page-title">{t(STOCK_OVERVIEW_TITLE)}</h1>
        <div className="page-head-meta">
          {overview !== null && (
            <span className="stock-as-of">
              {t(READ_AT)} <TimeText value={overview.asOf} />
              {t(MYT_LABEL)}
            </span>
          )}
          <button type="button" className="btn" disabled={loading} onClick={() => load(state.pager)}>
            {t(RELOAD)}
          </button>
        </div>
      </div>

      <div className="filter-row">
        <label htmlFor={filterId}>{t(FILTER)}</label>
        <input
          id={filterId}
          type="search"
          value={filter}
          autoComplete="off"
          onChange={(event) => setFilter(event.target.value)}
        />
        <span className="filter-hint">{t(FILTER_HINT)}</span>
      </div>

      {view.kind === "failed" ? (
        <Notice
          kind="error"
          title={t(view.text)}
          requestId={view.requestId}
          action={{ label: t(RETRY), onClick: () => load(state.pager) }}
        />
      ) : (
        <div className="table-card stock-frame">
          <StockTable
            columns={columns}
            rows={rows}
            showRows={!loading && rows.length > 0}
            onNavigate={onNavigate}
          />
          {!loading && rows.length > 0 && <StockCards columns={columns} rows={rows} onNavigate={onNavigate} />}
          {message}
          <Pager
            pager={state.pager}
            disabled={loading}
            onPrev={() => load(goPrev(state.pager))}
            onNext={() => load(goNext(state.pager))}
          />
        </div>
      )}

      <div className="stock-legend">
        <div className="stock-legend-item">
          <span className="badge badge-warning">{t(AWAITING)}</span>
          <span>{t(AWAITING_MEANS)}</span>
        </div>
        <div className="stock-legend-item">
          <span className="badge badge-error">{t(UNDER_REVIEW)}</span>
          <span>{t(UNDER_REVIEW_MEANS)}</span>
        </div>
      </div>
    </>
  );
}
