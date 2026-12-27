import type { RealtimeSnapshot } from "../lib/realtimeMarket";
import { equitySessionClose } from "../lib/equitySessions";
import { usDataAge } from "../lib/usMinuteSession";
import { fundObjectives, fundReviewDate, fundTarget } from "../lib/usFundProfiles";

export default function USSessionQuotes({ quote, stale }: { quote: RealtimeSnapshot; stale?: boolean }) {
  const ext = quote.usExtended;
  const dailyFallback = quote.quoteKind === "daily-bar" || quote.quoteKind === "daily-close";
  const close = equitySessionClose("US", quote.date);
  const fund = fundObjectives.get(quote.code);
  return <aside className="orderbook-card us-session-quotes" aria-label="美股各时段报价">
    <div className="orderbook-heading"><div>
      <strong>分时段报价 · 美东时间</strong>
      <span>USD · {stale ? "过期快照" : "延迟未核验"} · 无五档</span>
    </div></div>
    {(["夜盘时段", "盘前", "常规盘", "盘后"] as const).map((session) => {
      const regular = session === "常规盘";
      const item = regular ? dailyFallback ? undefined : quote : ext?.session === session ? ext : undefined;
      return <div className="orderbook-heading" key={session}><div className="us-session-row">
        <strong>{session === "夜盘时段" ? "夜盘（暗盘）" : session}</strong>
        {item ? <strong>${item.price.toFixed(item.price < 1 ? 4 : 3)}</strong> : <span>未覆盖</span>}
        {item && <>
          <span>{item.date} {item.time || "无时间"} · {regular ? quote.source : "新浪扩展报价"}</span>
          <span>{usDataAge(item.date, item.time, quote.fetchedAt)}</span>
          {!regular && !ext?.volumeVerified && <span>成交量待核验，仅供观察</span>}
        </>}
      </div></div>;
    })}
    {dailyFallback && <div className="orderbook-heading"><div>
      <strong>日 K 备用价 · ${quote.price.toFixed(quote.price < 1 ? 4 : 3)}</strong>
      <span>{quote.date} · {quote.source} · 缺少独立常规盘报价</span>
    </div></div>}
    <div className="orderbook-heading"><div>
      <strong>{quote.date} {close ? "常规盘 09:30–" + close.slice(0, 5) : "交易日待核验"}</strong>
      <span>扩展时段只列上游最近一条记录，仅供观察。B/S 和持仓估算需核验常规盘数据。</span>
    </div></div>
    {fund && <div className="orderbook-heading"><div>
      <a target="_blank" rel="noreferrer" href={fund.url}>{quote.code} 发行人资料 ↗</a>
      <strong>{fund.underlying} · {fundTarget(fund)}</strong>
      <span>{fundReviewDate} 核对。{fund.dailyMultiple != null && "跨日表现受复利和费用影响。"}</span>
    </div></div>}
  </aside>;
}
