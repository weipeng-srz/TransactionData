"use client";

import Link from "next/link";
import SiteBanner from "./SiteBanner";
import { useAppearance } from "./AppearanceProvider";
import styles from "./GuestHome.module.css";

export default function GuestHome({ onOpenStock }: { onOpenStock: (code: string) => void }) {
  const { appearance, toggleAppearance } = useAppearance();
  return <div>
    <SiteBanner activePage="portfolio" appearance={appearance} onToggleAppearance={toggleAppearance} onOpenStock={onOpenStock} statusText="访客 · 股票查询" />
    <main className={styles.main}>
      <section className={styles.hero}>
        <div>
          <span className={styles.eyebrow}>个股研究 · 无需登录</span>
          <h1>查询 A 股与美股</h1>
          <p>输入股票名称或代码，查看价格走势、财务指标和相关新闻。</p>
          <button type="button" className={styles.startSearch} onClick={() => window.dispatchEvent(new Event("trendsight:open-search"))}>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
            搜索股票
          </button>
        </div>
        <div className={styles.examples} role="group" aria-label="股票查询示例">
          <h2>快速查看</h2>
          <button type="button" onClick={() => onOpenStock("600519")}>贵州茅台 <span>沪深 A 股 · 600519</span></button>
          <button type="button" onClick={() => onOpenStock("US:AAPL")}>苹果 <span>美股 · AAPL</span></button>
          <button type="button" onClick={() => onOpenStock("US:NVDA")}>英伟达 <span>美股 · NVDA</span></button>
        </div>
      </section>
      <section className={styles.account}>
        <div><h2>建立自己的研究工作台</h2><p>登录后可同步自选股、持仓和复盘记录，也能使用智能选股和全球市场。</p></div>
        <div className={styles.actions}><Link href="/register">创建账号</Link><Link href="/login">已有账号，去登录 →</Link></div>
      </section>
    </main>
  </div>;
}
