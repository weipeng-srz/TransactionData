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
  /** Resolution after conversion to shares and local currency. */
  volumeStep?: number;
  amountStep?: number;
};

export type QuoteCrossCheck = {
  status: "matched" | "conflict" | "incomparable" | "unavailable";
  detail: string;
  primary: QuoteObservation;
  secondary?: QuoteObservation;
};
