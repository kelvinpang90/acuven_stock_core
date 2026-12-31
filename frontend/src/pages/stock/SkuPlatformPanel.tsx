// 配额页“两个平台现在的情况”（docs/ADMIN_FRONTEND.md 0.10 第 2.2 节“SKU 详情与配额”一行，第 4.1–4.4 节；契约 §3.2）：
// 改配额与平台商品之间，每个平台入口一栏。人工模式写配额、上次确认与人工模式不读，待生效时确认已生效；自动模式写配额、
// 最近写过去与最近读到；待核对时解除（弹对话框填原因）。两个平台各自一个提交键状态机，互不影响；提交成功与认得的被拒之后
// 由页面重读这个 SKU（不冲掉改配额表单里没保存的内容）。改配额在路上或结果未知时这里的按钮不能点，反过来由页面挡。
// 显示什么、给哪个按钮、正文与回答的归类都在 api/skuPlatform.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 SkuPlatform、SkuPlatformPhone 与 OpsStates 里解除待核对、确认已生效、
// 最近写过去的五种结果、还没有写过与已经确认过的几格；样式在 styles.css（plat-，提示条、标记与对话框沿用已有的）。

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import { recoverFromCsrfFailed, requestRelogin, sessionRejection } from "../../api/session";
import {
  ALL_TIMES_MYT,
  AWAITING_TITLE,
  CONFIRMING,
  CONFIRM_BUTTON,
  CONFIRM_LABEL,
  DIFFERS_FROM_QUOTA,
  FIGURE_NAMES,
  HOLD_TITLE,
  MANUAL_NOT_READ,
  NEVER_CONFIRMED,
  NEVER_READ,
  NEVER_SENT,
  NO_PLATFORM_OPS,
  OP_DISCARD_HINT,
  PANEL_TITLE,
  RELEASE_BUTTON,
  abandonOp,
  awaitingText,
  cardView,
  channelOps,
  closeRelease,
  confirmHint,
  editQuantity,
  editReason,
  opAnswered,
  opBusy,
  opUnknown,
  openRelease,
  platformAnsweredText,
  platformOpsLocked,
  postPlatformOp,
  quantityError,
  quantityInput,
  releaseDialogText,
  releaseReasonError,
  resendOp,
  retryOp,
  startConfirm,
  startRelease,
  withChannelOps,
  type CardView,
  type ChannelOps,
  type ConfirmRequest,
  type OpNotice,
  type OpStart,
  type PlatformOps,
  type ReleaseRequest,
} from "../../api/skuPlatform";
import { REPLAYED_TEXT, type SkuAllocation } from "../../api/stock";
import { Notice, Qty, TimeText } from "../../components/display";
import { ABANDON, FormField, RETRY_SAME, UNKNOWN_NOTICE } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import type { Answer } from "../../lib/request";
import { isLocked } from "../../lib/submission";

const DASH = "—";
const REASON: Text = { zh: "原因", en: "Reason" };
const REASON_HINT: Text = {
  zh: "必填，会写进记录。不写顾客姓名、电话、地址。",
  en: "Required. Saved in the log. Do not enter customer names, phone numbers or addresses.",
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// --- 两个平台各自的提交：状态放在页面上，读这个 SKU 失败时这一块不显示，提交照样处理完 ---

export interface PlatformOpsHandle {
  readonly ops: PlatformOps;
  /** 有一个平台的提交在路上或结果未知：改配额不能提交。 */
  readonly locked: boolean;
  readonly editQuantity: (channelId: string, raw: string) => void;
  readonly editReason: (channelId: string, reason: string) => void;
  readonly openRelease: (channelId: string) => void;
  readonly closeRelease: (channelId: string) => void;
  readonly confirm: (request: ConfirmRequest) => void;
  readonly release: (request: ReleaseRequest) => void;
  readonly retry: (channelId: string) => void;
  readonly discard: (channelId: string) => void;
}

/** 页面调用：`onReread` 重读这个 SKU（合并改配额的表单）。 */
export function usePlatformOps(onReread: () => void): PlatformOpsHandle {
  const [ops, setOps] = useState<PlatformOps>(NO_PLATFORM_OPS);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      // 在路上的请求不再处理，也不再同键重发。
      alive.current = false;
    };
  }, []);

  function put(channelId: string, state: ChannelOps) {
    setOps((all) => withChannelOps(all, channelId, state));
  }

  function change(channelId: string, next: (state: ChannelOps) => ChannelOps) {
    setOps((all) => withChannelOps(all, channelId, next(channelOps(all, channelId))));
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

  async function run(channelId: string, from: ChannelOps) {
    let current = from;
    put(channelId, current);
    for (;;) {
      const sent = current.sent;
      if (sent === null) return;
      const key = current.submission.key;
      const answer = await call(() => postPlatformOp(sent, key));
      if (answer === null) return;
      const result = opAnswered(current, answer);
      current = result.state;
      put(channelId, current);
      if (current.submission.phase === "waiting") {
        await delay((current.submission.retryAfterSeconds ?? 1) * 1000);
        if (!alive.current) return;
        current = resendOp(current);
        put(channelId, current);
        continue;
      }
      if (result.reread) onReread();
      return;
    }
  }

  function start(channelId: string, result: OpStart) {
    if (result.kind === "blocked") return;
    if (result.kind === "invalid") {
      put(channelId, result.state);
      return;
    }
    void run(channelId, result.state);
  }

  return {
    ops,
    locked: platformOpsLocked(ops),
    editQuantity: (channelId, raw) => change(channelId, (state) => editQuantity(state, raw)),
    editReason: (channelId, reason) => change(channelId, (state) => editReason(state, reason)),
    openRelease: (channelId) => change(channelId, (state) => openRelease(state)),
    closeRelease: (channelId) => change(channelId, (state) => closeRelease(state)),
    confirm: (request) => start(request.channelId, startConfirm(channelOps(ops, request.channelId), request)),
    release: (request) => start(request.channelId, startRelease(channelOps(ops, request.channelId), request)),
    retry: (channelId) => start(channelId, retryOp(channelOps(ops, channelId))),
    discard: (channelId) => {
      // 放弃：解锁、换新键，填的留着；重新读取，先看情况变了没有。
      change(channelId, (state) => abandonOp(state));
      onReread();
    },
  };
}

// --- 一栏 ---

interface FigureProps {
  readonly name: Text;
  readonly value: ReactNode;
  /** 数下面一行（时间或说明）；没有为 null。 */
  readonly sub: ReactNode;
  /** 再下面的标记。 */
  readonly children?: ReactNode;
}

function Figure({ name, value, sub, children }: FigureProps) {
  const { t } = useLang();
  return (
    <div className="plat-figure">
      <div className="plat-figure-name">{t(name)}</div>
      <div className="plat-figure-value">{value}</div>
      {sub !== null && <div className="plat-figure-sub">{sub}</div>}
      {children}
    </div>
  );
}

/** 配额，加上次确认与人工模式不读，或最近写过去与最近读到。 */
function Figures({ view }: { readonly view: CardView }) {
  const { t } = useLang();
  const body = view.body;
  return (
    <div className="plat-figures">
      <Figure name={FIGURE_NAMES.quota} value={<Qty value={view.quota} />} sub={null} />
      {body.kind === "manual" && (
        <>
          <Figure
            name={FIGURE_NAMES.confirmed}
            value={body.confirmedQuantity === null ? DASH : <Qty value={body.confirmedQuantity} />}
            sub={body.confirmedAt === null ? t(NEVER_CONFIRMED) : <TimeText value={body.confirmedAt} />}
          />
          <Figure name={FIGURE_NAMES.read} value={DASH} sub={t(MANUAL_NOT_READ)} />
        </>
      )}
      {body.kind === "auto" && (
        <>
          <Figure
            name={FIGURE_NAMES.published}
            value={body.publish === null ? DASH : <Qty value={body.publish.target} />}
            sub={body.publish === null ? t(NEVER_SENT) : <TimeText value={body.publish.at} />}
          >
            {body.publish !== null && (
              <>
                {body.publish.answered !== null && (
                  <div className="plat-figure-sub">{t(platformAnsweredText(body.publish.answered))}</div>
                )}
                <div className="plat-figure-badge">
                  <span className={`badge badge-${body.publish.result.tone}`}>{t(body.publish.result.text)}</span>
                </div>
              </>
            )}
          </Figure>
          <Figure
            name={FIGURE_NAMES.read}
            value={
              body.read === null || body.read.quantity === null ? (
                DASH
              ) : (
                <span className={body.read.differs ? "plat-differs" : undefined}>
                  <Qty value={body.read.quantity} />
                </span>
              )
            }
            sub={body.read === null ? t(NEVER_READ) : <TimeText value={body.read.at} />}
          >
            {body.read?.differs === true && (
              <div className="plat-figure-badge">
                <span className="badge badge-error">{t(DIFFERS_FROM_QUOTA)}</span>
              </div>
            )}
          </Figure>
        </>
      )}
    </div>
  );
}

function OpNoticeView({ notice }: { readonly notice: OpNotice }) {
  const { t } = useLang();
  return (
    <div className="plat-notices">
      <Notice
        kind={notice.tone}
        title={t(notice.title)}
        detail={notice.detail === null ? undefined : t(notice.detail)}
        requestId={notice.requestId}
      />
      {notice.replayed && <Notice kind="info" title={t(REPLAYED_TEXT)} />}
    </div>
  );
}

interface ConfirmFormProps {
  readonly request: ConfirmRequest;
  readonly state: ChannelOps;
  readonly disabled: boolean;
  readonly handle: PlatformOpsHandle;
}

/** 人工模式待生效：卖家后台现在是多少，缺省是现在的配额。 */
function ConfirmForm({ request, state, disabled, handle }: ConfirmFormProps) {
  const { t } = useLang();
  const id = useId();
  const inputId = `${id}-quantity`;
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const quota = request.quota;
  const error = quantityError(state, quota);
  const busy = opBusy(state) && state.action === "confirm";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!disabled) handle.confirm(request);
  }

  return (
    <form className="plat-confirm" noValidate onSubmit={submit}>
      <div className="plat-confirm-row">
        <div className="field plat-confirm-field">
          <label htmlFor={inputId}>{t(CONFIRM_LABEL)}</label>
          <input
            id={inputId}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={quantityInput(state, quota)}
            readOnly={isLocked(state.submission)}
            aria-invalid={error !== null ? true : undefined}
            aria-describedby={error !== null ? `${errorId} ${hintId}` : hintId}
            onChange={(event) => handle.editQuantity(request.channelId, event.target.value)}
          />
        </div>
        <button type="submit" className="btn btn-primary plat-confirm-button" disabled={disabled}>
          {t(busy ? CONFIRMING : CONFIRM_BUTTON)}
        </button>
      </div>
      {error !== null && (
        <div id={errorId} className="field-error">
          {t(error)}
        </div>
      )}
      <div id={hintId} className="field-hint">
        {t(confirmHint(quota))}
      </div>
    </form>
  );
}

interface ReleaseDialogProps {
  readonly request: ReleaseRequest;
  readonly state: ChannelOps;
  readonly handle: PlatformOpsHandle;
}

/** 解除待核对的对话框：写解除之后会怎样，填原因。 */
function ReleaseDialog({ request, state, handle }: ReleaseDialogProps) {
  const { t } = useLang();
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const titleId = `${id}-title`;
  const reasonId = `${id}-reason`;
  const open = state.dialogOpen;
  const busy = opBusy(state);
  const text = releaseDialogText(request);
  const error = releaseReasonError(state);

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
        // 开关由这一栏的状态决定。
        event.preventDefault();
        if (!busy) handle.closeRelease(request.channelId);
      }}
      onClose={(event) => {
        // 发送中浏览器仍把它关了：这一栏还开着就再打开。
        const dialog = event.currentTarget;
        if (busy && open && !dialog.open) dialog.showModal();
      }}
    >
      <h2 id={titleId}>{t(text.title)}</h2>
      <div className="confirm-dialog-body pause-dialog-body">
        <p>{t(text.body)}</p>
        <FormField id={reasonId} label={t(REASON)} hint={t(REASON_HINT)} error={error === null ? null : t(error)}>
          {(control) => (
            <input
              {...control}
              type="text"
              value={state.reason}
              readOnly={busy}
              autoComplete="off"
              onChange={(event) => handle.editReason(request.channelId, event.target.value)}
            />
          )}
        </FormField>
      </div>
      <div className="confirm-dialog-actions">
        <button type="button" className="btn" disabled={busy} onClick={() => handle.closeRelease(request.channelId)}>
          {t(text.cancel)}
        </button>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => handle.release(request)}>
          {t(busy ? text.busy : text.confirm)}
        </button>
      </div>
    </dialog>
  );
}

interface PlatformCardProps {
  readonly view: CardView;
  readonly state: ChannelOps;
  readonly blocked: boolean;
  readonly handle: PlatformOpsHandle;
}

function PlatformCard({ view, state, blocked, handle }: PlatformCardProps) {
  const { t } = useLang();
  const id = useId();
  const titleId = `${id}-title`;
  const unknown = opUnknown(state);
  // 自己的提交在路上或结果未知，或改配额那边挡着：确认与解除都不能点。
  const disabled = blocked || isLocked(state.submission);

  return (
    <section className="plat-card" aria-labelledby={titleId}>
      <div className="plat-card-head">
        <h3 id={titleId}>
          {t(view.name)}
          <span className="plat-mode"> {t(view.mode)}</span>
        </h3>
        {view.badges.length > 0 && (
          <span className="plat-badges">
            {view.badges.map((badge) => (
              <span key={badge.text.en} className={`badge badge-${badge.tone}`}>
                {t(badge.text)}
              </span>
            ))}
          </span>
        )}
      </div>
      <Figures view={view} />
      {view.confirm !== null && (
        <>
          <Notice kind="warning" title={t(AWAITING_TITLE)} detail={t(awaitingText(view.confirm.quota))} />
          <ConfirmForm request={view.confirm} state={state} disabled={disabled} handle={handle} />
        </>
      )}
      {view.hold !== null && <Notice kind="error" title={t(HOLD_TITLE)} detail={t(view.hold)} />}
      {view.release !== null && !unknown && (
        <div className="conn-actions">
          <button type="button" className="btn" disabled={disabled} onClick={() => handle.openRelease(view.channelId)}>
            {t(RELEASE_BUTTON)}
          </button>
        </div>
      )}
      {state.notice !== null && <OpNoticeView notice={state.notice} />}
      {unknown && (
        <>
          <Notice
            kind="warning"
            title={t(UNKNOWN_NOTICE.title)}
            detail={t(UNKNOWN_NOTICE.detail)}
            requestId={state.submission.last?.requestId ?? null}
          />
          <div className="conn-actions">
            <button type="button" className="btn btn-primary" onClick={() => handle.retry(view.channelId)}>
              {t(RETRY_SAME)}
            </button>
            <button type="button" className="btn" onClick={() => handle.discard(view.channelId)}>
              {t(ABANDON)}
            </button>
          </div>
          <p className="conn-hint">{t(OP_DISCARD_HINT)}</p>
        </>
      )}
      {view.release !== null && <ReleaseDialog request={view.release} state={state} handle={handle} />}
    </section>
  );
}

// --- 这一块 ---

export interface SkuPlatformPanelProps {
  readonly sku: SkuAllocation;
  readonly handle: PlatformOpsHandle;
  /** 改配额在路上或结果未知，或正在读这个 SKU：这里的按钮不能点。 */
  readonly blocked: boolean;
}

export function SkuPlatformPanel({ sku, handle, blocked }: SkuPlatformPanelProps) {
  const { t } = useLang();
  const id = useId();
  const titleId = `${id}-title`;
  if (sku.columns.length === 0) return null;
  return (
    <section className="sku-section" aria-labelledby={titleId}>
      <div className="sku-section-head">
        <h2 id={titleId}>{t(PANEL_TITLE)}</h2>
        <span className="plat-note">{t(ALL_TIMES_MYT)}</span>
      </div>
      <div className="plat-cards">
        {sku.row.channels.map((cell, i) => {
          const column = sku.columns[i];
          if (column === undefined) return null;
          return (
            <PlatformCard
              key={cell.channelId}
              view={cardView(column, cell, sku.row.skuId)}
              state={channelOps(handle.ops, cell.channelId)}
              blocked={blocked}
              handle={handle}
            />
          );
        })}
      </div>
    </section>
  );
}
