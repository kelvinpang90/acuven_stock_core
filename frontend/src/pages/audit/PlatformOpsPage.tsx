// 平台运营日志（docs/ADMIN_FRONTEND.md 第 2.7 节，第 4.4、4.6、4.7、5 节；契约 §3.2 的 platform_ops_log）：只读，最新的在最上面，
// 每条写时间、做了什么、哪一个、改动与原因，详情里逐个字段写之前与之后，再写操作人、操作时的角色与请求编号；手机上每条一张卡片。
// 做了什么下拉的值放查询串的 action（api/audit.ts 的 readOpsQuery、platformOpsHref）；解析、写法与列表状态都在 api/audit.ts
// 的纯函数里，这里只接线。外观照 docs/design/admin-amend-models-ops/ 的 PlatformOps、PlatformOpsPhone、PlatformOpsStates；
// 样式在 styles.css。

import { Fragment, useEffect, useEffectEvent, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";

import {
  ALL_ACTIONS,
  ALL_PLATFORMS,
  CHANGE_JOINER,
  OPS_ACTIONS,
  RECONCILIATION_TARGET,
  SHOW_ALL,
  SYSTEM_ACTOR,
  VIEW_ORDER,
  auditArrived,
  fetchPlatformOps,
  isEmptyFirstPage,
  isSystemEntry,
  labelText,
  opsActionFromSelect,
  opsActionText,
  opsChangeRows,
  opsDetailRows,
  opsEmptyText,
  opsTarget,
  platformOpsHref,
  readOpsQuery,
  roleText,
  startAuditLoad,
  type AuditListState,
  type AuditPage,
  type OpsChangeRow,
  type OpsContext,
  type OpsDetailRow,
  type OpsLogEntry,
  type OpsTarget,
} from "../../api/audit";
import { isPlainClick } from "../../api/stock";
import { Notice, TimeText } from "../../components/display";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, firstPage, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { MYT_LABEL, formatMyt } from "../../lib/time";
import { AUDIT_TITLE, AuditTabs } from "./AuditTabs";

export const PLATFORM_OPS_TITLE: Text = AUDIT_TITLE;

const INTRO: Text = {
  zh: "平台这边做过哪些操作，谁做的。最新的在最上面。",
  en: "What was done on the platform side, and by whom. Newest first.",
};
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const CAPTION: Text = { zh: "平台运营日志", en: "Platform operations log" };

const TIME: Text = { zh: "时间", en: "Time" };
const ACTION: Text = { zh: "做了什么", en: "Action" };
const ITEM: Text = { zh: "哪一个", en: "Item" };
const CHANGE: Text = { zh: "改动", en: "Change" };
const REASON: Text = { zh: "原因", en: "Reason" };
const MORE: Text = { zh: "详情", en: "Details" };
const MORE_PHONE: Text = { zh: "看详情", en: "Details" };
const CLOSE: Text = { zh: "收起", en: "Close" };

const FIELD: Text = { zh: "哪一项", en: "Field" };
const BEFORE: Text = { zh: "之前", en: "Before" };
const AFTER: Text = { zh: "之后", en: "After" };
const FIELDS_CAPTION: Text = { zh: "之前与之后", en: "Before and after" };

const ACTOR: Text = { zh: "操作人（账号 ID）", en: "Done by (account ID)" };
const ROLE: Text = { zh: "操作时的角色", en: "Role at the time" };
const REQUEST_ID: Text = { zh: "请求编号", en: "Request ID" };

const DASH = "—";

function moreLabel(time: string): Text {
  return { zh: `${time} 这一条的详情`, en: `Details of the record at ${time}` };
}

type GoHandler = (event: MouseEvent<HTMLAnchorElement>, href: string) => void;

function Mono({ value }: { readonly value: string | null }) {
  if (value === null || value === "") return <>{DASH}</>;
  return <span className="import-code">{value}</span>;
}

/** 做了什么：悬停显示原码。 */
function ActionName({ action }: { readonly action: string }) {
  const { t } = useLang();
  return <span title={action}>{t(opsActionText(action))}</span>;
}

function ChangeRows({ rows }: { readonly rows: readonly OpsChangeRow[] }) {
  const { t } = useLang();
  if (rows.length === 0) return <>{DASH}</>;
  return (
    <>
      {rows.map((row, i) => (
        <div key={i} className="audit-change-line">
          {t(labelText(row.label))}
          {row.kind === "pair" ? (
            <>
              {t(row.before)}
              {t(CHANGE_JOINER)}
              <b>{t(row.after)}</b>
            </>
          ) : (
            <b>{t(row.value)}</b>
          )}
        </div>
      ))}
    </>
  );
}

/** 平台名或 SKU 编码没读到：写 ID。 */
function NameOrId({ name, id }: { readonly name: Text | null; readonly id: string }) {
  const { t } = useLang();
  return name === null ? <span className="import-code">{id}</span> : <>{t(name)}</>;
}

function Target({ target, onGo }: { readonly target: OpsTarget; readonly onGo: GoHandler }) {
  const { t } = useLang();
  switch (target.kind) {
    case "channel":
      return (
        <a className="audit-link" href={target.href} onClick={(event) => onGo(event, target.href)}>
          <NameOrId name={target.name} id={target.channelId} />
        </a>
      );
    case "sku":
      return (
        <>
          <a className="audit-link" href={target.href} onClick={(event) => onGo(event, target.href)}>
            {target.code ?? <span className="import-code">{target.skuId}</span>}
          </a>
          {target.channel !== null && (
            <div className="audit-sub">
              <NameOrId name={target.channel.name} id={target.channel.channelId} />
            </div>
          )}
        </>
      );
    case "order":
      return (
        <a className="audit-link" href={target.href} onClick={(event) => onGo(event, target.href)}>
          {t(VIEW_ORDER)}
        </a>
      );
    case "allPlatforms":
      return <>{t(ALL_PLATFORMS)}</>;
    case "alert":
      return (
        <>
          {t(target.text)}
          <div className="audit-sub">
            <span className="import-code">{target.id}</span>
          </div>
        </>
      );
    case "reconciliation":
      return (
        <>
          {t(RECONCILIATION_TARGET)}
          <div className="audit-sub">
            <span className="import-code">{target.id}</span>
          </div>
        </>
      );
    case "none":
      return <>{DASH}</>;
    case "raw":
      return (
        <span className="import-code">{[target.objectType, target.objectId].filter((part) => part !== null).join(" ")}</span>
      );
  }
}

/** 桌面：哪一项、之前、之后三栏的表。 */
function FieldsTable({ rows }: { readonly rows: readonly OpsDetailRow[] }) {
  const { t } = useLang();
  return (
    <div className="table-card">
      <div className="table-scroll">
        <table className="sku-table ops-fields-table">
          <caption className="visually-hidden">{t(FIELDS_CAPTION)}</caption>
          <thead>
            <tr>
              <th scope="col">{t(FIELD)}</th>
              <th scope="col">{t(BEFORE)}</th>
              <th scope="col">{t(AFTER)}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                <th scope="row">{t(row.label)}</th>
                <td>{t(row.before)}</td>
                <td>{row.changed ? <b>{t(row.after)}</b> : t(row.after)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 手机：每个字段一张小卡片，之前与之后并排。 */
function FieldCards({ rows }: { readonly rows: readonly OpsDetailRow[] }) {
  const { t } = useLang();
  return (
    <ul className="ops-field-cards">
      {rows.map((row, i) => (
        <li key={i} className="ops-field-card">
          <b className="ops-field-card-title">{t(row.label)}</b>
          <dl className="ops-field-card-values">
            <div>
              <dt>{t(BEFORE)}</dt>
              <dd>{t(row.before)}</dd>
            </div>
            <div>
              <dt>{t(AFTER)}</dt>
              <dd>{row.changed ? <b>{t(row.after)}</b> : t(row.after)}</dd>
            </div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

function EntryDetails({
  entry,
  context,
  phone,
}: {
  readonly entry: OpsLogEntry;
  readonly context: OpsContext;
  readonly phone: boolean;
}) {
  const { t } = useLang();
  const rows = opsDetailRows(entry, context);
  const role = roleText(entry.actorRole);
  const items: readonly [string, Text, ReactNode][] = [
    ["actor", ACTOR, isSystemEntry(entry) ? t(SYSTEM_ACTOR) : <Mono key="actor" value={entry.actorRef} />],
    ["role", ROLE, role === null ? DASH : t(role)],
    ["request", REQUEST_ID, <Mono key="request" value={entry.requestId} />],
  ];
  return (
    <div className="ops-details">
      {rows.length > 0 && (phone ? <FieldCards rows={rows} /> : <FieldsTable rows={rows} />)}
      <dl className="ledger-details">
        {items.map(([key, label, value]) => (
          <div key={key}>
            <dt>{t(label)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// --- 列表 ---

interface EntriesProps {
  readonly page: AuditPage<OpsLogEntry>;
  readonly onGo: GoHandler;
  readonly footer: ReactNode;
}

function Entries({ page, onGo, footer }: EntriesProps) {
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

  const context: OpsContext = { channels: page.channels, codes: page.codes };
  const rows = page.items.map((entry) => ({
    entry,
    target: opsTarget(entry, context),
    lines: opsChangeRows(entry, context),
    system: isSystemEntry(entry),
    reason: entry.reason === null || entry.reason === "" ? null : entry.reason,
  }));

  const toggleButton = (entry: OpsLogEntry, detailsId: string, closed: Text) => {
    const isOpen = open.has(entry.id);
    const time = formatMyt(entry.createdAt) ?? entry.createdAt;
    return (
      <button
        type="button"
        className="btn-link audit-toggle"
        aria-expanded={isOpen}
        aria-controls={detailsId}
        aria-label={isOpen ? undefined : t(moreLabel(time))}
        onClick={() => toggle(entry.id)}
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
              <th scope="col">{t(ACTION)}</th>
              <th scope="col">{t(ITEM)}</th>
              <th scope="col">{t(CHANGE)}</th>
              <th scope="col">{t(REASON)}</th>
              <th scope="col">
                <span className="visually-hidden">{t(MORE)}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ entry, target, lines, system, reason }) => {
              const detailsId = `${baseId}-desk-${entry.id}`;
              const isOpen = open.has(entry.id);
              return (
                <Fragment key={entry.id}>
                  <tr className={isOpen ? "audit-row-open" : undefined}>
                    <th scope="row" className="nowrap">
                      <TimeText value={entry.createdAt} />
                    </th>
                    <td>
                      <b>
                        <ActionName action={entry.action} />
                      </b>
                      {system && <div className="audit-sub">{t(SYSTEM_ACTOR)}</div>}
                    </td>
                    <td className="audit-target">
                      <Target target={target} onGo={onGo} />
                    </td>
                    <td className="audit-change">
                      <ChangeRows rows={lines} />
                    </td>
                    <td className="audit-reason">{reason ?? DASH}</td>
                    <td className="audit-toggle-cell">{toggleButton(entry, detailsId, MORE)}</td>
                  </tr>
                  {isOpen && (
                    <tr id={detailsId} className="audit-details-row">
                      <td colSpan={6}>
                        <div className="audit-details-box">
                          <EntryDetails entry={entry} context={context} phone={false} />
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
        {rows.map(({ entry, target, lines, system, reason }) => {
          const detailsId = `${baseId}-phone-${entry.id}`;
          return (
            <li key={entry.id} className="audit-card">
              <div className="audit-card-title">
                <ActionName action={entry.action} />
              </div>
              <div className="audit-card-time">
                <TimeText value={entry.createdAt} />
                {system && ` · ${t(SYSTEM_ACTOR)}`}
              </div>
              <div className="audit-card-target">
                <Target target={target} onGo={onGo} />
              </div>
              <div className="audit-change">
                <ChangeRows rows={lines} />
              </div>
              {reason !== null && <div className="audit-card-reason">{reason}</div>}
              {open.has(entry.id) && (
                <div id={detailsId} className="audit-details-box audit-card-details">
                  <EntryDetails entry={entry} context={context} phone />
                </div>
              )}
              <div className="audit-card-actions">{toggleButton(entry, detailsId, MORE_PHONE)}</div>
            </li>
          );
        })}
      </ul>
      {footer}
    </div>
  );
}

// --- 页面 ---

export interface PlatformOpsPageProps {
  /** 地址栏的查询串；换了就换一份页面状态（App 按它给 key）。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

export function PlatformOpsPage({ search, onNavigate }: PlatformOpsPageProps) {
  const { t } = useLang();
  const id = useId();
  const [action] = useState(() => readOpsQuery(search));
  const [list, setList] = useState<AuditListState<OpsLogEntry>>(() => startAuditLoad(firstPage(), 1));

  const alive = useRef(true);
  const seq = useRef(1);

  async function fetchInto(pager: PagerState, mine: number) {
    const result = await fetchPlatformOps(action, currentAfter(pager));
    if (!alive.current) return;
    setList((current) => auditArrived(current, mine, result));
  }

  function load(pager: PagerState) {
    seq.current += 1;
    const mine = seq.current;
    setList(startAuditLoad(pager, mine));
    void fetchInto(pager, mine);
  }

  const onOpen = useEffectEvent(() => {
    void fetchInto(firstPage(), 1);
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      alive.current = false;
    };
  }, []);

  function go(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  }

  function choose(value: string) {
    const href = platformOpsHref(opsActionFromSelect(value));
    if (href !== platformOpsHref(action)) onNavigate(href);
  }

  const fieldId = `${id}-action`;
  const top = (
    <>
      <h1 className="page-title">{t(AUDIT_TITLE)}</h1>
      <AuditTabs current="auditPlatformOps" onNavigate={onNavigate} />
      <p className="audit-intro">{t(INTRO)}</p>
      <div className="field ops-filter">
        <label htmlFor={fieldId}>{t(ACTION)}</label>
        <select id={fieldId} value={action ?? ""} onChange={(event) => choose(event.target.value)}>
          <option value="">{t(ALL_ACTIONS)}</option>
          {OPS_ACTIONS.map((value) => (
            <option key={value} value={value}>
              {t(opsActionText(value))}
            </option>
          ))}
        </select>
      </div>
    </>
  );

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
      // 运营日志不按池读，fetchPlatformOps 不会给这一种。
      break;
    case "ok": {
      if (isEmptyFirstPage(list)) {
        const allHref = platformOpsHref(null);
        body = (
          <div className="table-card">
            <div className="table-message">
              {t(opsEmptyText(action))}
              {action !== null && (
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
        <Entries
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
