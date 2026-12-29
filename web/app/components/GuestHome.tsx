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

function CityOutline({ shanghai }: { shanghai: boolean }) {
  return <svg className={styles.skyline} viewBox="0 0 300 144" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx={shanghai ? 167 : 131} cy="69" r="51" fill="currentColor" fillOpacity=".08" stroke="none" />
    <g opacity=".34" strokeWidth="1.2">
      <path d="M3 119h17V95h12v12h9V80h12v23h14V67h18v27h14v25h26V83h17V71h8V42h13v39h26v-9h20v27h20V56h11v50h11V77h19v20h16V64h14v55" />
      <path d="M55 131h56m29 0h34m9 0h109m-181 6h62m33 0h50" />
    </g>
    <g strokeWidth="1.8">
      {shanghai ? <>
        <path d="M63 124h26l16-27m6 0v27m6-27 16 27m-25-49V54m6 0v21m-3-38V10m-6 31 6-14 6 14" />
        <circle cx="111" cy="86" r="12" /><circle cx="111" cy="46" r="9" />
        <path d="M100 86h22m-18-40h14M144 124V81h6V65h5V52h5V39h4v13h5v13h4v16h6v43m-17-84V25m-4 99V74m8 50V74M186 124l6-90h23l5 90m-24-83-1 12h16l-1-12z" />
        <path d="M226 124c15-57 5-92 14-106l18-5c-6 44 8 69 4 111m-22-105c-4 38 24 61 21 101m-32-9c5-26 23-46 26-91M269 124V92h11v-8h12v40" />
      </> : <>
        <path d="M26 124h40V90h13V69h12v55m7 0V76h5V55h6l6-20 6 20h6v21h5v48m-17-88V18m-4 104V69m8 53V69m20 55V91h18v33" />
        <path d="M163 124V58h5V45h5V32h6V20h5v12h6v13h5v13h5v66M181.5 20V4m-9 116V62m9 58V54m9 66V62m17 62V73h13v11h10v40m7 0V41h19v83m-17-81 15 78m10 3V70h17v54" />
        <path d="M4 100q32 0 47-40 15 40 46 40m-50-25v49m8 0V75m-9-14h10m-47 46h90m-74-10v10m12-21v21m30-21v21m12-11v11" />
      </>}
      <path d="M19 124h278" />
    </g>
  </svg>;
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
      const label = market === "CN" ? "A 股" : "美股";
      return <button key={market} data-market={market} type="button" onClick={() => window.dispatchEvent(
        new CustomEvent("trendsight:open-search", { detail: { market } }),
      )}>
        <CityOutline shanghai={market === "CN"} />
        <span className={styles.sessionHeader}><strong>{label}</strong>
          <span data-active={session === "常规盘" || session === "连续竞价"}>{session ?? "读取时间…"}</span>
        </span>
        <span className={styles.localTime}><b>{clock ? clock.time.slice(0, 5) : "—"}</b>
          {market === "CN" ? "上海" : "纽约"} {clock?.date.slice(5)}</span>
        <span className={styles.marketLink}>搜索{label} <span aria-hidden="true">↗</span></span>
      </button>;
    })}
    <p>交易时段按当地日历和设备时间推算。</p>
  </section>;
}

export default function GuestHome({ onOpenStock }: { onOpenStock: (code: string) => void }) {
  const { appearance, toggleAppearance } = useAppearance();
  return <div>
    <SiteBanner activePage="portfolio" appearance={appearance} onToggleAppearance={toggleAppearance} onOpenStock={onOpenStock} statusText="访客 · 股票查询" />
    <main className={styles.main}>
      <section className={styles.hero}>
        <div>
          <span className={styles.eyebrow}>个股研究 · 免登录</span>
          <h1>查询 A 股与美股</h1>
          <p>按名称或代码查行情、财报和新闻。</p>
        </div>
        <button type="button" className={styles.startSearch} aria-keyshortcuts="Meta+K Control+K" onClick={() => window.dispatchEvent(new Event("trendsight:open-search"))}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
          搜索股票
          <kbd aria-hidden="true">⌘ K / Ctrl K</kbd>
        </button>
      </section>
      <MarketSearch />
      <div className={styles.examples} role="group" aria-label="股票查询示例">
        <h2>快速查看</h2>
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
      <section className={styles.account}>
        <div><h2>个人工作台</h2><p>同步自选、持仓和复盘，查看选股与全球市场。</p></div>
        <div className={styles.actions}><Link href="/login">登录工作台</Link><Link href="/register">创建账号</Link></div>
      </section>
    </main>
  </div>;
}
