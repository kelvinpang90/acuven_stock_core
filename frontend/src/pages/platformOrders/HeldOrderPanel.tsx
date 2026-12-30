// 待处理的平台订单上面的这张单要处理一块（docs/ADMIN_FRONTEND.md 第 2.2 节“平台订单与待处理”一行、第 4.3 节；契约 §5.10）：
// 原因与下一步、重试、继续处理、关闭三个按钮各一句说明；主按钮按标记选（没挂上 SKU 的是继续处理，另给去平台商品页）。
// 关闭先弹框；三个按钮共用一个提交键，一个在路上或结果未知时另两个都不能点，结果未知只许同键重试与重新读取订单。
// 得到回答后的一句（HeldOutcomeNotice）由订单页放在这一块上面。判断都在 api/platformOrders.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-counts-orders/ 的 PlatformOrderHeld、PlatformOrderHeldPhone 的这张单要处理，与 PlatformOrderStates
// 里重试、继续处理、关闭、不能这样处理、处理中与结果未知的几格。

import { useState } from "react";

import {
  CLOSE_DIALOG,
  HELD_OPERATIONS,
  HELD_REPLAYED,
  HELD_TITLE,
  HELD_UNKNOWN_NOTICE,
  LISTINGS_LINK,
  OPERATION_BUSY,
  OPERATION_HINTS,
  OPERATION_LABELS,
  RELOAD_ORDER,
  canStartHeld,
  heldControls,
  heldReason,
  listingsHref,
  primaryOperation,
  type HeldLink,
  type HeldOperation,
  type HeldOutcome,
  type HeldSubmission,
  type OrderSummary,
} from "../../api/platformOrders";
import { Notice } from "../../components/display";
import { ConfirmDialog, RETRY_SAME } from "../../components/form";
import { useLang } from "../../lib/lang";
import { navigateOnPlainClick } from "../catalog/SkuPage";

function Links({ links, onNavigate }: { readonly links: readonly HeldLink[]; readonly onNavigate: (to: string) => void }) {
  const { t } = useLang();
  return (
    <div className="stock-ops-link stock-ops-links">
      {links.map((link) => (
        <a key={link.href} href={link.href} onClick={navigateOnPlainClick(link.href, onNavigate)}>
          {t(link.text)}
        </a>
      ))}
    </div>
  );
}

// --- 得到回答后的一句 ---

export interface HeldOutcomeNoticeProps {
  readonly outcome: HeldOutcome;
  readonly onNavigate: (to: string) => void;
}

/** 操作的结果：成功的一句（带重放标记的另写之前已成功），或没有生效的原因；没有结果、等着重读时不显示。 */
export function HeldOutcomeNotice({ outcome, onNavigate }: HeldOutcomeNoticeProps) {
  const { t } = useLang();
  switch (outcome.kind) {
    case "none":
    case "awaiting":
      return null;
    case "rejected": {
      const { title, detail, requestId } = outcome.rejection;
      return <Notice kind="error" title={t(title)} detail={detail === null ? undefined : t(detail)} requestId={requestId} />;
    }
    case "done": {
      const { tone, title, detail, links, replayed } = outcome.notice;
      return (
        <div className="po-outcome">
          <div className={`notice notice-${tone}`} role={tone === "warning" ? "alert" : "status"}>
            <div className="notice-body">
              <div className="notice-title">{t(title)}</div>
              {detail !== null && <div>{t(detail)}</div>}
              {replayed && <div>{t(HELD_REPLAYED)}</div>}
            </div>
          </div>
          {links.length > 0 && <Links links={links} onNavigate={onNavigate} />}
        </div>
      );
    }
  }
}

// --- 这张单要处理 ---

export interface HeldOrderPanelProps {
  readonly order: OrderSummary;
  readonly held: HeldSubmission;
  /** 发出一个操作（关闭已经过了对话框）。 */
  readonly onStart: (operation: HeldOperation) => void;
  /** 结果未知：用同一提交重试原来那个操作。 */
  readonly onRetrySame: () => void;
  readonly onReload: () => void;
  readonly onNavigate: (to: string) => void;
}

export function HeldOrderPanel({ order, held, onStart, onRetrySame, onReload, onNavigate }: HeldOrderPanelProps) {
  const { t } = useLang();
  const [closing, setClosing] = useState(false);
  const reason = heldReason(order);
  const primary = primaryOperation(order.attention);
  const controls = heldControls(held);

  function click(operation: HeldOperation) {
    if (!canStartHeld(held, operation)) return;
    // 关闭先弹框；重试与继续处理不弹。
    if (operation === "close") {
      setClosing(true);
      return;
    }
    onStart(operation);
  }

  return (
    <>
      <section className="sku-section po-held">
        <div className="sku-section-head">
          <h2>{t(HELD_TITLE)}</h2>
        </div>
        <div className="notice notice-warning" role="status">
          <div className="notice-body">
            <div className="notice-title">
              {t(reason.title)}
              {reason.codes.map((code) => (
                <span key={code} className="po-code">
                  {code}
                </span>
              ))}
            </div>
            <div>{t(reason.next)}</div>
          </div>
        </div>
        <div className="po-held-actions">
          {HELD_OPERATIONS.map((operation) => (
            <div key={operation} className="po-held-action">
              <button
                type="button"
                className={operation === primary ? "btn btn-primary" : "btn"}
                disabled={controls.locked}
                onClick={() => click(operation)}
              >
                {t(controls.busy === operation ? OPERATION_BUSY : OPERATION_LABELS[operation])}
              </button>
              <div className="po-held-hint">{t(OPERATION_HINTS[operation])}</div>
            </div>
          ))}
        </div>
        {controls.unknown !== null && (
          <>
            <Notice
              kind="warning"
              title={t(HELD_UNKNOWN_NOTICE.title)}
              detail={t(HELD_UNKNOWN_NOTICE.detail)}
              requestId={held.submission.last?.requestId ?? null}
            />
            <div className="po-held-unknown">
              <button type="button" className="btn btn-primary" onClick={onRetrySame}>
                {t(RETRY_SAME)}
              </button>
              <button type="button" className="btn" onClick={onReload}>
                {t(RELOAD_ORDER)}
              </button>
            </div>
          </>
        )}
        <ConfirmDialog
          open={closing}
          title={t(CLOSE_DIALOG.title)}
          body={<p>{t(CLOSE_DIALOG.body)}</p>}
          confirmLabel={t(CLOSE_DIALOG.go)}
          cancelLabel={t(CLOSE_DIALOG.keep)}
          onConfirm={() => {
            setClosing(false);
            if (canStartHeld(held, "close")) onStart("close");
          }}
          onCancel={() => setClosing(false)}
        />
      </section>
      {reason.listingsLink && <Links links={[{ text: LISTINGS_LINK, href: listingsHref() }]} onNavigate={onNavigate} />}
    </>
  );
}
