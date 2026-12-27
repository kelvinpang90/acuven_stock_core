# 平台商品页的视觉稿

Kelvin 2026-12-27 确认（中文 10 张、英文 10 张），给 `CORE-TASK-137` 照着做；规则与文字以 [ADMIN_FRONTEND.md](../../ADMIN_FRONTEND.md) 第 2.2、4、5 节与契约 §2.9 为准，两边不一致时先问。外壳、按钮、输入框与提示条的样子照 [admin-login-shell](../admin-login-shell/README.md)。

- 每张有同名的 `png`（看样子）与 `html`（查颜色、尺寸、间距）。名字以 `En` 结尾的是英文界面，其余是中文界面。
- 桌面宽 1280，手机宽 390。
- `html` 里的样式是内联写的，只为出图；实现时统一写进 `frontend/src/styles.css`。
- 图里的平台商品 ID、规格 ID、SKU、件数、时间与 ID 都是示例。
- 左侧导航画的是全部页面做完之后；实现时只列已有的页面。
- `ListingsStates`、`ListingFormStates` 把几种状态排在一起看，上面的中文小标题与说明是给看图的人的，不是页面文字；卡片里只画了与这个状态有关的那几栏。

| 文件 | 画的是 |
| --- | --- |
| `Listings`、`ListingsPhone` | 列表：按平台、状态、SKU 编码筛，每条有改挂与解除；手机上每条一张卡片 |
| `ListingsStates` | 还没有内容、筛选后没有、从 SKU 页点过来、入口已停用、SKU 编码没读到、读取中、读失败、三种成功提示、查的编码没有 SKU |
| `ListingLink`、`ListingLinkPhone` | 挂上 |
| `ListingRelink`、`ListingRelinkPhone` | 改挂 |
| `ListingUnlink`、`ListingUnlinkPhone` | 解除 |
| `ListingFormStates` | 规格已经挂着、SKU 已挂了别的规格、原 SKU 还有配额、别人刚改过、别人刚解除、入口刚被停用、SKU 不能用、字段没填对、重新挂上、提交中、结果未知、不存在、读失败 |

设计里没写、Kelvin 随视觉稿一起确认的几处：

- 已解除的条目有“重新挂上”：打开挂上的表单，原来的平台、两个 ID 与 SKU 已填好。
- 改挂与解除的表单旁先写明配额要改为 0，并给到配额页的链接；挂上与改挂成功后提示去分配额。
- 入口已停用的条目只有解除。
- 列表接口只给 SKU ID，编码另读一次；没读到时先显示 ID，给重试。

定稿后改了 `ListingFormStates` 的两处：结果未知一格的“打开列表”做成链接，开新标签页；“SKU 不能用”一格给看图的人的说明写准，所属商品停用要提交后才知道。

没有画的：到“从平台读规格”页的入口，由 `CORE-TASK-165` 加。
