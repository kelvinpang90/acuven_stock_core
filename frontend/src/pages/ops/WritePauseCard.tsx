// 连接页最下面的自动写平台一块（docs/ADMIN_FRONTEND.md 0.10 第 2.2 节“连接”一行、第 2.3 节按状态禁用，第 4.1–4.4 节；
// PLATFORM_CHANNELS 第 5 节）：没暂停写照常、只给暂停；已暂停写现在不往平台写库存，列出暂停时间、谁暂停的（为空写系统账号）
// 与原因，只给恢复。暂停与恢复都弹对话框填原因；恢复的对话框提醒先对账，给去对账。
// 自己读、自己重试：读失败不影响上面的连接卡片，也不写成照常。一个平台入口都没有时由连接页不显示这一块。
// 解析、给哪个按钮、正文、文字与回答的归类都在 api/writePause.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 Connections、ConnectionsPhone 最下面的一块与 ConnectionStates 里自动写平台、
// 暂停与恢复的几格；样式在 styles.css（沿用 sku-section、badge、conn-actions 与 confirm-dialog，另加 pause-）。

import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";

import { GO_RECONCILE, reconciliationsHref } from "../../api/platformChecks";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { REPLAYED_TEXT } from "../../api/stock";
import {
  ACTION_LABELS,
  ALREADY_DONE_NOTICE,
  PAUSED_NOTICE,
  PAUSE_DIALOG,
  PAUSE_DISCARD_HINT,
  RUNNING_TEXT,
  SYSTEM_ACCOUNT,
  WRITE_PAUSE_TITLE,
  abandonPause,
  closePauseDialog,
  editPauseReason,
  fetchWritePause,
  openPause,
  openPauseDialog,
  pauseAction,
  pauseAnswered,
  pauseBadge,
  pauseBusy,
  pauseReasonError,
  pauseUnknown,
  postWritePause,
  resendPause,
  startPause,
  type PauseAction,
  type PauseState,
  type PauseView,
  type WritePause,
} from "../../api/writePause";
import { Notice, TimeText } from "../../components/display";
import { ABANDON, FormField, RETRY_SAME, UNKNOWN_NOTICE } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import type { Answer } from "../../lib/request";
import { MYT_LABEL } from "../../lib/time";
import { navigateOnPlainClick } from "../catalog/SkuPage";

const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const SET_AT: Text = { zh: "暂停时间", en: "Paused at" };
const SET_BY: Text = { zh: "谁暂停的", en: "Paused by" };
const REASON: Text = { zh: "原因", en: "Reason" };
const REASON_HINT: Text = {
  zh: "必填，会写进记录。不写顾客姓名、电话、地址。",
  en: "Required. Saved in the log. Do not enter customer names, phone numbers or addresses.",
};
const DASH = "—";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 已暂停的三格：暂停时间、谁暂停的、原因。 */
function PausedFields({ pause }: { readonly pause: WritePause }) {
  const { t } = useLang();
  return (
    <dl className="pause-fields">
      <div>
        <dt>{pause.setAt === null ? t(SET_AT) : t(SET_AT) + t(MYT_LABEL)}</dt>
        <dd>{pause.setAt === null ? DASH : <TimeText value={pause.setAt} />}</dd>
      </div>
      <div>
        <dt>{t(SET_BY)}</dt>
        <dd>{pause.setActorRef === null ? t(SYSTEM_ACCOUNT) : <span className="import-code">{pause.setActorRef}</span>}</dd>
      </div>
      <div>
        <dt>{t(REASON)}</dt>
        <dd>{pause.setReason ?? DASH}</dd>
      </div>
    </dl>
  );
}

interface PauseDialogProps {
  readonly open: boolean;
  readonly action: PauseAction;
  readonly reason: string;
  readonly error: Text | null;
  /** 请求在路上：按钮都禁用、字段只读，按 Esc 也不关。 */
  readonly busy: boolean;
  readonly onReason: (reason: string) => void;
  readonly onConfirm: () => void;
  /** 点先不暂停、先不恢复或按 Esc。 */
  readonly onCancel: () => void;
  readonly onNavigate: (to: string) => void;
}

/** 暂停与恢复的对话框：正文只有原因；恢复另提醒先对账、给去对账（站内跳转）。 */
function PauseDialog({ open, action, reason, error, busy, onReason, onConfirm, onCancel, onNavigate }: PauseDialogProps) {
  const { t } = useLang();
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const titleId = `${id}-title`;
  const reasonId = `${id}-reason`;
  const text = PAUSE_DIALOG[action];
  const reconcileHref = reconciliationsHref();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="confirm-dialog"
      aria-labelledby={titleId}
      aria-busy={busy ? true : undefined}
      onCancel={(event) => {
        // 开关由这一块的状态决定。
        event.preventDefault();
        if (!busy) onCancel();
      }}
      onClose={(event) => {
        // 发送中浏览器仍把它关了：这一块还开着就再打开。
        const dialog = event.currentTarget;
        if (busy && open && !dialog.open) dialog.showModal();
      }}
    >
      <h2 id={titleId}>{t(text.title)}</h2>
      <div className="confirm-dialog-body pause-dialog-body">
        <p>{t(text.body)}</p>
        {text.reconcileLink && (
          <div className="mode-links">
            <a className="banner-link" href={reconcileHref} onClick={navigateOnPlainClick(reconcileHref, onNavigate)}>
              {t(GO_RECONCILE)}
            </a>
          </div>
        )}
        <FormField id={reasonId} label={t(REASON)} hint={t(REASON_HINT)} error={error === null ? null : t(error)}>
          {(control) => (
            <input
              {...control}
              type="text"
              value={reason}
              readOnly={busy}
              autoComplete="off"
              onChange={(event) => onReason(event.target.value)}
            />
          )}
        </FormField>
      </div>
      <div className="confirm-dialog-actions">
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>
          {t(text.cancel)}
        </button>
        <button
          type="button"
          className={text.danger ? "btn btn-danger" : "btn btn-primary"}
          disabled={busy}
          onClick={onConfirm}
        >
          {t(busy ? text.busy : text.confirm)}
        </button>
      </div>
    </dialog>
  );
}

export interface WritePauseCardProps {
  /** 站内跳转（恢复对话框里的去对账）。 */
  readonly onNavigate: (to: string) => void;
}

export function WritePauseCard({ onNavigate }: WritePauseCardProps) {
  const { t } = useLang();
  const id = useId();
  const [view, setView] = useState<PauseView>({ kind: "loading" });
  const [state, setState] = useState<PauseState>(() => openPause());
  const seq = useRef(1);
  const alive = useRef(true);

  function read(mine: number) {
    void fetchWritePause().then((result) => {
      // 卸载后、重读之后迟到的回答丢掉。
      if (alive.current && seq.current === mine) setView(result);
    });
  }

  const onOpen = useEffectEvent(() => {
    read(1);
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      // 在路上的请求不再处理，也不再同键重发。
      alive.current = false;
    };
  }, []);

  /** 重试：读取中，不留旧数据。 */
  function reload() {
    seq.current += 1;
    setView({ kind: "loading" });
    read(seq.current);
  }

  /** 写之后的重新读取：显示着的留着，读到就换上；读失败照样换成读失败与重试。 */
  function refresh() {
    seq.current += 1;
    read(seq.current);
  }

  /** 发出一次写请求；403 csrf_failed 按第 3.3 节重取令牌后同键重发一次。已卸载或要重载时为 null。 */
  async function call(send: () => Promise<Answer>): Promise<Answer | null> {
    let answer = await send();
    if (!alive.current) return null;
    if (sessionRejection(answer) === "csrf") {
      const recovery = await recoverFromCsrfFailed();
      if (recovery.kind === "switched") {
        // 别的标签页换了账号：不以另一个人的身份重发，重载、丢弃表单。
        window.location.reload();
        return null;
      }
      if (!alive.current) return null;
      if (recovery.kind === "resend") answer = await send();
      if (!alive.current) return null;
    }
    if (sessionRejection(answer) === "relogin") requestRelogin();
    return answer;
  }

  async function sendPause(from: PauseState) {
    let current = from;
    setState(current);
    for (;;) {
      const sent = current.sent;
      if (sent === null) return;
      const key = current.submission.key;
      const answer = await call(() => postWritePause(sent, key));
      if (answer === null) return;
      const result = pauseAnswered(current, answer);
      current = result.state;
      setState(current);
      if (current.submission.phase === "waiting") {
        await delay((current.submission.retryAfterSeconds ?? 1) * 1000);
        if (!alive.current) return;
        current = resendPause(current);
        setState(current);
        continue;
      }
      if (result.pause !== null) {
        // 换上回答里的状态；之前排着的读取不再用。
        seq.current += 1;
        setView({ kind: "ok", pause: result.pause });
      }
      if (result.refresh) refresh();
      return;
    }
  }

  function confirm() {
    const start = startPause(state);
    if (start.kind === "blocked") return;
    if (start.kind === "invalid") {
      setState(start.state);
      return;
    }
    void sendPause(start.state);
  }

  function discard() {
    // 放弃：解锁、换新键，填的原因留着；重新读取，先看状态变了没有。
    setState((current) => abandonPause(current));
    refresh();
  }

  const titleId = `${id}-title`;
  const action = pauseAction(view);
  const busy = pauseBusy(state);
  const unknown = pauseUnknown(state);
  const outcome = state.outcome;

  let body: ReactNode;
  switch (view.kind) {
    case "loading":
      body = (
        <div className="pause-loading" role="status">
          {t(LOADING)}
        </div>
      );
      break;
    case "failed":
      body = (
        <Notice kind="error" title={t(view.text)} requestId={view.requestId} action={{ label: t(RETRY), onClick: reload }} />
      );
      break;
    case "ok":
      body = view.pause.paused ? (
        <>
          <Notice kind="warning" title={t(PAUSED_NOTICE.title)} detail={t(PAUSED_NOTICE.detail)} />
          <PausedFields pause={view.pause} />
        </>
      ) : (
        <p className="pause-text">{t(RUNNING_TEXT)}</p>
      );
      break;
  }

  const badge = view.kind === "ok" ? pauseBadge(view.pause) : null;

  return (
    <section className="sku-section pause-card" aria-labelledby={titleId}>
      <div className="sku-section-head">
        <h2 id={titleId}>{t(WRITE_PAUSE_TITLE)}</h2>
        {badge !== null && <span className={`badge badge-${badge.tone}`}>{t(badge.text)}</span>}
      </div>
      {outcome.kind === "done" && outcome.replayed && <Notice kind="info" title={t(REPLAYED_TEXT)} />}
      {outcome.kind === "alreadyDone" && (
        <Notice
          kind="info"
          title={t(ALREADY_DONE_NOTICE[outcome.action].title)}
          detail={t(ALREADY_DONE_NOTICE[outcome.action].detail)}
        />
      )}
      {outcome.kind === "rejected" && (
        <Notice
          kind="error"
          title={t(outcome.title)}
          detail={outcome.detail === null ? undefined : t(outcome.detail)}
          requestId={outcome.requestId}
        />
      )}
      {unknown && (
        <Notice
          kind="warning"
          title={t(UNKNOWN_NOTICE.title)}
          detail={t(UNKNOWN_NOTICE.detail)}
          requestId={state.submission.last?.requestId ?? null}
        />
      )}
      {body}
      {unknown ? (
        <div className="conn-actions">
          <button type="button" className="btn btn-primary" onClick={confirm}>
            {t(RETRY_SAME)}
          </button>
          <button type="button" className="btn" onClick={discard}>
            {t(ABANDON)}
          </button>
        </div>
      ) : (
        action !== null && (
          <div className="conn-actions">
            <button
              type="button"
              className={action === "resume" ? "btn btn-primary" : "btn"}
              disabled={busy}
              onClick={() => setState((current) => openPauseDialog(current, action))}
            >
              {t(ACTION_LABELS[action])}
            </button>
          </div>
        )
      )}
      {unknown && <p className="conn-hint">{t(PAUSE_DISCARD_HINT)}</p>}
      <PauseDialog
        open={state.dialogOpen}
        action={state.action}
        reason={state.reason}
        error={pauseReasonError(state)}
        busy={busy}
        onReason={(reason) => setState((current) => editPauseReason(current, reason))}
        onConfirm={confirm}
        onCancel={() => setState((current) => closePauseDialog(current))}
        onNavigate={onNavigate}
      />
    </section>
  );
}
