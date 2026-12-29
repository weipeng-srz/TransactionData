# 沪深持仓同刻量能

[本地盯盘](local-monitor.md)运行时，关闭页面仍会采集账户中在持的沪深 A 股。预热范围不含美股、基金、北交所证券、仅自选或已清仓股票。该功能沿用现有的本地 Worker、账户绑定和 D1 迁移 0008。更新已有实例时，Worker 和常驻的 [monitor.mjs](../web/scripts/monitor.mjs) 都要换到新版本并重启。旧脚本不会消费新队列。

## 如何判断是否可用

在持仓页看实际交易日、北京时间截点和来源。“后台预热”表示登录账户的后台快照被复用。“行情直取”表示页面走公开行情读取链路，这条链路也可复用当分钟的公共缓存。展开可查交易日样本、累计股数和金额，以及腾讯提供的流通股本与报价时刻。行业与同行仍在展开时读取，不占用后台队列。

在仓库根目录运行 `node web/scripts/monitor.mjs --research --section=turnover` 即可读取已存快照。脚本用本地 reader 身份请求[只读研究接口](../web/app/lib/monitorResearch.ts) 的 `GET /api/ai/research?section=turnover`，不推进采集。查看返回的 `turnover` 字段。

| 字段 | 含义 |
| --- | --- |
| `tradeDate`、`expectedTime`、`validUntil` | 应有交易日、最近完整的 5 分钟截点、当前截点的有效期上限。时钟按北京时间，带日期的 ISO 时间戳为 UTC。 |
| `holdingsRevision`、`totalPositions`、`eligible`、`covered` | 账户持仓版本、全部在持数量、符合本口径的数量、四项指标全部齐备且截点一致的数量。覆盖率用 `covered / eligible`，分母为零时无适用样本。 |
| `holdings[].status` | `ready` 当期齐全，`partial` 当期缺项，`delayed` 仅有较早截点，`waiting` 首根尚未结束，`unavailable` 尚未采到或无法核验。 |
| `attemptedAt`、`reading.updatedAt`、`reading.turnover.time` | 最近尝试时间、该份行情的原读取时间、实际累计到的截点。失败重试可能只更新第一项，需另看 `error` 与各指标的缺失原因。 |

[网页接口](../web/app/api/holding-turnover/route.ts) `GET /api/holding-turnover?code=600000&scope=amount` 同时返回量、额、VWAP 和换手。省略 `scope` 时还读取同行。顶层 `freshness` 包含 `origin`（`monitor` 或 `provider`）、`expectedTime`、`status` 和 `validUntil`，只有当期齐全才发出有效期。页面在可见时自动检查更新，已取得完整截点时等到有效期结束再取。失败仍可手动重试。后台停机、截点过期或缺项时会尝试公开行情，旧值保留原时间并标注延迟或旧值。

## 调度与计算

1. [计划器](../web/app/lib/monitorStore.ts) 的 `turnovers` 单独列出到期代码。调度脚本以两个并发任务通过 writer 的 `POST /api/monitor/tick?turnover=600000` 采集，不占用持仓报价的六个名额。单个失败不打断其余股票。
2. [采集器](../web/app/lib/monitorTurnover.ts) 在 09:35 后按完整 5 分钟 K 更新，11:30 截点沿用到 13:05，收盘为 15:00。休市日沿用上一交易日收盘，交易日首根前不冒用昨日数据。新交易日、新截点或持仓版本变化触发重新采集。缺项或失败通常 60 秒后再试，11:40 至 13:00、15:20 后及休市日降至每 15 分钟。新截点不受等待间隔限制。
3. [行情来源](../web/app/lib/holdingTurnoverSource.ts) 为新浪个股 5 分钟 K 和腾讯同日流通 A 股本。[同刻计算](../web/app/lib/holdingTurnover.ts) 分别以此前 20 个交易日同一截点累计额、累计股数的中位数为基准。缺根、重复、无成交导致有效样本不足时不报对应倍数。VWAP 为累计元数除以累计股数，截点换手率为累计股数除以同日流通 A 股本再乘 100。腾讯报价换手按原时刻另列。
4. D1 的 `monitor_snapshots` 以账户和 `turnover-代码` 分开保存。写入时检查持仓版本及原快照时间。清仓、修改持仓或其他请求已提交时，旧响应无法覆盖当前版本。任务只写量能快照，不修改正式交易、持仓账本或分钟信号。它不会为停机期间补出未采到的历史快照。

在 `web/` 运行定向回归，覆盖同刻样本、账户隔离、跨日、午休、延迟、持仓版本变化及页面自动刷新。

```sh
node --experimental-strip-types --test tests/{holding-turnover,holding-turnover-lifecycle,monitor-service,api-request-integrity}.test.mjs
```
