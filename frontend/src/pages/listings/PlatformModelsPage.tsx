// 从平台读规格（docs/ADMIN_FRONTEND.md 0.11 第 2.6、4.1、4.7、5 节；路径 listings/from-platform，查询串只有 channel_id）：
// 平台下拉只列启用中的平台入口（只有一个时直接选好），点“读取”才调 GET connections/{channel_id}/models；打开、刷新与换平台
// 都不读，不轮询、不自动重试，读到的只在内存里，换平台就清掉。每个规格一行，看哪些（没挂上的或全部）与按 ID 或名称找都只
// 过滤读到的行、不进查询串。读失败换掉下面那一块；平台限速给了秒数时重试按钮到时间才能点（一次定时器，不自动重发）。
// 逐行挂上（CORE-TASK-187，第 2.6、4.2、4.3 节，契约 §2.9）：原因在上面填一次、各行共用；每一行（PlatformModelRow）一次
// POST listings、一个提交键，几行可以同时在路上；点“挂上”时正文整个定下来，同键重试用那一份。成功后这一行就地变成已挂上、
// 留在原处，直到重新读取或换了看哪些、找的词；结果未知只锁这一行，只能同键重试或看有没有挂上（GET listings），没有放弃。
// 有行在路上或结果未知时不能读取、不能换平台；重新读取后已填的 SKU 编码按入口与两个 ID 留着，原因留着。离开这一页不拦。
// 解析、挂载情况、过滤、一行的状态与文字都在 api/platformModels.ts 的纯函数里，这里只接线。桌面是表格，手机每个规格一张
// 卡片，由 styles.css 的媒体查询切换。外观照 docs/design/admin-amend-models-ops/ 的 PlatformModels、PlatformModelsPhone 与
// PlatformModelsStates。

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import {
  CODES_NOT_LOADED,
  channelName,
  channelOptionText,
  fetchSkusByIds,
  linkAnswer,
  listingsHref,
  pickedSkuIssue,
  postLink,
  rereadInactiveSku,
  skuCodeOf,
  skuShown,
  type Listing,
  type SkuIssue,
} from "../../api/listings";
import {
  EMPTY_TEXT,
  ENTER_BY_HAND,
  GO_TO_CONNECTIONS,
  IDLE,
  PLATFORM_CODE_LABEL,
  REASON_HINT,
  REASON_LABEL,
  RETRY,
  SKU_COLUMN,
  canRead,
  checkArrived,
  checkLinked,
  checkStarted,
  codesArrived,
  connectionsHref,
  countRows,
  countsText,
  draftOf,
  draftPicked,
  draftTyped,
  emptyKind,
  failureView,
  fetchModelChannels,
  fetchModelCodes,
  fetchPlatformModels,
  filterRows,
  keepRowFor,
  manualLinkHref,
  modelKey,
  openRowLink,
  placeLinked,
  planLink,
  platformModelsHref,
  readArrived,
  readButton,
  readModelsQuery,
  reasonFieldError,
  resultAfterPick,
  resultAfterTyping,
  rowEffect,
  rowUnknown,
  rowsLockRead,
  selectedChannel,
  sendingLink,
  shownView,
  startRead,
  stoppedText,
  type ChannelsResult,
  type CodesView,
  type Drafts,
  type KeepRow,
  type Links,
  type ModelRow,
  type ModelsFailure,
  type ModelsShow,
  type ModelsView,
  type RowLink,
  type RowResult,
  type RowSent,
} from "../../api/platformModels";
import { Notice, requestIdText } from "../../components/display";
import { FormField, type PickedSku } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { edit, isLocked } from "../../lib/submission";
import { deliver, navigateOnPlainClick } from "../catalog/SkuPage";
import { PlatformModelRow } from "./PlatformModelRow";

export const PLATFORM_MODELS_TITLE: Text = { zh: "从平台读规格", en: "Read variations from platform" };

const BACK: Text = { zh: "返回平台商品", en: "Back to platform listings" };
const INTRO: Text = {
  zh: "把平台上这个店的规格都读出来，一行一行挂到 SKU 上，不用抄 ID。",
  en: "Read every variation in this shop and link each one to a SKU, without copying IDs.",
};
const WHICH: Text = { zh: "读哪个平台", en: "Platform to read" };
const PLATFORM: Text = { zh: "平台", en: "Platform" };
const CHOOSE: Text = { zh: "请选平台", en: "Choose a platform" };
const READ_HINT: Text = {
  zh: "点了才读，每次都去问平台。读到的只在这一页，刷新就没了。",
  en: "Nothing is read until you choose Read. Each read asks the platform. The list stays on this page only and is lost when you refresh.",
};
const NO_CHANNEL: Text = { zh: "没有启用的平台入口", en: "No active platform channel" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const ASKING: Text = {
  zh: "正在问平台，规格多的时候要等一会儿。",
  en: "Asking the platform. This takes a while if there are many variations.",
};
const FOUND: Text = { zh: "读到的规格", en: "Variations found" };
const SHOW: Text = { zh: "看哪些", en: "Show" };
const SHOWS: readonly [ModelsShow, Text][] = [
  ["open", { zh: "没挂上的", en: "Not linked" }],
  ["all", { zh: "全部", en: "All" }],
];
const FIND: Text = { zh: "按 ID 或名称找（可不填）", en: "Find by ID or name (optional)" };
const ONE_BY_ONE: Text = {
  zh: "挂错了，这个规格的订单会扣到别的 SKU，所以要一行一行挂。",
  en: "A wrong link takes stock from the wrong SKU, so link one row at a time.",
};
const COL_NAME: Text = { zh: "平台上的名称", en: "Name on the platform" };
const COL_ITEM: Text = { zh: "平台商品 ID", en: "Platform item ID" };
const COL_NOW: Text = { zh: "现在", en: "Now" };
const COL_NEXT: Text = { zh: "下一步", en: "Next step" };
const SHOW_ALL: Text = { zh: "看全部", en: "Show all" };
const CLEAR: Text = { zh: "清除", en: "Clear" };

interface NavigateProps {
  readonly onNavigate: (to: string) => void;
}

interface ResultsProps {
  readonly rows: readonly ModelRow[];
  readonly codes: CodesView;
  readonly show: ModelsShow;
  readonly query: string;
  /** 不管看哪些与找的词都显示的行。 */
  readonly keep: KeepRow;
  /** 原因（各行共用），在看哪些与找的上面。 */
  readonly reasonField: ReactNode;
  readonly onShow: (show: ModelsShow) => void;
  readonly onQuery: (query: string) => void;
  readonly renderRow: (row: ModelRow) => ReactNode;
}

/** 读到的规格：右上角共几个、没挂上几个（按全部读到的行），原因、看哪些与找，三种空的状态各一句。 */
function Results({ rows, codes, show, query, keep, reasonField, onShow, onQuery, renderRow }: ResultsProps) {
  const { t } = useLang();
  const id = useId();
  const showId = `${id}-show`;
  const findId = `${id}-find`;
  const shown = filterRows(rows, show, query, keep);
  const empty = emptyKind(rows, show, query, keep);
  return (
    <section className="sku-section pm-section">
      <div className="sku-section-head">
        <h2>{t(FOUND)}</h2>
        <span className="pm-counts">{t(countsText(countRows(rows)))}</span>
      </div>
      {rows.length > 0 && (
        <>
          {reasonField}
          <div className="pm-filters">
            <div className="pm-field pm-field-show">
              <label htmlFor={showId}>{t(SHOW)}</label>
              <select
                id={showId}
                value={show}
                onChange={(event) => onShow(event.target.value === "all" ? "all" : "open")}
              >
                {SHOWS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {t(label)}
                  </option>
                ))}
              </select>
            </div>
            <div className="pm-field pm-field-find">
              <label htmlFor={findId}>{t(FIND)}</label>
              <input
                id={findId}
                type="text"
                value={query}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => onQuery(event.target.value)}
              />
            </div>
          </div>
          <p className="pm-hint">{t(ONE_BY_ONE)}</p>
        </>
      )}
      {codes.kind === "failed" && <Notice kind="warning" title={t(CODES_NOT_LOADED)} requestId={codes.requestId} />}
      {empty !== null ? (
        <div className="table-message">
          {t(EMPTY_TEXT[empty])}
          {empty === "allLinked" && (
            <button type="button" className="btn-link" onClick={() => onShow("all")}>
              {t(SHOW_ALL)}
            </button>
          )}
          {empty === "noMatch" && (
            <button type="button" className="btn-link" onClick={() => onQuery("")}>
              {t(CLEAR)}
            </button>
          )}
        </div>
      ) : (
        <div className="table-card pm-table-card">
          <div className="table-scroll">
            <table className="sku-table pm-table">
              <caption className="visually-hidden">{t(FOUND)}</caption>
              <thead>
                <tr>
                  <th scope="col">{t(COL_NAME)}</th>
                  <th scope="col">{t(COL_ITEM)}</th>
                  <th scope="col">{t(COL_NOW)}</th>
                  <th scope="col">{t(SKU_COLUMN)}</th>
                  <th scope="col">
                    <span className="visually-hidden">{t(COL_NEXT)}</span>
                  </th>
                </tr>
              </thead>
              <tbody>{shown.map(renderRow)}</tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}

interface FailureProps extends NavigateProps {
  readonly failure: ModelsFailure;
  readonly channelId: string;
  /** 重试能不能点（限速的等待里不能）。 */
  readonly retryEnabled: boolean;
  readonly onRetry: () => void;
}

/** 读失败：换掉下面那一块，不留旧数据；右边是去连接页、去手填或重试。 */
function FailureNotice({ failure, channelId, retryEnabled, onRetry, onNavigate }: FailureProps) {
  const { t } = useLang();
  const shown = failureView(failure);
  const next = shown.next;
  let action: ReactNode;
  if (next.kind === "retry") {
    action = (
      <button type="button" className="btn" disabled={!retryEnabled} onClick={onRetry}>
        {t(RETRY)}
      </button>
    );
  } else {
    const href = next.kind === "connections" ? connectionsHref() : manualLinkHref(channelId);
    action = (
      <a className="banner-link" href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
        {t(next.kind === "connections" ? GO_TO_CONNECTIONS : ENTER_BY_HAND)}
      </a>
    );
  }
  return (
    <div className={`notice notice-${shown.tone}`} role="alert">
      <div className="notice-body">
        <div className="notice-title">{t(shown.title)}</div>
        {shown.detail !== null && <div>{t(shown.detail)}</div>}
        {shown.platformCode !== null && (
          <div>
            {t(PLATFORM_CODE_LABEL)}
            <span className="pm-code">{shown.platformCode}</span>
          </div>
        )}
        {shown.requestId !== null && <div className="notice-request">{t(requestIdText(shown.requestId))}</div>}
      </div>
      {action}
    </div>
  );
}

export interface PlatformModelsPageProps {
  /** 地址栏的查询串：只有 channel_id。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

/** 入口已停用（提交被拒过）：写在页面上面，各行都不能再挂。 */
interface Stopped {
  readonly channelId: string;
  readonly requestId: string | null;
}

export function PlatformModelsPage({ search, onNavigate }: PlatformModelsPageProps) {
  const { t } = useLang();
  const channelSelect = useId();
  const reasonId = useId();
  const [channelsView, setChannelsView] = useState<ChannelsResult | { readonly kind: "loading" }>({ kind: "loading" });
  const [view, setView] = useState<ModelsView>(IDLE);
  // 平台限速给了秒数：到时间之前读取与重试都不能点。
  const [waiting, setWaiting] = useState(false);
  const [show, setShow] = useState<ModelsShow>("open");
  const [query, setQuery] = useState("");
  // 各行共用的原因；点过“挂上”而没填好时标在这一格。
  const [reason, setReason] = useState("");
  const [reasonMarked, setReasonMarked] = useState(false);
  // 每一行填的 SKU（按入口与两个 ID，重新读取后留着）与每一行的提交。
  const [drafts, setDrafts] = useState<Drafts>({});
  const [links, setLinks] = useState<Links>({});
  // 刚挂上的行（留在原处，直到重新读取或换了看哪些、找的词）与它们的编码。
  const [pinned, setPinned] = useState<readonly string[]>([]);
  const [extraCodes, setExtraCodes] = useState<Readonly<Record<string, string>>>({});
  const [stopped, setStopped] = useState<Stopped | null>(null);
  // 第几次读入口、第几次读规格：迟到的回答丢掉。
  const channelsSeq = useRef(0);
  const readSeq = useRef(0);
  const timer = useRef<{ id: number | null }>({ id: null });
  const reasonInput = useRef<HTMLInputElement>(null);

  // 打开时只读入口（GET pools），不读规格。
  useEffect(() => {
    void fetchModelChannels().then((result) => {
      if (channelsSeq.current === 0) setChannelsView(result);
    });
  }, []);

  // 离开这一页时停掉限速的定时器。
  useEffect(() => {
    const box = timer.current;
    return () => {
      if (box.id !== null) window.clearTimeout(box.id);
    };
  }, []);

  function reloadChannels() {
    channelsSeq.current += 1;
    const mine = channelsSeq.current;
    setChannelsView({ kind: "loading" });
    void fetchModelChannels().then((result) => {
      if (mine === channelsSeq.current) setChannelsView(result);
    });
  }

  function stopWaiting() {
    if (timer.current.id !== null) window.clearTimeout(timer.current.id);
    timer.current.id = null;
    setWaiting(false);
  }

  const channels = channelsView.kind === "ok" ? channelsView.channels : [];
  const selected = selectedChannel(readModelsQuery(search), channels);
  const shown = shownView(view, selected);
  // 有行在路上或结果未知：不能读取、不能换平台。
  const rowsLocked = rowsLockRead(links);

  /** 读取或换平台：各行的提交与结果清掉（这时没有行在路上或结果未知），填的 SKU 与原因留着。 */
  function resetRows() {
    setLinks({});
    setPinned([]);
    setExtraCodes({});
    setStopped(null);
  }

  /** 只由点击“读取”、读失败里的“重试”或一行里的“重新读取”调用。 */
  function read() {
    if (selected === null || !canRead(selected, view, waiting, rowsLocked)) return;
    readSeq.current += 1;
    const mine = readSeq.current;
    const channelId = selected;
    stopWaiting();
    resetRows();
    setView(startRead(channelId, mine));
    void fetchPlatformModels(channelId).then((result) => {
      setView((current) => readArrived(current, mine, result));
      if (mine !== readSeq.current) return;
      if (result.kind === "failed") {
        const seconds = result.failure.kind === "rateLimited" ? result.failure.retryAfterSeconds : null;
        if (seconds === null) return;
        // 一次定时器，到时间只是让按钮能点，不自动重发。
        setWaiting(true);
        timer.current.id = window.setTimeout(() => {
          timer.current.id = null;
          setWaiting(false);
        }, seconds * 1000);
        return;
      }
      void fetchModelCodes(result.rows).then((codes) => {
        setView((current) => codesArrived(current, mine, codes));
      });
    });
  }

  /** 换平台：清掉读到的列表（迟到的回答也丢掉），不读。有行在路上或结果未知时不能换。 */
  function changeChannel(channelId: string) {
    if (rowsLocked) return;
    readSeq.current += 1;
    stopWaiting();
    resetRows();
    setView(IDLE);
    onNavigate(platformModelsHref(channelId === "" ? null : channelId));
  }

  /** 换了看哪些或找的词：刚挂上的行不再留着。 */
  function changeShow(next: ModelsShow) {
    setShow(next);
    setPinned([]);
  }

  function changeQuery(next: string) {
    setQuery(next);
    setPinned([]);
  }

  /**
   * 改一行的提交状态。`attempt` 不为 null 时只改还是这一次提交的（迟到的后续丢掉）；为 null 时这一行还没有就先打开一个。
   */
  function updateLink(key: string, attempt: number | null, change: (link: RowLink) => RowLink) {
    const fresh = attempt === null ? openRowLink() : null;
    setLinks((current) => {
      const link = current[key] ?? fresh;
      if (link === null) return current;
      if (attempt !== null && link.attempt !== attempt) return current;
      const next = change(link);
      return next === link ? current : { ...current, [key]: next };
    });
  }

  function setResult(key: string, attempt: number | null, result: RowResult) {
    updateLink(key, attempt, (link) => ({ ...link, result }));
  }

  /** SKU 不能用：标在 SKU 上；已合并的按 ids 把合并到的换成编码。 */
  function showIssue(key: string, attempt: number | null, issue: SkuIssue) {
    setResult(key, attempt, { kind: "skuIssue", issue, targetCode: null });
    if (issue.kind !== "merged" || issue.targetId === null) return;
    const targetId = issue.targetId;
    void fetchSkusByIds([targetId]).then((codes) => {
      updateLink(key, attempt, (link) =>
        link.result.kind === "skuIssue" && link.result.issue === issue
          ? { ...link, result: { ...link.result, targetCode: skuCodeOf(codes, targetId) } }
          : link,
      );
    });
  }

  /** 这一行就地变成已挂上：放进回答里（或看到）的那一条，右上角的数跟着变；留在原处。 */
  function placeRow(key: string, channelId: string, row: ModelRow, listing: Listing, skuCode: string) {
    setView((current) => placeLinked(current, channelId, row, listing));
    setExtraCodes((current) => ({ ...current, [listing.skuId]: skuCode }));
    setPinned((current) => (current.includes(key) ? current : [...current, key]));
  }

  function typeSku(key: string, value: string) {
    setDrafts((current) => ({ ...current, [key]: draftTyped(draftOf(current, key), value) }));
    // 键发出过（确定未生效、会话类拒绝之后）再改 SKU 就换新键；在路上或结果未知时输入框只读。
    setLinks((current) => {
      const link = current[key];
      if (link === undefined || isLocked(link.submission)) return current;
      return { ...current, [key]: { ...link, submission: edit(link.submission), result: resultAfterTyping(link.result) } };
    });
  }

  function pickSku(key: string, sku: PickedSku | null) {
    setDrafts((current) => ({ ...current, [key]: draftPicked(draftOf(current, key), sku) }));
    const issue = sku === null ? null : pickedSkuIssue(sku);
    if (issue !== null) {
      showIssue(key, null, issue);
      return;
    }
    setLinks((current) => {
      const link = current[key];
      if (link === undefined) return current;
      const result = resultAfterPick(link.result, null);
      return result === link.result ? current : { ...current, [key]: { ...link, result } };
    });
  }

  async function send(key: string, channelId: string, row: ModelRow, link: RowLink, sent: RowSent) {
    const next = sendingLink(link, sent);
    const mine = next.attempt;
    setLinks((current) => ({ ...current, [key]: next }));
    const answer = await deliver(
      next.submission,
      (submission) => {
        updateLink(key, mine, (current) => ({ ...current, submission }));
      },
      (idempotencyKey) => postLink(sent.body, idempotencyKey),
    );
    if (answer === null) return;
    const effect = rowEffect(linkAnswer(answer), sent);
    switch (effect.kind) {
      case "linked":
        placeRow(key, channelId, row, effect.listing, effect.skuCode);
        setResult(key, mine, { kind: "linked", skuCode: effect.skuCode, replayed: effect.replayed });
        return;
      case "result": {
        const result = effect.result;
        if (result.kind === "skuIssue") {
          showIssue(key, mine, result.issue);
          return;
        }
        setResult(key, mine, result);
        if (result.kind !== "alreadyLinked" || result.skuShown === null) return;
        // 先写 ID，读到编码再换。
        const linkedSku = result.skuShown;
        const codes = await fetchSkusByIds([linkedSku]);
        updateLink(key, mine, (current) =>
          current.result.kind === "alreadyLinked"
            ? { ...current, result: { ...current.result, skuShown: skuShown(codes, linkedSku) } }
            : current,
        );
        return;
      }
      case "channelInactive":
        setStopped({ channelId: effect.channelId, requestId: effect.requestId });
        return;
      case "rereadSku": {
        // SkuPicker 不给所属商品的状态：重读这个 SKU 才分得清。
        const issue = await rereadInactiveSku(effect.skuId);
        showIssue(key, mine, issue);
        return;
      }
      case "none":
        return;
    }
  }

  /** 点了一行的“挂上”或“用同一提交重试”。 */
  function linkRow(channelId: string, row: ModelRow) {
    const key = modelKey(channelId, row);
    const link = links[key] ?? openRowLink();
    const plan = planLink(link, {
      channelId,
      row,
      draft: draftOf(drafts, key),
      reason,
      channels,
      stopped: stopped !== null,
    });
    switch (plan.kind) {
      case "blocked":
        return;
      case "invalid": {
        const sku = plan.sku;
        setLinks((current) => {
          const base = current[key] ?? link;
          const result: RowResult =
            sku !== null ? { kind: "skuMissing", text: sku } : resultAfterPick(base.result, null);
          return { ...current, [key]: { ...base, result } };
        });
        // 原因没填好：标在原因一格，焦点移过去；不发请求。
        if (plan.reason !== null) {
          setReasonMarked(true);
          reasonInput.current?.focus();
        }
        return;
      }
      case "skuIssue":
        showIssue(key, null, plan.issue);
        return;
      case "send":
        void send(key, channelId, row, link, plan.sent);
        return;
    }
  }

  /** 结果未知时“看有没有挂上”：读 GET listings，不再问平台。 */
  function checkRow(channelId: string, row: ModelRow) {
    const key = modelKey(channelId, row);
    const link = links[key];
    if (link === undefined || !rowUnknown(link) || link.sent === null || link.check.kind === "checking") return;
    const sent = link.sent;
    const attempt = link.attempt;
    updateLink(key, attempt, checkStarted);
    void checkLinked(sent.body).then((result) => {
      updateLink(key, attempt, (current) => checkArrived(current, result));
      if (result.kind === "linked") placeRow(key, channelId, row, result.listing, sent.skuCode);
    });
  }

  const back = listingsHref({ channelId: selected, skuId: null, status: null });
  const button = readButton(selected, view, waiting, rowsLocked);

  let picker: ReactNode = null;
  switch (channelsView.kind) {
    case "loading":
      picker = (
        <div className="table-message" role="status">
          {t(LOADING)}
        </div>
      );
      break;
    case "failed":
      picker = (
        <Notice
          kind="error"
          title={t(channelsView.text)}
          requestId={channelsView.requestId}
          action={{ label: t(RETRY), onClick: reloadChannels }}
        />
      );
      break;
    case "ok":
      // 一个启用的入口都没有：不给读取。
      picker =
        channels.length === 0 ? (
          <div className="table-message">{t(NO_CHANNEL)}</div>
        ) : (
          <>
            <div className="pm-read-row">
              <div className="pm-field pm-field-channel">
                <label htmlFor={channelSelect}>{t(PLATFORM)}</label>
                <select
                  id={channelSelect}
                  value={selected ?? ""}
                  disabled={rowsLocked}
                  onChange={(event) => changeChannel(event.target.value)}
                >
                  {selected === null && <option value="">{t(CHOOSE)}</option>}
                  {channels.map((channel) => (
                    <option key={channel.channelId} value={channel.channelId}>
                      {t(channelOptionText(channel))}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                className={button.primary ? "btn btn-primary" : "btn"}
                disabled={button.disabled}
                onClick={read}
              >
                {t(button.label)}
              </button>
            </div>
            <p className="pm-hint">{t(READ_HINT)}</p>
          </>
        );
      break;
  }

  const reasonError = reasonMarked ? reasonFieldError(reason) : null;
  const reasonField = (
    <div className="pm-reason">
      <FormField id={reasonId} label={t(REASON_LABEL)} hint={t(REASON_HINT)} error={reasonError === null ? null : t(reasonError)}>
        {(control) => (
          <input
            {...control}
            ref={reasonInput}
            type="text"
            value={reason}
            autoComplete="off"
            onChange={(event) => setReason(event.target.value)}
          />
        )}
      </FormField>
    </div>
  );

  let below: ReactNode = null;
  if (selected !== null) {
    switch (shown.kind) {
      case "loading":
        below = (
          <section className="sku-section pm-section">
            <div className="table-message" role="status">
              {t(ASKING)}
            </div>
          </section>
        );
        break;
      case "failed":
        below = (
          <FailureNotice
            failure={shown.failure}
            channelId={selected}
            retryEnabled={canRead(selected, view, waiting, rowsLocked)}
            onRetry={read}
            onNavigate={onNavigate}
          />
        );
        break;
      case "ok": {
        const channelId = selected;
        const platform = channelName(channels, channelId);
        const codes = shown.codes;
        const canReadAgain = canRead(channelId, view, waiting, rowsLocked);
        below = (
          <Results
            rows={shown.rows}
            codes={codes}
            show={show}
            query={query}
            keep={keepRowFor(channelId, links, pinned)}
            reasonField={reasonField}
            onShow={changeShow}
            onQuery={changeQuery}
            renderRow={(row) => {
              const key = modelKey(channelId, row);
              return (
                <PlatformModelRow
                  key={key}
                  row={row}
                  channelId={channelId}
                  codes={codes}
                  extraCodes={extraCodes}
                  platform={platform}
                  draft={draftOf(drafts, key)}
                  link={links[key]}
                  stopped={stopped !== null}
                  canReadAgain={canReadAgain}
                  onSkuChange={(value) => typeSku(key, value)}
                  onPick={(sku) => pickSku(key, sku)}
                  onLink={() => linkRow(channelId, row)}
                  onCheck={() => checkRow(channelId, row)}
                  onReadAgain={read}
                  onNavigate={onNavigate}
                />
              );
            }}
          />
        );
        break;
      }
      case "idle":
        break;
    }
  }

  const stop = stopped === null ? null : stoppedText(channelName(channels, stopped.channelId));

  return (
    <>
      <a className="back-link" href={back} onClick={navigateOnPlainClick(back, onNavigate)}>
        {t(BACK)}
      </a>
      <h1 className="page-title">{t(PLATFORM_MODELS_TITLE)}</h1>
      <p className="pm-intro">{t(INTRO)}</p>
      {stop !== null && stopped !== null && (
        <Notice kind="error" title={t(stop.title)} detail={t(stop.detail)} requestId={stopped.requestId} />
      )}
      <section className="sku-section pm-section">
        <div className="sku-section-head">
          <h2>{t(WHICH)}</h2>
        </div>
        {picker}
      </section>
      {below}
    </>
  );
}
