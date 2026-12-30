// 人工登记的复核（docs/ADMIN_FRONTEND.md 第 2.4、4.3 节）：与表单同一个网址，换掉表单显示；只读，写平台、订单号、动作、
// 发生时间与各行，几行共几件；提交登记、返回修改、作废。被拒留在这里，内容不丢；结果未知只许同键重试，返回修改与作废都不显示，
// 另给去平台订单看有没有登记上（这个链接离开时不问）。判断都在 api/manualEvents.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-counts-orders/ 的 RegisterReview、RegisterReviewPhone 与 RegisterStates 里被拒、提交中与结果未知的几格。

import type { MouseEvent } from "react";

import { channelName, type PlatformChannel } from "../../api/listings";
import {
  CHECK_ORDERS_LINK,
  ORDERS_LINK,
  REGISTER_UNKNOWN,
  ordersListHref,
  reviewControls,
  reviewModel,
  reviewTime,
  totalsText,
  type Prepared,
  type RegisterState,
  type ReviewLine,
} from "../../api/manualEvents";
import { NOT_LINKED, actionLabel } from "../../api/platformOrders";
import { Notice } from "../../components/display";
import { RETRY_SAME } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { MYT_LABEL } from "../../lib/time";
import { navigateOnPlainClick } from "../catalog/SkuPage";

export const REVIEW_TITLE: Text = { zh: "复核后提交", en: "Review and submit" };

const INTRO: Text = {
  zh: "和卖家后台对一遍。提交后不能撤回。",
  en: "Check it against the seller center. It cannot be taken back after you submit.",
};
const CONTENT: Text = { zh: "将要登记的内容", en: "What will be entered" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const ORDER_ID: Text = { zh: "平台订单号", en: "Platform order ID" };
const EVENT: Text = { zh: "动作", en: "Event" };
const TIME: Text = { zh: "平台上的发生时间", en: "Time on the platform" };
const LINE_ID: Text = { zh: "平台行 ID", en: "Platform line ID" };
const SKU: Text = { zh: "SKU", en: "SKU" };
const ITEM_ID: Text = { zh: "平台商品 ID", en: "Platform item ID" };
const MODEL_ID: Text = { zh: "规格 ID", en: "Variation ID" };
const QUANTITY: Text = { zh: "件数", en: "Quantity" };
const SUBMIT: Text = { zh: "提交登记", en: "Submit entry" };
const SUBMIT_AGAIN: Text = { zh: "再提交一次", en: "Submit again" };
const SUBMITTING: Text = { zh: "提交中…", en: "Submitting…" };
const BACK: Text = { zh: "返回修改", en: "Back to edit" };
const DISCARD: Text = { zh: "作废", en: "Discard entry" };

function units(n: number): Text {
  return { zh: `${String(n)} 件`, en: n === 1 ? "1 unit" : `${String(n)} units` };
}

function SkuCell({ line }: { readonly line: ReviewLine }) {
  const { t } = useLang();
  if (line.sku === null) return <span className="po-not-linked">{t(NOT_LINKED)}</span>;
  return (
    <>
      {line.sku.label}
      {line.sku.name !== null && <span className="po-sub">{line.sku.name}</span>}
    </>
  );
}

function LinesTable({ lines }: { readonly lines: readonly ReviewLine[] }) {
  const { t } = useLang();
  return (
    <div className="table-card po-lines-table-card">
      <div className="table-scroll">
        <table className="sku-table po-detail-table">
          <thead>
            <tr>
              <th scope="col">{t(LINE_ID)}</th>
              <th scope="col">{t(SKU)}</th>
              <th scope="col">{t(ITEM_ID)}</th>
              <th scope="col">{t(MODEL_ID)}</th>
              <th scope="col" className="num">
                {t(QUANTITY)}
              </th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => (
              <tr key={line.lineId}>
                <th scope="row" className="sku-id">
                  {line.lineId}
                </th>
                <td>
                  <SkuCell line={line} />
                </td>
                <td className="sku-id">{line.itemId}</td>
                <td className="sku-id">{t(reviewModel(line.modelId))}</td>
                <td className="num po-strong">{line.quantity}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 手机：每行一张卡片。 */
function LineCards({ lines }: { readonly lines: readonly ReviewLine[] }) {
  const { t } = useLang();
  return (
    <ul className="po-cards po-detail-cards">
      {lines.map((line) => (
        <li key={line.lineId} className="po-card">
          <div className="po-card-head">
            <b className="po-card-title">
              {line.sku === null ? <span className="po-not-linked">{t(NOT_LINKED)}</span> : line.sku.label}
            </b>
            <span className="po-card-qty">{t(units(line.quantity))}</span>
          </div>
          {line.sku !== null && line.sku.name !== null && <div className="po-card-sub">{line.sku.name}</div>}
          <dl className="po-card-grid register-card-grid">
            <div>
              <dt>{t(LINE_ID)}</dt>
              <dd className="sku-id">{line.lineId}</dd>
            </div>
            <div>
              <dt>{t(ITEM_ID)}</dt>
              <dd className="sku-id">{line.itemId}</dd>
            </div>
            <div>
              <dt>{t(MODEL_ID)}</dt>
              <dd className="sku-id">{t(reviewModel(line.modelId))}</dd>
            </div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

function Facts({ prepared, channels }: { readonly prepared: Prepared; readonly channels: readonly PlatformChannel[] }) {
  const { t } = useLang();
  const { body } = prepared;
  return (
    <dl className="po-facts">
      <div>
        <dt>{t(PLATFORM)}</dt>
        <dd>{t(channelName(channels, body.channel_id))}</dd>
      </div>
      <div>
        <dt>{t(ORDER_ID)}</dt>
        <dd>
          <b>{body.platform_order_id}</b>
        </dd>
      </div>
      <div>
        <dt>{t(EVENT)}</dt>
        <dd>
          <b>{t(actionLabel(body.action))}</b>
        </dd>
      </div>
      <div>
        <dt>
          {t(TIME)}
          {t(MYT_LABEL)}
        </dt>
        <dd>{t(reviewTime(body))}</dd>
      </div>
    </dl>
  );
}

export interface RegisterReviewProps {
  readonly state: RegisterState;
  readonly channels: readonly PlatformChannel[];
  /** 提交（结果未知时同键重试）。 */
  readonly onSubmit: () => void;
  readonly onBack: () => void;
  /** 点作废：页面先弹对话框。 */
  readonly onDiscard: () => void;
  /** 去平台订单：被拒时照常问要不要离开。 */
  readonly onNavigate: (to: string) => void;
  /** 结果未知时去平台订单看有没有登记上：不问。 */
  readonly onCheckOrders: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
}

export function RegisterReview({ state, channels, onSubmit, onBack, onDiscard, onNavigate, onCheckOrders }: RegisterReviewProps) {
  const { t } = useLang();
  const prepared = state.prepared;
  if (prepared === null) return null;
  const controls = reviewControls(state);
  const rejection = state.rejection;
  const ordersHref = ordersListHref();
  const label = controls.busy ? SUBMITTING : controls.unknown ? RETRY_SAME : rejection?.resubmit === true ? SUBMIT_AGAIN : SUBMIT;

  return (
    <>
      <h1 className="page-title">{t(REVIEW_TITLE)}</h1>
      <p className="po-intro">{t(INTRO)}</p>
      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(CONTENT)}</h2>
        </div>
        <Facts prepared={prepared} channels={channels} />
        {prepared.lines.length > 0 && (
          <>
            <div className="po-block">
              <LinesTable lines={prepared.lines} />
              <LineCards lines={prepared.lines} />
            </div>
            <p className="register-totals">{t(totalsText(prepared.lines))}</p>
          </>
        )}
        {controls.unknown && (
          <Notice
            kind="warning"
            title={t(REGISTER_UNKNOWN.title)}
            detail={t(REGISTER_UNKNOWN.detail)}
            requestId={state.submission.last?.requestId ?? null}
          />
        )}
        {!controls.unknown && rejection !== null && (
          <Notice
            kind={rejection.tone}
            title={t(rejection.title)}
            detail={rejection.detail === null ? undefined : t(rejection.detail)}
            requestId={rejection.requestId}
          />
        )}
        <div className="button-row register-buttons">
          <button type="button" className="btn btn-primary" disabled={controls.busy} onClick={onSubmit}>
            {t(label)}
          </button>
          {controls.back !== "hidden" && (
            <button type="button" className="btn" disabled={controls.back === "disabled"} onClick={onBack}>
              {t(BACK)}
            </button>
          )}
          {controls.discard && (
            <button type="button" className="btn-link register-discard" onClick={onDiscard}>
              {t(DISCARD)}
            </button>
          )}
        </div>
        {controls.unknown && (
          <div className="stock-ops-link">
            <a href={ordersHref} onClick={(event) => onCheckOrders(event, ordersHref)}>
              {t(CHECK_ORDERS_LINK)}
            </a>
          </div>
        )}
        {!controls.unknown && rejection?.ordersLink === true && (
          <div className="stock-ops-link">
            <a href={ordersHref} onClick={navigateOnPlainClick(ordersHref, onNavigate)}>
              {t(ORDERS_LINK)}
            </a>
          </div>
        )}
      </section>
    </>
  );
}
