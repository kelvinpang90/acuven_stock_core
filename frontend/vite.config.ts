import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Core 在 /admin/ 下提供构建产物（app/api/admin_static.py），资源地址都以 /admin/assets/ 开头。
  base: "/admin/",
  plugins: [react()],
  server: {
    // 只监听 localhost，端口被占就报错，不悄悄换一个。
    // 要用 localhost 打开：Chrome 把它当安全上下文，会话的 __Host- cookie 不用 HTTPS 也能存与发（实测）。
    host: "localhost",
    strictPort: true,
    // `npm run dev` 时把后台接口转给本机直接跑的 Core（uvicorn 默认 8000 端口，后台开关为真）。
    proxy: { "/api/": "http://localhost:8000" },
  },
  test: {
    // 骨架还没有测试文件；之后的任务加上 lib/ 与 api/ 的测试。
    passWithNoTests: true,
  },
});
