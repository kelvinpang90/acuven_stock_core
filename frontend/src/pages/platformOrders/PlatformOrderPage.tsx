// 一张平台订单（/admin/platform-orders/{platform_order_row_id}；docs/ADMIN_FRONTEND.md 第 2.2 节“平台订单与待处理”一行，
// 第 4.4、4.7、5 节）：标题是平台订单号与阶段；待处理的上面是这张单要处理一块（HeldOrderPanel：原因、下一步与重试、
// 继续处理、关闭三个按钮，CORE-TASK-178），得到回答后的一句写在它上面；不是待处理而有标记的写标记名称、照卖家后台核对经过
// 与标记留作记录。下面三块：订单、买了什么（SKU 编码按 ids 读，没读到先写 ID）、经过（照接口给的顺序，最早的在最上面）。
// 桌面是表格，手机每行、每条一张卡片。人工登记成功后过来的，标题下面先写登记的结果（CORE-TASK-142）。
// 右上角的登记下一步（CORE-TASK-180）：有能登记的动作、入口启用中才给，待处理时是白底（主按钮留给重试或继续处理），
// 有标记的已确认单照样给；登记成功的提示里也给。能登记什么由 api/manualEvents.ts 的 nextActions 判。
// 已确认且有标记的单，上面换成这张单有个标记一块与清除标记；已确认的单每行没记过的给记已知差异（CORE-TASK-183，
// OrderFlagPanel）。两种操作之一在路上或结果未知时，这张订单别的写操作（含登记下一步）都不能点。
// 经过的每一条有序号（桌面第几条一列，手机写在动作前面）；改正事件写改正的是第 n 条，被改正的写已改正（CORE-TASK-164，
// api/eventCorrections.ts）。第 n 条是页内链接：滚到那一条、焦点移过去，不改网址；表格与卡片各有一份 id，
// 链接都指向自己那一份，点的是正显示的那份，跳到的也是。外观照 docs/design/admin-amend-models-ops/ 的 OrderAmend、
// OrderAmendPhone 与 AmendmentStates 的两格。
// 能改正的那一条给改正（CORE-TASK-186；由 api/eventCorrections.ts 的 canCorrect 判），去改正页；清除标记或记已知差异在路上、
// 结果未知时不能点（api/orderOps.ts 的 correctLocked）。改正成功回来的，标题下面先写按 result 的一句（只在内存里带过来、
// 取走就没有），看第 n 条用新事件在这次读到的经过里的序号，点了跳到正显示的那一份。
// 判断、解析与每条的内容都在 api/platformOrders.ts 与 api/orderOps.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-counts-orders/ 的 PlatformOrder、PlatformOrderPhone、PlatformOrderHeld、PlatformOrderHeldPhone
// 与 PlatformOrderStates 里标记、三个操作的结果、平台自动更新的单与读取的几格；有标记的已确认单照 docs/design/admin-platforms/
// 的 OrderFlag、OrderFlagPhone 与 OpsStates 里清除标记与记已知差异的几格。

import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";

import {
  CORRECTION_REPLAYED,
  ENTRY_COLUMN,
  canCorrect,
  correctedView,
  correctionHref,
  entryText,
  eventAnchorId,
  eventCorrections,
  hasCorrectable,
  numberedAction,
  peekCorrected,
  takeCorrected,
  viewEntryText,
  type AnchorVariant,
  type CorrectedView,
  type CorrectionNote,
  type EventCorrection,
} from "../../api/eventCorrections";
import { CODES_NOT_LOADED, channelName, fetchSkusByIds, type PlatformChannel } from "../../api/listings";
import {
  nextButton,
  peekRegistered,
  registerNextHref,
  takeRegistered,
  type RegisteredNotice,
} from "../../api/manualEvents";
import {
  MARK_BUTTON,
  abandonOps,
  busyTarget,
  closeOpsDialog,
  correctLocked,
  editOpsField,
  flagPanel,
  lineMark,
  openOps,
  openOpsDialog,
  opsAfterReread,
  opsAnswered,
  opsBusy,
  opsFieldError,
  opsFieldValue,
  opsUnknown,
  postOrderOp,
  resendOps,
  startOps,
  writesLocked,
  type OpsState,
  type OpsTarget,
} from "../../api/orderOps";
import {
  HELD_REPLAYED,
  INITIAL_ORDER,
  KNOWN_DISCREPANCY,
  NOT_LINKED,
  NO_FILTER,
  NO_HELD_OUTCOME,
  ORDER_NOT_FOUND,
  codesArrived,
  eventRows,
  fetchOrder,
  heldAfterReread,
  heldAnswered,
  heldControls,
  heldStep,
  lineSkuCell,
  lineSkuIds,
  modelText,
  openHeld,
  orderArrived,
  orderNotice,
  orderReplaced,
  platformOrdersHref,
  postHeldOperation,
  resendHeld,
  settleHeldOutcome,
  startCodesLoad,
  startHeld,
  startOrderLoad,
  type CodesView,
  type EventContent,
  type EventRow,
  type HeldOperation,
  type HeldOutcome,
  type HeldSubmission,
  type OrderDetail,
  type OrderEvent,
  type OrderLine,
  type OrderNotice,
  type OrderState,
  type OrderSummary,
} from "../../api/platformOrders";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { Notice, TimeText } from "../../components/display";
import { useLang, type Text } from "../../lib/lang";
import type { Answer } from "../../lib/request";
import { MYT_LABEL } from "../../lib/time";
import { navigateOnPlainClick } from "../catalog/SkuPage";
import { HeldOrderPanel, HeldOutcomeNotice } from "./HeldOrderPanel";
import { MarkLineButton, OpsDialog, OpsNotices, OrderFlagPanel } from "./OrderFlagPanel";
import { PLATFORM_ORDERS_TITLE, StageBadge } from "./PlatformOrdersPage";

export const PLATFORM_ORDER_TITLE: Text = { zh: "平台订单", en: "Platform order" };

const REGISTER_NEXT: Text = { zh: "登记下一步", en: "Enter next event" };
const BACK: Text = { zh: "返回平台订单", en: "Back to platform orders" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const ORDER: Text = { zh: "订单", en: "Order" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const CREATED: Text = { zh: "建立时间", en: "Created" };
const READY: Text = { zh: "待发货时间", en: "Ready to ship" };
const UPDATED: Text = { zh: "更新时间", en: "Updated" };
const ORDER_REF: Text = { zh: "库存账里的订单号", en: "Order reference in stock" };
const ITEMS: Text = { zh: "买了什么", en: "Items" };
const LINE_ID: Text = { zh: "平台行 ID", en: "Platform line ID" };
const ITEM_ID: Text = { zh: "平台商品 ID", en: "Platform item ID" };
const SKU: Text = { zh: "SKU", en: "SKU" };
const QUANTITY: Text = { zh: "件数", en: "Quantity" };
const CANCELLED: Text = { zh: "已取消", en: "Cancelled" };
const QUOTA_TAKEN: Text = { zh: "占用配额", en: "Quota used" };
const QUOTA_RETURNED: Text = { zh: "加回配额", en: "Quota returned" };
const MARKS: Text = { zh: "标记", en: "Marks" };
const HISTORY: Text = { zh: "经过", en: "History" };
const OLDEST_FIRST: Text = { zh: "最早的在最上面。", en: "Oldest first." };
const RECEIVED: Text = { zh: "收到时间", en: "Received" };
const EVENT: Text = { zh: "动作", en: "Event" };
const SOURCE: Text = { zh: "来源", en: "Source" };
const RESULT: Text = { zh: "结果", en: "Result" };
const DETAILS: Text = { zh: "内容", en: "Details" };
const NO_LINES: Text = { zh: "这张单没有行。", en: "This order has no lines." };
const NO_EVENTS: Text = { zh: "还没有事件。", en: "No events yet." };
const DASH = "—";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function withMyt(label: Text): Text {
  return { zh: `${label.zh}${MYT_LABEL.zh}`, en: `${label.en}${MYT_LABEL.en}` };
}

function unitsText(n: number): Text {
  return { zh: `${String(n)} 件`, en: n === 1 ? "1 unit" : `${String(n)} units` };
}

// --- 上面的提示 ---

function Codes({ codes }: { readonly codes: readonly string[] }) {
  return (
    <>
      {codes.map((code) => (
        <span key={code} className="po-code">
          {code}
        </span>
      ))}
    </>
  );
}

function OrderNoticeBlock({ notice }: { readonly notice: OrderNotice }) {
  const { t } = useLang();
  return (
    <div className="notice notice-warning" role="status">
      <div className="notice-body">
        <div className="notice-title">
          {t(notice.title)}
          <Codes codes={notice.codes} />
        </div>
        {notice.kind === "flagged" && notice.lines.map((line) => <div key={line.en}>{t(line)}</div>)}
      </div>
    </div>
  );
}

/**
 * 登记下一步（CORE-TASK-180）：待处理是白底，主按钮留给重试或继续处理。清除标记或记已知差异在路上、结果未知时
 * 换成不能点的按钮（CORE-TASK-183）。
 */
interface NextLinkProps {
  readonly button: "primary" | "plain";
  readonly href: string;
  readonly disabled: boolean;
  readonly onNavigate: (to: string) => void;
}

function NextLink({ button, href, disabled, onNavigate }: NextLinkProps) {
  const { t } = useLang();
  const className = button === "primary" ? "btn btn-primary po-next" : "btn po-next";
  if (disabled) {
    return (
      <button type="button" className={className} disabled>
        {t(REGISTER_NEXT)}
      </button>
    );
  }
  return (
    <a
      className={className}
      href={href}
      onClick={navigateOnPlainClick(href, onNavigate)}
    >
      {t(REGISTER_NEXT)}
    </a>
  );
}

/** 人工登记成功后带过来的一句（CORE-TASK-142）；带重放标记的另写这次提交之前已成功；有能登记的下一步时另给登记下一步。 */
function RegisteredNoticeBlock({ notice, next }: { readonly notice: RegisteredNotice; readonly next: ReactNode }) {
  const { t } = useLang();
  return (
    <div className={`notice notice-${notice.tone} po-registered`} role={notice.tone === "warning" ? "alert" : "status"}>
      <div className="notice-body">
        <div className="notice-title">{t(notice.title)}</div>
        {notice.detail !== null && <div>{t(notice.detail)}</div>}
        {notice.replayed && <div>{t(HELD_REPLAYED)}</div>}
      </div>
      {next !== null && <div className="po-registered-next">{next}</div>}
    </div>
  );
}

// --- 订单 ---

function OrderFacts({ order, channels }: { readonly order: OrderDetail; readonly channels: readonly PlatformChannel[] }) {
  const { t } = useLang();
  const items: readonly [string, Text, ReactNode][] = [
    ["platform", PLATFORM, t(channelName(channels, order.channelId))],
    ["created", withMyt(CREATED), <TimeText key="t" value={order.createdAt} />],
    ["ready", withMyt(READY), order.readyAt === null ? DASH : <TimeText key="t" value={order.readyAt} />],
    ["updated", withMyt(UPDATED), <TimeText key="t" value={order.updatedAt} />],
    ["ref", ORDER_REF, <span key="r" className="import-code">{order.orderRef}</span>],
  ];
  return (
    <section className="sku-section">
      <div className="sku-section-head">
        <h2>{t(ORDER)}</h2>
      </div>
      <dl className="po-facts">
        {items.map(([key, label, value]) => (
          <div key={key}>
            <dt>{t(label)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

// --- 买了什么 ---

interface LinesProps {
  readonly lines: readonly OrderLine[];
  readonly codes: CodesView;
  readonly onNavigate: (to: string) => void;
}

/** 已知差异一格：记过的标已知差异，已确认而没记过的给记已知差异（CORE-TASK-183）。 */
interface MarksProps {
  readonly order: OrderSummary;
  /** 这张订单的写操作锁着。 */
  readonly locked: boolean;
  /** 记已知差异在路上的那一行。 */
  readonly busyLine: string | null;
  readonly onMark: (lineId: string) => void;
}

function LineSku({ line, codes, onNavigate, className }: Omit<LinesProps, "lines"> & { readonly line: OrderLine; readonly className: string }) {
  const { t } = useLang();
  const cell = lineSkuCell(line, codes);
  if (cell.kind === "notLinked") return <span className="po-not-linked">{t(NOT_LINKED)}</span>;
  const text = cell.kind === "code" ? cell.code : cell.skuId;
  return (
    <>
      <a className={cell.kind === "code" ? className : `${className} import-code`} href={cell.href} onClick={navigateOnPlainClick(cell.href, onNavigate)}>
        {text}
      </a>
      {cell.kind === "code" && cell.name !== null && <span className="po-sub">{cell.name}</span>}
    </>
  );
}

function ItemCell({ line }: { readonly line: OrderLine }) {
  const { t } = useLang();
  return (
    <>
      <span className="sku-id">{line.platformItemId}</span>
      <span className="po-sub">{t(modelText(line.platformModelId))}</span>
    </>
  );
}

function LineMarkCell({ line, variant, marks }: { readonly line: OrderLine; readonly variant: "table" | "card"; readonly marks: MarksProps }) {
  const { t } = useLang();
  switch (lineMark(marks.order, line)) {
    case "marked":
      // 接口不给已知差异的说明文字，只标出来。
      return <span className="badge badge-info">{t(KNOWN_DISCREPANCY)}</span>;
    case "markable":
      return (
        <MarkLineButton
          label={MARK_BUTTON}
          variant={variant}
          locked={marks.locked}
          busy={marks.busyLine === line.platformLineId}
          onClick={() => marks.onMark(line.platformLineId)}
        />
      );
    case "none":
      return null;
  }
}

function LinesTable({ lines, codes, onNavigate, marks }: LinesProps & { readonly marks: MarksProps }) {
  const { t } = useLang();
  return (
    <div className="table-card po-lines-table-card">
      <div className="table-scroll">
        <table className="sku-table po-detail-table">
          <thead>
            <tr>
              <th scope="col">{t(LINE_ID)}</th>
              <th scope="col">{t(ITEM_ID)}</th>
              <th scope="col">{t(SKU)}</th>
              <th scope="col" className="num">
                {t(QUANTITY)}
              </th>
              <th scope="col" className="num">
                {t(CANCELLED)}
              </th>
              <th scope="col" className="num">
                {t(QUOTA_TAKEN)}
              </th>
              <th scope="col" className="num">
                {t(QUOTA_RETURNED)}
              </th>
              <th scope="col">
                <span className="visually-hidden">{t(MARKS)}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => (
              <tr key={line.platformLineId}>
                <th scope="row" className="sku-id">
                  {line.platformLineId}
                </th>
                <td>
                  <ItemCell line={line} />
                </td>
                <td>
                  <LineSku line={line} codes={codes} onNavigate={onNavigate} className="catalog-code" />
                </td>
                <td className="num po-strong">{line.quantity}</td>
                <td className="num">{line.cancelledQty}</td>
                <td className="num">{line.quotaTaken}</td>
                <td className="num">{line.quotaReturned}</td>
                <td className="nowrap">
                  <LineMarkCell line={line} variant="table" marks={marks} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function LineCards({ lines, codes, onNavigate, marks }: LinesProps & { readonly marks: MarksProps }) {
  const { t } = useLang();
  return (
    <ul className="po-cards po-detail-cards">
      {lines.map((line) => (
        <li key={line.platformLineId} className="po-card">
          <div className="po-card-head">
            <b className="po-card-title">
              <LineSku line={line} codes={codes} onNavigate={onNavigate} className="po-order-link" />
            </b>
            <span className="po-card-qty">{t(unitsText(line.quantity))}</span>
          </div>
          <dl className="po-card-grid">
            <div>
              <dt>{t(LINE_ID)}</dt>
              <dd className="sku-id">{line.platformLineId}</dd>
            </div>
            <div>
              <dt>{t(ITEM_ID)}</dt>
              <dd>
                <ItemCell line={line} />
              </dd>
            </div>
            <div>
              <dt>{t(CANCELLED)}</dt>
              <dd>{line.cancelledQty}</dd>
            </div>
            <div>
              <dt>{t(QUOTA_TAKEN)}</dt>
              <dd>{line.quotaTaken}</dd>
            </div>
            <div>
              <dt>{t(QUOTA_RETURNED)}</dt>
              <dd>{line.quotaReturned}</dd>
            </div>
          </dl>
          {lineMark(marks.order, line) !== "none" && (
            <div className="po-card-mark">
              <LineMarkCell line={line} variant="card" marks={marks} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

// --- 经过 ---

function ContentText({ content }: { readonly content: EventContent }) {
  const { t } = useLang();
  switch (content.kind) {
    case "none":
      return null;
    case "text":
      return <>{t(content.text)}</>;
    case "document":
      return (
        <>
          {t(content.label)}
          <span className="import-code">{content.id}</span>
          {t(content.rest)}
        </>
      );
  }
}

function EventDetails({ row }: { readonly row: EventRow }) {
  const { t } = useLang();
  const code = row.resultCode;
  return (
    <>
      {code !== null && (
        <div>
          {code.name !== null && `${t(code.name)} `}
          <span className="import-code">{code.code}</span>
        </div>
      )}
      <ContentText content={row.content} />
    </>
  );
}

function ResultBadge({ row }: { readonly row: EventRow }) {
  const { t } = useLang();
  return <span className={`badge badge-${row.result.tone}`}>{t(row.result.text)}</span>;
}

/** 滚到那一条并把焦点移过去；不改网址。 */
function jumpTo(id: string) {
  const target = document.getElementById(id);
  if (target === null) return;
  target.scrollIntoView({ block: "center" });
  target.focus({ preventScroll: true });
}

/** 经过外面的看第 n 条：跳到正显示的那一份（桌面是表格，手机是卡片）。 */
function jumpToShown(seq: number) {
  for (const variant of ["table", "card"] as const) {
    const id = eventAnchorId(variant, seq);
    const target = document.getElementById(id);
    if (target !== null && target.getClientRects().length > 0) {
      jumpTo(id);
      return;
    }
  }
}

/** 改正成功回来的那一句（CORE-TASK-186）：带重放标记的另写这次提交之前已成功；序号找得到才给看第 n 条。 */
function CorrectedNoticeBlock({ view }: { readonly view: CorrectedView }) {
  const { t } = useLang();
  const { notice, seq } = view;
  function onClick(event: MouseEvent<HTMLAnchorElement>) {
    if (seq === null) return;
    event.preventDefault();
    jumpToShown(seq);
  }
  return (
    <div className={`notice notice-${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"}>
      <div className="notice-body">
        <div className="notice-title">{t(notice.title)}</div>
        <div>{t(notice.detail)}</div>
        {notice.replayed && <div>{t(CORRECTION_REPLAYED)}</div>}
      </div>
      {seq !== null && (
        <a className="banner-link" href={`#${eventAnchorId("table", seq)}`} onClick={onClick}>
          {t(viewEntryText(seq))}
        </a>
      )}
    </div>
  );
}

const CORRECT: Text = { zh: "改正", en: "Amend" };

/** 能改正的那一条上的改正：去改正页；这张订单的写操作锁着时换成不能点的按钮。 */
interface CorrectProps {
  readonly order: OrderDetail;
  readonly locked: boolean;
  readonly onNavigate: (to: string) => void;
}

function CorrectButton({ event, variant, correct }: { readonly event: OrderEvent; readonly variant: AnchorVariant; readonly correct: CorrectProps }) {
  const { t } = useLang();
  if (!canCorrect(correct.order, event.eventRowId)) return null;
  const className = variant === "table" ? "btn po-correct" : "btn po-correct po-correct-card";
  if (correct.locked) {
    return (
      <button type="button" className={className} disabled>
        {t(CORRECT)}
      </button>
    );
  }
  const href = correctionHref(correct.order.platformOrderRowId, event.eventRowId);
  return (
    <a className={className} href={href} onClick={navigateOnPlainClick(href, correct.onNavigate)}>
      {t(CORRECT)}
    </a>
  );
}

/** 第 n 条：指向同一份（表格或卡片）里的那一条。 */
function EntryLink({ variant, seq }: { readonly variant: AnchorVariant; readonly seq: number }) {
  const { t } = useLang();
  const id = eventAnchorId(variant, seq);
  function onClick(event: MouseEvent<HTMLAnchorElement>) {
    event.preventDefault();
    jumpTo(id);
  }
  return (
    <a href={`#${id}`} onClick={onClick}>
      {t(entryText(seq))}
    </a>
  );
}

/** 改正的是第 n 条、已改正见第 n 条；指向的事件不在列表里只写它的 ID。 */
function CorrectionText({ note, variant }: { readonly note: CorrectionNote; readonly variant: AnchorVariant }) {
  const { t } = useLang();
  if (note.kind === "id") {
    return (
      <div className="po-correction-id">
        {t(note.label)}
        <span className="import-code">{note.eventRowId}</span>
      </div>
    );
  }
  return (
    <div className={note.alert ? "po-correction po-correction-alert" : "po-correction"}>
      {t(note.before)}
      <EntryLink variant={variant} seq={note.target} />
      {t(note.after)}
    </div>
  );
}

interface EventsProps {
  readonly rows: readonly EventRow[];
  /** 与 `rows` 一一对应。 */
  readonly marks: readonly EventCorrection[];
  readonly correct: CorrectProps;
}

function markAt(marks: readonly EventCorrection[], index: number): EventCorrection {
  return marks[index] ?? { seq: index + 1, corrects: null, correctedBy: null };
}

function EventsTable({ rows, marks, correct }: EventsProps) {
  const { t } = useLang();
  // 有能改正的才多一栏改正。
  const withCorrect = hasCorrectable(correct.order);
  return (
    <div className="table-card po-lines-table-card">
      <div className="table-scroll">
        <table className="sku-table po-detail-table po-events-table">
          <thead>
            <tr>
              <th scope="col">{t(ENTRY_COLUMN)}</th>
              <th scope="col">{t(withMyt(RECEIVED))}</th>
              <th scope="col">{t(EVENT)}</th>
              <th scope="col">{t(SOURCE)}</th>
              <th scope="col">{t(RESULT)}</th>
              <th scope="col">{t(DETAILS)}</th>
              {withCorrect && (
                <th scope="col">
                  <span className="visually-hidden">{t(CORRECT)}</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const mark = markAt(marks, index);
              return (
                <tr key={row.event.eventRowId} id={eventAnchorId("table", mark.seq)} tabIndex={-1} className="po-event-row">
                  <th scope="row" className="nowrap">
                    {mark.seq}
                  </th>
                  <td className="nowrap">
                    <TimeText value={row.event.receivedAt} />
                  </td>
                  <td className="nowrap">
                    <b>{t(row.action)}</b>
                    {mark.corrects !== null && <CorrectionText note={mark.corrects} variant="table" />}
                  </td>
                  <td className="nowrap">{t(row.source)}</td>
                  <td className="nowrap">
                    <ResultBadge row={row} />
                  </td>
                  <td className="po-event-details">
                    <EventDetails row={row} />
                    {mark.correctedBy !== null && <CorrectionText note={mark.correctedBy} variant="table" />}
                  </td>
                  {withCorrect && (
                    <td className="po-correct-cell">
                      <CorrectButton event={row.event} variant="table" correct={correct} />
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function EventCards({ rows, marks, correct }: EventsProps) {
  const { t } = useLang();
  return (
    <ul className="po-cards po-detail-cards">
      {rows.map((row, index) => {
        const mark = markAt(marks, index);
        return (
          <li key={row.event.eventRowId} id={eventAnchorId("card", mark.seq)} tabIndex={-1} className="po-card po-event-row">
            <div className="po-card-head">
              <b className="po-card-title">{t(numberedAction(mark.seq, row.action))}</b>
              <ResultBadge row={row} />
            </div>
            <div className="po-card-sub">
              <TimeText value={row.event.receivedAt} />
              {` · ${t(row.source)}`}
            </div>
            <div className="po-event-details po-card-details">
              {mark.corrects !== null && <CorrectionText note={mark.corrects} variant="card" />}
              <EventDetails row={row} />
              {mark.correctedBy !== null && <CorrectionText note={mark.correctedBy} variant="card" />}
            </div>
            {canCorrect(correct.order, row.event.eventRowId) && (
              <div className="po-card-correct">
                <CorrectButton event={row.event} variant="card" correct={correct} />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

// --- 页面 ---

export interface PlatformOrderPageProps {
  readonly platformOrderRowId: string;
  readonly onNavigate: (to: string) => void;
}

export function PlatformOrderPage({ platformOrderRowId, onNavigate }: PlatformOrderPageProps) {
  const { t } = useLang();
  const [state, setState] = useState<OrderState>(INITIAL_ORDER);
  const seq = useRef(INITIAL_ORDER.seq);
  const codesSeq = useRef(INITIAL_ORDER.codesSeq);
  // 三个操作共用的提交键与得到回答后的一句；重新读取时也留着（读取中不显示这一块）。
  const [held, setHeld] = useState<HeldSubmission>(() => openHeld());
  const [outcome, setOutcome] = useState<HeldOutcome>(NO_HELD_OUTCOME);
  // 清除标记与记已知差异共用的提交键、对话框里填的内容与得到回答后的一句（CORE-TASK-183）。
  const [ops, setOps] = useState<OpsState>(() => openOps());
  const latest = useRef(state);
  const alive = useRef(true);
  // 人工登记带过来的一句：只在同一张订单显示；打开时就从 api/manualEvents.ts 取走，只显示这一次。
  const [registered] = useState(() => peekRegistered(platformOrderRowId));
  // 改正成功带过来的一句（CORE-TASK-186）：同上，只在同一张订单显示，打开时就取走；刷新不再出现。
  const [corrected] = useState(() => peekCorrected(platformOrderRowId));

  useEffect(() => {
    takeRegistered(platformOrderRowId);
    takeCorrected(platformOrderRowId);
  }, [platformOrderRowId]);

  useEffect(() => {
    latest.current = state;
  });

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function readCodes(orderSeq: number, mine: number, order: OrderDetail) {
    void fetchSkusByIds(lineSkuIds(order.lines)).then((result) => {
      setState((current) => codesArrived(current, orderSeq, mine, result));
    });
  }

  // 打开时读一次；换了订单由 App 换 key。
  useEffect(() => {
    const first = INITIAL_ORDER.seq;
    void fetchOrder(platformOrderRowId).then((result) => {
      setState((current) => orderArrived(current, first, result));
      if (result.kind !== "ok" || seq.current !== first) return;
      void fetchSkusByIds(lineSkuIds(result.order.lines)).then((codes) => {
        setState((current) => codesArrived(current, first, INITIAL_ORDER.codesSeq, codes));
      });
    });
  }, [platformOrderRowId]);

  /**
   * 读到订单之后：不是待处理就收起这一块；等着重读的那一句照读到的阶段写出来；放弃过的记已知差异那一行已经记过了就丢掉说明。
   */
  function settleHeld(order: OrderDetail) {
    setHeld((current) => heldAfterReread(current, order));
    setOutcome((current) => settleHeldOutcome(current, order));
    setOps((current) => opsAfterReread(current, order));
  }

  function reload() {
    seq.current += 1;
    codesSeq.current += 1;
    const mine = seq.current;
    const mineCodes = codesSeq.current;
    // 读取中不留旧内容。
    setState(startOrderLoad(mine, mineCodes));
    void fetchOrder(platformOrderRowId).then((result) => {
      if (!alive.current) return;
      setState((current) => orderArrived(current, mine, result));
      if (result.kind !== "ok" || seq.current !== mine) return;
      settleHeld(result.order);
      readCodes(mine, mineCodes, result.order);
    });
  }

  /** 操作之后、结果未知时重新读取订单：读到之前照旧显示，编码读到之前也照旧。 */
  function refresh() {
    seq.current += 1;
    codesSeq.current += 1;
    const mine = seq.current;
    const mineCodes = codesSeq.current;
    setState((current) => ({ ...current, seq: mine }));
    void fetchOrder(platformOrderRowId).then((result) => {
      if (!alive.current) return;
      setState((current) => {
        const next = orderArrived(current, mine, result);
        return result.kind === "ok" && next !== current ? { ...next, codesSeq: mineCodes } : next;
      });
      if (result.kind !== "ok" || seq.current !== mine) return;
      settleHeld(result.order);
      readCodes(mine, mineCodes, result.order);
    });
  }

  /** 得到回答之后：用回答里的订单换掉整页（为空时重读），404 换成没有这张订单。 */
  function applyHeld(operation: HeldOperation, answer: Answer) {
    const step = heldStep(operation, answer);
    setOutcome(step.outcome);
    if (step.notFound) {
      seq.current += 1;
      const mine = seq.current;
      setState((current) => ({ ...current, seq: mine, view: { kind: "notFound" } }));
      return;
    }
    const order = step.order;
    if (order !== null) {
      seq.current += 1;
      codesSeq.current += 1;
      const mine = seq.current;
      const mineCodes = codesSeq.current;
      const replaced = orderReplaced(latest.current, mine, mineCodes, order);
      setState(replaced.state);
      setHeld((current) => heldAfterReread(current, order));
      if (replaced.readCodes) readCodes(mine, mineCodes, order);
    }
    if (step.reread) refresh();
  }

  /** 发出一个操作（或同键重发），处理 csrf_failed 与 REQUEST_IN_PROGRESS，直到得出这次的结果。 */
  async function runHeld(operation: HeldOperation) {
    // 清除标记或记已知差异在路上、结果未知时不发。
    if (writesLocked(ops)) return;
    const started = startHeld(held, operation);
    if (started === null) return;
    // 提示在下一次操作时去掉。
    setOutcome(NO_HELD_OUTCOME);
    let current = started;
    setHeld(current);
    for (;;) {
      const key = current.submission.key;
      let answer = await postHeldOperation(platformOrderRowId, operation, key);
      if (!alive.current) return;
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载（第 3.3 节）。
          window.location.reload();
          return;
        }
        if (!alive.current) return;
        if (recovery.kind === "resend") answer = await postHeldOperation(platformOrderRowId, operation, key);
        if (!alive.current) return;
      }
      if (sessionRejection(answer) === "relogin") requestRelogin();
      current = heldAnswered(current, answer);
      setHeld(current);
      if (current.submission.phase === "waiting") {
        await delay((current.submission.retryAfterSeconds ?? 1) * 1000);
        if (!alive.current) return;
        current = resendHeld(current);
        setHeld(current);
        continue;
      }
      applyHeld(operation, answer);
      return;
    }
  }

  function retrySame() {
    if (held.operation !== null) void runHeld(held.operation);
  }

  /** 清除标记或记已知差异：发出（或同键重发），处理 csrf_failed 与 REQUEST_IN_PROGRESS，直到得出这次的结果。 */
  async function sendOps(from: OpsState) {
    let current = from;
    setOps(current);
    for (;;) {
      const sent = current.sent;
      if (sent === null) return;
      const key = current.submission.key;
      let answer = await postOrderOp(platformOrderRowId, sent, key);
      if (!alive.current) return;
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载（第 3.3 节）。
          window.location.reload();
          return;
        }
        if (!alive.current) return;
        if (recovery.kind === "resend") answer = await postOrderOp(platformOrderRowId, sent, key);
        if (!alive.current) return;
      }
      if (sessionRejection(answer) === "relogin") requestRelogin();
      const result = opsAnswered(current, answer);
      current = result.state;
      setOps(current);
      if (current.submission.phase === "waiting") {
        await delay((current.submission.retryAfterSeconds ?? 1) * 1000);
        if (!alive.current) return;
        current = resendOps(current);
        setOps(current);
        continue;
      }
      if (result.notFound) {
        seq.current += 1;
        const mine = seq.current;
        setState((s) => ({ ...s, seq: mine, view: { kind: "notFound" } }));
        return;
      }
      const order = result.order;
      if (order !== null) {
        // 先用回答里的订单换掉整页，再重新读取。
        seq.current += 1;
        codesSeq.current += 1;
        const mine = seq.current;
        const mineCodes = codesSeq.current;
        const replaced = orderReplaced(latest.current, mine, mineCodes, order);
        setState(replaced.state);
        if (replaced.readCodes) readCodes(mine, mineCodes, order);
      }
      if (result.reread) refresh();
      return;
    }
  }

  /** 对话框里点确认，或结果未知时用同一提交重试；内容不合格标在字段下面、不发请求。 */
  function confirmOps() {
    const start = startOps(ops);
    if (start.kind === "blocked") return;
    if (start.kind === "invalid") {
      setOps(start.state);
      return;
    }
    void sendOps(start.state);
  }

  function showOpsDialog(target: OpsTarget) {
    if (writesLocked(ops, heldControls(held).locked)) return;
    setOps((current) => openOpsDialog(current, target));
  }

  function discardOps() {
    // 放弃：解锁、换新键，填的内容留着；重新读取，先看订单变了没有。
    setOps((current) => abandonOps(current));
    refresh();
  }

  /** 只重读编码：订单照样显示。 */
  function retryCodes() {
    const view = state.view;
    if (view.kind !== "ok") return;
    codesSeq.current += 1;
    const mine = codesSeq.current;
    setState((current) => startCodesLoad(current, mine));
    readCodes(state.seq, mine, view.order);
  }

  const back = platformOrdersHref(NO_FILTER);
  const backLink = (
    <a className="back-link" href={back} onClick={navigateOnPlainClick(back, onNavigate)}>
      {t(BACK)}
    </a>
  );

  const view = state.view;
  if (view.kind === "loading") {
    return (
      <>
        {backLink}
        <h1 className="page-title">{t(PLATFORM_ORDERS_TITLE)}</h1>
        <div className="table-card">
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        </div>
      </>
    );
  }
  if (view.kind === "failed") {
    return (
      <>
        {backLink}
        <h1 className="page-title">{t(PLATFORM_ORDERS_TITLE)}</h1>
        <Notice kind="error" title={t(view.text)} requestId={view.requestId} action={{ label: t(RETRY), onClick: reload }} />
      </>
    );
  }
  if (view.kind === "notFound") {
    return (
      <>
        <h1 className="page-title">{t(PLATFORM_ORDERS_TITLE)}</h1>
        <Notice kind="error" title={t(ORDER_NOT_FOUND)} />
        <div className="stock-ops-link">
          <a href={back} onClick={navigateOnPlainClick(back, onNavigate)}>
            {t(BACK)}
          </a>
        </div>
      </>
    );
  }

  const { order, channels } = view;
  const notice = orderNotice(order);
  const rows = eventRows(order.events, order.stage);
  const corrections = eventCorrections(order.events);
  const codes = state.codes;
  // 有能登记的动作、入口启用中才给登记下一步。
  const button = nextButton(order, channels);
  const nextHref = registerNextHref(order.platformOrderRowId);
  // 清除标记或记已知差异在路上、结果未知时，别的写操作（含登记下一步）都不能点。
  const locked = writesLocked(ops, heldControls(held).locked);
  const opsTarget = busyTarget(ops);
  const marks: MarksProps = {
    order,
    locked,
    busyLine: opsTarget?.kind === "mark" ? opsTarget.lineId : null,
    onMark: (lineId) => showOpsDialog({ kind: "mark", lineId }),
  };
  // 有能改正的事件时，标记一块写点那一条的改正（defect 照旧）。
  const panel = flagPanel(order, hasCorrectable(order));
  const correct: CorrectProps = { order, locked: correctLocked(ops, heldControls(held).locked), onNavigate };
  // 序号用这次读到的经过找。
  const correctedShown = corrected === null ? null : correctedView(corrected, order);
  const nextLink =
    button === null ? null : <NextLink button={button} href={nextHref} disabled={locked} onNavigate={onNavigate} />;

  return (
    <>
      {backLink}
      <div className="po-heading-row">
        <div className="sku-heading po-heading">
          <h1 className="page-title po-title">{order.platformOrderId}</h1>
          <StageBadge stage={order.stage} />
        </div>
        {nextLink}
      </div>
      {registered !== null && (
        <RegisteredNoticeBlock
          notice={registered}
          next={
            button === null ? null : <NextLink button={button} href={nextHref} disabled={locked} onNavigate={onNavigate} />
          }
        />
      )}
      {correctedShown !== null && <CorrectedNoticeBlock view={correctedShown} />}
      <HeldOutcomeNotice outcome={outcome} onNavigate={onNavigate} />
      <OpsNotices
        outcome={ops.outcome}
        unknown={opsUnknown(ops)}
        requestId={ops.submission.last?.requestId ?? null}
        onRetrySame={confirmOps}
        onDiscard={discardOps}
      />
      {order.stage === "held" ? (
        <HeldOrderPanel
          order={order}
          held={held}
          onStart={(operation) => void runHeld(operation)}
          onRetrySame={retrySame}
          onReload={refresh}
          onNavigate={onNavigate}
        />
      ) : panel !== null ? (
        <OrderFlagPanel
          panel={panel}
          locked={locked}
          busy={opsTarget?.kind === "clear"}
          onClear={() => showOpsDialog({ kind: "clear" })}
        />
      ) : (
        notice !== null && <OrderNoticeBlock notice={notice} />
      )}
      <OrderFacts order={order} channels={channels} />
      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(ITEMS)}</h2>
        </div>
        {codes.kind === "failed" && (
          <Notice
            kind="warning"
            title={t(CODES_NOT_LOADED)}
            requestId={codes.requestId}
            action={{ label: t(RETRY), onClick: retryCodes }}
          />
        )}
        {order.lines.length === 0 ? (
          <p className="po-hint">{t(NO_LINES)}</p>
        ) : (
          <div className="po-block">
            <LinesTable lines={order.lines} codes={codes} onNavigate={onNavigate} marks={marks} />
            <LineCards lines={order.lines} codes={codes} onNavigate={onNavigate} marks={marks} />
          </div>
        )}
      </section>
      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(HISTORY)}</h2>
        </div>
        {rows.length === 0 ? (
          <p className="po-hint">{t(NO_EVENTS)}</p>
        ) : (
          <>
            <p className="po-hint">{t(OLDEST_FIRST)}</p>
            <div className="po-block">
              <EventsTable rows={rows} marks={corrections} correct={correct} />
              <EventCards rows={rows} marks={corrections} correct={correct} />
            </div>
          </>
        )}
      </section>
      <OpsDialog
        open={ops.dialogOpen}
        target={ops.target}
        value={opsFieldValue(ops)}
        error={opsFieldError(ops)}
        busy={opsBusy(ops)}
        onChange={(value) => setOps((current) => editOpsField(current, value))}
        onConfirm={confirmOps}
        onCancel={() => setOps((current) => closeOpsDialog(current))}
      />
    </>
  );
}
