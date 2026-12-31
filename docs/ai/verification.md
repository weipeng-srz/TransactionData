# 按改动选择验证

先读 [AGENTS.md](../../AGENTS.md)，修改符号前做影响分析，提交前检查变更范围。首次使用按 [Web 开发指南](../../web/README.md#环境与首次启动)安装依赖。下列命令均在 `web/` 执行。

## 运行入口与证据边界

```bash
pnpm lint
pnpm test
```

[package.json](../../web/package.json) 的 `pnpm test` 已包含 `pnpm run build`，随后执行 Node 测试。[CI](../../.github/workflows/ci.yml) 在 lint 和测试之后再执行离线浏览器回归。Node 需 22.13+，pnpm 版本跟随 `packageManager`。构建会生成 `dist/` 和 `.wrangler/` 日志或状态。

开发中可以直接运行选定文件，避免每次都构建；完整回归时再运行 `pnpm test`。测试类型应从源码确认，不能仅按文件名推断：

| 类型 | 例子 | 能证明什么 / 不能证明什么 |
| --- | --- | --- |
| 领域计算、解析器 | `market-parser`、`holding-risk`、`stock-score`、`trading-journal` | 直接导入 TS，验证输入输出与边界；不需要先构建 |
| API 与存储 | `api-route-contracts`、`account-data`、`auth`、`review-account-database` | mock 上游请求、注入数据库；SQLite 测试使用内存或临时文件，并非生产 D1 |
| 源码/CSS 静态约束 | `mobile-layout`、`global-layout`、`holdings-local-only` | 检查文件内容或约束；不等于浏览器视觉/交互验收。旧测试名 `local-only` 不表示当前持仓仍用 Local Storage |
| 组件逻辑模拟 | `review-workspace`、`stock-model-lifecycle` | TypeScript 转译 + VM / hooks 模拟，验证状态和竞态；不运行完整浏览器 |
| 构建产物 | `rendered-html` | 导入 `dist/server/index.js`，调用 Worker `fetch` 验证 HTML/重定向/访客拒绝；**必须先构建**，也不是完整浏览器 E2E |

部分文件混合静态断言与运行时测试。模拟网络验证解析、重试与降级。另做[公开数据源](../data-sources.md)抽样时，逐项记录市场、证券、交易日、时区、报价与采集时间、主备来源、请求耗时、有效行数和错误。区分未请求、请求失败、有效空结果与部分成功。单次成功不能证明持续可用。

## 离线浏览器回归

### 十角色回归

在 `web/` 使用项目要求的 Node 版本。数据层测试直接调用真实模块，在 Asia/Shanghai、America/New_York 和 UTC 分别运行可发现依赖主机时区的错误。浏览器用例需要先构建，使用临时 D1、独立注册账号和固定行情。与工作台用例分开使用 Playwright worker，以免共用每小时注册配额。

```bash
TZ=Asia/Shanghai node --experimental-strip-types --test tests/isolated-audit-data.test.mjs tests/kline-chart-options.test.mjs tests/volume-audit.test.mjs tests/model-evidence-details.test.mjs tests/offline-recovery.test.mjs tests/study-image.test.mjs
pnpm run build
TRENDSIGHT_E2E_CHROME=1 pnpm test:e2e isolated-audit.spec.mjs
```

用已安装的 Chrome 可设置上面的浏览器开关。使用 Playwright 提供的 Chromium 时省略该变量。对照[需求编号](../isolated-optimization-prd-2026-12-31.md)，重点检查异 ID 合法交易、撤回时保留编辑、账户重连、跨页焦点、视口像素间距和金额末位。网络阻断需确认没有被公共行情回放拦截器提前响应。

在 `web/` 按锁文件运行 `pnpm install --frozen-lockfile`。代码变动后先运行 `pnpm test` 或 `pnpm build` 生成当前 Worker。在本机已安装 Chrome 时执行以下命令。

```bash
TRENDSIGHT_E2E_CHROME=1 pnpm test:e2e
```

CI 使用 `pnpm exec playwright install --with-deps chromium` 准备浏览器，然后运行 `pnpm test:e2e`。首次安装依赖或浏览器可能联网。[测试夹具](../../web/e2e/worker.mjs)独立启动回环地址的 Worker，迁移临时 D1，用合成账户与[固定响应](../../web/e2e/fixtures.mjs)隔离外部行情。测试结束清理临时目录，不启动常驻监控。失败时查看 `web/outputs/e2e/` 内的脱敏截图、视口和请求顺序。

[工作流用例](../../web/e2e/workbench.spec.mjs)覆盖两市刷新期间的估值与按钮、财报结论依据、双标签同值偏好冲突、历史日 K 退出选点、伦敦行情时间和观察池跨模型比较。接口矩阵额外检查[本机路由](../../web/worker/monitorRoutes.ts)与[代码地图](../code-map.md#跨页面与-api-核对)的数量，请保留仓库根目录的 `docs/`。

## 按功能选组

### 按风险定向验证

在 Bash 或 Zsh 中按改动选一行运行。每行独立，不需要先构建。涉及共享数据时，按[代码地图](../code-map.md)补测使用这些数据的页面。

| 风险 | 定向命令 |
| --- | --- |
| 报价降级与并发、账户初次加载、指数覆盖、选股跨时段 | `node --experimental-strip-types --test tests/{data-reliability,screener-session-cache}.test.mjs` |
| 搜索误选、切页后迟到跳转 | `node --experimental-strip-types --test tests/{mobile-banner-behavior,stock-lookup-route,workspace-navigation,stock-page-lifecycle}.test.mjs` |
| A 股串股、错误复权、成交分页丢失 | `node --experimental-strip-types --test tests/{cn-provider-integrity,market-csv-integrity,remote-market,daily-trades-fetch}.test.mjs` |
| 美股证券身份、量额单位、拆股与时段 | `node --experimental-strip-types --test tests/{us-provider-integrity,us-stocks,us-minute-market,corporate-actions}.test.mjs` |
| 两市上游超时、日线与分钟异常、分支重试 | `node --experimental-strip-types --test tests/{market-upstream-resilience,realtime-resilience,stock-page-lifecycle}.test.mjs` |
| 请求超时、旧缓存覆盖、分钟倒退 | `node --experimental-strip-types --test tests/{network-integrity,cached-daily-history,request-deadline,realtime-feed,portfolio-realtime-poller}.test.mjs` |
| 收盘价冲突、跨日误用、日 K 定稿 | `node --experimental-strip-types --test tests/{close-evidence-integrity,close-continuity,daily-close-review,us-close-evidence}.test.mjs` |
| L1 缺笔、重编号、盘后和文件回读 | `node --experimental-strip-types --test tests/{trade-integrity,tencent-trade-batches,daily-trades-fetch,daily-trades,level-one-flow}.test.mjs` |
| 核价冲突、收盘恢复与旧收益覆盖 | `node --experimental-strip-types --test tests/{cn-quote-cross-check,us-quote-cross-check,quote-cross-check-flow,portfolio-earnings-conflict,monitor-service,review-quotes}.test.mjs` |
| 研究凭据、组合贡献、产业事件与引用 | `node --experimental-strip-types --test tests/{research-evidence,research-report-export,portfolio-risk,review-events,review-account-database}.test.mjs` |
| 分时、盘口和图表取价不一致 | `node --experimental-strip-types --test tests/{stock-chart-evidence,realtime-chart-presentation,level-one-flow,kline-interactions}.test.mjs` |
| 财报错期、缺失补零、同业错配 | `node --experimental-strip-types --test tests/{financial-integrity,financial-dashboard,financial-analysis,us-fund-profiles}.test.mjs` |
| 新闻误匹配、备用源失败、公告漏行 | `node --experimental-strip-types --test tests/{news-source-integrity,news-events,us-stock-news,holding-announcements,portfolio-workbench}.test.mjs` |
| 日线输入、权益、基准与成交 | `node --experimental-strip-types --test tests/{us-backtest-inputs,daily-signal-inputs,benchmark-recovery,guide-execution,research-versions,stock-page-lifecycle}.test.mjs` |
| 分组、警报、趋势、成交与[离线复测](../bs-strategy-research.md) | `node --experimental-strip-types --test tests/{signal-performance,signal-audit,v3-sell-risk,trend-study,backtest-card,minute-replay,minute-replay-ui,bs-allocation,bs-walk-forward,portfolio-backtest-version}.test.mjs` |
| 隔日预测、回测样本和报告导出 | `node --experimental-strip-types --test tests/{research-data-integrity,research-report-export,backtest-card,next-day-prediction,bs-signal-v3}.test.mjs` |
| 成交透视、分钟核对与离线归档 | `node --experimental-strip-types --test tests/{trade-pivot,daily-trades,minute-consistency,minute-replay,minute-replay-ui,holding-signal-timeline,research-versions,portfolio-backtest-version}.test.mjs` |
| 持仓误覆盖、成交归因、暂估误计 | `node --experimental-strip-types --test tests/{holding-data-integrity,holding-reconciliation,portfolio-earnings,portfolio-return-coverage}.test.mjs` |
| 组合筛选、监控、日历与信号明细 | `node --experimental-strip-types --test tests/{portfolio-home-ui,portfolio-detail-experience,portfolio-stock-list}.test.mjs` |
| 信号时点、尾盘覆盖、写入与分页 | `node --experimental-strip-types --test tests/{holding-signal-reliability,holding-signal-timeline,minute-signal-context,minute-evidence-clock}.test.mjs` |
| 选股缺页、基准错位、排名与跟踪 | `node --experimental-strip-types --test tests/{screener-source-integrity,screener-request-lifecycle,screener-views,candidate-validation}.test.mjs` |
| 全球市场过期现货、代理与历史缺口 | `node --experimental-strip-types --test tests/{global-data-integrity,global-market-view,global-indexes,investor-markets}.test.mjs` |
| 复盘报价倒退、费用精度、备份合并 | `node --experimental-strip-types --test tests/{trading-journal,review-quotes,review-workspace,review-editor,stock-review-entry,review-strategies}.test.mjs` |
| 登录回跳、切换账户与丢失回执 | `node --experimental-strip-types --test tests/{account-interface,auth-session-reliability,account-sync-reliability,account-data,auth-client,review-account-database}.test.mjs` |

### 补充验证

在 `web/` 运行 `node --experimental-strip-types scripts/benchmark-public-data.mjs`，用固定样本分别测 20 批全球指数解析与广度统计、1,000 次上海新闻时间格式化。每组跑 7 次，核对有效条数或输出长度后报告中位毫秒数。比较时固定机器和 Node 版本。脚本不联网、不写文件，不覆盖接口耗时或浏览器渲染。组合 250 只的并发上限和最终完成数另由 [data-reliability](../../web/tests/data-reliability.test.mjs) 使用模拟响应验证。

下表省略文件名前缀 `tests/` 与后缀 `.test.mjs`。按实际影响选择用例，再做[浏览器验收](#桌面布局与交互)。

| 改动 | 相关测试 | 核对要点 |
| --- | --- | --- |
| 两市行情主备与归档 | [market-upstream-resilience](../../web/tests/market-upstream-resilience.test.mjs) | 模拟沪深可选字段卡住、两路分钟超时、美股报价转备用源、日线乱序多处异常及归档读取超时。检查必要分支、原采集时间、主源恢复和迟到读取不发起写入 |
| 共享快照与分钟隔离 | [realtime-resilience](../../web/tests/realtime-resilience.test.mjs) | 两市核对错误分钟字段、带偏移量的采集时刻、跨日和恢复。沪深累计量额未变仍保留缺口，美股双源只供查看。损坏分钟带错误的未来时间不能阻止下次刷新。用超过 256 只的模拟池验证活动订阅保留、防倒退和有界淘汰 |
| A 股行情 / CSV / 交易时段 | `market-parser`、`remote-market`、`realtime-market`、`realtime-daily-candle`、`cn-trading-session`、`closed-market-day` | 触及路由加 `api-route-contracts`；真实行情与合成日 K 口径分开检查 |
| 证券查找 / 美股 | `stock-lookup-route`、`us-stocks`、`us-stock-news`、`api-route-contracts` | CN / US 键隔离、空数据与上游失败 |
| 新闻 / 财务 / 成交下载 | `news-parser`、`financials`、`financial-analysis`、`daily-trades`、`daily-trades-fetch`、`api-route-contracts` | 按实际改动选取；检查 CSV 下载字段与错误响应 |
| 指标 / 评分 / 预测 | `bs-signal-v2`、`bs-signal-v3`、`research-tools`、`stock-score`、`next-day-prediction`、`stock-model-lifecycle` | 日 K 定稿、B/b/S/s 分级、退出与回测时间切片、无未来数据泄漏、空历史、模型降级 |
| 持仓 / 自选 / 组合 | `holdings`、`holdings-independence`、`watchlist`、`portfolio-workbench`、`portfolio-earnings`、`portfolio-prediction`、`portfolio-realtime-poller`、`portfolio-score-popover` | 持久化变化加 `account-data`；账户切换、币种分组、旧持仓清理 |
| 持仓信号时间线 | `holding-signal-timeline`、`quote-signal-evidence`、`research-state-route` | 临时数据库验证覆盖起点、跨日保留、重复拉取、反转、确认后撤销及多窗口已读进度 |
| 持仓日线关键位与行情状态 | `holding-daily-levels`、`portfolio-feed-status`、`realtime-market` | 用可控交易日、时钟和独立报价／日 K 夹具核对前序样本、跨日和定稿 |
| 持仓同刻量能、同行与公告 | `holding-turnover`、`holding-announcements` | 核对同一截点、样本完整性、原文链接去重、日期精度和事件阶段 |
| 认证 / 账户保存 | `auth`、`account-access-policy`、`account-data`、`review-account-database` | 加构建后的 `rendered-html`。分开核对 UTF-8 值上限 2 MiB、JSON 转义、4096 字节额外开销、跨块字符与无效编码 |
| 旧研究状态 / schema / 迁移 | `research-state-route`、`research-state-concurrency`、`account-data`、`review-account-database` | 临时新库应用全部迁移，保留旧数据升级场景 |
| 交易复盘 | `trading-journal`、`review-workspace`、`review-editor`、`review-dialog`、`review-strategies`、`review-quotes`、`review-account-database` | 导入/导出、草稿恢复、持仓与复盘独立性、跨账户隔离 |
| 选股中断与续扫 | `screener-checkpoint`、`screener-request-lifecycle`、`investor-markets` | 模拟 37/56 页中断、再次断流、换会话、换市场、过期、错误体 HTTP 200。仅补 19 页并重新评分，检查部分结果、独立证据、旧详情与留存限制 |
| 行情与收益覆盖 | `portfolio-coverage`、`portfolio-return-coverage`、`portfolio-stock-list`、`holding-risk` | 20 只有价、5 只日 K 失败。核对独立分母、暂估明细、折算和日历，重试只请求目标证券。检查时间倒退、盘前误入、权益阻断与失效止损 |
| 回放反馈与研究时点 | `minute-replay-ui`、`stock-page-lifecycle`、`us-stock-news`、`news-events`、`next-day-prediction` | 复现分页版本反复冲突、无盘口和零样本。核对回跳、盘前报价、回购来源、截止后一秒的新闻和模型切换 |
| 选股 / 全球市场 | `request-deadline`、`screener-request-lifecycle`、`screener-data`、`screener-page`、`screener-security-filter`、`screener-views`、`global-indexes`、`fear-gauges`、`robinson-projection` | 缓存/失败回退、市场口径和列表范围；地图投影变化时选最后一项 |
| 图表 / 页面 / 样式 | `stock-page-lifecycle`、`chart-interaction`、`kline-viewport`、`kline-interactions`、`workspace-navigation`、`mobile-layout`、`mobile-banner-behavior`、`ux-release-guardrails` | 按组件补充对应 `*layout` / `*presentation` 测试；浏览器桌面/移动布局、滚动、hover、键盘和减少动效检查 |
| 权益事件与报价恢复 | `corporate-actions`、`remote-market`、`realtime-feed`、`daily-close-review`、`portfolio-earnings`、`watchlist` | 原始前收、复权参考、派现、拆股对账、日 K 滞后与当日元数据、跨日折算、过期和重试 |
| 对账和返回 | `holding-reconciliation`、`holding-filter-navigation`、`account-data`、`stock-page-lifecycle`、`portfolio-earnings-recorder` | 缺失默认保留，跨窗口旧版本拦截，手工冲突、只读恢复和可重算写入分开验证 |
| 分钟证据和表现 | `minute-evidence-clock`、`minute-replay`、`minute-signal-context`、`signal-performance`、`us-minute-market`、`holding-signal-timeline` | 延后确认、同批反向、撤回、缺盘口、锁板、T+1、跨日权益、样本成熟及美股分钟缺口 |
| 尾盘与分钟刷新 | `cn-trading-session`、`realtime-chart-presentation`、`realtime-feed`、`us-minute-market`、`portfolio-feed-status` | 模拟 14:56:35 收到 14:57 栏，核对连续竞价与未定稿提示。检查 15:00 空量、午休与尾盘跳分、主备源均失败、分钟不完整或倒退、保留原采集时刻、暂停观察、恢复及跨日隔离 |
| 同日收盘及收益快照 | `close-continuity`、`portfolio-coverage`、`portfolio-earnings`、`portfolio-earnings-recorder` | 已核验后连续失败、同价缺分钟、价格更正、换日、持仓版本及历史快照。失败请求不能增加成功数或产生信号 |
| ETF 与新闻 | `us-fund-profiles`、`stock-page-lifecycle`、`news-events`、`next-day-prediction` | 发行人净值时点、来源失败与公司报表分流。多篇离任报道只计一个事件，历史评价先按报道时间截断 |
| 选股轮次、研究候选与休市 | `screener-rounds`、`screener-request-lifecycle`、`portfolio-workbench`、`global-indexes` | 固定报价轮次推进 504 秒，跨提前收盘补批，核对合榜、防重、失败数与过期只读。模拟圣诞节无开市交易所 |
| 美股收盘价 | `us-close-evidence`、`stock-page-lifecycle`、`daily-close-review`、`us-minute-market`、`realtime-chart-presentation` | 从原始 OHLC 字符串经 CSV 到持仓估值和收益。覆盖末分钟异价、半美分边界、未知精度、官方价真实冲突、失败刷新、换日与旧评分隔离。分别模拟零成交、缺行、提前收盘、盘后缓存到期和次日开盘，检查页面轮询与提示。构造的记录仅测试逻辑，不作为交易所实价 |
| 资金和披露 | `level-one-flow`、`stock-disclosures`、`news-events`、`holding-turnover`、`holding-turnover-lifecycle` | 同刻缺样、公告时点、未知方向、15:00:02 无时段码与重试 |
| 评分覆盖与跟踪 | `screener-scan`、`candidate-validation` | 对账已读、实际评分和排除数，检查中断、旧快照、逐批范围及次日收盘证据 |
| 仅文档 | 相对链接、路径、命令、术语和 `git diff --check` | 核对实际源码，不为文字变动运行全量网络回测或创建实现镜像测试 |

单独验证构建产物时先更新 `dist/`。

```bash
pnpm build
node --experimental-strip-types --test tests/rendered-html.test.mjs
```

请求恢复用 `request-deadline`、`stock-page-lifecycle`、`screener-request-lifecycle` 覆盖不响应 abort 的 Promise、响应体卡住、取消后重试与部分成功。账户保存另测 400/413 明确拒绝后更正、超时按原 `mutationId` 重试、409 保留手工编辑、单键读取版本倒退及旧账户响应迟到。持仓时间线重传保留原 `availableAt`，沪深 14:57 直接到 15:00 的合法跳分不补造中间两栏，美股不套用此例外。

### 同轮评分和成交日回归

在 `web/` 执行 `node --experimental-strip-types --test tests/round-and-trades.test.mjs tests/holding-signal-timeline.test.mjs tests/screener-checkpoint.test.mjs`。固定样本检查 54/56 页、两次补评、错会话、补缺页，以及同日买入、隔夜减仓和名称变更。独立核对本机可用、账户接收与首次确认。实盘复测另见[工作流](../market-workflows.md)。

在 `web/` 补跑 `node --experimental-strip-types --test tests/{holding-reconciliation,portfolio-return-coverage,minute-signal-context,portfolio-investor,us-close-evidence,us-minute-market,screener-data,realtime-chart-presentation}.test.mjs`（Bash 或 Zsh）。同轮用例覆盖两路并行、缺页及过期不启动、切换时丢弃迟到结果。时间线用例使用临时 SQLite，检查恢复、失效、撤销与跨页未读分类。收盘用例注入模拟交易所记录，不能证明生产订阅可用。

浏览器可用模拟账户装载 A 股和美股各 12 只、自选 21 只、清仓 1 条。在 1440 和 390 像素宽度展开批量监控，检查行数、表内横向滚动和覆盖确认。样例与验收边界见[对账与收盘核验](../market-workflows.md#2026-12-25-对账与收盘核验)。

## 计算与查询性能

第二组回归运行 `node --experimental-strip-types --test tests/{account-sync-reliability,portfolio-home-ui,portfolio-workbench,financial-dashboard,stock-page-lifecycle}.test.mjs`。用同一隔离账号的两个窗口验证视图偏好，区分同值和异值。测试慢速日 K 与同刻报价交错，年视图结论与图表同比一致，平移后主图读数随可视区切换。

在 `web/` 运行 `node --experimental-strip-types --test tests/{calculation-performance,next-day-prediction,monitor-service,stock-page-lifecycle,page-performance}.test.mjs`。核对浮点累加顺序、格式化精度、统计上报离线、通知查询计划、收盘补采和首屏备用入口。迁移后检查实际 `EXPLAIN QUERY PLAN` 按确认时间范围检索，避免临时排序。

在 `web/` 执行 `node --experimental-strip-types scripts/benchmark-calculations.mjs` 可测当前版。追加一个可信基线的 `web/` 目录路径可加载该版本并比较。使用固定的合成序列，不请求行情、不写研究产物。性能对比应在同一设备交替运行两版，预热后取中位数。先逐项比对指标、信号、回测及预测报告。用合成样本覆盖短历史、平盘、分市场与不同窗口。浏览器分别记录脚本时间、绘制次数和帧间隔，避免用单函数耗时替代整页体验。

## 数据库与构建验证

- `pnpm db:generate` 读取 `db/*.ts`，会生成迁移文件与元数据；审查生成 SQL 后再应用，不能只改 schema 而漏掉迁移。
- `pnpm db:migrate:local` 通过 Wrangler 的 `--local` 应用全部未执行迁移，默认写 `.wrangler/state/v3/d1`；`pnpm dev` 自动先执行它。
- 用临时库验证新装与重复应用，避免删除已有本地账号数据：

```bash
trendsight_migration_dir=$(mktemp -d)
TRENDSIGHT_D1_PERSIST_PATH="$trendsight_migration_dir" pnpm db:migrate:local
TRENDSIGHT_D1_PERSIST_PATH="$trendsight_migration_dir" pnpm db:migrate:local
```

`TRENDSIGHT_D1_PERSIST_PATH` 是迁移脚本的路径覆盖；它不会自动修改 Vite 开发服务器的持久化目录。`pnpm build` 打包迁移到 `dist/.openai/drizzle`，**不会应用目标 D1 迁移或自动部署**。

## 研究脚本不是日常回归测试

以下入口都在 [web/scripts](../../web/scripts)，用 `node --experimental-strip-types scripts/<脚本>.mjs` 运行；只有 `backtest-main-force-intent` 另有同名 pnpm 脚本。先读参数解析并明确输入、样本、日期切分与输出路径，再执行；不要假定 `--help` 会阻止脚本运行。

| 脚本 | 输入 / 网络 / 输出影响 |
| --- | --- |
| `backtest-next-day-prediction.mjs` | 必需 `--universe` 成分股 CSV 与 `--output`；实时抓取股票/基准日 K，启动 worker threads，写结果 JSON |
| `backtest-screener-phases.mjs` | 获取市场列表与历史行情；默认 1,000 只，写 `.cache/phase-backtest` 和 `outputs/` 的 JSON / Markdown；`--reuse-sample` 仍可能访问网络 |
| `backtest-eight-dimension-score.mjs` | 依赖已有样本报告与历史缓存，缺失财务缓存时请求东方财富；写 `.cache/eight-dimension-backtest` 与结果 JSON / Markdown |
| `backtest-main-force-intent.mjs` | 读取已有样本报告和 `.cache/phase-backtest` 历史缓存，运行本地计算并写 JSON / Markdown；默认输入报告可能不存在 |
| [backtest-bs-portfolio.mjs](../portfolio-backtest-versions.md) | 抓取股票池、日 K、复权因子，默认 1,000 只，缓存写系统临时目录。`--save-version` 写新目录，`--replay-version` 从原件离线复算。版本模式的 `--output` 必须指向新文件 |
| `validate-bs-holdout.mjs` | 必需 `--input` JSON 或 gzip 样本，排除前 120 只探索股票后验证；本地计算，可用 `--output` 写结果 |
| [validate-bs-daily.mjs](../../web/scripts/validate-bs-daily.mjs) | 可选两个位置参数，默认清单 `outputs/phase-backtest-1000-20260827.json` 和缓存目录 `.cache/phase-backtest`。需对应的 `<symbol>-2x640.json` 与 `sh000300-1500.json`。仅本地读取并输出 JSON，缺失或样本不匹配时失败。含留股、按年向前的校准实验。 |
| `train-next-day-panel-model.mjs` | 必需 `--input`、`--output`、`--train-end`、`--validation-end`；本地训练并写模型 JSON，不自动替换应用模型产物 |

回测失败先分辨代码错误、缺少本地样本、上游限流与数据不足。不要通过缩小样本或更换时间区间把失败包装成原计划通过；明确报告实际参数和验证范围。历史 `reports/` 是当时的研究证据，不代替当前测试。

## 投资者工作流复验

在 `web/` 运行 `node --experimental-strip-types --test tests/investor-stock.test.mjs tests/investor-markets.test.mjs tests/portfolio-investor.test.mjs tests/review-account-database.test.mjs`。需要交互验收时用全新临时 D1 与测试账户，保留真实路由和版本协议，分别核对断价、双窗口、手机首屏、两主题、导出重算和公开链接。测试结果和样本边界见[产品验收](../investor-acceptance.md)。

## 桌面布局与交互

在 `web/` 执行 `pnpm build` 后，可用 `TRENDSIGHT_E2E_CHROME=1 pnpm test:e2e control-layout.spec.mjs` 定向运行[全站布局回归](../../web/e2e/control-layout.spec.mjs)。使用 Playwright 自带 Chromium 时省略环境变量。用例使用临时账户和固定行情，分别以 1440×960 桌面视口和 390×844 触控视口访问 8 个路由，首页另查访客、持仓及个股状态。

用例比较同排控件或卡片的上下边界，换行时按行比较，单列表单检查左右边界及高度，允许 1 个 CSS 像素的舍入差。分段组要同时核对[外框与点击区域](../architecture.md#控件与面板布局)。切换选项后轮询最终计算样式，避免把过渡动画中的颜色当作选中态。深色主题、极窄屏与中间断点需另行核对。

从 320、390、820、900、1440 像素分别检查两种主题下的持仓、收益、选股、全球市场、复盘、账户及个股页。检查整页无横向溢出，宽表可横滑且允许竖滑。日 K、分钟、上证和 VIX 图表模拟第二指介入、非持有指针抬起和丢失捕获。财务趋势图起手竖滑不应更换报告期，轻触完成后才选期。物理设备验收与浏览器模拟分别记录。

性能复测固定持仓数量、市场、交易日和历史窗口，预热后取多次中位数，核对样本和完整结果。页面首载另查浏览器资源与回放模块网络请求。以 `web/` 为工作目录运行 `node --experimental-strip-types --test tests/{daily-transport,market-upstream-resilience,page-performance,holding-daily-levels,quote-signal-evidence}.test.mjs`。

在 `web/` 下运行相关回归，涉及共享导航和全局样式时再跑全量测试。

```bash
node --experimental-strip-types --test tests/desktop-workspace.test.mjs tests/site-banner-layout.test.mjs tests/stock-page-lifecycle.test.mjs tests/portfolio-stock-list.test.mjs tests/card-control-layout.test.mjs tests/screener-views.test.mjs tests/screener-request-lifecycle.test.mjs tests/global-layout.test.mjs tests/review-workspace.test.mjs
```

### 展开布局与 MACD

在 `web/` 下使用支持花括号展开的 bash 或 zsh。

```bash
node --experimental-strip-types --test tests/{macd-series,stock-chart-evidence,stock-page-lifecycle,us-index-history,global-market-view,global-layout,financial-dashboard,portfolio-home-ui,portfolio-detail-experience,screener-request-lifecycle,review-events,account-interface}.test.mjs
```

1. 展开长自选核对、持仓复核、财报矩阵、新闻、选股依据、复盘和账户冲突。检查整页宽度、相邻卡片、吸顶栏遮挡与操作入口。用键盘读至末项，收起后继续从原行操作。横向滚动财报后再开合趋势，检查指标名、分组名和回位。
2. 个股默认日 K 和当日分时分别用日收价和当日有效分钟收价独立计算 DIF、DEA 和柱值。在缩放前后核对同一时间，缺失分钟应留空。切签、切周期、全屏后核对位置和读数，另测显式切换 VOL、KDJ、RSI。
3. 登录隔离账户，逐个验证「指数趋势」四个指数与「区域行情」VIX。验证箭头键、悬停、触屏轻点、换点和再点收起。切换指数时延迟前一请求，检查失败重试和身份校验。实源验证另外记录证券、来源、样本日期与根数。
4. 财务趋势用 60% 和相差一个浮点间隔的样本检查水平线，再用 60.01% 到 60.03% 检查变化方向和刻度。另使日 K 请求返回 502、财报和新闻成功，在窄屏深浅两种主题横向滚动失败页财报，检查报告期列背景不透字且对比充足。

### 全站视觉与导航复验

在 `web/` 补跑 `node --experimental-strip-types --test tests/{account-interface,desktop-workspace,mobile-banner-behavior,liquid-glass-style,daily-k-hover,financial-dashboard}.test.mjs`。在真实浏览器再做以下操作，参见[改版验收样本](../frontend-redesign-2026-12-29.md)。

1. 同一窗口从 320px 拉宽到 1280px，再收窄到 390px。检查异步计数到达后的「更多」、激活标记和焦点。打开复盘编辑器时按 ⌘/Ctrl + K，焦点应留在编辑器。
2. 从长自选底部切到持仓，再切收益记录。从长行情底部首次切到模型。点击、方向键与「更多」均应让首行露在吸顶栏下。通过持仓信号进入个股再返回，应回到原条目。
3. 在访客个股页通过站内链接进入登录，切换注册再返回登录。验证 A 股财务子页、美股模型和行情锚点。另测站外 `next` 被拒绝。仅在隔离 D1 账户执行提交。
4. 在深浅主题下移动日 K 光标、关闭图层并切换财务报告期。检查图例日期、估算标记、缺值与零值，确认模型三种情景的百分比均可读。

### 历史导航、并发和资料缺口

在 `web/` 运行以下定向测试，完整流程再执行 `pnpm lint`、`pnpm exec tsc --noEmit --incremental false`、`pnpm test`。后者包含构建。

```bash
node --experimental-strip-types --test tests/{navigation-recovery,portfolio-interaction-state,stock-page-lifecycle,stock-review-entry,screener-request-lifecycle,global-market-view}.test.mjs
node --experimental-strip-types --test tests/{auth,auth-client,account-interface,account-sync-reliability,review-editor,review-workspace,review-strategies}.test.mjs
node --experimental-strip-types --test tests/{financial-dashboard,stock-chart-evidence,trade-pivot,investor-stock,next-day-prediction}.test.mjs
```

1. 以两个独立窗口登录同一隔离账户，分别修改同一字段和不同字段。核对 409 时的草稿、采用冲突项和确认覆盖。再模拟队列 503 与重试、同主题冲突、窄屏收起和退出确认。
2. 在账户、策略与持仓编辑中逐字输入，尝试后退并取消，再确认放弃。核对地址、焦点、提示次数。长列表测量以按下时的实际位置为准，自动化工具在点击前可能主动滚动。
3. 对有实际价格变化的复盘和含自定义失误的记录检查小屏、双主题及无障碍。仅测空列表看不到这两种状态。
4. 按[30 项操作表](../frontend-followup-2026-12-29.md)检查完整流程。延迟财务，再失败和重试，核对暂评、恢复、未核验报价仍暂停评分。分享和重开用相同输入核对目标日，再换成过期时点。

### 研究工具验收

- 成交透视点选单一来源，再选时段和金额。点击「全部明细」后保留时段和金额。展开、收起表格设置，检查内置图标有可访问名称且应用的「分组与筛选」同步。升级 Perspective 后复验其 Shadow DOM 适配。

- [成交透视](../trade-pivot.md)用 `/trade-pivot?demo=1` 核对四种预设、方向覆盖、金额、原始切片与主题。打开沪深个股页时不应请求 Perspective WASM。由个股进入新页后核对同一份快照，重导不应翻倍，刷新失败时保留旧行并暂停净差。
- [分钟核对](../replay-consistency.md)用独立样例检查相符、矛盾和缺证据三种状态。用隔离账户验证同一快照分页，不能用样例冒充账户证据。
- [单股研究](../research-versions.md)在隔离账户下载 JSON、改变费用后比较，刷新后分别导入原文件和 Markdown。跨证券、篡改和错误时钟须拒绝。组合脚本先跑离线测试，避免默认联网抓取。

### 浏览器准备

1. 使用独立项目副本和全新的浏览器环境。在副本的 `web/` [安装依赖、启动服务](../../web/README.md#环境与首次启动)，不要复制 `.wrangler/`、环境文件和已有会话。仅修改 [迁移目录](#数据库与构建验证) 无法隔离开发服务。用本地测试账户和合成持仓，真实持仓文件仅做本地解析检查。
2. 固定交易日和时钟，在浏览器拦截同域行情请求，按[响应契约](../data-formats.md)准备正常、缺失、错误和恢复四种响应。选股用固定分页或进度流，避免反复触发大批量请求。保留本地登录和账户存储链路。上游主备切换另用定向测试或独立采样验证。
3. 先在 1280×800 和 390px 宽度验证浅色、深色主题，再按布局变化补查 320、820/821、980/981、1023/1024、1180/1181px 及宽屏。记录路由、视口、主题、样本和实际结果，保留脱敏截图。手机模拟无法验证真机键盘与安全区，详见[手机测试方案](../mobile-ux-test-plan.md)。

### 报价、选股、退出与窄屏复验

在 `web/` 下运行专项检查。浏览器操作要点和实源与模拟数据的区分见[六项反馈验收](../workflow-fixes-2026-12-29.md)。

```sh
node --experimental-strip-types --test tests/{review-quotes,review-editor,review-workspace,stock-review-entry,review-account-database,global-data-integrity,global-market-view,screener-rounds,screener-request-lifecycle,monitor-service,account-interface,desktop-workspace}.test.mjs
```

- **复盘**　在 10:00 打开观察，分别给 09:40 与 09:59:30 的报价。刷新后检查旧价未写入，新记录只比较晚于采用时刻的报价。另查写笔记时跨过 120 秒的情形。
- **全球与选股**　页面保持打开，验证报价满 20 分钟时退出开市统计。检查美股跨收盘缓存、显式补评与后台自动换轮，按有效池核对待评队列。
- **账户与窄屏**　修改资料，取消退出仍保留输入。仅在隔离账户测试放弃并退出。320px 直接打开复盘，等数量徽标到齐，再测 375px 复盘、430px 个股、菜单和方向键。

### 页面与故障复验

运行[共用下拉回归](../../web/tests/app-select.test.mjs)，再在桌面与窄窗口核对搜索市场、更多页签、持仓排序、复盘规则、选股数值筛选和成交透视。检查点击、方向键、Home、End、Enter、空格、Esc、Tab、点击外部关闭以及滚动定位。在弹窗中验证焦点和错误定位，确认没有系统选择弹层。

| 入口 | 操作 | 预期结果 |
| --- | --- | --- |
| 首页与搜索 | 用方向键和回车选择沪深、美股证券。模拟单个模糊结果、跨市场一侧失败。登录后在检索期间按 Esc 或切页 | 核对市场、代码和币种。模糊结果需主动选择，部分失败标出缺口。关闭后焦点归还，迟到结果不触发跳转或自选写入 |
| 登录、注册与 `/account` | 从 A 股模型、美股复盘进入登录并切换注册，输入不一致的密码。登录后定位四个分区，修改邮箱再撤销 | 校验定位到错误字段，登录返回原证券及主页签。撤销恢复账户资料并清空验证密码，退出链接只定位 |
| 账户同步 | 两窗口修改同一项，另模拟服务器已写入但 PUT 回执丢失。分别打开版本对照、导出本机修改、备份已确认数据 | 409 保留手工编辑，其他键仍可保存。丢回执重试沿用原值和请求 ID，版本只递增一次。已确认备份保留删除版本，排除待写值 |
| 个股刷新 | 先成功加载，再对同一证券的行情、新闻分别模拟断网、HTTP 502、超时和恢复。请求未返回时换股 | 仅预算内的网络异常可以回退到有效只读缓存，保留原时间。单路失败不清空其他成功区域，旧证券响应不改写新页面 |
| 两市个股重试 | 分别打开 A 股和美股，令财务请求单独失败。检查「重试失败项」和页头刷新的请求列表，区分自动轮询 | 前者只重发失败分支，保留行情和新闻的原时点与筛选。后者重新加载全部适用分支并刷新报价，已有报价请求时不重复发起 |
| 个股行情与分时 | 普通链接、分享链接各打开一次。缩放 K 线，键盘及触控查看明细。保持报价有效，依次返回正常、重复分钟和恢复后的序列 | 价格对比跟随可见区间，区分报价与采集时刻、成交额估算与实值。异常分钟只沿用同日合格曲线和原时点，期间暂停分钟判断。美股日 K 备用价不冒充常规报价 |
| 交叉核价和成交下载 | 在本地 Worker 打开沪深分时，展开两源原值和分段金额，下载后与原响应逐行对比。另模拟同刻异价和漏掉卖盘后重编号 | Workers 只用手动重定向并拒收 3xx。报价冲突不能计价，明细缺口仍可查看原行，方向覆盖即使 100% 也暂停净差。两种核验独立 |
| 研究与复核 | 隔离账户打开个股复盘，核对 Markdown 与卡片，按币种切换风险窗口，选原文完成到期复核后刷新 | 查证据、汇总口径与缺口原因，复核历史保留原假设和选中原文。不要使用真实账户做写入试验 |
| 量能与披露 | 在沪深个股分时展开榜单、导出成交明细，在持仓信号展开公告。与本地 Worker 的 `/api/holding-turnover`、`/api/stock-disclosures`、`/api/holding-announcements` 响应对照 | 缺同刻成交额、空榜单、请求失败和公告不完整分别提示。下载前后比对来源、截止、粒度与笔数 |
| 财务与新闻 | 切换季度、年报和占比，展开明细趋势并导出 CSV。同业查询未返回时更换代码。新闻分别返回表头、错误证券和 502 | 报告期、披露日、估值日分列。表格、趋势和所见 CSV 单位一致，原始 CSV 不随显示模式变化。迟到同业不串股，新闻空结果与获取失败可区分 |
| 模型与回测 | 切换基准、相似日数量和 B/S 版本，分别使用旧基准、零完成样本及冲突收盘价，导出研究报告 | 核对基准日、概率差的百分点、延期退出和未退出笔数。零样本不显示实测胜率，冲突价格不生成有效回测结论 |
| 持仓与自选 | 从空列表下载模板，先建两条测试持仓，再导入含新增、更新、一致及无效行的 CSV。隐藏一致项，勾选差异后在另一窗口修改持仓 | 文件缺少的持仓默认保留。重新核对后旧预览失效，提交后比对回执、两窗口数量与版本。列表末尾按钮可用，进入个股后返回原行 |
| 收益与监控 | 先缓存足量历史，再让单只日 K 刷新返回 502，保留报价。按市场、缺价和暂估筛选后搜索，再跨年切换月份 | 覆盖分母仍为完整列表，暂估不补足正式收益。历史关键位保留形成日，单独核对当日定稿、两市场报价日及逐只重试 |
| 信号与回放 | 用超过一页的变更记录模拟尾盘改分、撤销、15:00 确认和重复提交。展开、刷新、标记已读并导出。分别不导入盘口、导入带接收时刻的 CSV | 核对分页游标、首次确认、最近复核、未读数和导出交易日。分开记录信号数与完成成交样本数 |
| `/screener` | 以三只以上候选、缺基准及无匹配样本验证排序、折叠后单项撤销和对比。中断分页后续扫，切市场再返回，从研究池返回候选 | 未对齐的相对强弱排在负值之后，空结果不自动放宽交易限制。对照补页页码与实评数，旧请求不覆盖当前市场。断网查看历史策略证据时保留原市场、时点和样本数 |
| `/global-markets` | 从概览、地图和涨跌榜定位区域行与 VIX。分别模拟现货缺失、过期、历史断档、刷新失败和重试成功 | 代理不替代现货入榜，过期现货不计入开市广度。均线不跨缺口，刷新失败保留原采集时刻，恢复后按新快照更新 |
| `/review` | 录入交易与观察，切换单日、范围、类型并从洞察点选同名标签。模拟旧报价，预览含新增、重复、冲突的备份后换成坏文件 | 收起日历保留日期，标签落到对应记录。旧报价不自动填观察价，扣费持平不计盈利，未知费用不算净盈亏。冲突保留账户版本，坏文件清除旧预览 |

检查正文宽度、八维评分、长数值、新闻标题和表格内部裁切。横向滚动限表格容器。展开图表设置检查指标分组。下滚后用鼠标和方向键切换吸顶页签，焦点应停在新页签，正文与跳转目标露在导航下方。

移动端用 `getComputedStyle` 核实挂载后的收益月份输入字号 16px、复盘文本区最小高度 132px，并对照 >820px 桌面样式。父容器的 `font: inherit` 和文本区规则可能覆盖组件样式，检查 `type` 与 `data-field` 选择器。再用 740×390 横屏实际关闭持仓编辑器，检查复盘错误日期与下一个校验问题能否定位。

## 跨页面与接口验收

1. 从 `web/` 执行 `pnpm exec tsc --noEmit`、`pnpm lint`、`pnpm test`。最后一项含构建。[入口矩阵](../../web/tests/api-endpoint-matrix.test.mjs)会对照磁盘上的页面和应用路由，检查受保护请求在读取个人数据前被拒绝，并实测构建后 Worker 的本机服务开关、方法和身份边界。
2. 对 [请求读取](../../web/tests/api-request-integrity.test.mjs)检查伪造长度、分块多字节、无效 UTF-8、断流、取消和重复参数。修改读取器后，在本地 Worker 复用同一条 HTTP/1.1 连接，向检索接口交替发送略超 4 KiB 的已知长度正文和空对象。两次均应收到 400，第二次不能被上一次的连接重置打断。
3. 另建隔离 D1，用临时账户核对登录、注册、改密后旧会话失效、双写冲突、相同写入回执重试、草稿恢复、导入取消和本机服务读写角色。只用本地测试凭据。不能用静态页面、旧构建或真实持仓代替这些步骤。
4. 真实第三方来源只作小样本核对。检查证券和交易所，按各自时区对齐交易日、报价、采集时刻和已结束的分钟范围。核对日 K、分钟、L1、财务披露、新闻与指数。遇到缺页用原账户与断点恢复，区分取齐页面、有效报价和成功评分。负载测试使用同批离线响应，分别记录并发、样本数、预热、完整读完耗时和失败率。
5. 页面实测至少覆盖访客检索、登录回跳、账户、工作台四个分区、个股六个分区、选股、全球和复盘。检查浅深色、键盘、图表、导出与异常恢复。记录样例、操作和实源的不同证据等级。详见[本次记录](../review-2026-12-28.md)。

## 完成记录

最终说明改了什么、实际执行哪些验证、结果及未验证边界；不要把“已添加测试”写成“测试已通过”。功能/契约变化同步 [文档维护规则](documentation-maintenance.md) 指定的地图与专题页；命令或测试入口变化同步本页和 [Web README](../../web/README.md)。

## 本地盯盘回归

在独立工作副本的 `web/` 用 Node 22 运行 `node --experimental-strip-types --test tests/{monitor-tape,monitor-service,monitor-risk,monitor-health,corporate-actions,signal-delivery-recovery}.test.mjs`。先构建，再运行 `TRENDSIGHT_E2E_CHROME=1 pnpm run test:e2e`，其中 [monitor-evidence](../../web/e2e/monitor-evidence.spec.mjs) 核对预览取消、明确确认和服务端留痕。只用测试账户和独立持久化目录。按[契约](../monitor-brief-v2.md)检查同 ID 重读、写入后旧 ID 返回 409、缺口不补、跨场清空、冲突待复核和版本错配。

在 `web/` 执行 `node --experimental-strip-types --test tests/{workbench-health,monitor-health,monitor-service,holding-reconciliation,portfolio-risk,short-history-risk,verified-risk-closes,skhu-distribution,us-gap-archive,us-historical-proof}.test.mjs`。健康测试在临时回环端口模拟故障，验证降级、六槽补采、失败日志脱敏和过期。监听消失只在独立临时端口、独立 Wrangler 进程和临时持久化目录上模拟，禁止终止在用的监听进程做实验。检查 `workerd-exit`、连续拒连、`listener-lost` 和父进程退出顺序。升级后用 `node scripts/monitor.mjs --health`、`--brief` 与 `--research --section=risk` 比对，调度恢复与上游证据完整性分别记录。

常驻入口测试会在临时目录、随机回环端口启动锁定版 Wrangler，访问临时 D1，检查无调试端点和正常清理。实测时用 `workerd-start.role` 区分监听及业务进程，启动顺序可能变化。相同请求负载下按角色比较常驻内存，收集 `worker-lost` 和 `listener-lost` 两类恢复证据。测试业务进程退出时须确认父进程未误把监听仍在当作服务健康。切勿把短时抓样当作长期可用率。

持仓页等待所有证券本轮报价和日线均完成再比较三个窗口与后台。测试新会话未见盘中冲突、旧会话保留冲突的情形。两端独立收盘须有同等证据，原始报价时间和收益待核状态保持不变。市值和成本浮盈另核对独立估值凭据。

[成交预览](../market-workflows.md#持仓对账与流水)在隔离 D1 账户用不同视口核对，预览、取消和旧版本确认不得写持仓，成功后查服务器新修订及刷新后的股数、成本、流水。用合成交易日期分别验证昨日补录、今日买卖、成本调整与收盘合计。

用[后台收盘样例](../../web/tests/monitor-service.test.mjs)检查分市场收盘、持仓换版、浏览器先行定稿、冲突撤销和补证恢复。同步核对[延迟](../../web/tests/signal-latency.test.mjs)、[回放续读](../../web/tests/monitor-replay.test.mjs)及[榜单刷新](../../web/tests/monitor-rankings.test.mjs)。真实账户只读抽样与隔离库写入分别报告。

在 `web/` 可额外运行以下离线回归。入口矩阵要用本次构建产物。

```sh
node --experimental-strip-types --test tests/{us-settlement-precision,us-history-coverage,discovery-review,portfolio-earnings-conflict,earnings-storage,position-recovery}.test.mjs
node --experimental-strip-types --test tests/{minute-book-evidence,minute-forward-stats,signal-delivery-recovery,monitor-rankings,monitor-research,monitor-risk,monitor-replay,monitor-versions,trade-intel,trade-intel-route}.test.mjs
```

[研究摘要](../monitor-research.md)用 reader 验证，核对 writer、Cookie、Origin、跨账户或重复参数不能读取。确认默认查询无行情外拉，显式查询 L1 不写库。关页采集后分别看两市场风险的可估值和纳入数，并分开记录初始化与新增首确的证据。按[网页榜单](../monitor-rankings.md)切换主板，核对请求数和详情版本。联查 [Trade Intel](../trade-intel.md) 时，勾选后清空预览不得发出账户写请求。真实环境和隔离样本分开记录。

在 `web/` 执行 `node --experimental-strip-types --test tests/{monitor-service,holding-signal-reliability,holding-signal-timeline,minute-evidence-clock,us-close-evidence}.test.mjs`。检查新库和 0006 老记录升级、回执冲突、写入中断、清仓后恢复、同一修订跨页、通知和已读隔离。模拟不代表本机通知权限或交易时段上游可用。

用[本地测试实例](../local-monitor.md)单独验证。先在独立目录的库副本上应用迁移至 0010，再重复迁移。比较账户、持仓、信号、覆盖、盘口和已读版本。在 Chrome 测试账户取得传输密钥后断网，等 IndexedDB 事务提交，关闭页面并切换账户，检查原批次未被发送。重开原账户，模拟错误回执后再返回正确回执，核对原可用时间和单次修订。关闭页面观察调度心跳，重启 LaunchAgent 后核对队列及 `--brief` 增量。交易日对照[实盘核验](../market-workflows.md#关页盯盘核验)。不得将个人快照、凭据或真实会话写入测试夹具。

对照 `--brief --after=0` 和 `--history` 分页，验证旧记录、混合变更、只读鉴权及不同账户隔离。运行 `node scripts/monitor.mjs --archive | node scripts/verify-signal-archive.mjs` 核对全量下载，另测截断、跨版本和修改过的文件被拒绝。在副本按市场重复运行 `--once`，核对每批评级、原采集时刻及正在续评时的旧版排名分页。检查沪深午休、美股半日市、显式零量与收盘冲突。页面生命周期测试见 [个股](../../web/tests/stock-page-lifecycle.test.mjs)和[全球市场](../../web/tests/global-market-view.test.mjs)。

大样本检查要覆盖分页与续评同时进行的情况。用生成的多批报价、固定日期、策略事件和独立临时库，先评分再换新进程重读旧版。对照排名、事件数、图表及阶段明细，关注同时保留两版数据的内存峰值。

### 四时段、独立估值和被动观测

- 在 `web/` 运行 `node --experimental-strip-types --test tests/us-session-*.test.mjs tests/independent-*.test.mjs tests/observe-workbench.test.mjs`。完整测试用 `pnpm test`，默认最多 3 个测试文件并行。与本机常驻实例共用机器时将类型检查和 lint 分开执行，比较前后探针延迟。
- [四时段图](../us-session-charts.md)须在打包 Worker 复测真实访客请求。用相同截止时刻逐场比较时点集合与单源股数，单列空场、来源失败和量差。运行 `TRENDSIGHT_E2E_CHROME=1 pnpm test:e2e us-sessions.spec.mjs` 核对[跨日、窄屏和局部中断](../../web/e2e/us-sessions.spec.mjs)。常规盘接口不可用时仍能查看。切股、收起、隐藏和返回时检查请求数、同股旧图和更新时间。滑动时分别核对横向选点与页面纵向滚动。
- AXTC 在 `web/` 执行 `node --experimental-strip-types scripts/verify-axtc-archive.mjs <公开响应目录>`。输入含 `robinhood.json`、`ref.json`、`quote.json`、`splits.json`、`stock.json`、`stock-page.html`、`qqkh.json`、`sina.txt`、`sina-daily.txt`、`sina-action.txt`、`cboe-div.html` 的同一批原件。加 `--print` 可对照静态存档。当前在线返回随日变动，不宜替换历史原件。
- LNOK 用内存账户核对盘中旧分歧、收盘后异议、证据缺失、采集倒退与下一开盘，价格恢复不得导致收益或信号晋级。仅在临时回环服务模拟拒连、超时和恢复，正式环境使用[只读观测](../local-monitor.md#限时独立观测)。

### 全站交互与收盘补证

- 先运行 `cd web && pnpm test`，包含实际 Worker 构建。需要单独复核时，在 web 目录执行 `node --experimental-strip-types --test tests/usd-cny.test.mjs tests/us-quote-retry.test.mjs tests/us-session-chart.test.mjs tests/independent-valuation.test.mjs tests/portfolio-earnings*.test.mjs tests/earnings-storage.test.mjs`。
- 在隔离 Worker 使用合成账户。核对未登录汇率请求为 401，登录后同一报价与页面一致。检查报价时间、取数时间、手机展开来源、失效与切回自动。Worker 不接受服务端 fetch 的重定向 error 参数，必须在打包环境用真实提供方响应复测。模拟 302 时不得跟随。
- [逐页用例](../ux-acceptance-2026-12-31.md)覆盖 8 条路由。用键盘、触摸与鼠标检查短提示及关闭。检查持仓编辑一打开就填写成本，跨过两个动画帧后焦点和值均不能转移，保存后用测试账户回读。
- 区分模拟行情、合成账户及只读公网报价。并行测试与附加故障验证应隔离常驻实例，保留端口完整采样。
