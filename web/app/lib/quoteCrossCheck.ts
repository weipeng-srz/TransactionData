/** One provider's own unadjusted quote. Keep both clocks even when the checks disagree. */
export type QuoteObservation = {
  provider: string;
  code: string;
  date: string;
  time: string;
  fetchedAt: string;
  price: number;
  previousClose: number | null;
  open: number;
  high: number;
  low: number;
  volume: number;
  amount: number | null;
  /** Original provider strings, including trailing zeros. */
  usRawPrices?: Record<"price" | "open" | "high" | "low", string>;
  limits?: { upper: number; lower: number };
  /** Resolution after conversion to shares and local currency. */
  volumeStep?: number;
  amountStep?: number;
};

export type QuoteCrossCheck = {
  status: "matched" | "conflict" | "incomparable" | "unavailable";
  detail: string;
  primary: QuoteObservation;
  secondary?: QuoteObservation;
  /** Price evidence only. Volume, turnover and the independent daily review still apply. */
  settlement?: {
    listing: string;
    updatedAt: string;
    close: "matched" | "rounded" | "conflict";
    ohlc: "matched" | "rounding-candidate" | "conflict";
    rounding: Array<{ field: "open" | "high" | "low"; regular: string; daily: string; quote: string }>;
  };
};
