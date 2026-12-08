# stock_core — 项目规则

> 本文件与同目录 `AGENTS.md` 是同一份内容的两个副本（分别给 Claude Code / Codex），改一个必须同步另一个。

---

## 项目概况

- **是什么**：Acuven Stock Core，商品身份目录与基础库存账的唯一权威（独立常驻服务＋独立库）。网店等外部业务模块只经 `/v1` 私有 API 调它；
  没有面向客户的界面。V1 的第一个接入方是公开网店 Demo（独立的 Demo Core 实例，`CORE_ENV=demo`）。
- **Inventory 深度融合进 Core**（`acuven_hub/DECISIONS.md` C-21，2026-11-23；契约 0.22、[docs/PLATFORM_CHANNELS.md](docs/PLATFORM_CHANNELS.md)、[docs/ADMIN_AUTH.md](docs/ADMIN_AUTH.md)，
  **Kelvin 2026-11-23 批准**）：没有“Inventory 模块”。生产实例的 Shopee 店与 TikTok Shop 店各是 Core 的一个平台入口，配额、安全库存与平台已售未扣是 Core 的状态，
  平台订单事件在 Core 的一笔事务里处理；Core 有一个给 Acuven 管理员用的后台（按 `CORE_ADMIN_ENABLED` 打开，Demo 上打开即拒绝启动）。写代码时不要再造“Inventory 服务”“Inventory 模块”这类边界。
- **设计依据**：[REQUIREMENTS.md](REQUIREMENTS.md)（需求，2026-11-10 修订）与 [docs/CONTRACT_V1.md](docs/CONTRACT_V1.md)（契约 0.21，Kelvin 2026-11-23 批准）。
  账本、流水、预留状态机、幂等、数据库结构都在设计闸门内：实现必须与契约一致，**偏离契约的改动先改契约、重新批准**，不在代码里另立规则。
  问题与答复见 [docs/OPEN_QUESTIONS.md](docs/OPEN_QUESTIONS.md)。
- **技术栈**：Python 3.12＋FastAPI＋SQLAlchemy 2/Alembic＋MySQL 8（共享 `infra_mysql` 里的独立库）；不用 Redis 存任何权威数据；
  Docker 镜像按提交 SHA 构建，`deploy.yml` 经 SSH 在服务器上换容器；Demo 实例不开公网入口，生产实例（契约 0.22 批准后）只经反向代理开放后台与平台接口（`/admin/`、`/api/`）。
- **任务编号**：`CORE-TASK-NNN`（控制面登记的 task_id_pattern：`^CORE-TASK-[0-9]{3}$`；project_id `stock_core`）
- **任务清单**：[docs/TODO.md](docs/TODO.md)（顶部的 planning-v1 块决定下一项任务）
- **OpenClaw 契约**：[.platform/](.platform/)（project / commands / tasks 三个文件，默认 deny）

## 本项目的代码约定

- **领域规则写成纯函数**，放 `app/domain/`：不 import FastAPI、SQLAlchemy 或任何做 I/O 的库，测试放 `tests/unit/`，用标准库 `unittest`。
  这样它们能在 Worker 的 MXC 沙箱里跑（`tests.unit`）。要数据库或 TestClient 的测试放 `tests/integration/`，只在 CI 的 `integration` job 跑。
  例外：要加载 OpenSSL 或 `ctypes` 的领域规则（标准库的 `hashlib.scrypt`、第三方的 `cryptography` 等）在沙箱里跑不了：沙箱关闭 Win32k，
  `_hashlib`、`_ssl`、`_ctypes` 与 `cryptography` 的扩展加载不了（不是所有编译扩展都这样，`unicodedata` 照常；`hashlib` 的 SHA-2 与 `hmac`
  不经 OpenSSL 也能算，不受影响）。这类规则单独放一个模块，测试放 `tests/integration/`（pytest，不需要数据库），由必需检查 `integration` 执行；
  `tests/unit/` 下的文件和它们导入的模块都不 import 它：一导入就加载这些扩展的模块（如 `cryptography`）会让 `tests.unit` 在沙箱里失败
  （先例：CORE-TASK-096 的 `pw_hash`、CORE-TASK-111 的 `platform_cipher`）。
- **一笔命令一个数据库事务**：余额、订单行累计、预留、流水、幂等记录、outbox 同库同事务提交；多 SKU 按 `(pool_id, sku_id)` 升序加锁（契约 §8.1、§12.1）。
- **流水只追加**：不 UPDATE、不 DELETE 流水；纠错走 `CORRECTION`。
- **Demo 与生产**：`CORE_ENV` 只在启动时读；Demo 专用能力（如每日重置）必须在 `CORE_ENV=production` 时不可达（契约 §6.1）。
- **数据库迁移只做向前兼容的扩展**（加表、加列、加索引），部署脚本在换容器前跑 `alembic upgrade head`。
- **流水类型约束因实例而异**：生产库的不含 `DEMO_RESET`。以后重建这条约束或流水表的迁移，按库里 `core_instance.core_env` 决定是否包含它，
  不按 `CORE_ENV`，也不按模型里的静态列表（契约 §6.1）。
- **共享文件清单**（登记同类任务时逐个对照，补进 `allowed_change_paths`）：
  - 新增 `/v1` 路由的任务：`app/main.py`（挂路由）；
  - 新增数据库模型模块的任务：`alembic/env.py`（在那里 import 新模型模块，登记到 `Base.metadata`）、`app/models/__init__.py` 与新迁移文件要一起列；`app/db.py` 不用改；
  - 新增配置项的任务：`app/config.py`、`docker-compose.yml`；`.env.example` 的文件名被控制面当作敏感路径拒绝，不能列，由登记任务的 PR 先写好这一项。

## 角色与流程

- **Claude Code 负责实现；另起一个 Claude 做独立审查；审查通过且必需 CI 检查全绿后，由实现会话把 PR 转为 Ready 并合并**
  （Kelvin 2026-11-11 定，取代原来的 Codex 审查、Kelvin 合并）。不直推默认分支，不绕过分支保护。
  - 审查方只看 PR 的改动与依据，不沿用实现会话的结论；结论（通过或要求修改，及所审的提交 SHA）以评论记在 PR 上。
    审查之后再有新提交，须重新审查。
  - 合并即部署：合并后的 Deploy 失败时，按下面「高风险操作」停下汇报，不重跑、不回滚，等 Kelvin 指示。
  - 只管会话里开的 PR；OpenClaw Worker 的 PR 仍按控制面流程合并：工作日计划里的条目与 Kelvin 插入的任务（插入即批准），由控制面按已批准的计划代为批准合并，Worker 照常先发的「已通过审查，等待批准」通知不用回；
    验收要写数据、计划条目对不上、合并条件 30 分钟仍不满足时控制面会另发消息请 Kelvin 批准，自动重试的 run 与不在计划里的 run 也由 Kelvin 在 Telegram「批准」推进。
  - 也包括改 `.platform/` 的会话 PR（算运营者的 PR）与碰钱、碰个人数据的实现 PR；后者的设计仍须 Kelvin 先批准（Kelvin 2026-11-11 定）。
- 一个编号任务一个分支一个 PR，不夹带；以 Draft PR 交付，CI 全绿后再请求审查。
- **碰钱、碰个人数据的任务先出设计、Kelvin 批准后才写代码**：钱包 / 账本 / 定价 / 支付 / 退款 / 幂等 / 状态机，
  以及收集、存储、展示、导出个人数据（姓名、电话、邮箱、地址、证件等）的改动。设计一变，之前的批准作废。
  纯前端样式、文档、CI、脚本不走闸门。PR 正文写明「设计闸门：<设计的 Issue 或 PR>」或「设计闸门：不适用」并给出理由。
- `.platform/` 只由运营者的 PR 与下面的自动收尾 PR 改；OpenClaw 的 run 改不了它。任务完成后由 OpenClaw 自动开收尾 PR，CI 通过后自动合并：
  只含两处机械改动——`tasks.yaml` 里该任务 `ready` 改成 `done`、从 planning-v1「当前计划」移除这一项（其后序号减一），
  不触发部署（`deploy.yml` 的 `paths-ignore`）。只有自动收尾失败（Telegram 收到「自动收尾失败」通知，附原因与建议）时才由人手工开收尾 PR。
  自动收尾要在控制面登记表给本项目加 `auto_closeout: true` 才启用（模板默认不启用；由控制面会话开登记表 PR），且 Worker 本机配置
  `merge_enabled` 为真；未启用时收尾 PR 由人手工开。

## 密钥与敏感信息不进仓库

- 绝不提交凭据、密钥、token、`.env`、证书私钥、客户数据。配置用 `.env.example` 写**变量名与明显的示例值**。
- 不写真实主机名、IP、域名、服务器上的绝对路径、本机路径。部署连接信息放 GitHub secrets，健康检查地址放 repository variables。
- 发现已经提交的密钥：立即告诉 Kelvin 去轮换，不要只删文件——历史里还在。

## 登记任务（.platform/tasks.yaml 与 planning-v1）

- 每个 `ready` 任务都要出现在 [docs/TODO.md](docs/TODO.md) 的 planning-v1 块里；「当前计划」里的每一项都要在 `tasks.yaml` 登记为 `ready`。
  格式见 `docs/TODO.md` 块上方的注释，格式不对整块作废、项目 fail closed。
- `allowed_change_paths` 逐个写精确文件路径（不是目录、不是通配符）；`allowed_commands` 只引用 `.platform/commands.yaml` 里已有的 id。
- **只在 CI 跑的检查不写进 `allowed_commands`**：用测试客户端 / asyncio 的 pytest（Worker 的 MXC 沙箱禁回环，会挂住）、
  前端 node 检查。Worker 本来就要等 PR 的必需 CI 检查全绿才进入「等待批准」，测试照样被强制；
  验收标准依赖它们通过时，写明由哪条必需 CI 检查（`project.yaml` 的 `required_status_checks` 里的 job 名）执行。
- **任务的标题、目的与验收标准里不写任何 `xxx://` 形式的地址、主机名、邮箱地址**（也不写 IP、绝对路径）：它们会原样进 PR 正文并过泄漏规则，被拒即 run 失败。
- **任务的 `title` 写成一句中文说明**：80 字符内，单行，不用反引号、尖括号、「」『』【】〖〗、emoji、链接、路径。
  OpenClaw 的推荐行会显示它：超过 80 字符、含反引号、尖括号、上述括号、不可见字符或泄漏形状的标题会被控制面拒绝、不显示；
  其余几条（一句中文、不用 emoji、链接、路径）是本项目的填写约定。
- **登记为 `ready` 之前按条件跑设计预审**（完整说明在控制面仓库 `docs/ONBOARD-PROJECT.md`「登记任务之前」）：
  - 要跑：任务有设计闸门（碰钱、碰个人数据、状态机、改数据库结构或迁移），或 `contract_check` 给出拆分 WARN（`consider splitting`），
    或预计改动接近约 1500 行。在控制面仓库对本仓库的干净检出（或 `git archive` 导出）运行
    `python -m worker.design_precheck --repo <检出> --project-id <project_id> --task <任务 id> --design <设计文件相对路径> --claude <claude 程序绝对路径>`，
    把完整输出贴进登记 PR；`NOT_READY` 的发现修掉，或逐条写明为什么不成立。
  - 其余任务在登记 PR 里写「预审：不适用」并给出理由。
- **拆分规则**：一个任务只做一层（数据库 / 业务规则 / 接口 / 前端），用 `depends_on` 串起来，每一层合并后都能单独通过检查与 CI；
  规则多的设计先交付规则与对应设计例子的测试，再接接口；`allowed_change_paths` 超过 12 个、验收标准超过 8 条、或预计改动超过约 1500 行，
  先拆（拆不开在任务里写明原因）；预审报出的 `SCOPE_GAP` 先改契约，不留到实现时。

```text
登记任务时的浏览器验收约定（OpenClaw 浏览器验收契约）：
- 有用户可见页面的前端任务，登记时默认带 acceptance 块：沿用项目已有的验收命令，writes: false，按页面写 2–4 个只读步骤
  （小写下划线步骤名），timeout_seconds 不超过 300；验收命令不写进 allowed_commands；allowed_change_paths 加上验收脚本。
- 验收标准里写清每个新步骤验什么，通用约束一句「沿用验收脚本已有的约束」带过；脚本只执行 stdin 里 steps 列出的步骤。
- 纯后端、数据库、文档任务不带；运营者说「这个不验」时不带。
- 任务的标题、目的与验收标准会原样进 PR 正文并过泄漏规则：不写任何 xxx:// 形式的地址、主机名、邮箱地址。
```

（上面这段只在项目启用了浏览器验收——`.platform/project.yaml` 有 `acceptance_hosts`、`commands.yaml` 有验收命令——之后才生效；
在那之前任务不带 `acceptance` 块，最后一条照样适用。）

## 高风险操作——失败一次即停

SSH / 远程登录、数据库连接与密码、任何认证连接测试、生产环境的删除 / 重启 / 清空、防火墙与安全组规则：
执行一次失败后停止并汇报现象，等 Kelvin 下一步指示，不换参数连续重试。诊断默认只读。

---

## 12 条规则

以下规则适用于本项目中的所有任务，除非被明确覆盖。
基本原则：在非平凡的工作上，谨慎优先于速度。简单任务自行判断。

### 规则一——先想清楚再写代码
把假设显式地说出来。拿不准就问，别猜。
存在歧义时，列出多种可能的理解方式。
如果有更简单的方案，大胆提出来。
搞不明白就停下来，说清楚哪里不明白。

### 规则二——简洁至上
用最少的代码解决问题。不写投机性代码。
不做超出要求的功能。只用一次的代码不搞抽象。
检验标准：资深工程师会不会说"搞复杂了"？如果会，简化。

### 规则三——精准手术式修改
只动必须动的地方。只清理自己造成的混乱。
不要"顺手优化"旁边的代码、注释或格式。
没坏的不要重构。遵循现有风格。

### 规则四——以目标驱动执行
定义成功标准。反复迭代直到验证通过。
不要按步骤执行，而是定义成功的样子，然后自己迭代。
清晰的成功标准能让你独立完成闭环。

### 规则五——只在需要判断力的地方使用模型
适合我做的：分类、起草文本、摘要、信息提取。
不该让我做的：路由、重试、确定性转换。
代码能回答的问题，就让代码来回答。

### 规则六——Token预算不是"建议"
单任务上限：4,000 tokens。单会话上限：30,000 tokens。
接近上限时，做一次总结，重新开始。
把超支暴露出来，不要悄悄超标。

### 规则七——遇到冲突要挑明，不要折中调和
如果两种模式互相矛盾，选一个（更新的/测试更充分的）。
说明理由，把另一个标记为待清理项。
不要把冲突的模式揉在一起。

### 规则八——先读再写
添加代码之前，先读懂导出接口、直接调用方和公共工具函数。
"看起来没关系"是最危险的判断。如果搞不懂代码为何如此组织，先问。

### 规则九——测试要验证意图，而不仅仅是行为
测试必须表达行为为什么重要，而不仅仅是它做了什么。
如果一条测试在业务逻辑变更时不会失败，那它就是错的。

### 规则十——每完成一个关键步骤，做一次检查点
总结做了什么、验证了什么、还剩什么。
如果你无法向我描述清楚当前状态，就不要继续。
如果你自己都搞不清了，停下来，重新梳理。

### 规则十一——遵循代码库的现有惯例，即使你不认同
在代码库内部，一致性 > 个人品味。
如果你真心认为某个惯例有害，提出来。但不要悄悄另立门户。

### 规则十二——大声报错
如果有任何东西被悄悄跳过，就不要说"已完成"。
如果跳过了任何测试，就不要说"测试通过"。
默认暴露不确定性，而不是掩盖它。
