import { selectTimelineCategory, signalArrival, timelineCategories, type SignalTimelineFilters, type SignalTimelinePage, type TimelineCategory } from "../../lib/holdingSignalTimeline.ts";
import { signalStateLabels } from "../../lib/signalEvidence.ts";

export const signalCoverageLabels = {
  evaluated: "已完整核验",
  "no-signal": "已完整核验 · 无信号",
  missing: "该时段未采集",
  unknown: "覆盖未知",
} as const;

export function exportHoldingSignalCsv(
  page: SignalTimelinePage, filters: SignalTimelineFilters, category: TimelineCategory = "", exportedAt = new Date(),
): string {
  const { selected } = selectTimelineCategory(page.records, category);
  const rows: Array<Array<string | number | null>> = [
    ["范围", filters.scope === "today" ? "各市场当日" : "全部日期", "A 股交易日", page.tradeDates.CN, "美股交易日", page.tradeDates.US],
    ["市场", filters.market || "全部", "证券", filters.stockKey || "全部", "方向", filters.side || "全部",
      "周期", filters.period || "全部", "状态", filters.state ? signalStateLabels[filters.state] : "全部"],
    ["仅未读", filters.view === "unread" ? "是" : "否", "仅反转或收盘确认", filters.view === "important" ? "是" : "否",
      "分类", category ? timelineCategories[category] : "全部", "已读至版本", page.readThrough],
    ["导出时刻（UTC）", exportedAt.toISOString(), "命中数", selected.length, "数据版本", page.version],
    ["覆盖限制", "仅导出本账户实际保存的匹配记录。没有采集证据的时段覆盖未知；未保存记录不代表无信号。"],
    ["证券", "交易日", "周期", "信号发生时间（市场当地）", "方向", "评分", "状态", "K 线触发价", "首次确认（UTC）",
      "最近复核（UTC）", "最近变更时间（UTC）", "反转", "同方向续发", "收盘确认", "来源", "依据", "历史状态变更", "本账户首次看到（UTC）", "记录版本"],
    ...selected.map((entry) => {
      const { stockKey, record, reversal, sameDirection, atClose, source } = entry;
      return [
        stockKey, record.date, record.period, record.time, record.side, record.score, signalStateLabels[record.state],
        record.price ?? "未取得", record.firstConfirmedAt ?? "未知", record.lastReviewedAt ?? "未知", record.observedAt, reversal, sameDirection ? "是" : "",
        atClose ? (record.period === "1d" ? "日 K 收盘确认" : "分钟末根确认") : "", source, record.reasons.join("、"),
        JSON.stringify(record.changes), signalArrival(entry).firstSeen || "未知", entry.revision,
      ];
    }),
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
