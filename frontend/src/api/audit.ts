// 审计记录的目录变更与配额变更两个标签页（docs/ADMIN_FRONTEND.md 第 2.2 节“审计”一行，第 4.6、5 节；契约 §2.7、§3.1 的变更记录）：
// CORE-TASK-101 的 GET catalog-changes（object_id、after、limit）与 CORE-TASK-100 的 GET allocation-changes（pool_id、sku_id、
// after、limit），SKU 编码与 ID 互换用 GET skus，平台名取 GET pools。记录的解析、十二种 event_type 的写法、changes 逐个字段的
// 前后值、筛选一格怎么认（完整的 ID 还是编码）与查询串、列表状态都是导出的纯函数（audit.test.ts），页面只接线。
// 平台运营日志（CORE-TASK-166；第 2.7 节，契约 §3.2 的 platform_ops_log）：CORE-TASK-163 的 GET platform-ops-log（action、
// after、limit），记录的解析、十六种 action 的写法与查询串、哪一个、改动与详情逐个字段的写法同样是导出的纯函数。

import type { Text } from "../lib/lang";
import { currentAfter, loaded, pageParams, type Pager } from "../lib/paging";
import { request, type Answer } from "../lib/request";
import { pathFor } from "../lib/router";
import { formatMyt } from "../lib/time";
import { DECISION_LABELS, alertName } from "./alerts";
import { lookupInput, lookupPath, priceText, readLookup, stockSkuHref } from "./catalog";
import { CAPABILITY_KEYS, CAPABILITY_LABELS, capabilityValue, statusBadge } from "./connections";
import { fetchSkusByIds } from "./listings";
import { flagName, platformOrderHref, stageLabel } from "./platformOrders";
import { requestRelogin, sessionRejection, type CallOptions } from "./session";
import {
  ALLOCATION_CHANGES_PATH,
  POOLS_PATH,
  baseFailure,
  changeLines,
  listingStatusText,
  modeLabel,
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

export function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

export function isTextOrNull(value: unknown): value is string | null {
  return value === null || isText(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function raw(value: string): Text {
  return { zh: value, en: value };
}

/** 游标是 `id` 的十进制文本；接口给的是整数。 */
export function readId(value: unknown): string | null {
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

export function readChangePage<T>(data: unknown, readItem: (value: unknown) => T | null): ChangePage<T> | null {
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

export function failed(answer: Answer): ReadFailure {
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

// ======================================================================================
// 平台运营日志：读一页的路径、记录的解析
// ======================================================================================

export const PLATFORM_OPS_LOG_PATH = "/api/v1/admin/platform-ops-log";

/** 十六种操作，取值以 app/models/platform_ops.py 的 OPS_ACTIONS 为准；下拉按这个先后。 */
export const OPS_ACTIONS = [
  "write_pause_set",
  "write_pause_cleared",
  "review_hold_set",
  "review_hold_cleared",
  "manual_check_recorded",
  "manual_quota_confirmed",
  "known_discrepancy_marked",
  "held_order_closed",
  "attention_cleared",
  "alert_acknowledged",
  "incident_decision",
  "reconciliation_started",
  "connection_authorized",
  "connection_disconnected",
  "connection_mode_changed",
  "connection_status_changed",
] as const;
export type OpsAction = (typeof OPS_ACTIONS)[number];

export function isOpsAction(value: string): value is OpsAction {
  return (OPS_ACTIONS as readonly string[]).includes(value);
}

/** 一页运营日志：action 为 null 时不带（看全部）；游标原样作 `after`。 */
export function platformOpsPath(action: OpsAction | null, after: string | null): string {
  const params = action === null ? undefined : new URLSearchParams({ action });
  return `${PLATFORM_OPS_LOG_PATH}?${pageParams(after, params).toString()}`;
}

/** 一条运营日志（app/api/admin_platform_ops.py 的 _ops_log_representation）。 */
export interface OpsLogEntry {
  readonly id: string;
  readonly action: string;
  readonly objectType: string | null;
  readonly objectId: string | null;
  /** 前后值原样留着；为空为 null。 */
  readonly before: Readonly<Record<string, unknown>> | null;
  readonly after: Readonly<Record<string, unknown>> | null;
  readonly reason: string | null;
  /** 三个主体列：作业写的行为空。 */
  readonly actorRef: string | null;
  readonly actorRole: string | null;
  /** 关闭待处理单记的是事件 ID（pev_ 开头），照原文。 */
  readonly requestId: string | null;
  readonly createdAt: string;
}

function isRecordOrNull(value: unknown): value is Record<string, unknown> | null {
  return value === null || isRecord(value);
}

export function readOpsLogEntry(value: unknown): OpsLogEntry | null {
  if (!isRecord(value)) return null;
  const { action, object_type, object_id, before, after, reason, actor_ref, actor_role, request_id, created_at } = value;
  const id = readId(value.id);
  if (id === null || !isText(action) || !isText(created_at)) return null;
  if (!isStringOrNull(object_type) || !isStringOrNull(object_id)) return null;
  if (!isRecordOrNull(before) || !isRecordOrNull(after)) return null;
  if (!isStringOrNull(reason) || !isStringOrNull(actor_ref) || !isStringOrNull(actor_role)) return null;
  if (!isStringOrNull(request_id)) return null;
  return {
    id,
    action,
    objectType: object_type === "" ? null : object_type,
    objectId: object_id === "" ? null : object_id,
    before,
    after,
    reason,
    actorRef: actor_ref,
    actorRole: actor_role,
    requestId: request_id,
    createdAt: created_at,
  };
}

/** GET platform-ops-log 的 `data`；有一条形状不对整页为 null（读失败）。 */
export function readOpsLogPage(data: unknown): ChangePage<OpsLogEntry> | null {
  return readChangePage(data, readOpsLogEntry);
}

// ======================================================================================
// 平台运营日志：做了什么与查询串
// ======================================================================================

/** 十六种的写法（视觉稿 PlatformOpsStates 的表，和各页按钮上的字一致；取代设计 0.4 的名字）。 */
export const OPS_ACTION_NAMES: Readonly<Record<OpsAction, Text>> = {
  write_pause_set: { zh: "暂停自动写平台", en: "Pause automatic updates" },
  write_pause_cleared: { zh: "恢复自动写平台", en: "Resume automatic updates" },
  review_hold_set: { zh: "标成待核对", en: "Put under review" },
  review_hold_cleared: { zh: "解除待核对", en: "Release review" },
  manual_check_recorded: { zh: "记人工核对", en: "Record manual check" },
  manual_quota_confirmed: { zh: "确认配额已生效", en: "Confirm quota" },
  known_discrepancy_marked: { zh: "记已知差异", en: "Record known discrepancy" },
  held_order_closed: { zh: "关闭待处理单", en: "Close held order" },
  attention_cleared: { zh: "清除标记", en: "Clear flag" },
  alert_acknowledged: { zh: "确认告警", en: "Acknowledge alert" },
  incident_decision: { zh: "继续卖或先停售的决定", en: "Decision to keep or stop selling" },
  reconciliation_started: { zh: "发起对账", en: "Start reconciliation" },
  connection_authorized: { zh: "平台授权", en: "Authorize connection" },
  connection_disconnected: { zh: "断开连接", en: "Disconnect" },
  connection_mode_changed: { zh: "切换模式", en: "Switch mode" },
  connection_status_changed: { zh: "连接状态变化", en: "Connection status changed" },
};

/** 做了什么；认不出的照原文（页面悬停显示原码）。 */
export function opsActionText(action: string): Text {
  return isOpsAction(action) ? OPS_ACTION_NAMES[action] : raw(action);
}

export const ALL_ACTIONS: Text = { zh: "全部", en: "All" };

/** 网址里的 `action`：只收十六种之一，别的（含不带）当作全部、请求不带 action。 */
export function readOpsQuery(search: string): OpsAction | null {
  const action = new URLSearchParams(search).get("action");
  return action !== null && isOpsAction(action) ? action : null;
}

/** 下拉选的值：全部是空串，别的不在十六种之内的也当作全部。 */
export function opsActionFromSelect(value: string): OpsAction | null {
  return isOpsAction(value) ? value : null;
}

export function platformOpsHref(action: OpsAction | null): string {
  const base = pathFor("auditPlatformOps");
  return action === null ? base : `${base}?${new URLSearchParams({ action }).toString()}`;
}

/** 第一页就没有时那一句；筛选后的另给看全部。 */
export function opsEmptyText(action: OpsAction | null): Text {
  return action === null
    ? { zh: "还没有平台运营日志。", en: "No platform operations yet." }
    : { zh: "没有这种操作的记录。", en: "No records of this operation." };
}

export const SYSTEM_ACTOR: Text = { zh: "系统自动", en: "System" };

/** actor_ref 为空：作业写的，做了什么下面写系统自动，详情的操作人也写它。 */
export function isSystemEntry(entry: OpsLogEntry): boolean {
  return entry.actorRef === null || entry.actorRef === "";
}

// ======================================================================================
// 平台运营日志：哪一个
// ======================================================================================

// 取值以写这张表的各服务为准：platform_connections.py、manual_checks.py、platform_alerts.py 的 channel，
// allocations.py、platform_publish.py、platform_reconcile.py 的 sku，platform_order_ops.py、platform_events.py 的
// platform_order，platform_write_pause.py 的 tenant，platform_alerts.py 的 alert，platform_reconcile.py 的 reconciliation。
const CHANNEL_OBJECT = "channel";
const SKU_OBJECT = "sku";
const PLATFORM_ORDER_OBJECT = "platform_order";
const TENANT_OBJECT = "tenant";
const ALERT_OBJECT = "alert";
const RECONCILIATION_OBJECT = "reconciliation";

export const ALL_PLATFORMS: Text = { zh: "全部平台", en: "All platforms" };
export const VIEW_ORDER: Text = { zh: "看订单", en: "View order" };

/** 告警两个字加种类的名称（没有种类只写告警）。 */
export function alertTargetText(kindName: Text | null): Text {
  return kindName === null
    ? { zh: "告警", en: "Alert" }
    : { zh: `告警 · ${kindName.zh}`, en: `Alert · ${kindName.en}` };
}

export const RECONCILIATION_TARGET: Text = { zh: "对账", en: "Reconciliation" };

/** 改动、详情与哪一个用到的平台名与 SKU 编码。 */
export interface OpsContext {
  readonly channels: readonly PoolChannel[];
  readonly codes: SkuCodes;
}

export type OpsTarget =
  /** 平台入口：写平台名（没读到为 null，写 ID），链到连接页。 */
  | { readonly kind: "channel"; readonly channelId: string; readonly name: Text | null; readonly href: string }
  /** SKU：写编码（没读到写 ID），链到配额页；下面写前后值里 channel_id 的平台（没有 channel_id 为 null）。 */
  | {
      readonly kind: "sku";
      readonly skuId: string;
      readonly code: string | null;
      readonly channel: { readonly channelId: string; readonly name: Text | null } | null;
      readonly href: string;
    }
  /** 平台订单：写看订单，链到订单详情（记录里没有平台订单号）。 */
  | { readonly kind: "order"; readonly href: string }
  /** 自动写平台的暂停与恢复。 */
  | { readonly kind: "allPlatforms" }
  /** 告警：告警两个字、种类的名称与 ID。 */
  | { readonly kind: "alert"; readonly text: Text; readonly id: string }
  /** 对账与 ID。 */
  | { readonly kind: "reconciliation"; readonly id: string }
  /** 两项为空：写减号。 */
  | { readonly kind: "none" }
  /** 认不出的：类型与 ID 原文（缺的一项为 null）。 */
  | { readonly kind: "raw"; readonly objectType: string | null; readonly objectId: string | null };

/** 入口的平台名；读不到入口或入口没有平台为 null（页面写 ID）。 */
export function opsChannelName(channels: readonly PoolChannel[], channelId: string): Text | null {
  const platform = channels.find((candidate) => candidate.channelId === channelId)?.platform ?? null;
  return platform === null ? null : platformName(platform);
}

/** 前后值里某个文本字段：先看之后，再看之前。 */
function sideText(entry: OpsLogEntry, field: string): string | null {
  for (const side of [entry.after, entry.before]) {
    const value = side?.[field];
    if (isText(value)) return value;
  }
  return null;
}

export function opsTarget(entry: OpsLogEntry, context: OpsContext): OpsTarget {
  const { objectType: type, objectId: id } = entry;
  if (type === null && id === null) return { kind: "none" };
  if (type !== null && id !== null) {
    switch (type) {
      case CHANNEL_OBJECT:
        return { kind: "channel", channelId: id, name: opsChannelName(context.channels, id), href: pathFor("connections") };
      case SKU_OBJECT: {
        const channelId = sideText(entry, "channel_id");
        return {
          kind: "sku",
          skuId: id,
          code: context.codes.get(id) ?? null,
          channel: channelId === null ? null : { channelId, name: opsChannelName(context.channels, channelId) },
          href: stockSkuHref(id),
        };
      }
      case PLATFORM_ORDER_OBJECT:
        return { kind: "order", href: platformOrderHref(id) };
      case TENANT_OBJECT:
        return { kind: "allPlatforms" };
      case ALERT_OBJECT: {
        const alertKind = sideText(entry, "kind");
        return { kind: "alert", text: alertTargetText(alertKind === null ? null : alertName(alertKind)), id };
      }
      case RECONCILIATION_OBJECT:
        return { kind: "reconciliation", id };
    }
  }
  return { kind: "raw", objectType: type, objectId: id };
}

// ======================================================================================
// 平台运营日志：字段的名称与值
// ======================================================================================

/** 白名单里每个字段的中英名称（契约 §3.2 的前后值的键）；之外的写原字段名。 */
export const OPS_FIELD_LABELS: Readonly<Record<string, Text>> = {
  paused: { zh: "自动写平台已暂停", en: "Automatic updates paused" },
  channel_id: { zh: "平台", en: "Platform" },
  sku_id: { zh: "SKU", en: "SKU" },
  platform_order_row_id: { zh: "平台订单 ID", en: "Platform order ID" },
  platform_line_id: { zh: "平台行 ID", en: "Platform line ID" },
  alert_id: { zh: "告警 ID", en: "Alert ID" },
  run_id: { zh: "对账 ID", en: "Reconciliation ID" },
  kind: { zh: "告警种类", en: "Alert type" },
  mode: { zh: "模式", en: "Mode" },
  status: { zh: "连接", en: "Connection" },
  capabilities: { zh: "权限", en: "Permissions" },
  review_hold: { zh: "待核对", en: "Under review" },
  review_reason: { zh: "为什么", en: "Why" },
  checked_from: { zh: "核对从（UTC+8）", en: "Checked from (UTC+8)" },
  checked_until: { zh: "核对到（UTC+8）", en: "Checked to (UTC+8)" },
  found_discrepancy: { zh: "有没有差异", en: "Differences found" },
  manual_confirmed_quota: { zh: "确认的配额", en: "Confirmed quota" },
  known_discrepancy: { zh: "已知差异", en: "Known discrepancy" },
  stage: { zh: "阶段", en: "Stage" },
  attention: { zh: "标记", en: "Flag" },
  attention_code: { zh: "错误码", en: "Error code" },
  acked_at: { zh: "确认时间（UTC+8）", en: "Acknowledged at (UTC+8)" },
  decision: { zh: "决定", en: "Decision" },
  trigger: { zh: "怎么发起", en: "Trigger" },
};

/** 详情里字段的先后（服务端 JSON 的键序不可靠）；白名单之外的排在后面、按出现的先后。 */
const OPS_FIELD_ORDER: readonly string[] = [
  "paused",
  "channel_id",
  "sku_id",
  "platform_order_row_id",
  "platform_line_id",
  "alert_id",
  "run_id",
  "kind",
  "mode",
  "status",
  "capabilities",
  "review_hold",
  "review_reason",
  "checked_from",
  "checked_until",
  "found_discrepancy",
  "manual_confirmed_quota",
  "known_discrepancy",
  "stage",
  "attention",
  "attention_code",
  "acked_at",
  "decision",
  "trigger",
];

/** 列表的改动里不写、只在详情写的：入口、SKU、各种 ID、告警种类、三个时间与错误码。 */
const OPS_DETAIL_ONLY: ReadonlySet<string> = new Set([
  "channel_id",
  "sku_id",
  "platform_order_row_id",
  "platform_line_id",
  "alert_id",
  "run_id",
  "kind",
  "checked_from",
  "checked_until",
  "acked_at",
  "attention_code",
]);

const CAPABILITIES = "capabilities";

/** 这一边没有这个键（或整边为空）：写减号。 */
export const OPS_DASH: Text = { zh: "—", en: "—" };

const YES: Text = { zh: "是", en: "yes" };
const NO: Text = { zh: "否", en: "no" };
const HAS: Text = { zh: "有", en: "Yes" };
const HAS_NOT: Text = { zh: "没有", en: "No" };
/** 权限：断开之后的空对象与缺了的。 */
export const NO_CAPABILITIES: Text = { zh: "没有", en: "None" };

const REVIEW_REASONS: Readonly<Record<string, Text>> = {
  readback_mismatch: { zh: "读到的和写的不一样", en: "Reading differs from what was sent" },
  reconcile_discrepancy: { zh: "对账对不上", en: "Reconciliation does not match" },
};

const TRIGGERS: Readonly<Record<string, Text>> = {
  manual: { zh: "人工", en: "Manual" },
  scheduled: { zh: "每天自动", en: "Daily, automatic" },
};

function known(table: Readonly<Record<string, Text>>, value: string): Text {
  return (Object.hasOwn(table, value) ? table[value] : undefined) ?? raw(value);
}

export function opsFieldLabel(field: string): Text {
  return known(OPS_FIELD_LABELS, field);
}

/** 几项权限可用。 */
export function availableCountText(n: number): Text {
  return { zh: `${String(n)} 项可用`, en: `${String(n)} available` };
}

function isBlankCapabilities(value: unknown): boolean {
  return value === undefined || value === null || (isRecord(value) && Object.keys(value).length === 0);
}

/** 权限整体：空对象与缺了的写没有，别的写几项可用；不是对象照原文。 */
function capabilitiesSummary(value: unknown): Text {
  if (isBlankCapabilities(value)) return NO_CAPABILITIES;
  if (!isRecord(value)) return raw(rawString(value));
  return availableCountText(Object.values(value).filter((item) => item === "available").length);
}

function capabilityLabel(key: string): Text {
  return known(CAPABILITY_LABELS, key);
}

function capabilityText(value: unknown): Text {
  return typeof value === "string" ? capabilityValue(value).text : raw(rawString(value));
}

function booleanText(value: unknown, yes: Text, no: Text): Text {
  if (value === true) return yes;
  if (value === false) return no;
  return raw(rawString(value));
}

function stringField(value: unknown, show: (text: string) => Text): Text {
  return typeof value === "string" ? show(value) : raw(rawString(value));
}

/**
 * 一个字段在一边的值。键在而值为 null 的写无；`side` 是同一边的前后值（attention 要同一边的 attention_code）。
 * 认得的字段写名称，形状不对与白名单之外的照原文。
 */
export function opsValueText(
  field: string,
  value: unknown,
  side: Readonly<Record<string, unknown>>,
  context: OpsContext,
): Text {
  if (field === CAPABILITIES) return capabilitiesSummary(value);
  if (value === null || value === undefined) return NONE;
  switch (field) {
    case "paused":
    case "review_hold":
      return booleanText(value, YES, NO);
    case "found_discrepancy":
    case "known_discrepancy":
      return booleanText(value, HAS, HAS_NOT);
    case "review_reason":
      return stringField(value, (text) => known(REVIEW_REASONS, text));
    case "attention": {
      const code = side.attention_code;
      // 这种记录只来自已确认的订单：阶段当 committed 传。
      return stringField(value, (text) => flagName(text, typeof code === "string" ? code : null, "committed"));
    }
    case "stage":
      return stringField(value, (text) => stageLabel(text).text);
    case "mode":
      return stringField(value, (text) => modeLabel(text) ?? raw(text));
    case "status":
      return stringField(value, (text) => statusBadge(text).text);
    case "decision":
      return stringField(value, (text) =>
        text === "continue_selling" || text === "stop_selling" ? DECISION_LABELS[text].name : raw(text),
      );
    case "kind":
      return stringField(value, alertName);
    case "trigger":
      return stringField(value, (text) => known(TRIGGERS, text));
    case "checked_from":
    case "checked_until":
    case "acked_at":
      return stringField(value, (text) => raw(formatMyt(text) ?? text));
    case "manual_confirmed_quota":
      return typeof value === "number" && Number.isInteger(value) ? raw(String(value)) : raw(rawString(value));
    case "channel_id":
      return stringField(value, (text) => opsChannelName(context.channels, text) ?? raw(text));
    case "sku_id":
      return stringField(value, (text) => raw(context.codes.get(text) ?? text));
    default:
      return raw(rawString(value));
  }
}

/** 两个 JSON 值相同：对象不看键的先后。 */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
  }
  return false;
}

const EMPTY_SIDE: Readonly<Record<string, unknown>> = {};

/** 两边出现过的字段：白名单的按 OPS_FIELD_ORDER，之外的排在后面、按出现的先后。 */
function orderedFields(before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>): string[] {
  const present = new Set([...Object.keys(before), ...Object.keys(after)]);
  const listed = OPS_FIELD_ORDER.filter((field) => present.has(field));
  const others = [...present].filter((field) => !OPS_FIELD_ORDER.includes(field));
  return [...listed, ...others];
}

function capabilityKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const present = new Set([...Object.keys(before), ...Object.keys(after)]);
  const listed = CAPABILITY_KEYS.filter((key) => present.has(key));
  const others = [...present].filter((key) => !(CAPABILITY_KEYS as readonly string[]).includes(key));
  return [...listed, ...others];
}

// ======================================================================================
// 平台运营日志：列表的改动
// ======================================================================================

export type OpsChangeRow =
  /** 前改为后：缺的一边写减号，值为 null 的写无。 */
  | { readonly kind: "pair"; readonly label: Text; readonly before: Text; readonly after: Text }
  /** 之前为空：只写之后的字段与值。 */
  | { readonly kind: "single"; readonly label: Text; readonly value: Text };

function sideValue(
  field: string,
  side: Readonly<Record<string, unknown>>,
  context: OpsContext,
): Text {
  return Object.hasOwn(side, field) ? opsValueText(field, side[field], side, context) : OPS_DASH;
}

interface CapabilityLine {
  readonly label: Text;
  readonly before: Text;
  readonly after: Text;
  /** 两边都有而值变了。 */
  readonly changed: boolean;
}

/**
 * 前后两边的权限：一样的写一行几项可用；一边是空对象或缺了，写一行没有与几项可用；两边都有而不一样，逐项写名称与值
 * （`all` 为假时只写变了的项）。`changed` 为前后是否不一样（空对象与缺了的算一样）。
 */
function capabilityLines(before: unknown, after: unknown, all: boolean): { changed: boolean; lines: CapabilityLine[] } {
  const blankBefore = isBlankCapabilities(before);
  const blankAfter = isBlankCapabilities(after);
  const changed = !sameJson(blankBefore ? {} : before, blankAfter ? {} : after);
  if (!changed || blankBefore || blankAfter || !isRecord(before) || !isRecord(after)) {
    const label = opsFieldLabel(CAPABILITIES);
    return { changed, lines: [{ label, before: capabilitiesSummary(before), after: capabilitiesSummary(after), changed }] };
  }
  const lines: CapabilityLine[] = [];
  for (const key of capabilityKeys(before, after)) {
    const hasBefore = Object.hasOwn(before, key);
    const hasAfter = Object.hasOwn(after, key);
    const same = hasBefore && hasAfter && sameJson(before[key], after[key]);
    if (!all && same) continue;
    lines.push({
      label: capabilityLabel(key),
      before: hasBefore ? capabilityText(before[key]) : OPS_DASH,
      after: hasAfter ? capabilityText(after[key]) : OPS_DASH,
      changed: hasBefore && hasAfter && !same,
    });
  }
  return { changed, lines };
}

/**
 * 列表里的改动：前后都有的只写变了的字段（前改为后）；之前为空的写之后的字段与值；只有之前的写前改为减号。
 * 入口、SKU、各种 ID、告警种类、三个时间与错误码只在详情写。没有可写的为空数组（页面写减号）。
 */
export function opsChangeRows(entry: OpsLogEntry, context: OpsContext): OpsChangeRow[] {
  const { before, after } = entry;
  const rows: OpsChangeRow[] = [];
  if (before === null && after === null) return rows;
  const fields = orderedFields(before ?? EMPTY_SIDE, after ?? EMPTY_SIDE).filter((field) => !OPS_DETAIL_ONLY.has(field));
  if (before === null && after !== null) {
    for (const field of fields) {
      rows.push({ kind: "single", label: opsFieldLabel(field), value: opsValueText(field, after[field], after, context) });
    }
    return rows;
  }
  const beforeSide = before ?? EMPTY_SIDE;
  for (const field of fields) {
    if (after === null) {
      rows.push({ kind: "pair", label: opsFieldLabel(field), before: sideValue(field, beforeSide, context), after: OPS_DASH });
      continue;
    }
    if (field === CAPABILITIES) {
      const { changed, lines } = capabilityLines(beforeSide[field], after[field], false);
      if (changed) for (const line of lines) rows.push({ kind: "pair", label: line.label, before: line.before, after: line.after });
      continue;
    }
    if (Object.hasOwn(beforeSide, field) && Object.hasOwn(after, field) && sameJson(beforeSide[field], after[field])) continue;
    rows.push({
      kind: "pair",
      label: opsFieldLabel(field),
      before: sideValue(field, beforeSide, context),
      after: sideValue(field, after, context),
    });
  }
  return rows;
}

// ======================================================================================
// 平台运营日志：详情
// ======================================================================================

export interface OpsDetailRow {
  readonly label: Text;
  /** 缺的一边（整边为空或没有这个键）写减号。 */
  readonly before: Text;
  readonly after: Text;
  /** 两边都有而值变了：加粗之后那一边。 */
  readonly changed: boolean;
}

/** 详情：逐个字段写之前与之后，含只在详情写的几项；权限前后不一样时逐项写。 */
export function opsDetailRows(entry: OpsLogEntry, context: OpsContext): OpsDetailRow[] {
  const { before, after } = entry;
  const rows: OpsDetailRow[] = [];
  for (const field of orderedFields(before ?? EMPTY_SIDE, after ?? EMPTY_SIDE)) {
    if (before !== null && after !== null) {
      if (field === CAPABILITIES) {
        rows.push(...capabilityLines(before[field], after[field], true).lines);
        continue;
      }
      const both = Object.hasOwn(before, field) && Object.hasOwn(after, field);
      rows.push({
        label: opsFieldLabel(field),
        before: sideValue(field, before, context),
        after: sideValue(field, after, context),
        changed: both && !sameJson(before[field], after[field]),
      });
      continue;
    }
    rows.push({
      label: opsFieldLabel(field),
      before: before === null ? OPS_DASH : sideValue(field, before, context),
      after: after === null ? OPS_DASH : sideValue(field, after, context),
      changed: false,
    });
  }
  return rows;
}

/** 这一页要换成编码的 SKU：SKU 记录的对象，加上前后值里的 sku_id；去重、按出现的先后。 */
export function opsSkuIds(entries: readonly OpsLogEntry[]): string[] {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.objectType === SKU_OBJECT && entry.objectId !== null) ids.add(entry.objectId);
    for (const side of [entry.before, entry.after]) {
      const skuId = side?.sku_id;
      if (isText(skuId)) ids.add(skuId);
    }
  }
  return [...ids];
}

/** 一页运营日志：平台名取全部池的入口、SKU 编码按 ids 换，两样没读到都照样给列表（页面写 ID）。 */
export async function fetchPlatformOps(
  action: OpsAction | null,
  after: string | null,
  options: CallOptions = {},
): Promise<AuditResult<OpsLogEntry>> {
  const answer = await request(platformOpsPath(action, after), options);
  const page = answer.kind === "success" ? readOpsLogPage(answer.data) : null;
  if (page === null) return failed(answer);
  const { pools } = await readPoolList(options);
  const codes = await readCodes(opsSkuIds(page.items), options);
  return { kind: "ok", page: { ...page, channels: (pools ?? []).flatMap((pool) => pool.channels), codes } };
}
