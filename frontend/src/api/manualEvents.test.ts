import { describe, expect, it } from "vitest";

import type { Answer } from "../lib/request";
import { open, type IdSource } from "../lib/submission";
import type { Sku } from "./catalog";
import type { PoolInfo } from "./stock";
import type { Listing, PlatformChannel, SkusResult } from "./listings";
import type { OrderDetail, OrderEvent, OrderLine } from "./platformOrders";
import {
  ACTION_REQUIRED,
  NEXT_CHANNEL_INACTIVE,
  NO_LINE_FILLED,
  answeredNext,
  editNext,
  nextFieldProblem,
  shownNextDocumentErrors,
  loadNext,
  nextActions,
  nextButton,
  nextDocument,
  nextErrors,
  nextLeaveAsk,
  nextToReview,
  nextView,
  openNext,
  overLineText,
  pickNext,
  prepareNext,
  readNextQuery,
  registerNextHref,
  returnOverLineText,
  updateDocLine,
  type NextAction,
  type NextState,
  AUTO_EVENTS_TEXT,
  CANCELLED_TOTAL_TOO_SMALL,
  CHANNEL_INACTIVE_TEXT,
  EVENTS_PENDING_TEXT,
  MISMATCH_TEXT,
  REGISTER_ACTIONS,
  RETURN_BOTH_ZERO,
  RETURN_QUANTITY_FORMAT,
  checkDuplicate,
  docTotalsText,
  documentIdRequired,
  duplicateBlocked,
  emptyDocLine,
  emptyDocument,
  manualChannelIds,
  noPlatformIdAllowed,
  possibleDuplicateText,
  possibleDuplicates,
  shownDocumentErrors,
  withCancelStage,
  withNoPlatformId,
  type CreatedPayload,
  type DocLine,
  type DocumentAction,
  type DocumentDraft,
  ITEM_ID_REQUIRED,
  LINE_ID_REQUIRED,
  MODEL_ID_REQUIRED,
  ORDER_HELD_TEXT,
  ORDER_ID_REQUIRED,
  ORDER_NOT_FOUND_TEXT,
  OWN_IDS,
  PLATFORM_TIME_RANGE,
  QUANTITY_FORMAT,
  REGISTER_SUBMISSION,
  REGISTER_UNKNOWN,
  addLine,
  answered,
  backToForm,
  clearLeaveGuard,
  currentLeaveGuard,
  discardDraft,
  draftErrors,
  draftFilled,
  duplicateText,
  editDraft,
  emptyDraft,
  hasDraftErrors,
  idProblem,
  keepRegistered,
  leaveAsk,
  leaveDialogText,
  listingChoices,
  listingIdsHint,
  missingPriorText,
  openRegister,
  peekRegistered,
  postRegister,
  prepareDraft,
  registerHref,
  registerLeaveAsk,
  registerRejection,
  registerSuccess,
  registeredNotice,
  removeLine,
  reviewControls,
  reviewModel,
  reviewTime,
  setLeaveGuard,
  startSubmit,
  takeRegistered,
  toReview,
  totalsText,
  updateLine,
  withAction,
  withChannel,
  type Draft,
  type RegisterBody,
  type RegisterState,
} from "./manualEvents";

const SHOPEE = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E1";
const TIKTOK = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E2";
const STOPPED = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E3";
const ROW_ID = "por_01JFZ8M3Q7K2V9T4X6B0C5D1E4";

const CHANNELS: readonly PlatformChannel[] = [
  { channelId: SHOPEE, platform: "shopee", active: true },
  { channelId: TIKTOK, platform: "tiktok_shop", active: true },
  { channelId: STOPPED, platform: "shopee", active: false },
];

function listing(listingId: string, channelId: string, itemId: string, modelId: string, skuId: string): Listing {
  return {
    listingId,
    channelId,
    platformItemId: itemId,
    platformModelId: modelId,
    skuId,
    status: "active",
    version: 1,
    createdAt: "2026-12-01T00:00:00.000000Z",
    updatedAt: "2026-12-01T00:00:00.000000Z",
  };
}

const TEE = listing("lst_01JFZ8M3Q7K2V9T4X6B0C5D1A1", SHOPEE, "20481516", "7712", "sku_01JFZ8M3Q7K2V9T4X6B0C5D1B1");
const MUG = listing("lst_01JFZ8M3Q7K2V9T4X6B0C5D1A2", SHOPEE, "20933071", "-", "sku_01JFZ8M3Q7K2V9T4X6B0C5D1B2");
const TIKTOK_MUG = listing("lst_01JFZ8M3Q7K2V9T4X6B0C5D1A3", TIKTOK, "77", "-", "sku_01JFZ8M3Q7K2V9T4X6B0C5D1B2");
const LISTINGS = [TEE, MUG, TIKTOK_MUG];

function sku(skuId: string, skuCode: string, name: string): Sku {
  return {
    skuId,
    productId: "prd_01JFZ8M3Q7K2V9T4X6B0C5D1C1",
    skuCode,
    barcode: null,
    name,
    referencePrice: null,
    status: "active",
    productStatus: "active",
    mergedIntoSkuId: null,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000000Z",
    updatedAt: "2026-12-01T00:00:00.000000Z",
  };
}

const CODES: SkusResult = {
  kind: "ok",
  skus: new Map([
    [TEE.skuId, sku(TEE.skuId, "DEMO-TEE-BLK-M", "Demo T-shirt, black, size M")],
    [MUG.skuId, sku(MUG.skuId, "DEMO-MUG-WHT", "Demo mug, white")],
  ]),
};

const CHOICES = listingChoices(LISTINGS, SHOPEE, CODES);

/** 每次给一个新键：adm:K1、adm:K2…… */
function counter(): IdSource {
  let n = 0;
  return {
    key: () => {
      n += 1;
      return `adm:K${String(n)}`;
    },
    ref: () => "ref",
  };
}

function goodDraft(): Draft {
  let draft = emptyDraft(CHANNELS);
  draft = { ...draft, orderId: "  2612300R8K3T  ", platformTime: "2026-12-30T09:36" };
  draft = updateLine(draft, 1, { lineId: " 1 ", listing: TEE.listingId, quantity: "2" });
  draft = addLine(draft);
  draft = updateLine(draft, 2, { lineId: "2", listing: OWN_IDS, itemId: " 20999104 ", modelId: " - ", quantity: "1" });
  return draft;
}

function ready(draft: Draft): RegisterBody {
  const result = prepareDraft(draft, CHANNELS, CHOICES);
  if (result.kind !== "ready") throw new Error("样例草稿应当能进复核");
  return result.prepared.body;
}

function success(data: unknown, replayed = false): Answer {
  return { kind: "success", status: 200, data, requestId: "req_ok", replayed };
}

function business(status: number, code: string, details: unknown = null): Answer {
  return { kind: "business", status, error: { code, message: "rejected", retryable: false, details }, requestId: "req_b", replayed: false };
}

const NOT_APPLIED: Answer = {
  kind: "notApplied",
  status: 503,
  code: "UNAVAILABLE",
  error: { code: "UNAVAILABLE", message: "service unavailable", retryable: true, details: null },
  requestId: "req_n",
  retryAfterSeconds: null,
};
const UNKNOWN: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };

function inReview(ids: IdSource): RegisterState {
  const opened = openRegister(CHANNELS, ids);
  const edited = editDraft(opened, goodDraft(), ids);
  const review = toReview(edited, CHANNELS, CHOICES);
  expect(review.stage).toBe("review");
  return review;
}

function sent(state: RegisterState): RegisterState {
  const started = startSubmit(state);
  if (started === null) throw new Error("应当能提交");
  return started;
}

describe("草稿", () => {
  it("平台预选第一个启用的入口；换动作保留平台与订单号，别的清空", () => {
    const draft = { ...goodDraft(), channelId: TIKTOK };
    expect(emptyDraft(CHANNELS).channelId).toBe(SHOPEE);
    const changed = withAction(draft, "ready_to_ship");
    expect(changed).toEqual({
      channelId: TIKTOK,
      orderId: draft.orderId,
      action: "ready_to_ship",
      lines: [{ key: 1, lineId: "", listing: "", itemId: "", modelId: "", quantity: "" }],
      doc: emptyDocument(),
      platformTime: "",
    });
  });

  it("换平台清空选好的平台商品，自己填的 ID 留着", () => {
    const changed = withChannel(goodDraft(), TIKTOK);
    expect(changed.lines[0]?.listing).toBe("");
    expect(changed.lines[0]?.lineId).toBe(" 1 ");
    expect(changed.lines[1]?.listing).toBe(OWN_IDS);
    expect(changed.lines[1]?.itemId).toBe(" 20999104 ");
  });

  it("加行最多 100 行，至少留一行", () => {
    let draft = emptyDraft(CHANNELS);
    for (let i = 0; i < 120; i += 1) draft = addLine(draft);
    expect(draft.lines).toHaveLength(100);
    expect(new Set(draft.lines.map((line) => line.key)).size).toBe(100);
    const one = emptyDraft(CHANNELS);
    expect(removeLine(one, 1).lines).toHaveLength(1);
  });

  it("填了内容：平台与动作是预选的不算", () => {
    expect(draftFilled(emptyDraft(CHANNELS))).toBe(false);
    expect(draftFilled(withChannel(emptyDraft(CHANNELS), TIKTOK))).toBe(false);
    expect(draftFilled({ ...emptyDraft(CHANNELS), orderId: "x" })).toBe(true);
    expect(draftFilled(updateLine(emptyDraft(CHANNELS), 1, { quantity: "1" }))).toBe(true);
  });

  it("下拉只列这个平台的，按编码排序；编码没读到先写 SKU ID；下面写商品 ID 与规格 ID", () => {
    expect(CHOICES.map((choice) => choice.label)).toEqual(["DEMO-MUG-WHT", "DEMO-TEE-BLK-M"]);
    const failed: SkusResult = { kind: "failed", text: { zh: "x", en: "x" }, requestId: null };
    expect(listingChoices(LISTINGS, TIKTOK, failed).map((choice) => choice.label)).toEqual([TIKTOK_MUG.skuId]);
    expect(listingIdsHint("20481516", "7712")).toEqual({ zh: "商品 ID 20481516，规格 ID 7712", en: "Item ID 20481516, variation ID 7712" });
    expect(listingIdsHint("20933071", "-")).toEqual({ zh: "商品 ID 20933071，无规格", en: "Item ID 20933071, no variation" });
  });
});

describe("正文", () => {
  it("新订单：照 parse_payload 拼，ID 去首尾空白，时间是带 Z 的 UTC 文本", () => {
    expect(ready(goodDraft())).toEqual({
      channel_id: SHOPEE,
      platform_order_id: "2612300R8K3T",
      action: "created",
      payload: {
        lines: [
          { platform_line_id: "1", platform_item_id: "20481516", platform_model_id: "7712", quantity: 2 },
          { platform_line_id: "2", platform_item_id: "20999104", platform_model_id: "-", quantity: 1 },
        ],
        platform_time: "2026-12-30T01:36:00Z",
      },
    });
  });

  it("自己填 ID：规格为减号原样提交；选的平台商品用它原来的两个 ID", () => {
    const payload = ready(goodDraft()).payload as CreatedPayload;
    expect(payload.lines[1]?.platform_model_id).toBe("-");
    expect(payload.lines[0]?.platform_item_id).toBe("20481516");
  });

  it("没填发生时间就不带 platform_time 键", () => {
    const body = ready({ ...goodDraft(), platformTime: "" });
    expect(Object.keys(body.payload)).toEqual(["lines"]);
  });

  it("待发货：不用填行；payload 只有可选的 platform_time", () => {
    const draft = withAction(goodDraft(), "ready_to_ship");
    expect(ready(draft)).toEqual({ channel_id: SHOPEE, platform_order_id: "2612300R8K3T", action: "ready_to_ship", payload: {} });
    const timed = ready({ ...draft, platformTime: "2026-12-30T09:40" });
    expect(timed.payload).toEqual({ platform_time: "2026-12-30T01:40:00Z" });
    expect(JSON.stringify(timed.payload)).not.toContain("+08:00");
  });

  it("POST /api/v1/admin/platform-orders/events，带提交键与 JSON 正文", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: {}, request_id: "req_ok" }), { status: 200 }));
    };
    const body = ready(goodDraft());
    await postRegister(body, "adm:KEY", { fetch: send as unknown as typeof fetch });
    const call = calls[0];
    if (call === undefined) throw new Error("没有发出请求");
    expect(call.url).toBe("/api/v1/admin/platform-orders/events");
    expect(call.init.method).toBe("POST");
    const sentBody: unknown = JSON.parse(call.init.body as string);
    expect(sentBody).toEqual(body);
    expect((call.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("adm:KEY");
  });

  it("复核：几行共几件、规格减号写无规格、时间按 UTC+8", () => {
    const result = prepareDraft(goodDraft(), CHANNELS, CHOICES);
    if (result.kind !== "ready") throw new Error("应当能进复核");
    expect(result.prepared.lines[0]?.sku).toEqual({ label: "DEMO-TEE-BLK-M", name: "Demo T-shirt, black, size M" });
    expect(result.prepared.lines[1]?.sku).toBeNull();
    expect(totalsText(result.prepared.lines)).toEqual({ zh: "2 行，共 3 件", en: "2 lines, 3 units" });
    expect(reviewModel("-")).toEqual({ zh: "无规格", en: "No variation" });
    expect(reviewTime(result.prepared.body)).toEqual({ zh: "2026-12-30 09:36:00", en: "2026-12-30 09:36:00" });
  });
});

describe("浏览器里的检查", () => {
  const long = "x".repeat(129);

  it("ID：空、129 个字符、含控制字符都不行；128 个字符可以", () => {
    expect(idProblem("   ")).toBe("required");
    expect(idProblem(long)).toBe("tooLong");
    expect(idProblem("x".repeat(128))).toBeNull();
    expect(idProblem("ab\u0007c")).toBe("control");
    expect(idProblem("a\tb")).toBe("control");
    expect(idProblem("a\u0085b")).toBe("control");
    expect(idProblem("  a b  ")).toBeNull();
  });

  it("一次全标出来，进不了复核", () => {
    let draft = { ...emptyDraft(CHANNELS), orderId: long, platformTime: "1999-12-31T23:00" };
    draft = updateLine(draft, 1, { lineId: "1", listing: OWN_IDS, itemId: "", modelId: "a\nb", quantity: "0" });
    draft = addLine(draft);
    draft = updateLine(draft, 2, { lineId: " 1", listing: TEE.listingId, quantity: "1000001" });
    draft = addLine(draft);
    draft = updateLine(draft, 3, { lineId: "", listing: "", quantity: "1.5" });

    const errors = draftErrors(draft, CHANNELS, CHOICES);
    expect(hasDraftErrors(errors)).toBe(true);
    expect(errors.orderId).toEqual(ORDER_ID_REQUIRED);
    expect(errors.platformTime).toEqual(PLATFORM_TIME_RANGE);
    expect(errors.lines[0]?.lineId).toEqual(duplicateText(2));
    expect(errors.lines[1]?.lineId).toEqual(duplicateText(1));
    expect(errors.lines[0]?.itemId).toEqual(ITEM_ID_REQUIRED);
    expect(errors.lines[0]?.modelId).not.toBeNull();
    expect(errors.lines[0]?.quantity).toEqual(QUANTITY_FORMAT);
    expect(errors.lines[1]?.quantity).toEqual(QUANTITY_FORMAT);
    expect(errors.lines[2]?.lineId).toEqual(LINE_ID_REQUIRED);
    expect(errors.lines[2]?.listing).not.toBeNull();
    expect(errors.lines[2]?.quantity).toEqual(QUANTITY_FORMAT);

    const ids = counter();
    const state = toReview(editDraft(openRegister(CHANNELS, ids), draft, ids), CHANNELS, CHOICES);
    expect(state.stage).toBe("form");
    expect(state.showErrors).toBe(true);
    expect(state.prepared).toBeNull();
  });

  it("订单号含控制字符、空；规格 ID 空写没有规格填减号", () => {
    const errors = draftErrors(
      updateLine({ ...emptyDraft(CHANNELS), orderId: "26\u000012" }, 1, { listing: OWN_IDS, itemId: "1", modelId: "" }),
      CHANNELS,
      CHOICES,
    );
    expect(errors.orderId).not.toBeNull();
    expect(errors.orderId).not.toEqual(ORDER_ID_REQUIRED);
    expect(errors.lines[0]?.modelId).toEqual(MODEL_ID_REQUIRED);
    expect(draftErrors({ ...emptyDraft(CHANNELS), orderId: "" }, CHANNELS, CHOICES).orderId).toEqual(ORDER_ID_REQUIRED);
  });

  it("发生时间换算后年份太早不行（2000-01-01 08:00 前换成 UTC 是 1999 年）", () => {
    const at = (platformTime: string) => draftErrors({ ...goodDraft(), platformTime }, CHANNELS, CHOICES).platformTime;
    expect(at("2000-01-01T07:59")).toEqual(PLATFORM_TIME_RANGE);
    expect(at("2000-01-01T08:00")).toBeNull();
    expect(at("9998-12-31T23:59")).toBeNull();
    expect(at("")).toBeNull();
  });

  it("停用的入口不算选了平台", () => {
    expect(draftErrors({ ...goodDraft(), channelId: STOPPED }, CHANNELS, CHOICES).channel).not.toBeNull();
  });

  it("全部对了：没有错误", () => {
    expect(hasDraftErrors(draftErrors(goodDraft(), CHANNELS, CHOICES))).toBe(false);
  });
});

describe("复核与提交键", () => {
  it("返回修改时提交键不变；回到表单再改也不换（键还没发出过）", () => {
    const ids = counter();
    const review = inReview(ids);
    expect(review.submission.key).toBe("adm:K1");
    const back = backToForm(review);
    expect(back.stage).toBe("form");
    expect(back.submission.key).toBe("adm:K1");
    const edited = editDraft(back, { ...back.draft, orderId: "2612300R8K3U" }, ids);
    expect(edited.submission.key).toBe("adm:K1");
  });

  it("作废后清空草稿、换新键", () => {
    const ids = counter();
    const review = inReview(ids);
    const discarded = discardDraft(review, CHANNELS, ids);
    expect(discarded.submission.key).toBe("adm:K2");
    expect(discarded.stage).toBe("form");
    expect(discarded.draft).toEqual(emptyDraft(CHANNELS));
  });

  it("提交中：返回修改禁用、没有作废", () => {
    const ids = counter();
    const busy = sent(inReview(ids));
    expect(reviewControls(busy)).toEqual({ submit: true, busy: true, unknown: false, back: "disabled", discard: false });
    expect(backToForm(busy)).toBe(busy);
    expect(discardDraft(busy, CHANNELS, ids)).toBe(busy);
  });

  it("结果未知：只许同键重试，不能返回修改或作废", () => {
    const ids = counter();
    const unknown = answered(sent(inReview(ids)), UNKNOWN, ids);
    expect(unknown.submission.phase).toBe("unknown");
    expect(reviewControls(unknown)).toEqual({ submit: true, busy: false, unknown: true, back: "hidden", discard: false });
    expect(backToForm(unknown)).toBe(unknown);
    expect(discardDraft(unknown, CHANNELS, ids)).toBe(unknown);
    expect(editDraft(unknown, emptyDraft(CHANNELS), ids)).toBe(unknown);
    const again = sent(unknown);
    expect(again.submission.key).toBe("adm:K1");
    expect(again.prepared).toEqual(unknown.prepared);
    expect(REGISTER_SUBMISSION.sameKeyOnly).toBe(true);
  });

  it("没有生效：留在复核页，同键再交；被拒：内容不丢、换新键", () => {
    const ids = counter();
    const review = inReview(ids);
    const failed = answered(sent(review), NOT_APPLIED, ids);
    expect(failed.stage).toBe("review");
    expect(failed.rejection?.detail).not.toBeNull();
    expect(sent(failed).submission.key).toBe("adm:K1");
    const rejected = answered(sent(failed), business(409, "STATE_CONFLICT", { reason: "events_pending" }), ids);
    expect(rejected.stage).toBe("review");
    expect(rejected.prepared).toEqual(review.prepared);
    expect(rejected.draft).toEqual(review.draft);
    expect(rejected.submission.key).toBe("adm:K2");
    expect(rejected.rejection?.resubmit).toBe(true);
  });
});

describe("被拒的几种文字", () => {
  it("STATE_CONFLICT 的四种原因", () => {
    const missing = registerRejection(business(409, "STATE_CONFLICT", { reason: "missing_prior_action", missing: "ready_to_ship" }), "shipped");
    expect(missing?.title).toEqual({ zh: "没有登记：要先登记“待发货”", en: "Not entered: enter “Ready to ship” first" });
    expect(missing?.detail).toEqual({
      zh: "这张单还没有登记待发货，不能直接登记交运。",
      en: "This order has no ready to ship entry, so a dispatch cannot be entered yet.",
    });
    expect(missingPriorText("created", "ready_to_ship").title).toEqual({
      zh: "没有登记：要先登记“新订单”",
      en: "Not entered: enter “New order” first",
    });
    const held = registerRejection(business(409, "STATE_CONFLICT", { reason: "order_held" }), "ready_to_ship");
    expect(held?.title).toEqual(ORDER_HELD_TEXT.title);
    expect(held?.title.en).toBe("Not entered: this order is held");
    expect(held?.ordersLink).toBe(true);
    const auto = registerRejection(business(409, "STATE_CONFLICT", { reason: "auto_events_exist" }), "created");
    expect(auto?.title).toEqual(AUTO_EVENTS_TEXT.title);
    expect(auto?.ordersLink).toBe(true);
    const pending = registerRejection(business(409, "STATE_CONFLICT", { reason: "events_pending" }), "created");
    expect(pending?.title).toEqual(EVENTS_PENDING_TEXT.title);
    expect(pending?.detail).toEqual({ zh: "过几分钟再提交，内容还在。", en: "Submit again in a few minutes. Your entries are kept." });
  });

  it("PLATFORM_ORDER_NOT_FOUND 写先登记新订单", () => {
    const rejection = registerRejection(business(404, "PLATFORM_ORDER_NOT_FOUND"), "ready_to_ship");
    expect(rejection?.title).toEqual({ zh: "没有登记：没有这张平台订单", en: "Not entered: this platform order does not exist" });
    expect(rejection?.detail).toEqual(ORDER_NOT_FOUND_TEXT.detail);
    expect(rejection?.requestId).toBe("req_b");
  });

  it("422 的 details 只带 channel_id：这个平台入口已停用；别的 422 用 errorText 并附原文", () => {
    const inactive = registerRejection(business(422, "INVALID_REQUEST", { channel_id: SHOPEE }), "created");
    expect(inactive?.title).toEqual(CHANNEL_INACTIVE_TEXT);
    expect(CHANNEL_INACTIVE_TEXT).toEqual({ zh: "没有登记：这个平台入口已停用", en: "Not entered: this platform channel is inactive" });
    const other = registerRejection(business(422, "INVALID_REQUEST", { field: "no_platform_id" }), "created");
    expect(other?.title.zh).toContain("请求不合格");
    expect(other?.detail?.en).toContain("no_platform_id");
  });

  it("没有生效写服务暂时不可用；别的码用 errorText；成功与结果未知不写", () => {
    expect(registerRejection(NOT_APPLIED, "created")?.title).toEqual({
      zh: "服务暂时不可用，没有登记",
      en: "Service unavailable. Nothing was entered.",
    });
    expect(registerRejection(business(409, "IDEMPOTENCY_CONFLICT"), "created")?.title.zh).toContain("提交键冲突");
    expect(registerRejection(UNKNOWN, "created")).toBeNull();
    expect(registerRejection(success({}), "created")).toBeNull();
    expect(REGISTER_UNKNOWN.title.en).toBe("We do not know if this entry went through");
  });
});

describe("登记成功后的提示", () => {
  const body = ready(goodDraft());
  const ready2ship = ready(withAction(goodDraft(), "ready_to_ship"));

  it("applied：已登记、几行共几件与下一步", () => {
    expect(registeredNotice(body, "applied", null, "unpaid", false)).toEqual({
      tone: "success",
      title: { zh: "已登记：新订单，2 行，共 3 件", en: "Entered: new order, 2 lines, 3 units" },
      detail: {
        zh: "付款后再登记“待发货”，才会扣库存。",
        en: "Stock is deducted only when you enter “Ready to ship” after payment.",
      },
      replayed: false,
    });
    expect(registeredNotice(ready2ship, "applied", null, "committed", false).title).toEqual({
      zh: "已登记：待发货",
      en: "Entered: ready to ship",
    });
  });

  it("held：库存不够与没挂上 SKU，订单在待处理", () => {
    const notice = registeredNotice(ready2ship, "held", "INSUFFICIENT_STOCK", "held", false);
    expect(notice.tone).toBe("warning");
    expect(notice.title).toEqual({
      zh: "已登记，但库存不够，订单在待处理",
      en: "Entered, but there is not enough stock. The order is held",
    });
    expect(notice.detail).toEqual({
      zh: "还没扣库存。看下面的“这张单要处理”。",
      en: "Nothing deducted yet. See “This order needs action” below.",
    });
    expect(registeredNotice(body, "held", "unmapped", "held", false).title.zh).toBe(
      "已登记，但有平台商品没挂上 SKU，订单在待处理",
    );
  });

  it("attention：这一步没有生效，标记名用平台订单页的", () => {
    const notice = registeredNotice(ready2ship, "attention", "cancel_exceeds_remaining", "committed", false);
    expect(notice.title).toEqual({
      zh: "已登记，但这一步没有生效：取消超过剩余件数",
      en: "Entered, but it had no effect: cancelled more than remaining",
    });
    expect(notice.detail).toEqual({ zh: "照卖家后台核对。", en: "Check it against the seller center." });
  });

  it("ignored：之前已经做过；重放标记带过去", () => {
    const notice = registeredNotice(ready2ship, "ignored", null, "committed", true);
    expect(notice).toEqual({
      tone: "info",
      title: { zh: "这一步之前已经做过，没有再改一遍", en: "This step was already done. Nothing changed a second time" },
      detail: null,
      replayed: true,
    });
  });

  it("路径用回答里的 platform_order_row_id；platform_order 为空时去列表", () => {
    const data = { event_row_id: "pev_1", result: "applied", result_code: null, platform_order: { platform_order_row_id: ROW_ID, stage: "unpaid" } };
    const done = registerSuccess(success(data, true), body);
    expect(done?.kind).toBe("order");
    if (done?.kind !== "order") return;
    expect(done.href).toBe(`/admin/platform-orders/${ROW_ID}`);
    expect(done.notice.replayed).toBe(true);
    expect(registerSuccess(success({ ...data, platform_order: null }), body)).toEqual({
      kind: "list",
      href: "/admin/platform-orders",
    });
    expect(registerSuccess(NOT_APPLIED, body)).toBeNull();
  });

  it("提示只在同一张订单显示一次", () => {
    const notice = registeredNotice(body, "applied", null, "unpaid", false);
    keepRegistered(ROW_ID, notice);
    expect(peekRegistered("por_01JFZ8M3Q7K2V9T4X6B0C5D1E9")).toBeNull();
    expect(peekRegistered(ROW_ID)).toEqual(notice);
    expect(takeRegistered(ROW_ID)).toEqual(notice);
    expect(takeRegistered(ROW_ID)).toBeNull();
    keepRegistered(ROW_ID, notice);
    expect(takeRegistered("por_01JFZ8M3Q7K2V9T4X6B0C5D1E9")).toBeNull();
    expect(peekRegistered(ROW_ID)).toBeNull();
  });
});

describe("离开前要不要问", () => {
  const ids = counter();
  const editing = open(REGISTER_SUBMISSION, ids);

  it("没填不问；填了问草稿；提交中与结果未知问有没有登记上；已成功不问", () => {
    expect(leaveAsk({ filled: false, submission: editing, succeeded: false })).toBeNull();
    expect(leaveAsk({ filled: true, submission: editing, succeeded: false })).toBe("draft");
    const busy = sent(inReview(ids));
    expect(registerLeaveAsk(busy, false)).toBe("pending");
    const unknown = answered(busy, UNKNOWN, ids);
    expect(registerLeaveAsk(unknown, false)).toBe("pending");
    expect(registerLeaveAsk(unknown, true)).toBeNull();
    expect(registerLeaveAsk(openRegister(CHANNELS, ids), false)).toBeNull();
    expect(registerLeaveAsk(inReview(ids), false)).toBe("draft");
  });

  it("模块里记着现在要不要问，卸载时清掉", () => {
    setLeaveGuard("draft");
    expect(currentLeaveGuard()).toBe("draft");
    clearLeaveGuard();
    expect(currentLeaveGuard()).toBeNull();
  });

  it("提交中与结果未知时正文改写不知道有没有登记上", () => {
    expect(leaveDialogText("draft").body.zh).toBe("填的内容还没提交，离开就没了。");
    expect(leaveDialogText("pending").body.zh).toContain("不知道这次有没有登记上");
    expect(leaveDialogText("pending").body.en).toContain("Platform orders");
  });

  it("人工登记页的地址", () => {
    expect(registerHref()).toBe("/admin/platform-orders/register");
  });
});

// ======================================================================================
// 取消、交运与退货验收（CORE-TASK-179）
// ======================================================================================

/** SHOPEE 是人工模式，TIKTOK 不是。 */
const MANUAL: ReadonlySet<string> = new Set([SHOPEE]);

function docDraft(
  action: DocumentAction,
  doc: Partial<Omit<DocumentDraft, "lines">>,
  lines: readonly Partial<Omit<DocLine, "key">>[],
  channelId = SHOPEE,
): Draft {
  const base = withAction({ ...emptyDraft(CHANNELS), channelId, orderId: " 2612300R8K3T " }, action);
  const docLines = lines.length === 0 ? [emptyDocLine(1)] : lines.map((line, i) => ({ ...emptyDocLine(i + 1), ...line }));
  return { ...base, doc: { ...emptyDocument(), ...doc, lines: docLines } };
}

function readyDoc(draft: Draft, manual: ReadonlySet<string> = MANUAL): RegisterBody {
  const result = prepareDraft(draft, CHANNELS, CHOICES, manual);
  if (result.kind !== "ready") throw new Error("样例草稿应当能进复核");
  return result.prepared.body;
}

const SHIPPED = (): Draft =>
  docDraft("shipped", { documentId: " PKG-77 " }, [
    { lineId: " 1 ", quantity: "2" },
    { lineId: "2", quantity: "1" },
  ]);

describe("取消、交运与退货验收的正文（照 parse_payload）", () => {
  it("五个动作照 Register 排；换动作清空单据字段", () => {
    expect(REGISTER_ACTIONS).toEqual(["created", "ready_to_ship", "cancelled", "shipped", "return_received"]);
    const changed = withAction(SHIPPED(), "return_received");
    expect(changed.doc).toEqual(emptyDocument());
  });

  it("取消整张单：payload 不带 lines，也不带件数与退款 ID", () => {
    const body = readyDoc(docDraft("cancelled", {}, []));
    expect(body).toEqual({ channel_id: SHOPEE, platform_order_id: "2612300R8K3T", action: "cancelled", payload: {} });
    const timed = readyDoc({ ...docDraft("cancelled", {}, []), platformTime: "2026-12-30T08:28" });
    expect(timed.payload).toEqual({ platform_time: "2026-12-30T00:28:00Z" });
  });

  it("还没扣库存、只取消几件：每行平台行 ID 与累计已取消，不带 quantity 与退款 ID", () => {
    const draft = docDraft("cancelled", { cancelScope: "some" }, [
      { lineId: " 1 ", cancelledTotal: "2" },
      { lineId: "2", cancelledTotal: "1" },
    ]);
    const body = readyDoc(draft);
    expect(body.payload).toEqual({
      lines: [
        { platform_line_id: "1", cancelled_total: 2 },
        { platform_line_id: "2", cancelled_total: 1 },
      ],
    });
    expect("no_platform_id" in body).toBe(false);
  });

  it("还没扣库存的只取消几件：累计已取消填 0 在浏览器里挡下（服务端会不声不响地略过）", () => {
    const draft = docDraft("cancelled", { cancelScope: "some" }, [{ lineId: "1", cancelledTotal: "0" }]);
    const errors = draftErrors(draft, CHANNELS, CHOICES, MANUAL);
    expect(errors.document?.lines[0]?.cancelledTotal).toEqual(QUANTITY_FORMAT);
    expect(prepareDraft(draft, CHANNELS, CHOICES, MANUAL).kind).toBe("invalid");
  });

  it("已扣库存的取消：退款 ID，每行这次取消与累计已取消（含这次）", () => {
    const draft = docDraft("cancelled", { cancelStage: "deducted", documentId: " RF20931187 " }, [
      { lineId: "1", quantity: "1", cancelledTotal: "1" },
      { lineId: "2", quantity: "1", cancelledTotal: "2" },
    ]);
    expect(readyDoc(draft)).toEqual({
      channel_id: SHOPEE,
      platform_order_id: "2612300R8K3T",
      action: "cancelled",
      payload: {
        refund_id: "RF20931187",
        lines: [
          { platform_line_id: "1", quantity: 1, cancelled_total: 1 },
          { platform_line_id: "2", quantity: 1, cancelled_total: 2 },
        ],
      },
    });
  });

  it("交运：包裹 ID，每行这个包裹里的件数", () => {
    expect(readyDoc(SHIPPED()).payload).toEqual({
      package_id: "PKG-77",
      lines: [
        { platform_line_id: "1", quantity: 2 },
        { platform_line_id: "2", quantity: 1 },
      ],
    });
  });

  it("退货验收：退货 ID，每行还能卖与不能卖，其中一个可以是 0", () => {
    const draft = docDraft("return_received", { documentId: "RT55120387" }, [
      { lineId: "1", sellable: "1", unsellable: "0" },
      { lineId: "2", sellable: "0", unsellable: "2" },
    ]);
    expect(readyDoc(draft).payload).toEqual({
      return_id: "RT55120387",
      lines: [
        { platform_line_id: "1", sellable_quantity: 1, unsellable_quantity: 0 },
        { platform_line_id: "2", sellable_quantity: 0, unsellable_quantity: 2 },
      ],
    });
  });

  it("复核：单据 ID 或平台没有给 ID 与各行件数，几行共几件", () => {
    const result = prepareDraft(SHIPPED(), CHANNELS, CHOICES, MANUAL);
    if (result.kind !== "ready" || result.prepared.doc === null) throw new Error("应当能进复核");
    expect(result.prepared.doc.documentId).toBe("PKG-77");
    expect(result.prepared.doc.lines.map((line) => line.quantity)).toEqual([2, 1]);
    expect(docTotalsText(result.prepared.doc)).toEqual({ zh: "2 行，共 3 件", en: "2 lines, 3 units" });
    const whole = prepareDraft(docDraft("cancelled", {}, []), CHANNELS, CHOICES, MANUAL);
    if (whole.kind !== "ready" || whole.prepared.doc === null) throw new Error("应当能进复核");
    expect(whole.prepared.doc.hasDocumentId).toBe(false);
    expect(docTotalsText(whole.prepared.doc)).toEqual({ zh: "整张单", en: "Whole order" });
  });

  it("登记成功的提示：交运写几行共几件，整张单取消写整张单", () => {
    expect(registeredNotice(readyDoc(SHIPPED()), "applied", null, "committed", false).title).toEqual({
      zh: "已登记：交运，2 行，共 3 件",
      en: "Entered: dispatch, 2 lines, 3 units",
    });
    expect(registeredNotice(readyDoc(docDraft("cancelled", {}, [])), "applied", null, "cancelled", false).title).toEqual({
      zh: "已登记：取消，整张单",
      en: "Entered: cancellation, whole order",
    });
  });

  it("填了内容：单据 ID、勾选或任何一行；订单现在与取消多少是预选的不算", () => {
    const blank = withAction(emptyDraft(CHANNELS), "cancelled");
    expect(draftFilled(blank)).toBe(false);
    expect(draftFilled({ ...blank, doc: withCancelStage(blank.doc, "deducted") })).toBe(false);
    expect(draftFilled({ ...blank, doc: { ...blank.doc, documentId: "RF1" } })).toBe(true);
    expect(draftFilled(SHIPPED())).toBe(true);
  });
});

describe("平台没有给 ID", () => {
  const noId = (channelId = SHOPEE): Draft => {
    const draft = docDraft("shipped", { documentId: "PKG-77" }, [{ lineId: "1", quantity: "2" }], channelId);
    return { ...draft, doc: withNoPlatformId(draft.doc, true) };
  };

  it("勾了就清空单据 ID；正文不带单据 ID、no_platform_id 为真", () => {
    const draft = noId();
    expect(draft.doc.documentId).toBe("");
    const body = readyDoc(draft);
    expect(body.no_platform_id).toBe(true);
    expect(body.payload).toEqual({ lines: [{ platform_line_id: "1", quantity: 2 }] });
    expect(JSON.stringify(body)).not.toContain("package_id");
  });

  it("已扣库存的取消：不带退款 ID，每行仍带这次取消", () => {
    const base = docDraft("cancelled", { cancelStage: "deducted" }, [{ lineId: "1", quantity: "1", cancelledTotal: "1" }]);
    const body = readyDoc({ ...base, doc: withNoPlatformId(base.doc, true) });
    expect(body).toEqual({
      channel_id: SHOPEE,
      platform_order_id: "2612300R8K3T",
      action: "cancelled",
      payload: { lines: [{ platform_line_id: "1", quantity: 1, cancelled_total: 1 }] },
      no_platform_id: true,
    });
  });

  it("只在人工模式能勾：交运、退货验收与已扣库存的取消；还没扣库存的取消不能勾", () => {
    const doc = emptyDocument();
    expect(noPlatformIdAllowed("shipped", doc, true)).toBe(true);
    expect(noPlatformIdAllowed("return_received", doc, true)).toBe(true);
    expect(noPlatformIdAllowed("shipped", doc, false)).toBe(false);
    expect(noPlatformIdAllowed("cancelled", doc, true)).toBe(false);
    expect(noPlatformIdAllowed("cancelled", withCancelStage(doc, "deducted"), true)).toBe(true);
    expect(noPlatformIdAllowed("cancelled", withCancelStage(doc, "deducted"), false)).toBe(false);
  });

  it("不是人工模式的平台：勾选不算，单据 ID 照样要填", () => {
    const errors = draftErrors(noId(TIKTOK), CHANNELS, CHOICES, MANUAL);
    expect(errors.document?.documentId).toEqual(documentIdRequired("shipped", false));
    expect(prepareDraft(noId(TIKTOK), CHANNELS, CHOICES, MANUAL).kind).toBe("invalid");
  });

  it("换平台、换订单现在都清掉勾选", () => {
    expect(withChannel(noId(), TIKTOK).doc.noPlatformId).toBe(false);
    const deducted = withNoPlatformId(withCancelStage(emptyDocument(), "deducted"), true);
    expect(withCancelStage(deducted, "notDeducted").noPlatformId).toBe(false);
  });

  it("人工模式取 GET pools 的 connection_mode：只要 platform 入口里为 manual 的", () => {
    const pools: PoolInfo[] = [
      {
        poolId: "pool_01JFZ8M3Q7K2V9T4X6B0C5D1P1",
        channels: [
          { channelId: SHOPEE, kind: "platform", platform: "shopee", status: "active", connectionMode: "manual" },
          { channelId: TIKTOK, kind: "platform", platform: "tiktok_shop", status: "active", connectionMode: "auto" },
          { channelId: STOPPED, kind: "platform", platform: "shopee", status: "inactive", connectionMode: null },
          { channelId: "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E8", kind: "pos", platform: null, status: "active", connectionMode: "manual" },
        ],
      },
    ];
    expect([...manualChannelIds(pools)]).toEqual([SHOPEE]);
  });
});

describe("取消、交运与退货验收的浏览器检查", () => {
  it("没填单据 ID、累计已取消小于这次取消、行 ID 重复：一次全标出，进不了复核", () => {
    const draft = docDraft("cancelled", { cancelStage: "deducted" }, [
      { lineId: "1", quantity: "2", cancelledTotal: "1" },
      { lineId: " 1", quantity: "0", cancelledTotal: "" },
    ]);
    const errors = draftErrors(draft, CHANNELS, CHOICES, MANUAL);
    expect(hasDraftErrors(errors)).toBe(true);
    expect(errors.document?.documentId).toEqual(documentIdRequired("cancelled", true));
    expect(documentIdRequired("cancelled", true)).toEqual({
      zh: "请填退款 ID，或勾选“平台没有给 ID”",
      en: "Enter the refund ID, or tick “The platform gave no ID”",
    });
    expect(errors.document?.lines[0]?.cancelledTotal).toEqual(CANCELLED_TOTAL_TOO_SMALL);
    expect(errors.document?.lines[0]?.lineId).toEqual(duplicateText(2));
    expect(errors.document?.lines[1]?.lineId).toEqual(duplicateText(1));
    expect(errors.document?.lines[1]?.quantity).toEqual(QUANTITY_FORMAT);
    expect(errors.document?.lines[1]?.cancelledTotal).toEqual(QUANTITY_FORMAT);

    const ids = counter();
    const state = toReview(editDraft(openRegister(CHANNELS, ids), draft, ids), CHANNELS, CHOICES, MANUAL);
    expect(state.stage).toBe("form");
    expect(state.showErrors).toBe(true);
    expect(state.prepared).toBeNull();
  });

  it("累计已取消等于这次取消可以", () => {
    const draft = docDraft("cancelled", { cancelStage: "deducted", documentId: "RF1" }, [
      { lineId: "1", quantity: "2", cancelledTotal: "2" },
    ]);
    expect(hasDraftErrors(draftErrors(draft, CHANNELS, CHOICES, MANUAL))).toBe(false);
  });

  it("退货验收：两个件数都是 0 两格都标；不是整数标格式；没填退货 ID", () => {
    const draft = docDraft("return_received", {}, [
      { lineId: "1", sellable: "0", unsellable: "0" },
      { lineId: "2", sellable: "-1", unsellable: "1" },
    ]);
    const errors = draftErrors(draft, CHANNELS, CHOICES, MANUAL);
    expect(errors.document?.documentId).toEqual(documentIdRequired("return_received", true));
    expect(errors.document?.lines[0]?.sellable).toEqual(RETURN_BOTH_ZERO);
    expect(errors.document?.lines[0]?.unsellable).toEqual(RETURN_BOTH_ZERO);
    expect(errors.document?.lines[1]?.sellable).toEqual(RETURN_QUANTITY_FORMAT);
    expect(errors.document?.lines[1]?.unsellable).toBeNull();
    expect(prepareDraft(draft, CHANNELS, CHOICES, MANUAL).kind).toBe("invalid");
  });

  it("交运：件数 1 到 1000000；单据 ID 含控制字符不行", () => {
    const draft = docDraft("shipped", { documentId: "PK\tG" }, [{ lineId: "1", quantity: "0" }]);
    const errors = draftErrors(draft, CHANNELS, CHOICES, MANUAL);
    expect(errors.document?.documentId).not.toBeNull();
    expect(errors.document?.documentId).not.toEqual(documentIdRequired("shipped", true));
    expect(errors.document?.lines[0]?.quantity).toEqual(QUANTITY_FORMAT);
  });
});

describe("POSSIBLE_DUPLICATE", () => {
  const DUPLICATE = business(409, "POSSIBLE_DUPLICATE", {
    events: [{ event_row_id: "pev_01JFZ8M3Q7K2V9T4X6B0C5D1F1", platform_time: "2026-12-30T03:20:00Z" }],
  });

  function noIdReview(ids: IdSource): RegisterState {
    const draft = docDraft("shipped", {}, [{ lineId: "1", quantity: "2" }]);
    const edited = editDraft(openRegister(CHANNELS, ids), { ...draft, doc: withNoPlatformId(draft.doc, true) }, ids);
    const review = toReview(edited, CHANNELS, CHOICES, MANUAL);
    expect(review.stage).toBe("review");
    return review;
  }

  it("列出已登记的那几次与平台上的发生时间", () => {
    expect(possibleDuplicates(DUPLICATE)).toEqual([
      { eventRowId: "pev_01JFZ8M3Q7K2V9T4X6B0C5D1F1", platformTime: "2026-12-30T03:20:00Z" },
    ]);
    expect(possibleDuplicates(NOT_APPLIED)).toBeNull();
    const text = possibleDuplicateText("shipped");
    expect(text.title).toEqual({ zh: "没有登记：可能已经登记过", en: "Not entered: this may already be recorded" });
    expect(text.detail?.zh).toBe("这张单在前后 24 小时内登记过件数相同的交运，当时也没有包裹 ID。");
  });

  it("没勾选不能再交；勾了再交时 confirm_possible_duplicate 为真、用新键", () => {
    const ids = counter();
    const first = sent(noIdReview(ids));
    expect(first.submission.key).toBe("adm:K1");
    expect("confirm_possible_duplicate" in (first.prepared?.body ?? {})).toBe(false);
    const dup = answered(first, DUPLICATE, ids);
    expect(dup.stage).toBe("review");
    expect(dup.duplicate).toHaveLength(1);
    expect(dup.rejection?.title).toEqual(possibleDuplicateText("shipped").title);
    expect(duplicateBlocked(dup)).toBe(true);
    expect(startSubmit(dup)).toBeNull();

    const checked = checkDuplicate(dup, true);
    expect(duplicateBlocked(checked)).toBe(false);
    const again = sent(checked);
    expect(again.prepared?.body.confirm_possible_duplicate).toBe(true);
    expect(again.prepared?.body.no_platform_id).toBe(true);
    expect(again.submission.key).toBe("adm:K2");
    expect(again.submission.key).not.toBe(first.submission.key);
  });

  it("返回修改后勾选清掉，再进复核的正文不带确认", () => {
    const ids = counter();
    const dup = checkDuplicate(answered(sent(noIdReview(ids)), DUPLICATE, ids), true);
    const back = backToForm(dup);
    expect(back.stage).toBe("form");
    expect(back.duplicate).toBeNull();
    expect(back.duplicateChecked).toBe(false);
    const review = toReview(back, CHANNELS, CHOICES, MANUAL);
    expect(review.duplicate).toBeNull();
    expect("confirm_possible_duplicate" in (review.prepared?.body ?? {})).toBe(false);
  });

  it("作废后勾选也清掉", () => {
    const ids = counter();
    const dup = checkDuplicate(answered(sent(noIdReview(ids)), DUPLICATE, ids), true);
    const discarded = discardDraft(dup, CHANNELS, ids);
    expect(discarded.duplicate).toBeNull();
    expect(discarded.duplicateChecked).toBe(false);
  });
});

describe("422 的 details.field 回到表单", () => {
  function reviewOf(draft: Draft, ids: IdSource): RegisterState {
    const review = toReview(editDraft(openRegister(CHANNELS, ids), draft, ids), CHANNELS, CHOICES, MANUAL);
    expect(review.stage).toBe("review");
    return review;
  }

  it("package_id：回到表单标在包裹 ID 那一格", () => {
    const ids = counter();
    const back = answered(sent(reviewOf(SHIPPED(), ids)), business(422, "INVALID_REQUEST", { field: "package_id" }), ids);
    expect(back.stage).toBe("form");
    expect(back.rejection).toBeNull();
    expect(back.formProblem).toEqual({
      kind: "field",
      field: "documentId",
      text: documentIdRequired("shipped", false),
      requestId: "req_b",
    });
    expect(shownDocumentErrors(back, null)?.documentId).toEqual(documentIdRequired("shipped", false));
    // 改了表单，标在格子上的清掉。
    const edited = editDraft(back, { ...back.draft, doc: { ...back.draft.doc, documentId: "PKG-78" } }, ids);
    expect(edited.formProblem).toBeNull();
  });

  it("no_platform_id：标在平台没有给 ID 那一格", () => {
    const ids = counter();
    const draft = docDraft("return_received", {}, [{ lineId: "1", sellable: "1", unsellable: "0" }]);
    const review = reviewOf({ ...draft, doc: withNoPlatformId(draft.doc, true) }, ids);
    const back = answered(sent(review), business(422, "INVALID_REQUEST", { field: "no_platform_id" }), ids);
    expect(back.stage).toBe("form");
    expect(back.formProblem?.kind).toBe("field");
    expect(shownDocumentErrors(back, null)?.noPlatformId).not.toBeNull();
    expect(shownDocumentErrors(back, null)?.documentId).toBeNull();
  });

  it("表单没有那一格（选了还没扣库存、服务端要退款 ID）：写在表单上面，不改选择", () => {
    const ids = counter();
    const draft = docDraft("cancelled", {}, []);
    const back = answered(sent(reviewOf(draft, ids)), business(422, "INVALID_REQUEST", { field: "refund_id" }), ids);
    expect(back.stage).toBe("form");
    expect(back.formProblem).toEqual({ kind: "mismatch", requestId: "req_b" });
    expect(back.draft.doc.cancelStage).toBe("notDeducted");
    expect(shownDocumentErrors(back, null)).toBeNull();
    expect(MISMATCH_TEXT.title.zh).toContain("订单的状态和选的不一样");
    // 改表单时这一句留着，进了复核才清掉。
    const edited = editDraft(back, { ...back.draft, doc: withCancelStage(back.draft.doc, "deducted") }, ids);
    expect(edited.formProblem?.kind).toBe("mismatch");
  });

  it("别的 422 与新订单上的 field 照旧留在复核页写一句", () => {
    const ids = counter();
    const review = inReview(ids);
    const stay = answered(sent(review), business(422, "INVALID_REQUEST", { field: "refund_id" }), ids);
    expect(stay.stage).toBe("review");
    expect(stay.formProblem).toBeNull();
    expect(stay.rejection?.detail?.en).toContain("refund_id");
  });
});

// ======================================================================================
// 登记下一步（CORE-TASK-180）
// ======================================================================================

const ORDER_NO = "2612290C5T8V";

function orderLine(lineId: string, quantity: number, cancelledQty = 0): OrderLine {
  return {
    platformLineId: lineId,
    platformItemId: "20481516",
    platformModelId: "7712",
    skuId: TEE.skuId,
    quantity,
    cancelledQty,
    quotaTaken: quantity,
    quotaReturned: 0,
    knownDiscrepancy: false,
  };
}

function orderEvent(source: string, n: number): OrderEvent {
  return {
    eventRowId: `evt_01JFZ8M3Q7K2V9T4X6B0C5D1F${String(n)}`,
    action: "created",
    source,
    payload: {},
    receivedAt: "2026-12-30T01:36:20.000000Z",
    appliedAt: "2026-12-30T01:36:20.000000Z",
    result: "applied",
    resultCode: null,
    correctsEventRowId: null,
  };
}

function order(stage: string, extra: Partial<OrderDetail> = {}): OrderDetail {
  return {
    platformOrderRowId: ROW_ID,
    channelId: SHOPEE,
    platformOrderId: ORDER_NO,
    orderRef: `shp:1:${ORDER_NO}`,
    stage,
    attention: null,
    attentionCode: null,
    readyAt: null,
    createdAt: "2026-12-30T01:36:20.000000Z",
    updatedAt: "2026-12-30T01:40:02.000000Z",
    lines: [orderLine("1", 2), orderLine("2", 1)],
    events: [orderEvent("manual", 1)],
    ...extra,
  };
}

const READY_AT = "2026-12-30T01:40:02.000000Z";
const AUTO = [orderEvent("manual", 1), orderEvent("webhook", 2)];
const PULLED = [orderEvent("pull", 1)];

/** 打开登记下一步，选好动作，再改草稿。 */
function nextOf(o: OrderDetail, action: NextAction, ids: IdSource, change: (draft: Draft) => Draft = (d) => d): NextState {
  const picked = pickNext(openNext(o, nextActions(o), ids), o, action, ids);
  return editNext(picked, change, ids);
}

/** 改第 `key` 行（带出的行按订单的顺序从 1 编起）。 */
function setLine(key: number, patch: Partial<Omit<DocLine, "key">>): (draft: Draft) => Draft {
  return (d) => ({ ...d, doc: updateDocLine(d.doc, key, patch) });
}

function docId(documentId: string): (draft: Draft) => Draft {
  return (d) => ({ ...d, doc: { ...d.doc, documentId } });
}

function both(...changes: ((draft: Draft) => Draft)[]): (draft: Draft) => Draft {
  return (d) => changes.reduce((current, change) => change(current), d);
}

function nextBody(state: NextState, o: OrderDetail, manual = true): RegisterBody {
  const result = prepareNext(state, o, manual);
  if (result.kind !== "ready") throw new Error("样例应当能进复核");
  return result.prepared.body;
}

describe("登记下一步：能登记哪几个动作", () => {
  it("未付款是待发货、取消", () => {
    expect(nextActions(order("unpaid"))).toEqual(["ready_to_ship", "cancelled"]);
  });

  it("待处理没登记过待发货（ready_at 为空）是待发货、取消", () => {
    expect(nextActions(order("held"))).toEqual(["ready_to_ship", "cancelled"]);
  });

  it("待处理登记过待发货（ready_at 有值）只有取消", () => {
    expect(nextActions(order("held", { readyAt: READY_AT }))).toEqual(["cancelled"]);
  });

  it("已确认是取消、交运、退货验收；有标记的一样", () => {
    expect(nextActions(order("committed", { readyAt: READY_AT }))).toEqual(["cancelled", "shipped", "return_received"]);
    const flagged = order("committed", { readyAt: READY_AT, attention: "cancel_exceeds_remaining" });
    expect(nextActions(flagged)).toEqual(["cancelled", "shipped", "return_received"]);
  });

  it("已取消与认不得的阶段没有", () => {
    expect(nextActions(order("cancelled"))).toEqual([]);
    expect(nextActions(order("archived"))).toEqual([]);
  });

  it("有自动来的事件：未付款没有", () => {
    expect(nextActions(order("unpaid", { events: AUTO }))).toEqual([]);
  });

  it("有自动来的事件：待处理没有（ready_at 为空也没有）", () => {
    expect(nextActions(order("held", { events: PULLED }))).toEqual([]);
  });

  it("有自动来的事件：已确认只有退货验收", () => {
    expect(nextActions(order("committed", { readyAt: READY_AT, events: AUTO }))).toEqual(["return_received"]);
  });

  it("有自动来的事件：已取消没有", () => {
    expect(nextActions(order("cancelled", { events: PULLED }))).toEqual([]);
  });
});

describe("登记下一步：订单详情上的按钮", () => {
  it("待处理是白底，别的是主按钮", () => {
    expect(nextButton(order("held"), CHANNELS)).toBe("plain");
    expect(nextButton(order("unpaid"), CHANNELS)).toBe("primary");
    expect(nextButton(order("committed"), CHANNELS)).toBe("primary");
  });

  it("没有能登记的动作、入口已停用或读不到入口时不给", () => {
    expect(nextButton(order("cancelled"), CHANNELS)).toBeNull();
    expect(nextButton(order("unpaid", { events: AUTO }), CHANNELS)).toBeNull();
    expect(nextButton(order("committed", { channelId: STOPPED }), CHANNELS)).toBeNull();
    expect(nextButton(order("committed"), [])).toBeNull();
  });
});

describe("登记下一步：网址", () => {
  it("只带 platform_order_row_id，订单号不进网址；解析回来是同一个", () => {
    const href = registerNextHref(ROW_ID);
    expect(href).toBe(`/admin/platform-orders/register?platform_order_row_id=${ROW_ID}`);
    expect(href).not.toContain(ORDER_NO);
    expect(readNextQuery(href.slice(href.indexOf("?")))).toBe(ROW_ID);
  });

  it("没有、格式不对或给了两个的当作没有", () => {
    expect(readNextQuery("")).toBeNull();
    expect(readNextQuery("?platform_order_row_id=")).toBeNull();
    expect(readNextQuery(`?platform_order_row_id=${ORDER_NO}`)).toBeNull();
    expect(readNextQuery(`?platform_order_row_id=${ROW_ID}0`)).toBeNull();
    expect(readNextQuery(`?platform_order_row_id=${ROW_ID}&platform_order_row_id=${ROW_ID}`)).toBeNull();
    expect(readNextQuery(`?order=${ROW_ID}`)).toBeNull();
  });

  it("行 ID 格式不对的不发请求，当作没有这张订单", async () => {
    const urls: string[] = [];
    const fetchStub = (input: string | URL | Request): Promise<Response> => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return Promise.reject(new Error("不该发请求"));
    };
    expect(await loadNext(ORDER_NO, { fetch: fetchStub })).toEqual({ kind: "notFound" });
    expect(urls).toEqual([]);
  });
});

describe("登记下一步：显不显示表单", () => {
  it("入口已停用、没有能登记的动作都不显示表单", () => {
    expect(nextView(order("committed", { channelId: STOPPED }), CHANNELS)).toEqual({
      kind: "inactive",
      text: NEXT_CHANNEL_INACTIVE,
    });
    const cancelled = nextView(order("cancelled"), CHANNELS);
    expect(cancelled.kind).toBe("nothing");
    if (cancelled.kind === "nothing") expect(cancelled.text.zh).toBe("这张单已取消，没有要登记的");
    const auto = nextView(order("held", { events: AUTO }), CHANNELS);
    expect(auto.kind).toBe("nothing");
  });

  it("有能登记的动作：列出来", () => {
    expect(nextView(order("unpaid"), CHANNELS)).toEqual({ kind: "form", actions: ["ready_to_ship", "cancelled"] });
  });
});

describe("登记下一步：带出各行，只填这一步", () => {
  it("各行带出平台行 ID，件数都空着；取消按阶段定扣没扣过库存", () => {
    const doc = nextDocument(order("committed"));
    expect(doc.cancelStage).toBe("deducted");
    expect(doc.lines.map((l) => l.lineId)).toEqual(["1", "2"]);
    expect(doc.lines.every((l) => l.quantity === "" && l.cancelledTotal === "" && l.sellable === "" && l.unsellable === "")).toBe(true);
    expect(nextDocument(order("unpaid")).cancelStage).toBe("notDeducted");
    expect(nextDocument(order("held")).cancelStage).toBe("notDeducted");
  });

  it("只有一个能登记的动作时直接选好，多个时不替管理员选", () => {
    const held = order("held", { readyAt: READY_AT });
    const one = openNext(held, nextActions(held), counter());
    expect(one.picked).toBe(true);
    expect(one.reg.draft.action).toBe("cancelled");
    const many = openNext(order("unpaid"), nextActions(order("unpaid")), counter());
    expect(many.picked).toBe(false);
    const tried = nextToReview(many, order("unpaid"), true);
    expect(tried.reg.stage).toBe("form");
    expect(nextErrors(tried, order("unpaid"), true).action).toEqual(ACTION_REQUIRED);
  });

  it("平台与订单号取带出的；空着的行不进正文", () => {
    const o = order("committed", { readyAt: READY_AT });
    const state = nextOf(o, "shipped", counter(), both(setLine(1, { quantity: "2" }), docId(" PKG1 ")));
    expect(nextBody(state, o)).toEqual({
      channel_id: SHOPEE,
      platform_order_id: ORDER_NO,
      action: "shipped",
      payload: { lines: [{ platform_line_id: "1", quantity: 2 }], package_id: "PKG1" },
    });
  });

  it("一行都没填：标出来、进不了复核，不发请求", () => {
    const o = order("committed", { readyAt: READY_AT });
    const state = nextOf(o, "shipped", counter(), docId("PKG1"));
    const result = prepareNext(state, o, true);
    expect(result.kind).toBe("invalid");
    if (result.kind === "invalid") expect(result.errors.noLines).toEqual(NO_LINE_FILLED);
    const tried = nextToReview(state, o, true);
    expect(tried.reg.stage).toBe("form");
    expect(tried.reg.showErrors).toBe(true);
    expect(startSubmit(tried.reg)).toBeNull();
  });

  it("退货验收一格空着算 0", () => {
    const o = order("committed", { readyAt: READY_AT });
    const state = nextOf(o, "return_received", counter(), both(setLine(2, { sellable: "1" }), docId("RT1")));
    expect(nextBody(state, o).payload).toEqual({
      lines: [{ platform_line_id: "2", sellable_quantity: 1, unsellable_quantity: 0 }],
      return_id: "RT1",
    });
  });

  it("已确认的取消只填一格：另一格标出错误", () => {
    const o = order("committed", { readyAt: READY_AT });
    const state = nextOf(o, "cancelled", counter(), both(setLine(1, { quantity: "1" }), docId("RF1")));
    const errors = nextErrors(state, o, true);
    expect(errors.document.lines[0]?.cancelledTotal).toEqual(QUANTITY_FORMAT);
    expect(errors.document.lines[1]?.cancelledTotal).toBeNull();
    expect(prepareNext(state, o, true).kind).toBe("invalid");
  });

  it("件数超过这一行的件数：交运、累计已取消、退货两格相加都标出来", () => {
    const o = order("committed", { readyAt: READY_AT });
    const withDoc = docId("X1");
    const shipped = nextOf(o, "shipped", counter(), both(setLine(1, { quantity: "3" }), withDoc));
    expect(nextErrors(shipped, o, true).document.lines[0]?.quantity).toEqual(overLineText(2));
    expect(prepareNext(shipped, o, true).kind).toBe("invalid");

    const cancelled = nextOf(o, "cancelled", counter(), both(setLine(2, { quantity: "1", cancelledTotal: "2" }), withDoc));
    expect(nextErrors(cancelled, o, true).document.lines[1]?.cancelledTotal).toEqual(overLineText(1));

    const returned = nextOf(o, "return_received", counter(), both(setLine(1, { sellable: "2", unsellable: "1" }), withDoc));
    const errors = nextErrors(returned, o, true).document.lines[0];
    expect(errors?.sellable).toEqual(returnOverLineText(2));
    expect(errors?.unsellable).toEqual(returnOverLineText(2));

    const unpaid = order("unpaid");
    const some = nextOf(unpaid, "cancelled", counter(), (d) => ({
      ...d,
      doc: { ...updateDocLine(d.doc, 1, { cancelledTotal: "3" }), cancelScope: "some" },
    }));
    expect(nextErrors(some, unpaid, true).document.lines[0]?.cancelledTotal).toEqual(overLineText(2));
  });

  it("未付款的整张单取消：没有行", () => {
    const o = order("unpaid");
    const state = nextOf(o, "cancelled", counter());
    expect(nextBody(state, o)).toEqual({ channel_id: SHOPEE, platform_order_id: ORDER_NO, action: "cancelled", payload: {} });
  });

  it("待处理的只取消几件：只有累计已取消", () => {
    const o = order("held");
    const state = nextOf(o, "cancelled", counter(), (d) => ({
      ...d,
      doc: { ...updateDocLine(d.doc, 2, { cancelledTotal: "1" }), cancelScope: "some" },
    }));
    expect(nextBody(state, o).payload).toEqual({ lines: [{ platform_line_id: "2", cancelled_total: 1 }] });
  });

  it("已确认的取消：带退款 ID，这次取消与累计已取消", () => {
    const o = order("committed", { readyAt: READY_AT });
    const state = nextOf(o, "cancelled", counter(), both(setLine(1, { quantity: "1", cancelledTotal: "1" }), docId("RF1")));
    expect(nextBody(state, o).payload).toEqual({
      lines: [{ platform_line_id: "1", quantity: 1, cancelled_total: 1 }],
      refund_id: "RF1",
    });
  });

  it("待发货：没有行", () => {
    const o = order("unpaid");
    const state = nextOf(o, "ready_to_ship", counter());
    expect(nextBody(state, o).payload).toEqual({});
  });

  it("提交时订单已经变了、回答是 ignored 的：照成功处理，提示写之前已经做过", () => {
    const o = order("committed", { readyAt: READY_AT });
    const body = nextBody(nextOf(o, "shipped", counter(), both(setLine(1, { quantity: "1" }), docId("PKG1"))), o);
    const data = {
      event_row_id: "evt_1",
      result: "ignored",
      result_code: null,
      platform_order: { platform_order_row_id: ROW_ID, stage: "cancelled" },
    };
    const done = registerSuccess(success(data), body);
    expect(done?.kind).toBe("order");
    if (done?.kind === "order") expect(done.notice.title.zh).toBe("这一步之前已经做过，没有再改一遍");
  });

  it("离开前要不要问：带出的行与选的动作不算填了", () => {
    const o = order("committed", { readyAt: READY_AT });
    const fresh = nextOf(o, "shipped", counter());
    expect(nextLeaveAsk(fresh, false)).toBeNull();
    const filled = nextOf(o, "shipped", counter(), setLine(1, { quantity: "1" }));
    expect(nextLeaveAsk(filled, false)).toBe("draft");
    expect(nextLeaveAsk(filled, true)).toBeNull();
  });
});

describe("登记下一步：422 按这张表单归类", () => {
  const o = order("committed", { readyAt: READY_AT });

  /** 只填第 2 行的交运，进复核、发出去。 */
  function sentNext(ids: IdSource): NextState {
    const state = nextToReview(nextOf(o, "shipped", ids, both(setLine(2, { quantity: "1" }), docId("PKG1"))), o, true);
    expect(state.reg.stage).toBe("review");
    return { ...state, reg: sent(state.reg) };
  }

  function invalid(details: unknown) {
    const answer = business(422, "INVALID_REQUEST", details);
    if (answer.kind !== "business") throw new Error("样例应当是被拒");
    return answer.error;
  }

  it("payload.lines[i] 按正文里填了的行换回带出的那一行", () => {
    const back = answeredNext(sentNext(counter()), business(422, "INVALID_REQUEST", { field: "payload.lines[0].quantity" }), counter());
    expect(back.reg.stage).toBe("form");
    expect(back.reg.formProblem).toEqual({ kind: "line", index: 1, cell: "quantity", text: QUANTITY_FORMAT, requestId: "req_b" });
    const shown = shownNextDocumentErrors(back, nextErrors(back, o, true));
    expect(shown?.lines[0]?.quantity).toBeNull();
    expect(shown?.lines[1]?.quantity).toEqual(QUANTITY_FORMAT);
  });

  it("改了表单：标在行上的那一处清掉", () => {
    const ids = counter();
    const back = answeredNext(sentNext(ids), business(422, "INVALID_REQUEST", { field: "payload.lines[0].quantity" }), ids);
    const edited = editNext(back, setLine(2, { quantity: "2" }), ids);
    expect(edited.reg.formProblem).toBeNull();
  });

  it("表单没有的一格（平台、订单号、平台行 ID、这一步不填的件数、多出来的行、认不得的）：订单刚有变化", () => {
    const draft = sentNext(counter()).reg.draft;
    for (const field of [
      "channel_id",
      "platform_order_id",
      "payload",
      "lines",
      "action",
      "payload.lines[0].platform_line_id",
      "payload.lines[0].cancelled_total",
      "payload.lines[1].quantity",
      "something_else",
    ]) {
      expect(nextFieldProblem(invalid({ field }), draft, "req_b")).toEqual({ kind: "mismatch", requestId: "req_b" });
    }
    const back = answeredNext(sentNext(counter()), business(422, "INVALID_REQUEST", { field: "platform_order_id" }), counter());
    expect(back.reg.stage).toBe("form");
    expect(back.reg.formProblem?.kind).toBe("mismatch");
  });

  it("单据 ID：表单有那一格标在那一格，没有那一格是订单刚有变化", () => {
    const draft = sentNext(counter()).reg.draft;
    expect(nextFieldProblem(invalid({ field: "package_id" }), draft, "req_b")).toEqual({
      kind: "field",
      field: "documentId",
      text: documentIdRequired("shipped", false),
      requestId: "req_b",
    });
    expect(nextFieldProblem(invalid({ field: "refund_id" }), draft, "req_b")).toEqual({ kind: "mismatch", requestId: "req_b" });
  });

  it("入口已停用与没有 details.field 的留在复核页，照那里的文字写", () => {
    const stopped = answeredNext(sentNext(counter()), business(422, "INVALID_REQUEST", { channel_id: SHOPEE }), counter());
    expect(stopped.reg.stage).toBe("review");
    expect(stopped.reg.formProblem).toBeNull();
    expect(stopped.reg.rejection?.title).toEqual(CHANNEL_INACTIVE_TEXT);
    const draft = sentNext(counter()).reg.draft;
    expect(nextFieldProblem(invalid({ errors: [] }), draft, "req_b")).toBeNull();
  });
});
