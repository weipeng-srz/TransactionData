# 金融机构公开的 11 个量化与工程工具，哪些值得用在 TrendSight

2026-12-29（北京时间） · 核对官方仓库、许可证和教程，在本机运行 4 个 Python 包与 55 项 TrendSight 测试。应用核查版本为 `594e163`。以下建议均未接入产品。

**对 TrendSight，先借鉴 Point72 的事件处理方式和 Two Sigma 的时间连接规则。若要试一个现成组件，选 Perspective 做独立的成交透视表。** 这批工具能帮助研究者解释两次回测为什么不同，无法凭仓库证明某个策略有超额收益。

最能说明开源边界的是 [FINOS 对 Perspective 的案例记录，第 2 页](https://www.finos.org/hubfs/FINOS/assets/FINOS%20Perspective%20Case%20Study.pdf?hsLang=en-us#page=2)。摩根大通交易员确实使用这项技术，2018 年 11 月就已开源。选项目时，银行特意挑选了多个部门都需要、又不涉及核心竞争优势的软件。

## 三个可以复现的结果

| 问题 | 合成输入 | 本机结果 | 决策 |
| --- | --- | --- | --- |
| 同一计算能否保证回放与实时相同 | csp 累加 100、200、300 股三笔成交 | `LAST_VALUE` 模式下，分时回放为 600 股，同一周期推送只得到 300 股。`NON_COLLAPSING` 下两边均为 600 股 | 快照与成交分开处理，分别验证数量、金额和顺序 |
| 透视表能否自行决定哪条报价有效 | Perspective 先收序号 2 的 101 元，再收序号 1 的 99 元 | 以证券为索引，最终显示 99 元。另一张表对 10,000 条有唯一 ID 的记录重放一遍，仍保留 10,000 行 | 上游先核验时效和身份，再交给表格汇总 |
| 同一日期范围能否复现旧报告 | ArcticDB 保存同一序列的两版价格，gs-quant 本地计算简单收益率 | 末日价格从 99 元修订为 110 元，末日收益率从 −10% 变为 0%。指定旧版本可重现 −10% | 报告要能定位输入版本、首次可见时间和计算规则 |

## 帖子中的七个仓库

仓库名链接到官方项目。快照为核查时 GitHub 默认分支的提交，日期按 UTC 记，和包的发版日期分开。实验代码见文末。

| 项目与来源 | 可直接学习的内容 | 对使用范围影响最大的限制 | 快照 |
| --- | --- | --- | --- |
| 1. [gs-quant](https://github.com/goldmansachs/gs-quant) · 高盛 | [收益率实现](https://github.com/goldmansachs/gs-quant/blob/3c41af62822a5aea08e9ccb6c6fa04306d3ee165/gs_quant/timeseries/econometrics.py#L372-L393)可用自己的 pandas 序列。适合对照金融计算接口和测试 | [GsRiskApi](https://github.com/goldmansachs/gs-quant/blob/3c41af62822a5aea08e9ccb6c6fa04306d3ee165/gs_quant/api/gs/risk.py#L62-L89)通过会话请求 `/risk/calculate`。[官方说明](https://github.com/goldmansachs/gs-quant#readme)要求机构客户凭据。安装库不会取得高盛的行情或定价权限 | 2026-12-16 · `3c41af6` |
| 2. [csp](https://github.com/Point72/csp) · Point72 | 高频算法团队开发，Python 组织计算、C++ 执行。模拟和实时模式可复用同一套计算 | [输入模式](https://github.com/Point72/csp/wiki/Execution-Modes)决定是否合并多次更新。下单、成交约束、滑点及费用仍需要自己的模型或服务 | 2026-12-28 · `379b2ed` |
| 3. [ArcticDB](https://github.com/man-group/ArcticDB) · Man Group | 用 Python 在 LMDB 或 S3 上保存 DataFrame。[`as_of` 选版本，`date_range` 选行](https://github.com/man-group/ArcticDB/blob/3e965f350bcfe214a61d3bce4283054d72ba45df/python/arcticdb/version_store/library.py#L2146-L2161)。适合研究数据更正 | 7.4 仍受 BSL 1.1 约束。也需要存储介质、留存策略和数据授权。不要据此迁移账户数据库 | 2026-12-24 · `3e965f3` |
| 4. [Flint](https://github.com/twosigma/flint) · Two Sigma | [`leftJoin` 与 `futureLeftJoin`](https://github.com/twosigma/flint/blob/e4d0abae03e619cc6f52fb212d33977bf5aceb52/python/ts/flint/dataframe.py#L576-L652)区分向过去取值与向未来找结果。Python 接口缺省容差为 `0ns`，仅精确匹配 | [README](https://github.com/twosigma/flint#requirements)列 Spark 2.3/2.4 和 Scala 2.12。[PyPI 包](https://pypi.org/project/ts-flint/)停在 2018 年。学时间连接即可，当前项目没有引入这套运行环境的需求 | 2019-08-06 · `e4d0aba` |
| 5. [Perspective](https://github.com/perspective-dev/perspective) · 源自摩根大通，曾在 FINOS | 流式查询、透视和图表。[Vite 示例](https://github.com/perspective-dev/perspective/blob/5227725056137d27c687f5862b0b09266942b6b4/examples/vite-example/src/index.js)和[模拟交易终端](https://perspective-dev.github.io/examples/trading-terminal/)是上手入口 | [旧仓库地址](https://github.com/finos/perspective)已跳转。浏览器端要加载 WASM 和 Web Worker。Python 试验不能证明在现有页面中比普通表格快 | 2026-12-26 · `5227725` |
| 6. [D-Tale](https://github.com/man-group/dtale) · Man Group | 在本机用 Flask 和 React 查看 pandas 数据。适合检查字段分布、异常值和缺失 | [离群值筛选](https://github.com/man-group/dtale/blob/a5807972d5d2eadabd34ee0095df9b82f52d537c/README.md?plain=1#L1036-L1058)用 1.5 倍四分位距，真实大单也可能入选。只作排查，保留原始数据。用脱敏样本，保持自定义过滤默认关闭 | 2026-12-28 · `a580797` |
| 7. [python-training](https://github.com/jpmorganchase/python-training) · 摩根大通 | 面向分析师、交易员和部分客户的数值计算、可视化入门材料。建议先读[跨式期权近似定价](https://github.com/jpmorganchase/python-training/blob/0c536090508181dcfcd64fbcfbfa507cda2db93c/notebooks/2_straddle.ipynb)和[收益率曲面](https://github.com/jpmorganchase/python-training/blob/0c536090508181dcfcd64fbcfbfa507cda2db93c/notebooks/9_3d_plotting.ipynb) | 逐个解析了 10 个 Notebook。[第 6 章](https://github.com/jpmorganchase/python-training/blob/0c536090508181dcfcd64fbcfbfa507cda2db93c/notebooks/6_financial_data.ipynb)只有一个空代码单元。[第 8 章](https://github.com/jpmorganchase/python-training/blob/0c536090508181dcfcd64fbcfbfa507cda2db93c/notebooks/8_altman_z_double_prime.ipynb)的 Alpha Vantage 演示密钥按教材说明只提供 IBM 样例，换股需自备密钥 | 2026-08-24 · `0c53609` |

**ArcticDB 的授权要看版本和用途。** [转换时间表](https://github.com/man-group/ArcticDB/blob/3e965f350bcfe214a61d3bce4283054d72ba45df/README.md?plain=1#L140-L209)列出 5.1 在 2026-11-15 转为 Apache-2.0，7.4 的转换日为 2028-12-22。[厂商 FAQ](https://arcticdb.io/faqs/)称个人、学术及非商业用途可免费使用，企业研究与开发也需商业协议。[许可证的额外授权条款](https://github.com/man-group/ArcticDB/blob/3e965f350bcfe214a61d3bce4283054d72ba45df/LICENSE.txt#L1-L26)则具体列出对数据库服务的限制。三处措辞有差异，商用前按具体发行包和用途向厂商确认。此处只做个人本地合成数据试验。

## 英文清单补充的四个仓库

中文摘录到第 7 项为止。[同题英文帖](https://www.teapaw.org/rvaniaaaa)和 [SMBtech 在 2026-12-27 的报道](https://smbtech.au/news/wall-street-goes-open-source-11-free-quantitative-finance-tools-from-goldman-sachs-jpmorgan-and-bloomberg/)包含全部七个项目，排列次序不同。下列编号按英文帖补充，中文后半段未获独立确认。

| 项目 | 适用场景 | 对当前开发环境的判断 |
| --- | --- | --- |
| 8. [TernFS](https://github.com/XTXMarkets/ternfs) · XTX Markets | 面向机器学习的大型分布式文件系统，目标是写完后不再修改的大文件 | 多节点训练存储遇到瓶颈再研究。与日常更新单只证券行情的需求差距大 |
| 9. [magic-trace](https://github.com/janestreet/magic-trace) · Jane Street | 用 Intel Processor Trace 还原进程执行时间线，适合查罕见延迟 | 采集要求 Linux、支持 Intel PT 的 Intel CPU，多数虚拟机不支持。本机 Apple Silicon 无法原生采集 |
| 10. [Hardcaml](https://github.com/janestreet/hardcaml) · Jane Street | 用 OCaml 描述、仿真数字电路，输出 Verilog 或 VHDL | 有 FPGA 设计需求再看。对现有 Web 应用没有直接加速效果 |
| 11. [Memray](https://github.com/bloomberg/memray) · Bloomberg | Linux 和 macOS 上跟踪 Python 解释器及原生扩展的内存分配，生成火焰图 | 若离线 Python 研究出现内存峰值，优先试它。无法直接诊断浏览器或 Cloudflare Workers 的 JavaScript 堆 |

## 对 TrendSight 的建议

### 先检查重复、乱序和迟到

- **快照看状态，成交看经过。** [共享行情](../web/app/lib/realtimeFeed.ts)已拦截时点倒退和未消除的报价冲突。[腾讯分批明细](../web/app/lib/tencentTradeBatches.ts)会核对交叠的完整秒及量价等字段，跨副本序号可能变化。表格示例里的稳定 ID 是特设条件。真实 L1 不能照搬，按秒或按证券覆盖都会丢掉有效切片。展示总额和净差时要继承[分段核验](../web/app/lib/tradeIntegrity.ts)的暂停状态。
- **按当时看得见的信息做研究。** 假设在 10:00:00 决策，09:59:59 的报价到 10:00:02 才收到。只按报价时间向过去连接会把它带进决策。先按市场、证券、交易日和时段分组，排除当时还未收到的记录，再取容差内的最新有效报价。未来记录可用于事后评估。模拟成交另需决策后可执行的盘口。
- **让回放能回答“当时知道什么”。** [分钟回放](../web/app/lib/minuteReplay.ts)已有确认、本机可用和账户接收三种时间，取其中最晚值，缺送达证据的记录不参与模拟成交。已有测试覆盖 14:24 的 B 和 14:32 的 S 到 14:51 才同批可见。建议把同一批输入的按时到达、延迟、重放、修订四种情形做成对照样本，分别核对可用时间、累计量额、撤回和成交结果。固定原始版本后重复执行应一致，改变到达时间导致的差异应能解释。
- **优先保留研究输入。** 如果历史报告只记交易日，后续数据修订可能改变结论。建议同时记录来源、采集时刻、首次可用时刻、复权口径、输入文件摘要和规则版本，并保留可读取的对应原件。历史数据今天才首次入库时，版本化工具无法还原此前从未采集的版本。

### 若要试界面，选独立的 L1 成交透视表

按需加载 Perspective，先拿已核验的本地样本，按时段、方向、金额区间交叉汇总。保留原始切片与核验状态，区分切片数和真实成交笔数。使用相同样本对照现有页面，先核对行数、总额、方向、未知和暂停状态，再比较加载耗时、内存和持续更新下的交互延迟。只有数据一致、交互确有收益且不拖慢原工作台，才值得接入。

官方 Vite 示例引用的两份 WASM 在 5.13.1 发布包中分别为 [viewer 2,097,109 B](https://unpkg.com/@perspective-dev/viewer@5.13.1/dist/wasm/?meta) 和 [server 2,692,321 B](https://unpkg.com/@perspective-dev/server@5.13.1/dist/wasm/?meta)，合计约 4.57 MiB。这里只统计两份包内文件，未计 JS、样式、网络压缩和浏览器缓存。浏览器 Web Worker 与部署后端的 Cloudflare Worker 是两个运行环境。

## 离线复现

macOS arm64，CPython 3.12.9。两个隔离环境均通过 `pip check`。在空的临时目录执行下面的命令，包安装阶段需要联网。将后面三个 Python 代码块按标题保存到该目录。示例使用合成数据，未写入项目数据库，也未向机构 API 发送请求。

```bash
python3.12 -m venv venv
venv/bin/python -m pip install --only-binary=:all: csp==0.19.1 perspective-python==5.13.1
python3.12 -m venv quant
quant/bin/python -m pip install --only-binary=:all: gs-quant==2.5.1 arcticdb==7.4.0 pandas==2.3.3
venv/bin/python input-modes.py
venv/bin/python table.py
quant/bin/python vintage.py
```

### input-modes.py

[csp 0.19.1](https://pypi.org/project/csp/0.19.1/) 的 `curve` 默认使用 `NON_COLLAPSING`，实验显式比较两种策略。`apart` 按 0、1、2 毫秒回放，`together` 在同一时间戳回放，`push` 在实时引擎输入适配器启动时连续推入三笔。三次独立运行结果一致。

| 输入策略 | apart 累计股数 | together 累计股数 | push 累计股数 |
| --- | --- | --- | --- |
| LAST_VALUE | 100 → 300 → 600 | 300 | 300 |
| NON_COLLAPSING | 100 → 300 → 600 | 100 → 300 → 600 | 100 → 300 → 600 |

模拟模式按时间戳合并，实时模式按引擎周期合并。这里主动改变了消息到达方式，计算节点保持一致。结果说明按最后值合并不适合累计每笔成交，不能由此推算真实行情漏单率。

```python
from datetime import datetime, timedelta, timezone
import csp
from csp.impl.pushadapter import PushInputAdapter
from csp.impl.wiring import py_push_adapter_def

sizes = (100, 200, 300)

class Batch(PushInputAdapter):
    def start(self, starttime, endtime):
        for size in sizes:
            self.push_tick(size)

feed = py_push_adapter_def("feed", Batch, csp.ts[int])

def graph(source, mode):
    if source == "push":
        x = feed(push_mode=mode)
    else:
        gap = 1 if source == "apart" else 0
        rows = [(timedelta(milliseconds=i * gap), v) for i, v in enumerate(sizes)]
        x = csp.curve(int, rows, push_mode=mode)
    csp.add_graph_output("volume", csp.stats.sum(x))

for mode in (csp.PushMode.LAST_VALUE, csp.PushMode.NON_COLLAPSING):
    for source in ("apart", "together", "push"):
        out = csp.run(graph, source, mode, starttime=datetime.now(timezone.utc),
                      endtime=timedelta(seconds=1), realtime=(source == "push"))
        values = [int(v) for _, v in out["volume"]]
        print(mode.name, source, values)
        collapse = mode == csp.PushMode.LAST_VALUE and source != "apart"
        assert values == ([300] if collapse else [100, 300, 600])
```

### table.py

[Perspective Python 5.13.1](https://pypi.org/project/perspective-python/5.13.1/) 的本地引擎。`seq` 只是普通列。第二组用 100 只模拟证券、每只 100 行、每行 100 股。按 ID 重放后合计仍为 1,000,000 股，将一行从 100 改为 250 股，总计变为 1,000,150 股。没有连接浏览器，也未做吞吐量测试。

```python
import perspective
server = perspective.Server()
client = server.new_local_client()
quotes = client.table([{"symbol": "A", "seq": 2, "px": 101}], index="symbol")
view = quotes.view()
quotes.update([{"symbol": "A", "seq": 1, "px": 99}])
assert view.to_records() == [{"symbol": "A", "seq": 1, "px": 99}]

batch = [{"id": i, "symbol": f"S{i%100:03}", "qty": 100} for i in range(10000)]
trades = client.table(batch, index="id")
groups = trades.view(group_by=["symbol"], columns=["qty"], aggregates={"qty": "sum"})
for update, expected in [(batch, 1000000), ([{"id": 0, "symbol": "S000", "qty": 250}], 1000150)]:
    trades.update(update)
    records = groups.to_records()
    assert trades.size() == 10000 and len(records) == 101
    assert records[0]["qty"] == expected
    print(trades.size(), records[0], records[1])
```

### vintage.py

在临时 LMDB 写两版数据，用 [ArcticDB 7.4.0](https://pypi.org/project/arcticdb/7.4.0/) 读取相同日期区间，交给 [gs-quant 2.5.1](https://pypi.org/project/gs-quant/2.5.1/) 计算。版本 0 得到 `[0.1, -0.1]`，默认最新版得到 `[0.1, 0.0]`。这些数值是合成价格的单期简单收益率。

```python
from tempfile import TemporaryDirectory
import pandas as pd
from arcticdb import Arctic
from gs_quant.timeseries.econometrics import returns

days = pd.date_range("2026-12-21", periods=3)
with TemporaryDirectory() as d:
    lib = Arctic("lmdb://" + d).create_library("demo")
    for last in [99., 110.]:
        lib.write("ABC", pd.DataFrame({"close": [100., 110., last]}, index=days))
    for version in (0, None):
        prices = lib.read("ABC", as_of=version, date_range=(days[0], days[-1])).data.close
        change = returns(prices).dropna().round(6).tolist()
        print(version, prices.tolist(), change)
```

### 项目核对范围

在 [web](../web/) 下使用 Node 22.17.1 执行以下命令，55 项通过，0 失败，0 跳过。分别覆盖[分钟回放](../web/tests/minute-replay.test.mjs)、[行情更新](../web/tests/realtime-feed.test.mjs)、[交叠批次](../web/tests/tencent-trade-batches.test.mjs)和[成交核验](../web/tests/trade-integrity.test.mjs)。这些是现有应用的定向回归，未把第三方包接进测试。

```bash
node --experimental-strip-types --test tests/{minute-replay,realtime-feed,tencent-trade-batches,trade-integrity}.test.mjs
```

其余七项只核对公开资料、文件或源码。未运行课程、全量构建、联网回测、真实账户交易及生产性能测试。
