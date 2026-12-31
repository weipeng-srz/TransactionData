"use client";

import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import { useJournalCheck } from "./useJournalCheck";
import { accountStorage, subscribeAccountStorage } from "../../lib/accountStorage";
import { JOURNAL_STORAGE_KEY, canCompareReviewQuote, formatReviewMetric, priceChange, readJournal, reviewComplete, reviewTradeIssues, type JournalMarket, type ReviewEntry } from "../../lib/tradingJournal";
import { useReviewQuotes } from "./useReviewQuotes";
import styles from "./StockReviewEntry.module.css";

const operationLabels = { buy: "买入", sell: "卖出", add: "加仓", reduce: "减仓", observe: "观察" };
const snapshot = () => accountStorage.getItem(JOURNAL_STORAGE_KEY);
const serverSnapshot = () => null;
const money = (value: number | null, market: JournalMarket) => value == null ? "—" : `${market === "US" ? "$" : "¥"}${formatReviewMetric(value, 4, false, 2)}`;
const signed = (value: number, precision = 2) => formatReviewMetric(value, precision, true, 2);
const memoFields = [["thesis", "核心论点"], ["counterEvidence", "反方证据"], ["invalidation", "失效条件"], ["reviewDate", "下次复核日期"]] as const;
const memoChecks = [["source", "已核对原始公告 / SEC 申报"], ["valuation", "已与同业估值和盈利质量比较"], ["downside", "已定义最大可承受损失"], ["catalyst", "已写明催化剂与失效日期"]] as const;

export function selectStockReviewEntries(entries: ReviewEntry[], code: string, market: JournalMarket): ReviewEntry[] {
  return entries.filter((entry) => entry.market === market && entry.code.trim().toUpperCase() === code.trim().toUpperCase())
    .sort((left, right) => right.date.localeCompare(left.date) || right.updatedAt.localeCompare(left.updatedAt));
}

type Props = {
  code: string;
  name: string;
  market: JournalMarket;
  active: boolean;
  researchTools?: ReactNode;
  legacyAnnotations?: { id: string; date: string; text: string; price?: number | null }[];
};

export default function StockReviewEntry({ code, name, market, active, researchTools, legacyAnnotations = [] }: Props) {
  const { saveStatus, checkStatus, retryCheck } = useJournalCheck(active, `${market}:${code}`);
  const stored = useSyncExternalStore(subscribeAccountStorage, snapshot, serverSnapshot);
  const storedMemo = useSyncExternalStore(subscribeAccountStorage, () => accountStorage.getItem(`ticklens.investment-memo.v1:${code}`), serverSnapshot);
  const memo = useMemo(() => {
    try {
      const parsed = storedMemo ? JSON.parse(storedMemo) : null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const fields = memoFields.flatMap(([key, label]) => typeof parsed[key] === "string" && parsed[key].trim() ? [{ label, value: parsed[key] as string }] : []);
      const checks = memoChecks.filter(([key]) => parsed.checks?.[key] === true).map(([, label]) => label);
      return fields.length || checks.length ? { fields, checks } : null;
    } catch { return null; }
  }, [storedMemo]);
  const { entries, error } = useMemo(() => {
    try {
      return { entries: selectStockReviewEntries(readJournal({ getItem: () => stored }).entries, code, market), error: "" };
    } catch (reason) {
      return { entries: [] as ReviewEntry[], error: reason instanceof Error ? reason.message : "复盘数据暂时无法读取，请前往复盘中心检查。" };
    }
  }, [stored, code, market]);
  const { quotes, loading, error: quoteError, refresh } = useReviewQuotes(active ? entries : []);
  const quote = quotes[`${market}:${code.trim().toUpperCase()}`];
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
  const stockRoute = market === "US" ? `US:${code}` : code;
  const stockQuery = new URLSearchParams({ stock: stockRoute, name });
  const stockReviewUrl = `/review?${stockQuery}`;
  const createUrl = `${stockReviewUrl}&compose=1`;
  const completed = entries.filter(reviewComplete).length;

  return <section id="research-tools" className={styles.section} aria-labelledby="stock-review-heading">
    <header className={styles.header}>
      <div><h2 id="stock-review-heading">{name || code} · 交易复盘</h2><p>{market === "US" ? "美股 · USD" : "A 股 · CNY"} · {code} · 按操作日期倒序排列</p></div>
      <div className={styles.actions}><a href="/review">完整复盘中心</a>{!error && <a className={styles.primary} href={createUrl}>＋ 新建复盘</a>}</div>
    </header>
    <div className={styles.summary}>
      {!error && <><span>共 <strong>{entries.length}</strong> 篇</span><span>已完成 <strong>{completed}</strong></span><span>草稿 <strong>{entries.length - completed}</strong></span></>}
      <span role="status">{saveStatus} · {checkStatus}</span><button type="button" onClick={retryCheck}>核对版本</button>
    </div>
    {error ? <p className={styles.notice} role="alert">{error}<a href="/review">前往复盘中心处理</a></p> : entries.length ? <>
      <div className={styles.listHeading}>
        <p>{quote ? `${quote.stale ? "上次行情" : "行情时点"} · ${quote.updatedAt}` : loading ? "正在获取最新行情…" : "暂无可用行情，可稍后刷新"}</p>
        <button type="button" onClick={refresh} disabled={loading}>{loading ? "更新行情中…" : "刷新行情"}</button>
      </div>
      {quoteError && <p className={styles.notice} role="status">{quoteError}</p>}
      <div className={styles.records}>{entries.slice(0, 6).map((entry) => {
        const comparable = canCompareReviewQuote(entry, quote, today);
        const change = comparable ? priceChange(entry.operationPrice, quote?.price ?? null) : null;
        return <article className={styles.record} key={entry.id}>
          <div className={styles.recordHeading}><div className={styles.meta}><time dateTime={entry.date}>{entry.date}</time><span>{operationLabels[entry.operation]}</span><span data-complete={reviewComplete(entry)}>{reviewComplete(entry) ? "已完成" : reviewTradeIssues(entry).length ? "待核草稿" : "草稿"}</span>
            {entry.tradeMode === "simulation" && <span>模拟</span>}{entry.tradeMode === "adjustment" && <span>特殊调整</span>}
          </div><a aria-label={`编辑${entry.title || "未命名复盘"}`} href={`/review?entry=${encodeURIComponent(entry.id)}`}>编辑</a></div>
          <h3><a href={`/review?entry=${encodeURIComponent(entry.id)}`}>{entry.title || "未命名复盘"}</a></h3>
          {entry.qualitativeReason !== undefined
            ? <p className={styles.lesson}>仅定性复核，不计算涨跌和盈亏。{entry.qualitativeReason.trim() || "待补充缺价原因"}</p>
            : <dl className={styles.prices}>
            <div><dt>{entry.quoteTime ? "观察参考价" : "操作时价格"}</dt><dd>{money(entry.operationPrice, market)}</dd></div>
            <div><dt>{quote?.stale ? "上次行情价" : "最新行情价"}</dt><dd>{money(quote?.price ?? null, market)}</dd></div>
            <div>
              <dt>{entry.quoteTime ? "观察报价后涨跌" : "操作后标的涨跌"}</dt>
              <dd data-direction={change ? change.percent > 0 ? "up" : change.percent < 0 ? "down" : "" : ""}>
                {change ? `${signed(change.percent)}%` : "—"}
                {change && <small>{signed(change.amount, 4)} {market === "US" ? "USD" : "CNY"}</small>}
              </dd>
            </div>
          </dl>}
          {entry.quoteTime && <p className={styles.quoteTime}>观察报价 · {entry.quoteTime}</p>}
          {entry.qualitativeReason === undefined && quote && !comparable && <p className={styles.quoteTime}>{entry.quoteTime ? "行情时点不足或原观察报价过期，暂不计算涨跌" : "行情日期不足以计算操作后涨跌"}</p>}
          {entry.lesson ? <p className={styles.lesson}><span>复盘结论</span>{entry.lesson}</p> :
            entry.thesis && entry.thesis !== entry.title && <p className={styles.lesson}><span>决策依据</span>{entry.thesis}</p>}
          {entry.nextAction && <p className={styles.next}><span>下一步</span>{entry.nextAction}</p>}
          {entry.ruleChecks.length > 0 && <p className={styles.ruleChecks}>规则检查 {entry.ruleChecks.filter((check) => check.result !== "pending").length}/{entry.ruleChecks.length}</p>}
        </article>;
      })}</div>
      <p className={styles.scope}>涨跌按原币种、未复权价格比较，不含分红和费用，不代表账户盈亏；拆股或除权可能影响可比性。</p>
      <a className={styles.more} href={stockReviewUrl}>{entries.length > 6 ? `查看该股票全部 ${entries.length} 篇复盘` : "在复盘中心只看该股票"} →</a>
    </> : <div className={styles.empty}><h3>从这只股票的第一篇复盘开始</h3><p>记录买入、卖出或观望的理由与价格，之后对照行情和交易规则回看。</p><a className={styles.primary} href={createUrl}>记录一次交易或观察</a></div>}
    {(researchTools || legacyAnnotations.length > 0 || memo || storedMemo) && <details className={styles.legacy}><summary>研究工具与历史记录{legacyAnnotations.length > 0 ? ` · ${legacyAnnotations.length} 条标注` : ""}</summary>
      {researchTools && <div className={styles.researchTools}>{researchTools}</div>}
      {legacyAnnotations.length > 0 && <div className={styles.legacyNotes}><p>原研究标注已保留，新的交易记录请使用上方复盘。</p>{legacyAnnotations.map((note) => <div key={note.id}><time>{note.date}</time>{note.price != null && <span>{money(note.price, market)}</span>}<p>{note.text}</p></div>)}</div>}
      {memo && <div className={styles.legacyNotes}><h3>历史投资备忘录</h3><dl>{memo.fields.map((field) => <div key={field.label}><dt>{field.label}</dt><dd>{field.value}</dd></div>)}</dl>{memo.checks.length > 0 && <><p>当时已完成的检查</p><ul>{memo.checks.map((label) => <li key={label}>{label}</li>)}</ul></>}</div>}
    </details>}
  </section>;
}
