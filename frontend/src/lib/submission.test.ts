import { describe, expect, it } from "vitest";

import type { Answer, ApiError } from "./request";
import {
  DEFAULT_RETRY_AFTER_SECONDS,
  MAX_IN_PROGRESS_RESENDS,
  abandon,
  canAbandon,
  edit,
  isLocked,
  open,
  receive,
  sameKeyRetryOnly,
  shouldResend,
  submit,
  type IdSource,
  type SubmissionConfig,
  type SubmissionState,
} from "./submission";

function counterIds(): IdSource {
  let keys = 0;
  let refs = 0;
  return {
    key: () => `adm:K${String((keys += 1))}`,
    ref: (kind) => `${kind}-R${String((refs += 1))}`,
  };
}

const RECEIPT: SubmissionConfig = { refKind: "receipt", sameKeyOnly: false };
const COUNT_SUBMIT: SubmissionConfig = { refKind: null, sameKeyOnly: true };

function apiError(code: string): ApiError {
  return { code, message: "english", retryable: false, details: null };
}

const SUCCESS: Answer = { kind: "success", status: 200, data: {}, requestId: "req_1", replayed: false };
const UNKNOWN: Answer = { kind: "unknown", status: 500, reason: "server_error", requestId: "req_1" };
const NOT_APPLIED: Answer = {
  kind: "notApplied",
  status: 503,
  code: "UNAVAILABLE",
  error: apiError("UNAVAILABLE"),
  requestId: "req_1",
  retryAfterSeconds: null,
};

function business(code: string): Answer {
  return { kind: "business", status: 409, error: apiError(code), requestId: "req_1", replayed: false };
}

function inProgress(retryAfterSeconds: number | null): Answer {
  return { kind: "inProgress", status: 409, error: apiError("REQUEST_IN_PROGRESS"), requestId: "req_1", retryAfterSeconds };
}

function sent(config: SubmissionConfig, answer: Answer, ids: IdSource): SubmissionState {
  return receive(submit(open(config, ids)), answer, ids);
}

describe("表单打开", () => {
  it("生成提交键与业务引用，可改", () => {
    const state = open(RECEIPT, counterIds());
    expect(state).toMatchObject({ key: "adm:K1", ref: "receipt-R1", phase: "editing", keySent: false });
    expect(isLocked(state)).toBe(false);
  });

  it("不带引用的表单引用为 null", () => {
    expect(open(COUNT_SUBMIT, counterIds()).ref).toBeNull();
  });
});

describe("内容改动", () => {
  it("键还没发出过：键不变", () => {
    const ids = counterIds();
    const state = open(RECEIPT, ids);
    expect(edit(state, ids)).toBe(state);
  });

  it("确定未生效之后改内容：换键不换引用", () => {
    const ids = counterIds();
    const state = edit(sent(RECEIPT, NOT_APPLIED, ids), ids);
    expect(state).toMatchObject({ key: "adm:K2", ref: "receipt-R1", phase: "editing", keySent: false });
  });

  it("锁定时不能改", () => {
    const ids = counterIds();
    expect(() => edit(submit(open(RECEIPT, ids)), ids)).toThrow();
    expect(() => edit(sent(RECEIPT, UNKNOWN, ids), ids)).toThrow();
  });
});

describe("提交", () => {
  it("提交中锁定，不能再提交", () => {
    const state = submit(open(RECEIPT, counterIds()));
    expect(state).toMatchObject({ phase: "submitting", key: "adm:K1", keySent: true });
    expect(isLocked(state)).toBe(true);
    expect(() => submit(state)).toThrow();
  });

  it("没有在路上的提交时不收回答", () => {
    expect(() => receive(open(RECEIPT, counterIds()), SUCCESS)).toThrow();
  });
});

describe("得到回答", () => {
  it("成功：键与引用都换", () => {
    const ids = counterIds();
    const replayed: Answer = { kind: "success", status: 200, data: {}, requestId: "req_1", replayed: true };
    const state = sent(RECEIPT, replayed, ids);
    expect(state).toMatchObject({ key: "adm:K2", ref: "receipt-R2", phase: "editing", keySent: false });
    expect(state.last).toBe(replayed);
  });

  it("确定的业务结果：键与引用都换", () => {
    const ids = counterIds();
    const state = sent(RECEIPT, business("INSUFFICIENT_STOCK"), ids);
    expect(state).toMatchObject({ key: "adm:K2", ref: "receipt-R2", phase: "editing" });
    expect(isLocked(state)).toBe(false);
  });

  it("IDEMPOTENCY_CONFLICT：换键、不自动重发", () => {
    const ids = counterIds();
    const state = sent(RECEIPT, business("IDEMPOTENCY_CONFLICT"), ids);
    expect(state).toMatchObject({ key: "adm:K2", ref: "receipt-R1", phase: "editing", keySent: false });
    expect(shouldResend(state)).toBe(false);
    expect(isLocked(state)).toBe(false);
  });

  it("进行中：锁定，等 Retry-After 后同键重发", () => {
    const ids = counterIds();
    const state = sent(RECEIPT, inProgress(3), ids);
    expect(state).toMatchObject({ phase: "waiting", key: "adm:K1", retryAfterSeconds: 3 });
    expect(isLocked(state)).toBe(true);
    expect(shouldResend(state)).toBe(true);
    expect(submit(state)).toMatchObject({ phase: "submitting", key: "adm:K1", resends: 1 });
  });

  it("进行中没带 Retry-After 时用默认等待", () => {
    expect(sent(RECEIPT, inProgress(null), counterIds()).retryAfterSeconds).toBe(DEFAULT_RETRY_AFTER_SECONDS);
  });

  it("进行中重发满 5 次后转为只能同键重试", () => {
    const ids = counterIds();
    let state = sent(RECEIPT, inProgress(1), ids);
    for (let i = 0; i < MAX_IN_PROGRESS_RESENDS; i += 1) {
      state = receive(submit(state), inProgress(1), ids);
    }
    expect(state).toMatchObject({ phase: "unknown", key: "adm:K1", resends: MAX_IN_PROGRESS_RESENDS });
    expect(shouldResend(state)).toBe(false);
    expect(isLocked(state)).toBe(true);
  });

  it("确定未生效：不锁定，同键重试", () => {
    const ids = counterIds();
    const state = sent(RECEIPT, NOT_APPLIED, ids);
    expect(state).toMatchObject({ phase: "notApplied", key: "adm:K1", ref: "receipt-R1" });
    expect(isLocked(state)).toBe(false);
    expect(submit(state).key).toBe("adm:K1");
  });

  it("会话类拒绝：键不变，重新登录后再点一次提交用同一个键", () => {
    const ids = counterIds();
    const answer: Answer = { kind: "session", status: 401, detail: "not_authenticated", requestId: null };
    const state = sent(RECEIPT, answer, ids);
    expect(state).toMatchObject({ phase: "session", key: "adm:K1", ref: "receipt-R1" });
    expect(isLocked(state)).toBe(false);
    expect(submit(state).key).toBe("adm:K1");
  });
});

describe("结果未知", () => {
  it("锁定，同键重试", () => {
    const ids = counterIds();
    const state = sent(RECEIPT, UNKNOWN, ids);
    expect(state).toMatchObject({ phase: "unknown", key: "adm:K1", ref: "receipt-R1" });
    expect(isLocked(state)).toBe(true);
    const retried = submit(state);
    expect(retried).toMatchObject({ phase: "submitting", key: "adm:K1", ref: "receipt-R1" });
  });

  it("放弃：换键不换引用，解锁", () => {
    const ids = counterIds();
    const state = sent(RECEIPT, UNKNOWN, ids);
    expect(canAbandon(state)).toBe(true);
    expect(sameKeyRetryOnly(state)).toBe(false);
    const abandoned = abandon(state, ids);
    expect(abandoned).toMatchObject({ phase: "editing", key: "adm:K2", ref: "receipt-R1", keySent: false });
    expect(isLocked(abandoned)).toBe(false);
  });

  it("确认类与盘点提交：只许同键重试，不能放弃", () => {
    const ids = counterIds();
    const state = sent(COUNT_SUBMIT, UNKNOWN, ids);
    expect(sameKeyRetryOnly(state)).toBe(true);
    expect(canAbandon(state)).toBe(false);
    expect(() => abandon(state, ids)).toThrow();
    expect(() => edit(state, ids)).toThrow();
    expect(submit(state).key).toBe("adm:K1");
  });

  it("没有结果未知时不能放弃", () => {
    const ids = counterIds();
    expect(() => abandon(open(RECEIPT, ids), ids)).toThrow();
    expect(() => abandon(sent(RECEIPT, NOT_APPLIED, ids), ids)).toThrow();
  });
});
