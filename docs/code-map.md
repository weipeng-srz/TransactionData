# 代码与功能地图

按 F01–F13 定位页面、服务端接口、计算模块和回归测试。下列入口按 2026-12-29 工作区源码核对。业务口径与排查步骤见[功能研究地图](./feature-research-map.md)和[领域约束](./ai/domain-invariants.md)。线上可用性与策略效果需要独立验证。

## 使用方式

参照[十角色需求与验收标准](isolated-optimization-prd-2026-12-31.md)中的 R01–R56 及 D01–D02 定位本轮改动。

1. 按下面的 F01–F13 找到目标功能，先读页面入口、领域模块、对应测试。
2. 用 GitNexus `query` 查执行流，`context` 查精确符号；同名符号带文件路径消歧。修改函数前按 [AGENTS.md](../AGENTS.md) 执行 `impact`。
3. 再按依赖补读 API 契约、账户同步或数据源模块；不必从大页面头到尾读完。
4. 改变路径、职责、接口或行为后，同步本地图和 [文档同步规则](./ai/documentation-maintenance.md) 中对应文档。

下文的 `app/`、`tests/`、`db/`、`worker/`、`scripts/` 均相对于 [`web/`](../web/)。`/api/...` 是 HTTP 路径，其实现位于 `web/app/api/<名称>/route.ts`。开发环境见 [Web README](../web/README.md)，各用例运行条件见[验证指南](./ai/verification.md)。

## 十角色优化入口

| 功能与证据 | 核心实现 | 回归用例 |
| --- | --- | --- |
| F01 / F11 搜索、页签、全球快照 | [搜索候选与加入自选](../web/app/components/SiteBanner.tsx)、[页签焦点](../web/app/components/useWorkspaceTabIndicator.ts)、[全球页](../web/app/global-markets/page.tsx)、[卡片异常隔离](../web/app/features/global-markets/MarketCardBoundary.tsx) | [全站检索](../web/tests/mobile-banner-behavior.test.mjs)、[全球页](../web/tests/global-market-view.test.mjs) |
| F02 / F03 日 K、分钟、导出与复核 | [刻度和信号聚合](../web/app/lib/chartPresentation.ts)、[窗口与指标导出](../web/app/lib/chartExport.ts)、[成交量差额](../web/app/lib/volumeAudit.ts)与[复核界面](../web/app/components/VolumeAudit.tsx)及[样式](../web/app/components/VolumeAudit.module.css)、[成交透视](../web/app/trade-pivot/page.tsx) | [K 线展示与导出](../web/tests/kline-chart-options.test.mjs)、[股数复算](../web/tests/volume-audit.test.mjs)、[透视](../web/tests/trade-pivot.test.mjs) |
| F04 / F09 财务与分享 | [收入来源与分季](../web/app/lib/financialAnalysis.ts)、[财报面板](../web/app/components/FinancialDashboard.tsx)、[分享](../web/app/components/StudyShare.tsx)与[公开图片字段](../web/app/lib/studyImage.ts) | [财务组件](../web/tests/financial-dashboard.test.mjs)、[分享图片](../web/tests/study-image.test.mjs) |
| F05 / F08 新闻、评分和相似日 | [新闻展示分类](../web/app/lib/newsEvents.ts)、[模型证据](../web/app/lib/nextDayPrediction.ts)、[评分基线](../web/app/components/ScoreComparison.tsx)与[对照样式](../web/app/components/ScoreComparison.module.css) | [证据复算](../web/tests/model-evidence-details.test.mjs) |
| F06 / F07 持仓与归因 | [首次录入选择器](../web/app/features/portfolio/HoldingStockPicker.tsx)与[样式](../web/app/features/portfolio/HoldingStockPicker.module.css)、[输入规则](../web/app/lib/holdingInputs.ts)、[持仓预览](../web/app/features/portfolio/HoldingImportPreview.tsx)、[按日贡献](../web/app/lib/holdingTrades.ts) | [余额对账](../web/tests/holding-reconciliation.test.mjs)、[收益归因](../web/tests/portfolio-earnings.test.mjs) |
| F10 筛选与排名 | [页面状态和返回位置](../web/app/screener/page.tsx)、[补评](../web/app/features/screener/RoundScan.tsx) | [取消、撤销与恢复](../web/tests/screener-request-lifecycle.test.mjs) |
| F12 / F13 复盘与同步 | [复盘版本及有效样本](../web/app/lib/tradingJournal.ts)、[导入计划及撤回](../web/app/lib/journalImport.ts)、[备份来源](../web/app/lib/backupFiles.ts)、[网络恢复](../web/app/lib/networkRecovery.ts) | [复盘界面](../web/tests/review-workspace.test.mjs)、[降级与恢复](../web/tests/offline-recovery.test.mjs) |
| 跨功能 | [原建议映射](isolated-optimization-prd-2026-12-31.md)、[运行方法](ai/verification.md#十角色回归) | [数据集成](../web/tests/isolated-audit-data.test.mjs)、[离线浏览器](../web/e2e/isolated-audit.spec.mjs) |

## 跨页面与 API 核对

| 任务 | 实现和验证 |
| --- | --- |
| 查 8 个页面、29 个应用 API、5 个本机服务路径 | [接口矩阵](../web/tests/api-endpoint-matrix.test.mjs)、[应用路由](../web/app/api)、[Worker](../web/worker/index.ts)、[服务路径清单](../web/worker/monitorRoutes.ts)、[监控接口](../web/app/lib/monitorService.ts) |
| 离线浏览器回归 | [六条工作流](../web/e2e/workbench.spec.mjs)、[固定响应](../web/e2e/fixtures.mjs)、[本地 Worker 与临时 D1](../web/e2e/worker.mjs)、[Playwright 配置](../web/e2e/playwright.config.mjs)、[执行说明](ai/verification.md#离线浏览器回归) |
| 8 个路由的桌面与触控布局 | [控件尺寸与面板规则](architecture.md#控件与面板布局)、[全局样式](../web/app/apple-refinement.css)、[顶栏](../web/app/components/SiteBanner.module.css)、[下拉](../web/app/components/AppSelect.module.css)、[分段切换](../web/app/components/ViewModeSwitch.module.css) → [控件与卡片对齐回归](../web/e2e/control-layout.spec.mjs)、[运行方法](ai/verification.md#桌面布局与交互) |
| 请求限制、非 UTF-8 输入、重复参数、读取超时 | [requestBody.ts](../web/app/lib/requestBody.ts) → [boundedText.ts](../web/app/lib/boundedText.ts) 和 [requestDeadline.ts](../web/app/lib/requestDeadline.ts) → [输入回归](../web/tests/api-request-integrity.test.mjs) |
| 上游来源、降级和复用 | [数据来源](data-sources.md)、[沪深适配器回归](../web/tests/cn-provider-integrity.test.mjs)、[美股适配器回归](../web/tests/us-provider-integrity.test.mjs)、[财报回归](../web/tests/financial-integrity.test.mjs) |
| 两市行情异常与恢复 | [Worker 复用](../web/app/lib/marketSnapshotCache.ts)、[美股分钟归档](../web/app/lib/usMinuteArchive.ts) → [上游超时与恢复](../web/tests/market-upstream-resilience.test.mjs)。[共享行情](../web/app/lib/realtimeFeed.ts) → [分钟隔离和缓存淘汰](../web/tests/realtime-resilience.test.mjs)。[个股页](../web/app/page.tsx) → [分支重试与收盘复核](../web/tests/stock-page-lifecycle.test.mjs) |
| 导航、按钮与表单 | [全站导航](../web/app/components/SiteBanner.tsx)、[工作区页签](../web/app/components/WorkspaceTabs.module.css)、[共享控件与交互状态](../web/app/apple-refinement.css)、[个股布局](../web/app/experience.css)、[个股页头](../web/app/components/StockWorkspaceHeader.tsx)、[概览](../web/app/components/BeginnerGuideCard.tsx)、[交易输入](../web/app/components/TradeFields.tsx)、[动效回归](../web/tests/hover-motion.test.mjs) |
| 页面状态、恢复、请求延迟 | [2026-12-28 验收记录](review-2026-12-28.md)含分场景方法、实源异常、接口覆盖和验证边界 |

## 跨页面工作流与回归

| 场景 | 入口与验证 |
| --- | --- |
| F01 / F06 / F08 收藏与资料缺口 | [自选位置与显式置顶](../web/app/hooks/useWatchlistPosition.ts)由个股头部和搜索面板共用。[新手提示](../web/app/components/BeginnerGuideCard.tsx)与[八维评分](../web/app/components/StockScoreCard.tsx)核对缺项。见[组件回归](../web/tests/stock-entry-guidance.test.mjs)和[搜索交互](../web/tests/mobile-banner-behavior.test.mjs)。 |
| F03 / F08 行情到实验 | [成交透视](../web/app/trade-pivot/page.tsx)与[筛选测试](../web/tests/trade-pivot.test.mjs)。[分钟信号](../web/app/components/RealtimeTradingPanel.tsx)与[时段隔离](../web/tests/us-session-isolation.test.mjs)。[实验参数](../web/app/components/TrendStudy.tsx)与[独立摘要测试](../web/tests/trend-study.test.mjs)。 |
| F04 / F05 原始证据 | [财报依据](../web/app/components/FinancialDashboard.tsx)及[交互用例](../web/tests/financial-dashboard.test.mjs)。[新闻统计](../web/app/lib/newsEvents.ts)中的 `newsCoverage` 和 `newsWindowRange`、[展示与评分范围测试](../web/tests/news-coverage.test.mjs)。 |
| F06 / F07 工作台 | [刷新批次](../web/app/components/PortfolioHome.tsx)、[日历待核原因](../web/app/features/portfolio/earningsChecks.ts)与[原位对账](../web/app/features/portfolio/ExecutionPreview.tsx)。见[工作台交互](../web/tests/portfolio-home-ui.test.mjs)、[收益明细](../web/tests/portfolio-detail-experience.test.mjs)和[风险覆盖](../web/tests/portfolio-risk.test.mjs)。 |
| F08 本机采集 | [只读入口](../web/scripts/monitor.mjs) → [按市场日聚合](../web/app/lib/monitorQuality.ts) → [命令测试](../web/tests/monitor-health.test.mjs)和[只读服务测试](../web/tests/monitor-service.test.mjs)。 |
| F10 / F11 比较条件 | [入池证据](../web/app/features/screener/researchPoolEvidence.ts) → [研究池展示](../web/app/features/screener/ResearchPoolView.tsx)与[对照测试](../web/tests/screener-views.test.mjs)。[全球报价展示](../web/app/features/global-markets/format.ts)的 `cashEvidence` 供地图和区域共用。见[页面回归](../web/tests/global-market-view.test.mjs)。 |
| F12 / F13 定性复核和整包提取 | [记录与解析](../web/app/lib/tradingJournal.ts)、[编辑器](../web/app/features/review/ReviewEditor.tsx)、[导入预览](../web/app/features/review/ReviewWorkspace.tsx)。见[账户重开](../web/tests/review-account-database.test.mjs)和[备份、筛选与预填](../web/tests/review-workspace.test.mjs)。 |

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
| `web/scripts/`、`web/reports/` | 回测、训练、本地迁移、可选的本机盯盘调度及带日期的实验报告。 |
| `web/worker/`、`web/plugins/`、`web/vite.config.ts` | vinext / Vite / Cloudflare Worker 与托管集成。 |
| `docs/`、`.github/`、`Makefile` | 当前技术契约/历史记录、CI/协作模板、仓库级开发命令。 |

## 功能 → 实现 → 回归入口

| ID / 用户功能 | 页面与组件入口 | 领域逻辑、API 与依赖 | 优先查看的回归测试 |
| --- | --- | --- | --- |
| **F01 证券检索与导航** | [访客首页](../web/app/components/GuestHome.tsx)（[样式](../web/app/components/GuestHome.module.css)） → [全站搜索](../web/app/components/SiteBanner.tsx)（[样式](../web/app/components/SiteBanner.module.css)）的 `lookupStock` → [个股页](../web/app/page.tsx)的 `resolveStockQuery`。视图由 [useWorkspaceView](../web/app/hooks/useWorkspaceView.ts) 同步。 | [证券键](../web/app/lib/security.ts)、[沪深代码及场所校验](../web/app/lib/cnMarketValidation.ts)。[/api/local-stock-lookup](../web/app/api/local-stock-lookup/route.ts) → [沪深检索](../web/app/lib/stockLookup.ts)，[/api/us-stock-lookup](../web/app/api/us-stock-lookup/route.ts) → [美股检索](../web/app/lib/usStockLookup.ts)及[交易所目录](../web/app/lib/usExchangeDirectory.ts)。[工作区跳转](../web/app/lib/workspaceNavigation.ts)与[财务锚点](../web/app/lib/financialNavigation.ts)分开管理。 | [候选选择与取消](../web/tests/mobile-banner-behavior.test.mjs)、[查询路由](../web/tests/stock-lookup-route.test.mjs)、[美股](../web/tests/us-stocks.test.mjs)、[导航](../web/tests/workspace-navigation.test.mjs)、[页面入口](../web/tests/information-architecture.test.mjs)、[切换与重试](../web/tests/stock-page-lifecycle.test.mjs) |
| **F02 历史行情与 K 线** | [个股页](../web/app/page.tsx) → [行情图与悬浮明细](../web/app/components/MarketChart.tsx)、[K 线视窗](../web/app/components/KlineViewportControls.tsx)、[工作区布局](../web/app/components/StockWorkspace.module.css)。 | [/api/local-stock-data](../web/app/api/local-stock-data/route.ts) → [沪深日 K 与复权](../web/app/lib/remoteMarket.ts)，[/api/us-stock-data](../web/app/api/us-stock-data/route.ts) → [美股日 K](../web/app/lib/usStockMarket.ts)。[CSV 解析、聚合与指标](../web/app/lib/market.ts) → [图表交互](../web/app/lib/chartInteraction.ts) / [可视范围](../web/app/lib/klineViewport.ts)。 | [沪深源](../web/tests/cn-provider-integrity.test.mjs)、[美股源](../web/tests/us-provider-integrity.test.mjs)、[远端日线](../web/tests/remote-market.test.mjs)、[CSV 校验](../web/tests/market-csv-integrity.test.mjs)、[解析](../web/tests/market-parser.test.mjs)、[可见区间与暂态](../web/tests/stock-chart-evidence.test.mjs)、[视窗](../web/tests/kline-viewport.test.mjs)、[缩放](../web/tests/kline-interactions.test.mjs)、[交互](../web/tests/chart-interaction.test.mjs)、[悬浮](../web/tests/daily-k-hover.test.mjs) |
| **F03 实时行情与成交下载** | [个股页](../web/app/page.tsx)与组合共用[实时报价和分钟快照](../web/app/lib/realtimeFeed.ts)。[分时与盘口](../web/app/components/RealtimeTradingPanel.tsx)、[美股各时段报价](../web/app/components/USSessionQuotes.tsx)、[L1 切片](../web/app/components/LevelOneFlow.tsx)。 | [/api/realtime-market](../web/app/api/realtime-market/route.ts) → [沪深实时报价](../web/app/lib/realtimeMarket.ts)，[/api/us-stock-realtime](../web/app/api/us-stock-realtime/route.ts) → [美股实时报价](../web/app/lib/usStockRealtime.ts)。[/api/local-stock-trades](../web/app/api/local-stock-trades/route.ts) → [成交明细](../web/app/lib/dailyTrades.ts)。另查[交易时段](../web/app/lib/cnTradingSession.ts)、[盘中日 K](../web/app/lib/realtimeDailyCandle.ts)、[收盘合并](../web/app/lib/closedMarketDay.ts)与[盘中信号](../web/app/lib/realtimeSignals.ts)。 | [共享快照与缓存](../web/tests/network-integrity.test.mjs)、[报价](../web/tests/realtime-market.test.mjs)、[成交抓取](../web/tests/daily-trades-fetch.test.mjs)、[成交解析](../web/tests/daily-trades.test.mjs)、[时段](../web/tests/cn-trading-session.test.mjs)、[日线合并](../web/tests/realtime-daily-candle.test.mjs)、[收盘](../web/tests/closed-market-day.test.mjs) |
| **F04 财务诊断** | [财务面板](../web/app/components/FinancialDashboard.tsx)（[样式](../web/app/components/FinancialDashboard.module.css)）切换报告期、比较同业和导出明细。[趋势图](../web/app/components/FinancialChart.tsx)（[样式](../web/app/components/FinancialChart.module.css)）按期读数。 | [/api/local-stock-financials](../web/app/api/local-stock-financials/route.ts) → [三表与估值](../web/app/lib/financials.ts) → [单季、TTM 与质量指标](../web/app/lib/financialAnalysis.ts)。[/api/us-stock-financials](../web/app/api/us-stock-financials/route.ts) → [SEC 申报映射](../web/app/lib/usStockFinancials.ts)，ETF 另走下表的基金档案与净值分支。 | [报告期、同业与图表](../web/tests/financial-dashboard.test.mjs)、[申报、估值与基金身份](../web/tests/financial-integrity.test.mjs)、[三表](../web/tests/financials.test.mjs)、[分析](../web/tests/financial-analysis.test.mjs)、[美股](../web/tests/us-stocks.test.mjs) |
| **F05 新闻与情绪** | [个股页](../web/app/page.tsx)和[组合页](../web/app/components/PortfolioHome.tsx)分别加载新闻。[持仓公告对齐](../web/app/features/portfolio/AnnouncementAlignment.tsx)另查公告原文。 | [/api/local-stock-news](../web/app/api/local-stock-news/route.ts) → [fetchRemoteNews](../web/app/lib/remoteNews.ts)，[/api/us-stock-news](../web/app/api/us-stock-news/route.ts) → [美股新闻](../web/app/lib/usStockNews.ts)。[新浪与东方财富解析及回退](../web/app/lib/stockNewsFallback.ts) → [CSV 解析、去重与情绪汇总](../web/app/lib/news.ts)。 | [来源、证券匹配与公告缺口](../web/tests/news-source-integrity.test.mjs)、[新闻解析](../web/tests/news-parser.test.mjs)、[美股新闻](../web/tests/us-stock-news.test.mjs)、[接口](../web/tests/api-route-contracts.test.mjs) |
| **F06 自选与持仓组合** | [组合首页](../web/app/components/PortfolioHome.tsx)（[样式](../web/app/components/PortfolioHome.module.css)）、[工作台摘要](../web/app/components/PortfolioWorkbenchSummary.tsx)（[样式](../web/app/components/PortfolioWorkbenchSummary.module.css)）、[持仓列表](../web/app/features/portfolio/PortfolioStockList.tsx)（[样式](../web/app/features/portfolio/PortfolioStockList.module.css)）、[同步回执](../web/app/features/portfolio/HoldingSyncReceipt.tsx)。 | [自选](../web/app/lib/watchlist.ts) / [持仓账本与 CSV](../web/app/lib/holdings.ts) → [持仓同步](../web/app/hooks/useHoldingsSync.ts) → F13。[逐只轮询](../web/app/lib/portfolioRealtimePoller.ts) → [持仓快照](../web/app/features/portfolio/quoteSnapshot.ts)与[报价证据](../web/app/lib/quoteEvidence.ts)。另查[列表展示](../web/app/lib/portfolioPresentation.ts)、[工作台](../web/app/lib/portfolioWorkbench.ts)和[组合预测](../web/app/lib/portfolioPrediction.ts)。 | [首页筛选与覆盖](../web/tests/portfolio-home-ui.test.mjs)、[账本、流水与监控](../web/tests/holding-data-integrity.test.mjs)、[自选](../web/tests/watchlist.test.mjs)、[持仓](../web/tests/holdings.test.mjs)、[独立性](../web/tests/holdings-independence.test.mjs)、[逐只轮询](../web/tests/portfolio-realtime-poller.test.mjs)、[工作台](../web/tests/portfolio-workbench.test.mjs)、[列表](../web/tests/portfolio-stock-list.test.mjs)、[评分弹窗](../web/tests/portfolio-score-popover.test.mjs)、[报价证据](../web/tests/quote-signal-evidence.test.mjs) |
| **F07 持仓收益与风控** | [个股持仓卡](../web/app/components/HoldingProfitCard.tsx)、[收益日历](../web/app/components/PortfolioEarnings.tsx)、[风险摘要](../web/app/components/HoldingRiskSummary.tsx)与[图表风险线](../web/app/components/MarketChart.tsx)。 | [价格与当日盈亏核对](../web/app/features/portfolio/reviewPrices.ts) → [收益观察](../web/app/hooks/usePortfolioEarningsRecorder.ts) → [按币种记录日收益](../web/app/lib/portfolioEarnings.ts) → F13。[持仓风险](../web/app/lib/holdingRisk.ts)计算成本、ATR 与支撑压力参考。[价格与金额格式](../web/app/features/portfolio/formatting.ts)区分单价精度与金额精度。 | [监控、预览与日历](../web/tests/portfolio-detail-experience.test.mjs)、[收盘证据与盈亏](../web/tests/close-evidence-integrity.test.mjs)、[收益](../web/tests/portfolio-earnings.test.mjs)、[观察记录](../web/tests/portfolio-earnings-recorder.test.mjs)、[风险](../web/tests/holding-risk.test.mjs)、[清仓](../web/tests/portfolio-position-cleanup.test.mjs) |
| **F08 评分、信号与隔日统计** | [模型延迟挂载](../web/app/features/stock/StockModelContent.tsx)、[评分](../web/app/components/StockScoreCard.tsx)、[隔日统计](../web/app/components/NextDayPredictionCard.tsx)（[样式](../web/app/components/NextDayPredictionCard.module.css)）、[回测卡](../web/app/components/SignalBacktestCard.tsx)（[样式](../web/app/components/SignalBacktestCard.module.css)）、[进阶研究](../web/app/components/AdvancedResearchPanel.tsx)。 | [信号证据](../web/app/lib/signalEvidence.ts) → [信号明细](../web/app/components/SignalInspection.tsx)（[样式](../web/app/components/SignalInspection.module.css)）。[指标与信号](../web/app/lib/market.ts)、[评分](../web/app/lib/stockScore.ts)、[隔日预测](../web/app/lib/nextDayPrediction.ts)、[面板模型](../web/app/lib/nextDayPanelModel.ts)与[参数](../web/app/lib/nextDayPanelArtifact.json)、[回测与报告](../web/app/lib/research.ts)、[因子与事件研究](../web/app/lib/advancedResearch.ts)。组合页复用隔日预测。 | [时点、样本与成本](../web/tests/research-data-integrity.test.mjs)、[回测卡](../web/tests/backtest-card.test.mjs)、[隔日统计](../web/tests/next-day-prediction.test.mjs)、[组合预测](../web/tests/portfolio-prediction.test.mjs)、[评分](../web/tests/stock-score.test.mjs)、[信号 V2](../web/tests/bs-signal-v2.test.mjs)、[研究](../web/tests/research-tools.test.mjs)、[面板挂载](../web/tests/stock-model-lifecycle.test.mjs) |
| **F09 研究记录、历史标注与导出** | [个股页](../web/app/page.tsx)的 `notes` 面板挂载[交易复盘入口](../web/app/features/review/StockReviewEntry.tsx)（[样式](../web/app/features/review/StockReviewEntry.module.css)）。新建与编辑进入 F12，展开“研究工具与历史记录”可读旧标注和备忘录。 | `exportResearchReport` → [buildResearchReport](../web/app/lib/research.ts) 根据加载状态、证券归属与价格核验结果生成 Markdown。[打印](../web/app/hooks/useResearchPrint.ts)单独处理。历史记录经 [accountStorage](../web/app/lib/accountStorage.ts) 读取。旧 [ResearchDock](../web/app/components/ResearchDock.tsx) 和[样式](../web/app/features/stock/ResearchNotes.module.css)未挂载，[/api/research-state](../web/app/api/research-state/route.ts) 独立保留。 | [当前入口](../web/tests/stock-review-entry.test.mjs)、[报告加载状态、证券归属与价格精度](../web/tests/research-report-export.test.mjs)、[打印](../web/tests/research-print.test.mjs)、[研究工具](../web/tests/research-tools.test.mjs)、[旧组件](../web/tests/research-notes.test.mjs)、[旧接口](../web/tests/research-state-route.test.mjs)、[并发](../web/tests/research-state-concurrency.test.mjs) |
| **F10 智能选股** | [/screener](../web/app/screener/page.tsx)（[样式](../web/app/screener/screener.module.css)）、[同轮补评](../web/app/features/screener/RoundScan.tsx)、[研究池](../web/app/features/screener/ResearchPoolView.tsx)、[策略证据](../web/app/features/screener/StrategyEvidenceView.tsx)。 | [GET /api/screener](../web/app/api/screener/route.ts) 按 `market=CN` 或 `market=US` 调用[采集与评分](../web/app/lib/screenerData.ts)。[共享类型](../web/app/lib/screenerTypes.ts)定义基准和相对强弱的缺失值。[候选报价](../web/app/lib/candidateQuote.ts)与[交叉验证](../web/app/lib/candidateValidation.ts)分别核对，研究池和预设通过 F13 保存。 | [来源、涨停池和基准对齐](../web/tests/screener-source-integrity.test.mjs)、[评分](../web/tests/screener-data.test.mjs)、[页面](../web/tests/screener-page.test.mjs)、[证券过滤](../web/tests/screener-security-filter.test.mjs)、[研究池与证据](../web/tests/screener-views.test.mjs)、[排序与恢复](../web/tests/screener-request-lifecycle.test.mjs)、[超时](../web/tests/request-deadline.test.mjs) |
| **F11 全球市场** | [/global-markets](../web/app/global-markets/page.tsx)（[页面样式](../web/app/global-markets/global-markets.css)）、[市场概览](../web/app/features/global-markets/MarketOverview.tsx)、[市场地图](../web/app/features/global-markets/MarketMap.tsx)及[布局](../web/app/features/global-markets/GlobalWorkspace.module.css)。 | [GET /api/global-indexes](../web/app/api/global-indexes/route.ts) → [指数、历史与开市广度](../web/app/lib/globalIndexes.ts) / [美股现货及代理](../web/app/lib/usMarketIndexes.ts) → [场所日历](../web/app/lib/globalMarketCalendars.ts) / [中美交易日](../web/app/lib/equitySessions.ts)。[地图投影](../web/app/lib/robinsonProjection.ts)配合[底图](../web/public/world-map-robinson.svg)。首页也读取指数。 | [来源、时段与广度](../web/tests/global-data-integrity.test.mjs)、[轮询、旧快照与历史缺口](../web/tests/global-market-view.test.mjs)、[指数](../web/tests/global-indexes.test.mjs)、[恐慌指标](../web/tests/fear-gauges.test.mjs)、[地图](../web/tests/robinson-projection.test.mjs)、[布局](../web/tests/global-layout.test.mjs) |
| **F12 交易复盘** | [/review](../web/app/review/page.tsx) → [记录、筛选与备份](../web/app/features/review/ReviewWorkspace.tsx)（[样式](../web/app/features/review/ReviewWorkspace.module.css)）、[编辑器](../web/app/features/review/ReviewEditor.tsx)（[样式](../web/app/features/review/ReviewEditor.module.css)）、[对话框](../web/app/features/review/ReviewDialog.tsx)、[策略库](../web/app/features/review/StrategyLibrary.tsx)、[洞察](../web/app/features/review/ReviewInsights.tsx)。 | [记录、净盈亏、规则快照与备份合并](../web/app/lib/tradingJournal.ts)。[编辑校验](../web/app/features/review/reviewValidation.ts)检查录入，[currentObservationQuote](../web/app/features/review/useReviewQuotes.ts) 筛选可自动填入的观察价。草稿和历史通过 F13 保存。 | [记录与盈亏](../web/tests/trading-journal.test.mjs)、[筛选与备份](../web/tests/review-workspace.test.mjs)、[编辑](../web/tests/review-editor.test.mjs)、[策略](../web/tests/review-strategies.test.mjs)、[报价](../web/tests/review-quotes.test.mjs)、[数据库](../web/tests/review-account-database.test.mjs)、[复盘验收](trading-review.md#验证) |
| **F13 账户与状态同步** | [/login](../web/app/login/page.tsx)、[/register](../web/app/register/page.tsx) → [认证表单](../web/app/components/AuthForm.tsx)。[/account](../web/app/account/page.tsx) → [个人资料](../web/app/components/AccountProfile.tsx)、[同步与备份](../web/app/components/AccountSync.tsx)。共用[账户样式](../web/app/components/Auth.module.css)。 | [中间件](../web/middleware.ts)和[访问策略](../web/app/lib/accessPolicy.ts)，[AuthProvider](../web/app/components/AuthProvider.tsx) → [认证客户端](../web/app/lib/authClient.ts) → [/api/auth/](../web/app/api/auth/) → [服务端会话](../web/app/lib/authServer.ts) / [身份](../web/app/lib/serverIdentity.ts)。[账户队列](../web/app/lib/accountStorage.ts) / [数据协议](../web/app/lib/accountData.ts) → [/api/account-data](../web/app/api/account-data/route.ts) → [账户数据表](../web/db/accountSchema.ts)。[用户与会话表](../web/db/schema.ts)另列。 | [表单与已确认备份](../web/tests/account-interface.test.mjs)、[超时、重试与回执](../web/tests/account-sync-reliability.test.mjs)、[会话切换与退出](../web/tests/auth-session-reliability.test.mjs)、[版本与请求大小](../web/tests/account-data.test.mjs)、[认证](../web/tests/auth.test.mjs)、[客户端](../web/tests/auth-client.test.mjs)、[权限](../web/tests/account-access-policy.test.mjs)、[复盘持久化](../web/tests/review-account-database.test.mjs) |

### 成交透视、分钟核对与研究版本

| 场景 | 入口与执行顺序 | 回归 |
| --- | --- | --- |
| F03 [成交透视](trade-pivot.md) | [个股入口](../web/app/components/LevelOneFlow.tsx) → [同源交接](../web/app/lib/tradePivotTransfer.ts) → [独立页面](../web/app/trade-pivot/page.tsx) → [校验与汇总](../web/app/lib/tradePivot.ts) → [交互表格](../web/app/features/trade-pivot/PerspectiveGrid.tsx) → [按需加载引擎](../web/app/features/trade-pivot/perspectiveRuntime.ts) | [同秒保留、替换与核验](../web/tests/trade-pivot.test.mjs)、[双股样本](../web/app/features/trade-pivot/pivotSample.ts) |
| F08 [分钟信号回放核对](replay-consistency.md) | [入库终态](../web/app/lib/holdingSignalStore.ts) → [回放类型](../web/app/lib/holdingSignalTimeline.ts) → [时钟](../web/app/lib/holdingSignalLatency.ts)、[事件还原](../web/app/lib/minuteReplay.ts) → [逐根核对](../web/app/lib/minuteConsistency.ts) → [回放面板](../web/app/features/portfolio/MinuteReplay.tsx)、[差异详情](../web/app/features/portfolio/MinuteReplayCheck.tsx) | [合成样例](../web/app/lib/minuteReplayExample.ts)、[事件](../web/tests/minute-consistency.test.mjs)、[入库](../web/tests/holding-signal-timeline.test.mjs)、[页面](../web/tests/minute-replay-ui.test.mjs) |
| F08/F09 [单股版本与复算](research-versions.md) | [工作台](../web/app/page.tsx) → [回测卡](../web/app/components/SignalBacktestCard.tsx) → [版本面板](../web/app/components/ResearchVersions.tsx) → [保存、导入与比较](../web/app/lib/researchVersions.ts) | [输入与组件](../web/tests/research-versions.test.mjs) |
| F08 [组合回测存档](portfolio-backtest-versions.md) | [脚本](../web/scripts/backtest-bs-portfolio.mjs) → [原件与清单](../web/scripts/portfolio-backtest-version.mjs) | [离线复算](../web/tests/portfolio-backtest-version.test.mjs) |

## 行情、持仓与策略核验入口

- F01 全站短说明由[布局](../web/app/layout.tsx)挂载 [HelpLayer](../web/app/components/HelpLayer.tsx) 和[样式](../web/app/components/HelpLayer.module.css)。见[页面验收](ux-acceptance-2026-12-31.md)及[弹窗焦点](../web/tests/card-control-layout.test.mjs)。
- F03 [美股报价补取](../web/app/lib/usStockRealtime.ts)和[共享缓存](../web/app/lib/marketSnapshotCache.ts)见[超时与错日回归](../web/tests/us-quote-retry.test.mjs)。[四时段图交互](../web/tests/us-session-chart.test.mjs)覆盖保留选点与回到最新。
- F06/F07 [汇率轮询](../web/app/hooks/useUsdCny.ts) → [GET /api/usd-cny](../web/app/api/usd-cny/route.ts) → [腾讯和新浪](../web/app/lib/usdCnyProviders.ts) → [校验与时效](../web/app/lib/usdCny.ts)。检查[报价及失败](../web/tests/usd-cny.test.mjs)和[登录态方法清单](../web/tests/api-endpoint-matrix.test.mjs)。
- F07 [组合收益视图](../web/app/features/portfolio/reviewPrices.ts) → [浏览器读取与保存](../web/app/hooks/usePortfolioEarningsRecorder.ts)及[后台收盘](../web/app/lib/monitorEarnings.ts) → [收益记录](../web/app/lib/portfolioEarnings.ts)与[存储](../web/app/lib/earningsStorage.ts)。复验[同额冲突与跨日恢复](earnings-recovery.md)。

- F06/F07 [首页缺口](../web/app/features/portfolio/RiskCoverage.tsx)与[成交预览](../web/app/features/portfolio/ExecutionPreview.tsx)共用[样式](../web/app/features/portfolio/PortfolioChecks.module.css)。[增量重放](../web/app/lib/executionReconciliation.ts) → [版本及回执](../web/app/lib/holdingReconciliation.ts) → [收益归因](../web/app/lib/portfolioEarnings.ts)。检查[对账](../web/tests/holding-reconciliation.test.mjs)及[覆盖展示](../web/tests/portfolio-risk.test.mjs)。
- F03/F07 [监听探针](../web/scripts/workbench-health.mjs)和[离线调度状态](../web/scripts/monitor-health.mjs) → [常驻队列](../web/scripts/monitor.mjs) → [补采计划](../web/app/lib/monitorStore.ts)。检查[服务恢复](../web/tests/monitor-health.test.mjs)、[接口鉴权](../web/tests/monitor-service.test.mjs)、[除息后复核](../web/tests/us-gap-archive.test.mjs)与[常规末笔](../web/tests/us-historical-proof.test.mjs)。
- F03/F07 [常驻启动器](../web/scripts/workbench.mjs)和[启动及故障测试](../web/tests/workbench-health.test.mjs)验证本机独立 D1、调试器关闭和子进程恢复。
- F06/F07 [风险独立收盘](../web/app/features/portfolio/verifiedRiskCloses.ts)由[组合风险](../web/app/features/portfolio/portfolioRisk.ts)与[独立估值入口](../web/app/features/portfolio/reviewPrices.ts)分开取证。查看[收盘与跳空复核](../web/tests/verified-risk-closes.test.mjs)、[短窗口](../web/tests/short-history-risk.test.mjs)及[分派回归](../web/tests/skhu-distribution.test.mjs)。

### 跨页面控件与本机盯盘

- F03 [分时段图](us-session-charts.md)由[个股工作台](../web/app/page.tsx)加载[面板](../web/app/components/USSessionPanel.tsx)、[图表](../web/app/components/USSessionChart.tsx)、[量价详情](../web/app/components/USSessionDetail.tsx)和[刷新管理](../web/app/components/useUSSessions.ts)。[面板样式](../web/app/components/USSessionPanel.module.css)、[交互样式](../web/app/components/USSessionChart.module.css)、[详情样式](../web/app/components/USSessionDetail.module.css)按容器宽度适配。
- F03 [访客接口](../web/app/api/us-sessions/route.ts) → [场次与选源](../web/app/lib/usSessionService.ts) → [Robinhood](../web/app/lib/usSessionRobinhood.ts) / [新浪常规盘](../web/app/lib/usSessionSina.ts) / [可选 Alpaca](../web/app/lib/usSessionAlpaca.ts) / [Yahoo](../web/app/lib/usSessionYahoo.ts)。另见[新来源与重试](../web/tests/us-session-providers.test.mjs)和[桌面与移动端覆盖](../web/e2e/us-sessions.spec.mjs)。服务与页面共用[时钟](../web/app/lib/usSessionClock.ts)和[类型](../web/app/lib/usSessionTypes.ts)。验证[时钟](../web/tests/us-session-clock.test.mjs)、[主源](../web/tests/us-session-robinhood.test.mjs)、[备源](../web/tests/us-session-yahoo.test.mjs)、[场次](../web/tests/us-session-service.test.mjs)、[接口](../web/tests/us-session-api.test.mjs)、[刷新](../web/tests/us-session-client.test.mjs)、[隔离](../web/tests/us-session-isolation.test.mjs)。
- F06/F07 [估值与倒退回归](../web/tests/independent-valuation.test.mjs)验证[持仓采集](../web/app/lib/monitorMarket.ts)。[独立风险历史](../web/app/features/portfolio/independentRiskHistory.ts)读取[AXTC 日序列](../web/app/features/portfolio/axtcArchive.ts)，配套[离线核验](../web/scripts/verify-axtc-archive.mjs)与[窗口回归](../web/tests/independent-risk-history.test.mjs)。[风险条形](../web/app/features/portfolio/RiskShareBar.tsx)及[样式](../web/app/features/portfolio/RiskShareBar.module.css)由 [PortfolioRiskPanel](../web/app/features/portfolio/PortfolioRiskPanel.tsx)接入。
- F03/F07 [限时端口监测](../web/scripts/observe-workbench.mjs)独立于服务和重启逻辑，见[故障与恢复回归](../web/tests/observe-workbench.test.mjs)。

- [日线连接时限](../web/app/lib/dailyTransport.ts)供[沪深行情](../web/app/lib/remoteMarket.ts)、[美股日线](../web/app/lib/usStockMarket.ts)及[补证](../web/app/lib/usDailySupplement.ts)使用。相关测试见[传输](../web/tests/daily-transport.test.mjs)、[响应取消](../web/tests/market-upstream-resilience.test.mjs)和[股票身份](../web/tests/cn-provider-integrity.test.mjs)。
- [持仓时间线](../web/app/features/portfolio/HoldingSignals.tsx)展开后由 [TimelineReplay](../web/app/features/portfolio/TimelineReplay.tsx) 加载分钟回放。见[加载与重试测试](../web/tests/page-performance.test.mjs)。[交易日历](../web/app/lib/equitySessions.ts)和[交易时钟](../web/app/lib/quoteEvidence.ts)只复用公共时间计算。
- [触控规则](../web/app/lib/klineViewport.ts)与[财务趋势图](../web/app/components/FinancialChart.tsx)分别覆盖拖动和轻触。见[多指图表](../web/tests/kline-interactions.test.mjs)、[财务测试](../web/tests/financial-dashboard.test.mjs)与[手机验证](mobile-ux-test-plan.md)。

[30 项前端复验](frontend-followup-2026-12-29.md)对应的交互入口如下。

| 场景 | 实现入口 | 定向回归 |
| --- | --- | --- |
| 工作台后退、弹窗与账户切换 | [工作台](../web/app/components/PortfolioHome.tsx) → [历史条目与行偏移](../web/app/hooks/usePortfolioTabHistory.ts)、[监控编辑](../web/app/features/portfolio/PriceMonitors.tsx)、[复核分组](../web/app/components/PortfolioWorkbenchSummary.tsx) | [导航恢复](../web/tests/navigation-recovery.test.mjs)、[工作台交互状态](../web/tests/portfolio-interaction-state.test.mjs) |
| 策略、资料离开与复盘标签 | [离开确认](../web/app/hooks/useUnsavedChanges.ts)、[标签与自定义失误](../web/app/features/review/reviewTags.ts)、[记录回执](../web/app/features/review/ReviewWorkspace.tsx) | [策略](../web/tests/review-strategies.test.mjs)、[编辑](../web/tests/review-editor.test.mjs)、[复盘工作区](../web/tests/review-workspace.test.mjs)、[个股复盘语义](../web/tests/stock-review-entry.test.mjs) |
| 资料原值检查与同步差异 | [资料表单](../web/app/components/AccountProfile.tsx) → [客户端](../web/app/lib/authClient.ts) → [服务端](../web/app/lib/authServer.ts)，[内容比较](../web/app/lib/accountComparison.ts) | [资料并发](../web/tests/auth.test.mjs)、[同步](../web/tests/account-sync-reliability.test.mjs)、[表单](../web/tests/account-interface.test.mjs) |
| 行情标注、暂评与导出 | [图表](../web/app/components/MarketChart.tsx)、[分钟图](../web/app/components/RealtimeTradingPanel.tsx)、[布局](../web/app/components/market-charts.css)、[研究评分](../web/app/components/StockScoreCard.tsx)、[财报](../web/app/components/FinancialDashboard.tsx) | [图表证据](../web/tests/stock-chart-evidence.test.mjs)、[请求状态](../web/tests/stock-page-lifecycle.test.mjs)、[财务报表](../web/tests/financial-dashboard.test.mjs) |
| 分享和跨页定位 | [预测时点](../web/app/components/NextDayPredictionCard.tsx)、[公开参数](../web/app/lib/studyView.ts)、[选股](../web/app/screener/page.tsx)、[全球市场](../web/app/global-markets/page.tsx) | [预测](../web/tests/next-day-prediction.test.mjs)、[研究视图](../web/tests/investor-stock.test.mjs)、[选股状态](../web/tests/screener-request-lifecycle.test.mjs)、[地图定位](../web/tests/global-market-view.test.mjs) |

| 范围 | 实现入口 | 回归 |
|---|---|---|
| 全站单选下拉 | [AppSelect 与 SelectOption](../web/app/components/AppSelect.tsx) · [弹层和焦点样式](../web/app/components/AppSelect.module.css) · [搜索市场](../web/app/components/SiteBanner.tsx) · [更多页签](../web/app/components/WorkspaceTabs.tsx) | [全站扫描与服务端渲染](../web/tests/app-select.test.mjs) · [复盘编辑](../web/tests/review-editor.test.mjs) |
| F03 扩展时段与 L1 | [实际成交时刻](../web/app/lib/usSessionTrade.ts) → [时段归属](../web/app/lib/usMinuteSession.ts) · [快照补取](../web/app/lib/dailyTrades.ts) → [互斥金额档](../web/app/lib/levelOneFlow.ts) | [美股分钟](../web/tests/us-minute-market.test.mjs) · [L1 时序](../web/tests/trade-integrity.test.mjs) |
| F07 收盘和权益 | [前收复核](../web/app/lib/usCloseEvidence.ts) · [权益事件](../web/app/lib/corporateActions.ts) · [历史跳空原始与复权记录](../web/app/lib/usGapArchive.ts) → [补充日线](../web/app/lib/usDailySupplement.ts) | [历史价格补证](../web/tests/us-historical-proof.test.mjs) · [历史跳空](../web/tests/us-gap-archive.test.mjs) · [权益事件](../web/tests/corporate-actions.test.mjs) |
| F07 余额与日历 | [余额和成交](../web/app/lib/holdingTrades.ts) · [调度](../web/scripts/monitor.mjs) → [版本化收盘观察](../web/app/lib/monitorEarnings.ts) → [迁移 0009](../web/drizzle/0009_monitor_earnings.sql) | [对账](../web/tests/holding-reconciliation.test.mjs) · [隔离调度](../web/tests/monitor-service.test.mjs) |
| F08 分钟时效和回放 | [证券采集队列](../web/scripts/monitor-stock-queue.mjs) · [时钟与迟到阶段](../web/app/lib/holdingSignalLatency.ts) · [按修订续读](../web/app/lib/monitorReplay.ts) | [端到端时钟](../web/tests/signal-latency.test.mjs) · [回放窗口](../web/tests/monitor-replay.test.mjs) |
| F10 A 股入围刷新 | [页面行情](../web/app/features/screener/FinalistQuotes.tsx)和[后台榜单](../web/app/lib/monitorScan.ts) → [量价与五分钟确认](../web/app/lib/candidateRefresh.ts) | [原榜保留和入围刷新](../web/tests/monitor-rankings.test.mjs) |
| F12 反向联查 | [账户绑定状态](../web/app/api/trade-intel/route.ts) → [复盘观察](../web/app/features/review/TradeIntelObservations.tsx) | [联查接口](../web/tests/trade-intel-route.test.mjs) |

### 复盘时点、广度与选股日期

| 场景 | 实现 | 回归 |
| --- | --- | --- |
| F12 快速观察与涨跌 | [报价筛选](../web/app/features/review/useReviewQuotes.ts) → [采用时重查](../web/app/features/review/ReviewEditor.tsx) → [时钟与比较](../web/app/lib/tradingJournal.ts)，供[复盘中心](../web/app/features/review/ReviewWorkspace.tsx)和[个股](../web/app/features/review/StockReviewEntry.tsx)共用 | [时效](../web/tests/review-quotes.test.mjs)、[编辑](../web/tests/review-editor.test.mjs)、[旧记录](../web/tests/review-workspace.test.mjs)、[个股](../web/tests/stock-review-entry.test.mjs) |
| F11 当前开市广度 | [页面核查时钟](../web/app/global-markets/page.tsx) → [全球现货](../web/app/lib/globalIndexes.ts)与[美股时区](../web/app/lib/usMarketIndexes.ts) → [概览](../web/app/features/global-markets/MarketOverview.tsx) | [临界秒](../web/tests/global-data-integrity.test.mjs)、[到期重算](../web/tests/global-market-view.test.mjs) |
| F10 美股评分日与后台换轮 | [评分日上限](../web/app/lib/screenerSession.ts)供[HTTP 缓存](../web/app/api/screener/route.ts)、[行情与采样](../web/app/lib/screenerData.ts)、[后台计划](../web/app/lib/monitorStore.ts)、[简报](../web/app/lib/monitorBrief.ts)、[分页](../web/app/lib/monitorScan.ts)使用 | [跨收盘与补评](../web/tests/screener-rounds.test.mjs)、[后台恢复](../web/tests/monitor-service.test.mjs) |
| F10 待评数 | [选股页](../web/app/screener/page.tsx)与[批次详情](../web/app/features/screener/RoundScan.tsx)共用[评分覆盖](../web/app/lib/scanRanking.ts)，[扫描说明](../web/app/features/screener/ScanDetails.tsx)区分资格与失败原因 | [选股摘要](../web/tests/screener-request-lifecycle.test.mjs) |
| F13 退出与 F01 窄屏导航 | [资料表单](../web/app/components/AccountProfile.tsx)在实际退出前检查未提交修改。[工作区页签](../web/app/components/WorkspaceTabs.tsx)在数量徽标到达后重新测量[可用宽度](../web/app/components/WorkspaceTabs.module.css) | [账户交互](../web/tests/account-interface.test.mjs)、[页签布局](../web/tests/desktop-workspace.test.mjs) |

按场景追踪跨模块调用。交易时钟、证据和失败降级见[功能研究地图](feature-research-map.md)，文件、流式接口和账户字段见[数据格式](data-formats.md)。投资者场景编号及验收样本见[需求](investor-requirements.md)与[验收](investor-acceptance.md)。

| 功能与场景 | 界面、请求与计算 | 定向回归 |
| --- | --- | --- |
| F01/F03 个股顶部与登录回跳 | [工作区](../web/app/page.tsx) → [报价摘要](../web/app/components/StockWorkspaceHeader.tsx) / [扩展时段](../web/app/lib/usMinuteSession.ts) | [加载与回跳](../web/tests/stock-page-lifecycle.test.mjs)、[顶部报价与自选评分](../web/tests/sidebar-watchlist-score.test.mjs) |
| F02/F03/F11 图表滚轮 | [视窗工具](../web/app/lib/klineViewport.ts)的 `bindKlineWheelGuard` 绑定在可缩放的日 K、美股分钟图、上证和 VIX 图上 | [修饰键与原生滚动](../web/tests/kline-interactions.test.mjs) |
| F02/F03/F11 MACD | [共用计算](../web/app/lib/market.ts) → [日 K](../web/app/components/MarketChart.tsx)、[当日分钟](../web/app/components/RealtimeTradingPanel.tsx)、[指数副图](../web/app/features/global-markets/IndexMacd.tsx) | [公式和前缀](../web/tests/macd-series.test.mjs)、[图例与交互](../web/tests/stock-chart-evidence.test.mjs)、[指数布局](../web/tests/global-layout.test.mjs) |
| F11 指数趋势 | [切换与区域入口](../web/app/global-markets/page.tsx) → [美股现货走势](../web/app/features/global-markets/USIndexTrend.tsx) → [历史参数](../web/app/api/global-indexes/route.ts) → [来源和交易日核验](../web/app/lib/usIndexHistory.ts) | [指数历史](../web/tests/us-index-history.test.mjs)、[正常行情与故障恢复](../web/tests/global-market-view.test.mjs) |
| F02/F09 成交额与导出 | [个股页](../web/app/page.tsx)的 `chartDailyContexts` 统一页头、图表和导出的估算标记，`exportCandles` 按原始相邻行判断前收 | [导出回读](../web/tests/stock-page-lifecycle.test.mjs)、[悬浮明细](../web/tests/stock-chart-evidence.test.mjs) |
| F12 快速观察换股 | [复盘编辑器](../web/app/features/review/ReviewEditor.tsx)的 `update` 按证券和日期核对自动报价 | [换股、改日与手填价格](../web/tests/review-editor.test.mjs) |
| F01/F07 快速筛选、返回定位 | [关键位排除原因](../web/app/features/portfolio/holdingRowEvidence.ts)、[工作台位置](../web/app/lib/workspaceNavigation.ts)、[持仓列表](../web/app/features/portfolio/PortfolioStockList.tsx) | [排除计数与返回](../web/tests/holding-filter-navigation.test.mjs) |
| F01/F04 搜索、导航与同业 | [全站搜索](../web/app/components/SiteBanner.tsx) → [工作区页签](../web/app/components/WorkspaceTabs.tsx) → [财务比较和原值](../web/app/lib/financialComparison.ts) | [个股边界](../web/tests/investor-stock.test.mjs)、[搜索与导航](../web/tests/mobile-banner-behavior.test.mjs) |
| F02/F07 收盘核验 | [交易日历](../web/app/lib/equitySessions.ts) → [收盘与重试](../web/app/lib/dailyCloseReview.ts) → [原始日 K 证据](../web/app/lib/holdingDailyLevels.ts) | [定稿与提前收盘](../web/tests/daily-close-review.test.mjs) |
| F02/F06/F07 同日收盘证据 | [成对保留与失效](../web/app/lib/closeContinuity.ts) → [组合原始证据](../web/app/features/portfolio/portfolioClose.ts) → [估值及当日盈亏](../web/app/features/portfolio/reviewPrices.ts)、[覆盖和重试](../web/app/features/portfolio/portfolioFeedStatus.ts) | [轮询失败、更正与换日](../web/tests/close-continuity.test.mjs) |
| F02/F06/F07 美股收盘分级 | [来源精度](../web/app/lib/usStockMarket.ts) → [日 K 上下文](../web/app/lib/market.ts) → [交易所记录和价格比对](../web/app/lib/usCloseEvidence.ts) → [收盘复核](../web/app/lib/dailyCloseReview.ts) → [组合估值](../web/app/features/portfolio/reviewPrices.ts)、[个股工作区](../web/app/page.tsx) | [精度、异价与冲突](../web/tests/us-close-evidence.test.mjs)、[页面刷新](../web/tests/stock-page-lifecycle.test.mjs) |
| F02/F07 除息、拆合股 | [美股因子与日 K](../web/app/lib/usCorporateActions.ts) → [权益核验](../web/app/lib/corporateActions.ts) → [组合价格](../web/app/features/portfolio/reviewPrices.ts) / [价格说明](../web/app/components/PriceReviewNote.tsx) | [价格与盈亏](../web/tests/corporate-actions.test.mjs) |
| F03/F06 共用报价 | [实时行情](../web/app/lib/realtimeFeed.ts)向个股工作区和[持仓轮询](../web/app/lib/portfolioRealtimePoller.ts)提供同证券快照。[分钟检查](../web/app/lib/minuteQuality.ts)识别缺口、延迟和倒退，[持仓快照](../web/app/features/portfolio/quoteSnapshot.ts)的 `currentMinuteSignals` 隔离过期信号 | [共享与过期](../web/tests/realtime-feed.test.mjs)、[轮询](../web/tests/portfolio-realtime-poller.test.mjs) |
| F03 沪深尾盘分钟 | [分钟区间与竞价汇总](../web/app/lib/cnTradingSession.ts)的 `cnMinuteBarWindow`、`describeCnMinuteBar`、`cnClosingAuction` → [分时面板](../web/app/components/RealtimeTradingPanel.tsx) | [分钟边界](../web/tests/cn-trading-session.test.mjs)、[竞价卡渲染](../web/tests/realtime-chart-presentation.test.mjs) |
| F03 [中美多源报价](quote-trade-verification.md) | [沪深实时接口](../web/app/api/realtime-market/route.ts)与[沪深行情](../web/app/lib/realtimeMarket.ts) → [沪深比对](../web/app/lib/cnQuoteCrossCheck.ts)。[美股行情](../web/app/lib/usStockRealtime.ts) → [美股常规盘比对](../web/app/lib/usQuoteCrossCheck.ts)。共用[证据字段](../web/app/lib/quoteCrossCheck.ts) → [分时面板](../web/app/components/RealtimeTradingPanel.tsx)的[逐源详情](../web/app/components/QuoteCrossCheckDetails.tsx)和[样式](../web/app/components/QuoteCrossCheckDetails.module.css) | [沪深来源](../web/tests/cn-provider-integrity.test.mjs)、[时刻与量额](../web/tests/cn-quote-cross-check.test.mjs)、[美股时段与日 K](../web/tests/us-quote-cross-check.test.mjs) |
| F03/F06/F08 报价冲突与恢复 | [公共快照](../web/app/lib/marketSnapshotCache.ts) → [共享行情](../web/app/lib/realtimeFeed.ts)和[证据替换](../web/app/lib/quoteEvidence.ts) → [日 K 核验](../web/app/lib/dailyCloseReview.ts)、[收盘沿用](../web/app/lib/closeContinuity.ts)、[信号](../web/app/lib/signalEvidence.ts)。后台另查[盯盘采集](../web/app/lib/monitorMarket.ts)和[跨轮记录](../web/app/lib/monitorStore.ts) | [冲突传播与恢复](../web/tests/quote-cross-check-flow.test.mjs)、[后台采集](../web/tests/monitor-service.test.mjs) |
| F03/F06/F07 持仓报价与收益冲突 | [持仓快照](../web/app/features/portfolio/quoteSnapshot.ts)的[PortfolioQuote](../web/app/features/portfolio/types.ts) → [收盘状态](../web/app/features/portfolio/portfolioClose.ts)、[覆盖](../web/app/features/portfolio/portfolioFeedStatus.ts)、[逐源价格](../web/app/features/portfolio/PortfolioStockList.tsx) → [收益观察与冲突时点](../web/app/lib/portfolioEarnings.ts) | [跨窗口和跨日修正](../web/tests/portfolio-earnings-conflict.test.mjs)、[行情覆盖](../web/tests/portfolio-feed-status.test.mjs) |
| F03/F10/F12 独立取价 | [选股候选](../web/app/lib/candidateQuote.ts)、[复盘自动填价](../web/app/features/review/useReviewQuotes.ts)分别核对接口的 `crossCheck` | [候选与行情](../web/tests/quote-cross-check-flow.test.mjs)、[复盘轮询](../web/tests/review-quotes.test.mjs) |
| F03 [L1 下载与金额核验](quote-trade-verification.md) | [成交接口](../web/app/api/local-stock-trades/route.ts) → [来源选择和 CSV](../web/app/lib/dailyTrades.ts) / [腾讯整秒交叠分页](../web/app/lib/tencentTradeBatches.ts) → [前后快照、分段金额和文件回读](../web/app/lib/tradeIntegrity.ts) → [解析与分窗](../web/app/lib/levelOneFlow.ts) → [差额与覆盖](../web/app/components/LevelOneFlow.tsx)及[样式](../web/app/components/LevelOneFlow.module.css) | [抓取与降级](../web/tests/daily-trades-fetch.test.mjs)、[跨页拼接](../web/tests/tencent-trade-batches.test.mjs)、[分段核验](../web/tests/trade-integrity.test.mjs)、[切片与时段](../web/tests/level-one-flow.test.mjs) |
| F02/F03 L1 文件回读 | [parseMarketCsv](../web/app/lib/market.ts) 对含核验元数据的文件调用 [readTradeAudit](../web/app/lib/tradeIntegrity.ts)，区分原始切片查看与完整行情导入 | [成交格式](../web/tests/daily-trades.test.mjs)、[核验字段](../web/tests/trade-integrity.test.mjs) |
| F03/F04/F09 [收盘与 PB 复算](research-evidence.md) | [个股页](../web/app/page.tsx)的 `researchInputs` 汇集收盘依据及[沪深财务](../web/app/lib/financials.ts) / [美股财务](../web/app/lib/usStockFinancials.ts) → [buildResearchEvidence](../web/app/lib/researchEvidence.ts) → [数字核验卡](../web/app/components/ResearchEvidenceCard.tsx)与[样式](../web/app/components/ResearchEvidenceCard.module.css)、[Markdown 报告](../web/app/lib/research.ts) | [数值与来源冲突](../web/tests/research-evidence.test.mjs)、[报告导出](../web/tests/research-report-export.test.mjs) |
| F06/F07 [风险贡献与相关性](portfolio-risk-contribution.md) | [持仓首页](../web/app/components/PortfolioHome.tsx) → [复核报价](../web/app/features/portfolio/reviewPrices.ts) → [风险面板](../web/app/features/portfolio/PortfolioRiskPanel.tsx)与[样式](../web/app/features/portfolio/PortfolioRiskPanel.module.css) → [共同样本、权重与协方差](../web/app/features/portfolio/portfolioRisk.ts) | [贡献、覆盖与相关性](../web/tests/portfolio-risk.test.mjs)、[收盘证据](../web/tests/close-continuity.test.mjs) |
| F05/F10/F12/F13 [产业事件与假设复核](research-event-review.md) | [研究池](../web/app/features/screener/ResearchPoolView.tsx)与[到期复核](../web/app/features/review/ReviewFollowUp.tsx)共用[事件面板](../web/app/features/review/ReviewEvents.tsx)及[样式](../web/app/features/review/ReviewEvents.module.css) → [报道与公告](../web/app/lib/reviewEvents.ts) → [引用校验](../web/app/lib/reviewCitation.ts) → [复盘记录](../web/app/lib/tradingJournal.ts) | [时区、降级与引用](../web/tests/review-events.test.mjs)、[研究池](../web/tests/screener-views.test.mjs)、[复核保存](../web/tests/review-workspace.test.mjs)、[账户往返](../web/tests/review-account-database.test.mjs) |
| F03/F07 同刻量能、换手与披露 | [个股面板](../web/app/components/StockFlowEvidence.tsx)与[样式](../web/app/components/StockFlowEvidence.module.css) → [量能请求](../web/app/features/portfolio/useHoldingTurnover.ts) / [同刻指标](../web/app/features/portfolio/HoldingTurnoverMetric.tsx) / [披露 API](../web/app/api/stock-disclosures/route.ts) → [龙虎榜与股通](../web/app/lib/stockDisclosures.ts) | [量能口径](../web/tests/holding-turnover.test.mjs)、[重试与跨日](../web/tests/holding-turnover-lifecycle.test.mjs)、[披露边界](../web/tests/stock-disclosures.test.mjs) |
| F03/F08 美股分钟及扩展时段 | [美股实时路由](../web/app/api/us-stock-realtime/route.ts) → [分钟源与缓存](../web/app/lib/usMinuteMarket.ts) / [时段与有效性](../web/app/lib/usMinuteSession.ts) → [缺口、零成交与轮询](../web/app/lib/minuteQuality.ts) → [常规盘信号](../web/app/lib/signalEvidence.ts) / [分时段报价和 ETF 信息](../web/app/components/USSessionQuotes.tsx) | [分钟与时段](../web/tests/us-minute-market.test.mjs)、[分钟时钟](../web/tests/minute-evidence-clock.test.mjs) |
| F04 美股 ETF | [基金识别与档案](../web/app/lib/usFundProfiles.ts) → [财务页基金面板](../web/app/components/USFundPanel.tsx) → [美股财务路由](../web/app/api/us-stock-financials/route.ts) → [发行人净值](../web/app/lib/usFundNav.ts) | [档案与净值](../web/tests/us-fund-profiles.test.mjs)、[个股请求](../web/tests/stock-page-lifecycle.test.mjs) |
| F05/F06/F08 报道与预测时点 | [美股多源检索](../web/app/lib/usStockNews.ts) → [归并与报道明细](../web/app/lib/news.ts) → [组合关注列表](../web/app/lib/portfolioWorkbench.ts) / [预测截点](../web/app/lib/predictionNews.ts) / [图表事件](../web/app/lib/research.ts)。组合按市场日回溯，预测按可用时点切片 | [美股新闻](../web/tests/us-stock-news.test.mjs)、[跨市场发布时间](../web/tests/portfolio-workbench.test.mjs)、[预测](../web/tests/next-day-prediction.test.mjs) |
| F05/F08 事件去重 | [新闻解析与事件归并](../web/app/lib/news.ts)的 `announcementKeys`、`repurchaseKeys` 供[来源与进展](../web/app/lib/newsEvents.ts)复用。[公告原文](../web/app/lib/holdingAnnouncements.ts)按文件核时。[隔日预测](../web/app/lib/nextDayPrediction.ts)按[截点](../web/app/lib/predictionNews.ts)重算归并与权重 | [事件边界](../web/tests/news-events.test.mjs)、[预测权重](../web/tests/next-day-prediction.test.mjs) |
| F06/F07 账户稽核与批量监控 | [持仓账本](../web/app/lib/holdings.ts)的 `readPositionBook` → [持仓同步与撤销](../web/app/hooks/useHoldingsSync.ts) → [组合首页](../web/app/components/PortfolioHome.tsx) → [监控面板](../web/app/features/portfolio/PositionMonitor.tsx)（[样式](../web/app/features/portfolio/PositionMonitor.module.css)） | [容量与撤销](../web/tests/portfolio-investor.test.mjs)、[收益覆盖](../web/tests/portfolio-return-coverage.test.mjs) |
| F06/F13 持仓差异、清仓转自选 | [导入预览](../web/app/features/portfolio/HoldingImportPreview.tsx)（[样式](../web/app/features/portfolio/HoldingImportPreview.module.css)） → [逐项对账与提交](../web/app/lib/holdingReconciliation.ts) → [持仓同步](../web/app/hooks/useHoldingsSync.ts)。`confirmCsvCoverage` 复查回执，[工作台](../web/app/components/PortfolioHome.tsx)显示服务器版本和匹配数 | [两市场覆盖、逐项确认与冲突](../web/tests/holding-reconciliation.test.mjs) |
| F06/F07 持仓增减与观察价 | 两个编辑入口共用 [TradeFields](../web/app/components/TradeFields.tsx) 和[成交流水](../web/app/lib/holdingTrades.ts)。[观察价面板](../web/app/features/portfolio/PriceMonitors.tsx) → [校验、去重与状态变化](../web/app/lib/priceMonitor.ts) | [流水与监控](../web/tests/holding-data-integrity.test.mjs)、[交易与补评](../web/tests/round-and-trades.test.mjs) |
| F06/F07 逐只重试与暂估 | [并发与超时](../web/app/features/portfolio/portfolioLoads.ts) → [覆盖率](../web/app/features/portfolio/portfolioFeedStatus.ts) / [价格与收益核验](../web/app/features/portfolio/reviewPrices.ts) → [收益日历](../web/app/lib/portfolioEarnings.ts) | [行情](../web/tests/portfolio-coverage.test.mjs) / [收益](../web/tests/portfolio-return-coverage.test.mjs) |
| F07 收益快照与本轮覆盖 | [observePortfolioEarnings](../web/app/lib/portfolioEarnings.ts) → [持仓版本与收益录制](../web/app/hooks/usePortfolioEarningsRecorder.ts) → [逐日快照详情](../web/app/components/PortfolioEarnings.tsx)及[样式](../web/app/components/PortfolioEarnings.module.css) | [保留与失效](../web/tests/portfolio-earnings.test.mjs)、[回执与重算](../web/tests/portfolio-earnings-recorder.test.mjs) |
| F06/F10 工作台研究复核 | [工作台摘要](../web/app/components/PortfolioWorkbenchSummary.tsx) → [预筛和分级](../web/app/lib/portfolioWorkbench.ts)。与选股共用[候选条件](../web/app/lib/screenerAssessment.ts)和 [useCandidateQuotes](../web/app/features/screener/useCandidateQuotes.ts) → [checkCandidate](../web/app/lib/candidateQuote.ts) | [工作台复核](../web/tests/portfolio-workbench.test.mjs)、[交叉验证](../web/tests/candidate-validation.test.mjs) |
| F03/F07/F08 分钟分型与失效 | [minuteDecision 与 minuteOutcome](../web/app/lib/minuteSignalContext.ts) 供[持仓证据](../web/app/features/portfolio/holdingRowEvidence.ts)与[个股、持仓信号明细](../web/app/components/SignalInspection.tsx)共用 | [多周期、风险与机会](../web/tests/minute-signal-context.test.mjs)、[筛选与导出](../web/tests/portfolio-investor.test.mjs) |
| F03/F07/F08/F10 本地盯盘与 AI | [调度](../web/scripts/monitor.mjs) → [Worker](../web/worker/index.ts) → [接口角色](../web/app/lib/monitorService.ts) → [持仓采集](../web/app/lib/monitorMarket.ts) / [断点和候选](../web/app/lib/monitorStore.ts) / [只读增量](../web/app/lib/monitorBrief.ts) | [服务回归](../web/tests/monitor-service.test.mjs)、[安装](local-monitor.md) |
| F03/F07/F10 共享行情 | [时段调度](../web/app/lib/marketCadence.ts) → [服务端公共快照](../web/app/lib/marketSnapshotCache.ts) → [分钟覆盖](../web/app/lib/minuteCoverage.ts) / [沪深量额旁证](../web/app/lib/cnMinuteEvidence.ts) / [美股零量旁证](../web/app/lib/usMinuteMarket.ts) | [页面刷新](../web/tests/stock-page-lifecycle.test.mjs)、[美股分钟](../web/tests/us-minute-market.test.mjs) |
| F08 原始信号归档 | `GET /api/ai/history` 或 [会话导出](../web/app/api/holding-signals/route.ts) → [分页快照](../web/app/lib/signalArchive.ts) → [本地验档](../web/scripts/verify-signal-archive.mjs) | [版本漂移、截断和隔离](../web/tests/monitor-service.test.mjs) |
| F10 后台选股 | `GET /api/ai/candidates` → [冻结轮次与批次恢复](../web/app/lib/monitorScan.ts) → [排名合并](../web/app/lib/scanRanking.ts) / [策略事件](../web/app/lib/strategyEvidence.ts) | [两市轮次](../web/tests/screener-rounds.test.mjs)、[证据翻页](../web/tests/monitor-service.test.mjs) |
| F08/F13 待投递与确认 | [页面队列](../web/app/lib/signalOutbox.ts) → [回执核对](../web/app/lib/signalReceipt.ts) / [账户投递](../web/app/lib/signalDelivery.ts) → [存储定义](../web/db/monitorSchema.ts)和[迁移 0008](../web/drizzle/0008_monitor.sql) | [旧版升级](../web/tests/holding-signal-timeline.test.mjs)、[恢复和隔离](../web/tests/monitor-service.test.mjs) |
| F08 信号范围、时效和撤回 | [账户、当日及筛选计数](../web/app/lib/holdingSignalStore.ts) → [持仓时间线](../web/app/features/portfolio/HoldingSignals.tsx)（[样式](../web/app/features/portfolio/HoldingSignals.module.css)） → [已加载分类](../web/app/lib/holdingSignalTimeline.ts) / [送达与延迟](../web/app/lib/holdingSignalLatency.ts) / [CSV](../web/app/features/portfolio/holdingSignalCsv.ts) | [跨页计数、迟到与覆盖](../web/tests/holding-signal-timeline.test.mjs)、[分钟时钟](../web/tests/minute-evidence-clock.test.mjs) |
| F06/F08 采集覆盖与分时归档 | [观测覆盖](../web/app/lib/holdingSignalCoverage.ts)核对分钟和尾盘竞价。[时间线请求](../web/app/features/portfolio/useHoldingSignalTimeline.ts)处理写入、重试和分页。[分时归档](../web/app/features/portfolio/useArchivedSignals.ts)按账户、证券、交易日隔离证据 | [竞价覆盖、超时与重试](../web/tests/holding-signal-reliability.test.mjs)、[D1 时间线](../web/tests/holding-signal-timeline.test.mjs) |
| F08 分钟成交回放 | [时间线分页](../web/app/features/portfolio/useHoldingSignalTimeline.ts) → [回放入口](../web/app/features/portfolio/MinuteReplay.tsx)（[样式](../web/app/features/portfolio/MinuteReplay.module.css)） → [事件、盘口与成交](../web/app/lib/minuteReplay.ts) | [读取和重试](../web/tests/minute-replay-ui.test.mjs)、[同批、撤回与成交限制](../web/tests/minute-replay.test.mjs) |
| F02/F08 美股复权与量能 | [美股事件和现金回报](../web/app/lib/usCorporateActions.ts) → [残余跳空](../web/app/lib/usActionReview.ts)、[原始金额](../web/app/lib/usDailyAmount.ts) → [折量](../web/app/lib/dailySignalInputs.ts) | [权益边界](../web/tests/us-backtest-inputs.test.mjs)、[拆股前缀](../web/tests/daily-signal-inputs.test.mjs)、[版本兼容](../web/tests/research-versions.test.mjs) |
| F08/F09 基准与成交核对 | [基准补取](../web/app/lib/benchmarkRecovery.ts) → [个股](../web/app/page.tsx) → [执行限制](../web/app/lib/guideExecution.ts)、[路径与分母](../web/app/lib/signalAudit.ts)、[S 升级](../web/app/lib/v3SellRisk.ts) → [回测卡](../web/app/components/SignalBacktestCard.tsx) | [补取](../web/tests/benchmark-recovery.test.mjs)、[页面](../web/tests/stock-page-lifecycle.test.mjs)、[成交](../web/tests/guide-execution.test.mjs)、[路径](../web/tests/signal-audit.test.mjs)、[升级](../web/tests/v3-sell-risk.test.mjs)、[卡片](../web/tests/backtest-card.test.mjs) |
| F08 [趋势实验与跨市场验证](bs-strategy-research.md) | [趋势公式](../web/app/lib/trendStudy.ts) → [单股面板](../web/app/components/TrendStudy.tsx)及[样式](../web/app/components/TrendStudy.module.css)。离线按[同批信号](../web/scripts/bs-cohort.mjs) → [资金组合](../web/scripts/bs-allocation.mjs)、[季度隔离](../web/scripts/bs-walk-forward.mjs) | [指标与面板](../web/tests/trend-study.test.mjs)、[组合](../web/tests/bs-allocation.test.mjs)、[季度](../web/tests/bs-walk-forward.test.mjs)、[同批验收](../web/reports/bs-optimization-2026-12-31.md) |
| F08 日线 B3–B6+ 与分钟 B3–B5 分组 | [日线分组与滚动统计](../web/app/lib/signalPerformance.ts)、[分钟样本](../web/app/lib/minuteSignalPerformance.ts) → [分钟统计](../web/app/features/portfolio/MinuteReplayStats.tsx) / [日线回测卡](../web/app/components/SignalBacktestCard.tsx) → [共用表](../web/app/components/SignalPerformanceTable.tsx)与[样式](../web/app/components/SignalPerformanceTable.module.css) | [样本及样本外验证](../web/tests/signal-performance.test.mjs) |
| F08/F09 研究视图与分享 | [日期和时效](../web/app/lib/researchWindows.ts)、[参数和信号差集](../web/app/lib/studyView.ts)、[分享预览](../web/app/components/StudyShare.tsx)、[主题样式](../web/app/components/research-tools.css) | [视图与分享](../web/tests/investor-stock.test.mjs)、[个股加载](../web/tests/stock-page-lifecycle.test.mjs) |
| F10 扫描与跟踪阶段 | [选股路由](../web/app/api/screener/route.ts) → [预筛、批次与进度流](../web/app/lib/screenerScan.ts) → [采集说明](../web/app/features/screener/ScanDetails.tsx) / [状态和过滤](../web/app/lib/screenerAssessment.ts) | [扫描诊断](../web/tests/screener-scan.test.mjs) |
| F10 价格窗口与累计排名 | [选股评分](../web/app/lib/screenerData.ts)保留原始前高窗口，[选股页](../web/app/screener/page.tsx)的 `CandidateEvidence` 展示触发与取价证据。[RoundScan](../web/app/features/screener/RoundScan.tsx) → [补评队列、主板筛选和累计排名](../web/app/lib/scanRanking.ts) | [价格窗口](../web/tests/screener-data.test.mjs)、[轮次与补评](../web/tests/screener-rounds.test.mjs) |
| F10 选股断流与证据 | [主扫描](../web/app/lib/screenerData.ts) → [服务端报价断点与补页期限](../web/app/lib/screenerCheckpoint.ts) / [浏览器恢复](../web/app/features/screener/scanRecovery.ts) → [策略证据](../web/app/features/screener/StrategyEvidenceView.tsx) | [补页](../web/tests/screener-checkpoint.test.mjs) / [断流与快照](../web/tests/screener-request-lifecycle.test.mjs) |
| F10/F13 板块与公告、次日跟踪 | [交叉验证](../web/app/features/screener/CandidateValidation.tsx)与[样式](../web/app/features/screener/CandidateValidation.module.css) → [证据采集](../web/app/lib/candidateEvidence.ts) → [排序和留存](../web/app/lib/candidateValidation.ts) | [排序、留存与次日核验](../web/tests/candidate-validation.test.mjs) |
| F10/F11 场景与指数 | [条件与筛选](../web/app/lib/screenerAssessment.ts)、[场景输入](../web/app/features/screener/RiskScenario.tsx)。选股调用 [fetchGlobalIndexFeed](../web/app/lib/globalIndexes.ts) 时设 `includeHistory: false`，现货与代理时段见[美股指数](../web/app/lib/usMarketIndexes.ts) | [市场回归](../web/tests/investor-markets.test.mjs)、[仅获取快照](../web/tests/global-data-integrity.test.mjs) |
| F12/F13 复盘与账户核对 | [到期动作](../web/app/features/review/ReviewFollowUp.tsx)、[洞察](../web/app/features/review/ReviewInsights.tsx)、[焦点核对](../web/app/features/review/useJournalCheck.ts)、[差异](../web/app/lib/accountComparison.ts)、[同步控件](../web/app/components/AccountSync.tsx) | [记录与筛选](../web/tests/review-workspace.test.mjs)、[数据库与复盘](../web/tests/review-account-database.test.mjs) |
| F01/F13 多窗口 | [最近浏览合并](../web/app/lib/recentStocks.ts) / [收益重算](../web/app/hooks/usePortfolioEarningsRecorder.ts) → [版本核对和写入队列](../web/app/lib/accountStorage.ts) | [独立客户端](../web/tests/account-data.test.mjs)、[收益](../web/tests/portfolio-earnings-recorder.test.mjs)、[查询恢复](../web/tests/stock-page-lifecycle.test.mjs) |

### 证据留存与复核

- [0007](../web/drizzle/0007_market_evidence.sql) 和 [Drizzle 表定义](../web/db/marketEvidenceSchema.ts) 对应美股[同日分钟归档](../web/app/lib/usMinuteArchive.ts)、[选股断点](../web/app/lib/scanPersistence.ts)及[持仓盘口与回放](../web/app/lib/holdingSignalStore.ts)。见[跨实例和迁移回归](../web/tests/market-evidence.test.mjs)。
- 美股分批结果经 [mergeRound](../web/app/lib/scanRanking.ts) 合并，再按[策略事件](../web/app/lib/strategyEvidence.ts)重算统计。沪深个股新闻页的[历史查询](../web/app/features/portfolio/HistoricalNews.tsx)独立于评分。

### 盯盘数据的采集、复用与恢复

- [简报 v2](monitor-brief-v2.md)由 [monitorBrief](../web/app/lib/monitorBrief.ts) 批读。查场次与缺口看 [monitorTape](../web/app/lib/monitorTape.ts)，查 B/S 确认与撤回看 [monitorSignals](../web/app/lib/monitorSignals.ts)，查收盘保留与冲突看 [monitorClose](../web/app/lib/monitorClose.ts)。回归见[时段回放](../web/tests/monitor-tape.test.mjs)、[服务契约](../web/tests/monitor-service.test.mjs)。
- 版本及快照校验见 [monitorContract](../web/app/lib/monitorContract.ts)、[构建入口](../web/vite.config.ts)、[调度脚本指纹](../web/scripts/monitor-build.mjs)和[健康检查](../web/tests/monitor-health.test.mjs)。[持仓信号面板](../web/app/features/portfolio/HoldingSignals.tsx)显示页面所用版本。
- 组合风险分母及排除额见 [PortfolioRiskPanel](../web/app/features/portfolio/PortfolioRiskPanel.tsx) 与[风险测试](../web/tests/monitor-risk.test.mjs)。余额冲突导出见 [HoldingImportPreview](../web/app/features/portfolio/HoldingImportPreview.tsx) 和[隔离对账测试](../web/e2e/monitor-evidence.spec.mjs)。

[提醒索引](../web/drizzle/0010_signal_confirmation_window.sql)与[持仓信号表](../web/db/holdingSignalSchema.ts)对应。[盯盘计划](../web/app/lib/monitorStore.ts)与[公共缓存](../web/app/lib/marketSnapshotCache.ts)的收盘补采见[服务测试](../web/tests/monitor-service.test.mjs)。[行情指标与格式化](../web/app/lib/market.ts)、[隔日模型](../web/app/lib/nextDayPrediction.ts)分别见[计算回归](../web/tests/calculation-performance.test.mjs)与[隔日测试](../web/tests/next-day-prediction.test.mjs)。

| 功能 | 实现入口 | 回归 |
| --- | --- | --- |
| F01–F05 [首屏分路重试](stock-initial-load.md)与[债务分项](debt-coverage.md) | [页面](../web/app/page.tsx)、[部分失败样式](../web/app/components/StockInitialLoading.module.css)、[财报](../web/app/lib/financialAnalysis.ts) | [生命周期](../web/tests/stock-page-lifecycle.test.mjs)、[财务](../web/tests/financial-analysis.test.mjs) |
| F02/F03 [报价精度](us-price-verification.md)、[权益与补证](us-history-coverage.md) | [腾讯身份](../web/app/lib/usTencentListing.ts) → [交叉核验](../web/app/lib/usQuoteCrossCheck.ts) / [日线补证](../web/app/lib/usDailySupplement.ts) | [舍入](../web/tests/us-settlement-precision.test.mjs)、[历史](../web/tests/us-history-coverage.test.mjs) |
| F06/F13 [持仓恢复](position-recovery.md) | [账户入口](../web/app/api/account-data/route.ts) → [持仓诊断](../web/app/lib/positionRecovery.ts) → [预览](../web/app/components/PositionRecovery.tsx) | [坏账本与冲突](../web/tests/position-recovery.test.mjs) |
| F07 [冲突撤销](earnings-recovery.md)、[容量保护](earnings-capacity.md) | [记录](../web/app/lib/portfolioEarnings.ts) → [字典编码](../web/app/lib/earningsStorage.ts) | [跨日](../web/tests/portfolio-earnings-conflict.test.mjs)、[容量](../web/tests/earnings-storage.test.mjs) |
| F08 [持续采集](minute-forward-evidence.md)、[投递恢复](signal-delivery-recovery.md) | [账户盘口](../web/app/lib/minuteBookEvidence.ts)、[分组统计](../web/app/lib/minuteForwardStats.ts)、[浏览器队列](../web/app/lib/signalOutbox.ts) | [盘口](../web/tests/minute-book-evidence.test.mjs)、[分母](../web/tests/minute-forward-stats.test.mjs)、[故障](../web/tests/signal-delivery-recovery.test.mjs) |
| F03/F07/F08/F09 [AI 研究](monitor-research.md) | [汇总与 L1](../web/app/lib/monitorResearch.ts)、[风险](../web/app/lib/monitorRisk.ts)、[回放](../web/app/lib/monitorReplay.ts)、[规则](../web/app/lib/monitorVersions.ts)、[离线版本](../web/scripts/monitor-version.mjs) | [接口与命令行](../web/tests/monitor-research.test.mjs)、[风险](../web/tests/monitor-risk.test.mjs)、[回放](../web/tests/monitor-replay.test.mjs)、[版本](../web/tests/monitor-versions.test.mjs) |
| F06/F10 [量能预热](monitor-turnover.md)、[复核](discovery-review.md)、[后台榜单](monitor-rankings.md) | [量能](../web/app/lib/monitorTurnover.ts)、[会话榜单](../web/app/api/screener/monitorRanking.ts)、[轮次](../web/app/lib/monitorScan.ts)、[排序](../web/app/lib/scanRanking.ts) | [持仓采集](../web/tests/monitor-service.test.mjs)、[复核](../web/tests/discovery-review.test.mjs)、[批次](../web/tests/monitor-rankings.test.mjs)、[切换](../web/tests/screener-request-lifecycle.test.mjs) |
| F11 [市场压力](global-pressure.md) | [指数筛选](../web/app/lib/globalIndexes.ts) | [压力时效](../web/tests/fear-gauges.test.mjs) |
| F12 [Trade Intel](trade-intel.md) | [会话接口](../web/app/api/trade-intel/route.ts) → [源页面解析](../web/app/lib/tradeIntelPage.ts) → [去重](../web/app/lib/tradeIntel.ts) → [联查与预览](../web/app/features/review/TradeIntelObservations.tsx)、[样式](../web/app/features/review/TradeIntelObservations.module.css) | [来源与身份](../web/tests/trade-intel-route.test.mjs)、[导入保护](../web/tests/trade-intel.test.mjs) |

## 五条关键调用链

### 个股查询与数据隔离（F01–F05）

```text
app/page.tsx: resolveStockQuery
  → CN/US 身份与端点选择
  → 并发加载历史行情 CSV / 新闻 CSV / 公司财务 JSON（识别为美股 ETF 时跳过公司财务）
      → API 路由参数校验 → 对应 lib 服务端客户端 → 公开上游
      → parseMarketCsv / parseNewsCsv(csv, normalizedCode) / FinancialDataset，分别核对证券身份
  → requestDeadline 统一 15 秒预算（识别、响应体、缓存读取），各面板独立更新与重试
  → requestVersion 与 AbortController 阻止旧查询回写；初始 effect 支持开发模式重放
  → 个股与组合通过 realtimeFeed 复用同页行情，检查 crossCheck 两源状态
  → 另取日 K 和沪深 L1，后者用取数前后快照分段核验金额
  → reviewDailyClose 核对原始日 K 和独立常规收盘报价，dailyRefreshDue 判断重取
  → buildResearchEvidence 汇集常规收盘和 PB 依据，用于核验卡、打印与报告
```

[cnMarketValidation.ts](../web/app/lib/cnMarketValidation.ts) 的 `parseCnStockCode` 供全站检索、沪深行情、财报、新闻和持仓共用。选股还覆盖北交所，只复用日期、数值与 OHLC 校验。[fetchRemoteMarketCsv](../web/app/lib/remoteMarket.ts) 读取日 K、复权因子、市场概要和名称，输出代理 CSV。[aggregateCandles](../web/app/lib/market.ts) 生成图表与研究输入。字段见[数据契约](./data-formats.md)。

[持仓日线缓存](../web/app/features/portfolio/cachedDailyHistory.ts)分别核对个股与持仓两份公开日 K 的证券、采集时点和完整性，见[缓存回归](../web/tests/cached-daily-history.test.mjs)。[日线证据](../web/app/lib/holdingDailyLevels.ts)和[交易日历](../web/app/lib/equitySessions.ts)用于收盘复核。[关键位与量能](../web/app/features/portfolio/HoldingDailyLevels.tsx)和[列表筛选](../web/app/features/portfolio/holdingRowEvidence.ts)共用证据，[行情状态](../web/app/features/portfolio/portfolioFeedStatus.ts)区分报价、分钟和日 K。见[持仓关键位](../web/tests/holding-daily-levels.test.mjs)与[行情覆盖](../web/tests/portfolio-feed-status.test.mjs)。

### 登录、加载与个人数据保存（F13，影响 F06/F07/F09/F10/F12）

```text
layout.tsx → AuthProvider → GET /api/auth/me
  → hydrateAccountStorage(userId) → GET /api/account-data
  → 账户数据就绪后挂载个人界面
  → accountStorage.setItem → 待写队列 → PUT /api/account-data
  → 校验会话用户、请求大小、数据键、revision、mutationId → D1 account_data
  → 逐项核对回执的用户、键、值、mutationId 和递增版本 → 更新已确认快照
```

`accountStorage` 提供页面内存接口，服务器按 `(user_key, key)` 持久化。持仓页和个股编辑共用 `useHoldingsSync`，窗口重新激活或手动核对时只读刷新持仓键。手工写入遇到旧版本保留冲突。未确认写入按原 `mutationId` 重试，只有最近浏览和收益记录可按新版自动重算。账户页备份已确认版本，未确认内容另走待保存数据导出。退出和切号从 [AuthProvider](../web/app/components/AuthProvider.tsx) 的 `logout` 与 `refresh` 开始查。

### 组合报价、收益观察与风险参考（F06/F07）

```text
PortfolioHome → watchlist + holdings → 历史报价/新闻/模型输入
  → createPortfolioRealtimePoller.refresh → realtimeFeed → quoteSnapshot / quoteEvidence
  → reviewPortfolioPrices → 逐只报价、权益事件与分市场交易日盈亏
  → PortfolioRiskPanel 展开后按币种调用 buildPortfolioRisk，不写收益记录
  → realtimeSignals / signalEvidence → HoldingSignals / SignalInspection
  → usePortfolioEarningsRecorder → recordPortfolioEarnings → accountStorage
  → PortfolioEarnings 展示日/月记录
个股持仓 + K 线 → buildHoldingRiskPlan → 风险摘要 + 图表参考线
```

工作区在收益日历关闭时仍记录收益观察。复盘记录与持仓分开保存，编辑复盘不会自动改变持仓。

持仓 [PortfolioHome.tsx](../web/app/components/PortfolioHome.tsx) 将 K 线观测交给 [holdingSignalTimeline.ts](../web/app/lib/holdingSignalTimeline.ts)，经 [持仓信号 API](../web/app/api/holding-signals/route.ts) 和 [holdingSignalStore.ts](../web/app/lib/holdingSignalStore.ts) 写入 D1。[HoldingSignals.tsx](../web/app/features/portfolio/HoldingSignals.tsx) 读取分页和采集证据，使用 [holdingSignalCsv.ts](../web/app/features/portfolio/holdingSignalCsv.ts) 导出同一范围。

持仓辅助数据按需加载。[HoldingTurnoverComparison.tsx](../web/app/features/portfolio/HoldingTurnoverComparison.tsx) 使用 [同刻量能 API](../web/app/api/holding-turnover/route.ts)、[holdingTurnoverSource.ts](../web/app/lib/holdingTurnoverSource.ts) 和 [holdingTurnover.ts](../web/app/lib/holdingTurnover.ts)。[AnnouncementAlignment.tsx](../web/app/features/portfolio/AnnouncementAlignment.tsx) 使用 [公告 API](../web/app/api/holding-announcements/route.ts)、[cninfoAnnouncements.ts](../web/app/lib/cninfoAnnouncements.ts) 和 [holdingAnnouncements.ts](../web/app/lib/holdingAnnouncements.ts)。

### 模型、评分与回测（F08）

[离线基准脚本](../web/scripts/benchmark-calculations.mjs)可载入可信旧版 `web/`，先比较三版指标、回测与预测报告，再交替测量计算耗时。运行方法见[验证指南](ai/verification.md#计算与查询性能)。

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
  → 到期复核时由 ReviewFollowUp 选择引用与判定 → followUpReview 追加历史
  → saveJournal / 草稿键 → accountStorage → account-data API
  → API 再次 parseJournal 校验 → D1
备份 JSON → parseJournalBackup（整包校验账户与确认信息，只提取未删除的复盘项）
  → parseJournal → previewBackup / mergeJournal → 预览新增、重复与冲突 → 确认后保存
  → confirmBackup 复查账户和当前记录 → 重新预览或提交合并结果
```

编辑草稿、已保存记录和历史规则快照分别处理；同页编辑冲突与数据库 revision 冲突也分别处理。详细行为见 [交易复盘说明](./trading-review.md)。

## 横切基础设施与易遗漏入口

- [数据可靠性回归](../web/tests/data-reliability.test.mjs)覆盖[共享行情](../web/app/lib/realtimeFeed.ts)、[组合轮询](../web/app/lib/portfolioRealtimePoller.ts)、[全球指数](../web/app/lib/globalIndexes.ts)和[账户同步](../web/app/lib/accountStorage.ts)。[离线计算基准](../web/scripts/benchmark-public-data.mjs)测指数解析、广度和新闻时间格式化。
- [选股市场时段](../web/app/lib/screenerSession.ts)同时约束[选股数据缓存](../web/app/lib/screenerData.ts)与[响应缓存](../web/app/api/screener/route.ts)，开盘及收盘边界见[两市回归](../web/tests/screener-session-cache.test.mjs)。

[前端改版与验收](frontend-redesign-2026-12-29.md)列出八条路由的操作入口、跨页复验和样本范围。

| 页面及控件 | 实现入口 | 回归重点 |
| --- | --- | --- |
| 访客和身份入口 | [市场入口](../web/app/components/GuestHome.tsx)、[上海](../web/public/shanghai.svg)和[纽约](../web/public/new-york.svg)插图、[品牌图标](../web/public/trendsight-mark.svg)、[登录注册](../web/app/components/AuthForm.tsx) | [首页与导航](../web/tests/site-banner-layout.test.mjs)、[站内返回与账户表单](../web/tests/account-interface.test.mjs) |
| 数据层级与图例 | [颜色与字号](../web/app/apple-refinement.css)、[工作区布局](../web/app/experience.css)、[行情与图例](../web/app/components/market-charts.css)、[财务趋势](../web/app/components/FinancialChart.tsx) | [主题对比度](../web/tests/liquid-glass-style.test.mjs)、[逐根读数](../web/tests/daily-k-hover.test.mjs)、[报告期键盘切换](../web/tests/financial-dashboard.test.mjs) |
| 成交透视表 | [表格外层](../web/app/features/trade-pivot/PerspectiveGrid.tsx)、[引擎与内置控件适配](../web/app/features/trade-pivot/perspectiveRuntime.ts) | [切片与筛选](../web/tests/trade-pivot.test.mjs)、[浏览器验证](ai/verification.md#研究工具验收) |

| 任务 | 优先入口 | 回归关注 |
| --- | --- | --- |
| 行情对比与列表定位 | [个股行情](../web/app/components/StockWorkspaceHeader.tsx)和[八维评分布局](../web/app/apple-refinement.css)、[工作台](../web/app/components/PortfolioHome.tsx)、[候选结果](../web/app/screener/page.tsx)、[市场概览](../web/app/features/global-markets/MarketOverview.tsx)与[涨跌图样式](../web/app/features/global-markets/GlobalWorkspace.module.css)、[复盘记录](../web/app/features/review/ReviewWorkspace.tsx) | [评分与持仓弹窗](../web/tests/card-control-layout.test.mjs)、[选股结果](../web/tests/screener-request-lifecycle.test.mjs)、[现货涨跌榜](../web/tests/global-layout.test.mjs)、[复盘筛选](../web/tests/review-workspace.test.mjs) |
| 桌面首屏、吸顶切页与登录回跳 | [访客首页](../web/app/components/GuestHome.tsx) → [全站导航](../web/app/components/SiteBanner.tsx) → [个股页](../web/app/page.tsx)与[正文布局](../web/app/components/StockWorkspace.module.css)。[共享页签](../web/app/components/WorkspaceTabs.tsx)按面板 ID 定位，登录与个人中心共用 [Auth.module.css](../web/app/components/Auth.module.css) | [桌面切页和窄屏回归](../web/tests/desktop-workspace.test.mjs)、[导航几何](../web/tests/site-banner-layout.test.mjs)、[个股加载与回跳](../web/tests/stock-page-lifecycle.test.mjs)、[列表操作](../web/tests/portfolio-stock-list.test.mjs)。另按[桌面验收步骤](ai/verification.md#桌面布局与交互)测真实尺寸和焦点。 |
| 基础/专业视图、导航状态 | `lib/viewMode.ts`、`hooks/useWorkspaceView.ts`、`components/WorkspaceTabs.tsx`、`WorkspaceTabs.module.css`、`WorkspaceTabIcon.tsx`、`useWorkspaceTabIndicator.ts`、`StockWorkspaceHeader.tsx` | `workspace-navigation.test.mjs`、`workspace-tab-indicator.test.mjs`、`information-architecture.test.mjs`；共享子导航分别适配日夜模式，滑块中断时保留速度，减少动态效果时直接定位；隐藏面板保持挂载，恢复显示和尺寸变化后重新测量。 |
| 主题与全站样式 | [布局](../web/app/layout.tsx)加载 `AppearanceProvider`、`ThemeIconSync`、`globals.css`、`apple.css`、`apple-refinement.css`、`experience.css` 和 [mobile.css](../web/app/mobile.css)。[主题设置](../web/app/lib/appearance.ts)与各面板样式一起核对。[移动导航](../web/app/lib/mobileNavigation.ts)控制横幅折叠与展开，`SiteBanner` 接收 `trendsight:open-search`，子导航使用 `--mobile-banner-offset`。 | [主题切换](../web/tests/appearance-continuity.test.mjs)、[移动布局](../web/tests/mobile-layout.test.mjs)、[体验回归](../web/tests/ux-release-guardrails.test.mjs)、[手机验收](mobile-ux-product-spec.md)。全局手机规则在 820px 及以下生效，各组件另查自身断点。组合通知 `.toast` 的背景和文字分别使用 `--portfolio-surface-solid` 和 `--portfolio-text`，日夜主题都要核对关闭按钮。 |
| 缓存与失败回退 | [请求时限](../web/app/lib/requestDeadline.ts)覆盖网络请求与响应体。[个股请求](../web/app/page.tsx)在网络异常时读取[公共缓存](../web/app/lib/browserCache.ts)。同页同键按写入请求顺序保存，读取时核对响应状态和缓存年龄。报价与分钟另由 [realtimeFeed](../web/app/lib/realtimeFeed.ts) 验证。 | [同键写入与异常分钟](../web/tests/network-integrity.test.mjs)、[超时与取消](../web/tests/request-deadline.test.mjs)、[切换证券](../web/tests/stock-page-lifecycle.test.mjs)、[选股旧快照](../web/tests/screener-request-lifecycle.test.mjs)。分开复核网络异常、整体超时、主动取消与 HTTP 错误，保留旧数据的身份与来源。 |
| 匿名聚合遥测 | `lib/telemetry.ts` → `app/api/telemetry/route.ts` → `db/schema.ts: telemetryDaily` | `account-access-policy.test.mjs`、`api-route-contracts.test.mjs`、`rendered-html.test.mjs`；允许访客，只接收白名单事件聚合，不扩展成个人研究内容采集。 |
| 旧研究状态兼容 | `app/api/research-state/route.ts`、`db/schema.ts: researchStates` | `research-state-route.test.mjs`、`research-state-concurrency.test.mjs`、`holdings-local-only.test.mjs`；不与账户数据主通道混写。 |
| 构建与本地 D1 | `web/package.json`、`web/vite.config.ts`、`web/worker/index.ts`、`web/scripts/migrate-local-d1.mjs`、`Makefile` | `pnpm test` 先构建；单测按 [验证指南](./ai/verification.md) 区分是否依赖产物。 |

## 本地图的维护边界

- 功能 ID 保持稳定；移动代码时更新路径与调用链，不因展示名称变化随意重新编号。
- 新增页面、API、存储键或跨功能依赖时，在对应行补充入口和验证路径；新增业务口径写入 [功能研究地图](./feature-research-map.md) 与 [领域约束](./ai/domain-invariants.md)。
- `docs/` 和 `web/reports/` 下带日期的验证报告是历史证据，不能覆盖本地图中的当前实现；冲突时重新读源码并记录核验日期。
