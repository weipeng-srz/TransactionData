# Mac 本地盯盘与 AI 只读接口

[Node 调度程序](../web/scripts/monitor.mjs)由当前 macOS 用户的 LaunchAgent 运行。它通过回环地址请求[本地 Worker](../web/app/lib/monitorService.ts)，无需 Dia、可见标签页或浏览器登录态。指向一个明确指定的本地账户，只采集账本中仍持有的证券。仅自选股票仍由页面采集。机器睡眠、退出 macOS 登录、Worker 停止或断网都可能形成缺口。

## 日常检查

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
- 分开核对可估值 `counts.valuations` 与可计入日盈亏 `dayProfits`。对照 `counts.holdings`、已解释时点 `accountedMinutes`、`continuousMinutes`、`minutes` 和 `signalEligible`。连续的前一交易日分钟可以用于检查完整性。未开盘时当前分钟判断可为零。缺少 `coverage` 表示对应交易日没有保存的分钟评估证据。以上指标按 `regularStale` 排除常规行情过期项。60/120 日风险另查 `scope`、未报价数及排除原因。`partial` 的覆盖比例以有报价的市值为分母，样本波动和贡献不能代表全仓。
- 看 `counts.pending` 检查 Worker 已落库但尚未确认的采集批次。该数字不包含浏览器尚未上传的批次。到时间线对照首次确认、入队、账户接收和 macOS 通知送达。未确认通知送达时保持未知。分钟变更按 `timing.status` 区分及时、迟到、初始化、补缺和未知。`lateStage` 可定位首次超出 120 秒的环节，`retried` 和 `noticeLate` 分别检查重传和系统通知迟到。
- 新仓核对 `holdingsRevision`、`positionUpdatedAt`、交易日和币种。检查当日成交录入后 `snapshot.profit` 是否按买入成交价归因。缺日 K 或前收证据时看 `estimatedProfit` 和 `profitIssue`。跨日历史账本、税费与券商对账不在本服务内。导入余额后看 `snapshot.attribution`，未解释的数量变化会同时阻止正式盈亏和估算。美股除息核对 `snapshot.evidence.distribution` 的原始前收、除息参考价和理论税前现金。计划发放日不代表券商已入账。

## 全量信号与候选

持仓信号时间线中的“下载全部原始信号与校验清单”由服务端生成 NDJSON，独立于页面筛选和已加载页数。筛选 CSV 保留原有行为。文件包含个人交易记录，应存放在私有目录。打开终端运行 `node web/scripts/verify-signal-archive.mjs 文件路径` 检查总页数、逐页 SHA-256、各表行数和结尾清单。校验用于检测损坏，文件来源仍需单独核对。

脚本 `--history` 返回原始表的一页，按 `--history --cursor=<next>` 读到 `next=null`。同一快照可重读指定页。修订、已读水位或通知数变化会使旧游标失效。收到 409、下载被截断、没有清单或校验失败时丢弃本轮并重新下载。原始信号归档不含登录凭据、持仓账本或完整数据库，升级前仍需备份 D1。

[研究回放](minute-forward-evidence.md#只读回放的筛选和续读)默认只读一个窗口。可附 `--date=YYYY-MM-DD`、`--stock=<证券键>`、`--rule-version=<规则版本>`，保留筛选条件，按 `--cursor=<window.next>` 手动续读。要自动读取剩余窗口，使用 `node web/scripts/monitor.mjs --research --section=replay --all`，不可同时传 `--cursor`。脚本先重读首页，只复用同一来源、reader、账户、修订和筛选条件的续页摘要。缓存文件为配置目录中的 `replay-windows.json`（权限 0600），不写 D1。分窗读完仍不能合并推算全量策略胜率。

候选摘要展示每市场前 12 名。跟随 `batch.evidencePath` 用 reader 读取这一版本的全部排名，续页用 `/api/ai/candidates?market=CN&cursor=<next>`，美股改为 US。用 `scored`、`pending`、`failed`、`excluded` 对照 `eligible`。美股还要区分扩展池与涨幅榜报价总数。没有历史策略事件的已评分股票仍保留评分依据。只读调用不推进评分。当日未续扫的沪深批次可跟随 `batch.refreshPath` 单独查询前 12 名的最新量价、VWAP 和两根 5 分钟收价。`finalists` 显示本次证据和缺口，原始评分价格与全市场排名不变。

## 更新已有实例

1. 核对当前服务使用的端口、工作目录、持久化路径、账户和独立密钥目录。停调度与 Worker，备份原始 D1、环境配置和旧构建。构建会清空 dist，切勿覆盖唯一一份配置。
2. 复用原有持久化目录，按下方构建和迁移命令确认已应用至 [0009](../web/drizzle/0009_monitor_earnings.sql)。简报要读取新增的 `monitor_earnings` 表。无需为本次升级创建新账户、重跑 `--init` 或重复安装 LaunchAgent。只在能访问日志源的 Worker 上启用可选[日志绑定](trade-intel.md)。该绑定独立于盯盘账户设置。
3. 重连原环境，先启动 Worker，再重启指向新版脚本的原调度程序。检查 `--brief` 的心跳与账户版本、`--research` 各段时点及 `unavailable`。历史风险快照可能要等首次成功采集。观察 `replay.forward.current`，不要补写缺失的旧证据。
4. 检查榜单版本、切换板块请求数、预热截点和日志预览。用已登录网页会话请求 `HEAD /api/trade-intel`，204 仅表明绑定有效。另用 GET 预览验证日志来源，无需确认导入。已有持仓若不符合严格读写契约，应先[导出并预览修复](position-recovery.md)。

## 首次部署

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

[美股候选](../web/app/lib/screenerSession.ts)在最近已结束交易日变化时优先换轮，不继续用旧断点补评。收盘秒之后才切换，节假日和提前收盘由交易所日历决定。基准仍落后时保留原评分日，标为 `partial`，收盘核对期每 2 分钟、其他时段每 15 分钟重试，避免反复补评同一个旧样本。核对简报与候选页的 `expectedTradeDate`、`scoreDateStatus` 和实际 `tradeDate`，同时查看报价采集时长与缺口。只读请求不触发重扫。

调度每 5 秒查询到期工作，[证券队列](../web/scripts/monitor-stock-queue.mjs)同一证券不并发，最多 6 只在途，有空位就继续取待处理项。盘中目标间隔 15 秒，美股扩展时段和两市收盘后前 20 分钟约 60 秒，其他时段约 15 分钟。沪深午休、美国提前收盘和夏令时沿用交易所日历。间隔从上次完成计，受限于上游、并发和机器状态。日 K 同证券、同交易阶段最多复用 2 分钟，收盘核对期缩至 15 秒。候选未触发上述换轮或重试时，盘中按 15 分钟、其他时段按 6 小时启动新轮次，持有有效断点的市场每次调度继续一个批次。开盘后重开盘前轮次。每市场仅一个在途任务。过期、未覆盖和部分结果按接口字段解释。

[后台采集](../web/app/lib/monitorMarket.ts)使用页面同源行情解析、原始日 K、价格复核、信号算法和入库校验。无成交、缺口、延迟、收盘冲突、已知价格口径问题不会生成新的分钟确认。盘口按实际观测另列。行情失败不会伪造撤销。持仓在请求期间变化时丢弃该快照。旧观察保留原交易日和采集时刻，不能根据停机后的快照还原当时的实际送达。

[收盘定稿](../web/app/lib/monitorEarnings.ts)不依赖浏览器打开。常驻调度在约 30 秒一次的心跳中按交易所当地日期和收盘时刻检查 `closes`。writer 分市场发起 `POST /api/monitor/tick?close=CN` 或 `?close=US`，由 Worker 读取相同持仓修订的收盘证据，核验后写入账户收益日历并按持仓版本归档。writer 不能指定日期或金额。持仓、日历或行情在写入前变化时，下一轮重新核对。停机错过整段收盘窗口，不用当前余额补写过去交易日。

用 `--brief` 检查 `closeObservations` 最近 20 条记录，按市场、交易日和 `holdingsRevision` 对照 `calendarRevision`、`verified`、`priced`、`positions` 及 `issue`。同日不同持仓版本不能相加。未通过核验或已撤销的记录保留状态，不能作为已定稿收益。

[投递](../web/app/lib/monitorStore.ts)先把观察和证券快照一起写入 D1，再把唯一回执与时间线变更一起提交。每只证券最多保留一个未确认批次，恢复后优先处理，即使已经清仓也先核对旧批次。失败只阻塞对应证券。浏览器在取得同账户密钥后，使用 [IndexedDB 加密暂存](../web/app/lib/signalOutbox.ts)未确认的传输批次，重开同源组合页再投递。清除网站数据、密钥或存储不可用、事务完成前强制关页都可能使浏览器待投递数据丢失。账户数据库是已确认记录的唯一来源。

升级前停服并备份完整 D1 存储，保留 WAL 和迁移记录。升级后检查账户、持仓版本、信号变更链、已读、覆盖和盘口。迁移 0008 和 0009 均新增表，不回填缺失的历史时钟、未知覆盖或旧交易日收益。账户 UI 的个人数据备份不包含整个信号库。详见[接口契约](data-formats.md#本机盯盘接口)和[检查步骤](ai/verification.md#本地盯盘回归)。
