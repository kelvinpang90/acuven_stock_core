// 显示用的小组件（docs/ADMIN_FRONTEND.md 第 1.3 节）：提示条、时间、件数。
// 外观照 docs/design/admin-login-shell/ 的 Components、ComponentsPhone；样式在 styles.css。

import { useLang, type Text } from "../lib/lang";
import { formatMyt } from "../lib/time";

/** 提示条里请求编号那一行（第 4.1 节：错误提示都带 `request_id`）。 */
export function requestIdText(requestId: string): Text {
  return { zh: `请求编号 ${requestId}`, en: `Request ID ${requestId}` };
}

export type NoticeKind = "success" | "info" | "warning" | "error";

export interface NoticeAction {
  readonly label: string;
  readonly onClick: () => void;
}

export interface NoticeProps {
  readonly kind: NoticeKind;
  readonly title: string;
  /** 标题下面一行说明。 */
  readonly detail?: string | undefined;
  /** 有的话写在最后一行。 */
  readonly requestId?: string | null | undefined;
  /** 右边的按钮，例如读失败时的“重试”。 */
  readonly action?: NoticeAction | undefined;
}

/** 成功、说明、警告、错误四种提示条。警告与错误用 `role="alert"`，读屏软件出现即读。 */
export function Notice({ kind, title, detail, requestId, action }: NoticeProps) {
  const { t } = useLang();
  const urgent = kind === "warning" || kind === "error";
  return (
    <div className={`notice notice-${kind}`} role={urgent ? "alert" : "status"}>
      <div className="notice-body">
        <div className="notice-title">{title}</div>
        {detail !== undefined && <div>{detail}</div>}
        {requestId != null && <div className="notice-request">{t(requestIdText(requestId))}</div>}
      </div>
      {action !== undefined && (
        <button type="button" className="btn" onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </div>
  );
}

export interface TimeTextView {
  /** 显示的文字：马来西亚时间；不合格式时是原文。 */
  readonly shown: string;
  /** 悬停显示的服务端原文。 */
  readonly title: string;
  /** `<time dateTime>`；不合格式时不给。 */
  readonly dateTime: string | undefined;
}

/** 第 4.4 节：按 UTC+8 显示，悬停显示原文；不合 RFC 3339 的原样显示。 */
export function timeTextView(raw: string): TimeTextView {
  const shown = formatMyt(raw);
  return shown === null
    ? { shown: raw, title: raw, dateTime: undefined }
    : { shown, title: raw, dateTime: raw };
}

/** 服务端给的时间。列头或字段名后的“（UTC+8）”由页面用 `MYT_LABEL` 写。 */
export function TimeText({ value }: { readonly value: string }) {
  const view = timeTextView(value);
  return (
    <time className="time-text" dateTime={view.dateTime} title={view.title}>
      {view.shown}
    </time>
  );
}

export interface QtyView {
  readonly text: string;
  readonly negative: boolean;
}

/** 件数都是整数；负数标红（第 4.6 节）。 */
export function qtyView(value: number): QtyView {
  return { text: String(value), negative: value < 0 };
}

export interface QtyProps {
  readonly value: number;
  /** 页面另给的说明，例如未分配为负时的“超额”；与数字一起标红。流水里的负数不是超额，不给。 */
  readonly suffix?: string | undefined;
}

export function Qty({ value, suffix }: QtyProps) {
  const view = qtyView(value);
  return (
    <span className={view.negative ? "qty qty-negative" : "qty"}>
      {view.text}
      {suffix !== undefined && ` ${suffix}`}
    </span>
  );
}
