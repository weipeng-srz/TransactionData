"use client";

import { useEffect, useState } from "react";
import { readCachedText, writeCachedText } from "../lib/browserCache";
import type { StockScoreReport } from "../lib/stockScore";
import styles from "./ScoreComparison.module.css";

const namespace = "public-stock-score-v1";
const financialKeys = ["profitability", "growth", "valuation", "capital"] as const;

type Baseline = {
  scope: string;
  date: string;
  score: number;
  coverage: number;
  financial: Record<typeof financialKeys[number], number>;
};

function validPercent(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
}

// Cache only a public score and coverage, never a portfolio, the source reports
// or a replacement for missing inputs. Check identity in the body as well.
function decodeBaseline(text: string, scope: string, date: string): Baseline | null {
  if (!text) return null;
  try {
    const record = JSON.parse(text);
    if (record?.scope === scope && record.date === date && validPercent(record.score) && validPercent(record.coverage)
      && financialKeys.every(key => validPercent(record.financial?.[key]))) return record;
  } catch { /* An unreadable snapshot cannot serve as a comparison. */ }
  return null;
}

export default function ScoreComparison({ report, scope, date, provisional, financialMissing, refreshing }: {
  report: StockScoreReport;
  scope: string;
  date: string;
  provisional: boolean;
  financialMissing: boolean;
  refreshing?: boolean;
}) {
  const current = JSON.stringify({
    scope, date, score: report.score, coverage: report.coverage,
    financial: Object.fromEntries(financialKeys.map(key => [key, report.dimensions.find(item => item.key === key)?.coverage])),
  });
  // Retain a same-page comparison even when browser storage is unavailable.
  const complete = !refreshing && !provisional;
  const [last, setLast] = useState(complete ? current : "");
  if (complete && last !== current) setLast(current);
  const previous = decodeBaseline(last, scope, date);
  const known = !!previous;
  useEffect(() => {
    if (refreshing) return;
    if (complete) {
      void writeCachedText(namespace, { scope, date }, current);
      return;
    }
    if (known) return;
    let cancelled = false;
    void readCachedText(namespace, { scope, date }).then(cached => {
      if (!cancelled && cached && decodeBaseline(cached.text, scope, date)) setLast(cached.text);
    });
    return () => { cancelled = true; };
  }, [complete, current, date, known, refreshing, scope]);
  if (!provisional || refreshing) return null;

  const missing = financialMissing && previous ? financialKeys.flatMap(key => {
    const dimension = report.dimensions.find(item => item.key === key);
    if (!dimension || dimension.coverage >= previous.financial[key]) return [];
    const label = key === "capital" ? "机构持仓变化" : dimension.label;
    return [label];
  }) : [];
  return <section className={styles.comparison} aria-label="同日评分对照" role="status">
    <b>{date} · 同日评分对照</b>
    <div>
      <span>最近完整评分　{previous ? <strong>{previous.score} 分 · 覆盖 {previous.coverage}%</strong> : "暂无同日同口径基准"}</span>
      <span>本次暂评　<strong>{report.score} 分 · 覆盖 {report.coverage}%</strong></span>
    </div>
    <p>{missing.length ? `本次缺少上次可用的财务证据，包括${missing.join("、")}。` : financialMissing ? "本次财务证据缺失。" : ""}
      完整评分指适用数据源均已返回。资料不齐会影响得分和强弱排序，不能据此判断公司表现变化。</p>
  </section>;
}
