import type { Candle, GuidePoint } from "./market.ts";
import { priorSignalVolume } from "./dailySignalInputs.ts";
import { v3BrokenLow, v3CooldownBars } from "./signalGuideV3.ts";

const labels = ["动能转弱", "放量破位", "S2 升级"] as const;
type SellLabel = typeof labels[number];
type Guides = readonly (GuidePoint | null)[];
type V3Upgrade = {
  sourceIndex: number; sourceDate: string;
  index: number; date: string; close: number; brokenLow: number; volumeRatio: number;
};

function formalSell(guide: GuidePoint | null) {
  if (guide?.type !== "sell" || guide.confidence !== "risk") return null;
  if (guide.setup === "动能转弱" && guide.score === 2) return guide.setup;
  if (guide.setup === "放量破位" && guide.score === 3) return guide.setup;
  return null;
}

// Append only at the first confirmed break. Never mutate the original S2 or
// insert a second signal into the array used by trade execution and scoring.
export function v3SellUpgrades(bars: readonly Candle[], guides: Guides, startDate = "") {
  const upgrades: V3Upgrade[] = [];
  let source = -Infinity;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (bar.provisional) break;
    if (bar.date < startDate) continue;
    const signal = formalSell(guides[i]);
    if (signal) source = signal === "动能转弱" ? i : -Infinity;
    if (guides[i] || i - source >= v3CooldownBars) continue;
    const average = priorSignalVolume(bars, i);
    if (!average || average <= 0) continue;
    const volumeRatio = bar.volume / average;
    const brokenLow = v3BrokenLow(bars, i, volumeRatio);
    if (brokenLow == null) continue;
    upgrades.push({ sourceIndex: source, sourceDate: bars[source].date, index: i,
      date: bar.date, close: bar.close, brokenLow, volumeRatio });
    source = -Infinity;
  }
  return upgrades;
}

type Path = { year: string; touch: number; rise: number; move: number };
const valid = (value: number) => Number.isFinite(value) && value > 0;

function riskPath(bars: readonly Candle[], i: number, periods: number): Path | null {
  if (i + periods >= bars.length || !valid(bars[i].close) || !valid(bars[i].volume)) return null;
  const entry = bars[i + 1].open;
  let low = Infinity;
  for (let j = i + 1; j <= i + periods; j++) {
    const bar = bars[j];
    if (!valid(bar.open) || !valid(bar.close) || !valid(bar.low) || !valid(bar.volume)
      || bar.low > Math.min(bar.open, bar.close)) return null;
    low = Math.min(low, bar.low);
  }
  const close = bars[i + periods].close;
  return { year: bars[i].date.slice(0, 4), touch: Number(low / entry <= 0.95 + Number.EPSILON),
    rise: Number(close / entry >= 1.05 - Number.EPSILON), move: (close / entry - 1) * 100 };
}

// Price paths start at the next open even when an order would be blocked.
// Full-year controls include event windows and are strictly retrospective.
export function v3SellRiskStudy(
  bars: readonly Candle[], guides: Guides, periods = 10, startDate = "",
) {
  if (!Number.isSafeInteger(periods) || periods < 1) throw new RangeError("观察期必须为正整数");
  const boundary = bars.findIndex(bar => bar.provisional);
  const final = boundary < 0 ? bars : bars.slice(0, boundary);
  const upgrades = v3SellUpgrades(final, guides, startDate);
  const upgradeIndices = new Set(upgrades.map(item => item.index));
  const controls = new Map<string, { n: number; touch: number; rise: number }>();
  const groups = new Map<SellLabel, { alerts: number; paths: Path[] }>();
  for (const label of labels) groups.set(label, { alerts: 0, paths: [] });
  let sessions = 0;
  for (let i = 0; i < final.length; i++) {
    if (final[i].date < startDate) continue;
    sessions++;
    const label = upgradeIndices.has(i) ? "S2 升级" : formalSell(guides[i]);
    const group = label && groups.get(label);
    if (group) group.alerts++;
    const path = riskPath(final, i, periods);
    if (!path) continue;
    const year = controls.get(path.year) ?? { n: 0, touch: 0, rise: 0 };
    year.n++;
    year.touch += path.touch;
    year.rise += path.rise;
    controls.set(path.year, year);
    if (group) group.paths.push(path);
  }
  const rows = Array.from(groups, ([label, { alerts, paths }]) => {
    const samples = paths.length;
    const mean = (value: (path: Path) => number) => samples
      ? paths.reduce((sum, path) => sum + value(path), 0) / samples : null;
    const lift = (key: "touch" | "rise") => mean(path => {
      const year = controls.get(path.year)!;
      return (path[key] - year[key] / year.n) * 100;
    });
    return { label, alerts, samples, per100Bars: sessions ? alerts * 100 / sessions : null,
      touchRate: mean(path => path.touch * 100), touchLift: lift("touch"),
      riseRate: mean(path => path.rise * 100), riseLift: lift("rise"),
      downRate: mean(path => Number(path.move < 0) * 100), meanMove: mean(path => path.move) };
  });
  return { rows, upgrades, sessions };
}
