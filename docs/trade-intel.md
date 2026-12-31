# Trade Intel 观察日志联查

行情消费另见[持仓简报 v2](monitor-brief-v2.md)。Trade Intel 只需本机 reader 即可一次取得全仓量价证据，日志联查绑定与行情读取互相独立。

在 [交易复盘](trading-review.md) 的「复盘记录」页签展开「Trade Intel 观察日志」。点击「检查联查绑定」可先确认是否为当前登录账户配置了来源。检查只访问 TrendSight，不读取 Trade Intel 内容。点击「在线只读联查」才实际读取一次日志。也可在本机选择保存的完整 `/journal` HTML、JSON 或 JSONL 文件。文件只在浏览器内解析。重新选择、清除预览或切换账户会使上次读取失效。

## 核对理由与后续验证

1. 按证券、日期、决策或理由检索。左侧列出原始判断、触发和失效条件。展开来源详情，核对决策时间、当时已知时间、观测时间、实际录入时间、历史补录标识、当时证据及来源追加复盘。
2. 右侧按市场与证券代码联查当前账户。优先展示同来源 ID 对应记录及最近一次复核结果，没有对应 ID 时展示同股最近记录。「查看同股复盘」只调整本页筛选。
3. 确认成交及未识别类别仅联查。建议和用户要求观察的记录可逐条勾选。所有条目默认未勾选。「勾选当前显示的新增项」只选中当前可见的新增项，换筛选条件后已勾选项仍保留，确认前检查总数。
4. 点击「确认新增观察草稿」后，在本次新增列表中编辑观察，补充需复核的日期。达到计划日后使用[到期复核](research-event-review.md)追加核对结果、判定和证据。来源复盘始终留在联查视图，不能替代本地复核。

导入仅向当前账户 `trendsight.trading-journal.v1` 增加观察草稿，固定为 `kind=observation`、`operation=observe`、`status=draft`。决策日取北京时间，原始判断进入观察依据，触发及失效条件进入下一步。没有复核日期时留空，不推算日期。成交、报价、数量、费用、盈亏、来源复核结果和证据均不会自动写入，持仓和正式流水保持原样。

## 在线连接

在能够访问 Trade Intel 的本机 Worker 部署环境设置两个独立变量。私有地址和账户值不要提交到仓库。

| 变量 | 值 |
| --- | --- |
| `TRADE_INTEL_ORIGIN` | 仅指定协议、私网 IPv4 和端口，例如测试环境的 `http://127.0.0.1:5100`。支持 HTTP 或 HTTPS，地址限回环、RFC 1918 私网及 `100.64.0.0/10`。不含用户名、密码、路径、查询或片段。 |
| `TRADE_INTEL_ACCOUNT` | 唯一可联查该来源的 TrendSight 登录账户 ID。未设置时默认关闭。 |

Trade Intel 能读取 TrendSight 不代表反向联查可用。后台盯盘的 `MONITOR_ACCOUNT` 和 reader 凭据也不会自动开通联查。对于使用 [本机 Worker](local-monitor.md) 的实例，将上述两个变量加入该实例实际载入的私有配置，保留原有变量，重启后使用目标账户检查。停用时移除两项并重启。账户不匹配、配置缺失和地址不合规统一返回 404，避免泄露其他账户的绑定情况。

[只读接口](../web/app/api/trade-intel/route.ts)支持无参数的 `HEAD /api/trade-intel` 和 `GET /api/trade-intel`。除账户中间件外，路由核对当前会话与配置账户。只有 GET 会向已配置的源发送 `GET /journal`，不转发请求凭据，不跟随重定向。服务端读取与响应体共用 10 秒期限，上限 2 MiB。客户端等待 15 秒，响应标记为 `private, no-store`。没有后台抓取或反向写入。

| HTTP | 结果 |
| --- | --- |
| 204 | HEAD 绑定检查通过，无正文。实际连通性与日志完整性需再用 GET 核对。 |
| 200 | `version=1`、`userId`、UTC 读取时刻 `fetchedAt`、`observations`。每条提供 ID、市场、代码、名称、原决策时刻、行动、理由、下一步和只读来源详情 `journal`。读取时刻与决策、确认或复核时刻分别展示。 |
| 400 / 401 | 查询带参数或会话无效。 |
| 404 | 未配置可用来源或当前账户没有联查权限。 |
| 502 | GET 分别提示连接、响应、编码与大小、页面完整性或超时问题。不会回显私网地址与来源正文，可改用本机文件。 |

[页面解析](../web/app/lib/tradeIntelPage.ts)读取服务端 HTML 的 `.dj-entry` 和其中的 `.dj-review`，跳过证据队列及链接，核对页面声明的判断与追加复盘数量。证券按六位 A 股代码或美股代码识别，来源标明币种时额外核对。仅提取文本，不载入页面脚本、图片或外链。如果页面结构变化，先核对解析契约，避免把截断日志当成完整结果。

## 本机文件约定

[文件解析与去重](../web/app/lib/tradeIntel.ts)支持完整日志 HTML 以及以下 UTF-8 JSON 交换格式。JSON 可以是单个对象、数组、每行一个对象的 JSONL，或 `observations` 数组包裹对象。单次读取 1 至 2,000 条，文件最多 2 MiB。任一行字段无效时整份文件停止导入。

```json
{
  "version": 1,
  "observations": [
    {
      "id": "sample-01",
      "market": "US",
      "code": "XYZ",
      "date": "2026-10-20",
      "action": "暂不买入",
      "reason": "等待财报核实",
      "nextAction": "复查收入增速",
      "reviewDate": "2026-10-30"
    }
  ]
}
```

- 必填市场 `CN` 或 `US`、代码、观察理由和日期。A 股代码传六位字符串。日期也可由带时区的 `decisionAt` 或 `observedAt` 得出，若同时给出日期，须与北京时间一致。只接受观察类 `kind`，有成交字段也不作成交处理。
- 建议保留稳定的来源 `id`。可选名称、标题、决策、下一步和复核日期。带来源 ID 的记录使用独立 ID 前缀。同 ID 原文有冲突时整组禁选，保留账户现状。即使 ID 不同，市场、代码、名称、日期、标题、决策及其时点、理由、下一步和复核日期完全一致也按重复处理。后续复核与生成时间不影响去重。缺 ID 的日志被编辑过后，只有内容仍相同才能识别重复。
- 确认时重新读取账户复盘并核对原预览。账户变更需重选，数据变化需重新核对并勾选。合并后复盘键按 UTF-8 计不得超过 2 MiB。沿用[复盘同步机制](trading-review.md#保存与恢复)，未收到回执时可按相同内容重试，清除预览不会撤销已提交的请求。

## 验证

在 `web/` 目录运行下列离线回归。覆盖[只读路由及面板](../web/tests/trade-intel-route.test.mjs)、[字段与冲突](../web/tests/trade-intel.test.mjs)、[复盘保存](../web/tests/review-workspace.test.mjs)和[复核与统计](../web/tests/trading-journal.test.mjs)。样本与账户存储均为测试数据。回环 HTTP 测试确认检查绑定不会读取日志，显式联查只发送一次无凭据的 GET。测试不启用实际账户绑定。

```bash
node --experimental-strip-types --test tests/trade-intel*.test.mjs tests/review-workspace.test.mjs tests/trading-journal.test.mjs
```

实际联查时，核对来源页面与[预览面板](../web/app/features/review/TradeIntelObservations.tsx)的记录和追加复盘总数。用未绑定账户检查访问受限，用测试账户确认成交行不可选、重复导入不追加、其他账户和正式流水不变。
