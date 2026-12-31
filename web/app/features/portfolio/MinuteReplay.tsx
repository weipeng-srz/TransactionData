"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { parseReplayQuotes, replayDefaults, replayQueueHeader, summarizeReplayOrders } from "../../lib/minuteReplay";
import { runVerifiedReplay } from "../../lib/minuteConsistency";
import { minuteReplayExample } from "../../lib/minuteReplayExample";
import { exchangeClock } from "../../lib/quoteEvidence";
import { createRequestDeadline } from "../../lib/requestDeadline";
import MinuteReplayStats from "./MinuteReplayStats";
import MinuteReplayCheck from "./MinuteReplayCheck";
import { readReplayPages, type ReplayCheckpoint } from "./useHoldingSignalTimeline";
import styles from "./MinuteReplay.module.css";

const settings = [
  ["shares", "建仓股数"], ["commissionBps", "单边佣金 bp"], ["minimumFee", "最低佣金（原币）"],
  ["sellBps", "卖出附加费 bp"], ["slipBps", "单边滑点 bp"],
] as const;
type Result = ReturnType<typeof runVerifiedReplay> & { file: string; sample: boolean };
type ReplayState = { phase: "idle" } | { phase: "loading" | "error"; message: string } | { phase: "ready"; result: Result };

function stamp(key: string, ms: number) {
  if (!Number.isFinite(ms)) return "未知";
  const { date, time } = exchangeClock(key.startsWith("US:") ? "US" : "CN", new Date(ms));
  return `${date} ${time}.${String(ms % 1000).padStart(3, "0")}`;
}

function ForwardEvidence({ forward }: { forward: Result["forward"] }) {
  const { current, legacy, backfilled, asOf, captureVersion } = forward;
  const ratio = (count: number, total: number) => total ? `${count}/${total}（${(count * 100 / total).toFixed(1)}%）` : "—";
  return <details className={styles.audit}>
    <summary>账户新增样本 · {current.total} 条记录 · 证据不足 {ratio(current.unknown, current.total)} · 后续盘口证据齐全 {ratio(current.complete, current.eligible)}</summary>
    <p>新增按首次写入的采集版本 {captureVersion} 区分。排除补录 {backfilled} 条，导入文件不计入采集覆盖率。
      最近接收 {asOf ? asOf.replace("T", " ").replace("Z", " UTC") : "未知"}。</p>
    <div className={styles.scroll} tabIndex={0} role="region" aria-label="账户分钟证据覆盖率">
      <table>
        <thead><tr><th>核对项目</th><th>新增</th><th>存量</th></tr></thead>
        <tbody>
          {([
            ["回放核对证据不足", "unknown", "total"],
            ["回放核对有差异", "different", "total"],
            ["独立首确", "recorded", "confirmed"],
            ["首确实际计算时间", "evaluated", "confirmed"],
            ["首确规则版本一致", "versioned", "confirmed"],
            ["首确投递时序完整", "delivered", "confirmed"],
            ["首确送达超过 120 秒", "late", "confirmed"],
            ["首确通过核验且及时", "eligible", "confirmed"],
            ["后续双边一档", "book", "eligible"],
            ["后续涨跌停价（仅 A 股）", "limits", "cnEligible"],
            ["后续换股与派现", "actions", "eligible"],
            ["同一盘口证据齐全", "complete", "eligible"],
          ] as const).map(([label, count, total]) => <tr key={count}>
            <td>{label}</td><td>{ratio(current[count], current[total])}</td><td>{ratio(legacy[count], legacy[total])}</td>
          </tr>)}
        </tbody>
      </table>
    </div>
    <p>每根分钟 K 线计一次。回放核对以全部非补录记录为分母，首确以曾出现确认的记录为分母。后续覆盖只看首确通过核验且及时的记录，分母为零显示 —。</p>
    <p>买卖两侧均观察最早可用后 120 秒内收到的同股同日连续交易盘口，延迟不超过 10 秒。证据齐全不代表能够成交。临近收盘或观察时间不足时，覆盖仍可能增加。</p>
  </details>;
}

function OrderEvidence({ result }: { result: Result }) {
  const { total, CN, US } = summarizeReplayOrders(result.rows);
  const { current, legacy, latency } = result.forward;
  const source = result.sample ? "合成样例" : result.quoteSource === "file" ? "导入 CSV"
    : result.quoteSource === "account" ? "账户核验盘口" : "无可执行盘口";
  const ratio = (count: number, base: number) => base ? `${count}/${base}` : "—";
  return <details className={styles.audit}>
    <summary>送达与模拟委托 · {source} · 确认 {total.confirmed} · 委托 {total.submitted} · 成交 {ratio(total.filled, total.submitted)}</summary>
    <p>按分钟 K 线核对首次确认，曾确认 {current.confirmed + legacy.confirmed} 根，独立首确 {current.recorded + legacy.recorded} 根，
      其中 {latency.current.counts["on-time"] + latency.legacy.counts["on-time"]} 根在触发后 120 秒内送达账户。系统通知是否送达未知。</p>
    <p>下表按可还原的确认事件逐步核对，每行与上一步比较。撤回后重新确认另计，改分和重传不重复计算。分母为零显示 —。</p>
    <div className={styles.scroll} tabIndex={0} role="region" aria-label="分市场送达与模拟委托">
      <table>
        <thead><tr><th>核对步骤</th><th>合计</th><th>A 股</th><th>美股</th></tr></thead>
        <tbody>
          {([
            ["本机可用", "available", "confirmed"],
            ["账户接收时序完整", "delivered", "available"],
            ["通过模拟资格检查", "eligible", "delivered"],
            ["生成模拟委托", "submitted", "eligible"],
            ["有可检查的盘口", "quoted", "submitted"],
            ["模拟成交", "filled", "quoted"],
          ] as const).map(([label, count, base]) => <tr key={count}>
            <td>{label}</td><td>{ratio(total[count], total[base])}</td>
            <td>{ratio(CN[count], CN[base])}</td><td>{ratio(US[count], US[base])}</td>
          </tr>)}
        </tbody>
      </table>
    </div>
    <p>仅供审计 {total.confirmed - total.eligible} 次。通过资格检查后，因同批反向、持仓或已有委托拒绝 {total.rejected} 次。</p>
    <p>模拟委托共 {total.submitted} 笔，成交 {total.filled}，成交前撤回 {total.withdrawn}，断链取消 {total.interrupted}，
      反向取消 {total.reversed}，超时 {total.expired}，截至回放结束仍未决 {total.open}。撤回事件共 {total.withdrawals} 次，证据中断 {total.gaps} 次，已成交记录保留。</p>
    <p>委托期间只计进入深度检查的双边盘口或可见的锁板队列。深度不足也计入覆盖，A 股 T+1 顺延时继续等候。模拟成交不证明真实成交。</p>
  </details>;
}

export default function MinuteReplay({ userId, sampleOnly }: { userId: string; sampleOnly?: false } | { sampleOnly: true; userId?: never }) {
  const [state, setState] = useState<ReplayState>(sampleOnly ? () => ({ phase: "ready", result: minuteReplayExample() }) : { phase: "idle" });
  const result = state.phase === "ready" ? state.result : undefined;
  const loading = state.phase === "loading";
  const [page, setPage] = useState(0);
  const request = useRef<AbortController | null>(null);
  const checkpoint = useRef<ReplayCheckpoint | null>(null);
  const [canResume, setCanResume] = useState(false);
  const [lastConfig, setLastConfig] = useState(replayDefaults);
  const [changed, setChanged] = useState(false);
  const [showPrevious, setShowPrevious] = useState(false);
  const [parameterError, setParameterError] = useState("");
  const hidePrevious = changed && !showPrevious;
  const submit = useRef<HTMLButtonElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const detailTable = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (detailTable.current) detailTable.current.scrollTop = 0;
  }, [page]);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    // Reveal results below the fold only while the user is still at the controls.
    const button = submit.current?.getBoundingClientRect();
    const panel = feedback.current;
    if (button && panel && button.bottom > 0 && button.top < window.innerHeight
      && panel.getBoundingClientRect().bottom > window.innerHeight) {
      panel.scrollIntoView({ block: "nearest", behavior: "instant" });
    }
  }, [state.phase]);

  function editParameters() {
    if (!sampleOnly) {
      setState({ phase: "idle" });
      return;
    }
    const form = submit.current?.form;
    const draft = form && new FormData(form);
    const invalid = settings.find(([key]) => {
      if (!draft) return false;
      const value = Number(draft.get(key));
      return !draft.get(key) || !Number.isFinite(value) ||
        (key === "shares" ? value < 200 || value > 100000 || value % 100 !== 0 : value < 0 || value > 1000);
    });
    setParameterError(invalid ? invalid[0] === "shares"
      ? "建仓股数须在 200 至 100000 之间，按 100 股递增。"
      : invalid[1] + " 须在 0 至 1000 之间。" : "");
    setChanged(Boolean(invalid) || !draft || settings.some(([key]) => Number(draft.get(key)) !== lastConfig[key]));
    setShowPrevious(false);
  }

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const form = new FormData(event.currentTarget);
    const config = { ...replayDefaults };
    for (const [key] of settings) config[key] = Number(form.get(key));
    setPage(0);
    if (sampleOnly) {
      try {
        setState({ phase: "ready", result: minuteReplayExample(config) });
        setLastConfig(config);
        setChanged(false);
        setShowPrevious(false);
        setParameterError("");
      } catch (error) {
        setChanged(true);
        setParameterError(error instanceof Error ? error.message : "请核对参数。");
      }
      return;
    }
    const file = form.get("book") as File;
    const controller = new AbortController();
    request.current = controller;
    const deadline = createRequestDeadline(controller.signal, 45_000);
    setState({ phase: "loading", message: file.name ? "正在核对盘口文件…" : "正在读取全部分钟记录…" });
    try {
      if (file.size > 8 * 1024 * 1024) throw new Error("盘口文件超过 8 MiB，请缩短回放区间。");
      const quotes = file.name ? parseReplayQuotes(await deadline.run(() => file.text())) : [];
      if (file.name) setState({ phase: "loading", message: "正在读取全部分钟记录…" });
      const selection = await deadline.run(() => readReplayPages(userId, deadline.signal, checkpoint, (loaded, total, restarts) => {
        deadline.signal.throwIfAborted();
        setState({ phase: "loading", message: `${restarts ? "记录有更新，重新读取 · " : ""}已读取 ${loaded} / ${total} 条分钟记录` });
      }));
      deadline.signal.throwIfAborted();
      setCanResume(false);
      setState({ phase: "ready", result: { ...runVerifiedReplay(selection, quotes, config), sample: false, file: file.name } });
    } catch (error) {
      if (!controller.signal.aborted) {
        const detail = error instanceof Error ? error.message.trim() : "";
        const saved = checkpoint.current?.page;
        setCanResume(Boolean(saved));
        const failure = deadline.signal.aborted
          ? "读取分钟记录超时。本次未生成回放结果，请重试。"
          : detail || "未能读取完整的分钟记录，请重试。";
        setState({ phase: "error", message: failure + (saved
          ? ` 已保留 ${saved.records.length} / ${saved.total} 条，快照 ${saved.version}。可在本页续读。` : "") });
      }
    } finally {
      deadline.dispose();
      request.current = null;
    }
  }

  return <details className={styles.replay} data-sample={sampleOnly || undefined}>
    <summary>{sampleOnly ? "分钟信号回放示例" : "分钟 B/S 回放与样本验证"}</summary>
    {sampleOnly ? <p>使用独立合成样例和模拟盘口，不读取账户或上方成交数据。可修改股数、费用或滑点重跑，检查延迟、改分、同批反向和撤回。</p>
      : <p>读取本账户全部分钟信号和撤回，不受时间线筛选影响。模拟成交从空仓开始。账户仅采集沪深一档盘口，限新增且核对相符的记录使用核验盘口模拟。选择 CSV 会改用文件盘口，文件仅在本页处理。</p>}
    <form onSubmit={run} onChange={editParameters}>
      <fieldset disabled={loading}>
        {!sampleOnly && <><label>历史盘口 CSV（可选）<input type="file" name="book" accept=".csv,text/csv" /></label>
        <a download="分钟回放盘口.csv" href={"data:text/csv;charset=utf-8," + encodeURIComponent("\uFEFF" + replayQueueHeader + "\r\n")}>下载空白模板</a>
        <details>
          <summary>盘口格式与模拟规则</summary>
          <p>每行一档盘口。证券用六位代码或 US:代码。日期 YYYY-MM-DD，盘口和接收时刻均用交易所当地 HH:mm:ss，可带三位毫秒。买卖量用股数，单边无报价留空且量填 0。状态填交易、停牌或未知。A 股缺涨跌停价不模拟成交。行业、波动状态可空，只填当时已知分类。</p>
          <p>从建仓到退出，每交易日需至少一条记录，含停牌日。填当日每旧股换股数和派现，无事件明确填 1 和 0。同日重复填写，只对隔夜仓应用一次。缺日或零碎股暂停结算。导入者需核实原始盘口与除权信息。</p>
          <p>以确认、客户端可用和服务端接收中最晚时刻为准。同批反向暂停，反向取消挂单。买单限当日 120 秒，卖单可顺延，A 股按 T+1。仅取可用后、延迟不超 10 秒的常规连续交易盘口。买按卖一、卖按买一，一档不足等后续盘口。</p>
          <p>封板默认等解锁。可选末列填同股按接收顺序自上次盘口后至本次、可核验的同价主动对手成交股数，未知留空。模拟排在全部可见挂单之后，加入后连续封板的累计对手成交覆盖排队量和本单才按涨跌停价成交。间隔超 60 秒重新排队。无法还原真实名次，不用挂单减少量推算成交。</p>
          <p>参数为模拟假设，跨市场共用，最低佣金按各自原币计算。1 bp 为万分之一，滑点按成交金额单列扣除。仅适合在对应交易规则下核查，不含分红税与汇兑。</p>
        </details></>}
        <div className={styles.config}>{settings.map(([key, label]) => <label key={key}>{label}
          <input type="number" required name={key} defaultValue={lastConfig[key]} min={key === "shares" ? 200 : 0}
            title={key === "shares" ? "200 至 100000 股，按 100 股递增" : undefined}
            max={key === "shares" ? 100000 : 1000} step={key === "shares" ? 100 : "any"} />
        </label>)}</div>
        <p>建仓股数为 200 至 100000 股，按 100 股递增。迟到超过 120 秒、策略版本未知或时钟证据不足的确认仅供审计，不生成委托。</p>
        {parameterError && <div className={styles.caution} role="alert">{parameterError}</div>}
        <button type="submit" ref={submit}>{sampleOnly ? "重跑样例" : loading ? "回放中…" : canResume ? "从断点续读并回放" : state.phase === "error" ? "重新读取并回放" : "读取并回放"}</button>
        {changed && <button type="button" onClick={event => {
          event.currentTarget.form?.reset();
          setChanged(false);
          setParameterError("");
          setShowPrevious(false);
        }}>撤销参数修改</button>}
        {!sampleOnly && !canResume && <button type="button" onClick={() => {
          setPage(0);
          setState({ phase: "ready", result: minuteReplayExample() });
        }}>查看独立样例</button>}
        {!loading && canResume && <button type="button" onClick={() => {
          checkpoint.current = null;
          setCanResume(false);
          setState({ phase: "idle" });
        }}>放弃断点，改读最新快照</button>}
      </fieldset>
    </form>
    {sampleOnly && <div className={styles.lastRun}>
      <span role="status">{changed ? "参数已改，尚未重跑。上次结果" : "本次样例"} · {lastConfig.shares} 股 · 单边佣金 {lastConfig.commissionBps} bp
        {" · 最低佣金 "}{lastConfig.minimumFee} 元 · 卖出附加费 {lastConfig.sellBps} bp · 单边滑点 {lastConfig.slipBps} bp</span>
      {changed && <button type="button" aria-expanded={showPrevious} onClick={() => setShowPrevious(!showPrevious)}>
        {showPrevious ? "收起" : "查看"}上次结果
      </button>}
    </div>}
    {state.phase !== "idle" && <div className={styles.feedback} data-phase={state.phase} ref={feedback} hidden={hidePrevious}>
      {state.phase === "loading" && <div role="status">{state.message}</div>}
      {state.phase === "error" && <div role="alert"><strong>回放失败</strong> · {state.message}</div>}
      {result && <>
        {result.sample && <p className={styles.caution}><strong>合成样例</strong> · 仅演示核对规则，不代表真实交易或投资表现。{!sampleOnly && "使用默认参数，未使用账户、所选文件或表单参数。"}</p>}
        <div role="status">
          <strong>{changed ? "上次回放 · " + lastConfig.shares + " 股" : "回放完成"}</strong> · 读取 {result.recordCount} 条分钟记录 · 可回放事件 {result.rows.length} 条 · 模拟成交 {result.rows.filter((row) => row.fill).length} 笔
          {!result.recordCount ? <div>账户尚未留存分钟信号。日 K 记录不参与分钟回放。</div>
            : !result.rows.length ? <div>当前口径下没有可回放的事件，请核对首次确认与送达证据。</div>
              : !result.quotes.length ? <div>{result.books.length ? "账户暂缺可用于模拟成交的盘口。" : "未载入盘口，仅核查时序。"}可导入历史盘口 CSV 验证样本。</div> : null}
        </div>
        {!result.rows.some(row => row.fill?.profit != null) && <p role="status">没有证据完整的已平仓交易，不统计策略胜率或收益。</p>}
        {!result.sample && <>
          {result.quoteSource === "file" ? <p>本次模拟和价格路径使用导入的 CSV，账户采集覆盖率单独核算。</p>
            : result.books.length > 0 && <p>账户双边盘口 {result.books.length} 条，其中 {result.quotes.length} 条可用于模拟成交。缺涨跌停价或权益证据的盘口仅用于后续价格路径。</p>}
          <ForwardEvidence forward={result.forward} />
        </>}
        <OrderEvidence result={result} />
        <MinuteReplayCheck result={result} sample={result.sample} stamp={stamp} />
        <MinuteReplayStats events={result.events} quotes={result.quoteSource === "account" || !result.quotes.length ? result.books : result.quotes} />
      </>}
    </div>}
    {result && !hidePrevious ? <>
      <p>{result.sample ? "样例版本" : "账户快照"} {result.version} · {result.quotes.length ? `${result.file || "账户核验盘口"} · ${result.quotes.length} 条盘口` : result.books.length ? `账户双边盘口 ${result.books.length} 条` : "未载入盘口"} · 排除补录 {result.backfilled} 条 · 证据不全 {result.unknown} 条 · 投递证据不足 {result.estimated} 次 · 仅供审计 {result.rows.filter(row => row.event.kind === "confirm" && !row.orderState).length} 次确认</p>
      {result.rows.length ? <>
        <p>未平仓 {result.positions.size} 只 · 撤回 {result.rows.filter(({ event }) => event.kind === "withdraw").length} 条。时间为当地时刻，净额为单次平仓扣费及派现后盈亏，A 股用人民币，美股用美元。</p>
        {Array.from(result.positions, ([key, position]) => <p key={key}>{key} · {position.incomplete ? "交易日或换股证据不完整，无法结算" : `未平 ${position.shares} 股 · 累计派现 ${position.cash.toFixed(2)}`}</p>)}
        <div ref={detailTable} className={styles.scroll} tabIndex={0} role="region" aria-label="分钟回放事件与模拟成交">
          <table>
            <thead><tr><th>证券 · 原信号</th><th>策略版本与投递</th><th>确认快照 / 确认计算 / 本机可用 / 账户接收 / 最早可用（回放）</th><th>触发价</th><th>首次检查盘口 / 模拟成交时刻与价量</th><th>费用 / 滑点 / 派现</th><th>平仓净额</th><th>处理记录</th></tr></thead>
            <tbody>{result.rows.slice(page * 50, page * 50 + 50).map(({ event, fill, notes, firstBookAt }) => <tr key={event.transitionId}>
              <td>{event.stockKey} · {event.side}{event.score}{event.kind === "withdraw" ? " 撤回" : event.kind === "gap" ? " 证据中断" : ""}<br />{event.date} {event.time}</td>
              <td>{event.ruleVersion || "未知"}<br />{event.estimated ? "投递时序待核" : "账户已接收"} · 通知未知</td>
              <td>{event.kind !== "confirm" ? "—" : event.confirmedAt ? stamp(event.stockKey, Date.parse(event.confirmedAt)) : "未知"}<br />
                {event.kind !== "confirm" ? "—" : event.evaluatedAt ? stamp(event.stockKey, Date.parse(event.evaluatedAt)) : "未知"}<br />
                {event.availableAt ? stamp(event.stockKey, Date.parse(event.availableAt)) : "未知"}<br />
                {event.receivedAt ? stamp(event.stockKey, Date.parse(event.receivedAt)) : "未知"}<br />
                {event.estimated ? "未知" : stamp(event.stockKey, event.at)}</td>
              <td>{event.trigger ?? "—"}</td>
              <td>{firstBookAt == null ? "—" : stamp(event.stockKey, firstBookAt)}<br />
                {fill ? <>{stamp(event.stockKey, fill.quote.receivedAt)}<br />{fill.price} × {fill.shares} 股</> : "—"}</td>
              <td>{fill ? [fill.fee, fill.slippage, fill.cash].map((n) => n.toFixed(2)).join(" / ") : "—"}</td>
              <td>{fill?.profit?.toFixed(2) ?? "—"}</td>
              <td>{notes.join(" · ") || "直接成交"}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {result.rows.length > 50 ? <div className={styles.filters}>
          <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
          <span role="status">第 {page + 1} / {Math.ceil(result.rows.length / 50)} 页</span>
          <button type="button" disabled={(page + 1) * 50 >= result.rows.length} onClick={() => setPage(page + 1)}>下一页</button>
        </div> : null}
      </> : null}
    </> : null}
  </details>;
}
