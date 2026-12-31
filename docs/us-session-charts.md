# 美股分时段 K 线

已识别的美股在[首屏日 K 加载失败](stock-initial-load.md)时也能展开分时段面板。只在展开后请求该证券的时段数据。证券尚未识别、日 K 加载中或进入沪深个股时不提供该备用入口。

打开[美股个股页](../web/app/page.tsx)，进入「行情与技术」，在日 K 图顶部展开 **美股分时段 K 线**。图中显示各时段已结束的 5 分钟 K 线。持仓估值、收益、收盘核验、风险计算和买卖信号各自使用原有证据，切换图表不会改变这些结果。

## 查看行情

首次展开默认显示「全部」。点「夜盘」「盘前」「盘中」或「盘后」可只看一段。按钮上的数字是已取得的 K 线根数。下方各场分别显示已获根数、已结束的 5 分钟区间数、已获成交股数及来源。比如「13 / 78」表示 78 个时间格中取得 13 根，股数只合计这 13 根。没有合格记录时成交量显示「—」。即使分子等于分母，也不能据此确认覆盖所有成交场所。切换后选中该时段的最后一根。[单根详情](../web/app/components/USSessionDetail.tsx)列出美东日期、起始时间、周期、开高低收（美元）、成交量（股）和来源。面板顶部的采集时间只说明数据截至何时。

| 操作 | 触控和鼠标 | 键盘与滚轮 |
| --- | --- | --- |
| 逐根查看 | 轻点、横向滑动或移动鼠标 | 图表获取焦点后按左右方向键，`Home` 和 `End` 跳至首尾 |
| 缩放 | 点「＋」「−」，点「复位」看全段 | 按住 `Ctrl` 或 `⌘` 滚动 |
| 平移 | 放大后拖动下方滑杆 | 按住 `Shift` 滚动 |
| 浏览页面 | 纵向滑动 | 直接滚动 |

点「刷新」重新取数。面板展开且页面可见时，每次请求结束后约 60 秒再取一次，隐藏页面或收起面板会停止轮询。历史选点按时间固定。选末根、按 End 或点「回到最新」会恢复跟随新 K 线并保留缩放。采集时间采用美东时间。请求整体失败时标出同证券上次采集时间。仅部分时段的全部来源失败时，面板只在同股同场内沿用原采集时点距本轮截止不超过 3 分钟的记录，并标注各自的美东原时点。刷新不会延长该期限。换场、收到有效空结果或收起面板都会结束沿用。

**怎样判断缺口**　[图中](../web/app/components/USSessionChart.tsx)每根等宽，底部短线和「间隔」计数提示当前视窗中相邻 K 线的时间不连续。两根相邻的 K 线可能相隔数小时。休市、无量、数据源未覆盖或记录未通过核验都可能留下空档。展开「数据来源、量价核对与缺口」可查看缺失原因和不同来源对同一批区间的成交量。空档不补价格，也不能据此认定没有成交。

## 时间与归属

**「全部」可以跨日。** [面板](../web/app/components/USSessionPanel.tsx)按时间排列四个时段各自最近已开始的一场。例如周二美东凌晨 01:00，若周一和周二均开市，就显示周一的盘前、盘中、盘后，以及周一 20:00 开始的周二夜盘。周二夜盘没有可用 K 线时，不用周一夜盘填空。

按纽约当地时间自动处理夏令时。每个区间包含起点，不包含终点。平台按[交易日历](../web/app/lib/equitySessions.ts)和[时段校验](../web/app/lib/usSessionClock.ts)分组。普通交易日的划分与 [Robinhood 图表时段说明](https://robinhood.com/us/en/support/articles/24hour-market/)一致。提前收盘参考 [NYSE 交易日历](https://www.nyse.com/markets/hours-calendars)。

| 选项 | 普通交易日的美东时间 | 核对要点 |
| --- | --- | --- |
| 夜盘 | 前一自然日 20:00 至交易日 04:00 | 午夜前后属同一场，各根保留实际发生日期。周五晚不顺延至周一 |
| 盘前 | 04:00 至 09:30 | 09:30 起的 K 线进入盘中 |
| 盘中 | 09:30 至 16:00 | 提前收盘日截至 13:00 |
| 盘后 | 16:00 至 20:00 | 提前收盘日为 13:00 至 17:00 |

**核对 16:00**　普通交易日，标为 15:55 的 5 分钟 K 线到 16:00 才完整。标为 16:00 的下一根覆盖盘后最初五分钟。原有[常规盘分钟](../web/app/lib/usMinuteSession.ts)按结束时间标记，16:00 仍对应常规盘末分钟。[扩展时段末笔](../web/app/lib/usSessionTrade.ts)则按实际成交时间单列，不能用它拼出一整根 K 线。

## 怎样核对分钟信号

在[分时行情](../web/app/components/RealtimeTradingPanel.tsx)的分钟信号旁查看常规报价、日 K、常规盘 1 分钟 K 和扩展报价各自的状态。展开这行可查看来源、时点、[收盘核验](../web/app/lib/dailyCloseReview.ts)说明和下一次确认条件。此处沿用个股页的核验结果，不会为了显示摘要请求四时段图。

- 「此前交易日」指常规报价的交易日已过。即使上一日的分钟根数齐全，也不能用于当前交易日的实时 B/S。
- 「有缺口」提示常规盘分钟缺失。当天从美东 09:31 开始的单源分钟须连续有效，不能用 5 分钟观察图或扩展报价补齐。双源补缺仍只供查看。
- 「末根异价」表示同日核验发现末分钟收价与收盘价不同。日 K 可以独立定稿，分钟末根仍须核验。收盘后要取得有成交的常规末分钟和对应收盘时刻的常规报价，两者须按美元四位小数相符。提前收盘时按交易日历调整。

暂停原因以分钟 B/S 旁的提示为准。单看 5 分钟图末根与页头报价的差异，无法判定 1 分钟证据是否存在缺口或异价。

## 接口与核验

同域请求 [`GET /api/us-sessions?code=TSLA`](../web/app/api/us-sessions/route.ts) 只接受一个 `code` 参数。使用大写美股代码，如 `TSLA`，无需持仓键前缀。响应为 `Cache-Control: no-store`，不传输上游凭据或账户信息。字段以[数据类型](../web/app/lib/usSessionTypes.ts)为准。

| 字段 | 含义 |
| --- | --- |
| `code`、`asOf` | 请求证券和本次数据的 UTC 截止时刻 |
| `bars`、`issues` | 按时间排列的 K 线数组和来源、异常提示列表。成功响应允许空数组 |
| `unavailable`（可选） | 已经过至少一个完整区间、但没有一个适用来源成功响应的时段名数组。上游正常返回空场时不标记。响应本身不含前端沿用的旧记录 |
| `at`、`date`、`time` | 同一根 K 线的 UTC 起点、美东自然日和美东时分 |
| `session`、`minutes`、`source` | 时段标识 `overnight`、`pre`、`regular` 或 `post`，区间分钟数及数据来源 |
| `open`、`high`、`low`、`close`、`volume` | 开高低收均为正数，最高最低覆盖开收，成交股数为正整数 |

只接收截止时刻已经结束且完全位于同一时段的 K 线。形成中、插值、零量、已知撤销区间和不合格的时间或价量记录不得展示。[浏览器读取](../web/app/components/useUSSessions.ts)与服务端共用最近场次划分，拒收串股、跨场、非 5 分钟网格、区间重叠、同场混源以及采集时点倒退的响应。

请求参数异常返回 400，请求取消返回 499，所有已尝试的数据源均失败或路由处理异常返回 502，路由超时返回 504。数据源正常返回但没有有效成交记录时，接口返回 200 和空列表，前端按本次结果显示缺口。

### 数据来源与降级

[选源服务](../web/app/lib/usSessionService.ts)按整场比较。备用源可接管空场。已有记录时，候选须覆盖所有原时点且增加根数，同刻两根的高低价区间不相交且间距超过较低区间最高价的 1% 时不切换。1% 是本图的异常保护阈值。覆盖相同时保留原源，已开启的授权源可在通过同样价格检查后优先，夜盘同覆盖时优先 BOATS。任一场只取一套 OHLCV，绝不把多源成交量相加，也不按成交量大小选源。

- [Robinhood](../web/app/lib/usSessionRobinhood.ts)读取滚动一天的 5 分钟数据，要求 `bounds=24_5`、`interpolated=false` 和时段一致。同刻量价冲突拒绝整批。网络错误、超时或 5xx 时仅再查一次同源周窗口，仍筛选最近场次。拒绝访问、限流或证券不匹配时不重试。示例见 [TSLA 公开查询](https://api.robinhood.com/marketdata/historicals/TSLA/?interval=5minute&span=day&bounds=24_5)。
- [新浪美股](../web/app/lib/usSessionSina.ts)在最近一场常规盘已有完整区间时并行读取 5 分钟 K。按请求证券校验 JSONP 外壳及行内显式标识。上游通常不逐行返回代码，回调名只证明请求对应关系。美东结束时标回退 5 分钟，按夏令时、冬令时和提前收盘日复核。即使根数相同，场所覆盖或拍卖归属等差异仍可能造成量差。
- 盘前、盘中或盘后任一场有未覆盖的完整区间时，尝试 [Yahoo Finance](../web/app/lib/usSessionYahoo.ts) 的 5 日窗口。只采纳当前目标场次。当地访问失败或扩展时段只返回零量时可能没有补充。
- [Alpaca](../web/app/lib/usSessionAlpaca.ts) 默认关闭。启用后独立请求 [SIP 与 BOATS 的原始 5 分钟历史数据](https://docs.alpaca.markets/us/reference/stockbars)，禁用复权和曾用名映射。使用包含终点的查询时扣除末端 1 毫秒，翻页不完整时不采用该批。延迟模式按已结束至少 15 分钟的区间截取，来源名标延迟。[SIP 夜间交易所数据](https://docs.alpaca.markets/us/docs/nms-exchanges-235-overnight-dec-6-2026-faq)从 2026-12-06 美东 21:00 起按交易日开放，[BOATS](https://docs.alpaca.markets/us/docs/245-trading-for-trading-api) 夜间从 20:00 起。两者分别代表不同场所。配置和展示授权见 [Web 指南](../web/README.md#日常命令)。

服务总时限 8 秒。Robinhood 日窗口 3.5 秒、备用周窗口 2.2 秒，新浪 2.2 秒，授权源各 3 秒，Yahoo 1.9 秒。各次请求与取消独立。Worker 在同一分钟内按证券与授权模式复用不足 10 秒的已完成成功快照，保留原 `asOf`。首根未结束与无可核记录分别说明。交易中的时段已有数据但末根结束时间落后至少 20 分钟时提示。量差只比较同刻区间，详情中的两源小计可能与各自整场总量不同。

### 行业来源对照

[Databento](https://databento.com/overnight-equities) 提供交易所和 Blue Ocean 的分场所数据，适合需要逐笔复核和独立归档的部署。[Massive](https://massive.com/knowledge-base/article/does-massive-offer-pre-market-and-after-hours-data) 提供扩展时段聚合，部分只有零股交易的区间可能没有 K 线。两者本次只作选型对照。选用 Alpaca 作为可选授权源是因为同一历史接口能明确指定 SIP 和 BOATS，适配现有 5 分钟请求。单一场所的量、延迟行情和全市场成交量不能等同。

### 验证

在 `web/` 运行 `node --experimental-strip-types --test tests/{stock-chart-evidence,us-session-isolation}.test.mjs`。用[分时面板回归](../web/tests/stock-chart-evidence.test.mjs)核对前一交易日、异价、缺口和日 K 备用价，用[隔离回归](../web/tests/us-session-isolation.test.mjs)验证正常及提前收盘时，与常规末分钟同价且时间标签相同的 5 分钟盘后 K 仍不能确认分钟信号。

在 `web/` 运行 `node --experimental-strip-types --test tests/us-session-*.test.mjs`。重点复查[新增来源、授权与重试](../web/tests/us-session-providers.test.mjs)、[时段边界与夏令时](../web/tests/us-session-clock.test.mjs)、[Robinhood 非插值记录](../web/tests/us-session-robinhood.test.mjs)、[Yahoo Finance 身份和时段](../web/tests/us-session-yahoo.test.mjs)、[跨日分组与去重](../web/tests/us-session-service.test.mjs)、[请求与重试](../web/tests/us-session-client.test.mjs)、[接口输入](../web/tests/us-session-api.test.mjs)和[信号隔离](../web/tests/us-session-isolation.test.mjs)。

打包后在 `web/` 运行 `TRENDSIGHT_E2E_CHROME=1 pnpm test:e2e us-sessions.spec.mjs`，用[离线浏览器回归](../web/e2e/us-sessions.spec.mjs)复核桌面、小屏、跨午夜股数、切换时段不重复请求、单场中断与空结果恢复。

2026-12-31 美东 01:43，直接调用本地源码中的 GET 处理器读取公开行情。TSLA 的夜盘、盘前、盘中、盘后分别返回 68、66、78、48 根，合计 260 根。AXTC 分别返回 0、1、9、1 根，接口报告夜盘缺失和其余时段空档。这是当次观测，随时间、证券和来源可用性变化。
