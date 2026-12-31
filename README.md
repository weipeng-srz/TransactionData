<div align="center">

<img src="./web/public/trendsight-mark.svg" width="64" height="64" alt="" />

# TrendSight

**沪深 A 股与美股的开源研究工作台**

[![CI](https://github.com/weipeng-srz/TransactionData/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/weipeng-srz/TransactionData/actions/workflows/ci.yml)
[![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-339933)](./web/.nvmrc)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[在线体验](https://trendsight-market-workbench.hujingyi2778.chatgpt.site/) · [快速开始](#快速开始) · [功能](#主要功能) · [文档](./docs/README.md) · [贡献](#参与贡献)

</div>

用 TrendSight 对照一只股票的价格走势、财报披露日和新闻发布时间。登录后可以跟踪自选和持仓，在复盘时核对信号何时出现、交易何时执行。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/stock-dark.png" />
  <img src="./docs/assets/readme/stock-light.png" alt="TrendSight 个股研究页，以模拟行情展示收盘时点、日 K 均线、沪深 300 对照线和成交量" width="100%" />
</picture>

截图使用模拟数据。「资料加载 3/3」表示日 K、财务和新闻三项请求已就绪。查看行情时还要核对报价时间、日 K 定稿状态与复权口径。

## 快速开始

打开[在线版](https://trendsight-market-workbench.hujingyi2778.chatgpt.site/)即可查询个股，无需登录。在线版可能与 `main` 分支不同。

### 本地运行

需要 Git、[Node.js 22.13+](./web/.nvmrc) 和 pnpm 10（[项目指定 10.30.3](./web/package.json)）。在 Bash 或 Zsh 中运行以下命令。

```bash
git clone https://github.com/weipeng-srz/TransactionData.git
cd TransactionData
pnpm --dir web install --frozen-lockfile
pnpm --dir web dev
```

打开终端显示的地址，默认是 [http://localhost:3000](http://localhost:3000)。开发服务启动前会自动应用本地 D1 迁移，无需创建云端数据库。行情、财报和新闻需要联网获取。

### 第一次查询

1. 在首页选择 `600519` 或 `AAPL`，也可以按 `⌘ K` 或 `Ctrl K` 搜索名称和代码。
2. 展开「资料加载」，查看报价来源、历史区间和各项请求结果。在「行情与技术」中用「只看价格」或「看信号」切换图层，按左右键逐根查看日 K。
3. 切到「财务」，对照报告期、披露日与估值日。需要跟踪后续变化时，创建账号并将股票加入自选。

## 主要功能

在个股「行情与技术」中可按可见区间导出 K 线并附带指标，展开「资金行为、当前 K 线、持仓与技术快照」可按交易日[核对成交量](docs/data-sources.md#成交量差异复核)。复盘备份合并时可检查疑似重复项，按[导入批次](docs/trading-review.md#备份范围与合并导入)预览撤回范围。

### 个股研究 · 无需登录

- **[美股分时段 K 线](docs/us-session-charts.md)**　在「行情与技术」顶部展开面板，切换全部、夜盘、盘前、盘中或盘后。已识别的美股首次加载日 K 失败时，也可以单独展开这个面板。图上按美东时间展示各时段最近一场的有量 5 分钟 K 线。每段分列覆盖根数、已获记录的成交股数和来源，可展开核对同刻量差。可用方向键或横滑查价，缺失区间保留空档提示。

- **行情与技术**　在当日分钟 K 和日 K 下查看 MACD。移动光标同步读取 DIF、DEA 和柱值，日 K 还可切换成交量、KDJ 或 RSI。「专业视图」默认展开技术指标和图表设置。
- **行情核对**　在分时图展开[新浪与腾讯核价结果](./docs/quote-trade-verification.md)，查看原值、时间和差异。沪深成交明细可按常规段和盘后段核对金额，缺行或冲突时保留切片，暂停净差。
- **[成交透视](./docs/trade-pivot.md)**　从沪深个股的 L1 明细打开，按时段、方向、金额区间交叉分析，也可导入多个交易日的文件。打开 `/trade-pivot?demo=1` 可体验双股模拟样本和分钟回放。
- **财务与新闻**　切换单季度、累计和滚动十二个月（TTM）指标，下载当前表格或原始数值。可比较同业表现，按标题或来源检索新闻。财务或新闻尚未取得时，评分旁会标明缺少的资料。

### 个人工作台 · 需要登录

个股页可直接加入自选，已收藏的证券可手动置顶。观察池保留[入池评分日、模型和来源](docs/research-event-review.md#入池评分依据)，模型变化时暂停展示分差。全球市场可核对现货时间、时区、采集时段和计入开市广度的指数。

- **自选与持仓**　导入 [CSV 持仓](./docs/data-formats.md#持仓余额-csv)，预览差异后逐项确认。也可用[成交对账](./docs/data-formats.md#成交对账-csv)逐笔核对股数和成本。工作台顶部提示未纳入的风险，收益日历分列收盘和估算，展示隔夜与成交贡献。按币种比较 [20、60 与 120 日风险贡献、相关性和缺失样本](./docs/portfolio-risk-contribution.md)。
- **智能选股**　单只可预览，两到三只可对比。切换市场后可复制当前市场地址，从个股返回可继续查看原筛选和对比名单。排名旁可查看同批报价、实际评分数、筛后数量和缺页情况，单独切换主板会保留策略，将需要复核的股票加入研究观察池。按标题查看[产业线索与公司事件](./docs/research-event-review.md)，复核时可保存判定与原文。
- **全球市场**　在「指数趋势」切换上证、标普 500、纳斯达克综合或道琼斯工业指数，查看日 K 与 MACD。在「区域行情」查看 VIX，区分现货与盘前盘后代理。
- **模型与风险**　查看隔日统计、信号回测、事件前后的价格表现和模型验证结果。分享预测前可核对目标日和计算时点，接收方按可用行情重算。在「趋势筛选实验」比较 [B4+、KAMA 和 ADX](./docs/bs-strategy-research.md) 对信号数、成本和表现的影响。保存[日线研究版本](./docs/research-versions.md)，对照行情修订和费用调整前后的结果。
- **[分钟回放核对](./docs/replay-consistency.md)**　在持仓信号时间线查看实时变更、账户入库结果和历史回放之间的差异。遇到明确冲突会暂停该证券的模拟成交。
- **交易复盘**　记录交易理由、费用和执行结果，按策略或规则复核。可备份复盘记录，也可从个股页的「交易复盘 → 研究工具与历史记录」导出 Markdown 报告或打印为 PDF。页面与报告都能查看[常规收盘与市净率的原始输入和核对结果](./docs/research-evidence.md)。

需要在关闭浏览器后继续跟踪持仓，可单独配置 [macOS 本地盯盘服务](./docs/local-monitor.md)。它使用独立凭据访问本机 Worker，支持通知、历史信号导出、按持仓版本保存收盘观察和只读查询。Trade Intel 可按[持仓简报 v2](./docs/monitor-brief-v2.md)一次读取同批量价证据。

[后台榜单](./docs/monitor-rankings.md)可直接在选股页按版本筛选。用[只读研究接口](./docs/monitor-research.md)查看持仓量能、分时分档、风险和回放覆盖。复盘页支持[只读联查 Trade Intel](./docs/trade-intel.md)，已确认成交不会进入草稿导入。

## 数据与隐私

- **行情与信号**　报价、分钟 K 和日 K 分别核验。美股盘前、盘后与夜盘按实际成交时刻单列。分钟数据缺失或过期时，页面可能保留上次可用的曲线，并暂停分钟级买卖信号。沪深盘口和成交切片来自公开 Level-1 数据，无法据此识别交易者身份。
- **选股范围**　A 股选股包含沪深京市场，A 股个股查询覆盖沪深市场。美股选股使用涨幅榜样本。排名只涵盖实际完成评分的证券。
- **持仓与收益**　导入文件中缺少的持仓默认保留。人民币和美元按各市场交易日分别核算。人民币汇总默认[自动获取在岸 USD/CNY](docs/data-sources.md#美元兑人民币)，也可切换到手动参考值。报价超期或不可用时保留原币。导入余额保留已确认成交，数量差异待核对时暂停相关日盈亏。暂估盈亏单独列示，缺失日期不按零收益补齐。
- **账户与存储**　自选、持仓和复盘记录按账户保存在当前实例的 D1 数据库中。本地开发数据默认位于 `web/.wrangler/state/`，与在线版分开。浏览器可缓存公开行情和新闻。匿名遥测只汇总指定事件的次数和耗时。

行情、财报与新闻来自新浪财经、东方财富、腾讯、巨潮资讯、美国 SEC 等公开来源。各来源可能延迟、限流或缺少部分记录。详见[数据来源与限制](./docs/data-sources.md)和[接口与计算口径](./docs/data-formats.md)。

> [!IMPORTANT]
> TrendSight 仅供学习和研究，不连接券商账户，也不会自动下单。评分、信号和回测结果不构成投资建议或收益承诺。

## 开发与部署

应用位于 [`web/`](./web/)。[页面](./web/app/)使用 TypeScript 和 React，遵循 Next.js App Router 路由约定。vinext 和 Vite 将应用构建为 [Cloudflare Worker](./web/worker/index.ts)。浏览器通过[同域 API](./web/app/api/)查询公开数据，服务端通过 [Drizzle ORM](./web/db/) 读写 D1。

仓库根目录的 [Makefile](./Makefile) 提供以下命令。没有安装 Make 时，可进入 `web/` 运行 `pnpm lint && pnpm test` 完成构建和 Node 检查。[CI](./.github/workflows/ci.yml) 还会执行[离线浏览器回归](docs/ai/verification.md#离线浏览器回归)。

| 命令 | 用途 |
| --- | --- |
| `make setup` | 按锁文件安装依赖 |
| `make dev` | 迁移本地数据库并启动开发服务 |
| `make lint` | 运行 ESLint |
| `make build` | 构建 Worker 和静态资源到 `web/dist/` |
| `make test` | 先构建，再运行 [Web 回归测试](./web/tests/) |
| `make check` | 依次执行 `make lint` 和 `make test` |

### 独立部署

构建命令只生成产物，不会发布服务或迁移远端数据库。请配置自己的托管资源，将 D1 绑定为 `DB`，并在发布前对目标数据库应用 [SQL 迁移](./web/drizzle/)。访问美国 SEC 数据时，建议通过服务端环境变量 `SEC_USER_AGENT` 提供应用名称和联系邮箱。详见 [Web 开发与托管指南](./web/README.md#数据库与托管)。

## 文档导航

- **使用产品**　[行情、持仓与信号核对](./docs/market-workflows.md) · [交易复盘](./docs/trading-review.md) · [页面与 API 验收记录](./docs/review-2026-12-28.md)
- **理解实现**　[技术架构与数据流](./docs/architecture.md) · [代码地图](./docs/code-map.md) · [功能研究与排障](./docs/feature-research-map.md)
- **修改与验证**　[领域约束](./docs/ai/domain-invariants.md) · [测试指南](./docs/ai/verification.md) · [文档维护](./docs/ai/documentation-maintenance.md)
- **AI 协作**　[仓库开发约定](./AGENTS.md) · [按任务查找上下文](./docs/ai/README.md)

## 参与贡献

欢迎提交问题、改进文档、补充测试或发起 Pull Request。开始前请阅读[贡献指南](./CONTRIBUTING.md)和[行为准则](./CODE_OF_CONDUCT.md)。

- **报告问题**　先搜索[现有 Issues](https://github.com/weipeng-srz/TransactionData/issues)。反馈行情差异时，请附市场、证券代码、交易日期、时区和脱敏后的复现步骤。
- **提出改进**　涉及新数据源、接口格式或架构变更时，请先[创建 Issue](https://github.com/weipeng-srz/TransactionData/issues/new/choose) 讨论。提交代码时请说明验证结果并同步测试和文档。
- **报告漏洞**　请按[安全政策](./SECURITY.md)私密报告。不要在公开 Issue 中附上凭据、Cookie、真实持仓或账户备份。

## 许可证

项目代码按 [MIT License](./LICENSE) 授权。第三方数据的使用和再分发须遵守相应提供方的条款。
