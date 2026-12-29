import { cnStockVenue, validMarketDay, validMarketTime } from "./cnMarketValidation.ts";
import type { DailyTradesRequest, ParsedDailyTrades } from "./dailyTrades.ts";

export type TradeReference = {
  date: string;
  time: string;
  fetchedAt: string;
  amount: number | null;
  after: number | null;
  shares: number | null;
};

// Only field 35 contains turnover in yuan. The rounded ten-thousand-yuan
// fallback for display quotes cannot support a per-print rounding tolerance.
export function parseTradeReference(body: string, request: DailyTradesRequest): TradeReference {
  const match = /^\s*v_((?:sh|sz)\d{6})\s*=\s*"([^"]*)";?\s*$/.exec(body);
  const f = match?.[2].split("~") ?? [];
  if (match?.[1] !== cnStockVenue(request.code) + request.code || f[2] !== request.code) {
    throw new Error("腾讯成交额快照证券不符");
  }
  const stamp = f[30] || "";
  const date = stamp.slice(0, 4) + "-" + stamp.slice(4, 6) + "-" + stamp.slice(6, 8);
  const time = stamp.slice(8, 10) + ":" + stamp.slice(10, 12) + ":" + stamp.slice(12);
  if (!validMarketDay(date) || !validMarketTime(time) || !/^\d{14}$/.test(stamp)) throw new Error("腾讯成交额快照时点无效");
  const parts = f[35]?.split("/") ?? [];
  const amount = parts.length === 3 && /^\d+(?:\.\d{1,2})?$/.test(parts[2]) ? Number(parts[2]) : null;
  const after = /^\d+(?:\.\d{1,6})?$/.test(f[58]) ? Math.round(Number(f[58]) * 1e6) / 100 : null;
  const raw = Number(parts[1]), low = Number(f[34]), high = Number(f[33]);
  const possible = amount && low > 0 && high >= low && Number.isSafeInteger(raw) && raw > 0
    ? [raw, raw * 100].filter(n => amount >= (n - 50) * low && amount <= (n + 50) * high) : [];
  if ([amount, after].some(n => n != null && !Number.isSafeInteger(Math.round(n * 100)))) throw new Error("腾讯成交额快照金额异常");
  return { date, time, fetchedAt: new Date().toISOString(), amount, after, shares: possible.length === 1 ? possible[0] : null };
}

export type SequenceIssue = { late: boolean; expected: number; actual: number };

type CheckStatus = "相符" | "冲突" | "盘中观察" | "估算" | "待核验";
type Segment = { status: CheckStatus; count: number; amount: number; target: number | null; difference: number | null; tolerance: number | null };
export type TradeIntegrity = {
  regular: Segment;
  after: Segment;
  reason: string;
  before: TradeReference | null;
  end: TradeReference | null;
  clockRetry?: { original: TradeReference; retry: TradeReference | null; recovered: boolean };
  counterLag: boolean;
  sequence: string;
};

// The quote vendor assigns delayed closing prints through :59 to its normal
// turnover counter. This is not an exchange-session or aggressor classifier.
export const amountCutoff = "15:00:59";

function toleranceYuan(count: number, target: number, late: boolean) {
  return late ? count + 1 : Math.min(count + 1, Math.floor((target * 0.001 + 1000) * 100) / 100);
}

export function reviewTradeIntegrity(parsed: ParsedDailyTrades, before: TradeReference | null, end: TradeReference | null,
  sequenceIssue?: SequenceIssue, timelineEnd = ""): TradeIntegrity {
  const estimated = parsed.trades.some(t => t.amount == null);
  const segment = (late: boolean): Segment => {
    const rows = parsed.trades.filter(t => (t.time > amountCutoff) === late);
    const cents = rows.reduce((sum, t) => sum + Math.round((t.amount ?? t.price * t.volumeLots * 100) * 100), 0);
    if (!Number.isSafeInteger(cents)) throw new Error("成交明细金额合计无效");
    const target = (late ? end?.after : end?.amount) ?? null;
    const tolerance = estimated || target == null ? null : toleranceYuan(rows.length, target, late);
    return { count: rows.length, amount: cents / 100, target, status: "待核验", tolerance,
      difference: target == null ? null : (cents - Math.round(target * 100)) / 100 };
  };
  const regular = segment(false), after = segment(true);
  const audit: TradeIntegrity = { regular, after, counterLag: false, before, end, reason: "",
    sequence: sequenceIssue
      ? (sequenceIssue.late ? "盘后段" : "常规段") + "腾讯分页序号不连续，预期 " + sequenceIssue.expected + "，实际 " + sequenceIssue.actual
      : estimated ? "源未提供序号" : "已核对" };
  const reasons: string[] = [];
  const mismatch = (s: Segment, message: string) => { s.status = "冲突"; reasons.push(message); };
  const last = parsed.trades.at(-1)?.time ?? "";
  if (sequenceIssue) mismatch(sequenceIssue.late ? after : regular, audit.sequence);
  if (parsed.trades.some(t => t.time < "09:15:00" || (t.time > "11:30:59" && t.time < "13:00:00"))) {
    mismatch(regular, "存在常规交易时段以外的切片");
  }
  if (!before || !end || before.amount == null || end.amount == null) {
    reasons.push("缺少取数前后同证券的元级成交额快照");
  } else if (before.date !== end.date || end.time < before.time || end.amount < before.amount) {
    mismatch(regular, "快照日期、时间或累计金额倒退");
  } else {
    const stable = before.amount === end.amount;
    const closed = before.time >= "15:00:00";
    if (!regular.count || end.amount <= 0) mismatch(regular, "没有可核对的常规成交");
    if (!closed && last >= "15:00:00" && end.time < "15:00:00") mismatch(regular, "盘中快照不能核对收盘后的明细");
    const behind = last < before.time && regular.amount < before.amount - (regular.tolerance ?? 0);
    const ahead = last > end.time && regular.amount > end.amount + (regular.tolerance ?? 0);
    if (timelineEnd && last < timelineEnd && closed && stable) mismatch(timelineEnd > amountCutoff ? after : regular, "明细早于时间线末条");
    if (closed && last > amountCutoff && last > end.time) mismatch(after, "盘后明细晚于快照时点");
    if (estimated) {
      // Eastmoney rounds lots and has no per-slice actual amount. Only a
      // gross volume inconsistency is negative evidence, never certification.
      const shares = parsed.trades.reduce((sum, t) => sum + (t.time > amountCutoff ? 0 : t.volumeLots * 100), 0);
      const slack = 50 * (regular.count + 1);
      if (before.shares != null && end.shares != null) {
        const below = shares < before.shares - slack;
        const above = shares > end.shares + slack;
        if (!closed && ((below && last < before.time) || (above && last > end.time))) {
          audit.counterLag = true;
          reasons.push("东财切片与腾讯快照的时点和累计股数未对齐");
        } else if (below || above) mismatch(regular, "东财切片量与腾讯快照范围不符");
      }
      if (regular.status !== "冲突" && !audit.counterLag) regular.status = "估算";
      reasons.push("东财金额按价乘量估算，不能确认金额完整性");
    } else if (!closed && (behind || ahead)) {
      audit.counterLag = true;
      reasons.push(behind ? "明细截止早于取数前快照且金额不足，等待时点对齐" : "明细截止晚于取数后快照且金额更高，等待时点对齐");
    } else if (stable && Math.abs(regular.difference!) > regular.tolerance!) {
      mismatch(regular, "常规段成交额超出容差");
    } else if (!stable && (regular.amount < before.amount - regular.tolerance! || regular.amount > end.amount + regular.tolerance!)) {
      mismatch(regular, "常规段金额超出取数前后快照范围");
    } else if (regular.status !== "冲突") {
      regular.status = closed && stable ? "相符" : closed ? "待核验" : "盘中观察";
      if (!stable) reasons.push("取数期间累计成交额有变化");
    }
    if (parsed.trades.some(t => t.time > amountCutoff && (t.time < "15:05:00" || t.time > "15:30:00"))) {
      mismatch(after, "存在无法归入盘后定价的切片");
    } else if (before.after != null && end.after != null && before.after > end.after) {
      mismatch(after, "盘后快照金额倒退");
    } else if (before.time >= "15:31:00" && stable && before.after != null && before.after === end.after && !estimated) {
      if ((after.target! > 0 && !after.count) || Math.abs(after.difference!) > after.tolerance!) mismatch(after, "盘后成交额超出容差");
      else if (after.status !== "冲突") after.status = "相符";
    } else reasons.push("盘后需 15:31 起两次稳定的独立盘后金额字段");
  }
  audit.reason = reasons.join("，") || "两段金额均在容差内，仍可能存在容差内漏单或等额错配";
  return audit;
}

export function tradeNetMode(audit: TradeIntegrity) {
  if (audit.regular.status === "冲突" || audit.after.status === "冲突" || audit.regular.status === "待核验") return "暂停";
  if (audit.regular.status === "相符") return "常规段金额相符";
  return audit.before && audit.before.time < "15:00:00" ? "仅观察" : "暂停";
}

export function tradeAuditCells(audit: TradeIntegrity): string[] {
  const parts = (name: string, s: Segment) => [
    name + "核验=" + s.status, name + "条数=" + s.count, name + "合计(元)=" + s.amount,
    name + "快照(元)=" + (s.target ?? ""), name + "差额(元)=" + (s.difference ?? ""), name + "容差(元)=" + (s.tolerance ?? ""),
  ];
  const stamps = (key: string, ref: TradeReference | null) => [
    key + "快照时间=" + (ref ? ref.date + " " + ref.time : ""), key + "采集时间=" + (ref?.fetchedAt ?? ""),
    key + "日额(元)=" + (ref?.amount ?? ""), key + "盘后额(元)=" + (ref?.after ?? ""),
  ];
  return ["核验源=腾讯行情快照", "净差口径=" + tradeNetMode(audit), "序号核验=" + audit.sequence,
    "核验说明=" + audit.reason, ...parts("常规段", audit.regular), ...parts("盘后段", audit.after),
    ...stamps("取数前", audit.before), ...stamps("取数后", audit.end),
    ...(audit.clockRetry ? ["倒退重试结果=" + (audit.clockRetry.recovered ? "已对齐" : "未对齐"),
      ...stamps("首次倒退", audit.clockRetry.original), ...stamps("倒退重试", audit.clockRetry.retry)] : [])];
}

type TradeIssue = { message: string; row?: number };

function utcCapture(value = "") {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
      || !validMarketDay(value.slice(0, 10)) || !validMarketTime(value.slice(11, 19))) return NaN;
  return Date.parse(value);
}

type Counter = Pick<TradeReference, "time" | "amount" | "after">;

export function realignedTradeClock(before: Counter, original: Counter, retry: Counter) {
  // After the close a replay of the initial snapshot cannot independently
  // resolve a retreat. Require a later exchange stamp before certifying.
  return original.time < before.time && retry.time >= before.time
    && (before.time < "15:00:00" || retry.time > before.time)
    && before.amount != null && retry.amount != null && retry.amount >= Math.max(before.amount, original.amount ?? 0)
    && ((before.after == null && original.after == null)
      || (retry.after != null && retry.after >= Math.max(before.after ?? 0, original.after ?? 0)));
}

function readClockRetry(values: Map<string, string>) {
  if (![...values.keys()].some(key => /^(首次倒退|倒退重试)/.test(key))) return null;
  const result = values.get("倒退重试结果");
  const clock = (name: string) => ({
    time: values.get(name + "快照时间") ?? "", capturedAt: values.get(name + "采集时间") ?? "",
  });
  const original = clock("首次倒退"), retry = clock("倒退重试");
  const before = clock("取数前"), end = clock("取数后");
  const valid = ({ time, capturedAt }: ReturnType<typeof clock>) => time.startsWith(values.get("交易日期") + " ")
    && validMarketTime(time.slice(11)) && utcCapture(capturedAt) >= Date.parse(time.replace(" ", "T") + "+08:00");
  const counter = (key: string): Counter => {
    const amount = values.get(key + "日额(元)"), after = values.get(key + "盘后额(元)");
    return { time: clock(key).time.slice(11), amount: amount ? Number(amount) : null, after: after ? Number(after) : null };
  };
  const attempted = retry.time || retry.capturedAt ? retry : null;
  const final = counter("取数后"), refreshed = counter("倒退重试");
  const aligned = result === "已对齐" && valid(original) && valid(retry)
    && realignedTradeClock(counter("取数前"), counter("首次倒退"), refreshed)
    && final.amount != null && refreshed.amount != null && final.amount >= refreshed.amount
    && (refreshed.after == null || (final.after != null && final.after >= refreshed.after))
    && utcCapture(original.capturedAt) >= utcCapture(before.capturedAt)
    && utcCapture(retry.capturedAt) >= utcCapture(original.capturedAt)
    && retry.time <= end.time && utcCapture(retry.capturedAt) <= utcCapture(end.capturedAt);
  return { original, retry: attempted, recovered: aligned };
}

function checkTradeTimes(values: Map<string, string>, last: string): TradeIssue | null {
  const day = values.get("交易日期") ?? "";
  const capture = utcCapture(values.get("采集时间"));
  if (!validMarketDay(day) || !Number.isFinite(capture) || capture > Date.now()) return { message: "交易日或文件采集时间无效" };
  const lastTrade = Date.parse(day + "T" + last + "+08:00");
  if (capture < lastTrade) return { message: "文件采集时间早于末条成交" };
  if (values.get("数据截止") !== day + " " + last + " 北京时间") return { message: "数据截止与末条成交不符" };
  let previousQuote = "", previousCapture = 0;
  for (const prefix of ["取数前", "取数后"]) {
    const quote = values.get(prefix + "快照时间");
    if (!quote) continue;
    const at = utcCapture(values.get(prefix + "采集时间"));
    if (!validMarketTime(quote.slice(11)) || quote < previousQuote || !Number.isFinite(at)
        || at < Date.parse(day + "T" + quote.slice(11) + "+08:00") || at < previousCapture || at > capture
        || (prefix === "取数后" && at < lastTrade)) {
      return { message: prefix + "快照时刻或采集顺序异常" };
    }
    previousQuote = quote;
    previousCapture = at;
  }
  return null;
}

function checkEstimatedAmounts(rows: string[][]): TradeIssue | null {
  for (const row of rows) {
    // Price is exported to mills and volume in full lots. Their product
    // in cents is integral. A vendor's aggregate turnover has no such identity.
    const shares = Number(row[9]);
    const cents = Math.round(Number(row[5]) * 1000) * (shares / 10);
    if (!/^\d+(?:\.\d{1,3})?$/.test(row[5]) || !(Number(row[5]) > 0)
        || !/^\d+$/.test(row[8]) || !/^\d+$/.test(row[9]) || !Number.isSafeInteger(shares) || Number(row[8]) * 100 !== shares
        || !Number.isSafeInteger(cents) || Math.round(Number(row[11]) * 100) !== cents) {
      return { row: Number(row[2]), message: "第 " + row[2] + " 条" + row[12] + "的估算金额与量价不符" };
    }
  }
  return null;
}

// Reconcile the serialized evidence against the bytes the user will download.
// Old files had no audit fields, so they cannot acquire a "matched" label.
export function readTradeAudit(meta: string[], rows: string[][], expired = false) {
  const values = new Map(meta.map(cell => {
    const pos = cell.indexOf("=");
    return [cell.slice(0, pos), cell.slice(pos + 1)] as const;
  }));
  if (!values.has("核验源") && !values.has("常规段核验") && (!values.has("净差口径")
      || (values.get("快照状态") === "过期" && values.get("净差口径") === "暂停"))) return null;
  if (values.size !== meta.length || values.get("核验源") !== "腾讯行情快照") throw new Error("L1 核验元数据异常");
  const stamp = (name: string) => values.get(name + "快照时间") || "未取得";
  const day = values.get("交易日期");
  for (const prefix of ["取数前", "取数后"]) {
    if (stamp(prefix) !== "未取得" && !stamp(prefix).startsWith(day + " ")) throw new Error("L1 快照交易日不符");
  }
  const mode = values.get("净差口径");
  if (!mode || !["暂停", "仅观察", "常规段金额相符"].includes(mode)) throw new Error("L1 净差口径异常");
  const segments = ["常规段", "盘后段"];
  if (rows.some((r, i) => r[2] !== String(i + 1) || r[0] !== day || r[3] !== values.get("股票代码")
    || !validMarketTime(r[1]) || (i > 0 && r[1] < rows[i - 1][1]) || !/^\d+\.\d{2}$/.test(r[11]))) {
    throw new Error("L1 文件序号不连续或证券、时间、金额字段不符");
  }
  const parts = segments.map((name, index) => {
    const list = rows.filter(r => (r[1] > amountCutoff) === Boolean(index));
    const cents = list.reduce((sum, r) => sum + Math.round(Number(r[11]) * 100), 0);
    const sum = values.get(name + "合计(元)");
    const status = values.get(name + "核验");
    if (!sum || !status || !["相符", "冲突", "盘中观察", "估算", "待核验"].includes(status) || !Number.isSafeInteger(cents) || list.length !== Number(values.get(name + "条数"))
        || Math.round(Number(sum) * 100) !== cents) throw new Error("L1 核验条数或金额与原始切片不符");
    const target = values.get(name + "快照(元)");
    const diff = values.get(name + "差额(元)");
    const tolerance = values.get(name + "容差(元)");
    if (status === "相符") {
      const key = index ? "盘后额(元)" : "日额(元)";
      const cap = toleranceYuan(list.length, Number(target), Boolean(index));
      if (!target || !diff || Number(tolerance) !== cap || (!index && !list.length)
          || ![stamp("取数前"), stamp("取数后")].every(t => validMarketTime(t.slice(11)) && t.slice(11) >= (index ? "15:31:00" : "15:00:00"))
          || stamp("取数前") > stamp("取数后") || values.get("取数前" + key) !== target || values.get("取数后" + key) !== target
          || (mode !== "暂停" && values.get("序号核验") !== "已核对") || values.get("成交金额口径") !== "上游成交额"
          || cents - Math.round(Number(target) * 100) !== Math.round(Number(diff) * 100)
          || !(Math.abs(Number(diff)) <= cap)) throw new Error("L1 金额复核未通过");
    }
    return { name, status, count: list.length, sum, target, diff, tolerance };
  });
  if (mode !== "暂停" && (stamp("取数前") === "未取得" || stamp("取数后") === "未取得"
      || (mode === "仅观察" && stamp("取数前").slice(11) >= "15:00:00") || parts.some(p => p.status === "冲突") || parts[0].status === "待核验"
      || (mode === "常规段金额相符" && parts[0].status !== "相符"))) throw new Error("L1 净差口径与证据冲突");
  const basis = values.get("成交金额口径");
  const estimated = basis === "成交价×成交量估算";
  const basisConflict = (basis !== "上游成交额" && !estimated)
    || (mode === "仅观察" && parts[0].status !== (estimated ? "估算" : "盘中观察"));
  const clockRetry = readClockRetry(values);
  const issue: TradeIssue | null = (estimated ? checkEstimatedAmounts(rows) : null)
    ?? checkTradeTimes(values, rows.at(-1)?.[1] ?? "")
    ?? (clockRetry && !clockRetry.recovered ? { message: "快照倒退重试时点未对齐" } : null)
    ?? (basisConflict ? { message: "成交金额口径与核验状态不符" } : null);
  const stale = expired || values.get("快照状态") === "过期";
  const reason = [stale && ("过期快照 · " + (values.get("过期原因") || "刷新失败")), issue?.message, values.get("核验说明")]
    .filter(Boolean).join("。");
  return { mode: stale || issue ? "暂停" : mode, parts, source: values.get("核验源"), before: stamp("取数前"), end: stamp("取数后"),
    beforeCheckedAt: values.get("取数前采集时间"), checkedAt: values.get("取数后采集时间"), clockRetry,
    sequence: values.get("序号核验"), stale, issue, reason };
}

type EvidenceVersion = { captured: string; audit: ReturnType<typeof readTradeAudit> };

// Re-exporting an old pair of reference snapshots is not a new verification.
export function hasNewTradeEvidence(old: EvidenceVersion, next: EvidenceVersion) {
  const captured = utcCapture(old.captured), checked = utcCapture(old.audit?.checkedAt);
  return utcCapture(next.captured) > (Number.isFinite(captured) ? captured : 0)
    && (!Number.isFinite(checked) || utcCapture(next.audit?.checkedAt) > checked);
}
