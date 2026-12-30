// 盘点首页（/admin/counts/new；docs/ADMIN_FRONTEND.md 第 2.2 节“盘点”一行，第 4.2、4.3、4.5、4.6 节；契约 §6.6）：
// 上面开单（只有一格备注，count_ref 由 lib/submission.ts 按 refKind 生成；成功后去这张单），下面是盘点单列表
// （状态下拉放查询串的 status，用 Pager 翻页）。池不是 live 时不显示开单，列表照常看。离开这一页后引用不留。
// 正文、回答、查询串与列表的判断都在 api/counts.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-counts-orders/ 的 CountNew、CountNewPhone 与 CountStates 里开单与列表的几格；样式在 styles.css。

import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";

import {
  INITIAL_COUNTS_LIST,
  NOT_LIVE_NOTICE,
  OPEN_DISCARD_HINT,
  OPEN_REF_CONFLICT_NOTICE,
  OPEN_SUBMISSION,
  OPEN_UNREAD_NOTICE,
  STATUS_FILTERS,
  STATUS_FILTER_LABELS,
  buildOpenBody,
  checkOpenNote,
  countGate,
  countHref,
  countNewHref,
  countStatusLabel,
  emptyListText,
  fetchCountsPage,
  gateNotLive,
  gatePoolId,
  listArrived,
  noteShown,
  openStep,
  postOpenCount,
  readStatusFilter,
  startListLoad,
  type CountGate,
  type CountsListState,
  type OpenBody,
  type StatusFilter,
  type StockCount,
} from "../../api/counts";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { isPlainClick, resendsSentBody } from "../../api/stock";
import { NO_POOL, fetchCurrentPool, goLiveHref } from "../../api/stockImports";
import { noteProblemText, type NoteProblem } from "../../api/stockOps";
import { Notice, TimeText } from "../../components/display";
import { FormField, SubmitButton, UNKNOWN_NOTICE } from "../../components/form";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, firstPage, goNext, goPrev, loaded, type Pager as PagerState } from "../../lib/paging";
import { abandon, canAbandon, edit, isLocked, open, receive, submit, type SubmissionState } from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";
import { StopShippingNotice } from "./StopShippingNotice";

export const COUNTS_TITLE: Text = { zh: "盘点", en: "Stock count" };

const INTRO: Text = {
  zh: "数一遍仓里的实物，把账面改成实际的件数。先开单，再填点到的数，最后确认才改账。",
  en: "Count what is in the warehouse and set the book balance to match. Open a count, enter what you counted, then confirm. Stock changes only when you confirm.",
};
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const GO_LIVE: Text = { zh: "去期初与上线切换", en: "Go to opening and go-live" };

const OPEN_TITLE: Text = { zh: "开一张新的盘点单", en: "Open a new count" };
const NOTE_OPTIONAL: Text = { zh: "备注（可不填）", en: "Note (optional)" };
const NOTE_HINT: Text = {
  zh: "例如点的是哪个架子。不写顾客姓名、电话、地址。",
  en: "For example, which shelf you counted. Do not enter customer names, phone numbers or addresses.",
};
const OPEN_BUTTON: Text = { zh: "开单", en: "Open count" };
const OPENING: Text = { zh: "开单中…", en: "Opening…" };

const LIST_TITLE: Text = { zh: "盘点单", en: "Stock counts" };
const STATUS: Text = { zh: "状态", en: "Status" };
const OPENED_AT: Text = { zh: "开单时间", en: "Opened" };
const NOTE: Text = { zh: "备注", en: "Note" };
const SKUS_SUBMITTED: Text = { zh: "已提交的 SKU", en: "SKUs submitted" };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type OpenNotice =
  | { readonly kind: "none" }
  | { readonly kind: "refConflict"; readonly requestId: string | null }
  | { readonly kind: "unread"; readonly requestId: string | null }
  | { readonly kind: "rejected"; readonly title: Text; readonly detail: Text | null; readonly requestId: string | null };

const NO_NOTICE: OpenNotice = { kind: "none" };

// --- 列表 ---

interface CountListProps {
  readonly poolId: string;
  readonly filter: StatusFilter;
  readonly onNavigate: (to: string) => void;
}

/** 换了筛选、池或要重读时由页面换一个 key：回到第一页，状态重新开始。 */
function CountList({ poolId, filter, onNavigate }: CountListProps) {
  const { t } = useLang();
  const [list, setList] = useState<CountsListState>(INITIAL_COUNTS_LIST);
  const [pager, setPager] = useState<PagerState>(firstPage);
  const seq = useRef(INITIAL_COUNTS_LIST.seq);
  const alive = useRef(true);

  function read(mine: number, target: PagerState) {
    const after = currentAfter(target);
    void fetchCountsPage(poolId, filter, after).then((result) => {
      // 卸载后、翻页或重读之后迟到的回答丢掉。
      if (!alive.current || seq.current !== mine) return;
      setList((current) => listArrived(current, mine, result));
      if (result.kind === "ok") setPager((current) => loaded(current, after, result.page));
    });
  }

  const onOpen = useEffectEvent(() => {
    read(INITIAL_COUNTS_LIST.seq, firstPage());
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      alive.current = false;
    };
  }, []);

  function load(target: PagerState) {
    seq.current += 1;
    const mine = seq.current;
    setPager(target);
    setList(startListLoad(mine));
    read(mine, target);
  }

  function go(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  }

  const view = list.view;
  if (view.kind === "failed") {
    return (
      <Notice
        kind="error"
        title={t(view.text)}
        requestId={view.requestId}
        action={{ label: t(RETRY), onClick: () => load(pager) }}
      />
    );
  }
  const loading = view.kind === "loading";
  const counts: readonly StockCount[] = view.kind === "ok" ? view.counts : [];
  let message: ReactNode = null;
  if (loading) {
    message = (
      <div className="table-message" role="status">
        {t(LOADING)}
      </div>
    );
  } else if (counts.length === 0) {
    message = <div className="table-message">{t(emptyListText(filter))}</div>;
  }

  return (
    <div className="table-card count-list">
      {counts.length > 0 && (
        <>
          <div className="table-scroll count-list-table">
            <table className="sku-table">
              <caption className="visually-hidden">{t(LIST_TITLE)}</caption>
              <thead>
                <tr>
                  <th scope="col">
                    {t(OPENED_AT)}
                    {t(MYT_LABEL)}
                  </th>
                  <th scope="col" className="count-list-note">
                    {t(NOTE)}
                  </th>
                  <th scope="col" className="num">
                    {t(SKUS_SUBMITTED)}
                  </th>
                  <th scope="col" className="count-list-status">
                    {t(STATUS)}
                  </th>
                </tr>
              </thead>
              <tbody>
                {counts.map((count) => {
                  const href = countHref(count.countId);
                  return (
                    <tr key={count.countId}>
                      <th scope="row">
                        <a className="count-list-link" href={href} onClick={(event) => go(event, href)}>
                          <TimeText value={count.createdAt} />
                        </a>
                      </th>
                      <td>{noteShown(count.note)}</td>
                      <td className="num">{count.lines.length}</td>
                      <td className="count-list-status">{t(countStatusLabel(count.status).text)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <ul className="count-list-cards">
            {counts.map((count) => {
              const href = countHref(count.countId);
              return (
                <li key={count.countId} className="count-list-card">
                  <a className="count-list-card-link" href={href} onClick={(event) => go(event, href)}>
                    <TimeText value={count.createdAt} />
                  </a>
                  <div className="count-list-card-note">{noteShown(count.note)}</div>
                  <dl className="count-list-card-grid">
                    <div>
                      <dt>{t(STATUS)}</dt>
                      <dd>{t(countStatusLabel(count.status).text)}</dd>
                    </div>
                    <div>
                      <dt>{t(SKUS_SUBMITTED)}</dt>
                      <dd>{count.lines.length}</dd>
                    </div>
                  </dl>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {message}
      <Pager pager={pager} disabled={loading} onPrev={() => load(goPrev(pager))} onNext={() => load(goNext(pager))} />
    </div>
  );
}

// --- 页面 ---

export interface CountNewPageProps {
  /** 地址栏的查询串：状态筛选。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

export function CountNewPage({ search, onNavigate }: CountNewPageProps) {
  const { t } = useLang();
  const fieldId = useId();
  const filter = readStatusFilter(search);
  const [gate, setGate] = useState<CountGate>({ kind: "loading" });
  const [note, setNote] = useState("");
  const [noteError, setNoteError] = useState<NoteProblem | null>(null);
  // 离开这一页后引用不留：每次打开都是新的提交键与 count_ref。
  const [submission, setSubmission] = useState<SubmissionState>(() => open(OPEN_SUBMISSION));
  const [sentBody, setSentBody] = useState<OpenBody | null>(null);
  const [notice, setNotice] = useState<OpenNotice>(NO_NOTICE);
  // 重读列表：换一个 key。
  const [listVersion, setListVersion] = useState(0);
  const alive = useRef(true);
  const gateSeq = useRef(1);

  const onOpen = useEffectEvent(() => {
    void fetchCurrentPool().then((result) => {
      if (alive.current && gateSeq.current === 1) setGate(countGate(result));
    });
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      // 在路上的请求不再处理，也不再同键重发。
      alive.current = false;
    };
  }, []);

  function loadGate() {
    gateSeq.current += 1;
    const mine = gateSeq.current;
    setGate({ kind: "loading" });
    void fetchCurrentPool().then((result) => {
      if (alive.current && gateSeq.current === mine) setGate(countGate(result));
    });
  }

  function reloadList() {
    setListVersion((n) => n + 1);
  }

  const locked = isLocked(submission);

  function changeNote(next: string) {
    if (locked) return;
    // 键发出过（确定未生效、会话类拒绝之后）再改内容就换新键；count_ref 不变。
    setSubmission((current) => (isLocked(current) ? current : edit(current)));
    setNote(next);
    if (noteError !== null) setNoteError(checkOpenNote(next));
  }

  /** 发出一次开单（或同键重发），处理到得出这次的结果为止。 */
  async function send(body: OpenBody, from: SubmissionState) {
    let current = submit(from);
    setSubmission(current);
    setSentBody(body);
    setNotice(NO_NOTICE);
    for (;;) {
      let answer = await postOpenCount(body, current.key);
      if (!alive.current) return;
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载、丢弃表单（第 3.3 节）。
          window.location.reload();
          return;
        }
        if (!alive.current) return;
        if (recovery.kind === "resend") answer = await postOpenCount(body, current.key);
        if (!alive.current) return;
      }
      if (sessionRejection(answer) === "relogin") requestRelogin();
      current = receive(current, answer);
      setSubmission(current);
      if (current.phase === "waiting") {
        await delay((current.retryAfterSeconds ?? 1) * 1000);
        if (!alive.current) return;
        current = submit(current);
        setSubmission(current);
        continue;
      }
      const result = openStep(answer);
      switch (result.kind) {
        case "opened":
          onNavigate(countHref(result.countId));
          return;
        case "unread":
          // 开好而读不出：重读列表，新单在上面；再开就是新的一张。
          setNotice(result);
          setNote("");
          setSentBody(null);
          reloadList();
          return;
        case "refConflict":
          // 上一次其实已经开好、备注与这次不同：重读列表。填的备注留着，再点开单是新的一张（新键、新引用）。
          setNotice(result);
          setSentBody(null);
          reloadList();
          return;
        case "poolNotLive":
          setGate((old) => gateNotLive(old));
          return;
        case "rejected":
          setNotice(result);
          return;
        case "pending":
          return;
      }
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const poolId = gate.kind === "live" ? gate.poolId : null;
    if (poolId === null) return;
    if (submission.phase === "submitting" || submission.phase === "waiting") return;
    if (resendsSentBody(submission) && sentBody !== null) {
      void send(sentBody, submission);
      return;
    }
    const result = buildOpenBody(poolId, submission.ref ?? "", note);
    if (result.kind === "invalid") {
      setNoteError(result.note);
      return;
    }
    setNoteError(null);
    void send(result.body, submission);
  }

  function discard() {
    // 放弃：解锁、换新提交键，count_ref 不变（第 4.3 节）；重读列表看上一次有没有开好。
    setSubmission((current) => (canAbandon(current) ? abandon(current) : current));
    setSentBody(null);
    setNotice(NO_NOTICE);
    reloadList();
  }

  function goLive(event: MouseEvent<HTMLAnchorElement>) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(goLiveHref());
  }

  const noteId = `${fieldId}-note`;
  const statusId = `${fieldId}-status`;

  let openBlock: ReactNode;
  switch (gate.kind) {
    case "loading":
      openBlock = (
        <div className="table-card">
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        </div>
      );
      break;
    case "failed":
      // 读失败：不显示表单，也读不了列表。
      openBlock = (
        <Notice kind="error" title={t(gate.text)} requestId={gate.requestId} action={{ label: t(RETRY), onClick: loadGate }} />
      );
      break;
    case "noPool":
      openBlock = <Notice kind="info" title={t(NO_POOL)} />;
      break;
    case "notLive":
      openBlock = (
        <section className="sku-section">
          <Notice kind="info" title={t(NOT_LIVE_NOTICE.title)} detail={t(NOT_LIVE_NOTICE.detail)} />
          <div className="stock-ops-link">
            <a href={goLiveHref()} onClick={goLive}>
              {t(GO_LIVE)}
            </a>
          </div>
        </section>
      );
      break;
    case "live":
      openBlock = (
        <section className="sku-section">
          <div className="sku-section-head">
            <h2>{t(OPEN_TITLE)}</h2>
          </div>
          {submission.phase === "unknown" && (
            <Notice
              kind="warning"
              title={t(UNKNOWN_NOTICE.title)}
              detail={t(UNKNOWN_NOTICE.detail)}
              requestId={submission.last?.requestId ?? null}
            />
          )}
          {notice.kind === "refConflict" && (
            <Notice
              kind="error"
              title={t(OPEN_REF_CONFLICT_NOTICE.title)}
              detail={t(OPEN_REF_CONFLICT_NOTICE.detail)}
              requestId={notice.requestId}
            />
          )}
          {notice.kind === "unread" && (
            <Notice
              kind="warning"
              title={t(OPEN_UNREAD_NOTICE.title)}
              detail={t(OPEN_UNREAD_NOTICE.detail)}
              requestId={notice.requestId}
            />
          )}
          {notice.kind === "rejected" && (
            <Notice
              kind="error"
              title={t(notice.title)}
              detail={notice.detail === null ? undefined : t(notice.detail)}
              requestId={notice.requestId}
            />
          )}
          <form className="count-open-form" noValidate onSubmit={save}>
            <div className="count-open-note">
              <FormField
                id={noteId}
                label={t(NOTE_OPTIONAL)}
                hint={t(NOTE_HINT)}
                error={noteError === null ? null : t(noteProblemText(noteError))}
              >
                {(control) => (
                  <input
                    {...control}
                    type="text"
                    value={note}
                    readOnly={locked}
                    autoComplete="off"
                    onChange={(event) => changeNote(event.target.value)}
                  />
                )}
              </FormField>
            </div>
            <div className="count-open-actions">
              <SubmitButton label={OPEN_BUTTON} busyLabel={OPENING} submission={submission} onAbandon={discard} />
            </div>
            {submission.phase === "unknown" && <p className="import-hint">{t(OPEN_DISCARD_HINT)}</p>}
          </form>
        </section>
      );
      break;
  }

  const poolId = gatePoolId(gate);

  return (
    <>
      <h1 className="page-title">{t(COUNTS_TITLE)}</h1>
      <p className="go-live-intro">{t(INTRO)}</p>
      {gate.kind === "live" && <StopShippingNotice />}
      {openBlock}
      {poolId !== null && (
        <section className="sku-section">
          <div className="sku-section-head">
            <h2>{t(LIST_TITLE)}</h2>
          </div>
          <div className="count-filter">
            <FormField id={statusId} label={t(STATUS)}>
              {(control) => (
                <select
                  {...control}
                  value={filter}
                  onChange={(event) =>
                    onNavigate(countNewHref(readStatusFilter(new URLSearchParams({ status: event.target.value }).toString())))
                  }
                >
                  {STATUS_FILTERS.map((value) => (
                    <option key={value} value={value}>
                      {t(STATUS_FILTER_LABELS[value])}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
          </div>
          <CountList key={`${poolId}:${filter}:${String(listVersion)}`} poolId={poolId} filter={filter} onNavigate={onNavigate} />
        </section>
      )}
    </>
  );
}
