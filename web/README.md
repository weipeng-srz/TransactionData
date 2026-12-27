# TrendSight Web 开发指南

这里是应用根目录。产品概览与数据口径见 [仓库 README](../README.md)；AI 开始修改前读 [AGENTS.md](../AGENTS.md) 和 [上下文入口](../docs/ai/README.md)。查代码用 [代码地图](../docs/code-map.md)，理解运行链路用 [技术架构](../docs/architecture.md)。

核对持仓、分时、盘口回放和选股请先读[操作与验收说明](../docs/market-workflows.md)，再按[验证矩阵](../docs/ai/verification.md)选择测试。

## 环境与首次启动

- Node.js **22.13+**，推荐按 [.nvmrc](.nvmrc) 选择版本；测试使用 Node 原生 TypeScript 类型剥离与 `node:sqlite`。
- pnpm **10**，精确版本以 [package.json](package.json) 的 `packageManager` 为准。

在仓库根目录执行：

```bash
cd web
pnpm install --frozen-lockfile
pnpm dev
```

打开终端打印的地址。`pnpm dev` 先对项目本地 D1 幂等应用尚未执行的 `drizzle/` 迁移，失败则不启动服务。首次使用个人功能须注册本地账户；访客可使用个股查询。开发、构建与预览实际运行 vinext，配置入口是 [vite.config.ts](vite.config.ts)。

## 日常命令

以下均在 `web/` 执行，脚本真相来源是 [package.json](package.json)。

| 命令 | 用途与副作用 |
| --- | --- |
| `pnpm dev` | 应用本地迁移后启动 vinext 开发服务；写 `.wrangler/` |
| `pnpm build` | 构建 Worker 与静态资源，生成 `dist/`，打包托管配置和迁移 |
| `pnpm start` | 预览已有构建；先运行 `pnpm build` |
| `pnpm lint` | ESLint，忽略 `dist/` 和 `.next/` |
| `pnpm test` | **先 build，再执行全部 `tests/*.test.mjs`**；不必紧邻再跑一次 build |
| `node --experimental-strip-types --test tests/market-parser.test.mjs` | 示例：只跑相关 Node 测试；不自动构建 |
| `pnpm db:generate` | 从 `db/*.ts` 生成 Drizzle 迁移文件；不会应用迁移 |
| `pnpm db:migrate:local` | 幂等应用本地 D1 迁移；不修改远端 D1 |

测试选组、需要构建的测试、迁移验证和研究脚本副作用见 [验证指南](../docs/ai/verification.md)。[CI](../.github/workflows/ci.yml) 执行依赖安装、lint 和 `pnpm test`。

修改布局后，按[桌面与移动端交互验收步骤](../docs/ai/verification.md#桌面布局与交互)复查吸顶导航、列表定位、数据卡裁切和横屏弹窗。

## 目录导航

| 目录 / 文件 | 职责 |
| --- | --- |
| `app/page.tsx` | 组合首页与个股工作台的状态编排 |
| `app/screener/`、`app/global-markets/`、`app/review/` | 选股、全球市场、交易复盘页面 |
| `app/login/`、`app/register/`、`app/account/` | 账户页面 |
| `app/features/` | 个股模型、研究笔记、复盘等功能模块 |
| `app/components/` | 图表、财务、组合、研究面板和共享 UI |
| `app/lib/` | 领域计算、解析器、上游适配、账户状态与导航工具 |
| `app/api/`、`middleware.ts` | 同域接口与访问控制 |
| `db/`、`drizzle/` | D1 连接、各业务表 schema、SQL 迁移 |
| `worker/`、`plugins/` | Worker 入口与 Sites 构建元数据打包 |
| `tests/` | Node 测试：计算、契约、SQLite、源码约束和构建产物验证 |
| `scripts/`、`reports/` | 本地迁移、模型研究/回测脚本、历史研究报告 |
| `public/` | 图标和社交预览资源 |

## 数据与维护边界

- 行情、财务、新闻经同域 API 获取；A 股与美股端点分开，响应约定见 [数据格式](../docs/data-formats.md)。
- 分钟 K 以结束时间标记，沪深 14:57 分钟栏仍属连续竞价。分钟源异常时保留同证券同交易日的合格快照，仅供查看。修改此链路后运行 `node --experimental-strip-types --test tests/realtime-feed.test.mjs tests/cn-trading-session.test.mjs tests/realtime-chart-presentation.test.mjs tests/minute-evidence-clock.test.mjs tests/us-minute-market.test.mjs`。
- 美股收盘核对[日 K 精度与官方记录格式](../docs/data-formats.md#美股日-k-和权益事件)。可选 `US_OFFICIAL_CLOSES` 载入核实过的交易所记录。也可将服务端 `US_OFFICIAL_CLOSE_URL` 指向部署方授权的 HTTPS 供数端，接收 `GET ?code=SOXL` 并返回同格式公开 JSON 数组。预算 2.5 秒，不跟随重定向。未配置、超时或校验失败时不引入额外证据。两路同日重复有效记录弃用。另有独立的 Yahoo Finance 公开日线交叉核验，收盘后至少 20 分钟才尝试，预算 1.9 秒。交易所记录优先。满足[估值条件](../docs/ai/domain-invariants.md)才单独恢复估值，异价日 K 继续隔离。运行 `node --experimental-strip-types --test tests/close-continuity.test.mjs tests/us-close-evidence.test.mjs tests/us-minute-market.test.mjs tests/stock-page-lifecycle.test.mjs` 检查价格、缺口与盘后轮询。
- 账户资料、密码哈希、会话和个人工作区数据保存到 D1。`accountStorage` 是内存门面，通过 `/api/account-data` 按用户与数据键持久化；不把私人数据写入 Local Storage。
- 持仓清仓归档沿用 `ticklens.holdings.v1`，信号时钟和版本沿用 D1 变更 JSON，均无需新增迁移。上线时刷新旧页面，避免旧版写入端丢掉归档字段。参见[持仓契约](../docs/data-formats.md#持仓导入和选股跟踪)。
- `middleware.ts` 与 `accessPolicy.ts` 保护非公开页面和接口。账户数据写入校验用户、逐键版本与幂等请求 ID；冲突不会覆盖其他窗口的保存。
- `/api/telemetry` 对访客开放，只接收白名单事件的每日次数/耗时，不收集证券查询或个人研究内容；其他账户接口仍需登录。
- 个股查询共用 15 秒预算；超时显示错误和重试，切换/离开页面取消旧请求。历史行情/新闻成功 CSV 可异步进入浏览器 Cache API，仅在预算内网络异常时使用七天内只读缓存；HTTP 错误、取消与整体超时不回退，该机制不覆盖账户保存或财务请求。
- 旧 `research-state` 接口保留兼容清理逻辑；旧浏览器/`local-preview` 数据不自动归属新账户。`ticklens.*` 是仍在使用的兼容标识。
- 预测、评分与回测口径见 [功能研究地图](../docs/feature-research-map.md) 和 [领域约束](../docs/ai/domain-invariants.md)，不要把历史报告结论当成当前模型保证。
- 个股日 K 的 V3 是手动选择的研究版。运行 `node --experimental-strip-types --test tests/bs-signal-v3.test.mjs` 可检查定稿、信号分级及样本切分。离线重跑 `node --experimental-strip-types scripts/validate-bs-daily.mjs` 需额外的[清单和行情缓存](../docs/ai/verification.md#研究脚本不是日常回归测试)，不联网、不写模型。

### 故障恢复与数据截止回归

从 `web/` 运行下列测试，浏览器场景见[验证指南](../docs/ai/verification.md#按功能选组)。选股断点只在本次登录会话短期有效。持仓逐只重试和分钟回放不需要新增数据库表。

```bash
node --experimental-strip-types --test tests/{screener-checkpoint,screener-request-lifecycle,portfolio-coverage,portfolio-return-coverage,minute-replay-ui}.test.mjs
node --experimental-strip-types --test tests/{stock-page-lifecycle,us-minute-market,us-stock-news,news-events,next-day-prediction,holding-risk}.test.mjs
```

## 数据库与托管

A 股选股支持同一轮连续评分，用户可在报价有效期内暂停或继续。使用 `node --experimental-strip-types --test tests/round-and-trades.test.mjs` 检查报价复用、累计排名、建仓盈亏、信号时效和独立监控。规则与记录按账户写入 `ticklens.price-monitors.v1`，可选成交流水沿用 `ticklens.holdings.v1`，无需 D1 表迁移。更新前的客户端无法保留新字段，请先刷新所有编辑窗口。

持仓页展示逐只行情时点、按市场交易日的浮动盈亏和持仓信号。展开时间线可按周期、未读、方向反转与收盘确认筛选、分页及导出。首次确认和最近复核独立记录，采集覆盖按实际核验的 K 线计算。账本通过 `/api/holding-signals` 保存到 D1。

持仓行展示前一交易日低点、前 10 日低点和前 20 日高点，并分别支持 ±2% 筛选。持仓可沿用个股详情缓存中的已核验历史日 K。盘中同刻量额与盘后全天成交量比分开显示。跨日盈亏分列，除息日派现与原始价、复权价分别核对。分钟回放可从账户读取历史变更，盘口 CSV 只在当前页面内处理。时间线中的单条信号可展开「公告与信号时间对照」。同行与公告覆盖有可核验数据的沪深 A 股。

两窗口核对通过 `GET /api/account-data?key=ticklens.holdings.v1` 读取已确认版本。持仓批量回执列出新增、更新与未保存行。相关回归见 [验证指南](../docs/ai/verification.md#按功能选组)。

默认本地 D1 存储根为 `.wrangler/state`，实际库位于其下 `v3/d1`；`pnpm dev` 和迁移脚本使用同一位置。需要验证全新库时，用临时目录运行迁移，方法见 [验证指南](../docs/ai/verification.md)，无需删除现有账户数据。

`.openai/hosting.json` 声明托管元数据与逻辑绑定；`plugins/sites-vite-plugin.ts` 构建后复制它及 SQL 迁移到 `dist/.openai/`。构建不自动应用远端迁移或发布。Fork / 独立部署需配置自己的托管资源，发布前对目标 D1 应用全部迁移。

不要提交 `.env*`、`.dev.vars*`、`.wrangler/`、`dist/` 或访问凭据。功能完成时在同一变更中 [同步相关文档](../docs/ai/documentation-maintenance.md)，记录新的入口、契约、限制和验证命令。

手机交互改动遵循 [50项产品说明](../docs/mobile-ux-product-spec.md) 与 [测试方案](../docs/mobile-ux-test-plan.md)。新增共享样式层 `app/mobile.css` 在 `layout.tsx` 最后加载，并限于 `max-width: 820px`；组件样式也需守住同一桌面隔离边界。局部导航验证可运行 `node --experimental-strip-types --test tests/mobile-banner-behavior.test.mjs tests/mobile-layout.test.mjs tests/site-banner-layout.test.mjs`。浏览器验收结果见 [验收记录](../docs/mobile-ux-acceptance.md)。

## 投资者工作流回归

修改桌面页面或共享导航后，按[桌面布局与交互](../docs/ai/verification.md#桌面布局与交互)跑对应测试和浏览器检查。窄桌面需比对正文实际宽度，检查图表设置展开和吸顶页签切换后的内容位置。

在此目录使用 Node 22。先运行 `node --experimental-strip-types --test tests/investor-stock.test.mjs tests/investor-markets.test.mjs tests/portfolio-investor.test.mjs tests/review-account-database.test.mjs`，再执行 `pnpm exec tsc --noEmit --incremental false`、`pnpm lint` 和 `pnpm test`。本轮保留 v1 数据兼容性，无新增迁移。全量测试已包含构建。参考[验收记录](../docs/investor-acceptance.md)。
