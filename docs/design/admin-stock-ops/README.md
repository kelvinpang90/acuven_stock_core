# 收货、不可售与报损、流水与更正的视觉稿

Kelvin 2026-12-27 确认（中文 13 张、英文 13 张），收货和不可售与报损两页给 `CORE-TASK-139`，流水与更正两页给 `CORE-TASK-176` 照着做；规则与文字以 [ADMIN_FRONTEND.md](../../ADMIN_FRONTEND.md) 第 2.2、4、5 节与契约 §6.4、§6.5、§6.7、§6.8 为准，两边不一致时先问。外壳、按钮、输入框与提示条的样子照 [admin-login-shell](../admin-login-shell/README.md)。

- 每张有同名的 `png`（看样子）与 `html`（查颜色、尺寸、间距）。名字以 `En` 结尾的是英文界面，其余是中文界面。
- 桌面宽 1280，手机宽 390。
- `html` 里的样式是内联写的，只为出图；实现时统一写进 `frontend/src/styles.css`。
- 图里的 SKU、件数、时间、单号与 ID 都是示例。
- 左侧导航画的是全部页面做完之后；实现时只列已有的页面。审计记录的四个标签同样只列已有的（目录变更与配额变更由 `CORE-TASK-146` 加，平台运营日志由 `CORE-TASK-166` 加）。
- `StockFormStates`、`LedgerStates`、`CorrectionStates` 把几种状态排在一起看，上面的中文小标题与说明是给看图的人的，不是页面文字；卡片里只画了与这个状态有关的那几栏。

| 文件 | 画的是 | 任务 |
| --- | --- | --- |
| `Receipt`、`ReceiptPhone` | 收货表单 | 139 |
| `ReceiptDone`、`ReceiptDonePhone` | 收货已入账，写后的各量 | 139 |
| `Adjustment`、`AdjustmentPhone` | 不可售与报损：标不可售、恢复可售、报损三选一 | 139 |
| `StockFormStates` | 两张表单的其他状态：没填对、停用的 SKU、超过可用或不可售、提交中、结果未知、重试后得知之前已成功、放弃后改了内容再交、没有生效、SKU 刚被合并、库存池还没上线、现在的数没读到、三种动作成功 | 139（看流水的链接由 176 加） |
| `Ledger`、`LedgerPhone` | 一个 SKU 的流水 | 176 |
| `LedgerStates` | 流水页的其他状态、配额页上的“看流水”、每种流水叫什么、哪些能更正 | 176 |
| `Correction`、`CorrectionPhone` | 更正一条流水：左边原因与备注，右边现在与更正之后 | 176 |
| `CorrectionStates` | 没填对、提交中、结果未知、之前已成功、五种不能更正、没有生效、没指明哪一条、现在的数没读到、读取中、读失败 | 176（去盘点由 140 加） |

设计里没写、Kelvin 随视觉稿一起确认的几处：

- 原因从几个固定的里面选，不自己写代码；选“其他”时备注必填。存的代码：

| 用在哪里 | 原因（英文；存的代码） |
| --- | --- |
| 收货（可不选） | 进货（Purchase；`purchase`）、供应商补发（Supplier resend；`supplier_resend`）、其他（Other；`other`） |
| 标不可售 | 破损（Damaged；`damaged`）、过期（Expired；`expired`）、待检查（To be checked；`to_be_checked`）、其他 |
| 恢复可售 | 检查过可以卖（Checked, can be sold；`checked_ok`）、已修好（Repaired；`repaired`）、标错了（Marked by mistake；`marked_by_mistake`）、其他 |
| 报损 | 破损、过期、丢失（Lost；`lost`）、其他 |
| 更正 | 件数录错（Wrong quantity；`wrong_quantity`）、选错了 SKU（Wrong SKU；`wrong_sku`）、重复录了（Recorded twice；`recorded_twice`）、其他 |

  恢复可售的三个原因图里没有展开，英文与全部代码是登记时定的。
- 每行 SKU 旁写现在的数（收货与标不可售写可用，恢复与报损写不可售），只供参考，读不到不挡提交。
- 停用的 SKU 只提醒，照样能记；已合并的挡下，写出要改填哪个编码。
- 件数超过时整笔都不记，标出是哪几行、最多几件，并把现在的数更新。
- 收货与恢复可售成功后提醒多出来的还没分给平台，标不可售成功后提醒看未分配有没有小于 0。
- 流水默认看最近 30 天，另有最近 7 天、全部、自己选起止；最早的在最上面。
- 流水每格写变动之后的数，下面写变了多少；手机上只写变了的那几个量。
- 已更正过的流水，更正那条也在同一页时才标得出来，不在同一页时提交后由服务端拒绝。
- 更正只能整条冲掉；页面右边先算出更正之后的数，判定以服务端为准。
- 更正页的网址除了流水 ID，还带 SKU 与这条的记录时间：没有按流水 ID 读单条的接口，靠这两样从流水里找到它，刷新后也还在。
