// 审计记录的标签栏（docs/ADMIN_FRONTEND.md 第 2.1、2.2、2.7、2.8 节“审计”一行）：流水、目录变更与配额变更（后两个由 CORE-TASK-146
// 加）、平台运营日志（CORE-TASK-166 加）、登录记录（CORE-TASK-189 加）。外观照 docs/design/admin-stock-ops/ 的 Ledger、LedgerPhone，
// docs/design/admin-platforms/ 的 CatalogChanges、AllocationChanges，docs/design/admin-amend-models-ops/ 的 PlatformOps 与
// docs/design/admin-login-records/ 的 LoginRecords、LoginRecordsPhone；样式在 styles.css。
// 窄屏上一行放不下时标签条自己横向滚动，打开时把当前标签滚进可见范围（api/loginAttempts.ts 的 tabScrollLeft）：只改标签条的
// scrollLeft，不用 scrollIntoView，整页不跟着滚。

import { useLayoutEffect, useRef, type MouseEvent } from "react";

import { tabScrollLeft } from "../../api/loginAttempts";
import { isPlainClick } from "../../api/stock";
import { useLang, type Text } from "../../lib/lang";
import { pathFor, type PageName } from "../../lib/router";

export const AUDIT_TITLE: Text = { zh: "审计记录", en: "Audit log" };

const TABS: readonly { readonly page: PageName; readonly label: Text }[] = [
  { page: "auditLedger", label: { zh: "流水", en: "Ledger" } },
  { page: "auditCatalogChanges", label: { zh: "目录变更", en: "Catalog changes" } },
  { page: "auditAllocationChanges", label: { zh: "配额变更", en: "Quota changes" } },
  { page: "auditPlatformOps", label: { zh: "平台运营日志", en: "Platform operations log" } },
  { page: "auditLogins", label: { zh: "登录记录", en: "Sign-ins" } },
];

// 当前标签两边再多露出的宽度：同手机上标签条的左右内边距（styles.css）。
const TAB_MARGIN = 8;

export interface AuditTabsProps {
  readonly current: PageName;
  readonly onNavigate: (to: string) => void;
}

export function AuditTabs({ current, onNavigate }: AuditTabsProps) {
  const { t, lang } = useLang();
  const navRef = useRef<HTMLElement>(null);
  const currentRef = useRef<HTMLAnchorElement>(null);

  // 打开时（与换了语言、标签变宽变窄时）把当前标签滚进可见范围；放得下时不动。
  useLayoutEffect(() => {
    const nav = navRef.current;
    const tab = currentRef.current;
    if (nav === null || tab === null) return;
    const navRect = nav.getBoundingClientRect();
    const tabRect = tab.getBoundingClientRect();
    const start = tabRect.left - navRect.left - nav.clientLeft + nav.scrollLeft;
    const next = tabScrollLeft(
      { scrollLeft: nav.scrollLeft, clientWidth: nav.clientWidth, scrollWidth: nav.scrollWidth },
      { start, end: start + tabRect.width },
      TAB_MARGIN,
    );
    if (next !== nav.scrollLeft) nav.scrollLeft = next;
  }, [current, lang]);

  return (
    <nav ref={navRef} className="audit-tabs" aria-label={t(AUDIT_TITLE)}>
      {TABS.map((tab) => {
        const href = pathFor(tab.page);
        const isCurrent = tab.page === current;
        return (
          <a
            key={tab.page}
            ref={isCurrent ? currentRef : undefined}
            className="audit-tab"
            href={href}
            aria-current={isCurrent ? "page" : undefined}
            onClick={(event: MouseEvent<HTMLAnchorElement>) => {
              if (!isPlainClick(event)) return;
              event.preventDefault();
              onNavigate(href);
            }}
          >
            {t(tab.label)}
          </a>
        );
      })}
    </nav>
  );
}
