# 美股分时段 K 线

已识别的美股在[首屏日 K 加载失败](stock-initial-load.md)时也能展开分时段面板。只在展开后请求该证券的时段数据。证券尚未识别、日 K 加载中或进入沪深个股时不提供该备用入口。

打开[美股个股页](../web/app/page.tsx)，进入「行情与技术」，在日 K 图顶部展开 **美股分时段 K 线**。图中显示各时段已结束的 5 分钟 K 线。持仓估值、收益、收盘核验、风险计算和买卖信号各自使用原有证据，切换图表不会改变这些结果。

## 查看行情

首次展开默认显示「全部」。点「夜盘」「盘前」「盘中」或「盘后」可只看一段。按钮上的数字是已取得的 K 线根数。切换后选中该时段的最后一根。[单根详情](../web/app/components/USSessionDetail.tsx)列出美东日期、起始时间、周期、开高低收（美元）、成交量（股）和来源。面板顶部的采集时间只说明数据截至何时。

| 操作 | 触控和鼠标 | 键盘与滚轮 |
| --- | --- | --- |
| 逐根查看 | 轻点、横向滑动或移动鼠标 | 图表获取焦点后按左右方向键，`Home` 和 `End` 跳至首尾 |
| 缩放 | 点「＋」「−」，点「复位」看全段 | 按住 `Ctrl` 或 `⌘` 滚动 |
| 平移 | 放大后拖动下方滑杆 | 按住 `Shift` 滚动 |
| 浏览页面 | 纵向滑动 | 直接滚动 |

点「刷新」重新取数。面板展开且页面可见时，每次请求结束后约 60 秒再取一次，隐藏页面或收起面板会停止轮询。历史选点按时间固定。选末根、按 End 或点「回到最新」会恢复跟随新 K 线并保留缩放。采集时间采用美东时间。请求失败若保留同证券上次成功的数据，界面会标出上次采集时间。

**怎样判断缺口**　[图中](../web/app/components/USSessionChart.tsx)每根等宽，底部短线和「间隔」计数提示当前视窗中相邻 K 线的时间不连续。两根相邻的 K 线可能相隔数小时。休市、无量、数据源未覆盖或记录未通过核验都可能留下空档。某个时段为 0 根时，可展开「数据来源与缺口」查看已有说明。空档不补价格，也不能据此认定没有成交。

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

同域请求 [`GET /api/us-sessions?code=TSLA`](../web/app/api/us-sessions/route.ts) 只接受一个 `code` 参数。使用大写美股代码，如 `TSLA`，无需持仓键前缀。响应为 `Cache-Control: no-store`，只传输公开行情。字段以[数据类型](../web/app/lib/usSessionTypes.ts)为准。

| 字段 | 含义 |
| --- | --- |
| `code`、`asOf` | 请求证券和本次数据的 UTC 截止时刻 |
| `bars`、`issues` | 按时间排列的 K 线数组和来源、异常提示列表。成功响应允许空数组 |
| `at`、`date`、`time` | 同一根 K 线的 UTC 起点、美东自然日和美东时分 |
| `session`、`minutes`、`source` | 时段标识 `overnight`、`pre`、`regular` 或 `post`，区间分钟数及数据来源 |
| `open`、`high`、`low`、`close`、`volume` | 开高低收均为正数，最高最低覆盖开收，成交股数为正整数 |

只接收截止时刻已经结束且完全位于同一时段的 K 线。形成中、插值、零量、已知撤销区间和不合格的时间或价量记录不得展示。[浏览器读取](../web/app/components/useUSSessions.ts)还会检查证券、时序和区间重叠，拒绝采集时点倒退的响应。

请求参数异常返回 400，请求取消返回 499，所有已尝试的数据源均失败或路由处理异常返回 502，路由超时返回 504。数据源正常返回但没有有效成交记录时，接口返回 200 和空列表，前端按本次结果显示缺口。

### 数据来源与降级

- [Robinhood 适配器](../web/app/lib/usSessionRobinhood.ts)读取滚动一天的 5 分钟数据，要求 `bounds=24_5`、`interpolated=false`，源端时段须与本地日历一致。同刻量价冲突时丢弃该批来源。示例见 [TSLA 源端查询](https://api.robinhood.com/marketdata/historicals/TSLA/?interval=5minute&span=day&bounds=24_5)。
- 最近一场盘中已开始至少 5 分钟且主源没有该场有效记录，才在剩余时限内尝试 [Yahoo Finance](../web/app/lib/usSessionYahoo.ts)。仅接收经核对的盘前、盘中和盘后 5 分钟 K 线。按整场选源，已有该场数据时不跨源补零散缺口。
- [服务端](../web/app/lib/usSessionService.ts)采集总时限 8 秒。在同一分钟内，Worker 可按证券复用不足 10 秒的已完成结果，保留原 `asOf`。当正在交易的时段已有数据、最后一根的结束时间落后至少 20 分钟时，在 `issues` 中单列提醒。

### 验证

在 `web/` 运行 `node --experimental-strip-types --test tests/{stock-chart-evidence,us-session-isolation}.test.mjs`。用[分时面板回归](../web/tests/stock-chart-evidence.test.mjs)核对前一交易日、异价、缺口和日 K 备用价，用[隔离回归](../web/tests/us-session-isolation.test.mjs)验证正常及提前收盘时，与常规末分钟同价且时间标签相同的 5 分钟盘后 K 仍不能确认分钟信号。

在 `web/` 运行 `node --experimental-strip-types --test tests/us-session-*.test.mjs`。重点复查[时段边界与夏令时](../web/tests/us-session-clock.test.mjs)、[Robinhood 非插值记录](../web/tests/us-session-robinhood.test.mjs)、[Yahoo Finance 身份和时段](../web/tests/us-session-yahoo.test.mjs)、[跨日分组与去重](../web/tests/us-session-service.test.mjs)、[请求与重试](../web/tests/us-session-client.test.mjs)、[接口输入](../web/tests/us-session-api.test.mjs)和[信号隔离](../web/tests/us-session-isolation.test.mjs)。

2026-12-31 美东 01:43，直接调用本地源码中的 GET 处理器读取公开行情。TSLA 的夜盘、盘前、盘中、盘后分别返回 68、66、78、48 根，合计 260 根。AXTC 分别返回 0、1、9、1 根，接口报告夜盘缺失和其余时段空档。这是当次观测，随时间、证券和来源可用性变化。
