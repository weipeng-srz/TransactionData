import type { PriceReview } from "../lib/corporateActions";

function percent(value: number) {
  return (value > 0 ? "+" : "") + value.toFixed(2) + "%";
}

export default function PriceReviewNote({ review }: { review: PriceReview }) {
  const { action, result, price, rawPrevious, issue } = review;
  return <div className="study-note" role="note" aria-label="除权与总回报">
    {action && <strong>{action.date} · {action.source} · 每旧股换 {Number(action.ratio.toFixed(8))} 股，派现 {action.cash} USD</strong>}
    <div>原始现价 {price}{result && <> · 原始前收 {rawPrevious}（{percent(result.rawPct)}）
      {" · "}复权参考 {result.reference.toFixed(4)}（{percent(result.adjustedPct)}）
      {" · "}<strong>含现金理论总回报 {percent(result.totalPct)}</strong></>}</div>
    {issue && <><strong>{issue}</strong>
      <div>{review.valuationBlocked ? "原始报价仅供核对，暂不计算持仓市值和成本浮盈。" : "市值和成本浮盈按原始报价估值。"}持仓当日总回报待核验，未计入交易日盈亏。</div>
    </>}
    {action && <small>按除息前持有估算，未扣税费。
      {action.scheduledPayDate && <>发行人计划于 {action.scheduledPayDate} 发放，实际到账未核实，发放日不重复计入收益。</>}
      实际到账以券商为准，成本浮盈不含分配。</small>}
  </div>;
}
