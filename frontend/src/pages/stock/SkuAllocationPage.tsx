// 单个 SKU 的配额页（docs/ADMIN_FRONTEND.md 第 2.2、4.2、4.3、4.4、4.6、4.7、5.3 节；契约 §3.1）：账面各量，改安全库存与
// 各平台入口的配额（旁边是按新值算的未分配预览），两种冲突自动重读后新旧并排，平台商品与配额变更记录。
// 正文、预览、冲突、提示与解析都在 api/stock.ts 的纯函数里，这里只接线。桌面的配额是表格，手机上同一张表由
// styles.css 排成一条一条；下面两块桌面是表格、手机是列表。
// 外观照 docs/design/admin-stock/ 的 SkuAllocation、SkuAllocationPhone、SkuConflict、SkuConflictPhone、SkuAllocationStates；
// 样式在 styles.css。改配额与平台商品之间是两个平台现在的情况（CORE-TASK-184，SkuPlatformPanel.tsx）：那边的提交在路上
// 或结果未知时改配额不能提交，反过来也一样；那边提交之后重读这个 SKU，不冲掉改配额表单里没保存的内容。右上角的看流水
// 链到流水页（CORE-TASK-176，api/ledger.ts 拼网址）。平台商品一块的右上角与没有内容时去平台商品页（按这个 SKU 过滤），
// NO_ACTIVE_LISTING 与 MANUAL_CHECK_OVERDUE 的提示条右边去平台商品页与人工核对页（CORE-TASK-148，地址由 api/stock.ts 拼）。

import { useEffect, useId, useReducer, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";

import { VIEW_LEDGER, skuLedgerHref } from "../../api/ledger";
import {
  FIGURE_LABELS,
  INITIAL_SKU_PAGE,
  LISTINGS_LINK,
  NO_CHANGE,
  QUOTA_FORMAT,
  REPLAYED_TEXT,
  SAFETY_STOCK_FORMAT,
  SAVED_TITLE,
  buildAllocationBody,
  changeLineText,
  channelDiff,
  channelName,
  conflictCode,
  conflictNotice,
  currentUnallocatedText,
  fetchChanges,
  fetchListings,
  fetchSku,
  formErrors,
  initialList,
  isPlainClick,
  listArrived,
  listingIdsText,
  listingStatusText,
  manualReminders,
  modeLabel,
  modelIdText,
  nowText,
  platformName,
  postAllocation,
  previewHintText,
  previewUnallocated,
  readyConflict,
  reasonLineText,
  reasonProblemText,
  resendsSentBody,
  saveBlocked,
  skuListingsHref,
  skuPageReducer,
  skuStatusText,
  startListLoad,
  wasText,
  type AllocationBody,
  type AllocationChange,
  type AllocationForm,
  type ChannelCell,
  type ConflictDiff,
  type FormErrors,
  type ListState,
  type OverviewRow,
  type Preview,
  type ReadPurpose,
  type SaveOutcome,
  type SkuAllocation,
  type SkuListing,
  type ValuePair,
} from "../../api/stock";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { Notice, Qty, TimeText, requestIdText } from "../../components/display";
import { ABANDON, ConfirmDialog, SubmitButton, UNKNOWN_NOTICE } from "../../components/form";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { canNext, canPrev, currentAfter, firstPage, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { HOME_PATH } from "../../lib/router";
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
import { SkuPlatformPanel, usePlatformOps } from "./SkuPlatformPanel";

export const SKU_ALLOCATION_TITLE: Text = { zh: "SKU 配额", en: "SKU quota" };

const BACK: Text = { zh: "返回库存总览", en: "Back to stock overview" };
const READ_AT: Text = { zh: "读取时间", en: "Read at" };
const RELOAD: Text = { zh: "重新读取", en: "Reload" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const NOT_FOUND: Text = {
  zh: "这个 SKU 不存在，或在库存池里还没有记录",
  en: "This SKU does not exist, or has no record in this stock pool yet",
};

const STOCK_BALANCE: Text = { zh: "账面", en: "Book balance" };
const RESERVED: Text = { zh: "已预留", en: "Reserved" };
const UNAVAILABLE: Text = { zh: "不可售", en: "Unavailable" };
const PAID_PENDING: Text = { zh: "已付款待发", en: "Paid, awaiting dispatch" };
const AVAILABLE: Text = { zh: "可用", en: "Available" };

const CHANGE_QUOTA: Text = { zh: "改配额", en: "Change quota" };
const ITEM: Text = { zh: "项目", en: "Item" };
const NOW: Text = { zh: "现在", en: "Now" };
const PENDING: Text = { zh: "已售未扣", en: "Sold, not yet deducted" };
const NEW_VALUE: Text = { zh: "改成", en: "New value" };
const VALUE: Text = { zh: "数量", en: "Value" };
const BEFORE: Text = { zh: "原来读到", en: "Before" };
const NOW_READ: Text = { zh: "刚读到", en: "Now" };
const SAFETY_STOCK: Text = { zh: "安全库存", en: "Safety stock" };
const SAFETY_NOTE: Text = { zh: "不分给任何平台", en: "Not given to any platform" };
const SAFETY_INPUT: Text = { zh: "安全库存改成", en: "New safety stock" };
const AWAITING: Text = { zh: "待生效", en: "Awaiting confirmation" };
const UNDER_REVIEW: Text = { zh: "待核对", en: "Under review" };
const REASON: Text = { zh: "原因", en: "Reason" };
const REASON_HINT: Text = {
  zh: "必填，会写进变更记录。不写顾客姓名、电话、地址。",
  en: "Required. Saved in the change history. Do not enter customer names, phone numbers or addresses.",
};
const SAVE: Text = { zh: "保存配额", en: "Save quota" };
const CONFIRM_SAVE: Text = { zh: "核对过了，保存配额", en: "Checked, save quota" };

const AFTER_CHANGE: Text = { zh: "改了之后", en: "After this change" };
// 接在数字后面。
const OVER_ALLOCATED_INLINE: Text = { zh: "超额", en: "over-allocated" };
const PREVIEW_NOTE: Text = {
  zh: "这是预览，提交时按服务器当时的数判定。",
  en: "Preview only. The server checks again with its own numbers when you save.",
};

const ABANDON_HINT: Text = {
  zh: "放弃前先看下面的配额变更记录，确认这次没有生效。",
  en: "Before you discard it, check the quota change history below to see whether it went through.",
};
const ABANDON_TITLE: Text = { zh: "放弃这次提交？", en: "Discard this submission?" };
const ABANDON_BODY: Text = {
  zh: "先看下面的配额变更记录：有这次的改动，就是已经生效了，不要再交一次。放弃之后表单解锁，再保存是新的一次提交。",
  en: "Check the quota change history below first. If it shows this change, it already went through, so do not save it again. After you discard, the form unlocks and saving again is a new submission.",
};
const CANCEL: Text = { zh: "返回", en: "Back" };

const LISTINGS: Text = { zh: "平台商品", en: "Platform listings" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const ITEM_ID: Text = { zh: "平台商品 ID", en: "Platform item ID" };
const MODEL_ID: Text = { zh: "规格 ID", en: "Variation ID" };
const STATUS: Text = { zh: "状态", en: "Status" };
const LISTINGS_EMPTY: Text = {
  zh: "这个 SKU 还没有挂平台商品：挂上之后才能加配额",
  en: "This SKU has no platform listing yet. Link one before you add quota.",
};

const CHANGES: Text = { zh: "配额变更记录", en: "Quota change history" };
const TIME: Text = { zh: "时间", en: "Time" };
const CHANGE: Text = { zh: "改动", en: "Change" };
const ACTOR: Text = { zh: "操作人（账号 ID）", en: "Changed by (account ID)" };
const CHANGES_EMPTY: Text = { zh: "还没有改过配额", en: "The quota has not been changed yet" };

function quotaInputLabel(platform: Text): Text {
  return { zh: `${platform.zh} 的配额改成`, en: `New ${platform.en} quota` };
}

// 结果未知时可以放弃（第 4.3 节）；改配额没有页面生成的业务引用。
const SUBMISSION_CONFIG: SubmissionConfig = { refKind: null, sameKeyOnly: false };

const QUANTITIES: readonly [Text, (row: OverviewRow) => number, boolean][] = [
  [STOCK_BALANCE, (row) => row.stockBalance, false],
  [RESERVED, (row) => row.reserved, false],
  [UNAVAILABLE, (row) => row.unavailable, false],
  [PAID_PENDING, (row) => row.paidPendingDispatch, false],
  [AVAILABLE, (row) => row.available, true],
];

/** 站内链接：左键、不带修饰键时由页面跳转，其余交给浏览器。 */
function goTo(href: string, onNavigate: (to: string) => void) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// --- 改配额的一行 ---

interface QuotaRowProps {
  readonly id: string;
  readonly name: Text;
  readonly sub: Text | null;
  /** 刚读到的数；安全库存没有已售未扣，给 null。 */
  readonly value: number;
  readonly pending: number | null;
  /** 冲突重读后：原来读到的与刚读到的；平时为 null。 */
  readonly valuePair: ValuePair | null;
  readonly pendingPair: ValuePair | null;
  readonly conflict: boolean;
  readonly badges: ReactNode;
  readonly inputLabel: Text;
  readonly input: string;
  readonly error: Text | null;
  readonly locked: boolean;
  readonly onChange: (value: string) => void;
}

function changedClass(base: string, pair: ValuePair | null): string {
  return pair?.changed === true ? `${base} alloc-changed` : base;
}

function QuotaRow(props: QuotaRowProps) {
  const { t } = useLang();
  const { id, valuePair, pendingPair, conflict, error } = props;
  const errorId = `${id}-error`;
  const changed = valuePair?.changed === true || pendingPair?.changed === true;
  return (
    <tr>
      <th scope="row">
        <span className="alloc-name">{t(props.name)}</span>
        {props.sub !== null && <span className="alloc-sub">{t(props.sub)}</span>}
        <span className="alloc-phone">{t(nowText(props.value, props.pending))}</span>
        {props.badges}
        {changed && valuePair !== null && (
          <span className="alloc-badges alloc-phone">
            <span className="badge badge-warning">{t(wasText(valuePair.before, pendingPair?.before ?? null))}</span>
          </span>
        )}
        {error !== null && (
          <span id={errorId} className="field-error alloc-error">
            {t(error)}
          </span>
        )}
      </th>
      {conflict ? (
        <>
          <td className="num group-start alloc-num">{valuePair !== null && <Qty value={valuePair.before} />}</td>
          <td className={changedClass("num alloc-num", valuePair)}>
            <Qty value={props.value} />
          </td>
          <td className="num group-start alloc-num">{pendingPair !== null && <Qty value={pendingPair.before} />}</td>
          <td className={changedClass("num alloc-num", pendingPair)}>
            {props.pending !== null && <Qty value={props.pending} />}
          </td>
        </>
      ) : (
        <>
          <td className="num alloc-num">
            <Qty value={props.value} />
          </td>
          <td className="num alloc-num">{props.pending !== null && <Qty value={props.pending} />}</td>
        </>
      )}
      <td className={conflict ? "num group-start alloc-input-cell" : "num alloc-input-cell"}>
        <label htmlFor={id} className="visually-hidden">
          {t(props.inputLabel)}
        </label>
        <input
          id={id}
          className="alloc-input"
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={props.input}
          readOnly={props.locked}
          aria-invalid={error !== null ? true : undefined}
          aria-describedby={error !== null ? errorId : undefined}
          onChange={(event) => props.onChange(event.target.value)}
        />
      </td>
    </tr>
  );
}

function CellBadges({ cell }: { readonly cell: ChannelCell }) {
  const { t } = useLang();
  if (!cell.awaiting && !cell.reviewHold) return null;
  return (
    <span className="alloc-badges">
      {cell.awaiting && <span className="badge badge-warning">{t(AWAITING)}</span>}
      {cell.reviewHold && <span className="badge badge-error">{t(UNDER_REVIEW)}</span>}
    </span>
  );
}

interface QuotaTableProps {
  readonly sku: SkuAllocation;
  readonly form: AllocationForm;
  readonly errors: FormErrors | null;
  readonly diff: ConflictDiff | null;
  readonly locked: boolean;
  readonly onChange: (form: AllocationForm) => void;
}

/** 安全库存一行，每个平台入口一行；冲突重读后“数量”与“已售未扣”各分原来读到与刚读到两栏。 */
function QuotaTable({ sku, form, errors, diff, locked, onChange }: QuotaTableProps) {
  const { t } = useLang();
  const baseId = useId();
  const conflict = diff !== null;
  const row = sku.row;
  return (
    <div className="table-card alloc-rows">
      <div className="table-scroll">
        <table className="sku-table alloc-table">
          <caption className="visually-hidden">{t(CHANGE_QUOTA)}</caption>
          <thead>
            {conflict ? (
              <>
                <tr>
                  <th scope="col" rowSpan={2}>
                    {t(ITEM)}
                  </th>
                  <th scope="colgroup" colSpan={2} className="group-start">
                    {t(VALUE)}
                  </th>
                  <th scope="colgroup" colSpan={2} className="group-start">
                    {t(PENDING)}
                  </th>
                  <th scope="col" rowSpan={2} className="num group-start">
                    {t(NEW_VALUE)}
                  </th>
                </tr>
                <tr>
                  <th scope="col" className="num group-start">
                    {t(BEFORE)}
                  </th>
                  <th scope="col" className="num">
                    {t(NOW_READ)}
                  </th>
                  <th scope="col" className="num group-start">
                    {t(BEFORE)}
                  </th>
                  <th scope="col" className="num">
                    {t(NOW_READ)}
                  </th>
                </tr>
              </>
            ) : (
              <tr>
                <th scope="col">{t(ITEM)}</th>
                <th scope="col" className="num">
                  {t(NOW)}
                </th>
                <th scope="col" className="num">
                  {t(PENDING)}
                </th>
                <th scope="col" className="num">
                  {t(NEW_VALUE)}
                </th>
              </tr>
            )}
          </thead>
          <tbody>
            <QuotaRow
              id={`${baseId}-safety`}
              name={SAFETY_STOCK}
              sub={SAFETY_NOTE}
              value={row.safetyStock}
              pending={null}
              valuePair={diff?.safetyStock ?? null}
              pendingPair={null}
              conflict={conflict}
              badges={null}
              inputLabel={SAFETY_INPUT}
              input={form.safetyStock}
              error={errors?.safetyStock === true ? SAFETY_STOCK_FORMAT : null}
              locked={locked}
              onChange={(value) => onChange({ ...form, safetyStock: value })}
            />
            {row.channels.map((cell, i) => {
              const column = sku.columns[i];
              const name = platformName(column?.platform ?? cell.channelId);
              const pairs = diff === null ? null : channelDiff(diff, cell.channelId);
              return (
                <QuotaRow
                  key={cell.channelId}
                  id={`${baseId}-${String(i)}`}
                  name={name}
                  sub={modeLabel(column?.mode ?? null)}
                  value={cell.quota}
                  pending={cell.pending}
                  valuePair={pairs?.quota ?? null}
                  pendingPair={pairs?.pending ?? null}
                  conflict={conflict}
                  badges={<CellBadges cell={cell} />}
                  inputLabel={quotaInputLabel(name)}
                  input={form.quotas[cell.channelId] ?? String(cell.quota)}
                  error={errors?.quotas.includes(cell.channelId) === true ? QUOTA_FORMAT : null}
                  locked={locked}
                  onChange={(value) => onChange({ ...form, quotas: { ...form.quotas, [cell.channelId]: value } })}
                />
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 按新值算的未分配；为负时变红、标超额。 */
function PreviewPanel({ preview }: { readonly preview: Preview }) {
  const { t } = useLang();
  const hint = previewHintText(preview.hint);
  const minus: readonly [Text, number][] = [
    [FIGURE_LABELS.safetyStock, preview.safetyStock],
    [FIGURE_LABELS.quotaTotal, preview.quotaTotal],
    [FIGURE_LABELS.pendingTotal, preview.pendingTotal],
  ];
  return (
    <div className="alloc-preview">
      <div className="alloc-preview-title">{t(AFTER_CHANGE)}</div>
      <div className="alloc-preview-line">
        <span>{t(FIGURE_LABELS.available)}</span>
        <Qty value={preview.available} />
      </div>
      {minus.map(([label, value]) => (
        <div key={label.en} className="alloc-preview-line">
          <span>{t(label)}</span>
          <span className="qty">− {value}</span>
        </div>
      ))}
      <div className="alloc-preview-line alloc-preview-total">
        <span>{t(FIGURE_LABELS.unallocated)}</span>
        <Qty value={preview.unallocated} suffix={preview.overAllocated ? t(OVER_ALLOCATED_INLINE) : undefined} />
      </div>
      <div className="alloc-preview-now">{t(currentUnallocatedText(preview.current))}</div>
      {hint !== null && <div className="alloc-preview-warn">{t(hint)}</div>}
      <div className="alloc-preview-note">{t(PREVIEW_NOTE)}</div>
    </div>
  );
}

interface OutcomeProps {
  readonly outcome: SaveOutcome;
  readonly sku: SkuAllocation;
  readonly submission: SubmissionState;
  readonly onRetryConflict: () => void;
  readonly onNavigate: (to: string) => void;
}

/** 表单上方的提示：结果未知、冲突、被拒、未生效与保存成功。“没有改动”写在按钮上面。 */
function OutcomeNotice({ outcome, sku, submission, onRetryConflict, onNavigate }: OutcomeProps) {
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
  switch (outcome.kind) {
    case "none":
    case "noChange":
      return null;
    case "conflict": {
      const notice = conflictNotice(outcome.code, outcome.stage);
      return (
        <Notice
          kind={notice.kind}
          title={t(notice.title)}
          detail={t(notice.detail)}
          requestId={notice.requestId}
          action={notice.retry ? { label: t(RETRY), onClick: onRetryConflict } : undefined}
        />
      );
    }
    case "rejected": {
      const notice = outcome.notice;
      return (
        <div className="notice notice-error" role="alert">
          <div className="notice-body">
            <div className="notice-title">{t(notice.title)}</div>
            {notice.detail !== null && <div>{t(notice.detail)}</div>}
            {notice.figures.length > 0 && (
              <dl className="notice-figures">
                {notice.figures.map((figure) => (
                  <div key={figure.label.en}>
                    <dt>{t(figure.label)}</dt>
                    <dd>{figure.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {notice.requestId !== null && <div className="notice-request">{t(requestIdText(notice.requestId))}</div>}
          </div>
          {notice.link !== undefined && (
            <a className="banner-link" href={notice.link.href} onClick={goTo(notice.link.href, onNavigate)}>
              {t(notice.link.label)}
            </a>
          )}
        </div>
      );
    }
    case "notice":
      return <Notice kind="error" title={t(outcome.text)} requestId={outcome.requestId} />;
    case "saved": {
      const reminders = manualReminders(sku, outcome.channelIds);
      return (
        <div className="notice notice-success" role="status">
          <div className="notice-body">
            <div className="notice-title">{t(SAVED_TITLE)}</div>
            {reminders.map((reminder) => (
              <div key={reminder.en}>{t(reminder)}</div>
            ))}
            {outcome.replayed && <div>{t(REPLAYED_TEXT)}</div>}
          </div>
        </div>
      );
    }
  }
}

// --- 下面两块 ---

interface ListBlockProps<T> {
  readonly sku: SkuAllocation;
  readonly list: ListState<T>;
  readonly onRetry: () => void;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onNavigate: (to: string) => void;
}

/** 读取中、读失败（提示与重试）与没有内容；有内容时由 `children` 画表格与手机的列表。 */
function ListFrame<T>({
  list,
  empty,
  emptyLink,
  alwaysPager,
  onRetry,
  onPrev,
  onNext,
  children,
}: Omit<ListBlockProps<T>, "sku" | "onNavigate"> & {
  readonly empty: Text;
  /** 没有内容时那句下面的链接；没有为 null。 */
  readonly emptyLink: ReactNode;
  readonly alwaysPager: boolean;
  readonly children: (items: readonly T[]) => ReactNode;
}) {
  const { t } = useLang();
  const view = list.view;
  if (view.kind === "failed") {
    return <Notice kind="error" title={t(view.text)} requestId={view.requestId} action={{ label: t(RETRY), onClick: onRetry }} />;
  }
  const loading = view.kind === "loading";
  const items = view.kind === "ok" ? view.items : [];
  const showPager = alwaysPager || canPrev(list.pager) || canNext(list.pager);
  const pager = <Pager pager={list.pager} disabled={loading} onPrev={onPrev} onNext={onNext} />;
  if (loading || items.length === 0) {
    return (
      <>
        {loading ? (
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        ) : (
          <div className="table-message">
            {t(empty)}
            {emptyLink}
          </div>
        )}
        {canPrev(list.pager) && pager}
      </>
    );
  }
  return (
    <div className="table-card sku-list">
      {children(items)}
      {showPager && pager}
    </div>
  );
}

function ListingsBlock(props: ListBlockProps<SkuListing>) {
  const { t } = useLang();
  const { sku, onNavigate } = props;
  // 右上角与没有内容时去平台商品页：只按这个 SKU 过滤，不按状态，也不打开挂上的表单。
  const href = skuListingsHref(sku.row.skuId);
  const onClick = goTo(href, onNavigate);
  return (
    <section className="sku-section">
      <div className="sku-section-head">
        <h2>{t(LISTINGS)}</h2>
        <a className="sku-section-link" href={href} onClick={onClick}>
          {t(LISTINGS_LINK)}
        </a>
      </div>
      <ListFrame
        {...props}
        empty={LISTINGS_EMPTY}
        emptyLink={
          <a href={href} onClick={onClick}>
            {t(LISTINGS_LINK)}
          </a>
        }
        alwaysPager={false}
      >
        {(items) => (
          <>
            <div className="table-scroll sku-list-table">
              <table className="sku-table">
                <caption className="visually-hidden">{t(LISTINGS)}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t(PLATFORM)}</th>
                    <th scope="col">{t(ITEM_ID)}</th>
                    <th scope="col">{t(MODEL_ID)}</th>
                    <th scope="col">{t(STATUS)}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((listing) => (
                    <tr key={listing.listingId}>
                      <th scope="row">{t(channelName(sku, listing.channelId))}</th>
                      <td className="sku-id">{listing.platformItemId}</td>
                      <td className="sku-id">{t(modelIdText(listing.platformModelId))}</td>
                      <td>{t(listingStatusText(listing.status))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="sku-cards">
              {items.map((listing) => (
                <li key={listing.listingId} className="sku-card">
                  <div className="sku-card-head">
                    <span className="sku-card-strong">{t(channelName(sku, listing.channelId))}</span>
                    <span>{t(listingStatusText(listing.status))}</span>
                  </div>
                  <span className="sku-card-muted sku-id">{t(listingIdsText(listing))}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </ListFrame>
    </section>
  );
}

function ChangesBlock(props: ListBlockProps<AllocationChange>) {
  const { t } = useLang();
  const { sku } = props;
  return (
    <section className="sku-section">
      <div className="sku-section-head">
        <h2>{t(CHANGES)}</h2>
      </div>
      <ListFrame {...props} empty={CHANGES_EMPTY} emptyLink={null} alwaysPager>
        {(items) => (
          <>
            <div className="table-scroll sku-list-table">
              <table className="sku-table">
                <caption className="visually-hidden">{t(CHANGES)}</caption>
                <thead>
                  <tr>
                    <th scope="col">
                      {t(TIME)}
                      {t(MYT_LABEL)}
                    </th>
                    <th scope="col">{t(CHANGE)}</th>
                    <th scope="col">{t(REASON)}</th>
                    <th scope="col">{t(ACTOR)}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((change) => (
                    <tr key={change.id}>
                      <th scope="row" className="nowrap">
                        <TimeText value={change.createdAt} />
                      </th>
                      <td>
                        {change.lines.map((line, i) => (
                          <div key={i}>{t(changeLineText(line, sku))}</div>
                        ))}
                      </td>
                      <td>{change.reason}</td>
                      <td>{change.actorRef !== null && <span className="sku-actor">{change.actorRef}</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="sku-cards">
              {items.map((change) => (
                <li key={change.id} className="sku-card">
                  <span className="sku-card-muted">
                    <TimeText value={change.createdAt} />
                    {t(MYT_LABEL)}
                  </span>
                  {change.lines.map((line, i) => (
                    <span key={i} className="sku-card-strong">
                      {t(changeLineText(line, sku))}
                    </span>
                  ))}
                  <span>{t(reasonLineText(change.reason))}</span>
                  {change.actorRef !== null && <span className="sku-actor">{change.actorRef}</span>}
                </li>
              ))}
            </ul>
          </>
        )}
      </ListFrame>
    </section>
  );
}

// --- 页面 ---

export interface SkuAllocationPageProps {
  readonly skuId: string;
  /** 站内跳转（`pushState`）。 */
  readonly onNavigate: (to: string) => void;
}

export function SkuAllocationPage({ skuId, onNavigate }: SkuAllocationPageProps) {
  const { t } = useLang();
  const reasonId = useId();
  const [state, dispatch] = useReducer(skuPageReducer, INITIAL_SKU_PAGE);
  const [submission, setSubmission] = useState(() => open(SUBMISSION_CONFIG));
  // 发出过的正文：同一提交重试时原样再发，不按表单重拼。
  const [sentBody, setSentBody] = useState<AllocationBody | null>(null);
  const [listings, setListings] = useState(() => initialList<SkuListing>());
  const [changes, setChanges] = useState(() => initialList<AllocationChange>());
  const [abandoning, setAbandoning] = useState(false);
  const skuSeq = useRef(INITIAL_SKU_PAGE.seq);
  const listingsSeq = useRef(1);
  const changesSeq = useRef(1);

  const poolId = state.sku?.poolId ?? null;

  useEffect(() => {
    const seq = INITIAL_SKU_PAGE.seq;
    void fetchSku(skuId).then((result) => {
      dispatch({ type: "arrived", seq, result });
    });
  }, [skuId]);

  useEffect(() => {
    void fetchListings(skuId, null).then((result) => {
      setListings((current) => listArrived(current, 1, result));
    });
  }, [skuId]);

  // 变更记录要池的 ID：读到这个 SKU 之后才读第一页。
  useEffect(() => {
    if (poolId === null) return;
    void fetchChanges(poolId, skuId, null).then((result) => {
      setChanges((current) => listArrived(current, 1, result));
    });
  }, [poolId, skuId]);

  function loadSku(purpose: ReadPurpose, formLocked: boolean) {
    skuSeq.current += 1;
    const seq = skuSeq.current;
    dispatch({ type: "read", seq, purpose, formLocked });
    void fetchSku(skuId).then((result) => {
      dispatch({ type: "arrived", seq, result });
    });
  }

  // 两个平台各自的确认已生效与解除待核对；提交之后与放弃之后重读这个 SKU（合并改配额的表单）。
  const platform = usePlatformOps(() => loadSku("platform", false));

  function loadListings(pager: PagerState) {
    listingsSeq.current += 1;
    const seq = listingsSeq.current;
    setListings(startListLoad<SkuListing>(pager, seq));
    void fetchListings(skuId, currentAfter(pager)).then((result) => {
      setListings((current) => listArrived(current, seq, result));
    });
  }

  function loadChanges(pager: PagerState) {
    if (poolId === null) return;
    changesSeq.current += 1;
    const seq = changesSeq.current;
    setChanges(startListLoad<AllocationChange>(pager, seq));
    void fetchChanges(poolId, skuId, currentAfter(pager)).then((result) => {
      setChanges((current) => listArrived(current, seq, result));
    });
  }

  function reloadAll() {
    loadSku("reload", isLocked(submission));
    loadListings(listings.pager);
    loadChanges(changes.pager);
  }

  /** 发出一次提交（或同键重发），处理到得出这次的结果为止。 */
  async function send(body: AllocationBody, from: SubmissionState) {
    let current = submit(from);
    setSubmission(current);
    setSentBody(body);
    dispatch({ type: "sent" });
    for (;;) {
      let answer = await postAllocation(body, current.key);
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载、丢弃表单（第 3.3 节）。
          window.location.reload();
          return;
        }
        // 同一个人：同一个键自动重发一次；还是 403 就写“会话校验失败”。
        if (recovery.kind === "resend") answer = await postAllocation(body, current.key);
      }
      if (sessionRejection(answer) === "relogin") requestRelogin();
      current = receive(current, answer);
      setSubmission(current);
      if (current.phase === "waiting") {
        await delay((current.retryAfterSeconds ?? 1) * 1000);
        current = submit(current);
        setSubmission(current);
        continue;
      }
      dispatch({ type: "answer", answer, body });
      if (answer.kind === "success") {
        // 读回这个 SKU（表单换成新数、原因清空）与变更记录。
        loadSku("saved", false);
        loadChanges(firstPage());
      } else if (conflictCode(answer) !== null) {
        // 两种冲突：自动只重读这一个 SKU；之后再交是新的提交键（确定的业务结果已换键）。
        loadSku("conflict", false);
      }
      return;
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { sku, form } = state;
    if (sku === null || form === null || saveBlocked(state)) return;
    if (submission.phase === "submitting" || submission.phase === "waiting") return;
    // 两个平台那一块的提交在路上或结果未知。
    if (platform.locked) return;
    if (resendsSentBody(submission) && sentBody !== null) {
      void send(sentBody, submission);
      return;
    }
    const result = buildAllocationBody(sku, form);
    switch (result.kind) {
      case "invalid":
        dispatch({ type: "invalid" });
        return;
      case "noChange":
        dispatch({ type: "noChange" });
        return;
      case "ready":
        void send(result.body, submission);
        return;
    }
  }

  function change(form: AllocationForm) {
    if (isLocked(submission) || platform.locked) return;
    // 键发出过（确定未生效、会话类拒绝之后）再改内容就换新键。
    setSubmission((current) => (isLocked(current) ? current : edit(current)));
    dispatch({ type: "edit", form });
  }

  function startAbandon() {
    setAbandoning(true);
    loadChanges(firstPage());
  }

  function confirmAbandon() {
    setAbandoning(false);
    setSubmission((current) => (canAbandon(current) ? abandon(current) : current));
    setSentBody(null);
    dispatch({ type: "abandoned" });
  }

  function goHome(event: MouseEvent<HTMLAnchorElement>) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(HOME_PATH);
  }

  // 右上角的看流水：打开后已选好这个 SKU（CORE-TASK-176）。
  const ledgerHref = skuLedgerHref(skuId);

  function goLedger(event: MouseEvent<HTMLAnchorElement>) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(ledgerHref);
  }

  const back = (
    <a className="back-link" href={HOME_PATH} onClick={goHome}>
      {t(BACK)}
    </a>
  );
  const status = state.status;
  const savedNotice =
    state.outcome.kind === "saved" ? <Notice kind="success" title={t(SAVED_TITLE)} /> : null;

  if (status.kind !== "ok" || state.sku === null || state.form === null) {
    let body: ReactNode;
    if (status.kind === "notFound") {
      body = (
        <div className="notice notice-error" role="alert">
          <div className="notice-body">
            <div className="notice-title">{t(NOT_FOUND)}</div>
          </div>
          <a className="banner-link" href={HOME_PATH} onClick={goHome}>
            {t(BACK)}
          </a>
        </div>
      );
    } else if (status.kind === "failed") {
      // 读失败：不显示旧数，也不显示表单。
      body = (
        <>
          {savedNotice}
          <Notice
            kind="error"
            title={t(status.text)}
            requestId={status.requestId}
            action={{ label: t(RETRY), onClick: () => loadSku("reload", isLocked(submission)) }}
          />
        </>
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
        <h1 className="page-title">{t(SKU_ALLOCATION_TITLE)}</h1>
        {body}
      </>
    );
  }

  const { sku, form } = state;
  const row = sku.row;
  // 两个平台那一块的提交在路上或结果未知时，改配额的字段只读、按钮不能点。
  const locked = isLocked(submission) || platform.locked;
  const blocked = saveBlocked(state) || platform.locked;
  const diff = readyConflict(state);
  const errors = state.showErrors ? formErrors(sku, form) : null;
  const preview = previewUnallocated(sku, form);
  const label = diff !== null ? CONFIRM_SAVE : SAVE;
  const reasonError = errors !== null && errors.reason !== null ? reasonProblemText(errors.reason) : null;
  const reasonErrorId = `${reasonId}-error`;
  const reasonHintId = `${reasonId}-hint`;

  return (
    <>
      {back}
      <div className="page-head">
        <div className="sku-heading">
          <h1 className="page-title">{row.skuCode}</h1>
          <span className="sku-status">{t(skuStatusText(row.status))}</span>
        </div>
        <div className="page-head-meta">
          <span className="stock-as-of">
            {t(READ_AT)} <TimeText value={sku.asOf} />
            {t(MYT_LABEL)}
          </span>
          <a className="sku-ledger-link" href={ledgerHref} onClick={goLedger}>
            {t(VIEW_LEDGER)}
          </a>
          <button type="button" className="btn" disabled={state.reading !== null} onClick={reloadAll}>
            {t(RELOAD)}
          </button>
        </div>
      </div>

      <dl className="sku-quantities">
        {QUANTITIES.map(([name, value, strong]) => (
          <div key={name.en}>
            <dt>{t(name)}</dt>
            <dd className={strong ? "strong" : undefined}>
              <Qty value={value(row)} />
            </dd>
          </div>
        ))}
      </dl>

      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(CHANGE_QUOTA)}</h2>
        </div>
        <OutcomeNotice
          outcome={state.outcome}
          sku={sku}
          submission={submission}
          onRetryConflict={() => loadSku("conflict", false)}
          onNavigate={onNavigate}
        />
        <form className="alloc-form" noValidate onSubmit={save}>
          <QuotaTable sku={sku} form={form} errors={errors} diff={diff} locked={locked} onChange={change} />
          <PreviewPanel preview={preview} />
          <div className="field alloc-reason">
            <label htmlFor={reasonId}>{t(REASON)}</label>
            <input
              id={reasonId}
              type="text"
              value={form.reason}
              readOnly={locked}
              autoComplete="off"
              aria-invalid={reasonError !== null ? true : undefined}
              aria-describedby={reasonError !== null ? `${reasonErrorId} ${reasonHintId}` : reasonHintId}
              onChange={(event) => change({ ...form, reason: event.target.value })}
            />
            {reasonError !== null && (
              <div id={reasonErrorId} className="field-error">
                {t(reasonError)}
              </div>
            )}
            <div id={reasonHintId} className="field-hint">
              {t(REASON_HINT)}
            </div>
          </div>
          <div className="alloc-actions">
            {state.outcome.kind === "noChange" && (
              <div className="field-error" role="alert">
                {t(NO_CHANGE)}
              </div>
            )}
            {blocked ? (
              // 在读这个 SKU，冲突后还没重读到，或两个平台那一块挡着：按钮不能点。
              <SubmitButton label={label} busy busyLabel={label} />
            ) : (
              <SubmitButton label={label} submission={submission} onAbandon={startAbandon} />
            )}
          </div>
        </form>
      </section>

      <SkuPlatformPanel
        sku={sku}
        handle={platform}
        blocked={isLocked(submission) || state.reading !== null}
      />

      <ListingsBlock
        sku={sku}
        list={listings}
        onRetry={() => loadListings(listings.pager)}
        onPrev={() => loadListings(goPrev(listings.pager))}
        onNext={() => loadListings(goNext(listings.pager))}
        onNavigate={onNavigate}
      />
      <ChangesBlock
        sku={sku}
        list={changes}
        onRetry={() => loadChanges(changes.pager)}
        onPrev={() => loadChanges(goPrev(changes.pager))}
        onNext={() => loadChanges(goNext(changes.pager))}
        onNavigate={onNavigate}
      />

      <ConfirmDialog
        open={abandoning}
        title={t(ABANDON_TITLE)}
        body={<p>{t(ABANDON_BODY)}</p>}
        confirmLabel={t(ABANDON)}
        cancelLabel={t(CANCEL)}
        onConfirm={confirmAbandon}
        onCancel={() => setAbandoning(false)}
      />
    </>
  );
}
