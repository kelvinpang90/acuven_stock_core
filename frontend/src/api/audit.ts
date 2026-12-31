// 审计记录的目录变更与配额变更两个标签页（docs/ADMIN_FRONTEND.md 第 2.2 节“审计”一行，第 4.6、5 节；契约 §2.7、§3.1 的变更记录）：
// CORE-TASK-101 的 GET catalog-changes（object_id、after、limit）与 CORE-TASK-100 的 GET allocation-changes（pool_id、sku_id、
// after、limit），SKU 编码与 ID 互换用 GET skus，平台名取 GET pools。记录的解析、十二种 event_type 的写法、changes 逐个字段的
// 前后值、筛选一格怎么认（完整的 ID 还是编码）与查询串、列表状态都是导出的纯函数（audit.test.ts），页面只接线。

import type { Text } from "../lib/lang";
import { currentAfter, loaded, pageParams, type Pager } from "../lib/paging";
import { request, type Answer } from "../lib/request";
import { pathFor } from "../lib/router";
import { lookupInput, lookupPath, priceText, readLookup } from "./catalog";
import { fetchSkusByIds } from "./listings";
import { requestRelogin, sessionRejection, type CallOptions } from "./session";
import {
  ALLOCATION_CHANGES_PATH,
  POOLS_PATH,
  baseFailure,
  changeLines,
  listingStatusText,
  modelIdText,
  notLoadedText,
  platformName,
  readPools,
  skuStatusText,
  type ChangeLine,
  type PoolChannel,
  type ReadFailure,
} from "./stock";

export const CATALOG_CHANGES_PATH = "/api/v1/admin/catalog-changes";

// 取值以 app/domain/catalog.py 为准。
const SKU_TYPE = "sku";
const LISTING_TYPE = "listing";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || isText(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function raw(value: string): Text {
  return { zh: value, en: value };
}

/** 游标是 `id` 的十进制文本；接口给的是整数。 */
function readId(value: unknown): string | null {
  if (isInt(value)) return String(value);
  return isText(value) ? value : null;
}

// ======================================================================================
// 读一页的路径：游标原样作 `after`
// ======================================================================================

export function catalogChangesPath(objectId: string | null, after: string | null): string {
  const params = objectId === null ? undefined : new URLSearchParams({ object_id: objectId });
  return `${CATALOG_CHANGES_PATH}?${pageParams(after, params).toString()}`;
}

export function allocationChangesListPath(poolId: string, skuId: string | null, after: string | null): string {
  const params = new URLSearchParams({ pool_id: poolId });
  if (skuId !== null) params.set("sku_id", skuId);
  return `${ALLOCATION_CHANGES_PATH}?${pageParams(after, params).toString()}`;
}

// ======================================================================================
// 记录的解析：形状不对整页当作读失败
// ======================================================================================

/** 一条目录变更（app/api/admin_catalog.py 的 change_representation）。 */
export interface CatalogChange {
  readonly id: string;
  readonly eventType: string;
  readonly objectType: string;
  readonly objectId: string;
  readonly productId: string | null;
  /** 对象这次改动后的版本。 */
  readonly version: number;
  /** 字段 → `{before, after}`；新建时 `before` 都是 null。 */
  readonly changes: Readonly<Record<string, unknown>>;
  readonly actorRef: string | null;
  readonly actorRole: string | null;
  readonly reason: string | null;
  readonly importId: string | null;
  readonly requestId: string | null;
  readonly createdAt: string;
}

export function readCatalogChange(value: unknown): CatalogChange | null {
  if (!isRecord(value)) return null;
  const { event_type, object_type, object_id, product_id, version, changes } = value;
  const { actor_ref, actor_role, reason, import_id, request_id, created_at } = value;
  const id = readId(value.id);
  if (id === null || !isText(event_type) || !isText(object_type) || !isText(object_id)) return null;
  if (!isTextOrNull(product_id) || !isInt(version) || !isRecord(changes) || !isText(created_at)) return null;
  if (!isStringOrNull(actor_ref) || !isStringOrNull(actor_role) || !isStringOrNull(reason)) return null;
  if (!isStringOrNull(import_id) || !isStringOrNull(request_id)) return null;
  return {
    id,
    eventType: event_type,
    objectType: object_type,
    objectId: object_id,
    productId: product_id,
    version,
    changes,
    actorRef: actor_ref,
    actorRole: actor_role,
    reason,
    importId: import_id,
    requestId: request_id,
    createdAt: created_at,
  };
}

/** 一条配额变更（app/api/admin_allocations.py 的 change_representation）。 */
export interface AllocationAuditChange {
  readonly id: string;
  readonly poolId: string;
  readonly skuId: string;
  /** `changes` 用 api/stock.ts 的 changeLines 解析：安全库存在前，配额按 `channel_id`。 */
  readonly lines: readonly ChangeLine[];
  readonly reason: string | null;
  readonly actorRef: string | null;
  readonly actorRole: string | null;
  readonly requestId: string | null;
  readonly createdAt: string;
}

export function readAllocationChange(value: unknown): AllocationAuditChange | null {
  if (!isRecord(value)) return null;
  const { pool_id, sku_id, changes, reason, actor_ref, actor_role, request_id, created_at } = value;
  const id = readId(value.id);
  if (id === null || !isText(pool_id) || !isText(sku_id) || !isRecord(changes) || !isText(created_at)) return null;
  if (!isStringOrNull(reason) || !isStringOrNull(actor_ref) || !isStringOrNull(actor_role)) return null;
  if (!isStringOrNull(request_id)) return null;
  return {
    id,
    poolId: pool_id,
    skuId: sku_id,
    lines: changeLines(changes),
    reason,
    actorRef: actor_ref,
    actorRole: actor_role,
    requestId: request_id,
    createdAt: created_at,
  };
}

export interface ChangePage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

function readChangePage<T>(data: unknown, readItem: (value: unknown) => T | null): ChangePage<T> | null {
  if (!isRecord(data) || !Array.isArray(data.items)) return null;
  const next = data.next_cursor;
  if (!isTextOrNull(next)) return null;
  const items: T[] = [];
  for (const item of data.items) {
    const change = readItem(item);
    if (change === null) return null;
    items.push(change);
  }
  return { items, nextCursor: next };
}

/** GET catalog-changes 的 `data`（`{"items", "next_cursor"}`）；形状不对为 null。 */
export function readCatalogChangePage(data: unknown): ChangePage<CatalogChange> | null {
  return readChangePage(data, readCatalogChange);
}

/** GET allocation-changes 的 `data`；形状不对为 null。 */
export function readAllocationChangePage(data: unknown): ChangePage<AllocationAuditChange> | null {
  return readChangePage(data, readAllocationChange);
}

// ======================================================================================
// 做了什么、操作时的角色、哪一个
// ======================================================================================

/** 十二种 event_type 的写法（视觉稿 AuditStates 的表）。 */
export const EVENT_TYPE_NAMES: Readonly<Record<string, Text>> = {
  product_created: { zh: "新建商品", en: "Product created" },
  product_updated: { zh: "改商品", en: "Product updated" },
  product_deactivated: { zh: "停用商品", en: "Product deactivated" },
  product_reactivated: { zh: "重新启用商品", en: "Product reactivated" },
  sku_created: { zh: "新建 SKU", en: "SKU created" },
  sku_updated: { zh: "改 SKU", en: "SKU updated" },
  sku_deactivated: { zh: "停用 SKU", en: "SKU deactivated" },
  sku_reactivated: { zh: "重新启用 SKU", en: "SKU reactivated" },
  sku_merged: { zh: "合并 SKU", en: "SKU merged" },
  listing_linked: { zh: "挂上平台商品", en: "Listing linked" },
  listing_relinked: { zh: "改挂平台商品", en: "Listing relinked" },
  listing_unlinked: { zh: "解除平台商品", en: "Listing unlinked" },
};

/** 做了什么；认不出的照原文。 */
export function eventTypeText(eventType: string): Text {
  return (Object.hasOwn(EVENT_TYPE_NAMES, eventType) ? EVENT_TYPE_NAMES[eventType] : undefined) ?? raw(eventType);
}

export const BULK_IMPORT: Text = { zh: "批量导入", en: "Bulk import" };

/** `import_id` 不为空：做了什么下面另写批量导入。 */
export function fromImport(change: CatalogChange): boolean {
  return change.importId !== null && change.importId !== "";
}

const ROLE_NAMES: Readonly<Record<string, Text>> = {
  catalog_admin: { zh: "目录主管", en: "Catalog admin" },
  stock_admin: { zh: "库存主管", en: "Stock admin" },
  stock_operator: { zh: "库存操作员", en: "Stock operator" },
};

/** 操作时的角色；没有为 null（页面写横线），认不出的照原文。 */
export function roleText(role: string | null): Text | null {
  if (role === null || role === "") return null;
  return (Object.hasOwn(ROLE_NAMES, role) ? ROLE_NAMES[role] : undefined) ?? raw(role);
}

/** `sku_id` → 读到的 SKU 编码；没读到的不在里面。 */
export type SkuCodes = ReadonlyMap<string, string>;

export type ChangeTarget =
  /** SKU 写编码，没读到写 ID。 */
  | { readonly kind: "sku"; readonly skuId: string; readonly code: string | null }
  /** 商品与平台商品写 ID（记录里没有名称）。 */
  | { readonly kind: "id"; readonly id: string };

export function changeTarget(change: CatalogChange, codes: SkuCodes): ChangeTarget {
  if (change.objectType === SKU_TYPE) {
    return { kind: "sku", skuId: change.objectId, code: codes.get(change.objectId) ?? null };
  }
  return { kind: "id", id: change.objectId };
}

// ======================================================================================
// 改动：changes 逐个字段写成前改为后
// ======================================================================================

export type ChangeRow =
  /** 一个字段：前改为后；为空的已写成无。 */
  | { readonly kind: "pair"; readonly label: Text; readonly before: Text; readonly after: Text }
  /** 不是前后值形状的：按键值对逐层展开，键路径与值照原文。 */
  | { readonly kind: "raw"; readonly path: string; readonly value: string };

export const NONE: Text = { zh: "无", en: "none" };
/** 前后值之间那几个字。 */
export const CHANGE_JOINER: Text = { zh: " 改为 ", en: " to " };

/** 字段名后面的冒号。 */
export function labelText(label: Text): Text {
  return { zh: `${label.zh}：`, en: `${label.en}: ` };
}

/** 认得的字段的中英名称；其余写原字段名。 */
export const FIELD_LABELS: Readonly<Record<string, Text>> = {
  name: { zh: "名称", en: "Name" },
  sku_code: { zh: "SKU 编码", en: "SKU code" },
  barcode: { zh: "条码", en: "Barcode" },
  reference_price: { zh: "参考价", en: "Reference price" },
  status: { zh: "状态", en: "Status" },
  product_id: { zh: "商品 ID", en: "Product ID" },
  sku_id: { zh: "SKU", en: "SKU" },
  merged_into_sku_id: { zh: "合并到", en: "Merged into" },
  channel_id: { zh: "平台", en: "Platform" },
  platform_item_id: { zh: "平台商品 ID", en: "Platform item ID" },
  platform_model_id: { zh: "规格 ID", en: "Variation ID" },
};

const SKU_ID_FIELDS: ReadonlySet<string> = new Set(["sku_id", "merged_into_sku_id"]);

/** 改动里用到的平台与 SKU 编码。 */
export interface ChangeContext {
  /** 这条记录的 object_type：状态的写法跟着它（平台商品写生效、已解除）。 */
  readonly objectType: string;
  readonly channels: readonly PoolChannel[];
  readonly codes: SkuCodes;
}

function rawString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  return JSON.stringify(value);
}

/** 入口的平台名；读不到入口时是 `channel_id` 原文。 */
export function channelText(channels: readonly PoolChannel[], channelId: string): Text {
  const channel = channels.find((candidate) => candidate.channelId === channelId);
  return channel === undefined ? raw(channelId) : platformName(channel.platform ?? channelId);
}

function priceValue(value: unknown): Text | null {
  if (!isRecord(value)) return null;
  const { amount_minor, currency } = value;
  if (typeof amount_minor !== "number" || !Number.isSafeInteger(amount_minor) || amount_minor < 0) return null;
  if (!isText(currency)) return null;
  return raw(priceText({ amountMinor: amount_minor, currency }));
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

/** 一个字段的一个值；为空写无，不是认得的形状照原文。 */
export function fieldValueText(field: string, value: unknown, context: ChangeContext): Text {
  if (isEmpty(value)) return NONE;
  if (field === "reference_price") return priceValue(value) ?? raw(rawString(value));
  if (typeof value !== "string") return raw(rawString(value));
  switch (field) {
    case "status":
      return context.objectType === LISTING_TYPE ? listingStatusText(value) : skuStatusText(value);
    case "sku_id":
    case "merged_into_sku_id":
      return raw(context.codes.get(value) ?? value);
    case "channel_id":
      return channelText(context.channels, value);
    case "platform_model_id":
      return modelIdText(value);
    default:
      return raw(value);
  }
}

/** 恰好是 `{before, after}` 两个键。 */
function isPair(value: unknown): value is { before: unknown; after: unknown } {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 2 && Object.hasOwn(value, "before") && Object.hasOwn(value, "after");
}

function expand(path: string, value: unknown, rows: ChangeRow[]): void {
  if (isRecord(value) && Object.keys(value).length > 0) {
    for (const [key, inner] of Object.entries(value)) expand(`${path}.${key}`, inner, rows);
    return;
  }
  rows.push({ kind: "raw", path, value: rawString(value) });
}

/** 目录变更的改动：按 changes 里的先后，每个字段一行。 */
export function catalogChangeRows(changes: Readonly<Record<string, unknown>>, context: ChangeContext): ChangeRow[] {
  const rows: ChangeRow[] = [];
  for (const [field, value] of Object.entries(changes)) {
    if (!isPair(value)) {
      expand(field, value, rows);
      continue;
    }
    const label = (Object.hasOwn(FIELD_LABELS, field) ? FIELD_LABELS[field] : undefined) ?? raw(field);
    rows.push({
      kind: "pair",
      label,
      before: fieldValueText(field, value.before, context),
      after: fieldValueText(field, value.after, context),
    });
  }
  return rows;
}

const SAFETY_STOCK_LABEL: Text = { zh: "安全库存", en: "Safety stock" };

/** 配额变更的改动：“Shopee 配额：8 改为 14”；平台名取 GET pools 的入口。 */
export function allocationChangeRows(lines: readonly ChangeLine[], channels: readonly PoolChannel[]): ChangeRow[] {
  return lines.map((line): ChangeRow => {
    switch (line.kind) {
      case "safetyStock":
        return { kind: "pair", label: SAFETY_STOCK_LABEL, before: raw(String(line.before)), after: raw(String(line.after)) };
      case "quota": {
        const name = channelText(channels, line.channelId);
        return {
          kind: "pair",
          label: { zh: `${name.zh} 配额`, en: `${name.en} quota` },
          before: raw(String(line.before)),
          after: raw(String(line.after)),
        };
      }
      case "other":
        return { kind: "raw", path: line.key, value: line.raw };
    }
  });
}

/** 这一页要换成编码的 SKU：SKU 记录的对象，加上改动里 sku_id、merged_into_sku_id 的前后值；去重、按出现的先后。 */
export function catalogSkuIds(changes: readonly CatalogChange[]): string[] {
  const ids = new Set<string>();
  for (const change of changes) {
    if (change.objectType === SKU_TYPE) ids.add(change.objectId);
    for (const [field, value] of Object.entries(change.changes)) {
      if (!SKU_ID_FIELDS.has(field) || !isPair(value)) continue;
      for (const side of [value.before, value.after]) if (isText(side)) ids.add(side);
    }
  }
  return [...ids];
}

export function allocationSkuIds(changes: readonly AllocationAuditChange[]): string[] {
  return [...new Set(changes.map((change) => change.skuId))];
}

// ======================================================================================
// 筛选：查询串只放 ID，输入框能换回编码的写编码
// ======================================================================================

const ID_BODY = "[0-9A-HJKMNP-TV-Z]{26}";
// 后台 ID 的形状（app/services/allocations.py 的 is_valid_id），只认这三种前缀。
const SKU_ID = new RegExp(`^sku_${ID_BODY}$`);
const OBJECT_ID = new RegExp(`^(?:sku|prd|lst)_${ID_BODY}$`);

export type ObjectKind = "sku" | "product" | "listing";

/** 完整的 SKU、商品或平台商品记录 ID 是哪一种；不是为 null。 */
export function objectKind(id: string): ObjectKind | null {
  if (!OBJECT_ID.test(id)) return null;
  if (id.startsWith("sku_")) return "sku";
  return id.startsWith("prd_") ? "product" : "listing";
}

/** 目录变更网址里的 `object_id`；不是三种完整的 ID 的当作没有。 */
export function readCatalogQuery(search: string): string | null {
  const id = new URLSearchParams(search).get("object_id");
  return id !== null && objectKind(id) !== null ? id : null;
}

export function catalogChangesHref(objectId: string | null): string {
  const base = pathFor("auditCatalogChanges");
  return objectId === null ? base : `${base}?${new URLSearchParams({ object_id: objectId }).toString()}`;
}

/** 配额变更网址里的 `sku_id`；不是完整的 SKU ID 的当作没有。 */
export function readAllocationQuery(search: string): string | null {
  const id = new URLSearchParams(search).get("sku_id");
  return id !== null && SKU_ID.test(id) ? id : null;
}

export function allocationChangesHref(skuId: string | null): string {
  const base = pathFor("auditAllocationChanges");
  return skuId === null ? base : `${base}?${new URLSearchParams({ sku_id: skuId }).toString()}`;
}

export type FilterInput =
  /** 没填：看全部。 */
  | { readonly kind: "all" }
  /** 完整的 ID：直接用。 */
  | { readonly kind: "id"; readonly id: string }
  /** 当作 SKU 编码去换 ID。 */
  | { readonly kind: "code"; readonly code: string }
  /** 编码的格式都不对：不查，写找不到，也不发列表请求。 */
  | { readonly kind: "noMatch" };

function codeInput(text: string): FilterInput {
  const input = lookupInput("sku_code", text);
  return input.kind === "ready" ? { kind: "code", code: input.value } : { kind: "noMatch" };
}

/** 目录变更的一格：先看是不是完整的 ID（sku_、prd_、lst_ 开头且形状对），不是就当编码。 */
export function catalogFilterInput(rawInput: string): FilterInput {
  const text = rawInput.trim();
  if (text === "") return { kind: "all" };
  if (objectKind(text) !== null) return { kind: "id", id: text };
  return codeInput(text);
}

/** 配额变更的一格只填 SKU 编码。 */
export function allocationFilterInput(rawInput: string): FilterInput {
  const text = rawInput.trim();
  return text === "" ? { kind: "all" } : codeInput(text);
}

export const NO_CODE_OR_ID: Text = {
  zh: "没有 SKU 现在用这个编码，也不是完整的 ID",
  en: "No SKU uses this code, and it is not a complete ID",
};
export const NO_CODE: Text = { zh: "没有 SKU 现在用这个编码", en: "No SKU uses this code now" };

export type CodeLookup =
  | { readonly kind: "found"; readonly skuId: string }
  | { readonly kind: "notFound" }
  /** 没查成：写在字段下，带请求编号。 */
  | { readonly kind: "failed"; readonly text: Text };

function withRequestId(text: Text, requestId: string | null): Text {
  if (requestId === null) return text;
  return { zh: `${text.zh}（请求编号 ${requestId}）`, en: `${text.en} (Request ID ${requestId})` };
}

/** 按编码查 SKU 的回答（api/catalog.ts 的 readLookup）；401 时由它弹出重新登录。 */
export function codeLookupFrom(answer: Answer): CodeLookup {
  const result = readLookup(answer, "sku_code");
  switch (result.kind) {
    case "found":
      return { kind: "found", skuId: result.sku.skuId };
    case "notFound":
      return { kind: "notFound" };
    case "invalid":
      return { kind: "failed", text: result.error };
    case "failed": {
      const text =
        result.detail === null
          ? result.text
          : { zh: `${result.text.zh}：${result.detail.zh}`, en: `${result.text.en} ${result.detail.en}` };
      return { kind: "failed", text: withRequestId(text, result.requestId) };
    }
  }
}

export async function lookUpCode(code: string, options: CallOptions = {}): Promise<CodeLookup> {
  return codeLookupFrom(await request(lookupPath("sku_code", code), options));
}

/** 打开时输入框里写什么：SKU 的 ID 读到编码就写编码，其余写 ID；没有筛选为空。 */
export function filterInputText(id: string | null, code: string | null): string {
  if (id === null) return "";
  return objectKind(id) === "sku" && code !== null ? code : id;
}

/** 打开时要不要按 ID 读编码：只有 SKU 的 ID 能换回编码。 */
export function needsFilterCode(id: string | null): id is string {
  return id !== null && objectKind(id) === "sku";
}

/** 读编码的回答里这个 SKU 的编码；没读到为 null，输入框写 ID。 */
export async function fetchFilterCode(skuId: string, options: CallOptions = {}): Promise<string | null> {
  const result = await fetchSkusByIds([skuId], options);
  return result.kind === "ok" ? (result.skus.get(skuId)?.skuCode ?? null) : null;
}

/** 第一页就没有时那一句；筛选后的另给看全部。 */
export function catalogEmptyText(objectId: string | null): Text {
  switch (objectId === null ? null : objectKind(objectId)) {
    case null:
      return { zh: "还没有目录变更。", en: "No catalog changes yet." };
    case "sku":
      return { zh: "这个 SKU 没有目录变更。", en: "No catalog changes for this SKU." };
    case "product":
      return { zh: "这个商品没有目录变更。", en: "No catalog changes for this product." };
    case "listing":
      return { zh: "这条平台商品没有目录变更。", en: "No catalog changes for this listing." };
  }
}

export function allocationEmptyText(skuId: string | null): Text {
  return skuId === null
    ? { zh: "还没有配额变更。", en: "No quota changes yet." }
    : { zh: "这个 SKU 没有配额变更。", en: "No quota changes for this SKU." };
}

export const SHOW_ALL: Text = { zh: "看全部", en: "Show all" };

// ======================================================================================
// 读一页：先读池（平台名），再读列表，再把这一页的 SKU 换成编码
// ======================================================================================

export interface AuditPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly channels: readonly PoolChannel[];
  /** 这一页用到的 SKU 编码；读编码失败时为空，页面写 ID。 */
  readonly codes: SkuCodes;
}

export type AuditResult<T> =
  | { readonly kind: "ok"; readonly page: AuditPage<T> }
  /** 这个租户还没有池（只有配额变更会有）。 */
  | { readonly kind: "noPool" }
  | ReadFailure;

function failed(answer: Answer): ReadFailure {
  // 读请求得到 401：弹出重新登录；列表区域照样写读失败，登录后点重试。
  if (sessionRejection(answer) === "relogin") requestRelogin();
  return { kind: "failed", text: notLoadedText(baseFailure(answer)), requestId: answer.requestId };
}

async function readCodes(ids: readonly string[], options: CallOptions): Promise<SkuCodes> {
  if (ids.length === 0) return new Map();
  const result = await fetchSkusByIds(ids, options);
  if (result.kind !== "ok") return new Map();
  return new Map([...result.skus.values()].map((sku) => [sku.skuId, sku.skuCode]));
}

async function readPoolList(options: CallOptions) {
  const answer = await request(POOLS_PATH, options);
  const pools = answer.kind === "success" ? readPools(answer.data) : null;
  return { answer, pools };
}

/** 目录变更的一页；GET pools 读失败也当作列表读失败。平台名取全部池的入口。 */
export async function fetchCatalogChanges(
  objectId: string | null,
  after: string | null,
  options: CallOptions = {},
): Promise<AuditResult<CatalogChange>> {
  const { answer: poolsAnswer, pools } = await readPoolList(options);
  if (pools === null) return failed(poolsAnswer);
  const answer = await request(catalogChangesPath(objectId, after), options);
  const page = answer.kind === "success" ? readCatalogChangePage(answer.data) : null;
  if (page === null) return failed(answer);
  const codes = await readCodes(catalogSkuIds(page.items), options);
  return { kind: "ok", page: { ...page, channels: pools.flatMap((pool) => pool.channels), codes } };
}

/** 配额变更的一页：池取第一个（V1 每租户一个），平台名取它的入口。 */
export async function fetchAllocationChanges(
  skuId: string | null,
  after: string | null,
  options: CallOptions = {},
): Promise<AuditResult<AllocationAuditChange>> {
  const { answer: poolsAnswer, pools } = await readPoolList(options);
  if (pools === null) return failed(poolsAnswer);
  const pool = pools[0];
  if (pool === undefined) return { kind: "noPool" };
  const answer = await request(allocationChangesListPath(pool.poolId, skuId, after), options);
  const page = answer.kind === "success" ? readAllocationChangePage(answer.data) : null;
  if (page === null) return failed(answer);
  const codes = await readCodes(allocationSkuIds(page.items), options);
  return { kind: "ok", page: { ...page, channels: pool.channels, codes } };
}

// ======================================================================================
// 列表状态：读取中与读失败都不留旧数据，迟到的回答丢掉
// ======================================================================================

export type AuditView<T> = { readonly kind: "loading" } | AuditResult<T>;

export interface AuditListState<T> {
  /** 第几次读：只收最近一次的回答。 */
  readonly seq: number;
  readonly pager: Pager;
  readonly view: AuditView<T>;
}

/** 翻页、重试或换了筛选：换成 `pager` 的当前页，清掉旧内容；`seq` 由页面给。 */
export function startAuditLoad<T>(pager: Pager, seq: number): AuditListState<T> {
  return { seq, pager, view: { kind: "loading" } };
}

export function auditArrived<T>(state: AuditListState<T>, seq: number, result: AuditResult<T>): AuditListState<T> {
  if (seq !== state.seq) return state;
  if (result.kind !== "ok") return { ...state, view: result };
  const page = { items: result.page.items, next_cursor: result.page.nextCursor };
  return { ...state, pager: loaded(state.pager, currentAfter(state.pager), page), view: result };
}

/** 第一页就没有：写空状态；翻到后面一页才没有的照常给翻页。 */
export function isEmptyFirstPage<T>(state: AuditListState<T>): boolean {
  return state.view.kind === "ok" && state.view.page.items.length === 0 && state.pager.stack.length === 1;
}
