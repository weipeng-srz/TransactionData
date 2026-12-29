import type { MinuteReplayRecord } from "./holdingSignalTimeline.ts";
import { parseReplayQuotes, replayDefaults, replayHeader } from "./minuteReplay.ts";
import { runVerifiedReplay } from "./minuteConsistency.ts";

const date = "2026-12-21";
const local = (time: string) => new Date(date + "T" + time + "+08:00").toISOString();
const change = (revision: number, time: string, to: string, from = "") => ({
  revision, at: local(time), from, to, price: 10, ruleVersion: "demo-v1",
  availableAt: local(time), receivedAt: local(time),
});

function scenario(stockKey: string, time: string, changes: MinuteReplayRecord["record"]["changes"],
  side: "B" | "S", score: number, state: "confirmed" | "withdrawn" = "confirmed"): MinuteReplayRecord {
  const end = changes.at(-1)!;
  return {
    stockKey, timelineKey: [date, "0", time, "1m", stockKey].join("|"),
    record: { period: "1m", date, time, changes, firstConfirmedAt: changes[0].at, confirmedAt: changes[0].at,
      state, confirmationSource: "recorded" },
    stored: { revision: end.revision!, state, side, score, price: 10, observedAt: end.at },
  };
}

// Synthetic fixtures deliberately include one inconsistent independent state.
// Never mix these records or order books with an account or a user's upload.
export function minuteReplayExample(config = replayDefaults) {
  const first = { ...change(1, "10:00:00", "B4 已确认"), receivedAt: local("10:00:01") };
  const records = [
    scenario("600410", "09:59", [first, first, change(2, "10:00:25", "B5 已确认", first.to)], "B", 5),
    scenario("000001", "10:02", [change(3, "10:03:02", "B3 已确认")], "B", 3),
    scenario("000001", "10:03", [change(3, "10:03:02", "S4 已确认")], "S", 4),
    scenario("600519", "10:01", [change(4, "10:03:12", "B4 已确认")], "B", 4),
    scenario("000002", "10:04", [{ ...change(5, "10:05:01", "B3 已确认"), availableAt: null }], "B", 3),
    scenario("000333", "10:05", [change(6, "10:06:01", "B4 已确认")], "B", 5),
    scenario("600000", "10:06", [change(7, "10:07:00", "B3 已确认"),
      change(8, "10:07:01", "B3 已撤销", "B3 已确认")], "B", 3, "withdrawn"),
  ];
  const book = (code: string, time: string) => [code, date, time, time, 10, 500, 10.01, 500, "交易", 11, 9, 1, 0, "", ""].join(",");
  const quotes = parseReplayQuotes([replayHeader,
    ...Array.from({ length: 6 }, (_, i) => book("600410", "10:0" + i + ":02")),
    book("000001", "10:03:03"), book("600519", "10:03:13"), book("000002", "10:05:02"),
    book("000333", "10:06:02"), book("600000", "10:07:02"),
  ].join("\n"));
  return { ...runVerifiedReplay({ records, total: records.length, version: "demo-v1", next: null }, quotes, config),
    sample: true, file: "合成盘口" };
}
