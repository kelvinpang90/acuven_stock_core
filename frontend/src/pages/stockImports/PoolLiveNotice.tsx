// 库存池已上线、不能再导入期初（docs/ADMIN_FRONTEND.md 第 2.2 节“期初与上线切换”一行；契约 §6.2 第 2 条）：
// 选文件页打开时池已是 live、预览或确认得到 POOL_ALREADY_LIVE 时，两页都显示这一块，下面是去收货（CORE-TASK-139）。
// 去盘点的链接由 CORE-TASK-140 加。外观照 docs/design/admin-go-live/ 的 StockImportNewStates、StockImportStates；
// 样式在 styles.css。

import { receiptHref } from "../../api/stockOps";
import { POOL_LIVE_NOTICE } from "../../api/stockImports";
import { Notice } from "../../components/display";
import { useLang, type Text } from "../../lib/lang";

const GO_RECEIPT: Text = { zh: "去收货", en: "Go to receiving" };

export function PoolLiveNotice() {
  const { t } = useLang();
  return (
    <section className="sku-section">
      <Notice kind="info" title={t(POOL_LIVE_NOTICE.title)} detail={t(POOL_LIVE_NOTICE.detail)} />
      {/* 两页不传站内跳转进来：同一个窗口里打开，整页载入收货页。 */}
      <div className="stock-ops-link">
        <a href={receiptHref()}>{t(GO_RECEIPT)}</a>
      </div>
    </section>
  );
}
