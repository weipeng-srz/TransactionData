import { useState, type CSSProperties } from "react";
import { projectRobinsonPoint } from "../../lib/robinsonProjection";
import { type CashEvidence, compactIndexName, signedPercent, tone } from "./format";

type MappedMarket = CashEvidence & { id: string; city: string; name: string; longitude: number; latitude: number; changePct?: number };

const mapLabelOffsets: Record<string, { x: number; y: number }> = {
  dow: { x: -100, y: 12 },
  bovespa: { x: 10, y: -15 },
  ftse: { x: -50, y: -48 },
  shanghai: { x: -100, y: -50 },
  asx: { x: -116, y: -10 },
};
const mapTickerLabels: Record<string, string> = {
  dow: "DOW", bovespa: "BVSP", ftse: "FTSE", shanghai: "上证", asx: "ASX",
};

export default function MarketMap({ mappedMarkets, loading }: { mappedMarkets: MappedMarket[]; loading: boolean }) {
  const [active, setActive] = useState("");
  const coverage = mappedMarkets.filter(({ changePct }) => Number.isFinite(changePct)).length;
  return (
        <section id="global-map" className="global-map-card" aria-label="全球主要股指地图" tabIndex={-1} aria-busy={loading}>
          <header>
            <h2>全球代表指数</h2>
            <div className="global-map-header-meta">
              <span className="global-map-count">{loading ? "正在获取现货行情" : `现货涨跌幅 ${coverage} / ${mappedMarkets.length}`}</span>
              <div className="global-legend"><span className="is-up">上涨</span><span className="is-down">下跌</span><span>平盘</span>{!loading && coverage < mappedMarkets.length && <span>— 缺失</span>}</div>
            </div>
          </header>
          <div className="global-map-stage">
            <div className="global-map-viewport">
              {/* The land silhouette and every market use the exact same Robinson viewBox. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img className="global-map-land" src="/world-map-robinson.svg" alt="" aria-hidden="true" />
              {mappedMarkets.map((market) => <MarketMapMarker key={market.id} {...market} active={active === market.id} onActivate={() => setActive(market.id)} />)}
            </div>
            <div className="global-map-mobile-list" aria-label="全球主要市场行情列表">
              {mappedMarkets.map((market) => {
                const changeLabel = market.changePct == null ? "—" : signedPercent(market.changePct);
                return (
                  <a key={market.id} href={`#quote-${market.id}`} data-active={active === market.id}
                    onFocus={() => setActive(market.id)} onPointerEnter={() => setActive(market.id)} onClick={() => setActive(market.id)}>
                    <article className={tone(market.changePct)}>
                      <span><strong>{market.city} · {compactIndexName(market.name)}</strong>
                        <small>{market.status}</small>
                        {market.stamp && <small>{market.stamp}</small>}
                        {market.collection && <small>{market.collection}</small>}
                        {market.age && <small className="global-quote-warning">{market.age}</small>}
                        {market.issue && <small className="global-quote-warning">{market.issue}</small>}
                      </span>
                      <b>{changeLabel}</b>
                    </article>
                  </a>
                );
              })}
            </div>
          </div>
          <footer><span>悬停查看现货时间 · 选择指数查看来源</span><span>最近现货涨跌幅 · 不含延长时段代理</span></footer>
        </section>
  );
}

function MarketMapMarker({ id, city, name, longitude, latitude, changePct, active, onActivate, status, collection, stamp, age, issue }: MappedMarket & { active: boolean; onActivate: () => void }) {
  const projected = projectRobinsonPoint(longitude, latitude);
  const offset = mapLabelOffsets[id] ?? { x: 14, y: -18 };
  const style = {
    left: `${projected.left.toFixed(3)}%`,
    top: `${projected.top.toFixed(3)}%`,
    "--marker-label-x": `${offset.x}px`,
    "--marker-label-y": `${offset.y}px`,
  } as CSSProperties;
  const changeLabel = changePct == null ? "涨跌幅缺失" : signedPercent(changePct);
  const details = [stamp, collection, status, age, issue].filter(Boolean).join(" · ");

  return (
    <div className={`global-map-marker ${tone(changePct)}`} style={style} data-map-id={id}>
      <a className="global-marker-label" data-active={active} href={`#quote-${id}`} onFocus={onActivate} onPointerEnter={onActivate} onClick={onActivate}
        title={details}
        aria-label={`${city}，${name}，现货${changeLabel}，${details}，前往区域行情`}>
        <small>{city} · {changePct == null ? "缺失" : issue ? "待核验" : "现货"}</small>
        <span className="global-marker-desktop-value"><strong>{compactIndexName(name)}</strong><b>{changePct == null ? "—" : changeLabel}</b></span>
        <span className="global-marker-mobile-value"><strong>{mapTickerLabels[id] ?? compactIndexName(name)}</strong><b>{changePct == null ? "—" : changeLabel}</b></span>
      </a>
    </div>
  );
}

