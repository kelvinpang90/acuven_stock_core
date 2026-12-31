// 挂上平台商品（docs/ADMIN_FRONTEND.md 第 2.2、4.2、4.3、4.7、5 节；契约 §2.9 `listings.link`）：平台（只列启用的入口）、
// 平台商品 ID、规格 ID、SKU（SkuPicker）、原因。与列表同一个路径，查询串带 form=link（重新挂上另带 listing_id，先读那一条、
// 照它填好）；返回、取消与成功后回到原来筛选的列表。两个专有 409、入口已停用与 SKU 不能用的说明，正文与格式检查都在
// api/listings.ts 的纯函数里，这里只接线。外观照 docs/design/admin-listings/ 的 ListingLink、ListingLinkPhone 与
// ListingFormStates 里挂上的几块；样式在 styles.css。LISTING_ALREADY_LINKED 给“去改挂”，打开那一条的改挂
// （ListingChangeForm）。空表单先选网址里的 channel_id（从平台读规格的“去手填”带过来，CORE-TASK-165），
// 它不是启用中的平台入口时照旧选第一个启用的。

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import {
  ABANDON_HINT,
  NOT_FOUND_TEXT,
  abandonedHref,
  alreadyLinkedLink,
  alreadyLinkedText,
  buildLinkBody,
  channelInactiveText,
  channelName,
  channelOptionText,
  fetchListing,
  fetchSkusByIds,
  linkAnswer,
  linkErrors,
  linkableChannels,
  linkedFrom,
  listingsHref,
  loadLinkForm,
  pickedSkuIssue,
  postLink,
  rereadInactiveSku,
  skuCodeOf,
  skuIssueText,
  skuShown,
  skuTakenHref,
  skuTakenText,
  emptyLinkForm,
  type FormLoad,
  type LinkBody,
  type LinkForm,
  type ListFilter,
  type Linked,
  type Listing,
  type PlatformChannel,
  type SkuIssue,
} from "../../api/listings";
import { resendsSentBody } from "../../api/stock";
import { Notice } from "../../components/display";
import { FormField, SkuPicker, SubmitButton, UNKNOWN_NOTICE, type PickedSku } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { canAbandon, edit, isLocked, open, type SubmissionConfig } from "../../lib/submission";
import { LinkNotice, deliver, navigateOnPlainClick } from "../catalog/SkuPage";

export const LINK_TITLE: Text = { zh: "挂上平台商品", en: "Link platform listing" };
export const BACK: Text = { zh: "返回平台商品", en: "Back to platform listings" };

const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const ITEM_ID: Text = { zh: "平台商品 ID", en: "Platform item ID" };
const ITEM_HINT: Text = { zh: "照卖家后台的填。", en: "Copy it from Seller Centre." };
const MODEL_ID: Text = { zh: "规格 ID", en: "Variation ID" };
const MODEL_HINT: Text = { zh: "没有规格的商品填减号 -", en: "Enter a hyphen - if the item has no variations." };
const REASON: Text = { zh: "原因", en: "Reason" };
const REASON_HINT: Text = {
  zh: "必填，会写进变更记录。不写顾客姓名、电话、地址。",
  en: "Required. Saved in the change history. Do not enter customer names, phone numbers or addresses.",
};
const LINK: Text = { zh: "挂上", en: "Link" };
const CANCEL: Text = { zh: "取消", en: "Cancel" };
const VIEW_LISTING: Text = { zh: "看那一条", en: "View listing" };
const NO_CHANNEL: Text = { zh: "没有启用的平台入口", en: "No active platform channel" };
const AFTER_TITLE: Text = { zh: "挂上之后", en: "After linking" };
const AFTER_POINTS: readonly Text[] = [
  { zh: "这个规格的新订单扣这个 SKU 的库存。", en: "New orders for this variation take stock from this SKU." },
  {
    zh: "还没有配额：要再去给这个 SKU 分配额，平台才有得卖。",
    en: "There is no quota yet. Give this SKU quota so the platform has stock to sell.",
  },
  { zh: "一个 SKU 在一个平台上只能挂一个规格。", en: "A SKU can have only one variation per platform." },
];

// 结果未知时可以放弃（第 4.3 节）；挂上没有页面生成的业务引用。
const SUBMISSION_CONFIG: SubmissionConfig = { refKind: null, sameKeyOnly: false };

type Rejection =
  | {
      readonly kind: "alreadyLinked";
      readonly listingId: string | null;
      readonly skuShown: string | null;
      readonly requestId: string | null;
    }
  | {
      readonly kind: "skuTaken";
      readonly channelId: string;
      readonly skuId: string;
      readonly skuShown: string;
      readonly taken: Listing | null;
      readonly listingId: string | null;
      readonly requestId: string | null;
    }
  | { readonly kind: "channelInactive"; readonly channelId: string; readonly requestId: string | null }
  | { readonly kind: "notice"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

interface ShownIssue {
  readonly issue: SkuIssue;
  /** 已合并时合并到的编码；读不到为 null（写 ID）。 */
  readonly targetCode: string | null;
}

interface Sent {
  readonly body: LinkBody;
  readonly skuCode: string;
}

interface RejectionNoticeProps {
  readonly rejection: Rejection;
  readonly channels: readonly PlatformChannel[];
  readonly filter: ListFilter;
  readonly onNavigate: (to: string) => void;
}

/** 表单上面的被拒提示（两个专有 409、入口已停用与其余的码）。 */
function RejectionNotice({ rejection, channels, filter, onNavigate }: RejectionNoticeProps) {
  const { t } = useLang();
  switch (rejection.kind) {
    case "alreadyLinked": {
      const text = alreadyLinkedText(rejection.skuShown);
      const link = alreadyLinkedLink(filter, rejection.listingId);
      if (link === null) {
        return <Notice kind="error" title={t(text.title)} detail={t(text.detail)} requestId={rejection.requestId} />;
      }
      return (
        <LinkNotice
          kind="error"
          title={t(text.title)}
          detail={t(text.detail)}
          requestId={rejection.requestId}
          linkLabel={t(link.label)}
          href={link.href}
          onNavigate={onNavigate}
        />
      );
    }
    case "skuTaken": {
      const platform = channelName(channels, rejection.channelId);
      const text = skuTakenText("link", rejection.skuShown, platform, rejection.taken, rejection.listingId);
      return (
        <LinkNotice
          kind="error"
          title={t(text.title)}
          detail={t(text.detail)}
          requestId={rejection.requestId}
          linkLabel={t(VIEW_LISTING)}
          href={skuTakenHref(rejection.channelId, rejection.skuId)}
          onNavigate={onNavigate}
        />
      );
    }
    case "channelInactive": {
      const text = channelInactiveText(channelName(channels, rejection.channelId), "link");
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

export interface ListingFormPageProps {
  /** 列表原来的筛选：返回、取消与成功后回到它。 */
  readonly filter: ListFilter;
  /** 重新挂上：先读这一条。 */
  readonly listingId: string | null;
  readonly onNavigate: (to: string) => void;
  /** 挂上了：页面回到列表，写在列表上面。 */
  readonly onLinked: (linked: Linked) => void;
}

export function ListingFormPage({ filter, listingId, onNavigate, onLinked }: ListingFormPageProps) {
  const { t } = useLang();
  const channelId = useId();
  const itemId = useId();
  const modelId = useId();
  const skuId = useId();
  const reasonId = useId();
  const [load, setLoad] = useState<FormLoad | { readonly kind: "loading" }>({ kind: "loading" });
  const [form, setForm] = useState<LinkForm | null>(null);
  const [picked, setPicked] = useState<PickedSku | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const [issue, setIssue] = useState<ShownIssue | null>(null);
  const [rejection, setRejection] = useState<Rejection | null>(null);
  const [submission, setSubmission] = useState(() => open(SUBMISSION_CONFIG));
  // 发出过的正文：同一提交重试时原样再发，不按表单重拼。
  const [sent, setSent] = useState<Sent | null>(null);
  // 第几次读、第几次提交：迟到的回答丢掉。
  const loadSeq = useRef(0);
  const attempt = useRef(0);

  // 空表单先选网址里的入口（启用中的平台入口时），没有时照旧选第一个启用的。
  const preferredChannel = filter.channelId;

  useEffect(() => {
    void loadLinkForm(listingId).then((result) => {
      if (loadSeq.current !== 0) return;
      setLoad(result);
      if (result.kind === "ok") setForm(result.prefill ?? emptyLinkForm(result.channels, preferredChannel));
    });
  }, [listingId, preferredChannel]);

  function reload() {
    loadSeq.current += 1;
    const mine = loadSeq.current;
    setLoad({ kind: "loading" });
    void loadLinkForm(listingId).then((result) => {
      if (mine !== loadSeq.current) return;
      setLoad(result);
      if (result.kind === "ok") setForm(result.prefill ?? emptyLinkForm(result.channels, preferredChannel));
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

  async function send(next: Sent, channels: readonly PlatformChannel[]) {
    attempt.current += 1;
    const mine = attempt.current;
    setSent(next);
    setRejection(null);
    setShowErrors(false);
    const answer = await deliver(submission, setSubmission, (key) => postLink(next.body, key));
    if (answer === null || mine !== attempt.current) return;
    const { body, skuCode } = next;
    const outcome = linkAnswer(answer);
    switch (outcome.kind) {
      case "linked":
        onLinked(linkedFrom(outcome.listing, body, channels, skuCode, outcome.replayed));
        return;
      case "alreadyLinked": {
        // 先写 ID，读到编码再换。
        const linkedSku = outcome.skuId;
        const base = { kind: "alreadyLinked", listingId: outcome.listingId, requestId: outcome.requestId } as const;
        setRejection({ ...base, skuShown: linkedSku });
        if (linkedSku === null) return;
        const codes = await fetchSkusByIds([linkedSku]);
        if (mine !== attempt.current) return;
        setRejection({ ...base, skuShown: skuShown(codes, linkedSku) });
        return;
      }
      case "skuTaken": {
        const base = {
          kind: "skuTaken",
          channelId: body.channel_id,
          skuId: body.sku_id,
          skuShown: skuCode,
          taken: null,
          listingId: outcome.listingId,
          requestId: outcome.requestId,
        } as const;
        setRejection(base);
        if (outcome.listingId === null) return;
        const taken = await fetchListing(outcome.listingId);
        if (mine !== attempt.current || taken.kind !== "ok") return;
        setRejection({ ...base, taken: taken.listing });
        return;
      }
      case "channelInactive":
        setRejection({
          kind: "channelInactive",
          channelId: outcome.channelId ?? body.channel_id,
          requestId: outcome.requestId,
        });
        return;
      case "skuIssue": {
        if (outcome.issue !== "reread") {
          showIssue(outcome.issue);
          return;
        }
        // SkuPicker 不给所属商品的状态：重读这个 SKU 才分得清。
        const reread = await rereadInactiveSku(body.sku_id);
        if (mine === attempt.current) showIssue(reread);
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
      {t(BACK)}
    </a>
  );

  if (load.kind !== "ok" || form === null) {
    let body: ReactNode;
    switch (load.kind) {
      case "notFound":
        body = <LinkNotice kind="error" title={t(NOT_FOUND_TEXT)} linkLabel={t(BACK)} href={back} onNavigate={onNavigate} />;
        break;
      case "channelInactive": {
        const text = channelInactiveText(load.platform, null);
        body = (
          <LinkNotice
            kind="error"
            title={t(text.title)}
            detail={t(text.detail)}
            linkLabel={t(BACK)}
            href={back}
            onNavigate={onNavigate}
          />
        );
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
    return (
      <>
        {backLink}
        <h1 className="page-title">{t(LINK_TITLE)}</h1>
        {body}
      </>
    );
  }

  const channels = load.channels;
  const linkable = linkableChannels(channels);
  const locked = isLocked(submission);
  const inFlight = submission.phase === "submitting" || submission.phase === "waiting";
  const errors = showErrors ? linkErrors(form, channels, picked) : null;
  const fieldError = (text: Text | null | undefined) => (text == null ? null : t(text));
  // 查到时就看出的与提交后才知道的 SKU 不能用都写在 SKU 字段下。
  const skuError = issue !== null ? t(skuIssueText(issue.issue, issue.targetCode)) : fieldError(errors?.sku);
  const channelKnown = linkable.some((channel) => channel.channelId === form.channelId);

  function change(next: LinkForm) {
    if (isLocked(submission)) return;
    // 键发出过（确定未生效、会话类拒绝之后）再改内容就换新键。
    setSubmission((current) => (isLocked(current) ? current : edit(current)));
    setForm(next);
  }

  function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (form === null || inFlight) return;
    if (resendsSentBody(submission) && sent !== null) {
      void send(sent, channels);
      return;
    }
    const result = buildLinkBody(form, channels, picked);
    switch (result.kind) {
      case "invalid":
        setShowErrors(true);
        return;
      case "skuIssue":
        showIssue(result.issue);
        return;
      case "ready":
        void send({ body: result.body, skuCode: picked?.sku_code ?? result.body.sku_id }, channels);
        return;
    }
  }

  /** 放弃结果未知的提交：回到列表，只按这个入口与 SKU 过滤、不带状态；填的内容不留。 */
  function abandonLink() {
    if (!canAbandon(submission)) return;
    onNavigate(sent === null ? back : abandonedHref(sent.body));
  }

  return (
    <>
      {backLink}
      <h1 className="page-title">{t(LINK_TITLE)}</h1>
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
          {submission.phase !== "unknown" && rejection !== null && (
            <RejectionNotice rejection={rejection} channels={channels} filter={filter} onNavigate={onNavigate} />
          )}
          <form className="catalog-form" noValidate onSubmit={submitForm}>
            <FormField id={channelId} label={t(PLATFORM)} error={fieldError(errors?.channel)}>
              {(control) => (
                <select
                  {...control}
                  value={form.channelId}
                  disabled={locked}
                  onChange={(event) => change({ ...form, channelId: event.target.value })}
                >
                  {!channelKnown && <option value={form.channelId}>{t(NO_CHANNEL)}</option>}
                  {linkable.map((channel) => (
                    <option key={channel.channelId} value={channel.channelId}>
                      {t(channelOptionText(channel))}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
            <FormField id={itemId} label={t(ITEM_ID)} hint={t(ITEM_HINT)} error={fieldError(errors?.itemId)}>
              {(control) => (
                <input
                  {...control}
                  type="text"
                  value={form.itemId}
                  readOnly={locked}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => change({ ...form, itemId: event.target.value })}
                />
              )}
            </FormField>
            <FormField id={modelId} label={t(MODEL_ID)} hint={t(MODEL_HINT)} error={fieldError(errors?.modelId)}>
              {(control) => (
                <input
                  {...control}
                  type="text"
                  value={form.modelId}
                  readOnly={locked}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => change({ ...form, modelId: event.target.value })}
                />
              )}
            </FormField>
            <SkuPicker
              id={skuId}
              value={form.skuCode}
              lookupOnMount={form.skuCode !== ""}
              readOnly={locked}
              error={skuError}
              onChange={(value) => {
                setIssue(null);
                change({ ...form, skuCode: value });
              }}
              onPick={pick}
            />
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
              <SubmitButton label={LINK} submission={submission} onAbandon={abandonLink} />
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
          <div className="listing-form-aside-title">{t(AFTER_TITLE)}</div>
          <ul>
            {AFTER_POINTS.map((point) => (
              <li key={point.en}>{t(point)}</li>
            ))}
          </ul>
        </aside>
      </div>
    </>
  );
}
