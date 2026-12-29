# 工作台候选与组合复核

适用于[组合研究复核](../web/app/components/PortfolioWorkbenchSummary.tsx)和[智能选股](../web/app/screener/page.tsx)。两处共用[候选阶段判断](../web/app/lib/screenerAssessment.ts)，不要用机会分代替候选核验。

## 先读榜单，再独立核验

打开工作台会为两个市场分别请求 `/api/screener?market=CN&source=monitor` 和对应的 `market=US`。优先读[后台榜单](../web/app/api/screener/monitorRanking.ts)保存的同模型完成版。点击「读取最新榜单」增加 `snapshot=latest`，允许查看仍在评分的版本。页面显示市场本地采集时间、报价有效期、已评分数量和完成状态。

只有后台明确返回 404 才回到普通选股请求。遇到账户校验失败、超时或服务异常时，按市场显示错误并保留已有快照供回看。一个市场失败不取消另一个市场。回退、跨时点、版本保存失败、收盘快照及超过报价有效期的榜单不分级。评分快照和个股评分采集均不得满 5 分钟，版本的报价到期或保存截止时间更早时以更早者为准。

[预筛与分级](../web/app/lib/portfolioWorkbench.ts)先排除已跟踪、北交所、ST、封板、停牌、无成交和不满足模型条件的样本。工作台为每个市场预筛前三只。[核验请求](../web/app/features/screener/useCandidateQuotes.ts)复用同一证券的共享行情，页面不可见、历史快照或不在核验时段时跳过。智能选股另核验建仓观察前三及当前展开的股票。

| 市场 | 评分依据 | 当前候选还需满足的条件 |
| --- | --- | --- |
| 沪深 | 交易日、前高截止日和同日涨停池记录 | 连续竞价、同一证券、独立有效报价、有成交、有卖盘、从 09:31 开始的有效分时。取报价和分钟较早采集时刻起 120 秒内。 |
| 美股 | [最近已结束的常规交易日](../web/app/lib/screenerSession.ts)日 K | 当前美东常规盘内另取行情。两源同证券、同日、同分钟、同累计股数且比对通过，前收须与评分日收盘价一致。按两个成交时刻中更早者起算，满 120 秒失效。 |

美股使用公开延时报价。若只取得日 K、某一来源缺失、口径不符或报价延迟超限，保留「美股收盘研究」及对应市场的选股入口。盘前、盘后、提前收盘和休市不产生当前候选。评分日期和核验日期分别显示，上一交易日的量比不能用于确认当前突破。以上条件见[独立报价核验](../web/app/lib/candidateQuote.ts)，不说明可实际成交。

## 核验通过后仍需判断计划

当核验价小于或等于计划失效位，工作台仍统计该次报价核验通过，但从有效计划中移除并显示首次触及的价格和时间。工作台卡片分别列评分价和核验价，同一证券只能使用本市场、本次评分快照的证据。页面内同一版计划已观察到的失效不会因下一次报价反弹而重置。首次触及记录暂存于当前页面的核验状态，重新载入页面不恢复，也不回填历史。失效、过期和未核验均不参与当前分级。

## 组合数据状态

[今日三件事](../web/app/components/PortfolioHome.tsx)和[组合统计](../web/app/lib/portfolioPresentation.ts)分开显示行情请求成功数、可估值数和一致性核验。请求成功按 `feedQuotes` 的原始实时抓取状态计数，缺失时采用刷新失败标记或记录状态。可估值数取[价格复核](../web/app/features/portfolio/reviewPrices.ts)后仍有有限正价、就绪且未禁止估值的记录。刷新失败时可能保留此前已核验的收盘价，此时同一只股票计入请求失败和可估值。多源冲突也可能使成功返回的价格不能估值。一致性核验检查报价基本字段、涨跌复算和高低区间。交易日收益及 B/S 另外检查相应证据。

[单价格式](../web/app/features/portfolio/formatting.ts)保留低价股所需精度。总金额仍按币种保留两位小数。

## 回归

在 `web/` 目录使用仓库指定的 Node 版本运行以下离线测试。

```sh
node --experimental-strip-types --test tests/discovery-review.test.mjs tests/portfolio-workbench.test.mjs tests/portfolio-home-ui.test.mjs tests/portfolio-presentation.test.mjs tests/market-evidence.test.mjs tests/screener-scan.test.mjs tests/screener-source-integrity.test.mjs
```

[专项用例](../web/tests/discovery-review.test.mjs)用合成日线、模拟核验和静态渲染检查失效边界、盘中双源证据、后台榜单选择、研究入口、冲突估值与低价显示。这些测试不证明真实账户的历史覆盖率或在线行情源的可用性。
