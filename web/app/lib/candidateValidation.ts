import { equitySessionClose, previousEquitySessions } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { isBeijingListing } from "./screenerAssessment.ts";
import { validMarketTime } from "./cnMarketValidation.ts";
import { nextTradingDate } from "./researchWindows.ts";
import type { HoldingAnnouncement, HoldingAnnouncementFeed } from "./holdingAnnouncements.ts";
import type { HoldingTurnoverReport } from "./holdingTurnover.ts";
import type { ScanCheckpoint, ScreenerFeed, ScreenerMarket, ScreenerOpportunity } from "./screenerTypes.ts";

type Evidence = {
  turnover: HoldingTurnoverReport | null;
  announcements: HoldingAnnouncementFeed | null;
};
type Catalyst = {
  points: number | null;
  note: string;
  item?: Pick<HoldingAnnouncement, "disclosureDate" | "title" | "url" | "publishedAt">;
};

const limit = (value: number, max: number) => Math.max(-max, Math.min(max, value));
const round = (value: number) => Math.round(value * 10) / 10;
const placeholders = new Set(["沪深A股", "其他行业", "股票", "ETF", "杠杆ETF", "信托", ""]);
const sectorOf = (stock: ScreenerOpportunity) =>
  [stock.sector, ...stock.themes].find((name) => !placeholders.has(name));

// Use the two matching daily bars, never the dateless change from the CN quote list.
function samplePeers(feed: ScreenerFeed, previousDay: string | undefined) {
  const groups = new Map<string, { symbol: string; change: number }[]>();
  if (!previousDay) return groups;
  for (const peer of feed.opportunities) {
    const name = sectorOf(peer);
    const { prices, dates, volumes } = peer.chart;
    if (!name || peer.market !== feed.market
      || dates.at(-1) !== feed.tradeDate || dates.at(-2) !== previousDay
      || !(volumes.at(-1)! > 0 && volumes.at(-2)! > 0)) continue;
    const change = (prices.at(-1)! / prices.at(-2)! - 1) * 100;
    if (!Number.isFinite(change) || !(prices.at(-1)! > 0 && prices.at(-2)! > 0)) continue;
    const group = groups.get(name) ?? [];
    group.push({ symbol: peer.symbol, change });
    groups.set(name, group);
  }
  return groups;
}

// Publication date alone cannot establish intraday availability. Flatten grouped
// events first so a later correction cannot inherit the first release's time.
export function catalystEvidence(feed: HoldingAnnouncementFeed | null, cutoff: Date): Catalyst {
  if (feed?.state !== "ready") return { points: null, note: "未取得公告" };
  if (feed.truncated) return { points: null, note: "公告不完整" };
  const today = exchangeClock("CN", cutoff).date;
  const documents = feed.items.flatMap((item) => item.disclosures ?? [item]);
  const events = documents.filter((item) =>
    item.disclosureDate >= feed.from && item.disclosureDate <= today && item.disclosureDate <= feed.to
    && (item.publishedAt ? Date.parse(item.publishedAt) <= cutoff.valueOf() : item.disclosureDate < today)
  ).map((item) => {
    const title = item.title.replace(/(?:不予|免予)(?:作出|给予)?行政处罚/g, "");
    const risk = /终止|撤回|取消|不予|未获|未通过|延期|风险提示|立案调查|行政处罚/.test(title);
    const milestone = /中标|合同|订单|注册证|获批|批复|核准/.test(item.title)
      && (item.stage === "approved" || item.stage === "implemented");
    return { item, points: risk ? -3 : milestone ? 3 : 0 };
  }).sort((a, b) => b.item.disclosureDate.localeCompare(a.item.disclosureDate));
  const selected = events.find((event) => event.points < 0) ?? events.find((event) => event.points > 0) ?? events[0];
  if (!selected) return { points: documents.length ? null : 0, note: documents.length ? "披露先后待核验" : "窗口内无公告" };
  return { ...selected, note: selected.points < 0 ? "风险关键词" : selected.points > 0 ? "进展线索" : "一般披露" };
}

function cutoffTime(clock: string) {
  if (clock < "09:35") return "";
  if (clock >= "15:00") return "15:00";
  if (clock >= "11:30" && clock < "13:05") return "11:30";
  return clock.slice(0, 3) + String(Math.floor(Number(clock.slice(3, 5)) / 5) * 5).padStart(2, "0");
}

export function rankCandidates(feed: ScreenerFeed, stocks: ScreenerOpportunity[], extra: Map<string, Evidence> = new Map()) {
  const [previousDay] = previousEquitySessions(feed.market, feed.tradeDate, 1);
  const cutoff = new Date(feed.fetchedAt);
  const clock = Number.isFinite(cutoff.valueOf()) ? exchangeClock(feed.market, cutoff) : null;
  const groups = samplePeers(feed, previousDay);
  return stocks.map((stock) => {
    const evidence = extra.get(stock.symbol);
    const report = evidence?.turnover;
    const t = report?.turnover;
    const quote = stock.quoteEvidence;
    const lastBar = stock.chart.dates.at(-1);
    // An immutable intraday scan deliberately ends its daily bars at the
    // previous session. Only a dated quote can bridge that gap for base scores.
    const intraday = feed.market === "CN" && feed.diagnostics.round?.snapshotKind === "versioned"
      && clock?.date === feed.tradeDate && stock.audit.evaluationDate === feed.tradeDate
      && lastBar === previousDay && quote?.tradeDate === feed.tradeDate
      && validMarketTime(quote.time) && quote.time <= clock.time;
    const aligned = stock.market === feed.market && !!previousDay && stock.chart.volumes.at(-1)! > 0
      && stock.audit.lastBarDate === lastBar && (!quote?.tradeDate || quote.tradeDate === feed.tradeDate)
      && (!stock.audit.evaluationDate || stock.audit.evaluationDate === feed.tradeDate)
      && (lastBar === feed.tradeDate || intraday);
    const comparable = aligned && clock && clock.date === feed.tradeDate && feed.market === "CN"
      && report && !report.turnoverFailed && t && !t.delayed && t.date === feed.tradeDate
      && t.time && t.time === cutoffTime(clock.time) ? report : null;
    const ratio = comparable && t?.sampleCount === 20 && t.ratio != null && t.ratio > 0 && Number.isFinite(t.ratio) ? t.ratio : null;
    const sector = comparable?.industryName || sectorOf(stock);
    const peers = comparable?.peers.length
      ? comparable.peers.map((peer) => peer.changePct).filter(Number.isFinite)
      : aligned && sector && sector === sectorOf(stock)
        ? (groups.get(sector) ?? []).filter(peer => peer.symbol !== stock.symbol).map(peer => peer.change) : [];
    const peerBasis = comparable?.peers.length ? comparable.peerBasis || "行业样本" : "已评分同行";
    const up = peers.filter((value) => value > 0).length;
    const down = peers.filter((value) => value < 0).length;
    const industry = comparable?.industry?.changePct;
    const change = industry != null && Number.isFinite(industry) ? industry
      : peers.length ? peers.reduce((sum, value) => sum + value, 0) / peers.length : null;
    const window = stock.audit.benchmarkWindow;
    const { prices, dates } = stock.chart;
    const relative = aligned && lastBar === feed.tradeDate && window?.to === feed.tradeDate && window.from === dates.at(-21)
      && prices.at(-21)! > 0 && prices.at(-1)! > 0 && stock.benchmarkReturn20 != null && Number.isFinite(stock.benchmarkReturn20)
      ? (prices.at(-1)! / prices.at(-21)! - 1) * 100 - stock.benchmarkReturn20 : null;
    const catalyst: Catalyst = feed.market === "CN" && clock?.date === feed.tradeDate && evidence
      ? catalystEvidence(evidence.announcements, cutoff)
      : { points: null, note: feed.market === "CN" ? "尚未核验" : "未覆盖" };
    // Do not carry over the original volume score (intraday vs full days)
    // or deduct the same risk penalty twice.
    const base = ["强度", "趋势", "动量", "事件背景"].map((label) =>
      stock.scoreContributions?.find((item) => item.label === label)?.points);
    const risk = stock.riskEvidence?.penalty;
    const raw = aligned && base.every((x) => x != null && Number.isFinite(x))
      ? round((base as number[]).reduce((sum, value) => sum + value, 0)) : null;
    const factors = {
      relative: relative == null ? null : round(limit(relative / 2, 6)),
      sector: change == null ? null : round(limit(change, 3)),
      breadth: peers.length < 2 ? null : round(3 * (up - down) / peers.length),
      amount: ratio == null ? null : round(limit((ratio - 1) * 3, 3)),
      catalyst: catalyst.points,
    };
    const inputs = Object.values(factors).filter((value): value is number => value != null);
    const score = raw != null && risk != null && Number.isFinite(risk)
      ? round(Math.min(100, Math.max(0, raw + inputs.reduce((sum, value) => sum + value, 0) - risk))) : null;
    return {
      stock, score, raw, risk, factors, coverage: inputs.length, catalyst, relative,
      sector, up, down, count: peers.length, peerBasis, change, index: industry != null,
      ratio, time: comparable?.turnover.time, checked: !!evidence,
    };
  }).sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.stock.symbol.localeCompare(b.stock.symbol));
}

export type CandidateResult = { open: number; close: number; verifiedAt: string };
export type CandidateBatch = {
  market: ScreenerMarket;
  date: string;
  target: string;
  snapshotAt: string;
  frozenAt: string;
  strategy: string;
  incomplete: boolean;
  rows: Array<{
    symbol: string; name: string; score: number | null; coverage: number; result?: CandidateResult;
  }>;
};

export const trackingKey = (market: ScreenerMarket) => "ticklens.screener-followup.v1." + market;
export const trackingLimit = 30;
export const trackingRowLimit = 100;

export function readBatches(text: string | null, market: ScreenerMarket): CandidateBatch[] | null {
  if (text == null) return [];
  try {
    const value: CandidateBatch[] = JSON.parse(text);
    if (!Array.isArray(value) || value.length > trackingLimit
      || new Set(value.map((batch) => batch.date)).size !== value.length) return null;
    for (const batch of value) {
      if (batch.market !== market || typeof batch.strategy !== "string" || typeof batch.incomplete !== "boolean"
        || !equitySessionClose(market, batch.date) || !batch.target || batch.target !== nextTradingDate(market, batch.date)
        || exchangeClock(market, new Date(batch.frozenAt)).date !== batch.date
        || exchangeClock(market, new Date(batch.snapshotAt)).date !== batch.date
        || Date.parse(batch.snapshotAt) > Date.parse(batch.frozenAt)
        || !Array.isArray(batch.rows) || !batch.rows.length || batch.rows.length > trackingRowLimit
        || new Set(batch.rows.map((row) => row.symbol)).size !== batch.rows.length) return null;
      for (const row of batch.rows) {
        if (typeof row.name !== "string" || typeof row.symbol !== "string"
          || !(market === "CN" ? /^\d{6}$/ : /^[A-Z][A-Z0-9.-]{0,14}$/).test(row.symbol)
          || (row.score !== null && !Number.isFinite(row.score)) || !Number.isInteger(row.coverage)
          || row.coverage < 0 || row.coverage > 5) return null;
        if (row.result !== undefined) {
          const { open, close, verifiedAt } = row.result;
          const clock = exchangeClock(market, new Date(verifiedAt));
          if (!(Number.isFinite(open) && open > 0 && Number.isFinite(close) && close > 0)
            || clock.date + clock.time < batch.target + equitySessionClose(market, batch.target)) return null;
        }
      }
    }
    return value;
  } catch { return null; }
}

// A version can still accept scores after it ceases to represent a current quote.
export function roundStatus(round?: ScanCheckpoint, now = Date.now()) {
  if (!round) return { stale: false, closed: false };
  const closed = !(now < Date.parse(round.expiresAt));
  return { closed, stale: closed || !(now < Date.parse(round.freshUntil ?? round.expiresAt)) };
}

export function freezeCandidates(feed: ScreenerFeed, previous: boolean, strategy: string,
  ranked: ReturnType<typeof rankCandidates>, batches: CandidateBatch[], now: Date): CandidateBatch[] {
  const target = nextTradingDate(feed.market, feed.tradeDate);
  if (previous || feed.delivery === "fallback" || feed.diagnostics.resumedFrom || feed.diagnostics.roundUnavailable
    || roundStatus(feed.diagnostics.round, now.valueOf()).stale || !target
    || !equitySessionClose(feed.market, feed.tradeDate) || exchangeClock(feed.market, now).date !== feed.tradeDate
    || !ranked.length) throw new Error("仅可留存当日扫描的候选");
  if (!ranked.some(row => Number.isFinite(row.score) && !isBeijingListing(row.stock)))
    throw new Error("暂无已评分且可核验的候选，未占用当日留存名额");
  if (batches.some((batch) => batch.date === feed.tradeDate)) throw new Error("当日已有记录，保留首次排名");
  const rows = ranked.map(({ stock, score, coverage }) => ({ symbol: stock.symbol, name: stock.name, score, coverage }));
  const batch = {
    market: feed.market, date: feed.tradeDate, target, snapshotAt: feed.fetchedAt, frozenAt: now.toISOString(),
    strategy, incomplete: feed.diagnostics.incomplete, rows,
  };
  const next = [batch, ...batches].slice(0, trackingLimit);
  if (!readBatches(JSON.stringify(next), feed.market)) throw new Error("快照时间或候选格式待核验");
  return next;
}

export function outcomeSummary(batch: CandidateBatch) {
  const changes = batch.rows.flatMap(({ result }) => result ? [(result.close / result.open - 1) * 100] : []);
  return {
    count: changes.length, total: batch.rows.length, up: changes.filter((value) => value > 0).length,
    mean: changes.length ? changes.reduce((sum, value) => sum + value, 0) / changes.length : null,
  };
}
