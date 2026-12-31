import type { FearGaugeCandle, FearGaugeQuote, GlobalIndexQuote, IndexBreadth, ShanghaiIndexCandle } from "../../lib/globalIndexes";
import { type CashEvidence, compactIndexName, fearTone, formatPrice, shanghaiSource, signedPercent, tone } from "./format";
import styles from "./GlobalWorkspace.module.css";

type BreadthRow = { id: string; name: string; city: string; changePct?: number | null; evidence: CashEvidence };

type Props = {
  loading: boolean;
  hasMarketData: boolean;
  open: IndexBreadth;
  snapshot: IndexBreadth;
  venues: string[];
  pendingCalendars?: number;
  retained: boolean;
  rankedMoves: { id: string; name: string; changePct: number; stamp: string; status?: string }[];
  missingMoves: BreadthRow[];
  staleMoves: BreadthRow[];
  includedMoves: BreadthRow[];
  closedMoves: BreadthRow[];
  shanghaiQuote?: GlobalIndexQuote;
  shanghaiHistory?: ShanghaiIndexCandle[];
  usFearGauge?: FearGaugeQuote;
};

function Breadth({ label, values, empty, samples }: { label: string; values: IndexBreadth; empty?: string; samples?: BreadthRow[] }) {
  return <article>
    <span>{label} · 涨 / 平 / 跌</span>
    {samples && samples.length > 0 && samples.length <= 2 && <small className={styles.sample}>
      仅 {samples.length} 个有效指数
      {samples.map(({ id, city, name, changePct }) => <a key={id} href={`#quote-${id}`}>
        {city} · {compactIndexName(name)}{changePct === 0 ? " 平盘" : (changePct ?? 0) > 0 ? " 上涨" : " 下跌"}
      </a>)}
    </small>}
    <strong>{values.available ? <><em className="is-up">{values.rising}</em><b>/</b><em>{values.flat}</em><b>/</b><em className="is-down">{values.falling}</em></> : "—"}</strong>
    {values.available > 0 && <div className={styles.breadth} aria-hidden="true">
      <i className="is-up" style={{ flexGrow: values.rising }} />
      <i style={{ flexGrow: values.flat }} />
      <i className="is-down" style={{ flexGrow: values.falling }} />
    </div>}
    <small>{empty ?? <>{values.risingPct == null ? "无有效样本" : `上涨 ${values.risingPct}%（${values.rising}/${values.available}）`} · {samples ? "未计入" : "缺失"} {values.missing}</>}</small>
  </article>;
}

function CashStamp({ stamp }: { stamp: string }) {
  // Keep both full and month-day source dates intact, including when the time wraps.
  const [prefix, date, suffix] = stamp.split(/((?:\d{4}-)?\d{2}-\d{2})/);
  return date ? <>{prefix}<time className={styles.quoteDate}>{date}</time>{suffix}</> : stamp;
}

function Movers({ rankedMoves }: Pick<Props, "rankedMoves">) {
  const peak = Math.abs(rankedMoves[0]?.changePct ?? 0);
  if (!peak) return null;
  return <section className={styles.movers} aria-label="最近现货快照涨跌幅对比">
    {["涨幅居前", "跌幅居前"].map((title, index) => {
      const rows = rankedMoves.filter(({ changePct }) => index === 0 ? changePct > 0 : changePct < 0).slice(0, 3);
      return <div key={title}>
        <h2>
          <svg aria-hidden="true" className={index ? "is-down" : "is-up"} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d={index ? "M2 6l7 7 4-4 9 9m-7 0h7v-7" : "M2 18l7-7 4 4 9-9m-7 0h7v7"} />
          </svg>
          {title}<small>最近现货快照</small>
        </h2>
        {rows.length ? rows.map(({ id, name, changePct, status, stamp }) => (
          <a key={id} href={`#quote-${id}`} title={status && `采集时段 · ${status}`}>
            <span className={styles.indexName}>{name}<small>{status === "报价待核验" && "报价待核验 · "}{stamp && <CashStamp stamp={stamp} />}</small></span>
            <div aria-hidden="true"><i className={tone(changePct)} style={{ width: `${Math.abs(changePct) / peak * 100}%` }} /></div>
            <strong className={tone(changePct)}>{signedPercent(changePct)}</strong>
            <span aria-hidden="true">›</span>
          </a>
        )) : <p>可用快照中暂无{index === 0 ? "上涨" : "下跌"}指数</p>}
      </div>;
    })}
  </section>;
}

// Each mark represents one received daily bar. Keep snapshot prices separate.
function DailyPreview({ candles = [] }: { candles?: FearGaugeCandle[] }) {
  const bars = candles.slice(-20);
  const last = bars.at(-1);
  if (!last || bars.length < 2 || bars.some((bar, index) => index > 0 && bar.date <= bars[index - 1].date)) return null;
  const high = Math.max(...bars.map(bar => bar.high));
  const low = Math.min(...bars.map(bar => bar.low));
  const y = (price: number) => high === low ? 27 : 2 + 50 * ((high - price) / (high - low));
  return <div className={styles.dailyPreview}>
    <svg viewBox="0 0 160 54" aria-hidden="true">
      {bars.map((bar, index) => {
        const x = 156 - 8 * (bars.length - 1 - index);
        const top = y(Math.max(bar.open, bar.close));
        return <g key={bar.date} className={tone(bar.close - bar.open)}>
          <line x1={x} x2={x} y1={y(bar.high)} y2={y(bar.low)} stroke="currentColor" />
          <rect x={x - 2.5} y={top} width={5} height={Math.max(1, y(Math.min(bar.open, bar.close)) - top)} fill="currentColor" />
        </g>;
      })}
    </svg>
    <span>日 K {bars.length} 根 · <time>{bars[0].date}</time> 至 <time>{last.date}</time></span>
  </div>;
}

export default function MarketOverview({ loading, hasMarketData, open, snapshot, venues, pendingCalendars = 0, retained, rankedMoves = [], missingMoves = [], staleMoves = [], includedMoves = [], closedMoves = [], shanghaiQuote, shanghaiHistory, usFearGauge }: Props) {
  const leader = rankedMoves[0];
  const unavailable = loading && !hasMarketData ? "正在获取行情" : "暂无报价";
  const empty = hasMarketData ? undefined : unavailable;
  const groups = [
    { label: "个指数计入开市广度", rows: includedMoves },
    { label: "个开市报价待核验", rows: staleMoves },
    { label: "个指数不在已核实的常规交易时段", rows: closedMoves },
    { label: "个指数缺少现货涨跌幅", rows: missingMoves },
  ].filter(({ rows }) => rows.length);
  return <section id="global-overview" aria-label="全球市场概览" tabIndex={-1} aria-busy={loading}>
    <div className="global-summary" aria-label="全球股指实时汇总">
      <Breadth label={retained ? "开市广度（沿用报价）" : "当前开市广度"} values={open} samples={includedMoves}
        empty={empty ?? (venues.length ? undefined : pendingCalendars ? "暂无已核实开市的交易所" : "暂无开市交易所")} />
      <Breadth label="跨市场最近快照" values={snapshot} empty={empty} />
      <article><span>开市交易所 · 去重</span><strong>{hasMarketData ? venues.length : "—"}</strong><small>{empty ?? (venues.join("、") || (pendingCalendars ? "部分日历待核验" : "常规时段内暂无开市"))}</small></article>
      <article>
        <span>波动焦点 · 现货</span>
        <strong className={tone(leader?.changePct)}>{leader ? signedPercent(leader.changePct) : "—"}</strong>
        <small>{leader ? <>
          <a href={`#quote-${leader.id}`}>{leader.name} <span aria-hidden="true">›</span></a>
          {leader.status === "报价待核验" ? " · 报价待核验" : leader.stamp && <><br /><CashStamp stamp={leader.stamp} /></>}
        </> : unavailable}</small>
      </article>
      <article><span>覆盖指数 · 可用 / 全部</span><strong>{hasMarketData ? snapshot.available : "—"} / {snapshot.available + snapshot.missing}</strong><small>仅计现货 · 不含延长时段代理</small></article>
    </div>
    {hasMarketData && groups.length > 0 && <details className={styles.gaps} data-warning={!!(missingMoves.length || staleMoves.length)}>
      <summary>开市广度明细 · 有效 {open.available}
        {staleMoves.length > 0 && ` · 开市待核验 ${staleMoves.length}`}
        {missingMoves.length > 0 && ` · 快照缺失 ${missingMoves.length}`}
        <span>查看指数与排除原因</span></summary>
      {groups.map(({ label, rows }) => <div key={label}>
        <p>{rows.length} {label}</p>
        <nav aria-label={`${rows.length} ${label}`}>
          {rows.map(({ id, name, city, evidence, changePct }) => <a key={id} href={`#quote-${id}`}>
            <div>{city} · {compactIndexName(name)}
              <small>{evidence.reason}{changePct != null && ` · ${signedPercent(changePct)}`}</small>
            </div><span aria-hidden="true">›</span></a>)}
        </nav>
      </div>)}
    </details>}
    <div className={styles.dashboard}>
      <div className={styles.highlights} aria-label="市场重点指标">
        <a href="#shanghai-index">
          <span>上证指数</span>
          <strong>{shanghaiQuote ? formatPrice(shanghaiQuote.price) : "—"}<em className={tone(shanghaiQuote?.changePct)}>{shanghaiQuote ? signedPercent(shanghaiQuote.changePct) : unavailable}</em></strong>
          <span>{staleMoves.some(move => move.id === "shanghai") && "报价待核验 · "}{shanghaiSource(shanghaiQuote)}</span>
          <small>查看日 K 与沪深两市成交额 →</small>
          <DailyPreview candles={shanghaiHistory} />
        </a>
        <a href="#us-volatility">
          <span>美股波动 · VIX</span>
          <strong>{usFearGauge ? formatPrice(usFearGauge.value) : "—"}<em className={usFearGauge ? fearTone(usFearGauge.value) : "is-flat"}>{usFearGauge?.level ?? unavailable}</em></strong>
          <span>{usFearGauge ? `${usFearGauge.source} · ${usFearGauge.updatedAt}` : "暂无快照"}</span>
          <small>查看 VIX 日 K 与计算口径 →</small>
          <DailyPreview candles={usFearGauge?.history} />
        </a>
      </div>
      <Movers rankedMoves={rankedMoves} />
    </div>
    {pendingCalendars > 0 && <p className={styles.calendarWarning}>{pendingCalendars} 个指数的日历待核验，已排除在开市统计外。</p>}
    <details className={styles.scope}>
      <summary>广度、快照与场所口径</summary>
      <dl>
        <div><dt>开市广度</dt><dd>按当地日历和常规时段统计，计入平盘。仅纳入当前交易时段内、距今不足 20 分钟的现货报价。缺失、时刻待核验及过期报价均排除。</dd></div>
        <div><dt>现货时区</dt><dd>海外源时区未提供时，按当地和北京时间分别核验，至少一种解释须符合时段与时效要求。此时只显示采集距今的时间，无法确定报价延迟。</dd></div>
        <div><dt>快照与榜单</dt><dd>各指数按最近现货比较，沿用行情源时刻。日 K 小图仅展示已取得的历史数据。</dd></div>
        <div><dt>交易所</dt><dd>沪深跨市指数覆盖上海与深圳，美股覆盖纽交所与纳斯达克。临时停市与特殊时段以交易所公告为准。</dd></div>
      </dl>
    </details>
  </section>;
}
