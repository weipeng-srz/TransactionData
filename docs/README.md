# 文档目录

面向开发者与 AI 的导航。产品使用介绍见 [根 README](../README.md)，执行规则见 [AGENTS.md](../AGENTS.md)。当前实现以源码、配置和测试为准；日期型报告仅描述当时验证结果。

## 从任务开始

| 需要做什么 | 先读 | 再读 |
| --- | --- | --- |
| 首次进入仓库、压缩上下文 | [AI 上下文入口](ai/README.md) | [代码与功能地图](code-map.md) |
| 找到功能实现、调用链与测试 | [代码与功能地图](code-map.md) | [功能研究地图](feature-research-map.md) |
| 理解服务、数据与运行边界 | [架构说明](architecture.md) | [Web 开发说明](../web/README.md) |
| 修改 API、数据解析和计算口径 | [数据格式](data-formats.md) | [领域约束](ai/domain-invariants.md) |
| 接入或排查公开数据源 | [数据来源](data-sources.md) | [功能研究地图](feature-research-map.md) |
| 美股盘前、盘中、盘后和夜盘 | [分时段 K 线与操作](us-session-charts.md) | [历史核对](us-history-coverage.md)、[估值与精度](us-price-verification.md) |
| 排查漏单、跨源差异和估值暂停 | [行情交叉核验与 L1 完整性](quote-trade-verification.md) | [个股研究数字核验](research-evidence.md) |
| 分析成交与回放差异 | [沪深 L1 成交透视](trade-pivot.md) | [分钟信号核对](replay-consistency.md) |
| 核对日线信号、交易限制和趋势筛选 | [B/S 规则、开源参考与复现](bs-strategy-research.md) | [分钟回放证据](replay-consistency.md) |
| 保存并复算 B/S 实验 | [单股研究版本](research-versions.md) | [组合离线复算](portfolio-backtest-versions.md) |
| 看持仓风险、跟踪产业线索与复核 | [组合风险贡献与相关性](portfolio-risk-contribution.md) | [产业事件与假设复核](research-event-review.md) |
| 配置关页盯盘、信号恢复和只读接口 | [本机服务](local-monitor.md) | [接口契约](data-formats.md#本机盯盘接口) |
| 核对持仓、除息日、分时、成交与选股 | [24 项工作流与验收](market-workflows.md) | [功能研究地图](feature-research-map.md) |
| 维护复盘和策略 | [复盘专题](trading-review.md) | [代码与功能地图](code-map.md) |
| 选择检查命令、准备交付 | [验证指南](ai/verification.md) | [文档维护矩阵](ai/documentation-maintenance.md) |

## 盯盘、覆盖与恢复

[Trade Intel 持仓简报 v2](monitor-brief-v2.md)列出只读命令、快照失效条件、末笔成交、五分钟 K、同刻量比、B/S、收盘证据和风险分母，并附隔离账户 JSON。

| 任务 | 专题 |
| --- | --- |
| 美股为何能估值但未计收益或风险 | [价格精度](us-price-verification.md)、[历史与权益](us-history-coverage.md)、[收益撤销](earnings-recovery.md) |
| 复用榜单与复核研究条件 | [后台榜单](monitor-rankings.md)、[候选与报价](discovery-review.md)、[压力时效](global-pressure.md)、[债务分项](debt-coverage.md) |
| 复查采集时点和缺口 | [新样本证据](minute-forward-evidence.md)、[投递与通知](signal-delivery-recovery.md)、[同刻量能](monitor-turnover.md) |
| 不开网页做研究 | [AI 只读接口](monitor-research.md)、[研究版本摘要](monitor-versions.md)、[观察日志](trade-intel.md) |
| 数据异常、容量和重试 | [持仓恢复](position-recovery.md)、[收益容量](earnings-capacity.md)、[首屏部分失败](stock-initial-load.md) |

## 页面与接口验收

[离线浏览器回归](ai/verification.md#离线浏览器回归)使用临时账户、隔离 D1 与固定响应。页面、应用 API 与本机服务的数量由[路由矩阵](../web/tests/api-endpoint-matrix.test.mjs)对照[代码地图](code-map.md#跨页面与-api-核对)检查。

[2026-12-31 性能与稳定性复核](performance-review-2026-12-31.md)记录浏览器交互、离线计算、D1 查询和收盘补采验证。

[2026-12-29 前端复验与 30 项修复](frontend-followup-2026-12-29.md)按原编号列出 24 个问题和 6 项优化的操作路径、结果与限制，含全量 QA 和随后独立用户走查。

[展开布局与 MACD 追加验收](frontend-followup-2026-12-29.md#展开布局与-macd-追加验收)记录长列表回位、图表联动和指数日线的复验范围。

[2026-12-29 前端改版与验收](frontend-redesign-2026-12-29.md)涵盖访客入口、组合、个股研究和各独立页面，记录深浅主题、长列表切页、登录回跳及成交透视的检查结果。

[2026-12-29 盯盘与研究修复验收](monitor-acceptance-2026-12-29.md)覆盖美股精度和权益、榜单复用、分钟采集、AI 接口、量能、外部日志与 13 组回归。

[2026-12-29 六项反馈验收](workflow-fixes-2026-12-29.md)记录旧报价误计涨跌、全球开市广度、美股评分日和待评队列、个人资料退出确认与窄屏页签的复现和修复。

[2026-12-28 工作区评审与验收](review-2026-12-28.md)汇总 7 个页面、30 个 API、实源交叉核对、断点续扫及本机性能对比。持续维护的契约见[请求正文与参数](data-formats.md#请求正文与参数)和[数据来源](data-sources.md)。

## 投资者体验改版

[十角色优化需求](isolated-optimization-prd-2026-12-31.md)将原走查的 100 条建议逐条归入 56 项产品需求，另列财务收入字段和成交量溯源两项数据核验。

[十角色优化验收](isolated-optimization-acceptance-2026-12-31.md)按原编号列出优化前后表现、原账号复测、测试证据与核验边界。

[2026-12-31 十账号隔离走查](isolated-audit-2026-12-31.md)记录两份工作区快照、每位评审的 10 条意见、现场截图和验收条件，包含 100 个证券交易日的外部行情对照、年报字段与重复导入复核。

[2026-12-31 十个角色体验评审](ten-role-review-2026-12-31.md)覆盖 F01–F13，含十个 agent 的并行复核记录和 28 张截图。对照[18 项优化验收清单](ten-role-acceptance-2026-12-31.md)查看最新行为、回归入口与未覆盖范围。

[2026-12-31 全站交互与收盘补证验收](ux-acceptance-2026-12-31.md)记录 8 条页面路由、收益与汇率边界、实测条件和局限。

[原始评审](investor-review-2026-12-14.md) → [产品需求和 UI 决策](investor-requirements.md) → [总验收及个股实测](investor-acceptance.md)。专项结果见[组合与持仓](investor-portfolio-implementation.md)、[选股与全球市场](investor-markets-implementation.md)、[复盘与账户](investor-journal-implementation.md)。

## 当前维护的上下文

| 文档 | 负责内容 | 更新时机 |
| --- | --- | --- |
| [AGENTS.md](../AGENTS.md) | 仓库级规则、最短加载顺序 | 工作约定、构建入口或文档组织变化 |
| [AI 入口](ai/README.md) | 项目事实、按任务加载路径 | 新增领域或入口 |
| [代码地图](code-map.md) | 功能到文件、符号和测试的映射 | 入口、职责、路径变化 |
| [功能研究地图](feature-research-map.md) | 如何追踪行为、验证假设 | 调用链、研究问题和证据变化 |
| [领域约束](ai/domain-invariants.md) | 容易误改的业务和数据规则 | 规则或兼容边界变化 |
| [架构](architecture.md) | 运行时、分层、请求和持久化路径 | 服务边界、认证或存储变化 |
| [数据格式](data-formats.md) / [数据来源](data-sources.md) | 对外契约、单位、来源与降级 | API、上游或数据口径变化 |
| [核价与成交](quote-trade-verification.md) | 时钟、单位、缺号、分段金额与冲突恢复 | 核验来源、门槛或后续处理变化 |
| [成交透视](trade-pivot.md) / [回放核对](replay-consistency.md) | 交接、分档、实时证据与历史回放 | 数据交接、归类、时钟、差异处理变化 |
| [单股研究版本](research-versions.md) / [组合版本](portfolio-backtest-versions.md) | 存档、校验、离线复算 | 输入、参数、版本与复算边界变化 |
| [研究数字](research-evidence.md) / [组合风险](portfolio-risk-contribution.md) | 来源与复算、覆盖与协方差分解 | 估值或风险指标变化 |
| [复盘专题](trading-review.md) / [事件复核](research-event-review.md) | 复盘、研究假设、原文引用与备份语义 | 复盘相关行为变化 |
| [验证指南](ai/verification.md) | 检查选择、环境和脚本边界 | 测试/脚本/运行环境变化 |
| [文档维护矩阵](ai/documentation-maintenance.md) | 修改后更新哪些上下文 | 文档职责变化 |

## 历史研究与评审证据（按需读取）

这些文档不参与每次任务的默认加载，也不替代当前实现验证。

| 记录 | 用途 |
| --- | --- |
| [B/S 优化与同批复测 2026-12-31](../web/reports/bs-optimization-2026-12-31.md) | 19 项改动的验收与边界、两地六组规则、逐笔和组合差异、同业与季度检验 |
| [A 股与美股 B/S 日线复测 2026-12-31](../web/reports/bs-cross-market-2026-12-31.md) | 400 只候选、383 只入样，51 个市场板块分组，标准版、V2、V3 的成交、风险提示、分组与改进清单 |
| [11 个金融机构量化工具核查 2026-12-29](quant-tools-review-2026-12-29.md) | 回放与实时成交量差异、行情乱序覆盖、数据修订复现，以及工具选型和授权边界 |
| [三项研究工具验收 2026-12-29](quant-workflows-acceptance-2026-12-29.md) | 实际成交明细交接、浏览器耗时、隔离账户回放、日线版本与组合离线复算 |
| [a-stock-data 与 Vibe Research 2026-12-29](stock-data-vibe-research-2026-12-29.md) | L1 缺行复现、交易日历与 ETF 数据边界、研究证据、组合风险及历史情景回放的离线验证 |
| [财务验证 2026-08-19](financial-validation-2026-08-19.md) | 当时的财务口径和验证记录 |
| [UX 评审 2026-10-08](ux-review-2026-10-08.md) | 当时的页面体验问题与建议，不代表每项仍未完成 |
| [投资者体验评审 2026-12-14](investor-review-2026-12-14.md) | F01–F13 操作记录、跨页数据核验、桌面与手机截图以及 50 项分级建议 |
| [隔日统计回测 2026-08-18](../web/reports/next-day-prediction-backtest-2026-08-18.md) | 当时数据与模型下的验证 |
| [隔日统计优化 2026-08-18](../web/reports/next-day-prediction-optimization-2026-08-18.md) | 当时优化方案与结果 |
| [主力意图验证 2026-08-27](../web/reports/main-force-intent-validation-2026-08-27.md) | 规则代理的历史验证 |
| [个股 B/S 日线验证 2026-12-14](../web/reports/bs-daily-validation-2026-12-14.md) | 标准版、V2、V3、全候选组的日期等权对照与留出股票概率实验 |

贡献流程见 [CONTRIBUTING.md](../CONTRIBUTING.md)，漏洞报告见 [SECURITY.md](../SECURITY.md)。
