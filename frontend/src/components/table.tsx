// 列表与翻页（docs/ADMIN_FRONTEND.md 第 1.3、4.6、5.1 节）。翻页的状态与停止条件在 lib/paging.ts，这里只接线。
// 外观照 docs/design/admin-login-shell/ 的 Components、ComponentsPhone；样式在 styles.css。

import type { ReactNode } from "react";

import { useLang, type Text } from "../lib/lang";
import { canNext, canPrev, type Pager as PagerState } from "../lib/paging";
import { Notice } from "./display";

const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const EMPTY: Text = { zh: "没有记录", en: "No records" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const PREV: Text = { zh: "上一页", en: "Previous" };
const NEXT: Text = { zh: "下一页", en: "Next" };
const PAGINATION: Text = { zh: "翻页", en: "Pagination" };

function pageNumber(n: number): Text {
  return { zh: `第 ${String(n)} 页`, en: `Page ${String(n)}` };
}

export interface Column<T> {
  readonly key: string;
  /** 列头；时间列由页面在后面接上 `MYT_LABEL`。 */
  readonly header: string;
  readonly cell: (row: T) => ReactNode;
  /** 数字列右对齐。 */
  readonly numeric?: boolean | undefined;
  /** 这一列是行头（`<th scope="row">`），通常是 SKU 编码。 */
  readonly rowHeader?: boolean | undefined;
}

/** 读失败：整个表格换成错误提示，不留旧数据（第 5.1 节）。 */
export interface TableFailure {
  readonly title: string;
  readonly requestId: string | null;
  readonly onRetry: () => void;
}

export interface DataTableProps<T> {
  readonly columns: readonly Column<T>[];
  readonly rows: readonly T[];
  readonly rowKey: (row: T) => string;
  /** 给读屏软件的表名，不显示。 */
  readonly caption?: string | undefined;
  readonly loading?: boolean | undefined;
  readonly failure?: TableFailure | null | undefined;
  /** 没有内容时说明下一步（可以带链接）；不给时写“没有记录”。 */
  readonly empty?: ReactNode;
  /** 表格下面一行，通常是 `Pager`。 */
  readonly footer?: ReactNode;
}

function cellClass<T>(column: Column<T>): string | undefined {
  return column.numeric === true ? "num" : undefined;
}

export function DataTable<T>({ columns, rows, rowKey, caption, loading, failure, empty, footer }: DataTableProps<T>) {
  const { t } = useLang();

  if (failure != null) {
    return (
      <Notice
        kind="error"
        title={failure.title}
        requestId={failure.requestId}
        action={{ label: t(RETRY), onClick: failure.onRetry }}
      />
    );
  }

  const showRows = loading !== true && rows.length > 0;
  return (
    <div className="table-card">
      <div className="table-scroll">
        <table className="data-table">
          {caption !== undefined && <caption className="visually-hidden">{caption}</caption>}
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.key} scope="col" className={cellClass(column)}>
                  {column.header}
                </th>
              ))}
            </tr>
          </thead>
          {showRows && (
            <tbody>
              {rows.map((row) => (
                <tr key={rowKey(row)}>
                  {columns.map((column) =>
                    column.rowHeader === true ? (
                      <th key={column.key} scope="row" className={cellClass(column)}>
                        {column.cell(row)}
                      </th>
                    ) : (
                      <td key={column.key} className={cellClass(column)}>
                        {column.cell(row)}
                      </td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          )}
        </table>
      </div>
      {loading === true ? (
        <div className="table-message" role="status">
          {t(LOADING)}
        </div>
      ) : (
        rows.length === 0 && <div className="table-message">{empty ?? t(EMPTY)}</div>
      )}
      {footer}
    </div>
  );
}

export interface PagerProps {
  readonly pager: PagerState;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  /** 读取中两个按钮都不能点。 */
  readonly disabled?: boolean | undefined;
}

/** 上一页、下一页；游标只在内存里（第 4.6 节）。 */
export function Pager({ pager, onPrev, onNext, disabled }: PagerProps) {
  const { t } = useLang();
  const busy = disabled === true;
  return (
    <nav className="pager" aria-label={t(PAGINATION)}>
      <span>{t(pageNumber(pager.stack.length))}</span>
      <div className="pager-buttons">
        <button type="button" className="btn" disabled={busy || !canPrev(pager)} onClick={onPrev}>
          {t(PREV)}
        </button>
        <button type="button" className="btn" disabled={busy || !canNext(pager)} onClick={onNext}>
          {t(NEXT)}
        </button>
      </div>
    </nav>
  );
}
