// 告警页下方的“出了问题，继续卖还是先停”（docs/ADMIN_FRONTEND.md 0.10 第 2.2 节“告警”一行，第 4.2、4.3 节；
// PLATFORM_CHANNELS 第 8 节）：决定二选一（不预先选好）、哪个平台（取 GET pools 的 platform 入口；两个平台都算时正文不带
// channel_id）、原因（必填，规则同 api/stock.ts 的 reasonProblem），POST incident-decisions。只记下决定，不会真的停售。
// 结果未知时可用同一提交重试，也可放弃；放弃后填的内容还在、写可能已经记下，这页没有决定的列表，不用重新读取。
// 检查、正文与回答的归类都在 api/alerts.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 Alerts、AlertsPhone 与 AlertStates 里记决定的几格；样式在 styles.css。

import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent } from "react";

import {
  ABANDONED_NOTICE,
  BOTH_PLATFORMS,
  DECISIONS,
  DECISION_LABELS,
  RECORDED_DETAIL,
  abandonDecision,
  decisionAnswered,
  decisionChannelName,
  decisionChannelText,
  decisionLocked,
  editDecision,
  fetchDecisionChannels,
  openDecision,
  postDecision,
  recordedTitle,
  resendDecision,
  shownDecisionErrors,
  startDecisionSubmit,
  type DecisionChannelsResult,
  type DecisionForm,
  type DecisionState,
} from "../../api/alerts";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { REPLAYED_TEXT } from "../../api/stock";
import { Notice } from "../../components/display";
import { FormField, SubmitButton, UNKNOWN_NOTICE } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";

const TITLE: Text = { zh: "出了问题，继续卖还是先停", en: "Something is wrong: keep selling or stop" };
const ONLY_RECORDS: Text = {
  zh: "这里只记下决定和原因，不会真的停售。要停，自己去卖家后台把商品下架，或把配额改成 0。",
  en: "This only records the decision and reason. It does not stop sales. To stop, unlist the item in Seller Centre or set its quota to 0.",
};
const DECISION: Text = { zh: "决定", en: "Decision" };
const PLATFORM: Text = { zh: "哪个平台", en: "Platform" };
const BOTH: Text = { zh: "两个平台都算", en: "Both platforms" };
const REASON: Text = { zh: "原因", en: "Reason" };
const REASON_HINT: Text = {
  zh: "必填，会写进记录。不写顾客姓名、电话、地址。",
  en: "Required. Saved in the log. Do not enter customer names, phone numbers or addresses.",
};
const RECORD: Text = { zh: "记下决定", en: "Record decision" };
const RECORDING: Text = { zh: "记录中…", en: "Recording…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const DISCARD_HINT: Text = {
  zh: "放弃后填的内容留着。这个决定可能已经记下，可以先去审计记录的平台运营日志里看。",
  en: "Discarding keeps your entries. The decision may already be recorded. You can check the Platform operations log of the audit log first.",
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function IncidentDecisionForm() {
  const { t } = useLang();
  const id = useId();
  const [state, setState] = useState<DecisionState>(() => openDecision());
  const [channels, setChannels] = useState<DecisionChannelsResult | null>(null);
  const alive = useRef(true);

  function readChannels() {
    void fetchDecisionChannels().then((result) => {
      if (alive.current) setChannels(result);
    });
  }

  function retryChannels() {
    setChannels(null);
    readChannels();
  }

  const onOpen = useEffectEvent(() => {
    readChannels();
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      // 在路上的请求不再处理，也不再同键重发。
      alive.current = false;
    };
  }, []);

  const locked = decisionLocked(state);
  const known = channels?.kind === "ok" ? channels.channels : [];

  function change(form: DecisionForm) {
    setState((current) => editDecision(current, form));
  }

  /** 发出一次决定（或同键重发），处理到得出这次的结果为止。 */
  async function send(from: DecisionState) {
    let current = from;
    setState(current);
    for (;;) {
      const body = current.sentBody;
      if (body === null) return;
      let answer = await postDecision(body, current.submission.key);
      if (!alive.current) return;
      if (sessionRejection(answer) === "csrf") {
        const recovery = await recoverFromCsrfFailed();
        if (recovery.kind === "switched") {
          // 别的标签页换了账号：不以另一个人的身份重发，重载、丢弃表单（第 3.3 节）。
          window.location.reload();
          return;
        }
        if (!alive.current) return;
        if (recovery.kind === "resend") answer = await postDecision(body, current.submission.key);
        if (!alive.current) return;
      }
      if (sessionRejection(answer) === "relogin") requestRelogin();
      current = decisionAnswered(current, answer);
      setState(current);
      if (current.submission.phase !== "waiting") return;
      await delay((current.submission.retryAfterSeconds ?? 1) * 1000);
      if (!alive.current) return;
      current = resendDecision(current);
      setState(current);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const start = startDecisionSubmit(state);
    if (start.kind === "blocked") return;
    if (start.kind === "invalid") {
      setState(start.state);
      return;
    }
    void send(start.state);
  }

  function discard() {
    // 放弃：解锁、换新键，填的内容留着；这页没有决定的列表，不重新读取。
    setState((current) => abandonDecision(current));
  }

  const errors = shownDecisionErrors(state);
  const form = state.form;
  const outcome = state.outcome;
  const titleId = `${id}-title`;
  const channelId = `${id}-channel`;
  const reasonId = `${id}-reason`;
  const decisionErrorId = `${id}-decision-error`;
  const knownChannel = form.channelId === BOTH_PLATFORMS || known.some((c) => c.channelId === form.channelId);

  return (
    <section className="sku-section alerts-decision" aria-labelledby={titleId}>
      <div className="sku-section-head">
        <h2 id={titleId}>{t(TITLE)}</h2>
      </div>
      <p className="alerts-decision-intro">{t(ONLY_RECORDS)}</p>
      {outcome.kind === "recorded" && (
        <>
          <Notice
            kind="success"
            title={t(recordedTitle(outcome.body.decision, decisionChannelName(known, outcome.body.channel_id)))}
            detail={t(RECORDED_DETAIL)}
          />
          {outcome.replayed && <Notice kind="info" title={t(REPLAYED_TEXT)} />}
        </>
      )}
      {outcome.kind === "abandoned" && (
        <Notice kind="info" title={t(ABANDONED_NOTICE.title)} detail={t(ABANDONED_NOTICE.detail)} />
      )}
      {outcome.kind === "rejected" && (
        <Notice
          kind="error"
          title={t(outcome.title)}
          detail={outcome.detail === null ? undefined : t(outcome.detail)}
          requestId={outcome.requestId}
        />
      )}
      {state.submission.phase === "unknown" && (
        <Notice
          kind="warning"
          title={t(UNKNOWN_NOTICE.title)}
          detail={t(UNKNOWN_NOTICE.detail)}
          requestId={state.submission.last?.requestId ?? null}
        />
      )}
      {channels?.kind === "failed" && (
        <Notice
          kind="error"
          title={t(channels.text)}
          requestId={channels.requestId}
          action={{ label: t(RETRY), onClick: retryChannels }}
        />
      )}
      <form className="alerts-decision-form" noValidate onSubmit={save}>
        <fieldset
          className="register-actions"
          aria-describedby={errors.decision === null ? undefined : decisionErrorId}
        >
          <legend>{t(DECISION)}</legend>
          <div className="register-choice-grid">
            {DECISIONS.map((decision) => {
              const checked = form.decision === decision;
              const label = DECISION_LABELS[decision];
              return (
                <label key={decision} className={checked ? "register-action register-action-checked" : "register-action"}>
                  <input
                    type="radio"
                    name={`${id}-decision`}
                    value={decision}
                    checked={checked}
                    disabled={locked}
                    onChange={() => change({ ...form, decision })}
                  />
                  <span>
                    <b className="register-action-name">{t(label.name)}</b>
                    <span className="register-action-hint">{t(label.hint)}</span>
                  </span>
                </label>
              );
            })}
          </div>
          {errors.decision !== null && (
            <div id={decisionErrorId} className="field-error alerts-decision-error">
              {t(errors.decision)}
            </div>
          )}
        </fieldset>
        <div className="alerts-decision-grid">
          <FormField id={channelId} label={t(PLATFORM)}>
            {(control) => (
              <select
                {...control}
                value={form.channelId}
                disabled={locked}
                onChange={(event) => change({ ...form, channelId: event.target.value })}
              >
                <option value={BOTH_PLATFORMS}>{t(BOTH)}</option>
                {/* 读失败后重试期间，已选的入口仍列出来（写 ID）。 */}
                {!knownChannel && <option value={form.channelId}>{form.channelId}</option>}
                {known.map((channel) => (
                  <option key={channel.channelId} value={channel.channelId}>
                    {t(decisionChannelText(channel))}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField
            id={reasonId}
            label={t(REASON)}
            hint={t(REASON_HINT)}
            error={errors.reason === null ? null : t(errors.reason)}
          >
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
        </div>
        <SubmitButton label={RECORD} busyLabel={RECORDING} submission={state.submission} onAbandon={discard} />
        {state.submission.phase === "unknown" && <p className="import-hint">{t(DISCARD_HINT)}</p>}
      </form>
    </section>
  );
}
