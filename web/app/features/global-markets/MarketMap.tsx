import { useState, type CSSProperties } from "react";
import { projectRobinsonPoint } from "../../lib/robinsonProjection";
import { compactIndexName, signedPercent, tone } from "./format";

type MappedMarket = { id: string; city: string; name: string; longitude: number; latitude: number; changePct?: number; time: string; status: string };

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

export default function MarketMap({ mappedMarkets }: { mappedMarkets: MappedMarket[] }) {
  const [active, setActive] = useState("");
  return (
        <section id="global-map" className="global-map-card" aria-label="全球主要股指地图" tabIndex={-1}>
          <header>
            <div><p>MARKET REGIONS</p><h2>全球主要市场板块</h2></div>
            <div className="global-map-header-meta">
              <span className="global-map-count">{mappedMarkets.length} 个区域代表 · 现货</span>
              <div className="global-legend"><span className="is-up">上涨</span><span className="is-down">下跌</span><span>平盘</span></div>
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
                const changeLabel = market.changePct == null ? "等待行情" : signedPercent(market.changePct);
                return (
                  <a key={market.id} href={`#quote-${market.id}`} data-active={active === market.id}
                    onFocus={() => setActive(market.id)} onPointerEnter={() => setActive(market.id)} onClick={() => setActive(market.id)}>
                    <article className={tone(market.changePct)}>
                      <span><strong>{market.city} · {compactIndexName(market.name)}</strong><small>当地采集 {market.time} · {market.status}</small></span>
                      <b>{market.changePct == null ? "—" : changeLabel}</b>
                    </article>
                  </a>
                );
              })}
            </div>
          </div>
          <footer><span>每个区域选取一个代表 · 选择市场查看区域行情与来源</span><span>红涨绿跌 · 行情每 10 秒刷新</span></footer>
        </section>
  );
}

function MarketMapMarker({ id, city, name, longitude, latitude, changePct, active, onActivate, status, time }: MappedMarket & { active: boolean; onActivate: () => void }) {
  const projected = projectRobinsonPoint(longitude, latitude);
  const offset = mapLabelOffsets[id] ?? { x: 14, y: -18 };
  const style = {
    left: `${projected.left.toFixed(3)}%`,
    top: `${projected.top.toFixed(3)}%`,
    "--marker-label-x": `${offset.x}px`,
    "--marker-label-y": `${offset.y}px`,
  } as CSSProperties;
  const changeLabel = changePct == null ? "等待行情" : signedPercent(changePct);

  return (
    <div className={`global-map-marker ${tone(changePct)}`} style={style} data-map-id={id}>
      <a className="global-marker-label" data-active={active} href={`#quote-${id}`} onFocus={onActivate} onPointerEnter={onActivate} onClick={onActivate}
        aria-label={`${city}，${name}，现货${changeLabel}，当地采集 ${time}，${status}，前往区域行情`}>
        <small>{city} · {status}</small>
        <span className="global-marker-desktop-value"><strong>{compactIndexName(name)}</strong><b>{changePct == null ? "—" : changeLabel}</b></span>
        <span className="global-marker-mobile-value"><strong>{mapTickerLabels[id] ?? compactIndexName(name)}</strong><b>{changePct == null ? "—" : changeLabel}</b></span>
      </a>
    </div>
  );
}

