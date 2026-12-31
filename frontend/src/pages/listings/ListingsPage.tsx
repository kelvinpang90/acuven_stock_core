// 平台商品（docs/ADMIN_FRONTEND.md 第 2.2、4.4、4.6、4.7、5.1 节；契约 §2.9）：按平台、状态与 SKU 编码筛（放在查询串的
// channel_id、status、sku_id，换了回第一页），用 Pager 翻页。列表接口只给 sku_id：每页去重后按 ids 读一次编码，读失败时先写
// SKU ID、给只重读编码的重试。生效的有“改挂”与“解除”，入口已停用的只留解除；已解除的有“重新挂上”（入口已停用的不给）。
// 查询串带 form=link 时换成挂上的表单（ListingFormPage），form=relink、form=unlink 时换成改挂、解除的表单
// （ListingChangeForm）；成功后回到原来筛选的列表、写在列表上面。判断、解析与迟到的回答都在 api/listings.ts 的纯函数里，
// 这里只接线。桌面是表格，手机每条一张卡片（不左右滑），由 styles.css 的媒体查询切换。外观照 docs/design/admin-listings/ 的
// Listings、ListingsPhone、ListingsStates。“挂上平台商品”左边是“从平台读规格”（CORE-TASK-165，PlatformModelsPage），
// 带着当前筛选的入口过去；手机上两个按钮上下排。

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import { catalogSkuHref, lookUp, stockSkuHref } from "../../api/catalog";
import {
  CHANNEL_INACTIVE_BADGE,
  INITIAL_LISTINGS,
  NO_FILTER,
  SKU_NOT_FOUND_TEXT,
  changeHref,
  changedLink,
  changedText,
  channelName,
  channelOptionText,
  codesArrived,
  emptyListText,
  fetchListingsPage,
  fetchSkusByIds,
  hasFilter,
  linkedText,
  listingsArrived,
  listingsHref,
  pageSkuIds,
  readQuery,
  rowActions,
  skuCell,
  skuFilterButton,
  skuInputFilled,
  skuInputView,
  startCodesLoad,
  startListingsLoad,
  type Changed,
  type ListFilter,
  type Linked,
  type Listing,
  type ListingsState,
  type PlatformChannel,
  type SkuInputState,
  type StatusFilter,
} from "../../api/listings";
import { platformModelsHref } from "../../api/platformModels";
import { REPLAYED_TEXT, listingIdsText, listingStatusText, modelIdText } from "../../api/stock";
import { Notice, TimeText, requestIdText } from "../../components/display";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { MYT_LABEL } from "../../lib/time";
import { LinkNotice, navigateOnPlainClick } from "../catalog/SkuPage";
import { ListingChangeForm } from "./ListingChangeForm";
import { ListingFormPage } from "./ListingFormPage";

export const LISTINGS_TITLE: Text = { zh: "平台商品", en: "Platform listings" };

const INTRO: Text = {
  zh: "每一条把平台上的一个规格连到一个 SKU。平台来的新订单靠它知道扣哪个 SKU 的库存。",
  en: "Each listing connects one platform variation to one SKU. New platform orders use it to find which SKU to take stock from.",
};
const LINK_LISTING: Text = { zh: "挂上平台商品", en: "Link platform listing" };
const READ_FROM_PLATFORM: Text = { zh: "从平台读规格", en: "Read variations from platform" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const STATUS: Text = { zh: "状态", en: "Status" };
const SKU_CODE: Text = { zh: "SKU 编码", en: "SKU code" };
const ALL: Text = { zh: "全部", en: "All" };
const STATUSES: readonly [StatusFilter, Text][] = [
  ["active", { zh: "生效", en: "Active" }],
  ["inactive", { zh: "已解除", en: "Unlinked" }],
];
const FIND: Text = { zh: "查找", en: "Find" };
const CLEAR: Text = { zh: "清除", en: "Clear" };
const SKU_ONLY: Text = { zh: "只列这个 SKU 的平台商品", en: "Showing listings for this SKU only" };
const LOOKING_UP: Text = { zh: "正在查找…", en: "Looking up…" };
const CLEAR_FILTERS: Text = { zh: "清除筛选", en: "Clear filter" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const SET_QUOTA: Text = { zh: "去分配额", en: "Set quota" };
const LINK_AGAIN: Text = { zh: "重新挂上", en: "Link again" };
const RELINK: Text = { zh: "改挂", en: "Relink" };
const UNLINK: Text = { zh: "解除", en: "Unlink" };
const CAPTION: Text = { zh: "平台商品", en: "Platform listings" };
const COL_ITEM: Text = { zh: "平台商品 ID", en: "Platform item ID" };
const COL_MODEL: Text = { zh: "规格 ID", en: "Variation ID" };
const COL_SKU: Text = { zh: "SKU", en: "SKU" };
const COL_UPDATED: Text = { zh: "更新时间", en: "Updated" };
const COL_ACTIONS: Text = { zh: "操作", en: "Actions" };
const UPDATED_AT: Text = { zh: "更新于 ", en: "Updated " };

interface NavigateProps {
  readonly onNavigate: (to: string) => void;
}

interface RowProps extends NavigateProps {
  readonly listing: Listing;
  readonly channels: readonly PlatformChannel[];
  readonly state: ListingsState;
  readonly filter: ListFilter;
}

function SkuText({ listing, state, onNavigate, className }: Omit<RowProps, "channels" | "filter"> & { className: string }) {
  const cell = skuCell(state.codes, listing.skuId);
  if (!cell.code) return <span className="listing-sku-id">{cell.text}</span>;
  const href = catalogSkuHref(listing.skuId);
  return (
    <a className={className} href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
      {cell.text}
    </a>
  );
}

function PlatformText({ listing, channels }: Pick<RowProps, "listing" | "channels">) {
  const { t } = useLang();
  const inactive = rowActions(listing, channels).channelInactive;
  return (
    <span className="listing-platform">
      <span>{t(channelName(channels, listing.channelId))}</span>
      {inactive && <span className="badge badge-warning">{t(CHANNEL_INACTIVE_BADGE)}</span>}
    </span>
  );
}

/** 操作一列：生效的有改挂与解除（入口已停用的只留解除）；已解除且入口启用的有“重新挂上”。 */
function RowButtons({ listing, channels, filter, onNavigate }: Omit<RowProps, "state">) {
  const { t } = useLang();
  const actions = rowActions(listing, channels);
  if (!actions.relink && !actions.unlink && !actions.linkAgain) return null;
  const id = listing.listingId;
  return (
    <div className="listing-actions">
      {actions.relink && (
        <button type="button" className="btn listing-row-btn" onClick={() => onNavigate(changeHref(filter, "relink", id))}>
          {t(RELINK)}
        </button>
      )}
      {actions.unlink && (
        <button type="button" className="btn listing-row-btn" onClick={() => onNavigate(changeHref(filter, "unlink", id))}>
          {t(UNLINK)}
        </button>
      )}
      {actions.linkAgain && (
        <button
          type="button"
          className="btn listing-row-btn"
          onClick={() => onNavigate(listingsHref(filter, { kind: "link", listingId: id }))}
        >
          {t(LINK_AGAIN)}
        </button>
      )}
    </div>
  );
}

interface TableProps extends NavigateProps {
  readonly listings: readonly Listing[];
  readonly channels: readonly PlatformChannel[];
  readonly state: ListingsState;
  readonly filter: ListFilter;
}

function ListingTable({ listings, channels, state, filter, onNavigate }: TableProps) {
  const { t } = useLang();
  return (
    <div className="table-scroll listing-table-scroll">
      <table className="sku-table listing-table">
        <caption className="visually-hidden">{t(CAPTION)}</caption>
        <thead>
          <tr>
            <th scope="col">{t(PLATFORM)}</th>
            <th scope="col">{t(COL_ITEM)}</th>
            <th scope="col">{t(COL_MODEL)}</th>
            <th scope="col">{t(COL_SKU)}</th>
            <th scope="col">{t(STATUS)}</th>
            <th scope="col">
              {t(COL_UPDATED)}
              {t(MYT_LABEL)}
            </th>
            <th scope="col">{t(COL_ACTIONS)}</th>
          </tr>
        </thead>
        {listings.length > 0 && (
          <tbody>
            {listings.map((listing) => (
              <tr key={listing.listingId}>
                <td>
                  <PlatformText listing={listing} channels={channels} />
                </td>
                <td>{listing.platformItemId}</td>
                <td className={listing.platformModelId === "-" ? "catalog-muted" : undefined}>
                  {t(modelIdText(listing.platformModelId))}
                </td>
                <td>
                  <SkuText listing={listing} state={state} onNavigate={onNavigate} className="catalog-code" />
                </td>
                <td className={listing.status === "active" ? undefined : "catalog-muted"}>
                  {t(listingStatusText(listing.status))}
                </td>
                <td>
                  <TimeText value={listing.updatedAt} />
                </td>
                <td>
                  <RowButtons listing={listing} channels={channels} filter={filter} onNavigate={onNavigate} />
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
function ListingCards({ listings, channels, state, filter, onNavigate }: TableProps) {
  const { t } = useLang();
  return (
    <ul className="catalog-cards listing-cards">
      {listings.map((listing) => (
        <li key={listing.listingId} className="catalog-card">
          <div className="catalog-card-head">
            <SkuText listing={listing} state={state} onNavigate={onNavigate} className="catalog-card-code" />
            <span className={listing.status === "active" ? undefined : "catalog-muted"}>
              {t(listingStatusText(listing.status))}
            </span>
          </div>
          <PlatformText listing={listing} channels={channels} />
          <span>{t(listingIdsText(listing))}</span>
          <span className="catalog-muted">
            {t(UPDATED_AT)}
            <TimeText value={listing.updatedAt} />
          </span>
          <RowButtons listing={listing} channels={channels} filter={filter} onNavigate={onNavigate} />
        </li>
      ))}
    </ul>
  );
}

interface ListProps extends NavigateProps {
  readonly filter: ListFilter;
  /** 读到的平台入口交给筛选的下拉。 */
  readonly onChannels: (channels: readonly PlatformChannel[]) => void;
}

/** 换了筛选由页面换一个 key：回到第一页，状态重新开始。 */
function ListingList({ filter, onChannels, onNavigate }: ListProps) {
  const { t } = useLang();
  const [state, setState] = useState<ListingsState>(INITIAL_LISTINGS);
  const seq = useRef(INITIAL_LISTINGS.seq);
  const codesSeq = useRef(INITIAL_LISTINGS.codesSeq);

  function readCodes(listSeq: number, mine: number, listings: readonly Listing[]) {
    void fetchSkusByIds(pageSkuIds(listings)).then((result) => {
      setState((current) => codesArrived(current, listSeq, mine, result));
    });
  }

  function arrive(listSeq: number, pager: PagerState) {
    void fetchListingsPage(filter, currentAfter(pager)).then((result) => {
      setState((current) => listingsArrived(current, listSeq, result));
      if (result.kind !== "ok" || listSeq !== seq.current) return;
      onChannels(result.channels);
      readCodes(listSeq, codesSeq.current, result.listings);
    });
  }

  // 打开时读第一页；换筛选由页面换 key，这几项在这个组件里不会变。
  const { channelId, skuId, status } = filter;
  useEffect(() => {
    const opened: ListFilter = { channelId, skuId, status };
    const first = INITIAL_LISTINGS.seq;
    void fetchListingsPage(opened, null).then((result) => {
      setState((current) => listingsArrived(current, first, result));
      if (result.kind !== "ok" || seq.current !== first) return;
      onChannels(result.channels);
      void fetchSkusByIds(pageSkuIds(result.listings)).then((codes) => {
        setState((current) => codesArrived(current, first, INITIAL_LISTINGS.codesSeq, codes));
      });
    });
  }, [channelId, skuId, status, onChannels]);

  function load(pager: PagerState) {
    seq.current += 1;
    codesSeq.current += 1;
    const mine = seq.current;
    const mineCodes = codesSeq.current;
    // 读取中（含翻页）不留旧内容。
    setState((current) => startCodesLoad(startListingsLoad(current, pager, mine), mineCodes));
    arrive(mine, pager);
  }

  /** 只重读编码：列表照样显示。 */
  function retryCodes() {
    const view = state.view;
    if (view.kind !== "ok") return;
    codesSeq.current += 1;
    const mine = codesSeq.current;
    setState((current) => startCodesLoad(current, mine));
    readCodes(state.seq, mine, view.listings);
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
  const listings = view.kind === "ok" ? view.listings : [];
  const channels = view.kind === "ok" ? view.channels : [];
  let message: ReactNode = null;
  if (loading) {
    message = (
      <div className="table-message" role="status">
        {t(LOADING)}
      </div>
    );
  } else if (listings.length === 0) {
    const clearHref = listingsHref(NO_FILTER);
    const linkHref = listingsHref(filter, { kind: "link", listingId: null });
    message = (
      <div className="table-message">
        {t(emptyListText(filter))}
        {hasFilter(filter) ? (
          <a href={clearHref} onClick={navigateOnPlainClick(clearHref, onNavigate)}>
            {t(CLEAR_FILTERS)}
          </a>
        ) : (
          <button type="button" className="btn" onClick={() => onNavigate(linkHref)}>
            {t(LINK_LISTING)}
          </button>
        )}
      </div>
    );
  }
  const codes = state.codes;
  return (
    <>
      {codes.kind === "failed" && (
        <Notice
          kind="warning"
          title={t(codes.text)}
          requestId={codes.requestId}
          action={{ label: t(RETRY), onClick: retryCodes }}
        />
      )}
      <div className="table-card catalog-frame listing-frame">
        <ListingTable
          listings={listings}
          channels={channels}
          state={state}
          filter={filter}
          onNavigate={onNavigate}
        />
        {listings.length > 0 && (
          <ListingCards
            listings={listings}
            channels={channels}
            state={state}
            filter={filter}
            onNavigate={onNavigate}
          />
        )}
        {message}
        <Pager
          pager={state.pager}
          disabled={loading}
          onPrev={() => load(goPrev(state.pager))}
          onNext={() => load(goNext(state.pager))}
        />
      </div>
    </>
  );
}

// --- 筛选 ---

type SkuMessage =
  | { readonly kind: "pending" }
  | { readonly kind: "error"; readonly text: Text; readonly detail: Text | null; readonly requestId: string | null };

interface FiltersProps extends NavigateProps {
  readonly filter: ListFilter;
  readonly channels: readonly PlatformChannel[];
}

function Filters({ filter, channels, onNavigate }: FiltersProps) {
  const { t } = useLang();
  const id = useId();
  const [skuState, setSkuState] = useState<SkuInputState>({ forId: null, input: "", filled: null });
  const [message, setMessage] = useState<SkuMessage | null>(null);
  const seq = useRef(0);
  const skuId = filter.skuId;

  // 带着 sku_id 打开：按 ids 换回编码填进输入框，读不到就填 ID。
  useEffect(() => {
    if (skuId === null) return;
    void fetchSkusByIds([skuId]).then((result) => {
      setSkuState((current) => skuInputFilled(current, skuId, result));
    });
  }, [skuId]);

  const sku = skuInputView(skuState, skuId);
  const button = skuFilterButton(sku, skuId);
  const pending = message?.kind === "pending";
  const error = message?.kind === "error" ? message : null;

  async function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    seq.current += 1;
    const mine = seq.current;
    if (button === "clear" || sku.input.trim() === "") {
      setMessage(null);
      setSkuState({ forId: null, input: "", filled: null });
      onNavigate(listingsHref({ ...filter, skuId: null }));
      return;
    }
    setMessage({ kind: "pending" });
    // SKU 编码用 GET skus?sku_code= 换成 sku_id 再筛；没有这个编码的写在字段下，列表不变。
    const result = await lookUp("sku_code", sku.input);
    if (mine !== seq.current) return;
    switch (result.kind) {
      case "found": {
        const code = result.sku.skuCode;
        setMessage(null);
        setSkuState({ forId: result.sku.skuId, input: code, filled: code });
        onNavigate(listingsHref({ ...filter, skuId: result.sku.skuId }));
        return;
      }
      case "notFound":
        setMessage({ kind: "error", text: SKU_NOT_FOUND_TEXT, detail: null, requestId: null });
        return;
      case "invalid":
        setMessage({ kind: "error", text: result.error, detail: null, requestId: null });
        return;
      case "failed":
        setMessage({ kind: "error", text: result.text, detail: result.detail, requestId: result.requestId });
        return;
    }
  }

  const channelSelect = `${id}-channel`;
  const statusSelect = `${id}-status`;
  const skuInput = `${id}-sku`;
  const errorId = `${id}-sku-error`;
  const hintId = `${id}-sku-hint`;
  const knownChannel = filter.channelId === null || channels.some((c) => c.channelId === filter.channelId);
  const hint = pending ? LOOKING_UP : button === "clear" ? SKU_ONLY : null;

  return (
    <form className="listing-filters" role="search" noValidate onSubmit={(event) => void find(event)}>
      <div className="listing-filter listing-filter-channel">
        <label htmlFor={channelSelect}>{t(PLATFORM)}</label>
        <select
          id={channelSelect}
          value={filter.channelId ?? ""}
          onChange={(event) => onNavigate(listingsHref({ ...filter, channelId: event.target.value || null }))}
        >
          <option value="">{t(ALL)}</option>
          {/* 列全部 platform 入口，含停用的；还没读到入口时先列网址里的 ID。 */}
          {!knownChannel && filter.channelId !== null && <option value={filter.channelId}>{filter.channelId}</option>}
          {channels.map((channel) => (
            <option key={channel.channelId} value={channel.channelId}>
              {t(channelOptionText(channel))}
            </option>
          ))}
        </select>
      </div>
      <div className="listing-filter listing-filter-status">
        <label htmlFor={statusSelect}>{t(STATUS)}</label>
        <select
          id={statusSelect}
          value={filter.status ?? ""}
          onChange={(event) => {
            const next = STATUSES.find(([value]) => value === event.target.value)?.[0] ?? null;
            onNavigate(listingsHref({ ...filter, status: next }));
          }}
        >
          <option value="">{t(ALL)}</option>
          {STATUSES.map(([value, label]) => (
            <option key={value} value={value}>
              {t(label)}
            </option>
          ))}
        </select>
      </div>
      <div className="listing-filter listing-filter-sku">
        <label htmlFor={skuInput}>{t(SKU_CODE)}</label>
        <div className="listing-filter-row">
          <input
            id={skuInput}
            type="search"
            value={sku.input}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={error !== null ? true : undefined}
            aria-describedby={[error !== null ? errorId : null, hint !== null ? hintId : null]
              .filter((x) => x !== null)
              .join(" ") || undefined}
            onChange={(event) => {
              seq.current += 1;
              setMessage(null);
              setSkuState({ ...sku, input: event.target.value });
            }}
          />
          <button type="submit" className="btn" disabled={pending}>
            {t(button === "clear" ? CLEAR : FIND)}
          </button>
        </div>
        {error !== null && (
          <div id={errorId} className="field-error" role="alert">
            <div>{t(error.text)}</div>
            {error.detail !== null && <div>{t(error.detail)}</div>}
            {error.requestId !== null && <div className="notice-request">{t(requestIdText(error.requestId))}</div>}
          </div>
        )}
        {hint !== null && (
          <div id={hintId} className="field-hint" role={pending ? "status" : undefined}>
            {t(hint)}
          </div>
        )}
      </div>
    </form>
  );
}

// --- 页面 ---

function LinkedNotice({ linked, onNavigate }: NavigateProps & { readonly linked: Linked }) {
  const { t } = useLang();
  const text = linkedText(linked);
  const detail = linked.replayed ? `${t(text.detail)} ${t(REPLAYED_TEXT)}` : t(text.detail);
  return (
    <LinkNotice
      kind="success"
      title={t(text.title)}
      detail={detail}
      linkLabel={t(SET_QUOTA)}
      href={stockSkuHref(linked.skuId)}
      onNavigate={onNavigate}
    />
  );
}

/** 改挂与解除成功：写改挂或解除了哪一条；改挂的给“去分配额”。 */
function ChangedNotice({ changed, onNavigate }: NavigateProps & { readonly changed: Changed }) {
  const { t } = useLang();
  const text = changedText(changed);
  const detail = text.detail === null ? undefined : t(text.detail);
  const link = changedLink(changed);
  if (link === null) return <Notice kind="success" title={t(text.title)} detail={detail} />;
  return (
    <LinkNotice
      kind="success"
      title={t(text.title)}
      detail={detail}
      linkLabel={t(link.label)}
      href={link.href}
      onNavigate={onNavigate}
    />
  );
}

/** 列表上面的成功提示：挂上，或改挂与解除。 */
type Done = { readonly kind: "linked"; readonly linked: Linked } | { readonly kind: "changed"; readonly changed: Changed };

export interface ListingsPageProps {
  /** 地址栏的查询串：筛选，与表单的 form、listing_id。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

export function ListingsPage({ search, onNavigate }: ListingsPageProps) {
  const { t } = useLang();
  const query = readQuery(search);
  const filter = query.filter;
  const [done, setDone] = useState<Done | null>(null);
  const [channels, setChannels] = useState<readonly PlatformChannel[]>([]);

  // 离开这一屏（换筛选、开表单、去别处）时成功提示不再留着。
  function go(to: string) {
    setDone(null);
    onNavigate(to);
  }

  // 成功后回到原来筛选的列表并重读（表单换回列表，列表重新打开）。
  function finish(next: Done) {
    onNavigate(listingsHref(filter));
    setDone(next);
  }

  const form = query.form;
  if (form?.kind === "link") {
    const listingId = form.listingId;
    return (
      <ListingFormPage
        key={listingId ?? ""}
        filter={filter}
        listingId={listingId}
        onNavigate={go}
        onLinked={(linked) => finish({ kind: "linked", linked })}
      />
    );
  }
  if (form !== null) {
    return (
      <ListingChangeForm
        key={`${form.kind}-${form.listingId}`}
        action={form.kind}
        filter={filter}
        listingId={form.listingId}
        onNavigate={go}
        onChanged={(changed) => finish({ kind: "changed", changed })}
      />
    );
  }

  return (
    <>
      <div className="page-head listing-head">
        <h1 className="page-title">{t(LISTINGS_TITLE)}</h1>
        <div className="listing-head-actions">
          {/* 带着当前筛选的入口过去；那一页只认启用中的平台入口。 */}
          <button type="button" className="btn" onClick={() => go(platformModelsHref(filter.channelId))}>
            {t(READ_FROM_PLATFORM)}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => go(listingsHref(filter, { kind: "link", listingId: null }))}
          >
            {t(LINK_LISTING)}
          </button>
        </div>
      </div>
      <p className="listing-intro">{t(INTRO)}</p>
      {done?.kind === "linked" && <LinkedNotice linked={done.linked} onNavigate={go} />}
      {done?.kind === "changed" && <ChangedNotice changed={done.changed} onNavigate={go} />}
      <Filters filter={filter} channels={channels} onNavigate={go} />
      {/* 换了筛选换一个 key：回到第一页，重新读。 */}
      <ListingList key={listingsHref(filter)} filter={filter} onChannels={setChannels} onNavigate={go} />
    </>
  );
}
