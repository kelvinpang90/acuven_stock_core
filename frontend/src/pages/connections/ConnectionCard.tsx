// 连接页上一个平台入口的卡片（docs/ADMIN_FRONTEND.md 第 2.2 节“连接”一行，第 4.1、4.2、4.3、4.4 节）：平台、模式、连接状态、
// 店铺编号、上次切换模式、授权到期、最近从平台读到、五项权限；去授权或重新授权（成功后整页跳到服务端给的同源路径），
// 断开（对话框里写后果、填原因），切到自动模式或切到人工模式（按现在的模式二选一，对话框在 ModeDialog.tsx；
// 成功的提示由连接页写在卡片上面）。三样提交都只在这一张卡片里，另一张照常。
// 显示什么、给哪几个按钮、检查、正文与回答的归类都在 api/connections.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 Connections、ConnectionsPhone 与 ConnectionStates 里授权、断开、失效、停用、
// 切换与切换被拒的几格；样式在 styles.css。

import { useEffect, useId, useRef, useState } from "react";

import {
  ALREADY_DISCONNECTED,
  AUTHORIZE_LABELS,
  CAPABILITY_LABELS,
  DISCARD_HINT,
  INACTIVE_NOTICE,
  INBOX_OLDEST,
  MODE_LABELS,
  abandonUnknown,
  authorizeAnswered,
  capabilityRows,
  cardActions,
  cardBusy,
  cardDisplay,
  closeDisconnect,
  closeModeDialog,
  disconnectAnswered,
  disconnectDialogText,
  editModeReason,
  editReason,
  inboxCountText,
  modeAction,
  modeAnswered,
  modeDialogText,
  modeErrors,
  openCard,
  openDisconnect,
  openModeDialog,
  postAuthorize,
  postDisconnect,
  postMode,
  reasonError,
  resendAuthorize,
  resendDisconnect,
  resendMode,
  startAuthorize,
  startDisconnect,
  startMode,
  toggleCheck,
  unknownAction,
  type Badge,
  type CapabilityRow,
  type CardOutcome,
  type CardState,
  type Connection,
  type ModeSwitched,
} from "../../api/connections";
import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import { REPLAYED_TEXT } from "../../api/stock";
import { Notice, TimeText, requestIdText } from "../../components/display";
import { ABANDON, ConfirmDialog, FormField, RETRY_SAME, UNKNOWN_NOTICE, submitButtonView } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import type { Answer } from "../../lib/request";
import { MYT_LABEL } from "../../lib/time";
import { ModeDialog } from "./ModeDialog";

const SHOP_ID: Text = { zh: "店铺编号", en: "Shop ID" };
const MODE_CHANGED: Text = { zh: "上次切换模式", en: "Mode last changed" };
const EXPIRES: Text = { zh: "授权到期", en: "Authorization expires" };
const LAST_SYNCED: Text = { zh: "最近从平台读到", en: "Last read from platform" };
const CAPABILITIES: Text = { zh: "平台给了哪些权限", en: "Permissions from the platform" };
const AUTHORIZING: Text = { zh: "正在发起授权…", en: "Starting authorization…" };
const DISCONNECT: Text = { zh: "断开", en: "Disconnect" };
const REASON: Text = { zh: "原因", en: "Reason" };
const REASON_HINT: Text = {
  zh: "必填，会写进记录。不写顾客姓名、电话、地址。",
  en: "Required. Saved in the log. Do not enter customer names, phone numbers or addresses.",
};
const KEEP_CONNECTED: Text = { zh: "先不断开", en: "Keep connected" };
const CONFIRM_DISCONNECT: Text = { zh: "确认断开", en: "Disconnect" };
const DISCONNECTING: Text = { zh: "正在断开…", en: "Disconnecting…" };
const DASH = "—";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function BadgeTag({ badge }: { readonly badge: Badge }) {
  const { t } = useLang();
  return <span className={`badge badge-${badge.tone}`}>{t(badge.text)}</span>;
}

function CapabilityItem({ row }: { readonly row: CapabilityRow }) {
  const { t } = useLang();
  const tone = row.value.tone;
  return (
    <li className="conn-cap">
      <span>{t(CAPABILITY_LABELS[row.key])}</span>
      {tone === null ? (
        <span className="conn-cap-plain">{t(row.value.text)}</span>
      ) : (
        <span className={`badge badge-${tone}`}>{t(row.value.text)}</span>
      )}
    </li>
  );
}

type ModeRejectedOutcome = Extract<CardOutcome, { kind: "modeRejected" }>;

/** 切换被拒：人工核对的两种右边给去人工核对（整页跳，不开新窗口）。 */
function ModeRejectedNotice({ outcome }: { readonly outcome: ModeRejectedOutcome }) {
  const { t } = useLang();
  const detail = outcome.detail === null ? undefined : t(outcome.detail);
  if (outcome.link === null) {
    return <Notice kind={outcome.tone} title={t(outcome.title)} detail={detail} requestId={outcome.requestId} />;
  }
  return (
    <div className={`notice notice-${outcome.tone}`} role={outcome.tone === "error" ? "alert" : "status"}>
      <div className="notice-body">
        <div className="notice-title">{t(outcome.title)}</div>
        {detail !== undefined && <div>{detail}</div>}
        {outcome.requestId !== null && <div className="notice-request">{t(requestIdText(outcome.requestId))}</div>}
      </div>
      <a className="banner-link" href={outcome.link.href}>
        {t(outcome.link.label)}
      </a>
    </div>
  );
}

/** 一格时间：有值时字段名后写（UTC+8），没有写减号。 */
function TimeField({ label, value }: { readonly label: Text; readonly value: string | null }) {
  const { t } = useLang();
  return (
    <div>
      <dt>{value === null ? t(label) : t(label) + t(MYT_LABEL)}</dt>
      <dd>{value === null ? DASH : <TimeText value={value} />}</dd>
    </div>
  );
}

export interface ConnectionCardProps {
  readonly connection: Connection;
  /** 断开成功：用回答里的连接换掉这一张卡片。 */
  readonly onReplace: (connection: Connection) => void;
  /** 切换模式成功：页面把提示写在卡片上面。 */
  readonly onSwitched: (switched: ModeSwitched) => void;
  /** 重新读取整个列表（已经断开、入口刚停用、连接刚变了、放弃之后）；这张卡片的状态留着。 */
  readonly onRefresh: () => void;
}

export function ConnectionCard({ connection, onReplace, onSwitched, onRefresh }: ConnectionCardProps) {
  const { t } = useLang();
  const id = useId();
  const [card, setCard] = useState<CardState>(() => openCard());
  const alive = useRef(true);
  const channelId = connection.channelId;

  useEffect(() => {
    alive.current = true;
    return () => {
      // 在路上的请求不再处理，也不再同键重发。
      alive.current = false;
    };
  }, []);

  /** 发出一次写请求；403 csrf_failed 按第 3.3 节重取令牌后同键重发一次。页面已卸载或要重载时为 null。 */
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

  async function sendAuthorize(from: CardState) {
    let current = from;
    setCard(current);
    for (;;) {
      const key = current.authorize.key;
      const answer = await call(() => postAuthorize(channelId, key));
      if (answer === null) return;
      const result = authorizeAnswered(current, answer, window.location.origin);
      current = result.state;
      setCard(current);
      if (current.authorize.phase === "waiting") {
        await delay((current.authorize.retryAfterSeconds ?? 1) * 1000);
        if (!alive.current) return;
        current = resendAuthorize(current);
        setCard(current);
        continue;
      }
      // 只往检查过的同源路径整页跳；别的当作页面缺陷，不跳。
      if (result.redirect !== null) window.location.assign(result.redirect);
      if (result.refresh) onRefresh();
      return;
    }
  }

  async function sendDisconnect(from: CardState) {
    let current = from;
    setCard(current);
    for (;;) {
      const body = current.sentBody;
      if (body === null) return;
      const key = current.disconnect.key;
      const answer = await call(() => postDisconnect(channelId, body, key));
      if (answer === null) return;
      const result = disconnectAnswered(current, answer, connection.mode);
      current = result.state;
      setCard(current);
      if (current.disconnect.phase === "waiting") {
        await delay((current.disconnect.retryAfterSeconds ?? 1) * 1000);
        if (!alive.current) return;
        current = resendDisconnect(current);
        setCard(current);
        continue;
      }
      if (result.connection !== null) onReplace(result.connection);
      if (result.refresh) onRefresh();
      return;
    }
  }

  async function sendMode(from: CardState) {
    let current = from;
    setCard(current);
    for (;;) {
      const body = current.modeSentBody;
      if (body === null) return;
      const key = current.mode.key;
      const answer = await call(() => postMode(channelId, body, key));
      if (answer === null) return;
      const result = modeAnswered(current, answer, connection);
      current = result.state;
      setCard(current);
      if (current.mode.phase === "waiting") {
        await delay((current.mode.retryAfterSeconds ?? 1) * 1000);
        if (!alive.current) return;
        current = resendMode(current);
        setCard(current);
        continue;
      }
      if (result.switched !== null) onSwitched(result.switched);
      if (result.connection !== null) onReplace(result.connection);
      if (result.refresh) onRefresh();
      return;
    }
  }

  function confirmMode() {
    const start = startMode(card);
    if (start.kind === "blocked") return;
    if (start.kind === "invalid") {
      setCard(start.state);
      return;
    }
    void sendMode(start.state);
  }

  function authorize() {
    const start = startAuthorize(card);
    if (start.kind === "send") void sendAuthorize(start.state);
  }

  function confirmDisconnect() {
    const start = startDisconnect(card);
    if (start.kind === "blocked") return;
    if (start.kind === "invalid") {
      setCard(start.state);
      return;
    }
    void sendDisconnect(start.state);
  }

  function discard() {
    // 放弃：解锁、换新键，填的原因与勾选留着；重新读取，先看这张卡片变了没有。
    setCard((current) => abandonUnknown(current));
    onRefresh();
  }

  const display = cardDisplay(connection);
  const actions = cardActions(connection);
  const busy = cardBusy(card);
  const unknown = unknownAction(card);
  const outcome = card.outcome;
  const dialog = disconnectDialogText(connection);
  const titleId = `${id}-title`;
  const reasonId = `${id}-reason`;
  const fieldError = reasonError(card);
  const authorizeView = submitButtonView({
    phase: card.authorize.phase,
    label: AUTHORIZE_LABELS[actions.authorize],
    busyLabel: AUTHORIZING,
  });
  const disconnecting = card.disconnect.phase === "submitting" || card.disconnect.phase === "waiting";
  const switching = card.mode.phase === "submitting" || card.mode.phase === "waiting";
  const unknownSubmission = unknown === null ? null : card[unknown];
  const retry = unknown === "authorize" ? authorize : unknown === "disconnect" ? confirmDisconnect : confirmMode;
  const switchAction = modeAction(connection);

  return (
    <section className="sku-section conn-card" aria-labelledby={titleId}>
      <div className="sku-section-head">
        <h2 id={titleId}>{t(display.name)}</h2>
        <span className="conn-badges">
          <BadgeTag badge={display.mode} />
          <BadgeTag badge={display.status} />
        </span>
      </div>
      {display.inactive && <Notice kind="info" title={t(INACTIVE_NOTICE.title)} detail={t(INACTIVE_NOTICE.detail)} />}
      {display.authProblem !== null && (
        <Notice kind="error" title={t(display.authProblem.title)} detail={t(display.authProblem.detail)} />
      )}
      {outcome.kind === "disconnected" && (
        <>
          <Notice kind="warning" title={t(outcome.notice.title)} detail={t(outcome.notice.detail)} />
          {outcome.replayed && <Notice kind="info" title={t(REPLAYED_TEXT)} />}
        </>
      )}
      {outcome.kind === "alreadyDisconnected" && (
        <Notice kind="info" title={t(ALREADY_DISCONNECTED.title)} detail={t(ALREADY_DISCONNECTED.detail)} />
      )}
      {outcome.kind === "rejected" && (
        <Notice
          kind="error"
          title={t(outcome.title)}
          detail={outcome.detail === null ? undefined : t(outcome.detail)}
          requestId={outcome.requestId}
        />
      )}
      {outcome.kind === "modeRejected" && <ModeRejectedNotice outcome={outcome} />}
      {unknownSubmission !== null && (
        <Notice
          kind="warning"
          title={t(UNKNOWN_NOTICE.title)}
          detail={t(UNKNOWN_NOTICE.detail)}
          requestId={unknownSubmission.last?.requestId ?? null}
        />
      )}
      {display.inbox !== null && (
        <div className="conn-inbox">
          {t(inboxCountText(display.inbox.count))}
          {display.inbox.oldest !== null && (
            <>
              {t(INBOX_OLDEST)}
              <TimeText value={display.inbox.oldest} />
              {t(MYT_LABEL)}
            </>
          )}
        </div>
      )}
      <dl className="conn-fields">
        <div>
          <dt>{t(SHOP_ID)}</dt>
          <dd>{connection.platformShopId}</dd>
        </div>
        <TimeField label={MODE_CHANGED} value={connection.modeChangedAt} />
        <TimeField label={EXPIRES} value={connection.refreshExpiresAt} />
        <TimeField label={LAST_SYNCED} value={connection.lastSyncedAt} />
      </dl>
      <div className="conn-caps">
        <b>{t(CAPABILITIES)}</b>
        <ul className="conn-cap-list">
          {capabilityRows(connection).map((row) => (
            <CapabilityItem key={row.key} row={row} />
          ))}
        </ul>
      </div>
      <div className="conn-actions">
        {unknown !== null ? (
          <>
            <button type="button" className="btn btn-primary" onClick={retry}>
              {t(RETRY_SAME)}
            </button>
            <button type="button" className="btn" onClick={discard}>
              {t(ABANDON)}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={actions.authorizePrimary ? "btn btn-primary" : "btn"}
              disabled={!actions.authorizeEnabled || busy}
              onClick={authorize}
            >
              {t(authorizeView.label)}
            </button>
            <button
              type="button"
              className="btn"
              disabled={!switchAction.enabled || busy}
              onClick={() => setCard((current) => openModeDialog(current, switchAction.target))}
            >
              {t(MODE_LABELS[switchAction.target])}
            </button>
            {actions.disconnect && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => setCard((current) => openDisconnect(current))}
              >
                {t(DISCONNECT)}
              </button>
            )}
          </>
        )}
      </div>
      {unknown !== null && <p className="conn-hint">{t(DISCARD_HINT)}</p>}
      <ConfirmDialog
        open={card.dialogOpen}
        title={t(dialog.title)}
        busy={disconnecting}
        body={
          <div className="conn-dialog">
            <p>{t(dialog.body)}</p>
            <ul className="conn-dialog-points">
              {dialog.points.map((point) => (
                <li key={point.en}>{t(point)}</li>
              ))}
            </ul>
            <FormField id={reasonId} label={t(REASON)} hint={t(REASON_HINT)} error={fieldError === null ? null : t(fieldError)}>
              {(control) => (
                <input
                  {...control}
                  type="text"
                  value={card.reason}
                  readOnly={disconnecting}
                  autoComplete="off"
                  onChange={(event) => {
                    const reason = event.target.value;
                    setCard((current) => editReason(current, reason));
                  }}
                />
              )}
            </FormField>
          </div>
        }
        confirmLabel={t(disconnecting ? DISCONNECTING : CONFIRM_DISCONNECT)}
        cancelLabel={t(KEEP_CONNECTED)}
        onConfirm={confirmDisconnect}
        onCancel={() => setCard((current) => closeDisconnect(current))}
      />
      <ModeDialog
        open={card.modeDialogOpen}
        target={card.modeTarget}
        text={modeDialogText(connection, card.modeTarget)}
        checks={card.modeChecks}
        reason={card.modeReason}
        errors={modeErrors(card)}
        busy={switching}
        onToggle={(key, checked) => setCard((current) => toggleCheck(current, key, checked))}
        onReason={(reason) => setCard((current) => editModeReason(current, reason))}
        onConfirm={confirmMode}
        onCancel={() => setCard((current) => closeModeDialog(current))}
      />
    </section>
  );
}
