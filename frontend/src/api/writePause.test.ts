import { describe, expect, it } from "vitest";

import type { Answer } from "../lib/request";
import type { IdSource } from "../lib/submission";
import {
  ALREADY_DONE_NOTICE,
  NO_CHANNEL_TEXT,
  PAUSED_BADGE,
  PAUSE_DIALOG,
  RUNNING_BADGE,
  WRITE_PAUSE_CLEAR_PATH,
  WRITE_PAUSE_PATH,
  WRITE_PAUSE_SET_PATH,
  abandonPause,
  buildWritePauseBody,
  closePauseDialog,
  editPauseReason,
  fetchWritePause,
  isAlreadyDone,
  openPause,
  openPauseDialog,
  pauseAction,
  pauseAnswered,
  pauseBadge,
  pauseBusy,
  pauseOutcome,
  pauseReasonError,
  pauseUnknown,
  postWritePause,
  readWritePause,
  resendPause,
  showWritePauseCard,
  startPause,
  writePausePath,
  type PauseState,
  type WritePause,
} from "./writePause";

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

const RUNNING_RAW = {
  paused: false,
  set_actor_ref: null,
  set_at: null,
  set_reason: null,
  cleared_actor_ref: null,
  cleared_at: null,
  cleared_reason: null,
};

const PAUSED_RAW = {
  paused: true,
  set_actor_ref: "adm_01JFA2K7Q9M4X8C3V6B1N5D0ET",
  set_at: "2026-12-30T01:31:40.000000Z",
  set_reason: "TikTok Shop 库存显示不对，先查",
  cleared_actor_ref: null,
  cleared_at: null,
  cleared_reason: null,
};

function pauseOf(raw: Record<string, unknown>): WritePause {
  const pause = readWritePause(raw);
  if (pause === null) throw new Error("bad fixture");
  return pause;
}

const RUNNING = pauseOf(RUNNING_RAW);
const PAUSED = pauseOf(PAUSED_RAW);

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

/** 打开对话框、填好原因、点确认之后在路上的状态。 */
function sending(action: "pause" | "resume", reason = "平台数不对", ids: IdSource = counterIds()): PauseState {
  const filled = editPauseReason(openPauseDialog(openPause(ids), action, ids), reason, ids);
  const start = startPause(filled);
  if (start.kind !== "send") throw new Error("not sent");
  return start.state;
}

// --- 状态的解析 ---

describe("状态的解析", () => {
  it("照常与已暂停都读得出来", () => {
    expect(RUNNING.paused).toBe(false);
    expect(RUNNING.setActorRef).toBeNull();
    expect(PAUSED).toEqual({
      paused: true,
      setActorRef: "adm_01JFA2K7Q9M4X8C3V6B1N5D0ET",
      setAt: "2026-12-30T01:31:40.000000Z",
      setReason: "TikTok Shop 库存显示不对，先查",
      clearedActorRef: null,
      clearedAt: null,
      clearedReason: null,
    });
  });

  it("用 SQL 设上的：暂停的人为空也读得出来", () => {
    expect(readWritePause({ ...PAUSED_RAW, set_actor_ref: null })?.setActorRef).toBeNull();
  });

  it("形状不对为 null：paused 不是布尔、少键、类型不对", () => {
    expect(readWritePause(null)).toBeNull();
    expect(readWritePause([])).toBeNull();
    expect(readWritePause({ ...RUNNING_RAW, paused: "false" })).toBeNull();
    const missing: Record<string, unknown> = { ...PAUSED_RAW };
    delete missing.set_at;
    expect(readWritePause(missing)).toBeNull();
    expect(readWritePause({ ...PAUSED_RAW, set_reason: 3 })).toBeNull();
    expect(readWritePause({ ...PAUSED_RAW, cleared_at: "" })).toBeNull();
  });

  it("fetchWritePause：读的是 GET write-pause", async () => {
    const urls: string[] = [];
    const send = (url: string) => {
      urls.push(url);
      return Promise.resolve(new Response(JSON.stringify({ data: PAUSED_RAW, request_id: "r" }), { status: 200 }));
    };
    const result = await fetchWritePause({ fetch: send as unknown as typeof fetch });
    expect(urls).toEqual([WRITE_PAUSE_PATH]);
    expect(result.kind === "ok" ? result.pause.paused : null).toBe(true);
  });

  it("fetchWritePause：形状不对与 503 都是读失败，不当作照常", async () => {
    const bad = () =>
      Promise.resolve(new Response(JSON.stringify({ data: { paused: "no" }, request_id: "req_x" }), { status: 200 }));
    const failed = await fetchWritePause({ fetch: bad as unknown as typeof fetch });
    expect(failed.kind).toBe("failed");
    if (failed.kind !== "failed") return;
    expect(failed.requestId).toBe("req_x");
    expect(failed.text.zh).toContain("没有读到自动写平台的状态");
    expect(failed.text.en).toContain("The automatic update status was not loaded.");

    const down = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ error: { code: "UNAVAILABLE", message: "m", retryable: true, details: null }, request_id: "req_d" }),
          { status: 503 },
        ),
      );
    const unavailable = await fetchWritePause({ fetch: down as unknown as typeof fetch });
    expect(unavailable.kind).toBe("failed");
  });
});

// --- 给哪个按钮 ---

describe("给哪个按钮", () => {
  it("已暂停只给恢复，没暂停只给暂停", () => {
    expect(pauseAction({ kind: "ok", pause: PAUSED })).toBe("resume");
    expect(pauseAction({ kind: "ok", pause: RUNNING })).toBe("pause");
  });

  it("读取中与读失败两个都不给", () => {
    expect(pauseAction({ kind: "loading" })).toBeNull();
    expect(pauseAction({ kind: "failed", text: { zh: "x", en: "x" }, requestId: null })).toBeNull();
  });

  it("标签：照常与已暂停", () => {
    expect(pauseBadge(RUNNING)).toBe(RUNNING_BADGE);
    expect(pauseBadge(PAUSED)).toBe(PAUSED_BADGE);
    expect(RUNNING_BADGE.tone).toBe("success");
    expect(PAUSED_BADGE.tone).toBe("warning");
  });

  it("一个平台入口都没有时不显示这一块；连接没读到时照样显示", () => {
    expect(showWritePauseCard(0)).toBe(false);
    expect(showWritePauseCard(2)).toBe(true);
    expect(showWritePauseCard(null)).toBe(true);
  });
});

// --- 正文 ---

describe("正文只有 reason", () => {
  it("去首尾空白，只有 reason 一个键", () => {
    const result = buildWritePauseBody("  平台数不对 ");
    expect(result).toEqual({ kind: "ready", body: { reason: "平台数不对" } });
    if (result.kind === "ready") expect(Object.keys(result.body)).toEqual(["reason"]);
  });

  it("原因规则同 reasonProblem：空、太长、控制字符都不发", () => {
    expect(buildWritePauseBody("   ")).toEqual({ kind: "invalid", problem: "required" });
    expect(buildWritePauseBody("a".repeat(501))).toEqual({ kind: "invalid", problem: "tooLong" });
    expect(buildWritePauseBody("a".repeat(500)).kind).toBe("ready");
    expect(buildWritePauseBody("a\tb")).toEqual({ kind: "invalid", problem: "control" });
  });

  it("暂停发 set、恢复发 clear，正文与提交键", async () => {
    expect(writePausePath("pause")).toBe(WRITE_PAUSE_SET_PATH);
    expect(writePausePath("resume")).toBe(WRITE_PAUSE_CLEAR_PATH);
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: RUNNING_RAW, request_id: "r" }), { status: 200 }));
    };
    await postWritePause({ action: "resume", body: { reason: "对过账了" } }, "key-4", {
      fetch: send as unknown as typeof fetch,
    });
    expect(calls[0]?.url).toBe("/api/v1/admin/write-pause/clear");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe(JSON.stringify({ reason: "对过账了" }));
    expect((calls[0]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("key-4");
  });

  it("恢复的对话框提醒先对账并给去对账；暂停没有", () => {
    expect(PAUSE_DIALOG.resume.reconcileLink).toBe(true);
    expect(PAUSE_DIALOG.resume.body.zh).toContain("系统不会替你检查");
    expect(PAUSE_DIALOG.pause.reconcileLink).toBe(false);
    expect(PAUSE_DIALOG.pause.danger).toBe(true);
    expect(PAUSE_DIALOG.resume.danger).toBe(false);
  });
});

// --- 对话框与浏览器里的检查 ---

describe("对话框", () => {
  it("原因不合格：标出来，不发请求；改对就消失", () => {
    const ids = counterIds();
    const opened = openPauseDialog(openPause(ids), "pause", ids);
    const start = startPause(opened);
    expect(start.kind).toBe("invalid");
    if (start.kind !== "invalid") return;
    expect(pauseReasonError(start.state)?.zh).toBe("请填原因");
    expect(start.state.submission.keySent).toBe(false);
    expect(pauseReasonError(editPauseReason(start.state, "好了", ids))).toBeNull();
  });

  it("先不暂停：关掉对话框，原因留着；提交中不能关", () => {
    const ids = counterIds();
    const filled = editPauseReason(openPauseDialog(openPause(ids), "pause", ids), "x", ids);
    const closed = closePauseDialog(filled);
    expect(closed.dialogOpen).toBe(false);
    expect(closed.reason).toBe("x");
    const inFlight = sending("pause");
    expect(closePauseDialog(inFlight).dialogOpen).toBe(true);
    expect(pauseBusy(inFlight)).toBe(true);
  });

  it("发出的是暂停与去首尾空白的原因", () => {
    const ids = counterIds();
    const filled = editPauseReason(openPauseDialog(openPause(ids), "resume", ids), " 对过账了 ", ids);
    const start = startPause(filled);
    expect(start.kind).toBe("send");
    if (start.kind !== "send") return;
    expect(start.sent).toEqual({ action: "resume", body: { reason: "对过账了" } });
    expect(start.state.submission.key).toBe("key-1");
  });

  it("换了方向而键发出过：换新键", () => {
    const ids = counterIds();
    const rejected = pauseAnswered(sending("pause", "x", ids), NOT_APPLIED, ids).state;
    expect(rejected.submission.key).toBe("key-1");
    const switched = openPauseDialog(rejected, "resume", ids);
    expect(switched.action).toBe("resume");
    expect(switched.submission.key).toBe("key-2");
    expect(switched.sent).toBeNull();
  });
});

// --- 回答的归类 ---

describe("回答的归类", () => {
  it("成功：换上回答里的状态，原因清空，换新键；带重放标记的另写", () => {
    const ids = counterIds();
    const result = pauseAnswered(sending("pause", "x", ids), success(PAUSED_RAW, true), ids);
    expect(result.pause).toEqual(PAUSED);
    expect(result.refresh).toBe(false);
    expect(result.state.reason).toBe("");
    expect(result.state.dialogOpen).toBe(false);
    expect(result.state.submission.key).toBe("key-2");
    expect(result.state.outcome).toEqual({ kind: "done", action: "pause", replayed: true });
  });

  it("成功而回答的形状不对：重新读取", () => {
    const result = pauseAnswered(sending("resume"), success({ paused: 1 }));
    expect(result.pause).toBeNull();
    expect(result.refresh).toBe(true);
  });

  it("already_paused 与 not_paused 当作已经达到目的：重新读取，原因清空，换新键", () => {
    expect(isAlreadyDone(business("STATE_CONFLICT", { reason: "already_paused" }), "pause")).toBe(true);
    expect(isAlreadyDone(business("STATE_CONFLICT", { reason: "not_paused" }), "resume")).toBe(true);
    // 方向对不上的不算。
    expect(isAlreadyDone(business("STATE_CONFLICT", { reason: "not_paused" }), "pause")).toBe(false);
    expect(isAlreadyDone(business("STATE_CONFLICT", null), "pause")).toBe(false);

    const ids = counterIds();
    const paused = pauseAnswered(sending("pause", "x", ids), business("STATE_CONFLICT", { reason: "already_paused" }), ids);
    expect(paused.refresh).toBe(true);
    expect(paused.pause).toBeNull();
    expect(paused.state.reason).toBe("");
    expect(paused.state.dialogOpen).toBe(false);
    expect(paused.state.submission.key).toBe("key-2");
    expect(paused.state.outcome).toEqual({ kind: "alreadyDone", action: "pause" });

    const resumed = pauseAnswered(sending("resume"), business("STATE_CONFLICT", { reason: "not_paused" }));
    expect(resumed.refresh).toBe(true);
    expect(resumed.state.outcome).toEqual({ kind: "alreadyDone", action: "resume" });
    expect(ALREADY_DONE_NOTICE.resume.detail.zh).toContain("可能是别人刚做的");
  });

  it("INVALID_REQUEST：写还没有平台入口、不能暂停", () => {
    const outcome = pauseOutcome(business("INVALID_REQUEST", null, 422), "pause");
    expect(outcome.kind).toBe("rejected");
    if (outcome.kind !== "rejected") return;
    expect(outcome.title).toBe(NO_CHANNEL_TEXT.pause);
    expect(outcome.title.zh).toBe("还没有平台入口，不能暂停");
    expect(outcome.requestId).toBe("req_b");
  });

  it("确定的业务结果：换新键、原因留着，再交按现在的原因拼", () => {
    const ids = counterIds();
    const result = pauseAnswered(sending("pause", "x", ids), business("FORBIDDEN", null, 403), ids);
    expect(result.state.submission.key).toBe("key-2");
    expect(result.state.reason).toBe("x");
    expect(result.state.sent).toBeNull();
    expect(result.state.outcome.kind).toBe("rejected");
  });

  it("确定未生效：同键、同正文再发", () => {
    const ids = counterIds();
    const rejected = pauseAnswered(sending("pause", "x", ids), NOT_APPLIED, ids).state;
    const again = startPause(rejected);
    expect(again.kind).toBe("send");
    if (again.kind !== "send") return;
    expect(again.state.submission.key).toBe("key-1");
    expect(again.sent.body.reason).toBe("x");
  });

  it("进行中：对话框留着，等够了同键重发", () => {
    const ids = counterIds();
    const waiting = pauseAnswered(sending("pause", "x", ids), IN_PROGRESS, ids).state;
    expect(waiting.submission.phase).toBe("waiting");
    expect(waiting.dialogOpen).toBe(true);
    const resent = resendPause(waiting);
    expect(resent.submission.phase).toBe("submitting");
    expect(resent.submission.key).toBe("key-1");
  });
});

// --- 结果未知 ---

describe("结果未知", () => {
  it("锁着、关掉对话框；用同一提交重试发的是同键同正文", () => {
    const ids = counterIds();
    const unknown = pauseAnswered(sending("resume", "对过账了", ids), UNKNOWN, ids).state;
    expect(pauseUnknown(unknown)).toBe(true);
    expect(unknown.dialogOpen).toBe(false);
    // 锁着：改原因与打开对话框都不动。
    expect(editPauseReason(unknown, "别的", ids)).toBe(unknown);
    expect(openPauseDialog(unknown, "resume", ids)).toBe(unknown);
    const retry = startPause(unknown);
    expect(retry.kind).toBe("send");
    if (retry.kind !== "send") return;
    expect(retry.state.submission.key).toBe("key-1");
    expect(retry.sent).toEqual({ action: "resume", body: { reason: "对过账了" } });
  });

  it("放弃：换新提交键，填的内容留着", () => {
    const ids = counterIds();
    const unknown = pauseAnswered(sending("pause", "平台数不对", ids), UNKNOWN, ids).state;
    const abandoned = abandonPause(unknown, ids);
    expect(abandoned.submission.phase).toBe("editing");
    expect(abandoned.submission.key).toBe("key-2");
    expect(abandoned.submission.keySent).toBe(false);
    expect(abandoned.reason).toBe("平台数不对");
    expect(abandoned.action).toBe("pause");
    expect(abandoned.sent).toBeNull();
    // 放弃之后再点：按留着的原因、用新键发。
    const again = startPause(openPauseDialog(abandoned, "pause", ids));
    expect(again.kind).toBe("send");
    if (again.kind === "send") expect(again.state.submission.key).toBe("key-2");
  });

  it("不是结果未知时放弃不动", () => {
    const state = openPause(counterIds());
    expect(abandonPause(state)).toBe(state);
  });
});
