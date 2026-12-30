// 一张平台订单（/admin/platform-orders/{platform_order_row_id}；docs/ADMIN_FRONTEND.md 第 2.2 节“平台订单与待处理”一行，
// 第 4.4、4.7、5 节）：标题是平台订单号与阶段；待处理的上面写还没扣库存与原因（处理的按钮由 CORE-TASK-178 加），不是待处理
// 而有标记的写标记名称、照卖家后台核对经过与标记留作记录。下面三块：订单、买了什么（SKU 编码按 ids 读，没读到先写 ID）、
// 经过（照接口给的顺序，最早的在最上面）。桌面是表格，手机每行、每条一张卡片。登记下一步由 CORE-TASK-180 加。
// 判断、解析与每条的内容都在 api/platformOrders.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-counts-orders/ 的 PlatformOrder、PlatformOrderPhone、PlatformOrderHeld、PlatformOrderHeldPhone
// （除按钮与这张单要处理一块）与 PlatformOrderStates 里标记、平台自动更新的单与读取的几格。

import { useEffect, useRef, useState, type ReactNode } from "react";

import { CODES_NOT_LOADED, channelName, fetchSkusByIds, type PlatformChannel } from "../../api/listings";
import {
  INITIAL_ORDER,
  KNOWN_DISCREPANCY,
  NOT_LINKED,
  NO_FILTER,
  ORDER_NOT_FOUND,
  codesArrived,
  eventRows,
  fetchOrder,
  lineSkuCell,
  lineSkuIds,
  modelText,
  orderArrived,
  orderNotice,
  platformOrdersHref,
  startCodesLoad,
  startOrderLoad,
  type CodesView,
  type EventContent,
  type EventRow,
  type OrderDetail,
  type OrderLine,
  type OrderNotice,
  type OrderState,
} from "../../api/platformOrders";
import { Notice, TimeText } from "../../components/display";
import { useLang, type Text } from "../../lib/lang";
import { MYT_LABEL } from "../../lib/time";
import { navigateOnPlainClick } from "../catalog/SkuPage";
import { PLATFORM_ORDERS_TITLE, StageBadge } from "./PlatformOrdersPage";

export const PLATFORM_ORDER_TITLE: Text = { zh: "平台订单", en: "Platform order" };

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

function DiscrepancyBadge({ line }: { readonly line: OrderLine }) {
  const { t } = useLang();
  // 接口不给已知差异的说明文字，只标出来。
  return line.knownDiscrepancy ? <span className="badge badge-info">{t(KNOWN_DISCREPANCY)}</span> : null;
}

function LinesTable({ lines, codes, onNavigate }: LinesProps) {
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
                <td>
                  <DiscrepancyBadge line={line} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function LineCards({ lines, codes, onNavigate }: LinesProps) {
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
          <DiscrepancyBadge line={line} />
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

function EventsTable({ rows }: { readonly rows: readonly EventRow[] }) {
  const { t } = useLang();
  return (
    <div className="table-card po-lines-table-card">
      <div className="table-scroll">
        <table className="sku-table po-detail-table po-events-table">
          <thead>
            <tr>
              <th scope="col">{t(withMyt(RECEIVED))}</th>
              <th scope="col">{t(EVENT)}</th>
              <th scope="col">{t(SOURCE)}</th>
              <th scope="col">{t(RESULT)}</th>
              <th scope="col">{t(DETAILS)}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.event.eventRowId}>
                <th scope="row" className="nowrap">
                  <TimeText value={row.event.receivedAt} />
                </th>
                <td className="nowrap">
                  <b>{t(row.action)}</b>
                </td>
                <td className="nowrap">{t(row.source)}</td>
                <td className="nowrap">
                  <ResultBadge row={row} />
                </td>
                <td className="po-event-details">
                  <EventDetails row={row} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function EventCards({ rows }: { readonly rows: readonly EventRow[] }) {
  const { t } = useLang();
  return (
    <ul className="po-cards po-detail-cards">
      {rows.map((row) => (
        <li key={row.event.eventRowId} className="po-card">
          <div className="po-card-head">
            <b className="po-card-title">{t(row.action)}</b>
            <ResultBadge row={row} />
          </div>
          <div className="po-card-sub">
            <TimeText value={row.event.receivedAt} />
            {` · ${t(row.source)}`}
          </div>
          <div className="po-event-details po-card-details">
            <EventDetails row={row} />
          </div>
        </li>
      ))}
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

  function reload() {
    seq.current += 1;
    codesSeq.current += 1;
    const mine = seq.current;
    const mineCodes = codesSeq.current;
    // 读取中不留旧内容。
    setState(startOrderLoad(mine, mineCodes));
    void fetchOrder(platformOrderRowId).then((result) => {
      setState((current) => orderArrived(current, mine, result));
      if (result.kind === "ok" && seq.current === mine) readCodes(mine, mineCodes, result.order);
    });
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
  const codes = state.codes;

  return (
    <>
      {backLink}
      <div className="sku-heading po-heading">
        <h1 className="page-title po-title">{order.platformOrderId}</h1>
        <StageBadge stage={order.stage} />
      </div>
      {notice !== null && <OrderNoticeBlock notice={notice} />}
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
            <LinesTable lines={order.lines} codes={codes} onNavigate={onNavigate} />
            <LineCards lines={order.lines} codes={codes} onNavigate={onNavigate} />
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
              <EventsTable rows={rows} />
              <EventCards rows={rows} />
            </div>
          </>
        )}
      </section>
    </>
  );
}
