// 构建产物检查（docs/ADMIN_FRONTEND.md 第 6.3 节）：`npm run check:dist`，在 `npm run build` 之后跑。
// 后台页面的内容安全策略不许内联脚本与样式，也不从别处加载东西；产物违反时在合并前就失败。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const ASSET_PREFIX = "/admin/assets/";

// 产物里允许出现的地址，逐条精确匹配，都来自 react-dom，只是名字，不会去请求。
const ALLOWED_URLS = new Set([
  "http://www.w3.org/1998/Math/MathML",
  "http://www.w3.org/1999/xlink",
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/XML/1998/namespace",
  // 生产构建的报错文字里给人看的链接，后面拼错误编号。
  "https://react.dev/errors/",
]);

const problems = [];

function checkIndex(html) {
  for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>(.*?)<\/script\s*>/gis)) {
    if (body.trim() !== "" || !/\ssrc\s*=/i.test(attributes)) {
      problems.push("index.html: 有内联脚本");
    }
  }
  if (/<style\b/i.test(html)) {
    problems.push("index.html: 有 <style> 标签");
  }
  for (const [tag] of html.matchAll(/<[a-z][^>]*>/gi)) {
    if (/[\s"'/]on[a-z]+\s*=/i.test(tag)) {
      problems.push(`index.html: 有 on 开头的属性：${tag}`);
    }
    if (/[\s"'/]style\s*=/i.test(tag)) {
      problems.push(`index.html: 有 style 属性：${tag}`);
    }
  }
  const resources = [...html.matchAll(/\s(?:src|href)\s*=\s*["']?([^"'\s>]*)/gi)].map((m) => m[1]);
  if (resources.length === 0) {
    problems.push("index.html: 没有引用任何资源");
  }
  for (const resource of resources) {
    if (!resource.startsWith(ASSET_PREFIX)) {
      problems.push(`index.html: 资源地址不以 ${ASSET_PREFIX} 开头：${resource}`);
    }
  }
}

function checkUrls(name, text) {
  for (const [url] of text.matchAll(/https?:\/\/[^\s"'`<>\\)]*/gi)) {
    if (!ALLOWED_URLS.has(url)) {
      problems.push(`${name}: 不在允许清单里的地址：${url}`);
    }
  }
}

if (!existsSync(join(DIST, "index.html"))) {
  problems.push("dist/index.html 不存在，先跑 npm run build");
} else {
  checkIndex(readFileSync(join(DIST, "index.html"), "utf8"));
  for (const entry of readdirSync(DIST, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && /\.(?:html|m?js|css)$/i.test(entry.name)) {
      const path = join(entry.parentPath, entry.name);
      checkUrls(relative(DIST, path), readFileSync(path, "utf8"));
    }
  }
}

if (problems.length > 0) {
  console.error(problems.map((problem) => `- ${problem}`).join("\n"));
  process.exitCode = 1;
} else {
  console.log("dist 检查通过");
}
