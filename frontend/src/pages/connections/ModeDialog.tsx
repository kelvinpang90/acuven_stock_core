// 切换模式的对话框（docs/ADMIN_FRONTEND.md 第 2.2 节“连接”一行；PRODUCTION_RUNBOOK 第 1.7 节）：
// 切到自动逐项勾选两件事（下面给去人工登记、去人工核对），写明切换后马上对账；切到人工不用勾选，写后果。两种都填原因。
// 文字、勾选、确认按钮能不能点与错误都在 api/connections.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 ConnectionMode、ConnectionModePhone 与 ConnectionStates 里切回人工的确认；
// 样式在 styles.css（沿用 confirm-dialog，另加 mode-dialog）。

import { useEffect, useId, useRef } from "react";

import {
  AUTO_CHECK_KEYS,
  AUTO_CHECK_LABELS,
  autoCheckLinks,
  modeConfirmEnabled,
  type AutoCheckKey,
  type AutoChecks,
  type ModeDialogText,
  type ModeErrors,
  type TargetMode,
} from "../../api/connections";
import { FormField } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";

const REASON: Text = { zh: "原因", en: "Reason" };
const REASON_HINT: Text = {
  zh: "必填，会写进记录。不写顾客姓名、电话、地址。",
  en: "Required. Saved in the log. Do not enter customer names, phone numbers or addresses.",
};
const NOT_NOW: Text = { zh: "先不切换", en: "Not now" };
const CONFIRM: Text = { zh: "确认切换", en: "Switch" };
const SWITCHING: Text = { zh: "正在切换…", en: "Switching…" };

export interface ModeDialogProps {
  readonly open: boolean;
  readonly target: TargetMode;
  readonly text: ModeDialogText;
  readonly checks: AutoChecks;
  readonly reason: string;
  readonly errors: ModeErrors;
  /** 请求在路上：按钮都禁用、字段只读，按 Esc 也不关。 */
  readonly busy: boolean;
  readonly onToggle: (key: AutoCheckKey, checked: boolean) => void;
  readonly onReason: (reason: string) => void;
  readonly onConfirm: () => void;
  /** 点先不切换或按 Esc。 */
  readonly onCancel: () => void;
}

export function ModeDialog({
  open,
  target,
  text,
  checks,
  reason,
  errors,
  busy,
  onToggle,
  onReason,
  onConfirm,
  onCancel,
}: ModeDialogProps) {
  const { t } = useLang();
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const titleId = `${id}-title`;
  const checksTitleId = `${id}-checks`;
  const checksErrorId = `${id}-checks-error`;
  const reasonId = `${id}-reason`;

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="confirm-dialog mode-dialog"
      aria-labelledby={titleId}
      aria-busy={busy ? true : undefined}
      onCancel={(event) => {
        // 开关由卡片的状态决定。
        event.preventDefault();
        if (!busy) onCancel();
      }}
      onClose={(event) => {
        // 发送中浏览器仍把它关了：卡片还开着就再打开。
        const dialog = event.currentTarget;
        if (busy && open && !dialog.open) dialog.showModal();
      }}
    >
      <h2 id={titleId}>{t(text.title)}</h2>
      <div className="confirm-dialog-body mode-dialog-body">
        <p>{t(text.body)}</p>
        {text.points.length > 0 && (
          <ul className="conn-dialog-points">
            {text.points.map((point) => (
              <li key={point.en}>{t(point)}</li>
            ))}
          </ul>
        )}
        {text.checksTitle !== null && (
          <div
            className="mode-checks"
            role="group"
            aria-labelledby={checksTitleId}
            aria-describedby={errors.checks === null ? undefined : checksErrorId}
          >
            <h3 id={checksTitleId}>{t(text.checksTitle)}</h3>
            {AUTO_CHECK_KEYS.map((key) => (
              <label key={key} className="mode-check">
                <input
                  type="checkbox"
                  checked={checks[key]}
                  disabled={busy}
                  onChange={(event) => onToggle(key, event.target.checked)}
                />
                <span>{t(AUTO_CHECK_LABELS[key])}</span>
              </label>
            ))}
            {errors.checks !== null && (
              <div id={checksErrorId} className="field-error">
                {t(errors.checks)}
              </div>
            )}
            <div className="mode-links">
              {autoCheckLinks().map((link) => (
                <a key={link.href} className="banner-link" href={link.href}>
                  {t(link.label)}
                </a>
              ))}
            </div>
          </div>
        )}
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
              value={reason}
              readOnly={busy}
              autoComplete="off"
              onChange={(event) => onReason(event.target.value)}
            />
          )}
        </FormField>
        {text.after !== null && <p className="mode-after">{t(text.after)}</p>}
      </div>
      <div className="confirm-dialog-actions">
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>
          {t(NOT_NOW)}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !modeConfirmEnabled(target, checks)}
          onClick={onConfirm}
        >
          {t(busy ? SWITCHING : CONFIRM)}
        </button>
      </div>
    </dialog>
  );
}
