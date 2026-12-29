# AI 读取研究版本

在配置了[本地盯盘](local-monitor.md)的 Mac 上，从仓库根目录运行。第一条只读账户中已记录的规则。后两条各带一份本地存档，路径替换为实际文件或目录。

```sh
node web/scripts/monitor.mjs --research --section=versions
node web/scripts/monitor.mjs --research --section=versions --version="/path/to/study.json"
node web/scripts/monitor.mjs --research --section=versions --version="/path/to/portfolio-run"
```

## 账户记录

`GET /api/ai/research?section=versions` 使用本机 reader 凭据。[只读查询](../web/app/lib/monitorVersions.ts)按账户统计所有持仓信号事件，无需打开浏览器。HTTP 不接收文件路径。

- `versions.asOf` 是查询时刻。数量按事件计，撤销和恢复不会重复计入。查看 `groups` 的市场、周期、规则版本、首末交易日和最后变更时间 `lastChangeAt`。最后变更时间不代表当前行情时刻。
- `current` 列出运行中代码的持仓分钟和日线规则、选股模型和个股评分模型。`matchesCurrent` 比较持仓事件初始规则和当前同周期规则。旧版本单列，未知为 `null`。
- `coverage.covered / total` 为首条变更从空状态开始且明确记载规则的事件占比。`missing` 含历史缺失、变更链截断、规则未知。分母为零时 `ratio` 为 `null`。该比例不衡量首确、盘口或回放完整度。
- `local` 在 HTTP 响应中为 `null`。单股和组合研究存档没有写入账户，文件数量未知。不能从持仓信号的规则推断某一存档使用的规则。

## 按规则检查分钟信号延迟

在 `--research --section=versions` 取到规则版本后，用 `--research --section=replay --rule-version=<规则版本>` 核对相应样本。先读 `window` 的范围和覆盖率，再看 `forward.latency.current`、`forward.latency.legacy`。这里的分组取自首次记录的采集版本，与 B/S 规则版本分开。每个窗口按首确记录计数，历史补录仍单列在 `forward.backfilled`。

- `counts` 分开 `on-time`、`late` 和 `unknown`。从交易所分钟结束到首次确认的账户接收，恰好 120 秒仍在窗口内。时效通过还要另验规则、独立终态和盘口，不能据此推定可成交。
- `lateStage` 统计第一次观测到超过 120 秒的环节，分别为首次观测、确认快照、确认计算完成、本机入队和账户接收。超时发生在确认快照与入队之间且无计算时刻时记为 `unsplit`。这些环节用于排查等待位置，不能单凭快照和计算完成的差值判断 CPU 用时。
- `retried` 是首确重传条数，可与上述计数重叠。各段 `*Ms` 以毫秒给出有效数、缺失数、P50、P95 和最大值。系统通知与页面可见时间另查[逐事件投递记录](signal-delivery-recovery.md)，回放统计不推测旧记录的送达时间。

## 本地版本

[命令行读取器](../web/scripts/monitor-version.mjs)仅在显式传入 `--version` 时对本机一份档案复算，将结果放入命令输出的 `versions.local`。不会把文件或路径发往 Worker，不保存行情、不修改账户。省略 `--section=versions` 可以同时查询其他研究项。

| 输入 | 时点、覆盖率和结果 |
| --- | --- |
| [单股研究](research-versions.md) JSON 或带附件的 Markdown 文件 | `savedAt` 是保存时间，`observedAt` 是市场当地采集时间，`receivedAt` 是接收时间。看定稿区间和未定稿截点、价格口径、参数、复权因子条数。`coverage.ratio` 为与基准同日的本股日 K 数除以本股定稿条数。买卖方向分开列出完成数、胜率和平均方向收益，百分数以 % 为单位。卖出方向不代表可执行的做空交易。 |
| [组合回测](portfolio-backtest-versions.md)版本目录 | `runAt` 为原运行时间，`period` 为样本区间。列出原始池、历史覆盖、尝试数、失败数、入选数和有效未选数。`coverage.ratio` 为有效个股数除以已尝试数。核对策略假设、两版的收益率和最大回撤、存续样本偏差。 |

`verified: "digest-and-replay"` 只表示摘要核对与离线复算通过。文件来源、报告其他文字与历史首次可见时间未获证明。单股文件限 3 MiB。组合目录须保留清单及原始输入，计算程序须与存档匹配。复算失败或超时则命令报错，不补拉当前行情。

## 定向验证

在 `web/` 下执行。覆盖[账户隔离和缺证](../web/tests/monitor-versions.test.mjs)、[单股存档](../web/tests/research-versions.test.mjs)、[组合版本](../web/tests/portfolio-backtest-version.test.mjs)。

```sh
node --experimental-strip-types --test tests/{monitor-versions,research-versions,portfolio-backtest-version}.test.mjs
```
