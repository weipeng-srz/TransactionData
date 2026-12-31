# 日线 B/S 研究与同批验证

在个股「专业视图 → 模型与风险 → 日 K 回测」展开「趋势筛选实验」。先看 B 完成笔数和基准配对数，再比较净均、超额、S 后标的涨跌及未退出数。三个观察期按钮为 5、10、20 根。容量复选框只对这张对照表生效。收起后仍保留两项选择，切股、刷新或卸载回测卡后恢复 10 根、无上限。可在切换前单独导出实验参数摘要，供查阅。费用跟随当前回测卡。主图、持仓提醒、选股、[单股版本](research-versions.md#三种保存范围)均保留各自的规则。

[同批实测报告](../web/reports/bs-optimization-2026-12-31.md)记录具体样本与 19 项验收。本文说明实现与复算方法。

## 可用的开源工具与公式

| 参考 | 项目中怎么用 | 适用边界 |
| --- | --- | --- |
| [TA-Lib](https://github.com/TA-Lib/ta-lib) 的 [KAMA](https://github.com/TA-Lib/ta-lib/blob/main/src/ta_func/ta_KAMA.c) 和 [ADX](https://github.com/TA-Lib/ta-lib/blob/main/src/ta_func/ta_ADX.c) | TypeScript 实现指标，TA-Lib 只在离线逐点核对时使用。回归向量在[趋势测试](../web/tests/trend-study.test.mjs) | 对齐初始化和首个有效索引。指标一致不保证筛选有效 |
| [Zipline Reloaded](https://github.com/stefan-jansen/zipline-reloaded/blob/main/src/zipline/data/data_portal.py#L540-L568) 与 [LEAN 的权益处理](https://www.quantconnect.com/docs/v2/writing-algorithms/securities/asset-classes/us-equity/corporate-actions) | [按当前窗口终点折算股数](../web/app/lib/dailySignalInputs.ts)，股数和派息分账，另算不再投资现金的理论回报 | 先核实股比、数据单位及事件生效时点。不能把含息价格因子用于折量 |
| [LEAN 订单事件](https://github.com/QuantConnect/Lean/blob/master/Common/Orders/OrderEvent.cs) 和[股票成交模型](https://www.quantconnect.com/docs/v2/writing-algorithms/reality-modeling/trade-fills/supported-models/equity-model) | 拆开[入场限制](../web/app/lib/guideExecution.ts)、退出、[回放时钟与委托状态](replay-consistency.md) | 项目沿用本地 T+1、近限、盘口有效性和证据规则。未引入券商执行 |
| [VectorBT 组合模型](https://vectorbt.dev/api/portfolio/base/) | [组合脚本](../web/scripts/bs-allocation.mjs)显式处理共用现金、同日优先级、暴露和未平仓 | 先冻结下单顺序，再比较方案。未使用其撮合引擎 |
| [Qlib 数据层](https://github.com/microsoft/qlib/blob/main/docs/component/data.rst) 和[市场数据采集说明](https://github.com/microsoft/qlib/blob/main/scripts/data_collector/README.md) | [季度脚本](../web/scripts/bs-walk-forward.mjs)分别核对证券身份、交易日、扩展事件及历史前缀 | 后续可研究按生效日还原历史成员。没有用当前成分回填退市前历史，也没有接入第三方股票池 |

本次按公式与设计思路自行实现。TA-Lib 核心采用 BSD-3-Clause，[LEAN](https://github.com/QuantConnect/Lean) 采用 Apache-2.0。应用未新增这些包或复制其实现。将来若引入源码、二进制或数据，再分别核对所用版本许可证与数据授权。另见[已有量化工具核查](quant-tools-review-2026-12-29.md)。

## 趋势条件

[指标与筛选](../web/app/lib/trendStudy.ts)按日期升序处理有效日线，在首个未定稿、日期逆序或高低收无效处停止产生读数。首个 ADX 有效索引为 27。页面为可比性统一预热 60 根，研究期从第 61 根开始。历史批量实验还叠加固定计分起日。两者起止与行情快照必须一致才可逐笔比较。

- [KAMA](https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-overlays/kaufmans-adaptive-moving-average-kama) 的效率比为 10 根净位移的绝对值除以 10 个逐根收盘变动绝对值之和，分母近零时取 1。权重为 `(2/31 + ER × (2/3 − 2/31))²`。以前一收盘作初值，每步在旧值上加权重乘当前收盘与旧值之差。
- [ADX](https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-indicators/average-directional-index-adx) 以更大的正向高点增量或低点下移量作为对应方向动量，两者相同均取零。真实波幅为高点和前收的较大值减低点和前收的较小值。对三者按 Wilder 14 期平滑，方向动量除平滑波幅再乘 100 得 ±DI。DX 为方向指标差绝对值除以二者之和再乘 100，初始 ADX 为首 14 个 DX 均值。ADX 只量度强弱。
- 本次事先固定的强下行同时要求 ADX ≥ 25、−DI > +DI、收盘低于 KAMA、KAMA 较上一根回落。阈值是研究假设。主规则 V3 的正式 B 只取已通过量能、基准和形态条件的超跌反弹，基础 3 分，相对 20 根基准为正、量比至少 1.5 分别加一分。
- 页面与离线都比较标准、V3、B4+、趋势、两者组合，离线额外保留 V2。B4+ 只降级不足 4 分的 B，保持 S。趋势排除强下行的 B，只保留强下行的 S。组合同时应用两者。被降级的点只观察，不重置 V3 冷却，也不补发信号。任一同期端点基准未定稿或缺失时，V3 包括全候选均不确认 B。观察 b 的假设结果单列，不进入交易。

## 从输入到统计

1. [美股权益](us-history-coverage.md)核对源文件、日期、股比、派息、事件后开盘残差及未定价的分拆权益。股数仅在新浪原始股数、正额、非估算、前最多 5 根量价可核对且明确给出股比时换算。对窗口内每个生效日，将先前累计旧股乘新旧股比再加当日股数。用于日线 5/10 根均量及前 5 根量比。原始股数、金额、现金派息、分钟和 A 股均不随该项换算。未来拆股不得改变旧日信号。
2. [金额检查](../web/app/lib/usDailyAmount.ts)在非估算成交额除以股数偏离原始高低价范围超过 0.1% 时标记越界。保留原值供审计，流动性和容量改用原始收盘乘股数。独立的 `usCashHoldingReturn` 从首日原开一股开始，随后按事件前股数计税前现金，再换股，最终按末日原收盘估值。理论现金在除息日计入，未模拟到账、税和再投资。没有把现金再加到复权价路径。
3. [执行引擎](../web/app/lib/research.ts)按信号下一根开盘和第 N 根收盘，近限受阻的退出顺延。入场检查无次开、明示停牌、无效量价、容量、近限。缺行本身不构成停牌证明，`suspendedDates` 需要明确日期。缺日与坏行另给剔除后均值。历史 ST 名称、上市豁免和真实排队无法仅靠本组 OHLCV 核实。
4. `marketRoundTripCostPct` 的市场值优先于通用费率。页面调通用值。流动性成本在基础费率上加 `min(0.75, 1.5 × √(名义金额 / 信号日成交额))` 个百分点，金额不可用加 0.75。默认名义 8 万本币，基础 0.25%。`maxParticipationPct` 按百分数，未设置不限制。实验上限 0.1% 拒绝整笔，组合则缩小预算再按手数取整。
5. B 净值变化按标的涨跌减成本，S 方向检验按标的涨跌取反再扣成本。超额只用基准入场、退出均能按日配对的样本，扣同方向基准毛变动。S 风险表直接展示股价变化。收盘路径另列，分组和全部警报不能替代模拟成交。详见[输出契约](data-formats.md#个股-bs-研究输出)。
6. [升级证据](../web/app/lib/v3SellRisk.ts)只记 S2 后两根冷却期间首次放量跌破前十根低点。以次开为起点对比同股同年所有有效窗口的触跌与期末反涨，包含受阻及事件自身。该基线仅用于事后描述。单独的[全部 S 路径](../web/app/lib/signalAudit.ts)从信号收盘计算，首次触跌 5% 到收盘收复信号价统计间隔，未收复者单列在分母内。
7. [分组表现](../web/app/lib/signalPerformance.ts)只用此前交易日已结束的至少 5 个样本估计正收益概率。最近 20 条的边界日有并列时，全日按剩余权重均摊。Brier 为概率与实际 0/1 的平方差均值，越小越好。按天或月份重采样有助识别集中风险，仍无法消除行业、时间与持有期相关性。

## 离线复现

从仓库根运行，使用项目 Node 22 环境。需要保留本次本地冻结资料。旧批目录 `outputs/bs-retest-20261231` 含 `summary/coverage.csv`、`summary/全部候选.csv`、`bars.sha256`、`runs/`。行情为 `.cache/bs-retest-20261231/bars/*.json`，包括个股及基准的定稿序列，美股另含原始 OHLCV、事件和股比。新批协议见[固定参数](../web/reports/bs-protocol-2026-12-31.json)。这些行情和本地输出不随 Git 分发。脚本不联网，不替换缺股，不覆盖历史成果。

```bash
prior=outputs/bs-retest-20261231
bars=.cache/bs-retest-20261231/bars
run=$(mktemp -d)
node --experimental-strip-types web/scripts/bs-cohort.mjs --prior "$prior" --cache "$bars" --out "$run/events"
node --experimental-strip-types web/scripts/bs-allocation.mjs --runs "$run/events" --out "$run/portfolios"
node --experimental-strip-types web/scripts/bs-walk-forward.mjs --runs "$run/events" \
  --versions stable,v2,v3,quality,trend,combined --output "$run/quarters" \
  --protocol web/reports/bs-protocol-2026-12-31.json
```

[同批脚本](../web/scripts/bs-cohort.mjs)固定本次名单与摘要，只适合回放本期。10 组各输出 events、coverage、checks、risk 和 watch。每个正式点分别有 5、10、20 根三行，不得加成三个信号。每只每版都对照页面引擎的完成数、胜数、费用、超额、延迟、未退等及截去 2026 年后的历史前缀。分组重算程序与指标独立核对脚本在本次本地结果包。

[组合脚本](../web/scripts/bs-allocation.mjs)输出 paired、weights、portfolios、sample、settings 及逐笔和每日压缩表。旧版校验必须用当次代码快照的 `--engine`，否则会把新成交规则应用到旧事件。新批按上方命令省略该选项。收盘先定预算，次开按原始价取整，使用复权单位盯市。日内和隔夜仓位分别配比同池初始等额买持篮子，篮子不扣费。基准指数超额和同仓位篮子差值是两个独立指标。

[季度脚本](../web/scripts/bs-walk-forward.mjs)按信号日期分组，训练只允许实际退出早于季度开始前最后 20 根隔离区的样本。输出季度标签、隔离计数、历史信号摘要及计划。可选 `--extensions` 读取已有公告事件证据。复用原登记需保持相同协议文件路径、源码、历史输入和原计划，另给 `--freeze`、`--asOf`、独立 `--bars` 及自 2022 年起的完整累计事件目录 `--runs`。新行情和事件须独立生成，前缀被供应商修订时要留版本，不能覆盖旧记录。未自动采集未来行情或启动定时任务。
