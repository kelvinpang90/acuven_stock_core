// 登录记录（CORE-TASK-189；docs/ADMIN_FRONTEND.md 第 2.8 节，第 4.4、4.6、4.7、5 节；docs/ADMIN_AUTH.md 第 5.6 节）：只读，
// 谁在什么时候登录过后台、哪些没成功，最新的在最上面；每条写时间、结果、账号与来源，没有详情；手机上每条一张卡片。
// 结果下拉的值放查询串的 outcome（api/loginAttempts.ts 的 readLoginQuery、loginAttemptsHref）；解析与写法在 api/loginAttempts.ts，
// 列表状态沿用 api/audit.ts，这里只接线。来源只写编号，不显示 IP 地址。外观照 docs/design/admin-login-records/ 的 LoginRecords、
// LoginRecordsPhone、LoginRecordsStates；样式在 styles.css。

import { useEffect, useEffectEvent, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";

import { SHOW_ALL, auditArrived, isEmptyFirstPage, startAuditLoad, type AuditListState } from "../../api/audit";
import {
  ACCOUNT_LABEL,
  ALL_OUTCOMES,
  LOGIN_OUTCOMES,
  SAME_SOURCE,
  fetchLoginAttempts,
  loginAttemptsHref,
  loginEmptyText,
  outcomeFromSelect,
  outcomeView,
  readLoginQuery,
  sourceText,
  usernameText,
  type LoginAttempt,
} from "../../api/loginAttempts";
import { isPlainClick } from "../../api/stock";
import { Notice, TimeText } from "../../components/display";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, firstPage, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { MYT_LABEL } from "../../lib/time";
import { AUDIT_TITLE, AuditTabs } from "./AuditTabs";

export const LOGIN_ATTEMPTS_TITLE: Text = AUDIT_TITLE;

const INTRO: Text = {
  zh: "谁在什么时候登录过后台，哪些没成功。最新的在最上面，只留最近 90 天。",
  en: "Who signed in to the back office and when, and which attempts failed. Newest first. Kept for 90 days.",
};
const WARNING: Text = {
  zh: "看到不是你们自己的“登录成功”，马上请负责服务器的人重设那个账号的密码：重设后，这个账号所有登录都会失效。",
  en: "If you see a “Signed in” that was not one of you, ask whoever runs the server to reset that account’s password right away. Resetting it ends all of that account’s sessions.",
};
const SOURCE_NOTE: Text = {
  zh: "来源只写编号，编号相同就是从同一个网络来的。这里不显示 IP 地址。",
  en: "Each source is shown as a number. The same number means the same network. IP addresses are not shown.",
};
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const CAPTION: Text = { zh: "登录记录", en: "Sign-ins" };

const TIME: Text = { zh: "时间", en: "Time" };
const RESULT: Text = { zh: "结果", en: "Result" };
const ACCOUNT: Text = { zh: "账号", en: "Account" };
const SOURCE: Text = { zh: "来源", en: "Source" };

/** 结果：悬停显示原码；没成功的红字，认不出的照原文（等宽）、不标红。 */
function Outcome({ outcome }: { readonly outcome: string }) {
  const { t } = useLang();
  const view = outcomeView(outcome);
  if (!view.known) {
    return (
      <b title={view.code}>
        <span className="import-code">{t(view.text)}</span>
      </b>
    );
  }
  return (
    <b className={view.failed ? "login-outcome login-outcome-failed" : "login-outcome"} title={view.code}>
      {t(view.text)}
    </b>
  );
}

/** 来源编号；和现在同一个来源的下面加一行。 */
function Source({ attempt }: { readonly attempt: LoginAttempt }) {
  const { t } = useLang();
  return (
    <>
      <div>{t(sourceText(attempt.sourceNo))}</div>
      {attempt.sameSource && <div className="audit-sub">{t(SAME_SOURCE)}</div>}
    </>
  );
}

// --- 列表 ---

function Attempts({ items, footer }: { readonly items: readonly LoginAttempt[]; readonly footer: ReactNode }) {
  const { t } = useLang();
  return (
    <div className="table-card audit-frame">
      <div className="table-scroll audit-table-scroll">
        <table className="sku-table audit-table login-table">
          <caption className="visually-hidden">{t(CAPTION)}</caption>
          <thead>
            <tr>
              <th scope="col">
                {t(TIME)}
                {t(MYT_LABEL)}
              </th>
              <th scope="col">{t(RESULT)}</th>
              <th scope="col">{t(ACCOUNT)}</th>
              <th scope="col">{t(SOURCE)}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((attempt) => (
              <tr key={attempt.id}>
                <th scope="row" className="nowrap">
                  <TimeText value={attempt.occurredAt} />
                </th>
                <td>
                  <Outcome outcome={attempt.outcome} />
                </td>
                <td className="login-account">{t(usernameText(attempt.username))}</td>
                <td>
                  <Source attempt={attempt} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="audit-cards">
        {items.map((attempt) => (
          <li key={attempt.id} className="audit-card login-card">
            <div className="login-card-title">
              <Outcome outcome={attempt.outcome} />
            </div>
            <div className="audit-card-time">
              <TimeText value={attempt.occurredAt} />
            </div>
            <div className="login-account">
              {t(ACCOUNT_LABEL)}
              {t(usernameText(attempt.username))}
            </div>
            <Source attempt={attempt} />
          </li>
        ))}
      </ul>
      {footer}
    </div>
  );
}

// --- 页面 ---

export interface LoginAttemptsPageProps {
  /** 地址栏的查询串；换了就换一份页面状态（App 按它给 key）。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

export function LoginAttemptsPage({ search, onNavigate }: LoginAttemptsPageProps) {
  const { t } = useLang();
  const id = useId();
  const [outcome] = useState(() => readLoginQuery(search));
  const [list, setList] = useState<AuditListState<LoginAttempt>>(() => startAuditLoad(firstPage(), 1));

  const alive = useRef(true);
  const seq = useRef(1);

  async function fetchInto(pager: PagerState, mine: number) {
    const result = await fetchLoginAttempts(outcome, currentAfter(pager));
    if (!alive.current) return;
    setList((current) => auditArrived(current, mine, result));
  }

  function load(pager: PagerState) {
    seq.current += 1;
    const mine = seq.current;
    setList(startAuditLoad(pager, mine));
    void fetchInto(pager, mine);
  }

  const onOpen = useEffectEvent(() => {
    void fetchInto(firstPage(), 1);
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      alive.current = false;
    };
  }, []);

  function go(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  }

  function choose(value: string) {
    const href = loginAttemptsHref(outcomeFromSelect(value));
    if (href !== loginAttemptsHref(outcome)) onNavigate(href);
  }

  const fieldId = `${id}-outcome`;
  const top = (
    <>
      <h1 className="page-title">{t(AUDIT_TITLE)}</h1>
      <AuditTabs current="auditLogins" onNavigate={onNavigate} />
      <p className="audit-intro">{t(INTRO)}</p>
      <p className="login-warning">{t(WARNING)}</p>
      <div className="field ops-filter">
        <label htmlFor={fieldId}>{t(RESULT)}</label>
        <select id={fieldId} value={outcome ?? ""} onChange={(event) => choose(event.target.value)}>
          <option value="">{t(ALL_OUTCOMES)}</option>
          {LOGIN_OUTCOMES.map((value) => (
            <option key={value} value={value}>
              {t(outcomeView(value).text)}
            </option>
          ))}
        </select>
      </div>
      <p className="login-source-note">{t(SOURCE_NOTE)}</p>
    </>
  );

  const view = list.view;
  let body: ReactNode = null;
  switch (view.kind) {
    case "loading":
      body = (
        <div className="table-card">
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        </div>
      );
      break;
    case "failed":
      // 读失败：整个列表换成提示，不留旧内容。
      body = (
        <Notice
          kind="error"
          title={t(view.text)}
          requestId={view.requestId}
          action={{ label: t(RETRY), onClick: () => load(list.pager) }}
        />
      );
      break;
    case "noPool":
      // 登录记录不按池读，fetchLoginAttempts 不会给这一种。
      break;
    case "ok": {
      if (isEmptyFirstPage(list)) {
        const allHref = loginAttemptsHref(null);
        body = (
          <div className="table-card">
            <div className="table-message">
              {t(loginEmptyText(outcome))}
              {outcome !== null && (
                <a href={allHref} onClick={(event) => go(event, allHref)}>
                  {t(SHOW_ALL)}
                </a>
              )}
            </div>
          </div>
        );
        break;
      }
      body = (
        <Attempts
          items={view.page.items}
          footer={
            <Pager pager={list.pager} onPrev={() => load(goPrev(list.pager))} onNext={() => load(goNext(list.pager))} />
          }
        />
      );
      break;
    }
  }

  return (
    <>
      {top}
      {body}
    </>
  );
}
