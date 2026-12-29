# 盘点、平台订单、人工登记、人工核对的视觉稿

Kelvin 2026-12-30 确认（中文 28 张、英文 28 张），给 `CORE-TASK-140`～`143` 与拆出来的 `177`～`180` 照着做；规则与文字以 [ADMIN_FRONTEND.md](../../ADMIN_FRONTEND.md) 0.9 第 2.2、2.4、4、5 节与契约 §3.2、§5.10、§6.6 为准，两边不一致时先问。外壳、按钮、输入框与提示条的样子照 [admin-login-shell](../admin-login-shell/README.md)。

- 每张有同名的 `png`（看样子）与 `html`（查颜色、尺寸、间距）。名字以 `En` 结尾的是英文界面，其余是中文界面。
- 桌面宽 1280，手机宽 390。
- `html` 里的样式是内联写的，只为出图；实现时统一写进 `frontend/src/styles.css`。
- 图里的订单号、SKU、件数、时间与 ID 都是示例。
- 左侧导航画的是全部页面做完之后；实现时只列已有的页面。
- 名字带 `States` 的，以及 `RegisterForms` 与 `OtherLinks`，把几种状态排在一起看，上面的小标题与说明是给看图的人的，不是页面文字；卡片里只画了与这个状态有关的那几栏。

| 文件 | 画的是 | 任务 |
| --- | --- | --- |
| `CountNew`、`CountNewPhone` | 盘点首页：开单与盘点单列表 | 140 |
| `Count`、`CountPhone` | 一张未确认的盘点单 | 140（确认盘点一块由 177 做） |
| `CountConfirm`、`CountConfirmPhone` | 确认前的对话框 | 177 |
| `CountDone`、`CountDonePhone` | 已确认，只读 | 177 |
| `CountStates` | 盘点的其他状态 | 140；确认与取消的几格 177 |
| `PlatformOrders`、`PlatformOrdersPhone` | 平台订单列表 | 141（人工登记按钮由 142 加） |
| `PlatformOrder`、`PlatformOrderPhone` | 一张已确认的订单 | 141（登记下一步由 180 加） |
| `PlatformOrderHeld`、`PlatformOrderHeldPhone` | 一张待处理的订单 | 141；这张单要处理一块 178，登记下一步 180 |
| `PlatformOrderStates` | 视图、标记、三个操作的结果、什么时候有登记下一步 | 141、178、180 |
| `Register`、`RegisterPhone` | 人工登记：新订单 | 142（取消、交运、退货验收三个动作由 179 加，指路的一句由 180 加） |
| `RegisterReview`、`RegisterReviewPhone` | 提交前复核 | 142 |
| `RegisterNext`、`RegisterNextPhone` | 从订单详情登记下一步 | 180 |
| `RegisterForms` | 五种动作各填什么 | 142（待发货、平台商品不在列表里）、179（取消、交运、退货验收）、180（从订单详情进来的两格） |
| `RegisterStates` | 人工登记的其他状态 | 142；可能重复 179；从订单详情进来的几格 180 |
| `ManualChecks`、`ManualChecksPhone`、`ManualCheckStates` | 人工核对 | 143 |
| `OtherLinks` | 别的页面上接过来的链接 | 前两格 140，第三格 142 |

设计里没写、Kelvin 随视觉稿一起确认的几处：

- 盘点首页带盘点单列表，默认只看未确认的。确认时原因三选一，选“其他”时备注必填；确认前的对话框列出有差的 SKU，取消也先弹框。存的代码是登记时定的：

| 原因（中文） | 英文 | 存的代码 |
| --- | --- | --- |
| 定期盘点 | Regular count | `regular_count` |
| 发现数不对 | Numbers looked wrong | `numbers_wrong` |
| 其他 | Other | `other` |

- 架上件数含已付款还没寄走的。
- 平台订单分全部、待处理、有标记三个标签；11 种标记各有中英名称，附原码。
- 待处理的三个按钮按原因突出一个，关闭先弹框。
- 人工登记的取消先选订单还没扣库存还是已扣库存；平台商品按 SKU 下拉选，没挂上的自己填 ID，没有规格填减号；登记结果写在订单详情最上面；离开与作废先弹框。
- 从订单详情“登记下一步”：平台、订单号与各行自动带出来，只填这一步的件数，件数不预填。能登记什么见设计第 2.4 节的表。
- 人工核对两个平台左右两栏；有没有差异不预先选好；已切到自动的只显示以前的记录。

登记时按接口核对改的几处，图没有重出，以这里和任务为准：

- `PlatformOrders` 的标记筛选没有“没有标记”（接口不支持），改成不限、有标记与 11 种标记。
- `ManualCheckStates` 的说明写“是不是自动模式从连接接口读”，实际从库存池接口（`GET pools` 的 `connection_mode`）读；已停用的平台与自动模式一样只显示以前的记录。
- 确认或取消盘点单时，还有没提交的行的，对话框里多一句填了还没提交的不算。
- 人工登记提交中或结果未知时离开，对话框的正文改写不知道有没有登记上、离开后到平台订单里看。
- 事件的动作比图上多一种退货申请（Return requested；`return_requested`），只会从平台自动来，只写动作。
- 已取消的盘点单不显示已提交的点数：服务端取消时已经删掉。
- 标记 `core_rejected` 在图上都写库存不够或没扣成库存；已确认的单库存早已扣过，这时写库存账没有接受（Not accepted by the stock ledger）；筛选里这一项写库存账拒绝（Rejected by the stock ledger）。
- 经过里，后台的重试与继续处理也各是一条，动作写重试、继续处理；关闭与登记整单取消分不出来，都写取消。
- 有标记的单，上面的提示只写请照卖家后台核对下面的经过，不指是哪一条。
- `ManualCheckStates` 的平台已停用除了 `channel_not_active`，更常见的回答是 422 只带 `channel_id`，两种写同一句；人工登记时遇到这个 422 也写这一句。
- 从订单详情登记下一步时，件数超过这一行的件数在浏览器里就挡下。
