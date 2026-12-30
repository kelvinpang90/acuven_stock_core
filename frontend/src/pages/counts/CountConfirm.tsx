// 盘点单的确认与取消（docs/ADMIN_FRONTEND.md 第 2.2 节“盘点”一行，第 4.2、4.3、5 节；契约 §6.6）：未确认时的确认盘点一块
// （原因下拉、备注、确认盘点与取消这张盘点单，各先弹确认框）、确认后只读的盘点结果、已取消的提示。
// 检查、正文、对话框里会改几个、回答与三样操作互相挡都在 api/counts.ts 的纯函数里，这里只接线；请求由 CountPage 发。
// 外观照 docs/design/admin-counts-orders/ 的 CountConfirm、CountConfirmPhone、CountDone、CountDonePhone，Count、CountPhone 里的
// 确认盘点一块与 CountStates 里确认与取消的几格；样式在 styles.css。COUNT_BELOW_COMMITMENTS 下面有去平台订单的链接（CORE-TASK-141）。

import { useState, type MouseEvent, type ReactNode } from "react";

import {
  CANCELLED_NOTICE,
  CANCEL_DIALOG,
  CONFIRM_DIALOG,
  NO_LINES_HINT,
  NO_LINES_NOTICE,
  REPLAYED_NOTICE,
  RESULT_HINT,
  UNSUBMITTED_NOT_COUNTED,
  belowCommitmentsNotice,
  buildConfirmBody,
  checkConfirmForm,
  closeUnknownNotice,
  confirmPreview,
  confirmPreviewText,
  confirmedNotice,
  countLedgerLinks,
  diffText,
  diffTone,
  lineSkuCell,
  noteRequired,
  staleNotice,
  stockOverviewHref,
  type CloseControls,
  type CloseOutcome,
  type ConfirmBody,
  type ConfirmForm,
  type StockCount,
} from "../../api/counts";
import { NO_FILTER, platformOrdersHref } from "../../api/platformOrders";
import { resendsSentBody } from "../../api/stock";
import type { SkuCodes } from "../../api/stockImports";
import { REASON_CODES, REASON_PROBLEM, noteProblemText, reasonName } from "../../api/stockOps";
import { Notice, TimeText } from "../../components/display";
import { ConfirmDialog, FormField, RETRY_SAME, submitButtonView } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import type { SubmissionState } from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";

const TITLE: Text = { zh: "确认盘点", en: "Confirm count" };
const INTRO: Text = {
  zh: "按“差”改账面。没提交的 SKU 不动。确认后不能改，也不能取消。",
  en: "The book balance changes by “Diff”. SKUs you did not submit stay as they are. After you confirm, the count cannot be changed or cancelled.",
};
const REASON: Text = { zh: "原因", en: "Reason" };
const CHOOSE_ONE: Text = { zh: "请选一个", en: "Choose one" };
const NOTE: Text = { zh: "备注", en: "Note" };
const NOTE_OPTIONAL: Text = { zh: "备注（可不填）", en: "Note (optional)" };
const NOTE_HINT: Text = { zh: "不写顾客姓名、电话、地址。", en: "Do not enter customer names, phone numbers or addresses." };
const CONFIRM: Text = { zh: "确认盘点", en: "Confirm count" };
const CONFIRMING: Text = { zh: "正在确认…", en: "Confirming…" };
const CANCEL: Text = { zh: "取消这张盘点单", en: "Cancel this count" };
const CANCELLING: Text = { zh: "正在取消…", en: "Cancelling…" };
const RELOAD: Text = { zh: "重新读取这张单", en: "Reload this count" };
const SKU: Text = { zh: "SKU", en: "SKU" };
const SHELF_DIFF: Text = { zh: "架上差", en: "On-shelf diff" };
const UNAVAILABLE_DIFF: Text = { zh: "不可售差", en: "Unavailable diff" };
const BOOK_BALANCE: Text = { zh: "账面", en: "Book balance" };
const RESERVED: Text = { zh: "已预留", en: "Reserved" };
const UNAVAILABLE: Text = { zh: "不可售", en: "Unavailable" };
const SHORT_BY: Text = { zh: "还差", en: "Short by" };

const GO_OVERVIEW: Text = { zh: "去库存总览", en: "Go to stock overview" };
/** 盘点被平台订单挡住时（INBOX_NOT_DRAINED、COUNT_BELOW_COMMITMENTS）到平台订单列表；CountPage 也用。 */
export const GO_PLATFORM_ORDERS: Text = { zh: "去平台订单", en: "Go to platform orders" };
const RESULT_TITLE: Text = { zh: "盘点结果", en: "Count result" };
const OPENED_AT: Text = { zh: "开单时间", en: "Opened" };
const CONFIRMED_AT: Text = { zh: "确认时间", en: "Confirmed" };
const CONFIRM_NOTE: Text = { zh: "确认备注", en: "Confirmation note" };
const COUNT_ID: Text = { zh: "盘点单 ID", en: "Count ID" };
const CANCELLED_AT: Text = { zh: "取消时间", en: "Cancelled" };
const DASH = "—";

/** 页面里站内链接的点击：不带修饰键的由页面跳转。 */
export type LinkClick = (event: MouseEvent<HTMLAnchorElement>, href: string) => void;

/** 差：负数红、正数绿、0 灰。 */
export function Diff({ value }: { readonly value: number }) {
  const tone = diffTone(value);
  if (tone === "zero") return <span className="count-diff-zero">{diffText(value)}</span>;
  return <b className={`count-diff count-diff-${tone}`}>{diffText(value)}</b>;
}

/** 读到的写编码与名称，没读到的写 ID。 */
export function SkuName({ skuId, codes, nameShown = true }: { readonly skuId: string; readonly codes: SkuCodes; readonly nameShown?: boolean }) {
  const cell = lineSkuCell(skuId, codes);
  if (cell.kind === "id") return <span className="import-code">{skuId}</span>;
  return (
    <>
      <span className="count-sku-code">{cell.code}</span>
      {nameShown && <span className="stock-sku-name">{cell.name}</span>}
    </>
  );
}

// --- 确认盘点一块 ---

export interface CountConfirmProps {
  readonly baseId: string;
  readonly count: StockCount;
  readonly codes: SkuCodes;
  readonly form: ConfirmForm;
  /** 点过确认而检查没过：字段下面写错误。 */
  readonly showErrors: boolean;
  readonly outcome: CloseOutcome;
  readonly controls: CloseControls;
  readonly confirm: SubmissionState;
  readonly cancel: SubmissionState;
  /** 填点到的数里还有没提交的行：两个对话框里各多一句。 */
  readonly unsubmitted: boolean;
  readonly onChange: (form: ConfirmForm) => void;
  readonly onInvalid: () => void;
  /** 对话框里点了确认盘点。 */
  readonly onConfirm: (body: ConfirmBody) => void;
  /** 同一提交再发一次（确定未生效、会话类拒绝与结果未知之后）。 */
  readonly onResendConfirm: () => void;
  /** 对话框里点了取消盘点单，或同一提交再发一次。 */
  readonly onCancel: () => void;
  readonly onReload: () => void;
  /** 提示里的站内链接（去平台订单）。 */
  readonly onLink: LinkClick;
}

export function CountConfirm({
  baseId,
  count,
  codes,
  form,
  showErrors,
  outcome,
  controls,
  confirm,
  cancel,
  unsubmitted,
  onChange,
  onInvalid,
  onConfirm,
  onResendConfirm,
  onCancel,
  onReload,
  onLink,
}: CountConfirmProps) {
  const { t } = useLang();
  const [dialog, setDialog] = useState<"confirm" | "cancel" | null>(null);
  const [pending, setPending] = useState<ConfirmBody | null>(null);
  const reasonId = `${baseId}-reason`;
  const noteId = `${baseId}-note`;
  const check = showErrors ? checkConfirmForm(form) : null;
  const reasonError = check?.reason === true ? REASON_PROBLEM : null;
  const noteError = check?.note != null ? noteProblemText(check.note) : null;
  const preview = confirmPreview(count);

  function clickConfirm() {
    if (controls.confirmDisabled) return;
    if (resendsSentBody(confirm)) {
      onResendConfirm();
      return;
    }
    const result = buildConfirmBody(form);
    if (result.kind === "invalid") {
      onInvalid();
      return;
    }
    setPending(result.body);
    setDialog("confirm");
  }

  function clickCancel() {
    if (controls.cancelDisabled) return;
    if (resendsSentBody(cancel)) {
      onCancel();
      return;
    }
    setDialog("cancel");
  }

  const unknown = confirm.phase === "unknown" ? confirm : cancel.phase === "unknown" ? cancel : null;
  const unknownAction = confirm.phase === "unknown" ? "confirm" : "cancel";
  const confirmView = submitButtonView({ phase: confirm.phase, label: CONFIRM, busyLabel: CONFIRMING });
  const cancelView = submitButtonView({ phase: cancel.phase, label: CANCEL, busyLabel: CANCELLING });

  let notice: ReactNode;
  if (unknown !== null) {
    const text = closeUnknownNotice(unknownAction);
    notice = <Notice kind="warning" title={t(text.title)} detail={t(text.detail)} requestId={unknown.last?.requestId ?? null} />;
  } else {
    notice = <CloseOutcomeNotice outcome={outcome} codes={codes} onLink={onLink} />;
  }

  return (
    <section className="sku-section count-confirm">
      <div className="sku-section-head">
        <h2>{t(TITLE)}</h2>
      </div>
      <p className="count-hint">{t(INTRO)}</p>
      {notice}
      <div className="stock-ops-fields count-confirm-fields">
        <FormField id={reasonId} label={t(REASON)} error={reasonError === null ? null : t(reasonError)}>
          {(control) => (
            <select
              {...control}
              value={form.reason}
              disabled={controls.fieldsLocked}
              onChange={(event) => onChange({ ...form, reason: event.target.value })}
            >
              <option value="">{t(CHOOSE_ONE)}</option>
              {REASON_CODES.count.map((code) => (
                <option key={code} value={code}>
                  {t(reasonName(code))}
                </option>
              ))}
            </select>
          )}
        </FormField>
        <FormField
          id={noteId}
          label={t(noteRequired(form) ? NOTE : NOTE_OPTIONAL)}
          hint={t(NOTE_HINT)}
          error={noteError === null ? null : t(noteError)}
        >
          {(control) => (
            <input
              {...control}
              type="text"
              value={form.note}
              readOnly={controls.fieldsLocked}
              autoComplete="off"
              onChange={(event) => onChange({ ...form, note: event.target.value })}
            />
          )}
        </FormField>
      </div>
      {controls.noLines && unknown === null && <p className="count-hint">{t(NO_LINES_HINT)}</p>}
      <div className="count-confirm-actions">
        {unknown !== null ? (
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={unknownAction === "confirm" ? controls.confirmDisabled : controls.cancelDisabled}
              onClick={unknownAction === "confirm" ? onResendConfirm : onCancel}
            >
              {t(RETRY_SAME)}
            </button>
            <button type="button" className="btn" onClick={onReload}>
              {t(RELOAD)}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-primary" disabled={confirmView.disabled || controls.confirmDisabled} onClick={clickConfirm}>
              {t(confirmView.label)}
            </button>
            <button type="button" className="btn" disabled={cancelView.disabled || controls.cancelDisabled} onClick={clickCancel}>
              {t(cancelView.label)}
            </button>
          </>
        )}
      </div>
      <ConfirmDialog
        open={dialog === "confirm"}
        title={t(CONFIRM_DIALOG.title)}
        body={
          <>
            <p>{t(confirmPreviewText(preview))}</p>
            {preview.changed.length > 0 && (
              <div className="table-card">
                <table className="sku-table count-preview-table">
                  <thead>
                    <tr>
                      <th scope="col">{t(SKU)}</th>
                      <th scope="col" className="num">
                        {t(SHELF_DIFF)}
                      </th>
                      <th scope="col" className="num">
                        {t(UNAVAILABLE_DIFF)}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.changed.map((line) => (
                      <tr key={line.skuId}>
                        <th scope="row">
                          <SkuName skuId={line.skuId} codes={codes} nameShown={false} />
                        </th>
                        <td className="num">
                          <Diff value={line.dShelf} />
                        </td>
                        <td className="num">
                          <Diff value={line.dU} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {unsubmitted && <p>{t(UNSUBMITTED_NOT_COUNTED)}</p>}
            <p>{t(CONFIRM_DIALOG.after)}</p>
          </>
        }
        confirmLabel={t(CONFIRM_DIALOG.go)}
        cancelLabel={t(CONFIRM_DIALOG.keep)}
        onConfirm={() => {
          setDialog(null);
          if (pending !== null) onConfirm(pending);
        }}
        onCancel={() => setDialog(null)}
      />
      <ConfirmDialog
        open={dialog === "cancel"}
        title={t(CANCEL_DIALOG.title)}
        body={
          <>
            <p>{t(CANCEL_DIALOG.body)}</p>
            {unsubmitted && <p>{t(UNSUBMITTED_NOT_COUNTED)}</p>}
          </>
        }
        confirmLabel={t(CANCEL_DIALOG.go)}
        cancelLabel={t(CANCEL_DIALOG.keep)}
        onConfirm={() => {
          setDialog(null);
          onCancel();
        }}
        onCancel={() => setDialog(null)}
      />
    </section>
  );
}

/** 被拒之后确认一块上面的提示；成功与没有结果时不显示。 */
function CloseOutcomeNotice({
  outcome,
  codes,
  onLink,
}: {
  readonly outcome: CloseOutcome;
  readonly codes: SkuCodes;
  readonly onLink: LinkClick;
}) {
  const { t } = useLang();
  switch (outcome.kind) {
    case "none":
    case "done":
      return null;
    case "stale": {
      const text = staleNotice(outcome.skuIds.length);
      return <Notice kind="error" title={t(text.title)} detail={t(text.detail)} requestId={outcome.requestId} />;
    }
    case "belowCommitments": {
      // 到不带筛选的平台订单列表（CORE-TASK-141）。
      const text = belowCommitmentsNotice(outcome.skus.length);
      const ordersHref = platformOrdersHref(NO_FILTER);
      return (
        <div className="count-below">
          <Notice kind="error" title={t(text.title)} detail={t(text.detail)} requestId={outcome.requestId} />
          {outcome.skus.length > 0 && (
            <div className="table-card">
              <div className="table-scroll">
                <table className="sku-table count-below-table">
                  <thead>
                    <tr>
                      <th scope="col">{t(SKU)}</th>
                      <th scope="col" className="num">
                        {t(BOOK_BALANCE)}
                      </th>
                      <th scope="col" className="num">
                        {t(RESERVED)}
                      </th>
                      <th scope="col" className="num">
                        {t(UNAVAILABLE)}
                      </th>
                      <th scope="col" className="num">
                        {t(SHORT_BY)}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {outcome.skus.map((sku) => (
                      <tr key={sku.skuId}>
                        <th scope="row">
                          <SkuName skuId={sku.skuId} codes={codes} />
                        </th>
                        <td className="num">{sku.stockBalance}</td>
                        <td className="num">{sku.reserved}</td>
                        <td className="num">{sku.unavailable}</td>
                        <td className="num count-shortfall">{sku.shortfall}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          <div className="stock-ops-link">
            <a href={ordersHref} onClick={(event) => onLink(event, ordersHref)}>
              {t(GO_PLATFORM_ORDERS)}
            </a>
          </div>
        </div>
      );
    }
    case "noLines":
      return (
        <Notice kind="error" title={t(NO_LINES_NOTICE.title)} detail={t(NO_LINES_NOTICE.detail)} requestId={outcome.requestId} />
      );
    case "rejected":
      return (
        <Notice
          kind="error"
          title={t(outcome.title)}
          detail={outcome.detail === null ? undefined : t(outcome.detail)}
          requestId={outcome.requestId}
        />
      );
  }
}

// --- 确认或取消之后 ---

/** 这次确认或取消成功：带重放标记的另写这次提交之前已成功；确认的另有绿色提示。打开时就已确认的不显示。 */
export function ClosedNotice({
  outcome,
  count,
  onLink,
}: {
  readonly outcome: CloseOutcome;
  readonly count: StockCount;
  readonly onLink: LinkClick;
}) {
  const { t } = useLang();
  if (outcome.kind !== "done") return null;
  const replayed = outcome.replayed ? (
    <Notice kind="info" title={t(REPLAYED_NOTICE.title)} detail={t(REPLAYED_NOTICE.detail)} />
  ) : null;
  if (outcome.action === "cancel" || count.status !== "confirmed") return replayed;
  const text = confirmedNotice(confirmPreview(count).changed.length);
  const href = stockOverviewHref();
  return (
    <>
      {replayed}
      <div className="notice notice-success" role="status">
        <div className="notice-body">
          <div className="notice-title">{t(text.title)}</div>
          <div>{t(text.detail)}</div>
        </div>
        <a className="banner-link" href={href} onClick={(event) => onLink(event, href)}>
          {t(GO_OVERVIEW)}
        </a>
      </div>
    </>
  );
}

export interface CountResultProps {
  readonly count: StockCount;
  readonly codes: SkuCodes;
  /** 已提交的同一张表（没有重新点），由 CountPage 给。 */
  readonly table: ReactNode;
  readonly onLink: LinkClick;
}

/** 已确认：开单时间、备注、确认时间、原因、确认备注、盘点单 ID，同一张表，有差的 SKU 各一个看流水的链接。 */
export function CountResult({ count, codes, table, onLink }: CountResultProps) {
  const { t } = useLang();
  const links = countLedgerLinks(count, codes);
  const items: readonly [string, Text, ReactNode][] = [
    ["opened", { zh: `${OPENED_AT.zh}${MYT_LABEL.zh}`, en: `${OPENED_AT.en}${MYT_LABEL.en}` }, <TimeText key="t" value={count.createdAt} />],
    ["note", NOTE, count.note ?? DASH],
    [
      "confirmed",
      { zh: `${CONFIRMED_AT.zh}${MYT_LABEL.zh}`, en: `${CONFIRMED_AT.en}${MYT_LABEL.en}` },
      count.confirmedAt === null ? DASH : <TimeText key="t" value={count.confirmedAt} />,
    ],
    ["reason", REASON, count.reasonCode === null ? DASH : t(reasonName(count.reasonCode))],
    ["confirmNote", CONFIRM_NOTE, count.confirmNote ?? DASH],
    ["id", COUNT_ID, <span key="id" className="import-code">{count.countId}</span>],
  ];
  return (
    <section className="sku-section">
      <div className="sku-section-head">
        <h2>{t(RESULT_TITLE)}</h2>
      </div>
      <dl className="count-meta count-result-meta">
        {items.map(([name, label, value]) => (
          <div key={name}>
            <dt>{t(label)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {table}
      <p className="count-result-hint">{t(RESULT_HINT)}</p>
      {links.length > 0 && (
        <div className="stock-ops-link stock-ops-links">
          {links.map((link) => (
            <a key={link.skuId} href={link.href} onClick={(event) => onLink(event, link.href)}>
              {t(link.text)}
            </a>
          ))}
        </div>
      )}
    </section>
  );
}

/** 已取消：写取消时间与账面没有改；服务端取消时已删掉提交过的点数，不显示表。 */
export function CountCancelled({ count, backHref, backLabel, onLink }: {
  readonly count: StockCount;
  readonly backHref: string;
  readonly backLabel: Text;
  readonly onLink: LinkClick;
}) {
  const { t } = useLang();
  return (
    <div className="notice notice-info" role="status">
      <div className="notice-body">
        <div className="notice-title">{t(CANCELLED_NOTICE)}</div>
        {count.cancelledAt !== null && (
          <div>
            {t(CANCELLED_AT)} <TimeText value={count.cancelledAt} />
            {t(MYT_LABEL)}
          </div>
        )}
      </div>
      <a className="banner-link" href={backHref} onClick={(event) => onLink(event, backHref)}>
        {t(backLabel)}
      </a>
    </div>
  );
}
