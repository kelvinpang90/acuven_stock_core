// 导入用的 CSV 解析（docs/ADMIN_FRONTEND.md 第 4.6 节）：RFC 4180，逗号分隔、双引号转义、`\r\n` 与 `\n` 换行；
// 去掉 UTF-8 的 BOM；空行跳过；第一行是列名；超过 100 行与整数列转不了都在浏览器里报出，不发请求。

/** 一次导入最多的数据行数（不含列名行）。 */
export const MAX_CSV_ROWS = 100;

export interface CsvOptions {
  /** 要转成整数的列（数量列）。CSV 里没有这一列时不管，缺列由页面或服务端判。 */
  integerColumns?: readonly string[];
}

export interface CsvRow {
  /** 这一行在文件里开始的行号（列名行是第 1 行，空行也算），报错时给管理员看。 */
  line: number;
  /** 列名 → 值；整数列是 number，其余是原文。 */
  fields: Record<string, string | number>;
}

export type CsvError =
  /** 没有列名行。 */
  | { kind: "empty" }
  /** 引号没有闭合（`line` 是这个字段开始的行）。 */
  | { kind: "unterminatedQuote"; line: number }
  /** 引号出现在不带引号的字段中间，或闭合引号后面不是逗号或换行。 */
  | { kind: "strayQuote"; line: number }
  /** 列名为空。`index` 从 0 起。 */
  | { kind: "emptyColumn"; index: number }
  | { kind: "duplicateColumn"; column: string }
  /** 这一行的字段数与列名数不同。 */
  | { kind: "fieldCount"; line: number; expected: number; actual: number }
  /** 数据行超过 `max`；页面提示拆成几次导入。 */
  | { kind: "tooManyRows"; rows: number; max: number }
  /** 整数列的值转不了整数。 */
  | { kind: "notInteger"; line: number; column: string; value: string };

export type CsvResult = { ok: true; columns: string[]; rows: CsvRow[] } | { ok: false; error: CsvError };

interface RawRecord {
  line: number;
  values: string[];
}

const INTEGER = /^-?[0-9]+$/;

/** `i` 处是字段的结尾：文件末尾、逗号、`\n` 或 `\r\n`。单独的 `\r` 算字段内容。 */
function atFieldEnd(text: string, i: number): boolean {
  if (i >= text.length) return true;
  const ch = text.charAt(i);
  return ch === "," || ch === "\n" || (ch === "\r" && text.charAt(i + 1) === "\n");
}

/** 切成记录；只有一个空字段、又没有引号的记录（空行）去掉。 */
function readRecords(text: string): RawRecord[] | CsvError {
  const records: RawRecord[] = [];
  let line = 1;
  let i = 0;
  while (i < text.length) {
    const start = line;
    const values: string[] = [];
    let quoted = false;
    for (;;) {
      let value = "";
      if (text.charAt(i) === '"') {
        quoted = true;
        const fieldLine = line;
        i += 1;
        for (;;) {
          if (i >= text.length) return { kind: "unterminatedQuote", line: fieldLine };
          const ch = text.charAt(i);
          if (ch === '"') {
            if (text.charAt(i + 1) !== '"') break;
            value += '"';
            i += 2;
            continue;
          }
          if (ch === "\n") line += 1;
          value += ch;
          i += 1;
        }
        i += 1; // 闭合引号
        if (!atFieldEnd(text, i)) return { kind: "strayQuote", line };
      } else {
        while (!atFieldEnd(text, i)) {
          const ch = text.charAt(i);
          if (ch === '"') return { kind: "strayQuote", line };
          value += ch;
          i += 1;
        }
      }
      values.push(value);
      if (text.charAt(i) !== ",") break;
      i += 1;
    }
    // 停在换行或文件末尾。
    if (text.charAt(i) === "\r") i += 1;
    if (text.charAt(i) === "\n") {
      i += 1;
      line += 1;
    }
    const blank = !quoted && values.length === 1 && values[0] === "";
    if (!blank) records.push({ line: start, values });
  }
  return records;
}

export function parseCsv(text: string, options: CsvOptions = {}): CsvResult {
  const records = readRecords(text.startsWith("﻿") ? text.slice(1) : text);
  if (!Array.isArray(records)) return { ok: false, error: records };

  const [header, ...body] = records;
  if (header === undefined) return { ok: false, error: { kind: "empty" } };
  const columns = header.values;
  const seen = new Set<string>();
  for (const [index, column] of columns.entries()) {
    if (column === "") return { ok: false, error: { kind: "emptyColumn", index } };
    if (seen.has(column)) return { ok: false, error: { kind: "duplicateColumn", column } };
    seen.add(column);
  }

  for (const record of body) {
    if (record.values.length !== columns.length) {
      return {
        ok: false,
        error: { kind: "fieldCount", line: record.line, expected: columns.length, actual: record.values.length },
      };
    }
  }
  if (body.length > MAX_CSV_ROWS) {
    return { ok: false, error: { kind: "tooManyRows", rows: body.length, max: MAX_CSV_ROWS } };
  }

  const integers = new Set(options.integerColumns ?? []);
  const rows: CsvRow[] = [];
  for (const record of body) {
    const entries: [string, string | number][] = [];
    for (const [index, column] of columns.entries()) {
      const value = record.values[index] ?? "";
      if (!integers.has(column)) {
        entries.push([column, value]);
        continue;
      }
      const n = Number(value);
      if (!INTEGER.test(value) || !Number.isSafeInteger(n)) {
        return { ok: false, error: { kind: "notInteger", line: record.line, column, value } };
      }
      entries.push([column, n]);
    }
    // fromEntries 定义自有属性：列名是 `__proto__` 也不会改原型。
    rows.push({ line: record.line, fields: Object.fromEntries(entries) });
  }
  return { ok: true, columns, rows };
}
