// 列表分页（docs/ADMIN_FRONTEND.md 第 4.6 节）：`next_cursor` 是不透明文本，原样作下一页的 `after`；
// 上一页靠内存里的游标栈，游标不进查询串。纯函数：每次转移返回新的状态。

/** 每页 `limit`。 */
export const PAGE_LIMIT = 50;

/** 列表接口 `data` 里与分页有关的两项。 */
export interface Page<T> {
  readonly items: readonly T[];
  readonly next_cursor: string | null;
}

/**
 * 这一页之后的 `after`；null 表示没有下一页。停止条件：`next_cursor` 为 null，
 * 或等于这次发出的 `after`（流水没有新记录时原样返回），或这一页没有项。
 */
export function nextAfter(sentAfter: string | null, page: Page<unknown>): string | null {
  if (page.next_cursor === null) return null;
  if (page.next_cursor === sentAfter) return null;
  if (page.items.length === 0) return null;
  return page.next_cursor;
}

/** 在 `params`（页面的筛选条件）上加 `limit` 与 `after`；第一页不带 `after`。不改传入的对象。 */
export function pageParams(after: string | null, params?: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams(params);
  out.set("limit", String(PAGE_LIMIT));
  if (after === null) {
    out.delete("after");
  } else {
    out.set("after", after);
  }
  return out;
}

/**
 * - `stack`：从第一页到当前页，每页发出的 `after`；第一页是 null，栈顶是当前页。
 * - `next`：当前页读到之后算出的下一页 `after`；还没读到或没有下一页为 null。
 */
export interface Pager {
  readonly stack: readonly (string | null)[];
  readonly next: string | null;
}

/** 打开列表或改了筛选条件：回到第一页。 */
export function firstPage(): Pager {
  return { stack: [null], next: null };
}

/** 当前页要发出的 `after`。 */
export function currentAfter(pager: Pager): string | null {
  return pager.stack[pager.stack.length - 1] ?? null;
}

/** 读到一页。`sentAfter` 不是当前页的（翻页后才到的旧回答）就不理它。 */
export function loaded(pager: Pager, sentAfter: string | null, page: Page<unknown>): Pager {
  if (sentAfter !== currentAfter(pager)) return pager;
  return { ...pager, next: nextAfter(sentAfter, page) };
}

export function canNext(pager: Pager): boolean {
  return pager.next !== null;
}

export function canPrev(pager: Pager): boolean {
  return pager.stack.length > 1;
}

/** 下一页：把算出的游标压栈；页面接着用 `currentAfter` 去读。 */
export function goNext(pager: Pager): Pager {
  if (pager.next === null) {
    throw new Error("没有下一页");
  }
  return { stack: [...pager.stack, pager.next], next: null };
}

/** 上一页：弹出当前页，回到前一个游标；页面接着重读那一页。 */
export function goPrev(pager: Pager): Pager {
  if (!canPrev(pager)) {
    throw new Error("已经是第一页");
  }
  return { stack: pager.stack.slice(0, -1), next: null };
}
