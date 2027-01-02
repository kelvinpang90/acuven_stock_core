import { describe, expect, it } from "vitest";

import {
  HOME_PATH,
  PAGES,
  createAppHistory,
  loginHref,
  matchPattern,
  pathFor,
  resolve,
  safeNext,
  type PageName,
  type RouterWindow,
} from "./router";

describe("resolve", () => {
  it("固定路径对到页面", () => {
    expect(resolve("/admin/stock")).toEqual({ kind: "page", page: "stock", params: {} });
    expect(resolve("/admin/login")).toEqual({ kind: "page", page: "login", params: {} });
    expect(resolve("/admin/audit/platform-ops")).toEqual({ kind: "page", page: "auditPlatformOps", params: {} });
  });

  it("路径参数解码后给出", () => {
    expect(resolve("/admin/stock/sku_01ABC")).toEqual({ kind: "page", page: "stockSku", params: { sku_id: "sku_01ABC" } });
    expect(resolve("/admin/platform-orders/por_1/corrections/new")).toEqual({
      kind: "page",
      page: "platformOrderCorrectionNew",
      params: { platform_order_row_id: "por_1" },
    });
    expect(resolve("/admin/catalog/skus/a%3Ab")).toEqual({ kind: "page", page: "catalogSku", params: { sku_id: "a:b" } });
  });

  it("固定段比参数段优先", () => {
    expect(resolve("/admin/catalog/imports/new")).toEqual({ kind: "page", page: "catalogImportNew", params: {} });
    expect(resolve("/admin/catalog/imports/imp_1")).toEqual({
      kind: "page",
      page: "catalogImport",
      params: { import_id: "imp_1" },
    });
    expect(resolve("/admin/platform-orders/register")).toEqual({ kind: "page", page: "platformOrderRegister", params: {} });
    expect(resolve("/admin/counts/new")).toEqual({ kind: "page", page: "countNew", params: {} });
  });

  it("末尾多一个斜杠照认", () => {
    expect(resolve("/admin/stock/")).toEqual({ kind: "page", page: "stock", params: {} });
  });

  it.each(["/admin/", "/admin", "/", "/admin/nope", "/admin/stock/a/b", "/admin/stock//", "/admin//stock", "/other/stock", "/admin/stock/%E0%A4%A"])(
    "%s 回到总览",
    (pathname) => {
      expect(resolve(pathname)).toEqual({ kind: "redirect", to: HOME_PATH });
    },
  );

  it("表里每个页面都能由 pathFor 拼出、再由 resolve 认回", () => {
    for (const page of Object.keys(PAGES) as PageName[]) {
      const params = Object.fromEntries(
        PAGES[page]
          .split("/")
          .filter((part) => part.startsWith(":"))
          .map((part) => [part.slice(1), `v ${part.slice(1)}/x`] as const),
      );
      expect(resolve(pathFor(page, params)), page).toEqual({ kind: "page", page, params });
    }
  });
});

describe("登录记录的路由", () => {
  it("audit/logins 对到登录记录，pathFor 拼回同一个路径", () => {
    expect(resolve("/admin/audit/logins")).toEqual({ kind: "page", page: "auditLogins", params: {} });
    expect(resolve("/admin/audit/logins/")).toEqual({ kind: "page", page: "auditLogins", params: {} });
    expect(pathFor("auditLogins")).toBe("/admin/audit/logins");
  });

  it("audit/logins 下面多一段不认", () => {
    expect(resolve("/admin/audit/logins/x")).toEqual({ kind: "redirect", to: HOME_PATH });
  });
});

describe("matchPattern", () => {
  it("段数不同或固定段不同就对不上", () => {
    expect(matchPattern("stock/:sku_id", ["stock"])).toBeNull();
    expect(matchPattern("stock/:sku_id", ["catalog", "x"])).toBeNull();
    expect(matchPattern("stock/:sku_id", ["stock", ""])).toBeNull();
  });
});

describe("pathFor", () => {
  it("路径参数经 encodeURIComponent", () => {
    expect(pathFor("stock")).toBe("/admin/stock");
    expect(pathFor("count", { count_id: "cnt/1?x" })).toBe("/admin/counts/cnt%2F1%3Fx");
  });

  it("缺路径参数抛出", () => {
    expect(() => pathFor("stockSku")).toThrow();
    expect(() => pathFor("stockSku", { sku_id: "" })).toThrow();
  });
});

describe("safeNext", () => {
  it("接受 /admin/ 下的路径，带查询串", () => {
    expect(safeNext("/admin/stock/sku_1")).toBe("/admin/stock/sku_1");
    expect(safeNext("/admin/platform-orders?stage=held")).toBe("/admin/platform-orders?stage=held");
    expect(safeNext("/admin/")).toBe("/admin/");
  });

  it.each([
    "https://evil.example/admin/stock",
    "http://evil.example",
    "//evil.example/admin/",
    "///evil.example",
    "/\\evil.example",
    "javascript:alert(1)",
    "/admin",
    "/stock",
    "/api/v1/admin/session",
    "admin/stock",
    "",
    "/admin/../evil",
    "/admin/..//evil.example",
    "/admin/%2e%2e//evil.example",
    "/admin/\\\\evil.example",
    "/admin/\tstock",
    "/admin/\nstock",
    "/admin/login",
    "/admin/login?next=/admin/stock",
  ])("%j 退回 /admin/stock", (next) => {
    expect(safeNext(next)).toBe(HOME_PATH);
  });

  it("没有 next 退回 /admin/stock", () => {
    expect(safeNext(null)).toBe(HOME_PATH);
    expect(safeNext(undefined)).toBe(HOME_PATH);
  });

  it("loginHref 带上的 next 经 safeNext 原样回来", () => {
    const current = "/admin/platform-orders?stage=held&channel_id=ch_1";
    const href = loginHref(current);
    expect(href.startsWith("/admin/login?next=")).toBe(true);
    const next = new URL(href, "https://x.invalid").searchParams.get("next");
    expect(safeNext(next)).toBe(current);
  });
});

function fakeWindow(start: string) {
  let listener: (() => void) | null = null;
  const calls: [string, string][] = [];
  const location = { pathname: start, search: "" };
  const go = (url: string) => {
    const u = new URL(url, "https://x.invalid");
    location.pathname = u.pathname;
    location.search = u.search;
  };
  const win: RouterWindow = {
    location,
    history: {
      pushState: (_data, _unused, url) => {
        calls.push(["push", url]);
        go(url);
      },
      replaceState: (_data, _unused, url) => {
        calls.push(["replace", url]);
        go(url);
      },
    },
    addEventListener: (_type, l) => {
      listener = l;
    },
    removeEventListener: (_type, l) => {
      if (listener === l) listener = null;
    },
  };
  return {
    win,
    calls,
    /** 浏览器前进后退：地址先变，再发 popstate。 */
    pop(url: string) {
      go(url);
      listener?.();
    },
    listening: () => listener !== null,
  };
}

describe("createAppHistory", () => {
  it("navigate 用 pushState，replace 时用 replaceState，并通知订阅者", () => {
    const fake = fakeWindow("/admin/stock");
    const history = createAppHistory(fake.win);
    const seen: string[] = [];
    history.subscribe((loc) => seen.push(loc.pathname + loc.search));

    history.navigate("/admin/alerts?acked=false");
    history.navigate("/admin/stock", { replace: true });
    expect(fake.calls).toEqual([
      ["push", "/admin/alerts?acked=false"],
      ["replace", "/admin/stock"],
    ]);
    expect(seen).toEqual(["/admin/alerts?acked=false", "/admin/stock"]);
    expect(history.current()).toEqual({ pathname: "/admin/stock", search: "" });
  });

  it("popstate 通知订阅者；全部取消订阅后不再听", () => {
    const fake = fakeWindow("/admin/stock");
    const history = createAppHistory(fake.win);
    const seen: string[] = [];
    const off = history.subscribe((loc) => seen.push(loc.pathname));
    expect(fake.listening()).toBe(true);

    fake.pop("/admin/counts/cnt_1");
    expect(seen).toEqual(["/admin/counts/cnt_1"]);

    off();
    expect(fake.listening()).toBe(false);
    fake.pop("/admin/stock");
    expect(seen).toEqual(["/admin/counts/cnt_1"]);
  });

  it("不去 /admin/ 以外的地址", () => {
    const fake = fakeWindow("/admin/stock");
    const history = createAppHistory(fake.win);
    expect(() => history.navigate("https://evil.example/admin/")).toThrow();
    expect(() => history.navigate("//evil.example/admin/")).toThrow();
    expect(() => history.navigate("/api/v1/admin/session")).toThrow();
    expect(fake.calls).toEqual([]);
  });
});
