// 审计记录的标签栏（docs/ADMIN_FRONTEND.md 第 2.1、2.2、2.7 节“审计”一行）：流水、目录变更与配额变更（后两个由 CORE-TASK-146
// 加）、平台运营日志（CORE-TASK-166 加）。外观照 docs/design/admin-stock-ops/ 的 Ledger、LedgerPhone，docs/design/admin-platforms/
// 的 CatalogChanges、AllocationChanges 与 docs/design/admin-amend-models-ops/ 的 PlatformOps；样式在 styles.css。

import type { MouseEvent } from "react";

import { isPlainClick } from "../../api/stock";
import { useLang, type Text } from "../../lib/lang";
import { pathFor, type PageName } from "../../lib/router";

export const AUDIT_TITLE: Text = { zh: "审计记录", en: "Audit log" };

const TABS: readonly { readonly page: PageName; readonly label: Text }[] = [
  { page: "auditLedger", label: { zh: "流水", en: "Ledger" } },
  { page: "auditCatalogChanges", label: { zh: "目录变更", en: "Catalog changes" } },
  { page: "auditAllocationChanges", label: { zh: "配额变更", en: "Quota changes" } },
  { page: "auditPlatformOps", label: { zh: "平台运营日志", en: "Platform operations log" } },
];

export interface AuditTabsProps {
  readonly current: PageName;
  readonly onNavigate: (to: string) => void;
}

export function AuditTabs({ current, onNavigate }: AuditTabsProps) {
  const { t } = useLang();
  return (
    <nav className="audit-tabs" aria-label={t(AUDIT_TITLE)}>
      {TABS.map((tab) => {
        const href = pathFor(tab.page);
        return (
          <a
            key={tab.page}
            className="audit-tab"
            href={href}
            aria-current={tab.page === current ? "page" : undefined}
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
