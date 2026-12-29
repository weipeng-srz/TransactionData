import { validMarketDay, validMarketTime } from "./cnMarketValidation.ts";
import { parseCsvRecords } from "./csv.ts";
import { reviewDailyClose } from "./dailyCloseReview.ts";
import { equitySessionClose } from "./equitySessions.ts";
import type { FinancialDataset } from "./financials.ts";
import type { HoldingDailyHistory, HoldingLevelQuote } from "./holdingDailyLevels.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { currencyOf, type StockMarket } from "./security.ts";

export type ResearchObservations = {
  history?: HoldingDailyHistory;
  quote: HoldingLevelQuote | null;
  retainedAt?: string;
  demo?: boolean;
};

type Load = { phase: "idle" | "loading" | "success" | "error"; cachedAt?: string };
type EvidenceInput = {
  code: string;
  market: StockMarket;
  observations: ResearchObservations;
  marketLoad?: Load;
  financialDataset: FinancialDataset;
  financialLoad?: Load;
  isFund?: boolean;
  pricePending?: boolean;
  pricePendingReason?: string;
  priceBasis?: string;
};

type Row = [string, string];
type Item = { title: string; result: string; rows: Row[] } &
  ({ status: "checked" } | { status: "unavailable" | "conflict"; reason: string });
export type ResearchEvidence = { scope: string; close: Item; valuation: Item & { onlyPBMissing?: boolean } };

// Preserve the provider recorded on the same CSV as the raw bar. The display
// label describes the adjusted chart and can survive a provider change.
export function dailyProvider(csv: string, priceBasis?: string) {
  const [metadata] = parseCsvRecords(csv.split(/\r?\n/, 1)[0]);
  return metadata?.find(cell => cell.startsWith("数据来源="))?.slice("数据来源=".length).trim()
    || (priceBasis?.startsWith("新浪美股日K") ? "新浪美股日K" : "");
}

function unavailable(title: string, reason: string, rows: Row[] = [], conflict = false): Item {
  return { title, reason, status: conflict ? "conflict" : "unavailable", result: conflict ? "有冲突" : "未核验",
    rows: [["原因", reason], ...rows] };
}

function timestampOk(time: string | undefined, now: Date): time is string {
  return Boolean(time && validMarketDay(time.slice(0, 10)) && validMarketTime(time.slice(11, 19))
    && /(?:Z|[+-]\d\d:\d\d)$/.test(time) && Date.parse(time) <= now.getTime());
}

function positive(n: number | null | undefined): n is number {
  return n != null && Number.isFinite(n) && n > 0;
}

function closeEvidence(input: EvidenceInput, now: Date): Item {
  const title = "常规收盘核对";
  const { code, market, observations: { history, quote, retainedAt, demo } } = input;
  if (demo) return unavailable(title, "演示行情不能证明真实收盘");
  if ((history && (history.code !== code || history.market !== market)) || (quote && quote.code !== code)) {
    return unavailable(title, "行情证据与证券或市场不匹配", [], true);
  }
  const review = reviewDailyClose(history, quote, market, now);
  const day = review.conflictDate || review.date;
  const rows: Row[] = [];
  const money = currencyOf(input);
  const cross = quote?.crossCheck;
  if (cross) {
    rows.push(["行情交叉核验", cross.detail]);
    for (const obs of [cross.primary, cross.secondary]) {
      if (obs?.code === code && positive(obs.price)) {
        const fields = [`${obs.date} ${obs.time} · ${obs.price} ${money}`,
          positive(obs.previousClose) && `昨收 ${obs.previousClose}`,
          [obs.open, obs.high, obs.low].every(positive) && `开 ${obs.open} · 高 ${obs.high} · 低 ${obs.low}`,
          Number.isFinite(obs.volume) && `成交 ${obs.volume} 股`,
          Number.isFinite(obs.amount) && `成交额 ${obs.amount} ${money}`, `采集 ${obs.fetchedAt}`];
        rows.push([obs.provider, fields.filter(Boolean).join(" · ")]);
      }
    }
  }
  if (review.conflict || cross?.status === "conflict") return unavailable(title, review.reason, rows, true);
  if (input.marketLoad?.phase !== "success") return unavailable(title, "行情未加载完成或请求失败");
  if (input.pricePending || input.priceBasis?.includes("待核验")) {
    return unavailable(title, input.pricePendingReason || "权益或价格口径待核验", rows);
  }
  if (!review.verified || !quote || !history?.covered) return unavailable(title, review.reason, rows);
  const bar = history.bars.get(day);
  if (!bar || !positive(bar.volume) || !positive(quote.price) || !history.source?.trim() || !quote.source?.trim()
      || !timestampOk(history.updatedAt, now) || !timestampOk(quote.fetchedAt, now)) {
    return unavailable(title, "缺少原始日 K、成交量、来源或有效采集时刻", rows);
  }
  const receipt = exchangeClock(market, new Date(history.updatedAt));
  if (!validMarketDay(history.observedAt.slice(0, 10)) || !validMarketTime(history.observedAt.slice(11))
      || history.observedAt > receipt.date + " " + receipt.time
      || (retainedAt && (!timestampOk(retainedAt, now) || Date.parse(retainedAt) <
        Math.max(Date.parse(history.updatedAt), Date.parse(quote.fetchedAt))))) {
    return unavailable(title, "日 K 采集、接收与收盘核验时刻先后不符", rows);
  }
  const ohlc = (open: number | null, high: number | null, low: number | null, close: number) =>
    `开 ${open} · 高 ${high} · 低 ${low} · 收 ${close} ${money}`;
  rows.unshift(
    ["核对结论", review.reason],
    ["报价", `${quote.source} · ${quote.date} ${quote.time} · 采集 ${quote.fetchedAt}`],
    ["报价原值", ohlc(quote.open, quote.high, quote.low, quote.price)],
    ["原始日 K", `${history.source} · ${history.priceBasis} · 采集 ${history.observedAt} · ${input.marketLoad.cachedAt === history.updatedAt ? "缓存保存" : "接收"} ${history.updatedAt}`],
    ["日 K 原值", ohlc(bar.open, bar.high, bar.low, bar.close)],
    ["比对规则", `同证券同日，以未复权开高低收核对。收价差（报价减日 K）${Number((quote.price - bar.close).toFixed(8))} ${money}。图表口径为${input.priceBasis || "未标明"}。`],
  );
  if (market === "CN" && quote.time > "15:00:00") {
    const last = quote.minuteCandles?.at(-1);
    if (last) rows.push(["尾盘分钟", `${quote.minuteSource || "同次行情"} · 15:00 收 ${last.close} ${money} · 成交 ${last.volume} 股 · 采集 ${quote.minuteFetchedAt}`]);
  }
  if (retainedAt) rows.push(["沿用核验", `本轮沿用 ${retainedAt} 已核验的原始记录`]);
  return { title, status: "checked", result: `${day} · ${quote.price.toFixed(market === "US" ? 4 : 3)} ${money}`, rows };
}

// The quote used for a valuation has its own timestamp. Never substitute the chart close,
// or claim two independent sources when a US multiple was derived from the same inputs.
function valuationEvidence(input: EvidenceInput, now: Date, close: Item): ResearchEvidence["valuation"] {
  const title = "市净率 PB 复算";
  const { code, market, financialDataset: data } = input;
  if (input.isFund) return unavailable(title, "基金不适用公司市净率");
  if (input.observations.demo || input.financialLoad?.phase !== "success") return unavailable(title, "当前无已加载的公司财报");
  if (close.status === "conflict" || input.pricePending || input.priceBasis?.includes("待核验")) {
    return unavailable(title, "行情或权益存在疑点，暂停引用估值", [], close.status === "conflict");
  }
  const { snapshot, analysis, valuationEvidence: proof } = data;
  const currency = currencyOf(input);
  if (data.code !== code || (proof && (proof.code !== code || proof.market !== market || proof.currency !== currency
      || proof.asOfDate !== snapshot.asOfDate))) return unavailable(title, "估值凭据的证券、市场、币种或日期不匹配", [], true);
  if (!proof?.source?.trim() || !data.source?.trim() || !timestampOk(proof.fetchedAt, now) || !timestampOk(data.fetchedAt, now)) {
    return unavailable(title, "缺少带来源、币种和采集时刻的估值或财报凭据");
  }
  const day = snapshot.asOfDate;
  const period = analysis.periods[0];
  const received = exchangeClock(market, new Date(proof.fetchedAt));
  const filingDay = exchangeClock(market, new Date(data.fetchedAt)).date;
  const sessionClose = validMarketDay(day) && equitySessionClose(market, day);
  if (!sessionClose || day > received.date || !period
      || !validMarketDay(period.reportDate) || !validMarketDay(period.noticeDate) || period.reportDate !== analysis.latestReportDate
      || analysis.periods.slice(1).some(other => other.reportDate >= period.reportDate)
      || period.reportDate > period.noticeDate || period.noticeDate > day
      || period.noticeDate > filingDay) {
    return unavailable(title, "估值日、最新报表期末和披露先后无法核对");
  }
  const cap = snapshot.totalMarketCap;
  const equity = period.balance?.parentEquity;
  const reference = snapshot.pb;
  const rows: Row[] = [
    ["估值来源", `${proof.source} · ${day}${proof.time ? " " + proof.time : ""} · 采集 ${proof.fetchedAt}`],
    ["财报版本", `${data.source} · ${period.reportDate} 期末 · 已知披露日 ${period.noticeDate} · 采集 ${data.fetchedAt}`],
  ];
  if (market === "US" && (!proof.time || !validMarketTime(proof.time) || proof.time < "09:30:00"
      || proof.time > sessionClose || day + proof.time > received.date + received.time)) {
    return unavailable(title, "美股估值报价缺少有效常规时段证据，暂停引用估值", rows);
  }
  const quote = input.observations.quote;
  const atClose = market === "US" ? proof.time === sessionClose : received.date > day || received.time >= sessionClose;
  if (atClose && close.status === "checked" && quote?.date === day && positive(quote.price) && positive(snapshot.closePrice)) {
    rows.push(["收盘对照", `估值价 ${snapshot.closePrice} ${currency} · 同日常规收盘 ${quote.price} ${currency}`]);
    if (market === "US" ? quote.price.toFixed(4) !== snapshot.closePrice.toFixed(4)
      : Math.abs(quote.price - snapshot.closePrice) >= 0.00011) {
      return unavailable(title, "估值快照与同日常规收盘不一致，暂停引用估值", rows, true);
    }
  }
  if (!positive(cap) || !positive(snapshot.closePrice)) {
    return unavailable(title, "估值价或总市值缺失或非正", rows);
  }
  if (market === "US") {
    if (!positive(snapshot.totalShares) || !proof.sharesFiled || !validMarketDay(proof.sharesFiled) || proof.sharesFiled > day
        || proof.sharesFiled > filingDay
        || Math.abs(snapshot.totalShares * snapshot.closePrice - cap) > 0.01) {
      return unavailable(title, "股数申报或市值乘积无法核对", rows);
    }
    rows.push(["市值输入", `${snapshot.closePrice} USD × ${snapshot.totalShares} 股（申报 ${proof.sharesFiled}）`]);
  } else {
    rows.push(["估值快照", `CLOSE_PRICE ${snapshot.closePrice} CNY · TOTAL_MARKET_CAP ${cap} CNY`]);
  }
  if (!positive(equity) || !positive(reference)) {
    return { ...unavailable(title, "归母权益或参考 PB 缺失或非正", rows), onlyPBMissing: true };
  }
  const calculated = cap / equity;
  if (!positive(calculated)) return unavailable(title, "复算结果无效", rows);
  rows.push(["计算过程", `总市值 ${cap} ${currency} ÷ 归母权益 ${equity} ${currency} = ${calculated.toFixed(4)} 倍`],
    ["参考值", `${market === "CN" ? "东财 PB_MRQ" : "本地同源计算"} ${reference} 倍 · 按两位小数核对`]);
  if (calculated.toFixed(2) !== reference.toFixed(2)) {
    return unavailable(title, "复算与参考值不一致，可能是复算口径不同或输入差异，不能证明行情出错。原值仅供排查。", rows, true);
  }
  return { title, status: "checked", result: `${day} · ${reference.toFixed(2)} 倍`, rows };
}

export function buildResearchEvidence(input: EvidenceInput, now = new Date()): ResearchEvidence {
  const close = closeEvidence(input, now);
  const zone = input.market === "US" ? "美东" : "北京";
  const scope = `${input.market} · ${input.code} · ${currencyOf(input)} · 交易所时间（${zone}）· Z 为 UTC · 规则 v1`;
  return { scope, close, valuation: valuationEvidence(input, now, close) };
}

export function evidenceMarkdown(evidence: ResearchEvidence): string[] {
  const escape = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>]/g, "\\$&");
  return [
    "## 数字核验依据", "", evidence.scope, "",
    ...[evidence.close, evidence.valuation].flatMap(item => [
      `### ${item.title} · ${item.result}`, "",
      ...item.rows.map(([key, value]) => `- ${escape(key)}　${escape(value)}`), "",
    ]),
    "核对结果限本次数据版本。采集时间不能证明历史时点已经可见。", "",
  ];
}
