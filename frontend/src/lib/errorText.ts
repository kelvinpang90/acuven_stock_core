// 错误码到页面上的文字，中英各一份（docs/ADMIN_FRONTEND.md 第 3.1、3.3、4.7、5 节；契约 §8.3 的“调用方动作”）。
// `message` 是给开发看的英文，页面不显示它；没有映射的码显示原文。

import type { Text } from "./lang";

const ERROR_TEXT: Readonly<Record<string, Text>> = {
  // 会话类拒绝：`{"detail": …}`（第 3.1、3.3 节）。
  invalid_credentials: {
    zh: "用户名或密码错误",
    en: "Wrong username or password",
  },
  // 只是第二行：登录页的标题仍是“用户名或密码错误”（api/session.ts 的 loginNotice）。
  invalid_credentials_captcha_required: {
    zh: "已经错了至少 3 次，请填验证码后再登录。",
    en: "At least 3 failed attempts. Enter the code in the image to sign in.",
  },
  captcha_required: {
    zh: "请填验证码后再登录",
    en: "Enter the code in the image to sign in",
  },
  captcha_invalid: {
    zh: "验证码不对，已换一张",
    en: "Wrong code. Here is a new image.",
  },
  captcha_expired: {
    zh: "验证码已过期，已换一张",
    en: "Code expired. Here is a new image.",
  },
  login_locked: {
    zh: "登录尝试过多，已锁定；最早一次失败满 60 分钟后自动解除",
    en: "Too many attempts. Sign-in is locked. Unlocks 60 minutes after the earliest failed attempt.",
  },
  login_busy: {
    zh: "登录的人太多，请稍后再试",
    en: "Too many people are signing in. Try again shortly.",
  },
  database_unreachable: {
    zh: "服务暂时不可用",
    en: "Service unavailable",
  },
  cross_site_request: {
    zh: "请求被拒绝",
    en: "Request refused",
  },
  unsupported_media_type: {
    zh: "请求被拒绝",
    en: "Request refused",
  },
  invalid_request: {
    zh: "请求被拒绝",
    en: "Request refused",
  },
  not_authenticated: {
    zh: "登录已失效，请重新登录；登录后再点一次提交",
    en: "Session expired. Sign in again, then submit again.",
  },
  csrf_failed: {
    zh: "会话校验失败，请刷新页面",
    en: "Session check failed. Refresh the page.",
  },

  // 通用。
  INVALID_REQUEST: {
    zh: "请求不合格：页面与服务端的检查规则不一致，请把请求编号报给开发",
    en: "Invalid request. The page and the server check different rules. Report the request ID to the developer.",
  },
  METHOD_NOT_ALLOWED: {
    zh: "请求被拒绝（页面缺陷），请把请求编号报给开发",
    en: "Request refused (page defect). Report the request ID to the developer.",
  },
  FORBIDDEN: {
    zh: "没有这个操作的权限",
    en: "You do not have permission for this action",
  },
  NOT_FOUND: {
    zh: "要找的对象不存在",
    en: "This item does not exist",
  },
  REQUEST_TOO_LARGE: {
    zh: "一次提交的内容太多：批量不超过 100 行，请拆成几次提交",
    en: "Too much in one submission. A batch can have up to 100 rows. Split it into several submissions.",
  },
  RATE_LIMITED: {
    zh: "请求太频繁，这次没有生效：稍后用同一提交重试",
    en: "Too many requests. This submission did not go through. Retry the same submission shortly.",
  },
  UNAVAILABLE: {
    zh: "服务暂时不可用，这次提交没有生效：可以用同一提交重试",
    en: "Service unavailable. This submission did not go through. You can retry the same submission.",
  },
  INTERNAL_ERROR: {
    zh: "服务器出错，不知道这次提交是否生效：用同一提交重试，或先去核对结果",
    en: "Server error. We do not know if this submission went through. Retry the same submission, or check the result first.",
  },

  // 409（第 5.3 节）。
  VERSION_CONFLICT: {
    zh: "别人或平台订单刚改过这些数：已重新读取，核对新旧值后再提交",
    en: "Someone else or a platform order just changed these numbers. They have been reloaded. Compare the old and new values, then submit again.",
  },
  QUOTA_CHANGED: {
    zh: "页面上看到的配额已被平台订单改过：已重新读取，核对新旧值后再提交",
    en: "A platform order has changed the quota you saw on this page. It has been reloaded. Compare the old and new values, then submit again.",
  },
  ALLOCATION_EXCEEDS_UNALLOCATED: {
    zh: "加了之后未分配会小于 0：少加一些，或先补货",
    en: "This would take unallocated stock below 0. Add less, or restock first.",
  },
  NO_ACTIVE_LISTING: {
    zh: "要加配额的入口上这个 SKU 没有生效的平台商品：先到平台商品页挂上",
    en: "This SKU has no active platform listing on the platform channel you are adding quota to. Link one on the Platform listings page first.",
  },
  MANUAL_CHECK_OVERDUE: {
    zh: "有入口的人工核对已逾期：先到人工核对页补上核对",
    en: "A platform channel has an overdue manual check. Record it on the Manual check page first.",
  },
  SKU_HAS_ACTIVE_LISTINGS: {
    zh: "这个 SKU 下还有生效的平台商品：先到平台商品页解除",
    en: "This SKU still has active platform listings. Unlink them on the Platform listings page first.",
  },
  LISTING_HAS_QUOTA: {
    zh: "原 SKU 在这个入口上的配额不为 0：先到配额页把它改为 0",
    en: "The original SKU still has quota on this platform channel. Set it to 0 on the quota page first.",
  },
  INBOX_NOT_DRAINED: {
    zh: "收件箱里还有涉及这些 SKU 的未处理平台事件：等处理完（人工模式下先把交运登记完）再用新的提交重交",
    en: "The inbox still has unprocessed platform events for these SKUs. Wait until they are processed (in Manual mode, enter all dispatches first), then make a new submission.",
  },
  POSSIBLE_DUPLICATE: {
    zh: "可能与已有的单据重复：核对后勾选“已核对，不是重复”再交",
    en: "This may duplicate an existing document. Check it, tick “Checked, not a duplicate”, then submit again.",
  },
  INSUFFICIENT_STOCK: {
    zh: "库存不足：见下面列出的行",
    en: "Not enough stock. See the lines below.",
  },
  QUANTITY_EXCEEDS_UNAVAILABLE: {
    zh: "件数超过不可售量：见下面列出的行",
    en: "Quantity is more than the unavailable stock. See the lines below.",
  },
  QUANTITY_EXCEEDS_OUTSTANDING: {
    zh: "件数超过这一行的余量：见下面列出的行",
    en: "Quantity is more than what is left on the line. See the lines below.",
  },
  STATE_CONFLICT: {
    zh: "对象的状态已经变了：重新读取最新状态再处理",
    en: "The status has already changed. Reload the latest status, then decide what to do.",
  },
  POOL_NOT_LIVE: {
    zh: "库存池还在初始化：只能做期初、更正与查看",
    en: "The stock pool is still in setup. You can only import opening stock, make corrections and view.",
  },
  POOL_ALREADY_LIVE: {
    zh: "库存池已上线：期初一律被拒",
    en: "The stock pool is already live. Opening stock is always refused.",
  },
  IMPORT_EXPIRED: {
    zh: "预览已过有效期：请重新预览",
    en: "The preview has expired. Preview again.",
  },
  COUNT_STALE: {
    zh: "实数已作废：请重新点数录入",
    en: "The counted quantities are no longer valid. Count and enter them again.",
  },
  COUNT_BELOW_COMMITMENTS: {
    zh: "实数少于已承诺给订单的件数：先处理这些订单再提交",
    en: "The counted quantity is less than what is committed to orders. Handle those orders first, then submit again.",
  },
  ENTRY_NOT_CORRECTABLE: {
    zh: "这条流水不能更正：改走盘点",
    en: "This ledger entry cannot be corrected. Use a stock count instead.",
  },
  CORRECTION_BREAKS_INVARIANTS: {
    zh: "更正后账面不合法：改走盘点",
    en: "The book balance would be invalid after this correction. Use a stock count instead.",
  },
  BUSINESS_REF_CONFLICT: {
    zh: "上一次提交其实已经生效，内容与这次不同：到这个 SKU 的流水核对",
    en: "The previous submission did go through, with different content from this one. Check the ledger of this SKU.",
  },
  ORDER_REFERENCE_CONFLICT: {
    zh: "单据引用冲突（页面缺陷），请把请求编号报给开发",
    en: "Document reference conflict (page defect). Report the request ID to the developer.",
  },
  IDEMPOTENCY_CONFLICT: {
    zh: "提交键冲突，已换新键，请核对后再提交",
    en: "Submission key conflict. A new key is now in use. Check the content, then submit again.",
  },
  REQUEST_IN_PROGRESS: {
    zh: "仍在处理，请稍后用同一提交重试",
    en: "Still processing. Retry the same submission shortly.",
  },
  LISTING_ALREADY_LINKED: {
    zh: "这个平台规格已经挂着：要改挂请用改挂",
    en: "This platform variant is already linked. Use Relink to change its SKU.",
  },
  LISTING_SKU_TAKEN: {
    zh: "这个入口上这个 SKU 已有别的生效平台商品：先解除那一条",
    en: "This SKU already has another active platform listing on this platform channel. Unlink that one first.",
  },
  SKU_INACTIVE: {
    zh: "这个 SKU 已停用",
    en: "This SKU is inactive",
  },
  SKU_MERGED: {
    zh: "这个 SKU 已合并到别的 SKU",
    en: "This SKU has been merged into another SKU",
  },
  SKU_CODE_TAKEN: {
    zh: "这个 SKU 编码已被别的 SKU 使用：换一个再提交",
    en: "Another SKU already uses this SKU code. Enter a different one.",
  },
  SKU_CODE_RETIRED: {
    zh: "这个 SKU 编码已退役、不再分配：换一个再提交",
    en: "This SKU code is retired and cannot be used again. Enter a different one.",
  },
  BARCODE_TAKEN: {
    zh: "这个条码已被别的 SKU 使用：换一个再提交",
    en: "Another SKU already uses this barcode. Enter a different one.",
  },
};

/** 网络中断或超时时显示（第 3.1 节）。 */
export const NETWORK_ERROR_TEXT: Text = { zh: "连不上服务器", en: "Cannot reach the server" };

/** 按错误码给中英两份文字；没有映射的两份都是码的原文。 */
export function errorText(code: string): Text {
  const text = Object.hasOwn(ERROR_TEXT, code) ? ERROR_TEXT[code] : undefined;
  return text ?? { zh: code, en: code };
}
