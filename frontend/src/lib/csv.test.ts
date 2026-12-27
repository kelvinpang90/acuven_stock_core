import { describe, expect, it } from "vitest";

import { MAX_CSV_ROWS, parseCsv, type CsvResult } from "./csv";

function rowsOf(result: CsvResult): Record<string, string | number>[] {
  if (!result.ok) throw new Error(`解析失败：${JSON.stringify(result.error)}`);
  return result.rows.map((row) => row.fields);
}

describe("parseCsv", () => {
  it("第一行是列名，其余每行一条", () => {
    const result = parseCsv("sku_code,name\nA-1,Apple\nB-2,Banana\n");
    expect(result).toEqual({
      ok: true,
      columns: ["sku_code", "name"],
      rows: [
        { line: 2, fields: { sku_code: "A-1", name: "Apple" } },
        { line: 3, fields: { sku_code: "B-2", name: "Banana" } },
      ],
    });
  });

  it("CRLF 与 LF 都是换行，最后一行可以没有换行", () => {
    expect(rowsOf(parseCsv("a,b\r\n1,2\r\n3,4"))).toEqual([
      { a: "1", b: "2" },
      { a: "3", b: "4" },
    ]);
    expect(rowsOf(parseCsv("a,b\n1,2\r\n3,4\n"))).toEqual([
      { a: "1", b: "2" },
      { a: "3", b: "4" },
    ]);
  });

  it("引号内的逗号与换行是字段内容，行号从字段开始的那行算", () => {
    const result = parseCsv('a,b\n"x, y","line1\nline2\r\nline3"\nz,w\n');
    expect(result).toEqual({
      ok: true,
      columns: ["a", "b"],
      rows: [
        { line: 2, fields: { a: "x, y", b: "line1\nline2\r\nline3" } },
        { line: 5, fields: { a: "z", b: "w" } },
      ],
    });
  });

  it("两个双引号是一个双引号", () => {
    expect(rowsOf(parseCsv('a,b\n"say ""hi""",""""\n'))).toEqual([{ a: 'say "hi"', b: '"' }]);
    expect(rowsOf(parseCsv('a\n""\n'))).toEqual([{ a: "" }]);
  });

  it("去掉开头的 BOM", () => {
    const result = parseCsv("﻿sku_code,qty\nA,1\n", { integerColumns: ["qty"] });
    expect(result.ok && result.columns).toEqual(["sku_code", "qty"]);
    expect(rowsOf(result)).toEqual([{ sku_code: "A", qty: 1 }]);
  });

  it("跳过空行，行号照算", () => {
    const result = parseCsv("\na,b\n\n1,2\r\n\r\n3,4\n\n");
    expect(result).toEqual({
      ok: true,
      columns: ["a", "b"],
      rows: [
        { line: 4, fields: { a: "1", b: "2" } },
        { line: 6, fields: { a: "3", b: "4" } },
      ],
    });
  });

  it("空字段照留", () => {
    expect(rowsOf(parseCsv("a,b,c\n,x,\n"))).toEqual([{ a: "", b: "x", c: "" }]);
  });

  it("只有列名时没有行", () => {
    expect(parseCsv("a,b\n")).toEqual({ ok: true, columns: ["a", "b"], rows: [] });
  });

  it("没有列名行报错", () => {
    expect(parseCsv("")).toEqual({ ok: false, error: { kind: "empty" } });
    expect(parseCsv("﻿\n\r\n")).toEqual({ ok: false, error: { kind: "empty" } });
  });

  it("100 行可以，第 101 行报错", () => {
    const lines = (n: number) => ["sku_code,qty", ...Array.from({ length: n }, (_, i) => `S${i},${i}`)].join("\n");
    expect(MAX_CSV_ROWS).toBe(100);
    expect(rowsOf(parseCsv(lines(100), { integerColumns: ["qty"] }))).toHaveLength(100);
    expect(parseCsv(lines(101), { integerColumns: ["qty"] })).toEqual({
      ok: false,
      error: { kind: "tooManyRows", rows: 101, max: 100 },
    });
  });

  it("空行不算进 100 行", () => {
    const text = ["a", ...Array.from({ length: 100 }, (_, i) => `${i}\n`)].join("\n");
    expect(rowsOf(parseCsv(text))).toHaveLength(100);
  });

  it("整数列转成 number", () => {
    expect(rowsOf(parseCsv("sku_code,qty\nA,12\nB,-3\nC,0\n", { integerColumns: ["qty"] }))).toEqual([
      { sku_code: "A", qty: 12 },
      { sku_code: "B", qty: -3 },
      { sku_code: "C", qty: 0 },
    ]);
  });

  it.each(["1.5", "", " 3", "3 ", "1e3", "+3", "abc", "0x10", "99999999999999999999"])(
    "整数列的 %j 转不了，报出行号",
    (value) => {
      const text = `sku_code,qty\nA,1\n\nB,"${value}"\n`;
      expect(parseCsv(text, { integerColumns: ["qty"] })).toEqual({
        ok: false,
        error: { kind: "notInteger", line: 4, column: "qty", value },
      });
    },
  );

  it("不是整数列的照原文", () => {
    expect(rowsOf(parseCsv("code,qty\n007,1\n", { integerColumns: ["qty"] }))).toEqual([{ code: "007", qty: 1 }]);
  });

  it("字段数与列名不同报出行号", () => {
    expect(parseCsv("a,b\n1,2\n3\n")).toEqual({
      ok: false,
      error: { kind: "fieldCount", line: 3, expected: 2, actual: 1 },
    });
    expect(parseCsv("a,b\n1,2,3\n")).toEqual({
      ok: false,
      error: { kind: "fieldCount", line: 2, expected: 2, actual: 3 },
    });
  });

  it("引号没有闭合", () => {
    expect(parseCsv('a,b\n1,"oops\n2,3\n')).toEqual({ ok: false, error: { kind: "unterminatedQuote", line: 2 } });
  });

  it("引号在字段中间或闭合引号后跟着别的", () => {
    expect(parseCsv('a,b\n1,x"y\n')).toEqual({ ok: false, error: { kind: "strayQuote", line: 2 } });
    expect(parseCsv('a,b\n1,"x"y\n')).toEqual({ ok: false, error: { kind: "strayQuote", line: 2 } });
  });

  it("列名为空或重复", () => {
    expect(parseCsv("a,,b\n")).toEqual({ ok: false, error: { kind: "emptyColumn", index: 1 } });
    expect(parseCsv("a,b,a\n")).toEqual({ ok: false, error: { kind: "duplicateColumn", column: "a" } });
  });

  it("列名 __proto__ 只是普通的键", () => {
    const result = parseCsv("__proto__,b\nx,y\n");
    const [row] = rowsOf(result);
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.keys(row ?? {})).toEqual(["__proto__", "b"]);
  });
});
