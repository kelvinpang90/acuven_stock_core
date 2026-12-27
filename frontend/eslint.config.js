import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const STORAGE = "会话、CSRF 令牌、用户名与草稿只放页面内存（docs/ADMIN_FRONTEND.md 第 6.2 节）。";
const RAW_HTML = "服务端文本一律经 React 转义显示（docs/ADMIN_FRONTEND.md 第 6.2 节）。";
const ONE_LANGUAGE =
  "页面文字中英各一份，写成 t({ zh, en })（docs/ADMIN_FRONTEND.md 第 4.7 节）。";
const BROWSER_STORES = ["localStorage", "sessionStorage", "indexedDB"];
// 汉字与全角标点；esquery 的选择器里直接写成正则。
const CHINESE = "/[\\u3000-\\u303f\\u3400-\\u9fff\\uff00-\\uffef]/";
const NODE_SCRIPTS = ["eslint.config.js", "scripts/**/*.mjs"];

const banGlobals = (names) => ["error", ...names.map((name) => ({ name, message: STORAGE }))];

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**"] },

  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  // 要 `configs.flat` 下的那一份；顶层同名配置是旧 eslintrc 形状，在 flat config 里会报错。
  reactHooks.configs.flat["recommended-latest"],

  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      globals: globals.browser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },

  // 页面的安全约束（设计第 6.2 节）。
  {
    rules: {
      "no-restricted-globals": banGlobals(BROWSER_STORES),
      // 不限定对象：window、globalThis、self 与别名上的都拦；解构也拦。
      "no-restricted-properties": [
        "error",
        ...[...BROWSER_STORES, "cookie"].map((property) => ({ property, message: STORAGE })),
      ],
      "no-restricted-syntax": [
        "error",
        ...["JSXIdentifier[name", "Identifier[name", "Literal[value"].map((node) => ({
          selector: `${node}='dangerouslySetInnerHTML']`,
          message: RAW_HTML,
        })),
        // JSX 的正文、属性与 {"…"} 里直接写中文。拦不住写死的英文，也拦不住三元、&& 与模板字符串里的。
        ...["JSXText", "JSXAttribute > Literal", "JSXExpressionContainer > Literal"].map((node) => ({
          selector: `${node}[value=${CHINESE}]`,
          message: ONE_LANGUAGE,
        })),
      ],
      "no-eval": "error",
      "no-new-func": "error",
    },
  },

  // 唯一的例外（设计第 6.2 节）：界面语言记在 localStorage 里。只放开直接写的 localStorage，
  // 其余几项照旧；同名规则会整条替换，所以把剩下的写全。
  {
    files: ["src/lib/lang.tsx"],
    rules: {
      "no-restricted-globals": banGlobals(BROWSER_STORES.filter((name) => name !== "localStorage")),
    },
  },

  // 不在 tsconfig 里的 Node 脚本：不做带类型的检查。分成两项：disableTypeChecked 自带 languageOptions。
  { files: NODE_SCRIPTS, languageOptions: { globals: globals.node } },
  { files: NODE_SCRIPTS, ...tseslint.configs.disableTypeChecked },
  // 这份配置自己要写出被禁的名字。
  { files: ["eslint.config.js"], rules: { "no-restricted-syntax": "off" } },
);
