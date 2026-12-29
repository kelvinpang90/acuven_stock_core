// 库存池已上线、不能再导入期初（docs/ADMIN_FRONTEND.md 第 2.2 节“期初与上线切换”一行；契约 §6.2 第 2 条）：
// 选文件页打开时池已是 live、预览或确认得到 POOL_ALREADY_LIVE 时，两页都显示这一块。
// 去收货与去盘点的链接由 CORE-TASK-139、140 加，这里只写文字。外观照 docs/design/admin-go-live/ 的 StockImportNewStates、
// StockImportStates；样式在 styles.css。

import { POOL_LIVE_NOTICE } from "../../api/stockImports";
import { Notice } from "../../components/display";
import { useLang } from "../../lib/lang";

export function PoolLiveNotice() {
  const { t } = useLang();
  return (
    <section className="sku-section">
      <Notice kind="info" title={t(POOL_LIVE_NOTICE.title)} detail={t(POOL_LIVE_NOTICE.detail)} />
    </section>
  );
}
