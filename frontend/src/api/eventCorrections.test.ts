import { describe, expect, it } from "vitest";

import {
  ENTRY_COLUMN,
  correctedNote,
  correctsNote,
  entryText,
  eventAnchorId,
  eventCorrections,
  numberedAction,
  type CorrectionNote,
} from "./eventCorrections";
import type { OrderEvent } from "./platformOrders";

const TIME = "2026-12-30T01:40:02.000000Z";

function ev(id: string, overrides: Partial<OrderEvent> = {}): OrderEvent {
  return {
    eventRowId: id,
    action: "shipped",
    source: "webhook",
    payload: {},
    receivedAt: TIME,
    appliedAt: TIME,
    result: "applied",
    resultCode: null,
    correctsEventRowId: null,
    ...overrides,
  };
}

/** 一句标记拼成中文或英文，第 n 条照链接文字写。 */
function spell(note: CorrectionNote | null, lang: "zh" | "en"): string | null {
  if (note === null) return null;
  if (note.kind === "id") return `${note.label[lang]}${note.eventRowId}`;
  return `${note.before[lang]}${entryText(note.target)[lang]}${note.after[lang]}`;
}

describe("序号与页内链接的 id", () => {
  it("序号从 1 起，照接口给的顺序", () => {
    const rows = eventCorrections([ev("pev_a"), ev("pev_b"), ev("pev_c")]);
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3]);
    expect(rows.every((row) => row.corrects === null && row.correctedBy === null)).toBe(true);
    expect(eventCorrections([])).toEqual([]);
  });

  it("表格与卡片的 id 不同", () => {
    expect(eventAnchorId("table", 3)).not.toBe(eventAnchorId("card", 3));
    expect(eventAnchorId("table", 3)).not.toBe(eventAnchorId("table", 4));
  });

  it("列名、链接文字与手机上动作前面的序号中英都有", () => {
    expect(ENTRY_COLUMN).toEqual({ zh: "第几条", en: "Entry" });
    expect(entryText(5)).toEqual({ zh: "第 5 条", en: "entry 5" });
    expect(numberedAction(3, { zh: "交运", en: "Dispatch" })).toEqual({ zh: "3. 交运", en: "3. Dispatch" });
  });
});

describe("改正事件与被改正的事件", () => {
  it("改正事件指到第 n 条", () => {
    const rows = eventCorrections([
      ev("pev_1"),
      ev("pev_2"),
      ev("pev_3", { result: "attention" }),
      ev("pev_4"),
      ev("pev_5", { correctsEventRowId: "pev_3" }),
    ]);
    expect(rows[4]?.corrects).toEqual({
      kind: "link",
      before: { zh: "改正的是", en: "Amends " },
      target: 3,
      after: { zh: "", en: "" },
      alert: false,
    });
    expect(spell(rows[4]?.corrects ?? null, "zh")).toBe("改正的是第 3 条");
    expect(spell(rows[4]?.corrects ?? null, "en")).toBe("Amends entry 3");
    expect(rows[4]?.correctedBy).toBeNull();
    expect(rows[2]?.corrects).toBeNull();
    expect(rows[2]?.correctedBy?.kind).toBe("link");
    expect(rows[0]?.correctedBy).toBeNull();
  });

  it("改正的那一条是 applied：已改正，见第 n 条（已处理）", () => {
    const rows = eventCorrections([ev("pev_1", { result: "attention" }), ev("pev_2", { correctsEventRowId: "pev_1", result: "applied" })]);
    const note = rows[0]?.correctedBy ?? null;
    expect(spell(note, "zh")).toBe("已改正，见第 2 条（已处理）");
    expect(spell(note, "en")).toBe("Amended by entry 2 (applied)");
    expect(note?.kind === "link" && note.alert).toBe(false);
  });

  it("改正的那一条是 ignored：已改正，见第 n 条（不用处理）", () => {
    const note = correctedNote(2, "ignored");
    expect(spell(note, "zh")).toBe("已改正，见第 2 条（不用处理）");
    expect(spell(note, "en")).toBe("Amended by entry 2 (no action needed)");
    expect(note.kind === "link" && note.alert).toBe(false);
  });

  it("改正的那一条是 attention：改正过，第 n 条也没生效，用错误色，和已改正不同", () => {
    const note = correctedNote(6, "attention");
    expect(spell(note, "zh")).toBe("改正过，第 6 条也没生效");
    expect(spell(note, "en")).toBe("Amended, but entry 6 was not applied either");
    expect(note.kind === "link" && note.alert).toBe(true);
    const applied = correctedNote(6, "applied");
    for (const lang of ["zh", "en"] as const) {
      expect(spell(note, lang)).not.toBe(spell(applied, lang));
      expect(spell(note, lang)).not.toContain(lang === "zh" ? "已改正" : "Amended by");
    }
  });

  it("改正的那一条是别的值：已改正，见第 n 条，后面照结果的名称写", () => {
    expect(spell(correctedNote(4, "held"), "zh")).toBe("已改正，见第 4 条，待处理");
    expect(spell(correctedNote(4, "held"), "en")).toBe("Amended by entry 4, held");
    expect(spell(correctedNote(4, null), "zh")).toBe("已改正，见第 4 条，等待处理");
    expect(spell(correctedNote(4, null), "en")).toBe("Amended by entry 4, waiting to be processed");
    expect(spell(correctedNote(4, "odd_value"), "zh")).toBe("已改正，见第 4 条，odd_value");
    expect(spell(correctedNote(4, "odd_value"), "en")).toBe("Amended by entry 4, odd_value");
    const pending = correctedNote(4, null);
    expect(pending.kind === "link" && pending.alert).toBe(false);
  });

  it("一串改正：第 4 条由第 6 条改正、第 6 条又由第 8 条改正", () => {
    const events = [
      ev("pev_1", { action: "created" }),
      ev("pev_2", { action: "ready_to_ship" }),
      ev("pev_3"),
      ev("pev_4", { action: "cancelled", result: "attention" }),
      ev("pev_5"),
      ev("pev_6", { action: "cancelled", result: "attention", source: "manual", correctsEventRowId: "pev_4" }),
      ev("pev_7"),
      ev("pev_8", { action: "cancelled", result: "applied", source: "manual", correctsEventRowId: "pev_6" }),
    ];
    const rows = eventCorrections(events);
    expect(spell(rows[3]?.correctedBy ?? null, "zh")).toBe("改正过，第 6 条也没生效");
    expect(rows[3]?.corrects).toBeNull();
    expect(spell(rows[5]?.corrects ?? null, "zh")).toBe("改正的是第 4 条");
    expect(spell(rows[5]?.correctedBy ?? null, "zh")).toBe("已改正，见第 8 条（已处理）");
    expect(spell(rows[7]?.corrects ?? null, "zh")).toBe("改正的是第 6 条");
    expect(rows[7]?.correctedBy).toBeNull();
    for (const index of [0, 1, 2, 4, 6]) {
      expect(rows[index]?.corrects).toBeNull();
      expect(rows[index]?.correctedBy).toBeNull();
    }
  });

  it("指向的事件不在列表里：只给 ID，没有链接", () => {
    const rows = eventCorrections([ev("pev_1"), ev("pev_2", { correctsEventRowId: "pev_01JGB7X2M5" })]);
    expect(rows[1]?.corrects).toEqual({
      kind: "id",
      label: { zh: "改正的那一条：", en: "Entry it amends: " },
      eventRowId: "pev_01JGB7X2M5",
    });
    expect(spell(rows[1]?.corrects ?? null, "en")).toBe("Entry it amends: pev_01JGB7X2M5");
    expect(rows[0]?.correctedBy).toBeNull();
    expect(correctsNote(null, "pev_x").kind).toBe("id");
  });
});
