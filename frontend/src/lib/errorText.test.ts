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
  "invalid_credentials_captcha_required",
  "captcha_required",
  "captcha_invalid",
  "captcha_expired",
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

// 改成两份之前的中文，逐字核对（CORE-TASK-170：中文一字不改）。
const ZH: Record<string, string> = {
  invalid_credentials: "用户名或密码错误",
  login_locked: "登录尝试过多，已锁定；最早一次失败满 60 分钟后自动解除",
  login_busy: "登录的人太多，请稍后再试",
  database_unreachable: "服务暂时不可用",
  cross_site_request: "请求被拒绝",
  unsupported_media_type: "请求被拒绝",
  invalid_request: "请求被拒绝",
  not_authenticated: "登录已失效，请重新登录；登录后再点一次提交",
  csrf_failed: "会话校验失败，请刷新页面",
  INVALID_REQUEST: "请求不合格：页面与服务端的检查规则不一致，请把请求编号报给开发",
  METHOD_NOT_ALLOWED: "请求被拒绝（页面缺陷），请把请求编号报给开发",
  FORBIDDEN: "没有这个操作的权限",
  NOT_FOUND: "要找的对象不存在",
  REQUEST_TOO_LARGE: "一次提交的内容太多：批量不超过 100 行，请拆成几次提交",
  RATE_LIMITED: "请求太频繁，这次没有生效：稍后用同一提交重试",
  UNAVAILABLE: "服务暂时不可用，这次提交没有生效：可以用同一提交重试",
  INTERNAL_ERROR: "服务器出错，不知道这次提交是否生效：用同一提交重试，或先去核对结果",
  VERSION_CONFLICT: "别人或平台订单刚改过这些数：已重新读取，核对新旧值后再提交",
  QUOTA_CHANGED: "页面上看到的配额已被平台订单改过：已重新读取，核对新旧值后再提交",
  ALLOCATION_EXCEEDS_UNALLOCATED: "加了之后未分配会小于 0：少加一些，或先补货",
  NO_ACTIVE_LISTING: "要加配额的入口上这个 SKU 没有生效的平台商品：先到平台商品页挂上",
  MANUAL_CHECK_OVERDUE: "有入口的人工核对已逾期：先到人工核对页补上核对",
  SKU_HAS_ACTIVE_LISTINGS: "这个 SKU 下还有生效的平台商品：先到平台商品页解除",
  LISTING_HAS_QUOTA: "原 SKU 在这个入口上的配额不为 0：先到配额页把它改为 0",
  INBOX_NOT_DRAINED: "收件箱里还有涉及这些 SKU 的未处理平台事件：等处理完（人工模式下先把交运登记完）再用新的提交重交",
  POSSIBLE_DUPLICATE: "可能与已有的单据重复：核对后勾选“已核对，不是重复”再交",
  INSUFFICIENT_STOCK: "库存不足：见下面列出的行",
  QUANTITY_EXCEEDS_UNAVAILABLE: "件数超过不可售量：见下面列出的行",
  QUANTITY_EXCEEDS_OUTSTANDING: "件数超过这一行的余量：见下面列出的行",
  STATE_CONFLICT: "对象的状态已经变了：重新读取最新状态再处理",
  POOL_NOT_LIVE: "库存池还在初始化：只能做期初、更正与查看",
  POOL_ALREADY_LIVE: "库存池已上线：期初一律被拒",
  IMPORT_EXPIRED: "预览已过有效期：请重新预览",
  COUNT_STALE: "实数已作废：请重新点数录入",
  COUNT_BELOW_COMMITMENTS: "实数少于已承诺给订单的件数：先处理这些订单再提交",
  ENTRY_NOT_CORRECTABLE: "这条流水不能更正：改走盘点",
  CORRECTION_BREAKS_INVARIANTS: "更正后账面不合法：改走盘点",
  BUSINESS_REF_CONFLICT: "上一次提交其实已经生效，内容与这次不同：到这个 SKU 的流水核对",
  ORDER_REFERENCE_CONFLICT: "单据引用冲突（页面缺陷），请把请求编号报给开发",
  IDEMPOTENCY_CONFLICT: "提交键冲突，已换新键，请核对后再提交",
  REQUEST_IN_PROGRESS: "仍在处理，请稍后用同一提交重试",
  LISTING_ALREADY_LINKED: "这个平台规格已经挂着：要改挂请用改挂",
  LISTING_SKU_TAKEN: "这个入口上这个 SKU 已有别的生效平台商品：先解除那一条",
  SKU_INACTIVE: "这个 SKU 已停用",
  SKU_MERGED: "这个 SKU 已合并到别的 SKU",
  SKU_CODE_TAKEN: "这个 SKU 编码已被别的 SKU 使用：换一个再提交",
  SKU_CODE_RETIRED: "这个 SKU 编码已退役、不再分配：换一个再提交",
  BARCODE_TAKEN: "这个条码已被别的 SKU 使用：换一个再提交",
};

// CORE-TASK-133 加的四个码：中文照第 3.1 节的表，逐字。
const CAPTCHA_ZH: Record<string, string> = {
  invalid_credentials_captcha_required: "已经错了至少 3 次，请填验证码后再登录。",
  captcha_required: "请填验证码后再登录",
  captcha_invalid: "验证码不对，已换一张",
  captcha_expired: "验证码已过期，已换一张",
};

// 第 4.7 节登录页那张表。
const LOGIN_EN: Record<string, string> = {
  invalid_credentials: "Wrong username or password",
  login_locked:
    "Too many attempts. Sign-in is locked. Unlocks 60 minutes after the earliest failed attempt.",
  login_busy: "Too many people are signing in. Try again shortly.",
  database_unreachable: "Service unavailable",
  cross_site_request: "Request refused",
  unsupported_media_type: "Request refused",
  invalid_request: "Request refused",
  invalid_credentials_captcha_required: "At least 3 failed attempts. Enter the code in the image to sign in.",
  captcha_required: "Enter the code in the image to sign in",
  captcha_invalid: "Wrong code. Here is a new image.",
  captcha_expired: "Code expired. Here is a new image.",
};

const CHINESE = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;

describe("errorText", () => {
  it.each([...SECTION_5_3, ...SECTION_3])("%s 有映射", (code) => {
    expect([...Object.keys(ZH), ...Object.keys(CAPTCHA_ZH)]).toContain(code);
  });

  it.each(Object.entries(CAPTCHA_ZH))("%s 的中文照第 3.1 节", (code, zh) => {
    expect(errorText(code).zh).toBe(zh);
  });

  it("错满 3 次那一句只写第二行，不与“用户名或密码错误”拼在一起", () => {
    const text = errorText("invalid_credentials_captcha_required");
    expect(text.zh).not.toContain("用户名或密码错误");
    expect(text.en).not.toContain("Wrong username or password");
  });

  it("STATE_CONFLICT 的英文（CORE-TASK-170 的审查建议）", () => {
    expect(errorText("STATE_CONFLICT").en).toBe(
      "The status has already changed. Reload the latest status, then decide what to do.",
    );
  });

  it.each(Object.entries(ZH))("%s 的中文没变，英文不空也不夹中文", (code, zh) => {
    const text = errorText(code);
    expect(text.zh).toBe(zh);
    expect(text.en.trim()).not.toBe("");
    expect(text.en).not.toBe(code);
    expect(text.en).not.toMatch(CHINESE);
  });

  it.each(Object.entries(LOGIN_EN))("%s 的英文照第 4.7 节", (code, en) => {
    expect(errorText(code).en).toBe(en);
  });

  it("网络错误", () => {
    expect(NETWORK_ERROR_TEXT).toEqual({ zh: "连不上服务器", en: "Cannot reach the server" });
  });

  it.each(["SOMETHING_NEW", "", "constructor", "toString"])("没映射的码 %j 两份都是原文", (code) => {
    expect(errorText(code)).toEqual({ zh: code, en: code });
  });
});
