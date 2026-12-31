// 从平台读规格（docs/ADMIN_FRONTEND.md 0.11 第 2.6、4.1、4.7、5 节；路径 listings/from-platform，查询串只有 channel_id）：
// 平台下拉只列启用中的平台入口（只有一个时直接选好），点“读取”才调 GET connections/{channel_id}/models；打开、刷新与换平台
// 都不读，不轮询、不自动重试，读到的只在内存里，换平台就清掉。每个规格一行，看哪些（没挂上的或全部）与按 ID 或名称找都只
// 过滤读到的行、不进查询串。读失败换掉下面那一块；平台限速给了秒数时重试按钮到时间才能点（一次定时器，不自动重发）。
// 解析、挂载情况、过滤与读失败的文字都在 api/platformModels.ts 的纯函数里，这里只接线。桌面是表格，手机每个规格一张卡片，
// 由 styles.css 的媒体查询切换。外观照 docs/design/admin-amend-models-ops/ 的 PlatformModels、PlatformModelsPhone 与
// PlatformModelsStates；原因、SKU 输入与挂上按钮由 CORE-TASK-187 加，这里不画。

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { CODES_NOT_LOADED, channelOptionText, listingsHref } from "../../api/listings";
import {
  EMPTY_TEXT,
  ENTER_BY_HAND,
  GO_TO_CONNECTIONS,
  GO_TO_LISTINGS,
  ID_NOT_ACCEPTED,
  IDLE,
  LINKED,
  NOT_LINKED,
  PLATFORM_CODE_LABEL,
  RETRY,
  SET_QUOTA,
  UNLINKED,
  canRead,
  codesArrived,
  connectionsHref,
  countRows,
  countsText,
  emptyKind,
  failureView,
  fetchModelChannels,
  fetchModelCodes,
  fetchPlatformModels,
  filterRows,
  idsAccepted,
  linkedListingsHref,
  manualLinkHref,
  modelLine,
  mountOf,
  nameShown,
  platformModelsHref,
  quotaHref,
  readArrived,
  readButton,
  readModelsQuery,
  selectedChannel,
  shownView,
  skuText,
  startRead,
  wasLinkedText,
  type ChannelsResult,
  type CodesView,
  type ModelRow,
  type ModelsFailure,
  type ModelsShow,
  type ModelsView,
} from "../../api/platformModels";
import { Notice, requestIdText } from "../../components/display";
import { useLang, type Text } from "../../lib/lang";
import { navigateOnPlainClick } from "../catalog/SkuPage";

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

interface RowProps extends NavigateProps {
  readonly row: ModelRow;
  readonly codes: CodesView;
  readonly channelId: string;
}

/** “现在”一栏：没挂上、已挂上（编码链到配额页）、已解除（以前挂在哪个 SKU）；认不出的 status 照原文。 */
function MountText({ row, codes, onNavigate }: Omit<RowProps, "channelId">) {
  const { t } = useLang();
  const mount = mountOf(row);
  switch (mount.kind) {
    case "notLinked":
      return <span className="badge badge-warning">{t(NOT_LINKED)}</span>;
    case "linked": {
      const href = quotaHref(mount.skuId);
      return (
        <>
          <span className="badge badge-success">{t(LINKED)}</span>
          <div className="pm-sku">
            <a href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
              {skuText(codes, mount.skuId)}
            </a>
          </div>
        </>
      );
    }
    case "unlinked":
      return (
        <>
          <span className="pm-muted">{t(UNLINKED)}</span>
          <div className="pm-sub">{t(wasLinkedText(skuText(codes, mount.skuId)))}</div>
        </>
      );
    case "other":
      return <span className="pm-muted">{mount.status}</span>;
  }
}

/** 一行的下一步：ID 格式收不了的写挂不上；已挂上的给去分配额与去平台商品页（按这个入口与 SKU 过滤）。 */
function RowNext({ row, channelId, onNavigate }: Omit<RowProps, "codes">) {
  const { t } = useLang();
  if (!idsAccepted(row)) return <div className="pm-id-error">{t(ID_NOT_ACCEPTED)}</div>;
  const mount = mountOf(row);
  if (mount.kind !== "linked") return null;
  const quota = quotaHref(mount.skuId);
  const listings = linkedListingsHref(channelId, mount.skuId);
  return (
    <div className="pm-links">
      <a href={quota} onClick={navigateOnPlainClick(quota, onNavigate)}>
        {t(SET_QUOTA)}
      </a>
      <a href={listings} onClick={navigateOnPlainClick(listings, onNavigate)}>
        {t(GO_TO_LISTINGS)}
      </a>
    </div>
  );
}

function rowKey(row: ModelRow): string {
  // 服务端按两个 ID 去过重，同一对只有一行。
  return `${row.itemId}\n${row.modelId}`;
}

interface RowsProps extends NavigateProps {
  readonly rows: readonly ModelRow[];
  readonly codes: CodesView;
  readonly channelId: string;
}

function ModelTable({ rows, codes, channelId, onNavigate }: RowsProps) {
  const { t } = useLang();
  return (
    <div className="table-card pm-table-card">
      <div className="table-scroll">
        <table className="sku-table pm-table">
          <caption className="visually-hidden">{t(FOUND)}</caption>
          <thead>
            <tr>
              <th scope="col">{t(COL_NAME)}</th>
              <th scope="col">{t(COL_ITEM)}</th>
              <th scope="col">{t(COL_NOW)}</th>
              <th scope="col">
                <span className="visually-hidden">{t(COL_NEXT)}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={rowKey(row)}>
                <th scope="row">
                  <b className="pm-name">{nameShown(row.name)}</b>
                </th>
                <td>
                  <span className="sku-id">{row.itemId}</span>
                  <div className="pm-sub sku-id">{t(modelLine(row.modelId))}</div>
                </td>
                <td className="pm-now">
                  <MountText row={row} codes={codes} onNavigate={onNavigate} />
                </td>
                <td>
                  <RowNext row={row} channelId={channelId} onNavigate={onNavigate} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 手机：每个规格一张卡片，不左右滑。 */
function ModelCards({ rows, codes, channelId, onNavigate }: RowsProps) {
  const { t } = useLang();
  return (
    <ul className="pm-cards">
      {rows.map((row) => (
        <li key={rowKey(row)} className="pm-card">
          <b className="pm-card-name">{nameShown(row.name)}</b>
          <div className="pm-card-row">
            <div className="sku-id">
              {row.itemId}
              <div className="pm-sub">{t(modelLine(row.modelId))}</div>
            </div>
            <div className="pm-card-now">
              <MountText row={row} codes={codes} onNavigate={onNavigate} />
            </div>
          </div>
          <RowNext row={row} channelId={channelId} onNavigate={onNavigate} />
        </li>
      ))}
    </ul>
  );
}

interface ResultsProps extends NavigateProps {
  readonly rows: readonly ModelRow[];
  readonly codes: CodesView;
  readonly channelId: string;
  readonly show: ModelsShow;
  readonly query: string;
  readonly onShow: (show: ModelsShow) => void;
  readonly onQuery: (query: string) => void;
}

/** 读到的规格：右上角共几个、没挂上几个（按全部读到的行），看哪些与找，三种空的状态各一句。 */
function Results({ rows, codes, channelId, show, query, onShow, onQuery, onNavigate }: ResultsProps) {
  const { t } = useLang();
  const id = useId();
  const showId = `${id}-show`;
  const findId = `${id}-find`;
  const shown = filterRows(rows, show, query);
  const empty = emptyKind(rows, show, query);
  return (
    <section className="sku-section pm-section">
      <div className="sku-section-head">
        <h2>{t(FOUND)}</h2>
        <span className="pm-counts">{t(countsText(countRows(rows)))}</span>
      </div>
      {rows.length > 0 && (
        <>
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
        <>
          <ModelTable rows={shown} codes={codes} channelId={channelId} onNavigate={onNavigate} />
          <ModelCards rows={shown} codes={codes} channelId={channelId} onNavigate={onNavigate} />
        </>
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

export function PlatformModelsPage({ search, onNavigate }: PlatformModelsPageProps) {
  const { t } = useLang();
  const channelSelect = useId();
  const [channelsView, setChannelsView] = useState<ChannelsResult | { readonly kind: "loading" }>({ kind: "loading" });
  const [view, setView] = useState<ModelsView>(IDLE);
  // 平台限速给了秒数：到时间之前读取与重试都不能点。
  const [waiting, setWaiting] = useState(false);
  const [show, setShow] = useState<ModelsShow>("open");
  const [query, setQuery] = useState("");
  // 第几次读入口、第几次读规格：迟到的回答丢掉。
  const channelsSeq = useRef(0);
  const readSeq = useRef(0);
  const timer = useRef<{ id: number | null }>({ id: null });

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

  /** 只由点击“读取”或读失败里的“重试”调用。 */
  function read() {
    if (selected === null || !canRead(selected, view, waiting)) return;
    readSeq.current += 1;
    const mine = readSeq.current;
    const channelId = selected;
    stopWaiting();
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

  /** 换平台：清掉读到的列表（迟到的回答也丢掉），不读。 */
  function changeChannel(channelId: string) {
    readSeq.current += 1;
    stopWaiting();
    setView(IDLE);
    onNavigate(platformModelsHref(channelId === "" ? null : channelId));
  }

  const back = listingsHref({ channelId: selected, skuId: null, status: null });
  const button = readButton(selected, view, waiting);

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
            retryEnabled={canRead(selected, view, waiting)}
            onRetry={read}
            onNavigate={onNavigate}
          />
        );
        break;
      case "ok":
        below = (
          <Results
            rows={shown.rows}
            codes={shown.codes}
            channelId={selected}
            show={show}
            query={query}
            onShow={setShow}
            onQuery={setQuery}
            onNavigate={onNavigate}
          />
        );
        break;
      case "idle":
        break;
    }
  }

  return (
    <>
      <a className="back-link" href={back} onClick={navigateOnPlainClick(back, onNavigate)}>
        {t(BACK)}
      </a>
      <h1 className="page-title">{t(PLATFORM_MODELS_TITLE)}</h1>
      <p className="pm-intro">{t(INTRO)}</p>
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
