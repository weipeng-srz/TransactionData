# 功能研究与排障地图

这是**现有实现的研究路径**，不是待开发功能清单或产品路线图。功能编号与[代码与功能地图](code-map.md)一致；先用代码地图定位，再按本页收集证据，不必一次加载全部模块。跨功能约束见[领域约束](ai/domain-invariants.md)，开发与验证命令见[贡献指南](../CONTRIBUTING.md)。

路径约定：`app/`、`api/`、`db/` 等入口按 [代码地图](code-map.md) 解析；裸文件名从该功能行定位，测试文件均在 `web/tests/`。本页的证据步骤是建议执行的验证，不代表本次文档整理已运行全部测试。

## 使用方法

1. 明确功能编号、市场、证券键、日期、登录状态和期望行为；生产问题先保存脱敏后的实际请求、响应及错误。
2. 用 GitNexus `query` 找执行流、`context` 看关键符号，然后按下列顺序读源码；修改符号前执行 `impact`，遵守根 [AGENTS.md](../AGENTS.md)。
3. 对照“输入 → 归一化模型 → 计算结果 → 展示/保存”找首次偏差；区分上游缺失、解析失败、模型不可用和 UI 未展示。
4. 测试名表示可复用的验证入口，不表示本次已经运行。修改后记录实际命令、结果与未覆盖边界，并按[同步规则](ai/documentation-maintenance.md)更新相关文档。

## F01 证券检索与导航

- **桌面导航**　1024px 起导航为单行，821–1023px 为双行。`--desktop-banner-offset` 分别为 88px 和 144px。在已向下滚动的吸顶页签上主动切页时，按当前可见面板和导航底部的距离回到内容开头。自选和持仓共用 `positions` 面板。嵌套财务页签、历史导航、锚点和返回持仓继续各自定位。
- **访客路径**　首页“搜索股票”聚焦全站搜索。个股页的登录、注册入口仅将证券路由键和当前主页签放入站内 `next`，包括加载阶段。专业模式、图表选项和其余查询字段不随这次登录传递。
- **研究问题**：简称/代码为何找不到、A 股与美股为何串股、链接/返回为何丢失工作区？
- **读取顺序**：[security.ts](../web/app/lib/security.ts) → [workspaceNavigation.ts](../web/app/lib/workspaceNavigation.ts) → `stockLookup.ts` / `usStockLookup.ts` → `app/page.tsx` 查询入口。
- **数据流与口径**：符合格式的 A 股代码直接规范化为 CN 身份并请求行情，名称及美股输入经过检索；A 股规范化为六位代码，美股路由为 `US:<SYMBOL>`。格式通过不等于行情存在，不能仅因字符串像美股 ticker 就确认有效证券。
- **证据**：比较请求市场、规范化代码、API 返回身份和最终路由；运行 `stock-lookup-route.test.mjs`、`us-stocks.test.mjs`、`workspace-navigation.test.mjs`。
- **边界**：未知代码、接口失败、旧 A 股记录分别处理；不要用美股检索结果填充 A 股缓存。
- **加载恢复**：证券识别、三路数据、响应体与只读缓存读取共用 15 秒预算；超时进入可重试错误态，成功区域保留，切换或卸载取消旧请求。初始加载需兼容 React 开发模式 effect 重放，不能用一次性 ref 阻止取消后的重启。
- **手机导航**：≤820px 的搜索由放大镜展开原表单，关闭/遮罩/Escape 后归还焦点；候选检索传 `multiple: true`。按市场和代码合并候选，简称有歧义时需选定证券。页签实际溢出时出现“更多”。页面滚动超过 96px 显示头像、页面链接与搜索的精简栏，回到 24px 内恢复完整栏，中间区间保持状态。正文占位不随收缩改变，`WorkspaceTabs` 的 sticky 偏移按 banner 状态切换。首次搜索引导通过 `trendsight:open-search` 展开面板，不能直接聚焦隐藏输入框。参见 [50项手机优化](mobile-ux-product-spec.md)、[测试方案](mobile-ux-test-plan.md) 与 [验收记录](mobile-ux-acceptance.md)。

- **持仓内切换**　`Home` 保存打开个股时的可见顺序与当前账户工作台。上一只/下一只保留技术页签、可用周期与分时入口。返回时核对原筛选、排序、展开项及原持仓行或时间线记录在视口内的位置。原项已消失时退回旧滚动位置。切换账户、刷新整页或从外部链接打开不保证恢复。见[返回与筛选回归](../web/tests/holding-filter-navigation.test.mjs)。

## F02 历史行情与 K 线

- **桌面布局**　821–980px 仍命中旧侧栏网格，`StockWorkspace.module.css` 要让正文跨满所有列。展开图表设置时让指标按钮成组换行。核对实际图表宽度、复权口径和设置区高度，仅看页面有无横向滚动会漏掉窄列。
小屏初始日线根数为 32（≤480）、60（≤820），宽屏 120。价格、信号、持仓和综合预设在工作台内切股保留。仅叠图可以与计算基准不同，正式信号日期差集按回测同方向间隔及观察信号过滤规则计算。

- **研究问题**：价格/成交量/换手率为何不同、当天 K 线何时出现、缩放和悬浮位置为何错位？
- **读取顺序**：[数据格式](data-formats.md) → `remoteMarket.ts` / `usStockMarket.ts` → [market.ts](../web/app/lib/market.ts) → `realtimeDailyCandle.ts` / `closedMarketDay.ts` → `MarketChart.tsx`。
- **数据流与口径**：上游日 K → 带 `#META/#DAY` 的 CSV → 解析/聚合 → 指标 → 图表；实时快照补当天数据时必须检查证券、日期、复权因子及是否收盘。
- **证据**：保留 CSV 元数据与异常日期原始行；运行 `remote-market.test.mjs`、`market-parser.test.mjs`、`realtime-daily-candle.test.mjs`、`closed-market-day.test.mjs`；交互再选 `kline-viewport.test.mjs`、`chart-interaction.test.mjs`。
- **权益核对**　日 K 的四个合成点不能还原逐笔或分钟交易。核对美股 [CSV 原始价与复权价](data-formats.md#美股日-k-和权益事件)、原始前收、报价昨收、每旧股派现与换股数。新浪因子和偏移量用于推算事件，同证券同日优先采用已登记的交易所更正。用 [LNOK 和拆合股用例](../web/tests/corporate-actions.test.mjs) 检查迟到补录和已调整昨收，避免重复计现。异常跳空、因子变化但缺明细或前收冲突时核对“待核验”状态。缺当日流通股本时不沿用昨日股本。
- **日 K 定稿**　[收盘复核](../web/app/lib/dailyCloseReview.ts)按交易所日历处理节假日和提前收盘。开盘前复核上一交易日。对照独立常规收盘报价与收盘后采集的同日原始日 K 的开高低收，核对报价成交量为正。沪深盘后报价还需同次返回且实际采集于收盘后的 15:00 同价有量分钟 K，缺失时继续等待。过期报价、日 K 备用报价和实时合成日线不能自证，跨午夜不能使旧盘中数据自动定稿。前台每 15 秒检查，越过收盘立即重取，未通过时按收盘后时长分段间隔 1、5、30 分钟重试。核对个股视窗不重置、持仓与导出终态一致。见[收盘回归](../web/tests/daily-close-review.test.mjs)。
- **美股收盘分级**　[收盘证据](../web/app/lib/usCloseEvidence.ts)区分同日常规报价与原始日 K 一致、[来源精度](data-formats.md#美股日-k-和权益事件)内相符、缺证据和收盘价冲突。前两种按常规报价估值，末分钟异价只提示末根未确认。缺证据不能定稿。收盘价冲突时列出各值，暂停估值、破位与突破判断及新信号，清除受影响的评分和预测。只刷新日 K 不恢复旧模型结果，下一次完整加载重新计算。交易所记录与日 K 的冲突跨日仍应排除。见[估值与冲突回归](../web/tests/us-close-evidence.test.mjs)。
- **悬浮距今涨跌幅**：`MarketChart.tsx` 日 K 明细显示 `(完整日线序列末根 close / 悬浮日 close - 1) × 100%`，与图表使用相同价格/复权口径；不以当前可视区末根为终点，不混用原始实时报价。显示末根交易日期，盘中已合并日线时随最新价更新；最新根为 `0.00%`，无效或非正价格显示 `—`，分钟 K 不显示此项。`daily-k-hover.test.mjs` 覆盖计算、历史视窗、缺失值与周期边界。
- **布局排障**：行情图表、K 线研判与折叠技术区由 `StockWorkspace.module.css` 的嵌套网格排列；卡片必须在模块内重置 `grid-area`，避免 `globals.css` / `apple.css` 的旧十二列定位产生隐式列。技术区在大于 900px、621–900px、至多 620px 时分别为三列、两列、单列；主力行为卡片仅在多列时跨两列。浏览器核对基础/专业视图、折叠开关及各断点的实际卡片边界，源码断言不能代替布局验收。

## F03 实时行情与成交下载

分时、五档快照、L1 文件各有独立截止。准备后从 CSV 读取盘后记录，记录数与交易笔数分列。分钟源缺口不推断为无成交。

- **研究问题**：为何盘口为空、行情刷新停顿、午休状态不对、成交下载缺行或降级？
- **读取顺序**：[realtimeMarket.ts](../web/app/lib/realtimeMarket.ts) / `usStockRealtime.ts` → `cnTradingSession.ts` → `dailyTrades.ts` → `RealtimeTradingPanel.tsx`；组合轮询另读 `portfolioRealtimePoller.ts`。
- **数据流与口径**：服务端快照/分钟线 → 市场时段归一化 → 轮询展示；单日明细独立走 `/api/local-stock-trades`，主源失败可降级备用源。
- **证据**：保存 `source/date/time/fetchedAt`、数据级别与降级说明；运行 `realtime-market.test.mjs`、`cn-trading-session.test.mjs`、`daily-trades.test.mjs`、`daily-trades-fetch.test.mjs`。
- **共用快照**　`quoteEvidence.ts` 判断时效，`portfolioFeedStatus.ts` 分开报价、分钟和日 K。[共享行情](../web/app/lib/realtimeFeed.ts)限同页同证券。[分钟检查](../web/app/lib/minuteQuality.ts)发现失败、空数据、缺口、倒退或延迟时，核对同日旧曲线、原采集时刻、过期标记和重试。首次取得残缺曲线只展示实有记录。恢复前个股隐藏分钟 B/S，持仓不提交分钟观察，缺口前的片段也不补判。有效报价可独立更新，旧报价不参与实时合并、风控或预测。L1 独立重试。见[共享行情回归](../web/tests/realtime-feed.test.mjs)。

- **美股时段**　[常规分钟](../web/app/lib/usMinuteMarket.ts)优先新浪，失败、为空或有缺口时查东方财富不复权分钟。转换到美东日期，和常规报价日期不符时不拼接。量额均为零的时段与未返回的时段分列，均暂停分钟 B/S。盘后分钟缺口不触发个股 3 秒重试，核对[刷新与缓存](architecture.md#行情缓存与重试)。新浪字段 25 提供常规时刻，字段 24 仅供辨识最近一条扩展报价。夜盘、盘前、盘后、部分 ETF 底层及单日目标仅供观察。报价、分钟和时段均可能缺失，不合成五档。核对[时段与空源降级](../web/tests/us-minute-market.test.mjs)及 F08 的分钟确认。
- **大额切片**　[资金面板](../web/app/components/LevelOneFlow.tsx)与下载共用同一份 L1。按全量、单条 ≥300 万、单条 ≥500 万分别取累计、最近 5/15 自然分钟与前窗、日内趋势。门槛重叠，不能相加。仅连续竞价按性质 2/B 买、1/S 卖。方向覆盖按金额计算，未知纳入分母，缺方向时净差留空。东方财富以价乘股数估算，腾讯采用源金额，聚合切片不能证明机构身份或还原订单。见[统计与时段用例](../web/tests/level-one-flow.test.mjs)。
- **沪深尾盘分钟**　[按结束时间还原区间](../web/app/lib/cnTradingSession.ts)。在 14:56:35 收到 14:57 栏时应显示「14:56–14:57 连续竞价 · 形成中」，金额不进入竞价卡。可直接跳到 15:00。核验有量末根后汇总晚于 14:57 至 15:00 的有量分钟，缺金额不报部分总额。见[区间回归](../web/tests/cn-trading-session.test.mjs)与[竞价卡渲染](../web/tests/realtime-chart-presentation.test.mjs)。
- **L1 收盘归属**　当前两源缺交易所原始时段码。按切片实际时刻检查 14:57–15:00 收盘集合竞价、15:05–15:30 盘后及两者间待核验记录。15:00:02 切片不能仅因图表观察窗归入盘后。展开盘后入口核对三组明细，刷新失败或截止倒退时查找同证券同日的过期提示。
- **同日证据**　登录后从[个股量能与披露面板](../web/app/components/StockFlowEvidence.tsx)核对 F07 截点量能、分时与 L1，展开龙虎榜、沪深股通十大成交股和当日巨潮原文。检查[披露接口](../web/app/api/stock-disclosures/route.ts)证券、日期、通道及各组空数组与未知的区别。多日榜保留统计期，净额只用同一行齐全的买卖额。榜单、通道、切片不相加。采集时刻不代表原始披露时间，不进回测。见[披露用例](../web/tests/stock-disclosures.test.mjs)。

## F04 财务诊断

已登记的 8 只美股 ETF 在财务页直接展示[单日目标和发行人资料](../web/app/lib/usMinuteSession.ts)，跳过企业财务请求。来源统计只计实际参与的两项。普通美股仍查 SEC。见[查询生命周期测试](../web/tests/stock-page-lifecycle.test.mjs)。

同业按期末日精确匹配，缺共同期不补值。最新期显示天数差与披露日期。整列无数据时禁用切换或明细趋势，扣非不可用时改看归母。流通股东仅按来源机构标识分类。

- **研究问题**：累计值与单季值为何不同、TTM/同比为何为空、银行现金流或美股财政年度为何特殊？
- **读取顺序**：[financials.ts](../web/app/lib/financials.ts) / `usStockFinancials.ts` → [financialAnalysis.ts](../web/app/lib/financialAnalysis.ts) → `FinancialDashboard.tsx`；既有校验背景见[财务校验记录](financial-validation-2026-08-19.md)。
- **数据流与口径**：原始报表按报告期对齐 → 流量指标拆单季/合并 TTM → 期末资产负债指标 → 诊断；估值快照、报告期、公告/申报日分别保留。
- **证据**：记录上游字段、财政年度、报告期、公告日、单位与缺失项；运行 `financials.test.mjs`、`financial-analysis.test.mjs`、`us-stocks.test.mjs`。
- **边界**：缺少前季或连续季度不得补零；亏损期现金覆盖率与薄净资产 ROE 不能按普通健康指标解释；SEC 数据不等于实时机构持仓。
- **长区间口径**：近 5 年 / 近 10 年只取年度报告并固定为累计值，界面显示原因及切回最近 8 / 12 季度的提示；季度区间恢复之前选择的单季度、累计或 TTM 口径。

## F05 新闻与情绪

- **桌面阅读**　检查 `experience.css` 与 `StockWorkspace.module.css` 的组合效果。基础视图的新闻筛选与标题应可直接阅读，模型事件长标题换行后仍能展开来源。
个股和组合以[事件卡](../web/app/lib/newsEvents.ts)归并同一证券有明确文献链接、公告编号或交易动作、标的及份额的报道。展开来源核对原文和进展，转载时刻不能代替披露时刻，仅标题相似不跨日合并。登录后可独立查询沪深行情日前后各一天、截至今天的巨潮原文。见[事件用例](../web/tests/news-events.test.mjs)。

评分和预测仍按各自截止日取日龄 0 至 14 天的原始报道。进展不倒填至最早报道日，日期无效、未来或过期内容排除。尚无分钟级新闻回放，上游已去除的来源无法恢复。

- **研究问题**：新闻是否属于当前股票、为何缺失/重复、情绪如何得出、缓存或备用结果来自哪里？
- **读取顺序**：[remoteNews.ts](../web/app/lib/remoteNews.ts) / `usStockNews.ts` → `stockNewsFallback.ts` → `news.ts` → `app/page.tsx` 新闻加载任务。
- **数据流与口径**：公开检索 → 相关性/去重/规则情绪 → CSV → 新闻模型；保留发布时间、采集时间、链接和来源，预测侧另按截止日筛选。
- **证据**：比对原文标题、股票身份、解析结果和降级提示；运行 `news-parser.test.mjs`、`us-stock-news.test.mjs`、`api-route-contracts.test.mjs`。
- **边界**：关键词情绪不是事件理解或收益预测；过期缓存与实时结果必须可区分，第三方失败不能拖垮其他数据区。

## F06 自选与持仓组合

- **列表入口**　空自选可点示例加入。空持仓显示“下载模板”和“前往自选”，模板复用原 CSV 导出，有持仓后显示“导出持仓”。两张列表末尾的箭头和证券名称打开同一证券，完整预测保留独立入口。
多证券导入分开预览持仓、自选、拒绝行与剩余容量，默认不动自选。缺价时保留全仓成本，市值和浮动收益仅基于同一批已估值证券。自选优先呈现持仓风险、数据缺口或信心不足。

- **研究问题**：删除自选为何仍应保留持仓、导入后少了证券、跨市场人民币合计如何形成？
- **读取顺序**：[holdings.ts](../web/app/lib/holdings.ts) → [watchlist.ts](../web/app/lib/watchlist.ts) → `portfolioPresentation.ts` → `PortfolioHome.tsx` → F13 同步链路。
- **数据流与口径**：账户自选与持仓独立加载 → 证券键并集去重 → 原币汇总 → 按显式汇率额外展示人民币总计；折算不改写原始持仓。
- **证据**：核对存储键、CSV 行、持仓并集、原币金额与汇率来源；运行 `holdings.test.mjs`、`holdings-independence.test.mjs`、`watchlist.test.mjs`、`portfolio-presentation.test.mjs`。
- **边界**：自选 50 条限制不能截断独立持仓；缺行情不应显示成已确认的零盈亏；汇率是可编辑的展示参数，不是自动取得的实时汇率。

- **对账与回执**　[对账](../web/app/lib/holdingReconciliation.ts)逐行比较名称、股数、成本及新旧数量，保留一致项时间和文件缺失项，可跳过变更。拒绝行不能代表清仓，存在拒绝行时禁按缺失项清仓。自选上限 50，独立持仓上限 200。清仓转自选须逐只选择并确认。提交前复查会话、持仓版本与涉及的自选，先取得新增自选回执再提交持仓。两键独立，后者冲突不回滚已保存自选。见[差异及冲突用例](../web/tests/holding-reconciliation.test.mjs)。
- **版本复查**　`useHoldingsSync` 对照服务器已确认的持仓键。重新激活、前台每 30 秒或手动核对时读取服务器，保留待保存编辑。核对刷新后服务器版本和逐项回执，不能仅凭预览认定已同步。

## F07 持仓收益与风控

- **估值覆盖**　持仓汇总展开“缺价”可按市场核对证券。某市场没有任何已估值持仓时，其已估值成本显示为“—”。检查全仓成本、已估值部分和交易日盈亏覆盖时分别核对分母。
收益录制按账户申请同源 Web Lock，刷新持仓及收益版本后复算并去重。若不支持锁，仍核对服务端版本。关键位筛选单列不可判。持仓风险只用完整日线，切换距离起点不改变参考价。

- **研究问题**：收益日历为何空白/失效、刷新为何不应补历史、盘中价格为何不能移动止损参考线？
- **读取顺序**：[portfolioEarnings.ts](../web/app/lib/portfolioEarnings.ts) → `usePortfolioEarningsRecorder.ts` → [holdingRisk.ts](../web/app/lib/holdingRisk.ts) → `PortfolioEarnings.tsx` / `HoldingRiskSummary.tsx`。
- **数据流与口径**：同一市场日有效报价与持仓签名 → 当日估算记录；完整日 K 的 ATR/支撑压力 + 原始成本/复权因子 → 风控参考线。
- **证据**：记录市场时区、行情日、持仓变更时间、`estimated/holdings_changed/incomplete_quotes` 状态；运行 `portfolio-earnings.test.mjs`、`portfolio-earnings-recorder.test.mjs`、`holding-risk.test.mjs`。
- **边界**：这是观察到的持仓日盈亏估算，不是成交账本；不回填未观察日期、不跨币种加总；价格口径不兼容或日线不足时参考线不可用。

- **工作台即时估算**　[buildSessionProfits](../web/app/lib/quoteEvidence.ts)按市场、币种及该市场最近报价日分组。股数未变时取股数 ×（现价 + 已核实每股税前派现 − 原始前收）。成本浮盈不含分配，实际到账另需对账。拆合日只看每旧股理论回报，旧持仓未核对股数成本时暂停估值。查报价过期、权益冲突和缺价导致的未计入项。汇总单日折算要求两地交易日相同、估算齐全且汇率有效。跨日只分列盈亏，仍可参考折算市值。日 K 回退使用原始 OHLC 与原始昨收。
- **持仓日线关键位**：`holdingDailyLevels.ts` 排除评估日；前一交易日低点、前 10 日低点和前 20 日高点各用独立过滤条件，距离为（报价 ÷ 关键位 − 1）× 100%，含正负 2% 边界。持仓冷加载并行读个股详情公开行情缓存。已核验的历史关键位在等待当日定稿时仍可显示，退回历史时保留采集时间。
- **关键位空态**　全部持仓为参与数。查看[筛选证据](../web/app/features/portfolio/holdingRowEvidence.ts)的可判、命中与排除，按未舍入距离判断。排除分成超距与暂不可判，后者每只列出报价、日 K、交易日历或价格口径等一个主要原因。全部待核验时无法判断没有候选。
- **同刻量能与同行**　A 股从 09:35 起累计已完成的 5 分钟 K，午休沿用上午截点。量、额分别除以前 20 个交易日同刻累计中位数。展开样本核对重复、缺根、无成交、停牌待核实和超时。样本不足 20 个不给倍数。VWAP 用累计额除以股数，换手用累计股数除以同日流通 A 股本，源报价换手按原时刻另列。同行与行业指数取同刻。盘后全天放量另比前 20 日平均股数，不替代同刻倍数。见[单位和缺数](../web/tests/holding-turnover.test.mjs)及[请求重试](../web/tests/holding-turnover-lifecycle.test.mjs)。

## F08 评分、信号与隔日统计

个股与组合对齐日线终态，预测回看排除目标日，正常交易时段可另作盘中样本。交易日历给出下一有效目标日期和提前收盘时间。基础偏好只对阅读内容排序。回测卡和报告列出计算基准。

- **研究问题**：B/S 信号何时确认、回测为何跳过/延期退出、今日与明日模式是否混入目标日数据？
- **读取顺序**：[market.ts](../web/app/lib/market.ts) → `research.ts` / `stockScore.ts` → [nextDayPrediction.ts](../web/app/lib/nextDayPrediction.ts) → `nextDayPanelModel.ts` → 对应卡片与 `web/scripts/` 回测/训练脚本。
- **数据流与口径**　日线回测、分钟盘口回放和价格路径统计各有独立输入。面板模型与校准各自受训练截止日限制，新闻受预测截止日限制。
- **证据**：固定输入切片、市场、基准、成本、模式、模型版本和训练截止日；运行 `bs-signal-v2.test.mjs`、`research-tools.test.mjs`、`stock-score.test.mjs`、`next-day-prediction.test.mjs`。
- **边界**：追加未来 K 线不应改变已确认历史信号；不删除受阻/亏损退出样本；评分不是上涨概率，历史报告结论不能当成当前版本的已验证表现。
- **布局排障**：`StockModelContent` 直接返回子组件，预测、B/S 回测和高级研究卡是 `StockWorkspace.module.css` 中 `.models` 的直接网格项。面板使用单列并统一重置子项 `grid-area`，间距由 `gap` 管理；不能沿用回测卡在旧页面中的 `1 / 13` 列、第四行定位。基础视图隐藏回测卡，验证必须覆盖专业视图三卡展示、切换标签后恢复、桌面与手机宽度。

- **信号明细和时间线**：`SignalInspection` 区分 K 线触发价、当前报价、固定的首次确认和最近复核。缺触发价显示未取得。反转比较同市场交易日、证券、周期内相邻的有效确认记录。覆盖有独立的实际评估证据；分页和 CSV 可读取该范围的全部已保存记录。未读水位由用户操作推进。
- **日线回测**　个股与组合按 F02 独立核验日 K。模型、回测卡与导出始终用定稿日 K，切图表周期不变。价格口径待核验时暂停验证。选股缺独立报价时可展示盘中日 K，但排除该日回测。基准日另核对。检查信号后下一根日 K 开盘、费用、A 股 T+1、受阻顺延与未退出，窗口按 5/10/20 根计算。
- **分钟时钟**　[signalEvidence.ts](../web/app/lib/signalEvidence.ts)用交易所本地分钟末标签。报价与分钟各自采集，最早共同可见为较晚时点。A 股形成中的标签最多提前出现一分钟，未来确认不入库。美股从 09:31 起须有量且连续有效，常规盘 390 根，提前收盘 210 根。下一根有效分钟确认前根。有量尾根须在收盘后取得分钟和报价，沪深价差不超过 0.001 元，美股常规收盘报价与分钟收价按四位小数一致。美股收盘后还须核对日 K 才恢复页面判断。见[时钟用例](../web/tests/minute-evidence-clock.test.mjs)。
- **分钟 B/S 复核**　[复核](../web/app/lib/minuteSignalContext.ts)只看触发分钟及以前已完成的同日 K，核对触发价、5/15/60 分与日线、VWAP、前 10 日低与前 20 日高。突破 B、破位 S 要求连续两根完整 5 分钟收价和触发价同越关键位，沪深不跨午休。趋势 B 要求四周期同升、价在 VWAP 上且日线未破位。其他可比 B 为反弹观察。日线破位且低于 VWAP 时即使出现 B 仍提示高风险。机会、风险各按命中与可核验项计分，后续失效时间单列。当前日线参考仅支持可比的 A 股，缺证据或美股 B 分类待核验。见[分型用例](../web/tests/minute-signal-context.test.mjs)。
- **时效与缺口**　[延迟](../web/app/lib/holdingSignalLatency.ts)按已加载、符合筛选的分钟记录，从触发分钟结束到首次确认快照、本机可用、账户接收，分段给出 P50、P95、最长与缺数。上游未提供独立生成时钟。初始化补录、已知缺口补采或晚到超过两分钟的记录不计实时新增。重传和撤回看变更链，重连可重试挂载期间的内存队列，不能重建关页期间未采集的历史。对照[时间线回归](../web/tests/holding-signal-timeline.test.mjs)与全部匹配页 CSV。
- **分钟回放**　在持仓时间线手动读取同一版本的全部分钟记录。由[变更链](../web/app/lib/minuteReplay.ts)恢复确认与撤回，最早可用取确认快照、本机可用、账户接收的最晚者。缺首次确认跳过，缺送达证据默认排除。若 14:24 的 B 和 14:32 的 S 到 14:51 同批可用，同证券两者都不成交。撤回取消待成交委托，保留已成交事实。链断裂与撤回分开处理。
- **成交限制**　模拟成交需另导入[本地盘口 CSV](data-formats.md#分钟回放盘口-csv)，仅有账户信号时只核查时序。按可用后、延迟不超 10 秒的连续交易盘口，卖一买入、买一卖出，一档深度须足够。买入最多等 120 秒，A 股 T+1，卖出受阻顺延。查停牌、涨跌停、同价对手成交证据与排队假设、滑点、费用、跨日派现与换股、未成交和未平仓。L1 切片不能代替盘口或真实排队顺序。见[分钟回放回归](../web/tests/minute-replay.test.mjs)。
- **分组表现**　[日线](../web/app/lib/signalPerformance.ts)从正式 B3/B4/B5 收盘观察后 10 根收盘，[分钟](../web/app/lib/minuteSignalPerformance.ts)从可用后第一笔双边中价观察 5 或 15 分钟。按市场、分数和可用的行业或波动状态分组。分钟排除估时确认，标签只取可用前已接收的盘口。每组用此前交易日已结束的最近 20 个样本（至少 5 个）估算当日正收益概率。对照样本量、均值、正收益占比、最差单路径回撤、滚动样本外 Brier 分数。窗口可能重叠，未扣费，不能等同组合净盈亏或组合回撤。见[分组回归](../web/tests/signal-performance.test.mjs)。
- **V3 研究版**：在个股日 K 的「K线研判 → BS 规则」选择。[分类实现](../web/app/lib/signalGuideV3.ts) 优先检查跌破前 10 日低点且量能达到前 5 日均量 1.5 倍的强 S，其次为跌破 MA5 且 MACD 柱回落或 KDJ 死叉的 S。单独上涨九转或 RSI 上穿 75 为观察 s。
- **V3 买点**：超跌反弹需 RSI 从不高于 35 回升或触及布林下轨收阳，另需双条件同时出现、收复 MA5 或动能改善之一。量能低于前 5 日均量、同期基准不全、基准近 20 期下跌且个股未跑赢时降为 b。正式 B 从 3 分起，跑赢基准、量比达到 1.5 各加 1 分。趋势回踩和放量突破优先识别但仅观察。同向正式信号间隔至少 3 根。见[实验结果和限制](../web/reports/bs-daily-validation-2026-12-14.md)。
- **公告对齐**　信号记录可查询巨潮资讯网在信号日前后的原始公告。核对公告编号、原文地址、查询范围内最早披露与各文件进展阶段。只知日期时不判断分钟先后，公告与信号同时出现不构成因果证据。

## F09 研究记录、历史标注与导出

- **研究问题**：旧标注/投资备忘录是否收在历史记录中，个股复盘是否隔离市场与证券，保存视图/打印为何丢布局，旧研究接口如何兼容？
- **读取顺序**：[page.tsx](../web/app/page.tsx) 的 `WorkspacePanel view="notes"` → [StockReviewEntry.tsx](../web/app/features/review/StockReviewEntry.tsx) → `/review` 的 [ReviewEditor.tsx](../web/app/features/review/ReviewEditor.tsx)；研究工具回调回到 `page.tsx` 的保存/恢复/导出与 `useResearchPrint.ts` → F13。旧接口另读 `api/research-state/route.ts`。
- **当前数据流**：界面中的“交易复盘”展示共享 journal 内本市场/证券的记录；新建/编辑链接进入复盘中心，复盘正文和草稿由 F12/F13 保存。“研究工具与历史记录”内联折叠区展示保存视图、恢复视图、导出报告、打印/PDF，以及已有标注和 `ticklens.investment-memo.v1:${code}` 历史备忘录；折叠不代表数据丢失。
- **旧实现边界**：[ResearchDock.tsx](../web/app/components/ResearchDock.tsx) 和 `features/stock/ResearchNotes.module.css` 仍保留在仓库，但当前 `page.tsx` 未导入或挂载该组件。其编辑/更多菜单源码及 `research-notes.test.mjs` 的独立组件测试是历史实现证据，不能当作当前页面入口或手机优化已生效的证据；先核对实际挂载再修改样式。历史账户键不因界面迁移而批量重命名。
- **证据**：运行 `stock-review-entry.test.mjs` 检查市场/证券隔离、历史备忘录读取及 `page.tsx → StockReviewEntry` 挂载约束；编辑检查 `review-editor.test.mjs`；导出/打印和同步检查 `research-print.test.mjs`、`research-cloud-sync.test.mjs`、`research-state-concurrency.test.mjs`。浏览器展开实际历史工具区，并检查真实复盘 textarea 的计算样式；不能只检测 CSS 文本。
- **移动样式排障**：当前长文编辑规则在 `ReviewEditor.module.css`，工具区规则在 `StockReviewEntry.module.css`。父工作区 CSS Module 的后注入规则可能覆盖同权重声明；使用语义字段选择器限定手机修复，并在浏览器测量最终字号/高度。2026-10-13 修复证据见 [手机验收记录](mobile-ux-acceptance.md) 的 BUG-MOBILE-07/08。
- **兼容边界**：旧 `research_states` 是兼容链路，不能替代当前个人数据入口；旧持仓清理不能覆盖同时发生的新写入，也不能从共享浏览器状态复活删除项。
- **分享恢复**：仅含 `stock/tab` 的普通个股链接不提示恢复；兼容 `tf/lower/ov/from+to/mode/benchmark`。新链接通过 `first/last` 匹配实际 K 线，缺失时提示并使用默认区间。规则、交易摩擦和叠图见 [studyView.ts](../web/app/lib/studyView.ts)。行情成功后即可恢复，不等待财务/新闻；非法参数忽略。`stock-page-lifecycle.test.mjs` 覆盖普通链接、非法参数、真实分享、首屏重试与开发模式 effect 重放。

## F10 智能选股

- **候选定位**　空研究池的“查看候选”回到策略股票池。阶段操作同时切换策略、排序并定位股票池。核对补充扫描和交叉验证可同时挂载，候选表操作列不覆盖评分，窄窗口可在表内滚动。
查[市场验收](investor-markets-implementation.md)核对单条件放宽、三股对比、评分贡献、代理降级、样本分母与跨页转复盘。原策略回看限当前候选。手动留存的次日观察名单可独立于当前榜单核验。

- **研究问题**：候选为何被过滤、A/美股扫描覆盖是否一致、研究池与策略证据为何不同？
- **读取顺序**：[screenerTypes.ts](../web/app/lib/screenerTypes.ts) → [screenerData.ts](../web/app/lib/screenerData.ts) → `app/screener/page.tsx` → `ResearchPoolView.tsx` / `StrategyEvidenceView.tsx`。
- **数据流与口径**：行情列表 → 质量/规则预筛 → 日 K 丰富与评分 → 候选/滚动证据；研究池和界面偏好经账户保存。
- **证据**：保留市场、扫描/质量/预筛数量、缺失数据及规则原因；运行 `screener-data.test.mjs`、`screener-security-filter.test.mjs`、`screener-views.test.mjs`。
- **边界**：美股输入是涨幅榜样本，不是全市场广度；确定性置信度不是校准概率；“吸筹/主升”等标签是价格行为规则，不能证明账户身份。
- **请求与完整性**：路由/数据函数 25 秒、页面 30 秒上限覆盖响应体等待；请求取消沿全部上游透传并停止队列，只缓存已完成结果，不能跨请求共享在途 Promise。任一分页或候选历史失败都会标记 `diagnostics.incomplete` 并展示原因及重试，部分结果 20 秒短缓存且 HTTP 不缓存；取消/整体超时不降级旧快照。`request-deadline.test.mjs`、`screener-request-lifecycle.test.mjs` 覆盖卡住的请求/正文、取消后恢复及部分扫描结果。

- **覆盖核对**　[扫描明细](../web/app/features/screener/ScanDetails.tsx)分列源总量、已读去重、入样、已评分、策略原始和筛后数。已读数应等于已评分加未入样、历史不足、抓取或评分失败及价格口径排除数。未入样只计首个原因。美股批次不额外请求复权文件，已知权益导致因子变化或异常跳空时排除，仍可能漏检。无报价或评分不完整不能得出无候选结论。
- **抽样与批次**　A 股最多 60 页 × 100，首批依次取昨日涨停涨幅前 7、连板及封单前 7、趋势前 14、平台前 12，去重补位至多 36 只。事件池可绕过常规质量门槛。美股涨幅榜最多 14 页 × 20，标准前 22、仅扩展池前 10，标准补位至多 32 只。补充批按首批因限额未入样的合格代码顺序重取和核验，不能合并为同刻全市场排名。见[抽样和计数回归](../web/tests/screener-scan.test.mjs)。
- **进度与快照**　检查 [NDJSON](data-formats.md) 的阶段、完成任务数与终态，失败任务也算已结束。缺终态视为失败。可选研究超时可保留本次评分并标注缺口。手动刷新绕过短缓存，失败时页面另列带交易日及采集时间的历史快照。补充批次独立，不读写首批缓存。
- **榜单阶段**　[筛选与跟踪](../web/app/lib/screenerAssessment.ts)区分关注、等待回踩、待突破确认、涨停不可追、停牌或无成交。比较原始、筛后和各策略角标。分别尝试排除科创板、ST 和已知交易障碍。评分与候选状态不能证明实际可买。选股扫描没有个股分钟信号覆盖保证。
- **交叉验证**　[当前筛后候选](../web/app/features/screener/CandidateValidation.tsx)另行排序，不覆盖原评分。查同期 20 根相对沪深 300 或 SPY 的收益差、行业指数或同行涨跌与广度、同刻成交额、巨潮催化和风险扣分。只用扫描前可核验的披露，同日无时刻者排除。同行可能只有本批已评分证券，美股缺同刻量能和公告。缺项保留未知，不重分权重。
- **次日核验**　[分市场账户名单](../web/app/lib/candidateValidation.ts)仅保留每日首次手动留存的排名，各最多 30 期。旧快照不可追记。核对下一交易日原始日 K，当天另验独立收盘报价。缺失、权益待核验或停牌时保留名单，可重试。沪深以外 A 股暂不支持。汇总目标日开盘至收盘等权变化，不计入持仓收益。见[候选与跟踪回归](../web/tests/candidate-validation.test.mjs)。

## F11 全球市场

概览对交易场所去重，涨跌分母包含平盘，缺价单列。地图区域键盘联动。收盘、报价、采集时点和精度分开呈现。

无有效样本时广度用“—”占位，区分加载中、没有报价和没有开市交易所。美股 VIX 在概览和区域卡都显示两位小数，A 股压力代理保留一位。地图标记按下时须保留定位变换，避免鼠标按下与松开时目标错位。

- **研究问题**：全球状态是否按当地时间、美股盘后为何显示 ETF/期货、两市成交额/恐慌指数为何不同口径？
- **读取顺序**：[globalIndexes.ts](../web/app/lib/globalIndexes.ts) → `usMarketIndexes.ts` → `app/features/global-markets/` → `/api/global-indexes`。
- **数据流与口径**：指数目录和公开报价 → 各市场时区/交易阶段 → 地图与概览；沪深成交额只按共同交易日求和，扩展时段代理与现货收盘分列。
- **证据**：保存指数 ID、来源、时区、获取时间及现货/代理标记；运行 `global-indexes.test.mjs`、`fear-gauges.test.mjs`、`global-layout.test.mjs`。
- **边界**：不要把 ETF/期货代理写成现货指数新成交，不要把自算压力代理写成官方 VIX；时段规则不等同于完整交易所假日日历。

## F12 交易复盘

快速观察与交易登记共用记录 ID。费用待补可钻取，复核历史保留原计划。策略规则分当前版本与全部版本，样本分母链接至实际记录。

日历单日与日期范围互斥，起止倒置时显示日期错误。无匹配记录可清空筛选。市场观察没有代码和操作价时省略空的行情栏。交互与口径见[复盘布局](trading-review.md#页面布局)。

- **研究问题**：草稿为何不能完成、操作后涨跌为何不同于实际收益、改策略后历史规则是否改变、导入冲突如何保留？
- **读取顺序**：[交易复盘说明](trading-review.md) → [tradingJournal.ts](../web/app/lib/tradingJournal.ts) → `reviewValidation.ts` / `useReviewQuotes.ts` → `ReviewEditor.tsx` / `ReviewWorkspace.tsx` → F13。
- **数据流与口径**：编辑草稿 → 业务校验 → 复盘/规则/策略快照 → 逐键保存；标的涨跌与手填成交净盈亏独立计算。
- **证据**：记录草稿/完成状态、费用是否已知、策略快照、编辑基线和保存响应；运行 `trading-journal.test.mjs`、`review-quotes.test.mjs`、`review-editor.test.mjs`、`review-strategies.test.mjs`、`review-account-database.test.mjs`。
- **边界**：费用未知不是零，未平仓不是已实现收益；合并导入不清空历史，同 ID 冲突保留现有数据；完成保存要等数据库确认。

## F13 账户与状态同步

登录注册保留站内去向。窗口激活核对复盘，区分最后保存与最后核对。出现 409 时按键查看两端差异和导出，保留编辑内容。合并独立复盘仍检查服务端版本。

个人中心的桌面侧栏可跳到个人信息、数据同步与备份、登录安全、退出登录四个区块。点击侧栏的“退出登录”仅定位，需在目标区块按按钮才会执行退出。

- **研究问题**：为何 401/409、换号后旧数据闪回、响应丢失后重试是否重复写、编辑是否真正落库？
- **读取顺序**：[AuthProvider.tsx](../web/app/components/AuthProvider.tsx) → `authServer.ts` / `serverIdentity.ts` → [accountStorage.ts](../web/app/lib/accountStorage.ts) → `api/account-data/route.ts` → `db/accountSchema.ts`。
- **数据流与口径**：数据库会话确认身份 → 账户 hydrate → 内存 facade 待写队列 → `user_key + key + revision` 条件更新；`mutationId` 识别响应丢失后的同一次写入。
- **证据**：只保留脱敏用户标识、数据键、revision、mutationId 和错误码，勿记录密码、cookie、复盘正文；运行 `auth.test.mjs`、`account-data.test.mjs`、`research-cloud-sync.test.mjs`、`account-access-policy.test.mjs`。
- **边界**：请求体 userId 不能授权身份；409 需保留编辑并重新加载合并，不能强制覆盖；晚到的旧账号响应不能写入新账号状态。
- **访客与限流**：匿名遥测仅开放 `/api/telemetry` 的白名单聚合，不开放选股或个人 API。登录采用每邮箱 10 次、每 IP 60 次的 15 分钟固定窗口；429 提示当前窗口剩余等待秒数，401 账号/密码错误另行提示。验证 `account-access-policy`、`auth`、`auth-client`。

- **持仓核对和失败隔离**　`GET /api/account-data?key=ticklens.holdings.v1` 读取当前会话账户的持仓版本和变更时间。手工写入 409 保留编辑、差异对照和导出，其他键仍可确认。丢失写入回执时按原值和原 `mutationId` 重试。持仓对账见 F06。
- **浏览与自动记录**　双窗口检查恢复视图、分享链接、汇率、自选、研究池及预设时不回写默认值。有效查询仍会写[最近浏览](../web/app/lib/recentStocks.ts)，持仓仍有收益观察。仅这两类自动记录可在 409 后核对同一账户与更高版本、重读并重算，每轮每键最多两次。手工持仓、自选和复盘不走此合并。见[多客户端冲突](../web/tests/account-data.test.mjs)、[收益重算](../web/tests/portfolio-earnings-recorder.test.mjs)和[页面恢复](../web/tests/stock-page-lifecycle.test.mjs)。

## 常见跨功能研究顺序

| 症状 | 优先排查 |
| --- | --- |
| 同一股票多个页面数值不一致 | F01 身份 → F02/F03 日期与价格口径 → F06/F07 汇总，不先修改格式化函数 |
| 股票页正常但预测/风控不可用 | F02 完整日线与复权 → F08 训练条件 / F07 数据门槛 |
| 登录后保存丢失或换设备不一致 | F13 身份/hydrate/冲突 → 对应功能存储键 → UI 保存确认 |
| 回测结果变好但无法解释 | F08 时间切片/成本/受阻成交 → 模型版本 → 重新生成可复现证据 |

新发现应写入对应专题文档或领域约束；本页只保留问题入口和证据路径，避免积累一次性日志、未经证实的根因或重复源码说明。
