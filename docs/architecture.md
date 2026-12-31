# 技术架构与数据流

本页解释运行边界与数据流。查找具体功能先用 [代码地图](code-map.md)，理解研究口径用 [功能研究地图](feature-research-map.md)，接任务先读 [AI 上下文入口](ai/README.md)。路径和符号以源码为准。

## 运行时与入口

TrendSight 的应用代码都在 `web/`。页面使用 Next.js App Router 约定与 React；实际开发、构建、预览命令调用 **vinext**，由 Vite 与 Cloudflare 插件生成 Worker 产物，并非直接运行 `next dev` / `next build`。

| 层 | 入口 | 职责 |
| --- | --- | --- |
| 工具链 | [package.json](../web/package.json)、[vite.config.ts](../web/vite.config.ts) | Node.js 22.13+、pnpm 10；React、vinext、Cloudflare Vite 插件 |
| HTTP 入口 | [worker/index.ts](../web/worker/index.ts) | 图片优化、[本机服务鉴权](../web/app/lib/monitorService.ts)，其他请求交给 vinext App Router handler |
| 路由保护 | [middleware.ts](../web/middleware.ts)、[accessPolicy.ts](../web/app/lib/accessPolicy.ts) | API / 页面访问策略、数据库会话校验、受保护写请求的同源检查 |
| 全局 UI | [layout.tsx](../web/app/layout.tsx) | `AuthProvider` → `AppearanceProvider` → 页面。[主题与基础控件](../web/app/apple-refinement.css)定义文字、面板与操作色，[行情图样式](../web/app/components/market-charts.css)控制图例与窄屏读数，各页面再用 CSS Modules 组织布局。 |
| 页面与功能 | [app/page.tsx](../web/app/page.tsx)、[app/features](../web/app/features)、[app/components](../web/app/components) | 页面编排、功能状态、共享界面；根页面同时承载组合首页与个股工作台 |
| 服务端接口 | [app/api](../web/app/api) | 请求校验、上游适配、账户持久化；每个 `route.ts` 是接口入口 |
| 领域与适配 | [app/lib](../web/app/lib) | 既有纯解析/计算，也有外部客户端和浏览器状态模块；不能把整个目录视为同一运行环境 |
| 数据库 | [db/index.ts](../web/db/index.ts)、[db/schema.ts](../web/db/schema.ts)、[db/accountSchema.ts](../web/db/accountSchema.ts) | `cloudflare:workers` 的 `env.DB` → Drizzle/D1；个人数据表单独定义于 `accountSchema.ts` |

```mermaid
flowchart LR
    UI["浏览器页面 / 功能组件"] --> API["同域 /api/*"]
    UI --> MODEL["CSV 解析 / 指标 / 研究模型"]
    UI --> CACHE["公开行情、新闻和选股快照的 Cache API 缓存"]
    UI --> FEED["个股与组合共享的页内实时行情"]
    UI --> PIVOT["成交透视 /trade-pivot"]
    PIVOT --> GRID["同源 WASM 与浏览器 Worker"]
    MODEL --> STUDY["研究版本 JSON 与 Markdown"]
    FEED --> API
    API --> POLICY["访问策略与请求校验"]
    POLICY -->|访客可用| CLIENT["服务端数据客户端"]
    POLICY -->|受保护请求| AUTH["数据库会话校验"]
    AUTH -->|选股、全球市场等| CLIENT
    CLIENT --> SOURCES["新浪 / 东方财富 / 腾讯 / 搜狐 / SEC / Cboe / 巨潮等"]
    AUTH --> DB["Drizzle → D1"]
    POLICY -->|认证与匿名遥测| DB
    DB --> STATE["账户 / 会话 / 个人状态 / 旧研究状态 / 遥测"]
```

浏览器通过同域 API 请求数据。上游行情协议、请求头与响应解析集中在服务端适配模块。用户点击新闻原文等外链不属于这条数据获取链路。

## 控件与面板布局

[共享样式](../web/app/apple-refinement.css)定义控件的最小高度。普通操作、输入框和下拉框使用 `--control-height`（40px），紧凑工具及分段按钮使用 `--control-compact-height`（34px）。在 820px 及以下或粗指针设备上，两者均为 44px。登录注册页的整组表单统一为 44px，容纳密码显示按钮。

- [视图切换](../web/app/components/ViewModeSwitch.module.css)的外框高度 `--segment-height` 包含按钮、两侧各 2px 内边距和 1px 边框，桌面为 40px，触控为 50px。同排操作对齐外框。选中项用面板底色、强调色文字和细边框，切换时保留相同的边框宽度。导航页签仍使用[活动下划线](../web/app/components/WorkspaceTabs.module.css)。
- 普通控件、内嵌信息框与外层面板分别使用 `--platform-control-radius`、`--platform-inset-radius` 和 `--platform-panel-radius`。同排卡片随内容伸展，标题、读数和操作需跨卡片对齐时可共享网格行。窄屏允许换行，长提示和错误信息应保留完整内容。
- 检查[全站布局回归](../web/e2e/control-layout.spec.mjs)时分别量取外框和内部点击区域。图表标记、表格内联操作和滚动页签有独立的定位约束，需按[验证指南](ai/verification.md#桌面布局与交互)复查。

## 页面到数据的主要链路

- 复盘沿用 v1 正文和独立暂存键。[导入计划和撤回校验](../web/app/lib/journalImport.ts)在浏览器本地完成，提交继续走同一账户的版本检查及写入队列。只有匹配该次提交的确认才能结束编辑。无需新增 D1 表。复盘对话框打开时，同一份[同步面板](../web/app/components/AccountSync.tsx)通过 React Portal 挂在对话框内，保留重试、放弃确认和键盘焦点。关闭对话框后回到页面。
- [研究图片](../web/app/lib/studyImage.ts)在本地按允许的市场、行情、状态字段重绘，分享地址单独生成。个人持仓、成本和编辑内容不能进入公共图。

[AppSelect](../web/app/components/AppSelect.tsx)负责全站单选下拉。页面控制值并用 `SelectOption` 声明选项。触发按钮保持焦点，列表以 Portal 挂载在当前模态框内或页面根部，支持的浏览器使用顶层浮层避开裁剪。页面用 `[data-select]` 设置控件布局，公共[样式](../web/app/components/AppSelect.module.css)管理箭头、焦点、选中和禁用状态。

### 个股研究

[交易所时钟](../web/app/lib/quoteEvidence.ts)每市场最多保留 64 个 UTC 秒的格式化结果，新鲜度仍按原始时刻判断。[日历](../web/app/lib/equitySessions.ts)复用范围内的有效日期结果，每市场保留最近使用的 16 个参考日窗口并返回数组副本。时钟和日历缓存不含账户、持仓或行情。网络层的首次连接、正文与总时限见[日线连接](data-sources.md#日线连接与响应体)。

1. [app/page.tsx](../web/app/page.tsx) 的 `resolveStockQuery` 识别名称或代码，根据请求端点核对返回的市场、币种和指定证券。[security.ts](../web/app/lib/security.ts) 规范化市场身份。[cnMarketValidation.ts](../web/app/lib/cnMarketValidation.ts) 供沪深行情、新闻、成交明细等适配器核对交易所标记、代码、日期和价量。指数基准使用单独的 `kind: "index"` 分支。
2. `fetchStockData` 并行加载历史行情 CSV、新闻 CSV 和基本面 JSON，各区域独立核对证券并报告结果。证券识别、三路请求、重试、响应体和缓存读取共用 15 秒。[requestDeadline.ts](../web/app/lib/requestDeadline.ts) 在上游忽略取消时也能结束等待。超时保留已成功区域，切股或卸载时通过 `AbortController` 和请求版本隔离迟到结果。
3. `parseMarketCsv` → `aggregateCandles` → 指标/研究模型 → 图表与研究组件。美股 CSV 由 [usStockMarket.ts](../web/app/lib/usStockMarket.ts) 合并日线和权益信息。保留原始价格序列供 [收盘复核](../web/app/lib/dailyCloseReview.ts) 使用，复权序列供图表使用。[新闻解析](../web/app/lib/news.ts)在汇总情绪前归并事件，[事件卡](../web/app/lib/newsEvents.ts)展示各来源和披露阶段。[预测](../web/app/lib/predictionNews.ts)按截点从原报道重做归并。
4. 个股与组合共用 [realtimeFeed.ts](../web/app/lib/realtimeFeed.ts) 的报价和分钟快照。[realtimeDailyCandle.ts](../web/app/lib/realtimeDailyCandle.ts)、[closedMarketDay.ts](../web/app/lib/closedMarketDay.ts) 合并沪深日 K。组合的 [reviewPrices.ts](../web/app/features/portfolio/reviewPrices.ts) 从原始报价和持仓派生权益复核结果，不改写行情缓存。
5. `requestBenchmark` 为基准及独立叠图分别设置 15 秒上限，含正文读取，且只接受请求代码对应的单证券 CSV。叠图与基准相同时复用数据。独立叠图也过滤待核验价格口径，并以请求时点判断日 K 是否已定稿。
6. `signalEvidence.ts` 从分钟与日 K 生成信号明细。持仓与个股共用 `SignalInspection`，[minuteSignalContext.ts](../web/app/lib/minuteSignalContext.ts) 叠加多周期复核，不改原信号与时间线。个股 A 股分时面板另从 [levelOneFlow.ts](../web/app/lib/levelOneFlow.ts) 解析 L1 CSV，登录后可展开 [StockFlowEvidence.tsx](../web/app/components/StockFlowEvidence.tsx) 查询同刻量能与披露。
7. [dailyFinality.ts](../web/app/lib/dailyFinality.ts) 保留基准和选股研究评分的日 K 定稿规则。个股和组合取得原始日 K 后还需核验独立收盘报价。[基准与独立叠图](../web/app/lib/benchmarkRecovery.ts)按收盘时刻自主补取及有限退避。切换证券、市场或选择时终止旧请求。V3 仅在个股日线手动启用，使用所选指数或 ETF 作为同步基准。持仓时间线、实时分钟图及选股继续使用默认规则。
8. 从组合进入个股时，`Home` 保留当前账户工作台及视图参数。[workspaceNavigation.ts](../web/app/lib/workspaceNavigation.ts) 记录持仓行或时间线条目的视口位置，返回时优先还原锚点，缺失时退回原滚动位置。切号、整页重载或外部链接不保证恢复。

**手动恢复**　[个股工作区](../web/app/page.tsx)按以下范围发起请求，见[页面生命周期回归](../web/tests/stock-page-lifecycle.test.mjs)。

| 操作 | 请求范围 |
| --- | --- |
| 首次进入、切换证券或首载失败后重试 | 识别证券，加载该证券的日 K、新闻及适用的公司财务 |
| 已加载同一证券，点「重试失败项」 | 复用已识别的市场和代码，仅重发状态为 `error` 的分支。成功结果和只读缓存保留原时间，新闻未失败时保留筛选 |
| 点页头刷新 | 重新识别并加载各适用分支，同时触发实时报价。已有同证券报价请求时沿用，报价与三路查询独立计时 |

[日线信号研究](bs-strategy-research.md)在解析源 CSV 时核对权益、股数和金额，聚合后只对历史窗口折算可核验的股数。主图与日线回测共用指标引擎。回测卡另取成交证据与全部预警路径。展开趋势面板才计算三组候选。冻结样本、资金组合和季度检验在 Node 离线执行，不进入客户端。

### 成交透视和研究复算

公开[成交透视页](trade-pivot.md)通过一次性同源通道接收个股页明细，也可直接请求已有报价与成交接口，或读取本地 CSV。只有载入有效切片后才加载 Perspective。浏览器 Worker 负责透视，Cloudflare Worker 继续负责上游请求。切片不写入个人账户。

[分钟核对](replay-consistency.md)沿用账户回放分页和已有 D1 终态字段。独立样例不读账户。[单股版本](research-versions.md)通过文件跨会话保存，客户端复算不改行情或账户。[组合版本](portfolio-backtest-versions.md)只涉及 Node 研究脚本的目录读写。

### 中美市场的服务端请求

各路上游时限不会延长个股查询的 15 秒。美股日 K、两市检索、新闻、财务、实时报价与沪深 L1 路由会向下传递 `request.signal`。沪深日 K 在服务端单独计时。

| 请求 | 沪深 | 美股 |
| --- | --- | --- |
| 日 K | [remoteMarket.ts](../web/app/lib/remoteMarket.ts) 并行取 K 线、名称、个股复权因子及流通股本，整批限 14 秒。名称与流通股本在其中共用 2.5 秒，超时可保留日 K 与复权因子 | [usStockMarket.ts](../web/app/lib/usStockMarket.ts) 并行取日 K、名称、权益及收盘旁证，日 K 请求限 18 秒 |
| 新闻 | [fetchRemoteNews](../web/app/lib/remoteNews.ts) 先查新浪，无相关结果或失败再查东方财富，响应头标明实际来源 | [fetchUSNewsCsv](../web/app/lib/usStockNews.ts) 并行查新浪、东方财富与 Yahoo Finance RSS，合并成功来源 |
| 公司财务 | [fetchFinancials](../web/app/lib/financials.ts) 以东方财富主指标为必需项，估值、分红、三表与股东资料可部分返回。银行和保险仅对缺失报表再查专用接口 | [fetchUSFinancials](../web/app/lib/usStockFinancials.ts) 从 SEC 代码目录定位 CIK，再并行读取 Company Facts、名称和报价。报价缺失时可显示报表，依赖报价的估值留空 |

- 两市日 K 以行情正文实际取得时刻为准。其他分支在收盘后才完成时，较早取得的日 K 仍保留盘中采集时间。
- 新闻查名称最多 1.8 秒，失败时使用代码，各新闻源限 4.5 秒。全部来源失败返回 502，有效检索无匹配可返回空表。
- 两市公司财务各自限 12 秒，包含可选分支。[识别为美股 ETF](../web/app/lib/usFundProfiles.ts) 时跳过公司财报，已登记产品由[基金面板](../web/app/components/USFundPanel.tsx)单独请求[发行人净值](../web/app/lib/usFundNav.ts)，上游限 2.5 秒，失败时注明档案快照或不可用。

### API 请求与上游读取

1. Worker 先识别[本机服务路径](../web/worker/monitorRoutes.ts)。应用路由按访问策略和身份检查放行，业务写入独立校验用户、版本和请求来源。页面、应用 API 和本机服务的数量统一维护在[代码地图](code-map.md#跨页面与-api-核对)。[入口矩阵](../web/tests/api-endpoint-matrix.test.mjs)对照目录、Worker 分发表和文档，调用构建产物验证访客权限与本机服务开关。
2. [requestBody.ts](../web/app/lib/requestBody.ts) 负责输入流限制、股票参数类型和重复查询参数检测。[boundedText.ts](../web/app/lib/boundedText.ts) 负责受限的流式读取。请求或上游超时、取消、超限时停止读流，非成功上游响应主动释放正文。价格、交易所、日历、公告主体等校验仍在对应适配器中。各类限额见[请求契约](data-formats.md#请求正文与参数)。
3. 若 HTTP/1.1 请求已声明超限且不超过 1 MiB，最多用 100 毫秒丢弃正文，避免本地 Worker 在响应后重置复用连接。丢弃期间不解码、不写库。更大或未知长度的超限流直接取消，客户端可能需要重连。
4. 查询作用域统一覆盖连接及正文。沪深日 K 取消会传到备用数据源，行业镜像成功后停止其他读取。选股进度流经 [screenerScan.ts](../web/app/lib/screenerScan.ts) 和 [scanRecovery.ts](../web/app/features/screener/scanRecovery.ts) 校验后才替换页面结果。全球市场先验证整份快照，刷新失败保留上一份可用快照并显示错误。

财报在 Worker 内按市场分别复用，保留采集时点。选股财务资料另按估值日期隔离。缓存范围见[财报复用与估值时点](data-sources.md#财报复用与估值时点)。本批不改 D1 表、会话格式或持仓存储键。

### 行情缓存与重试

[收盘分钟检查](../web/app/lib/equitySessions.ts)供公共缓存与[盯盘采集](../web/app/lib/monitorMarket.ts)共用。沪深当日盘后报价缺少有效收盘分钟时，缓存上限缩至 15 秒。首次缺证可在 30 秒后提前复采，详见[调度](local-monitor.md#监听和调度诊断)。

- [组合轮询](../web/app/lib/portfolioRealtimePoller.ts)的沪深、美股和恢复可见刷新共用一个先进先出队列。单个轮询器同时最多查 8 只，在途和排队中的同一证券只占一位，取消时清空队列。慢源会延长大组合整轮耗时，各证券按完成顺序更新。个股查询和日 K 队列独立。
- [页面共享报价](../web/app/lib/realtimeFeed.ts)对网络错误和临时 HTTP 错误最多补试两次，分别等待 250、500 毫秒。429 或带 `Retry-After` 的 408、500、502、503、504 按证券暂停，接受秒数或 GMT 日期，缺失或无效时默认 15 秒。最多保存 256 条暂停记录，切走页面不会提前解除同一实例内的暂停。
- [Worker 公共报价](../web/app/lib/marketSnapshotCache.ts)写入时同时比较采集时刻与[报价证据](../web/app/lib/quoteEvidence.ts)。后采集的旧成交不能覆盖或续期已有记录。沪深收盘重新核验保留原有例外。该检查只控制缓存写入，各调用方仍需核对本次直接响应。
- 个股和组合按证券键复用同页在途请求和最多 256 份内存快照，容纳一轮 200 只持仓和 50 只自选。超限时优先淘汰最早更新且无人订阅的快照，全有订阅时淘汰最早更新的一份。首次读取旧快照仅供展示。请求含响应体限时 25 秒，最后一位请求者退出才取消。
- [页面时段调度](../web/app/lib/marketCadence.ts)按市场分开计算，组合盘中 15 秒，个股交易中 10 秒，交易时段报价失败或分钟异常约 3 秒重试，恢复前台时复查。收盘核对期 15 秒，盘前盘后和夜盘等 60 秒，其余休市与午休 5 分钟，临近开盘或午间复市缩短等待。美股常规盘外单独的分钟异常不加快报价刷新。
- 两市报价接口各自按 HTTP 请求隔离取消信号。服务端只有未传入信号的库内调用按证券合并在途报价。[沪深报价](../web/app/lib/realtimeMarket.ts)并行取新浪报价和分钟，每次上游请求含正文限 5 秒。报价失败或本轮有量分钟领先报价超过两分钟时尝试腾讯，仍可采用本轮取得的合格新浪分钟。仅分钟异常时可保留有效报价，另取东方财富分钟。报价主备均失败时，设置 `includeMinuteFallback` 的请求可单独返回当日分钟，标记 `quoteUnavailable`。
- [报价交叉核验](quote-trade-verification.md)在沪深路由复用本轮新浪与腾讯或补查腾讯，在美股常规报价入口核对腾讯同分钟报价或同日原始日 K。额外预算分别为 1.5 和 1.9 秒。[服务端缓存](../web/app/lib/marketSnapshotCache.ts)不复用争议报价，未解除的冲突保留时点。前端共享快照、持仓计价、日 K 定稿、信号、候选和复盘报价同步检查。盯盘另保留核验记录，收益历史按证券保存争议时刻和采集时间，较旧证据不能覆盖。
- [分时段图](us-session-charts.md)在美股行情页按需加载，展开时通过访客可读的 [GET](../web/app/api/us-sessions/route.ts) 获取当前证券的 K 线。[选源服务](../web/app/lib/usSessionService.ts)并行核对 Robinhood、新浪和显式启用的 Alpaca，再按场次缺口决定是否请求 Yahoo。服务端与浏览器共用场次时钟，浏览器仅在面板内按原时点短暂保留故障场次。与常规分钟及账户快照分离。切股、切页、收起或隐藏标签时取消在途请求。
- [美股路由](../web/app/api/us-stock-realtime/route.ts)并行请求[延时报价](../web/app/lib/usStockRealtime.ts)和[常规盘分钟](../web/app/lib/usMinuteMarket.ts)。主报价限 6 秒，失败时在报价总计 10 秒内尝试日 K 备用价。备用价须有相邻前一交易日的原始收盘，前一交易日起至本次可观测时点的日线不得有已识别的价量异常。备用价不生成盘中报价时刻，也不能充当独立收盘旁证。
- 美股分钟在同一服务实例按证券缓存，通常复用 10 秒。常规盘或提前收盘结束至少一分钟后采集的历史缺口、零成交或[双源补缺](data-sources.md#美股价格权益与时段)序列，最多复用 5 分钟。下一交易日开盘后跳过前一交易日的缓存。并发写入比较交易日和主源采集时刻，迟到的补缺结果不能覆盖较新的分钟数据。
- [美股分钟归档](../web/app/lib/usMinuteArchive.ts)在报价和分钟返回后单独等待 D1，打开、读取与写入合计最多 1.2 秒。归档失败或超时沿用本轮上游结果，调用方取消则中止。逾时返回的打开或读取操作不能再启动写入，已发起的写入不保证回滚。
- [Worker 公共缓存](../web/app/lib/marketSnapshotCache.ts)供页面和后台显式复用已完成的行情，同一实例的报价和日 K 共用 128 条上限。按市场、证券、类别、日数和阶段隔离，保留原采集时刻，不共享在途请求。分钟读取报错、美股日 K 备用价、缺日期或时间的美股延时报价均不写入这一层。
- [共享行情](../web/app/lib/realtimeFeed.ts)更新前核对证券、响应中声明的市场、交易日、交易所当地采集时刻和价量。报价与分钟分别保留来源和时间。按分钟采集时刻过滤不可见记录。[分钟字段](data-formats.md#实时快照与分钟行情)损坏、OHLC 或量额异常、分钟重复或倒序时整批分钟失效。有效报价仍可更新，仅有分钟且校验失败则请求失败。见[客户端异常恢复](../web/tests/realtime-resilience.test.mjs)、[上游时限与回退](../web/tests/market-upstream-resilience.test.mjs)和[网络回归](../web/tests/network-integrity.test.mjs)。
- [分钟检查](../web/app/lib/minuteQuality.ts)供行情回退、共享快照和信号计算复用。刷新异常时，个股与持仓保留同证券同日上次合格的分钟快照及其采集时间。没有合格快照时可展示实有的残缺或双源曲线。两种情况都暂停分钟 B/S，持仓不提交该周期观察。页内 `sharedMinuteIssue` 将缺口或倒退标记一并传给新订阅的持仓，不写入 HTTP 或账户数据。独立分钟数据不能补造盘口或前收。
- 日 K 另由 `dailyRefreshDue` 判断复查时机，可见页面按市场时段检查。跨过收盘立即重取，未核实时在收盘后首 10 分钟、首小时剩余时间、之后分别间隔 1、5、30 分钟。成功后停止，非交易日不持续轮询。个股仅重新获取日 K，15 秒预算，保持视窗和其他面板。组合使用[最多四路并发队列](../web/app/features/portfolio/portfolioLoads.ts)，每路完成即取下一只，盘中保留 15 分钟更新频率。单只日 K 含正文和重试共 25 秒。网络异常、408 或 5xx 可在 800 毫秒后重试一次，429 或带 Retry-After 不自动重试。报价和分钟使用独立的共享行情通道。
- [美股日 K 服务](../web/app/lib/usStockMarket.ts)并发读取可选的部署方 HTTPS 接口 `US_OFFICIAL_CLOSE_URL`，与 `US_OFFICIAL_CLOSES` 合并后按证券、交易日、交易所和发布时间校验，仅把当前证券和返回日期的公开字段写入 CSV。[美股收盘核验](../web/app/lib/usCloseEvidence.ts)在个股与持仓共用。与新浪日 K 并行读取最近完整会话的 Yahoo Finance 公开记录。冲突未取得独立证据时按日 K 节流规则重试，已有官方或公开交叉证据时停止当日自动复核，可手动刷新。按[分级规则](ai/domain-invariants.md)仅恢复估值时仍隔离日 K。
- 浏览器端的[收盘证据](../web/app/lib/closeContinuity.ts)只随已挂载的个股或工作台保留。组合的 [updatePortfolioFeeds](../web/app/features/portfolio/portfolioClose.ts) 在每次证据变动时保存已核验的报价与日 K 对。刷新失败时仍按原采集时点和当前持仓重算，禁止用部分新响应拼出定稿状态。原始请求的失败状态、重试和覆盖统计独立保留。完整重载后须重新核验，收益日历可另示账户保存的旧快照。本机调度独立保存当日同一持仓版本的收盘证据。短暂失败或行情倒退时保留原核验时刻，明确冲突则重新审查。
- L1 请求独立于报价、分钟和日 K。个股取得沪深快照后自动准备同证券同日 CSV。[取数](../web/app/lib/dailyTrades.ts)检查交易日并在取数前后读腾讯快照。盘中优先东财估算，收盘后有元级快照优先腾讯分页，必要时[按整秒交叠重取](../web/app/lib/tencentTradeBatches.ts)。总预算 28 秒。已知身份不符的结果不采纳，序号或金额异常的可解析行保留用于排查。[完整性核验](../web/app/lib/tradeIntegrity.ts)写入元数据，统计和下载复用原文件，完整行情导入另查两段金额。前台交易中及收盘至 15:31 约一分钟刷新。单次 30 秒，网络、超时、5xx 或解析失败时隔 1.2 秒重试一次。切股取消，截止倒退或失败保留同日旧快照并提示过期。

相关契约：`market.ts` 的 `TickRow` / `Candle` / `ParsedDataset`，`news.ts` 的 `ParsedNewsDataset`，`financials.ts` 的 `FinancialDataset`，`realtimeMarket.ts` 的 `RealtimeSnapshot`。字段含义见 [数据格式](data-formats.md)，上游限制见 [数据来源](data-sources.md)。

### 选股

美股普通查询、交互新轮和后台扫描共用[最近已结束常规盘](../web/app/lib/screenerSession.ts)。实例缓存、HTTP 缓存和自动恢复均需检查收盘边界。补评保留首批的截止时点，后台新交易日则换轮。详见[本机调度](local-monitor.md#采集与恢复)。

- [screener/page.tsx](../web/app/screener/page.tsx) → `GET /api/screener?market=CN|US` → `screenerData.ts`；聚合行情、日 K、指数与研究评分。可复用已完成快照与已解析的报价页，不跨 HTTP 请求复用在途 Promise；每次请求独立取消，`request.signal` 沿分页、历史、财务、指数及其依赖透传，取消后停止队列/重试且不写入快照缓存。路由和数据函数各有 25 秒上限，浏览器为 30 秒，响应体读取也在预算内。跨层契约是 [screenerTypes.ts](../web/app/lib/screenerTypes.ts) 的 `ScreenerFeed`。
- 行情、基准等首阶段上限 12 秒，候选日 K 评分限扫描开始后的前 20 秒，单个报价分页或候选最多 4 秒。阶段超时尽量交付已完成样本。[buildCNFeed 与 buildUSFeed](../web/app/lib/screenerData.ts) 在服务端直接调用 `fetchGlobalIndexFeed`，传入 `includeHistory: false`，只取指数快照，跳过 VIX 与沪深历史请求。
- [报价断点](../web/app/lib/screenerCheckpoint.ts)保留解析后的主批报价页和同轮补评所需的市场背景，限同源、同会话、同市场及同一市场当地日期。实例内至多六个，正常返回时尝试镜像到 Worker 本地 Cache API。若实例已回收且镜像缺失，需重新刷新。补缺页限首次开始后 5 分钟，后采页优先，按代码去重，重取候选历史，另起排名。符合[版本条件](data-formats.md#json-接口)的完整 A 股报价可单独延长评分期限，不再追加报价。
- [同轮评分](../web/app/features/screener/RoundScan.tsx)由打开的选股页驱动。两市均可选择补评下一批或连续评分，单独选择沪深主板仅过滤当批并保留策略，选择明确标示的「主板＋全部评分」组合预设后才在分页齐全时自动补评主板。美股完整分页后仍可自动补评。两条并行队列从同一待评列表领取互不重复的批次，逐批检查令牌、模型、请求名单、覆盖和有效期再合榜，暂停或换轮时丢弃迟到结果。完成数与实测速率用于估计剩余时间。每个 Worker 实例最多缓存 24 个全数评分成功、未超时的补评批次，校验会话后按轮次、模型及有序名单命中，不续期。
- 选股分页或候选历史失败时，`diagnostics.incomplete/warnings` 记录缺口。部分结果最多缓存 20 秒，HTTP 使用 `no-store`。完整快照按 CN 90 秒 / US 120 秒复用。上游普通失败可回退至 15 分钟内的已完成结果，按原采集时刻计算，短缓存不续期。整体超时或取消不回退。
- [普通选股快照与故障回退](../web/app/lib/screenerSession.ts)均检查市场时段。沪深要求上海同日且已知时段一致，美股要求最近已结束的常规盘评分日一致。若 HTTP 共享缓存的 60 秒新鲜期及 300 秒后台刷新窗口可能跨界，直接使用 `no-store`。显式冻结的同轮补评仍沿用原截止时点。
- 并发选股请求按快照 `fetchedAt` 防止旧结果覆盖新缓存；某请求失败时优先读取其他请求刚生成的有效快照，不能用开始请求时捕获的旧缓存覆盖或降级新结果。
- [选股路由](../web/app/api/screener/route.ts)按 `Accept` 切换 JSON 或 NDJSON。[screenerScan.ts](../web/app/lib/screenerScan.ts) 汇总抽样与进度，浏览器等到终态才接受结果。八维研究有最多 8 秒的独立上限，并为主流程预留 1.5 秒，超限只返回已完成项且标记不完整。两市页面请求本轮令牌，跳过共享快照缓存，后续批次独立计时并只读取指定证券的日 K 和研究资料。浏览器按同轮令牌、模型和报价覆盖校验后合榜。两市均以本轮已评分证券重排，按市场分别保留当前页的累计结果。无令牌的普通补充请求独立排名。
- [候选验证](../web/app/features/screener/CandidateValidation.tsx)由用户另行触发。[candidateEvidence.ts](../web/app/lib/candidateEvidence.ts) 每次最多并行 3 只，单只上限 18 秒，可取消。查询量能和公告不占主扫描预算。按市场明确留存当日排名后，次日核验只补查原名单中的缺失结果。

### 全球市场

[指数趋势](../web/app/global-markets/page.tsx)通过 `view=trend` 与 `index` 恢复选择。上证沿用全球快照，美股现货按选中指数挂载[历史面板](../web/app/features/global-markets/USIndexTrend.tsx)。面板可见时按需获取历史，每 5 分钟、重新可见和手动刷新时重查，页面请求含解析限 8 秒。换指数后取消旧请求，校验响应身份再展示。单指数刷新失败保留已展示的原日期，提示重试。该分支独立于默认快照与开市广度。

[日 K](../web/app/components/MarketChart.tsx)、[当日分钟](../web/app/components/RealtimeTradingPanel.tsx)和[指数副图](../web/app/features/global-markets/IndexMacd.tsx)共用 [calculateMacd](../web/app/lib/market.ts)。按完整可用序列递推，窗口只取相应区间。计算与信号共用同一组 EMA 参数，图层开关不参与 B/S。

[全球市场页](../web/app/global-markets/page.tsx)与[组合研究复核视图](../web/app/components/PortfolioHome.tsx)各自请求同一接口，在前台按沪深和美股中较快的时段周期及恢复可见时检查，已有请求时跳过自动刷新。手动刷新可替换在途请求。单次等待含 JSON 正文限 18 秒，超时、失败或快照无效时保留上次结果和原采集时间。被替换或卸载后的响应不能更新页面。见[页面回归](../web/tests/global-market-view.test.mjs)。

[GET /api/global-indexes](../web/app/api/global-indexes/route.ts) 未指定单一历史指数时将取消信号传给 [fetchGlobalIndexFeed](../web/app/lib/globalIndexes.ts)，返回 `GlobalIndexFeed`，HTTP 使用 `no-store`。全球市场页默认并行读取以下三路，必需的指数行情失败或覆盖不足时立即取消历史请求。组合传 `X-TrendSight-Snapshot: quotes`，只读取第一路，仍可展示当期 VIX 和市场广度。两处共用 `validSnapshot`，整份校验通过后才更新。历史缓存按请求开始时间防止迟到结果覆盖新批次。

| 服务 | 上游时限 | 失败时的处理 |
| --- | --- | --- |
| 新浪指数与美股时段行情 | 10 秒 | 请求失败，或非美股与美股两组指数的有效条目均少于各自配置数的一半时返回 502。单组缺项可保留其他市场 |
| Cboe VIX 历史 | 10 秒 | 实例内复用 6 小时，刷新失败可沿用上次历史 |
| 搜狐沪深历史 | 12 秒 | 上证指数与深证综指一次请求，按代码和共同交易日合并。实例内复用 5 分钟，刷新失败可沿用已收盘的历史 |

可选历史失败、少于 20 根或末日倒退时，`historyIssues` 标明沿用数据的截止日或暂不可用。[全球日历](../web/app/lib/globalMarketCalendars.ts)和[中美交易日历](../web/app/lib/equitySessions.ts)以采集时刻判定各场所当地时段。页面按核查时刻更新市场状态，开市广度仅纳入落后不足 20 分钟的同一时段现货，待核验的报价可留在最近快照。美股[时段代理](../web/app/lib/usMarketIndexes.ts)不参与现货广度。见[数据回归](../web/tests/global-data-integrity.test.mjs)。

### 组合与复盘

首页调用 `buildRiskCoverage`，和 `buildPortfolioRisk` 共用样本校验，仅完整报告计算组合贡献。持仓时间线通过 [TimelineReplay](../web/app/features/portfolio/TimelineReplay.tsx) 按需加载，面板卸载后忽略迟到模块。行情简报与工作台共用沪深旧价判定。

- [成交预览](../web/app/features/portfolio/ExecutionPreview.tsx)在浏览器内解析增量文件，复用持仓流水和余额调整。确认后先重读持仓，交给 `useHoldingsSync.commit` 写入，逐项核对服务端回执。个人中心读取同一确认版本。日历存市场日归因摘要，不复制整份成交流水。
- [常驻入口](../web/scripts/workbench.mjs)通过 Wrangler 程序接口禁用调试器，显式启动[本机探针](../web/scripts/workbench-health.mjs)，观察监听和业务 workerd 子进程及本机 HTTP。常驻[调度状态](../web/scripts/monitor-health.mjs)写到用户私有配置目录，Worker 离线时仍可查。恢复通过原 writer 鉴权，接口契约见[本机盯盘接口](data-formats.md#本机盯盘接口)。

- [研究数字](research-evidence.md)从个股原始报价、日 K、财务证据复算。卡片与 Markdown 共用计算，版本由带导出时间的文件留存。
- [风险贡献](portfolio-risk-contribution.md)在工作台顶部自动核对 60 日覆盖，持仓面板展开时可选 20、60、120 日。[历史收盘](us-history-coverage.md#axtc-独立风险历史)只供风险计算。另有凭据的本期常规收盘可在[账户估值](us-price-verification.md#风险窗口的独立收盘)中单独使用，保留原始行情与收益待核记录。两处均按币种从已复核报价和连续复权历史计算，同时读取最新日 K 的异议。无额外上游查询或持久化。
- [事件复核](research-event-review.md)在打开时按代码查询现有报道和公告接口，本地按标题筛选。保存判定时将假设和选中引用写入原有账户复盘记录，兼容旧备份。

- [PortfolioHome.tsx](../web/app/components/PortfolioHome.tsx) 的 `loadQuote` 并行加载日 K、共享行情、新闻和市场基准。新闻和基准各限 15 秒，基准按市场复用 5 分钟。仅页面接受的日 K 可更新公共缓存。日期倒退或沿用历史记录时，拒绝以本次响应发布评分或预测。
- 组合报价由 [quoteSnapshot.ts](../web/app/features/portfolio/quoteSnapshot.ts) 合并，[行情覆盖](../web/app/features/portfolio/portfolioFeedStatus.ts)基于原始快照计算，[估值和收益](../web/app/features/portfolio/reviewPrices.ts)另行核验股数、价格、权益及日 K。[quoteEvidence.ts](../web/app/lib/quoteEvidence.ts) 提供逐只状态与分市场日收益口径。持仓账本无法完整解析时暂停自动录制收益。
- 可选[本机调度](local-monitor.md)通过本地 Worker 读取同一份账户持仓，每只证券独立采集。Worker 对简报、原始信号、候选证据、[研究摘要](monitor-research.md)和任务调度五个专用路径按角色和固定账户鉴权。普通账户接口保留会话及同源校验。简报一次 D1 批读。原始快照分表分页读取并校验版本，[候选](../web/app/lib/monitorScan.ts)从不可变压缩批次重建。后台仅在内存中保留合并排名和来源批次映射，图表、研究维度及阶段明细按页回读原始批次。旧版分页使用原排名和当版策略证据。简报、归档、默认榜单和默认研究摘要只读已有记录。显式的沪深 L1 查询和[入围股刷新](../web/app/lib/candidateRefresh.ts)可访问公开行情，不写 D1。后者只核对前 12 名的量价、VWAP 和 5 分钟确认，保留全市场排名和原评分价格。调度和普通页面共用信号解析、状态变更及覆盖核验。
- [行情采集](../web/app/lib/monitorMarket.ts)把美股[扩展时段末笔](../web/app/lib/usSessionTrade.ts)与常规估值、日收益和风险证据分开。简报在读取时复核成交时效及当日盈亏归因。余额变动无法解释时同时暂停正式盈亏和估算。除息参考价、原始前收和计划分红分列，不推断实际到账。风险缺样本时只展示样本波动和贡献。
- [回放窗口](../web/app/lib/monitorReplay.ts)绑定账户、修订与筛选条件，独立于原始信号下载。仅本机脚本显式使用 `--research --section=replay --all` 时增量缓存续页摘要，不跨窗口合并模拟成交。[时效检查](../web/app/lib/holdingSignalLatency.ts)区分首现、计算、确认、入队、账户接收与通知送达，初始化、补缺与传输重试分别标记。

- [网页榜单](monitor-rankings.md)和[同刻预热](monitor-turnover.md)走现有登录会话，独立于本机 reader。[复盘联查](trade-intel.md)只读取部署方预先绑定的私网日志页，不转发用户 Cookie，确认前仅在浏览器内存预览。无参数 `HEAD /api/trade-intel` 仅核对登录账户与配置，GET 才读取来源。
- [迁移 0008](../web/drizzle/0008_monitor.sql)新增 `monitor_snapshots`（心跳、行情、候选及待投递批次）、`signal_receipts`（账户和批次唯一）、`signal_transport_keys`（每账户浏览器传输密钥）和 `signal_notices`（每事件首次系统回执）。批次回执和信号入库同事务。通知只改变分页版本，回放仍按原始修订读取。浏览器 IndexedDB 仅存临时密文，个人状态仍由账户库提供。
- [迁移 0010](../web/drizzle/0010_signal_confirmation_window.sql)为盯盘提醒按账户、周期、首次确认时刻建立复合索引。每轮只查询两分钟时间窗，按市场复用当轮交易时钟。
- [迁移 0009](../web/drizzle/0009_monitor_earnings.sql)新增 `monitor_earnings`，按账户、市场、交易日和持仓修订保存收益观察。同一持仓版本可随核验结果修正。[后台收盘任务](../web/app/lib/monitorEarnings.ts)独立于浏览器，由 writer 按市场触发，按交易所当地时间限定当日收盘后。D1 批次复核持仓修订、日历修订和快照采集时刻，原子更新 `ticklens.portfolio-earnings.v1` 与归档。网页先写入的已核验或已撤销记录也按原版本保留。reader 通过 `closeObservations` 读取最近 20 条，历史缺口不从当前余额倒推。
- 持仓工作区提交实际评估过的分钟 K 和日 K 至[持仓信号接口](../web/app/api/holding-signals/route.ts)，由 D1 保存采集覆盖、时间线和已读进度。[时间线钩子](../web/app/features/portfolio/useHoldingSignalTimeline.ts)的单次请求含正文限 15 秒。页面用账户密钥加密暂存待投递批次，联网、重新挂载、聚焦或定时重试。有匹配回执后删除。没有采集过的过程不能恢复。见[同步回归](../web/tests/holding-signal-reliability.test.mjs)。
- [同刻量能](../web/app/lib/holdingTurnoverSource.ts)按需取数，单个上游限 6 秒。行业目录和量价数据分别复用 6 小时、1 分钟。行业指数镜像优先采用能计算同刻涨跌的响应，缺流通股本或量能延迟时不缓存本次报告。
- [分钟回放](../web/app/features/portfolio/MinuteReplay.tsx)在 45 秒内按同一版本读取所有分钟页。分页冲突从头重读，最多重启两次。无盘口时只核查时序。核验合格的账户盘口或用户选用的独立 CSV 可模拟执行，分市场汇总送达、资格、委托与成交。日线回测、分钟模拟成交与价格路径分组验证各自独立。
- [复盘行情](../web/app/features/review/useReviewQuotes.ts)直接请求两市报价接口，按市场和代码去重，最多四路并发，单只含正文 25 秒。前台每分钟及恢复可见时复查，失败或时点倒退时保留上次报价并标记过期。快速观察只自动填入交易所当地当日、有有效报价时刻且本次成功取得的非日 K 报价。
- 组合、自选、持仓、复盘和偏好 → `accountStorage` 内存门面 → `/api/account-data` → D1。复盘领域模型和导入校验在 [tradingJournal.ts](../web/app/lib/tradingJournal.ts)，具体流转见[交易复盘](trading-review.md)。

## API 导航

下表列出支持的业务方法；股票接口的 `GET` 通常只返回 405。认证访问以 `accessPolicy.ts` 为准，不能仅凭路由是否直接调用鉴权函数判断它是否公开。

| 路由与方法 | 主要源码 / 数据契约 | 会话 |
| --- | --- | --- |
| `POST /api/local-stock-lookup`、`/api/us-stock-lookup` | `stockLookup.ts` / `usStockLookup.ts`；代码与名称 JSON | 访客可用 |
| `POST /api/local-stock-data`、`/api/us-stock-data` | `remoteMarket.ts` / `usStockMarket.ts`；行情 CSV → `market.ts` | 访客可用 |
| `POST /api/local-stock-news`、`/api/us-stock-news` | `remoteNews.ts` / `usStockNews.ts`；新闻 CSV → `news.ts` | 访客可用 |
| `POST /api/local-stock-financials`、`/api/us-stock-financials` | `financials.ts` / `usStockFinancials.ts` 返回 `FinancialDataset`，已登记美股 ETF 由[路由](../web/app/api/us-stock-financials/route.ts)返回[基金资料](data-formats.md#美股-etf-财务) | 访客可用 |
| `POST /api/realtime-market`、`/api/us-stock-realtime` | `realtimeMarket.ts` / `usStockRealtime.ts` 返回 `RealtimeSnapshot`。沪深可按请求降级为仅含分钟的 `PortfolioRealtimeSnapshot` 分支 | 访客可用 |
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

### 会话与切号

- [AuthProvider.tsx](../web/app/components/AuthProvider.tsx) 先确认会话，再 `hydrateAccountStorage(user.id)`，完成后才挂载个人工作区。[authClient.ts](../web/app/lib/authClient.ts) 对每次认证请求和 JSON 正文合计限时 20 秒。`/api/auth/me` 的 401 或明确的 `user: null` 表示访客，成功响应中缺失身份字段按错误处理。
- 窗口可见时每分钟、重新聚焦或恢复可见时复查会话。收到 `trendsight-auth` 的 `session-changed` 广播时，后台窗口也隐藏工作区并强制重新核对。切号或会话失效时清空工作区内存，待同步的编辑可作为原账户的临时备份保留到本页关闭。
- 退出前先等待保存，核对账户、会话代次和待写队列。确认无待写项后关闭编辑，向 `/api/auth/logout` 提交 `userId`。服务端核对数据库会话并仅撤销该请求的会话，避免迟到的过期 Cookie 清除另一窗口的新登录。兼容旧客户端的 `{}` 请求仍清除 Cookie。退出结果不确定时先重新核对身份。见[会话回归](../web/tests/auth-session-reliability.test.mjs)。

### 账户数据与回执

[accountStorage.ts](../web/app/lib/accountStorage.ts) 通过 `getItem/setItem/removeItem` 访问内存中的已确认版本和待写队列，持久化走[账户接口](../web/app/api/account-data/route.ts)。读取优先返回本机编辑值。[个人中心备份](../web/app/components/AccountSync.tsx)只导出本窗口已确认版本，全量备份保留删除记录的版本。未同步内容单独导出。

| 操作 | 请求与确认规则 |
| --- | --- |
| 首次载入与单键复核 | 全量读取限 20 秒，单键读取限 10 秒，均含正文。首载出现重复键时整份快照作废。已确认键若缺行、版本倒退或同版本的值或 `mutationId` 改变，保留原记录并提示复核失败。删除通过更高版本的 `null` 确认 |
| 保存 | 每次 `PUT` 含回执限 20 秒。服务端按会话、数据键和 `revision` 条件写入。客户端仅在账户、键、值和 `mutationId` 匹配且版本恰好加一时确认。一次写入失败后其余键可继续处理 |
| 结果未知 | 超时、丢失回执或未明确拒绝写入的异常，按原值、原版本与原 `mutationId` 重试。同键后续编辑须等待原写入确认 |
| 写前拒绝 | 仅当接口明确返回 400 的 `INVALID_ACCOUNT_DATA` 或 `INVALID_JOURNAL_DATA`，或 413 的 `PAYLOAD_TOO_LARGE` 时，修正后的内容可沿用原版本直接提交 |
| 版本冲突 | 409 冲突保留本机编辑，手动核对差异。工作台视图可在严格[同值复核](ai/domain-invariants.md#账户隔离并发和失败恢复f09--f12--f13)后采纳服务器更高修订。只有最近浏览和收益观察允许[重读并重算](#跨页面核对与状态隔离)，每轮每键最多两次 |

服务端流式读取请求体，将解码后的值与外层 JSON 开销分别限额，见[个人数据同步契约](data-formats.md#个人数据同步契约)。切号、退出或同账户重新载入后，旧请求不能确认当前编辑。新增个人数据键需加入白名单，核对[账户同步回归](../web/tests/account-sync-reliability.test.mjs)和[跨窗口冲突](../web/tests/account-data.test.mjs)。

[holdingSignalStore.ts](../web/app/lib/holdingSignalStore.ts) 在同一 D1 批处理中应用信号观察与评估时点。按观察时点和服务器接收时点中较早者核对市场时钟，拒绝将尚未收盘的当日日 K 标为定稿。账户、证券、周期、交易日及 K 线时点共同标识一条信号。较旧的观察不能回滚新状态，重复取得一致的 K 线不增加条目或重置已读状态。

[持仓对账](../web/app/lib/holdingReconciliation.ts)提交前重读账户持仓和涉及的自选。[useHoldingsSync.ts](../web/app/hooks/useHoldingsSync.ts) 以同一版本提交余额、流水和清仓归档，撤销清仓时重新核对归档时点和内容。清仓转自选先核对并保存自选，再写持仓。两个键有各自回执，未提供跨键事务。[批量监控](../web/app/features/portfolio/PositionMonitor.tsx)复用持仓行情与逐行判断，监控条件及最近变化另用 `ticklens.price-monitors.v1`。选股跟踪使用 [accountData.ts](../web/app/lib/accountData.ts) 白名单中的分市场键。

### 浏览器与服务端缓存

- 个人数据不写共享的 Local Storage；数据库响应使用 `private, no-store` 或 `no-store`。
- [browserCache.ts](../web/app/lib/browserCache.ts) 使用 Cache API 的 `ticklens-research-v2`。读取要求响应成功、`X-TickLens-Cached-At` 为写入器生成的标准 UTC 时间，且年龄在零至调用方上限之间，默认七天。缓存不可用按未命中处理。同页同键按调用顺序写入，时间取发起写入时刻。不同键互不等待，跨窗口无写入顺序保证。缓存时间不替代上游采集时间或报价时间。
- 个股三路数据请求遇网络 `TypeError` 或不含 `Retry-After` 的 408、502、503、504 时，间隔 500 毫秒重试一次。仅行情和新闻在网络异常且仍有剩余时间时读取只读缓存。HTTP 错误、取消和整体超时不回退。错误正文断流仍保留 HTTP 状态。
- 个股主查询先解析并核对证券，日 K 还要检查接收时点及同证券日期和采集时间是否倒退。只异步写入未跳过异常行的网络结果。缓存命中保留原写入时间，分区显示且不计入本次联网成功数。见[查询回归](../web/tests/stock-page-lifecycle.test.mjs)。
- [组合冷加载](../web/app/features/portfolio/cachedDailyHistory.ts)并行读取同证券的个股与持仓日 K 缓存，分别对应 1250 和 180 个交易日的请求，共用 2 秒等待上限。逐份核对证券、原始 OHLC 完整性和市场当地时序。行情日期不能晚于采集日，采集时间不能晚于缓存写入。一份损坏或超时不影响另一份提供历史关键位。见[缓存回归](../web/tests/cached-daily-history.test.mjs)。
- [选股恢复](../web/app/features/screener/scanRecovery.ts)按市场分开保存公开主批完整结果 `screener-completed`（七天）、部分结果 `screener-partial`（十五分钟）和有样本的策略证据 `screener-evidence`（七天）。保留原日期、时点和续扫标识，剔除断点及本轮令牌。历史结果只能按原时点查看。账户筛选、手动留存的排名和次日核验不进入该缓存。
- 上游客户端的模块级缓存与响应缓存头用于公共行情复用，不是持久数据库，也不保证跨 Worker 实例共享。
- `ticklens.*` 存储键、缓存名与部分响应头是兼容性标识。产品名为 TrendSight，不能仅为统一命名而批量替换它们。

## 构建与迁移边界

[简报 v2](monitor-brief-v2.md)不增加数据库迁移。持仓采集沿用 `monitor_snapshots` 的账户、持仓修订及并发条件写入，载荷增补场次和同日收盘证据。沪深五分钟线跟随同刻量额快照。reader 在一次 D1 批读中取得各行，按版本、部署与计算时钟生成快照 ID，无行情请求。浏览器和 Worker 由 Vite 注入同一构建信息，调度在启动时记录脚本指纹。见[发布核对与回滚](local-monitor.md#发布核对与回滚)。

`pnpm dev` 先运行 [migrate-local-d1.mjs](../web/scripts/migrate-local-d1.mjs)，通过 [wrangler.local.jsonc](../web/wrangler.local.jsonc) 幂等应用本地 SQL 迁移，再启动服务。本地默认存储根是 `.wrangler/state`，Wrangler 在其下使用 `v3/d1`。

[drizzle.config.ts](../web/drizzle.config.ts) 从 `db/*.ts` 生成 SQLite/D1 迁移。`pnpm build` 只构建和打包；[sites-vite-plugin.ts](../web/plugins/sites-vite-plugin.ts) 将 `.openai/hosting.json` 和 `drizzle/` 复制到 `dist/.openai/`，不会替代目标 D1 的迁移应用，也不会自动发布。独立部署须使用自己的托管项目和数据库。

## 修改时必须保留的边界

- A 股与美股使用各自端点和适配模块；`security.ts` 统一身份，美股持久键使用 `US:` 前缀。原币金额按 CNY / USD 分开统计；组合首页另按显式、可编辑的 USD/CNY 汇率展示人民币合计。跨日时仅合计成本和市值，保留各市场单日原币盈亏。
- CSV 日 K 代理记录、Level-1 明细、财务报告和实时快照含义不同；修改计算前先读 [领域约束](ai/domain-invariants.md)。
- `app/page.tsx`、`market.ts`、`screenerData.ts` 是大型编排/领域入口；修改符号前按 `AGENTS.md` 做影响分析，再读取具体调用链。
- UI 样式同时来自全局层和 CSS Modules；静态源码测试不能证明真实布局效果，界面改动还需浏览器验证。
- 每次功能、API、持久化、运行命令或研究口径改动，同步 [相关文档](ai/documentation-maintenance.md) 和 [验证选择](ai/verification.md)，保持上下文可追踪。

## 跨页面核对与状态隔离

- [工作台历史](../web/app/hooks/usePortfolioTabHistory.ts)在当前账户组件内按浏览器条目保存最多 64 份位置。证券键和偏移只留内存。没有 Navigation API 时仅在 history.state 增加不含业务数据的标识。返回个股来源和显式锚点仍由各自的定位逻辑处理。
- [选股页](../web/app/screener/page.tsx)将市场与视图写入 URL。按账户、市场暂存筛选、对比键和行位置，重进时重新获取行情。换号和退出会清除内存，刷新后仅能恢复地址参数及另行保存的预设。
- [离开保护](../web/app/hooks/useUnsavedChanges.ts)覆盖策略和账户编辑的站内链接、历史穿越与刷新。优先在可取消的同文档导航事件拦截，其他环境通过 popstate 恢复。整页离开依赖浏览器的 beforeunload，需已有用户交互。
- [个人资料接口](../web/app/lib/authServer.ts)按提交字段核对客户端原值，在同一条 UPDATE 内核对账户、密码哈希和这些字段的数据库值。与账户数据的 revision 队列分开处理。见[个人数据契约](data-formats.md#个人数据同步契约)。

- [全站搜索](../web/app/components/SiteBanner.tsx)按市场调用两个检索端点的多候选分支，单市场含正文限 15 秒。跨市场查询一侧失败时仍展示另一侧结果并标明缺口。只有精确代码或完整检索下唯一的精确名称可以默认选中。关闭搜索、更换输入或跳转时取消旧查询。单条检索仍服务个股、新闻与财务。
- 美股多候选另用[交易所目录](../web/app/lib/usExchangeDirectory.ts)补充场所，最多等待 1.8 秒。实例内缓存公开代码与场所 6 小时，失败且无有效缓存时以空目录暂缓重试 1 分钟，候选仍可返回。
- [研究参数](../web/app/lib/studyView.ts)以同一份参数生成命名视图和公开链接。叠图源与计算基准相同时复用数据。账户中的自定义名称、持仓和复盘不进入链接。公开链接打开后按接收侧行情重新计算。
- [收益录制器](../web/app/hooks/usePortfolioEarningsRecorder.ts)以同源浏览器锁串行处理自动写入。跨设备仍以 D1 的版本校验为准。复盘重新激活时只读核对。远端版本前进时，本地无编辑可刷新，有未提交变化则保留待对照项。见[复盘和账户](investor-journal-implementation.md)。
- 恢复视图、自选、汇率和选股预设只读。实际查询成功后才记录最近浏览。自动记录遇到 409 时，须先确认同一账户代次及更高版本。[最近浏览](../web/app/lib/recentStocks.ts)按证券键保留最新时间的 20 只，收益先采纳可解析的远端记录再按最新持仓重算。

## 页面说明、折算和日历更新

全站布局挂载单一 [HelpLayer](../web/app/components/HelpLayer.tsx)。短说明使用有可访问名称的 `button[data-help]`，长说明和次要表格按需展开。关键风险、缺数和冲突留在可见层。组合页的[汇率轮询](../web/app/hooks/useUsdCny.ts)通过登录态只读接口获取公开报价，无需向行情源发送账户或持仓。市值折算与全仓权重使用同一报价。原币账本与[日历复核](earnings-recovery.md)独立运行。
