import { providerOk, readProviderText } from "./boundedText.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { hasMinuteGap, minuteRefreshIssue, usMinuteGaps } from "./minuteQuality.ts";
import { clockMinuteOfDay } from "./cnTradingSession.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { normalizeUSSymbol } from "./security.ts";
import type { RealtimeMinuteCandle, RealtimeSnapshot } from "./realtimeMarket.ts";
import { nextUSClose, usableUSMinute, usMinuteOffset, usMinuteSources } from "./usMinuteSession.ts";

export type USMinuteResult = Pick<RealtimeSnapshot, "minuteSupplement" | "minuteBackupNote"> & {
  code?: string;
  source: string; date: string; candles: RealtimeMinuteCandle[]; noTradeMinutes: string[]; fetchedAt: string;
};
type MinuteRow = { date: string; time: string; values: number[] };
const locations = new Map<string, { id: string; until: number }>();
const completed = new Map<string, USMinuteResult>();
const sinaEndpoint = "https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var%20_trendsight=/US_MinKService.getMinK";

async function readProvider(url: URL, signal: AbortSignal) {
  const response = await fetch(url, {
    cache: "no-store",
    headers: {
      Accept: "*/*",
      "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)",
      Referer: url.hostname.endsWith("eastmoney.com") ? "https://quote.eastmoney.com/" : "https://finance.sina.com.cn/stock/usstock/",
    },
    signal,
  });
  if (!providerOk(response)) throw new Error("分钟行情服务暂不可用");
  return readProviderText(response, 512 * 1024, signal);
}

async function eastmoneyId(code: string, signal: AbortSignal) {
  const hit = locations.get(code);
  if (hit && hit.until > Date.now()) return hit.id;
  const url = new URL("https://searchapi.eastmoney.com/api/suggest/get");
  url.search = new URLSearchParams({ input: code, type: "14", count: "10" }).toString();
  const matches: { Classify: string; Code: string; MktNum: string; QuoteID: string }[] = JSON.parse(await readProvider(url, signal))?.QuotationCodeTable?.Data;
  const entry = matches?.find((row) => row.Classify === "UsStock" && row.Code === code && /^(105|106|107)$/.test(row.MktNum)
    && row.QuoteID === row.MktNum + "." + code);
  if (!entry) throw new Error("未核验美股市场编号");
  if (locations.size >= 512) locations.delete(locations.keys().next().value!);
  locations.set(code, { id: entry.QuoteID, until: Date.now() + 6 * 3_600_000 });
  return entry.QuoteID;
}

function selectSession(rows: MinuteRow[], source: string, now: Date) {
  const local = exchangeClock("US", now);
  const candles = new Map<string, RealtimeMinuteCandle>();
  const noTrade = new Set<string>();
  let date = "";
  let conflict = "";
  for (const row of rows) {
    if (row.date < date) continue;
    const [open, close, high, low, volume, amount] = row.values;
    const bar = { time: row.time, open, close, high, low, volume, amount };
    const zero = volume === 0 && amount === 0 && usMinuteOffset(row.date, row.time) != null
      && row.date + " " + row.time + ":00" <= local.date + " " + local.time;
    if (!zero && !usableUSMinute(row.date, bar, local)) continue;
    if (date !== row.date) {
      candles.clear();
      noTrade.clear();
      conflict = "";
      date = row.date;
    }
    // A positive print supersedes a zero-volume placeholder. Never synthesize a candle.
    if (zero) {
      if (!candles.has(row.time)) noTrade.add(row.time);
      continue;
    }
    noTrade.delete(row.time);
    const prior = candles.get(bar.time);
    if (prior && (["open", "high", "low", "close"] as const)
      .some(key => prior[key].toFixed(4) !== bar[key].toFixed(4))) conflict = bar.time;
    candles.set(bar.time, bar);
  }
  if (conflict) throw new Error("美股分钟 " + conflict + " 同刻价格冲突");
  return { date, source, fetchedAt: now.toISOString(), noTradeMinutes: [...noTrade].sort(),
    candles: [...candles.values()].sort((a, b) => a.time.localeCompare(b.time)) };
}

function minuteNumber(value: unknown) {
  return typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
}

export function parseSinaUSMinutes(body: string, now = new Date(), code?: string) {
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end < start) throw new Error("未返回美股分钟数据");
  const rows = JSON.parse(body.slice(start, end + 1));
  if (!Array.isArray(rows) || rows.length > 4096) throw new Error("美股分钟数据格式异常");
  // Sina labels minute ends in New York time, spanning multiple sessions.
  return selectSession(rows.flatMap((row) => {
    if (code && [row?.symbol, row?.code].some(id => id != null && normalizeUSSymbol(id) !== code)) {
      throw new Error("美股分钟数据与请求证券不符");
    }
    if (typeof row?.d !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/.test(row.d)) return [];
    return [{ date: row.d.slice(0, 10), time: row.d.slice(11, 16), values: [row.o, row.c, row.h, row.l, row.v, row.a].map(minuteNumber) }];
  }), usMinuteSources.sina, now);
}

export function parseEastmoneyUSMinutes(
  payload: { data?: { code?: string; market?: number; klines?: string[] } }, id: string, now = new Date(),
) {
  const data = payload?.data;
  if (!data || data.market + "." + data.code !== id || !Array.isArray(data.klines) || data.klines.length > 480) {
    throw new Error("美股分钟数据与请求不匹配");
  }
  return selectSession(data.klines.flatMap((row) => {
    const [label, ...fields] = row.split(",");
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(label)) return [];
    // Eastmoney minute ends cross midnight in Beijing.
    const epoch = Date.parse(label.replace(" ", "T") + ":00+08:00");
    if (!Number.isFinite(epoch) || new Date(epoch + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ") !== label) return [];
    const stamp = exchangeClock("US", new Date(epoch));
    return [{ date: stamp.date, time: stamp.time.slice(0, 5), values: fields.slice(0, 6).map(minuteNumber) }];
  }), usMinuteSources.eastmoney, now);
}

async function fetchEastmoneyTrends(id: string, signal: AbortSignal) {
  const url = new URL("https://push2.eastmoney.com/api/qt/stock/trends2/get");
  url.search = new URLSearchParams({ secid: id, ndays: "1", iscr: "0",
    fields1: "f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13", fields2: "f51,f52,f53,f54,f55,f56,f57,f58" }).toString();
  const data = JSON.parse(await readProvider(url, signal))?.data;
  if (!Array.isArray(data?.trends) || data.trends.length > 480) throw new Error("美股分时数据格式异常");
  // The trend feed can repeat the previous price through empty intervals.
  // Require both positive volume and amount, or an explicit zero pair.
  const klines = data.trends.filter((row: string) => {
    const [volume, amount] = row.split(",").slice(5, 7).map(minuteNumber);
    return (volume > 0 && amount > 0) || (volume === 0 && amount === 0);
  });
  const minutes = parseEastmoneyUSMinutes({ data: { code: data.code, market: data.market, klines } }, id);
  return { ...minutes, source: usMinuteSources.eastmoneyTrends };
}

async function fetchUSMinutes(code: string, source: "sina" | "eastmoney", signal: AbortSignal, primary?: USMinuteResult) {
  const deadline = createRequestDeadline(signal, 1900);
  try {
    return await deadline.run(async () => {
      if (source === "sina") {
        const url = new URL(sinaEndpoint);
        url.search = new URLSearchParams({ symbol: code, type: "1", ___qn: "3" }).toString();
        return parseSinaUSMinutes(await readProvider(url, deadline.signal), new Date(), code);
      }
      const id = await eastmoneyId(code, deadline.signal);
      const url = new URL("https://push2his.eastmoney.com/api/qt/stock/kline/get");
      url.search = new URLSearchParams({ secid: id, klt: "1", fqt: "0", lmt: "390", end: "20500101",
        fields1: "f1,f2,f3,f4,f5,f6", fields2: "f51,f52,f53,f54,f55,f56,f57" }).toString();
      if (primary?.date) {
        const close = nextUSClose(primary.date);
        const observed = exchangeClock("US", new Date(primary.fetchedAt));
        const through = close && (observed.date > primary.date || observed.time >= close) ? close : observed.time.slice(0, 5);
        const rolled = observed.date > primary.date && nextUSClose(observed.date) && observed.time >= "09:30:00";
        const gaps = rolled ? [] : usMinuteGaps(primary.date, through, new Set([...primary.candles.map(bar => bar.time), ...primary.noTradeMinutes]));
        if (gaps.length) {
          // This endpoint accepts calendar dates and a trailing row count, not intraday timestamps.
          // Include one overlapping trade for price validation. Beijing dates can cross midnight.
          const first = gaps[0].from;
          const anchor = primary.candles.findLast(bar => bar.time < first)?.time ?? first;
          const day = primary.date.replaceAll("-", "");
          const next = new Date(Date.parse(primary.date) + 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
          url.searchParams.set("beg", day);
          url.searchParams.set("end", next);
          url.searchParams.set("lmt", String(Math.max(1, clockMinuteOfDay(through)! - clockMinuteOfDay(anchor)! + 1)));
        }
      }
      const backup = await readProvider(url, deadline.signal)
        .then(body => parseEastmoneyUSMinutes(JSON.parse(body), id)).catch(() => undefined);
      return backup;
    });
  } finally {
    deadline.dispose();
  }
}

function reuseUSMinutes(prior: USMinuteResult, now: Date) {
  const fetched = new Date(prior.fetchedAt);
  const age = now.getTime() - fetched.getTime();
  if (age < 0 || age >= 300_000) return false;
  const local = exchangeClock("US", now);
  if (local.date > prior.date && nextUSClose(local.date) && local.time >= "09:30:00") return false;
  if (age < 10_000) return true;
  const close = nextUSClose(prior.date);
  if (!close || (!prior.minuteSupplement && !prior.noTradeMinutes.length && prior.candles.at(-1)?.time === close && !hasMinuteGap(prior.candles, "US"))) return false;
  const stamp = exchangeClock("US", fetched);
  // Allow the initial closing prints to settle before backing off on historical gaps.
  return stamp.date > prior.date || (stamp.date === prior.date && clockMinuteOfDay(stamp.time)! > clockMinuteOfDay(close)!);
}

function needsMinuteBackup(result: USMinuteResult) {
  if (!result.candles.length || result.noTradeMinutes.length || hasMinuteGap(result.candles, "US")) return true;
  // A continuous prefix still misses the tail after the exchange closes.
  const close = nextUSClose(result.date);
  if (!close || result.candles.at(-1)!.time === close) return false;
  const observed = exchangeClock("US", new Date(result.fetchedAt));
  return observed.date > result.date || (observed.date === result.date && observed.time >= close + ":00");
}

function selectMinuteEvidence(primary: USMinuteResult, backup: USMinuteResult): USMinuteResult {
  const trends = backup.source === usMinuteSources.eastmoneyTrends;
  const skipped = (reason: string) => ({ ...primary, minuteBackupNote: (trends ? "东方财富分时" : "东方财富分钟 K") + reason });
  if (!backup.date) return skipped("未返回有效分钟");
  if (primary.date !== backup.date) return !trends && backup.date > primary.date ? backup : skipped("与主源交易日不符，未补入");
  const printed = new Map(primary.candles.map(bar => [bar.time, bar.close]));
  const occupied = new Set([...printed.keys(), ...primary.noTradeMinutes]);
  const bars = new Map(backup.candles.map(bar => [bar.time, bar.close]));
  const zeros = new Set(backup.noTradeMinutes);
  // Stitch only after a same-minute price check. Disjoint or contradictory
  // series cannot establish that the providers used comparable minute labels.
  let matched = false;
  for (const [time, close] of printed) {
    const alternate = bars.get(time);
    if (alternate == null) continue;
    if (alternate.toFixed(4) !== close.toFixed(4)) return skipped(`与新浪 ${time} 收价不符（${alternate} / ${close}），未补入`);
    matched = true;
  }
  // Prefer a single provider when it accounts for the entire observed series.
  // A backup zero cannot displace a known trade. The trend feed is display-only.
  if (!trends && primary.candles.every(bar => bars.has(bar.time))
    && primary.noTradeMinutes.every(time => bars.has(time) || zeros.has(time))
    && (bars.size > printed.size || bars.size + zeros.size > occupied.size)) return backup;
  if (!matched) return skipped("无可核对的同刻成交，未补入");
  const added = backup.candles.filter(bar => !occupied.has(bar.time));
  const noTrade = backup.noTradeMinutes.filter(time => !occupied.has(time));
  if (!added.length && !noTrade.length) return skipped("无新增分钟");
  return {
    date: primary.date, source: usMinuteSources.supplemented, fetchedAt: backup.fetchedAt,
    candles: [...primary.candles, ...added].sort((a, b) => a.time.localeCompare(b.time)),
    noTradeMinutes: [...primary.noTradeMinutes, ...noTrade].sort(),
    minuteSupplement: {
      primaryFetchedAt: primary.fetchedAt, source: backup.source, fetchedAt: backup.fetchedAt,
      traded: added.map(bar => bar.time), noTrade,
    },
  };
}

// Minline labels interval starts. Only the explicit volume field can explain
// a missing interval. Its carried prices and the extra close slot are not bars.
export function explainSinaZeros(body: string, code: string, primary: USMinuteResult) {
  if (primary.source !== usMinuteSources.sina || (primary.code && primary.code !== code)) return primary;
  const result = JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1));
  const row = result?.minline_1?.[0];
  if (!row || !Array.isArray(row.first_min) || row.first_min.length !== 5 || !Array.isArray(row.other_min)
    || row.other_min.length > 390 || row.first_min[0] !== primary.date || row.first_min[1] !== "09:30:00"
    || [row.symbol, row.code, result.symbol, result.code].some(id => id != null && normalizeUSSymbol(id) !== code)) return primary;
  const slots = [row.first_min.slice(3), ...row.other_min];
  const bars = new Map(primary.candles.map(bar => [bar.time, bar]));
  const last = primary.candles.at(-1)?.time;
  const endOfBars = last && usMinuteOffset(primary.date, last);
  if (!endOfBars || slots.length < endOfBars || bars.size < 2) return primary;
  // After the close, explicit zero-volume intervals can also explain the
  // trailing gap. Never use the extra close slot or future placeholders.
  const clock = exchangeClock("US", new Date(primary.fetchedAt));
  const close = nextUSClose(primary.date);
  const closed = close && primary.date + " " + close + ":00" <= clock.date + " " + clock.time;
  const through = closed ? Math.min(slots.length, usMinuteOffset(primary.date, close)!) : endOfBars;
  const zero = new Set(primary.noTradeMinutes);
  const before = zero.size;
  let matches = 0, volumeDiff = 0;
  for (let i = 0; i < through; i++) {
    const item = slots[i];
    if (!Array.isArray(item) || item.length !== 2) return primary;
    const price = minuteNumber(item[0]), volume = minuteNumber(item[1]);
    if (!Number.isSafeInteger(volume) || volume < 0 || !(price > 0 && Number.isFinite(price))) return primary;
    const end = 571 + i;
    const time = String(Math.floor(end / 60)).padStart(2, "0") + ":" + String(end % 60).padStart(2, "0");
    const bar = bars.get(time);
    if (bar) {
      if (!volume || price.toFixed(4) !== bar.close.toFixed(4)) return { ...primary,
        minuteBackupNote: "新浪分时 " + time + " 与分钟 K 不一致，未补入" };
      if (volume !== bar.volume) volumeDiff++;
      else matches++;
    } else if (volume === 0) zero.add(time);
    else if (zero.has(time)) return primary;
  }
  if (matches < 2 || zero.size === before) return primary;
  return { ...primary, noTradeMinutes: [...zero].sort(),
    minuteBackupNote: "新浪同日分时明确零量 " + (zero.size - before) + " 分钟，仅供查看"
      + (volumeDiff ? " · " + volumeDiff + " 根有量分钟的成交量有差异，保留原 K" : "") };
}

async function checkSinaZeros(code: string, primary: USMinuteResult, signal: AbortSignal) {
  const deadline = createRequestDeadline(signal, 1800);
  try {
    const url = new URL("https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var%20_trendsight=/US_MinlineService.getMinline");
    url.searchParams.set("symbol", code);
    const body = await deadline.run(() => readProvider(url, deadline.signal));
    return explainSinaZeros(body, code, primary);
  } catch { return primary; }
  finally { deadline.dispose(); }
}

export async function loadUSMinutes(code: string, signal: AbortSignal, quote?: Promise<RealtimeSnapshot>) {
  signal.throwIfAborted();
  const prior = completed.get(code);
  if (prior && reuseUSMinutes(prior, new Date())) return prior;
  let last: USMinuteResult | undefined;
  for (const source of ["sina", "eastmoney"] as const) {
    let result = await fetchUSMinutes(code, source, signal, last).catch(() => undefined);
    // A stalled K-line request must not consume the trend endpoint's deadline.
    if (source === "eastmoney" && !result?.date && last?.candles.length) {
      const fallback = createRequestDeadline(signal, 2500);
      try {
        result = await fallback.run(async () => fetchEastmoneyTrends(await eastmoneyId(code, fallback.signal), fallback.signal))
          .catch(() => undefined);
      } finally { fallback.dispose(); }
    }
    signal.throwIfAborted();
    if (!result) {
      if (last) last = { ...last, minuteBackupNote: "东方财富备用分钟未取得或校验失败" };
      continue;
    }
    last = last ? selectMinuteEvidence(last, result) : result;
    if (source === "eastmoney") break;
    if (needsMinuteBackup(last)) continue;
    // Only compare an intraday prefix to the actual quote, which may itself
    // be delayed. Both downloads still start in parallel.
    const snapshot = await quote;
    signal.throwIfAborted();
    if (!snapshot || (snapshot.date === last.date && !minuteRefreshIssue({
      ...snapshot, minuteCandles: last.candles, minuteStatus: "ready", minuteFetchedAt: last.fetchedAt, minuteSource: last.source,
    }, "US"))) break;
  }
  if (last?.source === usMinuteSources.sina && last.candles.length >= 2 && needsMinuteBackup(last)) {
    last = await checkSinaZeros(code, last, signal);
    signal.throwIfAborted();
  }
  if (last) last = { ...last, code };
  if (last && (last.candles.length || last.noTradeMinutes.length)) {
    // Another request can finish while this one waits for the backup. Compare
    // primary observations so a late supplement cannot roll back a newer feed.
    const current = completed.get(code);
    if (current) {
      const cachedAt = current.minuteSupplement?.primaryFetchedAt ?? current.fetchedAt;
      const incomingAt = last.minuteSupplement?.primaryFetchedAt ?? last.fetchedAt;
      if (current.date > last.date || (current.date === last.date && (cachedAt > incomingAt
        || (cachedAt === incomingAt && current.candles.length >= last.candles.length)))) return last;
    } else if (completed.size >= 128) completed.delete(completed.keys().next().value!);
    completed.set(code, last);
  }
  return last;
}

export function combineUSMinutes(quote: RealtimeSnapshot, minutes?: USMinuteResult): RealtimeSnapshot {
  // Neither another listing nor a new session can supply missing quote evidence.
  const ready = minutes && (!minutes.code || minutes.code === quote.code)
    && minutes.date === quote.date && (minutes.candles.length > 0 || minutes.noTradeMinutes.length > 0);
  return { ...quote, minuteSource: minutes?.source ?? usMinuteSources.unavailable,
    minuteStatus: ready ? "ready" : minutes ? "empty" : "error",
    minuteFetchedAt: minutes?.fetchedAt,
    minuteBackupNote: ready ? minutes.minuteBackupNote : undefined,
    minuteSupplement: ready ? minutes.minuteSupplement : undefined,
    noTradeMinutes: ready ? minutes.noTradeMinutes : undefined,
    minuteCandles: ready ? minutes.candles : [] };
}
