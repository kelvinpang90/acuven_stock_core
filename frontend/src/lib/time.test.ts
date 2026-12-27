import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MYT_LABEL,
  formatMyt,
  localInputToRfc3339,
  localInputToUtc,
  parseRfc3339,
  rfc3339ToLocalInput,
} from "./time";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("MYT_LABEL", () => {
  it("两种语言各自的写法，接在列名后面", () => {
    expect(`更新时间${MYT_LABEL.zh}`).toBe("更新时间（UTC+8）");
    expect(`Updated${MYT_LABEL.en}`).toBe("Updated (UTC+8)");
  });
});

describe("formatMyt", () => {
  it("UTC 换成马来西亚时间，跨日", () => {
    expect(formatMyt("2026-11-24T16:30:00Z")).toBe("2026-11-25 00:30:00");
  });

  it("服务端的微秒与带偏移的文本", () => {
    expect(formatMyt("2026-11-24T12:05:31.123456Z")).toBe("2026-11-24 20:05:31");
    expect(formatMyt("2026-11-24T20:05:31+08:00")).toBe("2026-11-24 20:05:31");
    expect(formatMyt("2026-12-31T23:59:59-01:00")).toBe("2027-01-01 08:59:59");
  });

  it.each(["America/New_York", "Pacific/Kiritimati", "UTC"])("浏览器时区是 %s 也一样", (zone) => {
    vi.stubEnv("TZ", zone);
    expect(formatMyt("2026-11-24T16:30:00Z")).toBe("2026-11-25 00:30:00");
  });

  it("改浏览器时区确实改了本地时间（上一条测试有意义）", () => {
    const at = new Date("2026-11-24T16:30:00Z");
    vi.stubEnv("TZ", "America/New_York");
    const newYork = at.getHours();
    vi.stubEnv("TZ", "Pacific/Kiritimati");
    expect(at.getHours()).not.toBe(newYork);
  });

  it("不合格式为 null", () => {
    expect(formatMyt("2026-11-24 16:30:00")).toBeNull();
    expect(formatMyt("2026-11-24T16:30:00")).toBeNull();
    expect(formatMyt("")).toBeNull();
    expect(parseRfc3339("2026-11-24t16:30:00z")).toBeNull();
    expect(parseRfc3339("2026-11-24T16:30:00.123456Z")?.toISOString()).toBe("2026-11-24T16:30:00.123Z");
  });
});

describe("rfc3339ToLocalInput", () => {
  it("换成马来西亚时间的 datetime-local 值", () => {
    expect(rfc3339ToLocalInput("2026-11-24T16:30:00.000001Z")).toBe("2026-11-25T00:30:00");
    expect(rfc3339ToLocalInput("bad")).toBeNull();
  });
});

describe("localInputToRfc3339", () => {
  it("按 UTC+8 提交成带 +08:00 的 RFC 3339", () => {
    expect(localInputToRfc3339("2026-11-24T08:00")).toBe("2026-11-24T08:00:00+08:00");
    expect(localInputToRfc3339("2026-11-24T08:00:45")).toBe("2026-11-24T08:00:45+08:00");
  });

  it("不跟随浏览器时区", () => {
    vi.stubEnv("TZ", "America/New_York");
    expect(localInputToRfc3339("2026-11-24T08:00")).toBe("2026-11-24T08:00:00+08:00");
  });

  it.each(["", "2026-11-24", "2026-11-24 08:00", "2026-11-24T08:00Z", "2026-13-01T00:00", "2026-02-29T00:00", "2026-11-24T24:00"])(
    "%j 不合格式为 null",
    (value) => {
      expect(localInputToRfc3339(value)).toBeNull();
    },
  );

  it("闰年的 2 月 29 日", () => {
    expect(localInputToRfc3339("2028-02-29T00:00")).toBe("2028-02-29T00:00:00+08:00");
  });
});

describe("localInputToUtc", () => {
  it("按 UTC+8 换成带 Z 的 UTC，可跨日", () => {
    expect(localInputToUtc("2026-11-24T08:00")).toBe("2026-11-24T00:00:00Z");
    expect(localInputToUtc("2026-11-25T00:30:15")).toBe("2026-11-24T16:30:15Z");
    expect(localInputToUtc("2027-01-01T07:59")).toBe("2026-12-31T23:59:00Z");
  });

  it("不跟随浏览器时区", () => {
    vi.stubEnv("TZ", "Pacific/Kiritimati");
    expect(localInputToUtc("2026-11-24T08:00")).toBe("2026-11-24T00:00:00Z");
  });

  it("不合格式为 null", () => {
    expect(localInputToUtc("2026-11-31T08:00")).toBeNull();
    expect(localInputToUtc("0000-01-01T07:00")).toBeNull();
  });
});
