// Public CN feeds often supply both a bare code and a venue-specific identifier.
// Check both when present, since the same six digits can also identify an index.
export function cnStockVenue(code: string) {
  return /^[569]/.test(code) ? "sh" : "sz";
}

export function eastmoneyStockMarket(code: string) {
  return cnStockVenue(code) === "sh" ? "1" : "0";
}

export function parseCnStockCode(value: unknown): string {
  const match = String(value ?? "").trim().toLowerCase().match(/^(sh|sz)?(\d{6})(?:\.(sh|sz))?$/);
  if (!match) return "";
  const [, prefix, code, suffix] = match;
  // Beijing stocks and Shenzhen benchmark indexes have separate data paths.
  // Keep SSE/SZSE funds such as 510300 and 159915 available.
  if (/^(?:[48]|920|399|200|900)/.test(code)) return "";
  const venue = cnStockVenue(code);
  return (prefix && prefix !== venue) || (suffix && suffix !== venue) ? "" : code;
}

export function validMarketDay(date: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))
    && new Date(date).toISOString().slice(0, 10) === date;
}

export function validMarketTime(time: string) {
  return /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time);
}

// Sina's default K-line rows have only a timestamp and OHLCV. If a row
// supplies security metadata it must agree with the requested exchange.
export function matchesCnSeries(row: { symbol?: unknown; code?: unknown }, symbol: string) {
  return [row.symbol, row.code].every(value => {
    if (value === undefined) return true;
    if (typeof value !== "string" && typeof value !== "number") return false;
    const id = String(value).trim().toLowerCase();
    return id === symbol || id === symbol.slice(2) || id === symbol.slice(2) + "." + symbol.slice(0, 2);
  });
}

export function validCnPrices(open: number, high: number, low: number, close: number) {
  return low > 0 && low <= Math.min(open, close) && high >= Math.max(open, close) && Number.isFinite(high);
}

export function marketNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(text)) return null;
  const n = Number(text);
  // Nonzero values below the representable range must not become genuine zeros.
  if (!Number.isFinite(n) || (n === 0 && /[1-9]/.test(text.split(/[Ee]/, 1)[0]))) return null;
  return n;
}
