import { afterEach, describe, expect, it } from "vitest";

import type { Answer, ApiError } from "../lib/request";
import { canAbandon, open, receive, sameKeyRetryOnly, submit, type IdSource } from "../lib/submission";
import {
  CONFIRM_SUBMISSION,
  INITIAL_IMPORT_PAGE,
  MAX_BODY_BYTES,
  PREVIEW_FILTERS,
  PREVIEW_SUBMISSION,
  RESULT_FILTERS,
  SPLIT,
  bodyBytes,
  canConfirm,
  columnProblem,
  columnProblemOf,
  confirmLabel,
  confirmPath,
  confirmStep,
  createdText,
  decodeUtf8,
  doneKind,
  explanationText,
  fieldGroupText,
  fileProblemText,
  fileSizeProblem,
  fileSummaryText,
  filterRows,
  importHref,
  importNewHref,
  importPageReducer,
  importPath,
  importStatusText,
  invalidFieldGroups,
  noRowsText,
  noneCreatedDetail,
  notImportedTitle,
  parseImportCsv,
  postConfirm,
  postPreview,
  previewOutcome,
  previewPlanText,
  previewRowViews,
  previewTitle,
  priceBody,
  productCount,
  readImport,
  readFileText,
  readImportAnswer,
  readImportFile,
  readImportText,
  readRowFilter,
  rechooseButton,
  resultCounts,
  resultRowViews,
  rowNumber,
  type CatalogImport,
  type FileResult,
  type ImportRowBody,
  type RowView,
} from "./catalogImports";
import { dismissRelogin } from "./session";

afterEach(() => {
  dismissRelogin();
});

const HEADER = "external_ref,product_ref,product_name,sku_code,sku_name,barcode,reference_price";

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function okRows(result: FileResult): readonly ImportRowBody[] {
  if (!result.ok) throw new Error(`没有读成：${JSON.stringify(result.problem)}`);
  return result.body.rows;
}

function problemOf(result: FileResult) {
  if (result.ok) throw new Error("应该读不成");
  return result.problem;
}

function dataRows(n: number): string {
  return Array.from({ length: n }, (_, i) => `r${String(i)},p${String(i)},Name,CODE-${String(i)},Sku,,`).join("\n");
}

// --- 文件转成正文 ---

describe("CSV 转成 rows", () => {
  it("七列转成正文；空的条码与参考价为 null，MYR 35.00 换算，长数字条码不变", () => {
    const csv = [
      HEADER,
      "hat-red,hat,Demo bucket hat,DEMO-HAT-RED,\"Demo bucket hat, red\",9550000000079,MYR 35.00",
      "hat-blue,hat,Demo bucket hat,DEMO-HAT-BLUE,Demo bucket hat blue,,",
      "hat-green,hat,Demo bucket hat,DEMO-HAT-GREEN,Demo bucket hat green,   ,  ",
    ].join("\r\n");
    const result = readImportText(csv);
    expect(okRows(result)).toEqual([
      {
        external_ref: "hat-red",
        product_ref: "hat",
        product_name: "Demo bucket hat",
        sku_code: "DEMO-HAT-RED",
        sku_name: "Demo bucket hat, red",
        barcode: "9550000000079",
        reference_price: { amount_minor: 3500, currency: "MYR" },
      },
      {
        external_ref: "hat-blue",
        product_ref: "hat",
        product_name: "Demo bucket hat",
        sku_code: "DEMO-HAT-BLUE",
        sku_name: "Demo bucket hat blue",
        barcode: null,
        reference_price: null,
      },
      {
        external_ref: "hat-green",
        product_ref: "hat",
        product_name: "Demo bucket hat",
        sku_code: "DEMO-HAT-GREEN",
        sku_name: "Demo bucket hat green",
        barcode: null,
        reference_price: null,
      },
    ]);
    expect(result.ok && result.rowCount).toBe(3);
    expect(result.ok && result.productCount).toBe(1);
  });

  it("必填列与非空的条码原样发：不去空白、不转数字", () => {
    const rows = okRows(readImportText(`${HEADER}\n a , p ,  Name , Code ,Sku , 00123 ,`));
    expect(rows[0]).toMatchObject({
      external_ref: " a ",
      product_ref: " p ",
      product_name: "  Name ",
      sku_code: " Code ",
      sku_name: "Sku ",
      barcode: " 00123 ",
    });
  });

  it("参考价：去掉首尾空白后照三个大写字母、一个空格、金额换算；写法不对或换算不了的发原文", () => {
    expect(priceBody("MYR 35.00")).toEqual({ amount_minor: 3500, currency: "MYR" });
    expect(priceBody("  MYR 35.5  ")).toEqual({ amount_minor: 3550, currency: "MYR" });
    expect(priceBody("MYR 0")).toEqual({ amount_minor: 0, currency: "MYR" });
    expect(priceBody("JPY 500")).toEqual({ amount_minor: 500, currency: "JPY" });
    expect(priceBody("")).toBeNull();
    expect(priceBody("   ")).toBeNull();
    for (const raw of [" RM35 ", "35.00", "myr 35.00", "MYR  35.00", "MYR 35.001", "MYR -1", "MYR 3,500", "JPY 5.5"]) {
      expect(priceBody(raw)).toBe(raw);
    }
  });

  it("barcode 与 reference_price 两列可以整列没有：放行，两项为 null", () => {
    const result = readImportText("sku_name,sku_code,product_name,product_ref,external_ref\nSku,C1,Name,p,e1");
    expect(okRows(result)).toEqual([
      {
        external_ref: "e1",
        product_ref: "p",
        product_name: "Name",
        sku_code: "C1",
        sku_name: "Sku",
        barcode: null,
        reference_price: null,
      },
    ]);
  });

  it("商品数是不同的 product_ref 个数，空的与只有空白的不算", () => {
    const rows = okRows(readImportText(`${HEADER}\na,hat,N,C1,S,,\nb,hat,N,C2,S,,\nc,,N,C3,S,,\nd,  ,N,C4,S,,\ne,Hat,N,C5,S,,`));
    expect(productCount(rows)).toBe(2);
    expect(fileSummaryText(5, 2)).toEqual({ zh: "5 行，2 个商品", en: "5 rows, 2 products" });
    expect(fileSummaryText(1, 1)).toEqual({ zh: "1 行，1 个商品", en: "1 row, 1 product" });
  });
});

// --- 浏览器里挡下、不发请求 ---

describe("不发请求的判断", () => {
  it("100 行放行，101 行挡下并写出行数", () => {
    expect(readImportText(`${HEADER}\n${dataRows(100)}`).ok).toBe(true);
    const problem = problemOf(readImportText(`${HEADER}\n${dataRows(101)}`));
    expect(problem).toEqual({ kind: "csv", error: { kind: "tooManyRows", rows: 101, max: 100 } });
    expect(fileProblemText(problem).title).toEqual({
      zh: "文件有 101 行，一次最多 100 行",
      en: "The file has 101 rows. The limit is 100 at a time.",
    });
  });

  it("少列与多列一次全列出", () => {
    const problem = problemOf(readImportText("external_ref,product_ref,product_name,stock,sku_code,colour\na,b,c,1,d,red"));
    expect(problem).toEqual({ kind: "columns", missing: ["sku_name"], unknown: ["stock", "colour"] });
    const text = fileProblemText(problem);
    expect(text.title).toEqual({ zh: "列名对不上", en: "The column names do not match" });
    expect(text.detail.zh).toBe("少了：sku_name。不认识：stock、colour。照“文件怎么写”改列名，多的列删掉。");
    expect(text.detail.en).toBe(
      "Missing: sku_name. Unknown: stock, colour. Correct the names as shown in “How to write the file” and delete extra columns.",
    );
  });

  it("列名区分大小写：写错大小写的既算少了也算不认识", () => {
    const problem = problemOf(readImportText("External_ref,product_ref,product_name,sku_code,sku_name\na,b,c,d,e"));
    expect(problem).toEqual({ kind: "columns", missing: ["external_ref"], unknown: ["External_ref"] });
  });

  it("只有列名没有行", () => {
    const problem = problemOf(readImportText(`${HEADER}\r\n\r\n`));
    expect(problem).toEqual({ kind: "noRows" });
    expect(fileProblemText(problem).title.zh).toBe("文件里只有列名，没有 SKU");
  });

  it("空文件、列名为空、列名重复、格数不对、引号没配对：行号用 lib/csv.ts 给的", () => {
    expect(problemOf(readImportText(""))).toEqual({ kind: "csv", error: { kind: "empty" } });
    expect(problemOf(readImportText(`${HEADER},\na,b,c,d,e,f,g,`))).toEqual({
      kind: "csv",
      error: { kind: "emptyColumn", index: 7 },
    });
    expect(problemOf(readImportText(`${HEADER},sku_code`))).toEqual({
      kind: "csv",
      error: { kind: "duplicateColumn", column: "sku_code" },
    });
    const count = problemOf(readImportText(`${HEADER}\na,b,c,d,e,f,g\n\na,b,c,d,e,f,g,h`));
    expect(count).toEqual({ kind: "csv", error: { kind: "fieldCount", line: 4, expected: 7, actual: 8 } });
    expect(fileProblemText(count).title).toEqual({
      zh: "第 4 行有 8 格，应该是 7 格",
      en: "Row 4 has 8 cells instead of 7",
    });
    const quote = problemOf(readImportText(`${HEADER}\na,b,"c,d,e,f,g`));
    expect(quote).toEqual({ kind: "csv", error: { kind: "unterminatedQuote", line: 2 } });
    expect(fileProblemText(quote).title.zh).toBe("第 2 行的双引号没有配对");
  });

  it("不是 UTF-8：严格解码，出错就报", () => {
    expect(decodeUtf8(new Uint8Array([0x61, 0xff, 0x62]))).toBeNull();
    // GBK 的“帽子”。
    const gbk = new Uint8Array([...encode(`${HEADER}\na,b,`), 0xc3, 0xb1, 0xd7, 0xd3, ...encode(",d,e,,")]);
    const problem = problemOf(readImportFile(gbk));
    expect(problem).toEqual({ kind: "notUtf8" });
    expect(fileProblemText(problem).title).toEqual({ zh: "这个文件不是 UTF-8 编码", en: "This file is not in UTF-8" });
  });

  it("带 BOM 的 UTF-8 照读", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...encode(`${HEADER}\na,b,帽子,d,e,,`)]);
    expect(okRows(readImportFile(bytes))[0]?.product_name).toBe("帽子");
  });

  it("文件超过 128 KiB 在读之前挡下", () => {
    expect(fileSizeProblem(MAX_BODY_BYTES)).toBeNull();
    expect(fileSizeProblem(MAX_BODY_BYTES + 1)).toEqual({ kind: "tooLarge" });
    expect(problemOf(readImportFile(new Uint8Array(MAX_BODY_BYTES + 1)))).toEqual({ kind: "tooLarge" });
  });

  it("拼好的 JSON 正文超过 128 KiB 也挡下（按 UTF-8 字节数）", () => {
    // 制表符在文件里一个字节，在 JSON 里是两个：文件不到 128 KiB，正文超过。
    const name = "\t".repeat(700);
    const csv = `${HEADER}\n${Array.from({ length: 100 }, (_, i) => `r${String(i)},p,N,C${String(i)},${name},,`).join("\n")}`;
    const bytes = encode(csv);
    expect(bytes.length).toBeLessThanOrEqual(MAX_BODY_BYTES);
    expect(problemOf(readImportFile(bytes))).toEqual({ kind: "tooLarge" });
    expect(fileProblemText({ kind: "tooLarge" }).title.zh).toBe("文件太大，一次最多 128 KB");
  });

  it("正文的字节数按 UTF-8 数：中文一个字三个字节", () => {
    const rows = okRows(readImportText(`${HEADER}\na,b,帽,d,e,,`));
    const ascii = okRows(readImportText(`${HEADER}\na,b,x,d,e,,`));
    expect(bodyBytes({ rows }) - bodyBytes({ rows: ascii })).toBe(2);
  });
});

// --- 导入的表示 ---

function previewData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    import_id: "imp_01JFZ9B4R6M8P1S3V5X7Z0C2EG",
    status: "previewed",
    expires_at: "2026-12-28T13:32:18.000000Z",
    created_at: "2026-12-27T13:32:18.000000Z",
    confirmed_at: null,
    rows: [
      { index: 0, external_ref: "hat-red", product_ref: "hat", result: "ok", invalid_fields: [] },
      { index: 1, external_ref: "hat-blue", product_ref: "hat", result: "ok", invalid_fields: [] },
      {
        index: 2,
        external_ref: "bottle-500",
        product_ref: "bottle",
        result: "invalid_format",
        invalid_fields: ["sku_code", "sku_name", "barcode", "reference_price"],
      },
      { index: 3, external_ref: "bottle-750", product_ref: "bottle", result: "group_blocked", invalid_fields: [] },
      { index: 4, external_ref: "tee-black-m", product_ref: "tee", result: "conflicts_existing", invalid_fields: [] },
      { index: 5, external_ref: "mug-white", product_ref: "mug", result: "duplicate_sku_code", invalid_fields: [] },
      {
        index: 6,
        external_ref: "",
        product_ref: null,
        result: "invalid_format",
        invalid_fields: ["external_ref", "product_ref", "unknown_field"],
      },
      { index: 7, external_ref: "pen-blue", product_ref: "pen", result: "duplicate_barcode", invalid_fields: [] },
    ],
    summary: {
      counts: {
        ok: 2,
        invalid_format: 2,
        duplicate_sku_code: 1,
        duplicate_barcode: 1,
        conflicts_existing: 1,
        group_blocked: 1,
      },
      executable_groups: 1,
      executable_rows: 2,
    },
    result: null,
    ...overrides,
  };
}

function confirmedData(): Record<string, unknown> {
  return previewData({
    status: "confirmed",
    confirmed_at: "2026-12-27T13:40:03.000000Z",
    rows: [
      { index: 0, external_ref: "hat-red", product_ref: "hat", result: "ok", invalid_fields: [] },
      { index: 1, external_ref: "hat-blue", product_ref: "hat", result: "ok", invalid_fields: [] },
      { index: 2, external_ref: "socks-m", product_ref: "socks", result: "ok", invalid_fields: [] },
      { index: 3, external_ref: "socks-l", product_ref: "socks", result: "ok", invalid_fields: [] },
      {
        index: 4,
        external_ref: "bottle-500",
        product_ref: "bottle",
        result: "invalid_format",
        invalid_fields: ["reference_price"],
      },
      { index: 5, external_ref: "tee-black-m", product_ref: "tee", result: "conflicts_existing", invalid_fields: [] },
      { index: 6, external_ref: "bottle-750", product_ref: "bottle", result: "group_blocked", invalid_fields: [] },
    ],
    summary: {
      counts: {
        ok: 4,
        invalid_format: 1,
        duplicate_sku_code: 0,
        duplicate_barcode: 0,
        conflicts_existing: 1,
        group_blocked: 1,
      },
      executable_groups: 2,
      executable_rows: 4,
    },
    result: [
      {
        index: 0,
        external_ref: "hat-red",
        product_ref: "hat",
        outcome: "created",
        product_id: "prd_hat",
        sku_id: "sku_red",
        preview_result: null,
        failure: null,
      },
      {
        index: 1,
        external_ref: "hat-blue",
        product_ref: "hat",
        outcome: "created",
        product_id: "prd_hat",
        sku_id: "sku_blue",
        preview_result: null,
        failure: null,
      },
      {
        index: 2,
        external_ref: "socks-m",
        product_ref: "socks",
        outcome: "failed",
        product_id: null,
        sku_id: null,
        preview_result: null,
        failure: "conflicts_existing",
      },
      {
        index: 3,
        external_ref: "socks-l",
        product_ref: "socks",
        outcome: "failed",
        product_id: null,
        sku_id: null,
        preview_result: null,
        failure: "group_blocked",
      },
      {
        index: 4,
        external_ref: "bottle-500",
        product_ref: "bottle",
        outcome: "skipped",
        product_id: null,
        sku_id: null,
        preview_result: "invalid_format",
        failure: null,
      },
      {
        index: 5,
        external_ref: "tee-black-m",
        product_ref: "tee",
        outcome: "skipped",
        product_id: null,
        sku_id: null,
        preview_result: "conflicts_existing",
        failure: null,
      },
      {
        index: 6,
        external_ref: "bottle-750",
        product_ref: "bottle",
        outcome: "skipped",
        product_id: null,
        sku_id: null,
        preview_result: "group_blocked",
        failure: null,
      },
    ],
  });
}

function parsed(data: Record<string, unknown>): CatalogImport {
  const imp = readImport(data);
  if (imp === null) throw new Error("读不出导入");
  return imp;
}

function textOf(view: RowView | undefined) {
  if (view === undefined) throw new Error("没有这一行");
  return explanationText(view.explanation);
}

describe("预览的解析与说明", () => {
  it("解析表示与汇总", () => {
    const imp = parsed(previewData());
    expect(imp.importId).toBe("imp_01JFZ9B4R6M8P1S3V5X7Z0C2EG");
    expect(imp.status).toBe("previewed");
    expect(imp.result).toBeNull();
    expect(imp.summary).toEqual({
      counts: {
        ok: 2,
        invalid_format: 2,
        duplicate_sku_code: 1,
        duplicate_barcode: 1,
        conflicts_existing: 1,
        group_blocked: 1,
      },
      executableGroups: 1,
      executableRows: 2,
    });
    expect(imp.rows[2]?.invalidFields).toEqual(["sku_code", "sku_name", "barcode", "reference_price"]);
  });

  it("形状不对的读不出", () => {
    expect(readImport(previewData({ status: "done" }))).toBeNull();
    expect(readImport(previewData({ rows: [{ index: 0, external_ref: "a", product_ref: "b", result: "fine", invalid_fields: [] }] }))).toBeNull();
    expect(readImport(previewData({ summary: { counts: { ok: 1 }, executable_groups: 1, executable_rows: 1 } }))).toBeNull();
    // 已确认的要有 result，别的没有。
    expect(readImport(previewData({ status: "confirmed" }))).toBeNull();
    expect(readImport(previewData({ result: [] }))).toBeNull();
    expect(readImport(previewData({ status: "expired" }))?.status).toBe("expired");
  });

  it("六种结果各有名字与一句说明；行号是 index 加 2，空的引用写未填", () => {
    const views = previewRowViews(parsed(previewData()));
    expect(views.map((view) => view.number)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(views.map((view) => view.label.zh)).toEqual([
      "可以导入",
      "可以导入",
      "没填对",
      "同商品有问题",
      "目录里已有",
      "编码重复",
      "没填对",
      "条码重复",
    ]);
    expect(views.map((view) => view.label.en)).toEqual([
      "Ready",
      "Ready",
      "Invalid",
      "Product blocked",
      "Already in catalog",
      "Duplicate code",
      "Invalid",
      "Duplicate barcode",
    ]);
    expect(views.map((view) => view.tone)).toEqual([
      "success",
      "success",
      "error",
      "warning",
      "warning",
      "warning",
      "error",
      "warning",
    ]);
    expect(textOf(views[0])).toEqual({
      zh: "这一行没问题，确认后新建这个 SKU。",
      en: "This row is fine. Confirming creates this SKU.",
    });
    expect(textOf(views[3])).toEqual({
      zh: "这一行没问题，但同一个商品的别的行有问题。一个商品要么全导入，要么都不导入。",
      en: "This row is fine, but another row of the same product has a problem. A product is imported whole or not at all.",
    });
    expect(textOf(views[4])?.zh).toBe("编码或条码已有 SKU 在用，或编码以前用过。换一个，或从文件里去掉。");
    expect(textOf(views[5])?.zh).toBe("文件里有别的行用了同一个 SKU 编码，不分大小写。");
    expect(textOf(views[7])).toEqual({
      zh: "文件里有别的行用了同一个条码。",
      en: "Another row in the file has the same barcode.",
    });
    expect(views[6]?.externalRef).toBeNull();
    expect(views[6]?.productRef).toBeNull();
    expect(views[0]?.externalRef).toBe("hat-red");
    expect(rowNumber(0)).toBe(2);
    expect(rowNumber(99)).toBe(101);
  });

  it("invalid_fields 逐列写，几列都写出来；sku_code 与 barcode 并成一句", () => {
    const groups = invalidFieldGroups(["sku_code", "sku_name", "barcode", "reference_price"]);
    expect(groups.map((group) => group.fields)).toEqual([["sku_code", "barcode"], ["sku_name"], ["reference_price"]]);
    expect(groups.map(fieldGroupText)).toEqual([
      {
        zh: "sku_code、barcode 没填对：只用英文字母、数字和符号，最多 64 个字符。",
        en: "sku_code, barcode: use only English letters, digits and symbols, up to 64 characters.",
      },
      { zh: "sku_name 没填对：要 1 到 200 个字符。", en: "sku_name: use 1 to 200 characters." },
      {
        zh: "reference_price 没填对：写成 MYR 35.00 这样，或留空。",
        en: "reference_price is invalid. Write it like MYR 35.00, or leave it empty.",
      },
    ]);
  });

  it("external_ref、product_ref、product_name 与不认识的列各一句", () => {
    expect(invalidFieldGroups(["external_ref", "product_ref", "product_name", "unknown_field"]).map(fieldGroupText)).toEqual([
      { zh: "external_ref 没填对，或和别的行重复。", en: "external_ref is invalid or repeats another row." },
      {
        zh: "product_ref 没填对：只用英文字母、数字和 . _ : -，最多 128 个字符。",
        en: "product_ref: use only English letters, digits and . _ : -, up to 128 characters.",
      },
      {
        zh: "product_name 没填对，或和同一个商品的别的行写得不一样。",
        en: "product_name is invalid or differs from another row of the same product.",
      },
      { zh: "这一行有不认识的列。", en: "This row has a column that is not recognized." },
    ]);
    // 不认得的列名照原文写没填对。
    expect(invalidFieldGroups(["colour"]).map(fieldGroupText)).toEqual([{ zh: "colour 没填对。", en: "colour is invalid." }]);
  });

  it("汇总的标题、确认后会怎样与按钮文字", () => {
    const imp = parsed(previewData());
    expect(previewTitle(imp.summary, 8)).toEqual({ zh: "8 行里有 2 行可以导入", en: "2 of 8 rows are ready to import" });
    expect(previewPlanText(imp.summary, 8)).toEqual({
      zh: "确认后新建 1 个商品、2 个 SKU，另外 6 行跳过。也可以先改好文件重新预览，再一次导入。",
      en: "Confirming creates 1 product and 2 SKUs and skips the other 6 rows. Or fix the file first, preview again, and import everything together.",
    });
    expect(confirmLabel(imp.summary)).toEqual({ zh: "导入 1 个商品、2 个 SKU", en: "Import 1 product and 2 SKUs" });
    const all = { ...imp.summary, executableGroups: 8, executableRows: 10 };
    expect(previewTitle(all, 10)).toEqual({ zh: "10 行都可以导入", en: "All 10 rows are ready to import" });
    expect(previewPlanText(all, 10)).toEqual({
      zh: "确认后新建 8 个商品、10 个 SKU。",
      en: "Confirming creates 8 products and 10 SKUs.",
    });
    const none = { ...imp.summary, executableGroups: 0, executableRows: 0 };
    expect(previewTitle(none, 10)).toEqual({ zh: "10 行都不能导入", en: "None of the 10 rows can be imported" });
    expect(previewPlanText(none, 10).zh).toBe("照下面逐行的说明改好文件，再重新预览。");
  });
});

describe("能不能确认", () => {
  it("等待确认且有可执行的组才行", () => {
    expect(canConfirm(parsed(previewData()))).toBe(true);
  });

  it("过期、已确认、没有可执行的组都不行", () => {
    expect(canConfirm(parsed(previewData({ status: "expired" })))).toBe(false);
    expect(canConfirm(parsed(confirmedData()))).toBe(false);
    const blocked = previewData({
      summary: {
        counts: { ok: 0, invalid_format: 8, duplicate_sku_code: 0, duplicate_barcode: 0, conflicts_existing: 0, group_blocked: 0 },
        executable_groups: 0,
        executable_rows: 0,
      },
    });
    expect(canConfirm(parsed(blocked))).toBe(false);
    // 一行都不能导入时只有重新选文件，是主按钮。
    expect(rechooseButton(parsed(blocked))).toEqual({ fix: true, primary: true });
  });

  it("重新选文件的按钮", () => {
    expect(rechooseButton(parsed(previewData()))).toEqual({ fix: true, primary: false });
    expect(rechooseButton(parsed(previewData({ status: "expired" })))).toEqual({ fix: false, primary: true });
    const allReady = previewData({
      rows: [{ index: 0, external_ref: "a", product_ref: "p", result: "ok", invalid_fields: [] }],
      summary: {
        counts: { ok: 1, invalid_format: 0, duplicate_sku_code: 0, duplicate_barcode: 0, conflicts_existing: 0, group_blocked: 0 },
        executable_groups: 1,
        executable_rows: 1,
      },
    });
    expect(rechooseButton(parsed(allReady))).toEqual({ fix: false, primary: false });
  });
});

describe("提交配置", () => {
  const ids: IdSource = (() => {
    let n = 0;
    return {
      key: () => {
        n += 1;
        return `adm:KEY${String(n)}`;
      },
      ref: () => "unused",
    };
  })();
  const unknown: Answer = { kind: "unknown", status: null, reason: "network", requestId: null };

  it("确认只许同键重试，没有放弃", () => {
    expect(CONFIRM_SUBMISSION).toEqual({ refKind: null, sameKeyOnly: true });
    const state = receive(submit(open(CONFIRM_SUBMISSION, ids)), unknown, ids);
    expect(canAbandon(state)).toBe(false);
    expect(sameKeyRetryOnly(state)).toBe(true);
  });

  it("预览可以放弃（预览不写目录）", () => {
    expect(PREVIEW_SUBMISSION).toEqual({ refKind: null, sameKeyOnly: false });
    const state = receive(submit(open(PREVIEW_SUBMISSION, ids)), unknown, ids);
    expect(canAbandon(state)).toBe(true);
  });
});

describe("确认结果", () => {
  it("已新建、没有新建、跳过逐行解析", () => {
    const imp = parsed(confirmedData());
    expect(imp.result?.map((row) => row.outcome)).toEqual([
      "created",
      "created",
      "failed",
      "failed",
      "skipped",
      "skipped",
      "skipped",
    ]);
    expect(imp.result?.[0]).toEqual({
      index: 0,
      externalRef: "hat-red",
      productRef: "hat",
      outcome: "created",
      productId: "prd_hat",
      skuId: "sku_red",
    });
    const views = resultRowViews(imp);
    expect(views.map((view) => view.label.zh)).toEqual(["已新建", "已新建", "没有新建", "没有新建", "跳过", "跳过", "跳过"]);
    expect(views.map((view) => view.label.en)).toEqual([
      "Created",
      "Created",
      "Not created",
      "Not created",
      "Skipped",
      "Skipped",
      "Skipped",
    ]);
    expect(views[1]?.explanation).toEqual({ kind: "links", skuId: "sku_blue", productId: "prd_hat" });
    expect(textOf(views[2])).toEqual({
      zh: "预览之后，编码或条码被别的 SKU 用了。换一个再导入。",
      en: "After the preview, another SKU took this code or barcode. Change it and import again.",
    });
    expect(textOf(views[3])?.zh).toBe("同一个商品的别的行在预览之后和别的 SKU 冲突，整个商品没有新建。");
    // 跳过的没填对：invalid_fields 从 rows 里按 index 取。
    expect(textOf(views[4])?.zh).toBe("reference_price 没填对：写成 MYR 35.00 这样，或留空。");
    expect(textOf(views[5])).toEqual({
      zh: "目录里已有：编码或条码已有 SKU 在用，或编码以前用过。换一个，或从文件里去掉。",
      en: "Already in catalog: A SKU already uses this code or barcode, or the code was used before. Change it, or remove the row from the file.",
    });
    expect(textOf(views[6])?.zh).toBe("这一行没问题，但同一个商品的别的行有问题。一个商品要么全导入，要么都不导入。");
  });

  it("有没建成的组时，新建的商品数与 SKU 数按已新建的行算，不用预览时的数", () => {
    const imp = parsed(confirmedData());
    expect(imp.summary.executableGroups).toBe(2);
    const counts = resultCounts(imp.result ?? []);
    expect(counts).toEqual({ created: 2, failed: 2, skipped: 3, total: 7, products: 1 });
    expect(doneKind(counts)).toBe("partial");
    expect(createdText(counts)).toEqual({ zh: "新建了 1 个商品、2 个 SKU", en: "1 product and 2 SKUs created" });
    expect(notImportedTitle(counts)).toEqual({ zh: "还有 5 行没有导入", en: "5 rows were not imported" });
    expect(importStatusText(imp)).toEqual({ zh: "已导入", en: "Imported" });
  });

  it("全部导入与一个都没建成", () => {
    const all = resultCounts([
      { index: 0, externalRef: "a", productRef: "p", outcome: "created", productId: "prd_1", skuId: "sku_1" },
      { index: 1, externalRef: "b", productRef: "q", outcome: "created", productId: "prd_2", skuId: "sku_2" },
    ]);
    expect(doneKind(all)).toBe("all");
    expect(createdText(all)).toEqual({ zh: "新建了 2 个商品、2 个 SKU", en: "2 products and 2 SKUs created" });
    const none = resultCounts([
      { index: 0, externalRef: "a", productRef: "p", outcome: "failed", failure: "conflicts_existing" },
      { index: 1, externalRef: "b", productRef: "q", outcome: "skipped", previewResult: "invalid_format" },
    ]);
    expect(doneKind(none)).toBe("none");
    expect(noneCreatedDetail(none).zh).toBe(
      "预览之后，这些行的编码或条码被别的 SKU 用了。照下面逐行的说明改好，再导入一次。",
    );
    expect(noneCreatedDetail({ ...none, failed: 0 }).zh).toBe("照下面逐行的说明改好，再导入一次。");
    // 一个都没建成：标题旁不写已导入。
    const imp = parsed(confirmedData());
    expect(importStatusText({ ...imp, result: [] })).toBeNull();
    expect(importStatusText(parsed(previewData()))).toEqual({ zh: "等待确认", en: "Waiting for confirmation" });
    expect(importStatusText(parsed(previewData({ status: "expired" })))?.zh).toBe("已过期");
  });
});

describe("逐行结果的筛选", () => {
  it("预览：全部、有问题的、可以导入的", () => {
    const views = previewRowViews(parsed(previewData()));
    expect(filterRows(views, "all")).toHaveLength(8);
    expect(filterRows(views, "ready").map((view) => view.number)).toEqual([2, 3]);
    expect(filterRows(views, "problems").map((view) => view.number)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(PREVIEW_FILTERS.map(([filter, label]) => [filter, label.zh])).toEqual([
      ["all", "全部"],
      ["problems", "有问题的"],
      ["ready", "可以导入的"],
    ]);
  });

  it("确认后：全部、没导入的、已新建的", () => {
    const views = resultRowViews(parsed(confirmedData()));
    expect(filterRows(views, "created").map((view) => view.number)).toEqual([2, 3]);
    expect(filterRows(views, "notImported").map((view) => view.number)).toEqual([4, 5, 6, 7, 8]);
    expect(RESULT_FILTERS.map(([filter, label]) => [filter, label.en])).toEqual([
      ["all", "All"],
      ["notImported", "Not imported"],
      ["created", "Created"],
    ]);
  });

  it("筛完没有行时写一句；下拉框的值不在这一组里当作全部", () => {
    const views = previewRowViews(parsed(previewData()));
    const ready = filterRows(views, "ready");
    expect(filterRows(ready, "problems")).toEqual([]);
    expect(noRowsText("problems")).toEqual({ zh: "没有有问题的行", en: "No rows with problems" });
    expect(noRowsText("created").zh).toBe("没有新建的行");
    expect(readRowFilter("ready", PREVIEW_FILTERS)).toBe("ready");
    expect(readRowFilter("created", PREVIEW_FILTERS)).toBe("all");
    expect(readRowFilter("created", RESULT_FILTERS)).toBe("created");
  });
});

// --- 回答 ---

function success(data: unknown, replayed = false): Answer {
  return { kind: "success", status: 200, data, requestId: "req_1", replayed };
}

function business(status: number, code: string, details: unknown = null): Answer {
  const error: ApiError = { code, message: code.toLowerCase(), retryable: false, details };
  return { kind: "business", status, error, requestId: "req_2", replayed: false };
}

describe("预览与确认的回答", () => {
  it("预览成功打开导入页；读不出 import_id 另写", () => {
    expect(previewOutcome(success(previewData()))).toEqual({ kind: "opened", importId: "imp_01JFZ9B4R6M8P1S3V5X7Z0C2EG" });
    expect(previewOutcome(success({}))).toEqual({ kind: "unread", requestId: "req_1" });
    const rejected = previewOutcome(business(422, "INVALID_REQUEST", { field: "rows" }));
    expect(rejected.kind).toBe("rejected");
    expect(rejected.kind === "rejected" && rejected.rejection.detail?.zh).toBe('invalid_request {"field":"rows"}');
    expect(previewOutcome({ kind: "unknown", status: 500, reason: "server_error", requestId: null })).toEqual({ kind: "none" });
  });

  it("确认成功直接用回答显示；重放另标；过期与不存在重读", () => {
    const step = confirmStep(success(confirmedData(), true));
    expect(step.kind === "done" && step.replayed).toBe(true);
    expect(step.kind === "done" && step.imp.status).toBe("confirmed");
    expect(confirmStep(success(confirmedData())).kind === "done").toBe(true);
    expect(confirmStep(business(409, "IMPORT_EXPIRED"))).toEqual({ kind: "reread" });
    expect(confirmStep(business(404, "IMPORT_NOT_FOUND"))).toEqual({ kind: "reread" });
    expect(confirmStep(success({ nope: true }))).toEqual({ kind: "reread" });
    expect(confirmStep({ kind: "unknown", status: null, reason: "timeout", requestId: null })).toEqual({ kind: "pending" });
    const unavailable = confirmStep({
      kind: "notApplied",
      status: 503,
      code: "UNAVAILABLE",
      error: null,
      requestId: "req_3",
      retryAfterSeconds: null,
    });
    expect(unavailable.kind === "rejected" && unavailable.rejection.requestId).toBe("req_3");
  });

  it("页面状态：迟到的读丢掉；确认成功换成回答里的表示", () => {
    const reading = importPageReducer(INITIAL_IMPORT_PAGE, { type: "read", seq: 2 });
    const late = importPageReducer(reading, { type: "arrived", seq: 1, result: { kind: "notFound" } });
    expect(late.load).toEqual({ kind: "loading" });
    const loaded = importPageReducer(late, { type: "arrived", seq: 2, result: { kind: "ok", imp: parsed(previewData()) } });
    expect(loaded.load.kind).toBe("ok");
    const done = importPageReducer(loaded, { type: "confirmed", step: confirmStep(success(confirmedData(), true)) });
    expect(done.load.kind === "ok" && done.load.imp.status).toBe("confirmed");
    expect(done.notice).toEqual({ kind: "replayed" });
    // 重读不留旧内容与旧提示。
    expect(importPageReducer(done, { type: "read", seq: 3 })).toEqual({
      seq: 3,
      load: { kind: "loading" },
      notice: { kind: "none" },
    });
  });

  it("GET：404 是不存在，读失败写没有读到这次导入", () => {
    expect(readImportAnswer(business(404, "IMPORT_NOT_FOUND"))).toEqual({ kind: "notFound" });
    expect(readImportAnswer(success(previewData())).kind).toBe("ok");
    expect(readImportAnswer({ kind: "unknown", status: 502, reason: "server_error", requestId: "req_4" })).toEqual({
      kind: "failed",
      text: { zh: "服务暂时不可用，没有读到这次导入", en: "Service unavailable. This import was not loaded." },
      requestId: "req_4",
    });
    expect(readImportAnswer(success({})).kind).toBe("failed");
  });
});

describe("请求", () => {
  function recorder() {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ data: previewData(), request_id: "req_5" }), { status: 201 }));
    }) as unknown as typeof globalThis.fetch;
    return { calls, fetch };
  }

  it("预览带正文与提交键", async () => {
    const { calls, fetch } = recorder();
    const body = { rows: okRows(readImportText(`${HEADER}\na,b,c,d,e,,`)) };
    const answer = await postPreview(body, "adm:KEY", { fetch });
    expect(answer.kind).toBe("success");
    expect(calls[0]?.url).toBe("/api/v1/admin/catalog-imports");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe(JSON.stringify(body));
    expect((calls[0]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("adm:KEY");
  });

  it("确认没有请求体", async () => {
    const { calls, fetch } = recorder();
    await postConfirm("imp_1", "adm:KEY2", { fetch });
    expect(calls[0]?.url).toBe("/api/v1/admin/catalog-imports/imp_1/confirm");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBeUndefined();
    expect((calls[0]?.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("adm:KEY2");
  });

  it("路径与站内链接", () => {
    expect(importPath("imp/1")).toBe("/api/v1/admin/catalog-imports/imp%2F1");
    expect(confirmPath("imp_1")).toBe("/api/v1/admin/catalog-imports/imp_1/confirm");
    // 商品与 SKU 列表没有内容时链到这里。
    expect(importNewHref()).toBe("/admin/catalog/imports/new");
    expect(importHref("imp_1")).toBe("/admin/catalog/imports/imp_1");
  });
});

// --- 与导入期初共用的读法（CORE-TASK-138） ---

describe("共用的读法", () => {
  it("列名按给的必填与可选列判；目录导入的列不变", () => {
    expect(columnProblemOf(["sku_code", "stock"], ["sku_code", "quantity"], [])).toEqual({
      kind: "columns",
      missing: ["quantity"],
      unknown: ["stock"],
    });
    expect(columnProblemOf(["quantity", "sku_code"], ["sku_code", "quantity"], [])).toBeNull();
    expect(columnProblem(HEADER.split(","))).toBeNull();
  });

  it("CSV 的错误、列名与没有行依次挡下，通过的给 lib/csv.ts 的行", () => {
    expect(parseImportCsv("", ["a"], [])).toEqual({ ok: false, problem: { kind: "csv", error: { kind: "empty" } } });
    expect(parseImportCsv("b\n1", ["a"], [])).toEqual({
      ok: false,
      problem: { kind: "columns", missing: ["a"], unknown: ["b"] },
    });
    expect(parseImportCsv("a\n", ["a"], [])).toEqual({ ok: false, problem: { kind: "noRows" } });
    expect(parseImportCsv("a\n\nx", ["a"], [])).toEqual({ ok: true, rows: [{ line: 3, fields: { a: "x" } }] });
  });

  it("读文件：先看大小，再严格按 UTF-8 解码", () => {
    expect(readFileText(encode("a"))).toEqual({ ok: true, text: "a" });
    expect(readFileText(new Uint8Array([0xff]))).toEqual({ ok: false, problem: { kind: "notUtf8" } });
    expect(readFileText(new Uint8Array(MAX_BODY_BYTES + 1))).toEqual({ ok: false, problem: { kind: "tooLarge" } });
  });

  it("超过 100 行的下一步可以另给；不给时照目录导入写", () => {
    const problem = { kind: "csv", error: { kind: "tooManyRows", rows: 101, max: 100 } } as const;
    expect(fileProblemText(problem, { tooManyRowsDetail: SPLIT }).detail).toEqual(SPLIT);
    expect(fileProblemText(problem).detail.zh).toBe("拆成几个文件，分几次导入。同一个商品的行要放在同一个文件里。");
  });
});
