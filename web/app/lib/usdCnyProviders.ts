import { providerOk, readProviderText } from "./boundedText.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { usdCnyFreshness, validUsdCny, type UsdCnyQuote } from "./usdCny.ts";

const endpoints = {
  腾讯财经: ["https://qt.gtimg.cn/q=whUSDCNY", "https://gu.qq.com/"],
  新浪财经: ["https://hq.sinajs.cn/list=fx_susdcny", "https://finance.sina.com.cn/"],
} as const;
type Source = keyof typeof endpoints;

function invalid(): never { throw new Error("美元兑人民币报价未通过核验"); }

export function parseUsdCny(source: Source, raw: string, now: number): UsdCnyQuote {
  let day: string, clock: string, rate: string;
  if (source === "腾讯财经") {
    const fields = /^v_whUSDCNY="([^"\r\n]+)";?$/.exec(raw.trim())?.[1].split("~");
    if (!fields || fields[0] !== "310" || fields[1] !== "美元人民币" || fields[2] !== "USDCNY"
      || !/^\d{14}$/.test(fields[5])) invalid();
    const stamp = fields[5];
    day = stamp.slice(0, 4) + "-" + stamp.slice(4, 6) + "-" + stamp.slice(6, 8);
    if (day !== fields.at(-1)) invalid();
    clock = stamp.slice(8, 10) + ":" + stamp.slice(10, 12) + ":" + stamp.slice(12);
    rate = fields[3];
  } else {
    const fields = /^var hq_str_fx_susdcny="([^"\r\n]+)";?$/.exec(raw.trim())?.[1].split(",");
    if (!fields || fields[9] !== "在岸人民币" || fields.length !== 18) invalid();
    day = fields[17];
    clock = fields[0];
    rate = fields[8]; // Last price, distinct from the bid, ask and prior close.
  }
  const local = day + "T" + clock;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(local) || !/^\d{1,2}(?:\.\d{1,10})?$/.test(rate)) invalid();
  const unix = Date.parse(local + "+08:00");
  if (!Number.isFinite(unix) || new Date(unix + 28_800_000).toISOString().slice(0, 19) !== local) invalid();
  const quotedAt = new Date(unix).toISOString();
  const quote: UsdCnyQuote = { pair: "USD/CNY", source, rate: Number(rate), quotedAt,
    fetchedAt: new Date(now).toISOString(), freshness: usdCnyFreshness(quotedAt, now) };
  if (!validUsdCny(quote, now)) invalid();
  return quote;
}

export async function loadUsdCny(parent: AbortSignal, fetcher = fetch, timeout = 3200) {
  const results = await Promise.allSettled((Object.keys(endpoints) as Source[]).map(async source => {
    const deadline = createRequestDeadline(parent, timeout);
    try {
      return await deadline.run(async () => {
        const [url, referer] = endpoints[source];
        // workerd accepts manual redirects. providerOk rejects every 3xx.
        const response = await fetcher(url, { redirect: "manual", cache: "no-store", signal: deadline.signal,
          headers: { Referer: referer, "Cache-Control": "no-cache", "User-Agent": "Mozilla/5.0" } });
        if (!providerOk(response)) invalid();
        const raw = await readProviderText(response, 8192, deadline.signal, "gbk");
        return parseUsdCny(source, raw, Date.now());
      });
    } finally {
      deadline.dispose();
    }
  }));
  parent.throwIfAborted();
  const quotes = results.flatMap(row => row.status === "fulfilled" ? [row.value] : []);
  const [latest, other] = quotes.sort((a, b) => Date.parse(b.quotedAt) - Date.parse(a.quotedAt));
  if (!latest) throw new Error("暂无可用的在岸汇率");
  // Only compare nearby observations. Never average disagreeing pairs or
  // silently switch to the other currency convention.
  if (other && Date.parse(latest.quotedAt) - Date.parse(other.quotedAt) <= 300_000
    && Math.abs(latest.rate - other.rate) / Math.min(latest.rate, other.rate) > 0.005) invalid();
  return latest;
}
