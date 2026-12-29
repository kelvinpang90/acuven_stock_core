// 表单的通用组件（docs/ADMIN_FRONTEND.md 第 1.3、4.2、4.3、5.2 节）。判断写成导出的纯函数（form.test.ts），组件只接线。
// 外观照 docs/design/admin-login-shell/ 的 Components、ComponentsPhone；样式在 styles.css。

import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";

import { NETWORK_ERROR_TEXT, errorText } from "../lib/errorText";
import { useLang, type Text } from "../lib/lang";
import { request, type Answer } from "../lib/request";
import { canAbandon, type Phase, type SubmissionState } from "../lib/submission";

// --- FormField ---

/** 展开到输入框上：`id` 与标签关联，提示与错误经 `aria-describedby` 读出。 */
export interface FieldControl {
  readonly id: string;
  readonly "aria-describedby"?: string;
  readonly "aria-invalid"?: true;
}

export interface FormFieldProps {
  readonly id: string;
  readonly label: string;
  readonly hint?: string | null | undefined;
  /** 字段错误，写在字段下面（第 5.1 节）；与提示可以同时显示。 */
  readonly error?: string | null | undefined;
  /** 放输入框的地方；可以是自定义的一行，例如验证码的输入框、图片与按钮。 */
  readonly children: (control: FieldControl) => ReactNode;
}

export function FormField({ id, label, hint, error, children }: FormFieldProps) {
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const hasHint = hint != null && hint !== "";
  const hasError = error != null && error !== "";
  const described = [hasHint ? hintId : null, hasError ? errorId : null].filter((x) => x !== null).join(" ");
  const control: FieldControl = {
    id,
    ...(described === "" ? {} : { "aria-describedby": described }),
    ...(hasError ? { "aria-invalid": true } : {}),
  };
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(control)}
      {hasHint && (
        <div id={hintId} className="field-hint">
          {hint}
        </div>
      )}
      {hasError && (
        <div id={errorId} className="field-error">
          {error}
        </div>
      )}
    </div>
  );
}

// --- SubmitButton ---

const SUBMITTING: Text = { zh: "提交中…", en: "Submitting…" };
export const RETRY_SAME: Text = { zh: "用同一提交重试", en: "Retry same submission" };
export const ABANDON: Text = { zh: "放弃这次提交", en: "Discard submission" };

/** 结果未知时页面在表单上方显示的提示（第 4.3 节）。 */
export const UNKNOWN_NOTICE: { readonly title: Text; readonly detail: Text } = {
  title: { zh: "不知道这次提交有没有生效", en: "We do not know if this submission went through" },
  detail: {
    zh: "用同一提交重试是安全的：已经生效就显示当时的结果，没有生效就执行一次。",
    en: "Retrying the same submission is safe. If it went through, you see that result. If not, it runs once.",
  },
};

export interface SubmitButtonInput {
  /** 提交键状态机的阶段；没有状态机的表单不给，只给 `busy`。 */
  readonly phase?: Phase | undefined;
  readonly canAbandon?: boolean | undefined;
  readonly busy?: boolean | undefined;
  readonly label: Text;
  /** 进行中的文字；不给时是“提交中…”。 */
  readonly busyLabel?: Text | undefined;
}

export interface SubmitButtonView {
  readonly label: Text;
  readonly disabled: boolean;
  /** 结果未知：按钮是“用同一提交重试”。 */
  readonly retry: boolean;
  /** 旁边另给“放弃这次提交”。 */
  readonly abandon: boolean;
}

export function submitButtonView(input: SubmitButtonInput): SubmitButtonView {
  const normal: SubmitButtonView = { label: input.label, disabled: false, retry: false, abandon: false };
  const busy: SubmitButtonView = { label: input.busyLabel ?? SUBMITTING, disabled: true, retry: false, abandon: false };
  const phase = input.phase;
  if (phase === undefined) return input.busy === true ? busy : normal;
  if (phase === "submitting" || phase === "waiting") return busy;
  if (phase === "unknown") {
    return { label: RETRY_SAME, disabled: false, retry: true, abandon: input.canAbandon === true };
  }
  // editing、notApplied、session：平时的样子；确定未生效与会话类拒绝之后照样用同一提交再点。
  return normal;
}

export interface SubmitButtonProps {
  /** 按钮文字（页面给中英两份）。 */
  readonly label: Text;
  readonly busyLabel?: Text | undefined;
  /** lib/submission.ts 的状态。 */
  readonly submission?: SubmissionState | undefined;
  /** 没有提交键状态机的表单（例如登录）只给是否进行中。 */
  readonly busy?: boolean | undefined;
  /** 点了“放弃这次提交”；页面先提示去核对结果，再调 `abandon`。 */
  readonly onAbandon?: (() => void) | undefined;
  /** 缺省是表单的提交按钮；结果未知时点它同样走表单提交，页面用同一个键再发。 */
  readonly type?: "submit" | "button" | undefined;
  readonly onClick?: (() => void) | undefined;
}

export function SubmitButton({ label, busyLabel, submission, busy, onAbandon, type, onClick }: SubmitButtonProps) {
  const { t } = useLang();
  const view = submitButtonView({
    phase: submission?.phase,
    canAbandon: submission !== undefined && canAbandon(submission),
    busy,
    label,
    busyLabel,
  });
  return (
    <div className={view.retry ? "button-row button-row-stack" : "button-row"}>
      <button type={type ?? "submit"} className="btn btn-primary" disabled={view.disabled} onClick={onClick}>
        {t(view.label)}
      </button>
      {view.abandon && onAbandon !== undefined && (
        <button type="button" className="btn" onClick={onAbandon}>
          {t(ABANDON)}
        </button>
      )}
    </div>
  );
}

// --- ConfirmDialog ---

export interface ConfirmDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly body?: ReactNode;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly onConfirm: () => void;
  /** 点取消或按 Esc。 */
  readonly onCancel: () => void;
  /**
   * 请求在路上：两个按钮都禁用，按 Esc 也不关（不调 `onCancel`）；确认按钮的文字由页面换成进行中的。
   * 不给时同前。
   */
  readonly busy?: boolean | undefined;
}

/** 只用于做了就不能退回的操作；原生 `<dialog>`，模态打开。 */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
  busy,
}: ConfirmDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const locked = busy === true;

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
      aria-busy={locked ? true : undefined}
      onCancel={(event) => {
        // 开关由页面的 `open` 决定。
        event.preventDefault();
        if (!locked) onCancel();
      }}
      onClose={(event) => {
        // 发送中浏览器仍把它关了（连按 Esc 时有的浏览器不再给 cancel）：页面还开着就再打开。
        const dialog = event.currentTarget;
        if (locked && open && !dialog.open) dialog.showModal();
      }}
    >
      <h2 id={titleId}>{title}</h2>
      {body !== undefined && <div className="confirm-dialog-body">{body}</div>}
      <div className="confirm-dialog-actions">
        <button type="button" className="btn" disabled={locked} onClick={onCancel}>
          {cancelLabel}
        </button>
        <button type="button" className="btn btn-danger" disabled={locked} onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </dialog>
  );
}

// --- SkuPicker ---

const SKU_CODE_MAX_LENGTH = 64;
// 可打印 ASCII（app/domain/catalog.py 的 _PRINTABLE_ASCII）。
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

export type SkuCodeInput = { kind: "empty" } | { kind: "invalid" } | { kind: "ready"; code: string };

/** 照服务端 normalize_sku_code：去首尾空白后 1 到 64 个可打印 ASCII 字符。空的与不合格的都不发请求。 */
export function skuCodeInput(raw: string): SkuCodeInput {
  const code = raw.trim();
  if (code === "") return { kind: "empty" };
  if (code.length > SKU_CODE_MAX_LENGTH || !PRINTABLE_ASCII.test(code)) return { kind: "invalid" };
  return { kind: "ready", code };
}

export function skuLookupPath(code: string): string {
  return `/api/v1/admin/skus?${new URLSearchParams({ sku_code: code }).toString()}`;
}

/** 查到的 SKU；停用的与已合并的也算查到，能不能用由页面判。 */
export interface PickedSku {
  readonly sku_id: string;
  readonly sku_code: string;
  readonly name: string;
  readonly status: string;
  /** 已合并时是合并到的 SKU；否则为 null。 */
  readonly merged_into_sku_id: string | null;
}

export type SkuLookupResult =
  | { kind: "found"; sku: PickedSku }
  | { kind: "notFound" }
  /** 422：前后端的格式检查不一致（第 5.2 节），附 `message` 与 `details` 原文。 */
  | { kind: "invalid"; message: string; details: unknown; requestId: string | null }
  /** 会话类拒绝：页面按第 3.3 节处理。 */
  | { kind: "session"; detail: string; requestId: string | null }
  /** 读失败。`code` 只在确定的业务结果时有；`network` 是超时或网络中断。 */
  | { kind: "failed"; code: string | null; network: boolean; requestId: string | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPickedSku(value: unknown): PickedSku | null {
  if (!isRecord(value)) return null;
  const { sku_id, sku_code, name, status, merged_into_sku_id } = value;
  if (typeof sku_id !== "string" || typeof sku_code !== "string" || typeof name !== "string") return null;
  if (typeof status !== "string") return null;
  if (merged_into_sku_id !== null && typeof merged_into_sku_id !== "string") return null;
  return { sku_id, sku_code, name, status, merged_into_sku_id };
}

/** `GET /api/v1/admin/skus?sku_code=` 的回答：`data.skus` 是零个或一个 SKU。 */
export function readSkuLookup(answer: Answer): SkuLookupResult {
  switch (answer.kind) {
    case "success": {
      const data = answer.data;
      const skus: readonly unknown[] | null =
        isRecord(data) && Array.isArray(data.skus) ? (data.skus as unknown[]) : null;
      if (skus !== null && skus.length === 0) return { kind: "notFound" };
      const sku = skus !== null && skus.length === 1 ? readPickedSku(skus[0]) : null;
      if (sku !== null) return { kind: "found", sku };
      // 正文形状不对，或一个编码查到不止一个：当作读失败。
      return { kind: "failed", code: null, network: false, requestId: answer.requestId };
    }
    case "business":
      if (answer.status === 422) {
        return {
          kind: "invalid",
          message: answer.error.message,
          details: answer.error.details,
          requestId: answer.requestId,
        };
      }
      return { kind: "failed", code: answer.error.code, network: false, requestId: answer.requestId };
    case "session":
      return { kind: "session", detail: answer.detail, requestId: answer.requestId };
    case "inProgress":
    case "notApplied":
      return { kind: "failed", code: null, network: false, requestId: answer.requestId };
    case "unknown":
      return {
        kind: "failed",
        code: null,
        network: answer.reason === "network" || answer.reason === "timeout",
        requestId: answer.requestId,
      };
  }
}

/** 回答到的时候输入框里的编码还是发出的那个，才用它；改过的（去首尾空白后不同）丢掉。 */
export function isCurrentLookup(sentCode: string, currentRaw: string): boolean {
  const current = skuCodeInput(currentRaw);
  return current.kind === "ready" && current.code === sentCode;
}

const SKU_CODE_LABEL: Text = { zh: "SKU 编码", en: "SKU code" };
const SKU_CODE_FORMAT: Text = {
  zh: "SKU 编码要是 1 到 64 个半角字符（英文字母、数字、空格或符号），不能有中文与全角字符",
  en: "A SKU code is 1 to 64 ASCII characters: letters, digits, spaces or symbols. Check it and try again.",
};
const LOOKING_UP: Text = { zh: "正在查找…", en: "Looking up…" };
const NOT_FOUND: Text = { zh: "没有这个编码的 SKU，请核对后重填", en: "No SKU has this code. Check it and try again." };
const LOOKUP_FAILED: Text = {
  zh: "服务暂时不可用，没有查到 SKU：稍后重试",
  en: "Service unavailable. The SKU was not looked up. Retry shortly.",
};
const RETRY: Text = { zh: "重试", en: "Retry" };

function foundText(sku: PickedSku): Text {
  if (sku.merged_into_sku_id !== null) {
    return { zh: `已找到：${sku.name}（已合并）`, en: `Found: ${sku.name} (merged)` };
  }
  if (sku.status !== "active") {
    return { zh: `已找到：${sku.name}（已停用）`, en: `Found: ${sku.name} (inactive)` };
  }
  return { zh: `已找到：${sku.name}`, en: `Found: ${sku.name}` };
}

function withRequestId(text: Text, requestId: string | null): Text {
  if (requestId === null) return text;
  return { zh: `${text.zh}（请求编号 ${requestId}）`, en: `${text.en} (Request ID ${requestId})` };
}

function invalidText(message: string, details: unknown, requestId: string | null): Text {
  const base = errorText("INVALID_REQUEST");
  const raw = details === null ? message : `${message} ${JSON.stringify(details)}`;
  return withRequestId({ zh: `${base.zh}：${raw}`, en: `${base.en} ${raw}` }, requestId);
}

/** 字段下面写什么。`retry` 为真时旁边给“重试”。 */
export interface LookupMessage {
  readonly error: boolean;
  readonly text: Text;
  readonly retry: boolean;
}

export function lookupMessage(result: SkuLookupResult | "pending"): LookupMessage {
  if (result === "pending") return { error: false, text: LOOKING_UP, retry: false };
  switch (result.kind) {
    case "found":
      return { error: false, text: foundText(result.sku), retry: false };
    case "notFound":
      return { error: true, text: NOT_FOUND, retry: false };
    case "invalid":
      return { error: true, text: invalidText(result.message, result.details, result.requestId), retry: false };
    case "session":
      return { error: true, text: withRequestId(errorText(result.detail), result.requestId), retry: true };
    case "failed": {
      const text = result.network ? NETWORK_ERROR_TEXT : result.code !== null ? errorText(result.code) : LOOKUP_FAILED;
      return { error: true, text: withRequestId(text, result.requestId), retry: true };
    }
  }
}

export interface SkuPickerProps {
  readonly id: string;
  /** 输入框里的原文。 */
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** 查到时给 SKU；编码改了以后给 null。 */
  readonly onPick: (sku: PickedSku | null) => void;
  /** 会话类拒绝（第 3.3 节）：页面弹重新登录或重取令牌，之后管理员点“重试”。 */
  readonly onSession?: ((detail: string) => void) | undefined;
  /** 不给时是“SKU 编码”。 */
  readonly label?: string | undefined;
  readonly hint?: string | undefined;
  /** 页面判出的错误（例如这个 SKU 已停用、不能收货）。 */
  readonly error?: string | null | undefined;
  readonly readOnly?: boolean | undefined;
  /** 打开时 `value` 里已有编码（例如重新挂上照原来那一条填好）：照常查一次。不给时不查，行为同前。 */
  readonly lookupOnMount?: boolean | undefined;
}

interface Lookup {
  readonly code: string;
  readonly result: SkuLookupResult | "pending";
}

/** 打开时要查的编码；不查为 null。 */
export function mountLookupCode(lookupOnMount: boolean | undefined, value: string): string | null {
  if (lookupOnMount !== true) return null;
  const input = skuCodeInput(value);
  return input.kind === "ready" ? input.code : null;
}

/** 输入 SKU 编码，离开输入框或按回车时换成 `sku_id`（库存命令只收 `sku_id`，契约 §6.2 第 3 条）。 */
export function SkuPicker({
  id,
  value,
  onChange,
  onPick,
  onSession,
  label,
  hint,
  error,
  readOnly,
  lookupOnMount,
}: SkuPickerProps) {
  const { t } = useLang();
  const [mountCode] = useState(() => mountLookupCode(lookupOnMount, value));
  const [lookup, setLookup] = useState<Lookup | null>(() =>
    mountCode === null ? null : { code: mountCode, result: "pending" },
  );
  // 回答到的时候输入框里的原文；页面改了 `value` 也跟着变。
  const latest = useRef(value);
  const picked = useRef(false);

  useEffect(() => {
    latest.current = value;
  }, [value]);

  const settleMount = useEffectEvent((code: string, answer: Answer) => {
    settle(code, answer);
  });

  useEffect(() => {
    if (mountCode === null) return;
    void request(skuLookupPath(mountCode)).then((answer) => {
      settleMount(mountCode, answer);
    });
  }, [mountCode]);

  /** 一次查找的回答：输入框里还是这个编码才用。 */
  function settle(code: string, answer: Answer) {
    if (!isCurrentLookup(code, latest.current)) return;
    const result = readSkuLookup(answer);
    setLookup({ code, result });
    if (result.kind === "found") {
      picked.current = true;
      onPick(result.sku);
    }
    if (result.kind === "session") onSession?.(result.detail);
  }

  const input = skuCodeInput(value);
  // 只显示与输入框里的编码对得上的那次查找。
  const shown = lookup !== null && input.kind === "ready" && lookup.code === input.code ? lookup : null;
  const message = shown === null ? null : lookupMessage(shown.result);

  async function lookUp(force: boolean) {
    const current = skuCodeInput(latest.current);
    if (current.kind !== "ready") return;
    const done = lookup !== null && lookup.code === current.code && lookup.result !== "pending";
    if (done && !force) return;
    setLookup({ code: current.code, result: "pending" });
    settle(current.code, await request(skuLookupPath(current.code)));
  }

  function change(next: string) {
    latest.current = next;
    onChange(next);
    const nextInput = skuCodeInput(next);
    const same = lookup !== null && nextInput.kind === "ready" && nextInput.code === lookup.code;
    if (picked.current && !same) {
      picked.current = false;
      onPick(null);
    }
    // 改走又改回已查到的编码：字段下显示已找到，页面也要重新拿到这个 SKU。
    if (!picked.current && same && lookup !== null && lookup.result !== "pending" && lookup.result.kind === "found") {
      picked.current = true;
      onPick(lookup.result.sku);
    }
  }

  const fieldError =
    input.kind === "invalid" ? t(SKU_CODE_FORMAT) : message?.error === true ? t(message.text) : null;
  const fieldHint = message?.error === false ? t(message.text) : hint;

  return (
    <FormField id={id} label={label ?? t(SKU_CODE_LABEL)} hint={fieldHint} error={error ?? fieldError}>
      {(control) => (
        <div className="field-row">
          <input
            {...control}
            type="text"
            value={value}
            readOnly={readOnly}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => change(event.target.value)}
            onBlur={() => void lookUp(false)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              void lookUp(false);
            }}
          />
          {message?.retry === true && readOnly !== true && (
            <button type="button" className="btn" onClick={() => void lookUp(true)}>
              {t(RETRY)}
            </button>
          )}
        </div>
      )}
    </FormField>
  );
}
