# 数据格式与计算口径

Web 页面通过同域 API 获取数据。历史行情、成交下载和新闻路由成功时返回 UTF-8 CSV。财务、实时行情、全球市场和账户路由返回 JSON，选股支持 JSON 和按行分隔的 NDJSON。遥测、退出等响应另见实现。CSV 路由失败时仍可能返回 JSON 错误，调用端应先检查 HTTP 状态和内容类型。

本页记录接口家族与关键口径，完整字段以链接的 TypeScript 类型、请求规范化函数和路由实现为准。修改契约必须同步解析器、测试及本页，不要把文档当成自动生成的 OpenAPI。

公开 [`GET /api/us-sessions?code=AAPL`](us-session-charts.md) 仅接收单个大写美股代码，返回 `{code,asOf,bars,issues,unavailable?}`。可选的 `unavailable` 是全部适用来源失败且已有完整区间的时段名数组，不含有效空场。旧记录仅在面板内按同场原时点短暂沿用。每场单源，`issues` 中的量差只统计两源共有的时间点。每根含 UTC 起点 `at`、美东日期与时间、时段 `session`、美元开高低收、成交股数、周期分钟和来源。状态码 400 参数错误、499 取消、502 所有来源失败或结果不可用、504 路由超时。已取得合法响应但没有有量区间时允许 200 空数组。不会把起始时标写入常规收盘分钟。

美股接口与 A 股接口相互独立：`/api/us-stock-lookup`、`/api/us-stock-data`、`/api/us-stock-realtime`、`/api/us-stock-news`、`/api/us-stock-financials`。美股行情 CSV 复用现有图表解析字段，并在 `#META` 中明确 `市场=US`、`币种=USD`、`时区=America/New_York`；美股实时源不提供五档或分钟线时返回空数组，不生成模拟盘口。

## 成交对账 CSV

从工作台「持仓 → 成交对账」粘贴或选择 UTF-8 文件。下列为合成样例，原余额 300 股、每股 10 元。表头固定，最多 1000 笔，文件上限 512 KiB。

```csv
成交日期,市场,证券代码,成交编号,方向,成交股数,成交价,成交后股数,成交后成本
2026-12-30,CN,600000,F-01,买入,200,11,500,10.4
2026-12-31,CN,600000,F-02,卖出,100,12,400,10.4
```

按交易所当地日期和实际顺序填写。CN 用六位代码，US 用美股代码，按各自原币填价格及成交后每股成本。成交股数及剩余股数为正整数。支持建仓、加仓及部分减仓。清仓、余额已含成交和无流水的成本修订仍走各自原入口。编号写入 `trades[].executionId`，由 1–80 个英文字母、数字、点、下划线或短横线组成，同证券同日不可重复。与手工流水同日同向同价同量时阻止重复记账。缺少原仓、股数差无法解释、时序或字段错误时拒绝整次预览。

按证券逐只勾选。买入按数量加权，卖出沿用原均价。券商成本不同会单列，确认后以 `balanceChanges` 记录成本调整，不改变现金流。预览不写账户。提交前重读服务器核对账户、修订、活跃持仓及归档。提交只写原持仓键，核对服务器新版本、余额和流水后才提示成功。不改变自选、复盘或 Trade Intel 日志。

## 持仓余额 CSV

余额文件与[逐笔成交](#成交对账-csv)用途不同。已含在余额中的成交请使用原有补录入口，不要再次导入增量。

[导入与导出](../web/app/lib/holdings.ts)只交换活跃持仓余额，归档、交易流水和版本由[账户账本](#持仓导入和选股跟踪)保存。导出为 UTF-8 BOM、CRLF，按证券键排序。空白模板及含美股的余额文件带市场和币种列。平均成本按每股原币填写。名称优先取持仓，其次为同证券自选名称、代码。成本以十进制导出，不强制舍入到分。

| 表头 | 导入约束 |
| --- | --- |
| 股票代码 | 沪深代码按六位文本保存，纯数字不足六位时左补零。`sh600000`、`000001.SZ` 等前后缀须匹配交易所。美股代码转大写，按 `US:<SYMBOL>` 去重。 |
| 股票名称 | 去除首尾空白后 1–40 个字符。 |
| 持股数量 | 正整数股，最多 10¹² 股。 |
| 平均成本价 | 每股原币成本，大于 0 且不超过 10⁹。可带匹配币种的 `¥`、`￥` 或 `$`。 |
| 市场、币种（可选） | 从代码推定 `CN/CNY` 或 `US/USD`。显式市场、币种或价格符号冲突时拒绝该行。 |

手输和 CSV 使用相同的[十进制及数量规则](../web/app/lib/holdingInputs.ts)，价格 1e2 应写作 100。导入最多 200 条非空数据行。数字使用十进制，含千分位逗号须用双引号包裹。必需列缺失、同一字段出现多个同义表头、引号未闭合或位置错误均阻止整份导入。允许部分导入时，重复证券和无效行附原文及起始行号，不能据此清仓。见[持仓格式回归](../web/tests/holding-data-integrity.test.mjs)。

## 历史行情 CSV

`POST /api/local-stock-data` 与 `POST /api/us-stock-data` 均接收 JSON 并返回带 BOM 的 UTF-8 CSV。`days` 为 20–1250 的整数。沪深默认 250，美股默认 180。输入错误返回 400，无法取得可用行情返回 502，错误响应为 JSON 且不缓存。

- [沪深请求](../web/app/lib/remoteMarket.ts)传 `{ code, days?, kind? }`，默认 `stock`。股票和场内基金使用[沪深证券代码校验](../web/app/lib/cnMarketValidation.ts)，不接受北交所代码或 `399` 开头的指数。指数显式传 `kind: "index"`，`000` 开头走上海、`399` 开头走深圳。旧基准链接 `000001.SZ` 在指数模式下仍指上证指数，股票模式下指深圳个股。
- [美股请求](../web/app/lib/usStockMarket.ts)传 `{ code, days? }`，按美东交易日截取。常规开盘前排除当天日 K。上游声明的证券不匹配或同日有效记录互相矛盾时拒绝该批。

### 文件结构

1. 沪深文件首行 `#META` 含股票代码、名称、价格口径、数据级别、时间精度、成交金额口径、数据来源和 UTC ISO 采集时间。因子列表非空时另附 `复权因子起日`，记录上游最早一条因子的生效日期。空列表仍可展示日 K，不作为分钟回放的连续权益证据。两市均以日 K 正文读完时计时，等待名称、股本或权益资料不推进日 K 采集时间。
2. 每个交易日一行 `#DAY`：交易日期和当日前复权因子；最新交易日若取得同日流通 A 股本，会一并写入。若腾讯股本观察日是上海当天且早于日 K 源发布当日数据的时间，可多一行当日 `#DAY`。该行只提供同日股本和因子，不生成 OHLC，不推进数据截止或日 K 定稿。
3. 一行表头。
4. 每个交易日由开、高、低、收四个价格点合成的日 K 代理记录。

[行情解析器](../web/app/lib/market.ts)拒绝重复的非空列名、同日重复的 `#DAY`、同一记录内互相冲突的证券、市场、币种、交易日、因子、股本、价格与金额口径、数据级别或采集时间字段。价格和因子允许十进制与科学计数法。成交量须为非负安全整数股，流通股本须为正安全整数股。缺失或无效的可选因子和股本不充当零值。

### 主要字段

| 字段 | 说明 |
| --- | --- |
| `交易日期` | `YYYY-MM-DD` |
| `成交时间` | 用于映射 OHLC 的合成时间点，不代表真实逐笔发生时间 |
| `数据序号` | 文件内单日顺序 |
| `股票代码`、`股票名称` | 标的身份 |
| `原始成交价格(元)` | 上游日 K 返回的未复权价格 |
| `前复权成交价格(元)` | `原始成交价格 ÷ 当日前复权因子` |
| `成交量(股)` | 日成交量在四个合成点之间分配后的代理值 |
| `成交金额估算(元)` | `原始成交价格 × 代理成交量` |
| `数据级别` | 固定标记为 HTTPS 日 K 聚合行情 |

这些合成点只用于构建 K 线和研究指标，不能还原盘中路径或资金流。[解析器](../web/app/lib/market.ts)校验日历日期、时分秒、价格和非负成交量。明确的零量与空值分开。日 K 合成记录的关键字段无效时拒绝解析，普通分笔坏行计入 `skipped`。金额缺失或无效时按原始价乘股数估算，在 `amountBasis` 披露估算行数。持仓读取日 K 还要求同证券同日有四个不同的时刻。见[行情 CSV 回归](../web/tests/market-csv-integrity.test.mjs)。

换手率不是该 CSV 的独立列。[market.ts](../web/app/lib/market.ts) 聚合时，用 `#DAY` 的同日流通 A 股本计算 `turnoverPct = 成交量(股) ÷ 流通A股本(股) × 100`；缺少股本时为 `null`，不用当前股本反推全部历史。

### 美股日 K 和权益事件

使用历史跳空存档时，`#DAY` 另记 `跳空复核基准日`。基准日限定存档比价的复权单位，图表和风险序列仍按本轮全部已核实事件折算。

`POST /api/us-stock-data` 在兼容原始 `成交价格(元)` 列的同时提供 `原始成交价格(元)`、`前复权成交价格(元)`，币种以 `#META` 的 USD 为准。原始 OHLC 用于核对收盘，图表按日因子折算。旧版「新浪美股日K」两列相同的文件仍可读。

[日线读取](../web/app/lib/usStockMarket.ts)按美东采集时刻排除尚未开盘的当日及未来日期。CSV 按最近 `days` 个已观测日期检查无效 OHLC、成交量或无法按指定精度表示的金额等异常，损坏日也计入窗口。仅末根之前的异常日、窗口内部缺日或有发行人异价证据的历史日，可按[历史补证规则](us-history-coverage.md)取同证券、同日期的完整东方财富或腾讯不复权日 K。损坏日无法补证时仍返回 502 并标出最近异常日。普通缺日没有实源时保留缺口。缺成交额仍适用下述估算规则。

新文件另有以下证据。

- `#META` 的 `复权源`、`价格口径` 分别说明数据来源和行情可比性。源未取得时不能推断期间没有权益事件。
- `#META` 的 `权益核对` 记录源文件状态、日线范围和待核摘要。`#DAY` 可带 `权益待核原因` 与 `成交金额越界=1`。越界与估算独立，保留原金额。只有已核验股比参与[日线折量](bs-strategy-research.md)。
- 有历史日线补证时，`#META` 的 `数据来源` 记录补充来源和数量，相应 `#DAY` 带 `日线来源=东方财富不复权日K` 或 `日线来源=腾讯不复权日K`。更正既有历史收盘时，`历史收盘补证` 的转义 JSON 记录 `original` 原始日线、`issuer` 发行人市场价、披露量、观察时间与链接、补充源 `provider` 和 UTC 取得时刻 `fetchedAt`。大幅跳空两侧各一根的原始和前复权 OHLC 通过已知因子核对后，`#DAY` 附 `跳空复核`，使用成对存档时另附 `跳空存档时间`（UTC），`复权源` 附通过的日期数。未通过的跳空仍附 `权益待核验=1`。
- `#META` 的 `采集时间` 为美东当地 `YYYY-MM-DD HH:mm:ss`，`数据截止` 为末根日 K 日期。随附官方或公开收盘记录时，另列同格式的 `收盘证据采集时间`。该时刻须介于日 K 采集与本机接收之间，旧文件缺此字段时按日 K 采集时间核对。附加证据不能将盘中取得的日 K 变为已定稿。见[收盘证据读取](../web/app/lib/holdingDailyLevels.ts)。
- `成交金额口径` 以「上游日成交额按合成量拆分」开头时，按开、低、高、收四点分配整股与美元金额，合计保留日量及精确至 0.0001 美元的日额。提前收盘日末点为美东 13:00。缺有效成交额且有量时用原始收盘价乘日量，并在 `#DAY` 写 `成交金额估算=1`，解析为 `DailyContext.amountEstimated: true`。新口径的复权金额按拆分金额除以当日因子计算，旧文件沿用合成点前复权价乘股数。不能据旧文件缺标记断言金额来自上游。
- 可选 `#META` 字段 `官方收盘记录=` 后跟 JSON 数组，按 CSV 规则转义。服务端 `US_OFFICIAL_CLOSES` 和可选 HTTPS 接口 `US_OFFICIAL_CLOSE_URL` 返回值使用同一数组格式，合并后执行下述去重。每项含 `code`（证券代码）、`date`（美东交易日 YYYY-MM-DD）、`venue`（上市交易所）、`price`（正数，不复权美元，最多四位小数）、`publishedAt`（UTC，YYYY-MM-DDTHH:mm:ssZ）和 `reference`（公开出处或公告号，1–160 字符）。发布须在该交易日收盘至采集之间。只输出对应代码和本次日 K 覆盖日期的有效记录。同日多条有效记录全部弃用。更正时替换原记录。
- 可选 `#META` 字段 `公开收盘记录=` 是一个经 CSV 转义的 JSON 对象。包含 `provider`（Yahoo Finance）、`code`、美东 `date` 和常规末笔 `time`、不复权美元 `open/high/low/price`、正整数股数 `volume`、UTC ISO `fetchedAt` 和美东 `observedAt`。读取时由 UTC 采集时间还原美东时刻，同日、同证券校验，单独存为 `publicClose`，不能写入官方记录数组。
- 可选 `#META` 的 `收盘交叉补证` 为转义 JSON，存入 `supplementaryClose`。包含 `provider`、`code`、交易日 `date`、美元原始价 `open/high/low/price`、股数 `volume`、腾讯更新时刻 `updatedAt`（美东）、UTC 取得时刻 `fetchedAt` 和美东观察时刻 `observedAt`。更新时刻须在同日收盘到采集之间，成交时间仍取原始常规报价。仅用于[提前一分钟的末笔核验](us-price-verification.md#历史前收与常规末笔的补证)。
- [记录校验](../web/app/lib/usCloseEvidence.ts)接受 NYSE、NYSE Arca、NYSE American、Nasdaq、Cboe BZX。部署方须先核实证券上市地、原文和发布时刻。程序校验格式和已登记的上市交易所，无法验证原文真伪。字段会随行情下发，禁止填入凭据或私有链接。
- 可选 `#DAY` 字段 `原始OHLC小数位=2/2/2/2` 按开、高、低、收记录各字段的比对精度，顺序独立于四条合成价格行。只有新浪原始字符串明确保留 2 或 3 位小数，或东方财富补充行与源声明的小数位一致、腾讯补充行明确提供三位时采用对应精度，其余字段、无效标记及旧文件按 4 位核对。仅对有原始价格列的新浪美股日 K 启用。不能从 CSV 补零、数值大小或前复权展示值推断精度。
- 常规报价与交易所价按美元四位小数核对。与低精度原始日 K 比较时，低于 1 美元的收盘价按该字段精度四舍五入，恰好半个单位向上舍入。开高低各容许半个末位单位，含边界。持仓保留常规报价原值，日 K 保留原始值。末分钟另核，不参与上述舍入。
- 有行情的 `#DAY` 含 `交易日期`、`前复权因子`。事件日附 `旧股派现`、`新旧股比` 和 `权益来源`，无法解释的跳空等情况附 `权益待核验=1`。窗口开始前的拆合股和末根之后已生效的事件可单独写入无价格、无因子的 `#DAY`，供核对旧持仓股数基准。开盘前不提前使用当日事件。缺事件日日 K 时，按原始前收和该事件折算关键位，暂停依赖完整复权序列的日线分析。解析结果见 [DailyContext](../web/app/lib/market.ts)。
- 令原始前收为 P、现价为 Q、每旧股现金为 C、每旧股换得股数为 R。原始涨跌为 Q/P − 1，除权参考价为 (P − C)/R，复权涨跌为 Q/参考价 − 1，税前理论总回报为 (Q×R + C)/P − 1。事件仅累乘到事件前各日的因子，乘数为 P/参考价。已调整的报价昨收不得再次扣现，详见 [权益核验](../web/app/lib/corporateActions.ts)。

## 单日成交明细 CSV

[`POST /api/local-stock-trades`](../web/app/api/local-stock-trades/route.ts) 接收 `{ code, date, name?, previousClose? }`，正文最多 2048 字节。`date` 为当前快照的北京时间交易日，须与有效时间线一致。时间线不可用时需同日快照与带日期的分批源。错日或无法确认日期返回 502，不能以请求日期替上游补日期。成功响应为带 BOM 的 UTF-8 CSV，附件名为 `<code>-<date>-level1-trades.csv`，不缓存。

[生成器](../web/app/lib/dailyTrades.ts)先写 `#META`，再按交易日期、成交时间、数据序号、股票代码、股票名称、成交价格（元）、价格变动（元）、涨跌幅（%）、成交量（手）、成交量（股）、成交笔数、成交金额（元）、性质、原始性质代码、交易时段、数据级别输出。1 手折 100 股。价格和变动保留三位小数，金额两位。变动优先使用来源字段，否则与前一条比较，首条优先对比昨收。缺昨收时涨跌幅留空。

东财和腾讯都提供 L1 聚合切片。东财排除零笔快照，提供切片成交笔数，金额按价格乘股数估算。腾讯约 3 秒一片，沿用上游金额，笔数留空。数据序号表示文件内顺序，原始分页连续性另核对。收盘后有元级快照时优先取腾讯。见[核验流程](quote-trade-verification.md#怎样核对成交明细)。

`#META` 记录来源、粒度、成交笔数和金额口径、末条时间、采集时间，新增核验源、序号核验、核验说明与净差口径（暂停、仅观察、常规段金额相符）。常规段和盘后段分别记录状态、条数、合计、快照、差额和容差，取数前后分别保留北京时间、UTC 采集时间、日额和盘后额。金额以元计，缺失留空。暂停时各窗口净差均为空。回读校验各段与原始行，带核验字段的文件仅在两段均相符时允许按完整行情导入。兼容缺少核验字段的旧 CSV，未授予核验状态。

带核验字段的明细按北京时间核对末条成交和快照，UTC 采集时间不得早于对应事件，取数前后顺序不能倒退，文件采集不得早于快照采集或晚于读取时间。仅当 `成交金额口径=成交价×成交量估算` 时按导出价和股数逐条复核至分。时序或估算冲突时保留原始行并暂停净差。个股刷新失败后导出的文件写入 `快照状态=过期`、`过期原因` 和 `净差口径=暂停`，不改原采集时间、快照或成交行。

取数后快照时刻早于取数前时，剩余预算允许才重取一次结束快照。`#META` 保留 `首次倒退`、`倒退重试` 各自的时刻、采集时间与累计值，以及 `倒退重试结果`。读取时复核是否同日对齐，未恢复则暂停净差。

[切片资金统计](../web/app/lib/levelOneFlow.ts)复用下载文件的 16 列和 `#META` 交易时段口径。按全量、单条 ≥300 万元、单条 ≥500 万元分别统计，三组有重叠。连续竞价中 `2/B` 为主动买、`1/S` 为主动卖，其他方向及非连续竞价记录计入未知。净差为已分类买额减卖额，未取得已分类金额时留空。覆盖率以已分类金额占总额的比例计算。累计含所有时段，最近 5/15 自然分钟以最后一条常规记录为右端点，左开右闭，与紧邻等长前窗比较。分段趋势按上午、下午分别起算。

研究接口以 `thresholds.additive=false` 标记累计档，`totals`、`windows` 和 `trend` 中的 300 万档已含 500 万档。`exclusiveTotals` 另按单条金额划分为低于 300 万元、300 万至不足 500 万元、至少 500 万元三个互斥档，`upperExclusive=null` 表示无上限。倒退重试证据见 `audit.clockRetry`。

[成交透视](trade-pivot.md)只接收与当前 16 列表头一致的明细。缺核验的旧文件只能核对切片。文件内用序号区分同秒记录，跨文件按代码、交易日整份替换。透视金额分档使用互斥区间，界限为 50、100、300、500 万元。当前选择的净差按所有文件中最保守的状态处理。

## 新闻 CSV

两市最新资讯的 `limit` 限制匹配后的返回条数。东方财富请求固定为一页 100 条候选。新浪 `ctime` 只认正安全整数秒或对应十进制数字串，非法值按时间未知处理。[沪深历史截止日](data-sources.md#沪深新闻与公告)不能通过最新资讯补齐。

`POST /api/local-stock-news` 与 `POST /api/us-stock-news` 均接收 `{ code, limit? }`。`limit` 为 1–100 的整数，默认 30。两市先筛选相关报道、排除未来发布及去重，再按发布时间降序截取。沪深采用北京时间，美股采用美东时间。发布时间为 `YYYY-MM-DD HH:mm:ss`，有非零毫秒时保留 `.SSS`，未知留空、排序靠后。采集时间独立记录。

[沪深新闻](../web/app/lib/remoteNews.ts)成功时用 `X-TickLens-Source` 标明 `sina-news-search` 或 `eastmoney-stock-news`。两源均未取得有效结果时返回 502 和 `Cache-Control: no-store`。至少一路检索成功、均无可用匹配时仍可返回只有表头的 CSV。美股响应使用 `X-TrendSight-Market: US`，具体检索入口见每行。

| 字段组 | 字段 |
| --- | --- |
| 标的 | 股票代码、股票名称 |
| 来源 | 检索入口、频道、媒体来源、原文链接 |
| 时间 | 发布时间、采集时间 |
| 相关性 | 相关性得分 |
| 情绪 | 情绪倾向、情绪得分、正向词、负向词 |
| 内容 | 新闻标题、新闻摘要 |

来自网页的文本会防护常见电子表格公式注入前缀。情绪来自本地关键词规则，沪深会排除紧邻明确否定词的短语，仍无法可靠理解反讽、跨句否定和长期影响。

[解析器](../web/app/lib/news.ts)的 `parseNewsCsv(content, expectedCode?)` 保留单参数多证券读取。指定证券时，重复列、有效记录错票或非空数据行全部被丢弃均报错。提供得分列时，相关性须在 [0, 1]、情绪分在 [−1, 1]，正负倾向须与分数符号一致。部分坏行计入 `skipped`。见[新闻与公告回归](../web/tests/news-source-integrity.test.mjs)。

归并项保留 `NewsItem.reports` 原报道和 `sources` 来源明细。`duplicateCount` 包含代表稿。`summary.total`、各类情绪数量和平均情绪分按归并项计算，`latestAt` 取全部有效报道中最新的发布时间。预测按 `cutoffTime` 对原报道筛选后再归并，同日缺时刻的报道不得进入历史切片。

[事件列表](../web/app/lib/newsEvents.ts)按证券及可核对的事项标识归并，缺少标识时按清除追踪参数的原文 URL 归并。同一高管离任可跨日报道，动作日用于识别事件，展示和研究仍保留实际发布时间。来源按原文 URL 和阶段去重，只有日期时不补零点。后续进展不借用较早原文的披露时间。

## JSON 接口

### 请求正文与参数

[请求读取器](../web/app/lib/requestBody.ts)对原始正文逐块计字节。缺少或错误的 `Content-Length` 不能绕过限制。输入按严格 UTF-8 解码，损坏的 JSON 不进入账户写入。普通正文读取限时 10 秒，账户数据写入限时 30 秒。下表是请求上限，上游下载另有独立限制。

| 路由 | 正文上限 | 处理方式 |
| --- | --- | --- |
| 个股 11 个 POST | `realtime-market`、`local-stock-trades` 各 2 KiB，其余各 4 KiB | 拒绝非法格式或超限请求，GET 返回 405 且 `Allow: POST` |
| 读取正文的认证操作 | 8 KiB | 登录、注册、资料和密码操作共用认证读取器 |
| `account-data` PUT | 单个解码后的值 2 MiB，信封 4 KiB | 另限传输总量为 6 × 2 MiB + 4 KiB，超限 413 |
| `research-state` PUT、`holding-signals` POST | 分别为 96 KiB、512 KiB | 分开验证业务结构和会话 |
| `telemetry` POST | 2 KiB | 丢弃无效事件，204 不能用来判断上报内容是否获接纳 |

- 个股请求的代码、名称、日期和数值参数拒绝对象、数组和布尔值。`multiple`、`includeMinuteFallback` 出现时必须是布尔值。提供 `market` 或 `currency` 时必须与路由的 CN/CNY、US/USD 一致。各路由继续验证实际的格式、交易所和数值范围。
- `account-data`、`holding-announcements`、`holding-turnover`、`stock-disclosures`、`holding-signals` 和 `screener` 拒绝同名重复查询参数。信号时间线的 `before`、`version` 成对提供且非空，分别最多 100 和 80 个字符。概览不混用筛选条件，标记已读不同时附带 `observations`。版本过期需重新读取。
- 浏览器按 UTF-8 分块读取选股流，累计上限 12 MiB。检查进度结构、终态、市场和诊断计数。`analyzedCount` 等于候选数，和 `failedHistoryCount` 相加等于 `prefilterCount`。已完成的分页数和已评分的证券数分别展示。历史不足、价格口径待核验和请求失败分列，不能重叠计数。
- `X-TrendSight-Snapshot: shared` 在沪深公司财报接口允许复用同一 Worker 内的短期结果。响应仍是 `no-store`，仍返回原 `fetchedAt`。完整条件和刷新行为见[数据来源](data-sources.md#财报复用与估值时点)。

以下方法指有效业务方法；股票检索及数据路由还显式拒绝不支持的 GET。是否允许访客由 [accessPolicy.ts](../web/app/lib/accessPolicy.ts) 与 [middleware.ts](../web/middleware.ts) 统一判断，账户类 handler 还会验证会话。

| 接口 | 方法 | 契约/实现入口 | 访问边界 |
| --- | --- | --- | --- |
| `/api/local-stock-lookup`、`/api/us-stock-lookup` | POST | `{ query }` → 证券身份，`{ query, multiple: true }` → 同市场候选数组；[stockLookup.ts](../web/app/lib/stockLookup.ts)、[usStockLookup.ts](../web/app/lib/usStockLookup.ts) | 访客可用 |
| `/api/local-stock-financials`、`/api/us-stock-financials` | POST | 报告期指标、估值和报表见 [financials.ts](../web/app/lib/financials.ts)、[usStockFinancials.ts](../web/app/lib/usStockFinancials.ts)。已登记美股 ETF 返回[基金资料](#美股-etf-财务) | 访客可用 |
| `/api/realtime-market`、`/api/us-stock-realtime` | POST | `{ code }` → [实时快照](#实时快照与分钟行情)，沪深另支持 `includeMinuteFallback: true` | 访客可用 |
| `/api/screener?market=CN\|US` | GET | [ScreenerFeed](../web/app/lib/screenerTypes.ts)，规范化见 [screenerData.ts](../web/app/lib/screenerData.ts) | 需要账户 |
| `/api/global-indexes` | GET | [全球指数与历史数据](#全球指数与历史数据)支持按 `history` 单取美股指数日线。默认快照含 `quotes`、`usQuotes`、`fearGauges`、`shanghaiHistory`、`source`、`fetchedAt` 和可选 `historyIssues` | 需要账户 |
| `/api/auth/register`、`/api/auth/login`、`/api/auth/logout`、`/api/auth/password` | POST | [authServer.ts](../web/app/lib/authServer.ts) | 中间件放行 auth 路由，handler 按操作校验身份/同源/限流 |
| `/api/auth/me`；`/api/auth/profile` | GET；PATCH | 会话用户；资料修改；[authServer.ts](../web/app/lib/authServer.ts) | 由 handler 判断会话 |
| `/api/account-data` | GET、PUT | [route.ts](../web/app/api/account-data/route.ts)、[AccountDataWrite](../web/app/lib/accountData.ts) | 会话用户隔离，PUT 同源检查 |
| `/api/holding-signals` | GET、POST | [持仓信号路由](../web/app/api/holding-signals/route.ts)、[请求与响应类型](../web/app/lib/holdingSignalTimeline.ts) | 会话用户隔离，POST 同源检查 |
| `/api/holding-turnover`、`/api/holding-announcements`、`/api/stock-disclosures` | GET | [持仓辅助数据](#持仓辅助数据) | 需要账户 |
| `/api/research-state` | GET、PUT | [旧研究状态接口](../web/app/api/research-state/route.ts) | 会话用户隔离；不是新个人数据存储入口 |
| `/api/telemetry` | POST | `{ event, durationMs? }`；[白名单与聚合](../web/app/api/telemetry/route.ts) | 访客可用；仅白名单事件进入每日聚合，内部处理成败均返回 204 |

股票数据接口通常对输入错误返回 400，上游失败返回 502；检索无匹配可能返回 404。不要将所有路由的错误码/限制泛化为同一个值，具体以路由为准。CSV 请求的规范化也分别位于 `remoteMarket.ts`、`usStockMarket.ts`、`remoteNews.ts`、`usStockNews.ts` 和 `dailyTrades.ts`。

认证限流响应为 `429`，JSON 包含 `{ error, code: "RATE_LIMITED", retryAfterSeconds }`，并附 `Retry-After` 秒数。客户端明确显示安全限流与等待时间；登录凭据错误仍为 `401`，不会被解释为已登录会话失效。

两个检索接口的 `query` 去除首尾空白后限 1–40 个字符。单条无匹配返回 404，多候选每市场最多 10 项，可返回空数组。沪深返回 `code/name`，六位代码必须精确匹配。美股另有 `market/currency`，多候选可带 `exchange`。交易所目录不可用时保留未核验状态。像代码的美股查询只接受同代码或完整名称匹配，不能取相近代码的名称。行情内部补名失败时可沿用本证券代码。见[美股源回归](../web/tests/us-provider-integrity.test.mjs)。

### 选股与分批评分

普通 JSON 响应如果在 HTTP 共享缓存的 360 秒窗口内可能跨越沪深当地日期、交易时段或美股评分日，则返回 `Cache-Control: no-store`。[时段边界](../web/app/lib/screenerSession.ts)同时约束实例内快照和故障回退。两市列表排除非整数股数，美股列表有明确高低价时还检查区间与现价是否一致。

美股按[已结束的常规交易日](../web/app/lib/screenerSession.ts)确定日 K 上限，`tradeDate` 仍取实际基准或样本末日，落后时 `quoteStatus` 提示差异。补评锁定原轮次，新轮与缓存不得跨越收盘切点。有效池数量在明细可核对时按已评、待评、失败、样本或口径不足分列。

`ScreenerFeed.diagnostics` 包含 `requestedPageCount`、`failedPageCount`、`incomplete`、`warnings: string[]` 和候选历史失败数 `failedHistoryCount`。分页齐全仍可能有无效或重复证券，覆盖不足时按已读样本解释广度与成交额。零候选与数据不完整是两个不同状态。部分或旧快照响应使用 `Cache-Control: no-store`。选股整体超时返回 `504 / SCREENER_TIMEOUT`，客户端取消返回 `499 / REQUEST_ABORTED`，其他上游失败仍为 `502 / UPSTREAM_UNAVAILABLE`，错误响应均不缓存。

选股页面另发 `Accept: application/x-ndjson`。每行一个 JSON 对象，`{ progress: { stage, completed?, total? } }` 之后以 `{ result }` 或 `{ error, code }` 结束。缓存命中可直接给结果，已开流后不能只凭 HTTP 200 判断成功，缺终态按失败处理。补充批次经 `X-TrendSight-Sample` 指定逗号分隔的唯一代码，A 股最多 36 个、美股最多 32 个，非法名单返回 400。流式响应不缓存，普通 JSON 仍按上段状态码处理。

沪深与美股同轮的 `strategySamples` 依策略、证券、日期汇总。缺失、重复、未评分证券或非法收益值会使累计证据不可用。

A 股和美股 NDJSON 主批均发 `X-TrendSight-Round: new`，可用的轮次在 `diagnostics.round` 中返回。补评发送 `X-TrendSight-Round: <token>` 和 `X-TrendSight-Sample`，复用本轮列表及市场背景，不重新采集报价页。A 股允许补评预筛以外的有效报价，美股限通过扩展门槛的证券。仅在请求代码、完成和排除明细、轮次、市场、模型、采集时间和覆盖均一致时合榜。美股还须同一评分日和扩展池数量。两市的个股日 K 和基准都截到本轮开始时已结束的交易日。去重后的数量少于来源目标时提示覆盖不足，完整分页不等于证券完整。无法保存轮次时 `diagnostics.roundUnavailable` 标示只读。两种令牌均从浏览器公开快照剔除。`plan.reference` 标记日 K 参考区间起止、根数、高点及本轮报价高点。

`round` 沿用下述断点字段，另有可选的 `snapshotKind` 和 `freshUntil`。评分截止用 `expiresAt`，报价版本失效用 `freshUntil ?? expiresAt`，均从首次扫描起算。默认 5 分钟。A 股在原期限内保存全部报价页且有效报价数达到目标数的 80% 后，符合条件的轮次可补评至首次扫描后 2 小时或北京时间次日零点，以较早者为准。

- `versioned` 为盘中版本。报价仍在 5 分钟失效，随后可继续按原版本评分和回看，不能交叉验证或留存。评分剔除采集日及之后的日 K。
- `post-close` 为[固定盘后报价](data-sources.md#选股与跨市场报价)。这项标记只说明快照采集条件，逐股日 K 定稿与盘中候选核验仍需独立证据。休市或开盘前取得上一交易日收盘快照时，须有同日参考数据、收盘时点报价且没有相悖的显式日期，结果仅供回看。

主批的 `progress.checkpoint` 和可恢复的部分结果 `diagnostics.checkpoint` 可带 `{ token, startedAt, expiresAt, completedPages, totalPages }`。成功保存页数与已结束任务数分别计数。使用请求头 `X-TrendSight-Resume: <token>` 补缺页并重评候选日 K，限同会话、市场和当地日期，从首次扫描开始最多 5 分钟，延长评分期不延长补页期限。流式补充批不能同时携带 X-TrendSight-Resume，组合非法时返回 400。失效时返回 `SCREENER_CHECKPOINT_EXPIRED`，普通 JSON 为 410，已开流时读错误终态。续扫的 `diagnostics.resumedFrom` 为原批开始时刻，跨时点结果禁止按最新榜单留存。

`diagnostics.sampling` 分列单批上限、送评分组、未入选原因和代码、日 K 过短、读取失败和价格口径存疑的代码（`basisExcluded`）、八维研究超时标志。普通错误回退时 `diagnostics.failedStage` 标记失败阶段。进度数包含失败的已结束任务，`analyzedCount` 才是评分完成数。不带本轮令牌的补充批次独立排名，详情见 [screenerScan.ts](../web/app/lib/screenerScan.ts)。

候选可带 `riskEvidence: { raw, penalty, factors }`，三项分别为压缩前风险分、机会分扣减和风险贡献。沪深候选的 `limitStatus` 含池日期和状态 `sealed`、`below-limit`、`not-listed` 或 `unknown`。缺失、错日或不完整的涨停池不能证明未列入的证券没有涨停。未知交易所、行情时间和缺失的基准分别保留未知。见[选股数据回归](../web/tests/screener-source-integrity.test.mjs)。

`return20` 为评分价相对评估日前第 20 根收价的涨跌幅，`benchmarkReturn20` 为基准 20 日涨跌幅，单位均为百分数。`relativeStrength20` 为两者之差，单位为百分点。缺样时对应值为 `null`。相对强弱要求个股与基准同窗 21 根、报价日与末日对齐。`audit.benchmarkWindow` 记录 `from/to`，旧快照缺同窗证据时不将占位零当作实测值。交叉验证另用同窗日 K 收价。

### 实时快照与分钟行情

共享报价的 `volume` 必须是非负安全整数股，零量不能对应正成交额。沪深主源缺量或缺额时进入备用报价流程。同一时分若既列入 `noTradeMinutes` 又有正成交量，本批分钟失效，独立校验通过的报价仍可用。见[数据异常回归](../web/tests/data-reliability.test.mjs)。

可选 [`crossCheck`](../web/app/lib/quoteCrossCheck.ts) 含 `status/detail/primary/secondary?`。状态为 `matched/conflict/incomparable/unavailable`。各源各自记录代码、来源、交易日、时钟、采集时刻和可用量价，`volumeStep/amountStep` 为换算至股、原币后的精度。日 K 来源没有报价时刻时留空。可比报价冲突会阻断计价与信号。盯盘快照 `evidence.crossCheck` 与 `quoteKind` 兼容已有记录，详见[争议处理](quote-trade-verification.md#冲突解除)。

两市的 `date/time` 表示交易所当地报价时点，`fetchedAt` 和 `minuteFetchedAt` 分别为报价、分钟的 UTC ISO 采集时间。各自按响应完成时计时。价格与 `change` 为每股原币，`changePct` 为百分数，`volume` 按股，`amount` 按人民币元或美元。五档 `bids/asks` 按 `level` 标识原始档位，缺档不可按数组位置推断。美股无盘口时返回空数组。

[美股常规盘](../web/app/lib/usStockRealtime.ts)延时报价带 `quoteKind: "delayed"`，来源时点无法核实时保留空日期和时间。缺失开高低的零占位不能用于 OHLC 核验。日 K 备用价带 `"daily-close"` 或 `"daily-bar"`，只提供交易日，昨收须来自紧邻的上一交易日。从该前一交易日起，只要已观测的日线存在价量异常便拒绝备用价，不能用两个更早的交易日掩盖最新坏行。更早的价量异常不单独阻断这一对价格。`amountEstimated: true` 标记按常规报价或日 K 原始收价乘股数估算的金额。`usExtended` 可携带最新一条扩展时段的 `date/time/session/price/volumeVerified`，不覆盖常规盘。`minuteCandles` 仅含同报价日的常规盘分钟，按美东分钟末标识。无分钟时返回空数组。

[沪深实时响应](../web/app/lib/realtimeMarket.ts)可带 `minuteStatus` 和 `minuteSource`。当报价可用时，`error` 表示分钟读取失败，`empty` 表示本次无对应报价日的分钟条目，`ready` 表示已取得条目。同次请求可独立换用另一来源的整段同日分钟。若请求指定 `includeMinuteFallback: true` 且只有当日分钟可用，响应带 `quoteUnavailable: true` 和 `X-TickLens-Source: realtime-minute-only`，`fetchedAt` 为分钟采集时间，不含报价或盘口。

持仓的日 K 定稿由日 K 采集时点和独立收盘报价核验。沪深报价时刻晚于 15:00 时，仅在同一响应有可核对的 `minuteFetchedAt`、`minuteStatus=ready` 及同价有量的 15:00 尾根时允许核验。在日 K 图注明 15:00 收盘，报价展示实际时刻。

沪深 `minuteCandles[].time` 表示北京时间的分钟末。14:57 栏覆盖 14:56–14:57，14:57:00 的 L1 切片按实际时刻另判。竞价汇总只取 14:58、14:59、15:00 标签中实际有量的记录，不补缺失栏。

接口的 `ready` 不保证分钟连续。美股可另有 `noTradeMinutes: string[]`，按同日美东常规盘分钟末 `HH:mm` 列出来源明确返回量、额均为零的时段。单源同刻有有效成交时以有量 K 为准。只有零成交记录时也可返回 `ready` 和空的 `minuteCandles`。缺行、空字段和无效数据不能据此判为零成交。客户端以 09:31 到本次观测截止的常规盘分钟数减去有量和明确零成交数得到未知数，截止不超过采集时刻和当日收盘。不得用留存曲线或扩展时段报价补齐。

美股双源曲线在 `minuteSource` 注明仅供查看。`minuteSupplement` 列出主源采集时间 `primaryFetchedAt`、备用源名称 `source` 和采集时间 `fetchedAt`，以及实际补入的有量分钟 `traded` 和零成交分钟 `noTrade`，两个数组均使用美东分钟末 `HH:mm`。`minuteFetchedAt` 取补缺完成时的备用源采集时间。主源仍有缺口且未能补入时，`minuteBackupNote` 可说明上游未取得、异价、无同刻成交等原因。详见[分钟来源和限制](data-sources.md#美股价格权益与时段)。

[分钟检查](../web/app/lib/minuteQuality.ts)区分 `error`、`empty`、`gap`、`no-trade`、`supplemented`、`regressed`、`delayed`。双源或[归档补缺](../web/app/lib/usMinuteArchive.ts)即使覆盖完整也仅供查看，标记 `supplemented`。有量 K 之间仅有明确零成交时段时标记 `no-trade`，另有缺行则标记 `gap`。两者均暂停分钟判断。`regressed` 指末根或采集时刻倒退，`delayed` 指比同次报价落后超过两个交易分钟或收盘报价已到仍缺尾根。沿用曲线时保留原 `minuteFetchedAt`，报价和分钟共同可见的 `observedAt` 取两者采集时间的较晚值。

[共享行情](../web/app/lib/realtimeFeed.ts)先核对证券、声明的市场、报价日与采集时钟。采集时刻须为带 `Z` 或 `±HH:mm` 的 ISO 日期时间字符串，精确到秒，可带小数秒。缺省 `minuteFetchedAt` 时兼容使用 `fetchedAt` 过滤分钟，显式空串、空值或数组一律视为损坏。

- `minuteCandles` 须为数组。按分钟采集时刻排除未来行，价量异常、重复或倒序会使该批分钟失效。两市可带 `noTradeMinutes`，元素为交易所当地已结束的分钟末 `HH:mm`，不得重复或超前。沪深仅接受上午 09:31–11:30 和下午 13:01–15:00。腾讯累计量额未变可解释缺口，保留 `minuteBackupNote` 和实际 K 线，分钟判断仍为 `gap`。
- 美股双源补缺限常规盘。主源采集时刻不得晚于备用源，后者须与本次分钟采集时间一致。`traded` 和 `noTrade` 分别只能包含本轮已有的有量分钟和零成交分钟。
- 分钟字段损坏时，共享行情将本轮分钟标记为 `error`，保留独立有效的报价。以报价 `fetchedAt` 记录失败，丢弃本轮不可信的 `minuteFetchedAt`，避免阻断后续恢复。沿用的同日曲线只供查看，跨日清除。仅有分钟且校验失败时整次读取失败。见[网络与缓存回归](../web/tests/network-integrity.test.mjs)和[异常恢复回归](../web/tests/realtime-resilience.test.mjs)。

### 全球指数与历史数据

海外简版现货源的 `time` 可保留 `Z` 或明确的 `±HH:mm` 后缀。存在有效偏移时按唯一源时刻判断，保留原文。沪深及恒生源沿用 UTC+8。无时区的海外源继续按[时点兼容规则](data-sources.md#选股与跨市场报价)核验广度，界面标明源时区未提供，只计算采集年龄。地图与区域分别展示采集时段和当前时段。不得把采集时间冒充源时间。

登录后可单独请求 `GET /api/global-indexes?history=sp500`。同一路径的 `history` 取 `sp500`、`nasdaq`、`dow`，分别对应标普 500、纳斯达克综合和道琼斯工业。返回 `{ id, candles, source, fetchedAt }`，每根为 `{ date, open, close, high, low }`，按美东交易日升序，数值为现货指数点。命中缓存保留原采集时间。空值、重复或未知指数返回 400，未登录 401，来源不可核验 502，超时 504。详见[来源与限制](data-sources.md#选股与跨市场报价)及[接口回归](../web/tests/us-index-history.test.mjs)。

以下为不传 `history` 时的行情快照行为。

可选请求头 `X-TrendSight-Snapshot: quotes` 跳过两路历史，保留可取得的当期指数和 VIX。`shanghaiHistory` 与各压力指标的 `history` 为空数组，主动省略历史不产生 `historyIssues`。省略请求头沿用完整模式。

[`GET /api/global-indexes`](../web/app/api/global-indexes/route.ts) 不缓存响应。非美或美股现货任一组有效指数达到该组一半即可返回部分结果，两组均不足返回 502。`fetchedAt` 为本批 UTC ISO 采集时刻。历史不可用或回退到旧缓存时，可选 `historyIssues: string[]` 给出原因和可用截止日。见[字段及计算](../web/app/lib/globalIndexes.ts)和[全球数据回归](../web/tests/global-data-integrity.test.mjs)。

- `quotes[].marketStatus` 表示场所交易状态。`timestampKind: "quote"` 表示 `date/time` 来自报价源，`"collection"` 表示源时刻未知，仅列场所当地采集时间。开市广度要求当前交易时段内的现货证据，源时间不晚于采集，距显示核查时刻严格小于 20 分钟。未知时刻或已过期的行情仍可列入最近快照。`fearGauges` 中 VIX 缺失的涨跌额和涨跌幅保留 `null`，真实平盘为 0。
- [美股指数](../web/app/lib/usMarketIndexes.ts)的 `phase` 按美东交易日历区分常规、扩展时段和休市。`phaseIsProxy` 标识 ETF 或期货代理，`phaseIssue` 提示时效或时段问题。盘中 `closePrice` 为前收，缺失时留空。其他时段若无法核实最近现货收盘，保留 `cashPrice`、`closePrice: null` 和 `closeLabel: "最近现货快照"`。代理价不能补现货收盘。
- `shanghaiHistory[]` 按已结束的共同交易日保留上证指数 OHLC，`amountCny` 为上证和深证综指同日成交额合计，单位元。客户端量价分析缺相邻前一交易日时返回 `null`。此前连续 5 或 20 个交易日不足时，分别将 `amountVs5DayPct`、`fiveDayPriceChangePct` 或 `amountVs20DayPct` 置为 `null`。

### 公司财务与估值

可选 `valuationEvidence` 保留证券、市场、币种、估值日、来源和采集时间，美股另列来源时点及股数申报日。旧缓存缺凭据不补授核验。个股复盘与导出共用[收盘和 PB 核验规则](research-evidence.md)，导出文件名含 UTC 生成时刻。

两市财务接口均传 `{ code }`。公司结果为 [FinancialDataset](../web/app/lib/financials.ts)，含 `code/name`、`reports`、`analysis`、`snapshot`、`holderStructure`、`source` 和 UTC ISO `fetchedAt`。财报期末日 `reportDate`、披露日 `noticeDate`、估值快照日 `snapshot.asOfDate` 分开记录。缺失数值用 `null`，未知日期用空字符串，真实零保留。

- [分析期](../web/app/lib/financialAnalysis.ts)的 `single/cumulative/ttm` 分别为单季、年初至报告期末、滚动四季，`balance` 为期末余额。金额用人民币元或美元。毛利率、净利率、ROE 等用百分数，`cashCoverage` 为经营现金流除以归母净利润的倍数，利润不为正或不可比时留空。同比、环比对金额报增长百分比，对上述比率分别报百分点差或倍数差。
- 沪深按自然季末和人民币口径核对，提供披露日时须在期末日至上海采集日之间。合并表的披露日取参与各表的最晚日期。估值、流通股东或补充报表失败时保留主表可用的累计营收和归母净利润，缺项见 `analysis.sourceScope`。累计 ROIC 仅在年末且四季齐备时用于 TTM。估值分位按有效日期去重，每项须有至少 20 个正值。前十流通股东的机构标识或比例异常时，`institutionalRatio` 和 `institutionalChangePp` 为 `null`。
- [美股公司](../web/app/lib/usStockFinancials.ts)按 SEC 申报的 `fiscalYear/quarter` 及申报期间取值。缺可减的前期累计额时，不能将整年值作为第四季。TTM 各字段要求四季齐备，年末优先用已披露全年合计。TTM ROE 要求期初与期末归母净资产齐全且均值为正。仅用同证券且日期不早于最新披露日的报价估值，`snapshot.closePrice` 可为盘中参考价。缺价不填估值日或市值。见[财务回归](../web/tests/financial-integrity.test.mjs)。

### 美股 ETF 财务

`POST /api/us-stock-financials` 按代码匹配[基金档案](../web/app/lib/usFundProfiles.ts)。命中时[路由](../web/app/api/us-stock-financials/route.ts)返回 `X-TrendSight-Source: us-fund-profile`，沿用空的公司报表结构并增加 `fund`。未命中的代码仍走公司财务查询。客户端若仅凭名称识别出未登记 ETF，会跳过该请求。

- `issuer`、`url`、`underlying` 表示发行人、产品页与底层标的。`dailyMultiple` 为可选单日目标倍数，负数为反向。年化费率 `expensePct` 用百分值，`feeBasis` 区分总费率、净费率或原披露的费用率，`feeSource` 为可选的独立出处。
- `nav` 为 `{ date, usd }` 或 `null`，金额为美元每份。`navSource` 的 `issuer`、`snapshot`、`unavailable` 分别指本次核对的发行人数据、带日期的档案快照和缺失。`nav.date`、档案核对日 `reviewedOn` 及响应生成时间 `fetchedAt` 各自独立。
- [发行人净值](../web/app/lib/usFundNav.ts)须匹配产品、净值标签和已收盘交易日。最新有效日期出现异值时放弃该来源，按档案快照或缺失返回。仅本次取得发行人净值时允许缓存 300 秒，其他基金响应为 `no-store`。

## 个人数据同步契约

[账户客户端](../web/app/lib/accountStorage.ts)首次加载完整条目并校验成功后才允许刷新单键或写入。加载失败须重新同步，未知版本不能按 `revision: 0` 新建。切换账户时取消旧读取，已发出的 PUT 仍按原有回执机制处理。

`PATCH /api/auth/profile` 携带 `userId`、本次修改的 `displayName/email/bio` 和同键的 `expected` 字符串原值对象。修改邮箱另传 `currentPassword`。例如只改昵称时，`expected` 只含编辑开始时的 `displayName`。键集合或值类型不匹配返回 400。旧客户端可省略 `expected`，此时只能防止服务端读取后到更新之间的并发覆盖。

[服务端](../web/app/lib/authServer.ts)允许互不涉及的字段分别保存。原值过期或条件更新失效时，会话仍有效则返回 409、`code: "PROFILE_CONFLICT"` 和最新公开 `user`，与邮箱占用的 `EMAIL_IN_USE` 区分。用户可以采用服务器冲突项，也可确认后以最新值为基线再次提交。密码错误为 400、`INVALID_PASSWORD`。详见[资料并发测试](../web/tests/auth.test.mjs)。

[认证客户端](../web/app/lib/authClient.ts)按每次 20 秒读取完整响应。成功结果含 `user`，需有 `id/email/displayName/bio/createdAt/updatedAt`。`GET /api/auth/me` 可返回 `{ user: null }`，该探测收到 401 也按无会话处理。[`POST /api/auth/logout`](../web/app/lib/authServer.ts) 传 `{ userId }` 时先核对当前会话，不匹配返回 `401 / ACCOUNT_CHANGED`。成功仅撤销请求携带的会话并返回 `{ ok: true }`，不发送清空 Cookie 的响应头，以免迟到响应影响新登录。旧版空请求或 `{}` 仍清除会话 Cookie。见[会话回归](../web/tests/auth-session-reliability.test.mjs)。

`GET /api/account-data` 返回 `{ userId, entries }`，每项为 `{ key, value, revision, mutationId, updatedAt }`。可带 `?userId=...` 检测切换账户，或带 `key` 仅读白名单中的指定键。真实身份始终来自数据库会话。重复键会使客户端拒绝整份首载数据。单键读取已确认过的记录时，缺行、版本倒退、同版本异值或异 `mutationId` 均不能通过核验。

[`PUT /api/account-data`](../web/app/api/account-data/route.ts) 接收 `{ userId, key, value, revision, mutationId }`，要求同源和有效会话。

- `key` 必须通过 [accountData.ts](../web/app/lib/accountData.ts) 白名单。`value` 为序列化字符串或 `null`。解析外层 JSON 后，字符串按 UTF-8 最多 2 MiB。请求体另有 4096 字节开销限额，按实收字节减去 `JSON.stringify(value)` 去掉两端引号后的 UTF-8 字节数计算，`null` 时减 0。其余字段、引号、空白和多余转义都计入开销。整个请求体硬上限为 12 MiB 加 4096 字节。见[边界测试](../web/tests/account-data.test.mjs)。
- 初写用 `revision: 0`，更新使用已读版本，成功版本加一。数据库主键是 `(user_key, key)`；`null` 保留删除后的版本信息，不是绕过并发检查的硬删除。
- `mutationId` 为 16–80 位字母、数字或连字符；相同 mutation 与相同 value 重试可返回已保存结果。
- 成功返回 `{ userId, entry }`，其中 `entry.updatedAt` 为服务器保存时间，幂等重试沿用原值。客户端只确认账户、键、值、`mutationId` 均匹配且版本为提交版本加一的回执。响应使用 `Cache-Control: private, no-store` 和 `Vary: Cookie`。
- 仅明确收到 `400 / INVALID_ACCOUNT_DATA`、`400 / INVALID_JOURNAL_DATA` 或 `413 / PAYLOAD_TOO_LARGE` 时，允许在原版本上提交修正值。超时、回执不完整或 `503 / ACCOUNT_DATA_UNAVAILABLE` 等结果不明时，重试原值与原 `mutationId`，该键后续编辑排队等待。首载和每次写入各限 20 秒，单键读取 10 秒，均含响应体。
- `401 / ACCOUNT_CHANGED` 表示账户不匹配。`409 / ACCOUNT_DATA_CONFLICT` 表示版本冲突，手动编辑须保留并核对。仅工作台视图偏好 `ticklens.view-mode.v1` 在明确的 `409 / ACCOUNT_DATA_CONFLICT` 后可采纳重新读取的服务器记录。须为同账户、同一代次、同键、更高修订，值逐字相同且是 `basic` 或 `pro`，等待期间本地编辑未变化。保留服务器的回执，不重写。其他手工数据不适用。仅最近浏览和组合收益观察支持读取更高版本后重算。见[账户客户端](../web/app/lib/accountStorage.ts)、[同步回归](../web/tests/account-sync-reliability.test.mjs)和[领域约束](ai/domain-invariants.md)。

`research-state` 是独立的旧契约：PUT 为 `{ state }`，响应为 `{ state, updatedAt }`；当前清洗为 version 4，移除旧 `holdings`，不具备 `account-data` 的逐键 revision 协议。新增个人状态应使用 `account-data`，不要把两套协议混用。

### 持仓导入和选股跟踪

- 自选与持仓旧记录缺省为 `CN/CNY`。显式 `market: "US"` 时缺省币种为 USD，内部键为 `US:<SYMBOL>`。市场或币种矛盾的记录不能自动改单位。持仓的股数和成本不接受布尔值或数组。
- `ticklens.holdings.v1` 兼容旧数组和按证券键保存的对象。新写入为活跃持仓在前、归档 `{ closedAt, position }` 在后的数组。活跃持仓上限 200 只，归档不占名额。`position` 保留清仓前余额和可选流水，`closedAt` 不得早于余额的 `updatedAt`。键与证券不匹配、重复、归档与活跃重叠或记录无效时阻止覆盖。相同证券重新建仓时移出归档，以可选 `priorClosedAt` 保留此前清仓时间。见[账本读写](../web/app/hooks/useHoldingsSync.ts)。
- 持仓可含 `origin`（`csv`、`trade`、`manual`）及正整数 `recordRevision`（拟写入的持仓版本，须核对回执）。仅更名时保留余额的 `updatedAt` 和流水，提交后版本仍更新。导入股数或成本变化须逐项确认，原有成交保留。
- 可选 `balanceChanges` 按先后顺序保存成交之外的余额变动。每项有市场当地日期 `date`、发生前已记录的成交笔数 `afterTrades`、原股数与均价 `before`、`priorCost`，以及核对后的 `shares`、`cost`。按顺序穿插还原每次成交与余额，日期、前后股数、成本或最终余额不符时拒绝账本。成本单独变化不生成现金流。选择「补录余额已含的成交」只可解释一笔匹配的差额，交易按真实单价计算，余额成本与交易计算成本的差异单独保留。详见[持仓对账](position-recovery.md#余额导入后怎样核对当日成交)。
- 本机简报的 `holdings[].snapshot.attribution` 区分 `fills`（当日已记录成交）、`prior-balance`（沿用之前的余额）、`unexplained`（待核对）及 `unknown`（无交易日）。有日期时附 `confirmedFills`、`bought`、`sold` 与有符号的当日股数净差 `unexplainedShares`。无可比较的差额为 `null`，净差为零也可能有未解释变动。归因受阻时，`profit` 与 `estimatedProfit` 均为空，`quality.dayProfit` 为 `unavailable`，不影响独立通过的估值和信号。
- 可选 [`trades`](../web/app/lib/holdingTrades.ts) 按成交顺序保存。每笔含市场当地交易日 `date`、方向 `side`（buy/sell）、股数 `shares`、原币单价 `price`、变更前股数 `before` 和此前均价 `priorCost`。加仓按股数加权，减仓保持剩余均价。首笔完整建仓前股数和均价均为零。逐笔验证日期、余额与成本，旧记录无流水时不推断买入日。
- 首次余额变动仅改成本且此前无成交时，首条 `balanceChanges` 可带 `priorBalanceDate`，记录修改前余额的市场当地日期，不能晚于变动日期。只有全链股数不变时才据此确认隔夜仓位。历史记录缺少该字段时保留原核对规则，不根据成本推断持有日期。
- 已有余额首次追加买卖时，首笔流水可带原余额当地日期 `priorBalanceDate`。若它不早于首笔交易日，同时写 `openingUnverified: true`。从该笔交易日到原余额日期（含）无法确认隔夜股数，暂停相应日盈亏归因。缺原余额日期的旧标记只影响该笔交易日。核对拆合股时取原余额日期和首笔日期中较早者，后续增减仓不重置股数基准。
- `ticklens.price-monitors.v1` 以 `position:` 或 `watch:` 加证券键区分持仓和观察。规则含 `role`、可选 `above/below`，`history` 每条存市场时间 `stamp`、观测 UTC 时刻 `at`、价格和状态，单规则保留最近 100 次变化。[监控](../web/app/lib/priceMonitor.ts)要求报价和分钟采集距今各为 0–120 秒。缺失、倒退或过期证据不新增触发记录。
- [持仓对账](../web/app/lib/holdingReconciliation.ts)按证券键比较名称、股数和成本。新增和更新默认跳过，未变化项保留更新时间，文件缺失项默认保留。含拒绝行的文件仍可导入有效项，但不能据缺失项清仓。清仓转自选先核对账户、持仓版本与余额，再核对自选内容及容量。自选先保存并核验回执，持仓随后独立写入。后者冲突时已成功的自选仍保留。
- 预览中的 `coverage.markets` 按市场分别给出原持仓、文件有效、预计持仓和匹配只数。`unmatched` 为有效文件行未匹配的证券键，`retained` 为账户额外保留的证券键。提交后 `confirmCsvCoverage` 根据持仓回执再比较并提供版本、匹配只数、额外保留只数与拒绝行数。预览与对账结果不写入持仓 CSV。
- [次日跟踪](../web/app/lib/candidateValidation.ts)使用 `ticklens.screener-followup.v1.CN` 或 `ticklens.screener-followup.v1.US`，按市场保存最多 30 期 `CandidateBatch[]`。手动留存当日首次排名，记录交易日、目标日、快照与留存时刻、策略、完整性以及证券、分数和证据覆盖项数。核验所得 `result` 含原始开盘、收盘和核验时刻，缺证据仍保留该行。

### 收益日历快照

完整记录新增可选 `attribution`。当日无已录成交为 `"balance"`，有成交时保存 `fills` 笔数、`bought` 买入股数、`sold` 卖出股数和原币 `tradeProfit`。收盘合计要求 `closeVerified`、已确认持仓版本及归因同时存在。旧数据不推断缺失的归因。详见[日历状态](earnings-recovery.md)。

[收益记录](../web/app/lib/portfolioEarnings.ts)沿用 `ticklens.portfolio-earnings.v1`，每个市场日按币种记录。快照的 `observedAt` 是 UTC 观察时刻，`quoteTime` 是计入持仓中最早的市场当地报价时刻。`priced/positions` 表示快照覆盖，`closeVerified: true` 表示快照当时全部持仓的收盘核验通过，金额为税费前估算。`observePortfolioEarnings` 另返回本轮 `current`，只在内存中展示。

- 可选 `disputedClocks` 按持仓签名顺序记录各证券争议的交易所时刻，与 `closeTimes` 的采集毫秒一起防止同刻单源或旧标签恢复被撤销的收益。跨日只更正同持仓签名且同币种的已有记录。
- 可选 `dailyTimes` 记录同一顺序的原始日 K 接收时刻，和 `closeTimes` 一样使用 Unix 毫秒，0 表示缺失。可选 `reviewIssues` 为收盘价格或权益争议所涉证券在签名中的下标，按升序保存，从 0 开始。已撤销的核验金额在 `corrections` 中保留最近 10 次的版本、收益和原观察时间，恢复时递增 `closeVersion`。见[跨日撤销与恢复](earnings-recovery.md)。
- 可选 `holdingsRevision` 为观察时已确认的持仓版本（正整数）。旧记录缺省保留未知，待保存的更改不借用旧版本。
- 可选 `retainedCloses` 为已计入的同日沿用核验收盘只数，取值从 1 至 `priced`。与整日沿用早先完整快照分开显示。
- 可选 `priceIssue: true` 仅用于 `incomplete_quotes` 的价格或权益冲突。`priceIssueReason` 可记录本轮首个冲突的证券和原因，最长 512 字符。`holdings_changed` 表示持仓变化缺少完整流水，其中 `unrecordedExit: true` 表示移除持仓却缺少卖出流水。以上两类状态的盈亏均为空，不计入合计。

[收益存储](../web/app/lib/earningsStorage.ts)可读取原有 `version: 1` 明细与同一账户键的 `version: 2` 字典格式。后者以 `positions` 存持仓签名片段、`signatures` 存有序片段下标数组，日记录的 `signature` 引用该数组。报价及日 K 的时刻无损编码，读回后还原为逐持仓毫秒数组。只读加载不迁移，保存时复用原账户版本校验。异常记录或压缩后仍超出单项 2 MiB 的数据停止自动覆盖。见[容量说明](earnings-capacity.md)。

[本机盯盘](local-monitor.md)另用[迁移 0009](../web/drizzle/0009_monitor_earnings.sql) 新增的 `monitor_earnings` 保存收盘观察。主键由 `user_key`、`market`、`trade_date`、`holdings_revision` 组成。`calendar_revision` 对应日历写入版本，`payload` 保存该日观察，未包含完整持仓流水。相同持仓版本可更新核验状态，变更持仓版本后保留原观察。

历史查询向 `POST /api/local-stock-news` 提交 `code`、`limit`、`through`（北京时间 YYYY-MM-DD）。按截止日及前 14 天请求，按发布时间复核后限量。查询失败时禁止替换为最新新闻。

### 持仓信号时间线

- `scope=all&period=1m&replay=1` 首次读取返回 `version`、`total`、`next`、`records` 和可选 `books`。续读同时传原版本与游标。回放独立于普通时间线筛选及已读状态。
- `changes[].revision` 为账户写入批次版本，配合记录键标识转移。分钟计算完成 `evaluatedAt` 须位于观察与入队之间。CSV 保留原列及变更 JSON，追加计算完成、本页首次可见、通知送达、投递状态和时效。本页首次可见仅限当前挂载期间，账户接收不能证明通知送达，未采集保持未知。


- `POST /api/holding-signals` 接收 `{ userId, observations }`。空批次初始化账户覆盖起点 `startedAt`。每组观察带证券键、周期 `1m` 或 `1d`、观察时点、数据源以及实际评估过的 K 线。分钟 K 线按交易所本地日期和分钟标识，日 K 使用交易日。已评估而规则不再出现用 `signal: null` 表达。分钟异常时跳过该证券本批 `1m` 观察，避免把未评估误记为撤销。
- 观察可带本机入队时间 `availableAt`（UTC ISO 字符串，含毫秒）与重传标志 `retried`。服务端生成 `receivedAt`，不采信客户端接收时间。`availableAt` 超出观察至接收区间时置空。实质变更在原 `changes` JSON 中保留上述字段与 `backfill`，`initial` 为初始化补录、`gap` 为已知缺口补采。旧记录缺证据保持未知。
- `GET /api/holding-signals?userId=...` 返回账本状态、交易日覆盖和 `records`。每页最多 150 条，后续查询携带 `before=next` 和同一分页 `version`。记录包含 K 线时点、触发价、依据、状态历史、固定的 `firstConfirmedAt` 和独立的 `lastReviewedAt`。从变更链另取首次观测 `firstSeenAt`、首次本机可用 `firstAvailableAt`、首次账户接收 `firstReceivedAt`、最近撤回 `withdrawnAt`。首次观测可能仍是形成中，确认后的送达须匹配首次确认那条变更。缺失触发价或无法核实的时间用 `null`。只有观察记录的实质变更影响未读条数。
- `eventId` 沿用账户内的 `timelineKey`，由交易日、市场序号、结束时刻、周期、证券键拼接。变更保留 `ruleVersion`、分钟结束 `barEndAt`、恢复 `recovered` 以及失效 K 当地时刻 `invalidatedTime`。首条版本缺失不补填。`confirmationSource` 区分独立字段 `recorded`、旧变更推算 `derived` 和 `unknown`。CSV 分列首次本机可用、最近恢复和撤销、时钟完整性。
- 账户摘要及分页都返回全账户的 `accountTotal`、`unread` 和按中美各自 `tradeDates` 汇总的 `todayTotal`、`todayUnread`。分页的 `total` 和 `matchingUnread` 是当前服务端筛选的跨页总数与未读数。本地分类只统计已加载记录，允许重叠。
- `unreadByKind` 按优先级互斥统计全账户未读的撤销 `withdrawn`、失效 `invalid`、恢复 `recovery`、补录或晚到 `history`、有时钟和版本证据的实时首次确认 `fresh`、其他 `other`。有分钟结束时钟时，比对首次确认变更的接收时间，未确认取首次到达，迟于结束时刻超过 120 秒才算晚到。后续改分不重算迟到时间。
- `scope=today` 按各自市场交易日筛选，`overview=1` 返回状态和每只持仓的已存档摘要。覆盖由 [holdingSignalCoverage.ts](../web/app/lib/holdingSignalCoverage.ts) 根据已评估 K 线计算。CSV 沿同一游标读取匹配记录，保留覆盖间隔，附首次确认的本机可用、账户接收、分段延迟毫秒、重传次数、撤回次数及补录依据。
- `POST` 另支持 `{ userId, readThrough }`，用于确认用户操作时看到的账本版本。这样在操作之后到达的新增信号和变化仍显示未读。读取、筛选或刷新不移动已读版本。
- 所有请求均从会话解析账户，`userId` 用于检测账户切换，响应使用 `private, no-store`。联动证据及边界见 [F08](feature-research-map.md#f08-评分信号与隔日统计)。

分钟回放请求 `scope=all&period=1m&replay=1` 的 `records[].stored` 可选，包含 `revision`、`observedAt`、`state`、`side`、`score`、`price`、`invalidatedTime`。若当前入库行超出请求快照、裁去新变更或缺修订证据，不附终态。客户端分别核对入库终态和变更链，不回写。见[核对规则](replay-consistency.md)。

新增分钟变更带服务端写入的 `captureVersion=forward-v1`。同快照的 `books[]` 可附后台核验的上下限 `upper/lower`、每旧股换股数和派现 `split/cash`，对应来源 `limitSource/actionSource` 和取得时刻 `limitAt/actionAt`。盘口时刻 `at`、行情接收 `receivedAt`、后台核验 `knownAt` 及两类辅助证据时刻均为 Unix 毫秒。浏览器写入只接受有效的一档价量和原始时钟。详见[新增样本与覆盖分母](minute-forward-evidence.md)。

### 持仓辅助数据

- `GET /api/holding-turnover?code=...` 的 `turnover` 保留金额（元）`amount/median/ratio/sampleCount/reason`，并列成交量（股）`volume/volumeMedian/volumeRatio/volumeSampleCount/volumeReason`、`vwap`（元/股）、`listedAShares`、`turnoverPct`（百分数）、`samples[]`（日期、金额、股数）和 `lunchBreak`。顶层 `profile` 含同日流通股本、报价时刻和源换手率，`profileError` 与 `turnoverError` 分列。`scope=amount` 仍提供量、额及换手证据，仅省略同行和行业。
- `GET /api/holding-announcements?stock=...&date=YYYY-MM-DD` 返回查询范围及去重后的原始公告。可核对相同标的和明确交易份额时，保留各阶段原文、窗口内最早披露和最新阶段。只有日期时 `publishedAt` 为 `null`。既有回购股份注销独立标注。
- [`GET /api/stock-disclosures?code=...&date=YYYY-MM-DD`](../web/app/api/stock-disclosures/route.ts) 限 0、3、6 开头的六位沪深代码和非未来日期。返回 `code/date/fetchedAt` 及龙虎榜买榜 `buy`、卖榜 `sell`、股通十大成交股 `active`。金额为元，空数组表示未查到，`null` 表示无法核验。参数错误返回 400，全部失败返回 502，响应为 `private, no-store`。

### 分钟回放盘口 CSV

[分钟回放](../web/app/features/portfolio/MinuteReplay.tsx)按账户版本读取全部分钟记录，不继承时间线筛选。可只检查事件时序。未选文件时可用证据完整的后台盘口模拟核对相符的新增信号。若选择本地盘口 CSV（最多 8 MiB），该文件独立用于模拟及价格路径，仅在浏览器处理。L1 成交切片不能充当历史盘口。

- [模板与解析](../web/app/lib/minuteReplay.ts)依次要求证券、日期、盘口时刻、接收时刻、买一、买量、卖一、卖量、状态、涨停价、跌停价、每旧股换股数、每旧股派现、行业、波动状态。可追加末列「锁板同价对手成交股数」，表示该股上一条盘口以来的已核验同价对手成交，未知留空。
- 证券为六位代码或 `US:代码`。两个时间均为当日交易所当地 `HH:mm:ss`，可带三位毫秒。价格按原币，数量按整股，单边缺价留空且量填 0。状态为交易、停牌或未知。涨跌停价格成对提供。换股与派现无事件时明确填 1 和 0，同日条件需一致。行业、波动状态可为空。

## 个股 B/S 研究输出

[单股存档](research-versions.md)采用 `trendsight-daily-bs-v2`，保留 v1 读取与旧口径复算，JSON 或 Markdown 内嵌版本包含定稿日 K、计算基准、时点、规则参数、信号结果与校验摘要。文件上限 3 MiB，导入复算限同市场同证券。[组合脚本](portfolio-backtest-versions.md)另用 `trendsight.bs-portfolio.v1` 目录清单和响应原件，两种格式不能互换。

- 日线回测与导出只取日 K，分钟执行走独立的[盘口回放](#分钟回放盘口-csv)。[分组验证](../web/app/lib/signalPerformance.ts)另报日线 B3/B4/B5/B6+ 与分钟 B3/B4/B5 的标的价格路径，日线取触发收盘至后 10 根收盘，[分钟](../web/app/lib/minuteSignalPerformance.ts)取可用后首笔双边中价起 5 或 15 分钟。均按市场、评分，可再按行业或波动分组，报告均值、正收益占比、最差样本峰谷回撤、样本数和样本外 Brier 分数。该表不扣费，不代表订单收益。

- `pathAudit` 用于 10 根路径审计。B 配对仅取收盘路径与实际次开模拟都有结果的日期。S 的全部预警从信号收盘起算，首次触跌当日收复记 0 根，仅在窗口内恢复者计平均。V3 分型另从次开计算，包含交易受阻的完整价格路径。各观察期分列无法入场、延期、未退、缺口、配对基准与容量。有缺失时不填 0。
- 本地 `Candle.provisional` 标记未定稿，`GuidePoint.setup` 记录 V3 形态。个股明细用 `s` 和 `强S` 区分过热观察、放量破位，未扩展持仓 API 的方向枚举。导出 Markdown 保留规则版本、已纳入的最后日期和首个排除日期。
- 10 期分类行 `setups` 只含已完成样本。B 的 `hitRate` 与 `meanMove` 为盈利率和平均净收益，S 为下跌率和平均标的涨跌幅。`averageLow`、`averageHigh`、`lossRisk` 分别为持有期间相对入场开盘价的平均下探、平均上探与触及 −5% 的比例，单位均为百分数。
- 离线 JSON 的 `meanPct` 按事件等权，`equalDatePct` 按信号日期等权。`matchedExcessPp` 为同日起止、逐日比较的 B 组减其余股票组的平均差，单位为百分点。样本为空时收益与比率为 null。`probabilityStudy` 只记录各年验证结果。

## 币种与展示折算

个人持仓与证券身份保留 CN/CNY、US/USD，组合基础统计分别核算。首页 [PortfolioHome.tsx](../web/app/components/PortfolioHome.tsx) 的交易日盈亏按市场及日期分组。人民币折算默认自动获取在岸 USD/CNY，也可使用手动参考值，两地交易日盈亏覆盖完整、交易日相同且汇率有效才合计单日盈亏，跨日只合计成本和估值。持仓 CSV 的旧表头及原币格式继续可读，界面按行回执。收益日历、复盘与风险约束见 [领域约束](ai/domain-invariants.md)。

分市场汇总的可选 `provisional` 数组按证券存 `{ code, profit, reason }`，金额为原币，只供查看。账户键 `ticklens.portfolio-earnings.v1` 的收益日记录中，`provisional` 为可选暂估只数，最多为 `positions - priced`。旧记录可无此字段。覆盖不全的状态为 `incomplete_quotes`，暂估金额不进入已计入盈亏或月合计。持仓未变时，单纯刷新失败保留既有完整观察及其时点。当日已观察持仓被移除且无卖出流水时，记录可选的 `unrecordedExit: true`，保留 `holdings_changed` 状态。其他证券当日有成交也不能据此恢复全组合收益。

## 缓存与兼容性

浏览器 `ticklens-research-v2` 以规范化查询的短哈希定位记录。嵌套对象按键名排序，数组保留顺序。新记录另写 URL 编码后的完整查询 `X-TickLens-Query` 并在读取时核对，旧版无此头的条目仍可按原键命中。读取正文前后都检查时间，拒绝未来或超龄记录。

历史行情和新闻响应成功后会异步写入浏览器 Cache API，不阻塞显示。`requestCsv` 在网络请求异常且查询的 15 秒预算尚未结束时尝试最多七天内的只读缓存，缓存读取同样受该预算限制；HTTP 错误、主动取消和整体超时不会因此自动转为成功。实现见 [page.tsx](../web/app/page.tsx)、[requestDeadline.ts](../web/app/lib/requestDeadline.ts) 和 [browserCache.ts](../web/app/lib/browserCache.ts)。

选股可复用已完成的服务端快照或短期报价断点，不合并跨请求在途 Promise；请求隔离、25 秒服务端 / 30 秒浏览器时限与部分结果短缓存见 [架构](architecture.md)。这与浏览器 CSV 回退不是同一层；账户私有数据不进入公共缓存。服务端返回格式发生变化时，应保持已有字段语义，并同时更新解析器和 [对应回归测试](code-map.md)。

## 研究参数与投资者导出

- 日 K 的[导出计划](../web/app/lib/chartExport.ts)先选完整历史或当前视窗，再筛定稿状态。指标保留完整序列的原下标与预热数据。CSV 记录代码、市场、币种、价格口径、股数单位、来源、统计时段、成交场所范围、采集时刻和金额口径。没有明确时段或场所覆盖时保留未知。
- 沪深财报原始值导出分列 totalRevenue（营业总收入，TOTAL_OPERATE_INCOME 或摘要 TOTALOPERATEREVE）与 operatingRevenue（营业收入，OPERATE_INCOME）。用于分析的收入字段另列，缺项不等同于零。

- [趋势实验参数摘要](research-versions.md)的 `format` 为 `trendsight-trend-settings-v1`，记录证券和基准、观察范围、周期、成交额限制与费用等参数。文件不含行情或回测结果，不是日 K 版本导入格式。
- [观察池](research-event-review.md#入池评分依据)沿用原键，条目可带 `scoreEvidence`。其中 `evaluationDate/modelVersion` 为评分日与模型，`tradeDate/quoteDate` 为快照交易日和证券报价日，`snapshotModel/fetchedAt/source/quoteStatus/scope` 记录快照版本、采集时刻、来源、状态和样本范围。不保存扫描令牌。旧条目缺依据时保留原分，暂停计算分差。
- [复盘 v1](trading-review.md) 可选 `qualitativeReason` 最长 300 字，仅供有证券的未交易定性观察。完成须有原因，不能同时带操作价或自动报价。已有记录无此字段时按原规则校验。
- [整包导入](trading-review.md#备份范围与合并导入)在浏览器核对 `userId`、`entries`、版本和确认信息，只提取未删除的 `trendsight.trading-journal.v1` 值走复盘预览。文件上限 8 MiB，合并后账户单键仍为 2 MiB。新版单项文件保留 v1 的 entries、rules、strategies，另有 [metadata](../web/app/lib/backupFiles.ts)，包含导出时刻 exportedAt、匿名来源 sourceId 和记录、规则、策略条数。旧文件仍能预览。单项不带明文账户和撤回历史。复盘键可带 importBatches，含批次明细的正文也受 2 MiB 限制。服务端仍只接受原复盘值。

- 两个 lookup 接口默认返回格式不变。多候选每个市场最多 10 项。沪深返回 `code/name`，美股另有 `market/currency` 及可选 `exchange`。查无候选可为空数组，缺交易所时保留未核验状态。
- `ticklens.saved-workspace.v1` 兼容单份旧视图。顶层为最新视图，新增 `views[]` 存储命名项。`firstKey/lastKey` 表示实际时间边界，原 `range` 索引供旧版使用。公开参数见 [studyUrl](../web/app/lib/studyView.ts)，计算基准和叠图分别为 `benchmark/overlay`，`rule` 为 stable、v2、v3，`fee` 为往返百分数基础值（0 到 5）。公开参数不含视图名称。
- 模型页的[公开参数](../web/app/lib/studyView.ts)与命名视图中的 `prediction` 对应。链接使用 `prediction=today|tomorrow`、`target`、`asOf`、`cutoff`、`window`、`neighbors`。日期为 YYYY-MM-DD，待核验目标用 `pending`，命名视图存 null。截止类型为 `close`、`check` 或 `partial-`、`live-` 加 HH:mm 或 HH:mm:ss。窗口取 60、126、250，相似日数量取 5、10、15、20、30。
- 未带预测字段的旧链接沿用原行为。参数重复、缺项、无效或原目标和时点无法复现时提示接收者选择是否切到最新预测。链接不保存预测结果、私人持仓、复盘、新闻搜索词、情绪与历史查询条件。

- 日 K 导出含币种、市场、行情口径、采集时间和逐行状态。历史行使用来源元数据，实时拼接行使用对应快照。美东与北京本地时间分别标在列名中。默认排除未定稿，可选“含暂态”。若筛选后为空，只提示原因。末列新增 `成交额口径`，取值为“估算”“实时快照”或“来源提供”。成交量为零时 VWAP 留空。首行或紧邻的前一根尚未定稿时，涨跌和涨跌幅均留空，不跨过争议行另找基准。
- 财务所见表格采用当前区间和显示模式，首列表头含口径、比较方式、币种及资产负债按期末取值的说明，财季度列标明实际报告期末。原值 CSV 每行包含指标、数值、币种、单位、报告期末日、披露日、财政年度、财季、口径和字段，随后附收入原字段、营收分析基准、基准原字段、数据来源与 UTC 采集时刻。金额无缩写，比例按表内百分值，零保留，缺失留空。
- 持仓导入显式市场、币种、货币符号冲突会拒绝对应行。信号 CSV 附带日期、市场、证券、方向、周期、状态、未读等筛选、时间与条数。首见时间缺失保留未知。
- `ticklens.screener-research-pool.v1` 条目兼容可选 `renewedAt/hypothesis/invalidation/reviewDate/outcome`。交易复盘兼容可选 `quoteTime/quoteRecordedAt/followUps`。`quoteTime` 保留交易所原始时点，`quoteRecordedAt` 表示用户采用报价的 UTC ISO 时间，仅在原始行情时点与有效操作价均存在时接受。旧备份缺采用时刻不补写。每次复核的 `assessment` 可保存假设、判定和至多 3 个原文引用，字段与校验见[事件复核](research-event-review.md)。复盘恢复仍需通过领域校验。

## 登录会话下的只读数据

- [榜单](monitor-rankings.md)使用 `GET /api/screener?market=CN&source=monitor`，可传 `snapshot=latest` 查看当前进度，或同时传 `version` 和 `symbol` 读该版明细。不含可用版本时显式请求返回 404。切换市场用 US。
- [同刻量能](monitor-turnover.md)的 `GET /api/holding-turnover` 在有效快照可用时复用，`freshness` 标识 origin、expectedTime、status 和 validUntil。部分或落后时按实际截点解读。
- [Trade Intel](trade-intel.md) 的 `HEAD /api/trade-intel` 与 `GET /api/trade-intel` 均使用网页会话，带参数返回 400，未登录返回 401，来源未配置、无效或账户不符返回 404。HEAD 成功仅返回 204，未读取日志，也不能证明来源可达。GET 才请求绑定的 `/journal`，不转发凭据、不跟随重定向，返回 `version`、`userId`、`fetchedAt`、`observations`。来源失败或页面结构异常返回 502。导入只在用户确认后经原复盘保存路径提交。

## 本机盯盘接口

原有字段和 `after` 增量保留。参见[简报 v2 的 JSON 与字段表](monitor-brief-v2.md)。`GET /api/ai/brief?version=1` 独立返回 `trendsight.version.v1`、构建与健康信息。简报可附 `snapshot_id`，同批重读的上限为 60 秒，超时或证据版本变化返回 HTTP 409 与 `snapshot_expired`。

[迁移 0010](../web/drizzle/0010_signal_confirmation_window.sql)为 `holding_signal_records(user_key, period, first_confirmed_at)` 建索引，不改业务记录或 API 参数。快照的可选 `closeMinutePending` 只供沪深收盘补采使用。旧快照缺失时按未标记处理，收益与信号仍分别核验。

`POST /api/monitor/tick?stock=…` 成功返回 `ok: true`。当前持仓另有 `capture` 回执，`stored: false` 表示写保护挡下本轮。成功落库才统计 `dailyMissing`、`quoteMissing` 和 `valuationBlocked`。仅处理已移除持仓的待投递项时可无此对象。内部每次持仓快照生成独立 `captureId`，写入时与旧时间及旧标识一并比较，旧行缺标识按空值比较。

持仓快照可选 `retryFeed: true` 标记日 K 或即时报价首次拉取失败。普通计划的 `due` 最迟按 30 秒间隔重新检查该项，仍受调度轮次和在途队列限制。连续同类失败恢复常规间隔。

仅 writer 可发 `POST /api/monitor/tick?recover=1`，不与其他参数组合。返回原计划结构，`due` 在到期项之外包括当前全部持仓，仍保留待投递项。每只另走原采集接口，正常检查版本和证据。离线状态见[监听和调度诊断](local-monitor.md#监听和调度诊断)。

[Worker 入口](../web/worker/index.ts)仅在配置了独立服务身份时接受主机名为 `127.0.0.1` 的请求，拒绝 Cookie 和 Origin。服务应仅绑定回环地址。两个角色使用各自的 `Authorization: Bearer <token>`，响应均为 `private, no-store`。无配置或主机不符返回 404，凭据错误 401，方法错误 405，参数错误 400，存储或服务异常 503。账户来自服务配置，调用方不能指定其他账户。详见[部署和日常核验](local-monitor.md)。

- `GET /api/ai/research` 只用 reader。详见[研究接口参数与分母](monitor-research.md)。默认五段为 `risk`、`replay`、`versions`、`turnover`、`l1`。单项传 `section`。L1 无 `stock` 时提供持仓查询目录，有代码时才请求该股公开源。版本文件只能由本地脚本离线读取。
- `section=risk` 的 `windows` 保留 60、120 日及原顺序，新增同结构 `shortWindow`（20 日）。每个窗口的结果按市场区分 `scope=full|partial|none`。`coverage` 为已纳入市值占有效报价市值的比例，同时核对 `priced`、`unpriced` 和 `excluded[].pricedWeight`。覆盖不全时 `dailyVolatility=null`，`sampleDailyVolatility` 和风险贡献仅描述纳入样本。
- `snapshot.evidence.valuation` 可附独立常规盘收盘的 `date/marketTime/price/source/observedAt/kind`。原始报价和冲突仍存在，`quality.valuation` 与 `quality.dayProfit` 分开读取。采集时点倒退会使本轮报价失效。同交易日、同持仓修订若已有独立核验的收盘和配套历史，仍可用于估值与风险审核。争议证据暂停使用。
- `rows[].proof` 的 `independent-history` 另列区间开始日 `first`、根数 `count` 与重点分歧日 `differences`，`date/price` 对应独立区间末日。
- `rows[].proof` 仅在该窗口采用独立价格时出现。包含 `date`、`price`、`source`、可用时刻 `observedAt`（UTC）和 `kind`。历史收盘使用 `historical-close`，本期独立收盘使用 `regular-close` 并保留 `marketTime`（美东）。`quoteAt`、`fetchedAt` 沿用实际原始报价。风险快照可附带常规报价开高低与股数，旧快照缺字段时不满足补证条件，下一轮重新采集。
- `section=replay` 可传 `stock`、`date`、`ruleVersion`，按首次变更的规则版本筛选，`unknown` 表示未编号。[回放](../web/app/lib/monitorReplay.ts)按 `window.offset`、`loaded`、`through`、`total` 标明进度，`stopReason` 指页数、盘口或变更预算。续读时保留筛选项并将 `window.next` 作为 `cursor` 传回，账户、修订或筛选改变后从首页重读。分页或筛选时 `simulation=null`，不得跨窗口累加成交或推算全量胜率。
- `GET /api/ai/brief?quality=1` 为[按市场日核对盯盘质量](local-monitor.md#按市场日核对盯盘质量)的独立 reader 响应，参数不可重复或与 `after` 等组合。一次只读批查询返回 `format=trendsight-monitor-quality-v1`、`asOf`、`monitor`、`markets` 与 `scope`，不含账户或证券标识、价量、金额和逐笔消息。北京和美东各自取当天自然日，`time`、`sessions` 与缺口为当地时间，绝对时间戳为 UTC。休市或日历未知时 `minutes=null`。每个市场的 `capture` 只计匹配当前持仓版本的当日最新快照。`minutes.expected` 为当前持仓已到期常规分钟总数，等于 `verified + missing + unknown`，缺口按时间段和类型合并。`delivery` 覆盖当天全账户分钟记录，含自选，不限于最新 100 条。独立首确的 `onTime / late / initial / gap / unknown` 按账户接收分类，`noticeOnTime / noticeLate / noticeUnknown` 单列系统回执，均从触发分钟结束计 120 秒。CLI `--quality` 另附执行机器的 `scheduler`，缺证据为 null。
- `GET /api/ai/brief` 只用 reader，通过一次 D1 批读取得 `asOf`、`tradeDates`、`monitor`、`holdingsRevision`、`counts`、`holdings`、`signals`、`notices`、`candidates`、`closeObservations`。不启动扫描、不写库、不标已读。每只持仓按当前版本返回原币价格、实际价格来源、逐通道质量、日 K 和分钟末价、已有盘口、当日盈亏及已存覆盖。未采集或版本不匹配时 `snapshot=null`。采集时间异常或超过两倍当前采集间隔（下限 60 秒）时 `captureStale=true`。`regularStale` 另查常规报价时点和交易日。
- 美股 `holdings[].marketSession` 表示当前时段，`session` 说明 `snapshot.price` 来自常规盘或日 K 备用，缺数据时为空。[盘前、夜盘、盘后末笔](../web/app/lib/usSessionTrade.ts)单列 `sessionQuote`，用 `date/time`（美东）、`tradedAt`（实际成交）、`fetchedAt`（采集）、`ageSeconds`、`source`、`price` 核对。无可信成交时间或超出 120 秒均不能算新鲜。`stale` 优先取 `sessionQuote.stale`，无扩展时段对象时取 `regularStale`。
- `closeObservations` 按交易日和日历修订倒序返回最多 20 条收盘观察，含 `market`、`tradeDate`、`currency`、`holdingsRevision`、`calendarRevision`、`observedAt`、`status`、`verified`（0/1）、`profit`、`priced`、`positions` 和 `issue`。同日同市场可能保留不同持仓版本，不可累加。
- `counts` 的持仓分母为活跃持仓。`fresh` 按 `stale=false`，`extendedFresh` 仅计新鲜扩展时段末笔。估值、日收益、盘口和分钟指标都按 `regularStale=false` 筛选。`continuousMinutes` 计从 09:31 开始、通过连续性核验的序列，`minutes` 还要求分钟通道处于可用或已收盘状态，`signalEligible` 计本批能提交分钟观察的证券。后者可含零信号。估值、盘口及待确认批次数独立统计。`counts.settled[]` 单列同一持仓版本各市场的收盘证据日期、持仓数、核验价格数、日 K 定稿数、核验盈亏数及收盘争议数。它不受调度心跳刷新，不能代表实时覆盖。
- `valuations` 按网页同一复核视图中有效正价格计数。`quality.valuation` 为 verified 或 unavailable，`quality.dayProfit` 另有 provisional（待核验）。仅 verified 计入 `dayProfits` 和正式 `profit`。待核验原因见 `profitIssue`，`estimatedProfit` 可为空。不能使用 `rawPrice` 覆盖被隔离的收盘价。
- `snapshot.attribution` 按报价交易日列出 `basis`、`confirmedFills`、`bought`、`sold` 和 `unexplainedShares`。余额导入保留已确认流水，净差为空不证明期初余额已核实。归因存疑时 `profit` 和 `estimatedProfit` 同时置空，原因见 `profitIssue`，旧快照在读取时同样复查。
- 美股 `snapshot.evidence.distribution` 分列 `previousSession` 的原始前收 `rawPreviousClose` 和 `exDate` 的除息参考价 `exReference`。按 `eligibleOvernightShares` 和 `cashPerOldShare` 计算理论税前额 `theoreticalGrossCash`，`includedInDayProfit` 指示是否计入除息日收益。`scheduledPayDate` 只是计划发放日，未经券商确认的 `actualCashReceived` 为空，发放日不重复计入。
- `accountedMinutes` 统计截至本次分钟观察，必需时点均有成交或零量旁证的证券。`evidence.minuteCoverage` 列出日期、截止时间、预期时点、成交数、零量数、收盘竞价可省略时点、未知数和缺口。连续性、日 K 收盘核对、交易资格和成交量冲突另查。
- 不传 `after` 时返回最近 100 条有修订的信号变更，按从旧到新排序，`olderOmitted` 提示前面仍有记录。传 `?after=0` 或 URL 编码的 `signals.next` 后正序续读最多 100 条，用 `hasMore` 判断是否继续。游标按变更修订、事件 ID 和链内下标排序。不同读取间的撤销、再确认均保留。无修订的老变更仍可在时间线核对。
- `signals.history.records` 为全部信号 ID 数，等于至少一次带版本的 `versionedRecords` 加完全缺版本的 `missingRecords`。`mixedRecords` 为既有带版本又有未编号变更的 ID 数，已在前者内。`versionedChanges` 和 `missingChanges` 按变更条数统计。`complete=false` 时不能仅靠增量重建历史。`coverageGroups` 为实际保存的日线与分钟覆盖组，`minuteGroups` 是分钟记录和覆盖按证券、交易日合并后的组数，`unknownMinuteGroups` 表示其中缺覆盖记录的组数。
- `GET /api/ai/history` 只用 reader。响应含 `manifest`、`page`、`next`，空库的页为 null。用 `?cursor=<next>` 续读至 null。各表按账户内唯一键排序，每页最多 100 行，原样保留 payload 和 changes 字符串。版本绑定账户、时间线起点、修订、已读水位及各表行数。每页在同一 D1 批次复核版本，变化返回 409。
- `GET /api/ai/history?download=1` 和已登录的 `GET /api/holding-signals?archive=1&userId=<当前用户>` 共用 [NDJSON 导出](../web/app/lib/signalArchive.ts)。表顺序为记录、覆盖、序列、盘口和通知。清单含时间线水位。每页对 `{version,index,table,rows}` 按 JSON.stringify 字段顺序、UTF-8 编码计算 SHA-256。末行对 `{manifest,hashes}` 同法校验，hashes 按页序排列。中途发生漂移时终止并省略清单，拒绝残缺文件。未写入传输密钥或账户标识。
- `triggeredAt` 为分钟结束，`firstConfirmedAt` 为保存的首次确认时点，`firstAvailableAt` 为初次变更入队时点，`observedAt/evaluatedAt/availableAt/receivedAt` 分别为本次变更观察、计算、入队和服务器接收时点。`notifiedAt` 仅取实际通知回执。缺证保持空值。通知可能晚于信号，`notices` 单列最近 100 条回执。通知只更新普通分页快照的版本，不改变信号修订、回放版本或已读水位。
- 分钟事件的 `signals.changes[].timing` 记录首现 `firstSeenAt`、首次计算 `firstEvaluatedAt`、首次确认 `firstConfirmedAt`、确认计算 `evaluatedAt`、入队 `availableAt`、账户接收 `receivedAt` 与系统送达 `notifiedAt`。以分钟结束后 120 秒内账户接收为及时，`status` 区分 `on-time`、`late`、`initial`（初始化）、`gap`（补缺）和 `unknown`。`lateStage` 仅定位首次超窗环节，`retried` 标识重传，`noticeLate` 单独判断通知超窗。缺失或倒序时钟不推算耗时。
- `candidates` 每市场列出独立轮次前 12 名、源、交易日、参考报价、评分依据、模型、样本数、累计策略证据、进度与缺口。状态包括 not-collected、scoring、partial、ready、unavailable。失败可保留原批和原时间。跨时点、盘后回看、交易日不符、超过 5 分钟或采集异常标记过期。
- `/api/ai/brief` 的美股 `candidates[]` 项与 `/api/ai/candidates?market=US` 分页均返回 `expectedTradeDate`（日期或 `null`）和 `scoreDateStatus`。`aligned`、`lagging`、`future`、`unknown` 分别表示对齐、落后、超前、证据不足。与简报 `batch.tradeDate` 或分页 `tradeDate` 比对，日期对齐不保证报价新鲜。
- `GET /api/ai/candidates?market=CN|US` 仅 reader，默认读当前版本。跟随 `batch.evidencePath` 可固定简报版本，`cursor` 依次传回 `next`。每页至多 36 行，含完整评分项、页内逐证券事件和当版累计策略统计。新批到达后旧版本索引保留 6 小时，版本不可用时重读简报。后台评分令牌不对外返回。
- 当日未续扫的沪深批次可跟随 `batch.refreshPath`，或请求 `GET /api/ai/candidates?market=CN&refresh=1`。仅允许首页，可带 `cursor=<版本>:0`。另取[前 12 名](../web/app/lib/candidateRefresh.ts)的 `finalists[]`，保留 `rows.price` 和原排名。`status` 区分 `live`、`close`、`unavailable`。`quote` 包含量价、`vwap`、`estimated` 和 `closes`。原评分观察早于两根连续完整的 5 分钟 K，且两根收价和最新价均高于原突破价，才可确认。证据不足时 `confirmed=null` 或 `quote=null`，见 `reason`。不重扫全市场。
- `POST /api/monitor/tick` 只接受 writer。无参数取调度计划，其中 `turnovers` 是独立于实时报价的沪深预热队列，单参数 `turnover` 只允许预热指定持仓。单参数 `stock` 仅处理账户已存持仓或其待投递批次，`scan` 只接受 CN/US，`notified` 配合 `X-Notice-Time` 记录事件首次通知的 UTC 时间。仅接受不早于账户收到该分钟首次确认的送达回执。
- 计划中的 `closes` 按市场独立派发 `POST /api/monitor/tick?close=CN` 或 `?close=US`。writer 仅能触发服务端按当日收盘证据更新收益日历及归档，不能指定日期、持仓、价格或盈亏金额，也不能修改持仓账本。
- [收盘定稿](../web/app/lib/monitorEarnings.ts)只处理交易所当地交易日收盘后的当日。`outside-close`、`no-book`、`pending`、`unchanged` 分别表示非定稿时段、无账本、证据待齐和已核验未变。并发冲突返回 `retry`，下轮重读。写入结果按 `verified` 或当日未通过原因区分，明细见 `closeObservations`。
- 浏览器的 `POST /api/holding-signals` 沿用会话及同源校验。`{userId,transportKey:true}` 取得账户传输密钥。观察批次可附 `deliveryId`，成功返回 `{ok,userId,deliveryId,receivedAt}`。同 ID、同载荷重传沿用首次回执，重试标记不计入摘要。同 ID 异载荷拒绝，跨账户隔离。旧客户端不带 ID 时保留原处理方式。持久化批次收到匹配的回执后才能删除。

## 折算与收益复核字段

- 登录态 `GET /api/usd-cny` 不带参数。成功返回 `pair`（USD/CNY）、`rate`（每美元人民币数）、`source`、`quotedAt`、`fetchedAt`（UTC ISO）和 `freshness`（live、delayed、stale）。请求参数错误返回 400，未登录返回 401，上游不可用或近时价格冲突返回 502。见[取源与时效](data-sources.md#美元兑人民币)。
- 持仓收益可单独附 `returnQuote`，后台保留 `evidence.dayProfit`。仅在[独立收盘和前收复核](us-price-verification.md#当日收益与独立收盘)全通过后进入日收益视图。估值和风险内部使用的价格没有自动定稿权限。
- 同额收盘复核可另存 `recheck`。v1 为复核时刻和对应证券的报价、日线回执时间，v2 用 `closeOffsets`、`dailyOffsets` 相对各自原回执压缩。原金额、观察时间和收盘版本保持不变。无新回执不写入。旧客户端能读原记录，重新保存可能丢失复核字段。
