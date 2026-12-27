import { describe, expect, it } from "vitest";

import { COMMAND_ROLES, ROLES, acceptedRoles, canRun, type Command, type Role } from "./roles";

const COMMANDS = Object.keys(COMMAND_ROLES) as Command[];

describe("COMMAND_ROLES", () => {
  it("每个命令至少接受一个角色，都是三个角色之一，不重复", () => {
    for (const command of COMMANDS) {
      const roles = acceptedRoles(command);
      expect(roles.length, command).toBeGreaterThan(0);
      expect(new Set(roles).size, command).toBe(roles.length);
      for (const role of roles) expect(ROLES, command).toContain(role);
    }
  });

  // 契约 §10 第 3 条：只接受 `stock_admin` 的几类。
  it.each<Command>([
    "count.confirm",
    "correction.create",
    "unavailable.writeOff",
    "stockImport.preview",
    "stockImport.confirm",
    "pool.goLive",
    "allocation.update",
    "connection.authorize",
    "connection.disconnect",
    "connection.switchMode",
    "writePause.set",
    "writePause.clear",
    "reviewHold.clear",
    "manualQuota.confirm",
    "reconciliation.start",
  ])("%s 只接受 stock_admin", (command) => {
    expect(acceptedRoles(command)).toEqual(["stock_admin"]);
  });

  it.each<Command>([
    "receipt.create",
    "count.open",
    "count.submit",
    "count.cancel",
    "unavailable.mark",
    "unavailable.restore",
    "platformOrder.register",
    "platformOrder.retry",
    "platformOrder.resume",
    "platformOrder.closeHeld",
    "platformOrder.correct",
    "manualCheck.record",
    "knownDiscrepancy.mark",
    "attention.clear",
    "alert.acknowledge",
    "incident.decide",
  ])("%s 接受 stock_operator 与 stock_admin", (command) => {
    expect([...acceptedRoles(command)].sort()).toEqual(["stock_admin", "stock_operator"]);
  });

  it.each<Command>([
    "product.create",
    "product.update",
    "product.deactivate",
    "product.reactivate",
    "sku.create",
    "sku.update",
    "sku.deactivate",
    "sku.reactivate",
    "catalogImport.preview",
    "catalogImport.confirm",
    "listing.link",
    "listing.relink",
    "listing.unlink",
  ])("%s 只接受 catalog_admin", (command) => {
    expect(acceptedRoles(command)).toEqual(["catalog_admin"]);
  });

  it("上面三组列全了表里的命令", () => {
    const admin = COMMANDS.filter((c) => acceptedRoles(c).length === 1 && acceptedRoles(c)[0] === "stock_admin");
    const operator = COMMANDS.filter((c) => acceptedRoles(c).includes("stock_operator"));
    const catalog = COMMANDS.filter((c) => acceptedRoles(c).includes("catalog_admin"));
    expect(admin.length + operator.length + catalog.length).toBe(COMMANDS.length);
    expect(COMMANDS).toHaveLength(15 + 16 + 13);
  });
});

describe("canRun", () => {
  const all: Role[] = ["catalog_admin", "stock_admin", "stock_operator"];

  it("V1 的管理员持有三个角色，每个命令都能发", () => {
    for (const command of COMMANDS) expect(canRun(command, all), command).toBe(true);
  });

  it("只有 stock_operator 时不能确认盘点、更正、报损，能收货", () => {
    expect(canRun("count.confirm", ["stock_operator"])).toBe(false);
    expect(canRun("correction.create", ["stock_operator"])).toBe(false);
    expect(canRun("unavailable.writeOff", ["stock_operator"])).toBe(false);
    expect(canRun("receipt.create", ["stock_operator"])).toBe(true);
  });

  it("stock_admin 不能发目录命令", () => {
    expect(canRun("sku.create", ["stock_admin", "stock_operator"])).toBe(false);
  });

  it("没有角色什么都不能发", () => {
    for (const command of COMMANDS) expect(canRun(command, []), command).toBe(false);
  });
});
