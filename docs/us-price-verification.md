# 美股收盘估值与开高低收核验

个股页展开「行情与技术」里的[报价核验](../web/app/components/QuoteCrossCheckDetails.tsx)，可以分别查看新浪常规报价、腾讯不复权日 K、两源采集时间和腾讯报价更新时间。出现「收盘价一致」和「舍入候选」时，先检查同一交易日的原始价格，再看日 K 是否定稿、前收和权益口径是否一致。

## 三项独立判断

| 判断 | 依据 | 证据不足或冲突时 |
| --- | --- | --- |
| 常规收盘估值 | [美股实时接口](../web/app/api/us-stock-realtime/route.ts)保留新浪原值。[多源核验](../web/app/lib/usQuoteCrossCheck.ts)核对报价、日 K、市场、币种、时点和量价 | 可比来源有真实价格冲突或量额明显矛盾，暂停估值和信号。不可比、请求失败、冲突留存沿用[原有规则](quote-trade-verification.md) |
| 日 K 和 B/S | [日 K 复核](../web/app/lib/dailyCloseReview.ts)调用[独立原始日 K 核验](../web/app/lib/holdingDailyLevels.ts)，逐项核对开高低收。分钟信号另有[连续性和收盘要求](../web/app/lib/signalEvidence.ts) | 尚未取得完整日 K 或开高低未通过，保留合格报价估值，暂停当日收益定稿和 B/S。与原始日 K 收盘异价时，继续按[独立收盘证据](../web/app/lib/usCloseEvidence.ts)裁决 |
| 持仓价格与收益 | [持仓审核](../web/app/features/portfolio/reviewPrices.ts)另查前收、权益、股数口径和刷新状态 | 前收冲突可单独拦截收益和评分。股数口径受拆合股或未核实权益影响时，持仓估值也会暂停 |

## 三位日 K 的精度证据

同一字段写成 `40.210` 无法单独证明其有效精度为两位。只有常规收盘报价与腾讯当日唯一最新不复权日 K 收盘价相同，才允许检查下列额外证据。

1. [新浪常规报价](../web/app/lib/usStockRealtime.ts)来自最近交易日的正式收盘时刻，含提前收盘。采集已过收盘 20 分钟，四个价格都是原始四位小数字符串，收盘至少 1 美元。
2. [腾讯报价身份](../web/app/lib/usTencentListing.ts)包含相同的代码、上市后缀和 USD。独立请求的报价与日 K 内嵌报价更新时间一致，属于同一交易日收盘后，且未晚于采集时刻。两处股数均与日 K 股数匹配，四项价格均明确写为两位，分别追加一个零后与腾讯日 K 原文逐项相同。两处腾讯字段只用于核对精度，盘后报价 `pandata` 不参与。腾讯日 K 不补造成交时刻。
3. 两源股数比不超过 1.01，各自美元成交额若可用，仍须与本源股数和价格范围相容。新浪与腾讯收盘价不能借用开高低的舍入规则。
4. 对仍有出入的开、高、低，按原文转为整数万分之一美元，再四舍五入到美分。结果须逐项等于腾讯报价。以最高价为例，`40.2050` 对应 `40.21`，`40.2049` 对应 `40.20`。任一差异无法解释时保留冲突。原有盘中和低价证券规则不变。

接口保留 `crossCheck.status` 四种状态。日 K 可比时，`crossCheck.settlement` 另外记录腾讯上市代码、报价更新时间（美东）、`close`、`ohlc` 和逐字段 `rounding` 原文。外层状态优先，例如收盘相同但存在真实高点冲突时，`close` 为 `matched`，`ohlc` 和外层状态均为 `conflict`。外层 `matched` 且 `ohlc` 为 `rounding-candidate` 仅说明这一次双源比较有可解释的精度差异，不能直接写入已核验收盘日期。

## 2026-12-28 美东交易日复核

2026-12-29 北京时间 13:13 至 13:20，用四只证券的公开上游接口核对。新浪常规报价时刻为 16:00:00，腾讯报价更新时间为 16:00:01，均为美东时间。价格单位为美元。来源示例为 [SOXL 新浪常规报价](https://hq.sinajs.cn/list=gb_soxl)、[腾讯报价](https://qt.gtimg.cn/q=usSOXL)、[腾讯日 K](https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=usSOXL.AM,day,,,3)及通过[美股历史模块](../web/app/lib/usStockMarket.ts)另取的新浪原始日 K。在线链接会随市场更新。

| 证券 | 字段 | 新浪常规报价 | 腾讯报价 | 腾讯日 K | 两源收盘 |
| --- | --- | ---: | ---: | ---: | ---: |
| SOXL | 高 | 40.2050 | 40.21 | 40.210 | 39.64 |
| ANT | 开 | 157.6850 | 157.69 | 157.690 | 154.16 |
| SNDK | 高 | 88.2779 | 88.28 | 88.280 | 87.70 |
| MUU | 高 | 13.2234 | 13.22 | 13.220 | 12.95 |
| MUU | 低 | 12.2550 | 12.26 | 12.260 | 12.95 |

四只的常规收盘和另取的新浪原始日 K 均通过当日核验。SOXL 的新浪日 K 高点为 40.20，正好处于半美分边界的另一侧，原值保留。进一步检查前收时，新浪 12 月 24 日原始日 K 收盘为 38.84，腾讯该日日 K 和两家 12 月 28 日报价前收均为 38.77。该差异继续拦截 SOXL 的收益定稿。另三只在无账户持仓输入的价格审核中取得当日 `verifiedCloseDate`。本次未验证真实账户的持仓股数、成本、收益或交易所官方收盘。

在 `web/` 使用 Node 22 运行[定向回归](../web/tests/us-settlement-precision.test.mjs)。测试固定上述价格和股数，响应外壳及负例采用离线样本。

```bash
node --experimental-strip-types --test tests/us-settlement-precision.test.mjs tests/us-quote-cross-check.test.mjs tests/quote-cross-check-flow.test.mjs tests/us-close-evidence.test.mjs
```
