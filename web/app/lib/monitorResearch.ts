import { parseCnStockCode } from "./cnMarketValidation.ts";
import { fetchDailyTradesCsv, normalizeDailyTradesRequest } from "./dailyTrades.ts";
import { equitySessionClose, getHoldingDailySession, previousEquitySessions } from "./equitySessions.ts";
import { holdingsStorageKey, readPositionBook } from "./holdings.ts";
import { analyzeLevelOneCsv } from "./levelOneFlow.ts";
import { readMonitorReplay, replayCursor } from "./monitorReplay.ts";
import { readMonitorRisk } from "./monitorRisk.ts";
import type { PositionRow } from "./monitorStore.ts";
import { readMonitorTurnovers } from "./monitorTurnover.ts";
import { readMonitorVersions } from "./monitorVersions.ts";
import { parseStockRoute, stockStorageKey } from "./security.ts";

const sections = ["risk", "replay", "versions", "turnover", "l1"] as const;
type Section = typeof sections[number];
type ResearchQuery = { section?: Section; stock: string | null; date: string | null;
  ruleVersion?: string | null; cursor?: string | null };

export function researchQuery(params: URLSearchParams): ResearchQuery | null {
  const section = params.get("section");
  const stock = params.get("stock");
  const date = params.get("date");
  if (section === "replay") {
    const ruleVersion = params.get("ruleVersion"), cursor = params.get("cursor");
    const parsed = parseStockRoute(stock);
    if (params.size !== [section, stock, date, ruleVersion, cursor].filter(v => v !== null).length
      || (stock !== null && (!parsed || stockStorageKey(parsed) !== stock))
      || (date !== null && !(parsed ? equitySessionClose(parsed.market, date)
        : equitySessionClose("CN", date) || equitySessionClose("US", date)))
      || (ruleVersion !== null && !/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,127}$/.test(ruleVersion))
      || (cursor !== null && !replayCursor.test(cursor))) return null;
    return { section, stock, date, ruleVersion, cursor };
  }
  if (params.size !== [section, stock, date].filter(v => v !== null).length
    || (section !== null && !sections.some(name => name === section))
    || (stock !== null && ((section !== null && section !== "l1") || !stock || parseCnStockCode(stock) !== stock))
    || (date !== null && (!stock || !equitySessionClose("CN", date)))) return null;
  return { section: sections.find(name => name === section), stock, date };
}

// A summary read must not generate hundreds of upstream requests. Give clients
// a per-holding path and perform live Level-1 collection only for a single code.
async function levelOneDirectory(db: D1Database, user: string) {
  const book = await db.prepare("SELECT value,revision FROM account_data WHERE user_key=? AND key=?")
    .bind(user, holdingsStorageKey).first<PositionRow>();
  const positions = readPositionBook(book?.value ?? null).active;
  const holdings = positions.map(stockStorageKey).filter(code => parseCnStockCode(code) === code)
    .map(code => ({ code, path: "/api/ai/research?section=l1&stock=" + code }));
  return { status: "directory", holdingsRevision: book?.revision ?? 0, totalPositions: positions.length,
    eligible: holdings.length, holdings, note: "仅沪深，按证券读取当日公开 L1。未查询不代表零成交。" };
}

export async function readMonitorLevelOne(code: string, date: string | null, now: Date,
  signal: AbortSignal, fetchCsv = fetchDailyTradesCsv) {
  const session = getHoldingDailySession("CN", now);
  const expected = session && session.date === session.localDate && session.localTime < "09:15:00"
    ? previousEquitySessions("CN", session.date, 1)[0] : session?.date;
  const tradeDate = date ?? expected;
  if (!tradeDate || !expected || tradeDate > expected) {
    return { status: "unavailable", code, tradeDate: tradeDate ?? null, reason: "未到交易日或交易日历未知" };
  }
  const request = normalizeDailyTradesRequest({ code, date: tradeDate });
  const csv = await fetchCsv(request, signal);
  const data = analyzeLevelOneCsv(csv, request);
  if (!data.audit) return { status: "unavailable", code, tradeDate, reason: "缺少成交审计记录" };
  const { totals, windows, trend, firstTime, lastTime, windowEnd, amountBasis, afterCount, uncertainCount } = data.flow;
  return {
    status: data.stale || data.audit.mode === "暂停" ? "paused" : "observed",
    code, tradeDate, expectedTradeDate: expected, asOf: data.captured, timeZone: "Asia/Shanghai", currency: "CNY",
    source: data.source, recordKind: data.recordKind, granularity: data.granularity,
    firstTime, lastTime, windowEnd, amountBasis, count: data.count, afterCount, uncertainCount,
    directionCoverage: totals[0].coverage, audit: data.audit, totals, windows, trend,
    thresholds: { basis: "single-slice", cumulative: true, additive: false },
    exclusiveTotals: data.flow.exclusiveTotals,
    note: "公开成交方向代理，金额单位为元。累计、分窗和趋势的 300 万档包含 500 万档，不能相加。exclusiveTotals 为互斥档。未知方向不计入净差，暂停时净差为空。",
  };
}

export async function readMonitorResearch(db: D1Database, user: string, now: Date, signal: AbortSignal, query: ResearchQuery) {
  const output: Partial<Record<Section, unknown>> = {};
  const unavailable: Section[] = [];
  // Keep the live L1 fetch separate from the account reads. In particular a
  // slow or unavailable provider must not erase a valid risk or replay result.
  for (const section of query.section ? [query.section] : sections) {
    signal.throwIfAborted();
    try {
      switch (section) {
        case "risk": output.risk = await readMonitorRisk(db, user, now, signal); break;
        case "replay": output.replay = await readMonitorReplay(db, user, now, query.section === "replay" ? query : undefined); break;
        case "versions": output.versions = await readMonitorVersions(db, user, now); break;
        case "turnover": output.turnover = await readMonitorTurnovers(db, user, now); break;
        case "l1": {
          const result = query.stock ? await readMonitorLevelOne(query.stock, query.date, now, signal)
            : await levelOneDirectory(db, user);
          if (result.status === "unavailable") unavailable.push(section);
          output.l1 = result;
          break;
        }
      }
    } catch {
      signal.throwIfAborted();
      unavailable.push(section);
      output[section] = { status: "unavailable", ...(section === "l1" && query.stock ? { code: query.stock } : {}),
        reason: section === "l1" && query.stock ? "当日 L1 来源不可用或证券、日期、金额未通过校验" : "未能读取该项，请核对账户数据和服务版本" };
    }
  }
  return { schema: "trendsight.research.v1", queriedAt: now.toISOString(), unavailable, ...output };
}
