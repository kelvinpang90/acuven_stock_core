# 期初与上线切换页的视觉稿

Kelvin 2026-12-27 确认（中文 15 张、英文 15 张），导入期初的两页给 `CORE-TASK-138`，上线切换页给 `CORE-TASK-175` 照着做；规则与文字以 [ADMIN_FRONTEND.md](../../ADMIN_FRONTEND.md) 第 2.2、4、5 节、契约 §6.3 与 [PLATFORM_CHANNELS.md](../../PLATFORM_CHANNELS.md) 第 6.1 节为准，两边不一致时先问。外壳、按钮、输入框与提示条的样子照 [admin-login-shell](../admin-login-shell/README.md)。

- 每张有同名的 `png`（看样子）与 `html`（查颜色、尺寸、间距）。名字以 `En` 结尾的是英文界面，其余是中文界面。
- 桌面宽 1280，手机宽 390。
- `html` 里的样式是内联写的，只为出图；实现时统一写进 `frontend/src/styles.css`。
- 图里的 SKU、件数、时间与 ID 都是示例。
- 左侧导航画的是全部页面做完之后；实现时只列已有的页面。
- `GoLiveStates`、`StockImportNewStates`、`StockImportStates` 把几种状态排在一起看，上面的中文小标题与说明是给看图的人的，不是页面文字；卡片里只画了与这个状态有关的那几栏。

| 文件 | 画的是 | 任务 |
| --- | --- | --- |
| `GoLive`、`GoLivePhone` | 上线之前：停止销售、清点实物、导入期初、切换上线四步 | 175 |
| `GoLiveConfirm`、`GoLiveConfirmPhone` | 切换前的确认框 | 175 |
| `GoLiveDone`、`GoLiveDonePhone` | 刚切换上线：接下来的三步 | 175（去人工登记的链接由 142 加） |
| `GoLiveStates` | 切换中、结果未知、重试后得知之前已成功、没有切换、早就上线了、读取中、读失败 | 175 |
| `StockImportNew`、`StockImportNewPhone` | 选文件，下面写文件怎么写 | 138（返回期初与上线切换由 175 加） |
| `StockImportNewStates` | 还没选文件、有几行没填对、正在查编码、有编码找不到、查编码时断了、列名不对、超过 100 行、文件读不出来、结果未知、库存池已上线 | 138（去收货由 139 加，去盘点由 140 加） |
| `StockImportPreview`、`StockImportPreviewPhone` | 预览结果：逐行写能不能导入 | 138 |
| `StockImportStates` | 预览与结果的其他状态：全部可以导入、一行都不能、都是 0 件、导入中、结果未知、过期、之前已成功、全部导入了、一行都没记成、确认前库存池上线了、编码没读到、读取中、不存在、读失败 | 138（返回期初与上线切换由 175 加，去收货与去盘点同上） |
| `StockImportDone`、`StockImportDonePhone` | 导入结果：每行记了没有 | 138（返回期初与上线切换由 175 加） |

设计里没写、Kelvin 随视觉稿一起确认的几处：

- 导航的“期初与上线切换”打开的是一页按顺序的步骤，导入期初从第 3 步进去；上线后换成接下来的三步，不再有导入入口。
- 件数没填对、编码重复或找不到时，整个文件都不预览，有问题的行一次全列出来。
- 件数是 0 的行不记期初，以后还能再导入；可以导入的都是 0 件时没有确认按钮。
- 期初记错了，上线前到流水里更正那一笔再重新导入，上线后只能靠盘点改。
- 切换上线时不检查有没有漏导的 SKU，只提醒没导过的从 0 件开始。
- 服务端只给 SKU ID，编码与名称另读一次；没读到时先显示 ID，给重试。

2026-12-30 改的一处，图没有重出：`GoLiveDone` 上线后第 1 步里的“已创建”“待交运”改成“新订单”“待发货”，与人工登记页的动作同名，文字照 [admin-counts-orders](../admin-counts-orders/README.md) 的 `OtherLinks`，由 `CORE-TASK-142` 改。
