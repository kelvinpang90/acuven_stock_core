// 流水页（docs/ADMIN_FRONTEND.md 第 2.2 节“审计”一行，第 4.4、4.6、5 节；契约 §6.8）：选一个 SKU 与时间，点了才读；
// 条件放查询串（api/ledger.ts 的 readLedgerQuery、ledgerHref），带着 sku_id 打开时直接读、按 ids 换回编码填进输入框。
// 每条写记录时间、类型、四个量、说明与操作（详情、更正）；手机上每条一张卡片，只写变了的量。
// 筛选、说明、给不给更正按钮与列表状态都在 api/ledger.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-stock-ops/ 的 Ledger、LedgerPhone、LedgerStates；样式在 styles.css。

import {
  Fragment,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
} from "react";

import { CODE_REQUIRED } from "../../api/catalog";
import {
  CORRECTED_BADGE,
  NO_SUCH_CODE,
  NO_SUCH_SKU,
  ORDER_PROBLEM,
  QUANTITY_LABELS,
  QUANTITY_NAMES,
  RANGE_HINT,
  RANGE_KINDS,
  RANGE_LABELS,
  SKU_CODE_NOT_LOADED,
  canCorrect,
  changeLineText,
  changedQuantities,
  clearCorrectedNotice,
  clearLedger,
  correctedNoticeView,
  correctedOnPage,
  correctionHref,
  deltaText,
  describeEntry,
  emptyText,
  entriesById,
  entryTypeName,
  fetchLedger,
  fetchPoolId,
  knownSkuId,
  ledgerArrived,
  ledgerHref,
  ledgerNotLoadedText,
  ledgerPath,
  lineRefText,
  mergedNotice,
  openingList,
  peekCorrectedNotice,
  readLedgerQuery,
  readRangeInputs,
  resolveFilter,
  skuHeadFrom,
  skuInputText,
  skuMerged,
  startLedgerLoad,
  stockHref,
  withMergedCode,
  type LedgerEntry,
  type LedgerFilter,
  type LedgerLoadResult,
  type LedgerQuery,
  type QuantityName,
  type RangeCheck,
  type RangeKind,
  type SkuHead,
} from "../../api/ledger";
import { fetchSkusByIds } from "../../api/listings";
import { requestRelogin, sessionRejection } from "../../api/session";
import { isPlainClick } from "../../api/stock";
import { NO_POOL, fetchPool } from "../../api/stockImports";
import { TIME_PROBLEM } from "../../api/stockOps";
import { Notice, TimeText } from "../../components/display";
import { FormField, SkuPicker, lookupMessage, readSkuLookup, skuCodeInput, skuLookupPath, type PickedSku } from "../../components/form";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, firstPage, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { request } from "../../lib/request";
import { MYT_LABEL, formatMyt, rfc3339ToLocalInput } from "../../lib/time";
import { AUDIT_TITLE, AuditTabs } from "../audit/AuditTabs";

export const LEDGER_TITLE: Text = AUDIT_TITLE;

const FIND_SKU: Text = { zh: "查一个 SKU", en: "Find a SKU" };
const TIME: Text = { zh: "时间", en: "Time" };
const FROM: Text = { zh: "从", en: "From" };
const TO: Text = { zh: "到", en: "To" };
const VIEW: Text = { zh: "查看流水", en: "View ledger" };
const NO_SKU_YET: Text = {
  zh: "填一个 SKU 编码，看它的每一次库存变动。",
  en: "Enter a SKU code to see every change to its stock.",
};
const VIEW_STOCK: Text = { zh: "看库存和配额", en: "View stock and quotas" };
const CAPTION_DESK: Text = {
  zh: "最早的在最上面。粗的数是变动之后的，下面写变了多少。",
  en: "Oldest first. Bold numbers are after the change, with the change below.",
};
const CAPTION_PHONE: Text = { zh: "最早的在最上面，时间是 UTC+8。", en: "Oldest first. Times are UTC+8." };
const SHOW_ALL: Text = { zh: "看全部时间", en: "Show all time" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const LEDGER_CAPTION: Text = { zh: "流水", en: "Ledger" };

const RECORDED: Text = { zh: "记录时间", en: "Recorded" };
const TYPE: Text = { zh: "类型", en: "Type" };
const DETAILS: Text = { zh: "说明", en: "Details" };
const ACTIONS: Text = { zh: "操作", en: "Actions" };
const MORE: Text = { zh: "详情", en: "More" };
const CORRECT: Text = { zh: "更正", en: "Correct" };

const ACTOR: Text = { zh: "操作人（账号 ID）", en: "Done by (account ID)" };
const ROLE: Text = { zh: "角色", en: "Role" };
const OCCURRED: Text = { zh: "发生时间", en: "Happened at" };
const DOCUMENT: Text = { zh: "单据", en: "Document" };
const ENTRY_ID: Text = { zh: "流水 ID", en: "Entry ID" };
const REQUEST_ID: Text = { zh: "请求编号", en: "Request ID" };

const DASH = "—";

function viewLedgerOf(target: string): Text {
  return { zh: `看 ${target} 的流水`, en: `View ledger of ${target}` };
}

function moreLabel(time: string): Text {
  return { zh: `${time} 这一条的详情`, en: `More about the entry at ${time}` };
}

function correctLabel(time: string): Text {
  return { zh: `更正 ${time} 这一条`, en: `Correct the entry at ${time}` };
}

function Mono({ value }: { readonly value: string | null }) {
  if (value === null || value === "") return <>{DASH}</>;
  return <span className="import-code">{value}</span>;
}

// --- 一格的数：粗体写变动之后的，变了的下面写增减 ---

function QtyCell({ entry, name }: { readonly entry: LedgerEntry; readonly name: QuantityName }) {
  const delta = entry.deltas[name];
  const after = entry.after[name];
  if (delta === 0) return <span className="ledger-same">{after}</span>;
  return (
    <>
      <span className="ledger-after">{after}</span>
      <div className={delta > 0 ? "ledger-delta ledger-up" : "ledger-delta ledger-down"}>{deltaText(delta)}</div>
    </>
  );
}

function DescriptionText({ entry, onPage }: { readonly entry: LedgerEntry; readonly onPage: ReadonlyMap<string, LedgerEntry> }) {
  const { t } = useLang();
  const description = describeEntry(entry, onPage);
  if (description.text === null && description.code === null) return <>{DASH}</>;
  return (
    <>
      {description.text !== null && t(description.text)}
      {description.text !== null && description.code !== null && " "}
      {description.code !== null && <span className="import-code">{description.code}</span>}
    </>
  );
}

function EntryDetails({ entry }: { readonly entry: LedgerEntry }) {
  const { t } = useLang();
  const items: readonly [string, Text, ReactNode][] = [
    ["actor", ACTOR, <Mono key="actor" value={entry.actorRef} />],
    ["role", ROLE, <Mono key="role" value={entry.actorRole} />],
    [
      "occurred",
      { zh: `${OCCURRED.zh}${MYT_LABEL.zh}`, en: `${OCCURRED.en}${MYT_LABEL.en}` },
      <TimeText key="occurred" value={entry.occurredAt} />,
    ],
    [
      "document",
      DOCUMENT,
      entry.sourceRef === null || entry.sourceRef === "" ? (
        DASH
      ) : (
        <>
          <span className="import-code">{entry.sourceRef}</span>
          {entry.lineRef !== null && entry.lineRef !== "" && ` ${t(lineRefText(entry.lineRef))}`}
        </>
      ),
    ],
    ["entry", ENTRY_ID, <Mono key="entry" value={entry.entryId} />],
    ["request", REQUEST_ID, <Mono key="request" value={entry.requestId} />],
  ];
  return (
    <dl className="ledger-details">
      {items.map(([key, label, value]) => (
        <div key={key}>
          <dt>{t(label)}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

// --- 列表 ---

interface EntriesProps {
  readonly entries: readonly LedgerEntry[];
  readonly poolStatus: string | null;
  readonly head: SkuHead;
  readonly onNavigate: (to: string) => void;
  readonly footer: ReactNode;
}

function Entries({ entries, poolStatus, head, onNavigate, footer }: EntriesProps) {
  const { t } = useLang();
  const baseId = useId();
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const onPage = entriesById(entries);
  const corrected = correctedOnPage(entries);
  const merged = skuMerged(head);

  function toggle(entryId: string) {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  }

  function go(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  }

  const rows = entries.map((entry) => {
    const isCorrected = corrected.has(entry.entryId);
    const correctable = canCorrect(entry.entryType, { poolStatus, skuMerged: merged, corrected: isCorrected });
    return { entry, isCorrected, correctable, href: correctable ? correctionHref(entry) : null };
  });

  const actions = (entry: LedgerEntry, href: string | null, detailsId: string) => {
    const time = formatMyt(entry.recordedAt) ?? entry.recordedAt;
    return (
    <>
      <button
        type="button"
        className="btn-link ledger-action"
        aria-expanded={open.has(entry.entryId)}
        aria-controls={detailsId}
        aria-label={t(moreLabel(time))}
        onClick={() => toggle(entry.entryId)}
      >
        {t(MORE)}
      </button>
      {href !== null && (
        <a className="ledger-action ledger-correct" href={href} aria-label={t(correctLabel(time))} onClick={(event) => go(event, href)}>
          {t(CORRECT)}
        </a>
      )}
    </>
    );
  };

  const typeCell = (entry: LedgerEntry, isCorrected: boolean) => (
    <>
      <b>{t(entryTypeName(entry.entryType))}</b>
      {isCorrected && (
        <div className="ledger-badge-row">
          <span className="ledger-badge">{t(CORRECTED_BADGE)}</span>
        </div>
      )}
    </>
  );

  return (
    <div className="table-card ledger-frame">
      <div className="table-scroll ledger-table-scroll">
        <table className="sku-table ledger-table">
          <caption className="visually-hidden">{t(LEDGER_CAPTION)}</caption>
          <thead>
            <tr>
              <th scope="col">
                {t(RECORDED)}
                {t(MYT_LABEL)}
              </th>
              <th scope="col">{t(TYPE)}</th>
              {QUANTITY_NAMES.map((name) => (
                <th key={name} scope="col" className="num">
                  {t(QUANTITY_LABELS[name])}
                </th>
              ))}
              <th scope="col" className="ledger-desc">
                {t(DETAILS)}
              </th>
              <th scope="col">{t(ACTIONS)}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ entry, isCorrected, href }) => {
              const detailsId = `${baseId}-desk-${entry.entryId}`;
              return (
                <Fragment key={entry.entryId}>
                  <tr>
                    <th scope="row" className="nowrap">
                      <TimeText value={entry.recordedAt} />
                    </th>
                    <td className="nowrap">{typeCell(entry, isCorrected)}</td>
                    {QUANTITY_NAMES.map((name) => (
                      <td key={name} className="num">
                        <QtyCell entry={entry} name={name} />
                      </td>
                    ))}
                    <td className="ledger-desc">
                      <DescriptionText entry={entry} onPage={onPage} />
                    </td>
                    <td className="ledger-actions">{actions(entry, href, detailsId)}</td>
                  </tr>
                  {open.has(entry.entryId) && (
                    <tr id={detailsId} className="ledger-details-row">
                      <td colSpan={8}>
                        <EntryDetails entry={entry} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      <ul className="ledger-cards">
        {rows.map(({ entry, isCorrected, href }) => {
          const detailsId = `${baseId}-phone-${entry.entryId}`;
          return (
            <li key={entry.entryId} className="ledger-card">
              <div className="ledger-card-head">
                <div className="ledger-card-type">{typeCell(entry, isCorrected)}</div>
                <span className="ledger-card-time">
                  <TimeText value={entry.recordedAt} />
                </span>
              </div>
              {changedQuantities(entry).map((name) => {
                const line = changeLineText(entry.deltas[name], entry.after[name]);
                return (
                  <div key={name} className="ledger-card-line">
                    <span className="ledger-card-label">{t(QUANTITY_LABELS[name])}</span>
                    <span>
                      <span className={entry.deltas[name] > 0 ? "ledger-up" : "ledger-down"}>{line.delta}</span>
                      {t(line.joiner)}
                      <b>{line.after}</b>
                    </span>
                  </div>
                );
              })}
              <div className="ledger-card-desc">
                <DescriptionText entry={entry} onPage={onPage} />
              </div>
              <div className="ledger-card-actions">{actions(entry, href, detailsId)}</div>
              {open.has(entry.entryId) && (
                <div id={detailsId} className="ledger-card-details">
                  <EntryDetails entry={entry} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {footer}
    </div>
  );
}

// --- 页面 ---

export interface LedgerPageProps {
  /** 地址栏的查询串；换了就换一份页面状态（App 按它给 key）。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

function initialRangeCheck(query: LedgerQuery): RangeCheck | null {
  return resolveFilter(query, 0).kind === "badOrder" ? { from: false, to: false, order: true, ok: false } : null;
}

export function LedgerPage({ search, onNavigate }: LedgerPageProps) {
  const { t } = useLang();
  const id = useId();
  const [query] = useState(() => readLedgerQuery(search));
  // 更正页跳转前放进去的提示：只在 sku_id 相同时显示；打开之后清掉，刷新后就没有了。
  const [notice] = useState(() => peekCorrectedNotice(query.skuId));
  const [list, setList] = useState(() => openingList(query));
  const [head, setHead] = useState<SkuHead>(() => (query.skuId === null ? { kind: "none" } : { kind: "loading" }));
  const [poolStatus, setPoolStatus] = useState<string | null>(null);
  // 没有这个编码：下面不留这个 SKU 的任何内容。
  const [cleared, setCleared] = useState(false);

  const [code, setCode] = useState("");
  const [picked, setPicked] = useState<PickedSku | null>(null);
  const [codeError, setCodeError] = useState<Text | null>(null);
  const [looking, setLooking] = useState(false);
  const [range, setRange] = useState<RangeKind>(query.range);
  const [fromInput, setFromInput] = useState(() => (query.from === null ? "" : (rfc3339ToLocalInput(query.from) ?? "")));
  const [toInput, setToInput] = useState(() => (query.to === null ? "" : (rfc3339ToLocalInput(query.to) ?? "")));
  const [rangeCheck, setRangeCheck] = useState<RangeCheck | null>(() => initialRangeCheck(query));

  const alive = useRef(true);
  const seq = useRef(1);
  const poolId = useRef<string | null>(null);
  const codeTouched = useRef(false);

  async function readPage(filter: LedgerFilter, after: string | null): Promise<LedgerLoadResult> {
    let pool = poolId.current;
    if (pool === null) {
      const result = await fetchPoolId(ledgerNotLoadedText);
      if (result.kind !== "ok") return result;
      pool = result.poolId;
      poolId.current = pool;
      // 池的状态只决定期初给不给更正按钮；读不到时期初不给。
      void fetchPool(pool).then((read) => {
        if (alive.current && read.kind === "ok") setPoolStatus(read.pool.status);
      });
    }
    return fetchLedger(ledgerPath(pool, filter, after), ledgerNotLoadedText);
  }

  async function fetchInto(filter: LedgerFilter, pager: PagerState, mine: number) {
    const result = await readPage(filter, currentAfter(pager));
    if (!alive.current) return;
    setList((current) => ledgerArrived(current, mine, filter, result));
  }

  function load(filter: LedgerFilter, pager: PagerState) {
    seq.current += 1;
    const mine = seq.current;
    setList(startLedgerLoad(filter, pager, mine));
    void fetchInto(filter, pager, mine);
  }

  async function loadHead(skuId: string) {
    const result = await fetchSkusByIds([skuId]);
    if (!alive.current) return;
    const next = skuHeadFrom(result, skuId);
    setHead(next);
    if (!codeTouched.current) setCode(skuInputText(next, skuId));
    if (next.kind === "ok" && next.mergedIntoId !== null && next.mergedCode === null) {
      const target = await fetchSkusByIds([next.mergedIntoId]);
      if (alive.current) setHead((current) => withMergedCode(current, target));
    }
  }

  const onOpen = useEffectEvent(() => {
    clearCorrectedNotice();
    if (query.skuId === null) return;
    void loadHead(query.skuId);
    // 最近几天的起点在打开页面时按浏览器时钟算一次。
    const resolved = resolveFilter(query, Date.now());
    if (resolved.kind === "ok") void fetchInto(resolved.filter, firstPage(), 1);
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      alive.current = false;
    };
  }, []);

  function retryHead() {
    if (query.skuId === null) return;
    setHead({ kind: "loading" });
    void loadHead(query.skuId);
  }

  async function view(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (looking) return;
    const inputs = readRangeInputs({ range, from: fromInput, to: toInput });
    if (inputs.kind === "invalid") {
      setRangeCheck(inputs.check);
      return;
    }
    setRangeCheck(null);
    const input = skuCodeInput(code);
    if (input.kind === "empty") {
      setCodeError(CODE_REQUIRED);
      return;
    }
    // 格式不对的由 SkuPicker 写在字段下。
    if (input.kind === "invalid") return;
    let skuId = knownSkuId(input.code, picked, head, query.skuId);
    if (skuId === null) {
      setLooking(true);
      const answer = await request(skuLookupPath(input.code));
      if (!alive.current) return;
      setLooking(false);
      const result = readSkuLookup(answer);
      if (result.kind === "notFound") {
        // 下面不留上一个 SKU 的流水；在路上的回答也作废。
        setCodeError(NO_SUCH_CODE);
        seq.current += 1;
        setList(clearLedger(seq.current));
        setCleared(true);
        return;
      }
      if (result.kind !== "found") {
        if (sessionRejection(answer) === "relogin") requestRelogin();
        setCodeError(lookupMessage(result).text);
        return;
      }
      skuId = result.sku.sku_id;
    }
    setCodeError(null);
    const next: LedgerQuery = { skuId, range: inputs.range, from: inputs.from, to: inputs.to };
    const href = ledgerHref(next);
    if (href !== ledgerHref(query)) {
      onNavigate(href);
      return;
    }
    // 条件没变：就地重读第一页，最近几天的起点重新算。
    const resolved = resolveFilter(next, Date.now());
    if (resolved.kind !== "ok") return;
    setCleared(false);
    load(resolved.filter, firstPage());
  }

  function go(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  }

  const skuFieldId = `${id}-sku`;
  const rangeId = `${id}-range`;
  const fromId = `${id}-from`;
  const toId = `${id}-to`;
  const custom = range === "custom";
  const fromError = rangeCheck?.from === true ? TIME_PROBLEM : null;
  const toError = rangeCheck?.to === true ? TIME_PROBLEM : rangeCheck?.order === true ? ORDER_PROBLEM : null;

  const filters = (
    <form
      className={custom ? "ledger-filters ledger-filters-custom" : "ledger-filters"}
      role="search"
      noValidate
      onSubmit={(event) => void view(event)}
    >
      <h2 className="ledger-filters-title">{t(FIND_SKU)}</h2>
      <div className="ledger-filters-row">
        <div className="ledger-filter-sku">
          <SkuPicker
            id={skuFieldId}
            value={code}
            error={codeError === null ? null : t(codeError)}
            onChange={(next) => {
              codeTouched.current = true;
              setCode(next);
              setCodeError(null);
            }}
            onPick={setPicked}
            onSession={(detail) => {
              if (detail === "not_authenticated") requestRelogin();
            }}
          />
        </div>
        <div className="field ledger-filter-range">
          <label htmlFor={rangeId}>{t(TIME)}</label>
          <select
            id={rangeId}
            value={range}
            onChange={(event) => {
              setRange(RANGE_KINDS.find((kind) => kind === event.target.value) ?? range);
              setRangeCheck(null);
            }}
          >
            {RANGE_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {t(RANGE_LABELS[kind])}
              </option>
            ))}
          </select>
        </div>
        {custom && (
          <>
            <div className="ledger-filter-time">
              <FormField id={fromId} label={t(FROM) + t(MYT_LABEL)} error={fromError === null ? null : t(fromError)}>
                {(control) => (
                  <input
                    {...control}
                    type="datetime-local"
                    step={1}
                    value={fromInput}
                    onChange={(event) => {
                      setFromInput(event.target.value);
                      setRangeCheck(null);
                    }}
                  />
                )}
              </FormField>
            </div>
            <div className="ledger-filter-time">
              <FormField id={toId} label={t(TO) + t(MYT_LABEL)} error={toError === null ? null : t(toError)}>
                {(control) => (
                  <input
                    {...control}
                    type="datetime-local"
                    step={1}
                    value={toInput}
                    onChange={(event) => {
                      setToInput(event.target.value);
                      setRangeCheck(null);
                    }}
                  />
                )}
              </FormField>
            </div>
          </>
        )}
        <div className="ledger-filter-submit">
          <button type="submit" className="btn btn-primary" disabled={looking}>
            {t(VIEW)}
          </button>
        </div>
      </div>
      {custom && <div className="field-hint">{t(RANGE_HINT)}</div>}
    </form>
  );

  const top = (
    <>
      <h1 className="page-title">{t(AUDIT_TITLE)}</h1>
      <AuditTabs current="auditLedger" onNavigate={onNavigate} />
      {filters}
    </>
  );

  const skuId = query.skuId;
  if (skuId === null || cleared) {
    return (
      <>
        {top}
        {skuId === null && (
          <div className="table-card">
            <div className="table-message">{t(NO_SKU_YET)}</div>
          </div>
        )}
      </>
    );
  }

  const noticeView = notice === null ? null : correctedNoticeView(notice);
  const noticeLink = noticeView?.link ?? null;
  const listView = list.view;
  const stock = stockHref(skuId);
  const mergedInto = head.kind === "ok" ? head.mergedIntoId : null;

  function retryList() {
    if (list.filter !== null) {
      load(list.filter, list.pager);
      return;
    }
    const resolved = resolveFilter(query, Date.now());
    if (resolved.kind === "ok") load(resolved.filter, firstPage());
  }

  let body: ReactNode = null;
  switch (listView.kind) {
    case "idle":
      body = null;
      break;
    case "loading":
      body = (
        <div className="table-card">
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        </div>
      );
      break;
    case "failed":
      // 读失败：整个列表换成提示，不留旧内容。
      body = (
        <Notice
          kind="error"
          title={t(listView.text)}
          requestId={listView.requestId}
          action={{ label: t(RETRY), onClick: retryList }}
        />
      );
      break;
    case "noPool":
      body = <Notice kind="info" title={t(NO_POOL)} />;
      break;
    case "skuNotFound":
      body = (
        <div className="table-card">
          <div className="table-message">{t(NO_SUCH_SKU)}</div>
        </div>
      );
      break;
    case "ok": {
      const filter = list.filter;
      // 第一页就没有：写没有流水；翻到后面一页才没有的（上一页正好满）照常给翻页。
      if (listView.entries.length === 0 && list.pager.stack.length === 1) {
        const allHref = ledgerHref({ skuId, range: "all" });
        const shownRange = filter?.range ?? query.range;
        body = (
          <div className="table-card">
            <div className="table-message">
              {t(emptyText(shownRange))}
              {shownRange !== "all" && (
                <button type="button" className="btn" onClick={() => onNavigate(allHref)}>
                  {t(SHOW_ALL)}
                </button>
              )}
            </div>
          </div>
        );
        break;
      }
      body = (
        <Entries
          entries={listView.entries}
          poolStatus={poolStatus}
          head={head}
          onNavigate={onNavigate}
          footer={
            filter !== null && (
              <Pager
                pager={list.pager}
                onPrev={() => load(filter, goPrev(list.pager))}
                onNext={() => load(filter, goNext(list.pager))}
              />
            )
          }
        />
      );
      break;
    }
  }

  return (
    <>
      {top}
      {noticeView !== null && (
        <div className={`notice notice-${noticeView.kind}`} role="status">
          <div className="notice-body">
            <div className="notice-title">{t(noticeView.title)}</div>
            {noticeView.detail !== null && <div>{t(noticeView.detail)}</div>}
          </div>
          {noticeLink !== null && (
            <a className="banner-link" href={noticeLink.href} onClick={(event) => go(event, noticeLink.href)}>
              {t(noticeLink.label)}
            </a>
          )}
        </div>
      )}
      {head.kind === "failed" && (
        <Notice
          kind="warning"
          title={t(SKU_CODE_NOT_LOADED)}
          requestId={head.requestId}
          action={{ label: t(RETRY), onClick: retryHead }}
        />
      )}
      {head.kind !== "loading" && (
        <div className="ledger-head">
          <div className="sku-heading">
            {head.kind === "ok" ? (
              <h2 className="ledger-sku">{head.code}</h2>
            ) : (
              <h2 className="ledger-sku ledger-sku-id import-code">{skuId}</h2>
            )}
            {head.kind === "ok" && <span className="sku-status">{head.name}</span>}
          </div>
          <a className="ledger-head-link" href={stock} onClick={(event) => go(event, stock)}>
            {t(VIEW_STOCK)}
          </a>
        </div>
      )}
      {head.kind === "ok" && mergedInto !== null && (
        <MergedNotice
          target={head.mergedCode ?? mergedInto}
          href={ledgerHref({ ...query, skuId: mergedInto })}
          onGo={go}
        />
      )}
      {listView.kind === "ok" && listView.entries.length > 0 && (
        <p className="ledger-caption">
          <span className="ledger-caption-desk">{t(CAPTION_DESK)}</span>
          <span className="ledger-caption-phone">{t(CAPTION_PHONE)}</span>
        </p>
      )}
      {body}
    </>
  );
}

function MergedNotice({
  target,
  href,
  onGo,
}: {
  readonly target: string;
  readonly href: string;
  readonly onGo: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
}) {
  const { t } = useLang();
  const notice = mergedNotice(target);
  return (
    <div className="notice notice-info" role="status">
      <div className="notice-body">
        <div className="notice-title">{t(notice.title)}</div>
        <div>{t(notice.detail)}</div>
      </div>
      <a className="banner-link" href={href} onClick={(event) => onGo(event, href)}>
        {t(viewLedgerOf(target))}
      </a>
    </div>
  );
}
