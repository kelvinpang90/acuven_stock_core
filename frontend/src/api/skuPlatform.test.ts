import { describe, expect, it } from "vitest";

import { errorText } from "../lib/errorText";
import type { Answer } from "../lib/request";
import type { IdSource } from "../lib/submission";
import {
  AWAITING_BADGE,
  CLEAR_REVIEW_HOLD_PATH,
  CONFIRMED_BADGE,
  CONFIRM_MANUAL_QUOTA_PATH,
  NOT_CONNECTED,
  NOT_MANUAL_TITLE,
  NOT_ON_HOLD_DETAIL,
  NOT_ON_HOLD_TITLE,
  NO_ALLOCATION_TITLE,
  NO_PLATFORM_OPS,
  RELEASED_TITLE,
  REVIEW_BADGE,
  REVIEW_CHANGED_TITLE,
  abandonOp,
  buildConfirmBody,
  buildReleaseBody,
  cardView,
  channelOps,
  closeRelease,
  editQuantity,
  editReason,
  exceedsDetail,
  exceedsTitle,
  holdText,
  opAnswered,
  opBusy,
  opNotice,
  openChannelOps,
  openRelease,
  platformAnsweredText,
  platformOpPath,
  platformOpsLocked,
  publishResultText,
  quantityError,
  quantityInput,
  quantityProblem,
  readDiffers,
  readQuantity,
  releaseDialogText,
  releaseReasonError,
  resendOp,
  retryOp,
  reviewChangedDetail,
  startConfirm,
  startRelease,
  withChannelOps,
  type ChannelOps,
  type ConfirmRequest,
  type OpStart,
  type ReleaseRequest,
  type SentOp,
} from "./skuPlatform";
import type { ChannelCell, ChannelColumn, LastPublish, LastRead } from "./stock";

// --- 样例 ---

const SKU_ID = "sku_DEMO-TEE-BLK-M";
const SHOPEE = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E1";
const TIKTOK = "chn_01JFZ8M3Q7K2V9T4X6B0C5D1E2";
// 服务端原文带微秒：原样带回，不经过格式化。
const SINCE = "2026-12-30T00:32:10.123456Z";
const SHOPEE_NAME = { zh: "Shopee", en: "Shopee" };
const TIKTOK_NAME = { zh: "TikTok Shop", en: "TikTok Shop" };

function column(mode: string | null, platform = "shopee", channelId = SHOPEE): ChannelColumn {
  return { channelId, platform, mode };
}

function cell(extra: Partial<ChannelCell> = {}): ChannelCell {
  return {
    channelId: SHOPEE,
    quota: 8,
    pending: 0,
    channelStatus: "active",
    reviewHold: false,
    reviewSince: null,
    manualConfirmedQuota: null,
    manualConfirmedAt: null,
    lastPublish: null,
    lastRead: null,
    awaiting: false,
    ...extra,
  };
}

function publish(extra: Partial<LastPublish> = {}): LastPublish {
  return {
    targetQuantity: 4,
    platformQuantity: 4,
    result: "confirmed",
    errorCode: null,
    publishedAt: "2026-12-30T00:31:05.000000Z",
    ...extra,
  };
}

function read(extra: Partial<LastRead> = {}): LastRead {
  return { platformQuantity: 7, targetQuantity: 4, result: "mismatched", readAt: "2026-12-30T00:32:10.000000Z", ...extra };
}

const CONFIRM: ConfirmRequest = { channelId: SHOPEE, skuId: SKU_ID, quota: 8, name: SHOPEE_NAME };
const RELEASE: ReleaseRequest = {
  channelId: TIKTOK,
  skuId: SKU_ID,
  reviewSince: SINCE,
  name: TIKTOK_NAME,
  quota: 4,
  resumes: true,
  readQuantity: 7,
};

function counterIds(): IdSource {
  let n = 0;
  return {
    key: () => {
      n += 1;
      return `adm:KEY${String(n)}`;
    },
    ref: () => "unused",
  };
}

function business(code: string, details: unknown = null, status = 409): Answer {
  return {
    kind: "business",
    status,
    error: { code, message: "rejected", retryable: false, details },
    requestId: "req_b",
    replayed: false,
  };
}

function conflict(details: unknown): Answer {
  return business("STATE_CONFLICT", details);
}

function success(replayed = false): Answer {
  return { kind: "success", status: 200, data: {}, requestId: "req_s", replayed };
}

const UNKNOWN: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };
const NOT_APPLIED: Answer = {
  kind: "notApplied",
  status: 503,
  code: "UNAVAILABLE",
  error: null,
  requestId: "req_n",
  retryAfterSeconds: null,
};

function sent(start: OpStart): { state: ChannelOps; sent: SentOp } {
  if (start.kind !== "send") throw new Error(`没有发出：${start.kind}`);
  return start;
}

const CONFIRM_SENT: SentOp = {
  action: "confirm",
  name: SHOPEE_NAME,
  body: { channel_id: SHOPEE, sku_id: SKU_ID, manual_confirmed_quota: 8 },
};
const RELEASE_SENT: SentOp = {
  action: "release",
  name: TIKTOK_NAME,
  body: { channel_id: TIKTOK, sku_id: SKU_ID, expected_review_since: SINCE, reason: "查过了" },
};

// --- 最近写过去与最近读到 ---

describe("publishResultText", () => {
  it("五种结果各有中英文字与颜色", () => {
    expect(publishResultText("confirmed", null)).toEqual({ tone: "success", text: { zh: "写成了", en: "Sent" } });
    expect(publishResultText("failed", null)).toEqual({ tone: "error", text: { zh: "没写成", en: "Not sent" } });
    expect(publishResultText("unknown", null)).toEqual({
      tone: "warning",
      text: { zh: "不知道写成没有", en: "Unknown" },
    });
    expect(publishResultText("unsupported", null)).toEqual({
      tone: "warning",
      text: { zh: "平台不支持", en: "Not supported" },
    });
    expect(publishResultText("platform_controlled", null)).toEqual({
      tone: "info",
      text: { zh: "平台自己管", en: "Platform-managed" },
    });
  });

  it("failed 附平台的错误码；别的结果不附", () => {
    expect(publishResultText("failed", "error_param")).toEqual({
      tone: "error",
      text: { zh: "没写成 error_param", en: "Not sent error_param" },
    });
    expect(publishResultText("confirmed", "x").text).toEqual({ zh: "写成了", en: "Sent" });
  });

  it("认不得的照原文", () => {
    expect(publishResultText("queued", null)).toEqual({ tone: "neutral", text: { zh: "queued", en: "queued" } });
    expect(publishResultText("toString", null).text).toEqual({ zh: "toString", en: "toString" });
  });

  it("平台回答的数中英各一份", () => {
    expect(platformAnsweredText(3)).toEqual({ zh: "平台回答 3", en: "Platform reported 3" });
  });
});

describe("readQuantity 与 readDiffers", () => {
  it("与页面上现在的配额比，不用读回里的 target_quantity", () => {
    expect(readDiffers(read({ platformQuantity: 7, targetQuantity: 7 }), 4)).toBe(true);
    expect(readDiffers(read({ platformQuantity: 4, targetQuantity: 7 }), 4)).toBe(false);
  });

  it("没有记录、或有记录而数为空：没读到数，不比", () => {
    expect(readQuantity(null)).toBeNull();
    expect(readQuantity(read({ platformQuantity: null }))).toBeNull();
    expect(readDiffers(null, 4)).toBe(false);
    expect(readDiffers(read({ platformQuantity: null }), 4)).toBe(false);
  });
});

// --- 每种情形显示什么、给哪个按钮 ---

describe("cardView", () => {
  it("人工待生效：配额、上次确认，标待生效，给确认已生效，不给解除", () => {
    const view = cardView(
      column("manual"),
      cell({ quota: 8, manualConfirmedQuota: 6, manualConfirmedAt: "2026-12-29T10:20:31Z", awaiting: true }),
      SKU_ID,
    );
    expect(view.mode).toEqual({ zh: "人工模式", en: "Manual mode" });
    expect(view.badges).toEqual([AWAITING_BADGE]);
    expect(view.body).toEqual({ kind: "manual", confirmedQuantity: 6, confirmedAt: "2026-12-29T10:20:31Z" });
    expect(view.confirm).toEqual(CONFIRM);
    expect(view.hold).toBeNull();
    expect(view.release).toBeNull();
  });

  it("人工已确认：标已生效，没有提示与按钮", () => {
    const view = cardView(
      column("manual"),
      cell({ quota: 8, manualConfirmedQuota: 8, manualConfirmedAt: "2026-12-30T01:20:15Z" }),
      SKU_ID,
    );
    expect(view.badges).toEqual([CONFIRMED_BADGE]);
    expect(view.confirm).toBeNull();
    expect(view.release).toBeNull();
  });

  it("人工模式、从没确认过而配额为 0：不待生效也不标已生效，上次确认为空", () => {
    const view = cardView(column("manual"), cell({ quota: 0 }), SKU_ID);
    expect(view.badges).toEqual([]);
    expect(view.body).toEqual({ kind: "manual", confirmedQuantity: null, confirmedAt: null });
    expect(view.confirm).toBeNull();
  });

  it("自动正常：最近写过去与最近读到，不标、不给按钮", () => {
    const view = cardView(
      column("auto", "tiktok_shop", TIKTOK),
      cell({ channelId: TIKTOK, quota: 4, lastPublish: publish(), lastRead: read({ platformQuantity: 4 }) }),
      SKU_ID,
    );
    expect(view.mode).toEqual({ zh: "自动模式", en: "Automatic mode" });
    expect(view.badges).toEqual([]);
    expect(view.body).toEqual({
      kind: "auto",
      publish: {
        target: 4,
        at: "2026-12-30T00:31:05.000000Z",
        result: { tone: "success", text: { zh: "写成了", en: "Sent" } },
        answered: null,
      },
      read: { quantity: 4, at: "2026-12-30T00:32:10.000000Z", differs: false },
    });
    expect(view.confirm).toBeNull();
    expect(view.hold).toBeNull();
    expect(view.release).toBeNull();
  });

  it("平台回答的数与目标数不等时另写；相等或为空不写", () => {
    const answered = (platformQuantity: number | null) => {
      const body = cardView(column("auto"), cell({ lastPublish: publish({ platformQuantity }) }), SKU_ID).body;
      return body.kind === "auto" ? body.publish?.answered : "wrong";
    };
    expect(answered(3)).toBe(3);
    expect(answered(4)).toBeNull();
    expect(answered(null)).toBeNull();
  });

  it("自动待核对：读到的数和配额不一样，标待核对，给解除（会恢复写入，带读到的数）", () => {
    const view = cardView(
      column("auto", "tiktok_shop", TIKTOK),
      cell({ channelId: TIKTOK, quota: 4, reviewHold: true, reviewSince: SINCE, lastPublish: publish(), lastRead: read() }),
      SKU_ID,
    );
    expect(view.badges).toEqual([REVIEW_BADGE]);
    expect(view.body.kind === "auto" && view.body.read).toEqual({
      quantity: 7,
      at: "2026-12-30T00:32:10.000000Z",
      differs: true,
    });
    expect(view.hold).toEqual(holdText(TIKTOK_NAME, SINCE));
    expect(view.release).toEqual(RELEASE);
  });

  it("人工待核对：同样给解除，只是不写会恢复写入", () => {
    const view = cardView(
      column("manual"),
      cell({ quota: 8, manualConfirmedQuota: 8, reviewHold: true, reviewSince: SINCE }),
      SKU_ID,
    );
    expect(view.badges).toEqual([CONFIRMED_BADGE, REVIEW_BADGE]);
    expect(view.release).toMatchObject({ resumes: false, readQuantity: null, reviewSince: SINCE });
    expect(view.confirm).toBeNull();
  });

  it("connection_mode 为空：写还没有连接，不给任何按钮", () => {
    const view = cardView(
      column(null),
      cell({ quota: 5, manualConfirmedQuota: 1, reviewHold: true, reviewSince: SINCE }),
      SKU_ID,
    );
    expect(view.mode).toEqual(NOT_CONNECTED);
    expect(view.body).toEqual({ kind: "none" });
    expect(view.confirm).toBeNull();
    expect(view.hold).toBeNull();
    expect(view.release).toBeNull();
    expect(view.badges).toEqual([REVIEW_BADGE]);
  });

  it("没写过没读过：两格都为空（写减号与还没写过、还没读过），不标", () => {
    const view = cardView(column("auto", "tiktok_shop", TIKTOK), cell({ channelId: TIKTOK, quota: 4 }), SKU_ID);
    expect(view.body).toEqual({ kind: "auto", publish: null, read: null });
    expect(view.badges).toEqual([]);
  });

  it("读回有记录而数为空：写减号，不比、不标", () => {
    const view = cardView(column("auto"), cell({ quota: 4, lastRead: read({ platformQuantity: null }) }), SKU_ID);
    expect(view.body.kind === "auto" && view.body.read).toEqual({
      quantity: null,
      at: "2026-12-30T00:32:10.000000Z",
      differs: false,
    });
    expect(view.release).toBeNull();
  });

  it("待核对的说明写从什么时候起（UTC+8），中英各一份", () => {
    expect(holdText(TIKTOK_NAME, SINCE)).toEqual({
      zh: "2026-12-30 08:32:10（UTC+8）起，不再往 TikTok Shop 写这个 SKU。查清楚再解除。",
      en: "Updates of this SKU to TikTok Shop stopped at 2026-12-30 08:32:10 (UTC+8). Find the cause before you release it.",
    });
  });
});

// --- 两种正文 ---

describe("buildConfirmBody", () => {
  it("确认的数是 0 到配额的整数，正文三个键", () => {
    expect(buildConfirmBody(CONFIRM, " 8 ")).toEqual({
      kind: "ready",
      body: { channel_id: SHOPEE, sku_id: SKU_ID, manual_confirmed_quota: 8 },
    });
    expect(buildConfirmBody(CONFIRM, "0")).toEqual({
      kind: "ready",
      body: { channel_id: SHOPEE, sku_id: SKU_ID, manual_confirmed_quota: 0 },
    });
  });

  it("超过配额、不是整数、负数、空的都不发", () => {
    expect(buildConfirmBody(CONFIRM, "9")).toEqual({ kind: "invalid", problem: "exceeds" });
    expect(buildConfirmBody(CONFIRM, "1.5")).toEqual({ kind: "invalid", problem: "format" });
    expect(buildConfirmBody(CONFIRM, "-1")).toEqual({ kind: "invalid", problem: "format" });
    expect(buildConfirmBody(CONFIRM, "")).toEqual({ kind: "invalid", problem: "format" });
    expect(quantityProblem("8", 8)).toBeNull();
  });
});

describe("buildReleaseBody", () => {
  it("expected_review_since 原样带回服务端给的文本，原因去首尾空白", () => {
    expect(buildReleaseBody(RELEASE, "  卖家后台改过，已核对  ")).toEqual({
      kind: "ready",
      body: { channel_id: TIKTOK, sku_id: SKU_ID, expected_review_since: SINCE, reason: "卖家后台改过，已核对" },
    });
  });

  it("原因不合格不发", () => {
    expect(buildReleaseBody(RELEASE, "  ")).toEqual({ kind: "invalid", problem: "required" });
    expect(buildReleaseBody(RELEASE, "a\tb")).toEqual({ kind: "invalid", problem: "control" });
    expect(buildReleaseBody(RELEASE, "x".repeat(501))).toEqual({ kind: "invalid", problem: "tooLong" });
  });
});

describe("releaseDialogText", () => {
  it("自动模式：恢复写入，那边的数会被改成现在的配额；有读到的数时写出", () => {
    expect(releaseDialogText(RELEASE).body).toEqual({
      zh: "解除之后，恢复往 TikTok Shop 写这个 SKU，那边的 7 会被改成 4。先去卖家后台看清楚，为什么是 7。",
      en: "Updates of this SKU to TikTok Shop resume, and the 7 there becomes 4. First check in Seller Centre why it is 7.",
    });
    expect(releaseDialogText({ ...RELEASE, readQuantity: null }).body.zh).toContain("那边的数会被改成 4");
    expect(releaseDialogText(RELEASE).title).toEqual({
      zh: "解除 TikTok Shop 的待核对？",
      en: "Release the hold on TikTok Shop?",
    });
  });

  it("人工模式：不写会恢复写入", () => {
    const text = releaseDialogText({ ...RELEASE, name: SHOPEE_NAME, resumes: false });
    expect(text.body.zh).not.toContain("恢复");
    expect(text.body.en).not.toContain("resume");
  });
});

// --- 回答的归类 ---

describe("opNotice", () => {
  it("确认成功：已记下哪个平台、卖家后台是多少；带重放标记的另写", () => {
    expect(opNotice(success(), CONFIRM_SENT)).toEqual({
      tone: "success",
      title: { zh: "已记下：Shopee 卖家后台是 8", en: "Saved: Shopee Seller Centre shows 8" },
      detail: null,
      requestId: null,
      replayed: false,
    });
    expect(opNotice(success(true), CONFIRM_SENT)?.replayed).toBe(true);
    expect(opNotice(success(), RELEASE_SENT)?.title).toEqual(RELEASED_TITLE);
  });

  it("exceeds_quota：配额刚被改成多少，这次没有记下", () => {
    const shown = opNotice(conflict({ reason: "exceeds_quota", quota: 6 }), CONFIRM_SENT);
    expect(shown?.tone).toBe("warning");
    expect(shown?.title).toEqual({
      zh: "配额刚被改成 6，这次没有记下",
      en: "The quota was just changed to 6. This was not saved",
    });
    expect(shown?.detail).toEqual({ zh: "先去卖家后台把库存改成 6，再确认。", en: "Set the stock to 6 in Seller Centre, then confirm." });
    expect(opNotice(conflict({ reason: "exceeds_quota" }), CONFIRM_SENT)?.title).toEqual(exceedsTitle(null));
    expect(exceedsDetail(null).en).toBe("The page has been reloaded.");
  });

  it("not_manual 与 no_allocation 各有中英文字", () => {
    expect(opNotice(conflict({ reason: "not_manual" }), CONFIRM_SENT)?.title).toEqual(NOT_MANUAL_TITLE);
    expect(NOT_MANUAL_TITLE.zh).toContain("不是人工模式");
    expect(NOT_MANUAL_TITLE.en).toContain("not in manual mode");
    expect(opNotice(conflict({ reason: "no_allocation" }), CONFIRM_SENT)?.title).toEqual(NO_ALLOCATION_TITLE);
    expect(NO_ALLOCATION_TITLE.zh).toContain("还没有分过配额");
    expect(NO_ALLOCATION_TITLE.en).toContain("No quota has been allocated");
  });

  it("review_changed：刚刚又对不上了一次与新的时间", () => {
    const shown = opNotice(conflict({ reason: "review_changed", review_since: "2026-12-30T01:47:20.000000Z" }), RELEASE_SENT);
    expect(shown?.title).toEqual(REVIEW_CHANGED_TITLE);
    expect(shown?.detail).toEqual({
      zh: "新的时间是 2026-12-30 09:47:20（UTC+8）。页面已重新读取，看过新的数再解除。",
      en: "The new time is 2026-12-30 09:47:20 (UTC+8). The page has been reloaded. Check the new numbers before releasing.",
    });
    expect(reviewChangedDetail(null).zh).toBe("页面已重新读取，看过新的数再解除。");
  });

  it("not_on_hold：已经不是待核对了", () => {
    const shown = opNotice(conflict({ reason: "not_on_hold" }), RELEASE_SENT);
    expect(shown).toMatchObject({ tone: "info", title: NOT_ON_HOLD_TITLE, detail: NOT_ON_HOLD_DETAIL });
  });

  it("别的操作的原因、别的码照 errorText；422 附原文；结果未知为 null", () => {
    expect(opNotice(conflict({ reason: "not_on_hold" }), CONFIRM_SENT)?.title).toEqual(errorText("STATE_CONFLICT"));
    expect(opNotice(business("NOT_FOUND", null, 404), CONFIRM_SENT)?.title).toEqual(errorText("NOT_FOUND"));
    const invalid = opNotice(business("INVALID_REQUEST", { field: "sku_id" }, 422), CONFIRM_SENT);
    expect(invalid?.detail).toEqual({ zh: 'rejected {"field":"sku_id"}', en: 'rejected {"field":"sku_id"}' });
    expect(opNotice(NOT_APPLIED, CONFIRM_SENT)?.title).toEqual(errorText("UNAVAILABLE"));
    expect(opNotice(UNKNOWN, CONFIRM_SENT)).toBeNull();
  });
});

// --- 提交的状态 ---

describe("确认已生效的提交", () => {
  it("数缺省是现在的配额；没动过的跟着重读后的配额", () => {
    const state = openChannelOps(counterIds());
    expect(quantityInput(state, 8)).toBe("8");
    expect(quantityInput(state, 6)).toBe("6");
    const typed = editQuantity(state, "5", counterIds());
    expect(quantityInput(typed, 6)).toBe("5");
  });

  it("超过配额随时标出；格式不对点过确认才标", () => {
    const ids = counterIds();
    const over = editQuantity(openChannelOps(ids), "9", ids);
    expect(quantityError(over, 8)).toEqual({ zh: "不能比配额 8 多", en: "Cannot be more than the quota of 8" });
    const bad = editQuantity(openChannelOps(ids), "x", ids);
    expect(quantityError(bad, 8)).toBeNull();
    const start = startConfirm(bad, CONFIRM, ids);
    expect(start.kind).toBe("invalid");
    if (start.kind === "invalid") expect(quantityError(start.state, 8)?.zh).toBe("要是 0 到 8 的整数");
  });

  it("发出、成功：重读，数回到跟着配额，换新键", () => {
    const ids = counterIds();
    const typed = editQuantity(openChannelOps(ids), "8", ids);
    const go = sent(startConfirm(typed, CONFIRM, ids));
    expect(go.sent).toEqual(CONFIRM_SENT);
    expect(opBusy(go.state)).toBe(true);
    const done = opAnswered(go.state, success(), ids);
    expect(done.reread).toBe(true);
    expect(done.state.quantity).toBeNull();
    expect(done.state.notice?.tone).toBe("success");
    expect(done.state.submission.key).not.toBe(go.state.submission.key);
  });

  it("exceeds_quota、not_manual、no_allocation 都重读；填的数留着", () => {
    for (const reason of ["exceeds_quota", "not_manual", "no_allocation"]) {
      const ids = counterIds();
      const go = sent(startConfirm(editQuantity(openChannelOps(ids), "7", ids), CONFIRM, ids));
      const done = opAnswered(go.state, conflict({ reason, quota: 6 }), ids);
      expect(done.reread).toBe(true);
      expect(done.state.quantity).toBe("7");
      expect(done.state.sent).toBeNull();
    }
  });

  it("别的业务结果不重读", () => {
    const ids = counterIds();
    const go = sent(startConfirm(openChannelOps(ids), CONFIRM, ids));
    expect(opAnswered(go.state, business("NOT_FOUND", null, 404), ids).reread).toBe(false);
  });

  it("结果未知：锁住，用同一提交重试原样重发；放弃后填的还在、解锁", () => {
    const ids = counterIds();
    const go = sent(startConfirm(editQuantity(openChannelOps(ids), "6", ids), CONFIRM, ids));
    const unknown = opAnswered(go.state, UNKNOWN, ids).state;
    expect(platformOpsLocked(withChannelOps(NO_PLATFORM_OPS, SHOPEE, unknown))).toBe(true);
    expect(editQuantity(unknown, "1", ids)).toBe(unknown);
    // 结果未知时点确认不会按表单重拼。
    expect(startConfirm(unknown, { ...CONFIRM, quota: 3 }, ids).kind).toBe("send");
    const retry = sent(retryOp(unknown));
    expect(retry.sent).toBe(go.sent);
    expect(retry.state.submission.key).toBe(go.state.submission.key);

    const dropped = abandonOp(unknown, ids);
    expect(dropped.quantity).toBe("6");
    expect(dropped.submission.phase).toBe("editing");
    expect(dropped.submission.key).not.toBe(go.state.submission.key);
    expect(platformOpsLocked(withChannelOps(NO_PLATFORM_OPS, SHOPEE, dropped))).toBe(false);
  });

  it("确定未生效后没改过：同键重发；改过：换新键、按新数拼", () => {
    const ids = counterIds();
    const go = sent(startConfirm(openChannelOps(ids), CONFIRM, ids));
    const failed = opAnswered(go.state, NOT_APPLIED, ids).state;
    const again = sent(startConfirm(failed, CONFIRM, ids));
    expect(again.state.submission.key).toBe(go.state.submission.key);

    const changed = editQuantity(failed, "5", ids);
    expect(changed.submission.key).not.toBe(go.state.submission.key);
    expect(sent(startConfirm(changed, CONFIRM, ids)).sent.body).toMatchObject({ manual_confirmed_quota: 5 });
  });

  it("等着同键重发时同一个键", () => {
    const ids = counterIds();
    const go = sent(startConfirm(openChannelOps(ids), CONFIRM, ids));
    const inProgress: Answer = {
      kind: "inProgress",
      status: 409,
      error: { code: "REQUEST_IN_PROGRESS", message: "", retryable: true, details: null },
      requestId: null,
      retryAfterSeconds: 1,
    };
    const waiting = opAnswered(go.state, inProgress, ids);
    expect(waiting.reread).toBe(false);
    expect(waiting.state.submission.phase).toBe("waiting");
    expect(resendOp(waiting.state).submission.key).toBe(go.state.submission.key);
  });
});

describe("解除待核对的提交", () => {
  it("原因不合格：标出来、不发；改对就消失", () => {
    const ids = counterIds();
    const opened = openRelease(openChannelOps(ids), ids);
    expect(opened.dialogOpen).toBe(true);
    const start = startRelease(opened, RELEASE, ids);
    expect(start.kind).toBe("invalid");
    if (start.kind !== "invalid") return;
    expect(releaseReasonError(start.state)).toEqual({ zh: "请填原因", en: "Enter a reason." });
    expect(releaseReasonError(editReason(start.state, "查过了", ids))).toBeNull();
  });

  it("成功：关对话框、清原因、重读；review_changed 与 not_on_hold 都重读、原因留着", () => {
    const ids = counterIds();
    const filled = editReason(openRelease(openChannelOps(ids), ids), "查过了", ids);
    const go = sent(startRelease(filled, RELEASE, ids));
    expect(go.sent).toEqual(RELEASE_SENT);
    expect(closeRelease(go.state)).toBe(go.state);
    const done = opAnswered(go.state, success(), ids);
    expect(done).toMatchObject({ reread: true, state: { reason: "", dialogOpen: false } });

    for (const details of [{ reason: "review_changed", review_since: SINCE }, { reason: "not_on_hold" }]) {
      const again = sent(startRelease(filled, RELEASE, ids));
      const rejected = opAnswered(again.state, conflict(details), ids);
      expect(rejected).toMatchObject({ reread: true, state: { reason: "查过了", dialogOpen: false } });
    }
  });

  it("确认与解除换着做：发出过的键换新", () => {
    const ids = counterIds();
    const go = sent(startConfirm(openChannelOps(ids), CONFIRM, ids));
    const failed = opAnswered(go.state, NOT_APPLIED, ids).state;
    const switched = openRelease(failed, ids);
    expect(switched.action).toBe("release");
    expect(switched.sent).toBeNull();
    expect(switched.submission.key).not.toBe(go.state.submission.key);
  });
});

describe("两个平台互不影响", () => {
  it("各自的状态按 channel_id；一个在路上不改另一个", () => {
    const ids = counterIds();
    const go = sent(startConfirm(openChannelOps(ids), CONFIRM, ids));
    const ops = withChannelOps(NO_PLATFORM_OPS, SHOPEE, go.state);
    expect(platformOpsLocked(ops)).toBe(true);
    const other = channelOps(ops, TIKTOK, ids);
    expect(opBusy(other)).toBe(false);
    expect(sent(startRelease(editReason(other, "查过了", ids), RELEASE, ids)).sent.action).toBe("release");
    expect(channelOps(ops, "toString", ids).submission.phase).toBe("editing");
  });

  it("路径按操作", () => {
    expect(platformOpPath("confirm")).toBe(CONFIRM_MANUAL_QUOTA_PATH);
    expect(platformOpPath("release")).toBe(CLEAR_REVIEW_HOLD_PATH);
    expect(CONFIRM_MANUAL_QUOTA_PATH).toBe("/api/v1/admin/channel-allocations/confirm-manual-quota");
    expect(CLEAR_REVIEW_HOLD_PATH).toBe("/api/v1/admin/channel-allocations/clear-review-hold");
  });
});
