// 配额变更（docs/ADMIN_FRONTEND.md 第 2.2 节“审计”一行，第 4.4、4.6、5 节；契约 §3.1）：池取第一个，最新的在最上面，
// 每条写时间、SKU、改动与原因，详情里写操作人、操作时的角色与请求编号；手机上每条一张卡片。
// 筛选一格填 SKU 编码，网址里只放 sku_id（api/audit.ts 的 allocationFilterInput、allocationChangesHref）；
// 改动用 api/stock.ts 的 changeLines 解析、平台名取 GET pools，都在 api/audit.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 AllocationChanges、AllocationChangesPhone、AuditStates；样式在 styles.css。

import { Fragment, useEffect, useEffectEvent, useId, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";

import {
  CHANGE_JOINER,
  NO_CODE,
  SHOW_ALL,
  allocationChangeRows,
  allocationChangesHref,
  allocationEmptyText,
  allocationFilterInput,
  auditArrived,
  fetchAllocationChanges,
  fetchFilterCode,
  filterInputText,
  isEmptyFirstPage,
  labelText,
  lookUpCode,
  readAllocationQuery,
  roleText,
  startAuditLoad,
  type AllocationAuditChange,
  type AuditListState,
  type AuditPage,
  type ChangeRow,
} from "../../api/audit";
import { stockSkuHref } from "../../api/catalog";
import { isPlainClick } from "../../api/stock";
import { NO_POOL } from "../../api/stockImports";
import { Notice, TimeText } from "../../components/display";
import { FormField } from "../../components/form";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, firstPage, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { MYT_LABEL, formatMyt } from "../../lib/time";
import { AUDIT_TITLE, AuditTabs } from "./AuditTabs";

export const ALLOCATION_CHANGES_TITLE: Text = AUDIT_TITLE;

const INTRO: Text = {
  zh: "配额和安全库存改过什么。最新的在最上面。",
  en: "Changes to quotas and safety stock. Newest first.",
};
const FILTER_LABEL: Text = { zh: "SKU 编码（可不填）", en: "SKU code (optional)" };
const FILTER_HINT: Text = { zh: "不填就看全部。", en: "Leave empty to see all." };
const FILTER: Text = { zh: "筛选", en: "Filter" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const CAPTION: Text = { zh: "配额变更", en: "Quota changes" };

const TIME: Text = { zh: "时间", en: "Time" };
const SKU: Text = { zh: "SKU", en: "SKU" };
const CHANGE: Text = { zh: "改动", en: "Change" };
const REASON: Text = { zh: "原因", en: "Reason" };
const MORE: Text = { zh: "详情", en: "Details" };
const MORE_PHONE: Text = { zh: "看详情", en: "Details" };
const CLOSE: Text = { zh: "收起", en: "Close" };

const ACTOR: Text = { zh: "操作人（账号 ID）", en: "Done by (account ID)" };
const ROLE: Text = { zh: "操作时的角色", en: "Role at the time" };
const REQUEST_ID: Text = { zh: "请求编号", en: "Request ID" };

const DASH = "—";

function moreLabel(time: string): Text {
  return { zh: `${time} 这一条的详情`, en: `Details of the change at ${time}` };
}

type GoHandler = (event: MouseEvent<HTMLAnchorElement>, href: string) => void;

function Mono({ value }: { readonly value: string | null }) {
  if (value === null || value === "") return <>{DASH}</>;
  return <span className="import-code">{value}</span>;
}

function ChangeRows({ rows }: { readonly rows: readonly ChangeRow[] }) {
  const { t } = useLang();
  if (rows.length === 0) return <>{DASH}</>;
  return (
    <>
      {rows.map((row, i) => (
        <div key={i} className="audit-change-line">
          {row.kind === "pair" ? (
            <>
              {t(labelText(row.label))}
              {t(row.before)}
              {t(CHANGE_JOINER)}
              <b>{t(row.after)}</b>
            </>
          ) : (
            <>
              {t(labelText({ zh: row.path, en: row.path }))}
              {row.value}
            </>
          )}
        </div>
      ))}
    </>
  );
}

/** SKU 写编码，没读到写 ID；链到这个 SKU 的库存和配额页。 */
function SkuLink({ skuId, code, onGo }: { readonly skuId: string; readonly code: string | null; readonly onGo: GoHandler }) {
  const href = stockSkuHref(skuId);
  return (
    <a className="audit-link" href={href} onClick={(event) => onGo(event, href)}>
      {code ?? <span className="import-code">{skuId}</span>}
    </a>
  );
}

function ChangeDetails({ change }: { readonly change: AllocationAuditChange }) {
  const { t } = useLang();
  const role = roleText(change.actorRole);
  const items: readonly [string, Text, ReactNode][] = [
    ["actor", ACTOR, <Mono key="actor" value={change.actorRef} />],
    ["role", ROLE, role === null ? DASH : t(role)],
    ["request", REQUEST_ID, <Mono key="request" value={change.requestId} />],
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

interface ChangesProps {
  readonly page: AuditPage<AllocationAuditChange>;
  readonly onGo: GoHandler;
  readonly footer: ReactNode;
}

function Changes({ page, onGo, footer }: ChangesProps) {
  const { t } = useLang();
  const baseId = useId();
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());

  function toggle(id: string) {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const rows = page.items.map((change) => ({
    change,
    code: page.codes.get(change.skuId) ?? null,
    lines: allocationChangeRows(change.lines, page.channels),
    reason: change.reason === null || change.reason === "" ? null : change.reason,
  }));

  const toggleButton = (change: AllocationAuditChange, detailsId: string, closed: Text) => {
    const isOpen = open.has(change.id);
    const time = formatMyt(change.createdAt) ?? change.createdAt;
    return (
      <button
        type="button"
        className="btn-link audit-toggle"
        aria-expanded={isOpen}
        aria-controls={detailsId}
        aria-label={isOpen ? undefined : t(moreLabel(time))}
        onClick={() => toggle(change.id)}
      >
        {t(isOpen ? CLOSE : closed)}
      </button>
    );
  };

  return (
    <div className="table-card audit-frame">
      <div className="table-scroll audit-table-scroll">
        <table className="sku-table audit-table">
          <caption className="visually-hidden">{t(CAPTION)}</caption>
          <thead>
            <tr>
              <th scope="col">
                {t(TIME)}
                {t(MYT_LABEL)}
              </th>
              <th scope="col">{t(SKU)}</th>
              <th scope="col">{t(CHANGE)}</th>
              <th scope="col">{t(REASON)}</th>
              <th scope="col">
                <span className="visually-hidden">{t(MORE)}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ change, code, lines, reason }) => {
              const detailsId = `${baseId}-desk-${change.id}`;
              const isOpen = open.has(change.id);
              return (
                <Fragment key={change.id}>
                  <tr className={isOpen ? "audit-row-open" : undefined}>
                    <th scope="row" className="nowrap">
                      <TimeText value={change.createdAt} />
                    </th>
                    <td className="audit-target">
                      <SkuLink skuId={change.skuId} code={code} onGo={onGo} />
                    </td>
                    <td className="audit-change">
                      <ChangeRows rows={lines} />
                    </td>
                    <td className="audit-reason">{reason ?? DASH}</td>
                    <td className="audit-toggle-cell">{toggleButton(change, detailsId, MORE)}</td>
                  </tr>
                  {isOpen && (
                    <tr id={detailsId} className="audit-details-row">
                      <td colSpan={5}>
                        <div className="audit-details-box">
                          <ChangeDetails change={change} />
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      <ul className="audit-cards">
        {rows.map(({ change, code, lines, reason }) => {
          const detailsId = `${baseId}-phone-${change.id}`;
          return (
            <li key={change.id} className="audit-card">
              <div className="audit-card-title">
                <SkuLink skuId={change.skuId} code={code} onGo={onGo} />
              </div>
              <div className="audit-card-time">
                <TimeText value={change.createdAt} />
              </div>
              <div className="audit-change">
                <ChangeRows rows={lines} />
              </div>
              {reason !== null && <div className="audit-card-reason">{reason}</div>}
              {open.has(change.id) && (
                <div id={detailsId} className="audit-details-box audit-card-details">
                  <ChangeDetails change={change} />
                </div>
              )}
              <div className="audit-card-actions">{toggleButton(change, detailsId, MORE_PHONE)}</div>
            </li>
          );
        })}
      </ul>
      {footer}
    </div>
  );
}

// --- 页面 ---

export interface AllocationChangesPageProps {
  /** 地址栏的查询串；换了就换一份页面状态（App 按它给 key）。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

export function AllocationChangesPage({ search, onNavigate }: AllocationChangesPageProps) {
  const { t } = useLang();
  const id = useId();
  const [skuId] = useState(() => readAllocationQuery(search));
  const [list, setList] = useState<AuditListState<AllocationAuditChange>>(() => startAuditLoad(firstPage(), 1));
  // 编码找不到：下面不留列表，也不发列表请求。
  const [cleared, setCleared] = useState(false);
  const [input, setInput] = useState(() => filterInputText(skuId, null));
  const [inputError, setInputError] = useState<Text | null>(null);
  const [looking, setLooking] = useState(false);

  const alive = useRef(true);
  const seq = useRef(1);
  const inputTouched = useRef(false);

  async function fetchInto(pager: PagerState, mine: number) {
    const result = await fetchAllocationChanges(skuId, currentAfter(pager));
    if (!alive.current) return;
    setList((current) => auditArrived(current, mine, result));
  }

  function load(pager: PagerState) {
    seq.current += 1;
    const mine = seq.current;
    setList(startAuditLoad(pager, mine));
    void fetchInto(pager, mine);
  }

  async function fillCode(target: string) {
    const code = await fetchFilterCode(target);
    if (alive.current && !inputTouched.current) setInput(filterInputText(target, code));
  }

  const onOpen = useEffectEvent(() => {
    void fetchInto(firstPage(), 1);
    if (skuId !== null) void fillCode(skuId);
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      alive.current = false;
    };
  }, []);

  function noMatch() {
    // 在路上的回答也作废。
    setInputError(NO_CODE);
    seq.current += 1;
    setCleared(true);
  }

  async function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (looking) return;
    const parsed = allocationFilterInput(input);
    let next: string | null = null;
    switch (parsed.kind) {
      case "all":
        break;
      case "id":
        next = parsed.id;
        break;
      case "noMatch":
        noMatch();
        return;
      case "code": {
        setLooking(true);
        const result = await lookUpCode(parsed.code);
        if (!alive.current) return;
        setLooking(false);
        if (result.kind === "notFound") {
          noMatch();
          return;
        }
        if (result.kind === "failed") {
          setInputError(result.text);
          return;
        }
        next = result.skuId;
        break;
      }
    }
    setInputError(null);
    const href = allocationChangesHref(next);
    if (href !== allocationChangesHref(skuId)) {
      onNavigate(href);
      return;
    }
    // 条件没变：就地重读第一页。
    setCleared(false);
    load(firstPage());
  }

  function go(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  }

  const fieldId = `${id}-filter`;
  const top = (
    <>
      <h1 className="page-title">{t(AUDIT_TITLE)}</h1>
      <AuditTabs current="auditAllocationChanges" onNavigate={onNavigate} />
      <p className="audit-intro">{t(INTRO)}</p>
      <form className="audit-filter" role="search" noValidate onSubmit={(event) => void filter(event)}>
        <div className="audit-filter-field">
          <FormField
            id={fieldId}
            label={t(FILTER_LABEL)}
            hint={t(FILTER_HINT)}
            error={inputError === null ? null : t(inputError)}
          >
            {(control) => (
              <input
                {...control}
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={input}
                onChange={(event) => {
                  inputTouched.current = true;
                  setInput(event.target.value);
                  setInputError(null);
                }}
              />
            )}
          </FormField>
        </div>
        <div className="audit-filter-submit">
          <button type="submit" className="btn" disabled={looking}>
            {t(FILTER)}
          </button>
        </div>
      </form>
    </>
  );

  if (cleared) return top;

  const view = list.view;
  let body: ReactNode = null;
  switch (view.kind) {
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
          title={t(view.text)}
          requestId={view.requestId}
          action={{ label: t(RETRY), onClick: () => load(list.pager) }}
        />
      );
      break;
    case "noPool":
      body = <Notice kind="info" title={t(NO_POOL)} />;
      break;
    case "ok": {
      if (isEmptyFirstPage(list)) {
        const allHref = allocationChangesHref(null);
        body = (
          <div className="table-card">
            <div className="table-message">
              {t(allocationEmptyText(skuId))}
              {skuId !== null && (
                <a href={allHref} onClick={(event) => go(event, allHref)}>
                  {t(SHOW_ALL)}
                </a>
              )}
            </div>
          </div>
        );
        break;
      }
      body = (
        <Changes
          page={view.page}
          onGo={go}
          footer={
            <Pager pager={list.pager} onPrev={() => load(goPrev(list.pager))} onNext={() => load(goNext(list.pager))} />
          }
        />
      );
      break;
    }
  }

  return (
    <>
      {top}
      {body}
    </>
  );
}
