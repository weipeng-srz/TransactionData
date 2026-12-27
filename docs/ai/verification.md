# 按改动选择验证

本页帮助 AI 选择最小有效验证集。先读 [AGENTS.md](../../AGENTS.md)，修改符号前做影响分析；提交前检查变更范围。命令均在 `web/` 执行，除非另有说明。

## 运行入口与证据边界

```bash
cd web
pnpm lint
pnpm test
```

[package.json](../../web/package.json) 的 `pnpm test` 已包含 `pnpm run build`，随后执行 `node --experimental-strip-types --test tests/*.test.mjs`。[CI](../../.github/workflows/ci.yml) 使用同样的 lint + test 路径。Node 需 22.13+，pnpm 版本跟随 `packageManager`；构建会生成 `dist/` 和 `.wrangler/` 日志/状态。

开发中可以直接运行选定文件，避免每次都构建；完整回归时再运行 `pnpm test`。测试类型应从源码确认，不能仅按文件名推断：

| 类型 | 例子 | 能证明什么 / 不能证明什么 |
| --- | --- | --- |
| 领域计算、解析器 | `market-parser`、`holding-risk`、`stock-score`、`trading-journal` | 直接导入 TS，验证输入输出与边界；不需要先构建 |
| API 与存储 | `api-route-contracts`、`account-data`、`auth`、`review-account-database` | mock 上游请求、注入数据库；SQLite 测试使用内存或临时文件，并非生产 D1 |
| 源码/CSS 静态约束 | `mobile-layout`、`global-layout`、`holdings-local-only` | 检查文件内容或约束；不等于浏览器视觉/交互验收。旧测试名 `local-only` 不表示当前持仓仍用 Local Storage |
| 组件逻辑模拟 | `review-workspace`、`stock-model-lifecycle` | TypeScript 转译 + VM / hooks 模拟，验证状态和竞态；不运行完整浏览器 |
| 构建产物 | `rendered-html` | 导入 `dist/server/index.js`，调用 Worker `fetch` 验证 HTML/重定向/访客拒绝；**必须先构建**，也不是完整浏览器 E2E |

部分文件混合静态断言与运行时测试。网络客户端测试通过 fixtures / mock 验证协议，不证明当前第三方服务在线；真实访问只能作为单独记录的联通性验证。

## 按功能选组

下表省略文件名前缀 `tests/` 与后缀 `.test.mjs`。先跑触及领域，再按影响图增加调用方；不要因为名称相似而机械运行所有组。

| 改动 | 首选测试 | 补充验证 |
| --- | --- | --- |
| A 股行情 / CSV / 交易时段 | `market-parser`、`remote-market`、`realtime-market`、`realtime-daily-candle`、`cn-trading-session`、`closed-market-day` | 触及路由加 `api-route-contracts`；真实行情与合成日 K 口径分开检查 |
| 证券查找 / 美股 | `stock-lookup-route`、`us-stocks`、`us-stock-news`、`api-route-contracts` | CN / US 键隔离、空数据与上游失败 |
| 新闻 / 财务 / 成交下载 | `news-parser`、`financials`、`financial-analysis`、`daily-trades`、`daily-trades-fetch`、`api-route-contracts` | 按实际改动选取；检查 CSV 下载字段与错误响应 |
| 指标 / 评分 / 预测 | `bs-signal-v2`、`bs-signal-v3`、`research-tools`、`stock-score`、`next-day-prediction`、`stock-model-lifecycle` | 日 K 定稿、B/b/S/s 分级、退出与回测时间切片、无未来数据泄漏、空历史、模型降级 |
| 持仓 / 自选 / 组合 | `holdings`、`holdings-independence`、`watchlist`、`portfolio-workbench`、`portfolio-earnings`、`portfolio-prediction`、`portfolio-realtime-poller`、`portfolio-score-popover` | 持久化变化加 `account-data`；账户切换、币种分组、旧持仓清理 |
| 持仓信号时间线 | `holding-signal-timeline`、`quote-signal-evidence`、`research-state-route` | 临时数据库验证覆盖起点、跨日保留、重复拉取、反转、确认后撤销及多窗口已读进度 |
| 持仓日线关键位与行情状态 | `holding-daily-levels`、`portfolio-feed-status`、`realtime-market` | 用可控交易日、时钟和独立报价／日 K 夹具核对前序样本、跨日和定稿 |
| 持仓同刻量能、同行与公告 | `holding-turnover`、`holding-announcements` | 核对同一截点、样本完整性、原文链接去重、日期精度和事件阶段 |
| 认证 / 账户保存 | `auth`、`auth-client`、`account-access-policy`、`account-data`、`review-account-database` | 加构建后的 `rendered-html`；浏览器验证登录/退出、多窗口冲突和保存失败 |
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

披露客户端要在 Worker 和浏览器中分别检查 `/api/holding-announcements`、`/api/stock-disclosures` 与 `/api/holding-turnover`。在本地 Worker 下打开已登录的个股分时，滚动到量能模块并展开榜单。分别核对响应状态、请求失败和返回空列表的文案。

[24 项验收说明](../market-workflows.md)列出桌面核对路径与实测限制。使用临时账户和隔离 D1，真实持仓文件只做本地解析检查。

持仓可信度回归先运行 `quote-signal-evidence`、`holding-signal-timeline`、`account-data`、`us-stocks`、`holdings` 和 `screener-data`。浏览器准备两个窗口和独立的临时 D1 账户，导入包含新增、更新、无效行的 CSV，检查第二窗口的数量、版本和冲突恢复。用可控行情检查不同市场交易日、缺价、尾盘改分与撤销、15:00 确认以及同方向信号折叠。刷新后检查未读数量，再手动标记已读。用真实上游采样单独核对报价字段、选股覆盖与回退。桌面和手机检查个股切换、展开明细与返回滚动位置。

例如只调整账户保存逻辑：

```bash
node --experimental-strip-types --test tests/account-data.test.mjs tests/auth-client.test.mjs tests/review-account-database.test.mjs
```

仅验证构建产物时：

```bash
pnpm build
node --experimental-strip-types --test tests/rendered-html.test.mjs
```

手机 UI 的逐项操作和桌面隔离哨兵见 [手机测试方案](../mobile-ux-test-plan.md)。`mobile-banner-behavior` 用真实组件转译/事件与 hooks 模拟验证滚动阈值、搜索展开关闭、焦点归还、CN/US 路由和生命周期；它不模拟 iOS 虚拟键盘与真机安全区，不能代替浏览器/设备验收。

移动表单样式需要在实际挂载页面检查 `getComputedStyle`，不能只确认子组件媒体规则存在。父组件的后加载样式可用同等优先级覆盖子组件：`PortfolioHome` 的 `.page input { font: inherit; }` 会重设收益月份输入字号，`ReviewWorkspace` 的 `.main textarea` 会重设复盘文本区最小高度。对应手机规则通过月份输入的 `type` 和复盘字段的 `data-field` 提高选择器优先级，并只在 ≤820px 生效；复验时同时检查月份字号 16px、复盘文本区最小高度 132px，以及 >820px 桌面原有样式。

请求恢复回归使用 `request-deadline`、`stock-page-lifecycle`、`screener-request-lifecycle` 的受控异步/时钟测试，覆盖不响应 abort 的 Promise、响应体卡住、取消后重试与部分成功。浏览器另核对 CN/US 个股、普通/分享链接、选股刷新时切换或离开后重新进入；本地 dev 成功不等于已复验生产 Workerd。

持仓和选股验收可使用临时 D1 账户配合固定行情。先令个股详情缓存有足够历史，再让持仓日 K 刷新失败，检查关键位的形成日期、保留时间和独立的当日定稿状态。检查两市场报价日期、关键位边界、无同刻成交额及 A 股午休。时间线用 226 条夹具验证游标、展开、刷新与 CSV，测试记录数来自夹具。重复提交相同 B/S，分别核对首次确认、最近复核和未读水位。导出界面先核对来源、截止、粒度和成交笔数，再保存 CSV。

用隔离 D1 和临时账户做桌面复验。把分页请求延迟到进度流中断，再对照续扫请求页码。关闭行情后从策略证据进入历史样本，核对市场、原时点和样本数。持仓可对指定日 K 返回 502，保留正常报价，检查暂估不会补足正式覆盖。回放使用超过一页的分钟变更，先不导入盘口再用带接收时间的 CSV，分别核对记录数和完成样本数。公开上游联通性与受控故障复现应分开报告。

### 同轮评分和成交日回归

在 `web/` 执行 `node --experimental-strip-types --test tests/round-and-trades.test.mjs tests/holding-signal-timeline.test.mjs tests/screener-checkpoint.test.mjs`。固定样本检查 54/56 页、两次补评、错会话、补缺页，以及同日买入、隔夜减仓和名称变更。独立核对本机可用、账户接收与首次确认。实盘复测另见[工作流](../market-workflows.md)。

在 `web/` 补跑 `node --experimental-strip-types --test tests/{holding-reconciliation,portfolio-return-coverage,minute-signal-context,portfolio-investor,us-close-evidence,us-minute-market,screener-data,realtime-chart-presentation}.test.mjs`（Bash 或 Zsh）。同轮用例覆盖两路并行、缺页及过期不启动、切换时丢弃迟到结果。时间线用例使用临时 SQLite，检查恢复、失效、撤销与跨页未读分类。收盘用例注入模拟交易所记录，不能证明生产订阅可用。

浏览器可用模拟账户装载 A 股和美股各 12 只、自选 21 只、清仓 1 条。在 1440 和 390 像素宽度展开批量监控，检查行数、表内横向滚动和覆盖确认。样例与验收边界见[对账与收盘核验](../market-workflows.md#2026-12-25-对账与收盘核验)。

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
| `backtest-bs-portfolio.mjs` | 抓取股票池/日 K/复权因子，默认 1,000 只；默认缓存写系统临时目录，指定 `--output` 才写结果 JSON |
| `validate-bs-holdout.mjs` | 必需 `--input` JSON 或 gzip 样本，排除前 120 只探索股票后验证；本地计算，可用 `--output` 写结果 |
| [validate-bs-daily.mjs](../../web/scripts/validate-bs-daily.mjs) | 可选两个位置参数，默认清单 `outputs/phase-backtest-1000-20260827.json` 和缓存目录 `.cache/phase-backtest`。需对应的 `<symbol>-2x640.json` 与 `sh000300-1500.json`。仅本地读取并输出 JSON，缺失或样本不匹配时失败。含留股、按年向前的校准实验。 |
| `train-next-day-panel-model.mjs` | 必需 `--input`、`--output`、`--train-end`、`--validation-end`；本地训练并写模型 JSON，不自动替换应用模型产物 |

回测失败先分辨代码错误、缺少本地样本、上游限流与数据不足。不要通过缩小样本或更换时间区间把失败包装成原计划通过；明确报告实际参数和验证范围。历史 `reports/` 是当时的研究证据，不代替当前测试。

## 投资者工作流复验

在 `web/` 运行 `node --experimental-strip-types --test tests/investor-stock.test.mjs tests/investor-markets.test.mjs tests/portfolio-investor.test.mjs tests/review-account-database.test.mjs`。需要交互验收时用全新临时 D1 与测试账户，保留真实路由和版本协议，分别核对断价、双窗口、手机首屏、两主题、导出重算和公开链接。测试结果和样本边界见[产品验收](../investor-acceptance.md)。

## 桌面布局与交互

在 `web/` 下运行相关回归，涉及共享导航和全局样式时再跑全量测试。

```bash
node --experimental-strip-types --test tests/desktop-workspace.test.mjs tests/site-banner-layout.test.mjs tests/stock-page-lifecycle.test.mjs tests/portfolio-stock-list.test.mjs tests/card-control-layout.test.mjs tests/screener-views.test.mjs tests/screener-request-lifecycle.test.mjs tests/global-layout.test.mjs tests/review-workspace.test.mjs
```

浏览器使用临时 D1 和测试账号，在 1280×800 检查首屏，再核对 821、980、981、1023、1024px 断点及宽屏。记录视口、主题、数据来源和样本状态。

1. 访客点击“搜索股票”，键盘选中证券。分别从 A 股模型和美股复盘进入登录、注册，确认返回证券及主页签。检查个人中心四个区块定位。
2. 核对个股正文与外框的实际宽度，展开图表设置检查指标分组与 K 线。下滚后分别用鼠标和方向键切换吸顶页签，面板开头应在导航下方，键盘焦点停在新页签。检查长数值、长新闻标题及嵌套财务页签。
3. 工作台分别看空列表、有持仓和多只缺价。检查下载模板、导入预览、列表末尾按钮、按市场查看缺价、返回原行和收益月份切换。
4. 检查选股表评分与操作列、研究池返回候选、全球地图标记点击与无报价占位、复盘单日与范围切换、错误日期和短窗口内表单校验。区分表内滚动与整页越界。
5. 在 320、390、820、821、1024、1180 和 1181px 下检查浅色和深色主题。逐项检查个股八维评分是否被父容器裁切。仅比较整页滚动宽度会漏掉内部裁切。用 740×390 横屏打开持仓编辑器，实际点击关闭，确认固定导航没有拦截操作。
6. 用有候选、无匹配和缺价样本测试跳转。核对工作台明细、选股结果、研究池返回候选、涨跌榜对应的区域行、复盘统计卡对应的记录是否进入可视区。确认可聚焦目标位于吸顶页签下方，收起日历保留日期，缺少现货美股报价时代理涨幅不入榜。

## 完成记录

最终说明改了什么、实际执行哪些验证、结果及未验证边界；不要把“已添加测试”写成“测试已通过”。功能/契约变化同步 [文档维护规则](documentation-maintenance.md) 指定的地图与专题页；命令或测试入口变化同步本页和 [Web README](../../web/README.md)。
