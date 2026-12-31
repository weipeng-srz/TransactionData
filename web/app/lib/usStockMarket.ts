import { providerOk, readProviderText } from "./boundedText.ts";
import { dailyResponse } from "./dailyTransport.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { isUSStockSymbol, normalizeUSSymbol } from "./security.ts";
import { resolveUSName } from "./usStockLookup.ts";
import { adjustUSDailyRows, fetchUSActionFile } from "./usCorporateActions.ts";
import { usAmountOutOfRange } from "./usDailyAmount.ts";
import { exchangeCorrections } from "./corporateActions.ts";
import { dailyReviewSession } from "./holdingDailyLevels.ts";
import { officialUSCloses, publicUSClose } from "./usCloseEvidence.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { equitySessionClose } from "./equitySessions.ts";
import { supplementUSHistory, type DamagedUSBar } from "./usDailySupplement.ts";

const dailyEndpoint = "https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var%20_trendsight=/US_MinKService.getDailyK";
const maxResponseBytes = 12 * 1024 * 1024;

export type USDailyRow = {
  date: string;
  rawPriceDigits?: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount: number;
  amountEstimated?: boolean;
};

export function normalizeUSMarketRequest(value: unknown): { code: string; days: number } {
  if (!value || typeof value !== "object") throw new Error("请求内容无效");
  const input = value as { code?: unknown; days?: unknown };
  const code = normalizeUSSymbol(input.code);
  const days = input.days == null ? 180 : Number(input.days);
  if (!isUSStockSymbol(code)) throw new Error("请输入有效的美股代码，例如 AAPL 或 BRK.B");
  if (!Number.isInteger(days) || days < 20 || days > 1250) throw new Error("交易日数量必须在 20 到 1250 之间");
  return { code, days };
}

export function parseUSDailyResponse(body: string, code?: string, invalidDates?: Set<string>, damaged?: DamagedUSBar[]): USDailyRow[] {
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end <= start) throw new Error("美股日线服务返回了异常内容");
  let value: unknown;
  try {
    value = JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new Error("美股日线数据无法解析");
  }
  const days = new Map<string, USDailyRow>();
  for (const raw of Array.isArray(value) ? value : []) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (code && [item.symbol, item.code].some(id => id != null && (typeof id !== "string" || normalizeUSSymbol(id) !== code))) {
      throw new Error("美股日线与请求证券不符");
    }
    if (typeof item.d !== "string" || !/^\d{4}-\d{2}-\d{2}(?:[ T](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)?$/.test(item.d)) continue;
    const date = item.d.slice(0, 10);
    const day = new Date(date);
    if (!Number.isFinite(day.valueOf()) || day.toISOString().slice(0, 10) !== date
      || day.getUTCDay() === 0 || day.getUTCDay() === 6 || equitySessionClose("US", date) === null) continue;
    const open = positiveNumber(item.o);
    const high = positiveNumber(item.h);
    const low = positiveNumber(item.l);
    const close = positiveNumber(item.c);
    const volume = nonNegativeNumber(item.v);
    const reported = nonNegativeNumber(item.a);
    const amount = reported || close * volume;
    if (!open || !high || !low || !close || low.toFixed(4) === "0.0000"
      || low > Math.min(open, close) || high < Math.max(open, close)
      || !Number.isSafeInteger(volume) || (!volume && reported > 0)
      || !Number.isSafeInteger(Math.round(amount * 10_000))) {
      invalidDates?.add(date);
      const digits = typeof item.c === "string" && /^\d+\.\d{2,3}$/.test(item.c) ? item.c.split(".")[1].length : 4;
      damaged?.push({ date, close, digits });
      continue;
    }
    // Save the source scale before the CSV writer pads raw prices to four places.
    // JSON numbers lack reliable trailing zeros. Only trust explicit decimal strings.
    const digits = [item.o, item.h, item.l, item.c].map(value =>
      typeof value === "string" && /^\d+\.\d{2,3}$/.test(value) ? value.split(".")[1].length : 4);
    const row = { date, open, high, low, close, volume, amount,
      ...(!reported && volume > 0 ? { amountEstimated: true } : {}),
      ...(digits.some(n => n < 4) ? { rawPriceDigits: digits.join("/") } : {}) };
    const prior = days.get(date);
    if (prior && JSON.stringify(prior) !== JSON.stringify(row)) throw new Error("美股日线同日记录冲突：" + date);
    days.set(date, row);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export async function fetchUSDailyRows(code: string, days = 180, signal?: AbortSignal): Promise<USDailyRow[]> {
  const { rows, invalidDate } = await fetchUSHistory(code, days, signal);
  // A malformed bar inside a ranking window must not silently bring an older
  // day into the comparison. Providers can also return decades of older data.
  if (invalidDate) throw new Error("美股日 K 价量异常：" + invalidDate);
  return rows;
}

export async function fetchUSHistory(code: string, days: number, signal?: AbortSignal) {
  const deadline = createRequestDeadline(signal, 18_000);
  try {
    return await deadline.run(async () => {
      const request = normalizeUSMarketRequest({ code, days });
      const url = new URL(dailyEndpoint);
      url.searchParams.set("symbol", request.code);
      url.searchParams.set("___qn", "3");
      const response = await dailyResponse(url, {
        headers: {
          Accept: "*/*",
          Referer: "https://finance.sina.com.cn/stock/usstock/",
          "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)",
        },
        signal: deadline.signal,
      });
      if (!providerOk(response)) throw new Error(`美股日线服务请求失败：HTTP ${response.status}`);
      const body = await readProviderText(response, maxResponseBytes, deadline.signal);
      const captured = new Date();
      const clock = exchangeClock("US", captured);
      const damaged: DamagedUSBar[] = [];
      const observed = (date: string) => date < clock.date || (date === clock.date && clock.time >= "09:30:00");
      const rows = parseUSDailyResponse(body, request.code, undefined, damaged)
        .filter(row => observed(row.date))
        .slice(-request.days);
      if (!rows.length) throw new Error("美股日线服务未返回可用数据");
      // The quote fallback cares about the latest two days only. Do not let
      // an older malformed row hide a newer one in an unsorted response.
      const damage = damaged.filter(({ date }) => observed(date) && (rows.length < request.days || date >= rows[0].date))
        .sort((a, b) => a.date.localeCompare(b.date));
      return { rows, captured, invalidDate: damage.at(-1)?.date, damage };
    });
  } finally {
    deadline.dispose();
  }
}

// Deployment-owned HTTPS bridge to the licensed primary-market close file.
// It supplies the same dated, public record schema as US_OFFICIAL_CLOSES.
function combineClosingFiles(...files: (string | undefined)[]) {
  return JSON.stringify(files.flatMap(file => {
    if (!file) return [];
    try {
      const rows: unknown = JSON.parse(file);
      return Array.isArray(rows) ? rows : [];
    } catch { return []; }
  }));
}

async function fetchClosingFile(code: string, signal?: AbortSignal) {
  const endpoint = typeof process === "undefined" ? undefined : process.env?.US_OFFICIAL_CLOSE_URL;
  if (!endpoint) return;
  const guard = createRequestDeadline(signal, 2500);
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.username || url.password) return;
    url.searchParams.set("code", code);
    return await guard.run(async () => {
      const response = await fetch(url, { redirect: "manual", signal: guard.signal, headers: { Accept: "application/json" } });
      if (!providerOk(response)) return;
      return readProviderText(response, 512 * 1024, guard.signal);
    });
  } catch { return; }
  finally { guard.dispose(); }
}

// Cross-check only the most recently completed session. Older Yahoo prices may
// have been split-adjusted, and the extended and adjusted fields are not closes.
async function fetchPublicClose(code: string, signal?: AbortSignal) {
  const session = dailyReviewSession("US");
  const delayed = exchangeClock("US", new Date(Date.now() - 20 * 60_000));
  if (!session || delayed.date + delayed.time < session.date + session.closeTime) return;
  const guard = createRequestDeadline(signal, 1900);
  try {
    return await guard.run(async () => {
      const symbol = code.replaceAll(".", "-");
      const url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(symbol) + "?range=5d&interval=1d";
      const response = await fetch(url, { cache: "no-store", redirect: "manual", signal: guard.signal,
        headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" } });
      if (!providerOk(response)) return;
      const body = await readProviderText(response, 128 * 1024, guard.signal);
      const { chart } = JSON.parse(body);
      if (chart?.error || chart?.result?.length !== 1) return;
      const { meta, indicators, timestamp } = chart.result[0];
      const period = meta?.currentTradingPeriod?.regular;
      if (meta?.symbol !== symbol || meta.currency !== "USD" || meta.exchangeTimezoneName !== "America/New_York"
        || meta.dataGranularity !== "1d" || !["EQUITY", "ETF"].includes(meta.instrumentType)
        || !Array.isArray(timestamp) || !period || timestamp.at(-1) !== period.start
        || ![period.start, period.end, meta.regularMarketTime].every(Number.isSafeInteger)
        || !Number.isFinite(meta.regularMarketPrice) || indicators?.quote?.length !== 1) return;
      const at = (seconds: number) => exchangeClock("US", new Date(seconds * 1000));
      const start = at(period.start), end = at(period.end), last = at(meta.regularMarketTime);
      if (start.date !== session.date || start.time !== "09:30:00" || end.date !== session.date
        || end.time !== session.closeTime || last.date !== session.date) return;
      const daily = indicators.quote[0];
      const values = ["open", "high", "low", "close", "volume"].map(field => {
        const series = daily[field];
        const raw = Array.isArray(series) && series.length === timestamp.length ? series.at(-1) : null;
        return Number.isFinite(raw) ? Number(raw.toFixed(4)) : NaN;
      });
      const [open, high, low, price, volume] = values;
      if (price !== meta.regularMarketPrice) return;
      const collected = new Date();
      const clock = exchangeClock("US", collected);
      return publicUSClose(JSON.stringify({ provider: "Yahoo Finance", code, date: session.date, time: last.time,
        open, high, low, price, volume, fetchedAt: collected.toISOString() }), code, clock.date + " " + clock.time);
    });
  } catch { return; }
  finally { guard.dispose(); }
}

export async function fetchUSMarketCsv(input: unknown, signal?: AbortSignal): Promise<string> {
  const { code, days } = normalizeUSMarketRequest(input);
  const [{ rows: original, captured, damage }, name, actionFile, closingFile, publicClose] = await Promise.all([
    fetchUSHistory(code, days, signal), resolveUSName(code, signal),
    fetchUSActionFile(code, signal), fetchClosingFile(code, signal), fetchPublicClose(code, signal),
  ]);
  signal?.throwIfAborted();
  const { actions } = actionFile;
  const actionDates = actions && new Set([...actions, ...exchangeCorrections(code)].map(action => action.date));
  const local = typeof process === "undefined" ? undefined : process.env?.US_OFFICIAL_CLOSES;
  const fileClock = exchangeClock("US");
  const notices = officialUSCloses(combineClosingFiles(local, closingFile), code, fileClock.date + " " + fileClock.time);
  const session = dailyReviewSession("US", captured);
  const delayed = exchangeClock("US", new Date(+captured - 20 * 60_000));
  const needClose = !!session && session.date === original.at(-1)?.date && delayed.date + delayed.time >= session.date + session.closeTime
    && publicClose?.date !== session.date && !notices.some(record => record.date === session.date);
  const { rows, supplements, provider, evidence, corrections, closing } =
    await supplementUSHistory(code, days, original, damage, actionDates, signal, notices, captured, needClose);
  signal?.throwIfAborted();
  const adjustments = adjustUSDailyRows(rows, code, actions, evidence);
  const verifiedGaps = [...adjustments.values()].filter(item => item.gapVerified).length;
  const gapSource = evidence?.provider ?? "东方财富";
  const gapDetail = gapSource === "Robinhood + Stock Analysis"
    ? "常规盘与拆股调整日K、复权收盘均核对且无权益变动" : "原始与前复权日K符合已知因子";
  const unresolved = rows.filter(row => adjustments.get(row.date)?.uncertain);
  // A missing file blocks adjusted research, even on a small move. It does
  // not, by itself, identify a change to the owner's recorded share count.
  const pending = !actions || unresolved.length > 0;
  const adjusted = [...adjustments.values()].some(item => item.factor !== 1);
  const basis = pending ? "新浪美股日K · 权益待核验" : adjusted ? "新浪美股日K · 前复权" : "新浪美股日K";
  const inWindow = (item: { date: string }) => item.date >= rows[0].date && item.date <= rows.at(-1)!.date;
  const noticesInWindow = exchangeCorrections(code).filter(inWindow);
  const actionEvidence = [
    "新浪美股复权", actionFile.status, `日线 ${rows[0].date} 至 ${rows.at(-1)!.date}`,
    ...(actions?.length ? [`区间内源文件事件 ${actions.filter(inWindow).length} 项`] : []),
    ...noticesInWindow.map(item => `${item.source} 更正 ${item.date}`),
    ...(verifiedGaps ? [`${gapSource} 跳空复核 ${verifiedGaps} 日`] : []),
    ...(unresolved.length ? [`待核 ${unresolved.length} 日，首日 ${unresolved[0].date} ${adjustments.get(unresolved[0].date)?.reason}`] : []),
  ].join(" · ");
  const amountFlags = new Set(rows.filter(usAmountOutOfRange).map(row => row.date));
  const contexts = rows.map(({ date, rawPriceDigits, amountEstimated }) => {
    const { factor, action, reason, gapVerified } = adjustments.get(date)!;
    const correction = corrections?.get(date);
    return ["#DAY", `交易日期=${date}`, `前复权因子=${factor}`,
      ...(supplements.has(date) ? [`日线来源=${provider}`] : []),
      ...(correction ? [`历史收盘补证=${JSON.stringify(correction)}`] : []),
      ...(gapVerified ? [`跳空复核=${gapSource}${gapDetail}`] : []),
      ...(gapVerified && evidence?.archivedAt ? [`跳空存档时间=${evidence.archivedAt}`] : []),
      ...(gapVerified && evidence?.basisThrough ? [`跳空复核基准日=${evidence.basisThrough}`] : []),
      ...(rawPriceDigits ? [`原始OHLC小数位=${rawPriceDigits}`] : []),
      ...(amountEstimated ? ["成交金额估算=1"] : []),
      ...(amountFlags.has(date) ? ["成交金额越界=1"] : []),
      ...(action ? [`旧股派现=${action.cash}`, `新旧股比=${action.ratio}`, `权益来源=${action.source}`] : []),
      ...(reason ? ["权益待核验=1", `权益待核原因=${reason}`] : [])];
  });
  // A holding can predate this chart window. Keep earlier share-count changes
  // and ex-dates ahead of the latest bar without synthesizing a price or factor.
  const extra = new Map([...(actions ?? []), ...exchangeCorrections(code)].map(action => [action.date, action]));
  for (const action of extra.values()) {
    const earlierSplit = action.ratio !== 1 && action.date < rows[0].date;
    if (!earlierSplit && (!session || action.date <= rows.at(-1)!.date || action.date > session.date)) continue;
    contexts.push(["#DAY", `交易日期=${action.date}`, `旧股派现=${action.cash}`, `新旧股比=${action.ratio}`, `权益来源=${action.source}`]);
  }
  // Other feeds can finish after the closing bell. Their completion must
  // never turn a pre-close daily observation into a final candle.
  const dailyClock = exchangeClock("US", captured);
  const evidenceClock = exchangeClock("US");
  const evidenceAt = evidenceClock.date + " " + evidenceClock.time;
  const official = notices.filter(record => rows.some(row => row.date === record.date));
  const secondary = publicClose?.date === rows.at(-1)?.date ? publicClose : undefined;
  const metadata = [
    `股票代码=${code}`,
    `股票名称=${name}`,
    "市场=US",
    "币种=USD",
    "时区=America/New_York",
    ...(supplements.size ? [`数据来源=新浪美股日K · ${provider}补充${supplements.size}日`] : []),
    `价格口径=${basis}`,
    `复权源=${actions ? "新浪美股复权" : "未取得"}` + (verifiedGaps ? ` · ${gapSource}跳空复核${verifiedGaps}日` : ""),
    `权益核对=${actionEvidence}`,
    "成交数据级别=日K聚合",
    "成交时间精度=日线拆分展示",
    "成交金额口径=上游日成交额按合成量拆分" + (rows.some(row => row.amountEstimated) ? "，缺失按原始收盘价×成交量估算" : "")
      + (amountFlags.size ? `，${amountFlags.size} 日均价越界超过 0.1%，仅回测流动性按原始收盘价×成交量估算` : ""),
    `数据截止=${rows.at(-1)?.date ?? ""}`,
    `采集时间=${dailyClock.date} ${dailyClock.time}`,
    ...(official.length || secondary || closing || corrections?.size ? [`收盘证据采集时间=${evidenceAt}`] : []),
    ...(closing ? [`收盘交叉补证=${JSON.stringify(closing)}`] : []),
    ...(official.length ? [`官方收盘记录=${JSON.stringify(official)}`] : []),
    ...(secondary ? [`公开收盘记录=${JSON.stringify(secondary)}`] : []),
  ];
  const header = ["交易日期", "成交时间", "股票代码", "股票名称", "性质", "成交价格(元)", "成交量(股)", "成交金额(元)", "前复权成交价格(元)", "前复权因子", "交易时段", "数据级别", "原始成交价格(元)"];
  const records = rows.flatMap((row) => {
    const close = equitySessionClose("US", row.date) ?? "16:00:00";
    const times = ["09:30:00", "11:00:00", close === "13:00:00" ? "12:00:00" : "14:00:00", close];
    const { factor } = adjustments.get(row.date)!;
    // Allocate cumulative shares and ten-thousandths of a dollar, so even a
    // single sub-cent trade survives the four synthetic price points.
    const units = Math.round(row.amount * 10_000);
    let shares = 0, paid = 0;
    return [row.open, row.low, row.high, row.close].map((price, index) => {
      const through = Math.round(row.volume * [0.18, 0.45, 0.72, 1][index]);
      const total = through === row.volume ? units : Math.round(units * (through / row.volume));
      const volume = through - shares;
      const amount = (total - paid) / 10_000;
      shares = through;
      paid = total;
      return [row.date, times[index], code, name, "中性盘", price.toFixed(4), String(volume), amount.toFixed(4),
        (price / factor).toFixed(8), String(factor), "美股常规交易", "日K聚合", price.toFixed(4)];
    });
  });
  return `\uFEFF${[
    ["#META", ...metadata],
    ...contexts,
    header,
    ...records,
  ].map((row) => row.map(csvCell).join(",")).join("\n")}`;
}

function positiveNumber(value: unknown): number { const parsed = nonNegativeNumber(value); return parsed > 0 ? parsed : 0; }
function nonNegativeNumber(value: unknown): number {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()))) return NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : NaN;
}
function csvCell(value: string): string { const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value; return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe; }
