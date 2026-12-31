// 从平台读规格的一行（docs/ADMIN_FRONTEND.md 0.11 第 2.6 节；CORE-TASK-187）：名称、两个 ID、现在的挂载情况，没挂上与已解除、
// 两个 ID 都收得了的行另有 SKU 输入（SkuPicker）与“挂上”。一行一次提交，各行互不影响；在路上或结果未知时 SKU 只读，
// 结果未知只给“用同一提交重试”与“看有没有挂上”。判断与文字都在 api/platformModels.ts，这里只接线。桌面是表格的一行，
// 手机由 styles.css 的媒体查询排成卡片。外观照 docs/design/admin-amend-models-ops/ 的 PlatformModels、PlatformModelsPhone
// 与 PlatformModelsStates 里一行的几种状态。

import { useId } from "react";

import {
  CHECK_LINKED,
  CHECKING,
  GO_TO_LISTINGS,
  ID_NOT_ACCEPTED,
  LINKED,
  NOT_LINKED,
  NOT_SEEN,
  READ_AGAIN,
  SET_QUOTA,
  UNKNOWN_ROW,
  UNLINKED,
  VIEW_TAKEN,
  canLinkRow,
  idsAccepted,
  linkedListingsHref,
  linkedNote,
  modelLine,
  mountOf,
  nameShown,
  quotaHref,
  rowButton,
  rowPending,
  rowResultView,
  rowSkuText,
  rowUnknown,
  skuTakenRowHref,
  wasLinkedText,
  type CodesView,
  type ModelRow,
  type RowDraft,
  type RowLink,
} from "../../api/platformModels";
import { requestRelogin } from "../../api/session";
import { requestIdText } from "../../components/display";
import { RETRY_SAME, SkuPicker, type PickedSku } from "../../components/form";
import { useLang, type Text } from "../../lib/lang";
import { navigateOnPlainClick } from "../catalog/SkuPage";

interface MountProps {
  readonly row: ModelRow;
  readonly codes: CodesView;
  readonly extraCodes: Readonly<Record<string, string>>;
  readonly onNavigate: (to: string) => void;
}

/** “现在”一栏：没挂上、已挂上（编码链到配额页）、已解除（以前挂在哪个 SKU）；认不出的 status 照原文。 */
function MountText({ row, codes, extraCodes, onNavigate }: MountProps) {
  const { t } = useLang();
  const mount = mountOf(row);
  switch (mount.kind) {
    case "notLinked":
      return <span className="badge badge-warning">{t(NOT_LINKED)}</span>;
    case "linked": {
      const href = quotaHref(mount.skuId);
      return (
        <>
          <span className="badge badge-success">{t(LINKED)}</span>
          <div className="pm-sku">
            <a href={href} onClick={navigateOnPlainClick(href, onNavigate)}>
              {rowSkuText(codes, extraCodes, mount.skuId)}
            </a>
          </div>
        </>
      );
    }
    case "unlinked":
      return (
        <>
          <span className="pm-muted">{t(UNLINKED)}</span>
          <div className="pm-sub">{t(wasLinkedText(rowSkuText(codes, extraCodes, mount.skuId)))}</div>
        </>
      );
    case "other":
      return <span className="pm-muted">{mount.status}</span>;
  }
}

function RequestLine({ requestId }: { readonly requestId: string | null }) {
  const { t } = useLang();
  if (requestId === null) return null;
  return <div className="pm-row-request">{t(requestIdText(requestId))}</div>;
}

export interface PlatformModelRowProps {
  readonly row: ModelRow;
  readonly channelId: string;
  readonly codes: CodesView;
  /** 刚挂上的 SKU 的编码（sku_id → 编码）。 */
  readonly extraCodes: Readonly<Record<string, string>>;
  /** 这个入口的平台名。 */
  readonly platform: Text;
  readonly draft: RowDraft;
  /** 这一行还没点过“挂上”为 undefined。 */
  readonly link: RowLink | undefined;
  /** 入口已停用：各行都不能再挂。 */
  readonly stopped: boolean;
  /** 能不能重新读取（有行在路上或结果未知时不能）。 */
  readonly canReadAgain: boolean;
  readonly onSkuChange: (value: string) => void;
  readonly onPick: (sku: PickedSku | null) => void;
  /** 点了“挂上”或“用同一提交重试”。 */
  readonly onLink: () => void;
  readonly onCheck: () => void;
  readonly onReadAgain: () => void;
  readonly onNavigate: (to: string) => void;
}

export function PlatformModelRow(props: PlatformModelRowProps) {
  const { row, codes, extraCodes, onNavigate } = props;
  const { t } = useLang();
  return (
    <tr className="pm-row">
      <th scope="row" className="pm-cell-name">
        <b className="pm-name">{nameShown(row.name)}</b>
      </th>
      <td className="pm-cell-ids">
        <span className="sku-id">{row.itemId}</span>
        <div className="pm-sub sku-id">{t(modelLine(row.modelId))}</div>
      </td>
      <td className="pm-now">
        <MountText row={row} codes={codes} extraCodes={extraCodes} onNavigate={onNavigate} />
      </td>
      <RowAction {...props} />
    </tr>
  );
}

/** 后两栏：格式收不了写挂不上；已挂上给去分配额与去平台商品页；能挂的给 SKU 与挂上，结果未知与被拒照各自的写法。 */
function RowAction({
  row,
  channelId,
  platform,
  draft,
  link,
  stopped,
  canReadAgain,
  onSkuChange,
  onPick,
  onLink,
  onCheck,
  onReadAgain,
  onNavigate,
}: PlatformModelRowProps) {
  const { t } = useLang();
  const skuId = useId();
  if (!idsAccepted(row)) {
    return (
      <td colSpan={2} className="pm-cell-wide">
        <div className="pm-id-error">{t(ID_NOT_ACCEPTED)}</div>
      </td>
    );
  }
  const mount = mountOf(row);
  if (mount.kind === "linked") {
    const quota = quotaHref(mount.skuId);
    const listings = linkedListingsHref(channelId, mount.skuId);
    const note = link === undefined ? null : linkedNote(link.result);
    return (
      <td colSpan={2} className="pm-cell-wide">
        <div className="pm-links">
          <a href={quota} onClick={navigateOnPlainClick(quota, onNavigate)}>
            {t(SET_QUOTA)}
          </a>
          <a href={listings} onClick={navigateOnPlainClick(listings, onNavigate)}>
            {t(GO_TO_LISTINGS)}
          </a>
        </div>
        {note !== null && <div className="pm-row-note">{t(note)}</div>}
      </td>
    );
  }
  if (!canLinkRow(row)) return <td colSpan={2} className="pm-cell-wide" />;

  // 结果未知只锁这一行：同键重试或看有没有挂上，没有放弃。
  if (link !== undefined && rowUnknown(link)) {
    const check = link.check;
    const checking = check.kind === "checking";
    return (
      <td colSpan={2} className="pm-cell-wide">
        <div className="pm-row-error" role="alert">
          {t(UNKNOWN_ROW)}
        </div>
        <RequestLine requestId={link.submission.last?.requestId ?? null} />
        {check.kind === "notSeen" && (
          <div className="pm-row-note" role="status">
            {t(NOT_SEEN)}
          </div>
        )}
        {check.kind === "failed" && (
          <div className="pm-row-error" role="alert">
            {t(check.text)}
            <RequestLine requestId={check.requestId} />
          </div>
        )}
        <div className="pm-row-actions">
          <button type="button" className="btn" disabled={checking} onClick={onLink}>
            {t(RETRY_SAME)}
          </button>
          <button type="button" className="btn" disabled={checking} onClick={onCheck}>
            {t(checking ? CHECKING : CHECK_LINKED)}
          </button>
        </div>
      </td>
    );
  }

  const view = link === undefined ? null : rowResultView(link.result, platform);
  // LISTING_ALREADY_LINKED：没有挂上，这个规格已经挂着；给重新读取。
  if (view?.action === "readAgain") {
    return (
      <td colSpan={2} className="pm-cell-wide">
        <div className="pm-row-error" role="alert">
          {t(view.text)}
        </div>
        <RequestLine requestId={view.requestId} />
        <div className="pm-row-actions">
          <button type="button" className="btn" disabled={!canReadAgain} onClick={onReadAgain}>
            {t(READ_AGAIN)}
          </button>
        </div>
      </td>
    );
  }

  const button = rowButton(link, stopped);
  const takenHref = link?.result.kind === "skuTaken" ? skuTakenRowHref(channelId, link.result.skuId) : null;
  return (
    <>
      <td className="pm-cell-sku">
        <SkuPicker
          id={skuId}
          value={draft.skuCode}
          lookupOnMount={draft.skuCode !== ""}
          readOnly={rowPending(link)}
          error={view?.place === "sku" ? t(view.text) : null}
          onChange={onSkuChange}
          onPick={onPick}
          onSession={(detail) => {
            if (detail === "not_authenticated") requestRelogin();
          }}
        />
        {view?.place === "sku" && <RequestLine requestId={view.requestId} />}
        {view?.place === "row" && (
          <div className="pm-row-error" role="alert">
            <div>{t(view.text)}</div>
            {view.detail !== null && <div>{t(view.detail)}</div>}
            <RequestLine requestId={view.requestId} />
          </div>
        )}
        {takenHref !== null && (
          <div className="pm-links pm-row-links">
            <a href={takenHref} onClick={navigateOnPlainClick(takenHref, onNavigate)}>
              {t(VIEW_TAKEN)}
            </a>
          </div>
        )}
      </td>
      <td className="pm-cell-act">
        <button type="button" className="btn pm-link-btn" disabled={button.disabled} onClick={onLink}>
          {t(button.label)}
        </button>
      </td>
    </>
  );
}
