// 登录页（docs/ADMIN_FRONTEND.md 第 3.1、4.7 节）。表单的状态与验证码一栏也给重新登录的对话框用（第 3.3 节）；
// 判断都在 api/session.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-login-shell/ 的 Main、LoginPhone、LoginPhoneError、LoginStates、LoginCaptcha、
// LoginCaptchaPhone、LoginCaptchaStates；样式在 styles.css。

import { useId, useState, type ReactNode } from "react";

import {
  CAPTCHA_HIDDEN,
  CAPTCHA_MAX_LENGTH,
  LOGIN_AUTOCOMPLETE,
  PASSWORD_MAX_LENGTH,
  USERNAME_MAX_LENGTH,
  captchaAfterLogin,
  captchaImageArrived,
  captchaRetryable,
  fetchCaptcha,
  login,
  loginNotice,
  refreshCaptcha,
  startLogin,
  typeCaptcha,
  type CaptchaState,
  type CaptchaStep,
  type LoginForm,
  type LoginResult,
  type Session,
} from "../../api/session";
import { BRAND, LangButton } from "../../components/Layout";
import { Notice } from "../../components/display";
import { FormField, SubmitButton } from "../../components/form";
import { errorText } from "../../lib/errorText";
import { useLang, type Text } from "../../lib/lang";

const TITLE: Text = { zh: "登录后台", en: "Sign in" };
const USERNAME: Text = { zh: "用户名", en: "Username" };
const PASSWORD: Text = { zh: "密码", en: "Password" };
export const SIGN_IN: Text = { zh: "登录", en: "Sign in" };
export const SIGNING_IN: Text = { zh: "登录中…", en: "Signing in…" };
const CAPTCHA: Text = { zh: "验证码", en: "Image code" };
const CAPTCHA_HINT: Text = { zh: "填图片里的 5 个数字", en: "Enter the 5 digits in the image" };
const CAPTCHA_ALT: Text = { zh: "验证码图片", en: "Image with a 5-digit code" };
const CAPTCHA_REFRESH: Text = { zh: "换一张", en: "Refresh" };
const CAPTCHA_NOT_LOADED: Text = { zh: "图片没读出来", en: "Image not loaded" };
const CAPTCHA_RETRY: Text = { zh: "重试", en: "Retry" };

// --- 表单状态（登录页与重新登录共用） ---

export interface LoginFormModel {
  readonly form: LoginForm;
  readonly captcha: CaptchaState;
  /** 最近一次登录的结果，决定上方的提示；还没提交过为 null。 */
  readonly result: LoginResult | null;
  readonly busy: boolean;
  readonly setUsername: (value: string) => void;
  readonly setPassword: (value: string) => void;
  readonly setCaptchaAnswer: (value: string) => void;
  /** “换一张”或“重试”。 */
  readonly refreshImage: () => void;
  readonly submit: () => void;
}

/**
 * 用户名、密码与验证码一栏都只在组件状态里。提交后立即清掉密码；验证码一栏显示之后留到登录成功或刷新页面。
 * 切换语言时组件不重建，填的内容都还在。
 */
export function useLoginForm(initialUsername: string, onSignedIn: (session: Session) => void): LoginFormModel {
  const [form, setForm] = useState<LoginForm>({ username: initialUsername, password: "" });
  const [captcha, setCaptcha] = useState<CaptchaState>(CAPTCHA_HIDDEN);
  const [result, setResult] = useState<LoginResult | null>(null);
  const [busy, setBusy] = useState(false);

  function apply(step: CaptchaStep) {
    setCaptcha(step.state);
    if (!step.fetchImage) return;
    const seq = step.state.seq;
    void fetchCaptcha().then((image) => {
      setCaptcha((state) => captchaImageArrived(state, seq, image));
    });
  }

  async function send() {
    const started = startLogin(form, captcha);
    setForm(started.form);
    setBusy(true);
    const answer = await login(started.body);
    setBusy(false);
    apply(captchaAfterLogin(captcha, answer));
    setResult(answer);
    if (answer.kind === "ok") onSignedIn(answer.session);
  }

  return {
    form,
    captcha,
    result,
    busy,
    setUsername: (username) => setForm((current) => ({ ...current, username })),
    setPassword: (password) => setForm((current) => ({ ...current, password })),
    setCaptchaAnswer: (answer) => setCaptcha((current) => typeCaptcha(current, answer)),
    refreshImage: () => apply(refreshCaptcha(captcha)),
    submit: () => {
      if (!busy) void send();
    },
  };
}

// --- 显示 ---

/** 表单上方的提示：标题加可有可无的一行说明。 */
export function LoginNoticeView({ result }: { readonly result: LoginResult | null }) {
  const { t } = useLang();
  const notice = loginNotice(result);
  if (notice === null) return null;
  return (
    <Notice
      kind={notice.kind}
      title={t(notice.title)}
      detail={notice.detail === null ? undefined : t(notice.detail)}
      requestId={notice.requestId}
    />
  );
}

function CaptchaField({ model }: { readonly model: LoginFormModel }) {
  const { t } = useLang();
  const id = useId();
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const { captcha, busy } = model;
  const image = captcha.image;
  const error = captcha.fieldError === null ? null : errorText(captcha.fieldError);

  return (
    <FormField id={id} label={t(CAPTCHA)}>
      {(control) => (
        <>
          <div className="field-row captcha-row">
            <input
              {...control}
              aria-describedby={error === null ? hintId : `${errorId} ${hintId}`}
              aria-invalid={error === null ? undefined : true}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              maxLength={CAPTCHA_MAX_LENGTH}
              value={captcha.answer}
              readOnly={busy}
              onChange={(event) => model.setCaptchaAnswer(event.target.value)}
            />
            {image?.kind === "ready" ? (
              <img className="captcha-image" src={image.src} alt={t(CAPTCHA_ALT)} width={144} height={40} />
            ) : image?.kind === "failed" ? (
              <div className="captcha-image captcha-image-failed">{t(CAPTCHA_NOT_LOADED)}</div>
            ) : (
              <div className="captcha-image" aria-busy="true" />
            )}
            <button
              type="button"
              className="btn captcha-button"
              disabled={busy || image?.kind === "loading"}
              onClick={model.refreshImage}
            >
              {t(captchaRetryable(captcha) ? CAPTCHA_RETRY : CAPTCHA_REFRESH)}
            </button>
          </div>
          {/* 照视觉稿：一栏下面先写验证码不对或过期，再写说明。 */}
          {error !== null && (
            <div id={errorId} className="field-error">
              {t(error)}
            </div>
          )}
          <div id={hintId} className="field-hint">
            {t(CAPTCHA_HINT)}
          </div>
        </>
      )}
    </FormField>
  );
}

export interface LoginFieldsProps {
  readonly model: LoginFormModel;
  /** 用户名下面的说明（重新登录时写换账号会丢掉填的内容）。 */
  readonly usernameHint?: string | undefined;
}

/** 用户名、密码，与需要时的验证码一栏。提交中两个输入框只读。 */
export function LoginFields({ model, usernameHint }: LoginFieldsProps) {
  const { t } = useLang();
  const usernameId = useId();
  const passwordId = useId();
  return (
    <>
      <FormField id={usernameId} label={t(USERNAME)} hint={usernameHint}>
        {(control) => (
          <input
            {...control}
            type="text"
            name="username"
            autoComplete={LOGIN_AUTOCOMPLETE.username}
            autoCapitalize="none"
            spellCheck={false}
            required
            maxLength={USERNAME_MAX_LENGTH}
            value={model.form.username}
            readOnly={model.busy}
            onChange={(event) => model.setUsername(event.target.value)}
          />
        )}
      </FormField>
      <FormField id={passwordId} label={t(PASSWORD)}>
        {(control) => (
          <input
            {...control}
            type="password"
            name="password"
            autoComplete={LOGIN_AUTOCOMPLETE.password}
            required
            maxLength={PASSWORD_MAX_LENGTH}
            value={model.form.password}
            readOnly={model.busy}
            onChange={(event) => model.setPassword(event.target.value)}
          />
        )}
      </FormField>
      {model.captcha.shown && <CaptchaField model={model} />}
    </>
  );
}

/** 登录页的框：顶部深色条（右边是语言切换）与中间的卡片。打开页面时确认登录状态也用它。 */
export function LoginFrame({ children }: { readonly children: ReactNode }) {
  return (
    <div className="login-page">
      <header className="login-bar">
        <div className="brand">{BRAND}</div>
        <LangButton className="bar-button" />
      </header>
      <main className="login-main">
        <div className="login-card">{children}</div>
      </main>
    </div>
  );
}

export interface LoginPageProps {
  /** 200：会话已存进内存，回 `next`。 */
  readonly onSignedIn: (session: Session) => void;
}

export function LoginPage({ onSignedIn }: LoginPageProps) {
  const { t } = useLang();
  const model = useLoginForm("", onSignedIn);
  return (
    <LoginFrame>
      <form
        className="login-form"
        onSubmit={(event) => {
          event.preventDefault();
          model.submit();
        }}
      >
        <h1 className="login-title">{t(TITLE)}</h1>
        <LoginNoticeView result={model.result} />
        <LoginFields model={model} />
        <SubmitButton label={SIGN_IN} busyLabel={SIGNING_IN} busy={model.busy} />
      </form>
    </LoginFrame>
  );
}
