# 技术架构与数据流

本页解释运行边界与数据流。查找具体功能先用 [代码地图](code-map.md)，理解研究口径用 [功能研究地图](feature-research-map.md)，接任务先读 [AI 上下文入口](ai/README.md)。路径和符号以源码为准。

## 运行时与入口

TrendSight 的应用代码都在 `web/`。页面使用 Next.js App Router 约定与 React；实际开发、构建、预览命令调用 **vinext**，由 Vite 与 Cloudflare 插件生成 Worker 产物，并非直接运行 `next dev` / `next build`。

| 层 | 入口 | 职责 |
| --- | --- | --- |
| 工具链 | [package.json](../web/package.json)、[vite.config.ts](../web/vite.config.ts) | Node.js 22.13+、pnpm 10；React、vinext、Cloudflare Vite 插件 |
| HTTP 入口 | [worker/index.ts](../web/worker/index.ts) | `/_vinext/image` 图片优化；其他请求交给 vinext App Router handler |
| 路由保护 | [middleware.ts](../web/middleware.ts)、[accessPolicy.ts](../web/app/lib/accessPolicy.ts) | API / 页面访问策略、数据库会话校验、受保护写请求的同源检查 |
| 全局 UI | [layout.tsx](../web/app/layout.tsx) | `AuthProvider` → `AppearanceProvider` → 页面；主题初始化及全局样式 |
| 页面与功能 | [app/page.tsx](../web/app/page.tsx)、[app/features](../web/app/features)、[app/components](../web/app/components) | 页面编排、功能状态、共享界面；根页面同时承载组合首页与个股工作台 |
| 服务端接口 | [app/api](../web/app/api) | 请求校验、上游适配、账户持久化；每个 `route.ts` 是接口入口 |
| 领域与适配 | [app/lib](../web/app/lib) | 既有纯解析/计算，也有外部客户端和浏览器状态模块；不能把整个目录视为同一运行环境 |
| 数据库 | [db/index.ts](../web/db/index.ts)、[db/schema.ts](../web/db/schema.ts)、[db/accountSchema.ts](../web/db/accountSchema.ts) | `cloudflare:workers` 的 `env.DB` → Drizzle/D1；个人数据表单独定义于 `accountSchema.ts` |

```mermaid
flowchart LR
    UI["浏览器页面 / 功能组件"] --> API["同域 /api/*"]
    UI --> MODEL["CSV 解析 / 指标 / 研究模型"]
    UI --> CACHE["公开行情、新闻和选股快照的 Cache API 缓存"]
    UI --> FEED["证券键隔离的页面内实时行情"]
    FEED --> API
    API --> AUTH["会话身份与请求校验"]
    AUTH --> CLIENT["服务端数据客户端"]
    CLIENT --> SOURCES["新浪 / 东方财富 / 腾讯 / 搜狐 / SEC / Cboe / 巨潮 等"]
    AUTH --> DB["Drizzle → D1"]
    DB --> STATE["账户 / 会话 / 个人状态 / 旧研究状态 / 遥测"]
```

应用数据请求通过同域 API；外部行情协议、请求头与解析集中在客户端模块。用户点击新闻原文等外链不属于这条数据获取链路。

## 页面到数据的主要链路

### 个股研究

1. [app/page.tsx](../web/app/page.tsx) 的 `resolveStockQuery` 识别名称/代码，`security.ts` 规范化市场身份。
2. `fetchStockData` 为该市场选择端点，并行加载历史行情 CSV、新闻 CSV、基本面 JSON，各区域独立完成或报错。[识别为美股 ETF](../web/app/lib/usFundProfiles.ts) 时省略公司财务查询。已登记产品的[基金面板](../web/app/components/USFundPanel.tsx)在财务页单独核对[发行人净值](../web/app/lib/usFundNav.ts)。
3. `parseMarketCsv` → `aggregateCandles` → 指标/研究模型 → 图表与研究组件。美股 CSV 由 [usStockMarket.ts](../web/app/lib/usStockMarket.ts) 合并日线和权益信息。保留原始价格序列供 [收盘复核](../web/app/lib/dailyCloseReview.ts) 使用，复权序列供图表使用。[新闻解析](../web/app/lib/news.ts)在汇总情绪前归并事件，[事件卡](../web/app/lib/newsEvents.ts)展示各来源和披露阶段。[预测](../web/app/lib/predictionNews.ts)按截点从原报道重做归并。
4. 个股与组合共用 [realtimeFeed.ts](../web/app/lib/realtimeFeed.ts) 的报价和分钟快照。[realtimeDailyCandle.ts](../web/app/lib/realtimeDailyCandle.ts)、[closedMarketDay.ts](../web/app/lib/closedMarketDay.ts) 合并沪深日 K。组合的 [reviewPrices.ts](../web/app/features/portfolio/reviewPrices.ts) 从原始报价和持仓派生权益复核结果，不改写行情缓存。
5. 一次查询共用 15 秒整体预算，覆盖证券识别、行情/新闻/财务 fetch、响应体和缓存读取；`requestDeadline.ts` 即使遇到忽略取消的 Promise 也会结束等待。超时显示可重试错误，已经成功的数据区域保留。切换标的或卸载时使用 `AbortController` 与请求版本判断，避免旧响应覆盖新标的；初始加载 effect 支持开发模式重放。
6. `signalEvidence.ts` 从分钟与日 K 生成信号明细。持仓与个股共用 `SignalInspection`，[minuteSignalContext.ts](../web/app/lib/minuteSignalContext.ts) 叠加多周期复核，不改原信号与时间线。个股 A 股分时面板另从 [levelOneFlow.ts](../web/app/lib/levelOneFlow.ts) 解析 L1 CSV，登录后可展开 [StockFlowEvidence.tsx](../web/app/components/StockFlowEvidence.tsx) 查询同刻量能与披露。
7. [dailyFinality.ts](../web/app/lib/dailyFinality.ts) 保留基准和选股研究评分的日 K 定稿规则。个股和组合取得原始日 K 后还需核验独立收盘报价。个股收到常规收盘报价后刷新基准。V3 仅在个股日线手动启用，使用所选指数或 ETF 作为同步基准。持仓时间线、实时分钟图及选股继续使用默认规则。
8. 从组合进入个股时，`Home` 保留当前账户工作台及视图参数。[workspaceNavigation.ts](../web/app/lib/workspaceNavigation.ts) 记录持仓行或时间线条目的视口位置，返回时优先还原锚点，缺失时退回原滚动位置。切号、整页重载或外部链接不保证恢复。

### 行情缓存与重试

- 共享实时行情限同一浏览器页面，按证券键复用在途请求和最多 128 份内存快照。行情请求含响应体限时 25 秒，最后一个请求者退出才取消。持仓每 5 秒检查，个股前台交易中每秒、其余每 15 秒刷新。报价失败或交易中分钟异常约 3 秒重试，恢复前台时复查。美股盘后、夜盘、盘前和休市时，单独的分钟异常不加快报价刷新。沪深可请求 `includeMinuteFallback`，美股并行取得报价和[常规盘分钟](../web/app/lib/usMinuteMarket.ts)。
- 美股分钟在同一服务实例按证券缓存，通常复用 10 秒。常规盘或提前收盘结束至少一分钟后采集的历史缺口、零成交或[双源补缺](data-sources.md#美股价格权益与时段)序列，最多复用 5 分钟，保留原采集时间。下一交易日开盘后跳过前一交易日的缓存。此策略不缓存实时报价。持仓和个股只展示双源曲线与覆盖说明，有同日合格旧曲线时保留旧曲线，直到取得合格单源数据。
- 报价与分钟分别保留来源和时间。[分钟检查](../web/app/lib/minuteQuality.ts)供行情回退、共享快照和信号计算复用。刷新异常时，个股与持仓保留同证券同日上次合格的分钟快照及其采集时间。没有合格快照时可展示实际取得的残缺曲线。两种情况都暂停分钟 B/S，持仓不提交该周期观察。独立分钟数据不能补造盘口或前收。
- 日 K 另由 `dailyRefreshDue` 判断复查时机，可见页面每 15 秒检查。跨过收盘立即重取，未核实时在收盘后首 10 分钟、首小时剩余时间、之后分别间隔 1、5、30 分钟。成功后停止，非交易日不持续轮询。个股仅重新获取日 K，15 秒预算，保持视窗和其他面板。组合使用[最多四路并发队列](../web/app/features/portfolio/portfolioLoads.ts)，每路完成即取下一只，盘中保留 15 分钟更新频率。单只日 K 含正文和重试共 25 秒。网络异常、408 或 5xx 可在 800 毫秒后重试一次，429 或带 Retry-After 不自动重试。报价和分钟使用独立的共享行情通道。
- [美股日 K 服务](../web/app/lib/usStockMarket.ts)并发读取可选的部署方 HTTPS 接口 `US_OFFICIAL_CLOSE_URL`，与 `US_OFFICIAL_CLOSES` 合并后按证券、交易日、交易所和发布时间校验，仅把当前证券和返回日期的公开字段写入 CSV。[美股收盘核验](../web/app/lib/usCloseEvidence.ts)在个股与持仓共用。与新浪日 K 并行读取最近完整会话的 Yahoo Finance 公开记录。冲突未取得独立证据时按日 K 节流规则重试，已有官方或公开交叉证据时停止当日自动复核，可手动刷新。按[分级规则](ai/domain-invariants.md)仅恢复估值时仍隔离日 K。
- [收盘证据](../web/app/lib/closeContinuity.ts)只随已挂载的个股或工作台保留。组合的 [updatePortfolioFeeds](../web/app/features/portfolio/portfolioClose.ts) 在每次证据变动时保存已核验的报价与日 K 对。刷新失败时仍按原采集时点和当前持仓重算，禁止用部分新响应拼出定稿状态。原始请求的失败状态、重试和覆盖统计独立保留。完整重载后须重新核验，收益日历可另示账户保存的旧快照。
- L1 请求独立于报价、分钟和日 K。取得沪深快照后自动准备同证券同日文件，统计和下载共用。前台交易中及收盘至 15:30 间隔约一分钟刷新。单次 30 秒，网络、超时、5xx 或解析失败时隔 1.2 秒重试一次。切股取消，截止倒退或失败保留同日旧快照并提示过期。

相关契约：`market.ts` 的 `TickRow` / `Candle` / `ParsedDataset`，`news.ts` 的 `ParsedNewsDataset`，`financials.ts` 的 `FinancialDataset`，`realtimeMarket.ts` 的 `RealtimeSnapshot`。字段含义见 [数据格式](data-formats.md)，上游限制见 [数据来源](data-sources.md)。

### 选股、全球市场与个人工作区

- [screener/page.tsx](../web/app/screener/page.tsx) → `GET /api/screener?market=CN|US` → `screenerData.ts`；聚合行情、日 K、指数与研究评分。可复用已完成快照与已解析的报价页，不跨 HTTP 请求复用在途 Promise；每次请求独立取消，`request.signal` 沿分页、历史、财务、指数及其依赖透传，取消后停止队列/重试且不写入快照缓存。路由和数据函数各有 25 秒上限，浏览器为 30 秒，响应体读取也在预算内。跨层契约是 [screenerTypes.ts](../web/app/lib/screenerTypes.ts) 的 `ScreenerFeed`。
- 行情、基准等首阶段上限 12 秒，候选日 K 评分限扫描开始后的前 20 秒，单个报价分页或候选最多 4 秒。阶段超时尽量交付已完成样本。见[数据流程](../web/app/lib/screenerData.ts)。
- [报价断点](../web/app/lib/screenerCheckpoint.ts)保留解析后的主批报价页和同轮补评所需的市场背景，限同源、同会话、同市场及同一市场当地日期。实例内至多六个，正常返回时尝试镜像到 Worker 本地 Cache API。若实例已回收且镜像缺失，需重新刷新。补缺页限首次开始后 5 分钟，后采页优先，按代码去重，重取候选历史，另起排名。符合[版本条件](data-formats.md#json-接口)的完整 A 股报价可单独延长评分期限，不再追加报价。
- [同轮评分](../web/app/features/screener/RoundScan.tsx)由打开的选股页驱动。两市均可选择补评下一批或连续评分，沪深主板和尾盘主板模式在报价页齐全后自动开始。两条并行队列从同一待评列表领取互不重复的批次，逐批检查令牌、模型、请求名单、覆盖和有效期再合榜，暂停或换轮时丢弃迟到结果。完成数与实测速率用于估计剩余时间。每个 Worker 实例最多缓存 24 个全数评分成功、未超时的补评批次，校验会话后按轮次、模型及有序名单命中，不续期。
- 选股分页或候选历史出现失败时，`diagnostics.incomplete/warnings` 明确记录缺口；部分结果最多缓存 20 秒，HTTP 使用 `no-store`，页面可重试且保留已有快照。完整快照仍按 CN 90 秒 / US 120 秒复用；上游普通失败可回退 15 分钟内旧快照并标注，整体超时或取消不进行此回退。
- 并发选股请求按快照 `fetchedAt` 防止旧结果覆盖新缓存；某请求失败时优先读取其他请求刚生成的有效快照，不能用开始请求时捕获的旧缓存覆盖或降级新结果。
- [选股路由](../web/app/api/screener/route.ts)按 `Accept` 切换 JSON 或 NDJSON。[screenerScan.ts](../web/app/lib/screenerScan.ts) 汇总抽样与进度，浏览器等到终态才接受结果。八维研究有最多 8 秒的独立上限，并为主流程预留 1.5 秒，超限只返回已完成项且标记不完整。两市页面请求本轮令牌，跳过共享快照缓存，后续批次独立计时并只读取指定证券的日 K 和研究资料。浏览器按同轮令牌、模型和报价覆盖校验后合榜。两市均以本轮已评分证券重排，按市场分别保留当前页的累计结果。无令牌的普通补充请求独立排名。
- [候选验证](../web/app/features/screener/CandidateValidation.tsx)由用户另行触发。[candidateEvidence.ts](../web/app/lib/candidateEvidence.ts) 每次最多并行 3 只，单只上限 18 秒，可取消。查询量能和公告不占主扫描预算。按市场明确留存当日排名后，次日核验只补查原名单中的缺失结果。
- [global-markets/page.tsx](../web/app/global-markets/page.tsx) → `GET /api/global-indexes` → `globalIndexes.ts` / `usMarketIndexes.ts`；响应契约是 `GlobalIndexFeed`。 [全球日历](../web/app/lib/globalMarketCalendars.ts)与[中美交易日历](../web/app/lib/equitySessions.ts)以快照采集时刻判定各场所当地时段。地图、区域视图、交易所计数和开市广度共用时段口径。
- 组合报价由 `quoteSnapshot.ts` 合并，[行情覆盖](../web/app/features/portfolio/portfolioFeedStatus.ts)基于原始快照计算，[估值和收益](../web/app/features/portfolio/reviewPrices.ts)另行核验股数、价格、权益及日 K。`quoteEvidence.ts` 提供逐只状态与分市场日收益口径。日 K 关键位可先读同证券已缓存的公开数据。持仓工作区提交实际评估过的分钟 K 和日 K 至 [持仓信号接口](../web/app/api/holding-signals/route.ts)，由 D1 保存采集覆盖、时间线和已读进度。当天实际核验过的 K 线可以恢复为已采集证据。
- [时间线钩子](../web/app/features/portfolio/useHoldingSignalTimeline.ts)保留当前页面的待上传队列，联网、聚焦或定时重试。关闭页面后不能还原未采集过程。[分钟回放](../web/app/features/portfolio/MinuteReplay.tsx)在 45 秒内按同一版本读取所有分钟页。分页冲突从头重读，连续冲突、超时和空记录都在按钮附近显示反馈。无盘口时只核查时序，有本地盘口文件时才模拟执行。日线回测、分钟模拟成交与价格路径分组验证各自独立。
- 组合、自选、持仓、复盘和偏好 → `accountStorage` 内存门面 → `/api/account-data` → D1；复盘领域模型和导入校验在 `tradingJournal.ts`。复盘具体流转见 [交易复盘](trading-review.md)。

## API 导航

下表列出支持的业务方法；股票接口的 `GET` 通常只返回 405。认证访问以 `accessPolicy.ts` 为准，不能仅凭路由是否直接调用鉴权函数判断它是否公开。

| 路由与方法 | 主要源码 / 数据契约 | 会话 |
| --- | --- | --- |
| `POST /api/local-stock-lookup`、`/api/us-stock-lookup` | `stockLookup.ts` / `usStockLookup.ts`；代码与名称 JSON | 访客可用 |
| `POST /api/local-stock-data`、`/api/us-stock-data` | `remoteMarket.ts` / `usStockMarket.ts`；行情 CSV → `market.ts` | 访客可用 |
| `POST /api/local-stock-news`、`/api/us-stock-news` | `remoteNews.ts` / `usStockNews.ts`；新闻 CSV → `news.ts` | 访客可用 |
| `POST /api/local-stock-financials`、`/api/us-stock-financials` | `financials.ts` / `usStockFinancials.ts` 返回 `FinancialDataset`，已登记美股 ETF 由[路由](../web/app/api/us-stock-financials/route.ts)返回[基金资料](data-formats.md#美股-etf-财务) | 访客可用 |
| `POST /api/realtime-market`、`/api/us-stock-realtime` | `realtimeMarket.ts` / `usStockRealtime.ts`；`RealtimeSnapshot` | 访客可用 |
| `POST /api/local-stock-trades` | `dailyTrades.ts`；当日 Level-1 成交明细 CSV | 访客可用 |
| `GET /api/screener`、`/api/global-indexes` | `screenerData.ts` / `globalIndexes.ts`，选股支持 NDJSON 进度流，两者均支持 JSON | 必须登录 |
| `GET /api/auth/me`；`POST /api/auth/register`、`login`、`logout`、`password`；`PATCH /api/auth/profile` | [auth 路由](../web/app/api/auth)、`authServer.ts`、`authClient.ts` | 中间件放行；各 handler 执行自己的身份与输入检查 |
| `GET/PUT /api/account-data` | `accountData.ts` 的键白名单、`AccountDataEntry` / `AccountDataWrite` | 必须登录 |
| `GET/POST /api/holding-signals` | [持仓信号路由](../web/app/api/holding-signals/route.ts)、[时间线契约](../web/app/lib/holdingSignalTimeline.ts) | 必须登录；POST 校验同源 |
| `GET /api/holding-turnover`、`/api/holding-announcements` | 持仓详情按需拉取同刻量能、同行或信号日期附近的原始公告 | 必须登录 |
| `GET /api/stock-disclosures` | [stockDisclosures.ts](../web/app/lib/stockDisclosures.ts) 查询同日龙虎榜和沪深股通十大成交股 | 必须登录 |
| `GET/PUT /api/research-state` | 旧研究状态兼容接口，`route.ts` 内 `sanitizeState` / `sanitizeStoredState` | 必须登录 |
| `POST /api/telemetry` | `telemetry.ts`、路由内事件白名单；每日次数和耗时汇总 | 访客可用，只接受匿名聚合事件 |

新增或调整接口时，一起检查路由校验、客户端调用、领域类型、解析器和 [api-route-contracts.test.mjs](../web/tests/api-route-contracts.test.mjs)，不要只改响应样例。

## 账户隔离与持久化

当前身份链路是 `authServer.getAuthenticatedUser` → `serverIdentity.resolveUserKey`；身份来自数据库会话，不采信外部邮箱头或 `local-preview`。登录/注册、资料与密码逻辑集中在 [authServer.ts](../web/app/lib/authServer.ts)。

登录限流使用 15 分钟固定窗口：每邮箱 10 次、每 IP 60 次。达到限制返回 `429 / RATE_LIMITED`，同时用 `Retry-After` 与 `retryAfterSeconds` 提供当前窗口剩余秒数；客户端将安全限流与账号/密码错误分别提示，不承诺等待一分钟即可恢复。

| 表 | 定义 | 语义 |
| --- | --- | --- |
| `users`、`auth_sessions`、`auth_rate_limits` | `db/schema.ts` | 用户资料、加盐密码哈希、会话令牌哈希及过期时间、认证限流 |
| `account_data` | `db/accountSchema.ts` | `(user_key, key)` 复合主键，存储个人工作区与偏好；键白名单在 `accountData.ts` |
| `holding_signal_timelines`、`holding_signal_series`、`holding_signal_records`、`holding_signal_daily_coverage` | [holdingSignalSchema.ts](../web/db/holdingSignalSchema.ts)、[时间线迁移](../web/drizzle/0004_holding_signal_timeline.sql)、[覆盖迁移](../web/drizzle/0005_holding_signal_daily_coverage.sql)、[复核时间迁移](../web/drizzle/0006_holding_signal_review_times.sql) | 采集启用、已读进度、按日评估范围、逐 K 线证据、首次确认与最近复核 |
| `research_states` | `db/schema.ts` | 旧版研究接口保留；读写均使用真实会话，清理旧持仓载荷，不能作为新的持仓持久化入口 |
| `telemetry_daily` | `db/schema.ts` | 白名单事件的按日汇总，不保存股票查询或研究正文 |

[AuthProvider.tsx](../web/app/components/AuthProvider.tsx) 先确认会话，再 `hydrateAccountStorage(user.id)`，完成后才挂载工作区。账户切换、会话失效时清空内存，并通过账户 key 重新挂载子树；尚未保存的编辑可在内存中保留为原账户的临时备份。

[accountStorage.ts](../web/app/lib/accountStorage.ts) 虽暴露 `getItem/setItem/removeItem`，实际是**内存 + 账户 API**，不是 Local Storage。`PUT` 必须匹配会话用户、数据键和 `revision`；`mutationId` 支持丢失响应后的幂等重试，冲突返回 409，不静默覆盖新数据。不同数据键的失败可独立重试。持仓保存通过 [useHoldingsSync.ts](../web/app/hooks/useHoldingsSync.ts) 展示已确认版本、服务器条数和 UTC 更新时间，并支持逐键核对。新个人数据键需加入白名单并检查跨账户、并发和错误恢复。

[holdingSignalStore.ts](../web/app/lib/holdingSignalStore.ts) 在同一 D1 批处理中应用信号观察与评估时点。账户、证券、周期、交易日及 K 线时点共同标识一条信号。较旧的观察不能回滚已经处理的新状态。信号变化追加证据和更新时间，重新拉取内容一致的 K 线不增加时间线条目，也不重置其已读状态。

[持仓对账](../web/app/lib/holdingReconciliation.ts)提交前重读账户持仓和涉及的自选。[批量监控](../web/app/features/portfolio/PositionMonitor.tsx)复用持仓行情与逐行判断，不另开逐股请求。持仓与归档通过同一持仓键写入，仅清仓不新增自选。清仓转自选先核对并保存自选，再通过持仓钩子写入持仓。两个键有各自回执，未提供跨键事务。信号版本、恢复、失效、送达字段复用既有变更 JSON。D1 在分页前按账户未读版本范围聚合最新状态，选股跟踪使用 [accountData.ts](../web/app/lib/accountData.ts) 白名单中的分市场键，均无新增表。

### 浏览器与服务端缓存

- 个人数据不写共享的 Local Storage；数据库响应使用 `private, no-store` 或 `no-store`。
- [browserCache.ts](../web/app/lib/browserCache.ts) 使用 Cache API 的 `ticklens-research-v2` 保存成功的公共行情/新闻 CSV，默认有效期七天。`fetchStockData.requestCsv` 仅在预算尚未结束的网络异常时回退，缓存读取受同一预算约束；HTTP 错误、取消和整体超时不回退。缓存写入不阻塞页面加载。财务与账户数据不走该回退。
- [选股恢复](../web/app/features/screener/scanRecovery.ts)按市场分开保存公开主批完整结果 `screener-completed`（七天）、部分结果 `screener-partial`（十五分钟）和有样本的策略证据 `screener-evidence`（七天）。保留原日期、时点和续扫标识，剔除断点及本轮令牌。历史结果只能按原时点查看。账户筛选、手动留存的排名和次日核验不进入该缓存。
- 上游客户端的模块级缓存与响应缓存头用于公共行情复用，不是持久数据库，也不保证跨 Worker 实例共享。
- `ticklens.*` 存储键、缓存名与部分响应头是兼容性标识。产品名为 TrendSight，不能仅为统一命名而批量替换它们。

持仓及自选按证券独立轮询，慢请求只占用本证券。当日 K 失败或回退时保留最后成功记录并单独重试。账户持仓值内的可选 `trades` 与余额通过同一 revision 提交，监控条件及最近变化另用 `ticklens.price-monitors.v1`。两者均沿用账户数据 API 的冲突与重试机制。分时首见及撤回从既有信号变更链读取，不增加表。

## 构建与迁移边界

`pnpm dev` 先运行 [migrate-local-d1.mjs](../web/scripts/migrate-local-d1.mjs)，通过 [wrangler.local.jsonc](../web/wrangler.local.jsonc) 幂等应用本地 SQL 迁移，再启动服务。本地默认存储根是 `.wrangler/state`，Wrangler 在其下使用 `v3/d1`。

[drizzle.config.ts](../web/drizzle.config.ts) 从 `db/*.ts` 生成 SQLite/D1 迁移。`pnpm build` 只构建和打包；[sites-vite-plugin.ts](../web/plugins/sites-vite-plugin.ts) 将 `.openai/hosting.json` 和 `drizzle/` 复制到 `dist/.openai/`，不会替代目标 D1 的迁移应用，也不会自动发布。独立部署须使用自己的托管项目和数据库。

## 修改时必须保留的边界

- A 股与美股使用各自端点和适配模块；`security.ts` 统一身份，美股持久键使用 `US:` 前缀。原币金额按 CNY / USD 分开统计；组合首页另按显式、可编辑的 USD/CNY 汇率展示人民币合计。跨日时仅合计成本和市值，保留各市场单日原币盈亏。
- CSV 日 K 代理记录、Level-1 明细、财务报告和实时快照含义不同；修改计算前先读 [领域约束](ai/domain-invariants.md)。
- `app/page.tsx`、`market.ts`、`screenerData.ts` 是大型编排/领域入口；修改符号前按 `AGENTS.md` 做影响分析，再读取具体调用链。
- UI 样式同时来自全局层和 CSS Modules；静态源码测试不能证明真实布局效果，界面改动还需浏览器验证。
- 每次功能、API、持久化、运行命令或研究口径改动，同步 [相关文档](ai/documentation-maintenance.md) 和 [验证选择](ai/verification.md)，保持上下文可追踪。

## 跨页面核对与状态隔离

- 搜索使用原有两个查询端点的多候选分支。单条检索仍服务行情、新闻与财务。美股交易所目录只缓存公开代码与场所。多个候选按市场和代码选择，UI 失焦或更换输入后取消旧请求。
- [研究参数](../web/app/lib/studyView.ts)以同一份参数生成命名视图和公开链接。叠图源与计算基准相同时复用数据。账户中的自定义名称、持仓和复盘不进入链接。公开链接打开后按接收侧行情重新计算。
- [收益录制器](../web/app/hooks/usePortfolioEarningsRecorder.ts)以同源浏览器锁串行处理自动写入。跨设备仍以 D1 的版本校验为准。复盘重新激活时只读核对。远端版本前进时，本地无编辑可刷新，有未提交变化则保留待对照项。见[复盘和账户](investor-journal-implementation.md)。
- 恢复视图、自选、汇率和选股预设只读。实际查询成功后才记录最近浏览。账户客户端仅允许最近浏览和收益观察显式选择 409 重算，须确认同一账户代次及更高版本，每轮每键最多重查两次。[最近浏览](../web/app/lib/recentStocks.ts)按证券键保留最新时间的 20 只，收益先采纳可解析的远端记录再按最新持仓重算。手工写冲突保留待写内容和差异预览，网络丢包仍按原 `mutationId` 重试。
