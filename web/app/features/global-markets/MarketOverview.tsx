import type { FearGaugeQuote, GlobalIndexQuote, IndexBreadth } from "../../lib/globalIndexes";
import { fearTone, formatPrice, shanghaiSource, signedPercent, tone } from "./format";
import styles from "./GlobalWorkspace.module.css";

type Props = {
  loading: boolean;
  hasMarketData: boolean;
  open: IndexBreadth;
  snapshot: IndexBreadth;
  venues: string[];
  leader?: { name: string; changePct: number };
  shanghaiQuote?: GlobalIndexQuote;
  usFearGauge?: FearGaugeQuote;
};

function Breadth({ label, values, empty }: { label: string; values: IndexBreadth; empty?: string }) {
  return <article>
    <span>{label} · 涨 / 平 / 跌</span>
    <strong>{values.available ? <><em className="is-up">{values.rising}</em><b>/</b><em>{values.flat}</em><b>/</b><em className="is-down">{values.falling}</em></> : "—"}</strong>
    <small>{empty ?? <>{values.risingPct == null ? "无有效样本" : `上涨 ${values.risingPct}%（${values.rising}/${values.available}）`} · 缺失 {values.missing}</>}</small>
  </article>;
}

export default function MarketOverview({ loading, hasMarketData, open, snapshot, venues, leader, shanghaiQuote, usFearGauge }: Props) {
  const unavailable = loading && !hasMarketData ? "正在获取行情" : "暂无报价";
  const empty = hasMarketData ? undefined : unavailable;
  return <section id="global-overview" aria-label="全球市场概览" tabIndex={-1} aria-busy={loading}>
    <div className="global-summary" aria-label="全球股指实时汇总">
      <Breadth label="当前开市广度" values={open} empty={empty ?? (venues.length ? undefined : "暂无开市交易所")} />
      <Breadth label="跨市场最近快照" values={snapshot} empty={empty} />
      <article><span>开市交易所 · 去重</span><strong>{hasMarketData ? venues.length : "—"}</strong><small>{empty ?? (venues.join("、") || "常规时段内暂无开市")}</small></article>
      <article><span>波动焦点</span><strong className={tone(leader?.changePct)}>{leader ? signedPercent(leader.changePct) : "—"}</strong><small>{leader?.name ?? unavailable}</small></article>
      <article><span>覆盖指数 · 可用 / 全部</span><strong>{hasMarketData ? snapshot.available : "—"} / {snapshot.available + snapshot.missing}</strong><small>仅计现货 · 不含延长时段代理</small></article>
    </div>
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
    <p className={styles.note}>广度按可用现货指数计算，含平盘，不含缺失。按采集时当地常规时段估计开市，节假日及临时停市待核验。沪深跨市指数覆盖上海与深圳，美股整体覆盖纽交所与纳斯达克。各地快照时点不同。</p>
  </section>;
}
