# TrendSight 复盘与账户验收记录

评审日期为 2026-12-14，覆盖[投资者体验评审](investor-review-2026-12-14.md)和[产品需求](investor-requirements.md)中的 IR28、IR29、IR31、IR32、IR33、IR49、IR50。

## 产品验收

浏览器验收使用独立临时目录、全新本地 D1、Chrome 和合成账号。行情为确定性测试数据，交易、费用和复核结果均为验收输入。登录、注册、账户读写、版本冲突和备份下载走应用实际流程。其他窗口的写入既通过页面操作复现，也通过同一测试账号的账户接口构造。

| 需求 | 投资者操作与结果 | 可复跑的证据 |
| --- | --- | --- |
| IR28 | 老窗口打开茅台个股复盘时为 0 篇，另一窗口新增一篇后切回，老窗口读到 1 篇。复盘中心也能在窗口重新激活后更新。已保存时间与最近核对时间分列，编辑中的文本由本机保留。 | [个股入口](../web/tests/stock-review-entry.test.mjs)、[并发与账户隔离](../web/tests/review-account-database.test.mjs)、[编辑期间远端更新](../web/tests/review-workspace.test.mjs) |
| IR29 | 触发真实 409 后，可查看类别、两侧时间及差异字段，下载单项对照。两端改不同记录时，可合并并保存。同一条记录被双方修改，或预览后服务器又有更新时，禁止直接覆盖。冲突保留期间另一数据键仍能保存。 | [SQLite 冲突、合并、再次冲突](../web/tests/review-account-database.test.mjs)、[其他键继续保存](../web/tests/account-data.test.mjs) |
| IR31 | 入价 100、出价 101、数量 100、费用留空时，完整平仓样本为 0。点击“待补费用 1”打开原记录，补 5 后净额为 ¥95.00，待补费用归零。 | [交易分组与净额](../web/tests/trading-journal.test.mjs) |
| IR32 | 已复核需填写结果并保留原计划和实际日期。完成后离开到期待办，在历史中可读核对内容。延期和再观察均可安排新日期，不能填当天或更早。 | [复核历史与非法日期](../web/tests/trading-journal.test.mjs)、[到期筛选](../web/tests/review-workspace.test.mjs) |
| IR33 | 单笔获利显示 1/1 在百分比之前。v1 有一次遵守、v2 无有效评价时，当前版本显示“0 次，暂无执行率”，全部版本显示 1/1。点击后只出现那篇参与统计的复盘。 | [规则快照与版本分母](../web/tests/trading-journal.test.mjs) |
| IR49 | 在 390 像素宽度从个股新建，快速观察一行文字即可保存，带入代码、日期及测试报价时点。补全后记录 ID 不变。桌面端选择卖出、数量 200、价格 102，完整表单保留原输入，缺必填项时阻止完成。未选择类型不会产生空白交易草稿。 | [快速录入](../web/tests/review-editor.test.mjs)、[草稿与研究池](../web/tests/review-workspace.test.mjs) |
| IR50 | 登录页、注册页均提示目标，确认密码不一致后仍保留目标，注册成功返回指定个股复盘。个人中心按类别显示服务器确认时间，可下载备份，改密前说明其他会话会退出。 | [目标识别](../web/tests/auth-client.test.mjs)、[会话变更](../web/tests/auth.test.mjs) |

在 320、390、820、821、1440 像素宽度检查快速观察、复盘洞察、冲突对照、个人中心的页面主体和已打开的弹窗，未发现整体横向溢出。另在 1366 像素宽度验证成交、复核和合并。

## 实现与数据边界

- [核对逻辑](../web/app/features/review/useJournalCheck.ts)在复盘入口激活、切回页面或手动核对时对日志键执行只读 GET。待写入时保留本机版本。其他窗口改变同一篇时，编辑器保留当前输入并可展开差异。不提供实时推送。
- [账户客户端](../web/app/lib/accountStorage.ts)沿用现有账号、键、revision 和 mutationId。已确认冲突停止自动重发，网络响应不明仍沿用原请求重试。[对照逻辑](../web/app/lib/accountComparison.ts)按记录、规则、策略的 ID 比较原版、本机和服务器三份内容。仅合并独立修改，合并提交使用预览时的服务器 revision。双方修改同一个 ID 时不自动拼接字段。其他类别提供对照和导出。[个人中心](../web/app/components/AccountSync.tsx)备份的是本窗口最近已确认的账户内容，未同步更改从冲突提示单独下载。整账户备份用于留存，复盘中心仅支持导入复盘专用 JSON。
- [交易日志](../web/app/lib/tradingJournal.ts)保留 v1 格式和账户键。新增可选字段 `quoteTime` 记录观察报价标签，`followUps` 保存每次复核的计划日、实际日、操作、结果、新日期。旧记录缺省两字段仍可读取。原 `reviewDate` 不变，实际待办取最后一次复核的新日期。完成操作的新日期为空。编辑中的不完整草稿仍按草稿口径处理，账户正文和导入备份共用完整校验。
- [洞察](../web/app/features/review/ReviewInsights.tsx)按币种隔离，观察不计入交易，每笔交易只归入一个首要分组。未补数量、未平仓、成交信息不全、费用未知、仍为草稿均不进入净额。规则分母只含已完成记录中“遵守”和“违反”的快照。[复核控件](../web/app/features/review/ReviewFollowUp.tsx)和[工作区](../web/app/features/review/ReviewWorkspace.tsx)共用同一待办口径。
- [快速录入](../web/app/features/review/ReviewEditor.tsx)按市场和代码匹配报价，缺报价可先存草稿，回填其他日期不使用今天的报价。成交价格由用户填写。研究池跳转仅读取当前账号中市场与代码均匹配的条目，假设和失效条件不进入 URL。已过期的复核日保留在市场背景中，避免把过去日期写作新记录的未来复核日。

## 回归记录

在 `web/` 使用 Node 22.17.1 运行，定向测试 122 项全部通过，相关文件 ESLint 与 TypeScript 无报错。首轮体验发现空白选择页可能误存不一致的类型、完整 JSON 难以定位修改处、独立合并成功后仍残留旧冲突提示。已修复并复测，新增回归覆盖合并期间继续输入的保留行为。

```sh
node --experimental-strip-types --test tests/{review-*,account-*,auth*,stock-review-entry,trading-journal}.test.mjs
pnpm exec eslint app/features/review app/components/{Account*,Auth*}.tsx app/lib/{account*,tradingJournal,authClient}.ts tests/{review-*,auth-client,trading-journal,stock-review-entry}.test.mjs
pnpm exec tsc --noEmit --incremental false
```

测试不涉及真实用户、生产 D1 或真实下单。实际报价延迟和真机系统键盘行为未由这组浏览器验收覆盖。
