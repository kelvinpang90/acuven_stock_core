import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const STORAGE = "会话、CSRF 令牌、用户名与草稿只放页面内存（docs/ADMIN_FRONTEND.md 第 6.2 节）。";
const RAW_HTML = "服务端文本一律经 React 转义显示（docs/ADMIN_FRONTEND.md 第 6.2 节）。";
const BROWSER_STORES = ["localStorage", "sessionStorage", "indexedDB"];
const NODE_SCRIPTS = ["eslint.config.js", "scripts/**/*.mjs"];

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
      "no-restricted-globals": [
        "error",
        ...BROWSER_STORES.map((name) => ({ name, message: STORAGE })),
      ],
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
      ],
      "no-eval": "error",
      "no-new-func": "error",
    },
  },

  // 不在 tsconfig 里的 Node 脚本：不做带类型的检查。分成两项：disableTypeChecked 自带 languageOptions。
  { files: NODE_SCRIPTS, languageOptions: { globals: globals.node } },
  { files: NODE_SCRIPTS, ...tseslint.configs.disableTypeChecked },
  // 这份配置自己要写出被禁的名字。
  { files: ["eslint.config.js"], rules: { "no-restricted-syntax": "off" } },
);
