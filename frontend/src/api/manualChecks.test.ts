import { afterEach, describe, expect, it, vi } from "vitest";

import { PAGE_LIMIT, firstPage, goNext } from "../lib/paging";
import type { Answer, ApiError } from "../lib/request";
import { receive, submit, type IdSource } from "../lib/submission";
import {
  AUTO_BADGE,
  AUTO_LINE,
  CHANNEL_INACTIVE_TITLE,
  DISCREPANCY_REQUIRED,
  EMPTY_CHECK_FORM,
  FROM_NOT_BEFORE_UNTIL,
  INACTIVE_BADGE,
  INACTIVE_LINE,
  INITIAL_COLUMN,
  MANUAL_CHECKS_PATH,
  NEVER_CHECKED_LINE,
  NOT_OVERDUE_BADGE,
  OVERDUE_BADGE,
  TIME_REQUIRED,
  TIME_TOO_EARLY,
  UNTIL_TOO_LATE,
  abandonCheck,
  buildCheckBody,
  channelDisplay,
  channelMode,
  checkAnswered,
  checkChannels,
  checkErrors,
  checkOutcome,
  columnArrived,
  columnFailed,
  defaultFrom,
  discrepancyBadge,
  editCheckForm,
  fetchChecks,
  fillNowValue,
  fillUntilNow,
  formLocked,
  hasCheckErrors,
  isChannelInactive,
  manualChecksPath,
  openCheckForm,
  postManualCheck,
  prefillFrom,
  readChecksPage,
  recordedTitle,
  shownErrors,
  startCheckSubmit,
  startColumnLoad,
  type CheckChannel,
  type CheckForm,
  type CheckFormState,
  type ChecksResult,
  type ManualCheckBody,
} from "./manualChecks";
import type { PoolInfo } from "./stock";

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

const CHANNEL_ID = "ch_01SHOPEE";
const SHOPEE: CheckChannel = { channelId: CHANNEL_ID, platform: "shopee", status: "active", connectionMode: "manual" };
const TIKTOK: CheckChannel = { channelId: "ch_02TIKTOK", platform: "tiktok_shop", status: "active", connectionMode: "manual" };
const NAME = { zh: "Shopee", en: "Shopee" };

function rawCheck(id: string, from: string, until: string, extra: Record<string, unknown> = {}) {
  return {
    manual_check_id: id,
    channel_id: CHANNEL_ID,
    checked_from: from,
    checked_until: until,
    found_discrepancy: false,
    note: null,
    actor_ref: "adm_1",
    actor_role: "stock_admin",
    created_at: until,
    ...extra,
  };
}

const CURSOR = "2026-12-28T13:30:00.000000Z|mck_01JFZ8M3Q7K2V9T4X6B0C5D1EH";

function pageData(overdue: boolean, items: unknown[] = [], nextCursor: string | null = null) {
  return { items, next_cursor: nextCursor, overdue };
}

function okPage(overdue: boolean, items: unknown[] = [], nextCursor: string | null = null): ChecksResult {
  const page = readChecksPage(pageData(overdue, items, nextCursor));
  if (page === null) throw new Error("测试数据形状不对");
  return { kind: "ok", page };
}

const FAILED: ChecksResult = { kind: "failed", text: { zh: "读失败", en: "Failed" }, requestId: "req_f" };

function success(data: unknown, replayed = false): Answer {
  return { kind: "success", status: 201, data, requestId: "req_s", replayed };
}

function business(status: number, code: string, details: unknown): Answer {
  const error: ApiError = { code, message: "m", retryable: false, details };
  return { kind: "business", status, error, requestId: "req_b", replayed: false };
}

const UNKNOWN: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };

const GOOD_FORM: CheckForm = {
  from: "2026-12-29T21:10:00",
  until: "2026-12-30T09:58:00",
  discrepancy: "none",
  note: "",
};

function sent(state: CheckFormState): { state: CheckFormState; body: ManualCheckBody } {
  const start = startCheckSubmit(state, CHANNEL_ID);
  if (start.kind !== "send") throw new Error(`没有发出：${start.kind}`);
  return { state: start.state, body: start.body };
}

function filled(ids: IdSource, form: CheckForm = GOOD_FORM): CheckFormState {
  return editCheckForm(openCheckForm(ids), form, ids);
}

afterEach(() => {
  vi.useRealTimers();
});

// --- 列表 ---

describe("manualChecksPath 与 readChecksPage", () => {
  it("第一页只带 channel_id 与 limit；游标原样作 after", () => {
    expect(manualChecksPath(CHANNEL_ID, null)).toBe(
      `${MANUAL_CHECKS_PATH}?channel_id=${CHANNEL_ID}&limit=${String(PAGE_LIMIT)}`,
    );
    const url = new URL(manualChecksPath(CHANNEL_ID, CURSOR), "http://localhost");
    expect(url.pathname).toBe(MANUAL_CHECKS_PATH);
    expect(url.searchParams.get("after")).toBe(CURSOR);
    expect(url.searchParams.get("channel_id")).toBe(CHANNEL_ID);
  });

  it("解析 items、next_cursor 与 overdue", () => {
    const page = readChecksPage(
      pageData(
        true,
        [
          rawCheck("mck_2", "2026-12-29T01:05:00.000000Z", "2026-12-29T13:10:00.000000Z"),
          rawCheck("mck_1", "2026-12-28T13:30:00.000000Z", "2026-12-29T01:05:00.000000Z", {
            found_discrepancy: true,
            note: "漏登记一张取消，已补",
          }),
        ],
        CURSOR,
      ),
    );
    expect(page).not.toBeNull();
    expect(page?.overdue).toBe(true);
    expect(page?.nextCursor).toBe(CURSOR);
    expect(page?.items.map((item) => item.manualCheckId)).toEqual(["mck_2", "mck_1"]);
    expect(page?.items[0]?.note).toBeNull();
    expect(page?.items[1]).toMatchObject({ foundDiscrepancy: true, note: "漏登记一张取消，已补" });
    expect(readChecksPage(pageData(false))?.overdue).toBe(false);
  });

  it("没有 overdue、overdue 不是布尔或项的形状不对都为 null", () => {
    expect(readChecksPage({ items: [], next_cursor: null })).toBeNull();
    expect(readChecksPage({ items: [], next_cursor: null, overdue: "true" })).toBeNull();
    expect(readChecksPage(pageData(false, [rawCheck("mck_1", "a", "b", { found_discrepancy: "no" })]))).toBeNull();
  });

  it("fetchChecks 发出的路径带原样的游标，回答里的 next_cursor 原样给回", async () => {
    const urls: string[] = [];
    const send = (url: string): Promise<Response> => {
      urls.push(url);
      const body = { data: pageData(false, [], "next|mck_9"), request_id: "req_1" };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    };
    const result = await fetchChecks(CHANNEL_ID, CURSOR, { fetch: send as unknown as typeof fetch });
    expect(urls).toEqual([manualChecksPath(CHANNEL_ID, CURSOR)]);
    expect(result.kind === "ok" ? result.page.nextCursor : null).toBe("next|mck_9");
  });
});

// --- 一栏显示什么 ---

describe("channelMode 与 channelDisplay", () => {
  const head = { overdue: true, lastUntil: "2026-12-29T13:10:00.000000Z" };

  it("自动模式：不显示表单与逾期，只列以前的核对", () => {
    const auto = { ...SHOPEE, connectionMode: "auto" };
    expect(channelMode(auto)).toBe("auto");
    expect(channelDisplay(auto, head)).toEqual({
      mode: "auto",
      badge: AUTO_BADGE,
      overdueNotice: false,
      showForm: false,
      lastUntil: null,
      line: AUTO_LINE,
    });
  });

  it("已停用（status 不是 active）：同样不显示表单与逾期，自动模式也写已停用", () => {
    for (const mode of ["manual", "auto", null]) {
      const inactive = { ...SHOPEE, status: "inactive", connectionMode: mode };
      expect(channelMode(inactive)).toBe("inactive");
      expect(channelDisplay(inactive, head)).toMatchObject({
        badge: INACTIVE_BADGE,
        overdueNotice: false,
        showForm: false,
        line: INACTIVE_LINE,
      });
    }
  });

  it("没有连接（connection_mode 为空）照人工模式显示", () => {
    const none = { ...SHOPEE, connectionMode: null };
    expect(channelMode(none)).toBe("manual");
    expect(channelDisplay(none, head)).toMatchObject({ badge: OVERDUE_BADGE, overdueNotice: true, showForm: true });
  });

  it("逾期只用服务端的 overdue", () => {
    expect(channelDisplay(SHOPEE, head)).toMatchObject({
      badge: OVERDUE_BADGE,
      overdueNotice: true,
      lastUntil: head.lastUntil,
      line: null,
    });
    // 上次核对远在 12 小时之前、浏览器时钟再往后拨，服务端说没有逾期就是没有逾期。
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const old = { overdue: false, lastUntil: "2026-01-01T00:00:00.000000Z" };
    expect(channelDisplay(SHOPEE, old)).toMatchObject({ badge: NOT_OVERDUE_BADGE, overdueNotice: false });
  });

  it("还没读到第一页：不写逾期，也不写成没有逾期，不显示表单", () => {
    expect(channelDisplay(SHOPEE, null)).toMatchObject({ badge: null, overdueNotice: false, showForm: false });
  });

  it("从没核对过：写还没有核对过，没有上次核对到；逾期照服务端", () => {
    expect(channelDisplay(SHOPEE, { overdue: true, lastUntil: null })).toMatchObject({
      badge: OVERDUE_BADGE,
      showForm: true,
      lastUntil: null,
      line: NEVER_CHECKED_LINE,
    });
  });

  it("checkChannels 只取 platform 入口，按 channel_id 升序", () => {
    const pools: PoolInfo[] = [
      {
        poolId: "pool_1",
        channels: [
          { channelId: "ch_02TIKTOK", kind: "platform", platform: "tiktok_shop", status: "active", connectionMode: "auto" },
          { channelId: "ch_00OFFLINE", kind: "offline", platform: null, status: "active", connectionMode: null },
          { channelId: CHANNEL_ID, kind: "platform", platform: "shopee", status: "active", connectionMode: null },
        ],
      },
    ];
    expect(checkChannels(pools).map((channel) => channel.channelId)).toEqual([CHANNEL_ID, "ch_02TIKTOK"]);
    expect(checkChannels([])).toEqual([]);
  });

  it("最近的核对里有差异黄色、没有差异绿色", () => {
    expect(discrepancyBadge(true).tone).toBe("warning");
    expect(discrepancyBadge(false).tone).toBe("success");
  });
});

// --- 一栏的读取 ---

describe("一栏的读取", () => {
  const first = okPage(true, [rawCheck("mck_2", "2026-12-29T01:05:00Z", "2026-12-29T13:10:00Z")], CURSOR);

  it("第一页与 overdue 同一次读到；上次核对到是第一页第一条的 checked_until", () => {
    const state = columnArrived(INITIAL_COLUMN, 1, first);
    expect(state.head).toEqual({ overdue: true, lastUntil: "2026-12-29T13:10:00Z" });
    expect(state.pager.next).toBe(CURSOR);
  });

  it("翻页时上次核对到与逾期不变", () => {
    const opened = columnArrived(INITIAL_COLUMN, 1, first);
    const loading = startColumnLoad(opened, goNext(opened.pager), 2);
    const second = columnArrived(loading, 2, okPage(false, [rawCheck("mck_1", "2026-12-28T01:00:00Z", "2026-12-28T13:00:00Z")]));
    expect(second.head).toEqual(opened.head);
    expect(second.view.kind).toBe("ok");
  });

  it("迟到的回答丢掉", () => {
    const loading = startColumnLoad(INITIAL_COLUMN, firstPage(), 2);
    expect(columnArrived(loading, 1, first)).toBe(loading);
  });

  it("第一页读失败：整栏换成读失败；读到过之后翻页失败只换掉列表", () => {
    const failed = columnArrived(INITIAL_COLUMN, 1, FAILED);
    expect(columnFailed(failed)).toEqual(FAILED);
    const opened = columnArrived(INITIAL_COLUMN, 1, first);
    const pageFailed = columnArrived(startColumnLoad(opened, goNext(opened.pager), 2), 2, FAILED);
    expect(columnFailed(pageFailed)).toBeNull();
    expect(pageFailed.head).toEqual(opened.head);
  });

  it("记下之后重读（stale）：重读到之前不再写之前的逾期；重读失败整栏写读失败", () => {
    const opened = columnArrived(INITIAL_COLUMN, 1, first);
    const reloading = startColumnLoad(opened, firstPage(), 2, true);
    expect(reloading.head).toBeNull();
    expect(columnFailed(columnArrived(reloading, 2, FAILED))).toEqual(FAILED);
    expect(columnArrived(reloading, 2, okPage(false, [])).head).toEqual({ overdue: false, lastUntil: null });
  });
});

// --- 表单 ---

describe("浏览器里的检查", () => {
  it("没填时间、没选有没有差异：一次全标出，不发请求", () => {
    const ids = counterIds();
    const state = openCheckForm(ids);
    const start = startCheckSubmit(state, CHANNEL_ID);
    expect(start.kind).toBe("invalid");
    if (start.kind !== "invalid") return;
    expect(start.state.submission.phase).toBe("editing");
    expect(start.state.submission.keySent).toBe(false);
    expect(start.state.sentBody).toBeNull();
    expect(shownErrors(start.state)).toEqual({
      from: TIME_REQUIRED,
      until: TIME_REQUIRED,
      discrepancy: DISCREPANCY_REQUIRED,
      note: null,
    });
  });

  it("早于 2000 年 1 月 1 日（按 UTC 算，输入按 UTC+8 理解）", () => {
    const tooEarly = checkErrors({ ...GOOD_FORM, from: "2000-01-01T07:59:59", until: "1999-06-01T00:00:00" });
    expect(tooEarly.from).toEqual(TIME_TOO_EARLY);
    expect(tooEarly.until).toEqual(TIME_TOO_EARLY);
    expect(checkErrors({ ...GOOD_FORM, from: "2000-01-01T08:00:00" }).from).toBeNull();
  });

  it("从不早于核对到：标在从；相等也算", () => {
    expect(checkErrors({ ...GOOD_FORM, from: GOOD_FORM.until }).from).toEqual(FROM_NOT_BEFORE_UNTIL);
    expect(checkErrors({ ...GOOD_FORM, from: "2026-12-30T10:00:00" }).from).toEqual(FROM_NOT_BEFORE_UNTIL);
  });

  it("几处同时不对：全部标出", () => {
    const errors = checkErrors({ from: "2026-12-30T10:00:00", until: "2026-12-30T09:00:00", discrepancy: null, note: "a\tb" });
    expect(errors.from).toEqual(FROM_NOT_BEFORE_UNTIL);
    expect(errors.discrepancy).toEqual(DISCREPANCY_REQUIRED);
    expect(errors.note).not.toBeNull();
    expect(buildCheckBody(CHANNEL_ID, { ...GOOD_FORM, discrepancy: null }).kind).toBe("invalid");
  });

  it("都对：没有错误", () => {
    expect(hasCheckErrors(checkErrors(GOOD_FORM))).toBe(false);
  });
});

describe("正文", () => {
  it("时间带 +08:00，found_discrepancy 是布尔，没填的说明不带键", () => {
    const result = buildCheckBody(CHANNEL_ID, { ...GOOD_FORM, note: "   " });
    expect(result).toEqual({
      kind: "ready",
      body: {
        channel_id: CHANNEL_ID,
        checked_from: "2026-12-29T21:10:00+08:00",
        checked_until: "2026-12-30T09:58:00+08:00",
        found_discrepancy: false,
      },
    });
    if (result.kind === "ready") expect("note" in result.body).toBe(false);
  });

  it("有差异为 true；说明去首尾空白", () => {
    const result = buildCheckBody(CHANNEL_ID, { ...GOOD_FORM, discrepancy: "found", note: "  漏登记一张取消  " });
    expect(result.kind === "ready" ? result.body : null).toMatchObject({ found_discrepancy: true, note: "漏登记一张取消" });
  });

  it("不带秒的输入补 :00", () => {
    const result = buildCheckBody(CHANNEL_ID, { ...GOOD_FORM, from: "2026-12-29T21:10", until: "2026-12-30T09:58" });
    expect(result.kind === "ready" ? result.body.checked_from : null).toBe("2026-12-29T21:10:00+08:00");
  });

  it("postManualCheck 发到 manual-checks，带提交键与正文", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: {}, request_id: "r" }), { status: 201 }));
    };
    const result = buildCheckBody(CHANNEL_ID, GOOD_FORM);
    if (result.kind !== "ready") throw new Error("正文没拼出来");
    await postManualCheck(result.body, "key-1", { fetch: send as unknown as typeof fetch });
    expect(calls[0]?.url).toBe(MANUAL_CHECKS_PATH);
    expect(calls[0]?.init.method).toBe("POST");
    expect((calls[0]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("key-1");
    expect(calls[0]?.init.body).toBe(JSON.stringify(result.body));
  });
});

describe("填到现在与从的缺省", () => {
  it("给定时刻减 1 分钟，按马来西亚时间写进输入框", () => {
    expect(fillNowValue(Date.UTC(2026, 11, 30, 1, 59, 30))).toBe("2026-12-30T09:58:30");
    // 跨日：UTC 16:00:20 是马来西亚的第二天 00:00:20，减 1 分钟回到前一天。
    expect(fillNowValue(Date.UTC(2026, 11, 29, 16, 0, 20))).toBe("2026-12-29T23:59:20");
  });

  it("fillUntilNow 只改核对到", () => {
    const ids = counterIds();
    const state = fillUntilNow(filled(ids, { ...GOOD_FORM, until: "" }), Date.UTC(2026, 11, 30, 1, 59, 0), ids);
    expect(state.form).toEqual({ ...GOOD_FORM, until: "2026-12-30T09:58:00" });
  });

  it("从缺省是上次的 checked_until；从没核对过空着", () => {
    expect(defaultFrom({ overdue: false, lastUntil: "2026-12-29T13:10:00.000000Z" })).toBe("2026-12-29T21:10:00");
    expect(defaultFrom({ overdue: true, lastUntil: null })).toBe("");
  });

  it("读到第一页时没人改过的从才换；改过就不动", () => {
    const ids = counterIds();
    const head = { overdue: false, lastUntil: "2026-12-29T13:10:00Z" };
    expect(prefillFrom(openCheckForm(ids), head).form.from).toBe("2026-12-29T21:10:00");
    const edited = editCheckForm(openCheckForm(ids), { ...EMPTY_CHECK_FORM, from: "2026-12-29T08:00:00" }, ids);
    expect(prefillFrom(edited, head).form.from).toBe("2026-12-29T08:00:00");
  });
});

// --- 回答 ---

describe("回答的归类", () => {
  const ids = counterIds();
  const { state, body } = sent(filled(ids));

  it("422 field 为 checked_until：标在核对到，中英各一份；填的内容保留", () => {
    const answer = business(422, "INVALID_REQUEST", { field: "checked_until" });
    expect(checkOutcome(answer, body, NAME)).toEqual({ kind: "untilTooLate", requestId: "req_b" });
    const after = checkAnswered(state, answer, NAME, ids).state;
    expect(shownErrors(after).until).toEqual(UNTIL_TOO_LATE);
    expect(after.form).toEqual(GOOD_FORM);
    expect(UNTIL_TOO_LATE.zh).toBe("结束时间不能晚于服务器当前时间");
    expect(UNTIL_TOO_LATE.en).toBe("The end time cannot be later than the current server time");
    // 改了核对到就去掉。
    expect(shownErrors(editCheckForm(after, { ...GOOD_FORM, until: "2026-12-30T09:00:00" }, ids)).until).toBeNull();
  });

  it("入口已停用：422 只带 channel_id 与 STATE_CONFLICT channel_not_active 写同一句", () => {
    const onlyChannel = business(422, "INVALID_REQUEST", { channel_id: CHANNEL_ID });
    const notActive = business(409, "STATE_CONFLICT", { reason: "channel_not_active" });
    for (const answer of [onlyChannel, notActive]) {
      expect(checkOutcome(answer, body, NAME)).toEqual({
        kind: "rejected",
        title: CHANNEL_INACTIVE_TITLE,
        detail: null,
        requestId: "req_b",
      });
      expect(checkAnswered(state, answer, NAME, ids).state.form).toEqual(GOOD_FORM);
    }
    expect(CHANNEL_INACTIVE_TITLE.zh).toBe("没有记下：这个平台入口已停用");
    expect(CHANNEL_INACTIVE_TITLE.en).toBe("Not recorded: this platform channel is inactive");
    // 带 field 的 422 不是停用；别的 STATE_CONFLICT 也不是。
    expect(isChannelInactive({ code: "INVALID_REQUEST", message: "m", retryable: false, details: { field: "checked_from", channel_id: CHANNEL_ID } })).toBe(false);
    expect(isChannelInactive({ code: "STATE_CONFLICT", message: "m", retryable: false, details: { reason: "other" } })).toBe(false);
  });

  it("其余的码用 errorText，填的内容保留", () => {
    const outcome = checkOutcome(business(403, "FORBIDDEN", null), body, NAME);
    expect(outcome).toMatchObject({ kind: "rejected", title: { zh: "没有这个操作的权限" } });
  });

  it("成功：写哪个平台、核对到什么时候；从换成这次核对到，其余清空，重读第一页", () => {
    const answer = success({ checked_until: "2026-12-30T01:58:00.000000Z" });
    const result = checkAnswered(state, answer, NAME, ids);
    expect(result.reload).toBe(true);
    expect(result.state.form).toEqual({ ...EMPTY_CHECK_FORM, from: "2026-12-30T09:58:00" });
    expect(result.state.fromAuto).toBe(false);
    expect(result.state.outcome).toEqual({
      kind: "recorded",
      title: recordedTitle(NAME, false),
      detail: { zh: "核对到 2026-12-30 09:58:00（UTC+8）。", en: "Checked until 2026-12-30 09:58:00 (UTC+8)." },
      discrepancy: false,
      replayed: false,
    });
    expect(result.state.submission.key).not.toBe(state.submission.key);
    // 重读到第一页也不把从换回去。
    expect(prefillFrom(result.state, { overdue: false, lastUntil: "2026-12-29T13:10:00Z" }).form.from).toBe(
      "2026-12-30T09:58:00",
    );
  });

  it("有差异的给去人工登记；带重放标记的另写之前已成功", () => {
    const found = sent(filled(ids, { ...GOOD_FORM, discrepancy: "found" }));
    const outcome = checkAnswered(found.state, success({}, true), NAME, ids).state.outcome;
    expect(outcome).toMatchObject({ kind: "recorded", discrepancy: true, replayed: true, title: recordedTitle(NAME, true) });
  });
});

describe("结果未知与放弃", () => {
  it("结果未知锁住；用同一提交重试同键同正文；放弃后换新提交键、内容保留", () => {
    const ids = counterIds();
    const { state, body } = sent(filled(ids));
    const unknown = checkAnswered(state, UNKNOWN, NAME, ids).state;
    expect(unknown.submission.phase).toBe("unknown");
    expect(formLocked(unknown)).toBe(true);
    // 锁着时改不了。
    expect(editCheckForm(unknown, { ...GOOD_FORM, note: "x" }, ids)).toBe(unknown);

    const retry = startCheckSubmit(unknown, CHANNEL_ID);
    expect(retry.kind === "send" ? { key: retry.state.submission.key, body: retry.body } : null).toEqual({
      key: state.submission.key,
      body,
    });

    const abandoned = abandonCheck(unknown, ids);
    expect(abandoned.submission.phase).toBe("editing");
    expect(abandoned.submission.key).not.toBe(state.submission.key);
    expect(abandoned.form).toEqual(GOOD_FORM);
    expect(formLocked(abandoned)).toBe(false);
  });

  it("用缺省的从、只改别的字段：放弃后重读到更新的第一页，填的内容不变", () => {
    const ids = counterIds();
    const prefilled = prefillFrom(openCheckForm(ids), { overdue: true, lastUntil: "2026-12-29T13:10:00Z" });
    expect(prefilled.form.from).toBe(GOOD_FORM.from);
    const edited = editCheckForm(prefilled, { ...GOOD_FORM, note: "对过" }, ids);
    expect(edited.fromAuto).toBe(true);

    const { state } = sent(edited);
    const unknown = checkAnswered(state, UNKNOWN, NAME, ids).state;
    const abandoned = abandonCheck(unknown, ids);
    // 那次提交其实已在服务端生效：第一页的头一条是这次核对到的时间。
    const reloaded = prefillFrom(abandoned, { overdue: false, lastUntil: "2026-12-30T01:58:00Z" });
    expect(reloaded.form).toEqual({ ...GOOD_FORM, note: "对过" });
  });
});

// --- 两栏互不影响 ---

describe("两栏互不影响", () => {
  const first = okPage(false, [rawCheck("mck_1", "2026-12-29T01:05:00Z", "2026-12-29T13:10:00Z")]);

  it("一栏读失败，另一栏照常显示", () => {
    const shopee = columnArrived(INITIAL_COLUMN, 1, FAILED);
    const tiktok = columnArrived(INITIAL_COLUMN, 1, first);
    expect(columnFailed(shopee)).not.toBeNull();
    expect(columnFailed(tiktok)).toBeNull();
    expect(channelDisplay(SHOPEE, shopee.head).showForm).toBe(false);
    expect(channelDisplay(TIKTOK, tiktok.head)).toMatchObject({ showForm: true, badge: NOT_OVERDUE_BADGE });
  });

  it("一栏提交中或结果未知，另一栏照样能改、能提交", () => {
    const ids = counterIds();
    const shopee = sent(filled(ids)).state;
    const tiktok = filled(ids);
    expect(formLocked(shopee)).toBe(true);
    expect(formLocked(tiktok)).toBe(false);
    expect(startCheckSubmit(shopee, CHANNEL_ID).kind).toBe("blocked");
    expect(startCheckSubmit(tiktok, TIKTOK.channelId).kind).toBe("send");

    const unknown = { ...shopee, submission: receive(shopee.submission, UNKNOWN, ids) };
    expect(formLocked(unknown)).toBe(true);
    const edited = editCheckForm(tiktok, { ...GOOD_FORM, note: "ok" }, ids);
    expect(edited.form.note).toBe("ok");
    expect(edited.submission.key).not.toBe(unknown.submission.key);
  });

  it("同键重发只用这一栏自己的键与正文", () => {
    const ids = counterIds();
    const a = sent(filled(ids));
    const b = sent(filled(ids, { ...GOOD_FORM, discrepancy: "found" }));
    expect(a.state.submission.key).not.toBe(b.state.submission.key);
    const aUnknown = checkAnswered(a.state, UNKNOWN, NAME, ids).state;
    const retry = startCheckSubmit({ ...aUnknown, submission: submit(receive(submit(aUnknown.submission), UNKNOWN, ids)) }, CHANNEL_ID);
    expect(retry.kind).toBe("blocked");
    const again = startCheckSubmit(aUnknown, CHANNEL_ID);
    expect(again.kind === "send" ? again.body.found_discrepancy : null).toBe(false);
  });
});
