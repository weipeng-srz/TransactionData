import type { FearGaugeQuote, GlobalIndexQuote, IndexBreadth } from "../../lib/globalIndexes";
import { fearTone, formatPrice, shanghaiSource, signedPercent, tone } from "./format";
import styles from "./GlobalWorkspace.module.css";

type Props = {
  loading: boolean;
  hasMarketData: boolean;
  open: IndexBreadth;
  snapshot: IndexBreadth;
  venues: string[];
  pendingCalendars?: number;
  rankedMoves: { id: string; name: string; changePct: number }[];
  shanghaiQuote?: GlobalIndexQuote;
  usFearGauge?: FearGaugeQuote;
};

function Breadth({ label, values, empty }: { label: string; values: IndexBreadth; empty?: string }) {
  return <article>
    <span>{label} · 涨 / 平 / 跌</span>
    <strong>{values.available ? <><em className="is-up">{values.rising}</em><b>/</b><em>{values.flat}</em><b>/</b><em className="is-down">{values.falling}</em></> : "—"}</strong>
    {values.available > 0 && <div className={styles.breadth} aria-hidden="true">
      <i className="is-up" style={{ flexGrow: values.rising }} />
      <i style={{ flexGrow: values.flat }} />
      <i className="is-down" style={{ flexGrow: values.falling }} />
    </div>}
    <small>{empty ?? <>{values.risingPct == null ? "无有效样本" : `上涨 ${values.risingPct}%（${values.rising}/${values.available}）`} · 缺失 {values.missing}</>}</small>
  </article>;
}

function Movers({ rankedMoves }: Pick<Props, "rankedMoves">) {
  const peak = Math.abs(rankedMoves[0]?.changePct ?? 0);
  if (!peak) return null;
  return <section className={styles.movers} aria-label="最近现货快照涨跌幅对比">
    {["涨幅居前", "跌幅居前"].map((title, index) => {
      const rows = rankedMoves.filter(({ changePct }) => index === 0 ? changePct > 0 : changePct < 0).slice(0, 3);
      return <div key={title}>
        <h2>{title}<small>最近现货快照</small></h2>
        {rows.length ? rows.map(({ id, name, changePct }) => (
          <a key={id} href={`#quote-${id}`}>
            <span>{name}</span>
            <div aria-hidden="true"><i className={tone(changePct)} style={{ width: `${Math.abs(changePct) / peak * 100}%` }} /></div>
            <strong className={tone(changePct)}>{signedPercent(changePct)}</strong>
            <span aria-hidden="true">›</span>
          </a>
        )) : <p>可用快照中暂无{index === 0 ? "上涨" : "下跌"}指数</p>}
      </div>;
    })}
  </section>;
}

export default function MarketOverview({ loading, hasMarketData, open, snapshot, venues, pendingCalendars = 0, rankedMoves = [], shanghaiQuote, usFearGauge }: Props) {
  const leader = rankedMoves[0];
  const unavailable = loading && !hasMarketData ? "正在获取行情" : "暂无报价";
  const empty = hasMarketData ? undefined : unavailable;
  return <section id="global-overview" aria-label="全球市场概览" tabIndex={-1} aria-busy={loading}>
    <div className="global-summary" aria-label="全球股指实时汇总">
      <Breadth label="当前开市广度" values={open} empty={empty ?? (venues.length ? undefined : pendingCalendars ? "暂无已核实开市的交易所" : "暂无开市交易所")} />
      <Breadth label="跨市场最近快照" values={snapshot} empty={empty} />
      <article><span>开市交易所 · 去重</span><strong>{hasMarketData ? venues.length : "—"}</strong><small>{empty ?? (venues.join("、") || (pendingCalendars ? "部分日历待核验" : "常规时段内暂无开市"))}</small></article>
      <article><span>波动焦点</span><strong className={tone(leader?.changePct)}>{leader ? signedPercent(leader.changePct) : "—"}</strong><small>{leader?.name ?? unavailable}</small></article>
      <article><span>覆盖指数 · 可用 / 全部</span><strong>{hasMarketData ? snapshot.available : "—"} / {snapshot.available + snapshot.missing}</strong><small>仅计现货 · 不含延长时段代理</small></article>
    </div>
    <Movers rankedMoves={rankedMoves} />
    <div className={styles.highlights} aria-label="市场重点指标">
      <a href="#shanghai-index">
        <span>上证指数</span>
        <strong>{shanghaiQuote ? formatPrice(shanghaiQuote.price) : "—"}<em className={tone(shanghaiQuote?.changePct)}>{shanghaiQuote ? signedPercent(shanghaiQuote.changePct) : unavailable}</em></strong>
        <span>{shanghaiSource(shanghaiQuote)}</span>
        <small>查看日 K 与沪深两市成交额 →</small>
      </a>
      <a href="#us-indexes">
        <span>美股波动 · VIX</span>
        <strong>{usFearGauge ? formatPrice(usFearGauge.value) : "—"}<em className={usFearGauge ? fearTone(usFearGauge.value) : "is-flat"}>{usFearGauge?.level ?? unavailable}</em></strong>
        <span>{usFearGauge ? `${usFearGauge.source} · ${usFearGauge.updatedAt}` : "暂无快照"}</span>
        <small>查看美股行情与波动历史 →</small>
      </a>
    </div>
    <p className={styles.note}>{pendingCalendars > 0 && `${pendingCalendars} 个指数的日历待核验，已排除在开市统计外。`}开市广度按采集时各交易所当地日历和常规时段计算，平盘计入，休市和缺失报价排除。跨市场快照保留最近现货。沪深跨市指数覆盖上海与深圳，美股覆盖纽交所与纳斯达克。临时停市和特殊时段以交易所公告为准。</p>
  </section>;
}
