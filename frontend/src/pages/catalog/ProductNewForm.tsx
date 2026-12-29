// 新建商品（docs/ADMIN_FRONTEND.md 第 2.2、4.2、4.3、4.7、5 节；契约 §2.6 第 2 条）：在 CatalogSearchPage 里点“新建商品”后展开。
// 商品名称、1 到 100 个 SKU（SkuFields，可加可移除，只剩一个时不能移除）、原因可不填。提交前在浏览器里查格式与表单里的重复；
// 409 的冲突按 index 与 field 标到对应的 SKU。成功后打开新商品的页。结果未知时可用同一提交重试；放弃之前先按编码查一下，
// 这时页面把查找一栏重新显示出来，表单内容与提交键都不动。正文、检查与冲突标记都在 api/catalog.ts，这里只接线。
// 外观照 docs/design/admin-catalog/ 的 ProductNew、ProductNewPhone 与 CatalogStates 的最后一块；样式在 styles.css。

import { useId, useReducer, useState, type FormEvent } from "react";

import {
  CREATED_UNREAD,
  buildCreateBody,
  canAddSku,
  canRemoveSku,
  createConflictNotice,
  createdProductId,
  initialNewProduct,
  newProductErrors,
  newProductReducer,
  postProduct,
  resendsSentBody,
  shownRowErrors,
  type NewProductForm,
  type NewProductState,
  type ProductCreateBody,
} from "../../api/catalog";
import { Notice } from "../../components/display";
import { FormField, SubmitButton, UNKNOWN_NOTICE } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { abandon, canAbandon, edit, isLocked, open, type SubmissionConfig, type SubmissionState } from "../../lib/submission";
import { SkuFields } from "./SkuFields";
import { deliver } from "./SkuPage";

const TITLE: Text = { zh: "新建商品", en: "New product" };
const PRODUCT_NAME: Text = { zh: "商品名称", en: "Product name" };
const NAME_HINT: Text = { zh: "名称用英文，1 到 200 个字符。", en: "In English, 1 to 200 characters." };
const REMOVE: Text = { zh: "移除", en: "Remove" };
const ADD_ANOTHER: Text = { zh: "再加一个 SKU", en: "Add another SKU" };
const MAX_REACHED: Text = {
  zh: "一次最多 100 个 SKU；更多的建好后到商品页再加。",
  en: "Up to 100 SKUs at a time. Add more on the product page afterwards.",
};
const FIELDS_NOTE: Text = {
  zh: "条码和参考价可以不填。参考价只供参考，不影响平台上的售价。编码用过就一直归这个 SKU，以后改了编码，旧编码也不能给别的 SKU。",
  en: "Barcode and reference price are optional. The reference price does not change prices on the platforms. A code belongs to its SKU for good: even after you change it, no other SKU can use the old code.",
};
const REASON: Text = { zh: "原因", en: "Reason" };
const REASON_HINT: Text = {
  zh: "可不填，会写进变更记录。不写顾客姓名、电话、地址。",
  en: "Optional. Saved in the change history. Do not enter customer names, phone numbers or addresses.",
};
const CANCEL: Text = { zh: "取消", en: "Cancel" };
// 第 4.3 节：放弃之前先去核对结果。
const LOOKUP_HINT: Text = {
  zh: "可能已经建好了：放弃之前先在上面按 SKU 编码查一下，查到了就不要再建。",
  en: "It may have been created already. Before you discard it, look up one of its SKU codes above. If it is found, do not create it again.",
};

function skuTitle(n: number): Text {
  return { zh: `SKU ${String(n)}`, en: `SKU ${String(n)}` };
}

function removeLabel(n: number): Text {
  return { zh: `移除 SKU ${String(n)}`, en: `Remove SKU ${String(n)}` };
}

function submitLabel(n: number): Text {
  return {
    zh: `新建商品和 ${String(n)} 个 SKU`,
    en: n === 1 ? "Create product and 1 SKU" : `Create product and ${String(n)} SKUs`,
  };
}

// 结果未知时可以放弃（第 4.3 节）；目录命令没有页面生成的业务引用。
const SUBMISSION_CONFIG: SubmissionConfig = { refKind: null, sameKeyOnly: false };

function inFlight(submission: SubmissionState): boolean {
  return submission.phase === "submitting" || submission.phase === "waiting";
}

/** 表单上方：结果未知、几处冲突、被拒，或建好了却打不开。 */
function FormNotice({ state, submission }: { readonly state: NewProductState; readonly submission: SubmissionState }) {
  const { t } = useLang();
  const requestId = submission.last?.requestId ?? null;
  if (submission.phase === "unknown") {
    return (
      <Notice
        kind="warning"
        title={t(UNKNOWN_NOTICE.title)}
        detail={`${t(UNKNOWN_NOTICE.detail)} ${t(LOOKUP_HINT)}`}
        requestId={requestId}
      />
    );
  }
  const outcome = state.outcome;
  switch (outcome.kind) {
    case "conflict": {
      const notice = createConflictNotice(outcome.count);
      return <Notice kind="error" title={t(notice.title)} detail={t(notice.detail)} requestId={requestId} />;
    }
    case "rejected": {
      const { title, detail } = outcome.rejection;
      return (
        <Notice
          kind="error"
          title={t(title)}
          detail={detail === null ? undefined : t(detail)}
          requestId={outcome.rejection.requestId}
        />
      );
    }
    case "createdUnread":
      return (
        <Notice
          kind="warning"
          title={t(CREATED_UNREAD.title)}
          detail={t(CREATED_UNREAD.detail)}
          requestId={outcome.requestId}
        />
      );
    case "none":
      return null;
  }
}

export interface ProductNewFormProps {
  /** 点了取消：页面收起表单、重新显示查找一栏与“新建商品”。 */
  readonly onCancel: () => void;
  /** 新建成功：页面打开新商品的页。 */
  readonly onCreated: (productId: string) => void;
  /** 结果未知时为真：页面把查找一栏重新显示出来，好先按编码查一下。 */
  readonly onLookupNeeded: (needed: boolean) => void;
}

export function ProductNewForm({ onCancel, onCreated, onLookupNeeded }: ProductNewFormProps) {
  const { t } = useLang();
  const baseId = useId();
  const nameId = `${baseId}-name`;
  const reasonId = `${baseId}-reason`;
  const titleId = `${baseId}-title`;
  const [state, dispatch] = useReducer(newProductReducer, undefined, initialNewProduct);
  const [submission, setSubmissionState] = useState(() => open(SUBMISSION_CONFIG));
  // 发出过的正文：同一提交重试时原样再发，不按表单重拼。
  const [sentBody, setSentBody] = useState<ProductCreateBody | null>(null);

  function setSubmission(next: SubmissionState) {
    setSubmissionState(next);
    onLookupNeeded(next.phase === "unknown");
  }

  async function send(body: ProductCreateBody, from: SubmissionState) {
    setSentBody(body);
    dispatch({ type: "sent" });
    const answer = await deliver(from, setSubmission, (key) => postProduct(body, key));
    if (answer === null) return;
    dispatch({ type: "answer", answer });
    const productId = createdProductId(answer);
    if (productId !== null) onCreated(productId);
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight(submission)) return;
    if (resendsSentBody(submission) && sentBody !== null) {
      void send(sentBody, submission);
      return;
    }
    const result = buildCreateBody(state.form);
    if (result.kind === "invalid") {
      dispatch({ type: "invalid" });
      return;
    }
    void send(result.body, submission);
  }

  /** 改内容：键发出过（确定未生效、会话类拒绝之后）就换新键。锁定时不能改。 */
  function touched(): boolean {
    if (isLocked(submission)) return false;
    setSubmissionState((current) => (isLocked(current) ? current : edit(current)));
    return true;
  }

  function change(form: NewProductForm) {
    if (touched()) dispatch({ type: "edit", form });
  }

  function addSku() {
    if (touched()) dispatch({ type: "addSku" });
  }

  function removeSku(index: number) {
    if (touched()) dispatch({ type: "removeSku", index });
  }

  /** 放弃结果未知的提交：解锁、换新键；表单内容留着，查找一栏再收起。 */
  function abandonCreate() {
    setSubmissionState((current) => (canAbandon(current) ? abandon(current) : current));
    setSentBody(null);
    onLookupNeeded(false);
  }

  const { form } = state;
  const locked = isLocked(submission);
  const format = state.showErrors ? newProductErrors(form) : null;
  const removable = canRemoveSku(form);
  const addable = canAddSku(form);

  return (
    <section className="sku-section" aria-labelledby={titleId}>
      <div className="sku-section-head">
        <h2 id={titleId}>{t(TITLE)}</h2>
      </div>
      <FormNotice state={state} submission={submission} />
      <form className="catalog-form" noValidate onSubmit={create}>
        <FormField
          id={nameId}
          label={t(PRODUCT_NAME)}
          hint={t(NAME_HINT)}
          error={format?.name == null ? null : t(format.name)}
        >
          {(control) => (
            <input
              {...control}
              type="text"
              value={form.name}
              readOnly={locked}
              autoComplete="off"
              onChange={(event) => change({ ...form, name: event.target.value })}
            />
          )}
        </FormField>

        {form.skus.map((row, index) => {
          const headId = `${baseId}-sku-${String(row.key)}`;
          return (
            <fieldset key={row.key} className="new-sku" aria-labelledby={headId}>
              <div className="new-sku-head">
                <span id={headId}>{t(skuTitle(index + 1))}</span>
                {removable && (
                  <button
                    type="button"
                    className="btn-link"
                    disabled={locked}
                    aria-label={t(removeLabel(index + 1))}
                    onClick={() => removeSku(index)}
                  >
                    {t(REMOVE)}
                  </button>
                )}
              </div>
              <SkuFields
                values={row}
                errors={shownRowErrors(format?.skus[index] ?? null, state.taken[index] ?? {})}
                wide
                readOnly={locked}
                onChange={(next) => change({ ...form, skus: form.skus.map((item, i) => (i === index ? next : item)) })}
              />
            </fieldset>
          );
        })}

        <div className="new-sku-add">
          <button type="button" className="btn" disabled={locked || !addable} onClick={addSku}>
            {t(ADD_ANOTHER)}
          </button>
          {!addable && <div className="field-hint">{t(MAX_REACHED)}</div>}
        </div>
        <p className="catalog-hint">{t(FIELDS_NOTE)}</p>

        <FormField
          id={reasonId}
          label={t(REASON)}
          hint={t(REASON_HINT)}
          error={format?.reason == null ? null : t(format.reason)}
        >
          {(control) => (
            <input
              {...control}
              type="text"
              value={form.reason}
              readOnly={locked}
              autoComplete="off"
              onChange={(event) => change({ ...form, reason: event.target.value })}
            />
          )}
        </FormField>

        <div className="catalog-actions catalog-actions-row">
          <SubmitButton label={submitLabel(form.skus.length)} submission={submission} onAbandon={abandonCreate} />
          {/* 在路上或结果未知时不能收起：表单内容与提交键都不动。 */}
          <button type="button" className="btn" disabled={locked} onClick={onCancel}>
            {t(CANCEL)}
          </button>
        </div>
      </form>
    </section>
  );
}
