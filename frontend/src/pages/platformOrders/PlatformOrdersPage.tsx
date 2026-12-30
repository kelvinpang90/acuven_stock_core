// 平台订单列表（/admin/platform-orders；docs/ADMIN_FRONTEND.md 第 2.2 节“平台订单与待处理”一行，第 4.4、4.6、4.7、5.1 节）：
// 全部、待处理、有标记三个标签，下面是平台、阶段、标记三个筛选（放在查询串的 channel_id、stage、attention，换了回第一页），
// 用 Pager 翻页，迟到的回答丢掉。每条写平台订单号（链到详情）、平台、阶段、标记、待发货时间与更新时间；桌面是表格，
// 手机每条一张卡片（不左右滑），由 styles.css 的媒体查询切换。右上角是人工登记，一张订单都没有时另给去人工登记（CORE-TASK-142）。
// 判断、解析与迟到的回答都在 api/platformOrders.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-counts-orders/ 的 PlatformOrders、PlatformOrdersPhone 与 PlatformOrderStates 里视图与读取的几格。

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { channelName, channelOptionText, type PlatformChannel } from "../../api/listings";
import { GO_REGISTER, registerHref } from "../../api/manualEvents";
import {
  ANY_ATTENTION,
  ATTENTION_FLAGS,
  INITIAL_ORDERS,
  STAGES,
  TABS,
  attentionOption,
  currentTab,
  emptyListText,
  fetchOrdersPage,
  flagFilterName,
  flagView,
  hasFilter,
  ordersArrived,
  platformOrderHref,
  platformOrdersHref,
  readQuery,
  stageLabel,
  stageOption,
  startOrdersLoad,
  tabFilter,
  type OrderFilter,
  type OrderSummary,
  type OrdersState,
} from "../../api/platformOrders";
import { Notice, TimeText } from "../../components/display";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { MYT_LABEL } from "../../lib/time";
import { navigateOnPlainClick } from "../catalog/SkuPage";

export const PLATFORM_ORDERS_TITLE: Text = { zh: "平台订单", en: "Platform orders" };

const INTRO: Text = {
  zh: "两个平台来的订单，最新的在最上面。“待处理”的还没扣库存，要先处理。",
  en: "Orders from both platforms, newest first. “Held” orders have not taken stock yet. Handle them first.",
};
const REGISTER: Text = { zh: "人工登记", en: "Manual entry" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const ALL_PLATFORMS: Text = { zh: "全部平台", en: "All platforms" };
const STAGE: Text = { zh: "阶段", en: "Stage" };
const ALL_STAGES: Text = { zh: "全部阶段", en: "All stages" };
const FLAG: Text = { zh: "标记", en: "Attention flag" };
const ANY: Text = { zh: "不限", en: "Any" };
const FLAGGED: Text = { zh: "有标记", en: "Flagged" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const COL_ORDER: Text = { zh: "平台订单号", en: "Platform order ID" };
const COL_READY: Text = { zh: "待发货时间", en: "Ready to ship" };
const COL_UPDATED: Text = { zh: "更新时间", en: "Updated" };
const DASH = "—";

function withMyt(label: Text): Text {
  return { zh: `${label.zh}${MYT_LABEL.zh}`, en: `${label.en}${MYT_LABEL.en}` };
}

interface NavigateProps {
  readonly onNavigate: (to: string) => void;
}

/** 阶段的标签。 */
export function StageBadge({ stage }: { readonly stage: string }) {
  const { t } = useLang();
  const label = stageLabel(stage);
  return <span className={`badge badge-${label.tone}`}>{t(label.text)}</span>;
}

/** 标记：名字（红字）加原码；没有标记写减号。列表、详情与经过同一套。 */
export function FlagText({ order }: { readonly order: OrderSummary }) {
  const { t } = useLang();
  if (order.attention === null) return <span className="catalog-muted">{DASH}</span>;
  const view = flagView(order.attention, order.attentionCode, order.stage);
  return (
    <span className="po-flag">
      {view.name !== null && <span className="po-flag-name">{t(view.name)}</span>}
      {view.codes.map((code) => (
        <span key={code} className="po-code">
          {code}
        </span>
      ))}
    </span>
  );
}

function OptionalTime({ value }: { readonly value: string | null }) {
  return value === null ? <span className="catalog-muted">{DASH}</span> : <TimeText value={value} />;
}

interface RowsProps extends NavigateProps {
  readonly orders: readonly OrderSummary[];
  readonly channels: readonly PlatformChannel[];
}

function OrderLink({ order, onNavigate, className }: NavigateProps & { readonly order: OrderSummary; readonly className: string }) {
  const href = platformOrderHref(order.platformOrderRowId);
  return (
    <a className={className} href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
      {order.platformOrderId}
    </a>
  );
}

function OrderTable({ orders, channels, onNavigate }: RowsProps) {
  const { t } = useLang();
  return (
    <div className="table-scroll po-table-scroll">
      <table className="sku-table po-table">
        <caption className="visually-hidden">{t(PLATFORM_ORDERS_TITLE)}</caption>
        <thead>
          <tr>
            <th scope="col">{t(COL_ORDER)}</th>
            <th scope="col">{t(PLATFORM)}</th>
            <th scope="col">{t(STAGE)}</th>
            <th scope="col">{t(FLAG)}</th>
            <th scope="col">{t(withMyt(COL_READY))}</th>
            <th scope="col">{t(withMyt(COL_UPDATED))}</th>
          </tr>
        </thead>
        {orders.length > 0 && (
          <tbody>
            {orders.map((order) => (
              <tr key={order.platformOrderRowId}>
                <th scope="row">
                  <OrderLink order={order} onNavigate={onNavigate} className="po-order-link" />
                </th>
                <td>{t(channelName(channels, order.channelId))}</td>
                <td>
                  <StageBadge stage={order.stage} />
                </td>
                <td>
                  <FlagText order={order} />
                </td>
                <td>
                  <OptionalTime value={order.readyAt} />
                </td>
                <td>
                  <TimeText value={order.updatedAt} />
                </td>
              </tr>
            ))}
          </tbody>
        )}
      </table>
    </div>
  );
}

/** 手机：每条一张卡片，不左右滑。 */
function OrderCards({ orders, channels, onNavigate }: RowsProps) {
  const { t } = useLang();
  return (
    <ul className="po-cards">
      {orders.map((order) => (
        <li key={order.platformOrderRowId} className="po-card">
          <div className="po-card-head">
            <b className="po-card-title">
              <OrderLink order={order} onNavigate={onNavigate} className="po-order-link" />
            </b>
            <StageBadge stage={order.stage} />
          </div>
          <div className="po-card-sub">{t(channelName(channels, order.channelId))}</div>
          <dl className="po-card-grid">
            {order.attention !== null && (
              <div>
                <dt>{t(FLAG)}</dt>
                <dd>
                  <FlagText order={order} />
                </dd>
              </div>
            )}
            {order.readyAt !== null && (
              <div>
                <dt>{t(withMyt(COL_READY))}</dt>
                <dd>
                  <TimeText value={order.readyAt} />
                </dd>
              </div>
            )}
            <div>
              <dt>{t(withMyt(COL_UPDATED))}</dt>
              <dd>
                <TimeText value={order.updatedAt} />
              </dd>
            </div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

interface ListProps extends NavigateProps {
  readonly filter: OrderFilter;
  /** 读到的平台入口交给筛选的下拉。 */
  readonly onChannels: (channels: readonly PlatformChannel[]) => void;
}

/** 换了筛选由页面换一个 key：回到第一页，状态重新开始。 */
function OrderList({ filter, onChannels, onNavigate }: ListProps) {
  const { t } = useLang();
  const [state, setState] = useState<OrdersState>(INITIAL_ORDERS);
  const seq = useRef(INITIAL_ORDERS.seq);

  // 打开时读第一页；换筛选由页面换 key，这几项在这个组件里不会变。
  const { channelId, stage, attention } = filter;
  useEffect(() => {
    const opened: OrderFilter = { channelId, stage, attention };
    const first = INITIAL_ORDERS.seq;
    void fetchOrdersPage(opened, null).then((result) => {
      setState((current) => ordersArrived(current, first, result));
      if (result.kind === "ok" && seq.current === first) onChannels(result.channels);
    });
  }, [channelId, stage, attention, onChannels]);

  function load(pager: PagerState) {
    seq.current += 1;
    const mine = seq.current;
    // 读取中（含翻页）不留旧内容。
    setState(startOrdersLoad(pager, mine));
    void fetchOrdersPage(filter, currentAfter(pager)).then((result) => {
      setState((current) => ordersArrived(current, mine, result));
      if (result.kind === "ok" && seq.current === mine) onChannels(result.channels);
    });
  }

  const view = state.view;
  if (view.kind === "failed") {
    return (
      <Notice
        kind="error"
        title={t(view.text)}
        requestId={view.requestId}
        action={{ label: t(RETRY), onClick: () => load(state.pager) }}
      />
    );
  }
  const loading = view.kind === "loading";
  const orders = view.kind === "ok" ? view.orders : [];
  const channels = view.kind === "ok" ? view.channels : [];
  let message: ReactNode = null;
  if (loading) {
    message = (
      <div className="table-message" role="status">
        {t(LOADING)}
      </div>
    );
  } else if (orders.length === 0) {
    // 一张订单都没有（不带筛选）时另给去人工登记。
    const register = registerHref();
    message = (
      <div className="table-message">
        {t(emptyListText(filter))}
        {!hasFilter(filter) && (
          <a href={register} onClick={navigateOnPlainClick(register, onNavigate)}>
            {t(GO_REGISTER)}
          </a>
        )}
      </div>
    );
  }
  return (
    <div className="table-card po-frame">
      <OrderTable orders={orders} channels={channels} onNavigate={onNavigate} />
      {orders.length > 0 && <OrderCards orders={orders} channels={channels} onNavigate={onNavigate} />}
      {message}
      <Pager
        pager={state.pager}
        disabled={loading}
        onPrev={() => load(goPrev(state.pager))}
        onNext={() => load(goNext(state.pager))}
      />
    </div>
  );
}

// --- 标签与筛选 ---

function Tabs({ filter, onNavigate }: NavigateProps & { readonly filter: OrderFilter }) {
  const { t } = useLang();
  const current = currentTab(filter);
  return (
    <nav className="audit-tabs po-tabs" aria-label={t(PLATFORM_ORDERS_TITLE)}>
      {TABS.map(({ tab, label }) => {
        const href = platformOrdersHref(tabFilter(filter, tab));
        return (
          <a
            key={tab}
            className="audit-tab"
            href={href}
            aria-current={tab === current ? "page" : undefined}
            onClick={navigateOnPlainClick(href, onNavigate)}
          >
            {t(label)}
          </a>
        );
      })}
    </nav>
  );
}

interface FiltersProps extends NavigateProps {
  readonly filter: OrderFilter;
  readonly channels: readonly PlatformChannel[];
}

function Filters({ filter, channels, onNavigate }: FiltersProps) {
  const { t } = useLang();
  const id = useId();
  const channelSelect = `${id}-channel`;
  const stageSelect = `${id}-stage`;
  const flagSelect = `${id}-flag`;
  const knownChannel = filter.channelId === null || channels.some((c) => c.channelId === filter.channelId);

  return (
    <div className="po-filters" role="search">
      <div className="listing-filter po-filter">
        <label htmlFor={channelSelect}>{t(PLATFORM)}</label>
        <select
          id={channelSelect}
          value={filter.channelId ?? ""}
          onChange={(event) => onNavigate(platformOrdersHref({ ...filter, channelId: event.target.value || null }))}
        >
          <option value="">{t(ALL_PLATFORMS)}</option>
          {/* 列本池全部 platform 入口，含停用的；还没读到入口时先列网址里的 ID。 */}
          {!knownChannel && filter.channelId !== null && <option value={filter.channelId}>{filter.channelId}</option>}
          {channels.map((channel) => (
            <option key={channel.channelId} value={channel.channelId}>
              {t(channelOptionText(channel))}
            </option>
          ))}
        </select>
      </div>
      <div className="listing-filter po-filter">
        <label htmlFor={stageSelect}>{t(STAGE)}</label>
        <select
          id={stageSelect}
          value={filter.stage ?? ""}
          onChange={(event) => onNavigate(platformOrdersHref({ ...filter, stage: stageOption(event.target.value) }))}
        >
          <option value="">{t(ALL_STAGES)}</option>
          {STAGES.map((stage) => (
            <option key={stage} value={stage}>
              {t(stageLabel(stage).text)}
            </option>
          ))}
        </select>
      </div>
      <div className="listing-filter po-filter">
        <label htmlFor={flagSelect}>{t(FLAG)}</label>
        <select
          id={flagSelect}
          value={filter.attention ?? ""}
          onChange={(event) =>
            onNavigate(platformOrdersHref({ ...filter, attention: attentionOption(event.target.value) }))
          }
        >
          {/* 接口没有“没有标记”，不列这一项。 */}
          <option value="">{t(ANY)}</option>
          <option value={ANY_ATTENTION}>{t(FLAGGED)}</option>
          {ATTENTION_FLAGS.map((flag) => (
            <option key={flag} value={flag}>
              {t(flagFilterName(flag))}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

// --- 页面 ---

export interface PlatformOrdersPageProps {
  /** 地址栏的查询串：筛选。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

export function PlatformOrdersPage({ search, onNavigate }: PlatformOrdersPageProps) {
  const { t } = useLang();
  const filter = readQuery(search);
  const [channels, setChannels] = useState<readonly PlatformChannel[]>([]);
  const register = registerHref();

  return (
    <>
      <div className="page-head po-head">
        <h1 className="page-title">{t(PLATFORM_ORDERS_TITLE)}</h1>
        <a className="btn btn-primary po-register" href={register} onClick={navigateOnPlainClick(register, onNavigate)}>
          {t(REGISTER)}
        </a>
      </div>
      <p className="po-intro">{t(INTRO)}</p>
      <Tabs filter={filter} onNavigate={onNavigate} />
      <Filters filter={filter} channels={channels} onNavigate={onNavigate} />
      {/* 换了筛选换一个 key：回到第一页，重新读。 */}
      <OrderList key={platformOrdersHref(filter)} filter={filter} onChannels={setChannels} onNavigate={onNavigate} />
    </>
  );
}
