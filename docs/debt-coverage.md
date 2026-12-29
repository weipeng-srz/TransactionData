# 有息负债的分项覆盖与比较

在「财务趋势 → 资产负债与经营质量」或展开后的财务明细里，点击「查看有息负债分项」。每期显示期末日、各项金额或缺失原因。金额沿用财报币种，A 股为人民币，美股为美元。

## 计算口径

| 市场 | 同一期需要的分项 | 取数约束 |
| --- | --- | --- |
| [A 股](../web/app/lib/financialAnalysis.ts) | 短期借款 `SHORT_LOAN`、长期借款 `LONG_LOAN`、应付债券 `BOND_PAYABLE`、一年内到期非流动负债 `NONCURRENT_LIAB_1YEAR`、租赁负债 `LEASE_LIAB` | 同一自然季末的资产负债表，允许数值型字符串 |
| [美股](../web/app/lib/usStockFinancials.ts) | 短期借款 `ShortTermBorrowings`、长期债务流动部分 `LongTermDebtCurrent`、非流动部分 `LongTermDebtNoncurrent`、融资租赁负债 `FinanceLeaseLiability` | 与该财季申报的期末日和申报编号 `accn` 一致的 SEC 美元时点值，要求数值类型 |

这是项目按指定科目计算的研究指标。公司可能使用其他标签或合并列报，缺项并不能证明没有借款。这里不从其他申报批次补值，也不根据负债总额推算有息部分。

财报接口每个 `analysis.periods[]` 提供 `debtCoverage`。其中 `parts[]` 列出分项名称、金额与状态。

| 状态 | 含义 |
| --- | --- |
| `reported` | 有效非负金额，明确为零也计入覆盖 |
| `unavailable` | 这次响应没有返回字段或相应的美元数据源 |
| `unreported` | 字段留空，或该申报没有相符的期末金额。无法据此推断公司是否在其他位置披露 |
| `invalid` | 金额无法解析、为负或记录未通过有效性检查 |

有已知金额时，`knownSubtotal` 为这些分项的小计。全部缺失时小计留空。只有全部分项都有效且合计有限时，才生成 `total` 并写入 `balance.interestBearingDebt`。计算 `balance.netDebt` 还需同一期货币资金。单独披露的负债总额和资产负债率按各自的字段计算。

## 趋势、规则和导出

- 同比、环比需要两期对应指标有效且基期非零。上期缺项不影响本期完整金额。只有有息负债同比为正且超过营收同比 20 个百分点时，才提示「债务扩张」。
- [面板](../web/app/components/FinancialDashboard.tsx)不采用旧缓存中缺少分项记录的债务金额和增速。已知小计仅用于分项核查。表格及所见表格 CSV 对不可用指标展示「—」，[数值 CSV](../web/app/lib/financialComparison.ts) 留空。
- 合成样例中两期短借均为 10、本期长借为 80、其他三项明确为 0、货币资金为 50。若上期长借留空或异常，上期仅显示小计 10，本期有息负债 90、净负债 40，同比留空。若上期长借明确为 0，上期有息负债为 10，增长率为 800%。

从仓库根目录运行离线回归，覆盖 [A 股分项](../web/tests/financial-analysis.test.mjs)、[SEC 申报匹配](../web/tests/financial-integrity.test.mjs) 和 [页面与导出](../web/tests/financial-dashboard.test.mjs)。

```bash
cd web
node --experimental-strip-types --test tests/{financial-analysis,financial-integrity,financial-dashboard}.test.mjs
```
