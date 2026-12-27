import { signalLabel, signalStateLabels, type SignalRecord } from "../lib/signalEvidence";
import type { TimelineSignal } from "../lib/holdingSignalTimeline";
import { minuteFollowUp, type MinuteReview } from "../lib/minuteSignalContext";
import type { StockCurrency } from "../lib/security";
import styles from "./SignalInspection.module.css";

export default function SignalInspection({ signal, currency, source, annotation, minuteReview: review, minuteSeries }: {
  signal: SignalRecord | TimelineSignal;
  currency: StockCurrency;
  source: string;
  annotation?: string;
  minuteReview?: MinuteReview;
  minuteSeries?: Parameters<typeof minuteFollowUp>[1];
}) {
  const period = signal.period === "1m" ? "1 分钟" : "日 K";
  const zone = currency === "USD" ? "美东时间" : "北京时间";
  const clock = signal.time ? `${signal.date} ${signal.time}` : signal.date;
  const status = signal.period === "1m" && signal.state === "confirmed" ? "历史确认" : signalStateLabels[signal.state];
  const followUp = signal.invalidatedTime ? signal.invalidatedTime + " 两根 5 分钟 K 确认失效" : minuteFollowUp(signal, minuteSeries, currency === "USD" ? "US" : "CN", review ?? null);
  const money = new Intl.NumberFormat("zh-CN", { style: "currency", currency, maximumFractionDigits: currency === "USD" ? 4 : 3 });
  const priceLabel = signal.state === "withdrawn" ? "撤销前触发价" : signal.state === "forming" ? "暂态触发价" : "触发价";
  const price = signal.price != null && Number.isFinite(signal.price) && signal.price > 0 ? money.format(signal.price) : "未取得";
  const timestamp = (value: string) => new Date(value).toLocaleString("zh-CN", { hour12: false, timeZone: currency === "USD" ? "America/New_York" : "Asia/Shanghai" });
  return <details className={styles.inspection}>
    <summary>
      <span className={styles.badge} data-state={signal.state}>{signalLabel(signal)} · {status}</span>
      <span>{clock} · {period}</span>
      <span className={styles.trigger}>{priceLabel} {price}</span>
      {review ? <span className={styles.context} data-risk={review.highRisk || Boolean(followUp)}>{review.label} · {followUp || review.warning}</span> : null}
      {!review && followUp && <small>{followUp}</small>}
      {annotation ? <small>{annotation}</small> : null}
    </summary>
    <dl>
      <div><dt>触发 K 线</dt><dd>{clock} · {zone} · {period}</dd></div>
      <div><dt>{priceLabel}</dt><dd>{price}</dd></div>
      <div><dt>证据范围</dt><dd>{signal.evidenceScope === "account" ? "账户时间线" : "本页观测，可能含历史补算"}</dd></div>
      <div><dt>事件 ID</dt><dd>{signal.eventId ?? signal.key}</dd></div>
      <div><dt>规则版本</dt><dd>{signal.ruleVersion ?? "未知"}</dd></div>
      {signal.recoveredAt && <div><dt>数据恢复</dt><dd>{timestamp(signal.recoveredAt)} · 保留原事件</dd></div>}
      {followUp && <div><dt>后续状态</dt><dd>{followUp}</dd></div>}
      <div><dt>首次观测</dt><dd>{signal.firstSeenAt ? timestamp(signal.firstSeenAt) : "未知"}</dd></div>
      <div><dt>首次本机可用</dt><dd>{signal.firstAvailableAt ? timestamp(signal.firstAvailableAt) : "无送达记录"}</dd></div>
      <div><dt>首次账户接收</dt><dd>{signal.firstReceivedAt ? timestamp(signal.firstReceivedAt) : "无接收记录"}</dd></div>
      {signal.withdrawnAt && <div><dt>最近撤回</dt><dd>{timestamp(signal.withdrawnAt)}</dd></div>}
      <div><dt>首次确认</dt><dd>{signal.firstConfirmedAt ? <time dateTime={signal.firstConfirmedAt}>{timestamp(signal.firstConfirmedAt)} · {zone}{signal.confirmationSource === "derived" && " · 由旧变更推算"}</time> : "未知"}</dd></div>
      <div><dt>最近复核</dt><dd>{signal.lastReviewedAt ? <time dateTime={signal.lastReviewedAt}>{timestamp(signal.lastReviewedAt)} · {zone}</time> : "未知"}</dd></div>
      {source ? <div><dt>K 线来源</dt><dd>{source}</dd></div> : null}
      <div><dt>得分依据</dt><dd>{signal.reasons.join("、")}</dd></div>
      {signal.period === "1m" ? <>
        <div><dt>规则确认</dt><dd>下一根有效分钟线到达时复核，尾根需独立收盘核验。撤销表示原规则消失，后续价格失效单独记录。</dd></div>
        {review ? <>
          <div><dt>触发时方向</dt><dd>{review.directions.map((direction, index) =>
            `${["5 分", "15 分", "60 分", "日线"][index]} ${direction ?? "待核验"}`).join(" · ")}
            <br /><small>分钟看相邻两根完整 K 的收价，日线看前一交易日收价相对 5 个交易日前的方向。</small></dd></div>
          <div><dt>关键位</dt><dd>{review.reference
            ? <>前 10 日支撑 {money.format(review.reference.support)} · 前 20 日压力 {money.format(review.reference.resistance)}
              {review.reference.broken ? " · 前一日收盘已破位" : null}</>
            : "历史样本或复权口径待核验"}</dd></div>
          <div><dt>VWAP</dt><dd>{review.vwap == null ? "分钟量额缺失或不连续" :
            `${money.format(review.vwap)} · 触发价${review.below ? "低于" : signal.price === review.vwap ? "等于" : "高于"}盘中均价`}
            <br /><small>从 09:31 至触发分钟的累计成交额除以累计股数。</small></dd></div>
          <div><dt>突破与破位</dt><dd>{review.closes.length
            ? review.closes.map((bar) => `${bar.time} 收 ${money.format(bar.price)}`).join(" · ")
            : "缺连续两根已完成的 5 分钟 K"}
            <br />{review.breakout ? "突破确认" : review.breakdown ? "破位确认" : review.breakout == null ? "待核验" : "未确认突破或破位"}
            <br /><small>连续两根 5 分钟 K 收价和触发价均高于压力或低于支撑才确认突破或破位。趋势 B 需四周期同升、站上 VWAP 且日线未破位。其余可比的 B 仅作反弹观察。</small></dd></div>
          <div><dt>失效条件</dt><dd>{review.invalidateAt == null ? "价位待核验，暂不确认方向" :
            `连续两根已完成的 5 分钟 K 收价${signal.side === "B" ? "低于" : "高于"} ${money.format(review.invalidateAt)}`}</dd></div>
          {followUp ? <div><dt>触发后复核</dt><dd>{followUp} · 仅按已取得的同日后续 K 线判断，保留触发时原分。</dd></div> : null}
          <div><dt>分项评分</dt><dd>买入机会 {review.opportunity} · 卖出风险 {review.risk}
            <br /><small>命中项 / 可核验项。分别计四周期升降、触发价相对 VWAP、突破或破位，风险另计前日收盘破位。按当前取得的触发时切片复核，不能当作胜率或当时已可交易的证据。</small></dd></div>
        </> : <div><dt>多周期复核</dt><dd>{signal.state === "withdrawn" ? "信号已撤回" : signal.state === "confirmed"
          ? "同日分钟数据缺失、过期或触发价不一致，无法复核" : "待正式确认，暂不评分"}</dd></div>}
      </> : null}
    </dl>
    {signal.changes.length ? <ol aria-label="观测到的状态变化">
      {signal.changes.map((change, index) => <li key={`${change.at}:${index}`}>
        <time dateTime={change.at}>{timestamp(change.at)}</time>
        <span>
          {change.from ? `${change.from} → ` : "首次记录 · "}{change.to}
          {change.atClose ? " · 收盘确认" : ""}
          {change.price == null ? "" : ` · ${money.format(change.price)}`}
          {change.reasons?.length ? ` · ${change.reasons.join("、")}` : ""}
        </span>
      </li>)}
    </ol> : <small>当前观测状态：{status}</small>}
  </details>;
}
