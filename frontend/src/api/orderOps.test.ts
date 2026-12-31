import { describe, expect, it } from "vitest";

import type { Answer } from "../lib/request";
import type { IdSource } from "../lib/submission";
import {
  ALREADY_MARKED_NOTICE,
  CLEARED_TEXT,
  CLEAR_DIALOG,
  LINE_NOT_FOUND_NOTICE,
  NOT_COMMITTED_NOTICE,
  NO_ATTENTION_NOTICE,
  abandonOps,
  buildClearBody,
  buildMarkBody,
  busyTarget,
  canClearAttention,
  clearAttentionPath,
  closeOpsDialog,
  correctLocked,
  editOpsField,
  flagPanel,
  knownDiscrepancyPath,
  lineMark,
  markDialog,
  markableLines,
  markedText,
  noteProblemText,
  openOps,
  openOpsDialog,
  opsAfterReread,
  opsAnswered,
  opsBusy,
  opsFieldError,
  opsOutcome,
  opsUnknown,
  outcomeNotice,
  postOrderOp,
  resendOps,
  startOps,
  writesLocked,
  type OpsState,
  type OpsTarget,
} from "./orderOps";
import { readOrderDetail, type OrderDetail } from "./platformOrders";

// --- 小工具 ---

function counterIds(): IdSource {
  let n = 0;
  return {
    key: () => {
      n += 1;
      return `key-${String(n)}`;
    },
    ref: () => "ref",
  };
}

const ROW_ID = "01JFA2K7Q9M4X8C3V6B1N5D0ET";

function rawLine(id: string, knownDiscrepancy: boolean) {
  return {
    platform_line_id: id,
    platform_item_id: "173000482",
    platform_model_id: "-",
    sku_id: null,
    quantity: 1,
    cancelled_qty: 0,
    quota_taken: 1,
    quota_returned: 0,
    known_discrepancy: knownDiscrepancy,
  };
}

function rawOrder(stage: string, attention: string | null, lines: readonly [string, boolean][] = [["1", true], ["2", false]]) {
  return {
    platform_order_row_id: ROW_ID,
    channel_id: "01JFA2K7Q9M4X8C3V6B1N5D0EA",
    platform_order_id: "2612280H7J4N",
    order_ref: "tts:7495012388:2612280H7J4N",
    stage,
    attention,
    attention_code: null,
    ready_at: null,
    created_at: "2026-12-28T06:05:12.000000Z",
    updated_at: "2026-12-30T01:10:44.000000Z",
    lines: lines.map(([id, marked]) => rawLine(id, marked)),
    events: [],
  };
}

function orderOf(stage: string, attention: string | null, lines?: readonly [string, boolean][]): OrderDetail {
  const order = readOrderDetail(rawOrder(stage, attention, lines));
  if (order === null) throw new Error("bad fixture");
  return order;
}

function success(data: unknown, replayed = false): Answer {
  return { kind: "success", status: 200, data, requestId: "req_ok", replayed };
}

function business(code: string, details: unknown = null, status = 409): Answer {
  return {
    kind: "business",
    status,
    error: { code, message: "m", retryable: false, details },
    requestId: "req_b",
    replayed: false,
  };
}

const UNKNOWN: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };
const NOT_APPLIED: Answer = {
  kind: "notApplied",
  status: 503,
  code: "UNAVAILABLE",
  error: null,
  requestId: "req_na",
  retryAfterSeconds: null,
};
const IN_PROGRESS: Answer = {
  kind: "inProgress",
  status: 409,
  error: { code: "REQUEST_IN_PROGRESS", message: "m", retryable: true, details: null },
  requestId: null,
  retryAfterSeconds: 2,
};

const CLEAR: OpsTarget = { kind: "clear" };
const MARK_2: OpsTarget = { kind: "mark", lineId: "2" };

/** 打开对话框、填好内容、点确认之后在路上的状态。 */
function sending(target: OpsTarget, value = "照卖家后台核对过", ids: IdSource = counterIds()): OpsState {
  const filled = editOpsField(openOpsDialog(openOps(ids), target, ids), value, ids);
  const start = startOps(filled);
  if (start.kind !== "send") throw new Error("not sent");
  return start.state;
}

const STAGES = ["unpaid", "held", "committed", "cancelled"] as const;

// --- 给不给按钮 ---

describe("什么时候给清除标记", () => {
  it("四个阶段、有没有标记：只有已确认且有标记的给", () => {
    for (const stage of STAGES) {
      expect(canClearAttention(orderOf(stage, "cancel_exceeds_remaining"))).toBe(stage === "committed");
      expect(canClearAttention(orderOf(stage, null))).toBe(false);
    }
  });

  it("defect 照样给清除标记", () => {
    expect(canClearAttention(orderOf("committed", "defect"))).toBe(true);
  });

  it("上面一块：标记名称沿用 flagName，写核对经过、处理好了再清除；defect 写把订单号发给开发", () => {
    const panel = flagPanel(orderOf("committed", "cancel_exceeds_remaining"));
    expect(panel?.name).toEqual({ zh: "取消超过剩余件数", en: "Cancelled more than remaining" });
    expect(panel?.codes).toEqual(["cancel_exceeds_remaining"]);
    expect(panel?.next.zh).toBe("请照卖家后台核对下面的经过，处理好了再清除标记。");
    expect(panel?.next.en).toContain("clear the flag once it is dealt with");

    const defect = flagPanel(orderOf("committed", "defect"));
    expect(defect?.next).toEqual({ zh: "请把订单号发给开发。", en: "Send the order ID to the developer." });

    const coreRejected = flagPanel(orderOf("committed", "core_rejected"));
    expect(coreRejected?.name.zh).toBe("库存账没有接受");
  });

  it("别的阶段不给这一块", () => {
    for (const stage of ["unpaid", "held", "cancelled"]) {
      expect(flagPanel(orderOf(stage, "cancel_exceeds_remaining"))).toBeNull();
      expect(flagPanel(orderOf(stage, "cancel_exceeds_remaining"), true)).toBeNull();
    }
    expect(flagPanel(orderOf("committed", null), true)).toBeNull();
  });

  it("有能改正的事件：写先核对、点那一条的改正、都处理好了再清除；defect 照旧", () => {
    const panel = flagPanel(orderOf("committed", "cancel_exceeds_remaining"), true);
    expect(panel?.next).toEqual({
      zh: "先照卖家后台核对。平台给的数据不对的，点那一条的“改正”。都处理好了再清除标记。",
      en: "Check against the seller center first. If the platform sent wrong data, choose “Amend” on that entry. Clear the flag when everything is dealt with.",
    });
    expect(panel?.name).toEqual(flagPanel(orderOf("committed", "cancel_exceeds_remaining"))?.name);
    expect(flagPanel(orderOf("committed", "cancel_exceeds_remaining"), false)?.next.zh).toBe(
      "请照卖家后台核对下面的经过，处理好了再清除标记。",
    );
    expect(flagPanel(orderOf("committed", "defect"), true)?.next).toEqual({
      zh: "请把订单号发给开发。",
      en: "Send the order ID to the developer.",
    });
  });
});

describe("哪几行给记已知差异", () => {
  it("四个阶段、有没有标记：已确认的没记过的行给，记过的标已知差异", () => {
    for (const stage of STAGES) {
      for (const attention of ["cancel_exceeds_remaining", null]) {
        const order = orderOf(stage, attention);
        const [marked, unmarked] = order.lines;
        if (marked === undefined || unmarked === undefined) throw new Error("bad fixture");
        expect(lineMark(order, marked)).toBe("marked");
        expect(lineMark(order, unmarked)).toBe(stage === "committed" ? "markable" : "none");
        expect(markableLines(order)).toEqual(stage === "committed" ? ["2"] : []);
      }
    }
  });

  it("都记过的已确认单没有按钮", () => {
    expect(
      markableLines(
        orderOf("committed", null, [
          ["1", true],
          ["2", true],
        ]),
      ),
    ).toEqual([]);
  });
});

// --- 正文 ---

describe("正文", () => {
  it("清除标记：只有去首尾空白后的 reason", () => {
    expect(buildClearBody("  核对过了  ")).toEqual({ kind: "ready", body: { reason: "核对过了" } });
  });

  it("记已知差异：platform_line_id 与去首尾空白后的 note", () => {
    expect(buildMarkBody("2", "  录错了，已盘点对回 ")).toEqual({
      kind: "ready",
      body: { platform_line_id: "2", note: "录错了，已盘点对回" },
    });
  });

  it("规则同 reasonProblem：只有空白、太长、控制字符都不发", () => {
    expect(buildMarkBody("2", "   ")).toEqual({ kind: "invalid", problem: "required" });
    expect(buildMarkBody("2", "a".repeat(501))).toEqual({ kind: "invalid", problem: "tooLong" });
    expect(buildMarkBody("2", "a".repeat(500)).kind).toBe("ready");
    expect(buildMarkBody("2", "a\nb")).toEqual({ kind: "invalid", problem: "control" });
    expect(buildClearBody(" \t ")).toEqual({ kind: "invalid", problem: "required" });
  });

  it("说明只有空白：标在字段上，不发请求；文字写说明", () => {
    const ids = counterIds();
    const filled = editOpsField(openOpsDialog(openOps(ids), MARK_2, ids), "   ", ids);
    const start = startOps(filled);
    expect(start.kind).toBe("invalid");
    if (start.kind !== "invalid") return;
    expect(start.state.submission.phase).toBe("editing");
    expect(start.state.submission.keySent).toBe(false);
    expect(opsFieldError(start.state)).toEqual(noteProblemText("required"));
    expect(opsFieldError(start.state)?.zh).toBe("请填说明");
    // 改对了错误就消失。
    expect(opsFieldError(editOpsField(start.state, "录错了", ids))).toBeNull();
  });

  it("原因只有空白：写请填原因，不发请求", () => {
    const ids = counterIds();
    const start = startOps(editOpsField(openOpsDialog(openOps(ids), CLEAR, ids), "  ", ids));
    expect(start.kind).toBe("invalid");
    if (start.kind !== "invalid") return;
    expect(opsFieldError(start.state)?.zh).toBe("请填原因");
  });

  it("两个路径与发出的正文、提交键", async () => {
    expect(clearAttentionPath(ROW_ID)).toBe(`/api/v1/admin/platform-orders/${ROW_ID}/clear-attention`);
    expect(knownDiscrepancyPath(ROW_ID)).toBe(`/api/v1/admin/platform-orders/${ROW_ID}/known-discrepancies`);
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: rawOrder("committed", null), request_id: "r" }), { status: 200 }));
    };
    const options = { fetch: send as unknown as typeof fetch };
    await postOrderOp(ROW_ID, { kind: "clear", body: { reason: "核对过了" } }, "key-1", options);
    await postOrderOp(ROW_ID, { kind: "mark", body: { platform_line_id: "2", note: "录错了" } }, "key-2", options);
    expect(calls[0]?.url).toBe(clearAttentionPath(ROW_ID));
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe(JSON.stringify({ reason: "核对过了" }));
    expect((calls[0]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("key-1");
    expect(calls[1]?.url).toBe(knownDiscrepancyPath(ROW_ID));
    expect(calls[1]?.init.body).toBe(JSON.stringify({ platform_line_id: "2", note: "录错了" }));
    expect((calls[1]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("key-2");
  });
});

// --- 对话框的文字 ---

describe("对话框的文字", () => {
  it("清除标记写只去标记、不改库存、清除之后不能再改正", () => {
    expect(CLEAR_DIALOG.body.zh).toContain("不改库存");
    expect(CLEAR_DIALOG.body.zh).toContain("不能再改正");
    expect(CLEAR_DIALOG.body.en).toContain("Stock does not change");
    expect(CLEAR_DIALOG.body.en).toContain("can no longer be corrected");
    expect(CLEAR_DIALOG.label).toEqual({ zh: "原因", en: "Reason" });
  });

  it("记已知差异写明对账会跳过整张订单、不只这一行，记了不能撤，中英都有", () => {
    const text = markDialog("2");
    expect(text.title).toEqual({ zh: "给第 2 行记一条已知差异？", en: "Mark line 2 as a known discrepancy?" });
    expect(text.body.zh).toContain("对账会跳过这整张订单，不只这一行");
    expect(text.body.zh).toContain("记了不能撤");
    expect(text.body.en).toContain("Reconciliation will then skip this whole order, not just this line");
    expect(text.body.en).toContain("cannot be undone");
    expect(text.label).toEqual({ zh: "说明", en: "Details" });
    expect(text.hint.zh).toContain("不写顾客姓名、电话、地址");
  });
});

// --- 回答的归类 ---

describe("回答的归类", () => {
  it("成功：标记已清除、已记下第几行；带重放标记的另写", () => {
    expect(outcomeNotice(opsOutcome(CLEAR, success(null)))).toMatchObject({ tone: "success", title: CLEARED_TEXT, replayed: false });
    expect(outcomeNotice(opsOutcome(MARK_2, success(null, true)))).toMatchObject({
      tone: "success",
      title: { zh: "已记下第 2 行的已知差异", en: "Line 2 marked as a known discrepancy" },
      replayed: true,
    });
    expect(markedText("7").zh).toBe("已记下第 7 行的已知差异");
  });

  it("no_attention：中英文字，可能是别人刚清的", () => {
    const outcome = opsOutcome(CLEAR, business("STATE_CONFLICT", { reason: "no_attention" }));
    expect(outcome).toEqual({ kind: "noAttention" });
    expect(outcomeNotice(outcome)).toMatchObject({ tone: "info", ...NO_ATTENTION_NOTICE });
    expect(NO_ATTENTION_NOTICE.title).toEqual({ zh: "这张订单已经没有标记了", en: "This order no longer has a flag" });
    expect(NO_ATTENTION_NOTICE.detail.zh).toContain("可能是别人刚清的");
    expect(NO_ATTENTION_NOTICE.detail.en).toContain("Someone else may have just cleared it");
  });

  it("already_marked：这一行已经记过了，中英都有", () => {
    const outcome = opsOutcome(MARK_2, business("STATE_CONFLICT", { reason: "already_marked" }));
    expect(outcome).toEqual({ kind: "alreadyMarked", lineId: "2" });
    expect(outcomeNotice(outcome)?.title).toEqual({ zh: "这一行已经记过了", en: "This line is already marked" });
    expect(ALREADY_MARKED_NOTICE.detail.en).toBe("The page has been reloaded.");
  });

  it("404 NOT_FOUND：没有这一行，中英都有", () => {
    const outcome = opsOutcome(MARK_2, business("NOT_FOUND", { platform_line_id: "2" }, 404));
    expect(outcome).toEqual({ kind: "lineNotFound", lineId: "2" });
    expect(outcomeNotice(outcome)?.title).toEqual(LINE_NOT_FOUND_NOTICE.title);
    expect(LINE_NOT_FOUND_NOTICE.title).toEqual({ zh: "没有这一行", en: "This line does not exist" });
  });

  it("not_committed：两种操作都写订单不是已确认了，中英都有", () => {
    const answer = business("STATE_CONFLICT", { reason: "not_committed", stage: "cancelled" });
    expect(opsOutcome(CLEAR, answer)).toEqual({ kind: "notCommitted" });
    expect(opsOutcome(MARK_2, answer)).toEqual({ kind: "notCommitted" });
    expect(NOT_COMMITTED_NOTICE.title).toEqual({ zh: "订单不是已确认了", en: "The order is not confirmed" });
  });

  it("别的被拒：没有清除标记或没有记下，加原因；422 附原文", () => {
    const outcome = opsOutcome(CLEAR, business("FORBIDDEN", null, 403));
    expect(outcome.kind).toBe("rejected");
    if (outcome.kind !== "rejected") return;
    expect(outcome.title.zh.startsWith("没有清除标记：")).toBe(true);
    expect(outcome.requestId).toBe("req_b");
    const invalid = opsOutcome(MARK_2, business("INVALID_REQUEST", { field: "note" }, 422));
    if (invalid.kind !== "rejected") throw new Error("not rejected");
    expect(invalid.title.zh.startsWith("没有记下已知差异：")).toBe(true);
    expect(invalid.detail?.en).toBe('m {"field":"note"}');
  });
});

// --- 提交的状态 ---

describe("提交的状态", () => {
  it("成功：关掉对话框、原因清空、用回答里的订单并重新读取", () => {
    const state = sending(CLEAR);
    const result = opsAnswered(state, success(rawOrder("committed", null)));
    expect(result.state.dialogOpen).toBe(false);
    expect(result.state.reason).toBe("");
    expect(result.state.outcome).toEqual({ kind: "cleared", replayed: false });
    expect(result.order?.attention).toBeNull();
    expect(result.reread).toBe(true);
  });

  it("no_attention 当作已经达到目的：原因清空、重新读取", () => {
    const result = opsAnswered(sending(CLEAR), business("STATE_CONFLICT", { reason: "no_attention" }));
    expect(result.state.reason).toBe("");
    expect(result.reread).toBe(true);
    expect(result.state.outcome.kind).toBe("noAttention");
  });

  it("already_marked 与没有这一行：说明丢掉、重新读取", () => {
    for (const answer of [business("STATE_CONFLICT", { reason: "already_marked" }), business("NOT_FOUND", null, 404)]) {
      const result = opsAnswered(sending(MARK_2, "录错了"), answer);
      expect(result.state.note).toBe("");
      expect(result.state.noteLine).toBeNull();
      expect(result.reread).toBe(true);
      expect(result.notFound).toBe(false);
    }
  });

  it("not_committed：重新读取，填的内容留着", () => {
    const result = opsAnswered(sending(MARK_2, "录错了"), business("STATE_CONFLICT", { reason: "not_committed", stage: "held" }));
    expect(result.reread).toBe(true);
    expect(result.state.note).toBe("录错了");
  });

  it("PLATFORM_ORDER_NOT_FOUND：换成没有这张订单", () => {
    const result = opsAnswered(sending(CLEAR), business("PLATFORM_ORDER_NOT_FOUND", null, 404));
    expect(result.notFound).toBe(true);
  });

  it("REQUEST_IN_PROGRESS：等着同键重发，对话框留着", () => {
    const state = sending(CLEAR);
    const waiting = opsAnswered(state, IN_PROGRESS).state;
    expect(waiting.submission.phase).toBe("waiting");
    expect(waiting.dialogOpen).toBe(true);
    const again = resendOps(waiting);
    expect(again.submission.key).toBe(state.submission.key);
    expect(again.submission.phase).toBe("submitting");
  });

  it("确定未生效：同键再点，发出的是原来那一次", () => {
    const state = sending(MARK_2, "录错了");
    const failed = opsAnswered(state, NOT_APPLIED).state;
    expect(failed.outcome.kind).toBe("rejected");
    const start = startOps(failed);
    expect(start.kind).toBe("send");
    if (start.kind !== "send") return;
    expect(start.state.submission.key).toBe(state.submission.key);
    expect(start.sent).toEqual({ kind: "mark", body: { platform_line_id: "2", note: "录错了" } });
  });

  it("结果未知：可同一提交重试，也可放弃；放弃后换新键、填的内容还在", () => {
    const state = sending(CLEAR, "核对过了");
    const unknown = opsAnswered(state, UNKNOWN).state;
    expect(opsUnknown(unknown)).toBe(true);
    expect(unknown.dialogOpen).toBe(false);
    const retry = startOps(unknown);
    expect(retry.kind === "send" ? retry.state.submission.key : null).toBe(state.submission.key);

    const discarded = abandonOps(unknown);
    expect(opsUnknown(discarded)).toBe(false);
    expect(discarded.submission.key).not.toBe(state.submission.key);
    expect(discarded.reason).toBe("核对过了");
  });

  it("放弃记已知差异后说明只留给原来那一行", () => {
    const ids = counterIds();
    const unknown = opsAnswered(sending(MARK_2, "录错了", ids), UNKNOWN, ids).state;
    const discarded = abandonOps(unknown, ids);
    expect(discarded.note).toBe("录错了");
    expect(openOpsDialog(discarded, MARK_2, ids).note).toBe("录错了");
    const other = openOpsDialog(discarded, { kind: "mark", lineId: "3" }, ids);
    expect(other.note).toBe("");
    expect(other.noteLine).toBe("3");
  });

  it("放弃后重读：那一行已经记过了就丢掉说明，写这一行已经记过了", () => {
    const ids = counterIds();
    const discarded = abandonOps(opsAnswered(sending(MARK_2, "录错了", ids), UNKNOWN, ids).state, ids);
    const marked = opsAfterReread(discarded, orderOf("committed", null, [["2", true]]));
    expect(marked.note).toBe("");
    expect(marked.outcome).toEqual({ kind: "alreadyMarked", lineId: "2" });
    expect(outcomeNotice(marked.outcome)?.title).toEqual(ALREADY_MARKED_NOTICE.title);

    const notYet = opsAfterReread(discarded, orderOf("committed", null, [["2", false]]));
    expect(notYet.note).toBe("录错了");
    expect(notYet.outcome.kind).toBe("none");
    expect(notYet.abandonedLine).toBeNull();
  });

  it("先不清除：关掉对话框，填的原因留着；提交中不能关", () => {
    const ids = counterIds();
    const filled = editOpsField(openOpsDialog(openOps(ids), CLEAR, ids), "核对过了", ids);
    const closed = closeOpsDialog(filled);
    expect(closed.dialogOpen).toBe(false);
    expect(closed.reason).toBe("核对过了");
    expect(closeOpsDialog(sending(CLEAR)).dialogOpen).toBe(true);
  });
});

// --- 别的写操作能不能点 ---

describe("一种操作在路上或结果未知时别的写操作不能点", () => {
  it("提交中与等着重发：锁住，在路上的是哪一个", () => {
    const state = sending(MARK_2);
    expect(opsBusy(state)).toBe(true);
    expect(writesLocked(state)).toBe(true);
    expect(busyTarget(state)).toEqual(MARK_2);
    expect(writesLocked(opsAnswered(state, IN_PROGRESS).state)).toBe(true);
  });

  it("结果未知：锁住，打不开另一个对话框", () => {
    const unknown = opsAnswered(sending(CLEAR), UNKNOWN).state;
    expect(writesLocked(unknown)).toBe(true);
    expect(busyTarget(unknown)).toBeNull();
    expect(openOpsDialog(unknown, MARK_2)).toBe(unknown);
    expect(editOpsField(unknown, "x")).toBe(unknown);
  });

  it("提交中再点不发", () => {
    expect(startOps(sending(CLEAR)).kind).toBe("blocked");
  });

  it("得到确定的回答或放弃之后解锁", () => {
    expect(writesLocked(opsAnswered(sending(CLEAR), success(null)).state)).toBe(false);
    expect(writesLocked(abandonOps(opsAnswered(sending(CLEAR), UNKNOWN).state))).toBe(false);
    expect(writesLocked(openOps())).toBe(false);
  });

  it("待处理单的操作锁着时同样锁住", () => {
    expect(writesLocked(openOps(), true)).toBe(true);
  });

  it("改正按钮：清除标记或记已知差异在路上、结果未知时不能点，得到结果或放弃之后能点", () => {
    expect(correctLocked(sending(CLEAR))).toBe(true);
    expect(correctLocked(sending(MARK_2))).toBe(true);
    const unknown = opsAnswered(sending(CLEAR), UNKNOWN).state;
    expect(correctLocked(unknown)).toBe(true);
    expect(correctLocked(abandonOps(unknown))).toBe(false);
    expect(correctLocked(opsAnswered(sending(CLEAR), success(null)).state)).toBe(false);
    expect(correctLocked(openOps())).toBe(false);
    expect(correctLocked(openOps(), true)).toBe(true);
  });
});
