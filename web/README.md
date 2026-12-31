# TrendSight Web 开发指南

新一轮[十角色回归](../docs/ai/verification.md#十角色回归)包含固定样本的数据集成与真实浏览器交互。复盘批次明细沿用原账户键，部署无需新增数据表。

这里是应用根目录。产品概览与数据口径见 [仓库 README](../README.md)；AI 开始修改前读 [AGENTS.md](../AGENTS.md) 和 [上下文入口](../docs/ai/README.md)。查代码用 [代码地图](../docs/code-map.md)，理解运行链路用 [技术架构](../docs/architecture.md)。

可选后台能力包括[关页盯盘](../docs/local-monitor.md)、[同版榜单](../docs/monitor-rankings.md)、[AI 研究读取](../docs/monitor-research.md)和[观察日志](../docs/trade-intel.md)。本机服务应完成迁移至 [0010](drizzle/0010_signal_confirmation_window.sql)。启用日志在线联查时，给本地 Worker 配置 `TRADE_INTEL_ACCOUNT` 与 `TRADE_INTEL_ORIGIN`，缺任一项默认关闭。不要在源码或客户端写入私网地址和账户标识。登录后用 `HEAD /api/trade-intel` 检查绑定，204 表示已绑定，实际读取日志用 GET。

核对持仓、分时、盘口回放和选股请先读[操作与验收说明](../docs/market-workflows.md)。开发中可直接[按风险选择测试命令](../docs/ai/verification.md#按风险定向验证)或查看[浏览器验收步骤](../docs/ai/verification.md#浏览器准备)。

[离线计算性能验证](../docs/ai/verification.md#计算与查询性能)使用 `node --experimental-strip-types scripts/benchmark-calculations.mjs`。

## 环境与首次启动

本机常驻实例通过 [workbench.mjs](scripts/workbench.mjs) 明确关闭 Wrangler 调试器。升级时需同时更新 Worker 和调度脚本，沿用原 D1、持仓与收益键。迁移 0010 仅为两分钟提醒查询增加复合索引。离线检查用 `node scripts/monitor.mjs --health`，监听探针及回滚步骤见[本机盯盘](../docs/local-monitor.md#监听和调度诊断)。成交对账只接受[增量成交 CSV](../docs/data-formats.md#成交对账-csv)。在本目录运行 `node --experimental-strip-types --test tests/{workbench-health,monitor-health,monitor-service,holding-reconciliation,portfolio-risk,short-history-risk,verified-risk-closes,skhu-distribution,us-gap-archive,us-historical-proof}.test.mjs`，用例使用临时回环端口、合成账户及模拟行情。

- Node.js **22.13+**，推荐按 [.nvmrc](.nvmrc) 选择版本；测试使用 Node 原生 TypeScript 类型剥离与 `node:sqlite`。
- pnpm **10**，精确版本以 [package.json](package.json) 的 `packageManager` 为准。

在仓库根目录执行：

```bash
cd web
pnpm install --frozen-lockfile
pnpm dev
```

打开终端打印的地址。`pnpm dev` 先对项目本地 D1 幂等应用尚未执行的 `drizzle/` 迁移，失败则不启动服务。首次使用个人功能须注册本地账户；访客可使用个股查询。开发、构建与预览实际运行 vinext，配置入口是 [vite.config.ts](vite.config.ts)。

## 研究工具预览

打开 `/trade-pivot?demo=1` 可查看[双股模拟成交和透视表](../docs/trade-pivot.md)及[分钟回放示例](../docs/replay-consistency.md)。Perspective 的 client、server、viewer、viewer-datagrid 应使用相同版本。表格按需加载本地构建的 WASM 和浏览器 Worker，无须单独安装 Python 服务。

登录后从个股「模型与风险」保存和导入[日 K 研究版本](../docs/research-versions.md)。批量实验另见[组合脚本的归档选项](../docs/portfolio-backtest-versions.md)。

## 日常命令

[四时段图](../docs/us-session-charts.md)走访客可读的同域 `GET /api/us-sessions`。服务端获取行情用 `redirect: "manual"` 并拒绝非成功响应，Workers 不支持 `"error"`。修改请求参数后应实测打包服务，Node 的模拟响应无法发现这类差异。

默认查询 Robinhood、新浪美股及按需使用的 Yahoo Finance。只有已取得对应展示权限的实例才可启用 [Alpaca 历史数据](https://docs.alpaca.markets/us/reference/stockbars)。[普通账户数据不得转发给平台用户](https://alpaca.markets/support/redistribute-alpaca-api)，部署前须按访客可见范围核对授权。将 `APCA_API_KEY_ID` 和 `APCA_API_SECRET_KEY` 配置为服务端运行时密钥，另设 `US_SESSIONS_ALPACA=delayed` 或 `US_SESSIONS_ALPACA=realtime`。前者至少延迟 15 分钟，后者需要相应实时权限。缺少凭据或模式无效时不请求 Alpaca。勿使用客户端环境变量或将密钥写入 URL、源码、构建配置。禁用时取消设置模式即可。

[独立端口观测](../docs/local-monitor.md#限时独立观测)和 [AXTC 离线核对](../docs/us-history-coverage.md#axtc-独立风险历史)均无需数据库迁移。

以下命令在 `web/` 执行，脚本定义见 [package.json](package.json)。

| 命令 | 用途与副作用 |
| --- | --- |
| `pnpm dev` | 应用本地迁移后启动 vinext 开发服务；写 `.wrangler/` |
| `pnpm build` | 构建 Worker 与静态资源，生成 `dist/`，打包托管配置和迁移 |
| `pnpm start` | 预览已有构建；先运行 `pnpm build` |
| `pnpm lint` | ESLint，忽略 `dist/` 和 `.next/` |
| `pnpm test` | 先构建，再执行全部 `tests/*.test.mjs`，限制 3 个并行测试文件以减少与常驻服务争用内存 |
| `pnpm test:e2e` | 使用已构建的 Worker、隔离 D1 和固定响应执行[工作流](e2e/workbench.spec.mjs)与[跨页面控件布局](e2e/control-layout.spec.mjs)等 Playwright 回归，见[桌面与触控验收](../docs/ai/verification.md#桌面布局与交互) |
| `node --experimental-strip-types --test tests/network-integrity.test.mjs` | 只跑公共缓存与共享行情测试，不自动构建 |
| `pnpm exec tsc --noEmit --incremental false` | 单独做 TypeScript 类型检查 |
| `pnpm db:generate` | 从 `db/*.ts` 生成 Drizzle 迁移文件；不会应用迁移 |
| `pnpm db:migrate:local` | 幂等应用本地 D1 迁移；不修改远端 D1 |

[CI](../.github/workflows/ci.yml) 执行依赖安装、lint、`pnpm test`，再安装 Chromium 并运行 `pnpm test:e2e`。已有 Chrome 的本机可运行 `TRENDSIGHT_E2E_CHROME=1 pnpm test:e2e`。单跑 `rendered-html` 或浏览器用例须先构建。见[浏览器验收](../docs/ai/verification.md#离线浏览器回归)。

## 路由与数据完整性检查

从 `web/` 运行 `pnpm test` 即可构建并执行 Node 用例。单独验收入口时先执行 `pnpm build`，然后运行以下命令。入口矩阵导入 `dist/server/index.js`，对照[路由清单](worker/monitorRoutes.ts)和[代码地图](../docs/code-map.md#跨页面与-api-核对)中的数量。

```sh
node --experimental-strip-types --test tests/api-endpoint-matrix.test.mjs tests/api-request-integrity.test.mjs tests/api-route-contracts.test.mjs
```

新增页面或路由须同步[入口矩阵](tests/api-endpoint-matrix.test.mjs)，核对 GET、写入方法和访问边界。股票请求、认证、账户、研究、时间线和遥测的限制见[接口契约](../docs/data-formats.md#请求正文与参数)。[财报复用](../docs/data-sources.md#财报复用与估值时点)仅保存公开资料，不影响个人数据版本。验收方法见[验证指南](../docs/ai/verification.md#跨页面与接口验收)。

## 目录导航

| 目录 / 文件 | 职责 |
| --- | --- |
| `app/page.tsx` | 组合首页与个股工作台的状态编排 |
| `app/screener/`、`app/global-markets/`、`app/review/` | 选股、全球市场、交易复盘页面 |
| `app/login/`、`app/register/`、`app/account/` | 账户页面 |
| `app/features/` | 个股模型、研究笔记、复盘等功能模块 |
| `app/components/` | 图表、财务、组合、研究面板和共享 UI |
| `app/lib/` | 领域计算、解析器、上游适配、账户状态与导航工具 |
| `app/api/`、`middleware.ts` | 同域接口与访问控制 |
| `db/`、`drizzle/` | D1 连接、各业务表 schema、SQL 迁移 |
| `worker/`、`plugins/` | Worker 入口与 Sites 构建元数据打包 |
| `tests/` | Node 测试：计算、契约、SQLite、源码约束和构建产物验证 |
| `scripts/`、`reports/` | 本地迁移、模型研究/回测脚本、历史研究报告 |
| `public/` | 图标和社交预览资源 |

## 数据与维护边界

- 行情、财务、新闻经同域 API 获取；A 股与美股端点分开，响应约定见 [数据格式](../docs/data-formats.md)。
- 分钟 K 以结束时间标记，沪深 14:57 分钟栏仍属连续竞价。分钟源异常时保留同证券同交易日的合格快照，仅供查看。报价和分钟分别核验，独立报价正常时仍可更新。
- 美股收盘核对[日 K 精度与官方记录格式](../docs/data-formats.md#美股日-k-和权益事件)。可选 `US_OFFICIAL_CLOSES` 载入核实过的交易所记录。也可将服务端 `US_OFFICIAL_CLOSE_URL` 指向部署方授权的 HTTPS 供数端，接收 `GET ?code=SOXL` 并返回同格式公开 JSON 数组。预算 2.5 秒，不跟随重定向。未配置、超时或校验失败时不引入额外证据。两路同日重复有效记录弃用。另有独立的 Yahoo Finance 公开日线交叉核验，收盘后至少 20 分钟才尝试，预算 1.9 秒。交易所记录优先。满足[估值条件](../docs/ai/domain-invariants.md)才单独恢复估值，异价日 K 继续隔离。运行 `node --experimental-strip-types --test tests/close-continuity.test.mjs tests/us-close-evidence.test.mjs tests/us-minute-market.test.mjs tests/stock-page-lifecycle.test.mjs` 检查价格、缺口与盘后轮询。
- 账户资料、密码哈希、会话和个人工作区数据保存到 D1。`accountStorage` 是内存门面，通过 `/api/account-data` 按用户与数据键持久化；不把私人数据写入 Local Storage。
- 持仓清仓归档沿用 `ticklens.holdings.v1`，信号时钟和版本沿用 D1 变更 JSON，均无需新增迁移。上线时刷新旧页面，避免旧版写入端丢掉归档字段。参见[持仓契约](../docs/data-formats.md#持仓导入和选股跟踪)。
- `middleware.ts` 与 `accessPolicy.ts` 保护非公开页面和接口。认证请求、账户数据首载和每次保存各限 20 秒，单键读取限 10 秒，均含响应体。账户数据按用户、键、版本与 `mutationId` 核验回执。超时或回执丢失时先重试原写入，手工编辑遇到 409 保留本机差异。个人中心的已确认备份只含本窗口确认的服务器版本。
- `/api/telemetry` 对访客开放，只接收白名单事件的每日次数/耗时，不收集证券查询或个人研究内容；其他账户接口仍需登录。
- 个股查询共用 15 秒预算，切换或离开页面取消旧请求。同一证券已加载后，「重试失败项」只重发失败分支，保留已成功内容与只读缓存。页头刷新会重新查询该证券的全部适用分支，同时复用在途报价或发起新报价请求。见[行情缓存与重试](../docs/architecture.md#行情缓存与重试)。
- 个股页历史行情和新闻 CSV 通过解析与证券核对且无跳过行时才写入公共缓存。同页同键写入按顺序完成，缓存时间不能代替行情采集时刻。仅在预算内发生网络异常时才回退到七天内的只读缓存。HTTP 错误、取消与整体超时不回退，账户保存与财务请求不用此缓存。
- 旧 `research-state` 接口保留兼容清理逻辑；旧浏览器/`local-preview` 数据不自动归属新账户。`ticklens.*` 是仍在使用的兼容标识。
- 「专业视图 → 模型与风险 → 日 K 回测」可展开[趋势筛选实验](../docs/bs-strategy-research.md)。同批比较、组合及跨季验证脚本从仓库根运行，依赖单独保留的冻结样本，不随应用部署。
- 预测、评分与回测口径见 [功能研究地图](../docs/feature-research-map.md) 和 [领域约束](../docs/ai/domain-invariants.md)，不要把历史报告结论当成当前模型保证。
- 个股日 K 的 V3 是手动选择的研究版。运行 `node --experimental-strip-types --test tests/bs-signal-v3.test.mjs` 可检查定稿、信号分级及样本切分。离线重跑 `node --experimental-strip-types scripts/validate-bs-daily.mjs` 需额外的[清单和行情缓存](../docs/ai/verification.md#研究脚本不是日常回归测试)，不联网、不写模型。

### 故障恢复与数据截止回归

在 `web/` 运行 `node --experimental-strip-types --test tests/{data-reliability,screener-session-cache}.test.mjs` 可检查组合并发、限流恢复、账户切换、全球指数和选股缓存。运行 `node --experimental-strip-types scripts/benchmark-public-data.mjs` 可离线复测指数和新闻计算，样本与口径见[补充验证](../docs/ai/verification.md#补充验证)。

以下命令在 Bash 或 Zsh 中逐行运行，分别检查行情来源与收盘核验、行情降级与重试、选股和持仓恢复、账户切换与复盘写入。财务、新闻、全球市场等单项检查见[定向验证](../docs/ai/verification.md#按风险定向验证)。

```bash
node --experimental-strip-types --test tests/{cn-provider-integrity,us-provider-integrity,network-integrity,close-evidence-integrity}.test.mjs
node --experimental-strip-types --test tests/{market-upstream-resilience,realtime-resilience,stock-page-lifecycle}.test.mjs
node --experimental-strip-types --test tests/{screener-checkpoint,screener-request-lifecycle,portfolio-coverage,portfolio-return-coverage,minute-replay-ui}.test.mjs
node --experimental-strip-types --test tests/{auth-session-reliability,account-sync-reliability,review-account-database,review-workspace}.test.mjs
```

浏览器用独立项目副本、本地测试账户和固定行情，按[页面与故障复验](../docs/ai/verification.md#页面与故障复验)检查失败前、失败时和恢复后的数据与操作。公开数据源抽样、浏览器模拟和线上验收分开记录。

## 本地常驻盯盘

用 `node scripts/monitor.mjs --version` 查看已运行服务、CLI 和调度版本，另用 `--quality` 核对心跳及覆盖。见[量价简报 v2](../docs/monitor-brief-v2.md)和[发布核对与回滚](../docs/local-monitor.md#发布核对与回滚)。

[部署说明](../docs/local-monitor.md)覆盖 D1 迁移至 0010、独立账户凭据、Worker 配置和 macOS LaunchAgent。先备份原 D1。配置后用 `node scripts/monitor.mjs --brief` 读取当前摘要，`node scripts/monitor.mjs --history` 读取原始信号首页，`node scripts/monitor.mjs --archive | node scripts/verify-signal-archive.mjs` 只读校验全量信号。`pnpm monitor --once` 发起一次到期采集并写库，若有到期收盘任务也可能更新收益日历。持续调度才会逐批完成选股。不要对同一目录运行多个 Wrangler。生产构建不包含服务凭据，升级后需重新关联本机配置。新表见 [monitorSchema.ts](db/monitorSchema.ts)，恢复及隔离回归见 [monitor-service.test.mjs](tests/monitor-service.test.mjs)。

- 美股简报用 `sessionQuote.tradedAt` 检查扩展时段末笔成交。常规估值与日收益分别核验。余额变化归因和除息口径见[接口字段](../docs/data-formats.md#本机盯盘接口)。
- writer 在两市各自收盘后触发当日[定稿](app/lib/monitorEarnings.ts)，按持仓版本留档。reader 通过 `closeObservations` 检查归档，旧交易日缺口不以当前余额补写。
- `node scripts/monitor.mjs --research --section=replay` 默认读取一个窗口，显式追加 `--all` 才续读并缓存同一范围的摘要。分窗不能推算全量胜率。风险 `scope=partial` 只代表纳入样本。L1 累计金额档有重叠，互斥统计见 `exclusiveTotals`。
- 当日沪深榜单可通过 `batch.refreshPath` 单独刷新入围股量价、VWAP 和 5 分钟确认，保留评分批次原价和排名。

## 数据库与托管

A 股选股支持同一轮连续评分，用户可在报价有效期内暂停或继续。使用 `node --experimental-strip-types --test tests/round-and-trades.test.mjs` 检查报价复用、累计排名、建仓盈亏、信号时效和独立监控。规则与记录按账户写入 `ticklens.price-monitors.v1`，可选成交流水沿用 `ticklens.holdings.v1`，这两个键的扩展无需额外迁移。更新前的客户端无法保留新字段，请先刷新所有编辑窗口。

个股分时与持仓行显示[多源报价状态](../docs/quote-trade-verification.md)，分时区另列沪深切片的核验结果。带核验字段的 L1 CSV 在统计和历史行情导入时都会复核。检查成交下载时应使用本地 Worker，验证重定向策略、实际响应和浏览器下载一致性。

[组合风险](../docs/portfolio-risk-contribution.md)在浏览器按币种计算。[收盘与 PB 依据](../docs/research-evidence.md)随手动导出的研究报告保存。[到期复核](../docs/research-event-review.md)把判定、原假设和至多 3 条原文引用写入原有账户记录。复盘与收益均以可选字段兼容旧格式，无需新 D1 迁移。

持仓页展示逐只行情时点、按市场交易日的浮动盈亏和持仓信号。展开时间线可按周期、未读、方向反转与收盘确认筛选、分页及导出。首次确认和最近复核独立记录，采集覆盖按实际核验的 K 线计算。账本通过 `/api/holding-signals` 保存到 D1。每次读写限 15 秒，可用时，未确认批次在当前浏览器中按账户加密暂存，重试沿用原可用时刻。

持仓行展示前一交易日低点、前 10 日低点和前 20 日高点，并分别支持 ±2% 筛选。持仓可沿用个股详情缓存中的已核验历史日 K。盘中同刻量额与盘后全天成交量比分开显示。跨日盈亏分列，除息日派现与原始价、复权价分别核对。分钟回放可从账户读取历史变更，盘口 CSV 只在当前页面内处理。时间线中的单条信号可展开「公告与信号时间对照」。同行与公告覆盖有可核验数据的沪深 A 股。

两窗口核对通过 `GET /api/account-data?key=ticklens.holdings.v1` 读取已确认版本。持仓批量回执列出新增、更新与未保存行。相关回归见 [验证指南](../docs/ai/verification.md#按功能选组)。

默认本地 D1 存储根为 `.wrangler/state`，实际库位于其下 `v3/d1`。迁移脚本与开发服务默认使用同一位置。`TRENDSIGHT_D1_PERSIST_PATH` 只覆盖[迁移目录](../docs/ai/verification.md#数据库与构建验证)，不会切换开发服务使用的库。

`.openai/hosting.json` 声明托管元数据与逻辑绑定；`plugins/sites-vite-plugin.ts` 构建后复制它及 SQL 迁移到 `dist/.openai/`。构建不自动应用远端迁移或发布。Fork / 独立部署需配置自己的托管资源，发布前对目标 D1 应用全部迁移。

不要提交 `.env*`、`.dev.vars*`、`.wrangler/`、`dist/` 或访问凭据。功能完成时在同一变更中 [同步相关文档](../docs/ai/documentation-maintenance.md)，记录新的入口、契约、限制和验证命令。

## 投资者工作流回归

个股日 K 默认显示 MACD，分时按当日有效分钟计算。登录后打开 `/global-markets?view=trend&index=shanghai`，切换上证、标普 500、纳斯达克综合与道琼斯工业指数核对日线。VIX 仍在「区域行情」。[展开布局与 MACD 验证](../docs/ai/verification.md#展开布局与-macd)列出定向命令、触屏、键盘和长列表回位步骤。

[30 项操作复验](../docs/frontend-followup-2026-12-29.md)涵盖历史导航、离开确认、跨窗口保存、预测分享和财务导出。个人资料调用 `PATCH /api/auth/profile` 时按修改字段提交 `expected` 原值。收到 `PROFILE_CONFLICT` 先核对当前资料，详见[同步契约](../docs/data-formats.md#个人数据同步契约)。该校验复用现有字段，无需新增迁移。

修改顶栏、主题、图例或吸顶页签时，按[全站视觉与导航复验](../docs/ai/verification.md#全站视觉与导航复验)检查长列表、键盘、登录返回与缩放。八条路由的历史浏览器样本见[前端改版与验收](../docs/frontend-redesign-2026-12-29.md)。

页面或共享导航改动按[桌面布局与交互](../docs/ai/verification.md#桌面布局与交互)检查正文宽度、吸顶页签、列表定位、数据卡裁切和横屏弹窗。手机交互参见[产品说明](../docs/mobile-ux-product-spec.md)与[测试方案](../docs/mobile-ux-test-plan.md)。`app/mobile.css` 在 `layout.tsx` 最后加载，限于 `max-width: 820px`。局部导航可运行 `node --experimental-strip-types --test tests/mobile-banner-behavior.test.mjs tests/mobile-layout.test.mjs tests/site-banner-layout.test.mjs`。

跨页面改动按[投资者工作流复验](../docs/ai/verification.md#投资者工作流复验)覆盖个股、选股、组合与复盘，再执行类型检查、lint 和全量测试。历史结果见[手机验收](../docs/mobile-ux-acceptance.md)及[投资者验收](../docs/investor-acceptance.md)。

## 组合折算与交互复验

[登录态 USD/CNY](app/api/usd-cny/route.ts)不需要新增密钥，默认自动取腾讯财经和新浪财经的在岸报价。见[报价时效与回退](../docs/data-sources.md#美元兑人民币)。日历的同额复核信息为向后兼容的可选字段，无新增数据库迁移。参阅[定向测试](../docs/ai/verification.md#全站交互与收盘补证)及[逐页验收](../docs/ux-acceptance-2026-12-31.md)。
