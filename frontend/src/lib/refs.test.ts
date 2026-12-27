import { describe, expect, it } from "vitest";

import {
  BUSINESS_REF_PATTERN,
  SUBMISSION_KEY_PATTERN,
  lineRef,
  newBusinessRef,
  newSubmissionKey,
  type RefKind,
} from "./refs";
import { ULID_PATTERN } from "./ulid";

const FIXED = "01ARYZ6S41TSV4RRFFQ69G5FAV";

describe("newSubmissionKey", () => {
  it("是 adm: 加 ULID，共 30 个字符，在契约 §7.1 的格式之内", () => {
    const key = newSubmissionKey();
    expect(key).toHaveLength(30);
    expect(key.startsWith("adm:")).toBe(true);
    expect(key.slice(4)).toMatch(ULID_PATTERN);
    expect(key).toMatch(SUBMISSION_KEY_PATTERN);
  });

  it("用注入的 ULID", () => {
    expect(newSubmissionKey(() => FIXED)).toBe(`adm:${FIXED}`);
  });

  it("每次都不同", () => {
    const keys = Array.from({ length: 100 }, () => newSubmissionKey());
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("newBusinessRef", () => {
  const cases: [RefKind, string][] = [
    ["receipt", "adm-rcp-"],
    ["adjustment", "adm-adj-"],
    ["count", "adm-cnt-"],
  ];

  it.each(cases)("%s 是 %s 加 ULID，在契约 §1 的字符集与长度之内", (kind, prefix) => {
    const ref = newBusinessRef(kind);
    expect(ref.startsWith(prefix)).toBe(true);
    expect(ref.slice(prefix.length)).toMatch(ULID_PATTERN);
    expect(ref).toHaveLength(prefix.length + 26);
    expect(ref).toMatch(BUSINESS_REF_PATTERN);
  });

  it("用注入的 ULID", () => {
    expect(newBusinessRef("receipt", () => FIXED)).toBe(`adm-rcp-${FIXED}`);
  });
});

describe("lineRef", () => {
  it("行号从 1 起", () => {
    expect([0, 1, 2].map(lineRef)).toEqual(["1", "2", "3"]);
    expect(lineRef(99)).toMatch(BUSINESS_REF_PATTERN);
  });

  it("序号不是非负整数时抛出", () => {
    expect(() => lineRef(-1)).toThrow();
    expect(() => lineRef(1.5)).toThrow();
  });
});
