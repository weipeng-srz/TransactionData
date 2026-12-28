"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { equitySessionLabel } from "../lib/equitySessions";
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
      const label = market === "CN" ? "A 股" : "美股";
      return <button key={market} type="button" onClick={() => window.dispatchEvent(
        new CustomEvent("trendsight:open-search", { detail: { market } }),
      )}>
        <span className={styles.sessionHeader}><strong>{label}</strong>
          <span data-active={session === "常规盘" || session === "连续竞价"}>{session ?? "读取时间…"}</span>
        </span>
        <span className={styles.localTime}>{market === "CN" ? "上海" : "纽约"} {clock ? clock.date.slice(5) + " " + clock.time.slice(0, 5) : "—"}</span>
        <span className={styles.marketLink}>搜索{label} <span aria-hidden="true">↗</span></span>
      </button>;
    })}
    <p>时段按交易日历和设备时间推算，实际报价以个股页为准。</p>
  </section>;
}

export default function GuestHome({ onOpenStock }: { onOpenStock: (code: string) => void }) {
  const { appearance, toggleAppearance } = useAppearance();
  return <div>
    <SiteBanner activePage="portfolio" appearance={appearance} onToggleAppearance={toggleAppearance} onOpenStock={onOpenStock} statusText="访客 · 股票查询" />
    <main className={styles.main}>
      <section className={styles.hero}>
        <div>
          <span className={styles.eyebrow}>个股研究 · 无需登录</span>
          <h1>查询 A 股与美股</h1>
          <p>输入名称或代码，查看行情走势、财务指标和相关新闻。</p>
          <button type="button" className={styles.startSearch} aria-keyshortcuts="Meta+K Control+K" onClick={() => window.dispatchEvent(new Event("trendsight:open-search"))}>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
            搜索股票
            <kbd aria-hidden="true">⌘ K / Ctrl K</kbd>
          </button>
        </div>
        <div className={styles.examples} role="group" aria-label="股票查询示例">
          <h2>直接查看个股</h2>
          {examples.map(({ code, name, market }) => (
            <button type="button" key={code} onClick={() => onOpenStock(code)}>
              <strong>{name}</strong>
              <span>{market} · {code.replace(/^US:/, "")}</span>
              <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <path d="m6 3 5 5-5 5" />
              </svg>
            </button>
          ))}
        </div>
      </section>
      <MarketSearch />
      <section className={styles.account}>
        <div><h2>个人工作台</h2><p>登录后同步自选、持仓与复盘记录，使用智能选股和全球市场。</p></div>
        <div className={styles.actions}><Link href="/login">登录工作台</Link><Link href="/register">创建账号</Link></div>
      </section>
    </main>
  </div>;
}
