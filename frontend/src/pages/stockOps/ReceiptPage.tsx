// 收货（/admin/receipts/new；docs/ADMIN_FRONTEND.md 第 2.2 节“收货”一行；契约 §6.4）：新到的货入账，每行一个 SKU。
// 表格、原因、备注、时间、提示与成功后的写后各量都在 StockLinesForm.tsx，判断在 api/stockOps.ts。
// 外观照 docs/design/admin-stock-ops/ 的 Receipt、ReceiptPhone、ReceiptDone、ReceiptDonePhone 与 StockFormStates。

import type { Text } from "../../lib/lang";
import { StockOpsPage } from "./StockLinesForm";

export const RECEIPT_TITLE: Text = { zh: "收货", en: "Receiving" };

const INTRO: Text = {
  zh: "新到的货入账。每行一个 SKU，填实际点到的件数，一次最多 100 行。",
  en: "Record stock that has arrived. One row per SKU, with the quantity you counted. Up to 100 rows at a time.",
};

export function ReceiptPage({ onNavigate }: { readonly onNavigate: (to: string) => void }) {
  return <StockOpsPage kind="receipt" title={RECEIPT_TITLE} intro={INTRO} onNavigate={onNavigate} />;
}
