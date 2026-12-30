// 人工核对页上一个平台入口的一栏（docs/ADMIN_FRONTEND.md 第 2.2 节“人工核对”一行，第 4.2、4.3、4.4、4.6 节）：
// 这一栏自己读 GET manual-checks（第一页与 overdue 同一次读到，用 Pager 看更早的），自己记 POST manual-checks。
// 读失败、提交中与结果未知都只在这一栏里，另一栏照常。自动模式与已停用的只列以前的核对。
// 显示什么、检查、正文与回答的归类都在 api/manualChecks.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-counts-orders/ 的 ManualChecks、ManualChecksPhone、ManualCheckStates；样式在 styles.css。

import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent, type MouseEvent } from "react";

import {
  CHECK_DISCARD_HINT,
  DISCREPANCY_LABELS,
  INITIAL_COLUMN,
  NO_CHECKS,
  OVERDUE_NOTICE,
  abandonCheck,
  channelDisplay,
  channelTitle,
  checkAnswered,
  columnArrived,
  columnFailed,
  discrepancyBadge,
  editCheckForm,
  fetchChecks,
  fillUntilNow,
  formLocked,
  manualEntryLink,
  openCheckForm,
  pageHead,
  postManualCheck,
  prefillFrom,
  resendCheck,
  shownErrors,
  startCheckSubmit,
  startColumnLoad,
  type Badge,
  type CheckChannel,
  type CheckForm,
  type CheckFormState,
  type ChecksColumn,
  type Discrepancy,
  type ManualCheck,
} from "../../api/manualChecks";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { REPLAYED_TEXT, isPlainClick } from "../../api/stock";
import { Notice, TimeText } from "../../components/display";
import { FormField, SubmitButton, UNKNOWN_NOTICE } from "../../components/form";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, firstPage, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { MYT_LABEL } from "../../lib/time";

const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const LAST_UNTIL: Text = { zh: "上次核对到", en: "Last checked until" };
const FROM: Text = { zh: "从", en: "From" };
const FROM_HINT: Text = { zh: "接着上次核对到的时间。", en: "Continues from the last check." };
const UNTIL: Text = { zh: "核对到", en: "Checked until" };
const FILL_NOW: Text = { zh: "填到现在", en: "Fill in now" };
const DISCREPANCY: Text = { zh: "有没有差异", en: "Any differences?" };
const NOTE: Text = { zh: "说明（可不填）", en: "Details (optional)" };
const NOTE_HINT: Text = {
  zh: "不写顾客姓名、电话、地址。",
  en: "Do not enter customer names, phone numbers or addresses.",
};
const RECORD: Text = { zh: "记一次核对", en: "Record check" };
const RECORDING: Text = { zh: "记录中…", en: "Recording…" };
const RECENT: Text = { zh: "最近的核对", en: "Recent checks" };
const TO: Text = { zh: "到", en: "to" };
const GO_MANUAL_ENTRY: Text = { zh: "去人工登记", en: "Go to manual entry" };

const DISCREPANCY_OPTIONS: readonly Discrepancy[] = ["none", "found"];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function BadgeTag({ badge }: { readonly badge: Badge }) {
  const { t } = useLang();
  return <span className={`badge badge-${badge.tone}`}>{t(badge.text)}</span>;
}

function CheckList({ items }: { readonly items: readonly ManualCheck[] }) {
  const { t } = useLang();
  if (items.length === 0) return <div className="table-message">{t(NO_CHECKS)}</div>;
  return (
    <ul className="check-list">
      {items.map((check) => (
        <li key={check.manualCheckId} className="check-item">
          <div className="check-item-row">
            <span className="check-item-range">
              <TimeText value={check.checkedFrom} />
              <br />
              {t(TO)}{" "}
              <b>
                <TimeText value={check.checkedUntil} />
              </b>
            </span>
            <span className="check-item-flag">
              <BadgeTag badge={discrepancyBadge(check.foundDiscrepancy)} />
            </span>
          </div>
          {check.note !== null && <div className="check-item-note">{check.note}</div>}
        </li>
      ))}
    </ul>
  );
}

export interface ChannelChecksProps {
  readonly channel: CheckChannel;
  readonly onNavigate: (to: string) => void;
}

export function ChannelChecks({ channel, onNavigate }: ChannelChecksProps) {
  const { t } = useLang();
  const id = useId();
  const [column, setColumn] = useState<ChecksColumn>(INITIAL_COLUMN);
  const [checkState, setCheckState] = useState<CheckFormState>(() => openCheckForm());
  const seq = useRef(INITIAL_COLUMN.seq);
  const alive = useRef(true);
  const channelId = channel.channelId;
  const name = channelTitle(channel);

  function read(mine: number, target: PagerState) {
    const after = currentAfter(target);
    void fetchChecks(channelId, after).then((result) => {
      // 卸载后、翻页或重读之后迟到的回答丢掉。
      if (!alive.current || seq.current !== mine) return;
      setColumn((current) => columnArrived(current, mine, result));
      if (result.kind === "ok" && after === null) {
        const head = pageHead(result.page);
        setCheckState((current) => prefillFrom(current, head));
      }
    });
  }

  const onOpen = useEffectEvent(() => {
    read(INITIAL_COLUMN.seq, firstPage());
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      // 在路上的请求不再处理，也不再同键重发。
      alive.current = false;
    };
  }, []);

  function load(target: PagerState, stale = false) {
    seq.current += 1;
    const mine = seq.current;
    setColumn((current) => startColumnLoad(current, target, mine, stale));
    read(mine, target);
  }

  function go(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  }

  const locked = formLocked(checkState);

  function change(form: CheckForm) {
    setCheckState((current) => editCheckForm(current, form));
  }

  /** 发出一次核对（或同键重发），处理到得出这次的结果为止。 */
  async function send(from: CheckFormState) {
    let current = from;
    setCheckState(current);
    for (;;) {
      const body = current.sentBody;
      if (body === null) return;
      let answer = await postManualCheck(body, current.submission.key);
      if (!alive.current) return;
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载、丢弃表单（第 3.3 节）。
          window.location.reload();
          return;
        }
        if (!alive.current) return;
        if (recovery.kind === "resend") answer = await postManualCheck(body, current.submission.key);
        if (!alive.current) return;
      }
      if (sessionRejection(answer) === "relogin") requestRelogin();
      const result = checkAnswered(current, answer, name);
      current = result.state;
      setCheckState(current);
      if (current.submission.phase === "waiting") {
        await delay((current.submission.retryAfterSeconds ?? 1) * 1000);
        if (!alive.current) return;
        current = resendCheck(current);
        setCheckState(current);
        continue;
      }
      // 记下了：重读第一页，逾期与上次核对到等重读到再写。
      if (result.reload) load(firstPage(), true);
      return;
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const start = startCheckSubmit(checkState, channelId);
    if (start.kind === "blocked") return;
    if (start.kind === "invalid") {
      setCheckState(start.state);
      return;
    }
    void send(start.state);
  }

  function discard() {
    // 放弃：解锁、换新键，填的内容留着；重读第一页，先看最近的核对里有没有这一次。
    setCheckState((current) => abandonCheck(current));
    load(firstPage());
  }

  const display = channelDisplay(channel, column.head);
  const outcome = checkState.outcome;
  const titleId = `${id}-title`;

  const recordedNotice = outcome.kind === "recorded" && (
    <>
      <Notice kind="success" title={t(outcome.title)} detail={t(outcome.detail)} />
      {outcome.replayed && <Notice kind="info" title={t(REPLAYED_TEXT)} />}
      {outcome.discrepancy && (
        <div className="stock-ops-link stock-ops-links">
          <a href={manualEntryLink()} onClick={(event) => go(event, manualEntryLink())}>
            {t(GO_MANUAL_ENTRY)}
          </a>
        </div>
      )}
    </>
  );

  const heading = (
    <div className="sku-section-head">
      <h2 id={titleId}>
        {t(name)}
        {display.badge !== null && (
          <>
            {" "}
            <span className="check-badge">
              <BadgeTag badge={display.badge} />
            </span>
          </>
        )}
      </h2>
    </div>
  );

  // 还没有读到第一页就失败：整栏换成读失败与重试，不写成没有逾期。成功记下后的提示留着。
  const failure = columnFailed(column);
  if (failure !== null) {
    return (
      <section className="sku-section check-column" aria-labelledby={titleId}>
        {heading}
        {recordedNotice}
        <Notice
          kind="error"
          title={t(failure.text)}
          requestId={failure.requestId}
          action={{ label: t(RETRY), onClick: () => load(column.pager) }}
        />
      </section>
    );
  }

  const view = column.view;
  const listLoading = view.kind === "loading";
  const list =
    view.kind === "failed" ? (
      <Notice
        kind="error"
        title={t(view.text)}
        requestId={view.requestId}
        action={{ label: t(RETRY), onClick: () => load(column.pager) }}
      />
    ) : (
      <>
        {view.kind === "loading" ? (
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        ) : (
          <CheckList items={view.items} />
        )}
        <Pager
          pager={column.pager}
          disabled={listLoading}
          onPrev={() => load(goPrev(column.pager))}
          onNext={() => load(goNext(column.pager))}
        />
      </>
    );

  // 人工模式还没读到第一页：只写读取中。
  if (display.mode === "manual" && column.head === null) {
    return (
      <section className="sku-section check-column" aria-labelledby={titleId}>
        {heading}
        {recordedNotice}
        <div className="table-message" role="status">
          {t(LOADING)}
        </div>
      </section>
    );
  }

  if (!display.showForm) {
    return (
      <section className="sku-section check-column" aria-labelledby={titleId}>
        {heading}
        {display.line !== null && <p className="check-line">{t(display.line)}</p>}
        {list}
      </section>
    );
  }

  const errors = shownErrors(checkState);
  const form = checkState.form;
  const fromId = `${id}-from`;
  const untilId = `${id}-until`;
  const noteId = `${id}-note`;
  const discrepancyErrorId = `${id}-discrepancy-error`;

  return (
    <section className="sku-section check-column" aria-labelledby={titleId}>
      {heading}
      {display.lastUntil !== null && (
        <div className="check-line">
          {t(LAST_UNTIL)}{" "}
          <b>
            <TimeText value={display.lastUntil} />
          </b>
        </div>
      )}
      {display.line !== null && <p className="check-line">{t(display.line)}</p>}
      {display.overdueNotice && <Notice kind="error" title={t(OVERDUE_NOTICE.title)} detail={t(OVERDUE_NOTICE.detail)} />}
      {recordedNotice}
      {outcome.kind === "rejected" && (
        <Notice
          kind="error"
          title={t(outcome.title)}
          detail={outcome.detail === null ? undefined : t(outcome.detail)}
          requestId={outcome.requestId}
        />
      )}
      {checkState.submission.phase === "unknown" && (
        <Notice
          kind="warning"
          title={t(UNKNOWN_NOTICE.title)}
          detail={t(UNKNOWN_NOTICE.detail)}
          requestId={checkState.submission.last?.requestId ?? null}
        />
      )}
      <form className="check-form" noValidate onSubmit={save}>
        <div className="check-times">
          <FormField
            id={fromId}
            label={t(FROM) + t(MYT_LABEL)}
            hint={display.lastUntil === null ? null : t(FROM_HINT)}
            error={errors.from === null ? null : t(errors.from)}
          >
            {(control) => (
              <input
                {...control}
                type="datetime-local"
                step={1}
                value={form.from}
                readOnly={locked}
                onChange={(event) => change({ ...form, from: event.target.value })}
              />
            )}
          </FormField>
          <div className="check-until">
            <FormField
              id={untilId}
              label={t(UNTIL) + t(MYT_LABEL)}
              error={errors.until === null ? null : t(errors.until)}
            >
              {(control) => (
                <input
                  {...control}
                  type="datetime-local"
                  step={1}
                  value={form.until}
                  readOnly={locked}
                  onChange={(event) => change({ ...form, until: event.target.value })}
                />
              )}
            </FormField>
            {!locked && (
              <button
                type="button"
                className="btn check-fill-now"
                onClick={() => setCheckState((current) => fillUntilNow(current, Date.now()))}
              >
                {t(FILL_NOW)}
              </button>
            )}
          </div>
        </div>
        <fieldset
          className="register-actions"
          aria-describedby={errors.discrepancy === null ? undefined : discrepancyErrorId}
        >
          <legend>{t(DISCREPANCY)}</legend>
          <div className="register-choice-grid check-choice-grid">
            {DISCREPANCY_OPTIONS.map((option) => {
              const checked = form.discrepancy === option;
              return (
                <label key={option} className={checked ? "register-action register-action-checked" : "register-action"}>
                  <input
                    type="radio"
                    name={`${id}-discrepancy`}
                    value={option}
                    checked={checked}
                    disabled={locked}
                    onChange={() => change({ ...form, discrepancy: option })}
                  />
                  <span>
                    <b className="register-action-name">{t(DISCREPANCY_LABELS[option])}</b>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
        <FormField
          id={noteId}
          label={t(NOTE)}
          hint={t(NOTE_HINT)}
          error={errors.note === null ? null : t(errors.note)}
        >
          {(control) => (
            <input
              {...control}
              type="text"
              value={form.note}
              readOnly={locked}
              autoComplete="off"
              onChange={(event) => change({ ...form, note: event.target.value })}
            />
          )}
        </FormField>
        {errors.discrepancy !== null && (
          <div id={discrepancyErrorId} className="field-error">
            {t(errors.discrepancy)}
          </div>
        )}
        <SubmitButton label={RECORD} busyLabel={RECORDING} submission={checkState.submission} onAbandon={discard} />
        {checkState.submission.phase === "unknown" && <p className="import-hint">{t(CHECK_DISCARD_HINT)}</p>}
      </form>
      <h3 className="check-recent">{t(RECENT)}</h3>
      {list}
    </section>
  );
}
