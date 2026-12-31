# 美股历史日线及权益覆盖

适用于 [美股日线 API](../web/app/api/us-stock-data/route.ts)、持仓工作台和监控采集的 [CSV 生成](../web/app/lib/usStockMarket.ts)。[组合风险](portfolio-risk-contribution.md)继续按实际持仓、有效报价及共同交易日计算，上市不足、无成交量、权益待核、报价冲突和收盘证据缺失都会限制覆盖。

## 历史补证

1. 主源仍为新浪美股不复权日 K，按美东采集时刻过滤未来日期。请求窗口按已观测的不同日期计数，包括有损坏记录的日期。已知交易日历范围内同时检查窗口内部缺日，不给上市前补日线。
2. 有损坏日、缺日、需核验的大幅跳空或与发行人市场收盘记录冲突的历史日时，请求[补充源](../web/app/lib/usDailySupplement.ts)。[腾讯代码检查](../web/app/lib/usTencentListing.ts)要求回显的完整证券代码、股类、美元币种和场所后缀匹配。按 `.OQ`、`.N`、`.AM` 分别请求东方财富 `105`、`106`、`107` 市场，核对返回市场和代码。这些编号只用于请求行情，不能据此确认上市交易所。
3. 东方财富 `klt=101&fqt=0` 提供原始日线。校验响应状态、日期顺序及唯一性、交易日、源声明精度、OHLC 区间、数量和金额。还要交叉检查新浪末根收盘与损坏行里可读的收盘价。两源比较仅按原始小数位核对可解释的舍入，不用于核验正式收盘或放宽估值条件。
4. 东方财富请求失败或返回 5xx 时，缺损行及发行人异价复核可以在同一 3.5 秒预算内另取腾讯 `day` 原始日线。核对上市代码、币种、独立与内嵌报价字段、日期顺序、三位原始价量及股数。已有错误证券、重复日期或价格矛盾的有效响应不能改用备用源绕过。腾讯提供的历史日额缺失，按收盘乘股数估算。东方财富日额缺失或不合本源价量时也作估算。
5. 只在新浪末根之前按相同日期使用完整且有量的原始日线。已有日线只有在[发行人收盘复核](us-price-verification.md#历史前收与常规末笔的补证)全部通过时才允许更正整根。没有补证的日历缺口仍为空，损坏行无法补证或末根损坏仍返回 502。选股评分及实时行情的日线备用价沿用原有异常拦截。
6. CSV 的 `#META` 记录数据来源及补充数量，`#DAY` 标注 `日线来源`、原始 OHLC 小数位及适用的 `成交金额估算=1`。混合来源的响应头 `X-TrendSight-Source` 为 `sina-us-daily+eastmoney-us-daily` 或 `sina-us-daily+tencent-us-daily`。日线补充不推迟新浪原始采集时刻，常规末笔另核报价与独立收盘证据。

## 权益及复权

- 东方财富原始或前复权请求发生网络错误或返回 5xx 时，可在[跳空证据存档](../web/app/lib/usGapArchive.ts)中按精确市场编号、证券、交易日及采集时刻查找当时保存的两份 OHLCV。仅对已有有效权益文件的跳空复核生效，仍逐项核验本轮原始日线。存档价格以 2026-12-28 为基准，按本轮权益文件重算截至基准日的因子，后续除息只改变图表和风险序列。存档不覆盖新跳空。事件缺根、未取得权益文件、基准内因子无法解释八个价格或最新证据冲突时继续待核。通过时在 `#DAY` 记录 `跳空存档时间`（UTC）。存档不提供行情、收盘价、持仓或交易信号。适用样本见[风险贡献](portfolio-risk-contribution.md)。
- 存档从 2026-12-29T05:21:50Z 起可用。9 个跳空日分别是 2026 年 SOXL 11 月 23 日、MUU 6 月 25 日及 11 月 23 日、NBIL 7 月 30 日、8 月 12 日、11 月 12 日及 11 月 23 日、MRNX 8 月 19 日及 12 月 17 日。每个跳空日连同其前一交易日保存原始及前复权各一组，合计 18 对记录。

- [复权解析](../web/app/lib/usCorporateActions.ts)新增只含一条 `1900-01-01`、斜率 1、现金偏移 0 的中性基准格式。同样核对变量中的证券代码、声明总数和字段类型。多段复权仍要求末档为 `1970-01-01`。请求失败与文件异常或冲突分开记录，两者均暂停复权研究，[持仓复核](../web/app/lib/holdingDailyLevels.ts)保留原有拆合证据。
- 有当日事件也须[核对残余跳空](../web/app/lib/usActionReview.ts)。以扣除旧股派现、按新旧股比换算的前收作参考。可比开盘偏离至少 30% 或存在未定价分拆权益时标待核验。缺必要前收时不能计算派息基准。旧 CSV 重读时复查跨日原始价。已知 [HON 的 HONA 分拆](https://investor.honeywell.com/news-releases/news-release-details/honeywell-technologies-launches-independent-pure-play-automation)单列，不能只计同日并股。
- 当前开盘与前一日收盘相差至少 30% 且没有已知当日事件时，需有效权益文件和连续两日证据。东方财富同日不复权和前复权 `fqt=1` 必须股数相同且为正，原始 OHLC 逐项核对，按已知权益计算的同一因子换算后，两日全部八个价格必须与该源声明精度下的前复权价格相符。通过的日期记录 `跳空复核`。缺证、错期、跨越遗漏事件、复权因子或价量不合时保留待核验。不根据跳空或因子差额倒推现金或股数。
- [日期更正表](../web/app/lib/corporateActions.ts)按证券和除息日覆盖同日来源，避免上游随后补录造成重复处理。MUU 2026-12-10 的每份短期资本利得分配按 [OCC 60438 公告](https://infomemo.theocc.com/infomemos?number=60438#page=1)记为 0.49981 美元，股数比例 1。该项只参与理论价格和回报计算，不记实际到账、不改持仓或交易流水。LNOK 继续使用原有 Cboe BZX 更正。

## 2026-12-29 本机核对

使用新浪 `US_MinKService.getDailyK`、`_qfq.js` 和常规延时报价、腾讯 `qt.gtimg.cn` 及东方财富 `push2his.eastmoney.com` 公开响应，通过当前代码请求每只最近 180 个交易日，末日为美东 2026-12-28。下表按返回窗口统计，补充数包括缺失和损坏日。成交额以美元计，成交量为股。公开源可能事后更正，表内数字只对应本次采集。

| 证券 | 日 K 根数 | 历史整日补充 | 跳空复核通过 | 60 日和 120 日风险样例 |
|---|---:|---:|---:|---|
| AXTC | 122 | 22 | 4 | 15:35 常规末笔，收盘待核验 |
| LNOK | 180 | 5 | 0 | 15:59 常规末笔，独立证据不足 |
| MRNX | 180 | 9 | 2 | 纳入 |
| BE | 180 | 0 | 0 | 纳入 |
| NBIL | 180 | 0 | 4 | 纳入 |
| SOXL | 180 | 0 | 1 | 12 月 24 日原始前收 38.84 美元与报价前收 38.77 美元冲突 |
| MUU | 180 | 0 | 2 | 纳入 |
| SNDK | 180 | 0 | 0 | 纳入 |
| ANT | 26 | 0 | 0 | 连续交易日不足 |

为核验纳入条件，使用仅存于进程内的九只各一股样例，将真实公开日线和报价传入 `reviewPortfolioPrices`、`buildPortfolioRisk`。两个窗口均有五只符合条件。Yahoo Finance 在本次环境下返回 403 或超时，未提供额外收盘证明。未读取或改写真实账户，无法据此推定实际 12 只持仓的覆盖率。

个股页另按 1,250 日上限请求了 AXTC、LNOK、MRNX，实际分别返回 122、235、226 根，含 22、28、19 根同日补充。只核验新浪已观测区间内的价格。东方财富单独给出的 LNOK 2026-01-21 早于新浪最早日期，未借此延长历史。

[回归测试](../web/tests/us-history-coverage.test.mjs)固定关键原始字段，搭配隔离的协议样例检查拒绝条件和复权计算。可在 `web/` 执行下列命令，不访问行情上游。

```bash
node --experimental-strip-types --test tests/us-history-coverage.test.mjs tests/us-provider-integrity.test.mjs tests/corporate-actions.test.mjs tests/portfolio-risk.test.mjs
```

## 2026-12-31 新增证据

- [ProShares 分派表](https://www.proshares.com/our-etfs/find-leveraged-and-inverse-etfs?product=Recent+Distributions)披露 SKHU 在 9 月 23 日及 12 月 23 日分别除息 0.045061、0.114311 美元，计划派付日为 9 月 29 日及 12 月 30 日。按证券和日期去重，未证明账户已到账。旧 CSV 缺事件或因子不相符时禁止直接用作连续历史。见[分派测试](../web/tests/skhu-distribution.test.mjs)。
- SKHU 在 11 月 20、23 日的[腾讯普通日线](https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=usSKHU.AM,day,,,50)和[腾讯前复权日线](https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=usSKHU.AM,day,,,50,qfq)分别提供三位 day 与两位 qfqday。两日股数依次为 748,604 和 1,413,089，两份文件的市场后缀、币种和报价字段相符。仅从 2026-12-31 05:44:43 UTC 起可用，按截至 12 月 30 日的已知因子 7.88 / (7.88 − 0.114311) 逐项核验八个价格。
- AXTC 的腾讯复权请求返回普通 day，不能充当前复权记录。[常规盘原始数据](https://api.robinhood.com/marketdata/historicals/AXTC/?interval=day&span=year&bounds=regular)与[拆股调整日线及独立复权收盘](https://stockanalysis.com/etf/axtc/history/)在 11 月 20、23 日的八个价格与两日成交量完全吻合。另核对了[拆股记录](https://api.robinhood.com/instruments/a659ffc3-ec64-42dd-9374-bf3a49bbef8a/splits/)为空、[Cboe 公告](https://www.cboe.com/us/equities/notices/dividends/details/?declaration_dt=2026-12-28&firm_name=Corgi+Strategies%2C+LLC&symbols=AXTC)的 12 月 29 日现金为零及两段新浪权益记录均为中性。至 12 月 29 日的 123 个非插值常规盘收盘价与 Stock Analysis 的调整收盘一致。仅存档 11 月这两根，从 12 月 31 日 05:48 UTC 起有效。限定因子严格等于 1、无期间权益、实际股数一致且无新证据冲突。7 月不使用这组证明，7 月 30 日仍有 2,122 与 2,329 股的分歧。
- 两组都只通过[跳空存档](../web/app/lib/usGapArchive.ts)参与核验。原始价量异常、缺少权益文件或有效新证据冲突时不可借存档消除分歧。来源、原始与复权基准见 CSV 的 `跳空复核`、`跳空存档时间`、`跳空复核基准日`。风险计权另见[独立收盘](us-price-verification.md#风险窗口的独立收盘)。
- 截至美东 12 月 30 日，[ANT](https://www.sec.gov/Archives/edgar/data/2130357/000162828026074937/anthropicpbc-fwppricing.htm)和 [ANTO](https://www.direxion.com/product/daily-anthropic-bull-bear-etfs-anto-antd) 分别只有 28、26 根连贯日线。12 月 1 日至 30 日的 21 根共同收盘可供短期窗口使用。不能补造更早历史。ANT 在 11 月 27 日的新浪和腾讯收盘仍有 91.76、91.88 的差异，未来纳入该日时须复核。

## AXTC 独立风险历史

[风险收盘存档](../web/app/features/portfolio/axtcArchive.ts)覆盖 2026-07-10 至 12-30 的连续 121 个美股交易日，最早使用时间为 2026-12-31 06:38:18 UTC。只在[组合风险](portfolio-risk-contribution.md)中使用窗口内的这一段。保留原始日线、未核验标记、持仓成本和信号，不向图表、日历、评分、训练或回测传递修订。

- [离线复核](../web/scripts/verify-axtc-archive.mjs)按日历校验唯一日期与证券。交叉核对 [Robinhood 常规盘日线](https://api.robinhood.com/marketdata/historicals/AXTC/?interval=day&span=year&bounds=regular)、[Stock Analysis](https://api.stockanalysis.com/api/symbol/e/AXTC/history?range=1Y) 的开高低收、独立调整收盘及[腾讯普通日线](https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=usAXTC.AM,day,,,180)的原始价量。价格按各来源发布精度逐项核对。普通 day 不当作 qfqday。另查拆合记录、零派现公告和中性权益文件。7 月 13、30、31 日三处跳空均有相邻两日的完整交叉核对。
- 7 月 30 日原始 2,122 股，独立三源 2,329 股。10 月 21 日原始收盘 11.74，独立精确收盘 11.2186 美元。[Quiver 历史](https://www.quiverquant.com/stock/AXTC/historical-prices/)可另查按分展示的记录。9 月 18 日排除零量记录，采用两源共同精度 17.44 及 204 股。12 月 30 日排除插值，另有常规盘综合成交 2.03 与同日价量复核。
- [读取时](../web/app/features/portfolio/independentRiskHistory.ts)必须重新核对当前原始 OHLCV、精度、因子、观察时间和独立否决证据。任一字段改变、出现新权益或未解决的新缺口时，该窗口退出独立计算。存档以后的交易日仍要逐日通过常规核验。独立序列按同一复权基准计算收益，不使用原始有争议的成交量计算成交额或 VWAP。见[回归](../web/tests/independent-risk-history.test.mjs)。
