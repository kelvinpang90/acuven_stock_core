// 一个商品（docs/ADMIN_FRONTEND.md 第 2.2、4.2、4.3、4.4、4.7、5 节；契约 §2.6 第 3、4、5 条）：商品 ID、新建与更新时间、状态，
// 它的 SKU（编码链到 SKU 页；手机上排成一条一条，不左右滑）；加一个 SKU（在列表下面展开）、改名称（原因可不填）、
// 停用与重新启用（没有请求体、没有原因、不弹确认框，后果写在旁边）。三处各有自己的提交键，一个在路上或结果未知时另外两个不能提交；
// 写成功后都重读，改名称里没保存的内容与原因留着、版本换成读到的。VERSION_CONFLICT 与 SKU 页同一套并排；加 SKU 结果未知时
// 先自动重读一次 SKU 列表。正文、并排、冲突标记与提示都在 api/catalog.ts 的纯函数里，这里只接线。外观照 docs/design/admin-catalog/
// 的 Product、ProductPhone、EditStates（商品页的几块与加一个 SKU）；样式在 styles.css。还挂着平台商品时链到平台商品页
// （CORE-TASK-137，按 details 的 sku_id 过滤、只看生效的）。

import { useEffect, useId, useReducer, useRef, useState, type FormEvent, type ReactNode } from "react";

import {
  INITIAL_PRODUCT_PAGE,
  NOT_SET,
  PRODUCT_CONFLICT_TITLE,
  PRODUCT_NOT_FOUND,
  buildAddSkuBody,
  buildRenameBody,
  catalogHref,
  catalogSkuHref,
  endedUnknown,
  fetchProduct,
  formErrors,
  isProductActive,
  listingSkuId,
  nameErrors,
  needsNameCheck,
  patchProduct,
  postProductSku,
  postProductStatus,
  priceText,
  productListingsNotice,
  productPageReducer,
  productRereadAfter,
  renameBlocked,
  rereadNotice,
  resendsSentBody,
  shownRowErrors,
  type AddSkuBody,
  type NameForm,
  type ProductPageState,
  type ProductReadPurpose,
  type ProductUpdateBody,
  type Sku,
  type SkuForm,
  type StatusAction,
} from "../../api/catalog";
import { activeListingsHref } from "../../api/listings";
import { REPLAYED_TEXT, skuStatusText } from "../../api/stock";
import { Notice, TimeText } from "../../components/display";
import { FormField, SubmitButton, UNKNOWN_NOTICE } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import {
  abandon,
  canAbandon,
  edit,
  isLocked,
  open,
  type SubmissionConfig,
  type SubmissionState,
} from "../../lib/submission";
import { MYT_LABEL } from "../../lib/time";
import { SkuFields } from "./SkuFields";
import { LISTINGS_LINK, LinkNotice, deliver, navigateOnPlainClick } from "./SkuPage";

export const PRODUCT_PAGE_TITLE: Text = { zh: "商品", en: "Product" };

const BACK: Text = { zh: "返回商品与 SKU", en: "Back to products and SKUs" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const PRODUCT_ID: Text = { zh: "商品 ID", en: "Product ID" };
const CREATED: Text = { zh: "新建时间", en: "Created" };
const UPDATED: Text = { zh: "更新时间", en: "Updated" };

const SKUS_TITLE: Text = { zh: "这个商品的 SKU", en: "SKUs in this product" };
const SKU_CODE: Text = { zh: "SKU 编码", en: "SKU code" };
const NAME: Text = { zh: "名称", en: "Name" };
const BARCODE: Text = { zh: "条码", en: "Barcode" };
const PRICE: Text = { zh: "参考价", en: "Reference price" };
const STATUS: Text = { zh: "状态", en: "Status" };
const NO_SKUS: Text = { zh: "这个商品还没有 SKU", en: "This product has no SKUs yet." };

const ADD_SKU: Text = { zh: "加一个 SKU", en: "Add SKU" };
const ADD_SUBMIT: Text = { zh: "加上", en: "Add" };
const CANCEL: Text = { zh: "取消", en: "Cancel" };
const ADDED: Text = { zh: "SKU 已加上", en: "SKU added" };
const ADD_UNKNOWN_HINT: Text = {
  zh: "可能已经加上了：放弃之前先看上面这个商品的 SKU 列表，有了就不要再加。",
  en: "It may have been added already. Before you discard it, check the SKU list of this product above. If it is there, do not add it again.",
};
const LIST_CHECKING: Text = { zh: "正在重新读取 SKU 列表…", en: "Reloading the SKU list…" };
/** 重读失败的原因，再写列表不是最新的。 */
function listStaleText(failure: Text): Text {
  return {
    zh: `${failure.zh}。上面的 SKU 列表不是最新的：点“重试”再读一次。`,
    en: `${failure.en} The SKU list above is not up to date. Select Retry to load it again.`,
  };
}

const RENAME_TITLE: Text = { zh: "改名称", en: "Change name" };
const PRODUCT_NAME: Text = { zh: "商品名称", en: "Product name" };
const NAME_HINT: Text = { zh: "名称用英文，1 到 200 个字符。", en: "In English, 1 to 200 characters." };
const REASON: Text = { zh: "原因", en: "Reason" };
const REASON_HINT: Text = {
  zh: "可不填，会写进变更记录。不写顾客姓名、电话、地址。",
  en: "Optional. Saved in the change history. Do not enter customer names, phone numbers or addresses.",
};
const SAVE_NAME: Text = { zh: "保存名称", en: "Save name" };
const CONFIRM_SAVE_NAME: Text = { zh: "核对过了，保存名称", en: "Checked, save name" };
const NO_CHANGE: Text = { zh: "没有改动", en: "Nothing has changed." };
const SAVED: Text = { zh: "名称已保存", en: "Name saved" };
const ABANDON_HINT: Text = {
  zh: "放弃之后会重新读取这个商品：先看这次有没有生效，再决定要不要再交。",
  en: "If you discard it, this product is reloaded. Check whether it went through before you submit again.",
};

const STATUS_TEXT: Readonly<Record<StatusAction, { title: Text; note: Text; button: Text; done: Text }>> = {
  deactivate: {
    title: { zh: "停用商品", en: "Deactivate product" },
    note: {
      zh: "停用后，它的 SKU 都不能再接新订单；已有订单照常处理。SKU 自己的状态不变。以后可以重新启用。有 SKU 还挂着平台商品时不能停用，要先解除。",
      en: "None of its SKUs can take new orders after this. Existing orders continue as usual, and each SKU keeps its own status. You can reactivate it later. If a SKU still has a platform listing, unlink it first.",
    },
    button: { zh: "停用这个商品", en: "Deactivate this product" },
    done: { zh: "商品已停用", en: "Product deactivated" },
  },
  reactivate: {
    title: { zh: "重新启用商品", en: "Reactivate product" },
    note: {
      zh: "启用后，它的 SKU 又能接新订单；自己停用了的 SKU 仍不能。SKU 自己的状态不变。",
      en: "Its SKUs can take new orders again, except SKUs that are inactive themselves. Each SKU keeps its own status.",
    },
    button: { zh: "重新启用这个商品", en: "Reactivate this product" },
    done: { zh: "商品已重新启用", en: "Product reactivated" },
  },
};

// 结果未知时可以放弃（第 4.3 节）；目录命令没有页面生成的业务引用。
const SUBMISSION_CONFIG: SubmissionConfig = { refKind: null, sameKeyOnly: false };

function inFlight(submission: SubmissionState): boolean {
  return submission.phase === "submitting" || submission.phase === "waiting";
}

function OrNotSet({ value }: { readonly value: string | null }) {
  const { t } = useLang();
  return value === null ? <span className="catalog-muted">{t(NOT_SET)}</span> : <>{value}</>;
}

function labelled(label: Text, value: string | null): Text {
  const zh = value ?? NOT_SET.zh;
  const en = value ?? NOT_SET.en;
  return { zh: `${label.zh} ${zh}`, en: `${label.en} ${en}` };
}

function referenceText(sku: Sku): string | null {
  return sku.referencePrice === null ? null : priceText(sku.referencePrice);
}

interface SkuListProps {
  readonly skus: readonly Sku[];
  readonly onNavigate: (to: string) => void;
}

/** 它的 SKU：桌面是表格，手机是一条一条（由 styles.css 的媒体查询切换）。状态是 SKU 自己的。 */
function ProductSkus({ skus, onNavigate }: SkuListProps) {
  const { t } = useLang();
  if (skus.length === 0) return <div className="table-message">{t(NO_SKUS)}</div>;
  const link = (sku: Sku, className: string) => {
    const href = catalogSkuHref(sku.skuId);
    return (
      <a className={className} href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
        {sku.skuCode}
      </a>
    );
  };
  return (
    <>
      <div className="table-card product-sku-table">
        <div className="table-scroll">
          <table className="sku-table">
            <caption className="visually-hidden">{t(SKUS_TITLE)}</caption>
            <thead>
              <tr>
                <th scope="col">{t(SKU_CODE)}</th>
                <th scope="col">{t(NAME)}</th>
                <th scope="col">{t(BARCODE)}</th>
                <th scope="col" className="num">
                  {t(PRICE)}
                </th>
                <th scope="col">{t(STATUS)}</th>
              </tr>
            </thead>
            <tbody>
              {skus.map((sku) => (
                <tr key={sku.skuId}>
                  <th scope="row">{link(sku, "catalog-code")}</th>
                  <td>{sku.name}</td>
                  <td>
                    <OrNotSet value={sku.barcode} />
                  </td>
                  <td className="num nowrap">
                    <OrNotSet value={referenceText(sku)} />
                  </td>
                  <td>{t(skuStatusText(sku.status))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <ul className="product-sku-items">
        {skus.map((sku) => (
          <li key={sku.skuId}>
            <div className="catalog-card-head">
              {link(sku, "catalog-card-code")}
              <span>{t(skuStatusText(sku.status))}</span>
            </div>
            <div>{sku.name}</div>
            <div className="product-sku-extra">
              <span>{t(labelled(BARCODE, sku.barcode))}</span>
              <span>{t(labelled(PRICE, referenceText(sku)))}</span>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

interface RenameNoticeProps {
  readonly state: ProductPageState;
  readonly submission: SubmissionState;
  readonly onRetry: (purpose: ProductReadPurpose) => void;
}

/** 改名称上方：结果未知、版本冲突的重读、被拒、保存成功；别的写成功后重读标出了变化时也写一句。 */
function RenameNotice({ state, submission, onRetry }: RenameNoticeProps) {
  const { t } = useLang();
  if (submission.phase === "unknown") {
    return (
      <Notice
        kind="warning"
        title={t(UNKNOWN_NOTICE.title)}
        detail={`${t(UNKNOWN_NOTICE.detail)} ${t(ABANDON_HINT)}`}
        requestId={submission.last?.requestId ?? null}
      />
    );
  }
  const outcome = state.edit;
  switch (outcome.kind) {
    case "reread": {
      const notice = rereadNotice(outcome.reason, outcome.stage, PRODUCT_CONFLICT_TITLE);
      return (
        <Notice
          kind={notice.kind}
          title={t(notice.title)}
          detail={t(notice.detail)}
          requestId={notice.requestId}
          action={notice.retry ? { label: t(RETRY), onClick: () => onRetry("conflict") } : undefined}
        />
      );
    }
    case "rejected": {
      const { title, detail, requestId } = outcome.rejection;
      return <Notice kind="error" title={t(title)} detail={detail === null ? undefined : t(detail)} requestId={requestId} />;
    }
    case "saved":
      return <Notice kind="success" title={t(SAVED)} detail={outcome.replayed ? t(REPLAYED_TEXT) : undefined} />;
    case "none":
    case "noChange":
      if (!needsNameCheck(state)) return null;
      return (
        <Notice
          kind="warning"
          title={t(PRODUCT_CONFLICT_TITLE)}
          detail={t(rereadNotice("conflict", { kind: "ready" }, PRODUCT_CONFLICT_TITLE).detail)}
        />
      );
  }
}

interface AddNoticeProps {
  readonly state: ProductPageState;
  readonly submission: SubmissionState;
  readonly onRetryCheck: () => void;
}

/** 加一个 SKU 上方：结果未知（先看 SKU 列表；列表自动重读一次，读失败写明不是最新的），或被拒。 */
function AddNotice({ state, submission, onRetryCheck }: AddNoticeProps) {
  const { t } = useLang();
  if (submission.phase === "unknown") {
    const check = state.listCheck;
    const parts = [t(UNKNOWN_NOTICE.detail), t(ADD_UNKNOWN_HINT)];
    if (check.kind === "reading") parts.push(t(LIST_CHECKING));
    if (check.kind === "stale") parts.push(t(listStaleText(check.failure.text)));
    return (
      <Notice
        kind="warning"
        title={t(UNKNOWN_NOTICE.title)}
        detail={parts.join(" ")}
        requestId={check.kind === "stale" ? check.failure.requestId : (submission.last?.requestId ?? null)}
        action={check.kind === "stale" ? { label: t(RETRY), onClick: onRetryCheck } : undefined}
      />
    );
  }
  const outcome = state.addOutcome;
  if (outcome.kind !== "rejected") return null;
  const { title, detail, requestId } = outcome.rejection;
  return <Notice kind="error" title={t(title)} detail={detail === null ? undefined : t(detail)} requestId={requestId} />;
}

export interface ProductPageProps {
  readonly productId: string;
  readonly onNavigate: (to: string) => void;
}

export function ProductPage({ productId, onNavigate }: ProductPageProps) {
  const { t } = useLang();
  const baseId = useId();
  const nameId = `${baseId}-name`;
  const reasonId = `${baseId}-reason`;
  const addReasonId = `${baseId}-add-reason`;
  const addTitleId = `${baseId}-add-title`;
  const [state, dispatch] = useReducer(productPageReducer, INITIAL_PRODUCT_PAGE);
  const [editSubmission, setEditSubmission] = useState(() => open(SUBMISSION_CONFIG));
  const [addSubmission, setAddSubmission] = useState(() => open(SUBMISSION_CONFIG));
  const [statusSubmission, setStatusSubmission] = useState(() => open(SUBMISSION_CONFIG));
  // 发出过的正文与动作：同一提交重试时原样再发，不按表单重拼。
  const [sentBody, setSentBody] = useState<ProductUpdateBody | null>(null);
  const [sentSku, setSentSku] = useState<AddSkuBody | null>(null);
  const [sentAction, setSentAction] = useState<StatusAction | null>(null);
  const seq = useRef(INITIAL_PRODUCT_PAGE.seq);

  useEffect(() => {
    const first = INITIAL_PRODUCT_PAGE.seq;
    void fetchProduct(productId).then((result) => {
      dispatch({ type: "arrived", seq: first, result });
    });
  }, [productId]);

  function load(purpose: ProductReadPurpose) {
    seq.current += 1;
    const mine = seq.current;
    dispatch({ type: "read", seq: mine, purpose });
    void fetchProduct(productId).then((result) => {
      dispatch({ type: "arrived", seq: mine, result });
    });
  }

  async function sendEdit(body: ProductUpdateBody, from: SubmissionState) {
    setSentBody(body);
    dispatch({ type: "sent" });
    const answer = await deliver(from, setEditSubmission, (key) => patchProduct(productId, body, key));
    if (answer === null) return;
    dispatch({ type: "editAnswer", answer });
    // 成功读回；VERSION_CONFLICT 自动重读并排。再交是新的提交键。
    const purpose = productRereadAfter(answer, "edit", state.product);
    if (purpose !== null) load(purpose);
  }

  async function sendAdd(body: AddSkuBody, from: SubmissionState) {
    setSentSku(body);
    dispatch({ type: "addSent" });
    const answer = await deliver(from, setAddSubmission, (key) => postProductSku(productId, body, key));
    if (answer === null) return;
    dispatch({ type: "addAnswer", answer });
    // 结果未知：先自动重读一次 SKU 列表，好看看是不是已经加上了。
    const purpose = endedUnknown(answer) ? "checkAdd" : productRereadAfter(answer, "add", state.product);
    if (purpose !== null) load(purpose);
  }

  async function sendStatus(action: StatusAction, from: SubmissionState) {
    setSentAction(action);
    dispatch({ type: "statusSent" });
    const answer = await deliver(from, setStatusSubmission, (key) => postProductStatus(productId, action, key));
    if (answer === null) return;
    dispatch({ type: "statusAnswer", answer, action });
    // 成功后重读；还挂着平台商品而那个 SKU 不在读到的列表里时重读一次再找编码。
    const purpose = productRereadAfter(answer, "status", state.product);
    if (purpose !== null) load(purpose);
  }

  function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { product, form } = state;
    if (product === null || form === null || renameBlocked(state)) return;
    if (isLocked(addSubmission) || isLocked(statusSubmission) || inFlight(editSubmission)) return;
    if (resendsSentBody(editSubmission) && sentBody !== null) {
      void sendEdit(sentBody, editSubmission);
      return;
    }
    const result = buildRenameBody(product, form);
    switch (result.kind) {
      case "invalid":
        dispatch({ type: "invalid" });
        return;
      case "noChange":
        dispatch({ type: "noChange" });
        return;
      case "ready":
        void sendEdit(result.body, editSubmission);
        return;
    }
  }

  function addSku(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state.reading !== null || isLocked(editSubmission) || isLocked(statusSubmission)) return;
    if (inFlight(addSubmission)) return;
    if (resendsSentBody(addSubmission) && sentSku !== null) {
      void sendAdd(sentSku, addSubmission);
      return;
    }
    const result = buildAddSkuBody(state.addForm);
    if (result.kind === "invalid") {
      dispatch({ type: "addInvalid" });
      return;
    }
    void sendAdd(result.body, addSubmission);
  }

  function changeStatus(action: StatusAction) {
    if (state.reading !== null || isLocked(editSubmission) || isLocked(addSubmission)) return;
    if (inFlight(statusSubmission)) return;
    const resent = resendsSentBody(statusSubmission) ? sentAction : null;
    void sendStatus(resent ?? action, statusSubmission);
  }

  function changeName(form: NameForm) {
    if (isLocked(editSubmission)) return;
    // 键发出过（确定未生效、会话类拒绝之后）再改内容就换新键。
    setEditSubmission((current) => (isLocked(current) ? current : edit(current)));
    dispatch({ type: "edit", form });
  }

  function changeAdd(form: SkuForm) {
    if (isLocked(addSubmission)) return;
    setAddSubmission((current) => (isLocked(current) ? current : edit(current)));
    dispatch({ type: "addEdit", form });
  }

  /** 收起加一个 SKU：表单清空、换一个新的提交键。在路上或结果未知时不能收起。 */
  function closeAdd() {
    if (isLocked(addSubmission)) return;
    setAddSubmission(open(SUBMISSION_CONFIG));
    setSentSku(null);
    dispatch({ type: "closeAdd" });
  }

  /** 放弃结果未知的改名称或停用：解锁、换新键，并重读这个商品好核对有没有生效。 */
  function abandonEdit() {
    setEditSubmission((current) => (canAbandon(current) ? abandon(current) : current));
    setSentBody(null);
    dispatch({ type: "abandoned" });
    load("reload");
  }

  function abandonStatus() {
    setStatusSubmission((current) => (canAbandon(current) ? abandon(current) : current));
    setSentAction(null);
    dispatch({ type: "abandoned" });
    load("reload");
  }

  /** 放弃结果未知的加 SKU：列表已经重读过，表单内容留着，换新键。 */
  function abandonAdd() {
    setAddSubmission((current) => (canAbandon(current) ? abandon(current) : current));
    setSentSku(null);
    dispatch({ type: "addAbandoned" });
  }

  const back = (
    <a className="back-link" href={catalogHref()} onClick={navigateOnPlainClick(catalogHref(), onNavigate)}>
      {t(BACK)}
    </a>
  );
  const status = state.status;

  if (status.kind !== "ok" || state.product === null || state.form === null) {
    let body: ReactNode;
    if (status.kind === "notFound") {
      body = (
        <div className="notice notice-error" role="alert">
          <div className="notice-body">
            <div className="notice-title">{t(PRODUCT_NOT_FOUND)}</div>
          </div>
          <a className="banner-link" href={catalogHref()} onClick={navigateOnPlainClick(catalogHref(), onNavigate)}>
            {t(BACK)}
          </a>
        </div>
      );
    } else if (status.kind === "failed") {
      // 读失败：不显示旧内容，也不显示表单。
      body = (
        <Notice
          kind="error"
          title={t(status.text)}
          requestId={status.requestId}
          action={{ label: t(RETRY), onClick: () => load("reload") }}
        />
      );
    } else {
      body = (
        <div className="table-message" role="status">
          {t(LOADING)}
        </div>
      );
    }
    return (
      <>
        {back}
        <h1 className="page-title">{t(PRODUCT_PAGE_TITLE)}</h1>
        {body}
      </>
    );
  }

  const { product, form } = state;
  const editLocked = isLocked(editSubmission);
  const addLocked = isLocked(addSubmission);
  const statusLocked = isLocked(statusSubmission);
  const nameFormat = state.showErrors ? nameErrors(form) : null;
  const addFormat = state.addShowErrors ? formErrors(state.addForm) : null;
  const saveLabel = needsNameCheck(state) ? CONFIRM_SAVE_NAME : SAVE_NAME;
  const action: StatusAction = isProductActive(product) ? "deactivate" : "reactivate";
  const statusText = STATUS_TEXT[action];
  const statusOutcome = state.statusOutcome;
  // 编码按当时读到的这个商品的 SKU 找；到平台商品页按 details 的 sku_id 过滤、只看生效的。
  const listings = statusOutcome.kind === "listings" ? productListingsNotice(statusOutcome.error, product.skus) : null;
  const listingsSkuId = statusOutcome.kind === "listings" ? listingSkuId(statusOutcome.error) : null;
  const addOutcome = state.addOutcome;

  return (
    <>
      {back}
      <div className="page-head">
        <div className="sku-heading">
          <h1 className="page-title">{product.name}</h1>
          <span className="sku-status">{t(skuStatusText(product.status))}</span>
        </div>
      </div>

      <dl className="catalog-meta">
        <div>
          <dt>{t(PRODUCT_ID)}</dt>
          <dd>{product.productId}</dd>
        </div>
        <div>
          <dt>
            {t(CREATED)}
            {t(MYT_LABEL)}
          </dt>
          <dd>
            <TimeText value={product.createdAt} />
          </dd>
        </div>
        <div>
          <dt>
            {t(UPDATED)}
            {t(MYT_LABEL)}
          </dt>
          <dd>
            <TimeText value={product.updatedAt} />
          </dd>
        </div>
      </dl>

      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(SKUS_TITLE)}</h2>
          {!state.adding && (
            <button type="button" className="btn" onClick={() => dispatch({ type: "openAdd" })}>
              {t(ADD_SKU)}
            </button>
          )}
        </div>
        {!state.adding && addOutcome.kind === "added" && (
          <Notice kind="success" title={t(ADDED)} detail={addOutcome.replayed ? t(REPLAYED_TEXT) : undefined} />
        )}
        <ProductSkus skus={product.skus} onNavigate={onNavigate} />

        {state.adding && (
          <div className="product-add" role="group" aria-labelledby={addTitleId}>
            <h3 id={addTitleId}>{t(ADD_SKU)}</h3>
            <AddNotice state={state} submission={addSubmission} onRetryCheck={() => load("checkAdd")} />
            <form className="catalog-form" noValidate onSubmit={addSku}>
              <SkuFields
                values={state.addForm}
                errors={shownRowErrors(addFormat, state.addTaken)}
                readOnly={addLocked}
                onChange={(next) => changeAdd({ ...state.addForm, ...next })}
              />
              <FormField
                id={addReasonId}
                label={t(REASON)}
                hint={t(REASON_HINT)}
                error={addFormat?.reason == null ? null : t(addFormat.reason)}
              >
                {(control) => (
                  <input
                    {...control}
                    type="text"
                    value={state.addForm.reason}
                    readOnly={addLocked}
                    autoComplete="off"
                    onChange={(event) => changeAdd({ ...state.addForm, reason: event.target.value })}
                  />
                )}
              </FormField>
              <div className="catalog-actions catalog-actions-row">
                {state.reading !== null || editLocked || statusLocked ? (
                  // 在读这个商品，或改名称、停用那边在路上、结果未知：不能点。
                  <SubmitButton label={ADD_SUBMIT} busy busyLabel={ADD_SUBMIT} />
                ) : (
                  <SubmitButton label={ADD_SUBMIT} submission={addSubmission} onAbandon={abandonAdd} />
                )}
                <button type="button" className="btn" disabled={addLocked} onClick={closeAdd}>
                  {t(CANCEL)}
                </button>
              </div>
            </form>
          </div>
        )}
      </section>

      <section className="sku-section">
        <div className="sku-section-head">
          <h2>{t(RENAME_TITLE)}</h2>
        </div>
        <RenameNotice state={state} submission={editSubmission} onRetry={load} />
        <form className="catalog-form product-rename" noValidate onSubmit={saveName}>
          <FormField
            id={nameId}
            label={t(PRODUCT_NAME)}
            hint={t(NAME_HINT)}
            error={nameFormat?.name == null ? null : t(nameFormat.name)}
          >
            {(control) => (
              <input
                {...control}
                type="text"
                value={form.name}
                readOnly={editLocked}
                autoComplete="off"
                onChange={(event) => changeName({ ...form, name: event.target.value })}
              />
            )}
          </FormField>
          {state.marks.name !== undefined && (
            <div className="sku-field-mark">
              <span className="badge badge-warning">{t(state.marks.name)}</span>
            </div>
          )}
          <FormField
            id={reasonId}
            label={t(REASON)}
            hint={t(REASON_HINT)}
            error={nameFormat?.reason == null ? null : t(nameFormat.reason)}
          >
            {(control) => (
              <input
                {...control}
                type="text"
                value={form.reason}
                readOnly={editLocked}
                autoComplete="off"
                onChange={(event) => changeName({ ...form, reason: event.target.value })}
              />
            )}
          </FormField>
          <div className="catalog-actions">
            {state.edit.kind === "noChange" && (
              <div className="field-error" role="alert">
                {t(NO_CHANGE)}
              </div>
            )}
            {renameBlocked(state) || addLocked || statusLocked ? (
              // 在读这个商品、重读还没读到，或加 SKU、停用那边在路上、结果未知：不能点。
              <SubmitButton label={saveLabel} busy busyLabel={saveLabel} />
            ) : (
              <SubmitButton label={saveLabel} submission={editSubmission} onAbandon={abandonEdit} />
            )}
          </div>
        </form>
      </section>

      <section className="sku-section">
        {statusSubmission.phase === "unknown" && (
          <Notice
            kind="warning"
            title={t(UNKNOWN_NOTICE.title)}
            detail={`${t(UNKNOWN_NOTICE.detail)} ${t(ABANDON_HINT)}`}
            requestId={statusSubmission.last?.requestId ?? null}
          />
        )}
        {statusSubmission.phase !== "unknown" && statusOutcome.kind === "done" && (
          <Notice
            kind="success"
            title={t(STATUS_TEXT[statusOutcome.action].done)}
            detail={statusOutcome.replayed ? t(REPLAYED_TEXT) : undefined}
          />
        )}
        {statusSubmission.phase !== "unknown" &&
          statusOutcome.kind === "listings" &&
          listings !== null &&
          (listingsSkuId === null ? (
            <Notice
              kind="error"
              title={t(listings.title)}
              detail={t(listings.detail)}
              requestId={statusOutcome.requestId}
            />
          ) : (
            <LinkNotice
              kind="error"
              title={t(listings.title)}
              detail={t(listings.detail)}
              requestId={statusOutcome.requestId}
              linkLabel={t(LISTINGS_LINK)}
              href={activeListingsHref(listingsSkuId)}
              onNavigate={onNavigate}
            />
          ))}
        {statusSubmission.phase !== "unknown" && statusOutcome.kind === "rejected" && (
          <Notice
            kind="error"
            title={t(statusOutcome.rejection.title)}
            detail={statusOutcome.rejection.detail === null ? undefined : t(statusOutcome.rejection.detail)}
            requestId={statusOutcome.rejection.requestId}
          />
        )}
        <div className="sku-section-head">
          <h2>{t(statusText.title)}</h2>
        </div>
        {/* 没有请求体、没有原因，也不弹确认框：后果写在这里。 */}
        <p className="catalog-note">{t(statusText.note)}</p>
        <div className="catalog-actions">
          {state.reading !== null || editLocked || addLocked ? (
            <SubmitButton label={statusText.button} busy busyLabel={statusText.button} />
          ) : (
            <SubmitButton
              label={statusText.button}
              submission={statusSubmission}
              type="button"
              onClick={() => changeStatus(action)}
              onAbandon={abandonStatus}
            />
          )}
        </div>
      </section>
    </>
  );
}
