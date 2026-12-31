import { parseCsvRecords } from "./csv.ts";
import { dailyTradeHeader, normalizeDailyTradesRequest, sessionName, sideName } from "./dailyTrades.ts";
import { asSlice } from "./levelOneFlow.ts";
import { hasNewTradeEvidence, readTradeAudit } from "./tradeIntegrity.ts";

export const pivotMaxBytes = 12 * 1024 * 1024;
export const pivotMaxFiles = 12;
export const pivotMaxRows = 60_000;
export const pivotBands = ["不足 50 万", "50 至不足 100 万", "100 至不足 300 万", "300 至不足 500 万", "500 万及以上"];
export const pivotBandCents = [50e6, 100e6, 300e6, 500e6] as const;
export const pivotColumns = ["切片数", "成交额(元)", "主动买入(元)", "主动卖出(元)", "未知方向(元)", "股数"];
export const pivotDimensions = ["证券", "交易日", "成交时间", "文件序号", "成交价(元)", "股数", "成交额(元)",
  "成交笔数", "原始性质", "方向", "交易时段", "15 分钟段末", "金额区间", "核验状态"] as const;
export type PivotRow = ReturnType<typeof pivotRow>;
export type PivotFile = ReturnType<typeof parsePivotFile>;
export type PivotOrigin = "个股快照" | "在线获取" | "本地文件" | "模拟样本";

function segmentEnd(seconds: number, session: string) {
  if (session !== "连续竞价") return session;
  const start = seconds < 12 * 3600 ? 9 * 3600 + 1800 : 13 * 3600;
  const mins = start / 60 + Math.max(1, Math.ceil((seconds - start) / 900)) * 15;
  return String(Math.floor(mins / 60)).padStart(2, "0") + ":" + String(mins % 60).padStart(2, "0");
}

function pivotRow(row: string[], index: number, request: { code: string; date: string; name: string }, status: string) {
  const { time, seconds, cents, direction } = asSlice(row, request);
  const lots = Number(row[8]), shares = Number(row[9]);
  if (row.length !== 16 || row[2] !== String(index + 1) || row[4] !== request.name
    || !/^\d+(?:\.\d+)?$/.test(row[5]) || !(Number(row[5]) > 0 && Number.isFinite(Number(row[5])))
    || !/^\d+$/.test(row[8]) || !/^\d+$/.test(row[9]) || !Number.isSafeInteger(shares) || lots * 100 !== shares
    || (row[10] && (!/^\d+$/.test(row[10]) || !Number.isSafeInteger(Number(row[10]))))
    || !/^\d+\.\d{2}$/.test(row[11]) || sessionName(time) !== row[14] || sideName(row[13]) !== row[12]) {
    throw new Error("第 " + (index + 1) + " 条切片的序号、名称、量价、时段或方向不符");
  }
  const band = pivotBandCents.findIndex(limit => cents < limit);
  return {
    证券: request.code, 交易日: request.date, 交易时段: row[14], 成交时间: time,
    // Keep the provider's printed precision and distinguish missing counts from zero.
    "成交价(元)": row[5], 成交笔数: row[10] || "未提供", 原始性质: row[12] + (row[13] ? "（" + row[13] + "）" : ""),
    文件序号: row[2], "15 分钟段末": segmentEnd(seconds, row[14]),
    方向: direction === "buy" ? "主动买入" : direction === "sell" ? "主动卖出" : "方向未知",
    金额区间: pivotBands[band < 0 ? pivotBandCents.length : band], 核验状态: status, 切片数: 1, 股数: shares, "成交额(元)": cents / 100,
    "主动买入(元)": direction === "buy" ? cents / 100 : 0,
    "主动卖出(元)": direction === "sell" ? cents / 100 : 0,
    "未知方向(元)": direction === "unknown" ? cents / 100 : 0,
  };
}

export function parsePivotFile(csv: string, origin: PivotOrigin, expected?: { code: string; date?: string }, stale = false) {
  if (csv.length > pivotMaxBytes) throw new Error("文件超过 12 MiB");
  const [meta, header, ...raw] = parseCsvRecords(csv.replace(/^\uFEFF/, ""));
  const value = (key: string) => meta?.find(item => item.startsWith(key + "="))?.slice(key.length + 1) || "";
  if (meta?.[0] !== "#META" || header?.length !== dailyTradeHeader.length || header.some((v, i) => v !== dailyTradeHeader[i]) || !raw.length
    || new Set(meta.map(v => v.split("=")[0])).size !== meta.length) throw new Error("请选择 TrendSight 导出的 L1 成交明细 CSV");
  if (raw.length > pivotMaxRows) throw new Error("单份文件超过 60,000 条");
  const code = value("股票代码"), name = value("股票名称"), date = value("交易日期");
  const request = normalizeDailyTradesRequest({ code, name, date });
  if (code !== request.code || date !== request.date || name !== request.name
    || (expected && (code !== expected.code || (expected.date && date !== expected.date)))) {
    throw new Error("证券或交易日与所选行情不符");
  }
  const source = value("数据来源");
  const example = source === "TrendSight 模拟样本";
  if (example && origin !== "模拟样本") throw new Error("模拟数据请通过样本入口打开");
  const audit = readTradeAudit(meta, raw, stale);
  const expired = stale || value("快照状态") === "过期";
  const status = example ? "模拟样本" : expired ? "过期快照" : audit?.mode ?? "缺少核验";
  const rows = raw.map((row, i) => {
    if (i && row[1] < raw[i - 1][1]) throw new Error("切片时间倒退");
    return pivotRow(row, i, request, i + 1 === audit?.issue?.row ? "量价冲突" : status);
  });
  const last = rows[rows.length - 1].成交时间;
  if (value("数据截止") !== date + " " + last + " 北京时间") throw new Error("明细截止与末条记录不符");
  const captured = value("采集时间");
  const totals = sumPivot(rows);
  return { id: code + "/" + date, name, code, date, origin, source, captured, status, last, audit, rows,
    totals, basis: value("成交金额口径"), kind: value("记录类型"), granularity: value("聚合粒度"),
    allowNet: example || (!expired && Boolean(audit) && audit?.mode !== "暂停") };
}

export function markPivotStale(files: PivotFile[], code: string) {
  return files.map(f => {
    if (f.code !== code || f.origin === "模拟样本" || f.origin === "本地文件") return f;
    return { ...f, allowNet: false, status: "过期快照",
      audit: f.audit && { ...f.audit, stale: true, mode: "暂停" },
      rows: f.rows.map(row => row.核验状态 === "量价冲突" ? row : { ...row, 核验状态: "过期快照" }) };
  });
}

export function sumPivot(rows: readonly PivotRow[]) {
  let buy = 0, sell = 0, unknown = 0, shares = 0;
  for (const row of rows) {
    buy += Math.round(row["主动买入(元)"] * 100);
    sell += Math.round(row["主动卖出(元)"] * 100);
    unknown += Math.round(row["未知方向(元)"] * 100);
    shares += row.股数;
  }
  const total = buy + sell + unknown;
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(shares)) throw new Error("成交金额或股数超过安全计算范围");
  return { buy: buy / 100, sell: sell / 100, unknown: unknown / 100, amount: total / 100,
    shares, count: rows.length, coverage: total ? (buy + sell) / total : null };
}

export function pivotFileError(reason: string, index: number, name?: string) {
  return new Error(name == null ? reason : `第 ${index + 1} 份「${name || "未命名文件"}」 · ${reason}`);
}

// A refresh replaces an entire version. Provider sequence numbers can change across replicas.
export function mergePivotFiles(previous: readonly PivotFile[], incoming: readonly PivotFile[], importNames?: readonly string[]) {
  if (!incoming.length) throw new Error("没有可读取的明细");
  const example = incoming[0].origin === "模拟样本";
  const next = previous.filter(f => (f.origin === "模拟样本") === example);
  for (const [position, file] of incoming.entries()) {
    if ((file.origin === "模拟样本") !== example) throw pivotFileError("样本与实际行情不能混合", position, importNames?.[position]);
    const index = next.findIndex(f => f.id === file.id);
    if (index < 0) next.push(file);
    else {
      const old = next[index];
      if (file.last < old.last || (Number.isFinite(Date.parse(old.captured)) &&
          (!Number.isFinite(Date.parse(file.captured)) || Date.parse(file.captured) < Date.parse(old.captured)))) {
        throw pivotFileError(file.id + " 截止或采集时间倒退，请先移除旧版本再单独查看", position, importNames?.[position]);
      }
      if (old.status === "过期快照" && !hasNewTradeEvidence(old, file)) continue;
      next[index] = file;
    }
  }
  if (next.length > pivotMaxFiles || next.reduce((n, f) => n + f.rows.length, 0) > pivotMaxRows) {
    throw new Error("最多同时查看 12 份明细、合计 60,000 条，请先移除部分数据");
  }
  sumPivot(next.flatMap(file => file.rows));
  return next;
}

export function pivotSelection(files: readonly PivotFile[], filters: { id: string; session: string; band: string }) {
  const selected = files.filter(f => !filters.id || filters.id === f.id);
  const rows = selected.flatMap(f => f.rows.filter(row => (!filters.session || row.交易时段 === filters.session)
    && (!filters.band || row.金额区间 === filters.band)));
  const totals = sumPivot(rows);
  const paused = selected.some(f => !f.allowNet);
  const net = paused || !totals.coverage ? null : (Math.round(totals.buy * 100) - Math.round(totals.sell * 100)) / 100;
  return { rows, totals, net, paused };
}
