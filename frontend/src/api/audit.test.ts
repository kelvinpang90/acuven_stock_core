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
import type { Text } from "../lib/lang";
import { pathFor } from "../lib/router";
import {
  ALL_ACTIONS,
  OPS_ACTIONS,
  OPS_ACTION_NAMES,
  OPS_FIELD_LABELS,
  PLATFORM_OPS_LOG_PATH,
  fetchPlatformOps,
  isSystemEntry,
  opsActionFromSelect,
  opsActionText,
  opsChangeRows,
  opsDetailRows,
  opsEmptyText,
  opsSkuIds,
  opsTarget,
  platformOpsHref,
  platformOpsPath,
  readOpsLogEntry,
  readOpsLogPage,
  readOpsQuery,
  type OpsChangeRow,
  type OpsContext,
  type OpsDetailRow,
  type OpsLogEntry,
} from "./audit";
import { stockSkuHref } from "./catalog";
import { platformOrderHref } from "./platformOrders";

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

// ======================================================================================
// 平台运营日志（CORE-TASK-166）
// ======================================================================================

const ROW_ID = "por_01JG7Z4K8N1R5T9W2Y6B0D3F7K";
const ALERT_ID = "alr_01JG7Z4K8N1R5T9W2Y6B0D3F7M";
const RUN_ID = "rec_01JG7Z4K8N1R5T9W2Y6B0D3F7N";
const TENANT_ID = "ten_01JG7Z4K8N1R5T9W2Y6B0D3F7P";
const ALL_AVAILABLE = {
  read_models: "available",
  read_stock: "available",
  write_stock: "available",
  read_orders: "available",
  webhook: "available",
};

const OPS_CONTEXT: OpsContext = { channels: CHANNELS, codes: new Map([[SKU_ID, "DEMO-TEE-BLK-M"]]) };

function rawOps(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 12,
    action: "connection_mode_changed",
    object_type: "channel",
    object_id: SHOPEE,
    before: { channel_id: SHOPEE, status: "active", mode: "manual", capabilities: ALL_AVAILABLE },
    after: { channel_id: SHOPEE, status: "active", mode: "auto", capabilities: ALL_AVAILABLE },
    reason: "Manual check done",
    actor_ref: "adm_1",
    actor_role: "stock_admin",
    request_id: "req_3",
    created_at: "2026-12-30T01:58:21.000000Z",
    ...extra,
  };
}

function opsEntry(extra: Record<string, unknown> = {}): OpsLogEntry {
  const entry = readOpsLogEntry(rawOps(extra));
  if (entry === null) throw new Error("示例记录没有解析出来");
  return entry;
}

/** 改动写成一行字（中文）：前改为后，或只有之后。 */
function changeZh(rows: readonly OpsChangeRow[]): string[] {
  return rows.map((row) =>
    row.kind === "pair" ? `${row.label.zh}：${row.before.zh} 改为 ${row.after.zh}` : `${row.label.zh}：${row.value.zh}`,
  );
}

/** 详情写成“名称|之前|之后”，变了的后面加星号。 */
function detailZh(rows: readonly OpsDetailRow[]): string[] {
  return rows.map((row) => `${row.label.zh}|${row.before.zh}|${row.after.zh}${row.changed ? "*" : ""}`);
}

function text(zh: string, en: string): Text {
  return { zh, en };
}

describe("运营日志：读一页的路径与记录的解析", () => {
  it("action 可不带，游标原样作 after，limit 50", () => {
    expect(platformOpsPath(null, null)).toBe(`${PLATFORM_OPS_LOG_PATH}?limit=${String(PAGE_LIMIT)}`);
    expect(platformOpsPath("write_pause_set", "9")).toBe(
      `${PLATFORM_OPS_LOG_PATH}?action=write_pause_set&limit=${String(PAGE_LIMIT)}&after=9`,
    );
    expect(afterOf(platformOpsPath(null, "a+b"))).toBe("a+b");
  });

  it("解析一条：id 换成十进制文本，前后值原样留着", () => {
    const page = readOpsLogPage({ items: [rawOps()], next_cursor: "12" });
    expect(page).toEqual({
      items: [
        {
          id: "12",
          action: "connection_mode_changed",
          objectType: "channel",
          objectId: SHOPEE,
          before: rawOps().before,
          after: rawOps().after,
          reason: "Manual check done",
          actorRef: "adm_1",
          actorRole: "stock_admin",
          requestId: "req_3",
          createdAt: "2026-12-30T01:58:21.000000Z",
        },
      ],
      nextCursor: "12",
    });
  });

  it("before 或 after 为 null 都收", () => {
    expect(opsEntry({ before: null }).before).toBeNull();
    expect(opsEntry({ after: null }).after).toBeNull();
  });

  it("actor_ref、actor_role、request_id 为空（作业写的）都收，算系统自动", () => {
    const entry = opsEntry({ actor_ref: null, actor_role: null, request_id: null });
    expect(entry).toMatchObject({ actorRef: null, actorRole: null, requestId: null });
    expect(isSystemEntry(entry)).toBe(true);
    expect(isSystemEntry(opsEntry())).toBe(false);
  });

  it("object_type 与 object_id 为空都收（空串也当作空）", () => {
    expect(opsEntry({ object_type: null, object_id: null })).toMatchObject({ objectType: null, objectId: null });
    expect(opsEntry({ object_type: "", object_id: "" })).toMatchObject({ objectType: null, objectId: null });
  });

  it.each([
    ["items 不是数组", { items: {}, next_cursor: null }],
    ["next_cursor 是数字", { items: [], next_cursor: 1 }],
    ["没有 id", { items: [rawOps({ id: null })], next_cursor: null }],
    ["action 为空", { items: [rawOps({ action: "" })], next_cursor: null }],
    ["before 是数组", { items: [rawOps({ before: [] })], next_cursor: null }],
    ["after 是文本", { items: [rawOps({ after: "x" })], next_cursor: null }],
    ["object_type 是数字", { items: [rawOps({ object_type: 3 })], next_cursor: null }],
    ["object_id 是对象", { items: [rawOps({ object_id: {} })], next_cursor: null }],
    ["actor_ref 是数字", { items: [rawOps({ actor_ref: 1 })], next_cursor: null }],
    ["request_id 是布尔", { items: [rawOps({ request_id: true })], next_cursor: null }],
    ["没有 created_at", { items: [rawOps({ created_at: undefined })], next_cursor: null }],
    ["data 不是对象", "x"],
  ])("形状不对整页为 null（读失败）：%s", (_, data) => {
    expect(readOpsLogPage(data)).toBeNull();
  });
});

describe("运营日志：十六种做了什么", () => {
  const TABLE: readonly [string, string, string][] = [
    ["write_pause_set", "暂停自动写平台", "Pause automatic updates"],
    ["write_pause_cleared", "恢复自动写平台", "Resume automatic updates"],
    ["review_hold_set", "标成待核对", "Put under review"],
    ["review_hold_cleared", "解除待核对", "Release review"],
    ["manual_check_recorded", "记人工核对", "Record manual check"],
    ["manual_quota_confirmed", "确认配额已生效", "Confirm quota"],
    ["known_discrepancy_marked", "记已知差异", "Record known discrepancy"],
    ["held_order_closed", "关闭待处理单", "Close held order"],
    ["attention_cleared", "清除标记", "Clear flag"],
    ["alert_acknowledged", "确认告警", "Acknowledge alert"],
    ["incident_decision", "继续卖或先停售的决定", "Decision to keep or stop selling"],
    ["reconciliation_started", "发起对账", "Start reconciliation"],
    ["connection_authorized", "平台授权", "Authorize connection"],
    ["connection_disconnected", "断开连接", "Disconnect"],
    ["connection_mode_changed", "切换模式", "Switch mode"],
    ["connection_status_changed", "连接状态变化", "Connection status changed"],
  ];

  it("表里正好十六种，与下拉的先后相同", () => {
    expect(OPS_ACTIONS).toEqual(TABLE.map(([action]) => action));
    expect(Object.keys(OPS_ACTION_NAMES).sort()).toEqual([...OPS_ACTIONS].sort());
  });

  it.each(TABLE)("%s 写 %s / %s", (action, zh, en) => {
    expect(opsActionText(action)).toEqual({ zh, en });
  });

  it("认不出的照原文", () => {
    expect(opsActionText("something_new")).toEqual({ zh: "something_new", en: "something_new" });
    expect(opsActionText("toString")).toEqual({ zh: "toString", en: "toString" });
  });

  it("下拉的全部", () => {
    expect(ALL_ACTIONS).toEqual({ zh: "全部", en: "All" });
  });
});

describe("运营日志：action 与查询串互转", () => {
  it("只收十六种之一", () => {
    for (const action of OPS_ACTIONS) {
      expect(readOpsQuery(`?action=${action}`)).toBe(action);
      expect(readOpsQuery(new URL(platformOpsHref(action), "https://admin.invalid").search)).toBe(action);
    }
  });

  it.each(["", "?action=", "?action=bogus", "?action=WRITE_PAUSE_SET", "?other=write_pause_set"])(
    "别的当作全部：%s",
    (search) => {
      expect(readOpsQuery(search)).toBeNull();
    },
  );

  it("全部不带查询串；请求也不带 action", () => {
    const base = pathFor("auditPlatformOps");
    expect(platformOpsHref(null)).toBe(base);
    expect(platformOpsHref("held_order_closed")).toBe(`${base}?action=held_order_closed`);
    const path = platformOpsPath(readOpsQuery("?action=bogus"), null);
    expect(new URL(path, "https://admin.invalid").searchParams.has("action")).toBe(false);
  });

  it("下拉的值：空串与认不出的都是全部", () => {
    expect(opsActionFromSelect("")).toBeNull();
    expect(opsActionFromSelect("bogus")).toBeNull();
    expect(opsActionFromSelect("alert_acknowledged")).toBe("alert_acknowledged");
  });

  it("空状态：全部与筛选后的两句", () => {
    expect(opsEmptyText(null)).toEqual({ zh: "还没有平台运营日志。", en: "No platform operations yet." });
    expect(opsEmptyText("write_pause_set")).toEqual({ zh: "没有这种操作的记录。", en: "No records of this operation." });
  });
});

describe("运营日志：哪一个", () => {
  it("平台入口：写平台名，链到连接页；没读到平台名为 null（写 ID）", () => {
    expect(opsTarget(opsEntry(), OPS_CONTEXT)).toEqual({
      kind: "channel",
      channelId: SHOPEE,
      name: text("Shopee", "Shopee"),
      href: pathFor("connections"),
    });
    expect(opsTarget(opsEntry(), { channels: [], codes: new Map() })).toMatchObject({ kind: "channel", name: null });
  });

  it("SKU：写编码，链到配额页，下面写前后值里 channel_id 的平台", () => {
    const entry = opsEntry({
      action: "review_hold_set",
      object_type: "sku",
      object_id: SKU_ID,
      before: { channel_id: TIKTOK, sku_id: SKU_ID, review_hold: false, review_reason: null },
      after: { channel_id: TIKTOK, sku_id: SKU_ID, review_hold: true, review_reason: "readback_mismatch" },
    });
    expect(opsTarget(entry, OPS_CONTEXT)).toEqual({
      kind: "sku",
      skuId: SKU_ID,
      code: "DEMO-TEE-BLK-M",
      channel: { channelId: TIKTOK, name: text("TikTok Shop", "TikTok Shop") },
      href: stockSkuHref(SKU_ID),
    });
    // 编码与平台名都没读到：两样都写 ID。
    expect(opsTarget(entry, { channels: [], codes: new Map() })).toMatchObject({
      code: null,
      channel: { channelId: TIKTOK, name: null },
    });
  });

  it("平台订单：写看订单，链到订单详情", () => {
    const entry = opsEntry({ action: "held_order_closed", object_type: "platform_order", object_id: ROW_ID });
    expect(opsTarget(entry, OPS_CONTEXT)).toEqual({ kind: "order", href: platformOrderHref(ROW_ID) });
  });

  it("租户（暂停与恢复）：全部平台", () => {
    const entry = opsEntry({ action: "write_pause_set", object_type: "tenant", object_id: TENANT_ID });
    expect(opsTarget(entry, OPS_CONTEXT)).toEqual({ kind: "allPlatforms" });
  });

  it("告警：告警两个字、种类的名称与 ID", () => {
    const entry = opsEntry({
      action: "alert_acknowledged",
      object_type: "alert",
      object_id: ALERT_ID,
      before: null,
      after: { alert_id: ALERT_ID, kind: "auth_failed", acked_at: "2026-12-30T02:00:00.000000Z" },
    });
    expect(opsTarget(entry, OPS_CONTEXT)).toEqual({
      kind: "alert",
      text: text("告警 · 平台授权失效", "Alert · Platform authorization failed"),
      id: ALERT_ID,
    });
    expect(opsTarget(opsEntry({ object_type: "alert", object_id: ALERT_ID, before: null, after: null }), OPS_CONTEXT)).toEqual({
      kind: "alert",
      text: text("告警", "Alert"),
      id: ALERT_ID,
    });
  });

  it("对账：对账与 ID", () => {
    const entry = opsEntry({ object_type: "reconciliation", object_id: RUN_ID });
    expect(opsTarget(entry, OPS_CONTEXT)).toEqual({ kind: "reconciliation", id: RUN_ID });
  });

  it("两项为空：写减号", () => {
    expect(opsTarget(opsEntry({ object_type: null, object_id: null }), OPS_CONTEXT)).toEqual({ kind: "none" });
  });

  it("认不出的：类型与 ID 原文；只有一项的也照原文", () => {
    expect(opsTarget(opsEntry({ object_type: "pool", object_id: POOL_ID }), OPS_CONTEXT)).toEqual({
      kind: "raw",
      objectType: "pool",
      objectId: POOL_ID,
    });
    expect(opsTarget(opsEntry({ object_type: "channel", object_id: null }), OPS_CONTEXT)).toEqual({
      kind: "raw",
      objectType: "channel",
      objectId: null,
    });
  });
});

describe("运营日志：字段的名称", () => {
  // 契约 §3.2 白名单里的全部键。
  const WHITELIST = [
    "paused",
    "channel_id",
    "sku_id",
    "review_hold",
    "review_reason",
    "checked_from",
    "checked_until",
    "found_discrepancy",
    "manual_confirmed_quota",
    "platform_order_row_id",
    "platform_line_id",
    "known_discrepancy",
    "stage",
    "attention",
    "attention_code",
    "alert_id",
    "kind",
    "acked_at",
    "decision",
    "run_id",
    "trigger",
    "status",
    "mode",
    "capabilities",
  ];

  it.each(WHITELIST)("%s 有中英名称", (field) => {
    const label = OPS_FIELD_LABELS[field];
    expect(label).toBeDefined();
    expect(label?.zh).not.toBe("");
    expect(label?.en).not.toBe("");
    expect(label?.zh).not.toBe(field);
  });

  it("详情里几个 ID 与入口、SKU 的名称", () => {
    expect(OPS_FIELD_LABELS.channel_id).toEqual({ zh: "平台", en: "Platform" });
    expect(OPS_FIELD_LABELS.sku_id).toEqual({ zh: "SKU", en: "SKU" });
    expect(OPS_FIELD_LABELS.platform_order_row_id).toEqual({ zh: "平台订单 ID", en: "Platform order ID" });
    expect(OPS_FIELD_LABELS.alert_id).toEqual({ zh: "告警 ID", en: "Alert ID" });
    expect(OPS_FIELD_LABELS.run_id).toEqual({ zh: "对账 ID", en: "Reconciliation ID" });
    expect(OPS_FIELD_LABELS.platform_line_id).toEqual({ zh: "平台行 ID", en: "Platform line ID" });
  });
});

describe("运营日志：十六种的改动与详情", () => {
  it("write_pause_set", () => {
    const entry = opsEntry({
      action: "write_pause_set",
      object_type: "tenant",
      object_id: TENANT_ID,
      before: { paused: false },
      after: { paused: true },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["自动写平台已暂停：否 改为 是"]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual(["自动写平台已暂停|否|是*"]);
    expect(opsChangeRows(entry, OPS_CONTEXT)).toEqual([
      { kind: "pair", label: text("自动写平台已暂停", "Automatic updates paused"), before: text("否", "no"), after: text("是", "yes") },
    ]);
  });

  it("write_pause_cleared", () => {
    const entry = opsEntry({
      action: "write_pause_cleared",
      object_type: "tenant",
      object_id: TENANT_ID,
      before: { paused: true },
      after: { paused: false },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["自动写平台已暂停：是 改为 否"]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual(["自动写平台已暂停|是|否*"]);
  });

  it("review_hold_set：入口与 SKU 只在详情写", () => {
    const entry = opsEntry({
      action: "review_hold_set",
      object_type: "sku",
      object_id: SKU_ID,
      before: { review_reason: null, review_hold: false, sku_id: SKU_ID, channel_id: TIKTOK },
      after: { review_reason: "readback_mismatch", review_hold: true, sku_id: SKU_ID, channel_id: TIKTOK },
      actor_ref: null,
      actor_role: null,
      request_id: null,
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual([
      "待核对：否 改为 是",
      "为什么：无 改为 读到的和写的不一样",
    ]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      "平台|TikTok Shop|TikTok Shop",
      "SKU|DEMO-TEE-BLK-M|DEMO-TEE-BLK-M",
      "待核对|否|是*",
      "为什么|无|读到的和写的不一样*",
    ]);
    expect(opsChangeRows(entry, OPS_CONTEXT)[1]).toMatchObject({
      label: text("为什么", "Why"),
      before: text("无", "none"),
      after: text("读到的和写的不一样", "Reading differs from what was sent"),
    });
  });

  it("review_hold_cleared", () => {
    const entry = opsEntry({
      action: "review_hold_cleared",
      object_type: "sku",
      object_id: SKU_ID,
      before: { channel_id: SHOPEE, sku_id: SKU_ID, review_hold: true, review_reason: "reconcile_discrepancy" },
      after: { channel_id: SHOPEE, sku_id: SKU_ID, review_hold: false, review_reason: null },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["待核对：是 改为 否", "为什么：对账对不上 改为 无"]);
    // SKU 编码与平台名没读到：写 ID。
    expect(detailZh(opsDetailRows(entry, { channels: [], codes: new Map() })).slice(0, 2)).toEqual([
      `平台|${SHOPEE}|${SHOPEE}`,
      `SKU|${SKU_ID}|${SKU_ID}`,
    ]);
  });

  it("manual_check_recorded：之前为空，列表只写有没有差异", () => {
    const entry = opsEntry({
      action: "manual_check_recorded",
      object_type: "channel",
      object_id: SHOPEE,
      before: null,
      after: {
        found_discrepancy: false,
        checked_until: "2026-12-30T01:00:00.000000Z",
        checked_from: "2026-12-29T01:00:00.000000Z",
        channel_id: SHOPEE,
      },
    });
    expect(opsChangeRows(entry, OPS_CONTEXT)).toEqual([
      { kind: "single", label: text("有没有差异", "Differences found"), value: text("没有", "No") },
    ]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      "平台|—|Shopee",
      "核对从（UTC+8）|—|2026-12-29 09:00:00",
      "核对到（UTC+8）|—|2026-12-30 09:00:00",
      "有没有差异|—|没有",
    ]);
  });

  it("manual_quota_confirmed：从没确认过的写无", () => {
    const entry = opsEntry({
      action: "manual_quota_confirmed",
      object_type: "sku",
      object_id: SKU_ID,
      before: { channel_id: SHOPEE, sku_id: SKU_ID, manual_confirmed_quota: 6 },
      after: { channel_id: SHOPEE, sku_id: SKU_ID, manual_confirmed_quota: 8 },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["确认的配额：6 改为 8"]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      "平台|Shopee|Shopee",
      "SKU|DEMO-TEE-BLK-M|DEMO-TEE-BLK-M",
      "确认的配额|6|8*",
    ]);
    const first = opsEntry({
      action: "manual_quota_confirmed",
      object_type: "sku",
      object_id: SKU_ID,
      before: { channel_id: SHOPEE, sku_id: SKU_ID, manual_confirmed_quota: null },
      after: { channel_id: SHOPEE, sku_id: SKU_ID, manual_confirmed_quota: 8 },
    });
    expect(changeZh(opsChangeRows(first, OPS_CONTEXT))).toEqual(["确认的配额：无 改为 8"]);
    // 与原值相同也照写一条：没有变了的字段，列表写减号（空数组）。
    const same = opsEntry({
      action: "manual_quota_confirmed",
      object_type: "sku",
      object_id: SKU_ID,
      before: { channel_id: SHOPEE, sku_id: SKU_ID, manual_confirmed_quota: 8 },
      after: { channel_id: SHOPEE, sku_id: SKU_ID, manual_confirmed_quota: 8 },
    });
    expect(opsChangeRows(same, OPS_CONTEXT)).toEqual([]);
  });

  it("known_discrepancy_marked", () => {
    const entry = opsEntry({
      action: "known_discrepancy_marked",
      object_type: "platform_order",
      object_id: ROW_ID,
      before: { platform_order_row_id: ROW_ID, platform_line_id: "L1", known_discrepancy: false },
      after: { platform_order_row_id: ROW_ID, platform_line_id: "L1", known_discrepancy: true },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["已知差异：没有 改为 有"]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      `平台订单 ID|${ROW_ID}|${ROW_ID}`,
      "平台行 ID|L1|L1",
      "已知差异|没有|有*",
    ]);
  });

  it("held_order_closed：请求编号是事件 ID，照原文", () => {
    const entry = opsEntry({
      action: "held_order_closed",
      object_type: "platform_order",
      object_id: ROW_ID,
      before: { platform_order_row_id: ROW_ID, stage: "held" },
      after: { platform_order_row_id: ROW_ID, stage: "cancelled" },
      request_id: "pev_01JG7Z4K8N1R5T9W2Y6B0D3F7Q",
    });
    expect(entry.requestId).toBe("pev_01JG7Z4K8N1R5T9W2Y6B0D3F7Q");
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["阶段：待处理 改为 已取消"]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([`平台订单 ID|${ROW_ID}|${ROW_ID}`, "阶段|待处理|已取消*"]);
  });

  it("attention_cleared：标记用 flagName（阶段当 committed），错误码只在详情写", () => {
    const entry = opsEntry({
      action: "attention_cleared",
      object_type: "platform_order",
      object_id: ROW_ID,
      before: { platform_order_row_id: ROW_ID, attention: "missing_platform_id", attention_code: null },
      after: { platform_order_row_id: ROW_ID, attention: null, attention_code: null },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["标记：没有单据 ID 改为 无"]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      `平台订单 ID|${ROW_ID}|${ROW_ID}`,
      "标记|没有单据 ID|无*",
      "错误码|无|无",
    ]);
    const rejected = opsEntry({
      action: "attention_cleared",
      object_type: "platform_order",
      object_id: ROW_ID,
      before: { platform_order_row_id: ROW_ID, attention: "core_rejected", attention_code: "INSUFFICIENT_STOCK" },
      after: { platform_order_row_id: ROW_ID, attention: null, attention_code: null },
    });
    expect(changeZh(opsChangeRows(rejected, OPS_CONTEXT))).toEqual(["标记：库存账没有接受 改为 无"]);
    expect(detailZh(opsDetailRows(rejected, OPS_CONTEXT))[2]).toBe("错误码|INSUFFICIENT_STOCK|无*");
  });

  it("alert_acknowledged：ID、种类与时间只在详情写，列表没有可写的", () => {
    const entry = opsEntry({
      action: "alert_acknowledged",
      object_type: "alert",
      object_id: ALERT_ID,
      before: null,
      after: { alert_id: ALERT_ID, kind: "auth_failed", acked_at: "2026-12-30T02:00:00.000000Z" },
    });
    expect(opsChangeRows(entry, OPS_CONTEXT)).toEqual([]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      `告警 ID|—|${ALERT_ID}`,
      "告警种类|—|平台授权失效",
      "确认时间（UTC+8）|—|2026-12-30 10:00:00",
    ]);
  });

  it("incident_decision：channel_id 为 null 的写无", () => {
    const entry = opsEntry({
      action: "incident_decision",
      object_type: "channel",
      object_id: SHOPEE,
      before: null,
      after: { decision: "stop_selling", channel_id: SHOPEE },
    });
    expect(opsChangeRows(entry, OPS_CONTEXT)).toEqual([
      { kind: "single", label: text("决定", "Decision"), value: text("先停售", "Stop selling") },
    ]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual(["平台|—|Shopee", "决定|—|先停售"]);
    const both = opsEntry({
      action: "incident_decision",
      object_type: null,
      object_id: null,
      before: null,
      after: { decision: "continue_selling", channel_id: null },
    });
    expect(changeZh(opsChangeRows(both, OPS_CONTEXT))).toEqual(["决定：继续卖"]);
    expect(detailZh(opsDetailRows(both, OPS_CONTEXT))).toEqual(["平台|—|无", "决定|—|继续卖"]);
  });

  it("reconciliation_started", () => {
    const entry = opsEntry({
      action: "reconciliation_started",
      object_type: "reconciliation",
      object_id: RUN_ID,
      before: null,
      after: { run_id: RUN_ID, trigger: "manual" },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["怎么发起：人工"]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([`对账 ID|—|${RUN_ID}`, "怎么发起|—|人工"]);
    const scheduled = opsEntry({ before: null, after: { run_id: RUN_ID, trigger: "scheduled" } });
    expect(changeZh(opsChangeRows(scheduled, OPS_CONTEXT))).toEqual(["怎么发起：每天自动"]);
  });

  it("connection_authorized：之前是空对象的权限写没有", () => {
    const entry = opsEntry({
      action: "connection_authorized",
      before: { channel_id: SHOPEE, status: "not_connected", mode: "manual", capabilities: {} },
      after: {
        channel_id: SHOPEE,
        status: "active",
        mode: "manual",
        capabilities: { ...ALL_AVAILABLE, webhook: "pending" },
      },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual([
      "连接：没有连接 改为 已连接",
      "权限：没有 改为 4 项可用",
    ]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      "平台|Shopee|Shopee",
      "模式|人工模式|人工模式",
      "连接|没有连接|已连接*",
      "权限|没有|4 项可用*",
    ]);
    expect(opsChangeRows(entry, OPS_CONTEXT)[1]).toMatchObject({
      label: text("权限", "Permissions"),
      before: text("没有", "None"),
      after: text("4 项可用", "4 available"),
    });
  });

  it("connection_disconnected：断开之后是空对象", () => {
    const entry = opsEntry({
      action: "connection_disconnected",
      before: { channel_id: SHOPEE, status: "active", mode: "manual", capabilities: ALL_AVAILABLE },
      after: { channel_id: SHOPEE, status: "not_connected", mode: "manual", capabilities: {} },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual([
      "连接：已连接 改为 没有连接",
      "权限：5 项可用 改为 没有",
    ]);
    // 断开之后的空对象写没有，与之前不同，算变了、加粗。
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      "平台|Shopee|Shopee",
      "模式|人工模式|人工模式",
      "连接|已连接|没有连接*",
      "权限|5 项可用|没有*",
    ]);
    expect(opsDetailRows(entry, OPS_CONTEXT)[3]).toEqual({
      label: text("权限", "Permissions"),
      before: text("5 项可用", "5 available"),
      after: text("没有", "None"),
      changed: true,
    });
  });

  it("connection_mode_changed：权限前后一样写几项可用，列表不写；键的先后不影响", () => {
    const entry = opsEntry({
      action: "connection_mode_changed",
      before: { mode: "manual", status: "active", capabilities: ALL_AVAILABLE, channel_id: SHOPEE },
      after: { capabilities: ALL_AVAILABLE, channel_id: SHOPEE, mode: "auto", status: "active" },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["模式：人工模式 改为 自动模式"]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      "平台|Shopee|Shopee",
      "模式|人工模式|自动模式*",
      "连接|已连接|已连接",
      "权限|5 项可用|5 项可用",
    ]);
    expect(opsDetailRows(entry, OPS_CONTEXT)[1]).toEqual({
      label: text("模式", "Mode"),
      before: text("人工模式", "Manual mode"),
      after: text("自动模式", "Automatic mode"),
      changed: true,
    });
  });

  it("connection_status_changed：作业写的", () => {
    const entry = opsEntry({
      action: "connection_status_changed",
      before: { channel_id: TIKTOK, status: "active", mode: "auto", capabilities: ALL_AVAILABLE },
      after: { channel_id: TIKTOK, status: "auth_failed", mode: "auto", capabilities: ALL_AVAILABLE },
      object_id: TIKTOK,
      actor_ref: null,
      actor_role: null,
      request_id: null,
    });
    expect(isSystemEntry(entry)).toBe(true);
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["连接：已连接 改为 授权失效"]);
    expect(opsChangeRows(entry, OPS_CONTEXT)[0]).toMatchObject({
      before: text("已连接", "Connected"),
      after: text("授权失效", "Authorization failed"),
    });
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      "平台|TikTok Shop|TikTok Shop",
      "模式|自动模式|自动模式",
      "连接|已连接|授权失效*",
      "权限|5 项可用|5 项可用",
    ]);
  });

  it("权限两边都有而不一样：逐项写名称与值；详情写全部项、变了的加粗", () => {
    const entry = opsEntry({
      action: "connection_authorized",
      before: { channel_id: SHOPEE, status: "active", mode: "manual", capabilities: { ...ALL_AVAILABLE, write_stock: "pending" } },
      after: {
        channel_id: SHOPEE,
        status: "active",
        mode: "manual",
        capabilities: { ...ALL_AVAILABLE, webhook: "unavailable" },
      },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual([
      "往平台写库存：申请中 改为 可用",
      "收平台通知：可用 改为 不可用",
    ]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      "平台|Shopee|Shopee",
      "模式|人工模式|人工模式",
      "连接|已连接|已连接",
      "读平台商品|可用|可用",
      "读平台库存|可用|可用",
      "往平台写库存|申请中|可用*",
      "读平台订单|可用|可用",
      "收平台通知|可用|不可用*",
    ]);
  });
});

describe("运营日志：缺的、为空的与白名单之外的", () => {
  it("键在而值为 null 写无；这一边没有这个键写减号", () => {
    const entry = opsEntry({
      action: "write_pause_set",
      object_type: "tenant",
      object_id: TENANT_ID,
      before: { paused: false },
      after: { paused: true, review_reason: null },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["自动写平台已暂停：否 改为 是", "为什么：— 改为 无"]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual(["自动写平台已暂停|否|是*", "为什么|—|无"]);
  });

  it("前后都为空：没有可写的，详情也没有字段", () => {
    const entry = opsEntry({ before: null, after: null });
    expect(opsChangeRows(entry, OPS_CONTEXT)).toEqual([]);
    expect(opsDetailRows(entry, OPS_CONTEXT)).toEqual([]);
  });

  it("只有之前：前改为减号", () => {
    const entry = opsEntry({ before: { paused: true }, after: null });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual(["自动写平台已暂停：是 改为 —"]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual(["自动写平台已暂停|是|—"]);
  });

  it("白名单之外的字段写原字段名、值照原文，不丢；认得的字段值认不出的照原文", () => {
    const entry = opsEntry({
      action: "write_pause_set",
      before: { paused: false, extra_note: "old", nested: { a: 1 }, stage: "weird" },
      after: { paused: true, extra_note: "new", nested: { a: 1 }, stage: "weird" },
    });
    expect(changeZh(opsChangeRows(entry, OPS_CONTEXT))).toEqual([
      "自动写平台已暂停：否 改为 是",
      "extra_note：old 改为 new",
    ]);
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual([
      "自动写平台已暂停|否|是*",
      "阶段|weird|weird",
      "extra_note|old|new*",
      'nested|{"a":1}|{"a":1}',
    ]);
    expect(opsChangeRows(entry, OPS_CONTEXT)[1]).toEqual({
      kind: "pair",
      label: text("extra_note", "extra_note"),
      before: text("old", "old"),
      after: text("new", "new"),
    });
  });

  it("时间不合格式照原文", () => {
    const entry = opsEntry({ before: null, after: { acked_at: "not-a-time" } });
    expect(detailZh(opsDetailRows(entry, OPS_CONTEXT))).toEqual(["确认时间（UTC+8）|—|not-a-time"]);
  });
});

describe("fetchPlatformOps", () => {
  const skuEntry = rawOps({
    action: "manual_quota_confirmed",
    object_type: "sku",
    object_id: SKU_ID,
    before: { channel_id: SHOPEE, sku_id: SKU_ID, manual_confirmed_quota: 6 },
    after: { channel_id: SHOPEE, sku_id: SKU_ID, manual_confirmed_quota: 8 },
  });

  it("先读这一页（action 与游标原样传），再读池与 SKU 编码", async () => {
    const urls: string[] = [];
    const data = { items: [skuEntry, rawOps()], next_cursor: "11" };
    const fetch = fakeFetch([ok(data), ok(poolsData()), ok({ skus: [rawSku(SKU_ID, "DEMO-TEE-BLK-M")] })], urls);
    const result = await fetchPlatformOps("manual_quota_confirmed", "20", { fetch });
    expect(urls).toEqual([
      platformOpsPath("manual_quota_confirmed", "20"),
      POOLS_PATH,
      `/api/v1/admin/skus?ids=${SKU_ID}`,
    ]);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.page.nextCursor).toBe("11");
    expect(result.page.items).toHaveLength(2);
    expect(result.page.codes.get(SKU_ID)).toBe("DEMO-TEE-BLK-M");
    expect(result.page.channels.map((channel) => channel.channelId)).toEqual([SHOPEE]);
  });

  it("平台名与编码没读到：照样给列表（页面写 ID）", async () => {
    const urls: string[] = [];
    const data = { items: [skuEntry], next_cursor: null };
    const result = await fetchPlatformOps(null, null, { fetch: fakeFetch([ok(data), "network", "network"], urls) });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.page.channels).toEqual([]);
    expect(result.page.codes.size).toBe(0);
  });

  it("这一页没有 SKU：不读编码", async () => {
    const urls: string[] = [];
    const result = await fetchPlatformOps(null, null, {
      fetch: fakeFetch([ok({ items: [rawOps()], next_cursor: null }), ok(poolsData())], urls),
    });
    expect(result.kind).toBe("ok");
    expect(urls).toHaveLength(2);
  });

  it("200 而形状不对当作读失败，不读池", async () => {
    const urls: string[] = [];
    const result = await fetchPlatformOps(null, null, {
      fetch: fakeFetch([ok({ items: [rawOps({ before: "x" })], next_cursor: null })], urls),
    });
    expect(result).toEqual({ kind: "failed", text: notLoadedText(SERVICE_UNAVAILABLE), requestId: "req_ok" });
    expect(urls).toHaveLength(1);
  });

  it("网络错误是读失败", async () => {
    const result = await fetchPlatformOps(null, null, { fetch: fakeFetch(["network"], []) });
    expect(result).toMatchObject({ kind: "failed", text: notLoadedText(NETWORK_ERROR_TEXT) });
  });

  it("要换编码的 SKU：对象与前后值里的 sku_id，去重", () => {
    const entries = [opsEntry(skuEntry), opsEntry({ before: { sku_id: OTHER_SKU_ID }, after: { sku_id: SKU_ID } })];
    expect(opsSkuIds(entries)).toEqual([SKU_ID, OTHER_SKU_ID]);
  });
});
