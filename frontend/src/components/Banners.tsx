// 页面顶上的横条（docs/ADMIN_FRONTEND.md 0.10 第 2.1 节横幅区）：有未确认的告警、哪个平台的人工核对已逾期、自动写平台已暂停，
// 每条右边一个去处理的链接（站内跳转，不开新窗口）。由 App 传给 Layout 的 banners，用 Layout 的 Banner。
// App 按 api/banners.ts 的 bannerReadKey 给 key：切换页面就换一份（读一次），只换查询串不换；不轮询。
// 三条各读各的：读失败的那一条不显示，迟到的回答丢掉；指向这一页的那一条不读也不显示。没有要提醒的什么也不画
// （styles.css 里空的横幅区不占地方）。判断都在 api/banners.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-platforms/ 的 AlertStates 里别的页面顶上的横条。

import { useEffect, useRef, useState } from "react";

import {
  NO_BANNERS,
  bannerArrived,
  bannerItems,
  bannerReads,
  fetchHasUnackedAlerts,
  fetchOverdueChannels,
  fetchPaused,
  type BannerValues,
  type BannersState,
} from "../api/banners";
import { useLang } from "../lib/lang";
import type { PageName } from "../lib/router";
import { Banner } from "./Layout";

export interface BannersProps {
  /** 当前页面（路由的页面名）：指向它的那一条不读也不显示。 */
  readonly page: PageName;
  readonly onNavigate: (to: string) => void;
}

export function Banners({ page, onNavigate }: BannersProps) {
  const { t } = useLang();
  const [state, setState] = useState<BannersState>(NO_BANNERS);
  const seq = useRef(0);

  useEffect(() => {
    seq.current += 1;
    const mine = seq.current;
    const reads = bannerReads(page);
    function put(part: Partial<BannerValues>) {
      // 卸载或重读之后才到的回答丢掉。
      const latest = seq.current;
      setState((current) => bannerArrived(current, mine, latest, part));
    }
    if (reads.alerts) void fetchHasUnackedAlerts().then((alerts) => put({ alerts }));
    if (reads.manualCheck) void fetchOverdueChannels().then((overdue) => put({ overdue }));
    if (reads.writePause) void fetchPaused().then((paused) => put({ paused }));
    return () => {
      seq.current += 1;
    };
  }, [page]);

  const items = bannerItems(state, page);
  if (items.length === 0) return null;
  return (
    <>
      {items.map((item) => (
        <Banner
          key={item.key}
          kind={item.kind}
          title={t(item.title)}
          linkLabel={t(item.linkLabel)}
          href={item.href}
          onNavigate={onNavigate}
        />
      ))}
    </>
  );
}
