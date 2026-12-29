import { screenerModelVersion } from "./screenerData.ts";
import { signalRules, type SignalPeriod } from "./signalEvidence.ts";
import { stockScoreModelVersion } from "./stockScore.ts";

type RuleGroup = {
  market: "CN" | "US";
  period: SignalPeriod;
  ruleVersion: string | null;
  records: number;
  firstDate: string;
  lastDate: string;
  lastChangeAt: string;
};

/** Count the rule at first observation, not the latest review or D1 revision. */
export async function readMonitorVersions(db: D1Database, user: string, now: Date) {
  const result = await db.prepare(`WITH signals AS (
    SELECT CASE WHEN stock_key LIKE 'US:%' THEN 'US' ELSE 'CN' END AS market,
      period, trade_date, updated_at,
      CASE WHEN changes->>'$[0].from' = '' THEN changes->>'$[0].ruleVersion' END AS rule
    FROM holding_signal_records WHERE user_key = ? AND period IN ('1m','1d')
  )
  SELECT market, period,
    CASE WHEN typeof(rule)='text' AND length(trim(rule)) BETWEEN 1 AND 128
      AND lower(trim(rule)) NOT IN ('unknown','未知') THEN trim(rule) END AS ruleVersion,
    count(*) AS records, min(trade_date) AS firstDate, max(trade_date) AS lastDate,
    max(updated_at) AS lastChangeAt
  FROM signals GROUP BY market, period, ruleVersion ORDER BY market, period, ruleVersion`)
    .bind(user).all<RuleGroup>();
  if (!result.results) throw new Error("未取得账户规则版本统计");
  const groups = result.results.map(group => ({
    ...group, matchesCurrent: group.ruleVersion === null ? null : group.ruleVersion === signalRules[group.period],
  }));
  const total = groups.reduce((sum, row) => sum + row.records, 0);
  const covered = groups.reduce((sum, row) => sum + (row.ruleVersion ? row.records : 0), 0);
  return {
    asOf: now.toISOString(),
    current: { holdingSignals: signalRules, screener: screenerModelVersion, stockScore: stockScoreModelVersion },
    coverage: { total, covered, missing: total - covered, ratio: total ? covered / total : null },
    groups,
    local: null,
    note: "按账户持仓信号首次记录统计规则版本。单股与组合档案仅保存在本机，需用 --version 指定文件或目录。",
  };
}
