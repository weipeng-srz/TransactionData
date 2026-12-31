import { equitySessionClose, getHoldingDailySession, previousEquitySessions } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";

const usTimezone = "America/New_York";

export type USMarketPhase = "盘前" | "盘中" | "盘后" | "夜盘" | "周末休市" | "节假日休市" | "提前休市" | "日历待核验";

export type USIndexDefinition = {
  id: string;
  code: string;
  name: string;
  cashSymbol: string;
  extendedSymbol: string;
  extendedCode: string;
  futureSymbol: string;
  futureCode: string;
  futureName: string;
  map?: { longitude: number; latitude: number; anchor: "top" | "right" | "bottom" | "left" };
};

export type USIndexSessionQuote = {
  id: string;
  code: string;
  name: string;
  city: "纽约";
  country: "美国";
  phase: USMarketPhase;
  phaseValue: number | null;
  phaseChangePct: number | null;
  phaseUpdatedAt: string;
  phaseInstrument: string;
  phaseIsProxy: boolean;
  phaseIssue?: string;
  closePrice: number | null;
  closeLabel: "上一交易日收盘" | "最近现货收盘" | "最近现货快照";
  cashPrice: number | null;
  cashChangePct: number | null;
  cashUpdatedAt: string;
  map?: USIndexDefinition["map"];
};

export const US_INDEXES: USIndexDefinition[] = [
  { id: "dow", code: "DJI", name: "道琼斯工业指数", cashSymbol: "gb_$dji", extendedSymbol: "gb_dia", extendedCode: "DIA", futureSymbol: "hf_YM", futureCode: "YM", futureName: "道指期货", map: { longitude: -74.0113, latitude: 40.7069, anchor: "bottom" } },
  { id: "sp500", code: "SPX", name: "标普 500", cashSymbol: "gb_inx", extendedSymbol: "gb_spy", extendedCode: "SPY", futureSymbol: "hf_ES", futureCode: "ES", futureName: "标普 500 期货" },
  { id: "nasdaq", code: "IXIC", name: "纳斯达克综合指数", cashSymbol: "gb_ixic", extendedSymbol: "gb_oneq", extendedCode: "ONEQ", futureSymbol: "hf_NQ", futureCode: "NQ", futureName: "纳指期货" },
  { id: "nasdaq100", code: "NDX", name: "纳斯达克 100", cashSymbol: "gb_ndx", extendedSymbol: "gb_qqq", extendedCode: "QQQ", futureSymbol: "hf_NQ", futureCode: "NQ", futureName: "纳指期货" },
  { id: "sox", code: "SOX", name: "费城半导体指数", cashSymbol: "gb_sox", extendedSymbol: "gb_soxx", extendedCode: "SOXX", futureSymbol: "hf_NQ", futureCode: "NQ", futureName: "纳指期货（相关代理）" },
];

export const US_QUOTE_SYMBOLS = [...new Set(US_INDEXES.flatMap((item) => [item.cashSymbol, item.extendedSymbol, item.futureSymbol]))];

export function parseUSMarketResponse(body: string, now = new Date()): USIndexSessionQuote[] {
  const payloads = parsePayloads(body);
  const phase = resolveUSMarketPhase(now);
  const lastClose = latestCashSession(now);

  return US_INDEXES.flatMap((definition) => {
    const cash = parseCashQuote(payloads.get(definition.cashSymbol));
    if (!cash) return [];
    const extended = parseExtendedQuote(payloads.get(definition.extendedSymbol), now);
    const future = parseFutureQuote(payloads.get(definition.futureSymbol));
    const verifiedClose = lastClose && isCashClose(cash.updatedAt, lastClose, now);
    const closeLabel = phase === "盘中" ? "上一交易日收盘" : verifiedClose ? "最近现货收盘" : "最近现货快照";

    let phaseValue: number | null = cash.price;
    let phaseChangePct: number | null = cash.changePct;
    let phaseUpdatedAt = cash.updatedAt;
    let phaseInstrument = `${definition.code} 现货指数`;
    let phaseIsProxy = false;

    if (phase === "盘前" || phase === "盘后") {
      if (extended) {
        phaseValue = extended.price;
        phaseChangePct = extended.changePct;
        phaseUpdatedAt = extended.updatedAt;
        phaseInstrument = `${definition.extendedCode} ETF 延长时段代理`;
        phaseIsProxy = true;
      } else {
        phaseInstrument = `${definition.code} ${closeLabel} · 等待${phase}报价`;
      }
    } else if (phase === "夜盘") {
      if (future) {
        phaseValue = future.price;
        phaseChangePct = future.changePct;
        phaseUpdatedAt = future.updatedAt;
        phaseInstrument = `${definition.futureCode} ${definition.futureName} · 夜盘代理`;
        phaseIsProxy = true;
      } else {
        phaseInstrument = `${definition.code} ${closeLabel} · 等待夜盘报价`;
      }
    } else if (phase !== "盘中") {
      phaseInstrument = `${definition.code} ${closeLabel}`;
    }

    const phaseIssue = checkPhaseQuote(phase, phaseIsProxy, phaseUpdatedAt, phaseChangePct, now);
    const closePrice = phase === "盘中" ? (phaseIssue ? null : cash.previousClose) : verifiedClose ? cash.price : null;
    return [{
      id: definition.id,
      code: definition.code,
      name: definition.name,
      city: "纽约",
      country: "美国",
      phase,
      phaseValue,
      phaseChangePct,
      phaseUpdatedAt,
      phaseInstrument,
      phaseIsProxy,
      phaseIssue,
      closePrice,
      closeLabel,
      cashPrice: cash.price,
      cashChangePct: cash.changePct,
      cashUpdatedAt: cash.updatedAt,
      map: definition.map,
    }];
  });
}

function latestCashSession(now: Date) {
  const session = getHoldingDailySession("US", now);
  if (!session) return null;
  if (session.date !== session.localDate || session.localTime >= session.closeTime) return session.date;
  return previousEquitySessions("US", session.date, 1)[0];
}

// The quote omits the year. Use the expected market date and round-trip
// through New York to reject impossible dates and the wrong DST abbreviation.
function usCashEpoch(stamp: string, year: string) {
  const parts = stamp.match(/^([A-Z][a-z]{2})\s+(\d{1,2})\s+(0?[1-9]|1[0-2]):([0-5]\d)\s*(AM|PM)\s+(EST|EDT)$/);
  if (!parts) return NaN;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(parts[1]);
  if (month < 0) return NaN;
  const hour = Number(parts[3]) % 12 + (parts[5] === "PM" ? 12 : 0);
  const epoch = Date.UTC(Number(year), month, Number(parts[2]), hour + (parts[6] === "EST" ? 5 : 4), Number(parts[4]));
  const clock = exchangeClock("US", new Date(epoch));
  const date = `${year}-${String(month + 1).padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
  return clock.date === date && clock.time === `${String(hour).padStart(2, "0")}:${parts[4]}:00` ? epoch : NaN;
}

function isCashClose(stamp: string, date: string, now: Date) {
  const epoch = usCashEpoch(stamp, date.slice(0, 4));
  const close = equitySessionClose("US", date);
  if (!close || !Number.isFinite(epoch) || epoch > now.getTime()) return false;
  const clock = exchangeClock("US", new Date(epoch));
  return clock.date === date && clock.time >= close;
}

// Quality guard for the mood calculation. Keep an available raw quote visible with its warning.
function checkPhaseQuote(phase: USMarketPhase, proxy: boolean, updatedAt: string, change: number | null, now: Date) {
  if (phase.endsWith("休市")) return "休市";
  if (phase === "日历待核验") return phase;
  if (phase !== "盘中" && !proxy) return "代理缺失或日期过期";
  if (change == null) return "涨跌幅缺失";
  if (proxy && Math.abs(change) >= 5) return "代理波动异常（绝对涨跌幅 ≥5%）";
  // Sina futures use a Beijing timestamp. US instruments give a local date and EST/EDT.
  let epoch = NaN;
  if (phase === "夜盘" && /^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)?$/.test(updatedAt)) {
    epoch = Date.parse(updatedAt.replace(" ", "T") + "+08:00");
    if (Number.isFinite(epoch)) {
      const clock = exchangeClock("CN", new Date(epoch));
      if (!`${clock.date} ${clock.time}`.startsWith(updatedAt)) return "时间待核验";
    }
  } else if (phase !== "夜盘") {
    epoch = usCashEpoch(updatedAt, exchangeClock("US", now).date.slice(0, 4));
  }
  const age = (now.getTime() - epoch) / 60_000;
  if (!Number.isFinite(age) || age < -5) return "时间待核验";
  if (age > 30 || resolveUSMarketPhase(new Date(epoch)) !== phase) return "报价超时或跨时段";
  return undefined;
}

/** A retained proxy must also age out on screen, independently of cash breadth. */
export function currentProxyIssue(quote: USIndexSessionQuote, now: Date) {
  return quote.phaseIssue ?? checkPhaseQuote(quote.phase, quote.phaseIsProxy, quote.phaseUpdatedAt, quote.phaseChangePct, now);
}

/** Don't infer a year from an unverified close remaining on screen over New Year. */
export function knownUSCashTime(quote: USIndexSessionQuote, collected: Date) {
  const date = quote.phase === "盘中" ? exchangeClock("US", collected).date
    : quote.closeLabel === "最近现货收盘" ? latestCashSession(collected) : undefined;
  if (!date) return undefined;
  const epoch = usCashEpoch(quote.cashUpdatedAt, date.slice(0, 4));
  return epoch <= collected.getTime() && exchangeClock("US", new Date(epoch)).date === date ? epoch : undefined;
}

// Open breadth compares simultaneous cash observations. The separate, more
// permissive sentiment/proxy thresholds in checkPhaseQuote do not apply here.
export const openBreadthMaxAgeMs = 20 * 60_000;

export function hasCurrentUSCashQuote(quote: USIndexSessionQuote | undefined, collected: Date | null, asOf = collected): boolean {
  if (!quote || quote.phase !== "盘中" || quote.phaseIsProxy || quote.phaseIssue) return false;
  if (!collected) return true;
  const epoch = usCashEpoch(quote.cashUpdatedAt, exchangeClock("US", collected).date.slice(0, 4));
  return epoch <= collected.getTime() && (asOf ?? collected).getTime() - epoch < openBreadthMaxAgeMs
    && resolveUSMarketPhase(new Date(epoch)) === "盘中";
}

export function usIndexEvidence(quote: USIndexSessionQuote | undefined, name: string) {
  const signed = (value: number | null) => value == null ? "—" : `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
  if (!quote) return { cash: `${name} 现货 —`, detail: `${name} · 新浪财经暂无行情`, input: null };
  const cash = `${name} ${quote.phase === "盘中" ? "现货" : quote.closeLabel} ${signed(quote.cashChangePct)}`;
  const proxy = quote.phaseIsProxy ? `${quote.phaseInstrument.split(" ")[0]} ${quote.phase}代理` : "";
  const phase = proxy ? `${proxy} ${signed(quote.phaseChangePct)} · ${quote.phaseUpdatedAt}${quote.phase === "夜盘" ? " 北京时间" : ""}` : quote.phase;
  const detail = `${cash} · ${quote.cashUpdatedAt || "时刻未知"} ｜ ${phase}${quote.phaseIssue ? ` · ${quote.phaseIssue}` : ""} · 新浪财经`;
  const usable = !quote.phaseIssue && (quote.phase === "盘中" || quote.phaseIsProxy);
  return { cash, detail, inputLabel: proxy || `${name}现货`, input: usable ? quote.phaseChangePct : null };
}

export function resolveUSMarketPhase(now: Date): USMarketPhase {
  const { date, time } = exchangeClock("US", now);
  const localDay = new Date(date + "T00:00:00Z");
  const weekday = localDay.getUTCDay();
  if (weekday === 6 || (weekday === 0 && time < "18:00:00") || (weekday === 5 && time >= "20:00:00")) return "周末休市";
  // Evening futures are a directional proxy for the next session only.
  const nextSession = weekday === 0 || time >= "20:00:00";
  if (nextSession) localDay.setUTCDate(localDay.getUTCDate() + 1);
  const close = equitySessionClose("US", localDay.toISOString().slice(0, 10));
  if (close === undefined) return "日历待核验";
  if (close === null) return "节假日休市";
  if (nextSession || time < "04:00:00") return "夜盘";
  if (time < "09:30:00") return "盘前";
  if (time < close) return "盘中";
  if (close === "13:00:00" && time >= "17:00:00") return "提前休市";
  return "盘后";
}

// One response may contain a symbol more than once. Do not let ordering
// choose its price, even if a third row repeats one of the conflicting rows.
export function parsePayloads(body: string): Map<string, string> {
  const payloads = new Map<string, string>();
  const conflicts = new Set<string>();
  const pattern = /var hq_str_([\w$]+)="([^"\r\n]*)";/g;
  for (const [, symbol, payload] of body.matchAll(pattern)) {
    if (conflicts.has(symbol)) continue;
    if (payloads.has(symbol) && payloads.get(symbol) !== payload) {
      conflicts.add(symbol);
      payloads.delete(symbol);
    } else {
      payloads.set(symbol, payload);
    }
  }
  return payloads;
}

function parseCashQuote(payload: string | undefined) {
  if (!payload) return null;
  const fields = payload.split(",").map((item) => item.trim());
  const price = finiteNumber(fields[1]);
  const changePct = finiteNumber(fields[2]);
  const previousClose = finiteNumber(fields[26]);
  if (!fields[2] || price == null || price <= 0 || changePct == null || changePct <= -100) return null;
  return { price, changePct, previousClose: previousClose && previousClose > 0 ? previousClose : null, updatedAt: fields[25] || fields[3] || "" };
}

function parseExtendedQuote(payload: string | undefined, now: Date) {
  if (!payload) return null;
  const fields = payload.split(",").map((item) => item.trim());
  const price = finiteNumber(fields[21]);
  const changePct = finiteNumber(fields[22]);
  const updatedAt = fields[24] || "";
  if (!fields[22] || price == null || price <= 0 || changePct == null || !isCurrentUSDate(updatedAt, now)) return null;
  return { price, changePct, updatedAt };
}

function parseFutureQuote(payload: string | undefined) {
  if (!payload) return null;
  const fields = payload.split(",").map((item) => item.trim());
  const price = finiteNumber(fields[0]);
  const reference = finiteNumber(fields[7]);
  if (price == null || price <= 0) return null;
  const changePct = reference && reference > 0 ? ((price - reference) / reference) * 100 : null;
  return { price, changePct, updatedAt: [fields[12], fields[6]].filter(Boolean).join(" ") };
}

function isCurrentUSDate(value: string, now: Date): boolean {
  const match = value.match(/^([A-Z][a-z]{2})\s+(\d{1,2})\b/);
  if (!match) return false;
  const local = new Intl.DateTimeFormat("en-US", { timeZone: usTimezone, month: "short", day: "numeric" }).formatToParts(now);
  const month = local.find((item) => item.type === "month")?.value;
  const day = local.find((item) => item.type === "day")?.value;
  return match[1] === month && Number(match[2]) === Number(day);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
