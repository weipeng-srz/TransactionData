import { useEffect, useState } from "react";
import { createRequestDeadline } from "../lib/requestDeadline";
import { fundReviewDate, fundTarget, type FundNav, type USFundProfile } from "../lib/usFundProfiles";

export default function USFundPanel({ code, profile, active }: {
  code: string;
  profile?: USFundProfile;
  active: boolean;
}) {
  const [result, setResult] = useState<{ nav?: FundNav; failed: boolean }>();
  useEffect(() => {
    if (!active || !profile?.snapshot) return;
    const deadline = createRequestDeadline(undefined, 5_000);
    let cancelled = false;
    void deadline.run(async () => {
      const response = await fetch("/api/us-stock-financials", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }), signal: deadline.signal,
      });
      if (!response.ok) return null;
      const data = await response.json() as { code: string; fund?: { navSource: string; nav?: FundNav } };
      const nav = data.fund?.nav;
      return data.code === code && data.fund?.navSource === "issuer" && nav
        && /^\d{4}-\d{2}-\d{2}$/.test(nav.date) && Number.isFinite(nav.usd) && nav.usd > 0 ? nav : null;
    }).catch(() => null).then(nav => {
      if (!cancelled) setResult(previous => nav && (!previous?.nav || nav.date >= previous.nav.date)
        ? { nav, failed: false } : { nav: previous?.nav, failed: true });
    }).finally(deadline.dispose);
    return () => { cancelled = true; deadline.cancel(); };
  }, [active, code, profile]);

  if (!profile) return <section className="rail-card">
    <h3>{code} · ETF 资料待核验</h3>
    <p>检索名称标明 ETF。尚未取得可核验的发行人资料，暂缺底层标的、杠杆目标、费用率和每份净值。</p>
    <p>公司财报与流通股东结构不适用。</p>
  </section>;

  const nav = result?.nav ?? profile.snapshot;
  const status = result?.failed ? (result.nav ? "刷新失败，保留上次披露" : "未取得新披露，显示历史快照")
    : result?.nav ? "发行人披露" : "历史快照，正在核对发行人披露";
  return <section className="fundamentals-card" aria-label="ETF 产品资料">
    <div className="fundamentals-heading">
      <h3>{code} · ETF 产品资料</h3>
      <div className="fundamentals-heading-meta">
        <span>产品资料核对于 {fundReviewDate}</span>
        <a href={profile.url} target="_blank" rel="noreferrer">发行人资料 ↗</a>
        {profile.feeSource && <a href={profile.feeSource} target="_blank" rel="noreferrer">费用表 ↗</a>}
      </div>
    </div>
    <div className="fundamental-metrics">
      <div className="fundamental-metric"><span>发行方</span><strong>{profile.issuer}</strong></div>
      <div className="fundamental-metric"><span>底层标的</span><strong>{profile.underlying}</strong><small>{fundTarget(profile)}</small></div>
      <div className="fundamental-metric" aria-live="polite">
        <span>每份净值 NAV（美元）</span>
        <strong>{nav ? `$${nav.usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 })} · ${nav.date}` : "待核验"}</strong>
        <small>{nav ? status : "请查阅发行人披露"}</small>
      </div>
      <div className="fundamental-metric">
        <span>年化{profile.feeBasis}</span>
        <strong>{profile.expensePct.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}%</strong>
        <small>交易及融资等成本可能另计</small>
      </div>
    </div>
    <div className="fundamentals-note">
      {profile.dailyMultiple != null && "单日目标不适用于多日累计收益。"}
      NAV 与交易价格分列，仅供查阅。公司财报与流通股东结构不适用，底层公司的财报不计入基金评分。
    </div>
  </section>;
}
