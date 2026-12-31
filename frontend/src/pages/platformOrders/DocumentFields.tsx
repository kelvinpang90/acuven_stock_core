// 取消、交运与退货验收的字段（docs/ADMIN_FRONTEND.md 第 2.4 节；契约 §5.10 的引用格式与后台的人工操作）：取消先选订单现在
// 还没扣库存还是已扣库存；还没扣库存的选整张单或只取消几件（每行平台行 ID 与累计已取消）；已扣库存的填退款 ID，每行这次取消
// 与累计已取消。交运填包裹 ID，每行这个包裹里的件数；退货验收填退货 ID，每行还能卖与不能卖的件数。三种都是 1 到 100 行。
// 平台没有给 ID 只在这个平台是人工模式、且这一格有单据 ID 时显示，勾了就锁住并清空单据 ID。
// 人工登记页（RegisterPage）用它，登记下一步（RegisterNextPage，CORE-TASK-180：订单现在不问、各行由页面给）与 CORE-TASK-164
// 用同一套字段；改正页（EventCorrectionPage，CORE-TASK-186）另给几项可选的：平台行 ID 下面的一句、行上面的提示与一句、
// 加一行的做法，不给时两页的样子与行为不变。草稿、检查与正文都在 api/manualEvents.ts，
// 这里只接线。外观照 docs/design/admin-counts-orders/ 的 RegisterForms 里取消两格、交运与退货验收；样式在 styles.css。

import { useId, type ReactNode } from "react";

import {
  LINES_MAX,
  addDocLine,
  docLineErrorsAt,
  hasDocLines,
  hasDocumentId,
  noPlatformIdAllowed,
  removeDocLine,
  updateDocLine,
  withCancelScope,
  withCancelStage,
  withNoPlatformId,
  type CancelScope,
  type CancelStage,
  type DocLine,
  type DocumentAction,
  type DocumentDraft,
  type DocumentErrors,
} from "../../api/manualEvents";
import { FormField } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";

export const CANCEL_STAGE_LEGEND: Text = { zh: "订单现在", en: "The order now" };
export const CANCEL_STAGES: Readonly<Record<CancelStage, { readonly name: Text; readonly hint: Text }>> = {
  notDeducted: {
    name: { zh: "还没扣库存", en: "Stock not deducted" },
    hint: { zh: "没付款，或在待处理", en: "Unpaid or held" },
  },
  deducted: {
    name: { zh: "已扣库存，还没寄", en: "Stock deducted, not sent" },
    hint: { zh: "要退款，货放回账面", en: "Refunded, units go back to stock" },
  },
};
export const CANCEL_SCOPE_LEGEND: Text = { zh: "取消多少", en: "How much is cancelled" };
export const CANCEL_SCOPES: Readonly<Record<CancelScope, Text>> = {
  whole: { zh: "整张单", en: "Whole order" },
  some: { zh: "只取消几件", en: "Some units" },
};
export const DOCUMENT_ID_LABELS: Readonly<Record<DocumentAction, Text>> = {
  cancelled: { zh: "退款 ID", en: "Refund ID" },
  shipped: { zh: "包裹 ID", en: "Package ID" },
  return_received: { zh: "退货 ID", en: "Return ID" },
};
export const NO_PLATFORM_ID: Text = { zh: "平台没有给 ID", en: "The platform gave no ID" };
export const LINE_ID: Text = { zh: "平台行 ID", en: "Platform line ID" };
export const CANCEL_QUANTITY: Text = { zh: "这次取消", en: "Cancelled this time" };
export const CANCELLED_TOTAL: Text = { zh: "这一行累计已取消", en: "Total cancelled on this line" };
export const PACKAGE_QUANTITY: Text = { zh: "这个包裹里的件数", en: "Units in this package" };
export const SELLABLE: Text = { zh: "还能卖的件数", en: "Sellable units" };
export const UNSELLABLE: Text = { zh: "不能卖的件数", en: "Unsellable units" };

const STAGE_ORDER: readonly CancelStage[] = ["notDeducted", "deducted"];
const SCOPE_ORDER: readonly CancelScope[] = ["whole", "some"];
const HINTS: Readonly<Record<"cancelSome" | "cancelDeducted" | "shipped" | "return_received", Text>> = {
  cancelSome: {
    zh: "累计已取消照卖家后台填，最少 1 件。",
    en: "Copy the total cancelled from the seller center. At least 1.",
  },
  cancelDeducted: {
    zh: "累计已取消照卖家后台填，含这次。",
    en: "Copy the total cancelled from the seller center. It includes this time.",
  },
  shipped: { zh: "一个包裹登记一次。", en: "Enter one package at a time." },
  return_received: {
    zh: "货收到、点过之后才登记；两个件数不能都是 0。",
    en: "Enter it only after the units arrive and are counted. The two quantities cannot both be 0.",
  },
};
const REMOVE: Text = { zh: "移除", en: "Remove" };
const ADD_LINE: Text = { zh: "加一行", en: "Add row" };

function rowTitle(n: number): Text {
  return { zh: `第 ${String(n)} 行`, en: `Row ${String(n)}` };
}

type DocChange = (change: (doc: DocumentDraft) => DocumentDraft) => void;

// --- 订单现在、取消多少：每项一张可点的卡片 ---

interface ChoiceProps<T extends string> {
  readonly legend: Text;
  readonly order: readonly T[];
  readonly value: T;
  readonly name: (value: T) => Text;
  readonly hint?: ((value: T) => Text) | undefined;
  readonly onPick: (value: T) => void;
}

function Choice<T extends string>({ legend, order, value, name, hint, onPick }: ChoiceProps<T>) {
  const { t } = useLang();
  const id = useId();
  return (
    <fieldset className="register-actions">
      <legend>{t(legend)}</legend>
      <div className="register-choice-grid">
        {order.map((option) => {
          const checked = option === value;
          return (
            <label key={option} className={checked ? "register-action register-action-checked" : "register-action"}>
              <input type="radio" name={`${id}-choice`} value={option} checked={checked} onChange={() => onPick(option)} />
              <span>
                <b className="register-action-name">{t(name(option))}</b>
                {hint !== undefined && <span className="register-action-hint">{t(hint(option))}</span>}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

// --- 一行 ---

interface LineProps {
  readonly action: DocumentAction;
  readonly doc: DocumentDraft;
  readonly line: DocLine;
  readonly index: number;
  readonly errors: DocumentErrors | null;
  readonly onChange: DocChange;
  readonly lineHint?: ((lineId: string) => Text | null) | undefined;
}

type CountKey = "quantity" | "cancelledTotal" | "sellable" | "unsellable";

/** 这个动作每行填的件数格子，照视觉稿的顺序。 */
function countFields(action: DocumentAction, doc: DocumentDraft): readonly { readonly key: CountKey; readonly label: Text }[] {
  if (action === "shipped") return [{ key: "quantity", label: PACKAGE_QUANTITY }];
  if (action === "return_received") {
    return [
      { key: "sellable", label: SELLABLE },
      { key: "unsellable", label: UNSELLABLE },
    ];
  }
  if (doc.cancelStage === "notDeducted") return [{ key: "cancelledTotal", label: CANCELLED_TOTAL }];
  return [
    { key: "quantity", label: CANCEL_QUANTITY },
    { key: "cancelledTotal", label: CANCELLED_TOTAL },
  ];
}

function countPatch(key: CountKey, value: string): Partial<Omit<DocLine, "key">> {
  switch (key) {
    case "quantity":
      return { quantity: value };
    case "cancelledTotal":
      return { cancelledTotal: value };
    case "sellable":
      return { sellable: value };
    case "unsellable":
      return { unsellable: value };
  }
}

function DocLineCard({ action, doc, line, index, errors, onChange, lineHint }: LineProps) {
  const { t } = useLang();
  const id = useId();
  const e = docLineErrorsAt(errors, index);
  const shown = (text: Text | null) => (text === null ? null : t(text));
  const fields = countFields(action, doc);
  const hint = lineHint === undefined ? null : shown(lineHint(line.lineId));
  const change = (patch: Partial<Omit<DocLine, "key">>) => onChange((current) => updateDocLine(current, line.key, patch));
  return (
    <li className="register-line">
      <div className="register-line-head">
        <b>{t(rowTitle(index + 1))}</b>
        <button
          type="button"
          className="btn-link"
          disabled={doc.lines.length <= 1}
          onClick={() => onChange((current) => removeDocLine(current, line.key))}
        >
          {t(REMOVE)}
        </button>
      </div>
      <div className={fields.length === 1 ? "register-doc-grid" : "register-doc-grid register-doc-grid-3"}>
        <FormField id={`${id}-line`} label={t(LINE_ID)} hint={hint} error={shown(e.lineId)}>
          {(control) => (
            <input
              {...control}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={line.lineId}
              onChange={(event) => change({ lineId: event.target.value })}
            />
          )}
        </FormField>
        {fields.map((field) => (
          <FormField key={field.key} id={`${id}-${field.key}`} label={t(field.label)} error={shown(e[field.key])}>
            {(control) => (
              <input
                {...control}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={line[field.key]}
                onChange={(event) => change(countPatch(field.key, event.target.value))}
              />
            )}
          </FormField>
        ))}
      </div>
    </li>
  );
}

// --- 字段 ---

export interface DocumentFieldsProps {
  readonly action: DocumentAction;
  readonly doc: DocumentDraft;
  /** 点过下一步之后的错误（含 422 标在格子上的那一处）；没点过为 null。 */
  readonly errors: DocumentErrors | null;
  /** 这个平台是人工模式（GET pools 的 connection_mode 为 manual）：才显示平台没有给 ID。 */
  readonly manualMode: boolean;
  /** 平台上的发生时间那一格（页面给），放在单据 ID 旁边。 */
  readonly timeField: ReactNode;
  readonly onChange: DocChange;
  /** 从订单详情进来（CORE-TASK-180）：订单现在按阶段定好，不问。 */
  readonly stageFixed?: boolean | undefined;
  /** 从订单详情进来：各行由页面给（带出的行，只填件数），换掉这里的行卡片、提示与加一行。 */
  readonly lines?: ReactNode;
  /** 改正页（CORE-TASK-186）：每行平台行 ID 下面的一句（SKU、买了几件与已取消几件，或订单里没有这一行）；不给时没有。 */
  readonly lineHint?: ((lineId: string) => Text | null) | undefined;
  /** 改正页：换掉行上面的提示（null 不写）；不给时照动作写。 */
  readonly linesHint?: Text | null | undefined;
  /** 改正页：行上面的一句（例如 422 标在各行上面的）；不给时没有。 */
  readonly linesNotice?: ReactNode;
  /** 改正页：加一行的做法；不给时用 addDocLine。 */
  readonly onAddLine?: ((doc: DocumentDraft) => DocumentDraft) | undefined;
}

export function DocumentFields({
  action,
  doc,
  errors,
  manualMode,
  timeField,
  onChange,
  stageFixed = false,
  lines,
  lineHint,
  linesHint,
  linesNotice,
  onAddLine,
}: DocumentFieldsProps) {
  const { t } = useLang();
  const id = useId();
  const withId = hasDocumentId(action, doc);
  const allowed = noPlatformIdAllowed(action, doc, manualMode);
  const locked = allowed && doc.noPlatformId;
  const shown = (text: Text | null | undefined) => (text == null ? null : t(text));
  const noIdError = shown(errors?.noPlatformId);
  const noIdErrorId = `${id}-noid-error`;
  const actionHint =
    action === "cancelled"
      ? doc.cancelStage === "deducted"
        ? HINTS.cancelDeducted
        : doc.cancelScope === "some"
          ? HINTS.cancelSome
          : null
      : HINTS[action];
  const hint = linesHint === undefined ? actionHint : linesHint;

  return (
    <>
      {action === "cancelled" && !stageFixed && (
        <Choice
          legend={CANCEL_STAGE_LEGEND}
          order={STAGE_ORDER}
          value={doc.cancelStage}
          name={(stage) => CANCEL_STAGES[stage].name}
          hint={(stage) => CANCEL_STAGES[stage].hint}
          onPick={(stage) => onChange((current) => withCancelStage(current, stage))}
        />
      )}
      {action === "cancelled" && doc.cancelStage === "notDeducted" && (
        <Choice
          legend={CANCEL_SCOPE_LEGEND}
          order={SCOPE_ORDER}
          value={doc.cancelScope}
          name={(scope) => CANCEL_SCOPES[scope]}
          onPick={(scope) => onChange((current) => withCancelScope(current, scope))}
        />
      )}
      {withId ? (
        <div className="register-doc-head">
          <FormField id={`${id}-doc`} label={t(DOCUMENT_ID_LABELS[action])} error={shown(errors?.documentId)}>
            {(control) => (
              <input
                {...control}
                type="text"
                autoComplete="off"
                spellCheck={false}
                readOnly={locked}
                value={locked ? "" : doc.documentId}
                onChange={(event) => {
                  const documentId = event.target.value;
                  onChange((current) => ({ ...current, documentId }));
                }}
              />
            )}
          </FormField>
          {timeField}
        </div>
      ) : (
        <div className="register-time">{timeField}</div>
      )}
      {allowed && (
        <div className="register-check-field">
          <label className="register-check">
            <input
              type="checkbox"
              checked={doc.noPlatformId}
              aria-invalid={noIdError === null ? undefined : true}
              aria-describedby={noIdError === null ? undefined : noIdErrorId}
              onChange={(event) => {
                const checked = event.target.checked;
                onChange((current) => withNoPlatformId(current, checked));
              }}
            />
            <span>{t(NO_PLATFORM_ID)}</span>
          </label>
          {noIdError !== null && (
            <div id={noIdErrorId} className="field-error">
              {noIdError}
            </div>
          )}
        </div>
      )}
      {hasDocLines(action, doc) && lines !== undefined && lines}
      {hasDocLines(action, doc) && lines === undefined && (
        <>
          {hint !== null && <p className="po-hint">{t(hint)}</p>}
          {linesNotice}
          <ul className="register-lines">
            {doc.lines.map((line, index) => (
              <DocLineCard
                key={line.key}
                action={action}
                doc={doc}
                line={line}
                index={index}
                errors={errors}
                onChange={onChange}
                lineHint={lineHint}
              />
            ))}
          </ul>
          <div>
            <button
              type="button"
              className="btn"
              disabled={doc.lines.length >= LINES_MAX}
              onClick={() => onChange(onAddLine ?? addDocLine)}
            >
              {t(ADD_LINE)}
            </button>
          </div>
        </>
      )}
    </>
  );
}
