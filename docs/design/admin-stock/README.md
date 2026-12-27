# 库存总览与单个 SKU 配额页的视觉稿

Kelvin 2026-12-27 确认（中文 8 张、英文 8 张）。库存总览给 `CORE-TASK-134`，单个 SKU 的配额页给 `CORE-TASK-172` 照着做；规则与文字以 [ADMIN_FRONTEND.md](../../ADMIN_FRONTEND.md) 第 2.2、4、5 节与契约 §3.1、§3.2 为准，两边不一致时先问。外壳、按钮、输入框与提示条的样子照 [admin-login-shell](../admin-login-shell/README.md)。

- 每张有同名的 `png`（看样子）与 `html`（查颜色、尺寸、间距）。名字以 `En` 结尾的是英文界面，其余是中文界面。
- 桌面宽 1280，手机宽 390。
- `html` 里的样式是内联写的，只为出图；实现时统一写进 `frontend/src/styles.css`。
- 图里的 SKU、件数、时间、平台商品 ID、账号 ID 都是示例；哪个平台是人工模式、哪个是自动模式也是示例。
- 左侧导航画的是全部页面做完之后；实现时只列已有的页面。
- `StockOverviewStates`、`SkuAllocationStates` 把几种状态排在一起看，上面的中文小标题与说明是给看图的人的，不是页面文字；卡片里只画了与这个状态有关的那几栏。

| 文件 | 画的是 |
| --- | --- |
| `StockOverview` | 库存总览，桌面：表头分两行，按入口分组；超额、待生效、待核对的标记 |
| `StockOverviewPhone` | 库存总览，手机：每个 SKU 一张卡片，不用左右滑的表格 |
| `StockOverviewStates` | 没有内容、读取中、读失败、筛选没有对上 |
| `SkuAllocation`、`SkuAllocationPhone` | 单个 SKU 的配额页：账面各量、改配额与预览、平台商品、配额变更记录 |
| `SkuConflict`、`SkuConflictPhone` | 改配额时平台刚卖出（`QUOTA_CHANGED`）：新旧值并排，核对后再交 |
| `SkuAllocationStates` | 会超额的预览、各种被拒、字段错误、提交中、结果未知、改好了、没有记录、读失败、两张表没有内容 |

没有画的：手机上配额变更记录的翻页（照桌面那张，实现时要有）；设计第 2.1 节写的“流水入口”已画在 [admin-stock-ops](../admin-stock-ops/README.md) 的 `LedgerStates`（“配额页上的入口”），由 `CORE-TASK-176` 加。

分两次做的：图里到期初导入、平台商品页、人工核对页的链接由 `CORE-TASK-148` 接上，在那之前只有文字，因为那三页排在 134、172 之后。
