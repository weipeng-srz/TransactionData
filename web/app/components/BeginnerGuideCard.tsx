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
}: {
  report: StockScoreReport;
  stockName: string;
  dataWarnings: number;
  newsCount: number;
  drawdown?: number | null;
}) {
  const riskProfile = useSyncExternalStore(subscribeRiskProfile, readRiskProfile, () => "balanced");
  const strongest = useMemo(() => [...report.dimensions].sort((left, right) => right.score - left.score)[0], [report.dimensions]);
  const weakest = useMemo(() => [...report.dimensions].sort((left, right) => left.score - right.score)[0], [report.dimensions]);

  const updateRiskProfile = (value: RiskProfile) => {
    try { accountStorage.setItem(riskProfileStorageKey, value); } catch { /* The selection remains available for this page. */ }
    window.dispatchEvent(new Event(riskProfileEvent));
  };

  const growth = report.dimensions.find((item) => item.key === "growth");
  const topics = {
    risk: {
      label: "回撤与证据缺口",
      value: `区间最大回撤 ${drawdown == null ? "待核验" : drawdown.toFixed(2) + "%"} · 最弱项 ${weakest?.label ?? "待核验"}`,
      detail: `评分证据覆盖 ${report.coverage}% · ${dataWarnings} 条质量提示 · 本期可用新闻 ${newsCount} 条`,
    },
    growth: {
      label: "增长与失效条件", value: growth?.summary || "增长证据待补",
      detail: `若增长放缓或${weakest?.label || "主要指标"}进一步走弱，当前判断可能失效。`,
    },
    evidence: {
      label: "证据与最大短板",
      value: `${strongest?.label ?? "综合证据"}相对较强 · ${weakest?.label ?? "风险数据"}需要核验`,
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
        <div><p>BEGINNER CHECKLIST</p><h2 id="beginner-guide-title">今天先看三件事</h2></div>
        <span>观察模式 · 不连接交易账户</span>
      </header>

      <div className={styles.grid}>
        {ordered.map((topic, index) => <article key={topic.label} className={styles.item}>
          <span>0{index + 1} · {topic.label}</span>
          <strong>{topic.value}</strong>
          <p>{topic.detail}</p>
        </article>)}
      </div>
      <div className={styles.item}>
          <strong>阅读偏好仅影响排序，不改变评分或预测</strong>
          <div className={styles.profile} role="group" aria-label="风险承受能力">
            <button type="button" aria-pressed={riskProfile === "conservative"} onClick={() => updateRiskProfile("conservative")}>保守</button>
            <button type="button" aria-pressed={riskProfile === "balanced"} onClick={() => updateRiskProfile("balanced")}>稳健</button>
            <button type="button" aria-pressed={riskProfile === "growth"} onClick={() => updateRiskProfile("growth")}>进取</button>
          </div>
          <p>{profileHint}</p>
      </div>

      <p className={styles.guardrail}><strong>{stockName || "当前股票"}</strong> 的评分和概率只用于整理证据。下一步应核对原始公告、新闻上下文、数据时间与自己能承受的损失，而不是直接据此买卖。</p>

      <details className={styles.glossary}>
        <summary>第一次看专业指标？展开术语说明</summary>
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
