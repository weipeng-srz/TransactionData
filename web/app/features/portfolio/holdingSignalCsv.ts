import { selectTimelineCategory, signalArrival, timelineCategories, type SignalTimelineFilters, type SignalTimelinePage, type TimelineCategory } from "../../lib/holdingSignalTimeline.ts";
import { signalStateLabels } from "../../lib/signalEvidence.ts";
import { confirmationDelivery, minuteTimingLabel } from "../../lib/holdingSignalLatency.ts";

export const signalCoverageLabels = {
  evaluated: "已完整核验",
  "no-signal": "已完整核验 · 无信号",
  missing: "该时段未采集",
  unknown: "覆盖未知",
} as const;

export function exportHoldingSignalCsv(
  page: SignalTimelinePage, filters: SignalTimelineFilters, category: TimelineCategory = "", exportedAt = new Date(),
  visible: ReadonlyMap<string, string> = new Map(),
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
    ["证券", "交易日", "周期", "触发 K 结束（市场当地）", "方向", "评分", "状态", "K 线触发价", "首次确认（UTC）",
      "最近复核（UTC）", "最近变更时间（UTC）", "反转", "同方向续发", "收盘确认", "来源", "依据", "历史状态变更", "首次观测（UTC）", "记录版本",
      "首次确认本机可用（UTC）", "首次确认账户接收（UTC）", "分钟触发到确认快照（毫秒）", "确认快照到本机（毫秒）",
      "本机到账户（毫秒）", "分钟触发到账户（毫秒）", "重传变更数", "撤回次数", "补录依据", "事件 ID", "首次规则版本", "首次确认来源",
      "首次观测本机入队（UTC）", "最近撤销（UTC）", "失效 K（当地）", "最近恢复（UTC）", "数据质量", "观测及入队接收证据",
      "分钟首次确认计算完成（UTC）", "本页时间线首次可见（UTC）", "通知送达（UTC）", "投递状态", "时效",
      "首现到首确快照（毫秒）", "首确快照到计算完成（毫秒）", "计算完成到入队（毫秒）", "接收到通知送达（毫秒）", "首确重传",
      "首次观测计算完成（UTC）"],
    ...selected.map((entry) => {
      const { stockKey, record, reversal, sameDirection, atClose, source } = entry;
      const delivery = confirmationDelivery(entry);
      const timing = delivery.timing;
      return [
        stockKey, record.date, record.period, record.time, record.side, record.score, signalStateLabels[record.state],
        record.price ?? "未取得", record.firstConfirmedAt ?? "未知", record.lastReviewedAt ?? "未知", record.observedAt, reversal, sameDirection ? "是" : "",
        atClose ? (record.period === "1d" ? "日 K 收盘确认" : "分钟末根确认") : "", source, record.reasons.join("、"),
        JSON.stringify(record.changes), signalArrival(entry).firstSeen || "未知", entry.revision,
        delivery.availableAt ?? "未知", delivery.receivedAt ?? "未知", delivery.snapshotMs ?? "未知",
        delivery.clientMs ?? "未知", delivery.syncMs ?? "未知", delivery.arrivalMs ?? "未知",
        record.changes.filter((change) => change.retried).length,
        record.changes.filter((change) => / 已撤销$/.test(change.to) && !/ 已撤销$/.test(change.from)).length,
        record.changes[0]?.backfill === "initial" ? "初始化补录" : record.changes[0]?.backfill === "gap" ? "缺口补采" : "",
        entry.timelineKey, record.ruleVersion ?? "未知", record.confirmationSource ?? "未知",
        record.firstAvailableAt ?? "未知", record.withdrawnAt ?? "", record.invalidatedTime ?? "", record.recoveredAt ?? "",
        record.quality ?? "未知", record.confirmationSource === "recorded" && record.firstAvailableAt
          && delivery.availableAt && delivery.receivedAt && record.ruleVersion ? "齐全" : "缺证据",
        delivery.evaluatedAt ?? "未知", visible.get(entry.timelineKey + "|" + record.firstConfirmedAt) ?? "未知", entry.notifiedAt ?? "未知", delivery.deliveryStatus,
        ...(record.period === "1m" ? [
          minuteTimingLabel(timing), timing.firstSeenToConfirmationMs ?? "未知", timing.confirmationToCalculationMs ?? "未知",
          timing.calculationToQueueMs ?? "未知", timing.receiptToNoticeMs ?? "未知",
          timing.firstConfirmedAt ? timing.retried ? "是" : "否" : "未知", timing.firstEvaluatedAt ?? "未知",
        ] : ["未知", "", "", "", "", "", ""]),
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
