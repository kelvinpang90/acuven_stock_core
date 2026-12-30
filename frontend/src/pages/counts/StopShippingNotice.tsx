// 点数之前先停止在平台上交运（docs/ADMIN_FRONTEND.md 第 2.2 节“盘点”一行；PLATFORM_CHANNELS 第 6.3 节）：盘点页与
// 未确认的盘点单上面都有这一条，已确认、已取消的单不显示。本任务只写文字，去人工登记的链接由 CORE-TASK-142 加。
// 外观照 docs/design/admin-counts-orders/ 的 CountNew、Count；样式在 styles.css。

import { Notice } from "../../components/display";
import { useLang, type Text } from "../../lib/lang";

const STOP_SHIPPING: { readonly title: Text; readonly detail: Text } = {
  title: {
    zh: "点数之前，先停止在平台上交运要点的 SKU",
    en: "Before you count, stop dispatching these SKUs on the platforms",
  },
  detail: {
    zh: "人工模式的平台，先把已经交运的登记完，不然会算错。",
    en: "For platforms in manual mode, enter everything already dispatched first, or the numbers will be wrong.",
  },
};

export function StopShippingNotice() {
  const { t } = useLang();
  return <Notice kind="warning" title={t(STOP_SHIPPING.title)} detail={t(STOP_SHIPPING.detail)} />;
}
