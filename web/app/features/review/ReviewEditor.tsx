"use client";

import { cloneElement, useId, useRef, useState, type AriaAttributes, type ReactElement } from "react";
import { AppSelect, SelectOption } from "../../components/AppSelect";
import { canUseQualitativeReview, formatReviewMetric, reviewInPerformance, reviewTradeIssues, tradeMetrics, type ReviewEntry, type TradingRule, type TradingStrategy } from "../../lib/tradingJournal";
import { parseStockRoute, stockRouteKey } from "../../lib/security";
import { focusReviewError, reviewValidation, type ReviewFieldErrors } from "./reviewValidation";
import { prepareReviewTags, type ReviewTagInputs } from "./reviewTags";
import { currentObservationQuote, type ReviewQuote } from "./useReviewQuotes";
import styles from "./ReviewEditor.module.css";

export type ReviewEditorMode = "observation" | "trade" | "full";
type ReviewEditorProps = {
  entry: ReviewEntry;
  tagInputs: ReviewTagInputs;
  onTagInputsChange: (inputs: ReviewTagInputs) => void;
  rules: TradingRule[];
  strategies?: TradingStrategy[];
  onChange: (entry: ReviewEntry) => void;
  onSave: (complete: boolean) => void;
  quickStart?: boolean;
  initialMode?: ReviewEditorMode;
  onModeChange?: (mode: ReviewEditorMode) => void;
  resumeField?: string;
  onFieldFocus?: (field: string) => void;
  observationDate?: string;
  quote?: ReviewQuote;
  unavailableQuoteTime?: string;
  onQuickSave?: (entry: ReviewEntry) => void;
  onCancel: () => void;
  onDeriveRule: () => void;
  onCreateRule: () => void;
  errors: string[];
  saving?: boolean;
};

const commonMistakes = ["追涨杀跌", "计划外交易", "未执行止损", "过早止盈", "仓位过重", "频繁交易", "忽视市场环境", "情绪化决策"];
const emotions = ["平静", "自信", "犹豫", "焦虑", "贪婪", "恐惧", "懊悔", "冲动"];

type FieldControlProps = AriaAttributes & { id?: string; name?: string; "data-field"?: string };

function EditorField({ label, required, hint, children, wide = false, name, id, error }: {
  label: string; required?: boolean; hint?: string; children: ReactElement<FieldControlProps>; wide?: boolean;
  name: string; id: string; error?: string;
}) {
  const describedBy = [error && `${id}-error`, hint && `${id}-hint`].filter(Boolean).join(" ") || undefined;
  return <label className={`${styles.field} ${wide ? styles.wide : ""}`} htmlFor={id} data-field-name={name}>
    <span className={styles.label}>{label}<small data-required={Boolean(required)}>{required ? "必填" : "选填"}</small></span>
    {cloneElement(children, { id, name, "data-field": name, "aria-required": required || undefined, "aria-invalid": error ? true : undefined, "aria-describedby": describedBy })}
    {error && <span id={`${id}-error`} className={styles.fieldError}>{error}</span>}
    {hint && <span id={`${id}-hint`} className={styles.hint}>{hint}</span>}
  </label>;
}

function metricText(value: number | null | undefined, suffix = "", signed = false): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return formatReviewMetric(value, 2, signed) + suffix;
}

function fillTitle(entry: ReviewEntry) {
  return entry.name || entry.code ? `${entry.name || entry.code} · 成交` : "";
}

// Only call on the next draft, never mutate the entry received from the parent.
function clearObservationQuote(draft: ReviewEntry, keepPrice = false) {
  if (draft.quoteTime && !keepPrice) draft.operationPrice = null;
  delete draft.quoteTime;
  delete draft.quoteRecordedAt;
}

export default function ReviewEditor({ entry, tagInputs, onTagInputsChange, quickStart, initialMode, onModeChange, resumeField, onFieldFocus, observationDate, quote, unavailableQuoteTime, onQuickSave, rules, strategies = [], onChange, onSave, onCancel, onDeriveRule, onCreateRule, errors, saving = false }: ReviewEditorProps) {
  const id = useId();
  const [flow, setFlow] = useState<"choose" | ReviewEditorMode>(quickStart ? "choose" : initialMode ?? "full");
  function switchMode(mode: ReviewEditorMode) {
    setFlow(mode); onModeChange?.(mode);
  }
  function rememberField(event: React.FocusEvent<HTMLFormElement>) {
    const name = event.target.dataset.field;
    if (name) onFieldFocus?.(name);
  }
  const formRef = useRef<HTMLFormElement>(null);
  const [validationMode, setValidationMode] = useState<boolean | null>(null);
  const [nativeErrors, setNativeErrors] = useState<ReviewFieldErrors>({});
  const { tagInput, mistakeInput } = tagInputs;
  const prepared = prepareReviewTags(entry, tagInputs);
  const [mistakeLimit, setMistakeLimit] = useState("");
  const tagError = prepared.errors.tagInput;
  const mistakeError = prepared.errors.mistakeInput || mistakeLimit;
  const missingForRule = [!entry.lesson.trim() && "核心经验", !entry.nextAction.trim() && "下一次行动"].filter(Boolean);
  const [previousTrade, setPreviousTrade] = useState<ReviewEntry | null>(null);
  const [selectedRule, setSelectedRule] = useState("");
  const metrics = tradeMetrics(entry);
  const tradeIssues = reviewTradeIssues(entry);
  const awaitingCheck = tradeIssues.length > 0 && entry.status === "complete";
  const stockValid = parseStockRoute(stockRouteKey(entry))?.market === entry.market;
  const dateDifference = tradeIssues.find(issue => issue.canConfirm);
  const dateZone = entry.kind === "trade" && entry.market === "US" ? "美东时间" : "北京时间";
  const dateHint = dateZone === "美东时间" ? "美东时间。例，北京 12 月 31 日凌晨成交，美东仍是 12 月 30 日，请选 30 日。" : "北京时间";
  const qualitative = entry.qualitativeReason !== undefined;
  const currency = entry.market === "US" ? "美元" : "元";
  const availableRules = rules.filter((rule) => rule.status !== "retired" && !entry.ruleChecks.some((check) => check.ruleId === rule.id));
  const reviewedRules = entry.ruleChecks.filter((check) => check.result !== "pending").length;
  const linkedStrategy = strategies.find((strategy) => strategy.id === entry.strategyId);
  const validation = reviewValidation(entry, validationMode ?? false);
  const fieldErrors: ReviewFieldErrors = validationMode === null ? {} : { ...validation.fields, ...nativeErrors, ...prepared.errors };
  const errorCount = Object.keys(fieldErrors).length;
  const sections = [
    { anchor: "record", number: "01", title: "交易档案" },
    { anchor: "plan", number: "02", title: "计划与执行" },
    { anchor: "behavior", number: "03", title: "行为与规则" },
    { anchor: "reflection", number: "04", title: "总结与行动" },
  ];

  function field(name: string) {
    return { name, id: `${id}-${encodeURIComponent(name)}`, error: fieldErrors[name] };
  }

  function save(complete: boolean, proceed?: () => void) {
    if (saving) return;
    setValidationMode(complete);
    const next = reviewValidation(entry, complete);
    const invalidInputs: ReviewFieldErrors = {};
    for (const control of Array.from(formRef.current?.querySelectorAll<HTMLInputElement>("input[data-field]") ?? [])) {
      if (control.validity.badInput) invalidInputs[control.dataset.field ?? ""] = "请输入有效的数字或日期";
    }
    setNativeErrors(invalidInputs);
    const invalidFields = { ...next.fields, ...invalidInputs, ...prepared.errors };
    if (next.errors.length || Object.keys(invalidFields).length) {
      focusReviewError(formRef.current, invalidFields);
      return;
    }
    if (proceed) proceed();
    else onSave(complete);
  }

  function update<K extends keyof ReviewEntry>(key: K, value: ReviewEntry[K]) {
    const next = { ...entry, [key]: value };
    const stockChanged = entry.market !== next.market || entry.code !== next.code;
    if (stockChanged || entry.date !== next.date) setPreviousTrade(null);
    if (stockChanged && entry.code) next.name = "";
    if (key === "title") next.autoTitle = false;
    if (stockChanged || key === "name") {
      if (entry.autoTitle || (entry.autoTitle === undefined && entry.title && entry.title === fillTitle(entry))) {
        next.autoTitle = true;
        next.title = fillTitle(next);
      }
    }
    if (stockChanged || ["date", "entryDate", "exitDate", "operation", "direction", "tradeMode"].includes(key)) delete next.dateBasis;
    if (key === "tradeMode" && next.tradeMode !== "adjustment") delete next.adjustmentReason;
    if (stockChanged || entry.date !== next.date || key === "operationPrice") {
      clearObservationQuote(next, key === "operationPrice");
      delete next.qualitativeReason;
    }
    if (stockChanged && stockValid && (next.operationPrice !== null || (entry.kind === "trade" &&
        [next.quantity, next.entryPrice, next.exitPrice, next.fees, next.stopLoss, next.targetPrice, next.plannedEntry].some(value => value !== null)))) {
      next.priorSecurity ??= stockRouteKey(entry);
    }
    if (next.priorSecurity === stockRouteKey(next)) delete next.priorSecurity;
    onChange(next);
  }

  function resolveStockChange(keep: boolean) {
    const next = { ...entry };
    delete next.priorSecurity;
    if (!keep) {
      Object.assign(next, { operationPrice: null, quantity: null, entryPrice: null, exitPrice: null, fees: null,
        entryDate: "", exitDate: "", plannedEntry: null, stopLoss: null, targetPrice: null });
      delete next.adjustmentReason;
      delete next.tradeMode;
      setPreviousTrade(null);
    }
    onChange(next);
  }

  const stockWarning = entry.priorSecurity && <div className={`${styles.reviewCheck} ${styles.wide}`} role="alert">
    <p>已换股。价格、股数和成交信息仍来自 {entry.priorSecurity}，请核实是否适用于 {stockValid ? stockRouteKey(entry) : "新证券"}。</p>
    <button type="button" onClick={() => resolveStockChange(false)}>清空重填</button>
    <button type="button" disabled={!stockValid} onClick={() => resolveStockChange(true)}>确认沿用原成交信息</button>
  </div>;

  function changeKind(kind: ReviewEntry["kind"]) {
    if (entry.kind === kind) return;
    if (kind === "observation") {
      setPreviousTrade(entry);
      const next = { ...entry };
      delete next.tradeMode;
      delete next.adjustmentReason;
      delete next.dateBasis;
      onChange({ ...next, kind, operation: "observe", quantity: null, fees: null, entryPrice: null,
        exitPrice: null, entryDate: "", exitDate: "" });
      return;
    }
    const next: ReviewEntry = { ...entry, kind, operation: previousTrade?.operation ?? "buy" };
    if (previousTrade && previousTrade.id === entry.id && previousTrade.market === entry.market
      && previousTrade.code === entry.code && previousTrade.date === entry.date) {
      const { quantity, fees, entryPrice, exitPrice, entryDate, exitDate } = previousTrade;
      Object.assign(next, { quantity, fees, entryPrice, exitPrice, entryDate, exitDate });
      if (previousTrade.tradeMode) next.tradeMode = previousTrade.tradeMode;
      if (previousTrade.adjustmentReason) next.adjustmentReason = previousTrade.adjustmentReason;
      if (previousTrade.dateBasis) next.dateBasis = previousTrade.dateBasis;
    }
    clearObservationQuote(next);
    delete next.qualitativeReason;
    setPreviousTrade(null);
    onChange(next);
  }

  function numberValue(value: string): number | null {
    return value.trim() === "" ? null : Number(value);
  }

  function addTag() {
    if (tagError) return focusReviewError(formRef.current, { tagInput: tagError });
    update("tags", prepared.entry.tags);
    onTagInputsChange({ ...tagInputs, tagInput: "" });
  }

  function toggleMistake(mistake: string) {
    if (!entry.mistakes.includes(mistake) && entry.mistakes.length >= 50) {
      setMistakeLimit("最多 50 个失误标签，请先移除一项。");
      return;
    }
    setMistakeLimit("");
    update("mistakes", entry.mistakes.includes(mistake) ? entry.mistakes.filter((item) => item !== mistake) : [...entry.mistakes, mistake]);
  }

  function addMistake() {
    if (prepared.errors.mistakeInput) return focusReviewError(formRef.current, { mistakeInput: prepared.errors.mistakeInput });
    setMistakeLimit("");
    update("mistakes", prepared.entry.mistakes);
    onTagInputsChange({ ...tagInputs, mistakeInput: "" });
  }

  function addRule() {
    const rule = availableRules.find((item) => item.id === selectedRule);
    if (!rule) return;
    update("ruleChecks", [...entry.ruleChecks, {
      ruleId: rule.id, ruleVersion: rule.version, title: rule.title,
      condition: rule.condition, action: rule.action, invalidation: rule.invalidation,
      result: "pending", note: "",
    }]);
    setSelectedRule("");
  }

  function updateRule(index: number, patch: Partial<ReviewEntry["ruleChecks"][number]>) {
    update("ruleChecks", entry.ruleChecks.map((check, position) => position === index ? { ...check, ...patch } : check));
  }

  function selectStrategy(strategyId: string) {
    if (!strategyId) { update("strategyId", ""); return; }
    const strategy = strategies.find((item) => item.id === strategyId && item.status === "active");
    if (!strategy) return;
    const attached = new Set(entry.ruleChecks.map((check) => check.ruleId));
    const checks = rules.filter((rule) => strategy.ruleIds.includes(rule.id) && rule.status !== "retired" && !attached.has(rule.id)).map((rule) => ({
      ruleId: rule.id, ruleVersion: rule.version, title: rule.title,
      condition: rule.condition, action: rule.action, invalidation: rule.invalidation,
      result: "pending" as const, note: "",
    }));
    onChange({ ...entry, strategyId: strategy.id, setup: strategy.name, ruleChecks: [...entry.ruleChecks, ...checks] });
  }

  if (flow !== "full") {
    const observation = flow === "observation";
    const linked = entry.code && entry.name;
    const canProceed = !entry.priorSecurity && entry.date && (observation ? entry.thesis.trim() : entry.code && (entry.operationPrice ?? 0) > 0 && (entry.quantity ?? 0) > 0);
    function prepare() {
      const next = { ...entry, title: entry.title || (observation ? entry.thesis.trim().slice(0, 80) : fillTitle(entry)) };
      if (!entry.title && !observation) next.autoTitle = true;
      if (observation && entry.code && entry.date === observationDate) {
        const now = new Date();
        const current = currentObservationQuote(quote, entry.market, now, entry.date);
        if (current) {
          next.operationPrice = current.price;
          next.quoteTime = current.updatedAt;
          next.quoteRecordedAt = now.toISOString();
        } else if (next.quoteTime) {
          // A failed submission may have left the first attempt in the form.
          clearObservationQuote(next);
        }
      }
      return next;
    }
    return <form data-review-quick={flow} data-resume-field={resumeField || (observation ? "thesis" : undefined)}
      onFocusCapture={rememberField} className={`${styles.editor} ${styles.quick}`} onSubmit={(event) => {
      event.preventDefault();
      if (!canProceed || saving || flow === "choose") return;
      const next = prepare();
      onChange(next);
      if (observation) onQuickSave?.(next);
      else switchMode("full");
    }}>
      <fieldset className={styles.formBody} disabled={saving}>
        <legend>{linked ? `${entry.name} · ${entry.code}` : "选择本次记录方式"}</legend>
        <div className={`${styles.grid} ${styles.modeChoice}`}>
          <button type="button" aria-label="快速观察" aria-describedby={flow === "choose" ? id + "-observe" : undefined} aria-pressed={observation} onClick={() => {
            if (observation) return;
            if (flow === "trade") setPreviousTrade(entry);
            const next = { ...entry };
            clearObservationQuote(next);
            delete next.priorSecurity;
            onChange({ ...next, kind: "observation", operation: "observe", quantity: null, operationPrice: null,
              entryPrice: null, entryDate: "", exitPrice: null, exitDate: "", fees: null });
            switchMode("observation");
          }}>
            <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.75">
              <path d="M2 12q4-7 10-7t10 7q-4 7-10 7T2 12Z" /><circle cx="12" cy="12" r="3" />
            </svg>快速观察
            {flow === "choose" && <small id={id + "-observe"}><span>记想法与</span><span>验证条件</span></small>}
          </button>
          <button type="button" aria-label="记录成交" aria-describedby={flow === "choose" ? id + "-trade" : undefined} aria-pressed={flow === "trade"} onClick={() => {
            if (flow !== "trade") {
              const next = { ...entry };
              clearObservationQuote(next);
              // A temporary detour through observation must not turn a sell into a buy.
              const prior = previousTrade && previousTrade.id === entry.id && previousTrade.market === entry.market
                && previousTrade.code === entry.code && previousTrade.date === entry.date ? previousTrade : null;
              if (prior?.priorSecurity) next.priorSecurity = prior.priorSecurity;
              onChange({ ...next, kind: "trade", operation: prior?.operation ?? "buy",
                quantity: prior?.quantity ?? null, operationPrice: prior?.operationPrice ?? null });
              setPreviousTrade(null);
            }
            switchMode("trade");
          }}>
            <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 7h17l-4-4M21 17H4l4 4" />
            </svg>记录成交
            {flow === "choose" && <small id={id + "-trade"}><span>记方向、</span><span>价格和数量</span></small>}
          </button>
        </div>
        {flow === "choose" ? <p className={styles.hint}>观察不计入盈亏。保存复盘不会改动持仓。</p> : <>
          <div className={styles.grid}>
            {!linked && <>
              <label className={styles.field}>市场<AppSelect data-field="market" value={entry.market} onChange={(event) => update("market", event.target.value as ReviewEntry["market"])}><SelectOption value="CN">A 股</SelectOption><SelectOption value="US">美股</SelectOption></AppSelect></label>
              <label className={styles.field}>股票代码{observation && "（选填）"}<input data-field="code" required={!observation} autoComplete="off" spellCheck={false} placeholder={entry.market === "US" ? "AAPL" : "600519"} value={entry.code} maxLength={10} onChange={(event) => update("code", event.target.value.toUpperCase().trim())} /></label>
            </>}
            <label className={styles.field}>{observation ? "观察日期" : "操作日期"}<input data-field="date" required type="date" value={entry.date} onChange={(event) => update("date", event.target.value)} />
              <span className={styles.hint}>{dateHint}</span>
            </label>
            {observation ? <>
              {entry.code && <p className={styles.hint} role="status">{entry.date !== observationDate ? "非今日的记录不会自动填价。" :
                quote ? `参考价 ${quote.price} ${currency} · ${quote.updatedAt}。保存时只带入当前交易时段内最近 2 分钟的报价。` :
                unavailableQuoteTime ? `未取得当前交易时段内最近 2 分钟的有效报价，暂不填价。上次行情 · ${unavailableQuoteTime}` : "暂无报价。"}</p>}
              {entry.code && <p className={`${styles.hint} ${styles.wide}`}>无价格也能保存草稿。完成时可补填观察价，或在「完整填写」中选择「仅定性复核」并说明原因。定性复核保留证券，不计算涨跌和盈亏。</p>}
              <label className={`${styles.field} ${styles.wide}`}>一句话观察<textarea data-field="thesis" required rows={3} maxLength={20000} value={entry.thesis} onChange={(event) => update("thesis", event.target.value)} placeholder="我看到了什么，接下来验证什么？" /></label>
            </> : <>
              <label className={styles.field}>成交类型<AppSelect data-field="operation" value={entry.operation} disabled={entry.kind === "observation"} onChange={(event) => update("operation", event.target.value as ReviewEntry["operation"])}>
                <SelectOption value="buy">买入</SelectOption><SelectOption value="sell">卖出</SelectOption><SelectOption value="add">加仓</SelectOption><SelectOption value="reduce">减仓</SelectOption>
              </AppSelect></label>
              <label className={styles.field}>数量（股）<input data-field="quantity" required type="number" step="any" min="0" inputMode="decimal" value={entry.quantity ?? ""} onChange={(event) => update("quantity", numberValue(event.target.value))} /></label>
              <label className={styles.field}>本次成交价（{currency}）<input data-field="operationPrice" required type="number" step="any" min="0" inputMode="decimal" value={entry.operationPrice ?? ""} onChange={(event) => update("operationPrice", numberValue(event.target.value))} /></label>
            </>}
          </div>
          {stockWarning}
          {!observation && tradeIssues.length > 0 && <p role="status" className={styles.reviewCheck}>{tradeIssues.map(issue => issue.message).join("。")}。可继续填写或保存待核草稿。</p>}
          {errors.length > 0 && <p role="alert" className={styles.errors}>{errors.join("，")}</p>}
          <div className={styles.footerActions}>
            <button type="submit" className={styles.primary} disabled={!canProceed || saving}>{observation ? "加入待完成" : "确认并继续填写"}</button>
            {observation && <button type="button" onClick={() => { onChange(prepare()); switchMode("full"); }}>完整填写</button>}
          </div>
        </>}
      </fieldset>
    </form>;
  }

  return <form ref={formRef} className={styles.editor} data-resume-field={resumeField} onFocusCapture={rememberField}
    noValidate onSubmit={(event) => { event.preventDefault(); save(true); }} onChangeCapture={(event) => {
    const { name } = event.target as EventTarget & { name?: string };
    if (name && nativeErrors[name]) setNativeErrors((current) => { const next = { ...current }; delete next[name]; return next; });
  }}>
    <fieldset className={styles.formBody} disabled={saving}>
    <header className={styles.header}>
      <div>
        <div className={styles.eyebrow}>{awaitingCheck ? "编辑待核草稿" : entry.status === "complete" ? "编辑已完成记录" : "填写交易复盘"}</div>
        <p>完成前请补齐必填项，其他内容可稍后添加。</p>
      </div>
      <button type="button" className={styles.backButton} onClick={onCancel} disabled={saving}>取消编辑</button>
    </header>

    <nav className={styles.steps} aria-label="复盘章节">
      {sections.map((section) => <a key={section.anchor} href={`#${id}-${section.anchor}`}>
        <span>{section.number}</span>{section.title}
      </a>)}
    </nav>

    {errorCount > 0 && <p className={styles.validationStatus} role="status">还有 {errorCount} 项需要检查，已在对应输入框标出。</p>}

    {errors.length > 0 && <div className={styles.errors} role="alert" tabIndex={-1}>
      <strong>暂时无法保存，填写内容已保留</strong>
      <ul>{errors.map((error, index) => <li key={`${index}-${error}`}>{error}</li>)}</ul>
    </div>}

    <section className={styles.section} id={`${id}-record`} aria-labelledby={`${id}-record-title`}>
      <div className={styles.sectionHeading}><span>01</span><div><h3 id={`${id}-record-title`}>交易档案</h3></div></div>
      <div className={`${styles.grid} ${styles.recordGrid}`}>
        <EditorField {...field("title")} label="复盘标题" required wide><input value={entry.title} maxLength={160} onChange={(event) => update("title", event.target.value)} placeholder="例如：突破后回踩买入，是否按计划离场" autoComplete="off" /></EditorField>
        <EditorField {...field("date")} label={entry.dateBasis === "decision" ? "决策日期" : "操作 / 观察日期"} required hint={dateHint}><input type="date" value={entry.date} onChange={(event) => update("date", event.target.value)} /></EditorField>
        <EditorField {...field("kind")} label="记录类型" required><AppSelect value={entry.kind} onChange={(event) => changeKind(event.target.value as ReviewEntry["kind"])}><SelectOption value="trade">交易复盘 · 有实际成交</SelectOption><SelectOption value="observation">观察复盘 · 尚未交易</SelectOption></AppSelect></EditorField>
        <EditorField {...field("market")} label="交易市场" required><AppSelect value={entry.market} onChange={(event) => update("market", event.target.value as ReviewEntry["market"])}><SelectOption value="CN">沪深 A 股 · 人民币</SelectOption><SelectOption value="US">美股 · 美元</SelectOption></AppSelect></EditorField>
        <EditorField {...field("code")} label="股票代码" required={entry.kind === "trade"}><input value={entry.code} onChange={(event) => update("code", event.target.value.toUpperCase())} placeholder={entry.market === "US" ? "AAPL" : "600519"} maxLength={20} autoComplete="off" spellCheck={false} /></EditorField>
        <EditorField {...field("name")} label="股票名称"><input value={entry.name} onChange={(event) => update("name", event.target.value)} placeholder="便于日后查找" maxLength={80} /></EditorField>
        <div className={styles.researchLink}>{stockValid ? <a href={`/?stock=${encodeURIComponent(stockRouteKey(entry))}&tab=overview`} target="_blank" rel="noreferrer">打开 {entry.name || entry.code} 股票研究 <span aria-hidden="true">↗</span></a> : <p>输入有效代码后可查看行情</p>}</div>
        {stockWarning}
        {entry.kind === "trade" && (dateDifference || entry.dateBasis) && <div className={`${styles.reviewCheck} ${styles.wide}`} role="status">
          {dateDifference ? <>
            <p>{dateDifference.message}。若记录的是作出决定的日期，请保留实际开平仓日期。</p>
            <button type="button" onClick={() => update("dateBasis", "decision")}>改为决策日</button>
            <button type="button" onClick={() => update("dateBasis", "confirmed")}>已核实日期差异</button>
          </> : <>
            <span>{entry.dateBasis === "decision" ? "列表和日历按决策日归档，盈亏按实际成交。" : "已核实操作与成交日期差异。"}</span>
            <button type="button" onClick={() => { const next = { ...entry }; delete next.dateBasis; onChange(next); }}>重新核对日期</button>
          </>}
        </div>}
        <EditorField {...field("operation")} label="本次操作" required><AppSelect value={entry.operation} disabled={entry.kind === "observation"} onChange={(event) => update("operation", event.target.value as ReviewEntry["operation"])}><SelectOption value="buy">买入</SelectOption><SelectOption value="sell">卖出</SelectOption><SelectOption value="add">加仓</SelectOption><SelectOption value="reduce">减仓</SelectOption>{(entry.kind === "observation" || entry.operation === "observe") && <SelectOption value="observe">观察</SelectOption>}</AppSelect></EditorField>
        <div className={styles.field}>
          {qualitative
            ? <EditorField {...field("qualitativeReason")} label="不记录价格的原因" required hint="保留证券和复核记录，不计算涨跌和盈亏。">
                <input maxLength={300} value={entry.qualitativeReason} onChange={(event) => update("qualitativeReason", event.target.value)} placeholder="例如，仅核实公告内容，缺少当时报价" />
              </EditorField>
            : <EditorField {...field("operationPrice")} label={`操作时价格（${currency}）`} required={entry.kind === "trade" || Boolean(entry.code.trim())}
                hint={entry.quoteTime ? `观察报价时点 · ${entry.quoteTime}` : "仅用于比较标的涨跌，盈亏按实际成交计算。"}>
                <input type="number" min="0" step="any" inputMode="decimal" value={entry.operationPrice ?? ""} onChange={(event) => update("operationPrice", numberValue(event.target.value))} placeholder="记录当时成交价或观察价" />
              </EditorField>}
          {canUseQualitativeReview(entry) && <label className={styles.qualitative}>
            <input type="checkbox" checked={qualitative} onChange={(event) => {
              const next = { ...entry };
              if (event.target.checked) next.qualitativeReason = "";
              else delete next.qualitativeReason;
              onChange(next);
            }} />
            仅定性复核
          </label>}
          {entry.kind === "observation" && entry.code && entry.operationPrice !== null && <span className={styles.hint}>仅定性复核请先清空操作时价格。</span>}
        </div>
        <EditorField {...field("marketContext")} label="市场背景" wide><textarea rows={3} value={entry.marketContext} onChange={(event) => update("marketContext", event.target.value)} placeholder="记录当时的市场走势、事件和风险" /></EditorField>
        <div className={`${styles.field} ${styles.wide}`}>
          <label className={styles.label} htmlFor={`${id}-tag`}>复盘标签<small>选填</small></label>
          {tagError && <p id={`${id}-tag-error`} role="alert" className={styles.errors}>{tagError}</p>}
          <div className={styles.inputRow}><input id={`${id}-tag`} name="tagInput" data-field="tagInput" value={tagInput}
            aria-invalid={Boolean(tagError)} aria-describedby={tagError ? `${id}-tag-error` : undefined}
            onChange={(event) => onTagInputsChange({ ...tagInputs, tagInput: event.target.value })}
            placeholder="例如 趋势交易、财报、突破（逗号分隔）" onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); addTag(); } }} />
            <button type="button" onClick={addTag} disabled={!tagInput.trim()}>添加标签</button></div>
          {entry.tags.length > 0 && <div className={styles.chips}>{entry.tags.map((tag) => <button type="button" key={tag} className={styles.tag} onClick={() => update("tags", entry.tags.filter((item) => item !== tag))} aria-label={`移除标签 ${tag}`}>{tag}<span aria-hidden="true">×</span></button>)}</div>}
        </div>
      </div>
    </section>

    <section className={styles.section} id={`${id}-plan`} aria-labelledby={`${id}-plan-title`}>
      <div className={styles.sectionHeading}><span>02</span><div><h3 id={`${id}-plan-title`}>计划与执行</h3></div></div>
      <div className={styles.grid}>
        <EditorField {...field("strategyId")} label="选择交易策略" wide hint="自动加入可用规则。切换策略后保留已有检查，可手动移除。"><AppSelect value={entry.strategyId} onChange={(event) => selectStrategy(event.target.value)}><SelectOption value="">不关联策略 / 自定义交易形态</SelectOption>{entry.strategyId && !linkedStrategy && <SelectOption value={entry.strategyId} disabled>{entry.setup || "历史策略"} · 暂不可用</SelectOption>}{strategies.filter((strategy) => strategy.status === "active" || strategy.id === entry.strategyId).map((strategy) => <SelectOption key={strategy.id} value={strategy.id} disabled={strategy.status === "archived"}>{strategy.name}{strategy.status === "archived" ? " · 已停用（历史关联）" : ""}</SelectOption>)}</AppSelect></EditorField>
        {linkedStrategy?.description && <p className={`${styles.strategyDescription} ${styles.wide}`}>{linkedStrategy.description}</p>}
        <EditorField {...field("setup")} label="本次策略名称 / 交易形态" hint="策略库改名不影响这次记录。"><input value={entry.setup} onChange={(event) => update("setup", event.target.value)} placeholder="例如：趋势回踩、突破确认、价值修复" maxLength={160} /></EditorField>
        <EditorField {...field("direction")} label="交易方向" required><AppSelect value={entry.direction} onChange={(event) => update("direction", event.target.value as ReviewEntry["direction"])}><SelectOption value="long">做多</SelectOption><SelectOption value="short">做空</SelectOption></AppSelect></EditorField>
        <EditorField {...field("thesis")} label="决策依据" required wide><textarea rows={3} value={entry.thesis} onChange={(event) => update("thesis", event.target.value)} placeholder="我为什么参与或观察？什么发生时说明判断错误？" /></EditorField>
      </div>
      <fieldset className={styles.pricePlan}><legend>事前计划 <small>选填 · {currency}</small></legend>
        <div className={styles.threeColumns}>
          <EditorField {...field("plannedEntry")} label="计划入场价"><input type="number" min="0" step="any" inputMode="decimal" value={entry.plannedEntry ?? ""} onChange={(event) => update("plannedEntry", numberValue(event.target.value))} placeholder="未设定" /></EditorField>
          <EditorField {...field("stopLoss")} label="初始止损价" hint="用于计算初始风险和 R 倍数。"><input type="number" min="0" step="any" inputMode="decimal" value={entry.stopLoss ?? ""} onChange={(event) => update("stopLoss", numberValue(event.target.value))} placeholder="未设定" /></EditorField>
          <EditorField {...field("targetPrice")} label="计划目标价"><input type="number" min="0" step="any" inputMode="decimal" value={entry.targetPrice ?? ""} onChange={(event) => update("targetPrice", numberValue(event.target.value))} placeholder="未设定" /></EditorField>
        </div>
      </fieldset>
      {entry.kind === "trade" ? <fieldset className={styles.execution}><legend>实际执行 <small>尚未平仓时，平仓价与日期可留空</small></legend>
        {entry.operation === "buy" && entry.direction === "long" && <div className={styles.reuseFill}>
          <p>单次买入可沿用本次成交，只补空白项。多次买入请填写实际入场均价。</p>
          <button type="button" disabled={!!entry.priorSecurity || !entry.date || !(entry.operationPrice && entry.operationPrice > 0) || !!(entry.entryDate && entry.entryPrice !== null)}
            onClick={() => {
              const next = { ...entry, entryPrice: entry.entryPrice ?? entry.operationPrice, entryDate: entry.entryDate || entry.date };
              if (next.entryDate !== entry.entryDate) delete next.dateBasis;
              onChange(next);
            }}>沿用本次成交价和日期</button>
        </div>}
        <div className={styles.grid}>
          <EditorField {...field("tradeMode")} label="成交性质" required hint={reviewInPerformance(entry) ? "实盘按交易日历和成交顺序核对。" : "仅供试算，不计入实盘盈亏、胜率及规则执行率。"}>
            <AppSelect value={entry.tradeMode ?? "ordinary"} onChange={event => update("tradeMode", event.target.value as ReviewEntry["tradeMode"])}>
              <SelectOption value="ordinary">普通实盘</SelectOption><SelectOption value="adjustment">特殊调整</SelectOption><SelectOption value="simulation">模拟记录</SelectOption>
            </AppSelect>
          </EditorField>
          {entry.tradeMode === "adjustment" && <EditorField {...field("adjustmentReason")} label="特殊调整原因" required>
            <input value={entry.adjustmentReason ?? ""} maxLength={300} onChange={event => update("adjustmentReason", event.target.value)} placeholder="例如，券商对账单中的零股调整" />
          </EditorField>}
          <EditorField {...field("entryPrice")} label={`实际入场均价（${currency}）`} required><input type="number" min="0" step="any" inputMode="decimal" value={entry.entryPrice ?? ""} onChange={(event) => update("entryPrice", numberValue(event.target.value))} placeholder="成交均价" /></EditorField>
          <EditorField {...field("quantity")} label="成交数量（股）" required hint={entry.market === "CN" && reviewInPerformance(entry) ? "普通 A 股须填整数股，1 股起。" : "只填同一批次的成交股数。"}><input type="number" min="0" step="any" inputMode="decimal" value={entry.quantity ?? ""} onChange={(event) => update("quantity", numberValue(event.target.value))} placeholder="股数，非手数" /></EditorField>
          <EditorField {...field("entryDate")} label="开仓日期" required hint={dateZone}><input type="date" value={entry.entryDate} onChange={(event) => update("entryDate", event.target.value)} /></EditorField>
          <EditorField {...field("exitPrice")} label={`实际平仓均价（${currency}）`}><input type="number" min="0" step="any" inputMode="decimal" value={entry.exitPrice ?? ""} onChange={(event) => update("exitPrice", numberValue(event.target.value))} placeholder="未平仓则留空" /></EditorField>
          <EditorField {...field("exitDate")} label="平仓日期" hint={dateZone}><input type="date" value={entry.exitDate} onChange={(event) => update("exitDate", event.target.value)} /></EditorField>
          <EditorField {...field("fees")} label={`交易总费用（${currency}）`} hint="含佣金和税费。无费用填 0，留空不计净盈亏。"><input type="number" min="0" step="any" inputMode="decimal" value={entry.fees ?? ""} onChange={(event) => update("fees", numberValue(event.target.value))} placeholder="未确认费用" /></EditorField>
        </div>
        {tradeIssues.length > 0 && <div role="status" className={styles.reviewCheck}>
          <strong>成交待核 · 可保存草稿，不计入实绩</strong>
          <ul>{tradeIssues.map(({ message }) => <li key={message}>{message}</li>)}</ul>
        </div>}
      </fieldset> : <div className={styles.observationNote}>{previousTrade
        ? "观察记录不保存成交信息。保留当前标的与日期，本次编辑中切回交易复盘可恢复成交输入。"
        : "实际成交后可将记录类型切换为交易复盘。"}</div>}
      {entry.kind === "trade" && <>
        <dl className={styles.metrics} aria-label="交易计算结果">
          <div><dt>{reviewInPerformance(entry) ? "净盈亏" : "净盈亏试算"} · {currency}</dt><dd data-tone={metrics.netPnl == null ? "neutral" : metrics.netPnl > 0 ? "positive" : metrics.netPnl < 0 ? "negative" : "neutral"}>{metricText(metrics.netPnl, "", true)}</dd></div>
          <div><dt>净收益率</dt><dd>{metricText(metrics.returnPct, "%", true)}</dd></div>
          <div><dt>实际 R 倍数</dt><dd>{metricText(metrics.rMultiple, "R", true)}</dd></div>
          <div><dt>计划盈亏比</dt><dd>{metricText(metrics.plannedRR, " : 1")}</dd></div>
        </dl>
        <details className={styles.metricNote}>
          <summary>盈亏、R 倍数与缺失值</summary>
          {metrics.netPnl !== null && <p>净额精确值 {metrics.netPnl} {currency} · 收益率 {metrics.returnPct ?? "—"}%</p>}
          <p>净盈亏已扣除费用。草稿与未平仓交易不计入已实现盈亏。</p>
          <p>R 倍数衡量收益相对初始风险的大小。缺少成交、已确认费用或有效止损时，相应指标显示「—」。</p>
        </details>
      </>}
    </section>

    <section className={styles.section} id={`${id}-behavior`} aria-labelledby={`${id}-behavior-title`}>
      <div className={styles.sectionHeading}><span>03</span><div><h3 id={`${id}-behavior-title`}>行为与规则</h3></div></div>
      <div className={styles.grid}>
        <EditorField {...field("emotion")} label="主要交易情绪"><AppSelect value={entry.emotion} onChange={(event) => update("emotion", event.target.value)}><SelectOption value="">选择当时最明显的情绪</SelectOption>{!emotions.includes(entry.emotion) && entry.emotion && <SelectOption value={entry.emotion}>{entry.emotion}</SelectOption>}{emotions.map((emotion) => <SelectOption key={emotion} value={emotion}>{emotion}</SelectOption>)}</AppSelect></EditorField>
        <EditorField {...field("wentWell")} label="做得好的地方"><textarea rows={2} value={entry.wentWell} onChange={(event) => update("wentWell", event.target.value)} placeholder="哪些行为值得下次继续执行？" /></EditorField>
      </div>
      <fieldset className={styles.mistakes}><legend>失误标签 <small>选填 · 可多选，无失误可留空</small></legend>
        {mistakeError && <p id={`${id}-mistake-error`} role="alert" className={styles.errors}>{mistakeError}</p>}
        <div className={styles.chips}>{[...new Set([...commonMistakes, ...entry.mistakes])].map((mistake) => <button type="button" key={mistake} className={styles.choice} aria-pressed={entry.mistakes.includes(mistake)} onClick={() => toggleMistake(mistake)}>{entry.mistakes.includes(mistake) && <span aria-hidden="true">✓ </span>}{mistake}</button>)}</div>
        <div className={styles.inputRow}><label className={styles.srOnly} htmlFor={`${id}-mistake`}>自定义失误标签</label>
          <input id={`${id}-mistake`} name="mistakeInput" data-field="mistakeInput" value={mistakeInput}
            aria-invalid={Boolean(mistakeError)} aria-describedby={mistakeError ? `${id}-mistake-error` : undefined}
            onChange={(event) => { setMistakeLimit(""); onTagInputsChange({ ...tagInputs, mistakeInput: event.target.value }); }}
            placeholder="记录其他失误" onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); addMistake(); } }} />
          <button type="button" onClick={addMistake} disabled={!mistakeInput.trim()}>添加失误</button></div>
      </fieldset>
      <div className={styles.ruleHeading}><div><h4>执行规则检查</h4><p>完成前逐条检查，违反规则时填写原因。</p></div><div className={styles.ruleTools}><span>{reviewedRules} / {entry.ruleChecks.length} 已检查</span><button type="button" onClick={() => save(entry.status === "complete", onCreateRule)} disabled={saving}>＋ 自定义交易规则</button></div></div>
      <p className={styles.createRuleHint}>自定义规则会先保存当前复盘。保存规则后返回此处并加入检查。</p>
      <div className={styles.inputRow}><label className={styles.srOnly} htmlFor={`${id}-rule`}>选择本次检查的规则</label><AppSelect id={`${id}-rule`} name="selectedRule" data-field="selectedRule" value={selectedRule} onChange={(event) => setSelectedRule(event.target.value)}><SelectOption value="">{availableRules.length ? "选择试行中或执行中的规则" : "暂无可加入的规则"}</SelectOption>{availableRules.map((rule) => <SelectOption key={rule.id} value={rule.id}>{rule.title} · v{rule.version}{rule.status === "testing" ? " · 试行" : ""}</SelectOption>)}</AppSelect><button type="button" onClick={addRule} disabled={!availableRules.some((rule) => rule.id === selectedRule)}>加入检查</button></div>
      {entry.ruleChecks.length === 0 && <p className={styles.emptyRules}>尚未加入规则，可先完成复盘。</p>}
      <div className={styles.ruleList}>{entry.ruleChecks.map((check, index) => <article className={styles.ruleCard} key={`${check.ruleId}-${index}`}>
        <header><div><strong>{check.title}</strong><span>v{check.ruleVersion} · 本次快照</span></div><button type="button" className={styles.removeButton} onClick={() => update("ruleChecks", entry.ruleChecks.filter((_, position) => position !== index))} aria-label={`移除规则检查 ${check.title}`}>移除</button></header>
        <dl className={styles.ruleSnapshot}><div><dt>触发条件</dt><dd>{check.condition || "未设定"}</dd></div><div><dt>执行动作</dt><dd>{check.action || "未设定"}</dd></div><div><dt>失效条件</dt><dd>{check.invalidation || "未设定"}</dd></div></dl>
        <div className={styles.ruleInputs}><EditorField {...field(`ruleChecks.${check.ruleId}.result`)} label="执行结果" required><AppSelect value={check.result} onChange={(event) => updateRule(index, { result: event.target.value as ReviewEntry["ruleChecks"][number]["result"] })}><SelectOption value="pending">待检查</SelectOption><SelectOption value="followed">遵守规则</SelectOption><SelectOption value="broken">违反规则</SelectOption><SelectOption value="na">本次不适用</SelectOption></AppSelect></EditorField><EditorField {...field(`ruleChecks.${check.ruleId}.note`)} label="事实与原因" required={check.result === "broken"}><textarea rows={2} value={check.note} onChange={(event) => updateRule(index, { note: event.target.value })} placeholder="用具体行为说明：何时执行、如何偏离、为什么不适用？" /></EditorField></div>
      </article>)}</div>
    </section>

    <section className={styles.section} id={`${id}-reflection`} aria-labelledby={`${id}-reflection-title`}>
      <div className={styles.sectionHeading}><span>04</span><div><h3 id={`${id}-reflection-title`}>总结与行动</h3></div></div>
      <div className={styles.grid}>
        <EditorField {...field("lesson")} label="核心经验" required><textarea rows={4} value={entry.lesson} onChange={(event) => update("lesson", event.target.value)} placeholder="这次最值得保留的一条经验是什么？哪些证据支持它？" /></EditorField>
        <EditorField {...field("nextAction")} label="下一次行动" required><textarea rows={4} value={entry.nextAction} onChange={(event) => update("nextAction", event.target.value)} placeholder="下次遇到什么情况时采取行动？何时停止？" /></EditorField>
        <EditorField {...field("reviewDate")} label={entry.followUps?.length ? "原计划复核日期" : "下次复核日期"} hint={entry.followUps?.length ? "已保留原计划，请在复盘列表查看复核历史。" : "到期后在复盘列表中核对。"}><input type="date" readOnly={Boolean(entry.followUps?.length)} value={entry.reviewDate} onChange={(event) => update("reviewDate", event.target.value)} /></EditorField>
        <div className={styles.deriveBox}><div><strong>将经验存为试行规则</strong>
          <p>{missingForRule.length ? `请填写${missingForRule.join("和")}。` : "先保存本次复盘，再将下一次行动带入新规则的执行动作。"}</p>
        </div><button type="button" onClick={() => save(entry.status === "complete", onDeriveRule)} disabled={saving || missingForRule.length > 0}>提炼交易规则 <span aria-hidden="true">↗</span></button></div>
      </div>
    </section>

    <footer className={styles.footer}>
      {errorCount ? <button type="button" className={styles.findError} onClick={() => focusReviewError(formRef.current, fieldErrors)}>
        定位待检查项 · 剩余 {errorCount} 项
      </button> : <div>
        <strong>{awaitingCheck ? "成交待核" : entry.status === "complete" ? "更新这次复盘" : "保存进度"}</strong>
        <span>{awaitingCheck ? "核实前不计入完成样本，可先存为草稿。" : entry.status === "complete" ? "改存草稿后，该记录将暂时退出完成样本统计。" : "草稿可继续编辑，补齐必填项后即可完成。"}</span>
      </div>}
      <div className={styles.footerActions}>
        <button type="button" onClick={() => save(false)} disabled={saving}>{saving ? "保存中…" : "保存草稿"}</button>
        <button type="submit" className={styles.primary} disabled={saving}>{saving ? "保存中…" : awaitingCheck ? "核对并完成复盘" : entry.status === "complete" ? "保存已完成复盘" : "完成复盘"}</button>
      </div>
    </footer>
    </fieldset>
  </form>;
}
