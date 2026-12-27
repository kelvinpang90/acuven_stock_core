// 提交键与页面生成的业务引用（docs/ADMIN_FRONTEND.md 第 4.2、4.5 节；契约 §1、§7.1）。

import { ulid } from "./ulid";

/** 契约 §7.1：1–128 个可见 ASCII 字符（0x21–0x7E）。 */
export const SUBMISSION_KEY_PATTERN = /^[\x21-\x7E]{1,128}$/;
/** 契约 §1：单据引用只用 `[A-Za-z0-9._:-]`，128 个字符以内。 */
export const BUSINESS_REF_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export type RefKind = "receipt" | "adjustment" | "count";

const REF_PREFIX: Readonly<Record<RefKind, string>> = {
  receipt: "adm-rcp-",
  adjustment: "adm-adj-",
  count: "adm-cnt-",
};

/** 打开表单时生成的 `Idempotency-Key`：`adm:` 加 ULID，共 30 个字符。 */
export function newSubmissionKey(next: () => string = ulid): string {
  return `adm:${next()}`;
}

/** `receipt_ref`、`adjustment_ref`、`count_ref`：`adm-rcp-`、`adm-adj-`、`adm-cnt-` 加 ULID。 */
export function newBusinessRef(kind: RefKind, next: () => string = ulid): string {
  return REF_PREFIX[kind] + next();
}

/** 第 `index` 行（从 0 数）的 `line_ref`：行号 `1`、`2`……，同一请求内唯一。 */
export function lineRef(index: number): string {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`行的序号必须是非负整数：${String(index)}`);
  }
  return String(index + 1);
}
