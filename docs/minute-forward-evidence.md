# 分钟回放的新增样本与盘口证据

在持仓信号时间线的[分钟 B/S 回放与样本验证](../web/app/features/portfolio/MinuteReplay.tsx)点击「读取并回放」，再展开「账户新增样本」。先看新增样本量和首确时钟，再看后续盘口和权益覆盖。旧记录缺证据的比例不会因为升级被改写。

## 新增与存量如何区分

[信号存储](../web/app/lib/holdingSignalStore.ts)在新增的分钟变更上写入采集版本 `forward-v1`。只有首条变更从空状态开始且带此版本，才进入新增组。缺口补录、初次历史补录单列。存量记录后续改分、失效、重新确认均不能改变分组。采集版本独立于 B/S 规则版本 `ruleVersion`。

- 首次确认快照取数据库固定的 `first_confirmed_at`，须能与首个已确认变更的观测时刻对应。实际计算时间用该笔的 `evaluatedAt`，只接受观测至首次本机可用之间的时间。缺失时显示未知。后续复核、重传和系统通知均不能代替。
- `availableAt` 是首次入队时刻，`receivedAt` 是账户接收时刻。回放使用最晚可用时间，按[核对规则](replay-consistency.md)检查链路、独立入库终态及版本。重复修订不能制造新事件。
- [覆盖统计](../web/app/lib/minuteForwardStats.ts)的 `current`、`legacy` 分别按一根分钟 K 线一条计数。`asOf` 是参与本次统计的账户接收和盘口证据时钟上限。若没有有效时钟则返回空值，分母为零显示「—」。

| 项目 | 分母 | 分子 |
| --- | --- | --- |
| 回放核对 | 组内全部非补录记录 `total` | `matched` 相符、`different` 差异、`unknown` 证据不足、`skipped` 不参与 |
| 首确 | 曾出现确认的记录 `confirmed` | `recorded` 独立记录、`evaluated` 实际计算时刻、`versioned` 版本、`delivered` 投递时序、`late` 超过 120 秒 |
| 后续观察 | 首确一致性相符、版本和投递有效、及时且未被拦截的 `eligible` | `book` 双边一档、`actions` 权益、`complete` 同笔证据齐全 |
| 涨跌停 | 上述记录中的沪深证券 `cnEligible` | `limits` 上下限真实可查 |

买卖两侧统一检查最早可用后 120 秒内的同股同交易日连续交易盘口，报价时刻须严格晚于信号可用时刻。延迟上限 10 秒，完整证据还要在窗口内完成核验。各项覆盖可分别来自不同笔，但完整覆盖必须同笔满足。即使覆盖完整，仍可能因撤回、深度、T+1、空仓等原因没有模拟成交。缺仓位或缺交易日权益不能推算收益。

## 后台采集与降级

[本机监测](local-monitor.md)只对配置账户的在持证券持续运行，依赖机器、Worker、调度程序和网络可用。沪深一档取实际双边正价、正整股深度和原始时钟。分钟序列缺口仍可单独留存合格盘口，不放开信号。报价冲突、倒退、非连续交易、缺侧与延迟报价不能作为该笔执行依据。美股当前缺少同等的双边一档来源，保持缺口。

[采集模块](../web/app/lib/minuteBookEvidence.ts)复用[腾讯公开行情](https://qt.gtimg.cn/q=sh600000)的涨停与跌停字段（从零计的 47、48），要求同证券、同日、同前收且区间覆盖当日高低和双边报价。缺项时不按板块涨跌幅推算。

权益按[东方财富分红送配](https://data.eastmoney.com/yjfp/)当日除权除息清单与[新浪日 K](../web/app/lib/remoteMarket.ts)交叉核验。后台并行读取市场级清单，预算 1.5 秒，完成值按交易日最多复用 10 分钟，失败冷却 60 秒。当前只核对明确支持的沪深 A 股代码段。

- 清单必须非空、单页完整、交易日相符。实施分配必须能从公告方案和结构化金额、股数逐项核对，按每十股转为每旧股。公告未生效、存在歧义、重复或因子折算与报价前收不符时不出具权益。
- 仅当完整当日清单无该股票、原始上一交易日收盘与报价前收相同，且有实际覆盖两日的相同复权因子时，才记录换股数 1、派现 0。空因子列表、缺失清单、缺前一交易日、基金或无法解释的权益变化都保持未知。
- 这组证据只用于分钟回放。没有改变持仓、估值、交易流水或日 K 信号规则。

[后台写入](../web/app/lib/monitorStore.ts)与持仓版本和本轮快照绑定，按账户、证券、交易日和 30 秒时段保留首笔。沿用 `holding_signal_books`，网页时段号为正，后台为相反数。不同来源互不覆盖，后台新增盘口同事务推进账户修订。旧快照按原修订读取，分页查询限于首确附近的 35 个时段。相同股票、行情时刻和接收时刻跨页去重。浏览器提交的权益及涨跌停字段不会进入执行依据。

未选文件时，[回放](../web/app/lib/minuteConsistency.ts)仅用完整后台盘口模拟相符的新增记录。缺权益或限价可用来观察后续中价路径。同日完整证据互相冲突则该日暂停模拟。查询窗口外的缺日会导致隔夜仓无法结算。选用[盘口 CSV](data-formats.md#分钟回放盘口-csv)后不混用账户盘口，亦不改变新增样本统计。

## 只读回放的筛选和续读

[本机 reader](monitor-research.md) 调用 `GET /api/ai/research?section=replay`，支持下列可组合筛选。先按同一账户修订筛选，再计数和取页。命令在仓库根目录运行。

| 查询参数 | 命令参数 | 取值 |
| --- | --- | --- |
| `date` | `--date` | 交易所交易日，例如 `2026-12-21` |
| `stock` | `--stock` | 六位沪深代码或 `US:SOXL` 形式的美股证券键 |
| `ruleVersion` | `--rule-version` | 首次观测的规则版本，见[版本目录](monitor-versions.md)。`unknown` 表示无法确认首条规则，后续复核不能替代 |
| `cursor` | `--cursor` | 上一窗返回的 `replay.window.next`，续读要沿用相同筛选。请用 URLSearchParams 编码 |

```sh
node web/scripts/monitor.mjs --research --section=replay --date=2026-12-21 --stock=600000
node web/scripts/monitor.mjs --research --section=replay --rule-version=minute-bs/2026-12-25.1 --all
node web/scripts/monitor.mjs --research --section=replay --all
```

- [数据库读取](../web/app/lib/holdingSignalStore.ts)按时间线键倒序，每页 150 根。单次[回放](../web/app/lib/monitorReplay.ts)读完当前页后检查预算，最多 5 页，累计盘口或变更达到 4,000 条即停。只保留同一修订可见的变更。后来已被覆盖的入库终态缺少独立证据时按未知处理。
- `window.total` 是当前筛选命中数，`loaded` 是本窗读取数，`coverage` 是两者之比，零分母为 null。`offset` 为已跳过记录数，`through = offset + loaded`。按 `next` 续读，直到它为 null。最后一窗若缺少此前记录，`truncated` 仍为 true。游标绑定账户、筛选、修订、条数和进度。格式错误拒绝请求，换账户、筛选或时间线失效会让回放段返回不可用，应重新从首窗读取。
- [本地命令](../web/scripts/monitor.mjs)的 `--all` 与 `--cursor` 互斥。多窗时逐窗保存后续摘要到 `$MONITOR_HOME/replay-windows.json`（默认目录 `~/.config/trendsight`，文件权限 0600），仅保存最近一组，无原始盘口、事件或凭据。每次在线重读首窗，通过 reader 凭据、服务地址和首窗游标核对缓存，匹配后只补缺窗。中断后重跑相同命令，修订、筛选或凭据改变以及缓存损坏时重新读取。普通命令和 Worker 均不写缓存。
- 多窗输出 `replay.windows[]` 各自的核验和时效，`replay.reused` 为复用窗数，顶层 `replay.window` 只汇总读取进度。即使读取覆盖达到 100%，跨窗持仓、同批反向及冲突证据仍未联合核对。多窗、单窗截断或限定筛选均令 `simulation` 为 null，不可把分窗可用数、模拟成交或收益相加推算全策略胜率。

## 定向验证

在 [web](../web/) 目录用 Node 22.13 以上运行。用例使用模拟行情、内存数据库和受控时钟，无需真实账户。

```bash
node --experimental-strip-types --test tests/{minute-book-evidence,minute-forward-stats,minute-replay,minute-replay-ui,minute-consistency,holding-signal-timeline,monitor-service,monitor-replay,remote-market}.test.mjs
```
