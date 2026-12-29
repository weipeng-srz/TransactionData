"use client";

import { useMemo, useState } from "react";
import { AppSelect, SelectOption } from "../../components/AppSelect";
import SignalPerformanceTable from "../../components/SignalPerformanceTable";
import type { ObservedBook, ReplayEvent, ReplayQuote } from "../../lib/minuteReplay";
import { minuteSignalSamples } from "../../lib/minuteSignalPerformance";

export default function MinuteReplayStats({ events, quotes }: {
  events: readonly ReplayEvent[];
  quotes: readonly (ObservedBook | ReplayQuote)[];
}) {
  const [minutes, setMinutes] = useState<5 | 15>(5);
  const { samples, estimated } = useMemo(() => minuteSignalSamples(events, quotes, minutes), [events, quotes, minutes]);
  return <SignalPerformanceTable title="分钟信号表现" samples={samples} horizon={
    <label>观察期<AppSelect value={minutes} onChange={event => setMinutes(event.target.value === "15" ? 15 : 5)}>
      <SelectOption value="5">5 分钟</SelectOption><SelectOption value="15">15 分钟</SelectOption>
    </AppSelect></label>
  }>
    {!samples.some(sample => sample.outcome) && <p>没有成熟的 {minutes} 分钟样本，不统计本期收益和正收益占比。</p>}
    <p>双边中间价变化仅描述后续路径，不代表可成交的策略收益。</p>
    <p>同一根 K 线仅用首次确认 B 的分数，后续撤回仍保留。排除估计时间 {estimated} 条。行业、波动状态取可用前已接收的同日盘口标签，请核对导入时点。</p>
    <p>从信号可用后的首个双边盘口中间价起，观察至满 {minutes} 分钟的首个中间价。只取同日连续交易盘口，缺档、间隔超过 60 秒或未到期均不计完成。</p>
  </SignalPerformanceTable>;
}
