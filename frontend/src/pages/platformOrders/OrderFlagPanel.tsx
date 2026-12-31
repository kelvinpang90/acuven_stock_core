// 已确认且有标记的平台订单上面的这张单有个标记一块，与清除标记、记已知差异共用的对话框和结果（docs/ADMIN_FRONTEND.md 0.10
// 第 2.2 节“平台订单与待处理”一行，第 4.3 节；契约 §5.10 第 6 步）：标记名称与原码、下一步（defect 写把订单号发给开发；
// 经过里有能改正的事件时写先核对、点那一条的改正、都处理好了再清除标记，CORE-TASK-186，外观照 docs/design/
// admin-amend-models-ops/ 的 OrderAmend、OrderAmendPhone）、清除标记。两种操作都先弹对话框填原因或说明；一个在路上或结果未知时这张订单别的写操作都不能点，结果未知给用同一提交重试
// 与放弃这次提交。给不给按钮、文字与提交的状态都在 api/orderOps.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 OrderFlag、OrderFlagPhone 的这张单有个标记，与 OpsStates 里清除标记与记已知差异
// 的几格；样式在 styles.css（沿用 sku-section、notice、confirm-dialog、pause-dialog-body，另加 po-flag-panel、po-mark）。

import { useEffect, useId, useRef } from "react";

import {
  CLEAR_BUTTON,
  FLAG_PANEL_TITLE,
  OPS_DISCARD_HINT,
  dialogText,
  outcomeNotice,
  type FlagPanel,
  type OpsOutcome,
  type OpsTarget,
} from "../../api/orderOps";
import { HELD_REPLAYED } from "../../api/platformOrders";
import { Notice } from "../../components/display";
import { ABANDON, FormField, RETRY_SAME, UNKNOWN_NOTICE } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";

const BUSY: Text = { zh: "处理中…", en: "Working…" };

// --- 这张单有个标记 ---

export interface OrderFlagPanelProps {
  readonly panel: FlagPanel;
  /** 这张订单的写操作锁着（一个在路上或结果未知）。 */
  readonly locked: boolean;
  /** 清除标记在路上：按钮写处理中。 */
  readonly busy: boolean;
  readonly onClear: () => void;
}

export function OrderFlagPanel({ panel, locked, busy, onClear }: OrderFlagPanelProps) {
  const { t } = useLang();
  const titleId = useId();
  return (
    <section className="sku-section po-flag-panel" aria-labelledby={titleId}>
      <div className="sku-section-head">
        <h2 id={titleId}>{t(FLAG_PANEL_TITLE)}</h2>
      </div>
      <div className="notice notice-warning" role="status">
        <div className="notice-body">
          <div className="notice-title">
            {t(panel.name)}
            {panel.codes.map((code) => (
              <span key={code} className="po-code">
                {code}
              </span>
            ))}
          </div>
          <div>{t(panel.next)}</div>
        </div>
      </div>
      <div className="po-flag-actions">
        <button type="button" className="btn" disabled={locked} onClick={onClear}>
          {t(busy ? BUSY : CLEAR_BUTTON)}
        </button>
      </div>
    </section>
  );
}

// --- 记已知差异的按钮 ---

export interface MarkLineButtonProps {
  readonly label: Text;
  /** 桌面表格里是文字样子的按钮，手机卡片里占满一行。 */
  readonly variant: "table" | "card";
  readonly locked: boolean;
  readonly busy: boolean;
  readonly onClick: () => void;
}

export function MarkLineButton({ label, variant, locked, busy, onClick }: MarkLineButtonProps) {
  const { t } = useLang();
  return (
    <button
      type="button"
      className={variant === "table" ? "btn-link po-mark" : "btn po-mark-card"}
      disabled={locked}
      onClick={onClick}
    >
      {t(busy ? BUSY : label)}
    </button>
  );
}

// --- 对话框 ---

export interface OpsDialogProps {
  readonly open: boolean;
  readonly target: OpsTarget;
  readonly value: string;
  readonly error: Text | null;
  /** 请求在路上：按钮都禁用、字段只读，按 Esc 也不关。 */
  readonly busy: boolean;
  readonly onChange: (value: string) => void;
  readonly onConfirm: () => void;
  /** 点先不清除、先不记或按 Esc。 */
  readonly onCancel: () => void;
}

/** 清除标记填原因，记已知差异填说明；内容不合格标在字段下面，不发请求。 */
export function OpsDialog({ open, target, value, error, busy, onChange, onConfirm, onCancel }: OpsDialogProps) {
  const { t } = useLang();
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const titleId = `${id}-title`;
  const fieldId = `${id}-field`;
  const text = dialogText(target);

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
        // 开关由页面的状态决定。
        event.preventDefault();
        if (!busy) onCancel();
      }}
      onClose={(event) => {
        // 发送中浏览器仍把它关了：页面还开着就再打开。
        const dialog = event.currentTarget;
        if (busy && open && !dialog.open) dialog.showModal();
      }}
    >
      <h2 id={titleId}>{t(text.title)}</h2>
      <div className="confirm-dialog-body pause-dialog-body">
        <p>{t(text.body)}</p>
        <FormField id={fieldId} label={t(text.label)} hint={t(text.hint)} error={error === null ? null : t(error)}>
          {(control) => (
            <input
              {...control}
              type="text"
              value={value}
              readOnly={busy}
              autoComplete="off"
              onChange={(event) => onChange(event.target.value)}
            />
          )}
        </FormField>
      </div>
      <div className="confirm-dialog-actions">
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>
          {t(text.cancel)}
        </button>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={onConfirm}>
          {t(busy ? text.busy : text.confirm)}
        </button>
      </div>
    </dialog>
  );
}

// --- 结果与结果未知 ---

export interface OpsNoticesProps {
  readonly outcome: OpsOutcome;
  readonly unknown: boolean;
  readonly requestId: string | null;
  /** 结果未知：用同一提交重试。 */
  readonly onRetrySame: () => void;
  /** 结果未知：放弃这次提交（页面接着重新读取）。 */
  readonly onDiscard: () => void;
}

/** 得到回答后的一句（带重放标记的另写这次提交之前已成功），结果未知时的提示与两个按钮。 */
export function OpsNotices({ outcome, unknown, requestId, onRetrySame, onDiscard }: OpsNoticesProps) {
  const { t } = useLang();
  const notice = outcomeNotice(outcome);
  return (
    <>
      {notice !== null && (
        <Notice
          kind={notice.tone}
          title={t(notice.title)}
          detail={notice.detail !== null ? t(notice.detail) : notice.replayed ? t(HELD_REPLAYED) : undefined}
          requestId={notice.requestId}
        />
      )}
      {unknown && (
        <div className="po-ops-unknown">
          <Notice kind="warning" title={t(UNKNOWN_NOTICE.title)} detail={t(UNKNOWN_NOTICE.detail)} requestId={requestId} />
          <div className="po-held-unknown">
            <button type="button" className="btn btn-primary" onClick={onRetrySame}>
              {t(RETRY_SAME)}
            </button>
            <button type="button" className="btn" onClick={onDiscard}>
              {t(ABANDON)}
            </button>
          </div>
          <p className="po-hint">{t(OPS_DISCARD_HINT)}</p>
        </div>
      )}
    </>
  );
}
