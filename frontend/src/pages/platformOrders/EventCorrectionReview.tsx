// 改正的复核（docs/ADMIN_FRONTEND.md 0.11 第 2.5、4.3 节；契约 §5.10 的改正事件；CORE-TASK-186）：与表单同一个网址，换掉表单
// 显示；只读，写平台、订单号、改正的是第几条与动作，原来的与改成的并排（桌面一张表，手机每项一张卡片），改了的标出，下面写
// 改了几项；一项都没改也能提交，只提醒和原来的一模一样。按钮是提交改正、返回修改、作废（页面先弹框）。
// 被拒留在这里，内容不丢；POSSIBLE_DUPLICATE 列出已登记的那几次，勾了已核对、不是重复才能仍然提交。结果未知只许同键重试，
// 另给回订单看有没有新的一条（这个链接离开时不问），返回修改与作废都不显示、没有放弃。
// 比较、按钮与被拒的文字都在 api/eventCorrections.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-amend-models-ops/ 的 AmendmentReview、AmendmentReviewPhone 与 AmendmentStates 里什么都没改、
// 被拒、可能重复与不知道有没有提交上的几格；样式在 styles.css（沿用 po-facts、po-detail-table、po-cards，另加 amend-*）。

import type { MouseEvent } from "react";

import {
  CHANGED_BADGE,
  COMPARE_HEADERS,
  CORRECTION_UNKNOWN,
  SAME_AS_ORIGINAL,
  amendsText,
  changedCountText,
  correctionControls,
  correctionDuplicateBlocked,
  correctionDuplicateText,
  type CompareItem,
  type CompareValue,
  type Comparison,
  type CorrectionState,
} from "../../api/eventCorrections";
import type { DuplicateEvent } from "../../api/manualEvents";
import { actionLabel } from "../../api/platformOrders";
import { Notice, TimeText } from "../../components/display";
import { RETRY_SAME } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { MYT_LABEL } from "../../lib/time";
import { LinkNotice } from "../catalog/SkuPage";
import { REVIEW_TITLE } from "./RegisterReview";

const INTRO: Text = {
  zh: "和卖家后台对一遍。提交后不能撤回。",
  en: "Check it against the seller center. It cannot be taken back after you submit.",
};
const CONTENT: Text = { zh: "改正的内容", en: "Amendment" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const ORDER_ID: Text = { zh: "平台订单号", en: "Platform order ID" };
const AMENDS: Text = { zh: "改正的是", en: "Amends" };
const SUBMIT: Text = { zh: "提交改正", en: "Submit amendment" };
const SUBMIT_ANYWAY: Text = { zh: "仍然提交", en: "Submit anyway" };
const SUBMITTING: Text = { zh: "提交中…", en: "Submitting…" };
const BACK: Text = { zh: "返回修改", en: "Back to edit" };
const DISCARD: Text = { zh: "作废", en: "Discard entry" };
const EARLIER_ENTRY: Text = { zh: "已登记的那次", en: "Earlier entry" };
const TIME: Text = { zh: "平台上的发生时间", en: "Time on the platform" };
const NOT_DUPLICATE: Text = { zh: "已核对，不是重复", en: "Checked, not a duplicate" };
const CHECK_ORDER: Text = { zh: "回订单看有没有新的一条", en: "Check the order for a new entry" };

function Value({ value, strong }: { readonly value: CompareValue; readonly strong: boolean }) {
  const { t } = useLang();
  const shown = value.kind === "id" ? <span className="import-code">{value.id}</span> : t(value.text);
  return strong ? <b>{shown}</b> : <>{shown}</>;
}

function ChangedBadge({ item }: { readonly item: CompareItem }) {
  const { t } = useLang();
  return item.changed ? <span className="badge badge-warning">{t(CHANGED_BADGE)}</span> : null;
}

/** 桌面：哪一项、原来的、改成与改了没有四栏。 */
function CompareTable({ items }: { readonly items: readonly CompareItem[] }) {
  const { t } = useLang();
  return (
    <div className="table-card po-lines-table-card">
      <div className="table-scroll">
        <table className="sku-table po-detail-table amend-compare-table">
          <thead>
            <tr>
              <th scope="col">{t(COMPARE_HEADERS.field)}</th>
              <th scope="col">{t(COMPARE_HEADERS.before)}</th>
              <th scope="col">{t(COMPARE_HEADERS.after)}</th>
              <th scope="col">
                <span className="visually-hidden">{t(CHANGED_BADGE)}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((item, index) => (
              <tr key={index} className={item.changed ? "amend-changed" : undefined}>
                <th scope="row">{t(item.label)}</th>
                <td>
                  <Value value={item.before} strong={false} />
                </td>
                <td>
                  <Value value={item.after} strong={item.changed} />
                </td>
                <td className="nowrap">
                  <ChangedBadge item={item} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 手机：每项一张卡片。 */
function CompareCards({ items }: { readonly items: readonly CompareItem[] }) {
  const { t } = useLang();
  return (
    <ul className="po-cards po-detail-cards">
      {items.map((item, index) => (
        <li key={index} className="po-card amend-card">
          <div className="po-card-head">
            <b className="amend-card-title">{t(item.label)}</b>
            <span className="po-card-qty">
              <ChangedBadge item={item} />
            </span>
          </div>
          <dl className="po-card-grid">
            <div>
              <dt>{t(COMPARE_HEADERS.before)}</dt>
              <dd>
                <Value value={item.before} strong={false} />
              </dd>
            </div>
            <div>
              <dt>{t(COMPARE_HEADERS.after)}</dt>
              <dd>
                <Value value={item.after} strong={item.changed} />
              </dd>
            </div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

/** POSSIBLE_DUPLICATE：已登记的那几次与平台上的发生时间，勾了已核对才能仍然提交。 */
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
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onCheck(event.target.checked)} />
        <span>{t(NOT_DUPLICATE)}</span>
      </label>
    </>
  );
}

/** 被拒那一句右边的站内链接：返回订单、看第 n 条或去平台订单；没有为 null。 */
export interface RejectionLink {
  readonly label: Text;
  readonly href: string;
}

export interface EventCorrectionReviewProps {
  readonly state: CorrectionState;
  readonly platform: Text;
  readonly platformOrderId: string;
  /** 被改正的那一条的序号。 */
  readonly seq: number;
  readonly comparison: Comparison;
  readonly rejectionLink: RejectionLink | null;
  readonly orderHref: string;
  /** 提交（结果未知时同键重试）。 */
  readonly onSubmit: () => void;
  readonly onBack: () => void;
  /** 点作废：页面先弹框。 */
  readonly onDiscard: () => void;
  readonly onCheckDuplicate: (checked: boolean) => void;
  /** 被拒那一句的链接：照常问要不要离开。 */
  readonly onNavigate: (to: string) => void;
  /** 结果未知时回订单看有没有新的一条：不问。 */
  readonly onCheckOrder: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
}

export function EventCorrectionReview({
  state,
  platform,
  platformOrderId,
  seq,
  comparison,
  rejectionLink,
  orderHref,
  onSubmit,
  onBack,
  onDiscard,
  onCheckDuplicate,
  onNavigate,
  onCheckOrder,
}: EventCorrectionReviewProps) {
  const { t } = useLang();
  const controls = correctionControls(state);
  const rejection = state.rejection;
  const duplicate = state.duplicate;
  const action = state.target.action;
  const label = controls.busy ? SUBMITTING : controls.unknown ? RETRY_SAME : duplicate !== null ? SUBMIT_ANYWAY : SUBMIT;
  const duplicateText = correctionDuplicateText(action);

  return (
    <>
      <h1 className="page-title">{t(REVIEW_TITLE)}</h1>
      <p className="po-intro">{t(INTRO)}</p>
      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(CONTENT)}</h2>
        </div>
        <dl className="po-facts">
          <div>
            <dt>{t(PLATFORM)}</dt>
            <dd>{t(platform)}</dd>
          </div>
          <div>
            <dt>{t(ORDER_ID)}</dt>
            <dd>
              <b>{platformOrderId}</b>
            </dd>
          </div>
          <div>
            <dt>{t(AMENDS)}</dt>
            <dd>
              <b>{t(amendsText(seq, action))}</b>
            </dd>
          </div>
        </dl>
        <div className="po-block">
          <CompareTable items={comparison.items} />
          <CompareCards items={comparison.items} />
        </div>
        <p className="register-totals">{t(changedCountText(comparison.changed))}</p>
        {comparison.changed === 0 && (
          <Notice kind="info" title={t(SAME_AS_ORIGINAL.title)} detail={t(SAME_AS_ORIGINAL.detail)} />
        )}
        {controls.unknown && (
          <Notice
            kind="warning"
            title={t(CORRECTION_UNKNOWN.title)}
            detail={t(CORRECTION_UNKNOWN.detail)}
            requestId={state.submission.last?.requestId ?? null}
          />
        )}
        {!controls.unknown && rejection !== null && duplicate === null && rejectionLink !== null && (
          <LinkNotice
            kind={rejection.tone}
            title={t(rejection.title)}
            detail={rejection.detail === null ? undefined : t(rejection.detail)}
            requestId={rejection.requestId}
            linkLabel={t(rejectionLink.label)}
            href={rejectionLink.href}
            onNavigate={onNavigate}
          />
        )}
        {!controls.unknown && rejection !== null && duplicate === null && rejectionLink === null && (
          <Notice
            kind={rejection.tone}
            title={t(rejection.title)}
            detail={rejection.detail === null ? undefined : t(rejection.detail)}
            requestId={rejection.requestId}
          />
        )}
        {!controls.unknown && duplicate !== null && (
          <>
            <Notice
              kind="warning"
              title={t(duplicateText.title)}
              detail={t(duplicateText.detail)}
              requestId={rejection?.requestId ?? null}
            />
            <DuplicateCheck
              action={action}
              events={duplicate}
              checked={state.duplicateChecked}
              disabled={controls.busy}
              onCheck={onCheckDuplicate}
            />
          </>
        )}
        <div className="button-row register-buttons">
          <button
            type="button"
            className="btn btn-primary"
            disabled={controls.busy || correctionDuplicateBlocked(state)}
            onClick={onSubmit}
          >
            {t(label)}
          </button>
          {controls.unknown && (
            <a className="btn amend-link-button" href={orderHref} onClick={(event) => onCheckOrder(event, orderHref)}>
              {t(CHECK_ORDER)}
            </a>
          )}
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
      </section>
    </>
  );
}
