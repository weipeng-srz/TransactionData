"use client";

import { useMemo, useRef, useState } from "react";
import { AppSelect, SelectOption } from "./AppSelect";
import { compareStudies, prepareStudy, readStudy, researchFileLimit, saveStudy, type DailyStudy, type ResearchVersion } from "../lib/researchVersions";
import styles from "./ResearchVersions.module.css";

const ruleNames = { stable: "标准版", v2: "V2", v3: "V3" };
const limit = 8;
type Study = ReturnType<typeof prepareStudy>;

function download(version: ResearchVersion) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(version)], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = [version.inputs.market, version.inputs.code, version.result.backtest.throughDate,
    "daily-bs", version.id.slice(0, 12)].join("-") + ".json";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function label(study: Study) {
  const { ruleVersion, roundTripCostPct } = study.inputs.parameters;
  return [study.result.backtest.throughDate, ruleNames[ruleVersion], roundTripCostPct + "%", study.inputs.benchmark.code].join(" · ");
}

function percent(value: number | null | undefined) {
  return value == null || !Number.isFinite(value) ? "—" : value.toFixed(2) + "%";
}

function summary(change: { added: number; removed: number; revised: number } | null) {
  if (!change) return "基准不同，未逐日比较";
  const { added, removed, revised } = change;
  return added + removed + revised ? `新增 ${added} · 移除 ${removed} · 修订 ${revised}` : "无变化";
}

function Comparison({ version, current }: { version: ResearchVersion; current?: Study }) {
  const { inputs, result } = version;
  const { daily, benchmark, closeProof } = inputs;
  const diff = useMemo(() => current && compareStudies(version, current), [version, current]);
  const zone = inputs.market === "CN" ? "北京" : "美东";
  return <>
    <div className={styles.comparison}>
      <div><span>存档复算 · {inputs.code}</span><strong>{label(version)}</strong></div>
      <div><span>当前回测</span><strong>{current ? label(current) : "待核验"}</strong></div>
    </div>
    {diff && <>
      <p>{diff.changes.length ? "条件变化 · " + diff.changes.join("、") : "计算条件与来源时点一致"}</p>
      <div className={styles.changes}>
        <span>本股日 K · {summary(diff.daily)}</span>
        <span>基准日 K · {summary(diff.benchmark)}</span>
        <span>B/S 信号 · {summary(diff.signals)}</span>
      </div>
      {diff.daily.examples.map(({ before: a, after: b }) => <p key={a.date}>
        {a.date} · {[
          a.close !== b.close && `收盘 ${a.close} → ${b.close} ${inputs.currency}`,
          (a.high !== b.high || a.low !== b.low || a.open !== b.open) && "开盘或高低价变化",
          a.volume !== b.volume && `成交量 ${a.volume} → ${b.volume}`,
          (a.amount !== b.amount || a.adjustedAmount !== b.adjustedAmount) && "成交额变化",
          a.factor !== b.factor && `因子 ${a.factor ?? "缺失"} → ${b.factor ?? "缺失"}`,
          JSON.stringify(a.raw) !== JSON.stringify(b.raw) && "未复权价变化",
        ].filter(Boolean).join(" · ")}
      </p>)}
    </>}
    <p>{current ? "每项先列存档复算，再列当前回测。" : "仅展示存档复算。"}S 按反向扣费统计。无完成样本时收益和胜率显示为「—」。</p>
    <div className={styles.scroll} role="region" aria-label="存档复算与当前回测对比" tabIndex={0}>
      <table><thead><tr>
        <th scope="col">方向与周期</th><th scope="col">完成<wbr />样本</th>
        <th scope="col">胜率</th><th scope="col">平均<wbr />方向收益</th>
      </tr></thead>
        <tbody>{(["buy", "sell"] as const).flatMap(side =>
          result.backtest.directions![side].horizons.map((row, i) => {
            const now = current?.result.backtest.directions?.[side].horizons[i];
            return <tr key={side + row.periods}>
              <th scope="row">{side === "buy" ? "B" : "S"} · {row.periods} 根
                {now && <span className={styles.order} aria-hidden="true">存档<strong>当前</strong></span>}
              </th>
              <td>{row.samples}{now && <strong><span> → </span>{now.samples}</strong>}</td>
              <td>{percent(row.winRate)}{now && <strong><span> → </span>{percent(now.winRate)}</strong>}</td>
              <td>{percent(row.averageReturn)}{now && <strong><span> → </span>{percent(now.averageReturn)}</strong>}</td>
            </tr>;
          }))}</tbody>
      </table>
    </div>
    <details className={styles.origin}>
      <summary>查看存档来源、复权和输入摘要</summary>
      <dl>
        <div><dt>输入 SHA-256</dt><dd>{version.id}</dd></div>
        <div><dt>保存时刻</dt><dd>{version.savedAt}</dd></div>
        <div><dt>本股行情</dt><dd>{daily.source || "来源未标明"} · {daily.bars.length} 根 · {daily.bars[0].date} 至 {result.backtest.throughDate} · {inputs.currency}</dd></div>
        <div><dt>采集与接收</dt><dd>{daily.observedAt || "采集未知"}（{zone}） · {daily.receivedAt}{inputs.cachedAt && "（只读缓存）"}</dd></div>
        <div><dt>价格与金额</dt><dd>{daily.priceBasis || "口径未知"} · {daily.adjustmentSource || "复权源未标明"} · {daily.amountBasis || "金额口径未知"}</dd></div>
        {inputs.excludedDate && <div><dt>首个未定稿日</dt><dd>{inputs.excludedDate} 起不计入</dd></div>}
        {closeProof && <div><dt>收盘核验</dt><dd>{closeProof.source} · {closeProof.observedAt}（{zone}） · {closeProof.fetchedAt}{closeProof.retainedAt && " · 沿用 " + closeProof.retainedAt}</dd></div>}
        <div><dt>计算基准</dt><dd>{benchmark.code} · {benchmark.source || "来源未标明"} · {benchmark.priceBasis || "口径未知"} · {benchmark.bars.length ? benchmark.bars.length + " 根" : "无定稿样本"}</dd></div>
        <div><dt>基准采集与接收</dt><dd>{benchmark.observedAt || "采集未知"}（{zone}） · {benchmark.receivedAt || "接收未知"}</dd></div>
        <div><dt>执行参数</dt><dd>流动性成本 · 假设每笔 {inputs.parameters.positionValue.toLocaleString("zh-CN")} {inputs.currency} · 固定观察期 · 近期 {inputs.parameters.recentWindowPeriods} 根</dd></div>
      </dl>
      <p>摘要用于检查版本完整性，不能认证行情来源、报告正文或历史当时可见性。</p>
    </details>
  </>;
}

export default function ResearchVersions({ study }: { study: DailyStudy }) {
  const [versions, setVersions] = useState<ResearchVersion[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [notice, setNotice] = useState<{ text: string; failed?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const selected = versions.find(version => version.id === selectedId) ?? versions[0];
  const active = Boolean(selected);
  const current = useMemo(() => {
    if (!active) return;
    try { return { body: prepareStudy(study) }; }
    catch (reason) { return { error: reason instanceof Error ? reason.message : "当前无法比较" }; }
  }, [active, study]);

  async function capture(file?: File) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      if (file && file.size > researchFileLimit) throw new Error("文件超过 3 MiB，无法读取");
      const version = file ? await readStudy(await file.text(), study) : await saveStudy(study);
      const existing = versions.some(item => item.id === version.id);
      if (!existing && versions.length === limit) throw new Error("已保留 8 个版本。请先移除不再比较的版本。");
      setVersions([version, ...versions.filter(item => item.id !== version.id)]);
      setSelectedId(version.id);
      if (!file) download(version);
      setNotice({ text: (file ? "摘要核验及复算通过。" : "已生成版本并开始下载。") + (existing ? "相同输入已合并。" : "") });
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "读取或保存失败，请重试。";
      setNotice({ failed: true, text: file && selected ? `${message}（仍显示原选版本）` : message });
    } finally {
      setBusy(false);
    }
  }

  return <section className={styles.panel} aria-label="研究数据版本">
    <div className={styles.toolbar}>
      <h4>研究数据版本 <span>{versions.length} / {limit}</span></h4>
      <div>
        <button type="button" disabled={busy || !study.ready || !study.result.throughDate}
          onClick={() => void capture()}>保存当前版本</button>
        <button type="button" disabled={busy} onClick={() => input.current?.click()}>导入并复算</button>
        <input ref={input} type="file" hidden accept=".json,.md" aria-label="选择日 K 版本或研究报告"
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void capture(file);
          }} />
      </div>
    </div>
    <dl className={styles.retention}>
      <dt>随账户保留</dt>
      <dd>在「交易复盘」保存研究视图，恢复图表范围、基准和费用，行情按打开时重新加载。</dd>
      <dt>随文件保留</dt>
      <dd>「保存当前版本」下载定稿日 K 与回测参数。可导入同一证券的 JSON 或附带版本的报告（.md）复算，单份上限 3 MiB。</dd>
      <dt>本次临时选择</dt>
      <dd>趋势实验的观察期和限仓仅用于上方比较，可单独导出参数。账户视图与日 K 版本都不含这两项选择。</dd>
    </dl>
    <p>本页最多保留 {limit} 份不同输入，切股或刷新后请从文件恢复。导入仅供对比，当前回测参数保持不变。</p>
    {(!study.ready || !study.result.throughDate) && <p>暂无可保存的定稿数据。</p>}
    <p role="status" data-failed={notice?.failed}>{busy ? "正在核验定稿数据并复算…" : notice?.text}</p>
    {selected && <>
      <div className={styles.toolbar}>
        <AppSelect value={selected.id} disabled={busy} aria-label="选择存档版本" onChange={e => {
          setSelectedId(e.target.value);
          setNotice(null);
        }}>
          {versions.map(item => <SelectOption key={item.id} value={item.id}>{label(item)} · {item.id.slice(0, 8)}</SelectOption>)}
        </AppSelect>
        <div>
          <button type="button" disabled={busy} onClick={() => download(selected)}>导出所选</button>
          <button type="button" disabled={busy} onClick={() => {
            setVersions(versions.filter(item => item.id !== selected.id));
            setSelectedId("");
            setNotice({ text: "已从本页移除，下载文件不受影响。" });
          }}>移除</button>
        </div>
      </div>
      {current?.error && <p>{current.error}</p>}
      <Comparison version={selected} current={current?.body} />
    </>}
  </section>;
}
