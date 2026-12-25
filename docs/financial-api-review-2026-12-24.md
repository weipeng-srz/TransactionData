# 同花顺 Financial-API 接入调研

2026-12-24 · [官方仓库快照 2026.12.23.1](https://github.com/Hithink-Tech-Org/Financial-API/tree/cb34999d4013b2750892cf9cd44ee9a374346e97) · TrendSight `44acf1f` · 接入前评估

**建议试用。优先补全 A 股选股的行业和概念，再用未复权日线核对价格。** 保留现有实时报价、分钟信号和持仓估值链路。若只做个人离线研究，优先试全市场 Parquet。若准备在网站向多用户展示，先确认数据授权与账号额度。

## 开放了什么

同花顺维护远端数据服务，GitHub 提供接口说明、客户端、示例和本地研究工具。下载仓库后仍需连接远端取数。应用可直接使用 [REST](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/README.md)，对话工具可接 [MCP](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/mcp.md)，本地可用 CLI、Python、DuckDB 或 DeepSeek Harness 插件。[官方项目说明](https://github.com/Hithink-Tech-Org/Financial-API)

按该提交 `docs/api/*/README.md` 中标为公开的 GET 路径去重，得到 113 条，另有 3 条文件下载地址接口。目录还列有 13 条端内专用路径。此为文档统计，实际权限取决于账户。除 A 股外，还覆盖指数和板块、公募基金、部分期货期权数据、港股新股和资讯。

| 方向 | 可拿到什么 | 对 TrendSight 的价值和限制 |
| --- | --- | --- |
| [行业和板块](https://fuyao.aicubes.cn/docs/api-reference/a-share-index/#stock-sector-memberships) | 最多 100 股反查当前行业、概念、地域和特色板块，也可正查成分股 | 补全普通候选股的题材。更新失败可沿用上次结果，无法据此重建历史成分 |
| [行情快照与历史](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/a-share/prices.md) | 指定多股或全市场分页快照。单股历史为日 K，批量最多 10 股，支持日、周、月，单次跨度最多 10 年 | 核对开高低收、成交量和成交额。快照时间取整批最新有效时间，不能证明每只股票的报价时刻 |
| [集合竞价](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/a-share/auction.md)和[涨跌停](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/a-share/limit-up-data.md) | 竞价量额、未匹配量、量比，涨跌停池、炸板、连板 | 适合盘前观察和盘后复盘。竞价时间戳是响应组装时间，应核对阶段和状态。连板天梯限近 30 个交易日，每个板位最多 4 只，统计总数应取完整分页股票池 |
| [龙虎榜](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/a-share/special-data-dragon-tiger-list.md)和[资讯](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/news/README.md) | 近一年龙虎榜、机构榜、游资榜，快讯、公告列表及解读、个股分时新闻 | 龙虎榜省略日期可能取前一交易日。明确指定并校验交易日，保留现有[席位明细](../web/app/lib/stockDisclosures.ts)和巨潮公告原文 |
| [财务三表](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/a-share/financials.md)和[估值](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/a-share/valuations-snapshot.md) | 三表按报告期查询，可批量。估值有 PE、PB、PS、PCF 的最新快照 | 可与[现有财务模块](../web/app/lib/financials.ts)核对，历史研究需另找首发版本和当时估值 |

**公开范围的缺口。** [官方说明](https://github.com/Hithink-Tech-Org/Financial-API#数据能力范围)排除了 A 股分钟 K、Tick、Level-2、港美股行情和完整新闻公告、研报原文库。[主力资金、高频动向及筹码形态](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/a-share/README.md)属于客户端专用能力。龙虎榜披露也无法还原盘中每笔买卖的账户身份。

## 最值得验证的两个改进

1. **让更多选股结果有行业和概念。** [选股数据模块](../web/app/lib/screenerData.ts)的 `cnSeed` 优先取今日或昨日涨停池的行业，其他股票可能只显示“沪深A股”。官网的 `GET /api/a-share-index/constituents/ths-index-list-by-stock` 使用单数参数 `thscode`，首批最多 36 只可一次查完。建议先单列同花顺分类，统计新增覆盖和冲突，保留原始来源与空结果。该接口见[官网完整契约](https://fuyao.aicubes.cn/llms-full.txt)，本次 [GitHub 指数目录](https://github.com/Hithink-Tech-Org/Financial-API/blob/cb34999d4013b2750892cf9cd44ee9a374346e97/docs/api/index/README.md)尚未列出，需带 Key 验证。
2. **减少候选日线请求，增加独立核验。** 当前 `buildCNFeed` 对每只候选调用 `fetchCNDailyRows` 获取 90 根日线。满批 36 只在统一时间窗下可拆为 4 次 `historical-batch`，明确传 `interval=1d&adjust=none`。这只计算候选历史请求，不含行情列表、沪深 300、涨停池和财务，也未测实际提速。保留原始成交额和现有 `收盘价 × 成交量` 估算值的区别，先对照再决定是否用于评分。

两处容易误接。行情中的 `volume` 单位为股，`turnover` 是成交额（元），对应本地 `amount`。本地 `turnover` 表示换手率（%），参与风险扣分。快照也缺少简称、市值和逐股时刻，无法原样替代新浪选股列表。沪深盘后报价仍须满足[收盘复核](../web/app/lib/dailyCloseReview.ts)的独立日线和末分钟条件，保留[既有分钟主备源](../web/app/lib/realtimeMarket.ts)。

## 用于回测前的三项核验

[Market Dumps](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/market-dumps.md)提供近十年全市场未复权日线、最近十个交易日增量和分红送配事件三种 Parquet 文件。个人研究可用 [marketdb / DuckDB](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/python/toolkit/marketdb/README.md) 离线查询。按证券与日期合并重叠区间，记录每次采集时间和历史修订。签名链接约五分钟有效，不写日志。

| 风险 | 查到的证据 | 研究处理 |
| --- | --- | --- |
| 幸存者偏差 | [项目方 9 月 20 日回复](https://github.com/Hithink-Tech-Org/Financial-API/issues/64#issuecomment-5749742121)称当时全量日线只含尚未退市的股票 | 用已退市样本复核最新文件。补齐历史证券池、交易状态前，结果只代表样本内股票 |
| 复权价格不可直接对账 | [项目方 9 月 14 日复测](https://github.com/Hithink-Tech-Org/Financial-API/issues/76#issuecomment-5657687077)发现贵州茅台部分日期的预复权开高低收相对原价的比例不一致。在线历史接口默认前复权 | 用不复权价核对成交和持仓。按除权日核对派现、送股、配股。[本地复权代码](https://github.com/Hithink-Tech-Org/Financial-API/blob/cb34999d4013b2750892cf9cd44ee9a374346e97/python/marketdb/calculations/adjustment.py#L96-L114)以最新日期归一化前复权因子，历史模拟应固定当时可用窗口 |
| 财报版本穿越 | 同花顺 `300033.SZ` 2025 年前三季度累计基本每股收益在[首发三季报第 9 页](https://disc.static.szse.cn/download/disc/disk03/finalpage/2025-10-23/13da4567-dead-47f5-bb6a-8bd7f971ca2e.PDF#page=9)为 2.24 元，在[次年三季报第 9 页](https://static.cninfo.com.cn/finalpage/2026-10-23/1225616007.PDF#page=9)同期栏为 1.6026 元。[项目方 12 月 9 日复测](https://github.com/Hithink-Tech-Org/Financial-API/issues/138#issuecomment-7541831415)返回后者 | `period_end_ms` 是期末，`report_date_ms` 可能是后续披露日。按日期过滤只能排除晚到的记录。要还原当时可见的数值，需首发原文或带采集时间的版本存档 |

## 费用、权限与试用步骤

- [项目方支持个人研究](https://github.com/Hithink-Tech-Org/Financial-API/issues/146#issuecomment-7686078781)。[12 月 17 日答复](https://github.com/Hithink-Tech-Org/Financial-API/issues/155#issuecomment-7791558865)称公开数据、历史日线和 Market Dumps 当时免费，个人上限每秒 10 次，日额度动态调整。[同一账号的多个 Key 共享额度](https://github.com/Hithink-Tech-Org/Financial-API/issues/134#issuecomment-7791862864)，批量按请求计。通过额度检查后业务出错也可能扣次。[MIT 许可](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/LICENSE)覆盖代码与随附文档，未查到可据此授权对外多用户行情展示、商业再分发或长期云端留存的条款。
- 登录同花顺账号，在 [Key 管理页](https://fuyao.aicubes.cn/admin/)签发凭据，也可用[在线调试](https://fuyao.aicubes.cn/playground/)。TrendSight 如试接，建议从 Worker 服务端以 `X-api-key` 请求，密钥仅放 Secret。按[接口契约](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/README.md)检查 HTTP 200 和业务码 0，再逐个核对返回证券。批量历史和财报可能省略无效目标，合法空组和请求失败分开记。遇到 [429 / 4001](https://fuyao.aicubes.cn/llms.txt) 区分秒限流降频与日额度用尽后停至次日。
- 建议先选沪深普通股、高分红股、除权或停牌样本及北交所股票，按同一交易日对比最近 90 根未复权开高低收、量额、缺日原因及行业覆盖。再用 36 只候选实测原链路与批量请求的耗时、缺组数和额度变化。先记录差异，不改动评分、持仓和信号。复核规则见[数据来源](data-sources.md)及[领域约束](ai/domain-invariants.md)。

**本次验证范围。** 核对了官方仓库、网站契约、维护者回复、两份法定报告和本地调用链。未携带 Key 请求 `GET /api/meta/tickers/search?q=600519&limit=1`，得到 HTTP 200、业务码 2003 和 `Missing X-api-key`。未登录、未申请凭据、未获取授权行情或下载全量数据。账号权限、实时延迟、最新样本完整性和 Worker 可用性仍待验证。
