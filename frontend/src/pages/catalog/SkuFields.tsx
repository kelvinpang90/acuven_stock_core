// SKU 的四个字段：编码、名称、条码、参考价（币种与金额两格）。SKU 页（CORE-TASK-135）与新建商品、加一个 SKU（CORE-TASK-173）共用。
// 格式检查与换算在 api/catalog.ts；这里只画输入框、提示、错误与冲突重读后的标记。外观照 docs/design/admin-catalog/ 的
// Sku、SkuPhone、EditStates、ProductNew、ProductNewPhone；样式在 styles.css。

import { useId } from "react";

import type { FieldKey, SkuForm } from "../../api/catalog";
import { FormField } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";

export const SKU_CODE_LABEL: Text = { zh: "SKU 编码", en: "SKU code" };
export const NAME_LABEL: Text = { zh: "名称", en: "Name" };
export const BARCODE_LABEL: Text = { zh: "条码", en: "Barcode" };
const PRICE_LABEL: Text = { zh: "参考价", en: "Reference price" };
const CURRENCY_LABEL: Text = { zh: "币种", en: "Currency" };
const AMOUNT_LABEL: Text = { zh: "金额", en: "Amount" };

const HINTS: Readonly<Record<FieldKey, Text>> = {
  skuCode: {
    zh: "改了编码，旧编码仍归这个 SKU，不能给别的 SKU。平台上的 SKU 编码不会跟着改。",
    en: "If you change it, the old code stays with this SKU and no other SKU can use it. SKU codes on the platforms do not change.",
  },
  name: { zh: "名称用英文，1 到 200 个字符。", en: "In English, 1 to 200 characters." },
  barcode: { zh: "可以清空。", en: "You can clear this." },
  price: { zh: "金额清空就是不填参考价。", en: "Clear the amount to remove the price." },
};

/** 字段下面的错误；参考价分币种与金额。 */
export interface SkuFieldErrors {
  readonly skuCode: Text | null;
  readonly name: Text | null;
  readonly barcode: Text | null;
  readonly currency: Text | null;
  readonly amount: Text | null;
}

export type SkuFieldValues = Pick<SkuForm, "skuCode" | "name" | "barcode" | "currency" | "amount">;

export interface SkuFieldsProps<T extends SkuFieldValues> {
  readonly values: T;
  readonly errors: SkuFieldErrors;
  /** 冲突重读后字段旁边的“刚被改成…”“原来…”。 */
  readonly marks?: Partial<Record<FieldKey, Text>> | undefined;
  /** 字段下面的说明（SKU 页给，新建时不给）。 */
  readonly hints?: boolean | undefined;
  /** 四格排成一行（新建商品里的每个 SKU）；不给时两列。手机上都是一列。 */
  readonly wide?: boolean | undefined;
  readonly readOnly: boolean;
  readonly onChange: (values: T) => void;
}

function Mark({ text }: { readonly text: Text | undefined }) {
  const { t } = useLang();
  if (text === undefined) return null;
  return (
    <div className="sku-field-mark">
      <span className="badge badge-warning">{t(text)}</span>
    </div>
  );
}

export function SkuFields<T extends SkuFieldValues>({
  values,
  errors,
  marks,
  hints,
  wide,
  readOnly,
  onChange,
}: SkuFieldsProps<T>) {
  const { t } = useLang();
  const baseId = useId();
  const hint = (key: FieldKey) => (hints === true ? t(HINTS[key]) : null);
  const priceId = `${baseId}-price`;
  const priceError = errors.currency ?? errors.amount;
  const priceHintId = `${priceId}-hint`;
  const priceErrorId = `${priceId}-error`;
  const priceDescribed = [hints === true ? priceHintId : null, priceError !== null ? priceErrorId : null]
    .filter((x) => x !== null)
    .join(" ");

  function text(key: "skuCode" | "name" | "barcode", label: Text) {
    const error = errors[key];
    return (
      <div>
        <FormField id={`${baseId}-${key}`} label={t(label)} hint={hint(key)} error={error === null ? null : t(error)}>
          {(control) => (
            <input
              {...control}
              type="text"
              value={values[key]}
              readOnly={readOnly}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => onChange({ ...values, [key]: event.target.value })}
            />
          )}
        </FormField>
        <Mark text={marks?.[key]} />
      </div>
    );
  }

  return (
    <div className={wide === true ? "sku-fields sku-fields-wide" : "sku-fields"}>
      {text("skuCode", SKU_CODE_LABEL)}
      {text("name", NAME_LABEL)}
      {text("barcode", BARCODE_LABEL)}
      <div>
        <div className="field" role="group" aria-labelledby={`${priceId}-label`}>
          <div id={`${priceId}-label`} className="field-label">
            {t(PRICE_LABEL)}
          </div>
          <div className="price-row">
            <label htmlFor={`${priceId}-currency`} className="visually-hidden">
              {t(CURRENCY_LABEL)}
            </label>
            <input
              id={`${priceId}-currency`}
              className="price-currency"
              type="text"
              value={values.currency}
              readOnly={readOnly}
              autoComplete="off"
              spellCheck={false}
              maxLength={3}
              aria-invalid={errors.currency !== null ? true : undefined}
              aria-describedby={priceDescribed === "" ? undefined : priceDescribed}
              onChange={(event) => onChange({ ...values, currency: event.target.value })}
            />
            <label htmlFor={`${priceId}-amount`} className="visually-hidden">
              {t(AMOUNT_LABEL)}
            </label>
            <input
              id={`${priceId}-amount`}
              className="price-amount"
              type="text"
              inputMode="decimal"
              value={values.amount}
              readOnly={readOnly}
              autoComplete="off"
              aria-invalid={errors.amount !== null ? true : undefined}
              aria-describedby={priceDescribed === "" ? undefined : priceDescribed}
              onChange={(event) => onChange({ ...values, amount: event.target.value })}
            />
          </div>
          {hints === true && (
            <div id={priceHintId} className="field-hint">
              {t(HINTS.price)}
            </div>
          )}
          {priceError !== null && (
            <div id={priceErrorId} className="field-error">
              {t(priceError)}
            </div>
          )}
        </div>
        <Mark text={marks?.price} />
      </div>
    </div>
  );
}
