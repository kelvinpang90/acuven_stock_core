# 后台前端设计

> 版本：**0.12 · 日期：2027-01-01 · 状态：0.12 的改动（第 2.8 节登录记录、第 11 节的 F26）Kelvin 2027-01-01 随视觉稿批准；0.1 经 Kelvin 2026-11-24 批准（PR #195）；0.2 的改动（第 2.2 节“待生效”的判法，随契约 0.24）Kelvin 同日批准（PR #197）；0.3 的改动（第 9 节 G4、G8 与已有查找同一路径、按参数分模式）Kelvin 2026-11-30 定（PR #297）；0.4 的改动（第 2.5～2.7 节与第 11 节的 F22～F24：平台订单的改正事件、从平台拉规格列表逐行确认、平台运营日志标签页；及第 4.4 节 `platform_time` 的提交格式）Kelvin 2026-12-07 批准（PR #307）；0.5 的改动（缺口 G6 并入 CORE-TASK-116，第 2.2 节连接一行）Kelvin 2026-12-08 在当日计划里定做；0.6 的改动（第 3.1、3.3、8、11 节的登录验证码，随 [ADMIN_AUTH.md](ADMIN_AUTH.md) 0.4）Kelvin 2026-12-27 批准（PR #394）；0.7 的改动（第 4.7 节的中英双语界面及它牵动的各节）Kelvin 2026-12-27 批准（PR #398）；0.8 的改动（第 2.1、2.2 节更正页的网址多带 SKU 与记录时间）Kelvin 2026-12-27 随视觉稿定稿批准，第 4.4 节流水“最近几天”的起点按浏览器时钟算是登记时照视觉稿补的写法（PR #411）；0.9 的改动（第 2.1、2.4 节从订单详情登记下一步）Kelvin 2026-12-30 随视觉稿定稿批准，第 2.2、2.4、4.3 节另有几处是登记时补的，见第 13 节；0.10 的改动（第 2.1、2.2 节的连接、告警、总览与配额页的平台情况）Kelvin 2026-12-30 随视觉稿定稿批准，登记时补的几处见第 13 节；0.11 的改动（第 2.5～2.7 节的写法）Kelvin 2026-12-31 随视觉稿定稿批准，登记时补的几处见第 13 节**。批准之后才登记前端任务（工作包 P3i 起，[PLATFORM_CHANNELS.md](PLATFORM_CHANNELS.md) 第 14.2 节）；设计有改动时，改动部分的批准作废、须重新批准。
> 依据：[CONTRACT_V1.md](CONTRACT_V1.md) 0.23 的 §3.1、§3.2、§6.2、§6.8、§7.1（后台表单防重复）、§8.1、§8.3、§8.6 第 2 条（后台接口、检查顺序、两种响应形状、页面表）、§10 第 3 条（角色表）；[ADMIN_AUTH.md](ADMIN_AUTH.md) 0.3 第 5 节；[PLATFORM_CHANNELS.md](PLATFORM_CHANNELS.md) 0.2 第 4～8 节；[PRODUCTION_RUNBOOK.md](PRODUCTION_RUNBOOK.md) 第 1.5b、1.7 节；`.platform/tasks.yaml` 里 CORE-TASK-095～127 写定的后台接口；0.4 的三处另依据契约 0.26 的 §5.10“改正事件”与 CORE-TASK-112、160～163 写定的接口与约定。
> 本文只定前端怎么做、调哪些接口、后端还缺什么；**不改契约；除第 9 节 G4、G8 与 G6（0.5）写明的几处外不改已登记任务**。第 9 节列出的后端缺口要另行登记（要改契约的先改契约）。
> 2026-11-24 Kelvin 已定的四项取舍：不用 UI 组件库；前端任务一次全部登记；CI 新开 `frontend` job；V1 先不启用浏览器验收（第 10 节）。

## 0. 一页看懂

- 前端放在本仓库 `frontend/`，Vite ＋ React ＋ TypeScript，只依赖 `react`、`react-dom`（同 acuven-shop 的前端），不用组件库、不用路由库、不引外部 CDN。
- 构建产物在镜像构建时打进 Core 镜像，由 **Core 进程自己在 `/admin/` 下提供**（后台开关为真时才挂上），不另起前端容器：边缘反向代理只把 `/admin/` 与 `/api/` 转给生产 Core（契约 §10 第 5 条）。
- 会话 cookie 是 HttpOnly 的，页面拿不到；CSRF 令牌、用户名、表单内容只在页面内存里，**不写 localStorage、sessionStorage、IndexedDB 或 cookie**；唯一的例外是界面语言（0.7，第 4.7 节）。
- （0.7）界面有简体中文和英文两种，随时可以切换（第 4.7 节）。本文别处写的界面文字都是中文那一份，英文照第 4.7 节。
- 每个写表单打开时生成一个提交键（`adm:` 加 ULID）放进 `Idempotency-Key`；结果未知时用同一个键重试，成功或得到确定的拒绝后换新键（契约 §7.1）。
- 前端检查（lint、类型检查、vitest、构建）只在 CI 的 `frontend` job 跑，不写进任何任务的 `allowed_commands`。
- 页面按契约 §8.6 第 2 条的页面表做，共 11 组；拆成 21 个任务（1 个后端、20 个前端，第 11 节），另有 11 处后端缺口（第 9 节）。0.4 另加 3 个前端任务（F22～F24），0.7 另加 1 个（F25），0.12 另加 1 个（F26）。

## 1. 技术栈与构建

### 1.1 依赖

| 项 | 取法 | 理由 |
| --- | --- | --- |
| 框架 | React 19、TypeScript、Vite；版本与 acuven-shop 前端当时锁定的大版本一致 | 原 Inventory 设计与网店都是这套；同一个人维护两套前端 |
| 运行依赖 | 只有 `react`、`react-dom` | Kelvin 2026-11-24 定不用组件库（见下） |
| 开发依赖 | `typescript`、`vite`、`@vitejs/plugin-react`、`vitest`、`eslint`、`@eslint/js`、`typescript-eslint`、`eslint-plugin-react-hooks`、`globals`、`@types/react`、`@types/react-dom`、`@types/node`；与 acuven-shop 相同的一组 | 不多加 |
| 路由 | 自写：`history.pushState` 加一张路由表（路径模式 → 页面组件），约 60 行 | 页面十来个、都是平的两层路径，路由库省不了多少 |
| 表格、表单、对话框、分页、提示条 | 自写十来个小组件（第 1.3 节） | 同上 |
| 样式 | 一个全局 CSS 文件（`frontend/src/styles.css`），系统字体，不用 CSS-in-JS | 严格 CSP 下不能有运行时注入的 `<style>`（第 6 节） |
| Node | 24（与 acuven-shop 的 CI 与 Dockerfile 一致） | 两边漂移会出现“CI 绿而镜像构建失败” |

**不用组件库的取舍**（Kelvin 2026-11-24 定）：完整组件库（Ant Design、Mantine 等）多数在运行时注入 `<style>`，CSP 要放开 `style-src 'unsafe-inline'` 或另配 nonce，包也大、升级负担重；无样式组件库（Radix 一类）对话框、下拉的可访问性更好，但多一批要跟着升级的依赖。代价：表格、表单、对话框要自己写，页面朴素。
另一个好处：页面任务不改 `package.json` 与锁文件，Worker 不需要装依赖（第 10.3 节）。

### 1.2 目录

```text
frontend/
  package.json  package-lock.json  index.html  vite.config.ts  eslint.config.js
  tsconfig.json  tsconfig.app.json  tsconfig.node.json
  scripts/check-dist.mjs      构建产物检查（第 6.3 节）
  src/
    main.tsx  App.tsx  styles.css
    lib/       纯逻辑：请求、错误分类、提交键、ULID、分页、时间、CSV、引用生成、（0.7）界面语言（都有 vitest 测试）
    api/       每组接口一个模块：请求与响应的类型、调用函数（纯函数部分有测试）
    components/  通用组件
    pages/     每页一个目录
```

- **逻辑放纯函数**：凡是能不依赖 DOM 的（错误分类、提交键的换与不换、分页何时停止、时间换算、CSV 解析、配额页的 `F'` 预览、表单正文的拼法），都写成 `lib/` 或 `api/` 里的纯函数，用 vitest 测；组件只接线。同 Core 的“领域规则写成纯函数”，也因为 acuven-shop 的前端同样没有引入 jsdom 与测试库。
- Vite 的 `base` 为 `/admin/`，产物里资源的地址都是 `/admin/assets/<名字>.<hash>.<扩展名>`。

### 1.3 通用组件（骨架任务写好，页面任务只用）

按文件归并，免得一个任务的允许路径超过 12 个：
`components/Layout.tsx`（左侧导航、顶栏、横幅区）；`components/table.tsx`（`DataTable`：列定义、空状态、加载与错误三态；`Pager`：上一页、下一页）；`components/form.tsx`（`FormField`：标签、提示、字段错误；`SubmitButton`：提交中禁用、结果未知时变成“用同一提交重试”；`ConfirmDialog`：原生 `<dialog>`；`SkuPicker`：输入 SKU 编码，经 `GET /api/v1/admin/skus?sku_code=` 换成 `sku_id`，库存命令只收 `sku_id`，契约 §6.2 第 3 条）；`components/display.tsx`（`Notice`：成功、警告、错误三种提示条，错误带 `request_id`；`TimeText`：第 4.4 节；`Qty`：整数，负数红色）；`components/ReloginDialog.tsx`（第 3.3 节）。

### 1.4 怎么打包进镜像、由谁提供

- **Dockerfile 加一个构建阶段**（照 acuven-shop 前端 Dockerfile 的写法）：`FROM node:24-slim AS admin-frontend`，先只拷 `package.json` 与 `package-lock.json` 跑 `npm ci --no-audit --no-fund`，再拷源码跑 `npm run build`。
  运行阶段 `COPY --from=admin-frontend /src/dist ./admin_static`（落在现有 `WORKDIR` 下）。运行镜像里没有 node。两个实例用同一个镜像，Demo 上后台开关为假，不挂这些文件。
- **`.dockerignore`** 加 `frontend/node_modules` 与 `frontend/dist`（现有的 `*.md`、`docs`、`tests` 排除照旧）。
- **由 Core 提供**：新模块 `app/api/admin_static.py`，`create_app` 只在后台开关为真时挂上（同登录接口的挂法）：

  | 请求 | 回答 |
  | --- | --- |
  | `GET`/`HEAD /admin/assets/<文件名>` | 目录里有这个文件就回它，`Cache-Control: public, max-age=31536000, immutable`（文件名带内容 hash）；没有就回 Core 格式的 404。文件名只收 `[A-Za-z0-9._-]`，不跟随 `..` 与子目录 |
  | `GET`/`HEAD /admin/` 与 `/admin/<页面路径>`（最后一段不含 `.`） | 回 `index.html`，`Cache-Control: no-cache`（部署后下次打开就拿到新入口）。页面路由在浏览器里分，服务端不认页面名 |
  | 其他方法 | 405（Core 格式） |
  | `/admin`（没有结尾斜杠） | 反向代理只转发 `/admin/` 前缀，到不了 Core；不处理 |

  - 静态文件**不要求登录**：里面没有数据，数据都经 `/api/v1/admin/…` 取。所以平台授权回调 303 跳回 `/admin/connections?oauth=…` 时（CORE-TASK-126；这一跳来自平台，`SameSite=Strict` 的会话 cookie 不随它带来），页面照样能打开，之后页面自己发的同源请求会带上 cookie。
  - 目录位置：默认是进程工作目录下的 `admin_static/`（即镜像的 `WORKDIR`）；`create_app` 接受测试传入别的目录。**开关为真而目录里没有 `index.html`**（本地开发、集成测试没构建前端）：`/admin/` 下回 Core 格式的 404，启动时记一条警告，不拒绝启动。
  - 响应头见第 6.1 节。不新增配置项（不碰 `app/config.py`、`.env.example`）。
- **CI 核对镜像**：`integration` job 已有的 “Image builds” 一步之后，加一步在构建出的镜像里检查 `admin_static/index.html` 存在（`docker run --rm <镜像> test -f admin_static/index.html`）。

## 2. 页面清单

### 2.1 路由与导航

| 导航分组 | 路径（都在 `/admin/` 下） | 页面 |
| --- | --- | --- |
| — | `login` | 登录 |
| 总览 | `stock`（`/admin/` 跳到这里） | 库存总览 |
| | `stock/<sku_id>` | 一个 SKU：配额表单、配额变更记录、平台商品、流水入口 |
| 目录 | `catalog`、`catalog/products/<product_id>`、`catalog/skus/<sku_id>` | 商品与 SKU |
| | `catalog/imports/new`、`catalog/imports/<import_id>` | 目录导入 |
| | `listings`、`listings/from-platform?channel_id=` | 平台商品、从平台拉规格列表逐行确认（第 2.6 节） |
| 库存 | `stock-imports/new`、`stock-imports/<import_id>`、`go-live` | 期初与上线切换 |
| | `receipts/new`、`adjustments/new`、`corrections/new?sku_id=&entry_id=&recorded_at=` | 收货、不可售与报损、更正 |
| | `counts/new`、`counts/<count_id>` | 盘点 |
| 平台订单 | `platform-orders`、`platform-orders/<platform_order_row_id>`、`platform-orders/<platform_order_row_id>/corrections/new?event_row_id=` | 平台订单列表、待处理、详情、改正事件（第 2.5 节） |
| | `platform-orders/register`、`platform-orders/register?platform_order_row_id=` | 人工登记；从订单详情登记下一步（0.9，第 2.4 节） |
| | `manual-checks` | 人工核对 |
| 平台 | `connections` | 连接 |
| | `alerts` | 告警与“继续销售或手动停售” |
| | `reconciliations`、`invariants` | 对账、不变量自查 |
| 审计 | `audit/ledger`、`audit/catalog-changes`、`audit/allocation-changes`、`audit/platform-ops`、`audit/logins` | 流水、目录变更、配额变更、平台运营日志（第 2.7 节）、登录记录（0.12，第 2.8 节；平台订单与事件在平台订单详情里看） |

- 列表页的筛选条件放进查询串（刷新与分享链接还在）；**查询串只放 ID、枚举值与日期**，不放用户名、备注或任何自由文本。
- 顶栏：用户名、会话到期时间（第 4.4 节的格式）、（0.7）语言切换、退出；池选择（V1 每租户一个池，只有一个时不显示，取 `GET /api/v1/admin/pools` 的第一个）。
- 横幅区（每次切换页面时刷新，不轮询）：有未确认告警时“有未确认的告警”（取 `GET /api/v1/admin/alerts?acked=false&limit=1` 是否有项，不数条数）；人工模式的入口人工核对已逾期时“<平台> 人工核对已逾期”（从 `GET /api/v1/admin/connections` 取 `mode` 为 `manual` 的入口，各取一次 `GET /api/v1/admin/manual-checks?channel_id=&limit=1` 的 `overdue`；V1 两个入口，最多两次）；自动写平台暂停已设上时“自动写平台已暂停”（缺口 G5，CORE-TASK-151）。（0.10）横幅指向的那一页自己不显示这一条；三条各读各的，读失败的那一条不显示。

### 2.2 每页调哪些接口、显示什么

“写”一列的按钮都按第 4.2 节处理提交键。“角色”是契约 §10 第 3 条的角色表里该命令接受的角色；V1 每个管理员都持有三个角色（契约 §8.6 第 2 条），所以**按钮一律显示**，不按角色隐藏（第 2.3 节）。

| 页面 | 读 | 写（角色） | 内容要点 |
| --- | --- | --- | --- |
| 登录 | `GET /api/v1/admin/session` | `POST`、`DELETE /api/v1/admin/session`；（0.6）`POST /api/v1/admin/session/captcha` | 第 3 节 |
| 库存总览 | `GET /api/v1/admin/pools`；`GET /api/v1/admin/pools/{pool_id}/stock-overview?after=&limit=` | — | 每个 SKU 一行：`sku_code`、SKU 状态、`stock_balance`、`reserved`、`unavailable`、`paid_pending_dispatch`、`available`、`S`、每个平台入口的 `Q` 与 `pending`（入口按 `channel_id` 升序成列，列头写平台）、`F`（为负标“超额”，红色）、异常标记（某入口 `review_hold` 为真标“待核对”；人工模式下 `manual_confirmed_quota` 与 `quota` 不等、或从没确认过而 `quota` 大于 0 时标“待生效”（契约 0.24 §3.2 的判法），[PLATFORM_CHANNELS.md](PLATFORM_CHANNELS.md) 第 6.2 节）。平台读数与最近发布结果、本次读取的数据库时间依赖缺口 G1、G2。（0.10）总览每个入口只加“平台上”一列：最近读到的数、时间，与“不一样”“没写成”两个标签；写过去的目标数、结果与时间只在配额页写。页内按 `sku_code` 过滤只过滤已载入的这一页 |
| SKU 详情与配额 | 同上（取这个 SKU 那一行，见缺口 G3）；`GET /api/v1/admin/allocation-changes?pool_id=&sku_id=`；`GET /api/v1/admin/listings?sku_id=` | `POST /api/v1/admin/allocations`（`stock_admin`） | 表单：`S` 与每个平台入口的 `Q`，`reason` 必填；只提交改了的入口（`expected_quota` 取页面上读到的值），`expected_version` 取 `allocation_version`。表单旁实时显示按新值算的 `F'`（只是预览，判定以服务端锁内为准，契约 §3.1）。冲突见第 5.3 节。（0.10）改配额与平台商品之间加“两个平台现在的情况”：人工模式写上次确认的数，待生效时在这里确认已生效；自动模式写最近写过去与读到的数，待核对时在这里解除 |
| 商品与 SKU | `GET /api/v1/admin/products/{product_id}`、`GET /api/v1/admin/skus/{sku_id}`、`GET /api/v1/admin/skus?sku_code=&barcode=&ids=`（CORE-TASK-101 沿用 `/v1` 的三个读）；没有分页列表，见缺口 G4 | 新建、修改（带 `expected_version`）、停用、重新启用商品与 SKU（`catalog_admin`） | 首页是按 `sku_code` 或条码查找；缺口 G4 补上之前，另从库存总览列出有余额行的 SKU。停用遇 409 `SKU_HAS_ACTIVE_LISTINGS` 时给出到平台商品页（按这个 SKU 过滤）的链接。不做 SKU 合并（契约 §8.6 第 2 条） |
| 目录导入 | `GET /api/v1/admin/catalog-imports/{import_id}` | 预览、确认（`catalog_admin`） | 选 CSV 文件，在浏览器里解析成 `{"rows": [...]}`（第 4.6 节），超过 100 行直接提示拆成几次导入，不发请求；预览结果逐行显示状态与原因、汇总；确认只执行合格的行，结果逐行列出。`import_id` 放进页面路径，刷新后能接着确认；过期 409 `IMPORT_EXPIRED` 时提示重新预览 |
| 平台商品 | `GET /api/v1/admin/listings?channel_id=&sku_id=&status=&after=&limit=`、`GET /api/v1/admin/listings/{listing_id}` | 挂上、改挂、解除（`catalog_admin`） | 挂上表单：入口、平台商品 ID、规格 ID（没有规格填 `-`）、SKU、原因；改挂与解除带 `expected_version`。错误码 `LISTING_ALREADY_LINKED`、`LISTING_SKU_TAKEN`、`LISTING_HAS_QUOTA` 各有一句说明与下一步（例如“先把这个入口的配额减到 0”链到 SKU 详情）。“从平台拉规格列表逐行确认”见第 2.6 节（缺口 G7，CORE-TASK-162）；读不了时照卖家后台手填 |
| 期初与上线切换 | `GET /api/v1/admin/stock-imports/{import_id}`、`GET /api/v1/admin/pools/{pool_id}` | 期初预览、确认、池切 live（`stock_admin`） | 期初的 CSV 解析同目录导入；期初之前库存总览是空的，所以 CSV 的 SKU 列填 `sku_code`，页面按不重复的编码逐个调 `GET /api/v1/admin/skus?sku_code=` 换成 `sku_id`（V1 不到 100 个，顺序调用），找不到的编码在浏览器里报出、不发期初请求（缺口 G4 补上后改为一次读出）。池切 live 用确认对话框，写明“切换后不能回到初始化，期初一律被拒”；切换后提示下一步：已付款未发货的平台订单去人工登记补进 Core（[PLATFORM_CHANNELS.md](PLATFORM_CHANNELS.md) 第 6.1 节第 3 步） |
| 收货 | — | `POST /api/v1/admin/receipts`（`stock_operator`、`stock_admin`） | 行：SKU、件数；`receipt_ref` 与各行 `line_ref` 由页面生成（第 4.5 节）；`reason_code` 可选、`note` 可选、`occurred_at` 可选。成功后显示写后的四个量 |
| 不可售与报损 | — | `POST /api/v1/admin/unavailable-adjustments`（标不可售、恢复可售：`stock_operator`、`stock_admin`；报损：`stock_admin`） | 动作三选一，`reason_code` 必填；`QUANTITY_EXCEEDS_UNAVAILABLE`、`INSUFFICIENT_STOCK` 的 `details` 逐行显示 |
| 更正 | `GET /api/v1/admin/ledger`（从流水页的某一条进入） | `POST /api/v1/admin/corrections`（`stock_admin`） | 只从流水页“更正这条”进入，带着原流水；`ENTRY_NOT_CORRECTABLE` 的 `reason` 为 `already_corrected` 时提示“这条已被更正过”，链到这个 SKU 的流水（没有按单据读更正的接口）。（0.8）也没有按 `entry_id` 读单条流水的接口：网址另带这条的 `sku_id` 与 `recorded_at`（服务端给的原文），打开时用 `sku_id` 与 `from=recorded_at` 读一次流水、从里面找这条，刷新后也找得到；三项缺一或找不到时写没有找到要更正的流水 |
| 盘点 | `GET /api/v1/admin/counts/{count_id}`、`GET /api/v1/admin/counts?pool_id=&status=&after=&limit=` | 开单、提交实数、确认、取消（开单、提交、取消：`stock_operator`、`stock_admin`；确认：`stock_admin`） | 开单后 `count_id` 放进路径。提交实数前页面提醒“先停止在平台上交运这些 SKU；人工模式下先把交运登记完”（[PLATFORM_CHANNELS.md](PLATFORM_CHANNELS.md) 第 6.3 节）；409 `INBOX_NOT_DRAINED` 时列出 `details.sku_ids`，等收件箱处理完再用**新的提交**重交。分批提交实数是两次提交、两个键（契约 §7.1）。（0.9）开单与盘点单列表在同一页，默认只看未确认的（缺口 G8，CORE-TASK-157）；确认要选原因（定期盘点、发现数不对、其他），确认与取消都先弹确认框 |
| 平台订单与待处理 | `GET /api/v1/admin/platform-orders?channel_id=&stage=&attention=&after=&limit=`、`GET /api/v1/admin/platform-orders/{platform_order_row_id}` | 待处理重试、映射补上后继续处理、关闭平台已取消的待处理单（`stock_operator`、`stock_admin`）；清除已确认单的待处理标记、记已知差异见缺口 G5；改正事件见第 2.5 节 | 列表预设两个视图：“待处理”（`stage=held`）与“有标记”（`attention=any`）。详情：订单头、各行（接口不给已知差异的说明文字）、事件按时间列出（来源、动作、结果、结果码）。三个按钮在 `held` 时显示；能不能做由服务端判，被拒按第 5 节显示。（0.9）标记按中文名显示并附原码；标记的筛选只有不限、有标记与各种标记，接口没有“没有标记”。右上角的“登记下一步”见第 2.4 节。已确认之后被拒的事件上的“改正”与“已改正”标记见第 2.5 节。（0.10）记已知差异的对话框写明对账会跳过这整张订单、记了不能撤 |
| 人工登记 | `GET /api/v1/admin/pools`（取 `platform` 入口）；`GET /api/v1/admin/listings?channel_id=` | `POST /api/v1/admin/platform-orders/events`（`stock_operator`、`stock_admin`） | 第 2.4 节 |
| 人工核对 | `GET /api/v1/admin/pools`（取 `platform` 入口与 `connection_mode`）；`GET /api/v1/admin/manual-checks?channel_id=&after=&limit=`（带 `overdue`） | `POST /api/v1/admin/manual-checks`（`stock_operator`、`stock_admin`） | 每个平台入口一栏；（0.9）自动模式与已停用的只显示以前的核对，没有表单与逾期。人工模式的：是否逾期（只用服务端给的 `overdue`，不在浏览器算）、最近的核对。表单：起止时间（起点默认上一次的 `checked_until`）、是否发现差异、说明。`checked_until` 晚于数据库当前时间会被 422：表单的“填到现在”按钮填浏览器时间减 1 分钟，被拒时提示“结束时间不能晚于服务器当前时间” |
| 连接 | `GET /api/v1/admin/connections` | 授权、断开、切换模式（`stock_admin`）；设上与解除自动写平台暂停见缺口 G5 | 每个入口：平台、店铺 ID、模式、状态、能力、令牌是否存在与到期时间、最近刷新与同步时间、收件箱积压与最早未处理事件的时间。“授权”：`POST …/authorize` 成功后立即用 `location.assign(redirect_path)` 整页跳到返回的路径（同源，再 303 到平台）。这个跳转接口出错时（state 过期、用过、不是本会话发起的、主密钥或适配器缺）也 303 跳回 `/admin/connections?oauth=expired|failed`（缺口 G6，0.5 并入 CORE-TASK-116），不会把 JSON 显示出来。页面带 `?oauth=authorized|failed|expired` 打开时显示对应提示，然后用 `history.replaceState` 去掉这个参数。切到自动前列出运行手册第 1.7 节的前两步让管理员逐项勾选，再提交；`MANUAL_CHECK_OVERDUE` 与 `STATE_CONFLICT`（`manual_events_after_check`）各给一句下一步；成功后显示 `takeover_at`，并提示“马上手动发起一次对账”（链到对账页）。（0.10）切换要填原因，切到人工不用勾选；没有连接时不能切到自动；自动写平台的暂停与恢复放在这一页最下面 |
| 告警 | `GET /api/v1/admin/alerts?acked=&after=&limit=` | 确认告警、记“继续销售或手动停售”（`stock_operator`、`stock_admin`） | 默认未确认；每条显示种类、对象（入口、SKU、平台订单可点进去）、首次发出、通知次数、是否已转超时待办。已确认的 409 `STATE_CONFLICT`（`already_acked`）当作成功刷新。（0.10）记决定的表单在这一页下方，写明只是记录、不会真的停售 |
| 对账 | `GET /api/v1/admin/reconciliations?after=&limit=` | 手动发起（`stock_admin`） | 列出每次对账的触发方式、发起人、起止时间、差异数；未结束的显示“还没结束”（0.10：中途出错的那次没有结束时间，超过 15 分钟的可以再发起）。409 `reconcile_pending` 提示“已有一次手动对账在进行，15 分钟内不能重复发起” |
| 不变量自查 | `GET /api/v1/admin/ops/invariants` | — | 每一项的结果与违反的明细，原样表格化。（0.10）六项用大白话写各查什么；有对不上的时提醒先别用盘点或更正去凑数、截图发给开发 |
| 审计 | `GET /api/v1/admin/ledger?pool_id=&sku_id=&from=&to=&after=&limit=`、`GET /api/v1/admin/catalog-changes?object_id=&after=&limit=`、`GET /api/v1/admin/allocation-changes?pool_id=&sku_id=&after=&limit=`、`GET /api/v1/admin/platform-ops-log?action=&after=&limit=`、（0.12）`GET /api/v1/admin/login-attempts?outcome=&after=&limit=` | — | 五个标签页。流水要先选 SKU（接口要求）；能更正的几类流水可“更正这条”（契约 §6.7）。显示 `actor_ref`、`actor_role`、`request_id`；`changes`、`deltas` 这类 JSON 按键值对展开显示。（0.10）目录变更可按 SKU 编码、商品 ID 或平台商品记录 ID 筛，编码先换成 ID，网址里只放 ID；操作人、角色与请求编号收在每行的详情里。平台运营日志见第 2.7 节（缺口 G9，CORE-TASK-163） |

**空状态**：每个列表都有一句说明下一步的空状态，例如库存总览“这个池还没有余额行：先做期初导入”，平台订单“待处理”视图“没有待处理的平台订单”，告警“没有未确认的告警”。
**错误状态**：列表或详情读失败时，表格区域换成错误提示条（第 5 节的文字＋`request_id`）与“重试”按钮，不显示旧数据冒充新数据。

### 2.3 角色与按钮

- 前端为每个写按钮登记它要的角色（`lib/roles.ts`，一张从命令到“接受的角色”的表，抄契约 §10 第 3 条），V1 不用它隐藏按钮：`GET /api/v1/admin/session` 不返回角色，而每个管理员都持有三个角色。
- 以后分操作员与管理员时（契约 §8.6 第 2 条“加一张账号的角色表”），会话响应要加角色（第 9 节 G10，那时再登），页面按这张表隐藏或禁用按钮。服务端的 403 `FORBIDDEN` 始终是最终把关。
- **按状态禁用**（与角色无关）：例如盘点单已确认时只读、自动写平台暂停已设上时“设上”不可用（[PLATFORM_CHANNELS.md](PLATFORM_CHANNELS.md) 第 5 节）、池已 live 时期初入口不显示。

### 2.4 人工登记

[PLATFORM_CHANNELS.md](PLATFORM_CHANNELS.md) 第 6.2 节第 2、4 条：登记后先复核再提交；提交之前可以改或作废。

- 一次登记一个事件：入口 → 平台订单号 → 动作（新订单、待发货、取消、交运、退货验收）→ 按动作显示的字段（行、平台商品与规格、件数、发生时间；交运、已确认后的取消、退货要填平台的包裹、退款、退货 ID，或勾选“平台没有给 ID”）。`payload` 按 CORE-TASK-106 引用的 `parse_payload` 规则在 `api/manualEvents.ts` 里拼（CORE-TASK-142 登记的文件名），字段名与取值以实现任务时的代码为准。
- “复核”是只读的摘要页，显示将要提交的全部内容；“返回修改”回到表单，提交键不变（内容改了，键还没用过，不冲突）；“作废”清空草稿。草稿只在内存里，离开页面前有未提交的草稿时浏览器提示。
- 409 `POSSIBLE_DUPLICATE`：显示 `details` 里可能重复的单据，管理员核对后勾选“已核对，不是重复”再交（`confirm_possible_duplicate` 为真，这是新的一次提交、新键）。
- 平台订单号与各种 ID 只在请求体里，不进页面路径与查询串（登记成功后跳到详情页，路径里用的是 `platform_order_row_id`）。
- 表单上方常驻一句提示：只填平台给的编号与件数，不填顾客姓名、电话、地址（契约 §10 第 6 条）。
- （0.9）“平台没有给 ID”只在这个平台是人工模式时能勾（`GET pools` 的 `connection_mode`），别的模式服务端会拒绝。
- （0.9）没登记完就点导航时先弹“离开这一页”；关闭与刷新用浏览器自己的提示；浏览器的后退拦不住，草稿丢掉。

**登记下一步**（0.9，Kelvin 2026-12-30）：从订单详情登记这张单后面的动作，平台、订单号与各行自动带出来，不用重填。

- 网址是 `platform-orders/register?platform_order_row_id=`，只带这一个行 ID；订单号照旧不进网址。打开时重读订单，刷新后还在。
- 能登记什么照订单详情判，只决定显示，能不能做仍由服务端判（契约 §5.10 第 4 步）：

  | 阶段 | 能登记的 |
  | --- | --- |
  | 未付款 `unpaid` | 待发货、取消 |
  | 待处理 `held` | 取消；`ready_at` 为空的另有待发货。按钮是白底，主按钮留给重试或继续处理 |
  | 已确认 `committed` | 取消、交运、退货验收；有待处理标记的也一样 |
  | 已取消 `cancelled` | 没有按钮 |

  这张单的事件里有自动来的（`source` 为 `webhook` 或 `pull`）时，只有已确认的能登记退货验收，别的都没有按钮（服务端的 `auto_events_exist` 不管退货验收）。入口已停用的没有按钮。
- 件数不预填；没涉及的行空着、不提交，至少填一行。取消按阶段就知道扣没扣过库存，不再问。
- 复核、提交、被拒与结果未知同上面的人工登记。原来的登记页保留全部五种动作，登记新订单只能从那里。

### 2.5 改正事件（0.4）

（0.11）文字与样子照[视觉稿](design/admin-amend-models-ops/README.md)，与下文写法不同的以视觉稿为准，规则不变：“经过”每一条加序号；结果沿用“已处理、不用处理、没生效”，不用“已生效、已忽略、仍被拒”；改正之后又没生效的，原来那条写“改正过，第 n 条也没生效”；一项都没改也能提交，只提醒和原来的一模一样；打开时不能改正的四种原因各写一句。是不是人工模式取 `GET /api/v1/admin/pools` 的 `connection_mode`（同第 2.4 节），不另读连接列表。成功后回详情重读订单，那一句提示只在内存里传。

契约 0.26 §5.10“改正事件”：已确认之后被拒的交运、取消、退货验收，管理员改好 payload 再交一次同一动作。写用 CORE-TASK-161 的 `POST /api/v1/admin/platform-orders/{platform_order_row_id}/corrections`（`stock_operator`、`stock_admin`）；订单详情的每个事件带 `corrects_event_row_id`（不是改正事件为 `null`）。

- **详情页上的标记**：事件按 `corrects_event_row_id` 连起来。改正事件那一行写“改正第 n 条”（n 是它改正的事件在本页事件列表里的序号，点了跳到那一行）；被改正的事件写“已改正”并带上改正那一条的结果（已生效、已忽略或仍被拒），链到那一条；仍被拒的不能读成已经解决。指向的事件不在这张订单的事件里时只显示它的 ID，不报错。
- **“改正”按钮什么时候显示**：订单 `stage` 为 `committed` 且 `attention` 非空；这个事件 `result` 为 `attention`，动作是 `shipped`、`cancelled`、`return_received` 之一，还没有事件指向它。改正事件自己又被拒时，它满足同一组条件，按钮就出现在它上面（一串改正接着最后一条改，契约的前提表）。这组条件只决定显示不显示；能不能做由服务端判。连法与这组条件都写成纯函数，有测试。
- **表单页**（`platform-orders/<platform_order_row_id>/corrections/new?event_row_id=`，路径与查询串里只有这两个行 ID）：打开时读订单详情，按上一条的条件再判一次，不满足就不显示表单，写明原因并链回详情。动作取被改正的事件的，只显示、不能改。字段与第 2.4 节同一动作的相同，`payload` 用人工登记的同一套拼法；**预填被改正事件的 `payload`**（详情接口给的 `events[].payload`，与提交的是同一种格式；表单认不得的键不带过去），发生时间预填 `payload` 里的 `platform_time`（有的话）；这一项提交成带 `Z` 的 UTC 文本（第 4.4 节的例外），管理员没动它时原样带回原文、不经换算，免得没改的时间在复核页被标成改了。管理员只改错的那几项。
- **单据 ID**：交运的包裹 ID、取消的退款 ID 与各行件数、退货验收的退货 ID 必填。“平台没有给 ID”只在这个入口的连接是人工模式时显示（取 `GET /api/v1/admin/connections` 里这个入口的 `mode`），自动模式下不显示；服务端照样判。
- **复核**同第 2.4 节：只读的摘要，并排显示原事件的 payload 与将提交的 payload，改了的项标出；“返回修改”提交键不变，“作废”清空草稿。表单上方同样常驻“不填顾客姓名、电话、地址”的提示。平台订单号与各种单据 ID 只在请求体里。
- **提交**：正文 `{"corrects_event_row_id", "payload", "no_platform_id", "confirm_possible_duplicate"}`。提交键照第 4.2 节；结果未知照第 4.3 节平台订单的人工操作：只允许同键重试，或回详情看事件是否已写入。
- **成功**（200）：回到详情页，用响应里的 `platform_order` 刷新，按 `result` 给一句：`applied` 是“改正已生效”；`ignored` 是“Core 认出这份数据已经生效过，没有再改账”；`attention` 是“改正后仍被拒”加结果码原文，这条改正事件上会出现“改正”。三种都另写一句：**改正不清除这张订单的待处理标记**，都处理完之后用“清除待处理标记”（F20）。
- **被拒**（都是确定的业务结果，换新键；503 除外）：

  | 回答 | 显示与下一步 |
  | --- | --- |
  | 409 `STATE_CONFLICT`，`reason` 为 `not_committed` | “这张订单现在不在已确认阶段，不能改正”，写出 `stage`，回详情 |
  | 同上，`attention_cleared` | “这张订单的待处理标记已被清除，不能再提交改正”，回详情 |
  | 同上，`not_correctable` | “这个事件不能改正”（不是被拒的交运、取消或退货验收，或不属于这张订单）。页面按条件才显示按钮，正常不该看到，提示里带 `request_id` |
  | 同上，`already_corrected` | “这个事件已经被改正过”，链到 `corrected_by` 那一条；那一条也被拒的话，改正那一条 |
  | 同上，`events_pending` | “这张订单还有没处理完的事件，等收件箱处理完再交” |
  | 422 `INVALID_REQUEST` | `details.field` 是 `lines`、单据 ID 的键或 `no_platform_id` 时标到对应的字段，是 `payload` 时显示在表单顶部；其余照第 5.2 节 |
  | 409 `POSSIBLE_DUPLICATE` | 同第 2.4 节：核对后勾选“已核对，不是重复”再交 |
  | 404 `PLATFORM_ORDER_NOT_FOUND` | 第 5.4 节 |
  | 503 `UNAVAILABLE` | 第 4.1 节“确定未生效”，可同键重试 |

### 2.6 从平台拉规格列表逐行确认（0.4）

（0.11）文字与样子照[视觉稿](design/admin-amend-models-ops/README.md)，规则不变：“未挂、已挂”写成“没挂上、已挂上”；右上角写共几个、没挂上几个（含已解除与 ID 格式收不了的）；已挂上的行另给去分配额；刚挂上的行留在原处，直到重新读取或换了筛选。有行在提交中或结果未知时不能重新读取、不能换平台。

契约 §8.6 第 2 条页面表的“从平台拉规格列表逐行确认”。读用 CORE-TASK-162 的 `GET /api/v1/admin/connections/{channel_id}/models`（经适配器当场问平台，不分页）；挂上用平台商品页已有的 `POST /api/v1/admin/listings`（`catalog_admin`）。与连接的模式无关：人工模式的入口只要已授权、连接可用、平台应用有读规格的能力，同样能用。

- **入口**：平台商品页上的“从平台读规格”，到 `listings/from-platform?channel_id=`；入口下拉只列启用中的 `platform` 入口（`GET /api/v1/admin/pools` 给出每个入口的 `status`）；已停用的入口读得了规格、挂不了（挂上会被拒），所以不列。
- **点了才读**：选好入口、点“读取”才发请求；带着 `channel_id` 打开或刷新页面也不自动读。每读一次都是一次平台调用，占平台的限速。不轮询、不自动重试；读到的列表只在内存里。
- **每个规格一行**：平台商品 ID、规格 ID、名称、挂载情况。规格 ID 为 `-` 的显示“（无规格）”（CORE-TASK-112 的约定：没有规格的商品，适配器给的规格 ID 是减号），提交时仍用 `-`。`listing` 为 `null` 是“未挂”；`status` 为 `active` 是“已挂”；`inactive` 是“已解除”。后两种显示 SKU 编码：把这些 `sku_id` 经 `GET /api/v1/admin/skus?ids=` 换成编码，一次最多 100 个，超过分批。默认只看未挂与已解除的行，可切到全部；按 ID 或名称的过滤只过滤已读到的行，过滤词不进查询串。平台上一个规格都没有时写“平台上这个店没有商品规格”。平台给的平台商品 ID 或规格 ID 不合挂上的格式（1 到 64 个 `[A-Za-z0-9._:-]`，契约 §2.9）的行不给“挂上”按钮，写明“这个 ID 的格式 Core 收不了”并显示原文；判断用平台商品页同一个格式检查。
- **逐行确认**：未挂与已解除的行各有一个 SKU 输入（`SkuPicker`）与“挂上”按钮；原因在页面顶部填一次，各行共用。一行一次 `POST /api/v1/admin/listings`（入口、这一行的平台商品 ID 与规格 ID 原样、SKU、原因），一行一个提交键（第 4.2 节：这一行得到成功或确定的结果后换新）。**不做“全部挂上”**：页面表写的是逐行确认，挂错一行就是把一个平台规格的订单扣到别的 SKU 上。点“挂上”时把顶部的原因连同这一行的内容一起定下来，作为这次提交的正文；这一行在提交中或结果未知时，之后再改顶部的原因不影响它，同键重试用的还是定下来的那一份。成功后这一行就地改成“已挂”（用响应里的平台商品），不重读平台。某一行结果未知时，除同键重试外，可以先读 `GET /api/v1/admin/listings?channel_id=` 看它是否已挂上，不必再读一次平台。
- **已挂的行不在这页改**：给到平台商品页（按这个入口与 SKU 过滤，0.11）的链接，改挂与解除在那里做。
- **读失败**：表格区域换成提示条。“重试”是再读一次，读请求重试没有副作用。

  | 回答 | 显示与下一步 |
  | --- | --- |
  | 409 `STATE_CONFLICT`，`reason` 为 `connection_not_active` | “这个入口没有可用的授权”，写出 `status`（`not_connected` 是还没授权过；这个平台的对接还没上线时授权不了），链到连接页 |
  | 同上，`capability_unavailable` | “这个入口现在读不了规格列表：平台应用没有这项能力，或还在待批”，照卖家后台手填，链到挂上表单 |
  | 同上，`token_unreadable` | “Core 读不出这个入口存的令牌”，去连接页重新授权 |
  | 同上，`platform_auth_failed` | “平台不认这个入口的授权”，去连接页重新授权 |
  | 503 `UNAVAILABLE`，`reason` 为 `platform_rate_limited` | “平台限速，约 N 秒后再试”（N 取 `retry_after_seconds`）；“重试”按钮到时间之前禁用，页面不自动重发。`retry_after_seconds` 没有值时只写“平台限速，稍后再试”，按钮不禁用 |
  | 同上，`platform_unknown` | “平台没有给出结果，稍后再试” |
  | 同上，`platform_rejected` | “平台拒绝了这次读取”，附 `platform_code` 原文（为 `null` 时不写错误码） |
  | 同上，`adapter_missing` | “这个平台的对接还没上线，读不了规格列表”，照卖家后台手填 |
  | 同上，`token_key_missing` | “Core 的配置不全，读不了”，带 `request_id`；先照卖家后台手填 |
  | 422、404 | 页面只列本租户的平台入口，正常不该看到；照第 5.2、5.4 节 |

  503 `UNAVAILABLE` 不带上面这些 `reason` 的，照第 4.1 节。
- **挂上被拒**同平台商品页（第 2.2 节那一行的三个专有 409）；`LISTING_ALREADY_LINKED` 在这页多半是别人刚挂上了，提示“重新读取”。
- 平台商品 ID、规格 ID、名称都是平台给的文本：只当文本显示，不进路径、查询串与任何存储。

### 2.7 平台运营日志（0.4）

（0.11）文字与样子照[视觉稿](design/admin-amend-models-ops/README.md)，与下文不同的以视觉稿为准：16 种操作的中文名换成和各页按钮一致的写法（视觉稿 `PlatformOpsStates` 的表，中英都有），下表的中文名作废、原码照旧；作业写的行写“系统自动”；写入暂停的对象写“全部平台”；平台订单写“看订单”（记录里没有平台订单号）；SKU 写编码与平台；列表里只写变了的字段，前后全部字段与操作人、角色、请求编号收在详情里。

审计的第四个标签页 `audit/platform-ops`，只读。读 CORE-TASK-163 的 `GET /api/v1/admin/platform-ops-log?action=&after=&limit=`（按主键倒序，最新的在前）。

- **筛选**：操作类型下拉（“全部”加下表 16 种），值放查询串的 `action`；查询串里的值不在这 16 种之内时当作“全部”，不发会被 422 的请求。分页照第 4.6 节。没有记录时写“还没有运营日志”。
- **每条显示**：时间、操作（中文名或英文名，跟随界面语言，悬停显示原码；表里没有的原码原样显示）、对象、原因、`actor_ref`、`actor_role`、`request_id`；`before` 与 `after` 按键值对展开、并排显示（同目录变更的 `changes`），为空的那一边留空。`actor_ref`、`actor_role`、`request_id` 为空的（作业写的行）操作人一栏写“作业”。
- **对象**：`object_type` 是平台订单的链到订单详情，是平台入口的链到连接页，别的显示类型与 ID 原文，两项为空的留空。设上与解除自动写平台暂停的对象是租户自己（`object_id` 是本租户的 ID），显示“本租户”。类型的取值以实现任务时的代码为准。
- **中文名**（`api/audit.ts` 里的一张表，有测试核对 16 种都有；0.7：英文名写在同一张表里，由 F24 照第 4.7 节的用词起）：

  | 原码 | 中文名 | 原码 | 中文名 |
  | --- | --- | --- | --- |
  | `write_pause_set` | 设上自动写平台暂停 | `write_pause_cleared` | 解除自动写平台暂停 |
  | `review_hold_set` | 设上读回待核对 | `review_hold_cleared` | 解除读回待核对 |
  | `manual_check_recorded` | 记人工核对 | `manual_quota_confirmed` | 确认人工配额已生效 |
  | `known_discrepancy_marked` | 记已知差异 | `held_order_closed` | 关闭待处理单 |
  | `attention_cleared` | 清除待处理标记 | `alert_acknowledged` | 确认告警 |
  | `incident_decision` | 继续销售或停售的决定 | `reconciliation_started` | 发起对账 |
  | `connection_authorized` | 平台授权 | `connection_disconnected` | 断开连接 |
  | `connection_mode_changed` | 切换人工与自动模式 | `connection_status_changed` | 连接状态变化 |

### 2.8 登录记录（0.12）

审计的第五个标签页 `audit/logins`，中文“登录记录”，英文“Sign-ins”，只读。读 [ADMIN_AUTH.md](ADMIN_AUTH.md) 第 5.6 节的 `GET /api/v1/admin/login-attempts?outcome=&after=&limit=`。文字与样子照[视觉稿](design/admin-login-records/README.md) `LoginRecords`、`LoginRecordsPhone`、`LoginRecordsStates`。

- **每条**：时间（UTC+8）、结果、账号、来源；没有详情。桌面是表格，手机上每条一张卡片。
- **结果**：五种写法见 `LoginRecordsStates` 的表，悬停显示原码；没成功的用红字；认不出的照原文写，不标红。
- **账号**：`username` 为 `null` 的写“—”。
- **来源**：写“来源 <编号>”，`same_source` 为真的下面加一行“和你现在同一个来源”。
- **固定的提示**：页面上方写看到不是自己人的“登录成功”该怎么办（请负责服务器的人重设密码；[ADMIN_AUTH.md](ADMIN_AUTH.md) 第 4.5 节，重设会撤销该账号全部会话）。后台不做改密。
- **筛选**：结果下拉（“全部”加五种），值放查询串的 `outcome`；不在五种之内的当作“全部”。分页、没有记录、读取中与读失败同平台运营日志，文字照 `LoginRecordsStates`。
- **手机上的标签条**：五个标签一行放不下（英文尤其明显），打开时把当前标签滚进可见范围。这一处改 `AuditTabs.tsx`，五个标签页都适用。

## 3. 登录与会话

### 3.1 登录

- 打开任何页面先 `GET /api/v1/admin/session`：200 把 `username`、`expires_at`、`csrf_token` 放进内存；401 跳登录页，带 `next=<当前路径>`。`next` 只接受以 `/admin/` 开头、不以 `//` 开头的路径，否则回 `/admin/stock`（防开放跳转）。
- 登录表单：用户名 `autocomplete="username"`、密码 `autocomplete="current-password"`；`POST /api/v1/admin/session`，`Content-Type: application/json`。提交后立即清空内存里的密码。

| 回答 | 显示 |
| --- | --- |
| 200 | 存会话三项，回 `next` |
| 401 `invalid_credentials` | “用户名或密码错误”（三种原因不区分，ADMIN_AUTH 第 5.1 节） |
| （0.6）401 `invalid_credentials_captcha_required` | “用户名或密码错误”，另加“已经错了至少 3 次，请填验证码后再登录。”，显示验证码一栏 |
| （0.6）403 `captcha_required` | “请填验证码后再登录”，显示验证码一栏（刷新过页面、或换了另一个已经错满 3 次的用户名时会遇到） |
| （0.6）403 `captcha_invalid` | 验证码一栏下面：“验证码不对，已换一张” |
| （0.6）403 `captcha_expired` | 验证码一栏下面：“验证码已过期，已换一张” |
| 429 `login_locked` | “登录尝试过多，已锁定；最早一次失败满 60 分钟后自动解除” |
| 503 `login_busy` | “登录的人太多，请稍后再试” |
| 503 `database_unreachable` | “服务暂时不可用” |
| 403 `cross_site_request`、415、422 | “请求被拒绝”（页面不会这样发，出现即缺陷）；`detail` 原样附在后面 |
| 网络错误 | “连不上服务器” |

**验证码一栏**（0.6，ADMIN_AUTH 第 4.7、5.5 节）：输入框（`inputmode="numeric"`、`autocomplete="off"`）、图片、“换一张”按钮，说明“填图片里的 5 个数字”。

- 平时不显示，也不取图片；上表说要显示时才 `POST /api/v1/admin/session/captcha` 取一张。显示之后一直留着，直到登录成功或刷新页面。
- 显示着的时候，每次提交得到 200 以外的回答（含网络错误）都清空这一栏、换一张新的：每张只能用一次。密码照旧在提交后立即清空，所以两样都要重填；用户名留着。
- 取图片失败（网络错误、503）时，图片的位置显示“图片没读出来”，按钮变成“重试”。
- 没填、或没有图片时照样能提交（换了一个不用验证码的用户名时用得着），这时编号与答案**两个字段都不带**，服务端要的话回 403 `captcha_required`；不发空串，那会是 422。输入框最多 16 个字符。
- 图片是响应里的 `data:` 文本，放进 `<img>` 的 `src`，`alt` 写“验证码图片”；只在内存里，不写任何存储。
- 要不要显示、什么时候换图写成 `api/session.ts` 里的纯函数，有测试。

### 3.2 每个请求

- `fetch` 用 `credentials: "same-origin"`、`cache: "no-store"`；写请求带 `Content-Type: application/json`、`X-CSRF-Token: <内存里的令牌>`、`Idempotency-Key`（第 4.2 节）。不带 `X-Request-ID`（服务端一律生成）。
- 不发跨域请求；所有路径都是 `/api/v1/…` 的相对路径。

### 3.3 401、403 与会话到期

- **401 `not_authenticated`**（会话到期、被撤销、账号停用）：不丢掉当前页面。弹出 `ReloginDialog`（同一个登录接口；0.6：也按第 3.1 节显示验证码一栏），登录成功后更新内存里的 CSRF 令牌，关掉对话框，**由管理员再点一次提交**（提交键不变；作用域含管理员的主体，同一个人重新登录主体不变，所以同键重放仍然有效）。换了别的账号登录时，页面重载到当前路径、丢弃表单。
- **403 `csrf_failed`**：重新 `GET /api/v1/admin/session` 取令牌。返回的 `username` 与内存里的相同，才用**同一个提交键**自动重发一次；用户名变了（别的标签页换了账号登录），不重发——否则会以另一个管理员的主体再执行一次——按“换了别的账号”处理（重载、丢弃表单）。重发后还是 403 就显示“会话校验失败，请刷新页面”。（同一会话的 CSRF 令牌由会话令牌导出、不会变，出现这个多半是会话换过。）
- **403 `FORBIDDEN`**（`/v1` 形状）：“没有这个操作的权限”。V1 不会发生。
- 会话 12 小时绝对到期、不续期（ADMIN_AUTH 第 4.4 节）：顶栏显示到期时间；离到期 10 分钟起顶栏变成警告色“会话将于 <时间> 到期，请先保存手头的操作”。到期判断只用于提示，以服务端的 401 为准。
- **退出**：`DELETE /api/v1/admin/session`（带 CSRF 头）；204 或 401 都清空内存里的会话与页面数据，回登录页。
- 多个标签页各自取会话；同一会话的 CSRF 令牌相同。一个标签页退出后，别的标签页在下一次请求时得到 401。

## 4. 通用约定

### 4.1 两种响应形状

页面统一经 `lib/request.ts` 发请求，它把回答归成下面几类（纯函数 `classify(status, body, headers)`，有测试）：

| 类 | 怎么认 | 页面怎么做 |
| --- | --- | --- |
| 成功 | 2xx；正文 `{"data", "request_id"}`（登录三件与（0.6）取登录验证码是平的 JSON，204 无正文） | 用 `data`；响应头 `Idempotency-Replayed: true` 时提示“这次提交之前已成功，显示的是当时的结果” |
| 会话类拒绝 | 正文 `{"detail": …}`（登录三件、（0.6）取登录验证码，及会话依赖给出的 401、403） | 第 3 节 |
| 确定的业务结果 | `/v1` 错误形状 `{"error": {"code", "message", "retryable", "details"}, "request_id"}`，状态为 400、403、404、405、409（除 `REQUEST_IN_PROGRESS`）、413、422 | 第 5 节；**换新提交键** |
| 进行中 | 409 `REQUEST_IN_PROGRESS` | 按 `Retry-After`（秒）等待后用同键重发，最多 5 次，之后显示“仍在处理，请稍后用同一提交重试” |
| 确定未生效 | 503 `UNAVAILABLE`、429 `RATE_LIMITED`；会话依赖给出的 503 `{"detail": "database_unreachable"}`（ADMIN_AUTH 第 5.1 节，在进入接口之前） | 显示原因，按钮仍是同一提交（可同键重试） |
| 结果未知 | 500、其他 5xx、超时（30 秒，`AbortController`）、网络中断、正文不是上面任一形状 | 第 4.3 节 |

错误提示都带 `request_id`（有的话），方便在 Core 的日志里查。`message` 是给开发看的英文，页面显示按 `code` 映射的文字（`lib/errorText.ts`；0.7：每个码中英各一句，没映射的显示 `code` 原文）。

### 4.2 提交键（`Idempotency-Key`）

照契约 §7.1“后台表单防重复”：

- **打开表单时**生成：`adm:` 加一个 ULID（26 个 Crockford Base32 大写字符：48 位毫秒时间戳＋80 位 `crypto.getRandomValues` 随机数），共 30 个字符，在 §7.1 的格式之内。不用 `crypto.randomUUID`，因为契约写的是 ULID。
- 同一次提交的重复点击、网络重试、`REQUEST_IN_PROGRESS` 后的重发、401 重新登录后的再点、403 `csrf_failed` 后的自动重发：**都用这个键**。提交中按钮禁用。
- 得到成功或确定的业务结果（第 4.1 节）之后**换新键**；要再做一次同样的操作就是新的一次提交。
- 409 `IDEMPOTENCY_CONFLICT` 是页面的缺陷（同键换了内容）：显示“提交键冲突，已换新键，请核对后再提交”，换新键、不自动重发。
- 平台订单的人工操作（人工登记、重试、继续处理、关闭、改正）不写幂等记录、用的是收件箱的提交键（契约 §8.6 第 2 条、§5.10），页面的做法完全相同。
- 这些规则写成一个纯函数的状态机（`lib/submission.ts`：表单打开、内容改动、得到某类回答 → 用哪个键、表单是否锁定），每种转移各有一条测试。

### 4.3 结果未知

- 表单**锁定**（字段只读），按钮变成“用同一提交重试”（同键同内容，安全：已生效就原样重放，未生效就执行）。
- 另给一个“放弃这次提交”：先提示去对应的列表或流水核对结果，再解锁、换新提交键，但**保留表单里页面生成的业务引用**（第 4.5 节的 `receipt_ref`、`adjustment_ref`、`count_ref`）。这样上次若其实已生效，换键重交同一内容得 200 与原结果，改了内容得 409 `BUSINESS_REF_CONFLICT`，都不会重复入账（契约 §6.2 第 7 条）。不允许改了内容再用旧键提交。
- **盘点的提交实数与确认、期初确认、目录导入确认**结果未知时**只允许同键重试**，没有“放弃”（提交实数换键会重新取快照）；可以先读那个对象看状态再决定。（0.9）盘点的取消同样只允许同键重试。
- 平台订单的人工操作（含改正）结果未知时同样只允许同键重试，或去平台订单详情看事件是否已写入（人工登记的去重靠提交键，契约 §5.10）。
- （0.11）从平台读规格的逐行挂上（第 2.6 节）同样只允许同键重试，或看有没有挂上；平台商品页的挂上表单照旧可以放弃。

### 4.4 时间与时区

- 服务端的时间都是 UTC 的 RFC 3339（微秒、`Z`）。页面**一律按马来西亚时间（UTC+08:00，`Asia/Kuala_Lumpur`，没有夏令时）显示**，格式 `2026-11-24 20:05:31`，列头或字段名后写“（UTC+8）”（0.7：英文界面写“ (UTC+8)”，日期时间的格式两种语言相同）；悬停显示服务端原文。不跟随浏览器所在的时区，免得两个人看到不同的数。
- 输入（人工核对的起止、流水的筛选区间、人工登记的发生时间、库存命令的可选 `occurred_at`）用 `datetime-local` 输入框，按 UTC+8 理解，提交成 `YYYY-MM-DDTHH:mm:ss+08:00`（契约接受带偏移的 RFC 3339，服务端换成 UTC）。其中人工登记的发生时间**提交格式例外**（0.4 改正）：它与改正事件的发生时间是平台订单事件 `payload` 里的 `platform_time`，只收带 `Z` 的 UTC 文本（`app/domain/platform_events.py` 的 `parse_platform_time`）；输入框与按 UTC+8 理解不变，页面换成 UTC，提交成 `YYYY-MM-DDTHH:mm:ssZ`。
- 逾期、过期、“多久以前”这类判断**只用服务端给的结果**（`overdue`、错误码），不用浏览器时钟算；浏览器时钟只用于会话到期前的提示、“填到现在”的默认值，与（0.8）流水“最近 7 天、最近 30 天”的起点（只是筛选，电脑时钟不准时差一点也不影响判断）。

### 4.5 页面生成的业务引用

契约 §1（0.22）：后台的单据引用由后台生成。页面在打开表单时与提交键一起生成；成功或得到确定的业务结果后与提交键一起换新，结果未知后“放弃”时只换键、**不换引用**（第 4.3 节）：`receipt_ref` 为 `adm-rcp-<ULID>`，`adjustment_ref` 为 `adm-adj-<ULID>`，`count_ref` 为 `adm-cnt-<ULID>`（都在 `[A-Za-z0-9._:-]`、128 个字符以内）；`line_ref` 为行号 `1`、`2`……（同一请求内唯一即可）。
管理员要记供应商单号之类的，写在 `note` 里（提示不写个人资料）。

### 4.6 分页、CSV 与数字

- **分页**：后台列表（CORE-TASK-100 的规则）与 `/v1` 沿用的列表（流水）都只当 `next_cursor` 是不透明文本，原样作下一页的 `after`。**停止条件**写成一个纯函数：`next_cursor` 为 `null`，或等于这次发出的 `after`（流水的规则：没有新记录时原样返回），或这一页没有项。每页 `limit` 取 50。上一页靠内存里的游标栈；游标不进查询串。
- **CSV**：自写 RFC 4180 的解析（逗号分隔、双引号转义、`\r\n` 与 `\n`），第一行是列名，列名与正文字段名相同（期初例外：SKU 列填 `sku_code`，页面换成 `sku_id`，第 2.2 节）；只读 UTF-8（去掉 BOM）；空行跳过；超过 100 行不发请求。数量列转成整数，转不了就在浏览器里报这一行，不发请求。
- **数字**：件数都是整数；`F` 为负标红并写“超额”。

### 4.7 界面语言（0.7）

简体中文与英文两种，同一套页面、同一套路径，切换时不跳转、不重新加载。

**怎么切换**

- 一个按钮，写的是**另一种**语言的名字：中文界面上写“English”，英文界面上写“中文”。
- 位置：登录页在顶部深色条的右边（桌面与手机相同）；登录后桌面在顶栏的用户名与“退出”之间，手机在展开的菜单里、“退出”的左边。重新登录的对话框里不放，语言沿用当前的。
- 切换只换文字：表单里填的内容、提交键、结果未知的锁定、弹着的对话框都不变，也不发任何请求。
- `<html lang>`（`zh-CN` 或 `en`）与 `document.title`（“Stock Core 后台”或“Stock Core Admin”）始终跟着当前语言：**页面一打开就按判定的语言设一次**，之后每次切换再设（`index.html` 里写的只是脚本运行之前的初值）。

**用哪种语言**（纯函数 `initialLang(stored, browserLangs)`，有测试）

1. 这个浏览器里存着 `zh` 或 `en`：用它。
2. 没存过、或存的是别的值：浏览器首选语言（`navigator.languages` 的第一项）以 `zh` 开头用中文，其余用英文；取不到时用中文。

- 只有管理员点了切换才存，键是 `localStorage` 的 `core_admin_lang`。读写失败（浏览器禁用了存储）不报错：照第 2 条判，切换只在这次打开期间有效。
- 退出登录不清它：它不是会话数据，也看不出是谁。语言只记在浏览器里，不存到账号上：存账号要加一列、改会话接口，换来的只是换电脑时少点一次。
- 已经打开的别的标签页不跟着变，刷新后才变。

**代码怎么写**

- `lib/lang.tsx`：类型 `Lang` 是 `"zh" | "en"`；`Text` 是 `{ zh: string; en: string }`，两份都必填，漏写一种类型检查就不过。`LangProvider` 用 React context 传当前语言；组件用 `useLang()` 得到 `t(text)`、当前语言与切换函数。不引多语言的库。
- **两份文字写在用它的地方**（`t({ zh: "收货", en: "Receiving" })`），不另建按键查的语言文件：文字与页面一起审、一起改，也不会留下没人用的键。带数字、编号的写成返回 `Text` 的函数。
- `lib/`、`api/` 里的纯函数返回 `Text`、错误码或枚举值，不返回已经选好语言的字符串；组件的状态里也只放这些。这样提示条显示着的时候切换，文字会跟着变。
- ESLint 加一条：JSX 的正文、属性与 `{"…"}` 里直接写中文就报错，防止漏掉英文。它拦不住直接写死的英文，也拦不住三元、`&&`、模板字符串里的中文，这些靠审查看。
- 两条 ESLint 规则都要**并进现有的那几条**：flat config 里后面的块会整条替换同名规则。禁中文的选择器加进现有 `no-restricted-syntax` 的同一个列表，不另起一块（另起一块会让 `dangerouslySetInnerHTML` 不再被拦）；`lib/lang.tsx` 的例外只去掉 `localStorage` 一项，把其余几项原样写全，不能整条关掉。
- `Error` 里给开发看的文字不在此列，不翻译。

**哪些不翻译**：服务端的错误码、`request_id`、各种 ID；第 5.2 节 422 附上的 `message` 与 `details` 原文；管理员填的原因与备注；商品与 SKU 的名称（Core 里只有英文的基本名称，Q-05）；平台给的名称；CSV 的列名。日期选择框、离开页面前的提示这类浏览器自带的文字跟随浏览器的语言，页面改不了。告警推送的文字不在本文范围，不变。

**英文怎么写**：句首大写、其余小写（专有名词除外），短句；错误同样写“发生了什么”与“下一步做什么”（第 5.1 节）。下表的词全站统一：

| 中文 | 英文 | 中文 | 英文 |
| --- | --- | --- | --- |
| 总览、库存总览 | Overview, Stock overview | 目录 | Catalog |
| 商品与 SKU | Products and SKUs | 目录导入 | Catalog import |
| 平台商品 | Platform listings | 挂上、改挂、解除 | Link, Relink, Unlink |
| 库存 | Stock | 期初与上线切换 | Opening and go-live |
| 收货 | Receiving | 不可售与报损（页面名） | Unavailable stock |
| 标不可售、恢复可售 | Mark unavailable, Restore to available | 报损（动作） | Write off |
| 更正（流水） | Correction | 盘点 | Stock count |
| 平台订单 | Platform orders | 平台入口 | Platform channel |
| 待处理（阶段 `held`） | Held | 待处理标记（`attention`） | Attention flag |
| 人工登记 | Manual entry | 人工核对 | Manual check |
| 改正（平台订单事件） | Amendment | 已知差异 | Known discrepancy |
| 平台 | Platforms | 连接 | Connections |
| 告警 | Alerts | 对账 | Reconciliation |
| 不变量自查 | Invariant checks | 审计、审计记录 | Audit, Audit log |
| 流水 | Ledger | 平台运营日志 | Platform operations log |
| 账面（`stock_balance`） | Book balance | 可用 | Available |
| 已预留 | Reserved | 不可售 | Unavailable |
| 已付款待发 | Paid, awaiting dispatch | 配额 | Quota |
| 安全库存 | Safety stock | 未分配 | Unallocated |
| 平台已售未扣（`pending`） | Sold, not yet deducted | 超额 | Over-allocated |
| 待生效 | Awaiting confirmation | 待核对 | Under review |
| 人工模式、自动模式 | Manual mode, Automatic mode | 自动写平台已暂停 | Automatic platform updates are paused |
| 用同一提交重试 | Retry same submission | 放弃这次提交 | Discard submission |

三处容易译错：账面不含已付款待发的件，所以不写 On hand（契约 §4.2 的 `on_hand` 是两者之和，等于货架实物）；Held 只用于扣数之前的阶段，已确认订单上的标记写 Attention flag；流水的更正与平台订单事件的改正是两件事，分别用 Correction 与 Amendment。

登录页（第 3.1 节）的英文：

| 中文 | 英文 |
| --- | --- |
| 用户名或密码错误 | Wrong username or password |
| 已经错了至少 3 次，请填验证码后再登录。 | At least 3 failed attempts. Enter the code in the image to sign in. |
| 请填验证码后再登录 | Enter the code in the image to sign in |
| 验证码不对，已换一张 | Wrong code. Here is a new image. |
| 验证码已过期，已换一张 | Code expired. Here is a new image. |
| 验证码；填图片里的 5 个数字；换一张 | Image code; Enter the 5 digits in the image; Refresh |
| 图片没读出来；重试 | Image not loaded; Retry |
| 登录尝试过多，已锁定；最早一次失败满 60 分钟后自动解除 | Too many attempts. Sign-in is locked. Unlocks 60 minutes after the earliest failed attempt. |
| 登录的人太多，请稍后再试 | Too many people are signing in. Try again shortly. |
| 服务暂时不可用 | Service unavailable |
| 请求被拒绝 | Request refused |
| 连不上服务器 | Cannot reach the server |

## 5. 错误怎么显示

### 5.1 原则

- 错误放在发生的位置：字段错误在字段下，整单错误在表单顶部，列表读失败在表格区域。
- 每个错误都写“发生了什么”与“下一步做什么”，不只显示错误码。
- `details` 里有行号、SKU、入口的，逐条列出，SKU 显示为编码并链到 SKU 详情。

### 5.2 422 与 413

- 422 `INVALID_REQUEST`：`details` 里能对上字段的标到字段上，其余显示 `message` 与 `details` 原文。页面先在浏览器里做一遍同样的格式检查（必填、长度、整数范围、引用字符集），正常使用时不该看到 422；看到即视为前后端规则不一致，提示里带 `request_id`。
- 413：批量超过 100 行或请求体超过 128 KiB，提示拆成几次。

### 5.3 409

| 码 | 显示与下一步 |
| --- | --- |
| `VERSION_CONFLICT`、`QUOTA_CHANGED` | “别人或平台订单刚改过这些数”：自动重读，把页面上的旧值与新值并排标出，管理员确认后用**新键**再交（契约 §3.1“两种冲突后台页面都自动重读、让管理员确认后再提交”） |
| `ALLOCATION_EXCEEDS_UNALLOCATED` | 显示 `details` 的 `available`、`safety_stock`、`quota_total`、`pending_total`、`unallocated` |
| `NO_ACTIVE_LISTING`、`MANUAL_CHECK_OVERDUE`、`SKU_HAS_ACTIVE_LISTINGS`、`LISTING_HAS_QUOTA`、`INBOX_NOT_DRAINED` | 说明原因，链到要先去处理的页面（平台商品、人工核对、配额、平台订单） |
| `POSSIBLE_DUPLICATE` | 第 2.4 节 |
| `INSUFFICIENT_STOCK`、`QUANTITY_EXCEEDS_UNAVAILABLE`、`QUANTITY_EXCEEDS_OUTSTANDING` | 逐行列出 `details.lines` |
| `STATE_CONFLICT`、`POOL_NOT_LIVE`、`POOL_ALREADY_LIVE`、`IMPORT_EXPIRED`、`COUNT_STALE`、`COUNT_BELOW_COMMITMENTS`、`ENTRY_NOT_CORRECTABLE` 等 | 契约 §8.3 那一行的“调用方动作”改写成一句话（0.7：中英各一句）；有 `details.reason` 的按它细分 |
| `BUSINESS_REF_CONFLICT` | 只会出现在结果未知后“放弃”、改了内容再交时（第 4.3 节）：提示“上一次提交其实已经生效，内容与这次不同”，链到这个 SKU 的流水核对，然后换新引用与新键 |
| `ORDER_REFERENCE_CONFLICT` | 页面缺陷：显示并带 `request_id` |
| `IDEMPOTENCY_CONFLICT`、`REQUEST_IN_PROGRESS` | 第 4.1、4.2 节 |

### 5.4 404

“这个<对象>不存在”（跨租户与不存在的回答相同，页面不区分），给回列表的链接。

## 6. 安全

### 6.1 响应头（由第 1.4 节的静态模块与 CORE-TASK-098 的中间件给）

`/admin/` 下的响应：

```text
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: same-origin
```

- 契约 §8.6 第 2 条只要求 `frame-ancestors 'none'` 与 `X-Frame-Options: DENY`；上面的完整策略包含这两项，更严。CORE-TASK-098 的中间件给 `/admin/` 与 `/api/` 的响应加的是只有 `frame-ancestors 'none'` 的 CSP；骨架的后端任务把 `/admin/` 前缀的那一份换成上面的完整策略（`/api/` 的不变）。这是第 9 节的 G11，是对已登记任务 098 行为的补充，不改契约。
- 没有 `'unsafe-inline'`、`'unsafe-eval'`：Vite 生产构建只产出外部的模块脚本与样式文件；React 的 `style` 属性经 DOM 设置，不受 `style-src` 限制。第 6.3 节的检查保证产物里没有内联脚本与样式。
- `/admin/assets/` 的长缓存见第 1.4 节；`index.html` 是 `no-cache`；`/api/v1/admin/` 的响应已由 098 加 `Cache-Control: no-store`，浏览器的前进后退缓存不会留下数据页面。

### 6.2 页面的约束（ESLint 规则强制）

- 不用 `localStorage`、`sessionStorage`、`indexedDB`、`document.cookie`（`no-restricted-globals` 与 `no-restricted-properties`）。会话、CSRF 令牌、用户名、草稿只在内存里；刷新页面靠 `GET` 会话重新取。
  - （0.7）**唯一的例外**：`lib/lang.tsx` 可以用 `localStorage`，只读写 `core_admin_lang` 这一个键，值只有 `zh` 与 `en`（第 4.7 节）。ESLint 只对这一个文件放开 `localStorage`，`sessionStorage`、`indexedDB`、`document.cookie` 照旧禁止。
- 不用 `dangerouslySetInnerHTML`、`eval`、`new Function`（`no-restricted-syntax`、`no-eval`、`no-new-func`）；所有服务端文本经 React 转义显示。
- 不嵌框架、不开新窗口；外链只有一处：授权时整页跳转（同源路径，再由服务端 303 到平台）。
- 不引外部 CDN、字体、统计或错误上报：产物只引用 `/admin/` 下自己的文件（第 6.3 节检查）。
- 页面不记录任何东西到控制台以外的地方；控制台也不打印令牌、会话响应与请求体。

### 6.3 构建产物检查

`frontend/scripts/check-dist.mjs`（`npm run check:dist`，在 CI 的 `frontend` job 构建之后跑）：`dist/index.html` 里没有内联 `<script>` 正文与 `<style>`、没有 `on*=` 属性；`dist/` 下所有 HTML、JS、CSS 里不出现 `http://`、`https://` 开头的地址（React 与 Vite 产物里的少数规范链接与注释，按实际产物列一个精确的允许清单，写在脚本里）。

### 6.4 个人数据

Core 不存顾客资料（契约 §10 第 6 条），后台页面也就没有个人数据可显示；管理员账号只有用户名。要防的是管理员往自由文本里写：`note`、`reason`、说明类字段旁一律提示“不写顾客姓名、电话、地址”。本设计不收集、不存储、不展示、不导出个人数据，所以不在“碰个人数据”的设计闸门内（这份设计仍按要求请 Kelvin 批准）。（0.12）第 2.8 节例外：它展示管理员的用户名与登录时间，闸门随 [ADMIN_AUTH.md](ADMIN_AUTH.md) 0.5 经 Kelvin 2027-01-01 批准。

## 7. 本地开发

- `npm run dev`：Vite 开发服务器把 `/api/` 代理到本机起的 Core（后台开关为真、本地库）。会话 cookie 带 `__Host-` 前缀、要求 `Secure`，所以开发服务器用 Vite 自带的 HTTPS 选项（自签证书），或在说明里写用 `localhost`（浏览器把它当安全上下文）；实现骨架时实测后写进 `frontend/README`。不改 Core 的 cookie 属性。
- 开发用的地址、端口只写在 `vite.config.ts` 的开发配置里，用 `localhost`。

## 8. 测试

| 层 | 测什么 | 在哪跑 |
| --- | --- | --- |
| 前端纯函数（vitest） | 第 4.1 节的分类、第 4.2 节的提交键状态机、ULID 格式与单调性、分页停止条件（三种）、时间换算（UTC ↔ UTC+8，含跨日）、CSV 解析（引号、换行、BOM、空行、超过 100 行）、配额页的 `F'` 预览（用契约 §3.1 例子一的第 6、6′ 步）、各表单正文的拼法、`next` 参数的过滤、错误码到文字的映射覆盖第 5.3 节列出的码；（0.4）改正事件的连法与“改正”按钮的显示条件、拉规格页每行的挂载情况与能不能挂上、运营日志 16 种操作的中文名（0.7：与英文名）；（0.6）验证码一栏什么时候显示、什么时候换图；（0.7）初始语言的判定、错误码的两种文字都有 | CI `frontend` job |
| 构建与产物 | `tsc --build`、`vite build`、第 6.3 节的检查 | CI `frontend` job |
| Core 静态托管（pytest） | 开关为真：`/admin/`、`/admin/stock/sku_x` 回 `index.html` 与 `no-cache`；资源文件回长缓存；`..`、不存在的资源 404；`POST` 405；`/admin/` 下响应带第 6.1 节的四个头；开关为假：`/admin/` 404；目录里没有 `index.html` 时 404 且能启动 | CI `integration` job（用临时目录放假的产物） |
| 镜像 | 镜像里有 `admin_static/index.html` | CI `integration` job |
| 接口 | 已由 CORE-TASK-098～125 各自的集成测试覆盖；前端任务不重复 | — |

不做组件渲染测试与端到端测试（没有 jsdom、测试库与浏览器；V1 不启用浏览器验收，第 10 节）。页面上线后由 Kelvin 按第 11 节每个任务的“人工点检”一条在生产后台过一遍。

## 9. 后端缺的接口或字段（只列出，不改契约；除 G4、G8 与 G6（0.5）写明的几处外不改已登记任务）

| 编号 | 缺什么 | 哪页要 | 建议 | 要不要先改契约 |
| --- | --- | --- | --- | --- |
| G1 | 库存总览每个“SKU × 平台入口”的平台读数（最近一次读回的值与时间）与最近一次发布的结果（目标值、平台确认的值、结果、时间） | 库存总览 | 在 CORE-TASK-100 的 `channels` 每项加 `last_read`、`last_publish`（取 `platform_publishes` 与读回记录的最新一行）；已登记为 CORE-TASK-150。依赖 CORE-TASK-121、122 | 否（契约 §8.6 第 2 条的页面表已列这两项） |
| G2 | 库存总览的读取时间（数据库时间） | 配额 | 响应加 `as_of`（读快照时的数据库时间）；契约 §3.1 要求“配额页面标出这些数的读取时间（数据库时间）”，CORE-TASK-100 没给 | 否 |
| G3 | 只读一个或几个 SKU 的总览行 | SKU 详情与配额（冲突后重读） | `stock-overview` 加可选的 `sku_ids`（逗号分隔，最多 100 个，同 §6.8 余额）；补上之前页面重读第一页并按 `sku_id` 取（V1 的 SKU 不到 100 个） | 否 |
| G4 | 商品与 SKU 的分页列表（含还没有余额行的） | 目录 | `GET /api/v1/admin/skus?after=&limit=&status=` 按 `sku_id` 升序，照后台列表规则；CORE-TASK-101 写了“不另做分页列表”。与 101 的查找同一路径，按参数分模式：带 `sku_code`、`barcode`、`ids` 任一个是查找（照 101 不变），都不带是列表；101 原来对不带参数回 422，这一处随 CORE-TASK-156 改为列表第一页 | 否 |
| G5 | 其余运营操作：设上与解除自动写平台暂停（及读当前状态）、解除读回待核对、确认人工配额已生效、清除已确认单的待处理标记、记已知差异 | 连接、总览、平台订单详情 | 已登记为 CORE-TASK-151～154（写入暂停的设上、解除与读当前状态 151，解除读回待核对 152，清除待处理标记与记已知差异 153，确认人工配额已生效 154） | 否（契约 §3.2、§10 第 3 条已有） |
| G6 | 授权跳转接口出错时回到页面 | 连接 | `GET /api/v1/admin/connections/authorize-redirect` 的 404、409、503 改为 303 到 `/admin/connections?oauth=<结果>`（同回调的写法），而不是回 JSON；页面已能显示 `oauth` 参数。过期为 `expired`，其余为 `failed`。Kelvin 2026-12-08 定做，116 还没实现，直接改进了 CORE-TASK-116 的登记 | 否（CORE-TASK-116 的行为补充） |
| G7 | 从平台拉规格列表 | 平台商品 | 经适配器的 `list_models` 读出某入口的规格列表，供逐行确认挂上（契约 §8.6 第 2 条页面表）；只能在授权之后用，CORE-TASK-102 写明留给第 4 组、第 4 组没有登记它；已登记为 CORE-TASK-162；页面见第 2.6 节 | 否 |
| G8 | 按池列出未完成的盘点单 | 盘点 | `GET /api/v1/admin/counts?pool_id=&status=`；现在只能按 `count_ref` 查，页面丢了 `count_id` 就找不回。与 104 的按引用查同一路径，按参数分模式：带 `count_ref` 是按引用查（照 104 不变），不带是列表；104 原来对只带 `pool_id` 回 422，这一处随 CORE-TASK-157 改为列表 | 否 |
| G9 | 平台运营日志（`platform_ops_log`）的列表 | 审计（可选） | 只读、按主键倒序、照后台列表规则；契约 §8.6 第 2 条的审计页没列它；Kelvin 2026-12-07 定做，已登记为 CORE-TASK-163；页面见第 2.7 节 | 否 |
| G10 | 会话响应里的角色 | 以后按角色隐藏按钮 | V1 不需要；分操作员时随账号角色表一起加 | 到时再改 |
| G11 | `/admin/` 的完整 CSP、`nosniff`、`Referrer-Policy` 与静态托管 | 全部 | 骨架的后端任务（第 11 节 F01）做：改 `app/api/requests.py`，`/admin/` 前缀的 CSP **替换**成第 6.1 节的完整策略（不是再加一条），`/api/` 的照 098 不变 | 否 |

另外两条：CORE-TASK-101 的读接口沿用 `/v1` 的 `GET skus` 查找参数，若实现时没有保留 `ids` 以外的组合，目录页的查找按实际接口改；登录尝试的查看原来不做页面，（0.12）见第 2.8 节。

## 10. CI、Worker 与浏览器验收

### 10.1 CI 的 `frontend` job（Kelvin 2026-11-24 定新开一个 job）

- 照 acuven-shop：`actions/setup-node@v4`（node 24，npm 缓存以 `frontend/package-lock.json` 为键），`working-directory: frontend` 里依次 `npm ci --no-audit --no-fund`、`npm run lint`、`npm run typecheck`、`npm test`、`npm run build`、`npm run check:dist`。
- **成为必需检查的顺序**：F03 把 job 加进 `ci.yml` 并合并之后，① Kelvin 在 GitHub 分支保护里把 `frontend` 加为必需检查；② 运营者 PR 把 `frontend` 加进 `.platform/project.yaml` 的 `required_status_checks`。先改 `project.yaml` 而 job 还不存在，Worker 会一直等一个不会出现的检查。页面任务都排在这两步之后。
- 改动只涉及 `frontend/` 的 PR，`unit` 与 `integration` 照跑（必需检查不能被路径过滤跳过）。

### 10.2 只在 CI 跑

前端检查不写进任何任务的 `allowed_commands`（本仓库 CLAUDE.md）；前端任务的验收标准写“由必需 CI 检查 `frontend` 执行并通过”。前端任务的 `allowed_commands` 照其他任务列 `lint.check`、`format.check`、`tests.unit`（它们不看 `frontend/`，照常零退出）。

### 10.3 Worker 写前端的限制

- Worker 的沙箱里不跑 node：实现会话写完页面后，类型与测试错误要到 PR 的 CI 才看得到。所以页面任务要小（第 11 节每个 300–800 行），逻辑尽量进有测试的纯函数。
- **两个骨架任务由 Claude Code 会话实现**（照登记的任务，照常走分支、Draft PR、独立审查与 CI），再由 OpenClaw 接后面的任务：F02 要联网跑 `npm install` 生成 `package-lock.json`，Worker 沙箱多半做不到；F03 改 `.github/workflows/ci.yml` 与 `Dockerfile`，推送工作流文件要 `workflow` 权限，而已登记任务的验收标准一律写“不改 CI、部署配置”。之后的任务不加依赖、不改锁文件、不改 CI 与 Dockerfile（验收标准写明）。（0.7）F25 改 ESLint 规则，要在本机反向验证，也由会话实现，同样不加依赖。
- `allowed_change_paths` 要逐个精确文件、不超过 12 个（本仓库 CLAUDE.md 的拆分规则）；`package-lock.json`、`.dockerignore`、`ci.yml` 等文件名能不能被控制面接受，登记时用 `contract_check` 核对。

### 10.4 浏览器验收（Kelvin 2026-11-24 定 V1 先不启用）

本仓库还没启用浏览器验收（`.platform/project.yaml` 没有 `acceptance_hosts`，`commands.yaml` 没有验收命令）。只有生产实例开着后台，Demo 上后台是关的，没有合适的验收环境。所以前端任务**不带 `acceptance` 块**；每个任务的验收标准另写一条“合并部署后的人工点检”（Kelvin 在生产后台照列出的两三步看一遍），不进 CI、不挡合并。以后有了可验收的环境再按 CLAUDE.md 的浏览器验收约定启用（另开运营者 PR）。

## 11. 建议的任务拆分（只建议，不登记）

Kelvin 2026-11-24 定**一次全部登记**。下表按依赖排好；“依赖”一列的后端任务必须先合并。F07、F20、F21 依赖第 9 节还没登记的后端缺口，要等那些后端任务登记之后才能一起登（登记时按缺口的任务号填 `depends_on`；G2 只是给总览响应加一个字段，建议在前端登记之前先登）。
每个任务的允许路径不超过 12 个（括号里是数目）。新页面要在 `src/App.tsx` 的路由表与 `src/components/Layout.tsx` 的导航里各加一行，这两个文件是页面任务的共享文件（同 Core 的 `app/main.py`），登记时逐个列进 `allowed_change_paths`。

| 编号 | 任务 | 层 | 依赖 | 粗估 |
| --- | --- | --- | --- | --- |
| F01 | Core 托管后台静态文件：`app/api/admin_static.py`、`app/main.py` 挂载、`app/api/requests.py` 把 `/admin/` 的 CSP 换成完整策略并加两个头（G11）、`tests/integration/test_admin_static.py`（临时目录放假产物）（4）。不碰 Dockerfile 与前端目录，合并后单独通过 CI | 后端 | CORE-TASK-098 | 300 |
| F02 | 前端工程骨架：`package.json`、`package-lock.json`、三个 `tsconfig`、`vite.config.ts`、`eslint.config.js`（含第 6.2 节的规则）、`index.html`、`src/main.tsx`、最小的 `src/App.tsx`、`src/styles.css`、`scripts/check-dist.mjs`（12）。**会话实现**（第 10.3 节），PR 正文贴本机跑 lint、类型检查、测试、构建与产物检查的结果 | 前端 | F01 | 400 |
| F03 | CI 与镜像：`ci.yml` 加 `frontend` job，`integration` job 的镜像构建之后查 `admin_static/index.html`；`Dockerfile` 加前端构建阶段；`.dockerignore`（3）。**会话实现** | CI 与部署 | F02 | 100 |
| — | （人）Kelvin 把 `frontend` 设为必需检查；运营者 PR 改 `project.yaml`（第 10.1 节） | 运营 | F03 | — |
| F04 | 公共库一：`lib/request.ts`（第 4.1 节的分类）、`lib/errorText.ts`、`lib/submission.ts`（提交键状态机）、`lib/ulid.ts`、`lib/refs.ts`，各带测试（10） | 前端 | F03 | 600 |
| F05 | 公共库二：`lib/paging.ts`、`lib/time.ts`、`lib/csv.ts`、`lib/roles.ts`、`lib/router.ts`，各带测试（10） | 前端 | F03 | 500 |
| F06 | 外壳与登录：`App.tsx` 路由表、`components/` 的五个文件（第 1.3 节）、登录页（0.6：含验证码一栏）、`api/session.ts` 及测试、`styles.css`（10）；0.6 加 `lib/errorText.ts` 及测试（四个新的码，共 12）；0.7 加顶栏与登录页的语言切换 | 前端 | F04、F05；0.6 加 ADMIN_AUTH 0.4 的登录六；0.7 加 F25 | 1000 |
| F07 | 库存总览与 SKU 详情、改配额、配额变更记录（显示读取时间） | 前端 | F06、CORE-TASK-100、G2 | 700 |
| F08 | 商品与 SKU 的查找、新建、修改、停用、重新启用 | 前端 | F06、CORE-TASK-101 | 700 |
| F09 | 目录导入的 CSV 预览与确认 | 前端 | F08 | 400 |
| F10 | 平台商品列表、挂上、改挂、解除 | 前端 | F06、CORE-TASK-102 | 500 |
| F11 | 期初导入（按编码换 `sku_id`）与池切上线 | 前端 | F06、CORE-TASK-103 | 500 |
| F12 | 收货、不可售与报损、流水页（审计的流水标签）与从流水发起更正 | 前端 | F06、CORE-TASK-103、CORE-TASK-104 | 700 |
| F13 | 盘点：开单、提交实数（含收件箱未清空的提示）、确认、取消 | 前端 | F12 | 600 |
| F14 | 平台订单列表、详情与待处理的三个操作 | 前端 | F06、CORE-TASK-106、CORE-TASK-108 | 600 |
| F15 | 人工登记（含复核与可能重复） | 前端 | F14 | 600 |
| F16 | 人工核对 | 前端 | F06、CORE-TASK-109 | 400 |
| F17 | 连接：列表、授权、断开、切换模式 | 前端 | F06、CORE-TASK-116、CORE-TASK-120 | 600 |
| F18 | 告警、继续销售或停售的决定、对账、不变量自查，顶栏的告警与逾期横幅 | 前端 | F06、CORE-TASK-104、CORE-TASK-109、CORE-TASK-116、CORE-TASK-125 | 600 |
| F19 | 审计的目录变更与配额变更两个标签页 | 前端 | F12、CORE-TASK-100、CORE-TASK-101 | 300 |
| F20 | 其余运营操作的按钮与“自动写平台已暂停”横幅（G5） | 前端 | F14、F17、G5 的后端任务 | 500 |
| F21 | 库存总览加平台读数与最近发布结果，SKU 详情改用按 SKU 读（G1、G3） | 前端 | F07、G1 与 G3 的后端任务 | 300 |
| F22 | （0.4）平台订单的改正事件：详情页事件上的“改正”与“已改正”标记，改正表单与复核（第 2.5 节）（5） | 前端 | F15、F17、F20、CORE-TASK-161 | 500 |
| F23 | （0.4）从平台拉规格列表逐行确认（第 2.6 节）（5） | 前端 | F10、CORE-TASK-162 | 500 |
| F24 | （0.4）审计的平台运营日志标签页（第 2.7 节）（5） | 前端 | F19、CORE-TASK-163 | 250 |
| F25 | （0.7）界面语言（第 4.7 节）：`lib/lang.tsx` 及测试，`lib/errorText.ts` 与 `lib/time.ts` 的文字改成中英两份及各自的测试，`eslint.config.js` 的两条规则，占位的 `App.tsx` 改用新写法，`index.html` 的标题改成不分语言的“Stock Core”（9）。**会话实现**（同 F02：要在本机跑 lint 反向验证，Worker 沙箱不跑 node），PR 正文贴临时文件的验证输出：写死的中文、`dangerouslySetInnerHTML`、别的文件里的 `localStorage`、`lib/lang.tsx` 里的 `sessionStorage` 与 `document.cookie` 都报错 | 前端 | F04、F05 | 400 |
| F26 | （0.12）审计的登录记录标签页（第 2.8 节）：`api/loginAttempts.ts` 及测试、`api/audit.ts`（只加 export）、`pages/audit/LoginAttemptsPage.tsx`、`AuditTabs.tsx`、`lib/router.ts` 及测试、`App.tsx`、`styles.css` | 前端 | ADMIN_AUTH 第 5.6 节的后端任务 | 900 |

- **一次登记、分两步进当前计划**：21 个任务在同一个登记 PR 里登为 `ready`，但只把 F01 排进 planning-v1 的「当前计划」，其余放「后续计划」。F02、F03 由会话实现、不交给 Worker。F04 起的任务等运营者 PR 把 `frontend` 加进 `project.yaml` 的必需检查（Kelvin 同时在分支保护里设好）时，由那个 PR 一并移进「当前计划」：人工步骤写不进 `depends_on`，先放进去的话 Worker 不会等 `frontend` 检查。
- （0.7）**F25 排在 F06 之前**，后面的页面任务都用它。F25 由会话实现，登记时照 `CORE-TASK-129`、`130` 的先例放「后续计划」、不进「当前计划」（免得 Worker 领走）；它没有自动收尾，合并后由运营者 PR 改成 `done`，F06 再移进「当前计划」。批准后由一个运营者 PR 登记 F25，并改还没做的 F06～F24（`CORE-TASK-133`～`148`、`164`～`166`）的登记：目的里点名第 4.7 节，验收标准写进“页面上的文字中英都有，用词照第 4.7 节的表”——并进已有的一条，不另加（`CORE-TASK-164`、`165` 已各有 8 条，到了上限）；原来写“中文”的两处（148 的发布结果取值、166 的操作名）改成中英都有。这些任务的允许路径不因此增加：页面文字就写在各自的文件里。改 F06 的登记之前，先由 Kelvin 确认含切换按钮的中英视觉稿，放进 `docs/design/`，在 F06 里点名照哪几张做；后面各页的视觉稿也要中英两份。
- 每个任务只做一层（F01 是后端，F03 是 CI 与部署，其余前端）。纯前端任务不碰钱与个人数据的规则，不在设计闸门内；它们依据的就是本设计，本设计批准即可登记。设计预审按 CLAUDE.md 的条件：前端任务没有闸门、不改库，`contract_check` 给出拆分 WARN 或预计接近 1500 行时才跑。
- 第 9 节的 G1～G9 由后端会话另行登记（G2、G3 已登记为 CORE-TASK-149，G1 为 150，G5 为 151～154，G7 为 162，G9 为 163；G4、G8 为 156、157），F07、F20、F21 跟在它们后面。
- （0.4）F22～F24 在 0.4 批准之后另登三个任务。它们都改 `src/App.tsx`（F24 还改 `src/components/Layout.tsx`），登记时照已登记前端任务的做法，接在最后一个前端任务（F21，CORE-TASK-148）之后用 `depends_on` 串起来。F22 依赖 F15 的 payload 拼法与复核、F17 读连接的模式；F20 也改订单详情页，所以排在它之后。F22 改的是平台订单事件的提交入口，碰状态机，但规则都在已批准的契约 0.26 与已登记的 CORE-TASK-159～161 里，页面不另立规则。真实适配器（P4f、P4g）上线之前入口授权不了（发起授权回 503 `adapter_missing`，CORE-TASK-116），连接一直是未授权，F23 的上线后人工点检只能点到“这个入口没有可用的授权”的提示，登记时照实写。

## 12. 需要 Kelvin 定的

已定（2026-11-24）：不用组件库；一次全部登记；新开 `frontend` job；V1 先不启用浏览器验收。

随本设计一起请 Kelvin 确认（都按推荐写进了正文，不同意的改设计）：

1. **由 Core 进程在 `/admin/` 下提供前端文件**（第 1.4 节），不另起前端容器。理由：反向代理只把 `/admin/` 与 `/api/` 转给生产 Core，再起一个容器要改 vhost 与部署；代价是 Core 镜像多一个 node 构建阶段（构建时间多一两分钟），运行镜像不含 node。
2. **页面一律按马来西亚时间（UTC+8）显示与输入**（第 4.4 节），不跟随浏览器时区。
3. ~~**界面只做简体中文**~~，错误码原文附在文字后面。（0.7：Kelvin 2026-12-27 改为中英都做、可以切换，见下面第 12～15 项。）
4. **两个骨架任务（F02、F03）由会话实现**（第 10.3 节：Worker 沙箱多半装不了 npm 依赖，推送工作流文件要额外权限）。
5. **缺口 G9（平台运营日志列表）做不做**：契约的审计页没有它，推荐做（低频操作在一处可查），放在 G5 那一批。（Kelvin 2026-12-07 定做，后端为 CORE-TASK-163；审计页上的标签页见第 2.7 节。）
6. **上线后的人工点检**代替浏览器验收（第 10.4 节），由 Kelvin 在生产后台过一遍。

随 0.4 请 Kelvin 确认的（都按推荐写进了正文；Kelvin 2026-12-07 批准）：

7. **改正表单预填被改正事件的 payload**（第 2.5 节），管理员只改错的那几项；复核页并排显示改前改后。另一种是空表单从头填，少一处预填逻辑，但容易把没错的项填错。
8. **“改正”做成单独的表单页**，不在订单详情里弹出：刷新后还在，路径与查询串里只有两个行 ID。
9. **拉规格页点了才读、不做“全部挂上”**（第 2.6 节）：每读一次都调平台；挂错一行会把订单扣到别的 SKU 上，所以逐行确认。
10. **运营日志的操作类型显示中文名**（0.7：英文界面显示英文名），悬停看原码（第 2.7 节的对照表，名字不合适的直接改表）。
11. **三处各登一个前端任务（F22～F24）**，排在已登记的前端任务之后（第 11 节）。

随 0.7 请 Kelvin 确认的（“中英都做，可切换”已定，下面是写法，都按推荐写进了正文；Kelvin 2026-12-27 批准）：

12. **选的语言记在浏览器里**（第 4.7 节）：这是“浏览器里什么都不存”的唯一例外，只存 `zh` 或 `en`。另一种是不存：每次刷新页面都回到浏览器的语言，要重新切。
13. **第一次打开跟随浏览器的语言**：浏览器首选语言是中文就显示中文，其余显示英文。
14. **英文用词照第 4.7 节的两张表**，不合适的直接改表。表以外的英文（四十多句错误说明、运营日志 16 种操作的英文名、各页的说明文字）由实现任务照这两张表起、由独立审查核对，不再逐句请 Kelvin 看；各页的主要文字在那一页的视觉稿里能看到。
15. **F25 由会话实现**，不交给 OpenClaw（第 10.3 节）：它改的是防止漏翻译与禁止浏览器存储的检查规则，写错了 CI 也是绿的，要在本机故意写错几处看它报不报错。

## 13. 修订记录

- **0.1**（2026-11-24）：草案。Kelvin 同日先定了组件库、登记范围、CI job 与浏览器验收四项。第 1 轮独立评审后改：结果未知后“放弃”保留业务引用、盘点等确认类只许同键重试；Dockerfile 与 CI 改动从 F01 移到 F03，骨架拆成每个不超过 12 个允许路径；期初按编码换 `sku_id`；CSRF 重发前核对用户名；会话依赖的 503 归为确定未生效；G6 改为授权跳转出错回页面（逾期横幅用已有的 `overdue`）；F07 依赖 G2；更正已被更正时链到流水。第 2 轮后改：期初 CSV 的列名例外写进第 4.6 节；F04 起的任务登记后先放「后续计划」，等 `frontend` 成为必需检查再移进「当前计划」；F03 的层改为 CI 与部署。
- **0.2**（2026-11-24，Kelvin 同日批准）：随契约 0.24 第 174 条，第 2.2 节库存总览的“待生效”按新判法。
- **0.3**（2026-11-30，Kelvin 同日定）：CORE-TASK-156 的 run 因任务契约与 CORE-TASK-101 的测试冲突失败；第 9 节 G4、G8 写明与 101、104 的查找同一路径、按查询参数分模式，101 不带参数、104 只带 `pool_id` 的请求由 422 改为列表。
- **0.4**（2026-12-07，Kelvin 同日批准）：补三处页面的设计。第 2.5 节平台订单的改正事件（契约 0.26，CORE-TASK-161）；第 2.6 节从平台拉规格列表逐行确认（缺口 G7，CORE-TASK-162）；第 2.7 节审计的平台运营日志标签页（缺口 G9，CORE-TASK-163）。连带改：概述的任务数；第 2.1 节加三条路径；第 2.2 节三行指向新小节；第 2.4 节 payload 拼法所在的文件名照 CORE-TASK-142 写；第 4.2、4.3 节的平台订单人工操作加上改正；第 4.4 节写明 `platform_time` 只收带 `Z` 的 UTC 文本（原来写的 `+08:00` 对这一项不成立，照 `parse_platform_time` 改正）；第 8 节测试表；第 9 节 G7、G9 两行；第 11 节加 F22～F24；第 12 节加第 7～11 项。第 1 轮独立审查后改：拉规格页点“挂上”时把共用的原因定下来、ID 不合格式的行不给按钮、`adapter_missing` 与 `token_unreadable` 各自的说法、结果未知后先读平台商品列表核对；改正表单的发生时间没动时原样带回；“已改正”带上改正那一条的结果；运营日志里作业写的行怎么显示。第 2 轮后改：真实适配器上线之前读规格得到的是“没有可用的授权”（入口授权不了，检查顺序里连接状态排在适配器之前），不是“对接还没上线”，第 2.6、11 节照此改；入口下拉只列启用中的；头部写上第 4.4 节的改动。
- **0.5**（2026-12-08，Kelvin 在当日计划里定做）：缺口 G6 并入还没实现的 CORE-TASK-116，授权跳转接口出错时 303 回连接页（过期为 `oauth=expired`，其余为 `oauth=failed`）；第 2.2 节连接一行去掉“看到错误页就返回”的提示，CORE-TASK-144 随之改。
- **0.6**（2026-12-27，Kelvin 同日批准）：登录验证码，随 [ADMIN_AUTH.md](ADMIN_AUTH.md) 0.4。第 3.1 节的回答表多四种情形，另加“验证码一栏”；第 3.3 节的重新登录同样适用；第 8 节多一项测试；第 11 节 F06 多依赖登录六。第 2.2、4.1 节各补上取验证码的接口。批准后改 `CORE-TASK-133` 的登记（目的、验收标准、依赖，允许路径加 `errorText.ts` 与它的测试）；`CORE-TASK-131` 不用改：`request.ts` 照“平的 JSON”认取验证码的 200，新的码由 133 补进 `errorText.ts`。
- **0.7**（2026-12-27，Kelvin 同日批准）：界面由只做简体中文改为中英都做、可以切换（Kelvin 同日定）。新增第 4.7 节；第 0、1.2、2.1、2.7、4.1、4.4、5.3、6.2、8 节随之改；第 11 节加 F25，F06 依赖它；第 12 节第 3 项作废，加第 12～15 项。[PLATFORM_CHANNELS.md](PLATFORM_CHANNELS.md) 的 V-06 同步改。不改契约与后端接口：服务端的 `message` 照旧只有给开发看的英文：两种语言的界面都不拿它当说明文字，只有第 5.2 节的 422 照旧附上它的原文。第 1 轮独立审查后改：账面、待处理标记、报损等用词；页面打开时就设 `<html lang>` 与标题；两条 ESLint 规则怎么并进现有配置，F25 改由会话实现；登记时并进已有的验收标准；视觉稿先确认再改 F06 的登记。
- **0.8**（2026-12-27，网址一处 Kelvin 同日随 [收货、不可售与报损、流水与更正的视觉稿](design/admin-stock-ops/README.md) 定稿批准）：更正页的网址由只带 `entry_id` 改为另带 `sku_id` 与 `recorded_at`（第 2.1、2.2 节）：后台没有按 `entry_id` 读单条流水的接口，只有 `entry_id` 时刷新后找不到原流水。查询串里仍只有 ID 与日期（第 2.1 节的规则）。第 4.4 节随视觉稿里的“最近 7 天、最近 30 天”补上：起点按浏览器时钟算（这句做法是登记时写的，图上看不到）。不加接口、不改契约。F12 拆成 `CORE-TASK-139`（收货、不可售与报损）与 `CORE-TASK-176`（流水与更正）。
- **0.9**（2026-12-30）：随[盘点、平台订单、人工登记、人工核对的视觉稿](design/admin-counts-orders/README.md)定稿。Kelvin 同日批准的：从订单详情“登记下一步”（第 2.1、2.4 节），盘点首页带列表、原因三选一、确认与取消先弹框，自动模式的平台只看旧的核对记录。登记时补的（图上看不到，或与图不同）：平台订单的标记筛选没有“没有标记”（接口不支持）；是不是自动模式从 `GET pools` 读；盘点的取消结果未知时也只许同键重试；已停用的入口不能登记与核对；浏览器后退拦不住。不加接口、不改契约。F13 拆成 `CORE-TASK-140`（开单、列表、提交点数）与 `177`（确认与取消），F14 拆成 `141`（列表与详情）与 `178`（待处理的三个操作），F15 拆成 `142`（新订单、待发货、复核）、`179`（取消、交运、退货验收）与 `180`（登记下一步），F16 仍是 `143`。
- **0.10**（2026-12-30）：随[连接、告警、对账、自查、审计与平台读数的视觉稿](design/admin-platforms/README.md)定稿，Kelvin 同日批准：总览只加“平台上”一列、写过去的细节放配额页，配额页加“两个平台现在的情况”，记决定的表单放告警页下方，自动写平台的暂停放连接页最下面，记已知差异前写明对账会跳过整张订单，自查对不上时提醒别凑数，审计的筛选与详情。登记时补的：横幅指向的那一页自己不显示这一条；告警没有平台时按 `order_ref` 的开头认；只有入口、没有订单的“平台通知卡住了”去连接页；对账未结束的写“还没结束”；配额页是哪种模式只看 `connection_mode`，没授权过的人工平台照样能确认已生效。不加接口、不改契约。F17 拆成 `CORE-TASK-144`（查看、授权、断开）与 `181`（切换模式），F18 拆成 `145`（告警、记决定）与 `182`（对账、自查），两条横幅并入 `147`；F19 仍是 `146`；F20 拆成 `147`（自动写平台的暂停、三条横幅）、`183`（清除标记、记已知差异）与 `184`（配额页的平台情况），F21 是 `148`（总览的平台读数、以前留的链接）。
- **0.11**（2026-12-31）：随[改正事件、从平台读规格与平台运营日志的视觉稿](design/admin-amend-models-ops/README.md)定稿，Kelvin 同日批准：第 2.5～2.7 节开头各一段（经过加序号、结果沿用现有写法、没改也能提交；没挂上与已挂上的写法和两个数；16 种操作名与按钮一致、对象与改动的写法）。登记时补的：人工模式从 `GET pools` 读；取消的改正固定用退款 ID 与每行两个件数的那一种，原来那条缺的留空；件数超过这一行的不挡；有行在提交中或结果未知时不能重新读取；逐行挂上结果未知时没有放弃（第 4.3 节），看有没有挂上时没看到仍算结果未知；运营日志各字段的名称与值怎么写。不加接口、不改契约。F22 拆成 `CORE-TASK-164`（哪一条改正了哪一条）、`185`（规则）与 `186`（按钮、表单与复核），F23 拆成 `165`（读取与列表）与 `187`（逐行挂上），F24 仍是 `166`。
- **0.12**（2027-01-01）：随[登录记录的视觉稿](design/admin-login-records/README.md)定稿，Kelvin 同日批准：加第 2.8 节登录记录标签页（接口见 [ADMIN_AUTH.md](ADMIN_AUTH.md) 0.5），第 2.1、2.2、11 节随之改。手机上的审计标签条打开时把当前标签滚进可见范围。
