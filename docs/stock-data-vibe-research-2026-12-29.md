# a-stock-data 与 Vibe Research 对 TickLens 的借鉴价值

2026-12-29（北京时间）｜源码评审与离线验证｜本地核查以 `0c9d0c3` 和当时尚未提交的改动为准。下文用 TickLens 指当前 TrendSight 项目。文中的改进项均未接入产品。

**优先处理成交明细缺行导致的方向误读。** 然后把关键数字的计算依据接到现有研究报告和到期复核，再做组合风险贡献。历史压力回放应等逐日价格覆盖可核查后再显示回撤。两套项目有共同上游，宜按能力借鉴，避免把它们算成两个独立报价源。

| 官方快照，提交均在 2026-12-26 | 核到的范围 | 对 TickLens 最有用的部分 |
| --- | --- | --- |
| [a-stock-data v3.11.3 · 2e7f3cb](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/README.md?plain=1#L149-L153) | 单个 `SKILL.md` 内嵌 Python 实现和使用说明。作者列出 [37 个来源](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/README.md?plain=1#L470-L535)，106 个能力入口包括 94 个主入口和 12 个备选 | 分页如何识别缺口、金额如何核对、跨来源的单位和日期如何验收 |
| [Vibe Research v2.3.2 · e7de9a2](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/README.md?plain=1#L31-L40) | 本机投研工作台，由 TypeScript 编排研究和校验，Python 取数与计算。[注册表](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/datasources/registry.json)中共 39 层、216 个已启用的唯一 ID | 数字可追溯、投资假设到期复核、按币种解释组合波动 |

[上游对账记录](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/datasources/UPSTREAM.md?plain=1#L1-L36)显示，Vibe 的 A 股早期代码来自 v3.7.0，一批新增能力由 v3.11.1 生成。注册表中 29 项指向 `astock_ported`、21 项指向 `astock_defaults`，这 50 项都没绑定固定研究阶段，另有其他早期移植。不能用两个项目的端点数相加或简单相减推算独立覆盖。上游修复也不会自动同步，例如 [v3.11.2 的复权日期格式修复](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/CHANGELOG.md?plain=1#L22-L35)值得单独回归。

## 1. a-stock-data 如何帮助核查成交明细

### 已复现的本地缺口

[下载服务](../web/app/lib/dailyTrades.ts)先向腾讯取最近交易日时间线，再取东方财富明细，后者失败时才用腾讯分页。腾讯时间线失败时，两条路径都会停止。这道检查能拦下时间线与请求日期不符的情况，但无法单独证明东财每条记录的日期。主备因此共享一个依赖。腾讯备用接口 `stock.gtimg.cn/data/index.php` 与[上游问题 #66](https://github.com/simonlin1212/a-stock-data/issues/66)涉及的旧入口相同。上游报告中的时间倒退，当前本地代码已有拦截。

为测试另一种缺口，固定模拟交易日 2026-08-17 和代码 000001，拦截全部请求，令东财返回 503。两页腾讯切片的成交价均为 10 元，依次为 09:30:00 买 10 手、09:30:03 卖 20 手、09:30:06 买 5 手。调用原有 `fetchDailyTradesCsv` → [`analyzeLevelOneCsv`](../web/app/lib/levelOneFlow.ts)，取全量档。以下为合成输入的结果，不能推断实际证券当日发生过缺行。

| 输入 | 导出 | 成交额合计 | 已识别方向的金额占比 | 主动买额减主动卖额 |
| --- | --- | ---: | ---: | ---: |
| 序号 0、1、2 | 成功 | 35,000 元 | 100% | −5,000 元 |
| 遗漏中间卖盘，序号 0、2 | 成功 | 15,000 元 | 100% | +15,000 元 |
| 同样漏行，末条重新编号为 1 | 成功 | 15,000 元 | 100% | +15,000 元 |
| 重复序号或跨页时间倒退 | 均拒绝 | — | — | — |

[页面](../web/app/components/LevelOneFlow.tsx)已说明方向覆盖率只统计收到的金额。反例说明仅检查序号连续仍会放过重新编号的缺行。该例直接影响 L1 面板和 CSV 的解读。日 K 定稿另走独立的收盘复核。

### 值得借鉴的核对步骤

1. [腾讯分笔实现](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/SKILL.md?plain=1#L1614-L1653)只取沪深股票和 ETF 最近一日约 3 秒的聚合分笔。新版从 `getMingxiV2` 按每批最多 100 条倒取。不同服务器可能把同一段成交拆成不同条数。[拼接算法](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/SKILL.md?plain=1#L1717-L1804)只在整秒处分界，至少对上 5 条的时间、价格、涨跌、量、额和方向。接不上就重试或失败。单次重新编排的序号不适合跨次去重。
2. [金额检查](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/SKILL.md?plain=1#L1825-L1875)对照取数前后同日快照。两次日额相等才核对截至 15:00:59 的切片合计，午休也可能触发。相差超过 `min(切片数 + 1, 日额 × 0.001 + 1000)` 元则报错。盘后金额另核，要求首张快照已到 15:31、前后金额稳定且字段可用。盘后缺号或金额不符为 `False`，条件不足为 `None`，两段均通过才为 `True`。[Vibe 的映射](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/.agents/skills/data-access/scripts/sources/mappers_astock.py#L192-L217)将前两种标为 `partial`，同时保留具体原因和原始三态。常规段缺号或金额冲突直接报错。
3. 即便通过，仍可能漏掉小于容差的尾单，或发生等额错配。这是同源核对。作者披露的低价 ETF 例子中，少 35 元仍在 47 元容差内。该切分也不能改变 TickLens 的时段分类，15:00 之后至 15:05 之前继续标待核验。

**建议先增加核验结果，再评估换接口。** 保存每段的来源、交易日、截止时间、序号缺口、实算合计、快照金额、差额及容差。页面和 CSV 分列“方向已识别比例”和“明细核验结果”。发现缺口时保留原始行供排查，并停用整段净差结论。盘中仅展示截至取数时的观察。

东财切片按价乘量估算，本地[历史日 K](../web/app/lib/remoteMarket.ts)也可能用典型价乘量。[腾讯报价解析](../web/app/lib/realtimeMarket.ts)有元与万元两种字段路径。核对时要确认金额来源和精度，不能用估算额或取整后的万元字段套用元级容差。作者记录单只全天约 60 次请求，本地下载总预算 28 秒，适合先在盘后按需比对。保留[独立收盘复核](../web/app/lib/dailyCloseReview.ts)，同源金额相符不提升收盘、盈亏或 B/S 的可信等级。

## 2. 日历、ETF 与备选行情

| 能力 | 上游实现与限制 | TickLens 的取舍 |
| --- | --- | --- |
| [交易日历](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/SKILL.md?plain=1#L6746-L6765) | 深交所按整月返回，核对自然日全集、重复、错月和 0/1 标志。缺日或未发布即失败。Vibe 个股研究另用 [baostock 日历](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/.agents/skills/data-access/scripts/fetch_trade_calendar.py#L1-L14) | [本地中美日历](../web/app/lib/equitySessions.ts)已区分休市和未知，沪深表覆盖 2025–2027 年。建议月度离线比对，保存差异和有效版本，缺月保留未知。单股停牌和美股提前收盘另判 |
| [全市场快照](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/SKILL.md?plain=1#L2198-L2292) | 腾讯榜单相邻页重叠，按代码去重，同一遍核齐总数，避免跨遍补旧价。成交量按手，成交额按万元，换手率按百分数，北交所缺资金流保留空值 | 可与[新浪选股列表](../web/app/lib/screenerData.ts)并行对照缺页和证券集合。该函数输出缺少当前筛选要求的开高低、前收等字段，不能直接替换。分批取得全表也不保证同一时刻 |
| [日 K 与分钟 K](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/SKILL.md?plain=1#L8754-L8766) | [腾讯三个域名同后端](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/SKILL.md?plain=1#L1251-L1259)。同花顺分钟线带金额，上交所日线为不复权。新浪大单只含部分成交 | 先比对同日不复权 OHLC 与分钟边界、单位和采集时点。分开标记“可画图、可估值、可核收盘、可回测”，同一后端只计一次。大单列表不能补全分笔 |

### ETF 的两种数据应分开显示

| 仓库接口 | 沪市 | 深市 | 能回答什么 |
| --- | --- | --- | --- |
| [基金份额](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/SKILL.md?plain=1#L3901-L3907) | 可按日查询 | 只取最新，需自行留存 | 可比份额增减，单位万份。仓库提示深市晚间值可能尚待次日确认 |
| [申购赎回清单 PCF](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/SKILL.md?plain=1#L4028-L4057) | 当前清单 | 可按交易日查询 | 一个最小申赎单位需要哪些证券和现金，净值对应上一交易日 |

[上交所的清单字段说明](https://etf.sse.com.cn/ruleguide/guide/c/5287920.shtml)区分申购与赎回的现金替代比例，替代标志还有更多取值。未知标志保留原码，现金占位行排除出证券数量。建议先展示相邻可比日的确认份额变化，检查折算和日期缺口。PCF 不能据以断言实际净申购、盘中资金流或完整持仓，尤其是跨境和商品 ETF。

## 3. Vibe Research 如何让结论能复核

### 把取数、计算和解释分开

[研究阶段](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/finance/plugin.ts#L27-L94)依次为公司画像、财务、一致预期、估值、风险、报告。每阶段声明必取、可选和必算项。风险阶段[要求至少 1 条反证及 3 组改变判断的条件和下一项数据](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/finance/plugin.ts#L269-L294)。条数只能约束结构，仍需人工判断论证质量。

注册表里有 62 个 ID 的 `stages` 非空，154 个没有固定阶段。用原 [`buildStagePlan`](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/registry.ts#L98-L116) 离线构造计划并按 ID 去重，得到下表。一个端点可能需要多次翻页，也可能因标签不匹配或缺少凭据被跳过，表中数字不能当作 HTTP 请求次数或成功率。

| 研究市场 | 核心计划 | 完整计划 | 完整计划中的必需项 | 完整计划中按产业标签筛选的可选项 |
| --- | ---: | ---: | ---: | ---: |
| A 股 | 8 | 42 | 5 | 7 |
| 美股 | 6 | 18 | 4 | 0 |
| 港股 | 6 | 20 | 4 | 0 |

最值得移植的是从报告数字反查输入的路径。

1. [证据与计算记录](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/merge.ts#L31-L61)分别保存证券、单位、币种、期间、数据时点、采集时间、复权口径、来源引用，以及公式版本、输入引用和结果。部分 `raw_ref` 实际指向[抽取后的全表](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/.agents/skills/data-access/scripts/sources/mappers_astock.py#L1-L11)，还需沿传输引用找原始响应。
2. [校验器](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/validator.ts#L135-L209)核对取数记录、文件摘要、状态与引用，另查[计算输入](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/validator.ts#L514-L573)及重算结果。[成稿时](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/orchestrate.ts#L544-L579)对检测出的无依据数字做遮盖和降级。它能复查一次运行，无法证明某份后来修订的数据在过去某天已经可见。
3. [跨源冲突检查](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/merge.ts#L107-L137)会区分币种、单位、复权和记录键，但未把 `as_of` 放进分组键。TickLens 用于行情时还要核对交易时段、源时刻、账户首次收到时间和共同上游，避免把先后两个时点的正常变化判成报价冲突。

**建议用一个数字做第一版。** [现有报告](../web/app/lib/research.ts)已有市场、币种、采集时间、定稿区间和异常暂停。先让“最新收盘”能展开到报价与原始日 K 的证券、时间、OHLC、复权和冲突原因，再让一个估值指标能追溯到报表披露版本、计算式及单位。后续更正追加版本。缺少当时可用证据时不放入历史信号。该流程无需先接模型。

### 产业跟踪与事件日历

[产业标签](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/finance/industry.ts#L77-L87)筛选有关的研究资料，[产业指标历史](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/finance/thermo_history.ts#L1-L19)记录历次观察。[日历](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/finance/events.ts#L248-L348)则合并预约披露、解禁、除权、美股财报日、可选宏观事项和个人待办。A 股先查持仓，最多 30 只。美股财报日可能是预估，港股个股来源有缺口。[到期复核](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/finance/verdicts.ts#L1-L14)把期间公告交给用户判断，公告查询也有范围限制。应把这些能力看作研究辅助，不能据此声称有完整的历史产业事件库。

两项离线边界测试说明日历需要明确覆盖范围。

- 给[宏观数据映射](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/.agents/skills/data-access/scripts/sources/mappers_astock.py#L380-L392)输入同日、同重要度的 31 条模拟事件，总数字段为 31，只有 30 条进入证据列表。[日历转换](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/finance/events.ts#L195-L211)产出 30 条。全表可另存，页面应说明截断。
- 当北京为 2026-12-29 01:00，纽约仍是 12-28 12:00。给[财报日过滤函数](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/finance/events.ts#L171-L185)传入同一条美东 12-28 的模拟财报日，以[北京日](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/src/finance/schedule.ts#L15)为下界返回 0 条，改用美东日返回 1 条。当天盘后才发布的事件可能过早消失。

TickLens 的[研究池](../web/app/features/screener/ResearchPoolView.tsx)已保存假设、失效条件和复核日，[复盘](../web/app/features/review/ReviewFollowUp.tsx)已有复核历史。可在到期项旁补上[相关公告](../web/app/lib/holdingAnnouncements.ts)和[事件进展](../web/app/lib/newsEvents.ts)，让用户选择兑现、证伪、继续观察并写理由。按交易所当地日组织，预约、修订、实际披露和首次收到分开留存。不要自动改写原假设或触发 B/S。

## 4. 从单股风险到组合风险

[现有单股风险线](../web/app/lib/holdingRisk.ts)回答某只股票的成本、波动和关键位问题，[研究指标](../web/app/lib/research.ts)已有单股回撤、VaR、ES 及基准比较。组合层新增价值在于解释“哪只持仓承担了超出资金占比的波动”。

**风险贡献。** [持仓体检](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/backtest/portfolio_xray.py#L225-L307)按币种分组，在最近 365 个自然日窗口内要求每只至少 60 个收盘观测。按有足够数据的持仓重新分配权重，按固定权重合成每日收益。[方差贡献份额](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/backtest/risk_xray.py#L295-L306)为 `wᵢ × (Σw)ᵢ / (wᵀΣw)`，Σ 是日收益样本协方差矩阵。各项合计 100%，负数表示样本内抵消了部分波动，组合方差为零则无定义。它和盈亏贡献、选股扣分是不同指标。

**历史情景。** [13 段预设窗口](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/backtest/scenario_replay.py#L45-L80)按基准历史峰谷选取，A 股 5 段、美股 4 段、港股 4 段。[对照](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/backtest/loader.py#L74-L79)分别为沪深 300、SPY 和 02800.HK，后两者是 ETF 代理。以当前权重放在窗口起点后持有，算期末涨跌、最大回撤和最差日。结果是条件情景，不能推断账户当时收益、未来概率或最坏损失上限。

| 离线合成实验 | 原函数结果 | 对设计的约束 |
| --- | --- | --- |
| 两只等权，A 日收益交替 ±1%，B 始终为 −0.5 × A | 风险份额约 +200% 和 −100% | 保留符号，不能把单项裁到 0–100% |
| 两只等权，前段平盘，末段分别 100→110→99、100→90→99 | 固定权重体检回撤 0%，期初买入持有回放回撤 −1% | 显示是否每日再平衡，同口径才能比较 |
| 可回放持仓占已知市值 49% 与 50% | 前者隐藏组合结果，后者展示 | [缺现价持仓先被剔除](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/backtest/portfolio_xray.py#L68-L100)，还需披露缺现价的证券和数量 |
| 用 `us_2022` 起止日构造 203 个周一至周五的模拟基准日，唯一持仓只留首尾两条同价记录 | [回放函数](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/backtest/scenario_replay.py#L227-L271)给出市值覆盖 100%，缺 201 日按前值填充，最大回撤和最差日均为 0% | 市值覆盖和价格路径完整性必须分列。首尾可算涨跌，中间路径未知，不能据此报告零回撤 |

建议在组合页按 CNY、USD 分列资金占比、风险贡献、共同有效收益天数、持仓覆盖和缺口原因。没有停牌证明时不补价，不把跨缺口多日变化当作单日收益。仅在价格路径、复权、基准与币种均可比时开放回撤。Vibe 的体检输入上限为 [60 只](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/backtest/portfolio_xray.py#L34-L42)，本地[持仓上限](../web/app/lib/holdings.ts)为 200 只，不能静默截取前 60 只或分批独算后相加，跨批协方差会丢失。

## 5. 实施顺序与验收

| 顺序 | 建议先交付的结果 | 验收条件 |
| --- | --- | --- |
| 1 | L1 明细核验和 CSV 元数据 | 跳号、重编号漏行、同秒拆分、错日、切片金额估算、盘后字段缺失均有明示状态。方向比例不能被解释成完整率 |
| 2 | 研究数字可回查，复核时附公告 | 能还原旧版本的输入、公式和可用时刻。撤下证据或改动单位后停止引用。跨市场日期、事件截断和改期有提示 |
| 3 | 按币种展示风险贡献，再开放历史回放 | 手算能对齐，允许负贡献，零方差标明无定义。未确认的逐日缺口不能生成完整回撤 |
| 并行验证 | 日历月度校对、选股列表对照、ETF 份额留存 | 按证券与交易日记录不一致率、空值、延迟和请求代价，核实数据使用范围后再决定是否切换 |

**复用边界。** a-stock-data 根许可为 [Apache-2.0](https://github.com/simonlin1212/a-stock-data/blob/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/LICENSE)，Vibe 根许可为 [MIT](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/LICENSE)，其回测目录另有[第三方归属说明](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/backtest/NOTICE.md)。按实际采用的文件追溯上游和声明。[数据源说明](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/datasources/README.md)明确登记不保证商用或再分发许可。[隐私说明](https://github.com/simonlin1212/Vibe-Research/blob/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/README.md?plain=1#L436-L446)也区分屏幕遮罩和发给模型的内容。建议在现有 Worker 上用 TypeScript 实现校验，保留 Python 作为离线核对工具，无需把账户明细交给外部工具。若留存原文受限，仅记录获准保存的字段、来源和时点，并标明不能离线重现的内容。

## 6. 本次验证记录

两套外部项目均固定到上表提交，在临时目录安装依赖，外部测试禁用网络。复现条件见各节输入，计数不含自建反例。

| 范围 | 实际执行 | 结果 |
| --- | --- | --- |
| [a-stock-data 测试](https://github.com/simonlin1212/a-stock-data/tree/2e7f3cb9fca45304b4d28dd75767f6bbeb6fac6f/tests) | Python 3.13.2、pandas 2.3.3，仓库根目录 `python -m unittest discover -s tests -v` | 300 通过，8 个联网用例跳过 |
| [Vibe 组合测试](https://github.com/simonlin1212/Vibe-Research/tree/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/backtest/tests) | 同一 Python 环境，NumPy 2.6.0，`python -m pytest -q backtest/tests/test_portfolio_xray.py backtest/tests/test_scenario_replay.py` | 38 通过，另有 82 条 NumPy 时间单位弃用警告，指向 `scenario_replay.py` 的终点日期比较 |
| [Vibe 编排测试](https://github.com/simonlin1212/Vibe-Research/tree/e7de9a2095c54ed78c24f12b24ac7cf901be07c4/orchestrator/test) | Node 24.24.0，在 `orchestrator/` 分两批对 `events`、`registry`、`validator`、`verdicts` 及 `number_fidelity`、`industry`、`thermo_history` 的 `.test.ts` 文件运行 `node --test` | 88 + 75 = 163 通过 |
| [TickLens 相关测试](../web/tests/) | Node 22.17.1，在 `web/` 用 `node --experimental-strip-types --test` 运行 `daily-trades-fetch`、`daily-trades`、`level-one-flow`、`daily-close-review`、`holding-risk`、`research-report-export` 的 `.test.mjs` 文件 | 48 通过 |

本次未请求实时行情、调用外部研究模型、访问真实账户或运行联网回测，未验证生产服务可用率或各数据源授权。没有为本次文档调研运行 TickLens 全量构建或部署。
