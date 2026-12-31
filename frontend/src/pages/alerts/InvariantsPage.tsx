// 不变量自查（/admin/invariants；docs/ADMIN_FRONTEND.md 0.10 第 2.2 节“不变量自查”一行，第 4.1、4.4、4.7、5 节；契约 §4.4）：
// 打开就查一次，“再查一次”重新读取（读取中不留旧数据），写检查时间。全部一致写六项都一致；有对不上的写几处，提醒这是程序的问题、
// 先别用盘点或更正去凑数、截图发给开发。违反项照原样列成表：哪一项、SKU 或订单、平台、应该是、现在是；认不出的照原文按键值对显示。
// 下面列六项各查什么，写一致、对不上或没列全。只读，不改任何东西，不自动刷新。
// 桌面是表格，手机每处一张卡片（不左右滑），由 styles.css 的媒体查询切换。
// 解析、行与六项的判断都在 api/platformChecks.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 Invariants、InvariantsPhone 与 AlertStates 里自查的几格。

import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { mergeCodes, skuLabel } from "../../api/alerts";
import {
  CHECK_STATUS_TEXT,
  checkLines,
  checkedAtText,
  fetchCheckChannels,
  fetchInvariants,
  fetchViolationSkuCodes,
  orderStateText,
  reportRows,
  reportSummary,
  rowSkuIds,
  rowsNeedChannels,
  violationPlatform,
  violationSkuHref,
  type CellValue,
  type CheckStatus,
  type InvariantReport,
  type RawPair,
  type ViolationRow,
} from "../../api/platformChecks";
import type { PlatformChannel } from "../../api/listings";
import type { ReadFailure } from "../../api/stock";
import { Notice, TimeText } from "../../components/display";
import { useLang, type Text } from "../../lib/lang";
import { MYT_LABEL, formatMyt } from "../../lib/time";
import { navigateOnPlainClick } from "../catalog/SkuPage";

export const INVARIANTS_TITLE: Text = { zh: "不变量自查", en: "Invariant checks" };

const INTRO: Text = {
  zh: "系统自己查账有没有算错。打开这一页就查一次，只看不改。",
  en: "The system checks its own books. It runs each time you open this page and changes nothing.",
};
const CHECK_AGAIN: Text = { zh: "再查一次", en: "Check again" };
const CHECKED: Text = { zh: "检查时间", en: "Checked" };
const MISMATCHES: Text = { zh: "对不上的地方", en: "Mismatches" };
const SIX_CHECKS: Text = { zh: "查了哪六项", en: "The six checks" };
const COL_CHECK: Text = { zh: "哪一项", en: "Check" };
const COL_TARGET: Text = { zh: "SKU 或订单", en: "SKU or order" };
const COL_PLATFORM: Text = { zh: "平台", en: "Platform" };
const COL_EXPECTED: Text = { zh: "应该是", en: "Expected" };
const COL_ACTUAL: Text = { zh: "现在是", en: "Actual" };
const CHECKING: Text = { zh: "正在检查…", en: "Checking…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const DASH = "—";

const STATUS_BADGE: Readonly<Record<CheckStatus, string>> = {
  match: "badge badge-success",
  mismatch: "badge badge-error",
  incomplete: "badge badge-warning",
};

type InvariantsView =
  | { readonly kind: "loading" }
  | { readonly kind: "ok"; readonly report: InvariantReport; readonly rows: readonly ViolationRow[] }
  | ReadFailure;

interface RowContext {
  readonly codes: ReadonlyMap<string, string>;
  /** GET pools 的平台入口；没读到为 null（平台写 channel_id）。 */
  readonly channels: readonly PlatformChannel[] | null;
  readonly onNavigate: (to: string) => void;
}

// --- 每一格 ---

function Pairs({ pairs }: { readonly pairs: readonly RawPair[] }) {
  if (pairs.length === 0) return null;
  return (
    <ul className="inv-pairs">
      {pairs.map((pair) => (
        <li key={pair.key} className="po-code">
          {pair.key}: {pair.value}
        </li>
      ))}
    </ul>
  );
}

function TargetCell({ row, context }: { readonly row: ViolationRow; readonly context: RowContext }) {
  if (row.kind === "order") {
    return row.orderRef === null ? <span className="catalog-muted">{DASH}</span> : <span className="inv-order">{row.orderRef}</span>;
  }
  if (row.kind === "quantity" && row.skuId !== null) {
    const href = violationSkuHref(row.skuId);
    return (
      <a className="inv-sku" href={href} onClick={navigateOnPlainClick(href, context.onNavigate)}>
        {skuLabel(context.codes, row.skuId)}
      </a>
    );
  }
  return <span className="catalog-muted">{DASH}</span>;
}

function PlatformCell({ row, context }: { readonly row: ViolationRow; readonly context: RowContext }) {
  const { t } = useLang();
  if (row.kind !== "quantity" || row.channelId === null) return <span className="catalog-muted">{DASH}</span>;
  return <>{t(violationPlatform(context.channels, row.channelId))}</>;
}

function Value({ cell }: { readonly cell: CellValue }) {
  const { t } = useLang();
  if (cell.label === null) return <>{cell.value}</>;
  return (
    <>
      <span className="inv-value-label">{t(cell.label)}</span> {cell.value}
    </>
  );
}

/** 第 4、5 项与认不出的：应该是与现在是合成一格。 */
function OtherValues({ row }: { readonly row: Exclude<ViolationRow, { kind: "quantity" }> }) {
  const { t } = useLang();
  if (row.kind === "order") return <>{t(orderStateText(row))}</>;
  return <Pairs pairs={row.pairs} />;
}

function extrasOf(row: ViolationRow): readonly RawPair[] {
  return row.kind === "raw" ? [] : row.extras;
}

// --- 表格与卡片 ---

function ViolationTable({ rows, context }: { readonly rows: readonly ViolationRow[]; readonly context: RowContext }) {
  const { t } = useLang();
  return (
    <div className="table-card inv-table-card">
      <div className="table-scroll">
        <table className="sku-table po-table inv-table">
          <caption className="visually-hidden">{t(MISMATCHES)}</caption>
          <thead>
            <tr>
              <th scope="col">{t(COL_CHECK)}</th>
              <th scope="col">{t(COL_TARGET)}</th>
              <th scope="col">{t(COL_PLATFORM)}</th>
              <th scope="col" className="num">
                {t(COL_EXPECTED)}
              </th>
              <th scope="col" className="num">
                {t(COL_ACTUAL)}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              // 同一项违反可能拆成几行，接口也不给行的 ID：按位置。
              <tr key={i}>
                <th scope="row" className="inv-name">
                  {t(row.name)}
                  <Pairs pairs={extrasOf(row)} />
                </th>
                <td className="inv-target">
                  <TargetCell row={row} context={context} />
                </td>
                <td className="nowrap">
                  <PlatformCell row={row} context={context} />
                </td>
                {row.kind === "quantity" ? (
                  <>
                    <td className="num">
                      <Value cell={row.expected} />
                    </td>
                    <td className="num inv-actual">
                      <Value cell={row.actual} />
                    </td>
                  </>
                ) : (
                  <td colSpan={2} className="inv-other">
                    <OtherValues row={row} />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 手机：每处一张卡片，不左右滑。 */
function ViolationCards({ rows, context }: { readonly rows: readonly ViolationRow[]; readonly context: RowContext }) {
  const { t } = useLang();
  return (
    <ul className="po-cards inv-cards">
      {rows.map((row, i) => (
        <li key={i} className="po-card inv-card">
          <b className="po-card-title">
            <TargetCell row={row} context={context} />
          </b>
          <div className="po-card-sub">{t(row.name)}</div>
          <Pairs pairs={extrasOf(row)} />
          {row.kind === "quantity" ? (
            <dl className="po-card-grid inv-card-grid">
              <div>
                <dt>{t(COL_PLATFORM)}</dt>
                <dd>
                  <PlatformCell row={row} context={context} />
                </dd>
              </div>
              <div>
                <dt>{t(COL_EXPECTED)}</dt>
                <dd>
                  <Value cell={row.expected} />
                </dd>
              </div>
              <div>
                <dt>{t(COL_ACTUAL)}</dt>
                <dd>
                  <Value cell={row.actual} />
                </dd>
              </div>
            </dl>
          ) : (
            <div className="inv-card-other">
              <OtherValues row={row} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function CheckList({ report }: { readonly report: InvariantReport }) {
  const { t } = useLang();
  return (
    <ul className="inv-checks">
      {checkLines(report).map((line) => (
        <li key={line.check}>
          <span>{t(line.description)}</span>
          <span className="inv-check-status">
            <span className={STATUS_BADGE[line.status]}>{t(CHECK_STATUS_TEXT[line.status])}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function SummaryNotice({ report }: { readonly report: InvariantReport }) {
  const { t } = useLang();
  const summary = reportSummary(report);
  if (summary.kind === "allMatch") {
    const checkedAt = checkedAtText(formatMyt(report.checkedAt) ?? report.checkedAt);
    return <Notice kind="success" title={t(summary.title)} detail={t(checkedAt)} />;
  }
  return <Notice kind="error" title={t(summary.title)} detail={t(summary.detail)} />;
}

// --- 页面 ---

export interface InvariantsPageProps {
  readonly onNavigate: (to: string) => void;
}

export function InvariantsPage({ onNavigate }: InvariantsPageProps) {
  const { t } = useLang();
  const [view, setView] = useState<InvariantsView>({ kind: "loading" });
  const [codes, setCodes] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [channels, setChannels] = useState<readonly PlatformChannel[] | null>(null);
  const seq = useRef(1);
  const alive = useRef(true);
  const codesRef = useRef<ReadonlyMap<string, string>>(new Map());

  function readExtras(rows: readonly ViolationRow[], mine: number) {
    const missing = rowSkuIds(rows).filter((skuId) => !codesRef.current.has(skuId));
    if (missing.length > 0) {
      void fetchViolationSkuCodes(missing).then((result) => {
        if (!alive.current) return;
        // 没读到的写 ID。
        codesRef.current = mergeCodes(codesRef.current, result);
        setCodes(codesRef.current);
      });
    }
    if (rowsNeedChannels(rows)) {
      void fetchCheckChannels().then((result) => {
        // 没读到的写 channel_id。
        if (alive.current && seq.current === mine && result.kind === "ok") setChannels(result.channels);
      });
    }
  }

  /** 查一次；只收最近一次的回答。 */
  function check(mine: number) {
    void fetchInvariants().then((result) => {
      if (!alive.current || seq.current !== mine) return;
      if (result.kind !== "ok") {
        setView(result);
        return;
      }
      const rows = reportRows(result.report);
      setView({ kind: "ok", report: result.report, rows });
      readExtras(rows, mine);
    });
  }

  const onOpen = useEffectEvent(() => {
    check(1);
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      alive.current = false;
    };
  }, []);

  /** 再查一次与重试：读取中，不留旧数据。 */
  function again() {
    seq.current += 1;
    setView({ kind: "loading" });
    setChannels(null);
    check(seq.current);
  }

  const context: RowContext = { codes, channels, onNavigate };

  let body: ReactNode;
  switch (view.kind) {
    case "loading":
      body = (
        <div className="table-card">
          <div className="table-message" role="status">
            {t(CHECKING)}
          </div>
        </div>
      );
      break;
    case "failed":
      body = (
        <Notice kind="error" title={t(view.text)} requestId={view.requestId} action={{ label: t(RETRY), onClick: again }} />
      );
      break;
    case "ok":
      body = (
        <>
          <SummaryNotice report={view.report} />
          {view.rows.length > 0 && (
            <section className="sku-section inv-section">
              <div className="sku-section-head">
                <h2>{t(MISMATCHES)}</h2>
              </div>
              <ViolationTable rows={view.rows} context={context} />
              <ViolationCards rows={view.rows} context={context} />
            </section>
          )}
          <section className="sku-section inv-section">
            <div className="sku-section-head">
              <h2>{t(SIX_CHECKS)}</h2>
            </div>
            <CheckList report={view.report} />
          </section>
        </>
      );
      break;
  }

  return (
    <>
      <div className="page-head inv-head">
        <h1 className="page-title">{t(INVARIANTS_TITLE)}</h1>
        <div className="page-head-meta inv-head-meta">
          {view.kind === "ok" && (
            <span className="inv-checked-at">
              {t(CHECKED)} <TimeText value={view.report.checkedAt} />
              {t(MYT_LABEL)}
            </span>
          )}
          <button type="button" className="btn" disabled={view.kind === "loading"} onClick={again}>
            {t(CHECK_AGAIN)}
          </button>
        </div>
      </div>
      <p className="inv-intro">{t(INTRO)}</p>
      {body}
    </>
  );
}
