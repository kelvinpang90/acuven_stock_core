import { describe, expect, it } from "vitest";

import { NETWORK_ERROR_TEXT, errorText } from "./errorText";

// docs/ADMIN_FRONTEND.md 第 5.3 节列出的码。
const SECTION_5_3 = [
  "VERSION_CONFLICT",
  "QUOTA_CHANGED",
  "ALLOCATION_EXCEEDS_UNALLOCATED",
  "NO_ACTIVE_LISTING",
  "MANUAL_CHECK_OVERDUE",
  "SKU_HAS_ACTIVE_LISTINGS",
  "LISTING_HAS_QUOTA",
  "INBOX_NOT_DRAINED",
  "POSSIBLE_DUPLICATE",
  "INSUFFICIENT_STOCK",
  "QUANTITY_EXCEEDS_UNAVAILABLE",
  "QUANTITY_EXCEEDS_OUTSTANDING",
  "STATE_CONFLICT",
  "POOL_NOT_LIVE",
  "POOL_ALREADY_LIVE",
  "IMPORT_EXPIRED",
  "COUNT_STALE",
  "COUNT_BELOW_COMMITMENTS",
  "ENTRY_NOT_CORRECTABLE",
  "BUSINESS_REF_CONFLICT",
  "ORDER_REFERENCE_CONFLICT",
  "IDEMPOTENCY_CONFLICT",
  "REQUEST_IN_PROGRESS",
];

// 第 3.1 节登录表与第 3.3 节的会话类码。
const SECTION_3 = [
  "invalid_credentials",
  "login_locked",
  "login_busy",
  "database_unreachable",
  "cross_site_request",
  "unsupported_media_type",
  "invalid_request",
  "not_authenticated",
  "csrf_failed",
  "FORBIDDEN",
];

const CHINESE = /[一-鿿]/;

describe("errorText", () => {
  it.each([...SECTION_5_3, ...SECTION_3])("%s 有中文", (code) => {
    const text = errorText(code);
    expect(text).not.toBe(code);
    expect(text).toMatch(CHINESE);
  });

  it("第 3.1 节的几句照设计原文", () => {
    expect(errorText("invalid_credentials")).toBe("用户名或密码错误");
    expect(errorText("login_locked")).toBe("登录尝试过多，已锁定；最早一次失败满 60 分钟后自动解除");
    expect(errorText("login_busy")).toBe("登录的人太多，请稍后再试");
    expect(errorText("database_unreachable")).toBe("服务暂时不可用");
    expect(errorText("cross_site_request")).toBe("请求被拒绝");
    expect(NETWORK_ERROR_TEXT).toBe("连不上服务器");
  });

  it("IDEMPOTENCY_CONFLICT 照第 4.2 节", () => {
    expect(errorText("IDEMPOTENCY_CONFLICT")).toBe("提交键冲突，已换新键，请核对后再提交");
  });

  it("没映射的码返回原文", () => {
    expect(errorText("SOMETHING_NEW")).toBe("SOMETHING_NEW");
    expect(errorText("")).toBe("");
  });

  it("不会把对象原型上的名字当成映射", () => {
    expect(errorText("constructor")).toBe("constructor");
    expect(errorText("toString")).toBe("toString");
  });
});
