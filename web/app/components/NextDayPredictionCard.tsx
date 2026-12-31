"use client";

import { memo, useDeferredValue, useLayoutEffect, useMemo, useState, type CSSProperties } from "react";
import { AppSelect, SelectOption } from "./AppSelect";
import type { Candle } from "../lib/market";
import type { NewsItem } from "../lib/news";
import type { RealtimeSnapshot } from "../lib/realtimeMarket";
import type { StockMarket } from "../lib/security";
import { studyPredictionLabel, type StudyView } from "../lib/studyView";
import {
  buildNextDayPrediction,
  preparePredictionInput,
  type PredictionMode,
  type PredictionNeighborCount,
  type PredictionWindow,
} from "../lib/nextDayPrediction";
import styles from "./NextDayPredictionCard.module.css";

const windows: PredictionWindow[] = [60, 126, 250];
const neighborOptions: PredictionNeighborCount[] = [5, 10, 15, 20, 30];

type Props = {
  candles: Candle[];
  benchmarkCandles: Candle[];
  benchmarkName: string;
  newsItems: NewsItem[];
  dailySource?: string;
  newsSource?: string;
  financialSource?: string;
  realtimeSnapshot: RealtimeSnapshot | null;
  market: StockMarket;
  stockName: string;
  onInspectDate: (date: string) => void;
  initialPrediction?: StudyView["prediction"];
  onPredictionChange?: (value: StudyView["prediction"]) => void;
};

function NextDayPredictionCard({
  candles,
  benchmarkCandles,
  benchmarkName,
  newsItems,
  dailySource,
  newsSource,
  financialSource,
  realtimeSnapshot,
  market,
  stockName,
  onInspectDate,
  initialPrediction,
  onPredictionChange,
}: Props) {
  const [pinned, setPinned] = useState(initialPrediction);
  const requested = pinned === "invalid" ? undefined : pinned;
  const [mode, setMode] = useState<PredictionMode>(requested?.mode ?? "tomorrow");
  const [windowSize, setWindowSize] = useState<PredictionWindow>(requested?.window ?? 126);
  const [neighbors, setNeighbors] = useState<PredictionNeighborCount>(requested?.neighbors ?? 15);
  const deferredMode = useDeferredValue(mode);
  const deferredWindowSize = useDeferredValue(windowSize);
  const deferredNeighbors = useDeferredValue(neighbors);
  const isRecomputing = deferredMode !== mode || deferredWindowSize !== windowSize || deferredNeighbors !== neighbors;
  const [evidenceExpanded, setEvidenceExpanded] = useState(false);
  // The controls update immediately. Do not pair them with the last committed prediction.
  const report = useMemo(
    () => isRecomputing ? null : buildNextDayPrediction(candles, {
      window: deferredWindowSize,
      neighbors: deferredNeighbors,
      mode: deferredMode,
      market,
      realtimeSnapshot,
      benchmarkCandles,
      benchmarkName,
      newsItems,
    }),
    [benchmarkCandles, benchmarkName, candles, deferredMode, deferredNeighbors, deferredWindowSize, isRecomputing, market, newsItems, realtimeSnapshot],
  );

  const targets = useMemo(() => {
    const label = (mode: PredictionMode) =>
      preparePredictionInput(candles, { mode, market, realtimeSnapshot }).targetLabel;
    return { today: label("today"), tomorrow: label("tomorrow") };
  }, [candles, market, realtimeSnapshot]);

  const cutoff = report?.target.usesCurrentSession
    ? `${report.target.isPartialSession ? "partial" : "live"}-${report.asOfTime}`
    : report?.target.label.startsWith("检验") ? "check" : "close";
  const unavailable = pinned === "invalid" || (requested && (
    requested.target !== report?.target.date || requested.asOf !== report?.asOf || requested.cutoff !== cutoff
  ));
  useLayoutEffect(() => {
    // Capture the committed slice. Never pair new controls with a deferred, older report.
    onPredictionChange?.(unavailable || !report ? pinned : {
      mode, window: windowSize, neighbors, target: report.target.date, asOf: report.asOf, cutoff,
    });
    return () => onPredictionChange?.(undefined);
  }, [cutoff, mode, neighbors, onPredictionChange, pinned, report, unavailable, windowSize]);

  const chooseMode = (value: PredictionMode) => {
    setPinned(undefined);
    setMode(value);
  };
  if (unavailable && !isRecomputing) {
    return <section className="next-day-card" id="next-day-prediction" aria-labelledby="next-day-title">
      <header className="next-day-header">
        <div>
          <h2 id="next-day-title">原预测时点暂不可用</h2>
          <span role="status">{requested
            ? `${studyPredictionLabel(requested)}。当前行情无法还原该时点，未切换预测。`
            : "研究视图的预测参数缺失或无效，未切换预测。"}</span>
        </div>
        <div className="study-actions">
          <button type="button" onClick={() => chooseMode("tomorrow")}>查看最新预测</button>
        </div>
      </header>
    </section>;
  }

  const controls = (
    <>
      <header className="next-day-header">
        <div>
          <h2 id="next-day-title">统计今日 / 明日概率实验</h2>
          <span>{stockName || "当前股票"} · 随行情、基准和新闻滚动重训</span>
        </div>
        <div className="next-day-controls" aria-label="隔日预测参数">
          <label>分析窗口
            <AppSelect value={windowSize} onChange={(event) => setWindowSize(Number(event.target.value) as PredictionWindow)}>
              {windows.map((value) => <SelectOption key={value} value={value}>{value} 个交易日{value === 126 ? "（推荐）" : ""}</SelectOption>)}
            </AppSelect>
          </label>
          <label>相似日
            <AppSelect value={neighbors} onChange={(event) => setNeighbors(Number(event.target.value) as PredictionNeighborCount)}>
              {neighborOptions.map((value) => <SelectOption key={value} value={value}>{value} 个</SelectOption>)}
            </AppSelect>
          </label>
          {report && <span className="next-day-asof">模型切片 {report.asOf} · {report.asOfTime}</span>}
        </div>
      </header>

      <ModeSwitch targets={targets} mode={mode} onChange={chooseMode} />
    </>
  );

  if (!report) {
    return (
      <section className="next-day-card is-empty" id="next-day-prediction" aria-labelledby="next-day-title" aria-busy={isRecomputing}>
        {controls}
        {isRecomputing ? <PredictionRecomputeStatus /> :
          <p className="next-day-empty">至少需要 32 个有效交易日，才能建立隔日标签、历史相似日和滚动验证样本。预测今日模式还需要识别当前交易日。</p>}
      </section>
    );
  }

  const modelMetric = (value: number | null) => value == null ? "样本不足" : percent(value, 1);
  const { similarDays, modelValidation, weights } = report;
  const { accuracy, baselineAccuracy } = modelValidation;
  const margin = accuracy == null || baselineAccuracy == null ? null : (accuracy - baselineAccuracy) * 100;
  const liveFeature = report.target.usesCurrentSession
    ? `实时特征已用（${report.asOfTime}）`
    : report.target.label.startsWith("检验") ? "实时特征未用，报价仅供检验与风控"
      : realtimeSnapshot ? "实时特征未用，采用收盘切片" : "实时特征不可用，未采用";
  const totalWeight = similarDays.items.reduce((sum, day) => sum + day.weight, 0);
  const upWeight = similarDays.items.reduce((sum, day) => sum + (day.nextCloseReturn > 0 ? day.weight : 0), 0);
  const volumes = [
    { label: "明显缩量", value: report.volumePrediction.quietProbability, tone: "quiet" },
    { label: "正常成交", value: report.volumePrediction.normalProbability, tone: "normal" },
    { label: "明显放量", value: report.volumePrediction.activeProbability, tone: "active" },
  ];
  const roundedTotal = volumes.reduce((sum, row) => sum + Number((row.value * 100).toFixed(0)), 0);
  const volumeTotal = volumes.reduce((sum, row) => sum + row.value, 0);

  return (
    <section className={`next-day-card grade-${report.signal.grade.toLowerCase()}`} id="next-day-prediction" aria-labelledby="next-day-title" aria-busy={isRecomputing}>
      {controls}
      <div className="next-day-basis" role="status">
        <div><strong>{report.target.label}</strong><span>{report.target.basis}</span></div>
        <i>{report.target.isPartialSession ? `盘中样本 · 交易进度约 ${percent(report.target.sessionProgress)}` : report.target.usesCurrentSession ? "完整当日样本" : "严格收盘切片"}</i>
      </div>

      <div className="next-day-trust-summary" aria-label="上涨概率的可靠性与样本语境">
        <span>方向概率与可靠性</span>
        <strong>{report.target.label}上涨 {percent(report.prediction.upProbability)}</strong>
        <small>模型可靠性 {report.signal.reliability} · 决策可信度 {report.signal.decisionConfidence}% · {report.trainingSamples} 个带标签样本 · 自然上涨率 {percent(modelValidation.baselineUpRate)}</small>
        <small className="prediction-inputs">
          <b>本次数据</b>　{dailySource ?? "日 K"} · 模型切片 {report.asOf} · {newsSource ?? "新闻"}{report.externalContext.news.available ? `，计入 ${report.externalContext.news.itemCount} 个事件` : "，未作修正"} · {liveFeature}
          {" · "}{report.externalContext.market.fresh ? `同期基准 ${benchmarkName}` : report.externalContext.market.available ? `仅有较早基准 ${report.externalContext.market.asOf}` : "基准缺失"}
          {financialSource && ` · ${financialSource}（隔日预测不使用财报）`}。决策可信度衡量模型证据，不能表示本次数据完整性。
        </small>
        <small className="prediction-validation">
          <b>个股滚动验证</b>　{modelValidation.validationSamples} 个样本 · 准确率 {modelMetric(accuracy)} · 滚动基准 {modelMetric(baselineAccuracy)}
          {margin != null && (margin === 0 ? " · 与基准持平" : ` · ${margin < 0 ? "落后" : "领先"}基准 ${Math.abs(margin).toFixed(1)} 个百分点`)}
        </small>
        <small className="prediction-weights">
          <b>实际权重</b>　个股 ML {percent(weights.ml)}{!weights.ml && "（未启用）"} · 跨股面板 {percent(weights.panel)}{!weights.panel && "（未启用）"} · 历史相似日 {percent(weights.analog, 1)} · 规则模型 {percent(weights.rule, 1)}
        </small>
      </div>

      <div className="next-day-hero">
        <section className="next-day-grade" aria-label={`模型强度 ${report.signal.score} 分，可靠性 ${report.signal.reliability}`}>
          <div className="grade-orbit" role="meter" aria-label="模型强度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={report.signal.score} style={{ "--prediction-score": `${report.signal.score * 3.6}deg` } as CSSProperties}>
            <span>模型强度</span>
            <strong>{report.signal.score}</strong>
            <small>/100</small>
          </div>
          <div>
            <span>模型可靠性</span>
            <strong>{report.signal.reliability}</strong>
            <p>{report.signal.state} · 评分反映当前证据一致性，不是 B/S 买卖规则等级。</p>
          </div>
        </section>

        <div className="next-day-core-metrics">
          <PredictionMetric label={`${report.target.label}上涨概率`} value={percent(report.prediction.upProbability)} emphasized />
          <PredictionMetric label="较自然上涨率（百分点）" value={signedNumber(modelValidation.probabilityLift * 100, 1)} tone={modelValidation.probabilityLift} />
          <PredictionMetric label="预期收盘涨跌" value={signedPercent(report.prediction.expectedCloseReturn)} tone={report.prediction.expectedCloseReturn} />
          <PredictionMetric label="预期开盘缺口" value={signedPercent(report.prediction.expectedOpenGap)} tone={report.prediction.expectedOpenGap} />
          <PredictionMetric label="盘中预计上探" value={signedPercent(report.prediction.expectedHighReturn)} tone={report.prediction.expectedHighReturn} />
          <PredictionMetric label="盘中预计下探" value={signedPercent(report.prediction.expectedLowReturn)} tone={report.prediction.expectedLowReturn} />
          <PredictionMetric label="消息面修正（百分点）" value={report.externalContext.news.available ? signedNumber(report.prediction.contextAdjustment * 100, 1) : "未采用"} tone={report.externalContext.news.available ? report.prediction.contextAdjustment : undefined} />
          <PredictionMetric label="放量概率" value={percent(report.volumePrediction.volumeUpProbability)} />
          <details className="prediction-calculation">
            <summary>展开差值计算 · 上涨概率与自然上涨率</summary>
            <p>上涨概率 {report.prediction.upProbability * 100}% − 自然上涨率 {modelValidation.baselineUpRate * 100}%。用未取整概率相减，换算为百分点后四舍五入到一位小数，得到 {signedNumber(modelValidation.probabilityLift * 100, 1)} 个百分点。</p>
          </details>
        </div>

        <section className="next-day-range" aria-label="预测区间">
          <span>历史相似日收益区间</span>
          <strong><i>{signedPercent(report.prediction.q25)}</i><b>～</b><em>{signedPercent(report.prediction.q75)}</em></strong>
          <dl>
            <div><dt>中位数</dt><dd>{signedPercent(report.prediction.median)}</dd></div>
            <div><dt>原始上涨</dt><dd>{similarDays.upCount}/{similarDays.count} · {percent(similarDays.rawUpRate, 1)}</dd></div>
            <div><dt>原始 95% 区间（Wilson）</dt><dd>{percent(similarDays.rawUpRateInterval95[0], 1)}～{percent(similarDays.rawUpRateInterval95[1], 1)}</dd></div>
            <div><dt>加权上涨率</dt><dd>{percent(similarDays.upRate, 1)}</dd></div>
            <div><dt>平均相似度</dt><dd>{percent(report.similarDays.averageSimilarity)}</dd></div>
          </dl>
        </section>
      </div>

      <section className={`next-day-decision is-${report.decisionSupport.tone}`} aria-label="隔日研究倾向与统计观察带">
        <header>
          <div><p className="eyebrow">RESEARCH POSTURE</p><h3>研究倾向与统计观察带</h3></div>
          <strong>{researchPosture(report.decisionSupport.action)}</strong>
        </header>
        <p>{researchSummary(report.decisionSupport.action)}</p>
        <div className="next-day-decision-metrics">
          <div><span>{report.mode === "today" ? "目标日已观察涨跌" : "最近已观察涨跌"}</span><strong className={report.decisionSupport.currentReturn == null ? "" : report.decisionSupport.currentReturn >= 0 ? "is-up" : "is-down"}>{report.decisionSupport.currentReturn == null ? "—" : signedPercent(report.decisionSupport.currentReturn)}</strong></div>
          <div><span>统计期望价</span><strong>{formatPrice(report.decisionSupport.expectedPrice)}</strong></div>
          <div><span>统计上沿观察位</span><strong>{formatPrice(report.decisionSupport.takeProfitReference)}</strong></div>
          <div><span>统计下沿观察位</span><strong>{formatPrice(report.decisionSupport.riskReference)}</strong></div>
          <div><span>统计风险收益比</span><strong>{report.decisionSupport.riskRewardRatio == null ? "—" : `${report.decisionSupport.riskRewardRatio.toFixed(2)} : 1`}</strong></div>
          <div><span>模型一致度</span><strong>{percent(report.signal.ensembleAgreement)}</strong></div>
        </div>
        <ul>{report.decisionSupport.checks.map((check) => <li key={check}>{check}</li>)}</ul>
      </section>

      <div className="next-day-scenarios" aria-label="隔日三种概率场景">
        {report.scenarios.map((scenario) => (
          <article className={`next-day-scenario is-${scenario.key}`} key={scenario.key}>
            <header><span>{scenario.label}</span><strong>{percent(scenario.probability)}</strong></header>
            <div className="scenario-track"><i style={{ width: percent(scenario.probability) }} /></div>
            <p>{scenario.summary}</p>
            <ul>{scenario.details.map((detail) => <li key={detail}>{detail}</li>)}</ul>
          </article>
        ))}
      </div>

      <div className="next-day-analysis-grid">
        <section className="next-day-panel next-day-context">
          <header><div><p className="eyebrow">MARKET & NEWS CONTEXT</p><h3>大盘与消息面验证</h3></div><span>覆盖度 {percent(report.externalContext.coverage)}</span></header>
          <div className="next-day-context-grid">
            <article>
              <div><span>市场基准</span><strong>{report.externalContext.market.available ? report.externalContext.market.name : "数据缺失"}</strong></div>
              <dl>
                <div><dt>{report.externalContext.market.fresh ? "当日走势" : "基准日走势"}</dt><dd className={!report.externalContext.market.available ? "" : report.externalContext.market.return1d >= 0 ? "is-up" : "is-down"}>{report.externalContext.market.available ? signedPercent(report.externalContext.market.return1d) : "—"}</dd></div>
                <div><dt>近 5 日</dt><dd>{report.externalContext.market.available ? signedPercent(report.externalContext.market.return5d) : "—"}</dd></div>
                <div><dt>个股相对强弱</dt><dd>{report.externalContext.market.available ? signedPercent(report.externalContext.market.relativeStrength5d) : "—"}</dd></div>
              </dl>
              <p>{report.externalContext.market.regime} · {report.externalContext.market.asOf || "无日期"}{report.externalContext.market.fresh ? "" : "（最近可用）"}</p>
              <small>{report.externalContext.market.role}</small>
            </article>
            <article>
              <div><span>消息面</span><strong className={report.externalContext.news.tone === "正面" ? "is-up" : report.externalContext.news.tone === "负面" ? "is-down" : ""}>{report.externalContext.news.available ? report.externalContext.news.tone : "数据缺失"}</strong></div>
              <dl>
                <div><dt>有效新闻</dt><dd>{report.externalContext.news.itemCount} 条</dd></div>
                <div><dt>近 3 日</dt><dd>{report.externalContext.news.freshItemCount} 条</dd></div>
                <div><dt>加权情绪分</dt><dd>{report.externalContext.news.available ? report.externalContext.news.weightedScore.toFixed(3) : "—"}</dd></div>
              </dl>
              <p>{report.externalContext.news.available
                ? `修正 ${signedNumber(report.externalContext.news.probabilityAdjustment * 100, 1)} 个百分点 · 数据可信 ${percent(report.externalContext.news.confidence)}`
                : "没有符合截止时点的有效报道，未作消息面修正"}</p>
              <small>检索 {newsItems.length} 条 · 截至 {report.externalContext.news.cutoff} {report.externalContext.news.cutoffTime ?? "收盘时间待核验"}（{market === "US" ? "美东" : "北京"}时间）。按公开发布时间筛选当日及前 14 天，当日缺时刻的报道不计入。{report.externalContext.news.role}。</small>
            </article>
          </div>
        </section>

        <section className="next-day-panel next-day-factors">
          <header><div><p className="eyebrow">BULL VS RISK</p><h3>主要多空因素</h3></div><span>当前形态</span></header>
          <div>
            <article>
              <h4><i>+</i> 看多因素</h4>
              {report.bullishFactors.length ? <ul>{report.bullishFactors.map((factor) => <li key={factor}>{factor}</li>)}</ul> : <p>当前没有达到阈值的明确看多规则。</p>}
            </article>
            <article>
              <h4><i>!</i> 风险因素</h4>
              {report.riskFactors.length ? <ul>{report.riskFactors.map((factor) => <li key={factor}>{factor}</li>)}</ul> : <p>当前未识别到显著的极端风险规则。</p>}
            </article>
          </div>
        </section>

        <section className="next-day-panel next-day-volume">
          <header><div><p className="eyebrow">VOLUME OUTLOOK</p><h3>{report.target.label}成交活跃度</h3></div><span>{report.volumePrediction.label}</span></header>
          <div className="volume-hero">
            <div><span>预计成交量（股）</span><strong>{compact(report.volumePrediction.expectedVolume)}</strong><small>20 日均量 {report.volumePrediction.expectedVolumeRatio20.toFixed(2)} 倍</small></div>
            <dl>
              <div><dt>{report.mode === "today" ? "目标日已观察量" : "最近已观察量"}</dt><dd>{compact(report.volumePrediction.currentVolume)} 股</dd></div>
              <div><dt>20 日平均</dt><dd>{compact(report.volumePrediction.averageVolume20)} 股</dd></div>
            </dl>
          </div>
          <div className="volume-probabilities">
            {volumes.map(row => <ProbabilityBar key={row.tone} {...row} />)}
          </div>
          <details className="prediction-calculation">
            <summary>各档取整后合计 {roundedTotal}%{roundedTotal !== 100 && "（有舍入差）"} · 查看原始比例</summary>
            {volumes.map(row => <p key={row.tone}>{row.label} {row.value * 100}%</p>)}
            <p>未取整合计 {percent(volumeTotal, 8)}。各档独立取整，仅影响显示，模型使用原始值。</p>
          </details>
        </section>

        <section className="next-day-panel next-day-distribution">
          <header><div><p className="eyebrow">ANALOG DISTRIBUTION</p><h3>相似日隔日收益分布</h3></div><span>{report.similarDays.count} 个样本</span></header>
          <div className="distribution-bars">
            {report.distribution.map((bucket) => (
              <div key={bucket.label}>
                <span>{bucket.label}</span>
                <i><b style={{ width: percent(bucket.probability) }} /></i>
                <strong>{percent(bucket.probability, 0)}</strong>
              </div>
            ))}
          </div>
        </section>

        <button className="next-day-evidence-toggle" type="button" aria-expanded={evidenceExpanded} aria-controls="next-day-evidence" onClick={() => setEvidenceExpanded((current) => !current)}>
          <span><strong>模型验证与相似日证据</strong></span>
          <em>{report.modelValidation.validationSamples} 个滚动样本 · {report.similarDays.count} 个相似日</em>
          <i aria-hidden="true">{evidenceExpanded ? "收起 ↑" : "按需展开 ↓"}</i>
        </button>

        {evidenceExpanded ? <section className="next-day-panel next-day-model" id="next-day-evidence">
          <header><div><p className="eyebrow">WALK-FORWARD CHECK</p><h3>模型有效性与动态权重</h3></div><span className={report.modelValidation.panelEnabled || report.modelValidation.mlEnabled ? "is-enabled" : "is-disabled"}>{report.modelValidation.panelEnabled ? "面板 ML 已启用" : report.modelValidation.mlEnabled ? "个股 ML 已启用" : "ML 已降级"}</span></header>
          <div className="model-metrics">
            <div><span>个股模型准确率</span><strong>{modelMetric(report.modelValidation.accuracy)}</strong></div>
            <div><span>滚动基准准确率</span><strong>{modelMetric(report.modelValidation.baselineAccuracy)}</strong></div>
            <div><span>ROC-AUC</span><strong>{report.modelValidation.auc == null ? "样本不足" : report.modelValidation.auc.toFixed(3)}</strong></div>
            <div><span>Precision</span><strong>{modelMetric(report.modelValidation.precision)}</strong></div>
            <div><span>Recall</span><strong>{modelMetric(report.modelValidation.recall)}</strong></div>
            <div><span>Brier Score</span><strong>{report.modelValidation.brierScore == null ? "样本不足" : report.modelValidation.brierScore.toFixed(3)}</strong></div>
            <div><span>基准 Brier</span><strong>{report.modelValidation.baselineBrierScore == null ? "样本不足" : report.modelValidation.baselineBrierScore.toFixed(3)}</strong></div>
            <div><span>Brier 改善</span><strong>{report.modelValidation.brierImprovement == null ? "样本不足" : signedNumber(report.modelValidation.brierImprovement, 3)}</strong></div>
            <div><span>较自然上涨率</span><strong>{signedNumber(report.modelValidation.probabilityLift * 100, 1)} 个百分点</strong></div>
            <div><span>自然上涨率</span><strong>{percent(report.modelValidation.baselineUpRate, 1)}</strong></div>
            <div><span>滚动样本</span><strong>{report.modelValidation.validationSamples}</strong></div>
            <div><span>面板验证 Accuracy</span><strong>{percent(report.modelValidation.panelValidationAccuracy, 1)}</strong></div>
            <div><span>面板验证 Brier</span><strong>{report.modelValidation.panelValidationBrierScore.toFixed(3)}</strong></div>
            <div><span>面板验证样本</span><strong>{report.modelValidation.panelValidationSamples}</strong></div>
            <div><span>市场状态 Logit 校准</span><strong>{signedNumber(report.modelValidation.regimeLogitAdjustment, 3)}</strong></div>
            <div><span>模型版本</span><strong>{report.modelValidation.version}</strong></div>
            <div><span>数据充分度</span><strong>{report.signal.dataSufficiency}%</strong></div>
          </div>
          <div className="model-weights" aria-label="组合模型权重">
            <WeightBar label="规则模型" value={report.weights.rule} tone="rule" />
            <WeightBar label="历史相似日" value={report.weights.analog} tone="analog" />
            <WeightBar label="个股 ML" value={report.weights.ml} tone="ml" />
            <WeightBar label="跨股票面板" value={report.weights.panel} tone="ml" />
          </div>
          <p>{report.modelValidation.reason}</p>
        </section> : null}
      </div>

      {evidenceExpanded ? <>
        <section className="next-day-similar-table">
        <header>
          <div><p className="eyebrow">NEAREST TRADING DAYS</p><h3>历史相似交易日</h3></div>
          <span>共 {report.similarDays.items.length} 个样本 · 点击日期定位到历史 K 线</span>
        </header>
        <div className={styles.analogEvidence}>
          <p><b>原始上涨率</b>　{similarDays.upCount}/{similarDays.count} = {percent(similarDays.rawUpRate, 2)}。次日收盘严格上涨才计入分子，平盘计入分母，归为未上涨。原始相似日胜率 95% 区间按未加权计数，用 Wilson 法计算，为 {percent(similarDays.rawUpRateInterval95[0], 2)}～{percent(similarDays.rawUpRateInterval95[1], 2)}。</p>
          <p><b>加权上涨率</b>　上涨行权重和 {upWeight.toFixed(8)} ÷ 全部权重和 {totalWeight.toFixed(8)} = {percent(similarDays.upRate, 2)}。权重为相似度 ×（0.65 + 0.35 × 时间衰减），按未取整值计算。</p>
          <p>可信度计算沿用参考范围 {percent(similarDays.upRateInterval95[0], 2)}～{percent(similarDays.upRateInterval95[1], 2)}。当加权上涨率落在原始区间外时，相应端点扩至该值。模型未估算加权上涨率的置信区间。</p>
        </div>
        <div className={`table-wrap ${styles.similarDays}`} role="region" aria-label="历史相似交易日明细" tabIndex={0}>
          <table>
            <thead><tr><th>日期</th><th>次日方向</th><th>权重</th><th>相似度</th><th>当日涨幅</th><th>次日开盘</th><th>次日收盘</th><th>次日最高</th><th>次日最低</th><th>次日量比</th></tr></thead>
            <tbody>
              {report.similarDays.items.map((item) => (
                <tr key={item.date}>
                  <td><button type="button" onClick={() => onInspectDate(item.date)}>{item.date}</button></td>
                  <td>{item.nextCloseReturn > 0 ? "上涨" : item.nextCloseReturn < 0 ? "下跌" : "平盘"}</td>
                  <td title={String(item.weight)}>{item.weight.toFixed(8)}</td>
                  <td>{percent(item.similarity, 0)}</td>
                  <ReturnCell value={item.currentReturn} />
                  <ReturnCell value={item.nextOpenReturn} />
                  <ReturnCell value={item.nextCloseReturn} />
                  <ReturnCell value={item.nextHighReturn} />
                  <ReturnCell value={item.nextLowReturn} />
                  <td>{item.nextVolumeRatio20.toFixed(2)}×</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        </section>

        <details className="next-day-method">
          <summary>查看命中规则、样本量与方法说明</summary>
          <div>
            <section>
              <h3>当前命中规则</h3>
              {report.activeRules.length ? (
                <div className="rule-table table-wrap" role="region" aria-label="当前命中规则明细" tabIndex={0}>
                  <table>
                    <thead><tr><th>规则</th><th>方向</th><th>样本数</th><th>可信度</th><th>历史上涨率</th><th>平均收益</th></tr></thead>
                    <tbody>{report.activeRules.map(rule => (
                      <tr key={rule.key}>
                        <td><strong>{rule.name}</strong><small>{rule.description}</small></td>
                        <td>{rule.tone === "bullish" ? "偏多" : rule.tone === "risk" ? "风险" : "中性"}</td>
                        <td>{rule.sampleSize}</td>
                        <td>{rule.sampleSize ? rule.confidence : "无样本"}</td>
                        <td>{rule.sampleSize ? percent(rule.upRate) : "—"}</td>
                        {rule.sampleSize ? <ReturnCell value={rule.averageReturn} /> : <td>—</td>}
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              ) : <p>当前没有命中预设强形态或风险形态，规则层回退到该股票自身隔日上涨基准。</p>}
            </section>
            <section>
              <h3>计算口径</h3>
              <ul>
                <li>“预测今日”会把今日 K 线完全移出输入；“预测明日”才合并今日截至当前的 OHLCV，盘中量能按交易进度投影。</li>
                <li>相似度使用标准化后的价格形态、波动率、ATR、量能、大盘趋势与个股相对强弱计算，并加入时间衰减。</li>
                <li>Logistic Regression 预测方向，Ridge Regression 辅助估计开盘、收盘、高低点与量比；规则胜率采用先验收缩避免小样本虚高。</li>
                <li>验证采用按时间顺序扩展训练集的 Walk Forward 方式；准确率、AUC 与 Brier 校准未共同优于基准时，ML 权重自动归零。</li>
                <li>新闻按发布时间、相关性和衰减权重计算，最多修正 ±5 个百分点；大盘因子直接进入相似日与 ML 特征。</li>
                <li>止盈位、风险位和最高/最低均是历史条件下的统计观察带，不是保证成交的价格边界。</li>
              </ul>
            </section>
          </div>
        </details>
      </> : null}

      <footer className="next-day-notice">{report.notice}</footer>
    </section>
  );
}

function PredictionRecomputeStatus() {
  return (
    <div className="next-day-recompute" role="status" aria-live="polite">
      <span className="loading-spinner" aria-hidden="true" />
      <span>正在按新参数重新计算预测，请稍候…</span>
    </div>
  );
}

function researchPosture(action: string): string {
  return ({
    "持有观察": "方向证据偏正向",
    "等待确认": "方向证据待确认",
    "分批止盈": "涨幅进入偏乐观区间",
    "收紧止损": "跌幅进入弱势尾部",
    "降低仓位": "风险证据偏高",
  } as Record<string, string>)[action] ?? "方向证据待确认";
}

function researchSummary(action: string): string {
  return ({
    "持有观察": "方向、收益期望与风险收益比暂时同向，仍需等待新的价格与量能证据验证。",
    "等待确认": "多模型尚未形成足够优势，当前更适合观察价格、量能或大盘方向是否继续确认。",
    "分批止盈": "当前涨幅已进入历史偏乐观区间，但延续概率与风险证据尚未同步确认。",
    "收紧止损": "当前跌幅落入历史弱势尾部，且统计修复概率偏低，下行证据需要优先核查。",
    "降低仓位": "个股风险项或系统性压力偏高，当前方向结论的可靠性受到限制。",
  } as Record<string, string>)[action] ?? "当前证据尚不足以形成稳定方向，需要继续观察。";
}

// Replacements within a minute can change both OHLCV and quote eligibility.
export default memo(NextDayPredictionCard);

function ModeSwitch({ mode, onChange, targets }: { targets: Record<PredictionMode, string>; mode: PredictionMode; onChange: (mode: PredictionMode) => void }) {
  return (
    <div className="next-day-mode-switch" role="group" aria-label="选择预测时点">
      <button type="button" className={mode === "today" ? "active" : ""} aria-pressed={mode === "today"} onClick={() => onChange("today")}>
        <strong>{targets.today}</strong><small>预测今日规则 · 目标日前收盘</small>
      </button>
      <button type="button" className={mode === "tomorrow" ? "active" : ""} aria-pressed={mode === "tomorrow"} onClick={() => onChange("tomorrow")}>
        <strong>{targets.tomorrow}</strong><small>预测明日规则 · 切片后首个交易日</small>
      </button>
    </div>
  );
}

function PredictionMetric({ label, value, tone, emphasized = false }: { label: string; value: string; tone?: number; emphasized?: boolean }) {
  return <div className={emphasized ? "is-emphasized" : ""}><span>{label}</span><strong className={tone == null ? "" : tone >= 0 ? "is-up" : "is-down"}>{value}</strong></div>;
}

function ProbabilityBar({ label, value, tone }: { label: string; value: number; tone: string }) {
  return <div title={`${label} ${value * 100}%`}><span>{label}</span><i><b className={`is-${tone}`} style={{ width: `${value * 100}%` }} /></i><strong>{percent(value, 0)}</strong></div>;
}

function WeightBar({ label, value, tone }: { label: string; value: number; tone: string }) {
  return <div><span>{label}</span><i><b className={`is-${tone}`} style={{ width: percent(value) }} /></i><strong>{percent(value, 0)}</strong></div>;
}

function ReturnCell({ value }: { value: number }) {
  return <td className={value >= 0 ? "is-up" : "is-down"}>{signedPercent(value)}</td>;
}

function percent(value: number, digits = 0): string {
  return `${(value * 100).toFixed(digits)}%`;
}

function signedPercent(value: number, digits = 2): string {
  return `${value >= 0 ? "+" : ""}${(value * 100).toFixed(digits)}%`;
}

function signedNumber(value: number, digits = 2): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}`;
}

function formatPrice(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "—";
  if (value < 1) return value < 0.0001 ? "<0.0001" : value.toFixed(4);
  return value >= 1000 ? value.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : value.toFixed(value >= 10 ? 2 : 3);
}

function compact(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 100_000_000) return `${(value / 100_000_000).toFixed(2)} 亿`;
  if (Math.abs(value) >= 10_000) return `${(value / 10_000).toFixed(1)} 万`;
  return Math.round(value).toLocaleString("zh-CN");
}
