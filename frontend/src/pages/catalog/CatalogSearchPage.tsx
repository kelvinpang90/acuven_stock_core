// 商品与 SKU（docs/ADMIN_FRONTEND.md 第 2.2、4.6、4.7、5.1 节；契约 §2.6）：上面按完整的 SKU 编码或条码查找，查到就打开那个 SKU；
// 下面列出全部 SKU，可按状态筛（放在查询串里）、可翻页。查找的内容只放内存，不进查询串。检查、解析与迟到的回答
// 都在 api/catalog.ts 的纯函数里，这里只接线。桌面是表格，手机是每个 SKU 一张卡片，由 styles.css 的媒体查询切换。
// 外观照 docs/design/admin-catalog/ 的 Catalog、CatalogPhone、CatalogStates、ProductNew、ProductNewPhone；样式在 styles.css。
// 点“新建商品”在列表上方展开 ProductNewForm，同时收起查找一栏与这个按钮，取消再收起表单；新建结果未知时查找一栏重新显示
// （在表单上方），好先按编码查一下。每行有“看商品”。还没有 SKU 时写先导入目录，链到目录导入（CORE-TASK-136）。

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import {
  INITIAL_LIST,
  NOT_SET,
  catalogHref,
  catalogProductHref,
  catalogSkuHref,
  emptyListText,
  fetchSkuPage,
  listArrived,
  listStatusText,
  lookUp,
  lookupInput,
  notFoundText,
  priceText,
  readStatusFilter,
  startListLoad,
  type ListState,
  type LookupField,
  type LookupResult,
  type Sku,
  type StatusFilter,
} from "../../api/catalog";
import { importNewHref } from "../../api/catalogImports";
import { Notice, requestIdText } from "../../components/display";
import { Pager } from "../../components/table";
import { useLang, type Text } from "../../lib/lang";
import { currentAfter, goNext, goPrev, type Pager as PagerState } from "../../lib/paging";
import { ProductNewForm } from "./ProductNewForm";
import { navigateOnPlainClick } from "./SkuPage";

export const CATALOG_TITLE: Text = { zh: "商品与 SKU", en: "Products and SKUs" };
const NEW_PRODUCT: Text = { zh: "新建商品", en: "New product" };
const PRODUCT: Text = { zh: "商品", en: "Product" };
const VIEW_PRODUCT: Text = { zh: "看商品", en: "View product" };

const FIND_LABEL: Text = { zh: "查一个 SKU", en: "Find a SKU" };
const SEARCH_BY: Text = { zh: "按什么查", en: "Search by" };
const BY_CODE: Text = { zh: "SKU 编码", en: "SKU code" };
const BY_BARCODE: Text = { zh: "条码", en: "Barcode" };
const FIND: Text = { zh: "查找", en: "Find" };
const FIND_HINT: Text = {
  zh: "要填完整的编码或条码，不分大小写。查到就直接打开它。",
  en: "Enter the full code or barcode. Upper or lower case both work. A match opens right away.",
};
const LOOKING_UP: Text = { zh: "正在查找…", en: "Looking up…" };

const ALL_SKUS: Text = { zh: "全部 SKU", en: "All SKUs" };
const STATUS: Text = { zh: "状态", en: "Status" };
const FILTERS: readonly [StatusFilter, Text][] = [
  ["all", { zh: "全部", en: "All" }],
  ["active", { zh: "启用", en: "Active" }],
  ["inactive", { zh: "停用", en: "Inactive" }],
];
const SKU_CODE: Text = { zh: "SKU 编码", en: "SKU code" };
const NAME: Text = { zh: "名称", en: "Name" };
const BARCODE: Text = { zh: "条码", en: "Barcode" };
const PRICE: Text = { zh: "参考价", en: "Reference price" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const GO_IMPORT: Text = { zh: "去目录导入", en: "Go to catalog import" };

function labelled(label: Text, value: Text): Text {
  return { zh: `${label.zh} ${value.zh}`, en: `${label.en} ${value.en}` };
}

function raw(value: string): Text {
  return { zh: value, en: value };
}

function barcodeText(sku: Sku): Text | null {
  return sku.barcode === null ? null : raw(sku.barcode);
}

function referenceText(sku: Sku): Text | null {
  return sku.referencePrice === null ? null : raw(priceText(sku.referencePrice));
}

/** 没有条码或参考价的写“未填”，颜色淡一些。 */
function OrNotSet({ value }: { readonly value: Text | null }) {
  const { t } = useLang();
  return value === null ? <span className="catalog-muted">{t(NOT_SET)}</span> : <>{t(value)}</>;
}

interface NavigateProps {
  readonly onNavigate: (to: string) => void;
}

function SkuLink({ sku, className, onNavigate }: NavigateProps & { readonly sku: Sku; readonly className: string }) {
  const href = catalogSkuHref(sku.skuId);
  return (
    <a className={className} href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
      {sku.skuCode}
    </a>
  );
}

/** 到所属商品的页（CORE-TASK-173）。 */
function ProductLink({ sku, className, onNavigate }: NavigateProps & { readonly sku: Sku; readonly className: string }) {
  const { t } = useLang();
  const href = catalogProductHref(sku.productId);
  return (
    <a className={className} href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
      {t(VIEW_PRODUCT)}
    </a>
  );
}

// --- 查找 ---

type SearchMessage = { readonly kind: "pending" } | LookupResult;

function searchError(message: SearchMessage | null): { text: Text; detail: Text | null; requestId: string | null } | null {
  if (message === null) return null;
  switch (message.kind) {
    case "notFound":
      return { text: notFoundText(message.field), detail: null, requestId: null };
    case "invalid":
      return { text: message.error, detail: null, requestId: null };
    case "failed":
      return message;
    case "pending":
    case "found":
      return null;
  }
}

function SkuSearch({ onNavigate }: NavigateProps) {
  const { t } = useLang();
  const id = useId();
  const [field, setField] = useState<LookupField>("sku_code");
  // 查找的内容只放内存，不进查询串。
  const [value, setValue] = useState("");
  const [message, setMessage] = useState<SearchMessage | null>(null);
  const seq = useRef(0);

  async function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = lookupInput(field, value);
    if (input.kind === "invalid") {
      setMessage(input);
      return;
    }
    seq.current += 1;
    const mine = seq.current;
    setMessage({ kind: "pending" });
    const result = await lookUp(field, value);
    if (mine !== seq.current) return;
    setMessage(result);
    if (result.kind === "found") onNavigate(catalogSkuHref(result.sku.skuId));
  }

  // 改了输入就不再显示上一次的结果，迟到的回答也丢掉。
  function change(next: () => void) {
    seq.current += 1;
    setMessage(null);
    next();
  }

  const pending = message?.kind === "pending";
  const error = searchError(message);
  const inputId = `${id}-value`;
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;

  return (
    <form className="catalog-search" role="search" noValidate onSubmit={(event) => void find(event)}>
      <label htmlFor={inputId}>{t(FIND_LABEL)}</label>
      <div className="catalog-search-row">
        <label htmlFor={`${id}-field`} className="visually-hidden">
          {t(SEARCH_BY)}
        </label>
        <select
          id={`${id}-field`}
          value={field}
          onChange={(event) => change(() => setField(event.target.value === "barcode" ? "barcode" : "sku_code"))}
        >
          <option value="sku_code">{t(BY_CODE)}</option>
          <option value="barcode">{t(BY_BARCODE)}</option>
        </select>
        <input
          id={inputId}
          type="search"
          value={value}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error !== null ? true : undefined}
          aria-describedby={error !== null ? `${errorId} ${hintId}` : hintId}
          onChange={(event) => {
            const next = event.target.value;
            change(() => setValue(next));
          }}
        />
        <button type="submit" className="btn" disabled={pending}>
          {t(FIND)}
        </button>
      </div>
      {error !== null && (
        <div id={errorId} className="field-error" role="alert">
          <div>{t(error.text)}</div>
          {error.detail !== null && <div>{t(error.detail)}</div>}
          {error.requestId !== null && <div className="notice-request">{t(requestIdText(error.requestId))}</div>}
        </div>
      )}
      <div id={hintId} className="field-hint" role={pending ? "status" : undefined}>
        {t(pending ? LOOKING_UP : FIND_HINT)}
      </div>
    </form>
  );
}

// --- 列表 ---

function SkuTable({ items, onNavigate }: NavigateProps & { readonly items: readonly Sku[] }) {
  const { t } = useLang();
  return (
    <div className="table-scroll catalog-table-scroll">
      <table className="sku-table">
        <caption className="visually-hidden">{t(ALL_SKUS)}</caption>
        <thead>
          <tr>
            <th scope="col">{t(SKU_CODE)}</th>
            <th scope="col">{t(NAME)}</th>
            <th scope="col">{t(BARCODE)}</th>
            <th scope="col" className="num">
              {t(PRICE)}
            </th>
            <th scope="col">{t(STATUS)}</th>
            <th scope="col">{t(PRODUCT)}</th>
          </tr>
        </thead>
        {items.length > 0 && (
          <tbody>
            {items.map((sku) => (
              <tr key={sku.skuId}>
                <th scope="row">
                  <SkuLink sku={sku} className="catalog-code" onNavigate={onNavigate} />
                </th>
                <td>{sku.name}</td>
                <td>
                  <OrNotSet value={barcodeText(sku)} />
                </td>
                <td className="num nowrap">
                  <OrNotSet value={referenceText(sku)} />
                </td>
                <td>{t(listStatusText(sku))}</td>
                <td>
                  <ProductLink sku={sku} className="catalog-code" onNavigate={onNavigate} />
                </td>
              </tr>
            ))}
          </tbody>
        )}
      </table>
    </div>
  );
}

/** 手机：每个 SKU 一张卡片，不左右滑。 */
function SkuCards({ items, onNavigate }: NavigateProps & { readonly items: readonly Sku[] }) {
  const { t } = useLang();
  return (
    <ul className="catalog-cards">
      {items.map((sku) => (
        <li key={sku.skuId} className="catalog-card">
          <div className="catalog-card-head">
            <SkuLink sku={sku} className="catalog-card-code" onNavigate={onNavigate} />
            <span>{t(listStatusText(sku))}</span>
          </div>
          <span>{sku.name}</span>
          <span className="catalog-muted">{t(labelled(BARCODE, barcodeText(sku) ?? NOT_SET))}</span>
          <span className="catalog-muted">{t(labelled(PRICE, referenceText(sku) ?? NOT_SET))}</span>
          <div className="catalog-card-link">
            <ProductLink sku={sku} className="catalog-text-link" onNavigate={onNavigate} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** 换了状态由页面换一个 key：回到第一页，状态重新开始。 */
function SkuList({ filter, onNavigate }: NavigateProps & { readonly filter: StatusFilter }) {
  const { t } = useLang();
  const [list, setList] = useState<ListState>(INITIAL_LIST);
  const seq = useRef(INITIAL_LIST.seq);

  useEffect(() => {
    const first = INITIAL_LIST.seq;
    void fetchSkuPage(filter, null).then((result) => {
      setList((current) => listArrived(current, first, result));
    });
  }, [filter]);

  function load(pager: PagerState) {
    seq.current += 1;
    const mine = seq.current;
    // 读取中（含翻页）不留旧内容。
    setList(startListLoad(pager, mine));
    void fetchSkuPage(filter, currentAfter(pager)).then((result) => {
      setList((current) => listArrived(current, mine, result));
    });
  }

  const view = list.view;
  if (view.kind === "failed") {
    return (
      <Notice
        kind="error"
        title={t(view.text)}
        requestId={view.requestId}
        action={{ label: t(RETRY), onClick: () => load(list.pager) }}
      />
    );
  }
  const loading = view.kind === "loading";
  const items = view.kind === "ok" ? view.items : [];
  let message: ReactNode = null;
  if (loading) {
    message = (
      <div className="table-message" role="status">
        {t(LOADING)}
      </div>
    );
  } else if (items.length === 0) {
    const importHref = importNewHref();
    message = (
      <div className="table-message">
        {t(emptyListText(filter))}
        {/* 还没有 SKU：先导入目录（CORE-TASK-136）。 */}
        {filter === "all" && (
          <a href={importHref} onClick={navigateOnPlainClick(importHref, onNavigate)}>
            {t(GO_IMPORT)}
          </a>
        )}
      </div>
    );
  }
  return (
    <div className="table-card catalog-frame">
      <SkuTable items={items} onNavigate={onNavigate} />
      {items.length > 0 && <SkuCards items={items} onNavigate={onNavigate} />}
      {message}
      <Pager
        pager={list.pager}
        disabled={loading}
        onPrev={() => load(goPrev(list.pager))}
        onNext={() => load(goNext(list.pager))}
      />
    </div>
  );
}

// --- 页面 ---

export interface CatalogSearchPageProps {
  /** 地址栏的查询串：只放状态筛选。 */
  readonly search: string;
  readonly onNavigate: (to: string) => void;
}

export function CatalogSearchPage({ search, onNavigate }: CatalogSearchPageProps) {
  const { t } = useLang();
  const statusId = useId();
  const filter = readStatusFilter(search);
  // 新建商品的表单展开着；结果未知时把查找一栏重新显示出来。
  const [creating, setCreating] = useState(false);
  const [lookupNeeded, setLookupNeeded] = useState(false);

  function closeForm() {
    setCreating(false);
    setLookupNeeded(false);
  }

  return (
    <>
      <div className="page-head">
        <h1 className="page-title">{t(CATALOG_TITLE)}</h1>
        {!creating && (
          <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
            {t(NEW_PRODUCT)}
          </button>
        )}
      </div>
      {(!creating || lookupNeeded) && <SkuSearch onNavigate={onNavigate} />}
      {creating && (
        <ProductNewForm
          onCancel={closeForm}
          onCreated={(productId) => onNavigate(catalogProductHref(productId))}
          onLookupNeeded={setLookupNeeded}
        />
      )}
      <div className="catalog-list-head">
        <h2>{t(ALL_SKUS)}</h2>
        <div className="catalog-status">
          <label htmlFor={statusId}>{t(STATUS)}</label>
          <select
            id={statusId}
            value={filter}
            onChange={(event) => {
              const next = FILTERS.find(([value]) => value === event.target.value)?.[0] ?? "all";
              onNavigate(catalogHref(next));
            }}
          >
            {FILTERS.map(([value, label]) => (
              <option key={value} value={value}>
                {t(label)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <SkuList key={filter} filter={filter} onNavigate={onNavigate} />
    </>
  );
}
