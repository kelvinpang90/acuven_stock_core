// 库存池已上线、不能再导入期初（docs/ADMIN_FRONTEND.md 第 2.2 节“期初与上线切换”一行；契约 §6.2 第 2 条）：
// 选文件页打开时池已是 live、预览或确认得到 POOL_ALREADY_LIVE 时，两页都显示这一块，下面是去收货（CORE-TASK-139）
// 与去盘点（CORE-TASK-140）。外观照 docs/design/admin-go-live/ 的 StockImportNewStates、StockImportStates 与
// docs/design/admin-counts-orders/ 的 OtherLinks；样式在 styles.css。

import { countNewHref } from "../../api/counts";
import { receiptHref } from "../../api/stockOps";
import { POOL_LIVE_NOTICE } from "../../api/stockImports";
import { Notice } from "../../components/display";
import { useLang, type Text } from "../../lib/lang";

const GO_RECEIPT: Text = { zh: "去收货", en: "Go to receiving" };
const GO_COUNT: Text = { zh: "去盘点", en: "Go to stock count" };

export function PoolLiveNotice() {
  const { t } = useLang();
  return (
    <section className="sku-section">
      <Notice kind="info" title={t(POOL_LIVE_NOTICE.title)} detail={t(POOL_LIVE_NOTICE.detail)} />
      {/* 两页不传站内跳转进来：同一个窗口里打开，整页载入收货页或盘点页。 */}
      <div className="stock-ops-link stock-ops-links">
        <a href={receiptHref()}>{t(GO_RECEIPT)}</a>
        <a href={countNewHref()}>{t(GO_COUNT)}</a>
      </div>
    </section>
  );
}
