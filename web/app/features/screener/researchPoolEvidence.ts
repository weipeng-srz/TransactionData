import { equitySessionClose } from "../../lib/equitySessions.ts";
import { exchangeClock } from "../../lib/quoteEvidence.ts";
import type { ScreenerFeed, ScreenerOpportunity } from "../../lib/screenerTypes";

/** Only the public facts used to explain this opportunity score. Never persist a scan token. */
export type PoolScoreEvidence = {
  evaluationDate: string;
  modelVersion: string;
  tradeDate: string;
  quoteDate: string;
  fetchedAt: string;
  source: string;
  quoteStatus: string;
  snapshotModel: string;
  scope: string;
};

type Observation = Pick<ScreenerOpportunity, "market" | "symbol" | "score" | "risk"> & {
  addedAt: string;
  scoreEvidence?: PoolScoreEvidence;
};

const field = (value: unknown) => typeof value === "string" && value.length <= 300 ? value.trim() : "";

export function capturePoolEvidence(stock: ScreenerOpportunity, feed?: ScreenerFeed, scope?: string): PoolScoreEvidence | undefined {
  if (!feed || feed.market !== stock.market) return;
  return {
    evaluationDate: field(stock.audit?.evaluationDate), modelVersion: field(stock.audit?.modelVersion),
    tradeDate: field(feed.tradeDate), quoteDate: field(stock.quoteEvidence?.tradeDate),
    fetchedAt: field(feed.fetchedAt), source: field(feed.source), quoteStatus: field(feed.quoteStatus),
    snapshotModel: field(feed.diagnostics.modelVersion), scope: field(scope),
  };
}

function instant(value: unknown) {
  const text = field(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(text)) return NaN;
  const date = new Date(text);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 19) === text.slice(0, 19) ? date.valueOf() : NaN;
}

function localTime(value: unknown) {
  const time = instant(value);
  if (!Number.isFinite(time)) return "未知";
  const { date, time: clock } = exchangeClock("CN", new Date(time));
  return `${date} ${clock} 北京时间`;
}

export function poolEvidenceLabel(proof?: PoolScoreEvidence) {
  if (!proof) return "评分日未知";
  const date = field(proof.evaluationDate);
  const day = Number.isFinite(instant(date + "T00:00:00Z")) ? `评分日 ${date}` : "评分日未知";
  return `${day} · ${field(proof.modelVersion) || "模型未知"}`;
}

export function poolEvidenceDetails(proof?: PoolScoreEvidence) {
  if (!proof) return "来源未知";
  const source = field(proof.source);
  return [
    `快照交易日 ${field(proof.tradeDate) || "未知"}`, `报价日 ${field(proof.quoteDate) || "未知"}`,
    proof.snapshotModel !== proof.modelVersion && `快照模型 ${field(proof.snapshotModel) || "未知"}`,
    `采集 ${localTime(proof.fetchedAt)}`, field(proof.scope), field(proof.quoteStatus) || "行情状态未知",
    source ? `来源 ${source}` : "来源未知",
  ].filter(Boolean).join(" · ");
}

export function poolReviewContext(entry: Observation) {
  const score = Number.isFinite(entry.score) ? entry.score : "—";
  const risk = Number.isFinite(entry.risk) ? entry.risk : "—";
  return `研究池 ${entry.market} ${entry.symbol} · 入池 ${localTime(entry.addedAt)} · 机会分 ${score} · 风险 ${risk} · ${poolEvidenceLabel(entry.scoreEvidence)} · ${poolEvidenceDetails(entry.scoreEvidence)}`;
}

export function poolScoreChange(entry: Observation, stock?: ScreenerOpportunity, current?: PoolScoreEvidence) {
  const original = entry.scoreEvidence;
  if (!stock || ![stock.score, entry.score].every(score => Number.isFinite(score) && score >= 0 && score <= 100)) return "变化待核验";
  if (!original || !current || !field(original.source) || !field(current.source)) return "来源未知，暂停比较";
  if (stock.market !== entry.market || stock.symbol !== entry.symbol) return "证券不符，暂停比较";
  if (![original.modelVersion, current.modelVersion, original.snapshotModel, current.snapshotModel].every(field)) return "模型未知，暂停比较";
  if (original.modelVersion !== current.modelVersion || original.modelVersion !== original.snapshotModel
    || current.modelVersion !== current.snapshotModel) return "模型版本不同，暂停比较";
  const before = instant(original.fetchedAt), after = instant(current.fetchedAt);
  if (![original, current].every((proof, index) => {
    const day = field(proof.evaluationDate);
    const stamp = index === 0 ? before : after;
    return day === proof.tradeDate && day === proof.quoteDate && equitySessionClose(entry.market, day)
      && Number.isFinite(stamp) && day <= exchangeClock(entry.market, new Date(stamp)).date;
  }) || current.evaluationDate < original.evaluationDate || after < before) return "日期不可比，暂停比较";
  if (original.source !== current.source) return "来源不同，暂停比较";
  if (after === before) return current.evaluationDate === original.evaluationDate && stock.score === entry.score
    ? "同一快照" : "快照冲突，暂停比较";
  const delta = stock.score - entry.score;
  return `变化 ${delta > 0 ? "+" : ""}${delta} 分`;
}
