export const sessionNames = { overnight: "夜盘", pre: "盘前", regular: "盘中", post: "盘后" } as const;
export type USSession = keyof typeof sessionNames;
export type USSessionBar = {
  at: string; // ISO UTC start of the interval
  date: string; time: string; // New York YYYY-MM-DD, HH:mm
  session: USSession;
  open: number; high: number; low: number; close: number; volume: number;
  minutes: number; source: string; vwap?: number;
};
export type USSessionData = {
  code: string; asOf: string; bars: USSessionBar[];
  issues: string[];
  /** No provider for this session returned a usable response, even an empty one. */
  unavailable?: USSession[];
};
