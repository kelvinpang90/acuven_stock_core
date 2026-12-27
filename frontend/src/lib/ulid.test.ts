import { describe, expect, it } from "vitest";

import { ULID_PATTERN, ulid, ulidFactory, type RandomSource } from "./ulid";

const zeros: RandomSource = (bytes) => {
  bytes.fill(0);
};

describe("ulid", () => {
  it("是 26 个 Crockford Base32 大写字符", () => {
    for (let i = 0; i < 100; i += 1) {
      const value = ulid();
      expect(value).toHaveLength(26);
      expect(value).toMatch(ULID_PATTERN);
    }
  });

  it("前 10 个字符是 48 位毫秒时间戳", () => {
    // ULID 规范里的例子 01ARYZ6S41TSV4RRFFQ69G5FAV 的时间部分。
    const next = ulidFactory(() => 1469918176385, zeros);
    expect(next()).toBe("01ARYZ6S41" + "0".repeat(16));
  });

  it("随机部分是 80 位、全部用上", () => {
    const next = ulidFactory(
      () => 0,
      (bytes) => {
        bytes.fill(0xff);
      },
    );
    expect(next()).toBe("0".repeat(10) + "Z".repeat(16));
  });

  it("同一毫秒内也不重复，而且递增", () => {
    const next = ulidFactory(() => 1_700_000_000_000, zeros);
    const values = Array.from({ length: 1000 }, () => next());
    expect(new Set(values).size).toBe(values.length);
    expect([...values].sort()).toEqual(values);
    expect(values[1]?.slice(10)).toBe("0".repeat(15) + "1");
  });

  it("时钟倒退时沿用上一个时间、仍然递增", () => {
    const times = [2000, 1000];
    const next = ulidFactory(() => times.shift() ?? 0, zeros);
    const first = next();
    const second = next();
    expect(second > first).toBe(true);
    expect(second.slice(0, 10)).toBe(first.slice(0, 10));
  });

  it("时间前进时重新取随机数", () => {
    let now = 1000;
    let draws = 0;
    const next = ulidFactory(
      () => now,
      (bytes) => {
        draws += 1;
        bytes.fill(draws);
      },
    );
    next();
    next();
    now += 1;
    next();
    expect(draws).toBe(2);
  });

  it("同一毫秒内随机部分用尽时抛出", () => {
    const next = ulidFactory(
      () => 0,
      (bytes) => {
        bytes.fill(0xff);
      },
    );
    next();
    expect(() => next()).toThrow();
  });

  it("时间不在 48 位之内时抛出", () => {
    expect(() => ulidFactory(() => 2 ** 48, zeros)()).toThrow();
    expect(() => ulidFactory(() => -1, zeros)()).toThrow();
  });
});
