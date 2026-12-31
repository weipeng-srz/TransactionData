"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { equitySessionClose, equitySessionLabel } from "../lib/equitySessions";
import { exchangeClock } from "../lib/quoteEvidence";
import SiteBanner from "./SiteBanner";
import { useAppearance } from "./AppearanceProvider";
import styles from "./GuestHome.module.css";

const examples = [
  { code: "600519", name: "贵州茅台", market: "沪市" },
  { code: "000001", name: "平安银行", market: "深市" },
  { code: "US:AAPL", name: "苹果", market: "美股" },
  { code: "US:NVDA", name: "英伟达", market: "美股" },
];

function CityOutline({ shanghai }: { shanghai: boolean }) {
  return <span className={styles.skyline} data-city={shanghai ? "shanghai" : "new-york"} aria-hidden="true" />;
}

function MarketSearch() {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const instant = new Date();
      setNow(instant);
      // Run just after each minute boundary, including session changes.
      timer = setTimeout(update, 61_000 - instant.getTime() % 60_000);
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", update); };
  }, []);

  return <section className={styles.marketRail} aria-label="按市场搜索">
    {(["CN", "US"] as const).map(market => {
      const clock = now && exchangeClock(market, now);
      const session = clock && equitySessionLabel(market, clock.date, clock.time);
      const close = clock && equitySessionClose(market, clock.date);
      const hours = !clock ? "正在读取交易日历" : close === undefined ? "当日时段待核验" : !close ? "今日无常规交易"
        : market === "CN" ? "09:30–11:30  /  13:00–15:00" : "09:30–" + close.slice(0, 5) + (close === "13:00:00" ? " · 提前收盘" : "");
      const label = market === "CN" ? "A 股" : "美股";
      return <button key={market} data-market={market} type="button" onClick={() => window.dispatchEvent(
        new CustomEvent("trendsight:open-search", { detail: { market } }),
      )}>
        <CityOutline shanghai={market === "CN"} />
        <span className={styles.sessionHeader}><strong>{label}</strong>
          <span data-active={session === "常规盘" || session === "连续竞价"}>{session ?? "读取时间…"}</span>
        </span>
        <span className={styles.localTime}><b>{clock ? clock.time.slice(0, 5) : "—"}</b>
          <span>{market === "CN" ? "上海" : "纽约"} · {clock?.date.slice(5) ?? "—"}</span></span>
        <span className={styles.sessionFoot}><span>{hours}</span>
        <span className={styles.marketLink}>搜索{label}
          <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 10h14m-6-6 6 6-6 6" />
          </svg>
        </span></span>
      </button>;
    })}
    <p>时间均为市场当地时间，常规交易时段按设备时钟和交易日历显示。</p>
  </section>;
}

export default function GuestHome({ onOpenStock }: { onOpenStock: (code: string) => void }) {
  const { appearance, toggleAppearance } = useAppearance();
  return <div>
    <SiteBanner activePage="portfolio" appearance={appearance} onToggleAppearance={toggleAppearance} onOpenStock={onOpenStock} statusText="访客 · 股票查询" />
    <main className={styles.main}>
      <section className={styles.hero}>
        <span className={styles.eyebrow}><strong>TrendSight</strong>个股研究</span>
        <h1>查询 <em>A 股</em>与<em>美股</em></h1>
        <p>输入股票名称或代码，查看行情、财报和新闻。<br />无需登录即可开始研究。</p>
        <button type="button" className={styles.startSearch} aria-keyshortcuts="Meta+K Control+K" onClick={() => window.dispatchEvent(new Event("trendsight:open-search"))}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
          搜索股票
          <kbd aria-hidden="true">⌘ K / Ctrl K</kbd>
        </button>
      </section>
      <div className={styles.examples} role="group" aria-label="股票查询示例">
        <h2>快速查看</h2>
        {examples.map(({ code, name, market }) => (
          <button type="button" key={code} onClick={() => onOpenStock(code)}>
            <span className={styles.ticker} data-us={market === "美股"} aria-hidden="true">{market === "沪市" ? "沪" : market === "深市" ? "深" : "美"}</span>
            <strong>{name}</strong>
            <span>{market} · {code.replace(/^US:/, "")}</span>
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="m6 3 5 5-5 5" />
            </svg>
          </button>
        ))}
      </div>
      <MarketSearch />
      <section className={styles.account}>
        <div className={styles.accountInfo}>
          <svg viewBox="0 0 24 24" width="24" height="24" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" fill="none" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="3" /><path d="M9 4v16m3-5 2-3 2 1 2-4" />
          </svg>
          <div><h2>个人工作台</h2><p>登录后同步自选、持仓和复盘，还可选股、查看全球市场。</p></div>
        </div>
        <div className={styles.actions}><Link href="/login">登录工作台</Link><Link href="/register">创建账号</Link></div>
      </section>
    </main>
  </div>;
}
