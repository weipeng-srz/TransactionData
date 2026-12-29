# 网页复用后台选股榜单

## 使用方式

打开 `/screener` 或 `/screener?market=US`，页面优先读取当前登录账户、当前市场及当前评分模型的后台榜单。首次没有可复用版本时，沿用网页原有的会话断点和扫描流程。工作台候选使用同一个只读接口。后台配置见[本地监控说明](local-monitor.md)。

- **重新读取后台榜单**优先选取同一评分交易日已结束的轮次。后台新一轮开始后，保留上一轮的版本索引。没有可用终版时，展示本轮已保存的阶段结果。
- **查看后台新轮进度**读取最新一轮已入库的结果。全市场、沪深主板、尾盘主板、策略和门槛筛选都在当前榜单本地执行。切换筛选不会提交补评，也不会把另一轮股票合入当前榜单。
- **新扫描**单独发起一次网页扫描。网页自行建立的轮次继续使用原有的断点和分批评分。
- 榜单显示报价开始时间、报价有效期、评分截止、版本、批次数和实际覆盖率。A 股使用北京时间，美股使用美东时间。收盘快照、跨时点续扫、报价过期或最近一次后台更新失败时，仅供回看，停用当前候选核验与留存。美股还需匹配最近已结束的常规盘评分日。
- 本轮结束表示报价分页已齐且待评队列已耗尽。日 K 不足、口径待核验和失败证券仍计入分母。主板分母按本轮全体目标的代码计算，美股分母按扩展门槛内证券计算。筛后结果另受机会分、质量档、策略等条件限制。
- 桌面后台榜单每次展示 60 行，同行明细每次展示 100 行，可继续展开。筛选、排序、覆盖率及留存上限都按全部命中项计算。列表保留至多 21 根日 K，打开详情时按版本和证券代码取原始批次，使用该版最终策略与阶段排名。

## 会话接口与隔离

由 [GET 入口](../web/app/api/screener/route.ts) 分派到[会话榜单处理器](../web/app/api/screener/monitorRanking.ts)。浏览器使用本站登录 Cookie，服务器从会话取得用户 ID。可传 `X-TrendSight-Account` 校验页面账户是否变化。查询不接受自选用户 ID 或补评控制参数。后台服务凭据无需交给网页。返回 `private, no-store`，这些数据不进入浏览器公共行情缓存。

| GET 请求 | 结果 |
| --- | --- |
| `/api/screener?market=CN&source=monitor` | 已结束的同日榜单优先，次选阶段榜单 |
| `/api/screener?market=US&source=monitor&snapshot=latest` | 只读最新一轮 |
| `/api/screener?market=CN&source=monitor&version=<版本 UUID>&symbol=<证券代码>` | 锁定版本的原始证券明细 |

首次页面请求沿用 `Accept: application/x-ndjson` 和 `X-TrendSight-Round: new`，增加 `X-TrendSight-Prefer: monitor`。命中时直接返回分块传输的 JSON 文档，未命中才进入原有 NDJSON 流。显式只读未命中返回 404，账户失效返回 401，加载异常返回 503。请求失败时保留现有结果，不自动开启第二次扫描。

[后台持久化](../web/app/lib/monitorStore.ts)在同一次条件更新中保存上一轮完成的轻量指针。[榜单读取](../web/app/lib/monitorScan.ts)按用户和市场隔离读取版本索引，沿用 6 小时索引、9 小时原始批次保留期。保留期不延长报价时效。响应中的 `diagnostics.monitor` 提供版本与时点，`diagnostics.round.token` 为空，后台断点不下发。冷启动按原顺序校验各批次，最后一批统一生成策略证据和排名。中间状态不对外发布。

## 离线回归

在 `web/` 使用 Node 22 运行以下命令。测试使用内存 SQLite 和合成样本，不连接真实行情或写正式账户。

```sh
node --experimental-strip-types --test tests/monitor-rankings.test.mjs tests/screener-request-lifecycle.test.mjs tests/screener-rounds.test.mjs tests/candidate-validation.test.mjs
```

[榜单测试](../web/tests/monitor-rankings.test.mjs)覆盖 155 个压缩批次、5,568/5,575 只评分、3,186 只沪深主板目标、模型漂移、跨账户访问、原始详情、重启恢复和到期拒绝。[网页测试](../web/tests/screener-request-lifecycle.test.mjs)验证切换主板不会启动补评，读取后台进度和主动新扫描分离。
