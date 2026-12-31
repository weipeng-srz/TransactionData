"use client";

import { useRef, useState } from "react";
import { studyPredictionLabel, studyUrl, type StudyView } from "../lib/studyView";
import { drawStudyImage, type StudyImage } from "../lib/studyImage";

const tabLabels: Record<string, string> = {
  overview: "概览", market: "行情与技术", financials: "财务", news: "新闻", models: "模型与风险", notes: "交易复盘",
  summary: "关键指标", trends: "趋势图表", details: "明细与结论",
};
const indicatorLabels: Record<string, string> = {
  ma5: "MA5", ma10: "MA10", ma20: "MA20", ema: "EMA", boll: "BOLL", vwap: "VWAP", nineTurn: "九转", guides: "B/S 指引",
};

export function StudyShare({ view, image, onClose, onSave }: { view: StudyView; image?: StudyImage; onSave?: () => void; onClose: (message: string) => void }) {
  const link = useRef<HTMLTextAreaElement>(null);
  const parameters = useRef<HTMLDetailsElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [previewImage, setPreviewImage] = useState(false);
  const [message, setMessage] = useState("");
  const url = studyUrl(view, window.location.origin);
  const section = [view.tab, view.finance].map(key => key && (tabLabels[key] ?? key)).filter(Boolean).join(" / ");
  const indicators = [view.lowerIndicator, ...view.overlays.map(name => indicatorLabels[name] ?? name)];
  const share = async (system: boolean) => {
    try {
      if (system) await navigator.share({ title: view.code + " · TrendSight", url });
      else await navigator.clipboard.writeText(url);
      onClose(system ? "已通过系统分享。" : "研究链接已复制。");
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return onClose("已取消分享。");
      setMessage("无法自动分享，链接已选中，请手动复制。");
      if (parameters.current) parameters.current.open = true;
      link.current?.focus();
      link.current?.select();
    }
  };
  const showImage = () => {
    if (!image || !canvas.current) return;
    try {
      drawStudyImage(canvas.current, image);
      setMessage("");
      setPreviewImage(true);
      window.requestAnimationFrame(() => canvas.current?.focus());
    } catch {
      setMessage("此浏览器无法绘制图片，仍可复制研究链接。");
    }
  };
  const downloadImage = () => {
    if (!image || !canvas.current || !previewImage) return;
    try {
      const anchor = document.createElement("a");
      anchor.download = `TrendSight-${image.code}-${image.savedAt.replaceAll(":", "-")}.png`;
      anchor.href = canvas.current.toDataURL("image/png");
      anchor.click();
      setMessage("已请求下载 PNG。");
    } catch {
      setMessage("无法下载图片，请检查浏览器的下载设置后重试。");
    }
  };
  return <dialog className="study-dialog" aria-labelledby="study-preview" ref={(dialog) => {
    if (dialog && !dialog.open) dialog.showModal();
  }} onCancel={() => onClose("已取消分享。")}>
    <div className="study-heading">
      <h3 id="study-preview">{previewImage ? "保存图片 · 本地预览" : "分享前核对公开参数"}</h3>
      <button type="button" onClick={() => onClose(message || "已取消分享。")}>关闭</button>
    </div>
    <div hidden={previewImage}>
    <dl>
      <div><dt>站点</dt><dd>{window.location.origin}</dd></div>
      <div><dt>证券</dt><dd>{view.market === "US" ? "美股" : "A 股"} · {view.code}</dd></div>
      <div><dt>区间</dt><dd>{view.timeframe === "1d" ? "日 K" : view.timeframe.replace("m", " 分钟")} · {view.firstKey} 至 {view.lastKey}</dd></div>
      <div><dt>视图</dt><dd>{view.mode === "pro" ? "专业视图" : "基础视图"} · {section}</dd></div>
      {view.tab === "models" && <div><dt>模型</dt><dd>{view.prediction === "invalid"
        ? "预测参数无效，打开后需重新选择时点"
        : view.prediction
          ? <>{studyPredictionLabel(view.prediction)}<br />分析窗口 {view.prediction.window} 个交易日 · 相似日 {view.prediction.neighbors} 个</>
          : "当前暂无可分享的预测时点，仅打开模型页"}</dd></div>}
      <div><dt>基准</dt><dd>计算 {view.benchmark} · 叠图 {view.overlay || "跟随计算"}</dd></div>
      <div><dt>规则</dt><dd>{view.rule === "stable" ? "标准版" : view.rule?.toUpperCase()} · 交易摩擦 {view.fee}%</dd></div>
      <div><dt>指标</dt><dd>{indicators.join("、")}</dd></div>
    </dl>
    <p>不含持仓、账户、自选、视图名称或私人复盘。新闻搜索词、情绪筛选和历史查询条件不会分享，接收人看到全部近期新闻。</p>
    <p>模型与风险、交易复盘需登录。接收人依可用行情重新计算，无法还原预测时点时可自行选择是否切到最新预测。</p>
    <details className="study-link" ref={parameters}>
      <summary>展开完整链接与参数</summary>
      <textarea ref={link} rows={5} aria-label="公开研究链接" value={url} readOnly onFocus={(event) => event.currentTarget.select()} />
    </details>
    <div className="study-actions">
      <button type="button" className="primary" onClick={() => void share(false)}>复制链接</button>
      {image && <button type="button" onClick={showImage}>保存图片</button>}
      {typeof navigator.share === "function" && <button type="button" onClick={() => void share(true)}>系统分享</button>}
      {onSave && <button type="button" onClick={onSave}>另存当前视图</button>}
    </div>
    </div>
    {image && <div hidden={!previewImage} className="study-image">
      <p>按公开行情在本机重绘，仅保存下图。账户、持仓、成交价线和私人标注不进入图片。</p>
      <canvas ref={canvas} tabIndex={-1} role="img"
        aria-label={`${image.code} · ${image.start} 至 ${image.end} · 期末价 ${image.prices.at(-1) ?? "待核验"} · ${image.source} · 采集 ${image.observedAt} · ${image.warnings}`} />
      <div className="study-actions">
        <button type="button" className="primary" onClick={downloadImage}>下载 PNG</button>
        <button type="button" onClick={() => { setPreviewImage(false); setMessage(""); }}>返回链接</button>
      </div>
    </div>}
    <p role="status">{message}</p>
  </dialog>;
}
