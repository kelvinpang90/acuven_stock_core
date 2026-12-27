// 界面语言（docs/ADMIN_FRONTEND.md 第 4.7 节）：简体中文与英文，同一套页面，切换时只换文字。
// 两份文字写在用它的地方：`t({ zh: "收货", en: "Receiving" })`。

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

export type Lang = "zh" | "en";

/** 一处文字的中英两份；都必填，漏一份类型检查就不过。 */
export interface Text {
  readonly zh: string;
  readonly en: string;
}

/** 浏览器里唯一存的东西（第 6.2 节）：值只有 `zh` 与 `en`，不是会话数据，退出登录不清。 */
export const LANG_KEY = "core_admin_lang";

const TITLE: Text = { zh: "Stock Core 后台", en: "Stock Core Admin" };
const HTML_LANG: Text = { zh: "zh-CN", en: "en" };

/** 存过 `zh` 或 `en` 就用它；否则看浏览器的首选语言：以 `zh` 开头用中文，其余用英文，取不到用中文。 */
export function initialLang(stored: string | null, browserLangs: readonly string[] | undefined): Lang {
  if (stored === "zh" || stored === "en") return stored;
  const preferred = browserLangs?.[0];
  if (!preferred) return "zh";
  return preferred.toLowerCase().startsWith("zh") ? "zh" : "en";
}

/** 浏览器禁用了存储时，连取 `localStorage` 本身都会抛错：当作没存过。 */
export function readStoredLang(): string | null {
  try {
    return localStorage.getItem(LANG_KEY);
  } catch {
    return null;
  }
}

/** 存不了就算了：切换只在这次打开期间有效。 */
export function storeLang(lang: Lang): void {
  try {
    localStorage.setItem(LANG_KEY, lang);
  } catch {
    // 见上。
  }
}

export function otherLang(lang: Lang): Lang {
  return lang === "zh" ? "en" : "zh";
}

interface PageHead {
  title: string;
  documentElement: { lang: string };
}

/** `<html lang>` 与标题跟着当前语言。 */
export function applyLang(lang: Lang, page: PageHead): void {
  page.documentElement.lang = HTML_LANG[lang];
  page.title = TITLE[lang];
}

export interface LangContext {
  readonly lang: Lang;
  /** 取当前语言的那一份。 */
  readonly t: (text: Text) => string;
  /** 换成另一种语言，并记在这个浏览器里。 */
  readonly switchLang: () => void;
}

const Context = createContext<LangContext | null>(null);

export function LangProvider({ children }: { children: ReactNode }) {
  const [lang, setLang] = useState(() => initialLang(readStoredLang(), navigator.languages));

  // 打开时设一次，之后每次切换再设。
  useEffect(() => {
    applyLang(lang, document);
  }, [lang]);

  const value = useMemo<LangContext>(
    () => ({
      lang,
      t: (text) => text[lang],
      switchLang: () => {
        const next = otherLang(lang);
        storeLang(next);
        setLang(next);
      },
    }),
    [lang],
  );
  return <Context value={value}>{children}</Context>;
}

export function useLang(): LangContext {
  const value = useContext(Context);
  if (value === null) {
    throw new Error("useLang 要在 LangProvider 里面用");
  }
  return value;
}
