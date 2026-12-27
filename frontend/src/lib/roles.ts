// 后台每个写命令接受的角色（docs/ADMIN_FRONTEND.md 第 2.3 节），抄契约 §10 第 3 条的角色表。
// V1 不用它隐藏按钮：会话接口不返回角色，而每个管理员都持有三个角色；服务端的 403 `FORBIDDEN` 始终是最终把关。

export const ROLES = ["catalog_admin", "stock_admin", "stock_operator"] as const;
export type Role = (typeof ROLES)[number];

const CATALOG: readonly Role[] = ["catalog_admin"];
const ADMIN: readonly Role[] = ["stock_admin"];
const OPERATOR: readonly Role[] = ["stock_operator", "stock_admin"];

export const COMMAND_ROLES = {
  // 目录写命令（商品与 SKU 的新建、修改、停用、重新启用）、批量导入的预览与确认
  "product.create": CATALOG,
  "product.update": CATALOG,
  "product.deactivate": CATALOG,
  "product.reactivate": CATALOG,
  "sku.create": CATALOG,
  "sku.update": CATALOG,
  "sku.deactivate": CATALOG,
  "sku.reactivate": CATALOG,
  "catalogImport.preview": CATALOG,
  "catalogImport.confirm": CATALOG,
  // 期初导入的预览与确认；池切 live
  "stockImport.preview": ADMIN,
  "stockImport.confirm": ADMIN,
  "pool.goLive": ADMIN,
  // 收货；盘点开单、提交实数、取消；标不可售、恢复可售
  "receipt.create": OPERATOR,
  "count.open": OPERATOR,
  "count.submit": OPERATOR,
  "count.cancel": OPERATOR,
  "unavailable.mark": OPERATOR,
  "unavailable.restore": OPERATOR,
  // 确认盘点、更正、报损
  "count.confirm": ADMIN,
  "correction.create": ADMIN,
  "unavailable.writeOff": ADMIN,
  // 平台商品的挂上、改挂、解除
  "listing.link": CATALOG,
  "listing.relink": CATALOG,
  "listing.unlink": CATALOG,
  // 改配额与安全库存；平台连接的授权与断开
  "allocation.update": ADMIN,
  "connection.authorize": ADMIN,
  "connection.disconnect": ADMIN,
  // 后台对平台订单的操作：人工登记（含退货验收）、待处理重试、映射补上后继续处理、关闭平台已取消的待处理单、改正事件
  "platformOrder.register": OPERATOR,
  "platformOrder.retry": OPERATOR,
  "platformOrder.resume": OPERATOR,
  "platformOrder.closeHeld": OPERATOR,
  "platformOrder.correct": OPERATOR,
  // 平台运营：设上与解除自动写平台暂停、解除读回待核对、确认人工配额已生效、手动发起对账、切换平台连接的模式
  "writePause.set": ADMIN,
  "writePause.clear": ADMIN,
  "reviewHold.clear": ADMIN,
  "manualQuota.confirm": ADMIN,
  "reconciliation.start": ADMIN,
  "connection.switchMode": ADMIN,
  // 平台运营：记人工核对、记已知差异、清除已确认单的待处理标记、确认告警、记“继续销售或手动停售”的决定
  "manualCheck.record": OPERATOR,
  "knownDiscrepancy.mark": OPERATOR,
  "attention.clear": OPERATOR,
  "alert.acknowledge": OPERATOR,
  "incident.decide": OPERATOR,
} as const satisfies Record<string, readonly Role[]>;

export type Command = keyof typeof COMMAND_ROLES;

/** 这个命令接受的角色。 */
export function acceptedRoles(command: Command): readonly Role[] {
  return COMMAND_ROLES[command];
}

/** 持有 `held` 这些角色的人能不能发这个命令。以后会话响应带角色时（第 9 节 G10）页面才用。 */
export function canRun(command: Command, held: readonly Role[]): boolean {
  return acceptedRoles(command).some((role) => held.includes(role));
}
