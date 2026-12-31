# Mac 本地盯盘与 AI 只读接口

[Node 调度程序](../web/scripts/monitor.mjs)由当前 macOS 用户的 LaunchAgent 运行。它通过回环地址请求[本地 Worker](../web/app/lib/monitorService.ts)，无需 Dia、可见标签页或浏览器登录态。指向一个明确指定的本地账户，只采集账本中仍持有的证券。仅自选股票仍由页面采集。机器睡眠、退出 macOS 登录、Worker 停止或断网都可能形成缺口。

## 日常检查

### 按市场日核对盯盘质量

在配置了只读凭据的本机，从仓库根目录运行 `node web/scripts/monitor.mjs --quality`。持仓信号时间线的「本机盯盘质量」也提供命令与口径。命令只请求[脱敏质量概览](../web/app/lib/monitorQuality.ts)，再读取本机已有调度状态。不会启动采集、投递通知或推进已读水位。输出隐去账户、证券、金额、原始消息和路径，仍含数量与时段。

| 先看 | 解释与复查 |
| --- | --- |
| `monitor` 与 `scheduler` | 心跳超过 90 秒时检查后台。没有心跳表示未记录，无法断定从未开启。调度本机的 `lastSuccess`、`lastRecovery` 分别表示最近成功轮次和最近恢复区间。无记录显示 null。请求失败和缺日 K、缺报价、估值受阻分别列在 `lastInterval`，仅指最近一次记录间隔，跨市场，不能当作全日累计。 |
| `markets[].date / sessions / status` | A 股取北京自然日，美股取美东自然日。休市和日历未知时没有常规分钟分母。开市前、无在持样本、尚未采集、采集失败与覆盖缺口单列。 |
| `capture` | 只核对当前持仓版本在当天保存的各股最新快照。一次快照两路失败只计一个 `failed`。`eligible`、`lastEligibleAt` 表示这些快照中当日有资格提交分钟观察的数量与最晚采集时刻。已被覆盖的旧成功快照无法追溯。 |
| `minutes` | 分母为当前在持证券的已到期常规分钟，单位是证券分钟。核验通过的无信号分钟也计入 `verified`。按缺口起止分钟与类别展开 `gaps`，有评估但缺行记 `missing`，无审计或连续性不足记 `unknown`。沪深按实际提供情况处理 14:58、14:59，美股遵守半日收盘。含页面和后台补采，不能据此推算全日在线率。 |
| `delivery` | 按触发市场日读取整个账户的分钟记录，含自选。首确从触发 K 结束起计 120 秒，账户接收及时、迟到、初始化、补缺、未知分列。系统通知只认匹配回执。撤回、恢复和重传可重叠。在时间线筛选市场与分钟周期查看明细，页面的已加载统计可能只含一部分。 |

本机无 reader、未启用服务、连接失败或权限不符时，命令返回非零状态，`markets=null`，不会回退输出普通简报。服务端缺少调度文件时只显示数据库证据，命令从执行机器的配置目录补充调度记录。参见[接口契约](data-formats.md#本机盯盘接口)、[读权限与跨页验证](../web/tests/monitor-service.test.mjs)和[受控断连演练](../web/tests/monitor-health.test.mjs)。

### 核对账户明细

先用 `--brief` 核实心跳和持仓修订，再读[研究摘要](monitor-research.md)。切换主板可直接使用[同一后台榜单](monitor-rankings.md)。[量能预热](monitor-turnover.md)和[分钟证据](minute-forward-evidence.md)由新版调度与 Worker 配合采集。投递异常时按[恢复说明](signal-delivery-recovery.md)检查。

在已配置的机器上，从仓库根目录运行。命令以 JSON 输出账户信息，避免贴到公共日志中。

```sh
node web/scripts/monitor.mjs --brief
node web/scripts/monitor.mjs --brief --after=0
node web/scripts/monitor.mjs --research
node web/scripts/monitor.mjs --research --section=replay
node web/scripts/monitor.mjs --research --section=l1 --holdings
node web/scripts/monitor.mjs --history
node web/scripts/monitor.mjs --archive | node web/scripts/verify-signal-archive.mjs
launchctl print "gui/$(id -u)/local.trendsight.monitor"
```

- 首次请求看最新 100 条变更。增量消费者保存 `signals.next`，以后传 `--after=<上次游标>`。按 `cursor` 去重，处理成功后推进游标。带版本变更从 0 开始，有 `hasMore` 就继续。先查 `signals.history.complete`，缺版本的历史只能从原始快照取得。回执可能晚于游标，另核对 `notices`。
- 先查 `monitor.heartbeat`，90 秒内有调度心跳才显示 `running`。然后逐只看 `stale`、`capturedAt`、`snapshot.date` 和实际行情时间。心跳只能说明调度在工作。美股 `marketSession` 表示时钟所处时段，`session` 标明常规价格口径。核对盘前、夜盘和盘后报价要看 `sessionQuote.tradedAt`、`ageSeconds` 和 `stale`。只有采集时间、没有可核实的末笔成交时间时，不能算作 `counts.extendedFresh`。
- 分开核对可估值 `counts.valuations` 与可计入日盈亏 `dayProfits`。对照 `counts.holdings`、已解释时点 `accountedMinutes`、`continuousMinutes`、`minutes` 和 `signalEligible`。连续的前一交易日分钟可以用于检查完整性。未开盘时当前分钟判断可为零。缺少 `coverage` 表示对应交易日没有保存的分钟评估证据。以上指标按 `regularStale` 排除常规行情过期项。查同日已核验的历史收盘及盈亏用 `counts.settled`，按市场与日期核对。停采不会延长报价和信号的有效期。20、60、120 日风险另查 `scope`、未报价数及排除原因。`partial` 的覆盖比例以有报价的市值为分母，样本波动和贡献不能代表全仓。
- 看 `counts.pending` 检查 Worker 已落库但尚未确认的采集批次。该数字不包含浏览器尚未上传的批次。到时间线对照首次确认、入队、账户接收和 macOS 通知送达。未确认通知送达时保持未知。分钟变更按 `timing.status` 区分及时、迟到、初始化、补缺和未知。`lateStage` 可定位首次超出 120 秒的环节，`retried` 和 `noticeLate` 分别检查重传和系统通知迟到。
- 新仓核对 `holdingsRevision`、`positionUpdatedAt`、交易日和币种。检查当日成交录入后 `snapshot.profit` 是否按买入成交价归因。缺日 K 或前收证据时看 `estimatedProfit` 和 `profitIssue`。跨日历史账本、税费与券商对账不在本服务内。导入余额后看 `snapshot.attribution`，未解释的数量变化会同时阻止正式盈亏和估算。美股除息核对 `snapshot.evidence.distribution` 的原始前收、除息参考价和理论税前现金。计划发放日不代表券商已入账。

## 全量信号与候选

持仓信号时间线中的“下载全部原始信号与校验清单”由服务端生成 NDJSON，独立于页面筛选和已加载页数。筛选 CSV 保留原有行为。文件包含个人交易记录，应存放在私有目录。打开终端运行 `node web/scripts/verify-signal-archive.mjs 文件路径` 检查总页数、逐页 SHA-256、各表行数和结尾清单。校验用于检测损坏，文件来源仍需单独核对。

脚本 `--history` 返回原始表的一页，按 `--history --cursor=<next>` 读到 `next=null`。同一快照可重读指定页。修订、已读水位或通知数变化会使旧游标失效。收到 409、下载被截断、没有清单或校验失败时丢弃本轮并重新下载。原始信号归档不含登录凭据、持仓账本或完整数据库，升级前仍需备份 D1。

[研究回放](minute-forward-evidence.md#只读回放的筛选和续读)默认只读一个窗口。可附 `--date=YYYY-MM-DD`、`--stock=<证券键>`、`--rule-version=<规则版本>`，保留筛选条件，按 `--cursor=<window.next>` 手动续读。要自动读取剩余窗口，使用 `node web/scripts/monitor.mjs --research --section=replay --all`，不可同时传 `--cursor`。脚本先重读首页，只复用同一来源、reader、账户、修订和筛选条件的续页摘要。缓存文件为配置目录中的 `replay-windows.json`（权限 0600），不写 D1。分窗读完仍不能合并推算全量策略胜率。

候选摘要展示每市场前 12 名。跟随 `batch.evidencePath` 用 reader 读取这一版本的全部排名，续页用 `/api/ai/candidates?market=CN&cursor=<next>`，美股改为 US。用 `scored`、`pending`、`failed`、`excluded` 对照 `eligible`。美股还要区分扩展池与涨幅榜报价总数。没有历史策略事件的已评分股票仍保留评分依据。只读调用不推进评分。当日未续扫的沪深批次可跟随 `batch.refreshPath` 单独查询前 12 名的最新量价、VWAP 和两根 5 分钟收价。`finalists` 显示本次证据和缺口，原始评分价格与全市场排名不变。

## 更新已有实例

1. 核对当前服务使用的端口、工作目录、持久化路径、账户和独立密钥目录。停调度与 Worker，备份原始 D1、环境配置和旧构建。构建会清空 dist，切勿覆盖唯一一份配置。
2. 复用原有持久化目录，按下方构建和迁移命令确认已应用至 [0010](../web/drizzle/0010_signal_confirmation_window.sql)。[0009](../web/drizzle/0009_monitor_earnings.sql) 提供收盘观察表，0010 按账户、周期和首次确认时刻为两分钟提醒查询建立索引。无需为本次升级创建新账户、重跑 `--init` 或重复安装 LaunchAgent。只在能访问日志源的 Worker 上启用可选[日志绑定](trade-intel.md)。该绑定独立于盯盘账户设置。
3. 重连原环境，先启动 Worker，再重启指向新版脚本的原调度程序。检查 `--brief` 的心跳与账户版本、`--research` 各段时点及 `unavailable`。历史风险快照可能要等首次成功采集。观察 `replay.forward.current`，不要补写缺失的旧证据。
4. 检查榜单版本、切换板块请求数、预热截点和日志预览。用已登录网页会话请求 `HEAD /api/trade-intel`，204 仅表明绑定有效。另用 GET 预览验证日志来源，无需确认导入。已有持仓若不符合严格读写契约，应先[导出并预览修复](position-recovery.md)。

## 首次部署

首次使用前先核对[发布版本](#发布核对与回滚)。

先确认工作台使用的账户 ID 和本地 D1 目录。用单独的本地测试账户验证后再切换。下列命令在 `web/` 运行，适用于新的本地实例。已有实例须沿用原目录、配置和端口，在停服备份后应用新增迁移。不要启动第二个指向同一持久化目录的 Wrangler 实例。

```sh
pnpm build
pnpm db:migrate:local
MONITOR_ACCOUNT='<本地用户 ID>' node scripts/monitor.mjs --init
ln -s "$HOME/.config/trendsight/monitor.env" dist/server/.dev.vars
pnpm exec wrangler dev --local --config dist/server/wrangler.json --persist-to "$PWD/.wrangler/state" --ip 127.0.0.1 --port 3000
```

`--init` 在用户目录下创建独立的 reader、writer 和只含账户 ID 及两把凭据摘要的 monitor.env，拒绝覆盖已有文件。只把 reader 交给需要读取该账户的进程。使用 `MONITOR_HOME` 可指定配置目录，`MONITOR_PORT` 可指定本地端口。重新构建会清空 dist，切换版本时要给新 Worker 重新关联配置并核对实际数据库。已有 `.dev.vars` 时合并配置，保留原有变量。不要把令牌放入 URL、仓库、日志或 plist。

另开终端在 `web/` 验证一次，再安装调度程序。

```sh
node scripts/monitor.mjs --once
node scripts/monitor.mjs --brief
node scripts/monitor.mjs --install --notify
```

- `--once` 会采集已到期的证券和候选并保存观察，若本轮有收盘任务，等证券队列处理完再尝试写收益日历。无参数时持续调度。`--brief` 只读，禁止把读取动作当作确认或标已读。
- 安装会创建 `~/Library/LaunchAgents/local.trendsight.monitor.plist` 并加载。它依赖已在运行的本地 Worker，Worker 本身也需通过已有启动项或其他方式常驻。程序使用安装时的 Node 和脚本路径，建议使用稳定路径或指向当前版本的符号链接。
- `--notify` 开启本机通知，会在 macOS 通知中心显示证券、市场时间和确认标签。只有能查回相同事件 ID 和系统实际送达时间才写回。系统权限、专注模式和通知中心可用性会影响结果。该回执不证明有人阅读。仅尝试最近 120 秒内、未撤销或失效、非初始化和非补缺的分钟首次确认。超出窗口不补发陈旧通知。
- 错误日志位于配置目录的 `monitor.log`。用 `launchctl kickstart -k "gui/$(id -u)/local.trendsight.monitor"` 重启调度。停用时运行 `launchctl bootout "gui/$(id -u)/local.trendsight.monitor"` 并移走对应的 LaunchAgent 文件。撤销接口访问还需移除 Worker 上的对应配置并重启。

## 采集与恢复

### 监听和调度诊断

`--health` 的 `captures` 是本轮发布统计窗口内的次数。分别查看已存快照 `stored`、被版本或并发保护挡下的 `superseded`、缺日线 `dailyMissing`、缺报价 `quoteMissing` 和估值未核验 `valuationBlocked`。缺失项可以重叠。重启补采期间被拒写的项会在下一轮重读计划后再查，已移出持仓的证券仅处理待投递项。调度运行正常也要结合 `--brief` 及风险窗口查看数据覆盖。

沪深交易与午休时，`regularStale` 同时核对报价日期、时刻与实际延迟。午休以 11:30 为参照。采集时间晚于快照落库时间的异常数据不计为新鲜。

本机 Wrangler 的 Node 父进程存活不保证 workerd 仍在监听。先在仓库根运行 `node web/scripts/monitor.mjs --health`，无需 Worker 在线。检查 `MONITOR_HOME`（默认 `~/.config/trendsight`）下的 `scheduler.json` 和 `requests.jsonl`。时间均为 UTC。前者原子更新，后者记录各窗口请求次数、总耗时、最大耗时、失败数和调度 RSS。失败或 ≥5 秒的请求另记类别、HTTP 状态或异常类型。不记录查询值、账户、证券、凭据或响应正文。JSONL 超过 4 MiB 后轮转保留一份。

| 状态 | 含义 |
| --- | --- |
| `unknown` / `stale` | 尚无可读状态或采样超过 90 秒、时钟异常 |
| `degraded` | 计划失败或持仓请求拒连，约 2 秒后重试 |
| `recovering` | 常驻进程启动或断线后，writer 用 `?recover=1` 重新取得当前持仓及待投递项。按原六槽队列补采，失败项留待后续轮次 |
| `running` | 调度恢复，`lastRecovery` 记录起止时刻。接口成功不保证上游完整，另查 `--brief` 和 `--research --section=risk` |

### 常驻启动与掉线排查

macOS 常驻实例使用 [workbench.mjs](../web/scripts/workbench.mjs) 启动构建产物。工作目录为已构建的 `web` 发布目录。通过 LaunchAgent 配置绝对路径 `TRENDSIGHT_WORKBENCH_METRICS` 指向私有 JSONL 文件，`MONITOR_PORT` 默认 3000。Node 的参数为 `scripts/workbench.mjs` 及绝对的持久化根目录，沿用原 `--persist-to`，不要指向新空库。构建、状态、日志分开存放，持久化及日志须在 `dist/server` 外。启动器自动安装探针，保留旧 CLI 的可选预加载兼容。运行中避免重复启动同端口或同时使用同一 D1 目录。

锁定的 Wrangler 4.92.0 使用 `--inspector-port 0` 仍会启用网络调试。未连接开发者工具时，InspectorProxyWorker 持续积累网络事件。[上游修复](https://github.com/cloudflare/workers-sdk/pull/14243)说明了触发条件。常驻入口通过 `unstable_startWorker` 显式设置 `dev.inspector=false`、`remote=false`，只监听 127.0.0.1。升级 Wrangler 时须复测程序接口与 D1 配置。核对 `local-worker` 的 inspector 字段，以及 `workerd-start.role`，不要按启动顺序猜测监听进程。

[探针](../web/scripts/workbench-health.mjs)每 3 秒访问回环会话接口，子进程退出时立即复查。约每分钟及异常时记录父子 PID、CPU、RSS、存活时间、堆、空闲内存和耗时。首次就绪前留 30 秒启动时间。连续三次明确拒连记为 `listener-lost`。已就绪后若进程数低于就绪时并连续三次超时或连接中断，记为 `worker-lost`。两种情形均退出交给 launchd 的 KeepAlive 恢复。普通 HTTP 错误和没有子进程丢失的慢请求不触发快速恢复。原外部健康检查继续兜底。查看 `workerd-exit` 的角色、信号及 stopping 字段，计划关闭和故障分开判断。历史日志只记父进程退出时无法确定单次子进程退出原因。

切换前保存旧构建链接和 plist，停看门狗、调度及 Worker 后备份原 D1。切换后核对监听、会话、原持仓版本、恢复窗口及逐只证据。撤回时切回旧构建和 plist 并重新加载三个启动项，保留当前持久化目录。

### 行情与收盘

[美股候选](../web/app/lib/screenerSession.ts)在最近已结束交易日变化时优先换轮，不继续用旧断点补评。收盘秒之后才切换，节假日和提前收盘由交易所日历决定。基准仍落后时保留原评分日，标为 `partial`，收盘核对期每 2 分钟、其他时段每 15 分钟重试，避免反复补评同一个旧样本。核对简报与候选页的 `expectedTradeDate`、`scoreDateStatus` 和实际 `tradeDate`，同时查看报价采集时长与缺口。只读请求不触发重扫。

单只请求成功也可能缺日 K 或报价。每种来源在同一修订下首次进入拉取失败状态时标记 `retryFeed`，下一次检查在原周期与 30 秒两者中取早。同一次持续失败不反复加速，恢复后再次失败可重新标记。沪深当日盘后报价晚于 15:00 且常规收盘分钟证据未通过时，同日同持仓修订首次进入该状态也获得一次提前重试。持续缺证恢复原间隔。收盘整点有效报价、不同日期、冲突和其他分钟缺口不触发这项额外补采。

调度每 5 秒查询到期工作，[证券队列](../web/scripts/monitor-stock-queue.mjs)同一证券不并发，最多 6 只在途，有空位就继续取待处理项。盘中目标间隔 15 秒，美股扩展时段和两市收盘后前 20 分钟约 60 秒，其他时段约 15 分钟。沪深午休、美国提前收盘和夏令时沿用交易所日历。间隔从上次完成计，受限于上游、并发和机器状态。日 K 同证券、同交易阶段最多复用 2 分钟，收盘核对期缩至 15 秒。候选未触发上述换轮或重试时，盘中按 15 分钟、其他时段按 6 小时启动新轮次，持有有效断点的市场每次调度继续一个批次。开盘后重开盘前轮次。每市场仅一个在途任务。过期、未覆盖和部分结果按接口字段解释。

[后台采集](../web/app/lib/monitorMarket.ts)使用页面同源行情解析、原始日 K、价格复核、信号算法和入库校验。无成交、缺口、延迟、收盘冲突、已知价格口径问题不会生成新的分钟确认。盘口按实际观测另列。行情失败不会伪造撤销。持仓在请求期间变化时丢弃该快照。旧观察保留原交易日和采集时刻，不能根据停机后的快照还原当时的实际送达。

[收盘定稿](../web/app/lib/monitorEarnings.ts)不依赖浏览器打开。常驻调度在约 30 秒一次的心跳中按交易所当地日期和收盘时刻检查 `closes`。writer 分市场发起 `POST /api/monitor/tick?close=CN` 或 `?close=US`，由 Worker 读取相同持仓修订的收盘证据，核验后写入账户收益日历并按持仓版本归档。writer 不能指定日期或金额。持仓、日历或行情在写入前变化时，下一轮重新核对。停机错过整段收盘窗口，不用当前余额补写过去交易日。

用 `--brief` 检查 `closeObservations` 最近 20 条记录，按市场、交易日和 `holdingsRevision` 对照 `calendarRevision`、`verified`、`priced`、`positions` 及 `issue`。同日不同持仓版本不能相加。未通过核验或已撤销的记录保留状态，不能作为已定稿收益。

[投递](../web/app/lib/monitorStore.ts)先把观察和证券快照一起写入 D1，再把唯一回执与时间线变更一起提交。每只证券最多保留一个未确认批次，恢复后优先处理，即使已经清仓也先核对旧批次。失败只阻塞对应证券。浏览器在取得同账户密钥后，使用 [IndexedDB 加密暂存](../web/app/lib/signalOutbox.ts)未确认的传输批次，重开同源组合页再投递。清除网站数据、密钥或存储不可用、事务完成前强制关页都可能使浏览器待投递数据丢失。账户数据库是已确认记录的唯一来源。

升级前停服并备份完整 D1 存储，保留 WAL 和迁移记录。升级后检查账户、持仓版本、信号变更链、已读、覆盖和盘口。迁移 0008 和 0009 均新增表，不回填缺失的历史时钟、未知覆盖或旧交易日收益。账户 UI 的个人数据备份不包含整个信号库。详见[接口契约](data-formats.md#本机盯盘接口)和[检查步骤](ai/verification.md#本地盯盘回归)。

## 限时独立观测

从仓库根目录另起一个进程执行 `node web/scripts/observe-workbench.mjs outputs/availability-新窗口`。默认连接本机 3000，连续 24 小时每 3 秒发起一次新连接。也可依次指定端口、总毫秒数和间隔毫秒数。应在独立于被测服务的进程中运行，每个目录只保留一个写入者。固定窗口存于 `window.json`，意外中断后以同一目录重启会读取已有样本，截止时间不顺延。若需跨会话观察，可使用用户 LaunchAgent，在意外退出时重启，正常到期后结束。

- [探针](../web/scripts/observe-workbench.mjs)携带固定无效会话查 `/api/auth/me`，只验 200 和空用户。每次请求新建连接，默认总超时 2.5 秒。只保留时间、耗时、连接结果、响应状态、错误分类及抽样 PID，不保存正文、凭据和持仓。不会触发重启或写入个人数据。
- `samples.jsonl` 为逐次记录，`status.json` 约每 30 秒及故障、恢复时刷新。检查 `ECONNREFUSED`、`connect-timeout`、`http-timeout`、非 200、空会话异常。连续失败归为同一事件，记录首次失败、末次失败和首次成功，不把两次采样之间的时间推断为准确中断时长。P95 和最大耗时只统计成功请求。
- `complete` 只代表窗口结束。间距大于 1.5 个采样周期记入 `gaps`，休眠和观察器停止期间不能推断端口正常。短于采样间隔的故障可能漏检。结合启动器事件、监听与业务 PID、看门狗日志和计划发布起止时间，区分拒连、业务响应卡顿、计划切换以及外部行情降级。不要仅凭 200 推断所有行情源可用。

## 收盘后的补证

[后台持仓采集](../web/app/lib/monitorStore.ts)在独立美股证据实质变化后触发[同签名复核](earnings-recovery.md#同额复核与跨午夜更新)。日历只修复或撤销已有的前一交易日记录，不允许调用者指定历史持仓或价格。报价原样保留，日收益读取专门的核验结果。

排查 3000 时对照探针、监听进程、应用进程与采集记录。TCP 已连接后 HTTP 超时应单列，不能记成拒绝连接。发布起止另记在观测目录的 `maintenance.log`，保留完整采样，区分计划切换和意外掉线。

## 发布核对与回滚

1. 在独立目录从已审阅的提交构建。核对 `git rev-parse HEAD` 和 `git status --short`。Vite 从 Git 读取提交和工作区状态。无 Git 的归档构建须按实际来源传入完整的 `TRENDSIGHT_COMMIT` 和 `TRENDSIGHT_DIRTY=0` 或 `1`。无可靠来源时保留未知。隔离测试使用独立端口、账户、凭据和 D1，禁止复用正式写入目录。
2. 获准后在维护窗口按原升级流程备份原构建、链接、调度配置和 D1。已迁移到 0010 的实例无需新迁移。在同一发布目录准备 UI、Worker、脚本和配置。暂停原调度，切换构建，启动 Worker 后再启动同一发布目录的调度。无需改动其他应用或另起第二个调度。
3. 在仓库根目录用目标版本的 `node web/scripts/monitor.mjs --version` 检查 `release.commit/dirty/builtAt/deployedAt/schemas`。本机 workbench 的 `deployedAt` 是本次服务启动时间。无此绑定时为空。比对页面「本机盯盘质量」中的提交、构建时间和指纹。检查 `cliMatches`、`schedulerMatches` 均为 true，调度状态正常，`health.running` 为 true。缺指纹或旧服务时不能宣称一致。再运行 `--quality` 和 `--brief`，等首轮采集核对[证据和同批重读](monitor-brief-v2.md)。
4. 验收失败时暂停新调度与 Worker，保存故障现场，切回原构建、配置和调度脚本，按原顺序恢复并复查心跳。保留现有账户数据库，不用旧备份覆盖新流水。旧版本可能忽略或在重采时丢失新增证据，回切前保留快照，调用方停止消费 v2 字段。
