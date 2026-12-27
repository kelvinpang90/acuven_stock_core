import { describe, expect, it } from "vitest";

import { qtyView, requestIdText, timeTextView } from "./display";

describe("qtyView", () => {
  it("正数", () => {
    expect(qtyView(120)).toEqual({ text: "120", negative: false });
  });

  it("零不标红", () => {
    expect(qtyView(0)).toEqual({ text: "0", negative: false });
    expect(qtyView(-0)).toEqual({ text: "0", negative: false });
  });

  it("负数标红，不自己加“超额”", () => {
    expect(qtyView(-3)).toEqual({ text: "-3", negative: true });
  });
});

describe("timeTextView", () => {
  it("按马来西亚时间显示，悬停是服务端原文", () => {
    const raw = "2026-11-24T12:05:31.123456Z";
    expect(timeTextView(raw)).toEqual({ shown: "2026-11-24 20:05:31", title: raw, dateTime: raw });
  });

  it("不合格式的显示原文", () => {
    for (const raw of ["2026-11-24 12:05:31", "2026-11-24", "yesterday", ""]) {
      expect(timeTextView(raw)).toEqual({ shown: raw, title: raw, dateTime: undefined });
    }
  });
});

describe("requestIdText", () => {
  it("中英两份", () => {
    expect(requestIdText("req_1")).toEqual({ zh: "请求编号 req_1", en: "Request ID req_1" });
  });
});
