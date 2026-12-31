import type { Candle, GuidePoint } from "./market.ts";
import { v3BenchmarkIssue, v3CooldownBars } from "./signalGuideV3.ts";
import { v3SellRiskStudy } from "./v3SellRisk.ts";

const valid = (value: number) => Number.isFinite(value) && value > 0;
const pct = (price: number, base: number) => (price / base - 1) * 100;
const mean = (values: number[]) => values.length ? values.reduce((sum, n) => sum + n, 0) / values.length : null;

type LowPoint = { date: string; low: number; move: number; entered: boolean };
type Reversal = { date: string; closeMove: number; openingGap: number; net: number };

// The engine supplies its finalized prefix, cooled signals and actual 10-bar fills.
// A missing entry means skipped. A null return means entered but still outstanding.
export function auditGuidePaths(
  bars: Candle[], guides: Array<GuidePoint | null>, signals: Array<{ index: number }>,
  entries: ReadonlyMap<number, number | null>, ruleVersion?: string,
) {
  const buy = {
    total: 0, closeSamples: 0, paired: 0, closePositive: 0, netPositive: 0,
    positiveToNonpositive: 0, nonpositiveToPositive: 0, worstReversal: null as Reversal | null,
  };
  const sell = {
    total: 0, pending: 0, invalid: 0, complete: 0, down: 0, touched: 0,
    skipped: 0, skippedTouched: 0, worst: null as LowPoint | null,
  };
  const gaps: number[] = [], lows: number[] = [], recoveries: number[] = [];
  for (const { index } of signals) {
    const guide = guides[index], signal = bars[index], next = bars[index + 1];
    if (!guide || !signal) continue;
    const window = bars.slice(index, index + 11);
    // Same close-to-close eligibility as dailySignalSamples, independent of execution.
    const complete = window.length === 11 && window.every(row => valid(row.close) && valid(row.volume));
    if (guide.type === "buy") {
      buy.total++;
      if (!complete) continue;
      buy.closeSamples++;
      const net = entries.get(index);
      if (net == null || !Number.isFinite(net)) continue;
      buy.paired++;
      const closeMove = pct(window[10].close, signal.close);
      if (net > 0) buy.netPositive++;
      if (closeMove > 0) {
        buy.closePositive++;
        if (net <= 0) {
          buy.positiveToNonpositive++;
          if (!buy.worstReversal || net < buy.worstReversal.net) {
            buy.worstReversal = { date: signal.date, closeMove, openingGap: pct(next.open, signal.close), net };
          }
        }
      } else if (net > 0) buy.nonpositiveToPositive++;
      continue;
    }

    sell.total++;
    if (next && valid(signal.close) && valid(next.volume) && valid(next.open)) gaps.push(pct(next.open, signal.close));
    if (window.length < 11) {
      sell.pending++;
      continue;
    }
    const path = window.slice(1);
    if (!complete || path.some(row => !valid(row.low) || row.low > row.close)) {
      sell.invalid++;
      continue;
    }
    sell.complete++;
    const entered = entries.has(index);
    if (!entered) sell.skipped++;
    if (window[10].close < signal.close) sell.down++;
    const low = Math.min(...path.map(row => row.low));
    const move = pct(low, signal.close);
    lows.push(move);
    if (!sell.worst || move < sell.worst.move) sell.worst = { date: signal.date, low, move, entered };
    const touch = path.findIndex(row => row.low / signal.close <= 0.95 + Number.EPSILON);
    if (touch < 0) continue;
    sell.touched++;
    if (!entered) sell.skippedTouched++;
    // The close is observable after the low even on the first touch bar (lag 0).
    const lag = path.slice(touch).findIndex(row => row.close >= signal.close);
    if (lag >= 0) recoveries.push(lag);
  }

  const watch = guides.filter(guide => guide?.confidence === "watch");
  const risk = ruleVersion === "v3" ? v3SellRiskStudy(bars, guides) : null;
  return {
    buy,
    sell: { ...sell, gapSamples: gaps.length, averageGap: mean(gaps), averageLow: mean(lows),
      recovered: recoveries.length, averageRecoveryBars: mean(recoveries) },
    watch: {
      buys: watch.filter(guide => guide?.type === "buy").length,
      sells: watch.filter(guide => guide?.type === "sell").length,
      // Stored benchmarks omit provisional rows. The combined number survives replay.
      unverified: watch.filter(guide => v3BenchmarkIssue(guide)).length,
    },
    risk: risk && { rows: risk.rows, sessions: risk.sessions, lastUpgrade: risk.upgrades.at(-1) ?? null },
  };
}

export type SignalPathAudit = ReturnType<typeof auditGuidePaths>;

function percent(value: number | null, signed = true) {
  return value == null ? "—" : (signed && value > 0 ? "+" : "") + value.toFixed(2) + "%";
}

function fraction(count: number, total: number) {
  return total ? count + "/" + total + "（" + (100 * count / total).toFixed(1) + "%）" : "—";
}

export function signalAuditSummary(audit?: SignalPathAudit): string[] {
  if (!audit) return [];
  const { buy, sell, watch } = audit;
  const lines: string[] = [];
  if (sell.total) {
    lines.push(`全部正式 S（含未能减仓）以信号收盘为基准。次开平均跳空 ${percent(sell.averageGap)}（${sell.gapSamples}/${sell.total}），后 10 根完整 ${sell.complete}/${sell.total}，未到期 ${sell.pending}，量价不全 ${sell.invalid}。`);
    if (sell.worst) {
      lines.push(`窗口最低平均变动 ${percent(sell.averageLow)}，触及 −5% ${fraction(sell.touched, sell.complete)}，期末下跌 ${fraction(sell.down, sell.complete)}。最深一笔为 ${sell.worst.date} 的 S，最低价 ${sell.worst.low}（${percent(sell.worst.move)}，${sell.worst.entered ? "已模拟减仓" : "未能减仓"}）。`);
      if (sell.skipped) lines.push(`其中未能模拟减仓的完整预警有 ${sell.skipped} 次，触及 −5% ${fraction(sell.skippedTouched, sell.skipped)}。`);
      if (sell.touched) lines.push(`首次触跌后，窗口内收盘回到信号收价 ${sell.recovered}/${sell.touched}，未恢复 ${sell.touched - sell.recovered}。` +
        (sell.averageRecoveryBars == null ? "" : `已恢复样本平均用时 ${sell.averageRecoveryBars.toFixed(1)} 根，触跌当天恢复记 0 根。`));
    }
  }
  if (buy.total) {
    lines.push(`正式 B 后 10 根收盘路径完整 ${buy.closeSamples}/${buy.total}，其中 ${buy.paired} 笔也已按次开入场、按模拟退出价扣费结算。`);
    if (buy.paired) lines.push(`配对样本中，收盘上涨 ${buy.closePositive}/${buy.paired}，次开净盈利 ${buy.netPositive}/${buy.paired}。收盘涨而净收益 ≤ 0 为 ${fraction(buy.positiveToNonpositive, buy.closePositive)}，收盘未涨而净盈利 ${fraction(buy.nonpositiveToPositive, buy.paired - buy.closePositive)}。`);
    const worst = buy.worstReversal;
    if (worst) lines.push(`收盘涨而净收益最低的一笔为 ${worst.date}，收盘涨幅 ${percent(worst.closeMove)}，次开跳空 ${percent(worst.openingGap)}，净收益 ${percent(worst.net)}。`);
  }
  if (watch.buys || watch.sells) lines.push(`观察 b ${watch.buys} 次，s ${watch.sells} 次，均不计正式信号及模拟成交。` +
    (watch.unverified ? `其中 ${watch.unverified} 次 b 缺少同期定稿基准，无法核验相对强度。` : ""));
  return lines;
}

type Risk = NonNullable<SignalPathAudit["risk"]>;

export function sellRiskBasis({ sessions, lastUpgrade }: Risk) {
  return `按 ${sessions} 根定稿日 K 统计频率。从次开到第 10 根收盘观察全部预警，含受阻情形。触跌看最低跌幅达 5%，反向上涨看期末涨幅达 5%。增量相对同股同年全部完整窗口，仅作事后对照。S2 后 ${v3CooldownBars - 1} 根内首次放量破位记一次升级，不重复交易。` +
    (lastUpgrade ? `最近一次由 ${lastUpgrade.sourceDate} 的 S2 于 ${lastUpgrade.date} 升级，收盘 ${lastUpgrade.close} 跌破前低 ${lastUpgrade.brokenLow}，量比 ${lastUpgrade.volumeRatio.toFixed(2)}。` : "");
}

export function liftPoints(value: number | null) {
  return value == null ? "—" : (value > 0 ? "+" : "") + value.toFixed(2) + " 个百分点";
}

export function signalAuditLines(audit?: SignalPathAudit): string[] {
  const lines = signalAuditSummary(audit);
  if (audit?.risk?.rows.some(row => row.alerts)) {
    lines.push(sellRiskBasis(audit.risk));
    for (const row of audit.risk.rows) {
      lines.push(`${row.label} 完整 ${row.samples}/${row.alerts}，每百根 ${row.per100Bars?.toFixed(2) ?? "—"} 次，触跌率 ${percent(row.touchRate, false)}（增量 ${liftPoints(row.touchLift)}），反向上涨率 ${percent(row.riseRate, false)}（增量 ${liftPoints(row.riseLift)}）。`);
    }
  }
  return lines;
}
