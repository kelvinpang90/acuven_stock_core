// 一个 SKU（docs/ADMIN_FRONTEND.md 第 2.2、4.2、4.3、4.4、4.7、5 节；契约 §2.6 第 4、5 条，§8.6 第 2 条不做 SKU 合并）：
// SKU ID、新建与更新时间、状态，到库存与配额页的链接；修改编码、名称、条码、参考价（原因可不填）；停用与重新启用。
// 改 SKU 的表单与停用各有自己的提交键，一个在路上或结果未知时另一个不能点。VERSION_CONFLICT 与停用、重新启用之后的重读
// 保留改过的字段、标出变了的；SKU_MERGED 之后按已合并的显示。正文、并排、占用标记与提示都在 api/catalog.ts 的纯函数里，
// 这里只接线。外观照 docs/design/admin-catalog/ 的 Sku、SkuPhone、EditStates（SKU 页的几块）；样式在 styles.css。
// 标题旁与所属商品已停用的提示里有“看所属商品”（CORE-TASK-173）；还挂着平台商品时链到平台商品页（CORE-TASK-137，
// 按这个 SKU 过滤、只看生效的）。`deliver`、`navigateOnPlainClick` 与 `LinkNotice` 商品页、新建商品与平台商品页也用。

import { useEffect, useId, useReducer, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";

import {
  CONFLICT_TITLE,
  INITIAL_SKU_PAGE,
  PRODUCT_INACTIVE_NOTICE,
  STATUS_DONE,
  buildClearBarcodeBody,
  buildUpdateBody,
  catalogHref,
  catalogProductHref,
  catalogSkuHref,
  fetchSku,
  formErrors,
  isActive,
  isMerged,
  mergedIntoText,
  needsCheck,
  patchSku,
  postSkuStatus,
  productInactive,
  rereadAfter,
  rereadNotice,
  resendsSentBody,
  saveBlocked,
  skuPageReducer,
  stockSkuHref,
  type ReadPurpose,
  type Sku,
  type SkuForm,
  type SkuPageState,
  type SkuUpdateBody,
  type StatusAction,
} from "../../api/catalog";
import { activeListingsLink } from "../../api/listings";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { REPLAYED_TEXT, isPlainClick, skuStatusText } from "../../api/stock";
import { Notice, TimeText, requestIdText } from "../../components/display";
import { FormField, SubmitButton, UNKNOWN_NOTICE } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import type { Answer } from "../../lib/request";
import {
  abandon,
  canAbandon,
  edit,
  isLocked,
  open,
  receive,
  submit,
  type SubmissionConfig,
  type SubmissionState,
} from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";
import { BARCODE_LABEL, SkuFields, type SkuFieldErrors } from "./SkuFields";

export const SKU_PAGE_TITLE: Text = { zh: "SKU", en: "SKU" };

const BACK: Text = { zh: "返回商品与 SKU", en: "Back to products and SKUs" };
const STOCK_LINK: Text = { zh: "看库存与配额", en: "View stock and quota" };
const PRODUCT_LINK: Text = { zh: "看所属商品", en: "View product" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const NOT_FOUND: Text = { zh: "这个 SKU 不存在", en: "This SKU does not exist" };
const SKU_ID: Text = { zh: "SKU ID", en: "SKU ID" };
const CREATED: Text = { zh: "新建时间", en: "Created" };
const UPDATED: Text = { zh: "更新时间", en: "Updated" };

const EDIT_TITLE: Text = { zh: "改 SKU", en: "Edit SKU" };
const REASON: Text = { zh: "原因", en: "Reason" };
const REASON_HINT: Text = {
  zh: "可不填，会写进变更记录。不写顾客姓名、电话、地址。",
  en: "Optional. Saved in the change history. Do not enter customer names, phone numbers or addresses.",
};
const SAVE: Text = { zh: "保存修改", en: "Save changes" };
const CONFIRM_SAVE: Text = { zh: "核对过了，保存修改", en: "Checked, save changes" };
const NO_CHANGE: Text = { zh: "没有改动", en: "Nothing has changed." };
const SAVED: Text = { zh: "修改已保存", en: "Changes saved" };
const ABANDON_HINT: Text = {
  zh: "放弃之后会重新读取这个 SKU：先看这次有没有生效，再决定要不要再交。",
  en: "If you discard it, this SKU is reloaded. Check whether it went through before you submit again.",
};

const MERGED_DETAIL: Text = {
  zh: "只能清空条码，不能改别的，也不能重新启用。",
  en: "You can only clear its barcode. Nothing else can be changed, and it cannot be reactivated.",
};
const MERGED_LINK: Text = { zh: "看合并后的 SKU", en: "View merged SKU" };
export const LISTINGS_LINK: Text = { zh: "去平台商品页", en: "Go to platform listings" };
const CLEAR_BARCODE: Text = { zh: "清空条码", en: "Clear barcode" };
const NO_BARCODE: Text = { zh: "没有条码，没有可以改的。", en: "There is no barcode, so there is nothing to change." };

const STATUS_TEXT: Readonly<Record<StatusAction, { title: Text; note: Text; button: Text }>> = {
  deactivate: {
    title: { zh: "停用 SKU", en: "Deactivate SKU" },
    note: {
      zh: "停用后不能再接新订单；已有订单照常处理。以后可以重新启用。还挂着平台商品时不能停用，要先解除。",
      en: "It cannot take new orders after this. Existing orders continue as usual. You can reactivate it later. If it still has a platform listing, unlink it first.",
    },
    button: { zh: "停用这个 SKU", en: "Deactivate this SKU" },
  },
  reactivate: {
    title: { zh: "重新启用 SKU", en: "Reactivate SKU" },
    note: {
      zh: "启用后又能接新订单，前提是所属商品也启用。",
      en: "It can take new orders again, as long as its product is active too.",
    },
    button: { zh: "重新启用这个 SKU", en: "Reactivate this SKU" },
  },
};

// 结果未知时可以放弃（第 4.3 节）；目录命令没有页面生成的业务引用。
const SUBMISSION_CONFIG: SubmissionConfig = { refKind: null, sameKeyOnly: false };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function navigateOnPlainClick(href: string, onNavigate: (to: string) => void) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  };
}

export interface LinkNoticeProps {
  readonly kind: "success" | "info" | "warning" | "error";
  readonly title: string;
  readonly detail?: string | undefined;
  readonly requestId?: string | null | undefined;
  /** 右边的站内链接（例如“去平台商品页”）。 */
  readonly linkLabel: string;
  readonly href: string;
  readonly onNavigate: (to: string) => void;
}

/** 提示条右边是一个去处理的链接；平台商品页（CORE-TASK-137）也用。 */
export function LinkNotice({ kind, title, detail, requestId, linkLabel, href, onNavigate }: LinkNoticeProps) {
  const { t } = useLang();
  const urgent = kind === "warning" || kind === "error";
  return (
    <div className={`notice notice-${kind}`} role={urgent ? "alert" : "status"}>
      <div className="notice-body">
        <div className="notice-title">{title}</div>
        {detail !== undefined && <div>{detail}</div>}
        {requestId != null && <div className="notice-request">{t(requestIdText(requestId))}</div>}
      </div>
      <a className="banner-link" href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
        {linkLabel}
      </a>
    </div>
  );
}

/** 发出一次提交（或同键重发），处理到得出这次的结果为止；别的标签页换了账号时为 null（页面已重载）。 */
export async function deliver(
  from: SubmissionState,
  setSubmission: (state: SubmissionState) => void,
  call: (key: string) => Promise<Answer>,
): Promise<Answer | null> {
  let current = submit(from);
  setSubmission(current);
  for (;;) {
    let answer = await call(current.key);
    if (sessionRejection(answer) === "csrf") {
      const recovery = await recoverFromCsrfFailed();
      if (recovery.kind === "switched") {
        // 不以另一个人的身份重发，重载、丢弃表单（第 3.3 节）。
        window.location.reload();
        return null;
      }
      if (recovery.kind === "resend") answer = await call(current.key);
    }
    if (sessionRejection(answer) === "relogin") requestRelogin();
    current = receive(current, answer);
    setSubmission(current);
    if (current.phase !== "waiting") return answer;
    await delay((current.retryAfterSeconds ?? 1) * 1000);
    current = submit(current);
    setSubmission(current);
  }
}

interface EditNoticeProps {
  readonly state: SkuPageState;
  readonly submission: SubmissionState;
  readonly onRetry: (purpose: ReadPurpose) => void;
}

/** 改 SKU 上方的提示：结果未知、重读、被拒、保存成功；停用之后重读标出了变化时也写一句。 */
function EditNotice({ state, submission, onRetry }: EditNoticeProps) {
  const { t } = useLang();
  if (submission.phase === "unknown") {
    return (
      <Notice
        kind="warning"
        title={t(UNKNOWN_NOTICE.title)}
        detail={`${t(UNKNOWN_NOTICE.detail)} ${t(ABANDON_HINT)}`}
        requestId={submission.last?.requestId ?? null}
      />
    );
  }
  const outcome = state.edit;
  switch (outcome.kind) {
    case "reread": {
      const notice = rereadNotice(outcome.reason, outcome.stage);
      const reason = outcome.reason;
      return (
        <Notice
          kind={notice.kind}
          title={t(notice.title)}
          detail={t(notice.detail)}
          requestId={notice.requestId}
          action={notice.retry ? { label: t(RETRY), onClick: () => onRetry(reason) } : undefined}
        />
      );
    }
    case "rejected": {
      const { title, detail, requestId } = outcome.rejection;
      return <Notice kind="error" title={t(title)} detail={detail === null ? undefined : t(detail)} requestId={requestId} />;
    }
    case "saved":
      return (
        <Notice kind="success" title={t(SAVED)} detail={outcome.replayed ? t(REPLAYED_TEXT) : undefined} />
      );
    case "none":
    case "noChange":
      if (!needsCheck(state)) return null;
      return (
        <Notice
          kind="warning"
          title={t(CONFLICT_TITLE)}
          detail={t(rereadNotice("conflict", { kind: "ready" }).detail)}
        />
      );
  }
}

export interface SkuPageProps {
  readonly skuId: string;
  readonly onNavigate: (to: string) => void;
}

export function SkuPage({ skuId, onNavigate }: SkuPageProps) {
  const { t } = useLang();
  const reasonId = useId();
  const barcodeId = useId();
  const [state, dispatch] = useReducer(skuPageReducer, INITIAL_SKU_PAGE);
  const [editSubmission, setEditSubmission] = useState(() => open(SUBMISSION_CONFIG));
  const [statusSubmission, setStatusSubmission] = useState(() => open(SUBMISSION_CONFIG));
  // 发出过的正文与动作：同一提交重试时原样再发，不按表单重拼。
  const [sentBody, setSentBody] = useState<SkuUpdateBody | null>(null);
  const [sentAction, setSentAction] = useState<StatusAction | null>(null);
  // 合并到的那个 SKU：读不到时只显示 ID。
  const [target, setTarget] = useState<{ readonly id: string; readonly sku: Sku | null } | null>(null);
  const seq = useRef(INITIAL_SKU_PAGE.seq);

  useEffect(() => {
    const first = INITIAL_SKU_PAGE.seq;
    void fetchSku(skuId).then((result) => {
      dispatch({ type: "arrived", seq: first, result });
    });
  }, [skuId]);

  const mergedId = state.sku?.mergedIntoSkuId ?? null;
  useEffect(() => {
    if (mergedId === null) return;
    void fetchSku(mergedId).then((result) => {
      setTarget({ id: mergedId, sku: result.kind === "ok" ? result.sku : null });
    });
  }, [mergedId]);

  function load(purpose: ReadPurpose) {
    seq.current += 1;
    const mine = seq.current;
    dispatch({ type: "read", seq: mine, purpose });
    void fetchSku(skuId).then((result) => {
      dispatch({ type: "arrived", seq: mine, result });
    });
  }

  async function sendEdit(body: SkuUpdateBody, from: SubmissionState) {
    setSentBody(body);
    dispatch({ type: "sent" });
    const answer = await deliver(from, setEditSubmission, (key) => patchSku(skuId, body, key));
    if (answer === null) return;
    dispatch({ type: "editAnswer", answer });
    // 成功读回；VERSION_CONFLICT 自动重读并排；SKU_MERGED 重读后按已合并的显示。再交是新的提交键。
    const purpose = rereadAfter(answer, "edit");
    if (purpose !== null) load(purpose);
  }

  async function sendStatus(action: StatusAction, from: SubmissionState) {
    setSentAction(action);
    dispatch({ type: "statusSent" });
    const answer = await deliver(from, setStatusSubmission, (key) => postSkuStatus(skuId, action, key));
    if (answer === null) return;
    dispatch({ type: "statusAnswer", answer, action });
    const purpose = rereadAfter(answer, "status");
    if (purpose !== null) load(purpose);
  }

  function inFlight(submission: SubmissionState): boolean {
    return submission.phase === "submitting" || submission.phase === "waiting";
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { sku, form } = state;
    if (sku === null || form === null || saveBlocked(state) || isLocked(statusSubmission)) return;
    if (inFlight(editSubmission)) return;
    if (resendsSentBody(editSubmission) && sentBody !== null) {
      void sendEdit(sentBody, editSubmission);
      return;
    }
    const result = isMerged(sku) ? buildClearBarcodeBody(sku) : buildUpdateBody(sku, form);
    switch (result.kind) {
      case "invalid":
        dispatch({ type: "invalid" });
        return;
      case "noChange":
        dispatch({ type: "noChange" });
        return;
      case "ready":
        void sendEdit(result.body, editSubmission);
        return;
    }
  }

  function changeStatus(action: StatusAction) {
    if (state.reading !== null || isLocked(editSubmission) || inFlight(statusSubmission)) return;
    const resent = resendsSentBody(statusSubmission) ? sentAction : null;
    void sendStatus(resent ?? action, statusSubmission);
  }

  function change(form: SkuForm) {
    if (isLocked(editSubmission)) return;
    // 键发出过（确定未生效、会话类拒绝之后）再改内容就换新键。
    setEditSubmission((current) => (isLocked(current) ? current : edit(current)));
    dispatch({ type: "edit", form });
  }

  /** 放弃结果未知的提交：解锁、换新键，并重读这个 SKU 好核对有没有生效。 */
  function abandonEdit() {
    setEditSubmission((current) => (canAbandon(current) ? abandon(current) : current));
    setSentBody(null);
    dispatch({ type: "abandoned" });
    load("reload");
  }

  function abandonStatus() {
    setStatusSubmission((current) => (canAbandon(current) ? abandon(current) : current));
    setSentAction(null);
    dispatch({ type: "abandoned" });
    load("reload");
  }

  const back = (
    <a className="back-link" href={catalogHref()} onClick={navigateOnPlainClick(catalogHref(), onNavigate)}>
      {t(BACK)}
    </a>
  );
  const status = state.status;

  if (status.kind !== "ok" || state.sku === null || state.form === null) {
    let body: ReactNode;
    if (status.kind === "notFound") {
      body = (
        <div className="notice notice-error" role="alert">
          <div className="notice-body">
            <div className="notice-title">{t(NOT_FOUND)}</div>
          </div>
          <a className="banner-link" href={catalogHref()} onClick={navigateOnPlainClick(catalogHref(), onNavigate)}>
            {t(BACK)}
          </a>
        </div>
      );
    } else if (status.kind === "failed") {
      // 读失败：不显示旧内容，也不显示表单。
      body = (
        <Notice
          kind="error"
          title={t(status.text)}
          requestId={status.requestId}
          action={{ label: t(RETRY), onClick: () => load("reload") }}
        />
      );
    } else {
      body = (
        <div className="table-message" role="status">
          {t(LOADING)}
        </div>
      );
    }
    return (
      <>
        {back}
        <h1 className="page-title">{t(SKU_PAGE_TITLE)}</h1>
        {body}
      </>
    );
  }

  const { sku, form } = state;
  const merged = isMerged(sku);
  const editLocked = isLocked(editSubmission);
  const statusLocked = isLocked(statusSubmission);
  const format = state.showErrors ? formErrors(form) : null;
  const errors: SkuFieldErrors = {
    skuCode: format?.skuCode ?? state.taken.skuCode ?? null,
    name: format?.name ?? null,
    barcode: format?.barcode ?? state.taken.barcode ?? null,
    currency: format?.currency ?? null,
    amount: format?.amount ?? null,
  };
  const reasonError = format?.reason ?? null;
  const saveLabel = merged ? CLEAR_BARCODE : needsCheck(state) ? CONFIRM_SAVE : SAVE;
  const showSave = !merged || sku.barcode !== null;
  const action: StatusAction = isActive(sku) ? "deactivate" : "reactivate";
  const statusText = STATUS_TEXT[action];
  const statusOutcome = state.statusOutcome;
  const stockHref = stockSkuHref(sku.skuId);
  const productHref = catalogProductHref(sku.productId);
  // 停用遇 SKU_HAS_ACTIVE_LISTINGS：到平台商品页，按这个 SKU 过滤、只看生效的。
  const listingsHref = statusOutcome.kind === "rejected" ? activeListingsLink(statusSubmission.last, sku.skuId) : null;

  return (
    <>
      {back}
      {productInactive(sku) && (
        <div className="notice notice-info" role="status">
          <div className="notice-body">
            <div className="notice-title">{t(PRODUCT_INACTIVE_NOTICE.title)}</div>
            <div>{t(PRODUCT_INACTIVE_NOTICE.detail)}</div>
          </div>
          <a className="banner-link" href={productHref} onClick={navigateOnPlainClick(productHref, onNavigate)}>
            {t(PRODUCT_LINK)}
          </a>
        </div>
      )}
      {mergedId !== null && (
        <div className="notice notice-info" role="status">
          <div className="notice-body">
            <div className="notice-title">
              {t(mergedIntoText(target !== null && target.id === mergedId ? target.sku : null, mergedId))}
            </div>
            <div>{t(MERGED_DETAIL)}</div>
          </div>
          <a
            className="banner-link"
            href={catalogSkuHref(mergedId)}
            onClick={navigateOnPlainClick(catalogSkuHref(mergedId), onNavigate)}
          >
            {t(MERGED_LINK)}
          </a>
        </div>
      )}

      <div className="page-head">
        <div className="sku-heading">
          <h1 className="page-title">{sku.skuCode}</h1>
          <span className="sku-status">{t(skuStatusText(sku.status))}</span>
        </div>
        <div className="catalog-links">
          <a href={productHref} onClick={navigateOnPlainClick(productHref, onNavigate)}>
            {t(PRODUCT_LINK)}
          </a>
          <a href={stockHref} onClick={navigateOnPlainClick(stockHref, onNavigate)}>
            {t(STOCK_LINK)}
          </a>
        </div>
      </div>

      <dl className="catalog-meta">
        <div>
          <dt>{t(SKU_ID)}</dt>
          <dd>{sku.skuId}</dd>
        </div>
        <div>
          <dt>
            {t(CREATED)}
            {t(MYT_LABEL)}
          </dt>
          <dd>
            <TimeText value={sku.createdAt} />
          </dd>
        </div>
        <div>
          <dt>
            {t(UPDATED)}
            {t(MYT_LABEL)}
          </dt>
          <dd>
            <TimeText value={sku.updatedAt} />
          </dd>
        </div>
      </dl>

      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(EDIT_TITLE)}</h2>
        </div>
        <EditNotice state={state} submission={editSubmission} onRetry={load} />
        <form className="catalog-form" noValidate onSubmit={save}>
          {merged ? (
            // 已合并的 SKU 只有清空条码一个动作（契约 §2.6 第 4 条）。
            <FormField id={barcodeId} label={t(BARCODE_LABEL)} hint={sku.barcode === null ? t(NO_BARCODE) : null}>
              {(control) => <input {...control} type="text" value={sku.barcode ?? ""} readOnly />}
            </FormField>
          ) : (
            <>
              <SkuFields
                values={form}
                errors={errors}
                marks={state.marks}
                hints
                readOnly={editLocked}
                onChange={change}
              />
              <FormField
                id={reasonId}
                label={t(REASON)}
                hint={t(REASON_HINT)}
                error={reasonError === null ? null : t(reasonError)}
              >
                {(control) => (
                  <input
                    {...control}
                    type="text"
                    value={form.reason}
                    readOnly={editLocked}
                    autoComplete="off"
                    onChange={(event) => change({ ...form, reason: event.target.value })}
                  />
                )}
              </FormField>
            </>
          )}
          {showSave && (
            <div className="catalog-actions">
              {state.edit.kind === "noChange" && (
                <div className="field-error" role="alert">
                  {t(NO_CHANGE)}
                </div>
              )}
              {saveBlocked(state) || statusLocked ? (
                // 在读这个 SKU、重读还没读到，或停用那边在路上、结果未知：不能点。
                <SubmitButton label={saveLabel} busy busyLabel={saveLabel} />
              ) : (
                <SubmitButton label={saveLabel} submission={editSubmission} onAbandon={abandonEdit} />
              )}
            </div>
          )}
        </form>
      </section>

      {!merged && (
        <section className="sku-section">
          {statusSubmission.phase === "unknown" && (
            <Notice
              kind="warning"
              title={t(UNKNOWN_NOTICE.title)}
              detail={`${t(UNKNOWN_NOTICE.detail)} ${t(ABANDON_HINT)}`}
              requestId={statusSubmission.last?.requestId ?? null}
            />
          )}
          {statusSubmission.phase !== "unknown" && statusOutcome.kind === "done" && (
            <Notice
              kind="success"
              title={t(STATUS_DONE[statusOutcome.action])}
              detail={statusOutcome.replayed ? t(REPLAYED_TEXT) : undefined}
            />
          )}
          {statusSubmission.phase !== "unknown" &&
            statusOutcome.kind === "rejected" &&
            (listingsHref === null ? (
              <Notice
                kind="error"
                title={t(statusOutcome.rejection.title)}
                detail={statusOutcome.rejection.detail === null ? undefined : t(statusOutcome.rejection.detail)}
                requestId={statusOutcome.rejection.requestId}
              />
            ) : (
              <LinkNotice
                kind="error"
                title={t(statusOutcome.rejection.title)}
                detail={statusOutcome.rejection.detail === null ? undefined : t(statusOutcome.rejection.detail)}
                requestId={statusOutcome.rejection.requestId}
                linkLabel={t(LISTINGS_LINK)}
                href={listingsHref}
                onNavigate={onNavigate}
              />
            ))}
          <div className="sku-section-head">
            <h2>{t(statusText.title)}</h2>
          </div>
          {/* 没有请求体、没有原因，也不弹确认框：后果写在这里。 */}
          <p className="catalog-note">{t(statusText.note)}</p>
          <div className="catalog-actions">
            {state.reading !== null || editLocked ? (
              <SubmitButton label={statusText.button} busy busyLabel={statusText.button} />
            ) : (
              <SubmitButton
                label={statusText.button}
                submission={statusSubmission}
                type="button"
                onClick={() => changeStatus(action)}
                onAbandon={abandonStatus}
              />
            )}
          </div>
        </section>
      )}
    </>
  );
}
