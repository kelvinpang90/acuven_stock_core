import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LANG_KEY,
  LangProvider,
  applyLang,
  initialLang,
  otherLang,
  readStoredLang,
  storeLang,
  useLang,
} from "./lang";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
  });
  return items;
}

describe("initialLang", () => {
  it("存过就用存的，不看浏览器", () => {
    expect(initialLang("zh", ["en-US"])).toBe("zh");
    expect(initialLang("en", ["zh-CN"])).toBe("en");
  });

  it.each([null, "", "fr", "ZH", "zh-CN"])("没存过或存的是别的值（%j）时看浏览器", (stored) => {
    expect(initialLang(stored, ["zh-CN", "en"])).toBe("zh");
    expect(initialLang(stored, ["en-MY", "zh-CN"])).toBe("en");
  });

  it.each(["zh", "zh-CN", "zh-TW", "ZH-hant", "Zh"])("首选 %s 是中文", (preferred) => {
    expect(initialLang(null, [preferred])).toBe("zh");
  });

  it.each(["en", "en-US", "ms-MY", "ja"])("首选 %s 用英文", (preferred) => {
    expect(initialLang(null, [preferred])).toBe("en");
  });

  it("取不到浏览器语言时用中文", () => {
    expect(initialLang(null, [])).toBe("zh");
    expect(initialLang(null, [""])).toBe("zh");
    expect(initialLang(null, undefined)).toBe("zh");
  });
});

describe("存在浏览器里的语言", () => {
  it("存储键逐字是 core_admin_lang（设计第 4.7 节）", () => {
    expect(LANG_KEY).toBe("core_admin_lang");
    const items = stubStorage();
    storeLang("zh");
    expect([...items.keys()]).toEqual(["core_admin_lang"]);
  });

  it("只读写一个键", () => {
    const items = stubStorage();
    expect(readStoredLang()).toBeNull();
    storeLang("en");
    expect([...items]).toEqual([[LANG_KEY, "en"]]);
    expect(readStoredLang()).toBe("en");
  });

  it("读写抛错时不报错，当作没存过", () => {
    const denied = () => {
      throw new Error("denied");
    };
    vi.stubGlobal("localStorage", { getItem: denied, setItem: denied });
    expect(readStoredLang()).toBeNull();
    expect(() => {
      storeLang("en");
    }).not.toThrow();
  });

  it("连取 localStorage 都抛错时也一样", () => {
    vi.stubGlobal("localStorage", null);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => {
        throw new Error("denied");
      },
    });
    expect(readStoredLang()).toBeNull();
    expect(() => {
      storeLang("zh");
    }).not.toThrow();
  });
});

describe("applyLang", () => {
  it("html 的 lang 与标题跟着语言", () => {
    const page = { title: "Stock Core", documentElement: { lang: "zh-CN" } };
    applyLang("en", page);
    expect(page).toEqual({ title: "Stock Core Admin", documentElement: { lang: "en" } });
    applyLang("zh", page);
    expect(page).toEqual({ title: "Stock Core 后台", documentElement: { lang: "zh-CN" } });
  });
});

describe("LangProvider 与 useLang", () => {
  function Probe() {
    const { lang, t } = useLang();
    return `${lang}:${t({ zh: "收货", en: "Receiving" })}`;
  }
  const render = () => renderToStaticMarkup(createElement(LangProvider, null, createElement(Probe)));

  it("按存的或浏览器的语言取那一份文字；只是打开不写存储", () => {
    const items = stubStorage();
    vi.stubGlobal("navigator", { languages: ["zh-CN"] });
    expect(render()).toBe("zh:收货");
    vi.stubGlobal("navigator", { languages: ["en-US"] });
    expect(render()).toBe("en:Receiving");
    expect(items.size).toBe(0);

    stubStorage({ [LANG_KEY]: "zh" });
    expect(render()).toBe("zh:收货");
  });

  it("没有 LangProvider 时直接报错", () => {
    expect(() => renderToStaticMarkup(createElement(Probe))).toThrow("LangProvider");
  });

  it("另一种语言", () => {
    expect(otherLang("zh")).toBe("en");
    expect(otherLang("en")).toBe("zh");
  });
});
