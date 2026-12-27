// 错误码到页面上的中文（docs/ADMIN_FRONTEND.md 第 3.1、3.3、5 节；契约 §8.3 的“调用方动作”）。
// `message` 是给开发看的英文，页面不显示它；没有映射的码显示原文。

const ERROR_TEXT: Readonly<Record<string, string>> = {
  // 会话类拒绝：`{"detail": …}`（第 3.1、3.3 节）。
  invalid_credentials: "用户名或密码错误",
  login_locked: "登录尝试过多，已锁定；最早一次失败满 60 分钟后自动解除",
  login_busy: "登录的人太多，请稍后再试",
  database_unreachable: "服务暂时不可用",
  cross_site_request: "请求被拒绝",
  unsupported_media_type: "请求被拒绝",
  invalid_request: "请求被拒绝",
  not_authenticated: "登录已失效，请重新登录；登录后再点一次提交",
  csrf_failed: "会话校验失败，请刷新页面",

  // 通用。
  INVALID_REQUEST: "请求不合格：页面与服务端的检查规则不一致，请把请求编号报给开发",
  METHOD_NOT_ALLOWED: "请求被拒绝（页面缺陷），请把请求编号报给开发",
  FORBIDDEN: "没有这个操作的权限",
  NOT_FOUND: "要找的对象不存在",
  REQUEST_TOO_LARGE: "一次提交的内容太多：批量不超过 100 行，请拆成几次提交",
  RATE_LIMITED: "请求太频繁，这次没有生效：稍后用同一提交重试",
  UNAVAILABLE: "服务暂时不可用，这次提交没有生效：可以用同一提交重试",
  INTERNAL_ERROR: "服务器出错，不知道这次提交是否生效：用同一提交重试，或先去核对结果",

  // 409（第 5.3 节）。
  VERSION_CONFLICT: "别人或平台订单刚改过这些数：已重新读取，核对新旧值后再提交",
  QUOTA_CHANGED: "页面上看到的配额已被平台订单改过：已重新读取，核对新旧值后再提交",
  ALLOCATION_EXCEEDS_UNALLOCATED: "加了之后未分配会小于 0：少加一些，或先补货",
  NO_ACTIVE_LISTING: "要加配额的入口上这个 SKU 没有生效的平台商品：先到平台商品页挂上",
  MANUAL_CHECK_OVERDUE: "有入口的人工核对已逾期：先到人工核对页补上核对",
  SKU_HAS_ACTIVE_LISTINGS: "这个 SKU 下还有生效的平台商品：先到平台商品页解除",
  LISTING_HAS_QUOTA: "原 SKU 在这个入口上的配额不为 0：先到配额页把它改为 0",
  INBOX_NOT_DRAINED:
    "收件箱里还有涉及这些 SKU 的未处理平台事件：等处理完（人工模式下先把交运登记完）再用新的提交重交",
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

/** 网络中断或超时时显示（第 3.1 节）。 */
export const NETWORK_ERROR_TEXT = "连不上服务器";

/** 按错误码给中文；没有映射的返回码原文。 */
export function errorText(code: string): string {
  return Object.hasOwn(ERROR_TEXT, code) ? (ERROR_TEXT[code] ?? code) : code;
}
