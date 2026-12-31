# B/S 组合回测的版本保存和离线复算

[批量回测脚本](../web/scripts/backtest-bs-portfolio.mjs)可将一次 A 股组合实验使用的新浪股票池、沪深 300 与个股日 K、前复权因子、参数和结果保存到独立目录。该格式专用于命令行批量实验，与网页的单股研究版本分别管理。

[代码摘要](../web/scripts/portfolio-backtest-version.mjs)覆盖 V3、股比和金额、权益核对、成交限制与信号路径模块。复算旧清单须使用归档时的源码。另行运行的[跨市场资金约束实验](bs-strategy-research.md)读取冻结事件文件，输出目录与本格式分开。

## 保存一次实验

在 `web/` 下运行，使用项目的 Node 22 环境。下面的示例**会联网**，只在需要新研究时执行。它以 20 只为例指定样本量，省略 `--sample-size` 时仍为 1,000 只。实际请求可能多于入样证券数，脚本会按批读取候选证券，并使用本机缓存。

```bash
node --experimental-strip-types scripts/backtest-bs-portfolio.mjs \
  --sample-size 20 --bars 1250 --holding-periods 10 --exit-rule fixed \
  --save-version outputs/portfolio-run-01
```

每次指定**新目录**，已有目录会被拒绝。成功后终端的 `FINAL_RESULT` 含 `version.id`、`version.format` 和输入条数。请保留整个目录、对应代码版本及终端记录的 ID。中断或样本不足时可能留下一部分输入文件，缺少 `manifest.json` 的目录不能复算。省略两个版本选项时，脚本仍执行相同的输入校验并输出覆盖情况。

## 判断输入够不够用

1. 先检查股票池。总数须在 1 至 6,000 之间，每页 100 条，末页按余数计算。取页失败、页长不符、整页无有效报价或有效证券重复时，脚本输出带页码和原因的 `progress: "universe"`，停止抽样。即使目标仅 1 只也不能用残缺分页继续。重试前核对总数和页码，待缓存过期或换新的 `--cache-dir` 再采集。
2. 再检查基准和个股。沿用[选股日线校验](../web/app/lib/screenerData.ts)核对证券、日期、OHLC 和非负整数成交量。日期须真实、唯一且严格递增，拒绝未来、周末和[已维护交易日历](../web/app/lib/equitySessions.ts)中的休市日。早于日历维护范围的工作日仍可能遇到未识别的节假日。剔除上海当日及超出基准末日的记录后，至少要有 500 根日 K。个股至少要与基准最近一年有日期区间交集。
3. 单独检查复权响应。明细须为数组，声明的证券和总数须与请求、明细一致，日期不可重复，因子须为有限正数。只有明细明确为空、或某根 K 线早于首条因子时，才沿用因子 1。HTML、缺字段、坏记录均拒用。坏基准会终止全程，坏个股按原抽样顺序跳过，样本不足时不发布结果或版本清单。

成功时可以按以下字段核对范围。命令行遇到未知、重复或缺值参数也会报错，`--capital` 必须大于零，`--bars` 至少为 500。

| 字段 | 口径 |
| --- | --- |
| `universe` | `expected` 源端总数，`expectedPages` 应取页数，`successfulPages` 合格页数，`missingPages` 缺失或不合格的页码，`received` 去重有效报价，`invalidQuotes` 已解析页内无效报价，`eligible` 过滤后的候选数 |
| `history` | `benchmark` 给出基准首末日期、根数和因子条数。入样个股另列 `selectedBars` 总根数、`emptyFactorLists` 明确空明细的证券数、`unitFallbackBars` 无适用因子而按 1 处理的根数、`behindBenchmark` 末日早于基准的证券数 |
| `sample`、`failureExamples` | `attempted` 为整批实际尝试数，等于入样 `size`、合格但超出抽样数 `validUnselected` 和失败 `failures` 之和。另列最多 12 个失败证券及原因 |

## 离线复算

```bash
node --experimental-strip-types scripts/backtest-bs-portfolio.mjs \
  --replay-version outputs/portfolio-run-01 \
  --output outputs/portfolio-run-01-replay.json
```

复算沿用归档的时间和参数，不读取当前行情、系统临时缓存或网络。只允许另指定 `--output`。使用版本选项时，结果文件必须为新文件。缺失输入、清单或响应摘要变化、计算源码变化、样本或结果不一致时会报错退出。即使重新生成了摘要，原始响应也必须经过同样的股票池、行情和因子校验。成功时对照原始 ID 和结果。旧归档请用保存当次的源码复算，旧结果未经本版输入校验。

## 清单与证据边界

[版本读写模块](../web/scripts/portfolio-backtest-version.mjs)最后写入格式为 `trendsight.bs-portfolio.v1` 的清单。

- `runAt` 是原始开跑时间，`closedBeforeDate` 是上海时区当日。沿用原脚本规则，仅计算早于该日期的日 K，评估区间截至基准最后一个可用交易日。
- `parameters` 保存生效的样本量、K 线根数、本金、持有期、仓位上限、基础费率、最小成交额和退出方式。另存入样顺序、基准、复权算法、输入覆盖情况和结果。合法的空因子明细无法证明历史权益数据已完整核准。
- `inputs` 逐条记录 URL、来源、保存时点、字节数及 SHA-256。相应的 `<key>.txt` 是脚本实际解析的响应文本。缓存命中记录的是缓存写入时间。采集失败保留失败类别和时间，复算重现当时的缺失，不能用事后请求补齐样本。
- `engine` 保存组合与归档脚本、指标、研究、股票池解析、A 股数据校验和交易日历的源码摘要。清单 `id` 覆盖除自身外的清单内容。摘要用于检查一致性，不能认证来源。复算相符仍无法恢复首次采集前未记录的历史修订，也无法消除当前存续股票池的幸存者偏差。

[离线测试](../web/tests/portfolio-backtest-version.test.mjs)用合成样例覆盖股票池缺页和重叠、重复日期、坏因子、个股隔离、删除缓存后跨日复算、定稿日期界限、重复保存、重算摘要后的篡改、漏文件与原始请求失败。以下命令不抓取真实行情。

```bash
node --experimental-strip-types --test tests/portfolio-backtest-version.test.mjs tests/bs-signal-v2.test.mjs
```
