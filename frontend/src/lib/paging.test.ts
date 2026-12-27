import { describe, expect, it } from "vitest";

import {
  PAGE_LIMIT,
  canNext,
  canPrev,
  currentAfter,
  firstPage,
  goNext,
  goPrev,
  loaded,
  nextAfter,
  pageParams,
  type Page,
} from "./paging";

function page(items: number[], next_cursor: string | null): Page<number> {
  return { items, next_cursor };
}

describe("nextAfter", () => {
  it("next_cursor 原样作下一页的 after", () => {
    expect(nextAfter(null, page([1, 2], "opaque/+=cursor"))).toBe("opaque/+=cursor");
    expect(nextAfter("c1", page([3], "c2"))).toBe("c2");
  });

  it("next_cursor 为 null 时停止", () => {
    expect(nextAfter(null, page([1, 2], null))).toBeNull();
    expect(nextAfter("c1", page([3], null))).toBeNull();
  });

  it("next_cursor 等于这次发出的 after 时停止（流水没有新记录时原样返回 after）", () => {
    expect(nextAfter("c1", page([], "c1"))).toBeNull();
    expect(nextAfter("c1", page([3], "c1"))).toBeNull();
  });

  it("这一页没有项时停止，即使 next_cursor 有值", () => {
    expect(nextAfter(null, page([], "c1"))).toBeNull();
    expect(nextAfter("c1", page([], "c2"))).toBeNull();
  });
});

describe("pageParams", () => {
  it("每页 50，第一页不带 after", () => {
    expect(PAGE_LIMIT).toBe(50);
    expect(pageParams(null).toString()).toBe("limit=50");
  });

  it("带上筛选条件与 after，不改传入的对象", () => {
    const filters = new URLSearchParams({ channel_id: "ch_1", after: "old" });
    const out = pageParams("c 2", filters);
    expect(out.get("channel_id")).toBe("ch_1");
    expect(out.get("limit")).toBe("50");
    expect(out.get("after")).toBe("c 2");
    expect(filters.get("after")).toBe("old");
    expect(filters.has("limit")).toBe(false);
    expect(pageParams(null, filters).has("after")).toBe(false);
  });
});

describe("Pager", () => {
  it("第一页：after 为 null，没有上一页，读到之前没有下一页", () => {
    const p = firstPage();
    expect(currentAfter(p)).toBeNull();
    expect(canPrev(p)).toBe(false);
    expect(canNext(p)).toBe(false);
  });

  it("下一页压栈，上一页回到前一个游标", () => {
    let p = loaded(firstPage(), null, page([1], "c1"));
    expect(canNext(p)).toBe(true);
    p = goNext(p);
    expect(currentAfter(p)).toBe("c1");
    expect(canNext(p)).toBe(false);
    p = loaded(p, "c1", page([2], "c2"));
    p = goNext(p);
    expect(currentAfter(p)).toBe("c2");
    expect(canPrev(p)).toBe(true);

    p = goPrev(p);
    expect(currentAfter(p)).toBe("c1");
    expect(canNext(p)).toBe(false);
    p = goPrev(p);
    expect(currentAfter(p)).toBeNull();
    expect(canPrev(p)).toBe(false);
  });

  it("读到停止条件的一页后没有下一页", () => {
    let p = goNext(loaded(firstPage(), null, page([1], "c1")));
    p = loaded(p, "c1", page([], "c1"));
    expect(canNext(p)).toBe(false);
    expect(() => goNext(p)).toThrow();
  });

  it("不是当前页的旧回答不改状态", () => {
    const p = goNext(loaded(firstPage(), null, page([1], "c1")));
    expect(loaded(p, null, page([1], "c1"))).toBe(p);
  });

  it("第一页上不能再往前", () => {
    expect(() => goPrev(firstPage())).toThrow();
  });
});
