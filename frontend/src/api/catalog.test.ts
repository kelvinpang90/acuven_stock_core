import { afterEach, describe, expect, it } from "vitest";

import { PAGE_LIMIT, canNext, firstPage } from "../lib/paging";
import type { Answer, ApiError } from "../lib/request";
import { open, receive, submit, type IdSource } from "../lib/submission";
import { dismissRelogin } from "./session";
import {
  AMOUNT_TOO_LARGE,
  BARCODE_FORMAT,
  CODE_FORMAT,
  CODE_REQUIRED,
  CONFLICT_TITLE,
  CURRENCY_FORMAT,
  INITIAL_LIST,
  INITIAL_PRODUCT_PAGE,
  INITIAL_SKU_PAGE,
  LOOKUP_EMPTY,
  MAX_SKUS,
  NAME_CONTROL,
  NAME_REQUIRED,
  NAME_TOO_LONG,
  NOT_SET,
  PRODUCTS_PATH,
  PRODUCT_CONFLICT_TITLE,
  PRODUCT_NOT_FOUND,
  REASON_CONTROL,
  REASON_TOO_LONG,
  SKUS_PATH,
  activeListingsNotice,
  addOutcome,
  buildAddSkuBody,
  buildClearBarcodeBody,
  buildCreateBody,
  buildRenameBody,
  buildUpdateBody,
  canAddSku,
  canRemoveSku,
  catalogHref,
  catalogProductHref,
  createConflictNotice,
  createConflicts,
  createdProductId,
  duplicateBarcodeText,
  duplicateCodeText,
  duplicateMarks,
  emptyAddSkuForm,
  emptySkuFields,
  endedUnknown,
  fetchProduct,
  formFromProduct,
  initialNewProduct,
  listingSkuMissing,
  mergeProductAfterReread,
  needsNameCheck,
  newProductErrors,
  newProductForm,
  newProductReducer,
  patchProduct,
  postProduct,
  postProductSku,
  postProductStatus,
  productListingsNotice,
  productPageReducer,
  productRereadAfter,
  readProduct,
  renameBlocked,
  shownRowErrors,
  checkBarcode,
  checkName,
  checkPrice,
  checkReason,
  checkSkuCode,
  clearTaken,
  currencyDigits,
  editOutcome,
  emptyListText,
  fetchSku,
  fetchSkuPage,
  formErrors,
  formFromSku,
  formatAmount,
  listArrived,
  listStatusText,
  lookUp,
  lookupInput,
  lookupPath,
  mergeAfterReread,
  mergedIntoText,
  needsCheck,
  notFoundText,
  patchSku,
  postSkuStatus,
  priceText,
  readLookup,
  readSku,
  readSkuPage,
  readStatusFilter,
  rereadAfter,
  rereadNotice,
  saveBlocked,
  skuListPath,
  skuPageReducer,
  startListLoad,
  statusOutcome,
  takenMarks,
  tooManyDecimalsText,
  wasText,
  justChangedText,
  type ListResult,
  type NewProductForm,
  type NewSkuRow,
  type Product,
  type ProductPageState,
  type Sku,
  type SkuForm,
  type SkuPageState,
} from "./catalog";

afterEach(() => {
  dismissRelogin();
});

const SKU_ID = "sku_01JFA0V3D2P5S8V1X4Z7C0E3GN";

function rawSku(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sku_id: SKU_ID,
    product_id: "prd_01JFA0V3D2P5S8V1X4Z7C0E3GA",
    sku_code: "DEMO-TEE-BLK-M",
    barcode: "9550000000017",
    name: "Demo T-shirt, black, M",
    reference_price: { amount_minor: 3990, currency: "MYR" },
    status: "active",
    product_status: "active",
    merged_into_sku_id: null,
    version: 3,
    created_at: "2026-12-20T03:32:05.000000Z",
    updated_at: "2026-12-26T02:05:27.000000Z",
    ...overrides,
  };
}

function sku(overrides: Record<string, unknown> = {}): Sku {
  const parsed = readSku(rawSku(overrides));
  if (parsed === null) throw new Error("没解析出来");
  return parsed;
}

function business(code: string, details: unknown = null, status = 409): Answer {
  return { kind: "business", status, error: { code, message: code, retryable: false, details }, requestId: "req_1", replayed: false };
}

function apiError(code: string, details: unknown = null): ApiError {
  return { code, message: code, retryable: false, details };
}

const SUCCESS: Answer = { kind: "success", status: 200, data: null, requestId: "req_ok", replayed: false };

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

type Reply = { status: number; body: unknown };

function fakeFetch(replies: Reply[], calls: Call[]): typeof fetch {
  const send = (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`没有为第 ${String(calls.length)} 个请求准备回答`);
    return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status }));
  };
  return send as unknown as typeof fetch;
}

function ok(data: unknown): Reply {
  return { status: 200, body: { data, request_id: "req_ok" } };
}

// --- 解析 ---

describe("readSku", () => {
  it("解析表示；没有条码与参考价的为 null", () => {
    const parsed = sku({ barcode: null, reference_price: null });
    expect(parsed.barcode).toBeNull();
    expect(parsed.referencePrice).toBeNull();
    expect(sku().referencePrice).toEqual({ amountMinor: 3990, currency: "MYR" });
  });

  it("形状不对为 null", () => {
    expect(readSku(rawSku({ version: "3" }))).toBeNull();
    expect(readSku(rawSku({ reference_price: { amount_minor: 1.5, currency: "MYR" } }))).toBeNull();
    expect(readSku(null)).toBeNull();
  });
});

// --- 浏览器里的格式检查（契约 §2.6 第 1 条） ---

describe("字段的格式检查", () => {
  it("编码：去首尾空白，1 到 64 个可打印 ASCII", () => {
    expect(checkSkuCode("  DEMO-1  ")).toEqual({ ok: true, value: "DEMO-1" });
    expect(checkSkuCode("DEMO 1")).toEqual({ ok: true, value: "DEMO 1" });
    expect(checkSkuCode("   ")).toEqual({ ok: false, error: CODE_REQUIRED });
    expect(checkSkuCode("DEMO-帽子")).toEqual({ ok: false, error: CODE_FORMAT });
    expect(checkSkuCode("A\tB")).toEqual({ ok: false, error: CODE_FORMAT });
    expect(checkSkuCode("A".repeat(64)).ok).toBe(true);
    expect(checkSkuCode("A".repeat(65))).toEqual({ ok: false, error: CODE_FORMAT });
  });

  it("条码：空白得 null，否则同编码", () => {
    expect(checkBarcode("  ")).toEqual({ ok: true, value: null });
    expect(checkBarcode(" 955 ")).toEqual({ ok: true, value: "955" });
    expect(checkBarcode("９５５")).toEqual({ ok: false, error: BARCODE_FORMAT });
  });

  it("名称：长度按码点数，不按 UTF-16 单元；不含控制字符", () => {
    const emoji = "😀";
    expect(emoji.length).toBe(2);
    expect(checkName(emoji.repeat(200)).ok).toBe(true);
    expect(checkName(emoji.repeat(201))).toEqual({ ok: false, error: NAME_TOO_LONG });
    expect(checkName(` ${"a".repeat(200)} `)).toEqual({ ok: true, value: "a".repeat(200) });
    expect(checkName("")).toEqual({ ok: false, error: NAME_REQUIRED });
    expect(checkName("a\u007fb")).toEqual({ ok: false, error: NAME_CONTROL });
    expect(checkName("a\nb")).toEqual({ ok: false, error: NAME_CONTROL });
  });

  it("原因：可不填；最多 500 个码点，不含控制字符", () => {
    expect(checkReason("   ")).toEqual({ ok: true, value: null });
    expect(checkReason(" 补条码 ")).toEqual({ ok: true, value: "补条码" });
    expect(checkReason("字".repeat(500)).ok).toBe(true);
    expect(checkReason("字".repeat(501))).toEqual({ ok: false, error: REASON_TOO_LONG });
    expect(checkReason("a\u0000")).toEqual({ ok: false, error: REASON_CONTROL });
  });

  it("每句提示中英各一份", () => {
    for (const text of [CODE_REQUIRED, CODE_FORMAT, BARCODE_FORMAT, NAME_REQUIRED, NAME_TOO_LONG, NAME_CONTROL, REASON_TOO_LONG, REASON_CONTROL, LOOKUP_EMPTY]) {
      expect(text.zh).toMatch(/[一-鿿]/);
      expect(text.en).toMatch(/^[\x20-\x7e]+$/);
    }
  });
});

// --- 参考价 ---

describe("参考价的换算", () => {
  it("MYR 39.90 与 3990 互换", () => {
    expect(checkPrice("MYR", "39.90")).toEqual({ ok: true, value: { amountMinor: 3990, currency: "MYR" } });
    expect(checkPrice("MYR", "39.9")).toEqual({ ok: true, value: { amountMinor: 3990, currency: "MYR" } });
    expect(formatAmount(3990, 2)).toBe("39.90");
    expect(priceText({ amountMinor: 3990, currency: "MYR" })).toBe("MYR 39.90");
    expect(formatAmount(5, 2)).toBe("0.05");
    expect(formFromSku(sku()).amount).toBe("39.90");
  });

  it("不经过浮点数：0.29 得 29，最大值也准", () => {
    expect(checkPrice("MYR", "0.29")).toEqual({ ok: true, value: { amountMinor: 29, currency: "MYR" } });
    expect(checkPrice("MYR", "1.13")).toEqual({ ok: true, value: { amountMinor: 113, currency: "MYR" } });
    expect(checkPrice("MYR", "90071992547409.91")).toEqual({
      ok: true,
      value: { amountMinor: 9007199254740991, currency: "MYR" },
    });
    expect(formatAmount(9007199254740991, 2)).toBe("90071992547409.91");
  });

  it("没有小数的币种（JPY）", () => {
    expect(currencyDigits("JPY")).toBe(0);
    expect(checkPrice("JPY", "500")).toEqual({ ok: true, value: { amountMinor: 500, currency: "JPY" } });
    expect(checkPrice("JPY", "500.5")).toEqual({ ok: false, error: tooManyDecimalsText(0) });
    expect(formatAmount(500, 0)).toBe("500");
    expect(priceText({ amountMinor: 500, currency: "JPY" })).toBe("JPY 500");
  });

  it("小数位过多、超过上限、格式不对", () => {
    expect(checkPrice("MYR", "39.999")).toEqual({ ok: false, error: tooManyDecimalsText(2) });
    expect(tooManyDecimalsText(2)).toEqual({ zh: "金额最多两位小数", en: "Use at most 2 decimal places." });
    expect(checkPrice("MYR", "90071992547409.92")).toEqual({ ok: false, error: AMOUNT_TOO_LARGE });
    expect(checkPrice("MYR", "99999999999999999999")).toEqual({ ok: false, error: AMOUNT_TOO_LARGE });
    expect(checkPrice("MYR", "-1").ok).toBe(false);
    expect(checkPrice("MYR", "1e3").ok).toBe(false);
    expect(checkPrice("myr", "1")).toEqual({ ok: false, error: CURRENCY_FORMAT });
  });

  it("金额为空得 null，币种不影响", () => {
    expect(checkPrice("MYR", "  ")).toEqual({ ok: true, value: null });
    expect(checkPrice("??", "")).toEqual({ ok: true, value: null });
  });

  it("没有参考价时币种预填 MYR、金额为空", () => {
    const form = formFromSku(sku({ reference_price: null }));
    expect(form.currency).toBe("MYR");
    expect(form.amount).toBe("");
  });
});

// --- 修改的正文 ---

describe("buildUpdateBody", () => {
  const current = sku();
  const base = formFromSku(current);

  it("只带改了的字段与 expected_version", () => {
    const result = buildUpdateBody(current, { ...base, name: " Demo tee, black, M " });
    expect(result).toEqual({ kind: "ready", body: { expected_version: 3, name: "Demo tee, black, M" } });
  });

  it("清空条码与金额得 null", () => {
    const result = buildUpdateBody(current, { ...base, barcode: "  ", amount: "" });
    expect(result).toEqual({ kind: "ready", body: { expected_version: 3, barcode: null, reference_price: null } });
  });

  it("参考价整个对象一起提交；只改大小写也算改", () => {
    const result = buildUpdateBody(current, { ...base, skuCode: "demo-tee-blk-m", amount: "42" });
    expect(result).toEqual({
      kind: "ready",
      body: {
        expected_version: 3,
        sku_code: "demo-tee-blk-m",
        reference_price: { amount_minor: 4200, currency: "MYR" },
      },
    });
  });

  it("原因填了才带", () => {
    const result = buildUpdateBody(current, { ...base, barcode: "9550000000024", reason: " 换包装 " });
    expect(result).toEqual({
      kind: "ready",
      body: { expected_version: 3, barcode: "9550000000024", reason: "换包装" },
    });
  });

  it("一个都没改时不提交（首尾空白与 39.9 写法不算改，不看原因）", () => {
    expect(buildUpdateBody(current, base)).toEqual({ kind: "noChange" });
    expect(buildUpdateBody(current, { ...base, name: ` ${base.name} `, amount: "39.9", reason: "x" })).toEqual({
      kind: "noChange",
    });
  });

  it("格式不对不提交，错误写在字段下", () => {
    const result = buildUpdateBody(current, { ...base, name: "", amount: "1.234" });
    expect(result.kind).toBe("invalid");
    const errors = formErrors({ ...base, name: "", amount: "1.234", currency: "MYR" });
    expect(errors.name).toEqual(NAME_REQUIRED);
    expect(errors.amount).toEqual(tooManyDecimalsText(2));
    expect(errors.currency).toBeNull();
    expect(formErrors({ ...base, currency: "rm" }).currency).toEqual(CURRENCY_FORMAT);
  });

  it("已合并的 SKU 只能清空条码", () => {
    const merged = sku({ status: "inactive", merged_into_sku_id: "sku_02" });
    expect(buildClearBarcodeBody(merged)).toEqual({ kind: "ready", body: { expected_version: 3, barcode: null } });
    expect(buildClearBarcodeBody(sku({ merged_into_sku_id: "sku_02", barcode: null }))).toEqual({ kind: "noChange" });
  });
});

// --- 请求 ---

describe("请求的路径与正文", () => {
  it("查找与列表的查询参数各一条，两种不混用", () => {
    expect(lookupPath("sku_code", "DEMO-1")).toBe(`${SKUS_PATH}?sku_code=DEMO-1`);
    expect(lookupPath("barcode", "955 0")).toBe(`${SKUS_PATH}?barcode=955+0`);
    expect(skuListPath("all", null)).toBe(`${SKUS_PATH}?limit=${String(PAGE_LIMIT)}`);
    expect(skuListPath("inactive", "sku_9")).toBe(`${SKUS_PATH}?status=inactive&limit=${String(PAGE_LIMIT)}&after=sku_9`);
    for (const path of [skuListPath("all", null), skuListPath("active", "sku_9")]) {
      expect(path).not.toMatch(/sku_code|barcode|ids/);
    }
    for (const path of [lookupPath("sku_code", "A"), lookupPath("barcode", "B")]) {
      expect(path).not.toMatch(/limit|after|status/);
    }
  });

  it("查找的条码或编码为空时不发请求，也不变成列表请求", async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch([], calls);
    expect(await lookUp("barcode", "   ", { fetch })).toEqual({ kind: "invalid", error: LOOKUP_EMPTY });
    expect(await lookUp("sku_code", "", { fetch })).toEqual({ kind: "invalid", error: LOOKUP_EMPTY });
    expect(await lookUp("sku_code", "帽子", { fetch })).toEqual({ kind: "invalid", error: CODE_FORMAT });
    expect(calls).toEqual([]);
  });

  it("查找去首尾空白后只带那一个参数；查到、没查到", async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch([ok({ skus: [rawSku()] }), ok({ skus: [] })], calls);
    const found = await lookUp("barcode", " 9550000000017 ", { fetch });
    expect(found.kind).toBe("found");
    expect(calls[0]?.url).toBe(`${SKUS_PATH}?barcode=9550000000017`);
    expect(await lookUp("sku_code", "DEMO-OLD", { fetch })).toEqual({ kind: "notFound", field: "sku_code" });
    expect(lookupInput("sku_code", " A ")).toEqual({ kind: "ready", value: "A" });
  });

  it("查找的回答形状不对或多于一个算失败；422 附原文", () => {
    const success = (data: unknown): Answer => ({ ...SUCCESS, data });
    expect(readLookup(success({ skus: [rawSku(), rawSku()] }), "sku_code").kind).toBe("failed");
    const invalid = readLookup(business("INVALID_REQUEST", { parameter: "sku_code" }, 422), "sku_code");
    expect(invalid).toMatchObject({ kind: "failed", detail: { zh: 'INVALID_REQUEST {"parameter":"sku_code"}' } });
  });

  it("没查到的那句：编码另写改掉的旧编码查不到", () => {
    expect(notFoundText("sku_code").zh).toContain("改掉的旧编码查不到");
    expect(notFoundText("barcode").zh).not.toContain("旧编码");
  });

  it("修改用 PATCH 带正文与提交键；停用与重新启用是没有正文的 POST", async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch([ok(rawSku()), ok(rawSku()), ok(rawSku())], calls);
    await patchSku(SKU_ID, { expected_version: 3, name: "x" }, "adm:K1", { fetch });
    await postSkuStatus(SKU_ID, "deactivate", "adm:K2", { fetch });
    await postSkuStatus(SKU_ID, "reactivate", "adm:K3", { fetch });
    expect(calls.map((call) => [call.url, call.init?.method])).toEqual([
      [`${SKUS_PATH}/${SKU_ID}`, "PATCH"],
      [`${SKUS_PATH}/${SKU_ID}/deactivate`, "POST"],
      [`${SKUS_PATH}/${SKU_ID}/reactivate`, "POST"],
    ]);
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ expected_version: 3, name: "x" }));
    expect(calls[1]?.init?.body).toBeUndefined();
    expect(calls[2]?.init?.body).toBeUndefined();
    expect((calls[1]?.init?.headers as Record<string, string>)["Idempotency-Key"]).toBe("adm:K2");
  });

  it("读 SKU：404 是不存在", async () => {
    const calls: Call[] = [];
    const reply = { status: 404, body: { error: { code: "SKU_NOT_FOUND", message: "x", retryable: false } } };
    expect(await fetchSku(SKU_ID, { fetch: fakeFetch([reply], calls) })).toEqual({ kind: "notFound" });
  });

  it("列表：解析一页；形状不对算读失败", async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch([ok({ items: [rawSku()], next_cursor: SKU_ID }), ok({ items: [{}], next_cursor: null })], calls);
    const page = await fetchSkuPage("active", null, { fetch });
    expect(page).toMatchObject({ kind: "ok", nextCursor: SKU_ID });
    expect((await fetchSkuPage("all", null, { fetch })).kind).toBe("failed");
    expect(readSkuPage({ items: "x", next_cursor: null })).toBeNull();
  });
});

// --- 列表 ---

describe("列表的状态与文字", () => {
  it("状态放查询串；认不得的当作全部", () => {
    expect(readStatusFilter("?status=inactive")).toBe("inactive");
    expect(readStatusFilter("?status=merged")).toBe("all");
    expect(readStatusFilter("")).toBe("all");
    expect(catalogHref("active")).toBe("/admin/catalog?status=active");
    expect(catalogHref()).toBe("/admin/catalog");
  });

  it("读取中不留旧内容，迟到的回答丢掉", () => {
    const page: ListResult = { kind: "ok", items: [sku()], nextCursor: SKU_ID };
    const loaded = listArrived(INITIAL_LIST, 1, page);
    expect(canNext(loaded.pager)).toBe(true);
    const next = startListLoad(firstPage(), 2);
    expect(next.view).toEqual({ kind: "loading" });
    expect(listArrived(next, 1, page)).toBe(next);
  });

  it("SKU 启用而商品停用另写；没有 SKU 的几句", () => {
    expect(listStatusText(sku({ product_status: "inactive" }))).toEqual({ zh: "启用，商品已停用", en: "Active, product inactive" });
    expect(listStatusText(sku({ status: "inactive", product_status: "inactive" })).zh).toBe("停用");
    expect(emptyListText("all")).toEqual({
      zh: "目录里还没有 SKU：先导入目录，或新建商品",
      en: "The catalog has no SKUs yet. Import a catalog or create a product.",
    });
    expect(emptyListText("inactive").en).toBe("No inactive SKUs");
  });
});

// --- 版本冲突与重读 ---

describe("mergeAfterReread", () => {
  const before = sku();
  const after = sku({ name: "Demo tee, black, M", barcode: "9550000000093", version: 4 });

  it("改过的保留并写刚被改成什么，没动过的换成新内容并写原来是什么", () => {
    const form: SkuForm = { ...formFromSku(before), name: "Demo T-shirt, black, size M", reason: "改名" };
    const merged = mergeAfterReread(before, after, form);
    expect(merged.form.name).toBe("Demo T-shirt, black, size M");
    expect(merged.form.barcode).toBe("9550000000093");
    expect(merged.form.reason).toBe("改名");
    expect(merged.marks).toEqual({
      name: justChangedText({ zh: "Demo tee, black, M", en: "Demo tee, black, M" }),
      barcode: wasText({ zh: "9550000000017", en: "9550000000017" }),
    });
    expect(merged.marks.name?.en).toBe("Just changed to Demo tee, black, M");
    expect(merged.marks.barcode?.zh).toBe("原来 9550000000017");
  });

  it("填的等于新内容的不进正文；再交用新的版本与新的提交键", () => {
    const form: SkuForm = { ...formFromSku(before), name: "Demo tee, black, M", amount: "45" };
    const merged = mergeAfterReread(before, after, form);
    expect(buildUpdateBody(after, merged.form)).toEqual({
      kind: "ready",
      body: { expected_version: 4, reference_price: { amount_minor: 4500, currency: "MYR" } },
    });

    let n = 0;
    const ids: IdSource = { key: () => `adm:K${String((n += 1))}`, ref: () => "ref" };
    const sent = submit(open({ refKind: null, sameKeyOnly: false }, ids));
    const next = receive(sent, business("VERSION_CONFLICT", { current_version: 4 }), ids);
    expect(next.key).not.toBe(sent.key);
    expect(next.phase).toBe("editing");
  });

  it("清空的条码与参考价并排写未填", () => {
    const cleared = sku({ barcode: null, reference_price: null, version: 4 });
    const merged = mergeAfterReread(before, cleared, formFromSku(before));
    expect(merged.marks.barcode).toEqual(wasText({ zh: "9550000000017", en: "9550000000017" }));
    expect(merged.marks.price).toEqual(wasText({ zh: "MYR 39.90", en: "MYR 39.90" }));
    const back = mergeAfterReread(cleared, before, { ...formFromSku(cleared), barcode: "1" });
    expect(back.marks.barcode).toEqual(justChangedText({ zh: "9550000000017", en: "9550000000017" }));
    expect(back.marks.price).toEqual(wasText(NOT_SET));
  });

  it("没有变化时不标", () => {
    expect(mergeAfterReread(before, sku({ version: 4 }), formFromSku(before)).marks).toEqual({});
  });
});

function loadedState(current: Sku, form?: SkuForm): SkuPageState {
  const state = skuPageReducer(INITIAL_SKU_PAGE, { type: "arrived", seq: 1, result: { kind: "ok", sku: current } });
  return form === undefined ? state : skuPageReducer(state, { type: "edit", form });
}

describe("skuPageReducer", () => {
  const before = sku();
  const after = sku({ barcode: "9550000000093", version: 4 });

  it("VERSION_CONFLICT：重读中不许提交，读到后并排、按钮写核对过了", () => {
    const form = { ...formFromSku(before), name: "New name" };
    let state = loadedState(before, form);
    state = skuPageReducer(state, { type: "editAnswer", answer: business("VERSION_CONFLICT") });
    expect(rereadAfter(business("VERSION_CONFLICT"), "edit")).toBe("conflict");
    state = skuPageReducer(state, { type: "read", seq: 2, purpose: "conflict" });
    expect(saveBlocked(state)).toBe(true);
    expect(rereadNotice("conflict", { kind: "rereading" }).title).toEqual(CONFLICT_TITLE);
    state = skuPageReducer(state, { type: "arrived", seq: 2, result: { kind: "ok", sku: after } });
    expect(saveBlocked(state)).toBe(false);
    expect(needsCheck(state)).toBe(true);
    expect(state.form?.name).toBe("New name");
    expect(state.form?.barcode).toBe("9550000000093");
    expect(state.sku?.version).toBe(4);
  });

  it("重读失败：不许提交，给重试", () => {
    let state = loadedState(before);
    state = skuPageReducer(state, { type: "editAnswer", answer: business("VERSION_CONFLICT") });
    state = skuPageReducer(state, { type: "read", seq: 2, purpose: "conflict" });
    const failure = { kind: "failed", text: { zh: "x", en: "x" }, requestId: "req_2" } as const;
    state = skuPageReducer(state, { type: "arrived", seq: 2, result: failure });
    expect(saveBlocked(state)).toBe(true);
    expect(state.status.kind).toBe("ok");
    expect(state.edit).toMatchObject({ kind: "reread", stage: { kind: "failed" } });
    expect(rereadNotice("conflict", { kind: "failed", failure }).retry).toBe(true);
  });

  it("停用成功后的重读用同一套：改了没保存的留着、版本换新、别人改的标出来", () => {
    const form = { ...formFromSku(before), name: "New name" };
    let state = loadedState(before, form);
    state = skuPageReducer(state, { type: "statusAnswer", answer: SUCCESS, action: "deactivate" });
    expect(rereadAfter(SUCCESS, "status")).toBe("status");
    state = skuPageReducer(state, { type: "read", seq: 2, purpose: "status" });
    const deactivated = sku({ status: "inactive", barcode: "9550000000093", version: 5 });
    state = skuPageReducer(state, { type: "arrived", seq: 2, result: { kind: "ok", sku: deactivated } });
    expect(state.form?.name).toBe("New name");
    expect(state.form?.barcode).toBe("9550000000093");
    expect(state.marks.barcode).toEqual(wasText({ zh: "9550000000017", en: "9550000000017" }));
    expect(state.statusOutcome).toEqual({ kind: "done", action: "deactivate", replayed: false });
    if (state.sku === null || state.form === null) throw new Error("没读到");
    expect(buildUpdateBody(state.sku, state.form)).toMatchObject({ body: { expected_version: 5, name: "New name" } });
  });

  it("SKU_MERGED：重读后按已合并的显示，没保存的修改不保留，写明这次没有保存", () => {
    let state = loadedState(before, { ...formFromSku(before), name: "New name" });
    state = skuPageReducer(state, { type: "editAnswer", answer: business("SKU_MERGED") });
    expect(rereadAfter(business("SKU_MERGED"), "edit")).toBe("merged");
    state = skuPageReducer(state, { type: "read", seq: 2, purpose: "merged" });
    const merged = sku({ status: "inactive", merged_into_sku_id: "sku_02", version: 4 });
    state = skuPageReducer(state, { type: "arrived", seq: 2, result: { kind: "ok", sku: merged } });
    expect(state.form).toEqual(formFromSku(merged));
    expect(state.marks).toEqual({});
    expect(state.edit).toEqual({ kind: "reread", reason: "merged", stage: { kind: "ready" } });
    expect(rereadNotice("merged", { kind: "ready" }).title.zh).toContain("这次没有保存");
    expect(mergedIntoText(null, "sku_02").zh).toBe("这个 SKU 已合并到 sku_02");
    expect(mergedIntoText(sku({ sku_code: "DEMO-TEE-BLK-M" }), "sku_02").en).toBe("This SKU was merged into DEMO-TEE-BLK-M");
  });

  it("迟到的读丢掉", () => {
    let state = loadedState(before);
    state = skuPageReducer(state, { type: "read", seq: 3, purpose: "reload" });
    expect(skuPageReducer(state, { type: "arrived", seq: 2, result: { kind: "notFound" } })).toBe(state);
  });

  it("占用标记：标在字段下，改了那个字段就清掉", () => {
    let state = loadedState(before);
    const conflicts = [
      { field: "sku_code", value: "DEMO-OLD", code: "SKU_CODE_RETIRED" },
      { field: "barcode", value: "955", code: "BARCODE_TAKEN" },
    ];
    state = skuPageReducer(state, { type: "editAnswer", answer: business("SKU_CODE_RETIRED", { conflicts }) });
    expect(Object.keys(state.taken).sort()).toEqual(["barcode", "skuCode"]);
    expect(state.edit).toEqual({ kind: "none" });
    if (state.form === null) throw new Error("没有表单");
    state = skuPageReducer(state, { type: "edit", form: { ...state.form, barcode: "956" } });
    expect(Object.keys(state.taken)).toEqual(["skuCode"]);
  });

  it("没有改动的提示改了内容就消失", () => {
    let state = skuPageReducer(loadedState(before), { type: "noChange" });
    expect(state.edit.kind).toBe("noChange");
    state = skuPageReducer(state, { type: "edit", form: { ...formFromSku(before), name: "x" } });
    expect(state.edit.kind).toBe("none");
  });
});

// --- 占用码与还挂着平台商品 ---

describe("takenMarks", () => {
  it("两处同时冲突都标出，按 details.conflicts 的 field 与 code", () => {
    const marks = takenMarks(
      apiError("SKU_CODE_TAKEN", {
        conflicts: [
          { field: "sku_code", value: "A", code: "SKU_CODE_TAKEN" },
          { field: "barcode", value: "B", code: "BARCODE_TAKEN" },
        ],
      }),
    );
    expect(marks?.skuCode?.zh).toBe("这个编码已被别的 SKU 使用，请换一个");
    expect(marks?.barcode?.en).toBe("Another SKU uses this barcode. Enter a different one.");
  });

  it("退役编码另一句；没带 details 时按顶层码标；别的码为 null", () => {
    const retired = takenMarks(apiError("SKU_CODE_RETIRED", { conflicts: [{ field: "sku_code", value: "A", code: "SKU_CODE_RETIRED" }] }));
    expect(retired?.skuCode?.zh).toContain("以前用过");
    expect(takenMarks(apiError("BARCODE_TAKEN"))).toEqual({ barcode: expect.any(Object) as unknown });
    expect(takenMarks(apiError("VERSION_CONFLICT"))).toBeNull();
    expect(editOutcome(business("BARCODE_TAKEN"))).toEqual({ kind: "none" });
  });

  it("只清改了的字段", () => {
    const form = formFromSku(sku());
    const marks = { skuCode: CODE_FORMAT, barcode: BARCODE_FORMAT };
    expect(clearTaken(marks, form, { ...form, skuCode: "B" })).toEqual({ barcode: BARCODE_FORMAT });
    expect(clearTaken(marks, form, { ...form, name: "B" })).toEqual(marks);
  });
});

describe("SKU_HAS_ACTIVE_LISTINGS", () => {
  it("写出 details.listing_ids 的个数与先解除再停用", () => {
    const notice = activeListingsNotice(apiError("SKU_HAS_ACTIVE_LISTINGS", { listing_ids: ["lst_1", "lst_2"] }));
    expect(notice.title).toEqual({
      zh: "没有停用：还挂着 2 个平台商品",
      en: "Not deactivated: 2 platform listings are still linked",
    });
    expect(notice.detail.zh).toBe("平台还在卖它。先解除，再停用。");
    expect(activeListingsNotice(apiError("SKU_HAS_ACTIVE_LISTINGS", { listing_ids: ["lst_1"] })).title.en).toBe(
      "Not deactivated: 1 platform listing is still linked",
    );
  });

  it("停用的结果：被拒带个数，成功要重读", () => {
    const outcome = statusOutcome(business("SKU_HAS_ACTIVE_LISTINGS", { listing_ids: ["a", "b", "c"] }), "deactivate");
    expect(outcome).toMatchObject({ kind: "rejected", rejection: { title: { zh: "没有停用：还挂着 3 个平台商品" } } });
    expect(rereadAfter(business("SKU_HAS_ACTIVE_LISTINGS"), "status")).toBeNull();
    expect(statusOutcome(SUCCESS, "reactivate")).toEqual({ kind: "done", action: "reactivate", replayed: false });
  });
});

// ===================== 商品（CORE-TASK-173） =====================

const PRODUCT_ID = "prd_01JFA0V3C8N2R6T9W4Y7B1D5KM";
const OTHER_SKU_ID = "sku_01JFA0V3D2P5S8V1X4Z7C0E3GP";

function rawProduct(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    product_id: PRODUCT_ID,
    name: "Demo T-shirt",
    status: "active",
    version: 2,
    created_at: "2026-12-20T03:32:05.000000Z",
    updated_at: "2026-12-26T02:05:27.000000Z",
    skus: [rawSku({ product_id: PRODUCT_ID })],
    ...overrides,
  };
}

function product(overrides: Record<string, unknown> = {}): Product {
  const parsed = readProduct(rawProduct(overrides));
  if (parsed === null) throw new Error("没解析出来");
  return parsed;
}

function row(key: number, fields: Partial<NewSkuRow> = {}): NewSkuRow {
  return { key, ...emptySkuFields(), ...fields };
}

function newForm(skus: NewSkuRow[], extra: Partial<NewProductForm> = {}): NewProductForm {
  return { ...newProductForm(), name: "Demo bucket hat", skus, nextKey: skus.length + 1, ...extra };
}

const UNKNOWN: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };

describe("readProduct 与站内路径", () => {
  it("解析商品与它的 SKU；任一 SKU 形状不对为 null", () => {
    const parsed = product();
    expect(parsed).toMatchObject({ productId: PRODUCT_ID, name: "Demo T-shirt", status: "active", version: 2 });
    expect(parsed.skus.map((item) => item.skuCode)).toEqual(["DEMO-TEE-BLK-M"]);
    expect(readProduct(rawProduct({ skus: [rawSku(), { sku_id: "x" }] }))).toBeNull();
    expect(readProduct(rawProduct({ skus: null }))).toBeNull();
    expect(readProduct(rawProduct({ version: "2" }))).toBeNull();
  });

  it("商品页的路径", () => {
    expect(catalogProductHref(PRODUCT_ID)).toBe(`/admin/catalog/products/${PRODUCT_ID}`);
    expect(catalogProductHref("a/b")).toBe("/admin/catalog/products/a%2Fb");
  });

  it("读商品：404 是不存在，形状不对算读失败", async () => {
    const calls: Call[] = [];
    const missing = { status: 404, body: { error: { code: "PRODUCT_NOT_FOUND", message: "x", retryable: false } } };
    const fetch = fakeFetch([ok(rawProduct()), missing, ok({ product_id: PRODUCT_ID })], calls);
    expect(await fetchProduct(PRODUCT_ID, { fetch })).toMatchObject({ kind: "ok", product: { productId: PRODUCT_ID } });
    expect(await fetchProduct(PRODUCT_ID, { fetch })).toEqual({ kind: "notFound" });
    const bad = await fetchProduct(PRODUCT_ID, { fetch });
    expect(bad).toMatchObject({ kind: "failed", text: { zh: "服务暂时不可用，没有读到这个商品" } });
    expect(calls[0]?.url).toBe(`${PRODUCTS_PATH}/${PRODUCT_ID}`);
  });
});

describe("新建商品的正文", () => {
  it("空的条码、参考价与原因不带；各字段去首尾空白", () => {
    const form = newForm(
      [
        row(1, { skuCode: " DEMO-HAT-RED ", name: "Demo bucket hat, red", barcode: "9550000000079", amount: "35" }),
        row(2, { skuCode: "DEMO-HAT-BLU", name: "Demo bucket hat, blue", barcode: "  ", amount: "" }),
      ],
      { name: " Demo bucket hat ", reason: "   " },
    );
    expect(buildCreateBody(form)).toEqual({
      kind: "ready",
      body: {
        name: "Demo bucket hat",
        skus: [
          {
            sku_code: "DEMO-HAT-RED",
            name: "Demo bucket hat, red",
            barcode: "9550000000079",
            reference_price: { amount_minor: 3500, currency: "MYR" },
          },
          { sku_code: "DEMO-HAT-BLU", name: "Demo bucket hat, blue" },
        ],
      },
    });
  });

  it("原因填了才带", () => {
    const form = newForm([row(1, { skuCode: "DEMO-HAT-RED", name: "Red" })], { reason: " 新款 " });
    expect(buildCreateBody(form)).toEqual({
      kind: "ready",
      body: { name: "Demo bucket hat", skus: [{ sku_code: "DEMO-HAT-RED", name: "Red" }], reason: "新款" },
    });
  });

  it("格式不对不提交，错误按 SKU 写在字段下", () => {
    const result = buildCreateBody(newForm([row(1, { skuCode: "帽子", name: "", amount: "1.234" })], { name: "" }));
    if (result.kind !== "invalid") throw new Error("应当不合格");
    expect(result.errors.name).toEqual(NAME_REQUIRED);
    expect(result.errors.skus[0]?.skuCode).toEqual(CODE_FORMAT);
    expect(result.errors.skus[0]?.name).toEqual(NAME_REQUIRED);
    expect(result.errors.skus[0]?.amount).toEqual(tooManyDecimalsText(2));
  });

  it("一到一百个 SKU：只剩一个时不能移除，满一百不能再加", () => {
    let state = initialNewProduct();
    expect(state.form.skus).toHaveLength(1);
    expect(canRemoveSku(state.form)).toBe(false);
    expect(newProductReducer(state, { type: "removeSku", index: 0 })).toBe(state);
    for (let i = 1; i < MAX_SKUS; i += 1) state = newProductReducer(state, { type: "addSku" });
    expect(state.form.skus).toHaveLength(MAX_SKUS);
    expect(canAddSku(state.form)).toBe(false);
    expect(newProductReducer(state, { type: "addSku" })).toBe(state);
    expect(new Set(state.form.skus.map((item) => item.key)).size).toBe(MAX_SKUS);
    const removed = newProductReducer(state, { type: "removeSku", index: 3 });
    expect(removed.form.skus).toHaveLength(MAX_SKUS - 1);
    expect(removed.form.skus.map((item) => item.key)).not.toContain(4);
  });
});

describe("表单里编码与条码互相重复", () => {
  it("按 ASCII 不分大小写，标在后一个上；空条码不算重复", () => {
    const rows = [
      row(1, { skuCode: "DEMO-HAT", name: "a", barcode: "ABC1" }),
      row(2, { skuCode: " demo-hat ", name: "b", barcode: "" }),
      row(3, { skuCode: "DEMO-CAP", name: "c", barcode: "abc1" }),
      row(4, { skuCode: "DEMO-X", name: "d", barcode: "  " }),
    ];
    expect(duplicateMarks(rows)).toEqual([{}, { skuCode: duplicateCodeText(1) }, { barcode: duplicateBarcodeText(1) }, {}]);
    const errors = newProductErrors(newForm(rows));
    expect(errors.skus[0]).toEqual(shownRowErrors(null, {}));
    expect(errors.skus[1]?.skuCode).toEqual(duplicateCodeText(1));
    expect(errors.skus[2]?.barcode?.en).toBe(
      "SKU 1 already has this barcode (upper and lower case count as the same). Enter a different one.",
    );
    expect(buildCreateBody(newForm(rows)).kind).toBe("invalid");
  });

  it("三个一样的都标在后面，写和第一个重复；格式不对的只报格式", () => {
    const same = [row(1, { skuCode: "A" }), row(2, { skuCode: "a" }), row(3, { skuCode: "A" })];
    expect(duplicateMarks(same).map((marks) => marks.skuCode)).toEqual([undefined, duplicateCodeText(1), duplicateCodeText(1)]);
    const bad = [row(1, { skuCode: "帽子" }), row(2, { skuCode: "帽子" })];
    expect(duplicateMarks(bad)).toEqual([{}, {}]);
    expect(newProductErrors(newForm(bad)).skus[1]?.skuCode).toEqual(CODE_FORMAT);
  });
});

describe("新建时与现有目录冲突（409）", () => {
  const conflicts = [
    { index: 0, field: "barcode", value: "9550000000017", code: "BARCODE_TAKEN" },
    { index: 1, field: "sku_code", value: "DEMO-TEE-BLK-M", code: "SKU_CODE_TAKEN" },
    { index: 1, field: "barcode", value: "9550000000024", code: "BARCODE_TAKEN" },
  ];

  it("按 index 与 field 标到对应的 SKU，几处一次全标", () => {
    const result = createConflicts(apiError("SKU_CODE_TAKEN", { conflicts }), 2);
    expect(result?.count).toBe(3);
    expect(result?.marks[0]?.barcode?.zh).toBe("这个条码已被别的 SKU 使用，请换一个");
    expect(result?.marks[0]?.skuCode).toBeUndefined();
    expect(Object.keys(result?.marks[1] ?? {}).sort()).toEqual(["barcode", "skuCode"]);
    expect(createConflicts(apiError("VERSION_CONFLICT"), 2)).toBeNull();
  });

  it("越界、不带 index 的不标；冲突提示写几处、写一个都没有建", () => {
    const odd = [
      { index: 5, field: "sku_code", code: "SKU_CODE_TAKEN" },
      { field: "barcode", code: "BARCODE_TAKEN" },
      { index: 0, field: "sku_code", code: "SKU_CODE_RETIRED" },
    ];
    const result = createConflicts(apiError("SKU_CODE_TAKEN", { conflicts: odd }), 1);
    expect(result?.count).toBe(1);
    expect(result?.marks[0]?.skuCode?.zh).toContain("以前用过");
    expect(createConflictNotice(2).title).toEqual({
      zh: "没有新建：有 2 处和现有的 SKU 冲突",
      en: "Not created: 2 fields clash with existing SKUs",
    });
    expect(createConflictNotice(1).title.en).toBe("Not created: 1 field clashes with an existing SKU");
    expect(createConflictNotice(2).detail.zh).toBe("改好标出的几处再提交。商品和 SKU 一个都没有建。");
  });

  it("改了哪个字段清哪个；加或移除 SKU 之后旧的标记全部清掉", () => {
    let state = newProductReducer(initialNewProduct(), { type: "addSku" });
    state = newProductReducer(state, { type: "answer", answer: business("SKU_CODE_TAKEN", { conflicts }) });
    expect(state.outcome).toEqual({ kind: "conflict", count: 3 });
    expect(shownRowErrors(null, state.taken[1] ?? {}).skuCode?.en).toBe("Another SKU uses this code. Enter a different one.");
    const [first, second] = state.form.skus;
    if (first === undefined || second === undefined) throw new Error("少了 SKU");
    state = newProductReducer(state, { type: "edit", form: { ...state.form, skus: [first, { ...second, skuCode: "DEMO-NEW" }] } });
    expect(Object.keys(state.taken[1] ?? {})).toEqual(["barcode"]);
    expect(Object.keys(state.taken[0] ?? {})).toEqual(["barcode"]);
    expect(state.outcome.kind).toBe("conflict");
    expect(newProductReducer(state, { type: "addSku" })).toMatchObject({ taken: [], outcome: { kind: "none" } });
    expect(newProductReducer(state, { type: "removeSku", index: 0 })).toMatchObject({ taken: [], outcome: { kind: "none" } });
  });

  it("格式错误优先于占用标记；占用码没带 details 时按顶层码写一句", () => {
    const format = { skuCode: CODE_FORMAT, name: null, barcode: null, currency: null, amount: null };
    expect(shownRowErrors(format, { skuCode: BARCODE_FORMAT, barcode: BARCODE_FORMAT })).toMatchObject({
      skuCode: CODE_FORMAT,
      barcode: BARCODE_FORMAT,
    });
    const state = newProductReducer(initialNewProduct(), { type: "answer", answer: business("BARCODE_TAKEN") });
    expect(state.outcome).toMatchObject({ kind: "rejected", rejection: { detail: { zh: "改好标出的几处再提交。商品和 SKU 一个都没有建。" } } });
  });

  it("成功读出新商品的 ID；读不出时写已新建", () => {
    expect(createdProductId({ ...SUCCESS, data: rawProduct() })).toBe(PRODUCT_ID);
    expect(createdProductId({ ...SUCCESS, data: {} })).toBeNull();
    expect(newProductReducer(initialNewProduct(), { type: "answer", answer: SUCCESS }).outcome).toEqual({
      kind: "createdUnread",
      requestId: "req_ok",
    });
    expect(newProductReducer(initialNewProduct(), { type: "answer", answer: { ...SUCCESS, data: rawProduct() } }).outcome).toEqual({
      kind: "none",
    });
  });
});

describe("商品的请求", () => {
  it("新建与加 SKU 是带正文的 POST，改名称是 PATCH，停用与重新启用是没有正文的 POST", async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch([ok(rawProduct()), ok(rawSku()), ok(rawProduct()), ok(rawProduct()), ok(rawProduct())], calls);
    await postProduct({ name: "P", skus: [{ sku_code: "A", name: "a" }] }, "adm:K1", { fetch });
    await postProductSku(PRODUCT_ID, { sku_code: "B", name: "b" }, "adm:K2", { fetch });
    await patchProduct(PRODUCT_ID, { expected_version: 2, name: "Q" }, "adm:K3", { fetch });
    await postProductStatus(PRODUCT_ID, "deactivate", "adm:K4", { fetch });
    await postProductStatus(PRODUCT_ID, "reactivate", "adm:K5", { fetch });
    expect(calls.map((call) => [call.url, call.init?.method])).toEqual([
      [PRODUCTS_PATH, "POST"],
      [`${PRODUCTS_PATH}/${PRODUCT_ID}/skus`, "POST"],
      [`${PRODUCTS_PATH}/${PRODUCT_ID}`, "PATCH"],
      [`${PRODUCTS_PATH}/${PRODUCT_ID}/deactivate`, "POST"],
      [`${PRODUCTS_PATH}/${PRODUCT_ID}/reactivate`, "POST"],
    ]);
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ name: "P", skus: [{ sku_code: "A", name: "a" }] }));
    expect(calls[2]?.init?.body).toBe(JSON.stringify({ expected_version: 2, name: "Q" }));
    expect(calls[3]?.init?.body).toBeUndefined();
    expect(calls[4]?.init?.body).toBeUndefined();
    expect((calls[1]?.init?.headers as Record<string, string>)["Idempotency-Key"]).toBe("adm:K2");
  });
});

describe("加一个 SKU 的正文", () => {
  const base: SkuForm = { ...emptyAddSkuForm(), skuCode: " DEMO-TEE-BLK-XL ", name: "Demo T-shirt, black, XL" };

  it("空的条码、参考价与原因不带；币种预填 MYR", () => {
    expect(emptyAddSkuForm().currency).toBe("MYR");
    expect(buildAddSkuBody(base)).toEqual({
      kind: "ready",
      body: { sku_code: "DEMO-TEE-BLK-XL", name: "Demo T-shirt, black, XL" },
    });
    expect(buildAddSkuBody({ ...base, barcode: "955", amount: "39.9", reason: " 新尺码 " })).toEqual({
      kind: "ready",
      body: {
        sku_code: "DEMO-TEE-BLK-XL",
        name: "Demo T-shirt, black, XL",
        barcode: "955",
        reference_price: { amount_minor: 3990, currency: "MYR" },
        reason: "新尺码",
      },
    });
  });

  it("格式不对不提交", () => {
    expect(buildAddSkuBody({ ...base, skuCode: "" })).toMatchObject({ kind: "invalid", errors: { skuCode: CODE_REQUIRED } });
    expect(buildAddSkuBody({ ...base, reason: "a\nb" })).toMatchObject({ kind: "invalid", errors: { reason: REASON_CONTROL } });
  });
});

describe("改商品名称的正文", () => {
  const current = product();

  it("带 expected_version 与改了的名称；原因填了才带", () => {
    expect(buildRenameBody(current, { name: " Demo tee ", reason: "" })).toEqual({
      kind: "ready",
      body: { expected_version: 2, name: "Demo tee" },
    });
    expect(buildRenameBody(current, { name: "Demo tee", reason: " 统一叫法 " })).toEqual({
      kind: "ready",
      body: { expected_version: 2, name: "Demo tee", reason: "统一叫法" },
    });
  });

  it("没改时不提交（首尾空白不算改，不看原因）；只改大小写算改", () => {
    expect(buildRenameBody(current, formFromProduct(current))).toEqual({ kind: "noChange" });
    expect(buildRenameBody(current, { name: " Demo T-shirt ", reason: "x" })).toEqual({ kind: "noChange" });
    expect(buildRenameBody(current, { name: "demo t-shirt", reason: "" })).toMatchObject({ body: { name: "demo t-shirt" } });
  });

  it("格式不对不提交", () => {
    expect(buildRenameBody(current, { name: "", reason: "" })).toMatchObject({ kind: "invalid", errors: { name: NAME_REQUIRED } });
    expect(buildRenameBody(current, { name: "x", reason: "a\u0000" })).toMatchObject({
      kind: "invalid",
      errors: { reason: REASON_CONTROL },
    });
  });
});

function loadedProduct(current: Product = product()): ProductPageState {
  return productPageReducer(INITIAL_PRODUCT_PAGE, { type: "arrived", seq: 1, result: { kind: "ok", product: current } });
}

describe("productPageReducer", () => {
  const before = product();

  it("改名称遇 VERSION_CONFLICT：与 SKU 页同一套并排，标题写别人刚改过这个商品", () => {
    let state = productPageReducer(loadedProduct(before), { type: "edit", form: { name: "Demo tee", reason: "改名" } });
    state = productPageReducer(state, { type: "editAnswer", answer: business("VERSION_CONFLICT", { current_version: 3 }) });
    expect(productRereadAfter(business("VERSION_CONFLICT"), "edit", before)).toBe("conflict");
    state = productPageReducer(state, { type: "read", seq: 2, purpose: "conflict" });
    expect(renameBlocked(state)).toBe(true);
    const after = product({ name: "Demo T-shirt 2", version: 3 });
    state = productPageReducer(state, { type: "arrived", seq: 2, result: { kind: "ok", product: after } });
    expect(renameBlocked(state)).toBe(false);
    expect(needsNameCheck(state)).toBe(true);
    expect(state.form).toEqual({ name: "Demo tee", reason: "改名" });
    expect(state.marks.name).toEqual(justChangedText({ zh: "Demo T-shirt 2", en: "Demo T-shirt 2" }));
    expect(rereadNotice("conflict", { kind: "ready" }, PRODUCT_CONFLICT_TITLE).title).toEqual({
      zh: "别人刚改过这个商品",
      en: "Someone else just changed this product",
    });
    if (state.product === null || state.form === null) throw new Error("没读到");
    expect(buildRenameBody(state.product, state.form)).toMatchObject({ body: { expected_version: 3, name: "Demo tee" } });
  });

  it("没动过的名称换成新的，旁边写原来是什么", () => {
    const after = product({ name: "Demo tee", version: 3 });
    const merged = mergeProductAfterReread(before, after, formFromProduct(before));
    expect(merged.form.name).toBe("Demo tee");
    expect(merged.marks.name).toEqual(wasText({ zh: "Demo T-shirt", en: "Demo T-shirt" }));
    expect(mergeProductAfterReread(before, product({ version: 3 }), formFromProduct(before)).marks).toEqual({});
  });

  it("停用之后重读：没保存的名称与原因留着，版本换成新的", () => {
    let state = productPageReducer(loadedProduct(before), { type: "edit", form: { name: "New name", reason: "改名" } });
    state = productPageReducer(state, { type: "statusAnswer", answer: SUCCESS, action: "deactivate" });
    expect(productRereadAfter(SUCCESS, "status", before)).toBe("status");
    state = productPageReducer(state, { type: "read", seq: 2, purpose: "status" });
    expect(renameBlocked(state)).toBe(true);
    const deactivated = product({ status: "inactive", version: 3 });
    state = productPageReducer(state, { type: "arrived", seq: 2, result: { kind: "ok", product: deactivated } });
    expect(state.form).toEqual({ name: "New name", reason: "改名" });
    expect(state.marks).toEqual({});
    expect(state.statusOutcome).toEqual({ kind: "done", action: "deactivate", replayed: false });
    if (state.product === null || state.form === null) throw new Error("没读到");
    expect(buildRenameBody(state.product, state.form)).toEqual({
      kind: "ready",
      body: { expected_version: 3, name: "New name", reason: "改名" },
    });
  });

  it("重新启用与加 SKU 之后的重读同样留着没保存的名称；改名称成功后换成读到的", () => {
    let state = productPageReducer(loadedProduct(product({ status: "inactive" })), {
      type: "edit",
      form: { name: "Draft", reason: "" },
    });
    state = productPageReducer(state, { type: "read", seq: 2, purpose: "status" });
    state = productPageReducer(state, { type: "arrived", seq: 2, result: { kind: "ok", product: product({ version: 3 }) } });
    expect(state.form?.name).toBe("Draft");
    state = productPageReducer(state, { type: "read", seq: 3, purpose: "added" });
    state = productPageReducer(state, { type: "arrived", seq: 3, result: { kind: "ok", product: product({ version: 3 }) } });
    expect(state.form?.name).toBe("Draft");
    state = productPageReducer(state, { type: "editAnswer", answer: SUCCESS });
    expect(productRereadAfter(SUCCESS, "edit", null)).toBe("saved");
    state = productPageReducer(state, { type: "read", seq: 4, purpose: "saved" });
    state = productPageReducer(state, { type: "arrived", seq: 4, result: { kind: "ok", product: product({ name: "Draft", version: 4 }) } });
    expect(state.form).toEqual({ name: "Draft", reason: "" });
    expect(state.edit).toEqual({ kind: "saved", replayed: false });
  });

  it("没有改动的提示改了内容就消失；迟到的读丢掉", () => {
    let state = productPageReducer(loadedProduct(before), { type: "noChange" });
    expect(state.edit.kind).toBe("noChange");
    state = productPageReducer(state, { type: "edit", form: { name: "x", reason: "" } });
    expect(state.edit.kind).toBe("none");
    state = productPageReducer(state, { type: "read", seq: 3, purpose: "reload" });
    expect(productPageReducer(state, { type: "arrived", seq: 2, result: { kind: "notFound" } })).toBe(state);
  });

  it("改名称被拒为不存在时写这个商品不存在", () => {
    const state = productPageReducer(loadedProduct(before), {
      type: "editAnswer",
      answer: business("PRODUCT_NOT_FOUND", null, 404),
    });
    expect(state.edit).toMatchObject({ kind: "rejected", rejection: { title: PRODUCT_NOT_FOUND } });
  });
});

describe("商品页加一个 SKU", () => {
  const filled: SkuForm = { ...emptyAddSkuForm(), skuCode: "DEMO-TEE-BLK-XL", name: "XL", barcode: "955" };

  it("冲突不带 index，直接按 field 标；改了那个字段就清掉", () => {
    let state = productPageReducer(loadedProduct(), { type: "openAdd" });
    state = productPageReducer(state, { type: "addEdit", form: filled });
    const conflicts = [
      { field: "sku_code", value: "DEMO-TEE-BLK-XL", code: "SKU_CODE_RETIRED" },
      { field: "barcode", value: "955", code: "BARCODE_TAKEN" },
    ];
    const answer = business("SKU_CODE_RETIRED", { conflicts });
    state = productPageReducer(state, { type: "addAnswer", answer });
    expect(addOutcome(answer)).toEqual({ kind: "none" });
    expect(state.adding).toBe(true);
    expect(state.addTaken.skuCode?.zh).toBe("这个编码别的 SKU 以前用过，不能再用，请换一个");
    expect(state.addTaken.barcode?.zh).toBe("这个条码已被别的 SKU 使用，请换一个");
    state = productPageReducer(state, { type: "addEdit", form: { ...state.addForm, barcode: "956" } });
    expect(Object.keys(state.addTaken)).toEqual(["skuCode"]);
  });

  it("加上了：收起、表单清空、要重读", () => {
    let state = productPageReducer(loadedProduct(), { type: "openAdd" });
    state = productPageReducer(state, { type: "addEdit", form: filled });
    state = productPageReducer(state, { type: "addAnswer", answer: SUCCESS });
    expect(state.adding).toBe(false);
    expect(state.addForm).toEqual(emptyAddSkuForm());
    expect(state.addOutcome).toEqual({ kind: "added", replayed: false });
    expect(productRereadAfter(SUCCESS, "add", null)).toBe("added");
  });

  it("结果未知：自动重读一次 SKU 列表，读失败写明不是最新的；表单内容不动", () => {
    expect(endedUnknown(UNKNOWN)).toBe(true);
    expect(endedUnknown(business("SKU_CODE_TAKEN"))).toBe(false);
    let state = productPageReducer(loadedProduct(), { type: "openAdd" });
    state = productPageReducer(state, { type: "addEdit", form: filled });
    state = productPageReducer(state, { type: "addAnswer", answer: UNKNOWN });
    state = productPageReducer(state, { type: "read", seq: 2, purpose: "checkAdd" });
    expect(state.listCheck).toEqual({ kind: "reading" });
    const failure = { kind: "failed", text: { zh: "x", en: "x" }, requestId: "req_2" } as const;
    const failedState = productPageReducer(state, { type: "arrived", seq: 2, result: failure });
    expect(failedState.listCheck).toEqual({ kind: "stale", failure });
    expect(failedState.status.kind).toBe("ok");
    expect(failedState.addForm).toEqual(filled);
    expect(failedState.adding).toBe(true);
    const fresh = product({ skus: [rawSku(), rawSku({ sku_id: OTHER_SKU_ID, sku_code: "DEMO-TEE-BLK-XL" })] });
    const freshState = productPageReducer(state, { type: "arrived", seq: 2, result: { kind: "ok", product: fresh } });
    expect(freshState.listCheck).toEqual({ kind: "fresh" });
    expect(freshState.product?.skus).toHaveLength(2);
    expect(freshState.addForm).toEqual(filled);
  });
});

describe("停用商品被拒：某个 SKU 还挂着平台商品", () => {
  const current = product();

  it("写出是哪个 SKU 的编码与还挂着几个", () => {
    const error = apiError("SKU_HAS_ACTIVE_LISTINGS", { sku_id: SKU_ID, listing_ids: ["lst_1", "lst_2"] });
    expect(productListingsNotice(error, current.skus)).toEqual({
      title: {
        zh: "没有停用：DEMO-TEE-BLK-M 还挂着 2 个平台商品",
        en: "Not deactivated: DEMO-TEE-BLK-M still has 2 platform listings",
      },
      detail: {
        zh: "平台还在卖它。先解除，再停用商品。",
        en: "The platforms are still selling it. Unlink them, then deactivate the product.",
      },
    });
    const one = apiError("SKU_HAS_ACTIVE_LISTINGS", { sku_id: SKU_ID, listing_ids: ["lst_1"] });
    expect(productListingsNotice(one, current.skus).title.en).toBe("Not deactivated: DEMO-TEE-BLK-M still has 1 platform listing");
    expect(listingSkuMissing(error, current)).toBe(false);
    expect(productRereadAfter(business("SKU_HAS_ACTIVE_LISTINGS", error.details), "status", current)).toBeNull();
  });

  it("找不到编码时重读一次，仍没有就显示 ID", () => {
    const error = apiError("SKU_HAS_ACTIVE_LISTINGS", { sku_id: OTHER_SKU_ID, listing_ids: ["lst_1", "lst_2", "lst_3"] });
    expect(listingSkuMissing(error, current)).toBe(true);
    expect(productRereadAfter(business("SKU_HAS_ACTIVE_LISTINGS", error.details), "status", current)).toBe("listings");
    expect(productListingsNotice(error, current.skus).title.zh).toBe(`没有停用：${OTHER_SKU_ID} 还挂着 3 个平台商品`);
    const reread = product({ skus: [rawSku(), rawSku({ sku_id: OTHER_SKU_ID, sku_code: "DEMO-TEE-WHT-M" })] });
    expect(productListingsNotice(error, reread.skus).title.zh).toBe("没有停用：DEMO-TEE-WHT-M 还挂着 3 个平台商品");
  });

  it("结果留着原始错误，按当时读到的 SKU 找编码；没带 sku_id 时退回只写个数", () => {
    let state = productPageReducer(loadedProduct(current), { type: "statusSent" });
    const answer = business("SKU_HAS_ACTIVE_LISTINGS", { sku_id: SKU_ID, listing_ids: ["a"] });
    state = productPageReducer(state, { type: "statusAnswer", answer, action: "deactivate" });
    expect(state.statusOutcome).toMatchObject({ kind: "listings", requestId: "req_1" });
    const bare = apiError("SKU_HAS_ACTIVE_LISTINGS", { listing_ids: ["a", "b"] });
    expect(productListingsNotice(bare, current.skus).title.zh).toBe("没有停用：还挂着 2 个平台商品");
    expect(productListingsNotice(apiError("SKU_HAS_ACTIVE_LISTINGS", { sku_id: SKU_ID }), current.skus).title.en).toBe(
      "Not deactivated: DEMO-TEE-BLK-M still has platform listings",
    );
  });
});
