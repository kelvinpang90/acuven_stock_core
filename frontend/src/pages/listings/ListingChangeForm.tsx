// 改挂与解除平台商品（docs/ADMIN_FRONTEND.md 第 2.2、4.2、4.3、4.7、5 节；契约 §2.9 `listings.relink`、`listings.unlink`）。
// 与列表同一个路径，查询串带 form=relink 或 form=unlink 与 listing_id；返回、取消与成功后回到原来筛选的列表。打开时先读
// 这一条：不存在、读失败、已解除（改挂时还有入口已停用）都不显示表单。上面写平台、两个 ID 与现在挂的 SKU，正文带读到的
// version 作 expected_version。VERSION_CONFLICT 自动重读这一条、填的内容保留，按 api/listings.ts 的 `rereadOutcome` 分四种；
// 解除不另弹确认框。正文、回答、说明与链接都是 api/listings.ts 的纯函数，这里只接线。外观照 docs/design/admin-listings/ 的
// ListingRelink、ListingRelinkPhone、ListingUnlink、ListingUnlinkPhone 与 ListingFormStates 里改挂与解除的几块；
// 样式在 styles.css。

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import { catalogSkuHref, stockSkuHref } from "../../api/catalog";
import {
  ABANDON_HINT,
  BACK_TO_LISTINGS,
  CHANGE_QUOTA,
  EMPTY_CHANGE_FORM,
  NOT_FOUND_TEXT,
  WAS_PREFIX,
  alreadyTargetNotice,
  buildChangeBody,
  changeAbandonedHref,
  changeAnswer,
  changeAsideText,
  changeErrors,
  changedFrom,
  channelInactiveText,
  channelName,
  conflictRereadFailedText,
  conflictText,
  fetchListing,
  fetchSkusByIds,
  hasQuotaNotice,
  listingsHref,
  loadChangeForm,
  pickedSkuIssue,
  postChange,
  rereadInactiveSku,
  rereadOutcome,
  skuCodeOf,
  skuIssueText,
  skuShown,
  skuTakenHref,
  skuTakenText,
  targetSkuId,
  unlinkedNotice,
  type ChangeAction,
  type ChangeBody,
  type ChangeForm,
  type ChangeLoad,
  type Changed,
  type ListFilter,
  type Listing,
  type NoticeWithLink,
  type PlatformChannel,
  type SkuIssue,
  type SkusResult,
} from "../../api/listings";
import { modelIdText, resendsSentBody } from "../../api/stock";
import { Notice } from "../../components/display";
import { ABANDON, FormField, SkuPicker, UNKNOWN_NOTICE, submitButtonView, type PickedSku } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { canAbandon, edit, isLocked, open, type SubmissionConfig, type SubmissionState } from "../../lib/submission";
import { LinkNotice, deliver, navigateOnPlainClick } from "../catalog/SkuPage";

const TITLE: Readonly<Record<ChangeAction, Text>> = {
  relink: { zh: "改挂平台商品", en: "Relink platform listing" },
  unlink: { zh: "解除平台商品", en: "Unlink platform listing" },
};
const SUBMIT: Readonly<Record<ChangeAction, Text>> = {
  relink: { zh: "改挂", en: "Relink" },
  unlink: { zh: "解除", en: "Unlink" },
};
const CHECKED_SUBMIT: Readonly<Record<ChangeAction, Text>> = {
  relink: { zh: "核对过了，改挂", en: "Checked, relink" },
  unlink: { zh: "核对过了，解除", en: "Checked, unlink" },
};

const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const REREADING: Text = { zh: "正在重新读取这一条…", en: "Reloading this listing…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const ITEM_ID: Text = { zh: "平台商品 ID", en: "Platform item ID" };
const MODEL_ID: Text = { zh: "规格 ID", en: "Variation ID" };
const CURRENT_SKU: Text = { zh: "现在挂的 SKU", en: "Current SKU" };
const NEW_SKU: Text = { zh: "改挂到哪个 SKU（填编码）", en: "New SKU (enter its code)" };
const REASON: Text = { zh: "原因", en: "Reason" };
const REASON_HINT: Text = {
  zh: "必填，会写进变更记录。不写顾客姓名、电话、地址。",
  en: "Required. Saved in the change history. Do not enter customer names, phone numbers or addresses.",
};
const CANCEL: Text = { zh: "取消", en: "Cancel" };
const VIEW_LISTING: Text = { zh: "看那一条", en: "View listing" };

// 结果未知时可以放弃（第 4.3 节）；改挂与解除没有页面生成的业务引用。
const SUBMISSION_CONFIG: SubmissionConfig = { refKind: null, sameKeyOnly: false };

type Rejection =
  | {
      readonly kind: "skuTaken";
      readonly skuId: string;
      readonly skuShown: string;
      readonly taken: Listing | null;
      readonly listingId: string | null;
      readonly requestId: string | null;
    }
  | { readonly kind: "hasQuota"; readonly skuId: string; readonly quota: number | null; readonly requestId: string | null }
  | { readonly kind: "channelInactive"; readonly channelId: string; readonly requestId: string | null }
  | { readonly kind: "notice"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

/** VERSION_CONFLICT 之后：重读中、重读失败（不许提交）、读到了（`previousSkuId` 为 null 是 SKU 没变）。 */
type Conflict =
  | { readonly kind: "rereading" }
  | { readonly kind: "failed"; readonly text: Text; readonly requestId: string | null }
  | { readonly kind: "checked"; readonly previousSkuId: string | null };

interface ShownIssue {
  readonly issue: SkuIssue;
  /** 已合并时合并到的编码；读不到为 null（写 ID）。 */
  readonly targetCode: string | null;
}

interface Sent {
  readonly body: ChangeBody;
  /** 发出时页面上的那一条：同一提交重试与成功后都用它。 */
  readonly base: Listing;
  /** 成功提示里写的 SKU：改挂是改到的，解除是原来的。 */
  readonly skuCode: string;
}

interface RejectionNoticeProps {
  readonly action: ChangeAction;
  readonly rejection: Rejection;
  readonly base: Listing;
  readonly channels: readonly PlatformChannel[];
  readonly codes: SkusResult | null;
  readonly onNavigate: (to: string) => void;
}

/** 表单上面的被拒提示（LISTING_HAS_QUOTA、LISTING_SKU_TAKEN、入口已停用与其余的码）。 */
function RejectionNotice({ action, rejection, base, channels, codes, onNavigate }: RejectionNoticeProps) {
  const { t } = useLang();
  const platform = channelName(channels, base.channelId);
  switch (rejection.kind) {
    case "hasQuota": {
      const text = hasQuotaNotice(action, skuShown(codes, rejection.skuId), platform, rejection.quota, rejection.skuId);
      return (
        <LinkNotice
          kind="error"
          title={t(text.title)}
          detail={t(text.detail)}
          requestId={rejection.requestId}
          linkLabel={t(text.link.label)}
          href={text.link.href}
          onNavigate={onNavigate}
        />
      );
    }
    case "skuTaken": {
      const text = skuTakenText(action, rejection.skuShown, platform, rejection.taken, rejection.listingId);
      return (
        <LinkNotice
          kind="error"
          title={t(text.title)}
          detail={t(text.detail)}
          requestId={rejection.requestId}
          linkLabel={t(VIEW_LISTING)}
          href={skuTakenHref(base.channelId, rejection.skuId)}
          onNavigate={onNavigate}
        />
      );
    }
    case "channelInactive": {
      const text = channelInactiveText(channelName(channels, rejection.channelId), action);
      return <Notice kind="error" title={t(text.title)} detail={t(text.detail)} requestId={rejection.requestId} />;
    }
    case "notice":
      return (
        <Notice
          kind="error"
          title={t(rejection.title)}
          detail={rejection.detail === null ? undefined : t(rejection.detail)}
          requestId={rejection.requestId}
        />
      );
  }
}

interface ConflictNoticeProps {
  readonly conflict: Conflict;
  readonly onRetry: () => void;
}

/** VERSION_CONFLICT 之后的提示：标题由页面写，不用 errorText.ts 里讲配额的那句。 */
function ConflictNotice({ conflict, onRetry }: ConflictNoticeProps) {
  const { t } = useLang();
  switch (conflict.kind) {
    case "rereading":
      return <Notice kind="warning" title={t(conflictText(false).title)} detail={t(REREADING)} />;
    case "failed": {
      const text = conflictRereadFailedText(conflict.text);
      return (
        <Notice
          kind="warning"
          title={t(text.title)}
          detail={t(text.detail)}
          requestId={conflict.requestId}
          action={{ label: t(RETRY), onClick: onRetry }}
        />
      );
    }
    case "checked": {
      const text = conflictText(conflict.previousSkuId !== null);
      return <Notice kind="warning" title={t(text.title)} detail={t(text.detail)} />;
    }
  }
}

interface SubmitRowProps {
  readonly action: ChangeAction;
  readonly label: Text;
  readonly submission: SubmissionState;
  /** 重读中或重读失败：不许提交。 */
  readonly blocked: boolean;
  readonly onAbandon: () => void;
}

/** 提交按钮：解除平时是红色；结果未知时同 SubmitButton，是“用同一提交重试”与“放弃这次提交”。 */
function SubmitRow({ action, label, submission, blocked, onAbandon }: SubmitRowProps) {
  const { t } = useLang();
  const view = submitButtonView({ phase: submission.phase, canAbandon: canAbandon(submission), label });
  const danger = action === "unlink" && !view.retry && !view.disabled;
  return (
    <div className={view.retry ? "button-row button-row-stack" : "button-row"}>
      <button type="submit" className={danger ? "btn btn-danger" : "btn btn-primary"} disabled={view.disabled || blocked}>
        {t(view.label)}
      </button>
      {view.abandon && (
        <button type="button" className="btn" onClick={onAbandon}>
          {t(ABANDON)}
        </button>
      )}
    </div>
  );
}

interface SkuTextProps {
  readonly skuId: string;
  readonly codes: SkusResult | null;
  readonly onNavigate: (to: string) => void;
}

/** 现在挂的 SKU：读到编码时链到 SKU 页，读不到写 ID。 */
function SkuText({ skuId, codes, onNavigate }: SkuTextProps) {
  const code = skuCodeOf(codes, skuId);
  if (code === null) return <span className="listing-sku-id">{skuId}</span>;
  const href = catalogSkuHref(skuId);
  return (
    <a className="listing-facts-sku" href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
      {code}
    </a>
  );
}

export interface ListingChangeFormProps {
  readonly action: ChangeAction;
  /** 列表原来的筛选：返回、取消与成功后回到它。 */
  readonly filter: ListFilter;
  readonly listingId: string;
  readonly onNavigate: (to: string) => void;
  /** 改挂或解除了：页面回到列表，写在列表上面。 */
  readonly onChanged: (changed: Changed) => void;
}

export function ListingChangeForm({ action, filter, listingId, onNavigate, onChanged }: ListingChangeFormProps) {
  const { t } = useLang();
  const skuId = useId();
  const reasonId = useId();
  const [load, setLoad] = useState<ChangeLoad | { readonly kind: "loading" }>({ kind: "loading" });
  // 页面上的那一条：正文的 expected_version 取它的 version；VERSION_CONFLICT 重读后换成读到的。
  const [base, setBase] = useState<Listing | null>(null);
  const [codes, setCodes] = useState<SkusResult | null>(null);
  const [form, setForm] = useState<ChangeForm>(EMPTY_CHANGE_FORM);
  const [picked, setPicked] = useState<PickedSku | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const [issue, setIssue] = useState<ShownIssue | null>(null);
  const [rejection, setRejection] = useState<Rejection | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  // 重读出已解除或别人刚改到同一个 SKU：换掉表单。
  const [replaced, setReplaced] = useState<NoticeWithLink | null>(null);
  const [submission, setSubmission] = useState(() => open(SUBMISSION_CONFIG));
  // 发出过的正文：同一提交重试时原样再发，不按表单重拼。
  const [sent, setSent] = useState<Sent | null>(null);
  // 第几次读、第几次提交：迟到的回答丢掉。
  const loadSeq = useRef(0);
  const attempt = useRef(0);

  useEffect(() => {
    void loadChangeForm(action, listingId).then((result) => {
      if (loadSeq.current !== 0) return;
      setLoad(result);
      if (result.kind !== "ok") return;
      setBase(result.listing);
      setCodes(result.codes);
    });
  }, [action, listingId]);

  function reload() {
    loadSeq.current += 1;
    const mine = loadSeq.current;
    setLoad({ kind: "loading" });
    void loadChangeForm(action, listingId).then((result) => {
      if (mine !== loadSeq.current) return;
      setLoad(result);
      if (result.kind !== "ok") return;
      setBase(result.listing);
      setCodes(result.codes);
    });
  }

  /** SKU 字段下写哪一种不能用；已合并的按 ids 把合并到的换成编码。 */
  function showIssue(next: SkuIssue | null) {
    setIssue(next === null ? null : { issue: next, targetCode: null });
    if (next?.kind !== "merged" || next.targetId === null) return;
    const targetId = next.targetId;
    void fetchSkusByIds([targetId]).then((result) => {
      setIssue((current) => (current?.issue === next ? { issue: next, targetCode: skuCodeOf(result, targetId) } : current));
    });
  }

  function pick(sku: PickedSku | null) {
    setPicked(sku);
    showIssue(sku === null ? null : pickedSkuIssue(sku));
  }

  /** VERSION_CONFLICT 之后重读这一条；`target` 是改挂要改到的 SKU（解除为 null）。 */
  async function reread(mine: number, before: Listing, target: string | null, targetCode: string) {
    setConflict({ kind: "rereading" });
    const result = await fetchListing(listingId);
    if (mine !== attempt.current) return;
    if (result.kind !== "ok") {
      const failure = result.kind === "failed" ? result : { text: NOT_FOUND_TEXT, requestId: null };
      setConflict({ kind: "failed", text: failure.text, requestId: failure.requestId });
      return;
    }
    const outcome = rereadOutcome(action, before, result.listing, target);
    switch (outcome.kind) {
      case "unlinked":
        setReplaced(unlinkedNotice(action, "justNow", filter, listingId));
        return;
      case "alreadyTarget":
        setReplaced(alreadyTargetNotice(targetCode, filter));
        return;
      case "unchanged":
        setBase(outcome.listing);
        setConflict({ kind: "checked", previousSkuId: null });
        return;
      case "skuChanged": {
        setBase(outcome.listing);
        setConflict({ kind: "checked", previousSkuId: outcome.previousSkuId });
        // 现在挂的与原来的都换成编码；读失败时留着原来的（原来那个的编码已有）。
        const fresh = await fetchSkusByIds([outcome.listing.skuId, outcome.previousSkuId]);
        if (mine === attempt.current && fresh.kind === "ok") setCodes(fresh);
        return;
      }
    }
  }

  async function send(next: Sent, channels: readonly PlatformChannel[]) {
    attempt.current += 1;
    const mine = attempt.current;
    setSent(next);
    setRejection(null);
    setConflict(null);
    setShowErrors(false);
    const answer = await deliver(submission, setSubmission, (key) => postChange(action, next.body, key));
    if (answer === null || mine !== attempt.current) return;
    const { body, base: sentBase, skuCode } = next;
    const outcome = changeAnswer(answer);
    switch (outcome.kind) {
      case "changed":
        onChanged(changedFrom(action, outcome.listing, sentBase, body, channels, skuCode, outcome.replayed));
        return;
      case "conflict":
        // 填的内容保留；再交用读到的版本与新的提交键（business 回答之后提交键已换新）。
        await reread(mine, sentBase, targetSkuId(body), skuCode);
        return;
      case "unlinked":
        setReplaced(unlinkedNotice(action, "justNow", filter, listingId));
        return;
      case "hasQuota":
        setRejection({
          kind: "hasQuota",
          skuId: outcome.skuId ?? sentBase.skuId,
          quota: outcome.quota,
          requestId: outcome.requestId,
        });
        return;
      case "skuTaken": {
        const rejected = {
          kind: "skuTaken",
          skuId: targetSkuId(body) ?? sentBase.skuId,
          skuShown: skuCode,
          taken: null,
          listingId: outcome.listingId,
          requestId: outcome.requestId,
        } as const;
        setRejection(rejected);
        if (outcome.listingId === null) return;
        const taken = await fetchListing(outcome.listingId);
        if (mine !== attempt.current || taken.kind !== "ok") return;
        setRejection({ ...rejected, taken: taken.listing });
        return;
      }
      case "channelInactive":
        setRejection({
          kind: "channelInactive",
          channelId: outcome.channelId ?? sentBase.channelId,
          requestId: outcome.requestId,
        });
        return;
      case "skuIssue": {
        if (outcome.issue !== "reread") {
          showIssue(outcome.issue);
          return;
        }
        // SkuPicker 不给所属商品的状态：重读这个 SKU 才分得清。
        const target = targetSkuId(body);
        if (target === null) return;
        const inactive = await rereadInactiveSku(target);
        if (mine === attempt.current) showIssue(inactive);
        return;
      }
      case "notice":
        setRejection({ kind: "notice", title: outcome.title, detail: outcome.detail, requestId: outcome.requestId });
        return;
      case "none":
        return;
    }
  }

  const back = listingsHref(filter);
  const backLink = (
    <a className="back-link" href={back} onClick={navigateOnPlainClick(back, onNavigate)}>
      {t(BACK_TO_LISTINGS)}
    </a>
  );
  const linkNotice = (kind: "info" | "error", notice: NoticeWithLink) => (
    <LinkNotice
      kind={kind}
      title={t(notice.title)}
      detail={t(notice.detail)}
      linkLabel={t(notice.link.label)}
      href={notice.link.href}
      onNavigate={onNavigate}
    />
  );

  if (replaced !== null || load.kind !== "ok" || base === null) {
    let body: ReactNode;
    if (replaced !== null) {
      body = linkNotice("info", replaced);
    } else {
      switch (load.kind) {
        case "notFound":
          body = (
            <LinkNotice
              kind="error"
              title={t(NOT_FOUND_TEXT)}
              linkLabel={t(BACK_TO_LISTINGS)}
              href={back}
              onNavigate={onNavigate}
            />
          );
          break;
        case "alreadyUnlinked":
          body = linkNotice("info", unlinkedNotice(action, "opened", filter, listingId));
          break;
        case "channelInactive": {
          const text = channelInactiveText(load.platform, null);
          body = linkNotice("error", { ...text, link: { label: BACK_TO_LISTINGS, href: back } });
          break;
        }
        case "failed":
          // 读失败不显示表单，给重试。
          body = (
            <Notice
              kind="error"
              title={t(load.text)}
              requestId={load.requestId}
              action={{ label: t(RETRY), onClick: reload }}
            />
          );
          break;
        default:
          body = (
            <div className="table-message" role="status">
              {t(LOADING)}
            </div>
          );
      }
    }
    return (
      <>
        {backLink}
        <h1 className="page-title">{t(TITLE[action])}</h1>
        {body}
      </>
    );
  }

  const channels = load.channels;
  const platform = channelName(channels, base.channelId);
  const aside = changeAsideText(action, platform);
  const quotaHref = stockSkuHref(base.skuId);
  const locked = isLocked(submission);
  const inFlight = submission.phase === "submitting" || submission.phase === "waiting";
  const blocked = conflict?.kind === "rereading" || conflict?.kind === "failed";
  const errors = showErrors ? changeErrors(action, form, base, picked) : null;
  const fieldError = (text: Text | null | undefined) => (text == null ? null : t(text));
  // 查到时就看出的与提交后才知道的 SKU 不能用都写在 SKU 字段下。
  const skuError = issue !== null ? t(skuIssueText(issue.issue, issue.targetCode)) : fieldError(errors?.sku);
  const previousSkuId = conflict?.kind === "checked" ? conflict.previousSkuId : null;
  const submitLabel = conflict?.kind === "checked" ? CHECKED_SUBMIT[action] : SUBMIT[action];

  function change(next: ChangeForm) {
    if (isLocked(submission)) return;
    // 键发出过（确定未生效、会话类拒绝之后）再改内容就换新键。
    setSubmission((current) => (isLocked(current) ? current : edit(current)));
    setForm(next);
  }

  function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (base === null || inFlight || blocked) return;
    if (resendsSentBody(submission) && sent !== null) {
      void send(sent, channels);
      return;
    }
    const result = buildChangeBody(action, form, base, picked);
    switch (result.kind) {
      case "invalid":
        setShowErrors(true);
        return;
      case "skuIssue":
        showIssue(result.issue);
        return;
      case "ready": {
        const target = targetSkuId(result.body);
        const skuCode = target === null ? skuShown(codes, base.skuId) : (picked?.sku_code ?? target);
        void send({ body: result.body, base, skuCode }, channels);
        return;
      }
    }
  }

  function retryReread() {
    if (base === null || sent === null) return;
    void reread(attempt.current, base, targetSkuId(sent.body), sent.skuCode);
  }

  /** 放弃结果未知的提交：回到列表，只按这一条的入口过滤、不带状态与 SKU；填的内容不留。 */
  function abandonChange() {
    if (!canAbandon(submission) || base === null) return;
    onNavigate(changeAbandonedHref(sent?.base.channelId ?? base.channelId));
  }

  return (
    <>
      {backLink}
      <h1 className="page-title">{t(TITLE[action])}</h1>
      <dl className="listing-facts">
        <div>
          <dt>{t(PLATFORM)}</dt>
          <dd>{t(platform)}</dd>
        </div>
        <div>
          <dt>{t(ITEM_ID)}</dt>
          <dd>{base.platformItemId}</dd>
        </div>
        <div>
          <dt>{t(MODEL_ID)}</dt>
          <dd>{t(modelIdText(base.platformModelId))}</dd>
        </div>
        <div>
          <dt>{t(CURRENT_SKU)}</dt>
          <dd>
            <SkuText skuId={base.skuId} codes={codes} onNavigate={onNavigate} />
          </dd>
        </div>
      </dl>
      <div className="listing-form-card">
        <div className="listing-form-main">
          {submission.phase === "unknown" && (
            <Notice
              kind="warning"
              title={t(UNKNOWN_NOTICE.title)}
              detail={t(UNKNOWN_NOTICE.detail)}
              requestId={submission.last?.requestId ?? null}
            />
          )}
          {submission.phase !== "unknown" && conflict !== null && (
            <ConflictNotice conflict={conflict} onRetry={retryReread} />
          )}
          {submission.phase !== "unknown" && rejection !== null && (
            <RejectionNotice
              action={action}
              rejection={rejection}
              base={base}
              channels={channels}
              codes={codes}
              onNavigate={onNavigate}
            />
          )}
          {previousSkuId !== null && (
            <div className="listing-conflict">
              <dl className="listing-conflict-facts">
                <div>
                  <dt>{t(CURRENT_SKU)}</dt>
                  <dd>{skuShown(codes, base.skuId)}</dd>
                </div>
              </dl>
              <div>
                <span className="badge badge-warning">
                  {t(WAS_PREFIX)}
                  {skuShown(codes, previousSkuId)}
                </span>
              </div>
            </div>
          )}
          <form className="catalog-form" noValidate onSubmit={submitForm}>
            {action === "relink" && (
              <SkuPicker
                id={skuId}
                label={t(NEW_SKU)}
                value={form.skuCode}
                readOnly={locked}
                error={skuError}
                onChange={(value) => {
                  setIssue(null);
                  change({ ...form, skuCode: value });
                }}
                onPick={pick}
              />
            )}
            <FormField id={reasonId} label={t(REASON)} hint={t(REASON_HINT)} error={fieldError(errors?.reason)}>
              {(control) => (
                <input
                  {...control}
                  type="text"
                  value={form.reason}
                  readOnly={locked}
                  autoComplete="off"
                  onChange={(event) => change({ ...form, reason: event.target.value })}
                />
              )}
            </FormField>
            <div className="catalog-actions catalog-actions-row listing-form-actions">
              <SubmitRow
                action={action}
                label={submitLabel}
                submission={submission}
                blocked={blocked}
                onAbandon={abandonChange}
              />
              {submission.phase !== "unknown" && (
                <button type="button" className="btn" disabled={inFlight} onClick={() => onNavigate(back)}>
                  {t(CANCEL)}
                </button>
              )}
            </div>
            {submission.phase === "unknown" && <p className="catalog-hint">{t(ABANDON_HINT)}</p>}
          </form>
        </div>
        <aside className="listing-form-aside">
          <div className="listing-form-aside-title">{t(aside.title)}</div>
          <ul>
            {aside.points.map((point) => (
              <li key={point.en}>{t(point)}</li>
            ))}
          </ul>
          <div className="listing-form-aside-link">
            <a href={quotaHref} onClick={navigateOnPlainClick(quotaHref, onNavigate)}>
              {t(CHANGE_QUOTA)}
            </a>
          </div>
        </aside>
      </div>
    </>
  );
}
