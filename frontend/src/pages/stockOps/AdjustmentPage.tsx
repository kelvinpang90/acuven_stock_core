// 不可售与报损（/admin/adjustments/new；docs/ADMIN_FRONTEND.md 第 2.2 节“不可售与报损”一行；契约 §6.5）：
// 标不可售、恢复可售、报损三选一，每行一个 SKU。表格、原因、备注、时间、提示与成功后的写后各量都在
// StockLinesForm.tsx，判断在 api/stockOps.ts。外观照 docs/design/admin-stock-ops/ 的 Adjustment、AdjustmentPhone
// 与 StockFormStates。

import type { Text } from "../../lib/lang";
import { StockOpsPage } from "./StockLinesForm";

export const ADJUSTMENT_TITLE: Text = { zh: "不可售与报损", en: "Unavailable stock" };

const INTRO: Text = {
  zh: "把坏的、待检查的货从可用里分出来，或放回去、报损。一次只做一种。",
  en: "Set aside damaged stock or stock to be checked, put it back, or write it off. One action at a time.",
};

export function AdjustmentPage({ onNavigate }: { readonly onNavigate: (to: string) => void }) {
  return <StockOpsPage kind="adjustment" title={ADJUSTMENT_TITLE} intro={INTRO} onNavigate={onNavigate} />;
}
