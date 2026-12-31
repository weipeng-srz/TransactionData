# Trade Intel 读取持仓量价证据

## 接入顺序

只连接本机 `127.0.0.1` 的 [reader](local-monitor.md)，发送 `Authorization: Bearer <reader>`，不带 Cookie 和 Origin。使用同一批返回的全仓数据。无需在 Trade Intel 配置行情商、循环请求个股或调用 writer。

| 操作 | HTTP GET | 从仓库根目录运行 |
| --- | --- | --- |
| 核对发布 | `/api/ai/brief?version=1` | `node web/scripts/monitor.mjs --version` |
| 全仓读取 | `/api/ai/brief` | `node web/scripts/monitor.mjs --brief` |
| 同批重读、增量续页 | `/api/ai/brief?snapshot_id=<id>&after=<cursor>` | `node web/scripts/monitor.mjs --brief --snapshot-id=<id> --after=<cursor>` |
| 调度质量 | `/api/ai/brief?quality=1` | `node web/scripts/monitor.mjs --quality` |
| 独立风险窗口 | `/api/ai/research?section=risk` | `node web/scripts/monitor.mjs --research --section=risk` |

1. 要求简报 `schema=trendsight.brief.v2`、`version=2`，使用顶层 `asOf` 和 `snapshot_id`。未带版本的旧服务仍可供旧读者使用，不能向 v2 消费者宣称有量价证据。
2. 按 `holdingsRevision` 和 `stockKey` 关联。`positionSource` 标注账本键、账户版本、记录版本、来源和最后一次余额调整。旧记录来源为 `unknown`。股数和每股成本沿用账户值。任何外部差异都走[余额对账](market-workflows.md#持仓对账与流水)。
3. 快照由一次 D1 批读生成，覆盖持仓、采集、同刻量额、时间线版本、通知和收盘归档。传回原 ID 会冻结计算时钟并比较原数据版本。上限 60 秒，任何相关更新（包括心跳）都可能提前失效。HTTP 409 和 CLI 非零退出的 `snapshot_expired` 要求放弃旧批次并从最后已消费游标重新开始。参数错误返回 400。ID 不替代 reader 鉴权。无 `after` 只给最近 100 个变化，完整历史按[原契约](data-formats.md#本机盯盘接口)读取。
4. 风险与质量查询独立取样，检查各自时点。风险对照持仓版本，不能将两个独立请求视为同一笔原子读取。简报、质量和版本读取均不采集行情、不确认信号、不推进已读。

## 每只持仓的 marketEvidence

| 字段 | 使用条件 |
| --- | --- |
| `latestTrade` | 必须有交易场所报告的本场末笔和时间。原币价格 `price`，UTC 成交 `tradedAt`、采集 `fetchedAt`，来源 `source`。成交到采集为 `delaySeconds`，成交到读取为 `ageSeconds`。超过 120 秒或采集过期标 `stale`。没有可核验的成交时间时为 null。沪深当前报价及分钟尾价无法证明逐笔时点。 |
| `tape` | `day` 是场次交易日，`session` 为 overnight、pre、regular、post 或 null。夜盘从前一美东自然日 20:00 开始，按下一交易日归属，节假日和提前收市见[场次规则](us-session-charts.md)。`asOf` 是这份时段数据的采集截点。 |
| `tape.bars` | 按时间升序 0–2 根已完成、有量、同场的五分钟 K。UTC 区间为 [at, endAt)，date/time 为交易所当地起始日期和时刻，open/high/low/close 为原币每股价格，volume 为股数。无成交证明的空档不补，缺第二根时不借上一场。 |
| `tape.complete` | 当前截点具备完整累计量及两根有效 K。仍须分别检查 VWAP、金额、历史样本和末笔。数据延迟、时钟换场或缺根时检查 `reasons`。相邻采集重叠的同源 K 发生修订时，`revisions` 列出前后收价及股数，暂停本批完整判定。 |
| `volume / amount / vwap` | 自本场起至完成截点的股数、原币金额、每股均价。沪深按同一交易日的上午与下午交易分钟累计。Alpaca 有完整的逐根 VWAP 时按成交股数加权。Robinhood OHLCV 无精确成交额时金额和 VWAP 留空。 |
| `volumeRatio / volumeMedian / sampleCount / basis` | 同刻累计股数 ÷ 历史同刻累计股数中位数。沪深要求新浪前 20 个交易日，美股要求 Robinhood 周窗口前 5 个交易日，同场同开场时间、每个五分钟区间都完整且为正。样本不足则比例和中位数为 null。 |
| `bs.minute / bs.daily` | `latest` 为该交易日最近状态，`lastConfirmed` 供核对仍有效的历史确认，只有 `effective` 表示当前可用。检查实际规则版本、观测、接收、首次确认、撤回及失效时刻。仅观察、未结束、补录、旧规则、撤回、行情冲突及过时分钟不能成为当前确认。扩展时段量价不触发常规盘信号。 |
| `reasons` | 缺失、延迟、仅报价、版本过期、时段错位、历史样本不足、数据冲突等可并存。逐项读取，不能将缺值转成零。 |

### 隔离账户返回示例

以下节选来自 2026-12-31 美东盘前的隔离 Worker，省略其他持仓、账户字段、信号增量及候选。示例 ID 已过期。

```json
{
  "schema": "trendsight.brief.v2",
  "version": 2,
  "snapshot_id": "1798710993170.59c67145bb6879da499dd7d4e4f128fae8067821698dfe9ce4f2481c96ba06c6",
  "asOf": "2026-12-31T09:56:33.170Z",
  "expiresAt": "2026-12-31T09:57:33.170Z",
  "holdingsRevision": 1,
  "holdings": [
    {
      "stockKey": "US:MUU",
      "currency": "USD",
      "marketEvidence": {
        "latestTrade": {
          "price": 10.84,
          "tradedAt": "2026-12-31T09:55:02.70345425Z",
          "fetchedAt": "2026-12-31T09:56:23.491Z",
          "source": "Robinhood 扩展时段末笔",
          "session": "pre",
          "ageSeconds": 90,
          "stale": false,
          "delaySeconds": 80
        },
        "tape": {
          "code": "MUU",
          "asOf": "2026-12-31T09:56:23.156Z",
          "day": "2026-12-31",
          "session": "pre",
          "count": 11,
          "conflict": false,
          "reasons": [
            "来源未提供完整成交额或 VWAP"
          ],
          "volume": 217583,
          "amount": null,
          "vwap": null,
          "sampleCount": 5,
          "volumeMedian": 66082,
          "volumeRatio": 3.2926212887019157,
          "bars": [
            {
              "date": "2026-12-31",
              "time": "04:45",
              "session": "pre",
              "minutes": 5,
              "source": "Robinhood",
              "at": "2026-12-31T09:45:00.000Z",
              "volume": 1854,
              "open": 10.85,
              "high": 10.8578,
              "low": 10.8398,
              "close": 10.85,
              "endAt": "2026-12-31T09:50:00.000Z"
            },
            {
              "date": "2026-12-31",
              "time": "04:50",
              "session": "pre",
              "minutes": 5,
              "source": "Robinhood",
              "at": "2026-12-31T09:50:00.000Z",
              "volume": 29694,
              "open": 10.85,
              "high": 10.85,
              "low": 10.84,
              "close": 10.84,
              "endAt": "2026-12-31T09:55:00.000Z"
            }
          ],
          "basis": "Robinhood 前 5 个交易日同场同刻累计股数中位数，须 5 日连续完整",
          "complete": true
        },
        "bs": {
          "minute": {
            "ruleVersion": "minute-bs/2026-12-25.1",
            "latest": null,
            "lastConfirmed": null,
            "effective": null
          },
          "daily": {
            "ruleVersion": "daily-bs/2026-12-25.1",
            "latest": null,
            "lastConfirmed": null,
            "effective": null
          }
        },
        "reasons": [
          "来源未提供完整成交额或 VWAP",
          "常规报价非当地当日"
        ]
      }
    }
  ]
}
```

## 收盘和风险

- 收盘后按市场读取 `counts.settled[]`。核对 `date`、`holdings`、`valuations`、`dailyFinal`、`dayProfits` 和价格争议数 `review`。调度长时间未更新时，这组同日证据仍然可读，原有 `counts.dayProfits` 和 `counts.valuations` 仍要求常规采集未过期。过期快照不能产生新信号或风险权重。
- `snapshot.latest` 记录最近一次尝试。有效收盘与风险历史按账户、持仓修订、证券、交易日成组保留。失败、时间倒退或重复采集不使历史证据变新。`snapshot.settlementStatus` 给出历史来源、采集时钟、`retained`、版本、修订依据和前版摘要。未取得合格收盘时可能无此对象。首次升级需等待后台取证。
- 分别看 `priceVerified / dailyFinal / volumeFinal / amountFinal / attributionVerified / profitVerified`。量额定稿要求日线和独立报价相符，估算金额不能定稿。价格可用并不证明前收、除权、现金分配、股数和当日成交流水。已定稿的股数或金额后来单独冲突时，`volumeDisputedAt` 或 `amountDisputedAt` 给出发生时间。对应项暂停使用，`historicalClose` 保留原值，其他独立核验项不受影响。实际盈亏只取 `snapshot.quality.dayProfit=verified` 的同日 `snapshot.profit`。冲突时 `review` 提示待复核，保留历史供审计，当前不得据此估值、计算收益或发信号。
- 风险按币种、窗口读取 `total/priced/included/unpriced`。分母为 `exposure.denominator` 的有效报价市值，纳入和已知排除金额为 `includedValue/knownExcludedValue`。有未报价项时 `fullCoverage/excludedValue` 均为 null。逐项检查 `excluded[].reason/excludedValue`。只有 `scope=full` 才能读取全仓波动率，缺价或缺历史时 `dailyVolatility=null`，样本结果见 `sampleDailyVolatility`。

## 回放口径

[真实时段行及边界测试](../web/tests/monitor-tape.test.mjs)中，12 月 31 日美东 04:00 的 SOXL 收 34.33 美元、83,912 股。04:05 的较早观察为 34.32 美元、77,838 股，稍后重取 Robinhood 日、周窗口均为 34.38 美元、78,138 股。较早记录仅有收盘价和股数，不补造开高低。MUU 两根收 10.83 美元，45,058 和 7,875 股。NBIL 第一根 400 股，04:05 缺失。回放不代表数据供应方将永久返回相同版本。

## 本次改动文件

| 目录 | 文件 |
| --- | --- |
| `./` | [README.md](../README.md) |
| `docs/` | [README.md](README.md)、[architecture.md](architecture.md)、[code-map.md](code-map.md)、[data-formats.md](data-formats.md)、[data-sources.md](data-sources.md)、[feature-research-map.md](feature-research-map.md)、[local-monitor.md](local-monitor.md)、[market-workflows.md](market-workflows.md)、本页 monitor-brief-v2.md、[monitor-research.md](monitor-research.md)、[portfolio-risk-contribution.md](portfolio-risk-contribution.md)、[trade-intel.md](trade-intel.md) |
| `docs/ai/` | [README.md](ai/README.md)、[domain-invariants.md](ai/domain-invariants.md)、[verification.md](ai/verification.md) |
| `web/` | [README.md](../web/README.md)、[vite.config.ts](../web/vite.config.ts) |
| `web/app/features/portfolio/` | [HoldingImportPreview.tsx](../web/app/features/portfolio/HoldingImportPreview.tsx)、[HoldingSignals.tsx](../web/app/features/portfolio/HoldingSignals.tsx)、[PortfolioRiskPanel.tsx](../web/app/features/portfolio/PortfolioRiskPanel.tsx)、[RiskCoverage.tsx](../web/app/features/portfolio/RiskCoverage.tsx)、[portfolioRisk.ts](../web/app/features/portfolio/portfolioRisk.ts) |
| `web/app/lib/` | [holdingTurnover.ts](../web/app/lib/holdingTurnover.ts)、[holdingTurnoverSource.ts](../web/app/lib/holdingTurnoverSource.ts)、[monitorBrief.ts](../web/app/lib/monitorBrief.ts)、[monitorClose.ts](../web/app/lib/monitorClose.ts)、[monitorContract.ts](../web/app/lib/monitorContract.ts)、[monitorMarket.ts](../web/app/lib/monitorMarket.ts)、[monitorRisk.ts](../web/app/lib/monitorRisk.ts)、[monitorService.ts](../web/app/lib/monitorService.ts)、[monitorSignals.ts](../web/app/lib/monitorSignals.ts)、[monitorStore.ts](../web/app/lib/monitorStore.ts)、[monitorTape.ts](../web/app/lib/monitorTape.ts)、[usSessionAlpaca.ts](../web/app/lib/usSessionAlpaca.ts)、[usSessionService.ts](../web/app/lib/usSessionService.ts)、[usSessionTrade.ts](../web/app/lib/usSessionTrade.ts)、[usSessionTypes.ts](../web/app/lib/usSessionTypes.ts) |
| `web/e2e/` | [monitor-evidence.spec.mjs](../web/e2e/monitor-evidence.spec.mjs) |
| `web/scripts/` | [monitor-build.mjs](../web/scripts/monitor-build.mjs)、[monitor-health.mjs](../web/scripts/monitor-health.mjs)、[monitor.mjs](../web/scripts/monitor.mjs)、[workbench.mjs](../web/scripts/workbench.mjs) |
| `web/tests/` | [corporate-actions.test.mjs](../web/tests/corporate-actions.test.mjs)、[monitor-health.test.mjs](../web/tests/monitor-health.test.mjs)、[monitor-risk.test.mjs](../web/tests/monitor-risk.test.mjs)、[monitor-service.test.mjs](../web/tests/monitor-service.test.mjs)、[monitor-tape.test.mjs](../web/tests/monitor-tape.test.mjs)、[signal-delivery-recovery.test.mjs](../web/tests/signal-delivery-recovery.test.mjs) |
