# TrendSight 组合与持仓验收记录

2026-12-14 · [原始评审](investor-review-2026-12-14.md) · [需求与验收标准](investor-requirements.md)

## 投资者操作与结果

Chrome 使用独立的 Vite 目录、全新本地 D1 和新建的测试账户。注册、账户写入和版本核对走实际应用。行情与信号用固定样本模拟，历史日线、新闻和外部数据不可用时保留页面的降级提示。未操作真实账户、委托交易或线上数据库。

| 编号 | 核查结果 | 可复跑的证据 |
| --- | --- | --- |
| IR01 | 导入三只，模拟苹果缺价。人民币市值小计 ¥156,372.00，已估值成本 ¥152,400.00，全仓成本 ¥172,560.00。+2.61% 仅针对已估值部分。恢复报价后全仓市值 ¥180,754.80。 | [成本与分母](../web/tests/portfolio-investor.test.mjs)、[组合汇总](../web/tests/watchlist.test.mjs) |
| IR05 | 预览页面显示市场、证券键、币种、股数与均价。错误行显示来源行号和原文。上传到预览未新增账户写入，取消未增加持仓。另测带换行名称、市场与代码冲突、币种与成本符号冲突。 | [冲突和原始行](../web/tests/portfolio-investor.test.mjs)、[CSV 往返](../web/tests/holdings.test.mjs) |
| IR06 | 默认确认导入三只，自选仍为空。勾选同步加入后，自选达到 50 只时再导入一只，结果为 51 只持仓、50 只原自选。新证券未挤掉原末项。 | [50 与 200 两种上限](../web/tests/portfolio-investor.test.mjs)、[持仓独立性](../web/tests/holdings-independence.test.mjs) |
| IR07 | A 股 12 月 14 日 −¥248.00，美股 12 月 11 日 −$27.80，汇率 7.20。页面并列原币结果，折算 −¥448.16 标记“跨交易日估算”。 | [分市场日盈亏](../web/tests/portfolio-investor.test.mjs)、[折算展示](../web/tests/ux-release-guardrails.test.mjs) |
| IR08 | 当天导入后在行内展开“假设上一交易日已持有当前股数”，可查股数、前收、现价和日历排除原因。交易记录缺失时无法重建当天实际盈亏。 | [日历变仓口径](../web/tests/portfolio-earnings.test.mjs)、[自动记录](../web/tests/portfolio-earnings-recorder.test.mjs) |
| IR09 | 研究复核显示苹果美元仓内 100.0%、全仓 13.5%、USD/CNY 7.2，茅台人民币仓内 98.5%、全仓 85.2%。无有效汇率或缺价时不提供折算权重，同币种内缺价也不推断集中度。 | [权重的分母](../web/tests/portfolio-investor.test.mjs)、[按币种风险](../web/tests/portfolio-presentation.test.mjs) |
| IR10 | 选择前 20 日高点，在缺失可核验日线的样本中三只均为暂不可判，点开可查复权依据。单元样本同时覆盖命中、明确不符、不可判。 | [三类计数](../web/tests/portfolio-investor.test.mjs)、[复权及关键位](../web/tests/holding-daily-levels.test.mjs) |
| IR11 | 模拟 14 时 42 分的信号在 17 时 21 分首次入账。默认折叠，点击反转计数后展开，仍显示覆盖未知。未读数量由账户维护，包含历史记录。 | [首见和状态](../web/tests/portfolio-investor.test.mjs)、[真实存储与翻页](../web/tests/holding-signal-timeline.test.mjs) |
| IR12 | Chrome 下载 B、1m、已确认、仅未读、反转的 CSV，检查查询条件、导出时刻和命中数，随后清空筛选。程序测试另核查市场、证券、已读位置和覆盖缺口。 | [导出断言](../web/tests/portfolio-investor.test.mjs)、[跨页快照](../web/tests/holding-signal-timeline.test.mjs) |
| IR13 | 回放数据缺口时展示复核原因。完整数据下用 63 分样本验证集中度告警优先，信心不足单列。无持仓的自选使用观察用语。组合评分、预测、回测和风险输入共用标记临时日线的序列。 | [复核排序](../web/tests/portfolio-workbench.test.mjs)、[低信心与集中度](../web/tests/portfolio-investor.test.mjs)、[预测入口](../web/tests/portfolio-prediction.test.mjs) |
| IR30 | 清空预览可取消，确认后持仓从 3 只变 2 只，撤销恢复。另窗把平安从 200 股改为 300 股后，撤销苹果需先核对差异。另窗重新录入苹果 28 股时禁止覆盖。自选移除和撤销独立，另窗移除其他自选后先提示差异，二次确认仅恢复指定项。 | [清空前后状态](../web/tests/portfolio-position-cleanup.test.mjs)、[差异判断](../web/tests/portfolio-investor.test.mjs) |

## 修复与验收边界

- [持仓导入预览](../web/app/features/portfolio/HoldingImportPreview.tsx)在确认前只读，按文件顺序分配可用名额。持仓、自选分别写账户键，保存失败按各键同步状态处理。撤销保留在本次页面的内存，持仓与自选各保留最近一次操作，刷新或离开后不承诺恢复。
- [时间线](../web/app/lib/holdingSignalTimeline.ts)采用首条从空状态开始的记录作为账户首见依据，缺少初始变更时展示未知。首次看到晚于信号 2 分钟以上视为“历史补录或延迟到达”。这是展示规则，不能区分网络延迟和历史回填。四种分类按已加载条目计数，可重叠，导出会读取完整查询页后再应用分类。
- 两窗口同时自动录制曾触发组合收益 409。[录制器](../web/app/hooks/usePortfolioEarningsRecorder.ts)现按账户申请同源 Web Lock，重新读取持仓和收益版本、复算、去重并等待写入确认。[计算器](../web/app/lib/portfolioEarnings.ts)保留相同持仓中覆盖更完整或更新的观测。增加自选跨窗口用例后，完整流程记录 8 次收益版本读取、4 次收益写入、12 次持仓版本读取，409 和页面异常均为 0。无 Web Locks 时仍刷新并校验版本，跨设备或并发冲突沿用账户提示，不会自动覆盖。无锁降级用受控测试验证。
- 在 320、390、820、821、1440 像素宽度检查持仓汇总和列表，页面无整体横向溢出。浏览器验证使用受控行情和信号响应，实时供应商可用性与未来交易日不在该结论内。

## 研发复验

从 `web/` 使用 Node 22 运行，172 项通过，0 跳过。另通过 TypeScript 无输出检查及改动文件 ESLint。

```sh
node --experimental-strip-types --test tests/{portfolio-*,holdings*,holding-*,quote-signal-evidence,watchlist,sidebar-watchlist-score,us-stocks,card-control-layout,ux-release-guardrails,information-architecture}.test.mjs
node_modules/.bin/tsc --noEmit --incremental false
```
