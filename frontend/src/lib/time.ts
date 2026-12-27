// 时间与时区（docs/ADMIN_FRONTEND.md 第 4.4 节）：一律按马来西亚时间（UTC+08:00，没有夏令时）显示与输入，
// 不跟随浏览器所在的时区。日期时间的格式两种界面语言相同。

import type { Text } from "./lang";

export const MYT_TIME_ZONE = "Asia/Kuala_Lumpur";
/** 列头或字段名后写的时区，直接接在名字后面（英文那份自带前面的空格）。 */
export const MYT_LABEL: Text = { zh: "（UTC+8）", en: " (UTC+8)" };
const MYT_OFFSET = "+08:00";
const MYT_OFFSET_HOURS = 8;

// 服务端给的 RFC 3339：日期、`T`、时分秒、可选小数、`Z` 或偏移。
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
// `datetime-local` 输入框的值：秒可有可无。
const LOCAL_INPUT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

const MYT_FORMAT = new Intl.DateTimeFormat("en-GB", {
  timeZone: MYT_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** 解析 RFC 3339；不合格式为 null。小数秒只取到毫秒（服务端给微秒）。 */
export function parseRfc3339(text: string): Date | null {
  if (!RFC3339.test(text)) return null;
  const date = new Date(text.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isNaN(date.getTime()) ? null : date;
}

function mytParts(date: Date): Record<Intl.DateTimeFormatPartTypes, string> {
  const parts = {} as Record<Intl.DateTimeFormatPartTypes, string>;
  for (const part of MYT_FORMAT.formatToParts(date)) {
    parts[part.type] = part.value;
  }
  return parts;
}

/** 显示用：`2026-11-24 20:05:31`（马来西亚时间）。不合格式为 null，页面改显示原文。 */
export function formatMyt(text: string): string | null {
  const date = parseRfc3339(text);
  if (date === null) return null;
  const p = mytParts(date);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** 服务端时间换成 `datetime-local` 输入框的值（马来西亚时间，带秒），用于预填。不合格式为 null。 */
export function rfc3339ToLocalInput(text: string): string | null {
  const shown = formatMyt(text);
  return shown === null ? null : shown.replace(" ", "T");
}

interface LocalFields {
  date: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** `month` 从 1 起。借 2000（闰年）与 2001（平年）算：某月第 0 天是上个月的最后一天。 */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(isLeap(year) ? 2000 : 2001, month, 0)).getUTCDate();
}

function readLocalInput(value: string): LocalFields | null {
  const m = LOCAL_INPUT.exec(value);
  if (m === null) return null;
  const [, y = "", mo = "", d = "", h = "", mi = "", s = "00"] = m;
  const fields = {
    date: `${y}-${mo}-${d}`,
    year: Number(y),
    month: Number(mo),
    day: Number(d),
    hour: Number(h),
    minute: Number(mi),
    second: Number(s),
  };
  if (fields.month < 1 || fields.month > 12) return null;
  if (fields.day < 1 || fields.day > daysInMonth(fields.year, fields.month)) return null;
  if (fields.hour > 23 || fields.minute > 59 || fields.second > 59) return null;
  return fields;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** `datetime-local` 的值按 UTC+8 理解，提交成 `YYYY-MM-DDTHH:mm:ss+08:00`。不合格式为 null。 */
export function localInputToRfc3339(value: string): string | null {
  const f = readLocalInput(value);
  if (f === null) return null;
  return `${f.date}T${pad2(f.hour)}:${pad2(f.minute)}:${pad2(f.second)}${MYT_OFFSET}`;
}

/**
 * `datetime-local` 的值按 UTC+8 理解，换成 UTC 的 `YYYY-MM-DDTHH:mm:ssZ`：平台订单事件 `payload` 的
 * `platform_time` 只收这种（第 4.4 节的例外）。不合格式或换算后出了四位年份为 null。
 */
export function localInputToUtc(value: string): string | null {
  const f = readLocalInput(value);
  if (f === null) return null;
  const date = new Date(0);
  // 不用 Date.UTC：它把 0～99 年当成 1900 年起。
  date.setUTCFullYear(f.year, f.month - 1, f.day);
  date.setUTCHours(f.hour - MYT_OFFSET_HOURS, f.minute, f.second, 0);
  const year = date.getUTCFullYear();
  if (year < 0 || year > 9999) return null;
  return `${date.toISOString().slice(0, 19)}Z`;
}
