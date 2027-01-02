import { describe, expect, it } from "vitest";

import { NETWORK_ERROR_TEXT } from "../lib/errorText";
import { PAGE_LIMIT, firstPage, goNext, loaded } from "../lib/paging";
import { pathFor } from "../lib/router";
import { auditArrived, isEmptyFirstPage, startAuditLoad, type AuditResult } from "./audit";
import {
  LOGIN_ATTEMPTS_PATH,
  LOGIN_OUTCOMES,
  NO_USERNAME,
  OUTCOME_NAMES,
  SAME_SOURCE,
  fetchLoginAttempts,
  isLoginOutcome,
  loginAttemptsHref,
  loginAttemptsPath,
  loginEmptyText,
  outcomeFromSelect,
  outcomeView,
  readLoginAttempt,
  readLoginAttemptPage,
  readLoginQuery,
  sourceText,
  tabScrollLeft,
  usernameText,
  type LoginAttempt,
  type LoginOutcome,
} from "./loginAttempts";
import { SERVICE_UNAVAILABLE } from "./session";
import { notLoadedText } from "./stock";

// --- 小工具 ---

function rawAttempt(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 42,
    occurred_at: "2026-12-30T01:02:11.000000Z",
    outcome: "success",
    username: "admin01",
    source_no: 1187,
    same_source: true,
    ...extra,
  };
}

function attempt(extra: Record<string, unknown> = {}): LoginAttempt {
  const parsed = readLoginAttempt(rawAttempt(extra));
  if (parsed === null) throw new Error("示例记录没有解析出来");
  return parsed;
}

type Reply = { status: number; body: unknown } | "network";

function fakeFetch(replies: Reply[], urls: string[]): typeof fetch {
  const send = (url: string): Promise<Response> => {
    urls.push(url);
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`没有为第 ${String(urls.length)} 个请求准备回答`);
    if (reply === "network") return Promise.reject(new TypeError("Failed to fetch"));
    return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status }));
  };
  return send as unknown as typeof fetch;
}

function ok(data: unknown) {
  return { status: 200, body: { data, request_id: "req_ok" } };
}

function params(path: string): URLSearchParams {
  return new URL(path, "https://admin.invalid").searchParams;
}

function okResult(items: LoginAttempt[], nextCursor: string | null): AuditResult<LoginAttempt> {
  return { kind: "ok", page: { items, nextCursor, channels: [], codes: new Map() } };
}

// --- 路径 ---

describe("读一页的路径", () => {
  it("全部：不带 outcome；第一页不带 after", () => {
    const path = loginAttemptsPath(null, null);
    expect(path.startsWith(`${LOGIN_ATTEMPTS_PATH}?`)).toBe(true);
    expect(path.startsWith("/api/v1/admin/login-attempts?")).toBe(true);
    const query = params(path);
    expect(query.has("outcome")).toBe(false);
    expect(query.has("after")).toBe(false);
    expect(query.get("limit")).toBe(String(PAGE_LIMIT));
  });

  it("按结果筛与翻页：outcome 与游标原样带上", () => {
    const query = params(loginAttemptsPath("locked", "120"));
    expect(query.get("outcome")).toBe("locked");
    expect(query.get("after")).toBe("120");
    expect(query.get("limit")).toBe(String(PAGE_LIMIT));
  });
});

// --- 记录的解析 ---

describe("readLoginAttempt", () => {
  it("六个字段都读出来；id 整数换成文本", () => {
    expect(readLoginAttempt(rawAttempt())).toEqual({
      id: "42",
      occurredAt: "2026-12-30T01:02:11.000000Z",
      outcome: "success",
      username: "admin01",
      sourceNo: 1187,
      sameSource: true,
    });
  });

  it("username 为 null 照收", () => {
    expect(readLoginAttempt(rawAttempt({ outcome: "unknown_user", username: null }))?.username).toBeNull();
  });

  it("same_source 真假都收", () => {
    expect(readLoginAttempt(rawAttempt({ same_source: true }))?.sameSource).toBe(true);
    expect(readLoginAttempt(rawAttempt({ same_source: false }))?.sameSource).toBe(false);
  });

  it("认不出的结果照收，原码留着", () => {
    expect(readLoginAttempt(rawAttempt({ outcome: "new_outcome" }))?.outcome).toBe("new_outcome");
  });

  it.each([
    ["source_no 是小数", { source_no: 11.5 }],
    ["source_no 是文本", { source_no: "1187" }],
    ["source_no 是 null", { source_no: null }],
    ["same_source 不是布尔", { same_source: "true" }],
    ["same_source 缺了", { same_source: undefined }],
    ["username 是空串", { username: "" }],
    ["username 是数字", { username: 7 }],
    ["outcome 是空串", { outcome: "" }],
    ["outcome 是 null", { outcome: null }],
    ["occurred_at 缺了", { occurred_at: undefined }],
    ["id 缺了", { id: null }],
  ])("%s：形状不对", (_name, extra) => {
    expect(readLoginAttempt(rawAttempt(extra))).toBeNull();
  });

  it("不是对象：形状不对", () => {
    expect(readLoginAttempt(null)).toBeNull();
    expect(readLoginAttempt([rawAttempt()])).toBeNull();
  });
});

describe("readLoginAttemptPage", () => {
  it("读出各条与 next_cursor", () => {
    const page = readLoginAttemptPage({ items: [rawAttempt(), rawAttempt({ id: 41, username: null })], next_cursor: "41" });
    expect(page?.items.map((item) => item.id)).toEqual(["42", "41"]);
    expect(page?.nextCursor).toBe("41");
  });

  it("有一条形状不对：整页为 null（读失败）", () => {
    expect(readLoginAttemptPage({ items: [rawAttempt(), rawAttempt({ source_no: 1.5 })], next_cursor: null })).toBeNull();
  });

  it("items 不是数组或 next_cursor 不对：整页为 null", () => {
    expect(readLoginAttemptPage({ items: {}, next_cursor: null })).toBeNull();
    expect(readLoginAttemptPage({ items: [], next_cursor: 3 })).toBeNull();
    expect(readLoginAttemptPage(null)).toBeNull();
  });
});

// --- 写法 ---

describe("五种结果的写法", () => {
  const cases: [LoginOutcome, string, string, boolean][] = [
    ["success", "登录成功", "Signed in", false],
    ["bad_password", "密码不对", "Wrong password", true],
    ["unknown_user", "没有这个用户名", "No such username", true],
    ["disabled", "账号已停用", "Account disabled", true],
    ["locked", "锁定中，没有核对", "Locked, not checked", true],
  ];

  it.each(cases)("%s：%s / %s", (code, zh, en, failed) => {
    expect(outcomeView(code)).toEqual({ text: { zh, en }, code, failed, known: true });
    expect(OUTCOME_NAMES[code]).toEqual({ zh, en });
  });

  it("表里正好五种，下拉按这个先后", () => {
    expect(LOGIN_OUTCOMES).toEqual(["success", "bad_password", "unknown_user", "disabled", "locked"]);
    expect(Object.keys(OUTCOME_NAMES).sort()).toEqual([...LOGIN_OUTCOMES].sort());
    for (const code of LOGIN_OUTCOMES) {
      expect(OUTCOME_NAMES[code].zh).not.toBe("");
      expect(OUTCOME_NAMES[code].en).not.toBe("");
    }
  });

  it("认不出的照原文，不标红", () => {
    expect(outcomeView("new_outcome")).toEqual({
      text: { zh: "new_outcome", en: "new_outcome" },
      code: "new_outcome",
      failed: false,
      known: false,
    });
    // 原型链上的名字也不当成认得的。
    expect(outcomeView("toString").known).toBe(false);
  });
});

describe("账号与来源", () => {
  it("username 为 null 写减号，其余照原文", () => {
    expect(usernameText(null)).toEqual(NO_USERNAME);
    expect(NO_USERNAME).toEqual({ zh: "—", en: "—" });
    expect(usernameText("admin01")).toEqual({ zh: "admin01", en: "admin01" });
  });

  it("来源写来源加编号", () => {
    expect(sourceText(1187)).toEqual({ zh: "来源 1187", en: "Source 1187" });
  });

  it("同一个来源那一句", () => {
    expect(SAME_SOURCE).toEqual({ zh: "和你现在同一个来源", en: "Same source as you now" });
  });
});

// --- 查询串 ---

describe("outcome 与查询串互转", () => {
  it("五种之一原样收", () => {
    for (const code of LOGIN_OUTCOMES) {
      expect(readLoginQuery(`?outcome=${code}`)).toBe(code);
      expect(outcomeFromSelect(code)).toBe(code);
      expect(isLoginOutcome(code)).toBe(true);
    }
  });

  it.each(["", "?", "?outcome=", "?outcome=other", "?outcome=SUCCESS", "?outcome=toString", "?action=locked"])(
    "%j 当作全部",
    (search) => {
      expect(readLoginQuery(search)).toBeNull();
    },
  );

  it("下拉的全部（空串）与别的值当作全部", () => {
    expect(outcomeFromSelect("")).toBeNull();
    expect(outcomeFromSelect("other")).toBeNull();
  });

  it("当作全部时请求不带 outcome", () => {
    expect(params(loginAttemptsPath(readLoginQuery("?outcome=other"), null)).has("outcome")).toBe(false);
  });

  it("网址：全部不带查询串，筛选后带 outcome，能读回来", () => {
    expect(loginAttemptsHref(null)).toBe(pathFor("auditLogins"));
    expect(loginAttemptsHref(null)).toBe("/admin/audit/logins");
    const href = loginAttemptsHref("bad_password");
    expect(href).toBe("/admin/audit/logins?outcome=bad_password");
    expect(readLoginQuery(href.slice(href.indexOf("?")))).toBe("bad_password");
  });
});

// --- 空状态与列表状态 ---

describe("空状态", () => {
  it("没有记录与筛选后没有的文字不同", () => {
    expect(loginEmptyText(null)).toEqual({ zh: "还没有登录记录。", en: "No sign-ins yet." });
    expect(loginEmptyText("locked")).toEqual({ zh: "没有这种结果的记录。", en: "No records with this result." });
  });
});

describe("列表状态", () => {
  it("迟到的回答丢掉；读到的换成新的一页", () => {
    const state = startAuditLoad<LoginAttempt>(firstPage(), 2);
    const arrived = auditArrived(state, 2, okResult([attempt()], "42"));
    expect(arrived.view.kind).toBe("ok");
    expect(arrived.pager).toEqual(loaded(state.pager, null, { items: [attempt()], next_cursor: "42" }));
    expect(auditArrived(state, 1, okResult([], null))).toBe(state);
  });

  it("重试与翻页不留旧数据；读失败换成提示", () => {
    const shown = auditArrived(startAuditLoad<LoginAttempt>(firstPage(), 1), 1, okResult([attempt()], "42"));
    const reloading = startAuditLoad<LoginAttempt>(shown.pager, 2);
    expect(reloading.view).toEqual({ kind: "loading" });
    const failed = auditArrived(reloading, 2, { kind: "failed", text: notLoadedText(SERVICE_UNAVAILABLE), requestId: "r" });
    expect(failed.view).toEqual({ kind: "failed", text: notLoadedText(SERVICE_UNAVAILABLE), requestId: "r" });
  });

  it("第一页就没有才是空状态；翻到后面没有的照常给翻页", () => {
    const empty = auditArrived(startAuditLoad<LoginAttempt>(firstPage(), 1), 1, okResult([], null));
    expect(isEmptyFirstPage(empty)).toBe(true);
    const first = auditArrived(startAuditLoad<LoginAttempt>(firstPage(), 1), 1, okResult([attempt()], "42"));
    const later = auditArrived(startAuditLoad<LoginAttempt>(goNext(first.pager), 2), 2, okResult([], null));
    expect(isEmptyFirstPage(later)).toBe(false);
  });
});

// --- 读一页 ---

describe("fetchLoginAttempts", () => {
  it("只读这一页（outcome 与游标原样传）；channels 为空数组、codes 为空表", async () => {
    const urls: string[] = [];
    const data = { items: [rawAttempt(), rawAttempt({ id: 41, outcome: "locked", username: null, same_source: false })], next_cursor: "41" };
    const result = await fetchLoginAttempts("locked", "50", { fetch: fakeFetch([ok(data)], urls) });
    expect(urls).toEqual([loginAttemptsPath("locked", "50")]);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.page.items).toHaveLength(2);
    expect(result.page.nextCursor).toBe("41");
    expect(result.page.channels).toEqual([]);
    expect(result.page.codes.size).toBe(0);
  });

  it("200 而形状不对当作读失败", async () => {
    const result = await fetchLoginAttempts(null, null, {
      fetch: fakeFetch([ok({ items: [rawAttempt({ same_source: 1 })], next_cursor: null })], []),
    });
    expect(result).toEqual({ kind: "failed", text: notLoadedText(SERVICE_UNAVAILABLE), requestId: "req_ok" });
  });

  it("网络错误是读失败", async () => {
    const result = await fetchLoginAttempts(null, null, { fetch: fakeFetch(["network"], []) });
    expect(result).toMatchObject({ kind: "failed", text: notLoadedText(NETWORK_ERROR_TEXT) });
  });
});

// --- 标签条滚到当前标签 ---

describe("tabScrollLeft", () => {
  const box = { scrollLeft: 0, clientWidth: 390, scrollWidth: 520 };

  it("放得下的标签条不动", () => {
    expect(tabScrollLeft({ scrollLeft: 0, clientWidth: 1000, scrollWidth: 1000 }, { start: 600, end: 700 }, 8)).toBe(0);
  });

  it("当前标签已经都看得见：不动", () => {
    expect(tabScrollLeft(box, { start: 100, end: 200 }, 8)).toBe(0);
    expect(tabScrollLeft({ ...box, scrollLeft: 50 }, { start: 100, end: 200 }, 8)).toBe(50);
  });

  it("最后一个标签在右边露不全：滚到最右", () => {
    expect(tabScrollLeft(box, { start: 420, end: 512 }, 8)).toBe(130);
  });

  it("中间的标签露不全：右边刚好露出", () => {
    expect(tabScrollLeft(box, { start: 300, end: 400 }, 8)).toBe(18);
  });

  it("在左边看不见：左边刚好露出", () => {
    expect(tabScrollLeft({ ...box, scrollLeft: 130 }, { start: 8, end: 60 }, 8)).toBe(0);
    expect(tabScrollLeft({ ...box, scrollLeft: 130 }, { start: 100, end: 160 }, 8)).toBe(92);
  });

  it("比标签条还宽：对齐左边，不超过能滚的最大值", () => {
    expect(tabScrollLeft({ scrollLeft: 0, clientWidth: 100, scrollWidth: 600 }, { start: 200, end: 400 }, 8)).toBe(192);
    expect(tabScrollLeft({ scrollLeft: 0, clientWidth: 100, scrollWidth: 200 }, { start: 120, end: 240 }, 8)).toBe(100);
  });
});
