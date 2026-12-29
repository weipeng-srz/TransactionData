# B/S 组合回测的版本保存和离线复算

[批量回测脚本](../web/scripts/backtest-bs-portfolio.mjs)可将一次 A 股组合实验使用的新浪股票池、沪深 300 与个股日 K、前复权因子、参数和结果保存到独立目录。该格式专用于命令行批量实验，与网页的单股研究版本分别管理。

## 保存一次实验

在 `web/` 下运行，使用项目的 Node 22 环境。下面的示例**会联网**，只在需要新研究时执行。它以 20 只为例指定样本量，省略 `--sample-size` 时仍为 1,000 只。实际请求可能多于入样证券数，脚本会按批读取候选证券，并使用本机缓存。

```bash
node --experimental-strip-types scripts/backtest-bs-portfolio.mjs \
  --sample-size 20 --bars 1250 --holding-periods 10 --exit-rule fixed \
  --save-version outputs/portfolio-run-01
```

每次指定**新目录**，已有目录会被拒绝。成功后终端的 `FINAL_RESULT` 含 `version.id`、`version.format` 和输入条数。请保留整个目录、对应代码版本及终端记录的 ID。中断或样本不足时可能留下一部分输入文件，缺少 `manifest.json` 的目录不能复算。省略两个版本选项时，原脚本的输出与缓存方式不变。

## 离线复算

```bash
node --experimental-strip-types scripts/backtest-bs-portfolio.mjs \
  --replay-version outputs/portfolio-run-01 \
  --output outputs/portfolio-run-01-replay.json
```

复算沿用归档的时间和参数，不读取当前行情、系统临时缓存或网络。只允许另指定 `--output`。使用版本选项时，结果文件必须为新文件。缺失输入、清单或响应摘要变化、计算源码变化、样本或结果不一致时会报错退出。成功时对照原始 ID 和结果。遇到代码差异，请用保存当次的源码运行。

## 清单与证据边界

[版本读写模块](../web/scripts/portfolio-backtest-version.mjs)最后写入格式为 `trendsight.bs-portfolio.v1` 的清单。

- `runAt` 是原始开跑时间，`closedBeforeDate` 是上海时区当日。沿用原脚本规则，仅计算早于该日期的日 K，评估区间截至基准最后一个可用交易日。
- `parameters` 保存生效的样本量、K 线根数、本金、持有期、仓位上限、基础费率、最小成交额和退出方式。另存入样顺序、基准、复权算法和结果。无适用前复权因子时原脚本按 1 计算，此规则无法证明历史价格已核准。
- `inputs` 逐条记录 URL、来源、保存时点、字节数及 SHA-256。相应的 `<key>.txt` 是脚本实际解析的响应文本。缓存命中记录的是缓存写入时间。采集失败保留失败类别和时间，复算重现当时的缺失，不能用事后请求补齐样本。
- `engine` 保存组合脚本、指标、研究和股票池解析模块的源码摘要。清单 `id` 覆盖除自身外的清单内容。摘要用于检查一致性，不能认证来源。保存旧版本不会恢复首次采集前未记录的历史修订，也无法消除当前存续股票池的幸存者偏差。

[离线测试](../web/tests/portfolio-backtest-version.test.mjs)用合成样例覆盖删除缓存后跨日复算、定稿日期界限、重复保存、篡改、漏文件与原始请求失败。以下命令不抓取真实行情。

```bash
node --experimental-strip-types --test tests/portfolio-backtest-version.test.mjs tests/bs-signal-v2.test.mjs
```
