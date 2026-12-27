import { describe, expect, it } from "vitest";

import type { Answer } from "../lib/request";
import type { Phase } from "../lib/submission";
import {
  ABANDON,
  RETRY_SAME,
  isCurrentLookup,
  lookupMessage,
  readSkuLookup,
  skuCodeInput,
  skuLookupPath,
  submitButtonView,
} from "./form";

const SKU = {
  sku_id: "sku_01",
  product_id: "prd_01",
  sku_code: "TEE-BLK-M",
  barcode: null,
  name: "Tee black M",
  reference_price: null,
  status: "active",
  product_status: "active",
  merged_into_sku_id: null,
  version: 3,
  created_at: "2026-11-24T12:00:00.000000Z",
  updated_at: "2026-11-24T12:00:00.000000Z",
};

function success(data: unknown): Answer {
  return { kind: "success", status: 200, data, requestId: "req_1", replayed: false };
}

function business(status: number, code: string, details: unknown = null): Answer {
  return {
    kind: "business",
    status,
    error: { code, message: "english", retryable: false, details },
    requestId: "req_2",
    replayed: false,
  };
}

describe("skuCodeInput：照 normalize_sku_code", () => {
  it("去首尾空白", () => {
    expect(skuCodeInput("  TEE-BLK-M \t")).toEqual({ kind: "ready", code: "TEE-BLK-M" });
    expect(skuCodeInput("A B")).toEqual({ kind: "ready", code: "A B" });
  });

  it("空的与只有空白的不发请求", () => {
    expect(skuCodeInput("")).toEqual({ kind: "empty" });
    expect(skuCodeInput("   ")).toEqual({ kind: "empty" });
  });

  it("不合格式的不发请求：非 ASCII、控制字符、超过 64 个", () => {
    expect(skuCodeInput("T恤-M")).toEqual({ kind: "invalid" });
    expect(skuCodeInput("ＴＥＥ")).toEqual({ kind: "invalid" });
    expect(skuCodeInput("A\u0000B")).toEqual({ kind: "invalid" });
    expect(skuCodeInput("A\tB")).toEqual({ kind: "invalid" });
    expect(skuCodeInput("x".repeat(65))).toEqual({ kind: "invalid" });
    expect(skuCodeInput("x".repeat(64))).toEqual({ kind: "ready", code: "x".repeat(64) });
  });

  it("查找路径对编码做转义", () => {
    expect(skuLookupPath("A B&C")).toBe("/api/v1/admin/skus?sku_code=A+B%26C");
  });
});

describe("readSkuLookup", () => {
  it("查到一个：sku_id、编码、名称、状态与合并到的 SKU", () => {
    expect(readSkuLookup(success({ skus: [SKU] }))).toEqual({
      kind: "found",
      sku: {
        sku_id: "sku_01",
        sku_code: "TEE-BLK-M",
        name: "Tee black M",
        status: "active",
        merged_into_sku_id: null,
      },
    });
  });

  it("停用的与已合并的也算查到", () => {
    expect(readSkuLookup(success({ skus: [{ ...SKU, status: "inactive" }] }))).toMatchObject({
      kind: "found",
      sku: { status: "inactive" },
    });
    expect(
      readSkuLookup(success({ skus: [{ ...SKU, status: "inactive", merged_into_sku_id: "sku_02" }] })),
    ).toMatchObject({ kind: "found", sku: { status: "inactive", merged_into_sku_id: "sku_02" } });
  });

  it("没有这个编码", () => {
    expect(readSkuLookup(success({ skus: [] }))).toEqual({ kind: "notFound" });
    expect(lookupMessage({ kind: "notFound" })).toMatchObject({ error: true, retry: false });
  });

  it("422 带 message、details 与请求编号", () => {
    const result = readSkuLookup(business(422, "INVALID_REQUEST", { parameter: "sku_code" }));
    expect(result).toEqual({
      kind: "invalid",
      message: "english",
      details: { parameter: "sku_code" },
      requestId: "req_2",
    });
    const message = lookupMessage(result);
    expect(message.error).toBe(true);
    expect(message.text.zh).toContain("english");
    expect(message.text.zh).toContain('{"parameter":"sku_code"}');
    expect(message.text.zh).toContain("req_2");
    expect(message.text.en).toContain("req_2");
  });

  it("会话类拒绝", () => {
    const answer: Answer = { kind: "session", status: 401, detail: "not_authenticated", requestId: null };
    expect(readSkuLookup(answer)).toEqual({ kind: "session", detail: "not_authenticated", requestId: null });
  });

  it("读失败：别的业务结果、确定未生效、结果未知、正文形状不对", () => {
    expect(readSkuLookup(business(403, "FORBIDDEN"))).toEqual({
      kind: "failed",
      code: "FORBIDDEN",
      network: false,
      requestId: "req_2",
    });
    const unavailable: Answer = {
      kind: "notApplied",
      status: 503,
      code: "UNAVAILABLE",
      error: null,
      requestId: "req_3",
      retryAfterSeconds: null,
    };
    expect(readSkuLookup(unavailable)).toEqual({ kind: "failed", code: null, network: false, requestId: "req_3" });
    const network: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };
    expect(readSkuLookup(network)).toEqual({ kind: "failed", code: null, network: true, requestId: null });
    const serverError: Answer = { kind: "unknown", status: 500, reason: "server_error", requestId: "req_4" };
    expect(readSkuLookup(serverError)).toMatchObject({ kind: "failed", network: false, requestId: "req_4" });
    expect(readSkuLookup(success({ items: [] }))).toMatchObject({ kind: "failed" });
    expect(readSkuLookup(success({ skus: [SKU, SKU] }))).toMatchObject({ kind: "failed" });
    expect(readSkuLookup(success({ skus: [{ ...SKU, sku_id: 1 }] }))).toMatchObject({ kind: "failed" });
  });

  it("读失败的提示带请求编号、能重试", () => {
    const message = lookupMessage({ kind: "failed", code: null, network: false, requestId: "req_5" });
    expect(message).toMatchObject({ error: true, retry: true });
    expect(message.text.zh).toContain("req_5");
    expect(message.text.en).toContain("req_5");
  });
});

describe("isCurrentLookup：迟到的回答丢掉", () => {
  it("输入框里还是发出的编码（首尾空白不算改）", () => {
    expect(isCurrentLookup("TEE-BLK-M", "TEE-BLK-M")).toBe(true);
    expect(isCurrentLookup("TEE-BLK-M", " TEE-BLK-M ")).toBe(true);
  });

  it("编码改了、清空了或变得不合格式", () => {
    expect(isCurrentLookup("TEE-BLK-M", "TEE-BLK-L")).toBe(false);
    expect(isCurrentLookup("TEE-BLK-M", "TEE-BLK-M2")).toBe(false);
    expect(isCurrentLookup("TEE-BLK-M", "")).toBe(false);
    expect(isCurrentLookup("TEE-BLK-M", "TEE-BLK-M恤")).toBe(false);
  });
});

describe("submitButtonView", () => {
  const LABEL = { zh: "提交收货", en: "Submit receipt" };
  const SUBMITTING = { zh: "提交中…", en: "Submitting…" };

  const cases: [Phase, { zh: string; en: string }, boolean][] = [
    ["editing", LABEL, false],
    ["submitting", SUBMITTING, true],
    ["waiting", SUBMITTING, true],
    ["notApplied", LABEL, false],
    ["session", LABEL, false],
    ["unknown", { zh: "用同一提交重试", en: "Retry same submission" }, false],
  ];

  it.each(cases)("%s：按钮文字与能不能点", (phase, label, disabled) => {
    const view = submitButtonView({ phase, canAbandon: true, label });
    expect(view.label).toEqual(label);
    expect(view.disabled).toBe(disabled);
    expect(view.abandon).toBe(phase === "unknown");
  });

  it("放弃这次提交只在 canAbandon 为真时出现", () => {
    expect(submitButtonView({ phase: "unknown", canAbandon: false, label: LABEL })).toMatchObject({
      label: RETRY_SAME,
      retry: true,
      abandon: false,
    });
    expect(submitButtonView({ phase: "unknown", canAbandon: true, label: LABEL }).abandon).toBe(true);
    expect(submitButtonView({ phase: "editing", canAbandon: true, label: LABEL }).abandon).toBe(false);
    expect(ABANDON).toEqual({ zh: "放弃这次提交", en: "Discard submission" });
  });

  it("不给状态、只给是否进行中（登录按钮）", () => {
    const SIGN_IN = { zh: "登录", en: "Sign in" };
    const SIGNING_IN = { zh: "登录中…", en: "Signing in…" };
    expect(submitButtonView({ busy: false, label: SIGN_IN, busyLabel: SIGNING_IN })).toEqual({
      label: SIGN_IN,
      disabled: false,
      retry: false,
      abandon: false,
    });
    expect(submitButtonView({ busy: true, label: SIGN_IN, busyLabel: SIGNING_IN })).toMatchObject({
      label: SIGNING_IN,
      disabled: true,
    });
    expect(submitButtonView({ label: SIGN_IN })).toMatchObject({ label: SIGN_IN, disabled: false });
  });

  it("页面传入的进行中文字；不传时是提交中", () => {
    const SAVING = { zh: "保存中…", en: "Saving…" };
    expect(submitButtonView({ phase: "submitting", label: LABEL, busyLabel: SAVING }).label).toEqual(SAVING);
    expect(submitButtonView({ phase: "waiting", label: LABEL, busyLabel: SAVING }).label).toEqual(SAVING);
    expect(submitButtonView({ busy: true, label: LABEL }).label).toEqual(SUBMITTING);
  });
});
