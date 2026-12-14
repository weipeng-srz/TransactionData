import type { SignalTimelineFilters, SignalTimelinePage } from "../../lib/holdingSignalTimeline.ts";
import { signalStateLabels } from "../../lib/signalEvidence.ts";

export const signalCoverageLabels = {
  evaluated: "已完整核验",
  "no-signal": "已完整核验 · 无信号",
  missing: "该时段未采集",
  unknown: "覆盖未知",
} as const;

export function exportHoldingSignalCsv(page: SignalTimelinePage, filters: SignalTimelineFilters): string {
  const rows: Array<Array<string | number | null>> = [
    ["范围", filters.scope === "today" ? "今日全部" : "全部日期", "A 股交易日", page.tradeDates.CN, "美股交易日", page.tradeDates.US],
    ["覆盖限制", "仅导出本账户实际保存的匹配记录。没有采集证据的时段覆盖未知；未保存记录不代表无信号。"],
    ["证券", "交易日", "周期", "信号发生时间（市场当地）", "方向", "评分", "状态", "K 线触发价", "首次确认（UTC）",
      "最近复核（UTC）", "最近变更时间（UTC）", "反转", "同方向续发", "收盘确认", "来源", "依据", "历史状态变更"],
    ...page.records.map(({ stockKey, record, reversal, sameDirection, atClose, source }) => [
      stockKey, record.date, record.period, record.time, record.side, record.score, signalStateLabels[record.state],
      record.price ?? "未取得", record.firstConfirmedAt ?? "未知", record.lastReviewedAt ?? "未知", record.observedAt, reversal, sameDirection ? "是" : "",
      atClose ? (record.period === "1d" ? "日 K 收盘确认" : "分钟末根确认") : "", source, record.reasons.join("、"),
      JSON.stringify(record.changes),
    ]),
    [],
    ["采集证据", "证券", "交易日", "周期", "起始（市场当地）", "结束（市场当地）", "更新时间（UTC）", "状态"],
    ...page.coverage.flatMap((coverage) => coverage.spans.map((span) => [
      "覆盖", coverage.stockKey, coverage.date, coverage.period, span.from, span.through, coverage.updatedAt, signalCoverageLabels[span.state],
    ])),
  ];
  return "\ufeff" + rows.map((row) => row.map((value) => {
    const literal = value == null ? "" : String(value);
    const safe = typeof value === "string" && /^\s*[=+\-@]/.test(literal) ? "'" + literal : literal;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(",")).join("\r\n");
}
