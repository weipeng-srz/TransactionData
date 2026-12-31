"use client";

import { accountStorage, subscribeAccountStorageChanges } from "../lib/accountStorage";

import { useMemo, useSyncExternalStore } from "react";
import type { StockScoreReport } from "../lib/stockScore";
import styles from "./BeginnerGuideCard.module.css";

type RiskProfile = "conservative" | "balanced" | "growth";
const riskProfileStorageKey = "ticklens.risk-profile.v1";
const riskProfileEvent = "ticklens:risk-profile-change";

function readRiskProfile(): RiskProfile {
  try {
    const stored = accountStorage.getItem(riskProfileStorageKey);
    return stored === "conservative" || stored === "growth" ? stored : "balanced";
  } catch {
    return "balanced";
  }
}

function subscribeRiskProfile(listener: () => void) {
  const unsubscribe = subscribeAccountStorageChanges(listener);
  window.addEventListener(riskProfileEvent, listener);
  return () => {
    unsubscribe();
    window.removeEventListener(riskProfileEvent, listener);
  };
}

export default function BeginnerGuideCard({
  report,
  stockName,
  dataWarnings,
  newsCount,
  drawdown,
  financialState,
  onRetry,
  busy,
}: {
  report: StockScoreReport;
  stockName: string;
  dataWarnings: number;
  newsCount: number;
  drawdown?: number | null;
  financialState: "idle" | "loading" | "error" | "success" | "fund";
  onRetry: () => void;
  busy: boolean;
}) {
  const riskProfile = useSyncExternalStore(subscribeRiskProfile, readRiskProfile, () => "balanced");
  const covered = useMemo(() => report.dimensions.filter(item => item.coverage > 0)
    .sort((left, right) => left.score - right.score), [report.dimensions]);
  const weakest = covered[0];
  const strongest = covered.at(-1);

  const updateRiskProfile = (value: RiskProfile) => {
    try { accountStorage.setItem(riskProfileStorageKey, value); } catch { /* The selection remains available for this page. */ }
    window.dispatchEvent(new Event(riskProfileEvent));
  };

  const growth = covered.find((item) => item.key === "growth");
  const growthGap = financialState === "fund" ? "基金不适用公司财报。"
    : financialState === "loading" ? "正在读取财务数据，暂不判断增长趋势。"
    : financialState === "error" ? "未取得财务数据，暂不判断增长趋势。"
    : "缺少可比的增长指标，暂不判断增长趋势。";
  const topics = {
    risk: {
      label: "回撤与证据缺口",
      value: `区间最大回撤 ${drawdown == null ? "待核验" : drawdown.toFixed(2) + "%"} · 最弱项 ${weakest?.label ?? "待核验"}`,
      detail: `评分证据覆盖 ${report.coverage}% · ${dataWarnings} 条质量提示 · 本期可用新闻 ${newsCount} 条`,
    },
    growth: {
      label: "增长与失效条件", value: growth ? `${growth.summary} · 覆盖 ${growth.coverage}%` : "暂无增长证据",
      detail: growth ? `若增长放缓或${weakest.label}进一步走弱，当前判断可能失效。` : growthGap,
    },
    evidence: {
      label: "证据与最大短板",
      value: !strongest ? "暂无可比较的证据" : strongest.score === weakest.score
        ? "现有证据不足以区分强弱" : `${strongest.label}相对较强 · ${weakest.label}需要核验`,
      detail: report.signal.headline,
    },
  };
  const ordered = riskProfile === "growth" ? [topics.growth, topics.risk, topics.evidence]
    : riskProfile === "conservative" ? [topics.risk, topics.evidence, topics.growth]
      : [topics.evidence, topics.growth, topics.risk];
  const profileHint = riskProfile === "conservative"
    ? "先看回撤、数据缺口和仓位上限，再看潜在收益。"
    : riskProfile === "growth"
      ? "可以研究增长线索，但仍要先定义失效条件和最大可承受损失。"
      : "同时核对收益证据、估值和下行情景，避免只看单一分数。";

  return (
    <section className={styles.card} aria-labelledby="beginner-guide-title">
      <header className={styles.header}>
        <h2 id="beginner-guide-title">今天先看三件事</h2>
        <div className={styles.profile} role="group" aria-label="风险承受能力" aria-describedby="profile-order">
          <span>阅读偏好</span>
          <button type="button" aria-pressed={riskProfile === "conservative"} onClick={() => updateRiskProfile("conservative")}>保守</button>
          <button type="button" aria-pressed={riskProfile === "balanced"} onClick={() => updateRiskProfile("balanced")}>稳健</button>
          <button type="button" aria-pressed={riskProfile === "growth"} onClick={() => updateRiskProfile("growth")}>进取</button>
        </div>
      </header>

      <div className={styles.grid}>
        {ordered.map((topic, index) => <article key={topic.label} className={styles.item}>
          <span><b>{index + 1}</b>{topic.label}</span>
          <strong>{topic.value}</strong>
          <p>{topic.detail}</p>
            {topic === topics.growth && !growth && financialState === "error" &&
              <button type="button" className={styles.retry} disabled={busy} onClick={onRetry}>重试财务数据</button>}
        </article>)}
      </div>
      <footer className={styles.foot}>
        <span id="profile-order">阅读偏好只调整顺序，不影响评分和预测。</span>
        <span>观察模式 · 不连接交易账户</span>
      </footer>
      <details className={styles.glossary}>
        <summary>阅读提示与指标含义</summary>
        <p>{profileHint}</p>
        <p>{stockName || "当前股票"} 的评分和概率仅供研究。请核对原始公告、新闻上下文与数据时点。</p>
        <dl>
          <dt>B / S</dt><dd>历史规则生成的买入/卖出观察信号，不是交易指令。</dd>
          <dt>VWAP</dt><dd>成交量加权平均价，用于观察当日平均成交成本附近的位置。</dd>
          <dt>VaR / ES</dt><dd>历史分布下的损失估计；不能覆盖所有极端或突发事件。</dd>
          <dt>AUC</dt><dd>模型区分上涨与下跌样本的能力，0.5 附近通常接近随机。</dd>
        </dl>
      </details>
    </section>
  );
}
