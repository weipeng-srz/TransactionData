# AI 只读研究接口

供已经部署[本机盯盘](local-monitor.md)的分析进程使用。入口为 `GET /api/ai/research`。仅回环地址 `127.0.0.1`、已指定账户、独立 reader 凭据有效。请求不带 Cookie 和 Origin，不用 writer。默认关闭，拒绝调用方指定账户、路径或上游地址。响应为私有 JSON，禁止共享缓存。

## 从仓库根目录查询

```sh
node web/scripts/monitor.mjs --research
node web/scripts/monitor.mjs --research --section=risk
node web/scripts/monitor.mjs --research --section=replay
node web/scripts/monitor.mjs --research --section=versions
node web/scripts/monitor.mjs --research --section=turnover
node web/scripts/monitor.mjs --research --stock=600000
node web/scripts/monitor.mjs --research --section=l1 --holdings
```

- 默认汇总只读本机库，不改变盯盘计划、已读水位、通知状态、候选榜单或个人数据。未指定证券时，`l1` 给出持仓内沪深代码和逐只查询路径。无持仓时可以单独查询公开沪深代码。
- 指定 `stock` 时读该股公开 L1，单股取数预算 28 秒。摘要的其他模块不重取行情。仅需一项时传 `section`，可选 `l1`、`risk`、`replay`、`versions`、`turnover`。例如 `GET /api/ai/research?section=l1&stock=600000`。证券限定六位沪深代码。可用 `date=YYYY-MM-DD` 或命令行 `--date=YYYY-MM-DD` 锁定交易日，来源仅返回其可用的当日明细，错日不替换。无日期时默认按北京时间 09:15 和交易日历切换。
- `--holdings` 仅由本地脚本展开，按目录并发最多两只，不传持仓数量或账户给上游。汇总 `observed`、`paused`、`unavailable` 只数，保留每只时点。多股查询可能跨越交易截点。不要把分批结果当作同时观测。
- `--version=<本机文件或目录>` 只在[本地离线核验](monitor-versions.md)，路径不发给 Worker。研究版本和账户信号规则分别说明。命令不会自动保存或上传档案。

## 先看时点与缺口，再读数值

返回 `schema=trendsight.research.v1`，`queriedAt` 是本次请求开始的 UTC 时间。各段独立读取，依次核对持仓版本、回放修订、市场时区、采集时点及有效期。跨段比较时若 `holdingsRevision` 不同，重新取同版数据。请求成功仍要检查 `unavailable` 和段内覆盖。分母为零时比率没有定义。

| 段 | 必看字段 | 解释 |
| --- | --- | --- |
| [L1](trade-pivot.md) | `tradeDate`、`asOf`、`lastTime`、`windowEnd`、`audit.mode`、`directionCoverage` | `totals` 按全部、≥300 万、≥500 万元累计，档位重叠。`windows` 是最近与前一段 5/15 分钟，`trend` 按交易时钟分段。方向覆盖按已知方向金额占比计算，未知方向与集合竞价不推断主动方。金额核验暂停时所有净差为 null，缺审计不输出净差。 |
| [风险贡献](portfolio-risk-contribution.md) | `windows[].days`、`groups[].scope`、`total/priced/included`、`coverage`、`rows`、`excluded` | 中美分组，60 和 120 个共同日收益样本。`scope` 按纳入只数标记 full、partial、none。`coverage` 的分母是有效报价市值，漏价需另看 priced。贡献可为负，部分样本仅解释子集。每股列明采集、报价、日 K 时点或排除原因。旧快照须等新版后台实际采集。 |
| [分钟回放](minute-forward-evidence.md) | `version`、`asOf`、`window`、`audit`、`forward`、`coverage`、`simulation` | 最新同一修订，最多 5 页，每页 150 条，累计盘口或变更达到 4,000 条后不再读下一页。`window.coverage` 仅表示读到的记录占比。截断或没有核验账户盘口时不报模拟成交。新增、旧版、补录分开。用 `completeOfConfirmed` 与 `completeOfEligible` 区分全部确认和可回放确认。 |
| [研究版本](monitor-versions.md) | `current`、`groups`、`coverage`、`local` | 当前规则与已记录的初始规则分开。没有提供本机档案时 local 为 null。 |
| [同刻量能](monitor-turnover.md) | `tradeDate`、`expectedTime`、`validUntil`、`eligible/covered`、`holdings[].status` | 后台保存的沪深持仓量能。仅 ready 表示该股在目标截点四项齐备。 |

错误参数或重复参数返回 400，凭据不符返回 401，服务关闭返回 404，方法不符返回 405。单段读取失败时保留其他段，失败段标为 unavailable。L1 可审计但应暂停净差时标为 paused。此时不要用买卖分项自行恢复净差。

实现见[路由与角色](../web/app/lib/monitorService.ts)、[聚合与 L1](../web/app/lib/monitorResearch.ts)、[只读风险](../web/app/lib/monitorRisk.ts)、[回放](../web/app/lib/monitorReplay.ts)、[规则版本](../web/app/lib/monitorVersions.ts)和[本地命令](../web/scripts/monitor.mjs)。
