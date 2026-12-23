import type { SignalSeries } from "../../lib/signalEvidence";
import type { QuoteEvidence } from "../../lib/quoteEvidence";
import type { Candle, IntentAnalysis } from "../../lib/market";
import type { NewsItem } from "../../lib/news";
import type { NextDayPredictionReport } from "../../lib/nextDayPrediction";
import type { StockScoreReport } from "../../lib/stockScore";
import type { HoldingDailyHistory } from "../../lib/holdingDailyLevels";

export type QuoteStatus = "idle" | "loading" | "ready" | "error";

export type PortfolioQuote = Pick<QuoteEvidence, "code" | "minuteSource" | "minuteCandles" | "minuteStatus" | "minuteFetchedAt"> & {
  profitPending?: string;
  priceReview?: import("../../lib/corporateActions").PriceReview;
  status: QuoteStatus;
  partial: boolean;
  candles: Candle[];
  price: number | null;
  previousClose: number | null;
  change: number | null;
  changePct: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  volume: number | null;
  amount: number | null;
  turnoverPct: number | null;
  date: string;
  time: string;
  marketStatus: string;
  source: string;
  quoteKind?: QuoteEvidence["quoteKind"];
  fetchedAt?: string;
  quoteRefreshFailed?: boolean;
  realtimeFetch?: "loading" | "ready" | "error";
  minuteFetch?: { status: "ready" | import("../../lib/minuteQuality").MinuteIssue; updatedAt: string; source: string; coverage?: string };
  dailyFetch?: QuoteStatus | "delayed";
  dailyError?: string;
  dailyRequestedAt?: number;
  dailyHistory?: HoldingDailyHistory;
  dailyHistoryRetained?: boolean;
  minuteSignals?: SignalSeries;
  dailySignals?: SignalSeries;
  error: string;
  score: StockScoreReport | null;
  intent: IntentAnalysis | null;
  predictionStatus: QuoteStatus;
  prediction: NextDayPredictionReport | null;
  newsItems: NewsItem[];
  newsStatus: QuoteStatus;
  newsError: string;
  technicalSignal: {
    side: "B" | "S";
    date: string;
    price: number;
    score: number;
    reasons: string[];
  } | null;
};

