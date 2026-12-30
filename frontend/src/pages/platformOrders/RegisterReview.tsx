// 人工登记的复核（docs/ADMIN_FRONTEND.md 第 2.4、4.3 节）：与表单同一个网址，换掉表单显示；只读，写平台、订单号、动作、
// 发生时间与各行，几行共几件；取消、交运与退货验收另写订单现在、单据 ID 或平台没有给 ID 与各行件数。提交登记、返回修改、作废。
// 被拒留在这里，内容不丢；POSSIBLE_DUPLICATE 列出已登记的那几次与平台上的发生时间，勾了已核对、不是重复才能仍然登记。
// 结果未知只许同键重试，返回修改与作废都不显示，另给去平台订单看有没有登记上（这个链接离开时不问）。
// 登记下一步（CORE-TASK-180）用同一个复核；被拒时另给重新读取订单，并写明填的内容会清空。
// 判断都在 api/manualEvents.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-counts-orders/ 的 RegisterReview、RegisterReviewPhone 与 RegisterStates 里可能重复、被拒、提交中
// 与结果未知的几格。

import type { MouseEvent } from "react";

import { channelName, type PlatformChannel } from "../../api/listings";
import {
  CHECK_ORDERS_LINK,
  ORDERS_LINK,
  REGISTER_UNKNOWN,
  RELOAD_CLEARS,
  docTotalsText,
  duplicateBlocked,
  ordersListHref,
  reviewControls,
  reviewModel,
  reviewTime,
  totalsText,
  type DocReview,
  type DocReviewLine,
  type DuplicateEvent,
  type Prepared,
  type RegisterState,
  type ReviewLine,
} from "../../api/manualEvents";
import { NOT_LINKED, RELOAD_ORDER, actionLabel } from "../../api/platformOrders";
import { Notice, TimeText } from "../../components/display";
import { RETRY_SAME } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { MYT_LABEL } from "../../lib/time";
import { navigateOnPlainClick } from "../catalog/SkuPage";
import {
  CANCELLED_TOTAL,
  CANCEL_QUANTITY,
  CANCEL_SCOPES,
  CANCEL_SCOPE_LEGEND,
  CANCEL_STAGES,
  CANCEL_STAGE_LEGEND,
  DOCUMENT_ID_LABELS,
  NO_PLATFORM_ID,
  PACKAGE_QUANTITY,
  SELLABLE,
  UNSELLABLE,
} from "./DocumentFields";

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
const SUBMIT_ANYWAY: Text = { zh: "仍然登记", en: "Enter anyway" };
const EARLIER_ENTRY: Text = { zh: "已登记的那次", en: "Earlier entry" };
const NOT_DUPLICATE: Text = { zh: "已核对，不是重复", en: "Checked, not a duplicate" };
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

type DocCount = Exclude<keyof DocReviewLine, "lineId">;

/** 取消、交运与退货验收各行的件数栏，照表单的顺序。 */
function docColumns(doc: DocReview): readonly { readonly key: DocCount; readonly label: Text }[] {
  if (doc.action === "shipped") return [{ key: "quantity", label: PACKAGE_QUANTITY }];
  if (doc.action === "return_received") {
    return [
      { key: "sellable", label: SELLABLE },
      { key: "unsellable", label: UNSELLABLE },
    ];
  }
  if (doc.cancelStage === "notDeducted") return [{ key: "cancelledTotal", label: CANCELLED_TOTAL }];
  return [
    { key: "quantity", label: CANCEL_QUANTITY },
    { key: "cancelledTotal", label: CANCELLED_TOTAL },
  ];
}

function DocLinesTable({ doc }: { readonly doc: DocReview }) {
  const { t } = useLang();
  const columns = docColumns(doc);
  return (
    <div className="table-card po-lines-table-card">
      <div className="table-scroll">
        <table className="sku-table po-detail-table">
          <thead>
            <tr>
              <th scope="col">{t(LINE_ID)}</th>
              {columns.map((column) => (
                <th key={column.key} scope="col" className="num">
                  {t(column.label)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {doc.lines.map((line) => (
              <tr key={line.lineId}>
                <th scope="row" className="sku-id">
                  {line.lineId}
                </th>
                {columns.map((column) => (
                  <td key={column.key} className="num po-strong">
                    {line[column.key]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 手机：每行一张卡片。 */
function DocLineCards({ doc }: { readonly doc: DocReview }) {
  const { t } = useLang();
  const columns = docColumns(doc);
  return (
    <ul className="po-cards po-detail-cards">
      {doc.lines.map((line) => (
        <li key={line.lineId} className="po-card">
          <div className="po-card-head">
            <b className="po-card-title">
              {t(LINE_ID)} <span className="sku-id">{line.lineId}</span>
            </b>
          </div>
          <dl className="po-card-grid register-card-grid">
            {columns.map((column) => (
              <div key={column.key}>
                <dt>{t(column.label)}</dt>
                <dd className="po-strong">{line[column.key]}</dd>
              </div>
            ))}
          </dl>
        </li>
      ))}
    </ul>
  );
}

/** 订单现在、取消多少与单据 ID（或平台没有给 ID）。 */
function DocFacts({ doc }: { readonly doc: DocReview }) {
  const { t } = useLang();
  return (
    <>
      {doc.cancelStage !== null && (
        <div>
          <dt>{t(CANCEL_STAGE_LEGEND)}</dt>
          <dd>{t(CANCEL_STAGES[doc.cancelStage].name)}</dd>
        </div>
      )}
      {doc.cancelScope !== null && (
        <div>
          <dt>{t(CANCEL_SCOPE_LEGEND)}</dt>
          <dd>{t(CANCEL_SCOPES[doc.cancelScope])}</dd>
        </div>
      )}
      {doc.hasDocumentId && (
        <div>
          <dt>{t(DOCUMENT_ID_LABELS[doc.action])}</dt>
          <dd>{doc.documentId === null ? t(NO_PLATFORM_ID) : <b>{doc.documentId}</b>}</dd>
        </div>
      )}
    </>
  );
}

/** POSSIBLE_DUPLICATE：已登记的那几次与平台上的发生时间，勾了已核对才能仍然登记。 */
function DuplicateCheck({
  action,
  events,
  checked,
  disabled,
  onCheck,
}: {
  readonly action: string;
  readonly events: readonly DuplicateEvent[];
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onCheck: (checked: boolean) => void;
}) {
  const { t } = useLang();
  return (
    <>
      {events.length > 0 && (
        <div className="table-card po-lines-table-card">
          <div className="table-scroll">
            <table className="sku-table po-detail-table">
              <thead>
                <tr>
                  <th scope="col">{t(EARLIER_ENTRY)}</th>
                  <th scope="col">
                    {t(TIME)}
                    {t(MYT_LABEL)}
                  </th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => (
                  <tr key={event.eventRowId}>
                    <th scope="row">{t(actionLabel(action))}</th>
                    <td>
                      <TimeText value={event.platformTime} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <label className="register-check">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onCheck(event.target.checked)}
        />
        <span>{t(NOT_DUPLICATE)}</span>
      </label>
    </>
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
      {prepared.doc !== null && <DocFacts doc={prepared.doc} />}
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
  /** 勾或不勾已核对、不是重复。 */
  readonly onCheckDuplicate: (checked: boolean) => void;
  /** 去平台订单：被拒时照常问要不要离开。 */
  readonly onNavigate: (to: string) => void;
  /** 结果未知时去平台订单看有没有登记上：不问。 */
  readonly onCheckOrders: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
  /** 从订单详情进来（CORE-TASK-180）：被拒时另给重新读取订单（填的内容会清空）。不给时不显示。 */
  readonly onReload?: (() => void) | undefined;
}

export function RegisterReview({
  state,
  channels,
  onSubmit,
  onBack,
  onDiscard,
  onCheckDuplicate,
  onNavigate,
  onCheckOrders,
  onReload,
}: RegisterReviewProps) {
  const { t } = useLang();
  const prepared = state.prepared;
  if (prepared === null) return null;
  const controls = reviewControls(state);
  const rejection = state.rejection;
  const ordersHref = ordersListHref();
  const duplicate = state.duplicate;
  const label = controls.busy
    ? SUBMITTING
    : controls.unknown
      ? RETRY_SAME
      : duplicate !== null
        ? SUBMIT_ANYWAY
        : rejection?.resubmit === true
          ? SUBMIT_AGAIN
          : SUBMIT;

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
        {prepared.doc !== null && (
          <>
            {prepared.doc.lines.length > 0 && (
              <div className="po-block">
                <DocLinesTable doc={prepared.doc} />
                <DocLineCards doc={prepared.doc} />
              </div>
            )}
            <p className="register-totals">{t(docTotalsText(prepared.doc))}</p>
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
        {!controls.unknown && duplicate !== null && (
          <DuplicateCheck
            action={prepared.body.action}
            events={duplicate}
            checked={state.duplicateChecked}
            disabled={controls.busy}
            onCheck={onCheckDuplicate}
          />
        )}
        <div className="button-row register-buttons">
          <button
            type="button"
            className="btn btn-primary"
            disabled={controls.busy || duplicateBlocked(state)}
            onClick={onSubmit}
          >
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
        {!controls.unknown && rejection !== null && onReload !== undefined && (
          <div className="register-reload">
            <button type="button" className="btn" disabled={controls.busy} onClick={onReload}>
              {t(RELOAD_ORDER)}
            </button>
            <span className="po-hint">{t(RELOAD_CLEARS)}</span>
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
