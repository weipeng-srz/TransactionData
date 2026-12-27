# 代码与功能地图

本地图回答“功能在哪里、沿什么路径读、已有哪类回归测试”。行为约束与研究问题见 [功能研究地图](./feature-research-map.md) 和 [领域约束](./ai/domain-invariants.md)。持仓、行情、信号与选股入口按 2026-12-22 工作区源码核对。入口和用例均不代表线上可用性或策略有效性。

## 使用方式

1. 按下面的 F01–F13 找到目标功能，先读页面入口、领域模块、对应测试。
2. 用 GitNexus `query` 查执行流，`context` 查精确符号；同名符号带文件路径消歧。修改函数前按 [AGENTS.md](../AGENTS.md) 执行 `impact`。
3. 再按依赖补读 API 契约、账户同步或数据源模块；不必从大页面头到尾读完。
4. 改变路径、职责、接口或行为后，同步本地图和 [文档同步规则](./ai/documentation-maintenance.md) 中对应文档。

**路径约定**：下文 `app/`、`tests/`、`db/`、`worker/`、`scripts/` 均相对于 [`web/`](../web/)；`/api/...` 是 HTTP 路径，其实现位于 `web/app/api/<名称>/route.ts`。测试表列的是优先入口，不是覆盖率证明。

## 目录与职责

| 仓库路径 | 责任与阅读边界 |
| --- | --- |
| `web/app/page.tsx` | 首页、访客查询、个股工作区的状态与请求编排；含行情/财务/新闻并发加载、导出与动态面板加载。改局部功能先找相应回调和子组件。 |
| `web/app/layout.tsx`、`web/middleware.ts` | 全局 Provider、样式与元数据；请求级账户访问控制。 |
| `web/app/components/` | 图表、财务、组合、导航、认证等可复用面板；目录名不代表所有文件只负责展示。 |
| `web/app/features/` | `stock` 的模型挂载与笔记样式；`portfolio` 列表；`screener` 研究池/证据；`global-markets` 地图/概览；`review` 复盘编辑与策略库。 |
| `web/app/hooks/` | 工作区视图同步、打印生命周期、持仓收益观察记录。 |
| `web/app/lib/` | 同时含领域计算、解析器、浏览器状态和服务端数据客户端；先核对 imports，不能把整个目录当成纯浏览器库。 |
| `web/app/api/` | 请求方法/参数/大小校验、同域响应契约、上游访问与 D1 读写入口。 |
| `web/db/`、`web/drizzle/` | D1 连接、Drizzle schema、按序 SQL 迁移；字段变化必须同时考虑存量数据。 |
| `web/tests/` | Node `node:test` 回归；混合纯函数、模拟网络、受控组件执行、源码约束和构建产物检查。 |
| `web/scripts/`、`web/reports/` | 回测/训练/本地迁移脚本，以及带日期的实验报告；不是线上定时任务。 |
| `web/worker/`、`web/plugins/`、`web/vite.config.ts` | vinext / Vite / Cloudflare Worker 与托管集成。 |
| `docs/`、`.github/`、`Makefile` | 当前技术契约/历史记录、CI/协作模板、仓库级开发命令。 |

## 功能 → 实现 → 回归入口

| ID / 用户功能 | 页面与组件入口 | 领域逻辑、API 与依赖 | 优先查看的测试（`web/tests/`） |
| --- | --- | --- | --- |
| **F01 证券检索与导航** | `app/page.tsx` 的 `resolveStockQuery`；`components/GuestHome.tsx`、`SiteBanner.tsx`、`CommandPalette.tsx`；`hooks/useWorkspaceView.ts` | `lib/security.ts` 统一身份与 URL/存储键；`stockLookup.ts` / `usStockLookup.ts` → `/api/local-stock-lookup` / `/api/us-stock-lookup`；`workspaceNavigation.ts`、`financialNavigation.ts` 管理视图/锚点。 | `stock-lookup-route.test.mjs`、`us-stocks.test.mjs`、`workspace-navigation.test.mjs`、`information-architecture.test.mjs`、`mobile-banner-behavior.test.mjs`、`stock-page-lifecycle.test.mjs` |
| **F02 历史行情与 K 线** | `app/page.tsx`；`components/MarketChart.tsx`（日 K 悬浮明细含距今涨跌幅）、`KlineViewportControls.tsx`；`components/StockWorkspace.module.css` 管理行情工作区与技术卡片布局 | `/api/local-stock-data` → `lib/remoteMarket.ts`；`/api/us-stock-data` → `usStockMarket.ts`；`market.ts` 解析 CSV、聚合 K 线、计算指标；`chartInteraction.ts` / `klineViewport.ts` 交互；`browserCache.ts` 只读回退。 | `remote-market.test.mjs`、`market-parser.test.mjs`、`kline-viewport.test.mjs`、`kline-interactions.test.mjs`、`chart-interaction.test.mjs`、`daily-k-hover.test.mjs`；布局另做浏览器桌面/移动验收 |
| **F03 实时行情与成交下载** | `app/page.tsx` 实时轮询；`components/RealtimeTradingPanel.tsx` | `/api/realtime-market` → `lib/realtimeMarket.ts`；`/api/us-stock-realtime` → `usStockRealtime.ts`；`/api/local-stock-trades` → `dailyTrades.ts`；`cnTradingSession.ts`、`realtimeDailyCandle.ts`、`closedMarketDay.ts`、`realtimeSignals.ts` 管理时段、日线合并与盘中信号。 | `realtime-market.test.mjs`、`daily-trades-fetch.test.mjs`、`daily-trades.test.mjs`、`cn-trading-session.test.mjs`、`realtime-daily-candle.test.mjs`、`closed-market-day.test.mjs` |
| **F04 财务诊断** | `app/page.tsx`、`components/FinancialDashboard.tsx`、`FinancialChart.tsx` | `/api/local-stock-financials` → `lib/financials.ts` → `financialAnalysis.ts`。美股公司由 `/api/us-stock-financials` → `usStockFinancials.ts` 将 SEC 申报映射到共享分析类型。美股 ETF 单独分流，见下表。 | `financials.test.mjs`、`financial-analysis.test.mjs`、`us-stocks.test.mjs` |
| **F05 新闻与情绪** | `app/page.tsx` 的新闻加载/列表；组合新闻输入在 `components/PortfolioHome.tsx` | `/api/local-stock-news` → `lib/remoteNews.ts`；`/api/us-stock-news` → `usStockNews.ts`；`stockNewsFallback.ts` 为检索失败提供回退；`news.ts` 解析、去重、分类与汇总。 | `news-parser.test.mjs`、`us-stock-news.test.mjs`、`api-route-contracts.test.mjs` |
| **F06 自选与持仓组合** | `components/PortfolioHome.tsx`、`PortfolioWorkbenchSummary.tsx`；`features/portfolio/PortfolioStockList.tsx`、`HoldingSignals.tsx`、`HoldingSyncReceipt.tsx` | `lib/quoteEvidence.ts`、`features/portfolio/quoteSnapshot.ts`、`hooks/useHoldingsSync.ts`；`lib/watchlist.ts`、`holdings.ts` 管理身份、数量/成本、CSV 与汇总；`portfolioPresentation.ts`、`portfolioWorkbench.ts`、`portfolioPrediction.ts` 生成展示数据；`portfolioRealtimePoller.ts` 独立处理每个报价；通过 F13 保存。 | `watchlist.test.mjs`、`holdings.test.mjs`、`holdings-independence.test.mjs`、`portfolio-realtime-poller.test.mjs`、`portfolio-workbench.test.mjs`、`portfolio-stock-list.test.mjs`、`portfolio-score-popover.test.mjs`、`quote-signal-evidence.test.mjs` |
| **F07 持仓收益与风控** | `hooks/usePortfolioEarningsRecorder.ts`；`components/PortfolioEarnings.tsx`、`HoldingProfitCard.tsx`、`HoldingRiskSummary.tsx`；`MarketChart.tsx` 风险线 | `lib/portfolioEarnings.ts` 记录已观察日收益并按币种汇总；`holdingRisk.ts` 计算持仓成本/ATR/支撑压力参考；收益记录由组合生命周期驱动，通过 F13 保存。 | `portfolio-earnings.test.mjs`、`portfolio-earnings-recorder.test.mjs`、`holding-risk.test.mjs`、`portfolio-position-cleanup.test.mjs` |
| **F08 评分、信号与隔日统计** | `components/StockScoreCard.tsx`、`NextDayPredictionCard.tsx`、`SignalBacktestCard.tsx`、`AdvancedResearchPanel.tsx`；`features/stock/StockModelContent.tsx` 延迟挂载；`components/StockWorkspace.module.css` 管理模型面板单列布局 | `lib/signalEvidence.ts` → `components/SignalInspection.tsx`；`lib/stockScore.ts`、`market.ts`、`nextDayPrediction.ts`、`nextDayPanelModel.ts` / `nextDayPanelArtifact.json`、`research.ts`、`advancedResearch.ts`；同一预测入口也被组合页调用。 | `stock-score.test.mjs`、`bs-signal-v2.test.mjs`、`next-day-prediction.test.mjs`、`portfolio-prediction.test.mjs`、`research-tools.test.mjs`、`stock-model-lifecycle.test.mjs`；模型布局另做基础/专业视图浏览器验收 |
| **F09 研究记录、历史标注与导出** | `app/page.tsx` 的 `notes` 面板实际挂载 `features/review/StockReviewEntry.tsx`，界面名“交易复盘”；新建/编辑进入 `/review` 的 `ReviewEditor.tsx`。`page.tsx` 保留保存/恢复视图及导出回调；`hooks/useResearchPrint.ts` 打印。 | `StockReviewEntry` 按市场/证券读取共享复盘，展开“研究工具与历史记录”访问工具、旧标注及旧投资备忘录；历史数据由 `accountStorage` 读取。`components/ResearchDock.tsx` 与 `features/stock/ResearchNotes.module.css` 是保留的旧实现，当前页面未挂载；旧 `/api/research-state` 亦独立保留。 | `stock-review-entry.test.mjs` 验证当前挂载与历史读取；`review-editor.test.mjs`、`research-print.test.mjs`、`research-tools.test.mjs`、`research-state-route.test.mjs`、`research-state-concurrency.test.mjs`；`research-notes.test.mjs` 仅验证旧组件，不证明当前可见入口。 |
| **F10 智能选股** | `/screener` → `app/screener/page.tsx`；`features/screener/ResearchPoolView.tsx`、`StrategyEvidenceView.tsx` | `GET /api/screener?market=CN\|US` → `lib/screenerData.ts`；共享契约 `screenerTypes.ts`；页面筛选、研究池、预设和自选通过 F13 保存。 | `screener-data.test.mjs`、`screener-page.test.mjs`、`screener-security-filter.test.mjs`、`screener-views.test.mjs`、`screener-request-lifecycle.test.mjs`、`request-deadline.test.mjs` |
| **F11 全球市场** | `/global-markets` → `app/global-markets/page.tsx`；`features/global-markets/MarketOverview.tsx`、`MarketMap.tsx` | `GET /api/global-indexes` → `lib/globalIndexes.ts` / `usMarketIndexes.ts` → [场所日历](../web/app/lib/globalMarketCalendars.ts) / [中美交易日](../web/app/lib/equitySessions.ts)；`robinsonProjection.ts` 与 `web/public/world-map-robinson.svg` 支持地图；首页也消费全球指数。 | `global-indexes.test.mjs`、`fear-gauges.test.mjs`、`robinson-projection.test.mjs`、`global-layout.test.mjs` |
| **F12 交易复盘** | `/review` → `app/review/page.tsx` → `features/review/ReviewWorkspace.tsx`；`ReviewWorkspace.module.css` 管理与 banner 对齐的正文宽度及备份操作布局；同目录 `ReviewEditor.tsx`、`ReviewDialog.tsx`、`StrategyLibrary.tsx`、`StockReviewEntry.tsx` | `lib/tradingJournal.ts` 定义记录、规则、策略快照、解析/验证/合并；`features/review/reviewValidation.ts`、`useReviewQuotes.ts` 负责编辑边界与行情补充；草稿/历史通过 F13 保存。 | `trading-journal.test.mjs`、`review-workspace.test.mjs`、`review-editor.test.mjs`、`review-strategies.test.mjs`、`review-account-database.test.mjs`、`review-quotes.test.mjs`；布局验收见 [复盘专题](trading-review.md#验证) |
| **F13 账户与状态同步** | `/login`、`/register`、`/account`；`components/AuthProvider.tsx`、`AuthForm.tsx`、`AccountProfile.tsx`；`web/middleware.ts` | `lib/authClient.ts` / `authServer.ts` / `accessPolicy.ts` / `serverIdentity.ts`；`/api/auth/*`；`lib/accountStorage.ts` / `accountData.ts` → `/api/account-data` → `db/accountSchema.ts`；用户/会话在 `db/schema.ts`。 | `auth.test.mjs`、`auth-client.test.mjs`、`account-access-policy.test.mjs`、`account-data.test.mjs`、`review-account-database.test.mjs` |

## 行情、持仓与策略核验入口

- F01/F06/F07 [账户稽核与批量监控](../web/app/features/portfolio/PositionMonitor.tsx)及[样式](../web/app/features/portfolio/PositionMonitor.module.css)由 [PortfolioHome](../web/app/components/PortfolioHome.tsx) 挂载。追查成本或归档从 [readPositionBook](../web/app/lib/holdings.ts) → [useHoldingsSync](../web/app/hooks/useHoldingsSync.ts) → [差异预览](../web/app/features/portfolio/HoldingImportPreview.tsx) 开始。见[对账回归](../web/tests/holding-reconciliation.test.mjs)与[收益覆盖](../web/tests/portfolio-return-coverage.test.mjs)。
- F03/F08 [minuteDecision 与 minuteOutcome](../web/app/lib/minuteSignalContext.ts)供个股与[持仓证据](../web/app/features/portfolio/holdingRowEvidence.ts)共用。[时间线存储](../web/app/lib/holdingSignalStore.ts)按账户聚合未读，[时效统计](../web/app/lib/holdingSignalLatency.ts)按已加载样本核查首次确认。见[失效回归](../web/tests/minute-signal-context.test.mjs)和[筛选与导出](../web/tests/portfolio-investor.test.mjs)。
- F10 [选股评分](../web/app/lib/screenerData.ts)维护原始前高窗口，`CandidateEvidence` 在[选股页](../web/app/screener/page.tsx)展示触发与取价证据。见[价格窗口回归](../web/tests/screener-data.test.mjs)。

- F10 A 股与美股的 [RoundScan](../web/app/features/screener/RoundScan.tsx) 调度同轮补评，[scanRanking](../web/app/lib/scanRanking.ts) 负责待评队列、主板筛选和累计排名。[报价断点](../web/app/lib/screenerCheckpoint.ts)区分补页期限与评分期限。见[轮次回归](../web/tests/screener-rounds.test.mjs)。
- F06/F10 [工作台研究复核](../web/app/components/PortfolioWorkbenchSummary.tsx) → [预筛和分级](../web/app/lib/portfolioWorkbench.ts)，与选股共用[候选条件](../web/app/lib/screenerAssessment.ts)和 [useCandidateQuotes](../web/app/features/screener/useCandidateQuotes.ts) → [checkCandidate](../web/app/lib/candidateQuote.ts)。见[工作台回归](../web/tests/portfolio-workbench.test.mjs)。
- F06/F07 两个持仓编辑入口共用 [TradeFields](../web/app/components/TradeFields.tsx) 和 [holdingTrades](../web/app/lib/holdingTrades.ts)。[PriceMonitors](../web/app/features/portfolio/PriceMonitors.tsx) 管理两类观察价，[priceMonitor](../web/app/lib/priceMonitor.ts) 校验、去重并生成状态变化。
- F08 [useArchivedSignals](../web/app/features/portfolio/useArchivedSignals.ts) 按账户、证券和交易日读取分时证据。对应 [跨模块回归](../web/tests/round-and-trades.test.mjs) 与 [D1 时间线](../web/tests/holding-signal-timeline.test.mjs)。

从下表沿问题定位新增分支。交易时钟、可用证据与失败降级见[功能研究地图](feature-research-map.md)，文件、流式接口和账户字段见[数据格式](data-formats.md)。

| 功能与场景 | 界面、请求与计算 | 定向回归 |
| --- | --- | --- |
| F01/F03 个股顶部与登录回跳 | [工作区](../web/app/page.tsx) → [报价摘要](../web/app/components/StockWorkspaceHeader.tsx) / [扩展时段](../web/app/lib/usMinuteSession.ts) | [加载与回跳](../web/tests/stock-page-lifecycle.test.mjs) |
| F05/F08 报道与预测时点 | [美股多源检索](../web/app/lib/usStockNews.ts) → [归并与报道明细](../web/app/lib/news.ts) → [预测切片](../web/app/lib/predictionNews.ts) / [事件研究](../web/app/lib/research.ts) | [新闻](../web/tests/us-stock-news.test.mjs) / [回购](../web/tests/news-events.test.mjs) / [预测](../web/tests/next-day-prediction.test.mjs) |
| F06/F07 逐只重试与暂估 | [并发与超时](../web/app/features/portfolio/portfolioLoads.ts) → [覆盖率](../web/app/features/portfolio/portfolioFeedStatus.ts) / [价格与收益核验](../web/app/features/portfolio/reviewPrices.ts) → [收益日历](../web/app/lib/portfolioEarnings.ts) | [行情](../web/tests/portfolio-coverage.test.mjs) / [收益](../web/tests/portfolio-return-coverage.test.mjs) |
| F08 分钟回放反馈 | [时间线分页](../web/app/features/portfolio/useHoldingSignalTimeline.ts) → [读取、重试与样本](../web/app/features/portfolio/MinuteReplay.tsx) | [回放交互](../web/tests/minute-replay-ui.test.mjs) |
| F10 选股断流与证据 | [主扫描](../web/app/lib/screenerData.ts) → [服务端报价断点](../web/app/lib/screenerCheckpoint.ts) / [浏览器恢复](../web/app/features/screener/scanRecovery.ts) → [策略证据](../web/app/features/screener/StrategyEvidenceView.tsx) | [补页](../web/tests/screener-checkpoint.test.mjs) / [断流与快照](../web/tests/screener-request-lifecycle.test.mjs) |
| F02/F07 除息、拆合股 | [美股因子与日 K](../web/app/lib/usCorporateActions.ts) → [权益核验](../web/app/lib/corporateActions.ts) → [组合价格](../web/app/features/portfolio/reviewPrices.ts) / [价格说明](../web/app/components/PriceReviewNote.tsx) | [价格与盈亏](../web/tests/corporate-actions.test.mjs) |
| F06/F13 持仓差异、清仓转自选 | [导入预览](../web/app/features/portfolio/HoldingImportPreview.tsx)与[样式](../web/app/features/portfolio/HoldingImportPreview.module.css)由 `previewSelection` 初始化。[逐项对账与提交](../web/app/lib/holdingReconciliation.ts)后，`confirmCsvCoverage` 复查[持仓回执](../web/app/hooks/useHoldingsSync.ts)，[工作台](../web/app/components/PortfolioHome.tsx)显示服务器版本和匹配数。 | [两市场覆盖、逐项确认与冲突](../web/tests/holding-reconciliation.test.mjs) |
| F07 收益快照与本轮覆盖 | [observePortfolioEarnings](../web/app/lib/portfolioEarnings.ts) → [持仓版本与收益录制](../web/app/hooks/usePortfolioEarningsRecorder.ts) → [逐日快照详情](../web/app/components/PortfolioEarnings.tsx)及[样式](../web/app/components/PortfolioEarnings.module.css) | [保留与失效](../web/tests/portfolio-earnings.test.mjs)、[回执与重算](../web/tests/portfolio-earnings-recorder.test.mjs) |
| F03/F06 共用报价 | [实时行情](../web/app/lib/realtimeFeed.ts)向个股工作区和[持仓轮询](../web/app/lib/portfolioRealtimePoller.ts)提供同证券快照。[分钟检查](../web/app/lib/minuteQuality.ts)识别缺口、延迟和倒退，[持仓快照](../web/app/features/portfolio/quoteSnapshot.ts)的 `currentMinuteSignals` 隔离过期信号 | [共享与过期](../web/tests/realtime-feed.test.mjs)、[轮询](../web/tests/portfolio-realtime-poller.test.mjs) |
| F03 沪深尾盘分钟 | [分钟区间与竞价汇总](../web/app/lib/cnTradingSession.ts)的 `cnMinuteBarWindow`、`describeCnMinuteBar`、`cnClosingAuction` → [分时面板](../web/app/components/RealtimeTradingPanel.tsx) | [分钟边界](../web/tests/cn-trading-session.test.mjs)、[竞价卡渲染](../web/tests/realtime-chart-presentation.test.mjs) |
| F02/F07 收盘核验 | [交易日历](../web/app/lib/equitySessions.ts) → [收盘与重试](../web/app/lib/dailyCloseReview.ts) → [原始日 K 证据](../web/app/lib/holdingDailyLevels.ts) | [定稿与提前收盘](../web/tests/daily-close-review.test.mjs) |
| F02/F06/F07 同日收盘证据 | [成对保留与失效](../web/app/lib/closeContinuity.ts) → [组合原始证据](../web/app/features/portfolio/portfolioClose.ts) → [估值及当日盈亏](../web/app/features/portfolio/reviewPrices.ts)、[覆盖和重试](../web/app/features/portfolio/portfolioFeedStatus.ts) | [轮询失败、更正与换日](../web/tests/close-continuity.test.mjs) |
| F02/F06/F07 美股收盘分级 | [来源精度](../web/app/lib/usStockMarket.ts) → [日 K 上下文](../web/app/lib/market.ts) → [交易所记录和价格比对](../web/app/lib/usCloseEvidence.ts) → [收盘复核](../web/app/lib/dailyCloseReview.ts) → [组合估值](../web/app/features/portfolio/reviewPrices.ts)、[个股工作区](../web/app/page.tsx) | [精度、异价与冲突](../web/tests/us-close-evidence.test.mjs)、[页面刷新](../web/tests/stock-page-lifecycle.test.mjs) |
| F01/F07 快速筛选、返回定位 | [关键位排除原因](../web/app/features/portfolio/holdingRowEvidence.ts)、[工作台位置](../web/app/lib/workspaceNavigation.ts)、[持仓列表](../web/app/features/portfolio/PortfolioStockList.tsx) | [排除计数与返回](../web/tests/holding-filter-navigation.test.mjs) |
| F08 信号范围、时效和撤回 | [账户、当日及筛选计数](../web/app/lib/holdingSignalStore.ts) → [持仓时间线](../web/app/features/portfolio/HoldingSignals.tsx) → [已加载分类](../web/app/lib/holdingSignalTimeline.ts) / [送达与延迟](../web/app/lib/holdingSignalLatency.ts) / [CSV](../web/app/features/portfolio/holdingSignalCsv.ts) | [跨页计数、迟到与覆盖](../web/tests/holding-signal-timeline.test.mjs)、[分钟时钟](../web/tests/minute-evidence-clock.test.mjs) |
| F08 分钟成交回放 | [回放入口](../web/app/features/portfolio/MinuteReplay.tsx)与[样式](../web/app/features/portfolio/MinuteReplay.module.css) → [事件、盘口与成交](../web/app/lib/minuteReplay.ts) | [同批、撤回与成交限制](../web/tests/minute-replay.test.mjs) |
| F07/F08 分钟分型与失效 | [触发时点复核](../web/app/lib/minuteSignalContext.ts) → [个股与持仓共用的信号明细](../web/app/components/SignalInspection.tsx) | [多周期、风险与机会](../web/tests/minute-signal-context.test.mjs) |
| F08 B3–B5 分组 | [日线分组与滚动统计](../web/app/lib/signalPerformance.ts)、[分钟样本](../web/app/lib/minuteSignalPerformance.ts) → [分钟统计](../web/app/features/portfolio/MinuteReplayStats.tsx) / [日线回测卡](../web/app/components/SignalBacktestCard.tsx) → [共用表](../web/app/components/SignalPerformanceTable.tsx)与[样式](../web/app/components/SignalPerformanceTable.module.css) | [样本及样本外验证](../web/tests/signal-performance.test.mjs) |
| F03 L1 与交易时段 | [分时面板](../web/app/components/RealtimeTradingPanel.tsx) → [成交明细](../web/app/lib/dailyTrades.ts) → [解析与分窗](../web/app/lib/levelOneFlow.ts) → [差额与覆盖](../web/app/components/LevelOneFlow.tsx)及[样式](../web/app/components/LevelOneFlow.module.css) | [切片与时段](../web/tests/level-one-flow.test.mjs) |
| F03/F07 同刻量能、换手与披露 | [个股面板](../web/app/components/StockFlowEvidence.tsx)与[样式](../web/app/components/StockFlowEvidence.module.css) → [量能请求](../web/app/features/portfolio/useHoldingTurnover.ts) / [同刻指标](../web/app/features/portfolio/HoldingTurnoverMetric.tsx) / [披露 API](../web/app/api/stock-disclosures/route.ts) → [龙虎榜与股通](../web/app/lib/stockDisclosures.ts) | [量能口径](../web/tests/holding-turnover.test.mjs)、[重试与跨日](../web/tests/holding-turnover-lifecycle.test.mjs)、[披露边界](../web/tests/stock-disclosures.test.mjs) |
| F10 扫描与跟踪阶段 | [选股路由](../web/app/api/screener/route.ts) → [预筛、批次与进度流](../web/app/lib/screenerScan.ts) → [采集说明](../web/app/features/screener/ScanDetails.tsx) / [状态和过滤](../web/app/lib/screenerAssessment.ts) | [扫描诊断](../web/tests/screener-scan.test.mjs) |
| F10/F13 板块与公告、次日跟踪 | [交叉验证](../web/app/features/screener/CandidateValidation.tsx)与[样式](../web/app/features/screener/CandidateValidation.module.css) → [证据采集](../web/app/lib/candidateEvidence.ts) → [排序和留存](../web/app/lib/candidateValidation.ts) | [排序、留存与次日核验](../web/tests/candidate-validation.test.mjs) |
| F03/F08 美股分钟及扩展时段 | [美股实时路由](../web/app/api/us-stock-realtime/route.ts) → [分钟源与缓存](../web/app/lib/usMinuteMarket.ts) / [时段与有效性](../web/app/lib/usMinuteSession.ts) → [缺口、零成交与轮询](../web/app/lib/minuteQuality.ts) → [常规盘信号](../web/app/lib/signalEvidence.ts) / [分时段报价和 ETF 信息](../web/app/components/USSessionQuotes.tsx) | [分钟与时段](../web/tests/us-minute-market.test.mjs)、[分钟时钟](../web/tests/minute-evidence-clock.test.mjs) |
| F04 美股 ETF | [基金识别与档案](../web/app/lib/usFundProfiles.ts) → [财务页基金面板](../web/app/components/USFundPanel.tsx) → [美股财务路由](../web/app/api/us-stock-financials/route.ts) → [发行人净值](../web/app/lib/usFundNav.ts) | [档案与净值](../web/tests/us-fund-profiles.test.mjs)、[个股请求](../web/tests/stock-page-lifecycle.test.mjs) |
| F05/F08 事件去重 | [新闻解析与事件归并](../web/app/lib/news.ts)的 `announcementKeys`、`repurchaseKeys` 供[来源与进展](../web/app/lib/newsEvents.ts)复用。[公告原文](../web/app/lib/holdingAnnouncements.ts)按文件核时。[隔日预测](../web/app/lib/nextDayPrediction.ts)按[截点](../web/app/lib/predictionNews.ts)重算归并与权重 | [事件边界](../web/tests/news-events.test.mjs)、[预测权重](../web/tests/next-day-prediction.test.mjs) |
| F01/F13 多窗口 | [最近浏览合并](../web/app/lib/recentStocks.ts) / [收益重算](../web/app/hooks/usePortfolioEarningsRecorder.ts) → [版本核对和写入队列](../web/app/lib/accountStorage.ts) | [独立客户端](../web/tests/account-data.test.mjs)、[收益](../web/tests/portfolio-earnings-recorder.test.mjs)、[查询恢复](../web/tests/stock-page-lifecycle.test.mjs) |

## 投资者场景增量入口

以下路径相对 `web/`。编号和验收样本见[需求](investor-requirements.md)及[验收](investor-acceptance.md)。

| 范围 | 实现 | 回归 |
| --- | --- | --- |
| 搜索、导航、财务 | [SiteBanner](../web/app/components/SiteBanner.tsx)、[交易所目录](../web/app/lib/usExchangeDirectory.ts)、[WorkspaceTabs](../web/app/components/WorkspaceTabs.tsx)、[财务比较和原值](../web/app/lib/financialComparison.ts) | [个股边界](../web/tests/investor-stock.test.mjs)、`mobile-banner-behavior.test.mjs` |
| 个股视图与模型 | [日期和时效](../web/app/lib/researchWindows.ts)、[参数和信号差集](../web/app/lib/studyView.ts)、[分享预览](../web/app/components/StudyShare.tsx)、[主题样式](../web/app/components/research-tools.css) | `stock-page-lifecycle.test.mjs`、`next-day-prediction.test.mjs`、`investor-stock.test.mjs` |
| 自选与持仓 | [预览与容量](../web/app/features/portfolio/HoldingImportPreview.tsx)、[账户撤销](../web/app/hooks/useHoldingsSync.ts)、[多窗口收益](../web/app/hooks/usePortfolioEarningsRecorder.ts) | [组合回归](../web/tests/portfolio-investor.test.mjs)、`portfolio-earnings-recorder.test.mjs` |
| 选股和全球市场 | [条件与筛选](../web/app/lib/screenerAssessment.ts)、[场景输入](../web/app/features/screener/RiskScenario.tsx)、[代理与时段](../web/app/lib/usMarketIndexes.ts) | [市场回归](../web/tests/investor-markets.test.mjs) |
| 复盘和账户 | [到期动作](../web/app/features/review/ReviewFollowUp.tsx)、[洞察](../web/app/features/review/ReviewInsights.tsx)、[焦点核对](../web/app/features/review/useJournalCheck.ts)、[差异](../web/app/lib/accountComparison.ts)、[同步控件](../web/app/components/AccountSync.tsx) | `review-workspace.test.mjs`、`review-account-database.test.mjs`、`trading-journal.test.mjs` |

## 五条关键调用链

### 个股查询与数据隔离（F01–F05）

```text
app/page.tsx: resolveStockQuery
  → CN/US 身份与端点选择
  → 并发加载历史行情 CSV / 新闻 CSV / 公司财务 JSON（识别为美股 ETF 时跳过公司财务）
      → API 路由参数校验 → 对应 lib 服务端客户端 → 公开上游
      → parseMarketCsv / parseNewsCsv / FinancialDataset
  → requestDeadline 统一 15 秒预算（识别/响应体/缓存读取）；各面板独立更新，可重试错误态
  → requestVersion 与 AbortController 阻止旧查询回写；初始 effect 支持开发模式重放
  → 个股与组合通过 realtimeFeed 复用同页行情，独立加载 L1 和日 K
  → reviewDailyClose 核对原始日 K 和独立常规收盘报价，dailyRefreshDue 判断重取
```

`remoteMarket.ts: fetchRemoteMarketCsv` 调用日 K、复权因子、市场概要和名称解析，再输出代理 CSV。`market.ts: aggregateCandles` 是行情转换为图表/研究输入的重要边界。协议细节查 [数据契约](./data-formats.md)。

持仓通过 [cachedDailyHistory.ts](../web/app/features/portfolio/cachedDailyHistory.ts) 读取同一证券的个股详情与持仓公开日 K 缓存。[holdingDailyLevels.ts](../web/app/lib/holdingDailyLevels.ts) 和 [equitySessions.ts](../web/app/lib/equitySessions.ts) 提供交易日、价格口径和收盘交叉核验，[HoldingDailyLevels.tsx](../web/app/features/portfolio/HoldingDailyLevels.tsx) 同时显示关键位和量能。[portfolioFeedStatus.ts](../web/app/features/portfolio/portfolioFeedStatus.ts) 独立描述三种行情状态，[holdingRowEvidence.ts](../web/app/features/portfolio/holdingRowEvidence.ts) 共用关键位证据来筛选。参见 `holding-daily-levels.test.mjs` 与 `portfolio-feed-status.test.mjs`。

### 登录、加载与个人数据保存（F13，影响 F06/F07/F09/F10/F12）

```text
layout.tsx → AuthProvider → GET /api/auth/me
  → hydrateAccountStorage(userId) → GET /api/account-data
  → 账户数据就绪后挂载个人界面
  → accountStorage.setItem → 待写队列 → PUT /api/account-data
  → 校验会话用户、数据键、revision、mutationId → D1 account_data
```

`accountStorage` 是页面内存接口，不是 `localStorage`；持久化由服务器负责。数据库主键是 `(user_key, key)`。持仓页和个股编辑共用 `useHoldingsSync`，回执来自服务器确认版本。窗口重新激活或手动核对时只读刷新持仓键。手工写入遇到旧版本保留冲突，同一 mutation 可幂等重试。仅最近浏览和收益记录可重读后按新版重算。不要从历史名称 `holdings-local-only.test.mjs` 推断当前持仓仅在本地。

### 组合报价、收益观察与风险参考（F06/F07）

```text
PortfolioHome → watchlist + holdings → 历史报价/新闻/模型输入
  → createPortfolioRealtimePoller.refresh → realtimeFeed → quoteSnapshot / quoteEvidence
  → reviewPortfolioPrices → 逐只报价、权益事件与分市场交易日盈亏
  → realtimeSignals / signalEvidence → HoldingSignals / SignalInspection
  → usePortfolioEarningsRecorder → recordPortfolioEarnings → accountStorage
  → PortfolioEarnings 展示日/月记录
个股持仓 + K 线 → buildHoldingRiskPlan → 风险摘要 + 图表参考线
```

收益观察由工作区拥有，打开收益日历不是开始记录的条件。组合页面、个股图表、复盘记录是不同领域：不要把修改复盘记录当成自动修改持仓。

持仓 [PortfolioHome.tsx](../web/app/components/PortfolioHome.tsx) 将 K 线观测交给 [holdingSignalTimeline.ts](../web/app/lib/holdingSignalTimeline.ts)，经 [持仓信号 API](../web/app/api/holding-signals/route.ts) 和 [holdingSignalStore.ts](../web/app/lib/holdingSignalStore.ts) 写入 D1。[HoldingSignals.tsx](../web/app/features/portfolio/HoldingSignals.tsx) 读取分页和采集证据，使用 [holdingSignalCsv.ts](../web/app/features/portfolio/holdingSignalCsv.ts) 导出同一范围。

持仓辅助数据按需加载。[HoldingTurnoverComparison.tsx](../web/app/features/portfolio/HoldingTurnoverComparison.tsx) 使用 [同刻量能 API](../web/app/api/holding-turnover/route.ts)、[holdingTurnoverSource.ts](../web/app/lib/holdingTurnoverSource.ts) 和 [holdingTurnover.ts](../web/app/lib/holdingTurnover.ts)。[AnnouncementAlignment.tsx](../web/app/features/portfolio/AnnouncementAlignment.tsx) 使用 [公告 API](../web/app/api/holding-announcements/route.ts)、[cninfoAnnouncements.ts](../web/app/lib/cninfoAnnouncements.ts) 和 [holdingAnnouncements.ts](../web/app/lib/holdingAnnouncements.ts)。

### 模型、评分与回测（F08）

个股与持仓的末根日 K 由 [dailyCloseReview.ts](../web/app/lib/dailyCloseReview.ts) 对照独立报价核验。基准和选股研究另查 [dailyFinality.ts](../web/app/lib/dailyFinality.ts)。[market.ts](../web/app/lib/market.ts) 的 `calculateIndicators` 保留原版本，V3 调 [signalGuideV3.ts](../web/app/lib/signalGuideV3.ts)。[research.ts](../web/app/lib/research.ts) 的 `backtestGuideSignals` 截取已完成前缀，[SignalBacktestCard](../web/app/components/SignalBacktestCard.tsx) 展示规则版本、截止日和分类表现。回归见 [bs-signal-v3.test.mjs](../web/tests/bs-signal-v3.test.mjs)，横向验证见 [validate-bs-daily.mjs](../web/scripts/validate-bs-daily.mjs)。

```text
K 线 + 指标 + 财务/新闻/基准 → buildStockScore
K 线 + 市场/新闻时点 + 实时快照 → buildNextDayPrediction
  → preparePredictionInput / predictNextDayPanelProbability → 统计结果与验证状态
定稿日 K + guidePoints → backtestGuideSignals → SignalBacktestCard
分钟信号变更与送达时间 → replayEvents + 本地盘口 → replayMinutes → MinuteReplay
日 K / 分钟价格路径 → signalPerformance / minuteSignalPerformance → SignalPerformanceTable
风险/因子/事件计算 → AdvancedResearchPanel
```

`buildNextDayPrediction` 同时服务 `NextDayPredictionCard` 与 `PortfolioHome`；不能只验证个股卡片。实验重跑入口见 `scripts/backtest-next-day-prediction.mjs`、`train-next-day-panel-model.mjs`、`backtest-bs-portfolio.mjs`；执行条件见 [验证指南](./ai/verification.md)。

### 复盘编辑与持久化（F12/F13）

```text
ReviewWorkspace → readJournal(accountStorage) → 记录/策略/规则视图
  → ReviewEditor + reviewValidation → validateReviewEntry
  → saveJournal / 草稿键 → accountStorage → account-data API
  → API 再次 parseJournal 校验 → D1
备份 JSON → parseJournal / mergeJournal → 用户确认的导入结果
```

编辑草稿、已保存记录和历史规则快照分别处理；同页编辑冲突与数据库 revision 冲突也分别处理。详细行为见 [交易复盘说明](./trading-review.md)。

## 横切基础设施与易遗漏入口

| 任务 | 优先入口 | 回归关注 |
| --- | --- | --- |
| 行情对比与列表定位 | [个股行情](../web/app/components/StockWorkspaceHeader.tsx)和[八维评分布局](../web/app/apple-refinement.css)、[工作台](../web/app/components/PortfolioHome.tsx)、[候选结果](../web/app/screener/page.tsx)、[市场概览](../web/app/features/global-markets/MarketOverview.tsx)与[涨跌图样式](../web/app/features/global-markets/GlobalWorkspace.module.css)、[复盘记录](../web/app/features/review/ReviewWorkspace.tsx) | [评分与持仓弹窗](../web/tests/card-control-layout.test.mjs)、[选股结果](../web/tests/screener-request-lifecycle.test.mjs)、[现货涨跌榜](../web/tests/global-layout.test.mjs)、[复盘筛选](../web/tests/review-workspace.test.mjs) |
| 桌面首屏、吸顶切页与登录回跳 | [访客首页](../web/app/components/GuestHome.tsx) → [全站导航](../web/app/components/SiteBanner.tsx) → [个股页](../web/app/page.tsx)与[正文布局](../web/app/components/StockWorkspace.module.css)。[共享页签](../web/app/components/WorkspaceTabs.tsx)按面板 ID 定位，登录与个人中心共用 [Auth.module.css](../web/app/components/Auth.module.css) | [桌面切页和窄屏回归](../web/tests/desktop-workspace.test.mjs)、[导航几何](../web/tests/site-banner-layout.test.mjs)、[个股加载与回跳](../web/tests/stock-page-lifecycle.test.mjs)、[列表操作](../web/tests/portfolio-stock-list.test.mjs)。另按[桌面验收步骤](ai/verification.md#桌面布局与交互)测真实尺寸和焦点。 |
| 基础/专业视图、导航状态 | `lib/viewMode.ts`、`hooks/useWorkspaceView.ts`、`components/WorkspaceTabs.tsx`、`WorkspaceTabs.module.css`、`WorkspaceTabIcon.tsx`、`useWorkspaceTabIndicator.ts`、`StockWorkspaceHeader.tsx` | `workspace-navigation.test.mjs`、`workspace-tab-indicator.test.mjs`、`information-architecture.test.mjs`；共享子导航分别适配日夜模式，滑块中断时保留速度，减少动态效果时直接定位；隐藏面板保持挂载，恢复显示和尺寸变化后重新测量。 |
| 主题与全站样式 | `app/layout.tsx`；`components/AppearanceProvider.tsx`、`ThemeIconSync.tsx`；`lib/appearance.ts`；`app/globals.css`、`apple.css`、`apple-refinement.css`、`experience.css`、`mobile.css`；组合通知在 `components/PortfolioHome.module.css` 的 `.toast` | `appearance-continuity.test.mjs`、`mobile-layout.test.mjs`、`ux-release-guardrails.test.mjs`；同时检查 CSS Modules 与全局覆盖；`mobile.css` 及各模块新增手机规则限于 820px 以下。`lib/mobileNavigation.ts` 提供 banner 96/24px 滚动滞回，`SiteBanner` 接收 `trendsight:open-search` 事件，子导航使用 `--mobile-banner-offset`。产品清单/验收入口见 [手机体验说明](mobile-ux-product-spec.md)。通知背景使用 `--portfolio-surface-solid`、正文使用 `--portfolio-text`，不得用文字色覆盖背景；验证日夜两种主题与关闭按钮可读性。 |
| 缓存/失败回退 | `lib/requestDeadline.ts`、`lib/browserCache.ts`、`app/page.tsx` 请求分支、各服务端客户端 | `request-deadline.test.mjs`、`stock-page-lifecycle.test.mjs`、`screener-request-lifecycle.test.mjs`；覆盖忽略取消的 fetch/响应体、重试和旧结果隔离。缓存命中、网络异常、整体超时、取消与 HTTP 错误分开处理；旧数据必须保留身份和来源提示。 |
| 匿名聚合遥测 | `lib/telemetry.ts` → `app/api/telemetry/route.ts` → `db/schema.ts: telemetryDaily` | `account-access-policy.test.mjs`、`api-route-contracts.test.mjs`、`rendered-html.test.mjs`；允许访客，只接收白名单事件聚合，不扩展成个人研究内容采集。 |
| 旧研究状态兼容 | `app/api/research-state/route.ts`、`db/schema.ts: researchStates` | `research-state-route.test.mjs`、`research-state-concurrency.test.mjs`、`holdings-local-only.test.mjs`；不与账户数据主通道混写。 |
| 构建与本地 D1 | `web/package.json`、`web/vite.config.ts`、`web/worker/index.ts`、`web/scripts/migrate-local-d1.mjs`、`Makefile` | `pnpm test` 先构建；单测按 [验证指南](./ai/verification.md) 区分是否依赖产物。 |

## 本地图的维护边界

- 功能 ID 保持稳定；移动代码时更新路径与调用链，不因展示名称变化随意重新编号。
- 新增页面、API、存储键或跨功能依赖时，在对应行补充入口和验证路径；新增业务口径写入 [功能研究地图](./feature-research-map.md) 与 [领域约束](./ai/domain-invariants.md)。
- `docs/` 和 `web/reports/` 下带日期的验证报告是历史证据，不能覆盖本地图中的当前实现；冲突时重新读源码并记录核验日期。
