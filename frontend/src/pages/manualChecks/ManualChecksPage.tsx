// 人工核对（/admin/manual-checks；docs/ADMIN_FRONTEND.md 第 2.2 节“人工核对”一行；契约 §3.2 的人工核对与逾期规则；
// PLATFORM_CHANNELS 第 6.2 节第 3 条）：上面一句至少每 12 小时核对一次与去平台订单、去人工登记；下面每个 platform 入口
// 一栏（ChannelChecks.tsx），桌面两栏并排，手机上下排。平台与模式取 GET pools；两栏各读各的。
// 判断都在 api/manualChecks.ts 的纯函数里，这里只接线。
// 外观照 docs/design/admin-counts-orders/ 的 ManualChecks、ManualChecksPhone、ManualCheckStates；样式在 styles.css。

import { useEffect, useEffectEvent, useRef, useState, type MouseEvent, type ReactNode } from "react";

import { fetchCheckChannels, manualEntryLink, platformOrdersLink, type ChannelsResult } from "../../api/manualChecks";
import { isPlainClick } from "../../api/stock";
import { Notice } from "../../components/display";
import { useLang, type Text } from "../../lib/lang";
import { ChannelChecks } from "./ChannelChecks";

export const MANUAL_CHECKS_TITLE: Text = { zh: "人工核对", en: "Manual check" };

const INTRO: Text = {
  zh: "平台还不会自动更新时，至少每 12 小时把卖家后台和这里对一遍：订单、取消、交运、退货和显示的库存。对完在这里记一次。",
  en: "While a platform does not update automatically, compare the seller center with this system at least every 12 hours: orders, cancellations, dispatches, returns and displayed stock. Then record the check here.",
};
const GO_ORDERS: Text = { zh: "去平台订单", en: "Go to platform orders" };
const GO_MANUAL_ENTRY: Text = { zh: "去人工登记", en: "Go to manual entry" };
const LOADING: Text = { zh: "正在读取…", en: "Loading…" };
const RETRY: Text = { zh: "重试", en: "Retry" };
const NO_CHANNELS: Text = { zh: "还没有平台入口。", en: "No platform channels yet." };

type ChannelsView = { readonly kind: "loading" } | ChannelsResult;

export interface ManualChecksPageProps {
  readonly onNavigate: (to: string) => void;
}

export function ManualChecksPage({ onNavigate }: ManualChecksPageProps) {
  const { t } = useLang();
  const [channels, setChannels] = useState<ChannelsView>({ kind: "loading" });
  const seq = useRef(1);
  const alive = useRef(true);

  function read(mine: number) {
    void fetchCheckChannels().then((result) => {
      if (alive.current && seq.current === mine) setChannels(result);
    });
  }

  const onOpen = useEffectEvent(() => {
    read(1);
  });

  useEffect(() => {
    alive.current = true;
    onOpen();
    return () => {
      alive.current = false;
    };
  }, []);

  function reload() {
    seq.current += 1;
    setChannels({ kind: "loading" });
    read(seq.current);
  }

  function go(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    onNavigate(href);
  }

  let body: ReactNode;
  switch (channels.kind) {
    case "loading":
      body = (
        <div className="table-card">
          <div className="table-message" role="status">
            {t(LOADING)}
          </div>
        </div>
      );
      break;
    case "failed":
      body = (
        <Notice
          kind="error"
          title={t(channels.text)}
          requestId={channels.requestId}
          action={{ label: t(RETRY), onClick: reload }}
        />
      );
      break;
    case "ok":
      body =
        channels.channels.length === 0 ? (
          <div className="table-card">
            <div className="table-message check-empty">{t(NO_CHANNELS)}</div>
          </div>
        ) : (
          <div className="check-columns">
            {channels.channels.map((channel) => (
              <ChannelChecks key={channel.channelId} channel={channel} onNavigate={onNavigate} />
            ))}
          </div>
        );
      break;
  }

  const ordersHref = platformOrdersLink();
  const entryHref = manualEntryLink();

  return (
    <>
      <h1 className="page-title">{t(MANUAL_CHECKS_TITLE)}</h1>
      <p className="go-live-intro">{t(INTRO)}</p>
      <div className="stock-ops-link stock-ops-links">
        <a href={ordersHref} onClick={(event) => go(event, ordersHref)}>
          {t(GO_ORDERS)}
        </a>
        <a href={entryHref} onClick={(event) => go(event, entryHref)}>
          {t(GO_MANUAL_ENTRY)}
        </a>
      </div>
      {body}
    </>
  );
}
