// 重新登录（docs/ADMIN_FRONTEND.md 第 3.3 节）：页面得到 401 `not_authenticated` 时弹出，不丢掉当前页面。
// 同一个登录接口，也按第 3.1 节显示验证码一栏；不放语言切换，语言沿用当前的。
// 登录成功后由管理员再点一次提交（提交键不变）；换了别的账号由 App 重载当前路径。
// 外观照 docs/design/admin-login-shell/ 的 Relogin、ReloginPhone、ReloginError、ReloginCaptcha；样式在 styles.css。

import { useEffect, useId, useRef } from "react";

import { afterRelogin } from "../api/session";
import { useLang, type Text } from "../lib/lang";
import { LoginFields, LoginNoticeView, SIGNING_IN, SIGN_IN, useLoginForm } from "../pages/login/LoginPage";
import { SubmitButton } from "./form";

const TITLE: Text = { zh: "登录已过期，请重新登录", en: "Session expired. Sign in again." };
const BODY: Text = {
  zh: "页面上填的内容还在。登录后请再点一次提交。",
  en: "What you entered is still here. After signing in, submit again.",
};
const SWITCH_HINT: Text = {
  zh: "换别的账号登录，填的内容会丢掉。",
  en: "Signing in with another account discards what you entered.",
};
const NOT_NOW: Text = { zh: "先不登录", en: "Not now" };

export interface ReloginDialogProps {
  readonly open: boolean;
  /** 内存里的用户名：预填，也用来判断登录的是不是同一个人。 */
  readonly username: string;
  /** 登录成功：`same` 只关掉对话框；`switched` 要重载当前路径、丢弃表单。 */
  readonly onSignedIn: (outcome: "same" | "switched") => void;
  /** 点了“先不登录”或按 Esc：只关掉对话框，页面的表单与提交键不变；再提交得到 401 时再弹出。 */
  readonly onDismiss: () => void;
}

/** 关着的时候也一直挂着：验证码一栏显示之后留到登录成功或刷新页面。 */
export function ReloginDialog({ open, username, onSignedIn, onDismiss }: ReloginDialogProps) {
  const { t } = useLang();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const model = useLoginForm(username, (session) => onSignedIn(afterRelogin(username, session)));

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="relogin-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        // 开关由 `open` 决定。
        event.preventDefault();
        onDismiss();
      }}
    >
      <form
        className="relogin-form"
        onSubmit={(event) => {
          event.preventDefault();
          model.submit();
        }}
      >
        <h2 id={titleId}>{t(TITLE)}</h2>
        <p>{t(BODY)}</p>
        <LoginNoticeView result={model.result} />
        <LoginFields model={model} usernameHint={t(SWITCH_HINT)} />
        <div className="relogin-actions">
          <button type="button" className="btn" onClick={onDismiss}>
            {t(NOT_NOW)}
          </button>
          <SubmitButton label={SIGN_IN} busyLabel={SIGNING_IN} busy={model.busy} />
        </div>
      </form>
    </dialog>
  );
}
