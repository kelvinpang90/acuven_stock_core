import { describe, expect, it } from "vitest";

import { NETWORK_ERROR_TEXT } from "../lib/errorText";
import { PAGE_LIMIT, firstPage, goNext, loaded } from "../lib/paging";
import type { Answer } from "../lib/request";
import {
  BULK_IMPORT,
  CATALOG_CHANGES_PATH,
  EVENT_TYPE_NAMES,
  FIELD_LABELS,
  NONE,
  NO_CODE,
  NO_CODE_OR_ID,
  allocationChangeRows,
  allocationChangesHref,
  allocationChangesListPath,
  allocationEmptyText,
  allocationFilterInput,
  auditArrived,
  catalogChangeRows,
  catalogChangesHref,
  catalogChangesPath,
  catalogEmptyText,
  catalogFilterInput,
  catalogSkuIds,
  changeTarget,
  codeLookupFrom,
  eventTypeText,
  fetchAllocationChanges,
  fetchCatalogChanges,
  filterInputText,
  fromImport,
  isEmptyFirstPage,
  labelText,
  lookUpCode,
  needsFilterCode,
  objectKind,
  readAllocationChangePage,
  readAllocationQuery,
  readCatalogChangePage,
  readCatalogQuery,
  roleText,
  startAuditLoad,
  type AuditResult,
  type CatalogChange,
  type ChangeContext,
} from "./audit";
import { SERVICE_UNAVAILABLE } from "./session";
import { ALLOCATION_CHANGES_PATH, POOLS_PATH, notLoadedText, type PoolChannel } from "./stock";

// --- 小工具 ---

const BODY = "01JG7Z4K8N1R5T9W2Y6B0D3F7H";
const SKU_ID = `sku_${BODY}`;
const OTHER_SKU_ID = "sku_01JG7Z4K8N1R5T9W2Y6B0D3F7J";
const PRODUCT_ID = `prd_${BODY}`;
const LISTING_ID = `lst_${BODY}`;
const POOL_ID = `pool_${BODY}`;
const SHOPEE = "chn_01JG7Z4K8N1R5T9W2Y6B0D3F70";
const TIKTOK = "chn_01JG7Z4K8N1R5T9W2Y6B0D3F71";

const CHANNELS: PoolChannel[] = [
  { channelId: SHOPEE, kind: "platform", platform: "shopee", status: "active", connectionMode: "manual" },
  { channelId: TIKTOK, kind: "platform", platform: "tiktok_shop", status: "active", connectionMode: null },
];

function rawCatalogChange(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 42,
    event_type: "sku_updated",
    object_type: "sku",
    object_id: SKU_ID,
    product_id: PRODUCT_ID,
    version: 4,
    changes: { reference_price: { before: { amount_minor: 3900, currency: "MYR" }, after: { amount_minor: 4200, currency: "MYR" } } },
    actor_ref: "adm_1",
    actor_role: "catalog_admin",
    reason: "New year",
    import_id: null,
    request_id: "req_1",
    created_at: "2026-12-30T01:12:33.000000Z",
    ...extra,
  };
}

function rawAllocationChange(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 7,
    pool_id: POOL_ID,
    sku_id: SKU_ID,
    changes: { safety_stock: { before: 0, after: 2 }, quotas: { [SHOPEE]: { before: 0, after: 6 } } },
    reason: "First allocation",
    actor_ref: "adm_1",
    actor_role: "stock_admin",
    request_id: "req_2",
    created_at: "2026-12-28T02:22:36.000000Z",
    ...extra,
  };
}

function catalogChange(extra: Record<string, unknown> = {}): CatalogChange {
  const page = readCatalogChangePage({ items: [rawCatalogChange(extra)], next_cursor: null });
  const change = page?.items[0];
  if (change === undefined) throw new Error("示例记录没有解析出来");
  return change;
}

function context(extra: Partial<ChangeContext> = {}): ChangeContext {
  return { objectType: "sku", channels: CHANNELS, codes: new Map(), ...extra };
}

function rawSku(skuId: string, code: string): Record<string, unknown> {
  return {
    sku_id: skuId,
    product_id: PRODUCT_ID,
    sku_code: code,
    barcode: null,
    name: "Demo",
    reference_price: null,
    status: "active",
    product_status: "active",
    merged_into_sku_id: null,
    version: 1,
    created_at: "2026-12-01T00:00:00.000000Z",
    updated_at: "2026-12-01T00:00:00.000000Z",
  };
}

function poolsData(): unknown {
  return {
    items: [
      {
        pool_id: POOL_ID,
        channels: [
          { channel_id: SHOPEE, kind: "platform", platform: "shopee", status: "active", connection_mode: "manual" },
        ],
      },
    ],
  };
}

type Reply = { status: number; body: unknown } | "network";

function fakeFetch(replies: Reply[], urls: string[]): typeof fetch {
  const send = (url: string): Promise<Response> => {
    urls.push(url);
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`没有为第 ${String(urls.length)} 个请求准备回答`);
    if (reply === "network") return Promise.reject(new TypeError("Failed to fetch"));
    return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status }));
  };
  return send as unknown as typeof fetch;
}

function ok(data: unknown) {
  return { status: 200, body: { data, request_id: "req_ok" } };
}

function afterOf(path: string): string | null {
  return new URL(path, "https://admin.invalid").searchParams.get("after");
}

// --- 读一页的路径 ---

describe("读一页的路径", () => {
  it("目录变更：object_id 可不带，游标原样作 after，limit 50", () => {
    expect(catalogChangesPath(null, null)).toBe(`${CATALOG_CHANGES_PATH}?limit=${String(PAGE_LIMIT)}`);
    expect(catalogChangesPath(SKU_ID, "123")).toBe(
      `${CATALOG_CHANGES_PATH}?object_id=${SKU_ID}&limit=${String(PAGE_LIMIT)}&after=123`,
    );
    expect(afterOf(catalogChangesPath(null, "a+b/c=="))).toBe("a+b/c==");
  });

  it("配额变更：pool_id 必带，sku_id 可不带，游标原样作 after", () => {
    expect(allocationChangesListPath(POOL_ID, null, null)).toBe(
      `${ALLOCATION_CHANGES_PATH}?pool_id=${POOL_ID}&limit=${String(PAGE_LIMIT)}`,
    );
    expect(allocationChangesListPath(POOL_ID, SKU_ID, "99")).toBe(
      `${ALLOCATION_CHANGES_PATH}?pool_id=${POOL_ID}&sku_id=${SKU_ID}&limit=${String(PAGE_LIMIT)}&after=99`,
    );
    expect(afterOf(allocationChangesListPath(POOL_ID, null, "x y"))).toBe("x y");
  });
});

// --- 两种记录的解析 ---

describe("readCatalogChangePage", () => {
  it("解析一条目录变更：id 换成十进制文本，changes 原样留着", () => {
    const page = readCatalogChangePage({ items: [rawCatalogChange()], next_cursor: "42" });
    expect(page).toEqual({
      items: [
        {
          id: "42",
          eventType: "sku_updated",
          objectType: "sku",
          objectId: SKU_ID,
          productId: PRODUCT_ID,
          version: 4,
          changes: rawCatalogChange().changes,
          actorRef: "adm_1",
          actorRole: "catalog_admin",
          reason: "New year",
          importId: null,
          requestId: "req_1",
          createdAt: "2026-12-30T01:12:33.000000Z",
        },
      ],
      nextCursor: "42",
    });
  });

  it("可为空的几项接受 null", () => {
    const page = readCatalogChangePage({
      items: [rawCatalogChange({ product_id: null, actor_ref: null, actor_role: null, reason: null, request_id: null })],
      next_cursor: null,
    });
    expect(page?.items[0]).toMatchObject({ productId: null, actorRef: null, actorRole: null, reason: null });
    expect(page?.nextCursor).toBeNull();
  });

  it.each([
    ["items 不是数组", { items: "x", next_cursor: null }],
    ["next_cursor 是数字", { items: [], next_cursor: 3 }],
    ["没有 id", { items: [rawCatalogChange({ id: null })], next_cursor: null }],
    ["version 不是整数", { items: [rawCatalogChange({ version: "4" })], next_cursor: null }],
    ["changes 不是对象", { items: [rawCatalogChange({ changes: [] })], next_cursor: null }],
    ["没有 created_at", { items: [rawCatalogChange({ created_at: "" })], next_cursor: null }],
    ["reason 是数字", { items: [rawCatalogChange({ reason: 1 })], next_cursor: null }],
    ["data 不是对象", null],
  ])("形状不对为 null：%s", (_, data) => {
    expect(readCatalogChangePage(data)).toBeNull();
  });
});

describe("readAllocationChangePage", () => {
  it("解析一条配额变更：改动用 changeLines 解析，安全库存在前", () => {
    const page = readAllocationChangePage({ items: [rawAllocationChange()], next_cursor: null });
    expect(page?.items[0]).toEqual({
      id: "7",
      poolId: POOL_ID,
      skuId: SKU_ID,
      lines: [
        { kind: "safetyStock", before: 0, after: 2 },
        { kind: "quota", channelId: SHOPEE, before: 0, after: 6 },
      ],
      reason: "First allocation",
      actorRef: "adm_1",
      actorRole: "stock_admin",
      requestId: "req_2",
      createdAt: "2026-12-28T02:22:36.000000Z",
    });
  });

  it.each([
    ["没有 sku_id", rawAllocationChange({ sku_id: "" })],
    ["没有 pool_id", rawAllocationChange({ pool_id: null })],
    ["changes 不是对象", rawAllocationChange({ changes: "x" })],
    ["actor_role 是数字", rawAllocationChange({ actor_role: 3 })],
  ])("形状不对为 null：%s", (_, item) => {
    expect(readAllocationChangePage({ items: [item], next_cursor: null })).toBeNull();
  });
});

// --- 读一页 ---

describe("fetchCatalogChanges", () => {
  it("先读池，再读这一页（游标原样传），再按 ids 把 SKU 换成编码", async () => {
    const urls: string[] = [];
    const data = {
      items: [rawCatalogChange(), rawCatalogChange({ id: 41, object_type: "product", object_id: PRODUCT_ID, changes: {} })],
      next_cursor: "41",
    };
    const fetch = fakeFetch([ok(poolsData()), ok(data), ok({ skus: [rawSku(SKU_ID, "DEMO-TEE-BLK-M")] })], urls);
    const result = await fetchCatalogChanges(SKU_ID, "50", { fetch });
    expect(urls[0]).toBe(POOLS_PATH);
    expect(urls[1]).toBe(catalogChangesPath(SKU_ID, "50"));
    expect(afterOf(urls[1] ?? "")).toBe("50");
    expect(urls[2]).toBe(`/api/v1/admin/skus?ids=${SKU_ID}`);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.page.nextCursor).toBe("41");
    expect(result.page.items).toHaveLength(2);
    expect(result.page.codes.get(SKU_ID)).toBe("DEMO-TEE-BLK-M");
    expect(result.page.channels.map((channel) => channel.channelId)).toEqual([SHOPEE]);
  });

  it("这一页没有 SKU：不读编码", async () => {
    const urls: string[] = [];
    const data = { items: [rawCatalogChange({ object_type: "product", object_id: PRODUCT_ID, changes: {} })], next_cursor: null };
    const result = await fetchCatalogChanges(null, null, { fetch: fakeFetch([ok(poolsData()), ok(data)], urls) });
    expect(result.kind).toBe("ok");
    expect(urls).toHaveLength(2);
  });

  it("编码没读到：照样给列表，编码为空（页面写 ID）", async () => {
    const urls: string[] = [];
    const data = { items: [rawCatalogChange()], next_cursor: null };
    const fetch = fakeFetch([ok(poolsData()), ok(data), "network"], urls);
    const result = await fetchCatalogChanges(null, null, { fetch });
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") expect(result.page.codes.size).toBe(0);
  });

  it("200 而形状不对当作读失败", async () => {
    const result = await fetchCatalogChanges(null, null, {
      fetch: fakeFetch([ok(poolsData()), ok({ items: [{ id: 1 }], next_cursor: null })], []),
    });
    expect(result).toEqual({ kind: "failed", text: notLoadedText(SERVICE_UNAVAILABLE), requestId: "req_ok" });
  });

  it("读池失败也是读失败，不读列表", async () => {
    const urls: string[] = [];
    const result = await fetchCatalogChanges(null, null, { fetch: fakeFetch(["network"], urls) });
    expect(result).toMatchObject({ kind: "failed", text: notLoadedText(NETWORK_ERROR_TEXT) });
    expect(urls).toEqual([POOLS_PATH]);
  });
});

describe("fetchAllocationChanges", () => {
  it("池取第一个，游标原样传，编码按 ids 读", async () => {
    const urls: string[] = [];
    const data = { items: [rawAllocationChange()], next_cursor: "7" };
    const fetch = fakeFetch([ok(poolsData()), ok(data), ok({ skus: [rawSku(SKU_ID, "DEMO-MUG-WHT")] })], urls);
    const result = await fetchAllocationChanges(SKU_ID, "8", { fetch });
    expect(urls[1]).toBe(allocationChangesListPath(POOL_ID, SKU_ID, "8"));
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.page.codes.get(SKU_ID)).toBe("DEMO-MUG-WHT");
    expect(result.page.nextCursor).toBe("7");
  });

  it("没有池：noPool，不读列表", async () => {
    const urls: string[] = [];
    const result = await fetchAllocationChanges(null, null, { fetch: fakeFetch([ok({ items: [] })], urls) });
    expect(result).toEqual({ kind: "noPool" });
    expect(urls).toEqual([POOLS_PATH]);
  });

  it("200 而形状不对当作读失败", async () => {
    const result = await fetchAllocationChanges(null, null, {
      fetch: fakeFetch([ok(poolsData()), ok({ items: [rawAllocationChange({ changes: null })], next_cursor: null })], []),
    });
    expect(result).toMatchObject({ kind: "failed", text: notLoadedText(SERVICE_UNAVAILABLE) });
  });
});

// --- 做了什么 ---

describe("eventTypeText", () => {
  it.each([
    ["product_created", "新建商品", "Product created"],
    ["product_updated", "改商品", "Product updated"],
    ["product_deactivated", "停用商品", "Product deactivated"],
    ["product_reactivated", "重新启用商品", "Product reactivated"],
    ["sku_created", "新建 SKU", "SKU created"],
    ["sku_updated", "改 SKU", "SKU updated"],
    ["sku_deactivated", "停用 SKU", "SKU deactivated"],
    ["sku_reactivated", "重新启用 SKU", "SKU reactivated"],
    ["sku_merged", "合并 SKU", "SKU merged"],
    ["listing_linked", "挂上平台商品", "Listing linked"],
    ["listing_relinked", "改挂平台商品", "Listing relinked"],
    ["listing_unlinked", "解除平台商品", "Listing unlinked"],
  ])("%s", (eventType, zh, en) => {
    expect(eventTypeText(eventType)).toEqual({ zh, en });
  });

  it("正好十二种", () => {
    expect(Object.keys(EVENT_TYPE_NAMES)).toHaveLength(12);
  });

  it("认不出的照原文，原型上的名字也不算认得", () => {
    expect(eventTypeText("sku_split")).toEqual({ zh: "sku_split", en: "sku_split" });
    expect(eventTypeText("toString")).toEqual({ zh: "toString", en: "toString" });
  });

  it("import_id 不为空的另写批量导入", () => {
    expect(fromImport(catalogChange({ import_id: "imp_1" }))).toBe(true);
    expect(fromImport(catalogChange({ import_id: null }))).toBe(false);
    expect(fromImport(catalogChange({ import_id: "" }))).toBe(false);
    expect(BULK_IMPORT).toEqual({ zh: "批量导入", en: "Bulk import" });
  });
});

describe("roleText", () => {
  it("三种角色有中英名称，认不出的照原文，没有为 null", () => {
    expect(roleText("stock_admin")).toEqual({ zh: "库存主管", en: "Stock admin" });
    expect(roleText("catalog_admin")).toEqual({ zh: "目录主管", en: "Catalog admin" });
    expect(roleText("stock_operator")).toEqual({ zh: "库存操作员", en: "Stock operator" });
    expect(roleText("auditor")).toEqual({ zh: "auditor", en: "auditor" });
    expect(roleText(null)).toBeNull();
    expect(roleText("")).toBeNull();
  });
});

describe("changeTarget", () => {
  it("SKU 写编码，没读到写 ID", () => {
    const change = catalogChange();
    expect(changeTarget(change, new Map([[SKU_ID, "DEMO-TEE-BLK-M"]]))).toEqual({
      kind: "sku",
      skuId: SKU_ID,
      code: "DEMO-TEE-BLK-M",
    });
    expect(changeTarget(change, new Map())).toEqual({ kind: "sku", skuId: SKU_ID, code: null });
  });

  it("商品与平台商品写 ID", () => {
    expect(changeTarget(catalogChange({ object_type: "product", object_id: PRODUCT_ID }), new Map())).toEqual({
      kind: "id",
      id: PRODUCT_ID,
    });
    expect(changeTarget(catalogChange({ object_type: "listing", object_id: LISTING_ID }), new Map())).toEqual({
      kind: "id",
      id: LISTING_ID,
    });
  });
});

// --- 改动 ---

describe("catalogChangeRows", () => {
  it("逐个字段写成前改为后；参考价写成币种、空格、金额", () => {
    const rows = catalogChangeRows(
      {
        name: { before: "Old", after: "New" },
        reference_price: { before: { amount_minor: 3900, currency: "MYR" }, after: { amount_minor: 4200, currency: "MYR" } },
      },
      context(),
    );
    expect(rows).toEqual([
      { kind: "pair", label: FIELD_LABELS.name, before: { zh: "Old", en: "Old" }, after: { zh: "New", en: "New" } },
      {
        kind: "pair",
        label: { zh: "参考价", en: "Reference price" },
        before: { zh: "MYR 39.00", en: "MYR 39.00" },
        after: { zh: "MYR 42.00", en: "MYR 42.00" },
      },
    ]);
  });

  it("为空写无（新建时 before 都是 null；清空条码 after 为 null）", () => {
    const rows = catalogChangeRows(
      { name: { before: null, after: "Demo T-shirt" }, barcode: { before: "123", after: null } },
      context({ objectType: "product" }),
    );
    expect(rows).toEqual([
      { kind: "pair", label: { zh: "名称", en: "Name" }, before: NONE, after: { zh: "Demo T-shirt", en: "Demo T-shirt" } },
      { kind: "pair", label: { zh: "条码", en: "Barcode" }, before: { zh: "123", en: "123" }, after: NONE },
    ]);
    expect(NONE).toEqual({ zh: "无", en: "none" });
  });

  it("状态：商品与 SKU 写启用、停用，平台商品写生效、已解除；认不出的照原文", () => {
    const sku = catalogChangeRows({ status: { before: "active", after: "inactive" } }, context());
    expect(sku[0]).toMatchObject({ before: { zh: "启用", en: "Active" }, after: { zh: "停用", en: "Inactive" } });
    const listing = catalogChangeRows(
      { status: { before: null, after: "active" } },
      context({ objectType: "listing" }),
    );
    expect(listing[0]).toMatchObject({ before: NONE, after: { zh: "生效", en: "Active" } });
    const odd = catalogChangeRows({ status: { before: "active", after: "paused" } }, context({ objectType: "listing" }));
    expect(odd[0]).toMatchObject({ after: { zh: "paused", en: "paused" } });
  });

  it("sku_id 与 merged_into_sku_id 换成编码，没读到写 ID；channel_id 换成平台名", () => {
    const codes = new Map([[SKU_ID, "DEMO-MUG-WHT"]]);
    const rows = catalogChangeRows(
      {
        sku_id: { before: null, after: SKU_ID },
        merged_into_sku_id: { before: null, after: OTHER_SKU_ID },
        channel_id: { before: null, after: TIKTOK },
        platform_model_id: { before: null, after: "-" },
      },
      context({ objectType: "listing", codes }),
    );
    expect(rows).toEqual([
      { kind: "pair", label: { zh: "SKU", en: "SKU" }, before: NONE, after: { zh: "DEMO-MUG-WHT", en: "DEMO-MUG-WHT" } },
      { kind: "pair", label: { zh: "合并到", en: "Merged into" }, before: NONE, after: { zh: OTHER_SKU_ID, en: OTHER_SKU_ID } },
      { kind: "pair", label: { zh: "平台", en: "Platform" }, before: NONE, after: { zh: "TikTok Shop", en: "TikTok Shop" } },
      { kind: "pair", label: { zh: "规格 ID", en: "Variation ID" }, before: NONE, after: { zh: "无规格", en: "No variation" } },
    ]);
  });

  it("读不到的入口写 channel_id 原文", () => {
    const rows = catalogChangeRows({ channel_id: { before: "chn_x", after: null } }, context({ channels: [] }));
    expect(rows[0]).toMatchObject({ before: { zh: "chn_x", en: "chn_x" }, after: NONE });
  });

  it("十一个认得的字段都有中英名称", () => {
    expect(Object.keys(FIELD_LABELS).sort()).toEqual(
      [
        "barcode",
        "channel_id",
        "merged_into_sku_id",
        "name",
        "platform_item_id",
        "platform_model_id",
        "product_id",
        "reference_price",
        "sku_code",
        "sku_id",
        "status",
      ].sort(),
    );
  });

  it("认不出的字段写原字段名、值照原文；对象值写成 JSON", () => {
    const rows = catalogChangeRows(
      { colour: { before: "red", after: "blue" }, size: { before: 1, after: { w: 2 } } },
      context(),
    );
    expect(rows).toEqual([
      { kind: "pair", label: { zh: "colour", en: "colour" }, before: { zh: "red", en: "red" }, after: { zh: "blue", en: "blue" } },
      { kind: "pair", label: { zh: "size", en: "size" }, before: { zh: "1", en: "1" }, after: { zh: '{"w":2}', en: '{"w":2}' } },
    ]);
  });

  it("参考价不是 amount_minor 与 currency 的形状：照原文", () => {
    const rows = catalogChangeRows({ reference_price: { before: { amount: 1 }, after: "free" } }, context());
    expect(rows[0]).toMatchObject({ before: { zh: '{"amount":1}', en: '{"amount":1}' }, after: { zh: "free", en: "free" } });
  });

  it("不是前后值形状的：按键值对逐层展开，照原文", () => {
    const rows = catalogChangeRows(
      {
        meta: { source: "csv", detail: { row: 3, tags: ["a", "b"] }, empty: {} },
        flag: true,
        half: { before: 1 },
      },
      context(),
    );
    expect(rows).toEqual([
      { kind: "raw", path: "meta.source", value: "csv" },
      { kind: "raw", path: "meta.detail.row", value: "3" },
      { kind: "raw", path: "meta.detail.tags", value: '["a","b"]' },
      { kind: "raw", path: "meta.empty", value: "{}" },
      { kind: "raw", path: "flag", value: "true" },
      { kind: "raw", path: "half.before", value: "1" },
    ]);
  });

  it("前后值之外多了键也不算前后值形状", () => {
    const rows = catalogChangeRows({ name: { before: "a", after: "b", note: "x" } }, context());
    expect(rows.map((row) => row.kind)).toEqual(["raw", "raw", "raw"]);
  });

  it("字段名后的冒号", () => {
    expect(labelText({ zh: "名称", en: "Name" })).toEqual({ zh: "名称：", en: "Name: " });
  });
});

describe("catalogSkuIds", () => {
  it("SKU 记录的对象与改动里 sku_id、merged_into_sku_id 的前后值，去重", () => {
    const changes = [
      catalogChange(),
      catalogChange({
        object_type: "listing",
        object_id: LISTING_ID,
        changes: { sku_id: { before: SKU_ID, after: OTHER_SKU_ID }, channel_id: { before: null, after: SHOPEE } },
      }),
      catalogChange({ object_type: "product", object_id: PRODUCT_ID, changes: { name: { before: null, after: "x" } } }),
    ];
    expect(catalogSkuIds(changes)).toEqual([SKU_ID, OTHER_SKU_ID]);
  });
});

describe("allocationChangeRows", () => {
  it("安全库存与各平台配额写成前改为后，平台名取 GET pools；认不得的照原文", () => {
    const rows = allocationChangeRows(
      [
        { kind: "safetyStock", before: 0, after: 2 },
        { kind: "quota", channelId: SHOPEE, before: 8, after: 14 },
        { kind: "quota", channelId: "chn_gone", before: 1, after: 0 },
        { kind: "other", key: "note", raw: '"x"' },
      ],
      CHANNELS,
    );
    expect(rows).toEqual([
      { kind: "pair", label: { zh: "安全库存", en: "Safety stock" }, before: { zh: "0", en: "0" }, after: { zh: "2", en: "2" } },
      {
        kind: "pair",
        label: { zh: "Shopee 配额", en: "Shopee quota" },
        before: { zh: "8", en: "8" },
        after: { zh: "14", en: "14" },
      },
      {
        kind: "pair",
        label: { zh: "chn_gone 配额", en: "chn_gone quota" },
        before: { zh: "1", en: "1" },
        after: { zh: "0", en: "0" },
      },
      { kind: "raw", path: "note", value: '"x"' },
    ]);
  });
});

// --- 筛选 ---

describe("目录变更的筛选", () => {
  it.each([
    [SKU_ID, "sku"],
    [PRODUCT_ID, "product"],
    [LISTING_ID, "listing"],
  ])("完整的 ID 直接用：%s", (id, kind) => {
    expect(objectKind(id)).toBe(kind);
    expect(catalogFilterInput(`  ${id} `)).toEqual({ kind: "id", id });
  });

  it.each([
    ["前缀对、形状不对", "sku_01"],
    ["别的前缀", `pool_${BODY}`],
    ["小写的 ULID", `sku_${BODY.toLowerCase()}`],
    ["普通编码", "DEMO-TEE-BLK-M"],
  ])("不是完整的 ID 就当编码：%s", (_, text) => {
    expect(objectKind(text)).toBeNull();
    expect(catalogFilterInput(text)).toEqual({ kind: "code", code: text });
  });

  it("没填看全部；编码的格式都不对时不查，直接找不到", () => {
    expect(catalogFilterInput("   ")).toEqual({ kind: "all" });
    expect(catalogFilterInput("编码")).toEqual({ kind: "noMatch" });
    expect(catalogFilterInput("x".repeat(65))).toEqual({ kind: "noMatch" });
  });

  it("查询串只放 ID，读回来只认三种完整的 ID", () => {
    expect(catalogChangesHref(null)).toBe("/admin/audit/catalog-changes");
    expect(catalogChangesHref(LISTING_ID)).toBe(`/admin/audit/catalog-changes?object_id=${LISTING_ID}`);
    expect(readCatalogQuery(`?object_id=${PRODUCT_ID}`)).toBe(PRODUCT_ID);
    expect(readCatalogQuery("?object_id=DEMO-TEE-BLK-M")).toBeNull();
    expect(readCatalogQuery(`?object_id=pool_${BODY}`)).toBeNull();
    expect(readCatalogQuery("")).toBeNull();
  });

  it("找不到时的那一句", () => {
    expect(NO_CODE_OR_ID).toEqual({
      zh: "没有 SKU 现在用这个编码，也不是完整的 ID",
      en: "No SKU uses this code, and it is not a complete ID",
    });
  });
});

describe("配额变更的筛选", () => {
  it("只填 SKU 编码：完整的 ID 也当编码去查", () => {
    expect(allocationFilterInput("")).toEqual({ kind: "all" });
    expect(allocationFilterInput(" DEMO-MUG-WHT ")).toEqual({ kind: "code", code: "DEMO-MUG-WHT" });
    expect(allocationFilterInput(SKU_ID)).toEqual({ kind: "code", code: SKU_ID });
    expect(allocationFilterInput("编码")).toEqual({ kind: "noMatch" });
  });

  it("查询串只放 sku_id，读回来只认完整的 SKU ID", () => {
    expect(allocationChangesHref(null)).toBe("/admin/audit/allocation-changes");
    expect(allocationChangesHref(SKU_ID)).toBe(`/admin/audit/allocation-changes?sku_id=${SKU_ID}`);
    expect(readAllocationQuery(`?sku_id=${SKU_ID}`)).toBe(SKU_ID);
    expect(readAllocationQuery(`?sku_id=${PRODUCT_ID}`)).toBeNull();
    expect(readAllocationQuery("?sku_id=DEMO-MUG-WHT")).toBeNull();
  });

  it("找不到时的那一句", () => {
    expect(NO_CODE).toEqual({ zh: "没有 SKU 现在用这个编码", en: "No SKU uses this code now" });
  });
});

describe("按编码换 SKU 的 ID", () => {
  it("查到：网址里只有 ID，没有编码", async () => {
    const urls: string[] = [];
    const result = await lookUpCode("DEMO TEE/1", {
      fetch: fakeFetch([ok({ skus: [rawSku(SKU_ID, "DEMO TEE/1")] })], urls),
    });
    expect(urls).toEqual([`/api/v1/admin/skus?${new URLSearchParams({ sku_code: "DEMO TEE/1" }).toString()}`]);
    expect(result).toEqual({ kind: "found", skuId: SKU_ID });
    if (result.kind !== "found") return;
    for (const href of [catalogChangesHref(result.skuId), allocationChangesHref(result.skuId)]) {
      expect(href).toContain(SKU_ID);
      expect(href).not.toContain("DEMO");
    }
  });

  it("查不到", async () => {
    const result = await lookUpCode("NOPE", { fetch: fakeFetch([ok({ skus: [] })], []) });
    expect(result).toEqual({ kind: "notFound" });
  });

  it("没查成：写原因与请求编号", () => {
    const answer: Answer = { kind: "notApplied", status: 503, code: "UNAVAILABLE", error: null, requestId: "req_9", retryAfterSeconds: null };
    const result = codeLookupFrom(answer);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") {
      expect(result.text.zh).toContain("请求编号 req_9");
      expect(result.text.en).toContain("Request ID req_9");
    }
  });
});

describe("打开时输入框里写什么", () => {
  it("SKU 的 ID 读到编码写编码，没读到写 ID；商品与平台商品写 ID；没有筛选为空", () => {
    expect(filterInputText(SKU_ID, "DEMO-TEE-BLK-M")).toBe("DEMO-TEE-BLK-M");
    expect(filterInputText(SKU_ID, null)).toBe(SKU_ID);
    expect(filterInputText(PRODUCT_ID, "ignored")).toBe(PRODUCT_ID);
    expect(filterInputText(null, null)).toBe("");
    expect(needsFilterCode(SKU_ID)).toBe(true);
    expect(needsFilterCode(LISTING_ID)).toBe(false);
    expect(needsFilterCode(null)).toBe(false);
  });
});

describe("空状态", () => {
  it("没筛选与筛选后各一句", () => {
    expect(catalogEmptyText(null)).toEqual({ zh: "还没有目录变更。", en: "No catalog changes yet." });
    expect(catalogEmptyText(SKU_ID).zh).toBe("这个 SKU 没有目录变更。");
    expect(catalogEmptyText(PRODUCT_ID).zh).toBe("这个商品没有目录变更。");
    expect(catalogEmptyText(LISTING_ID).zh).toBe("这条平台商品没有目录变更。");
    expect(allocationEmptyText(null)).toEqual({ zh: "还没有配额变更。", en: "No quota changes yet." });
    expect(allocationEmptyText(SKU_ID)).toEqual({ zh: "这个 SKU 没有配额变更。", en: "No quota changes for this SKU." });
  });
});

// --- 列表状态 ---

describe("列表状态", () => {
  function okResult(items: CatalogChange[], nextCursor: string | null): AuditResult<CatalogChange> {
    return { kind: "ok", page: { items, nextCursor, channels: [], codes: new Map() } };
  }

  it("读到一页算出下一页；迟到的回答丢掉", () => {
    const state = startAuditLoad<CatalogChange>(firstPage(), 2);
    expect(state.view).toEqual({ kind: "loading" });
    const arrived = auditArrived(state, 2, okResult([catalogChange()], "42"));
    expect(arrived.pager.next).toBe("42");
    expect(auditArrived(state, 1, okResult([], null))).toBe(state);
  });

  it("读失败换成提示，不留旧数据", () => {
    const shown = auditArrived(startAuditLoad<CatalogChange>(firstPage(), 1), 1, okResult([catalogChange()], null));
    const reloading = startAuditLoad<CatalogChange>(shown.pager, 2);
    const failed = auditArrived(reloading, 2, { kind: "failed", text: notLoadedText(SERVICE_UNAVAILABLE), requestId: "r" });
    expect(failed.view.kind).toBe("failed");
  });

  it("第一页就没有才写空状态；后面一页没有的照常给翻页", () => {
    const empty = auditArrived(startAuditLoad<CatalogChange>(firstPage(), 1), 1, okResult([], null));
    expect(isEmptyFirstPage(empty)).toBe(true);
    const second = goNext(loaded(firstPage(), null, { items: [1], next_cursor: "42" }));
    const later = auditArrived(startAuditLoad<CatalogChange>(second, 2), 2, okResult([], null));
    expect(isEmptyFirstPage(later)).toBe(false);
  });
});
