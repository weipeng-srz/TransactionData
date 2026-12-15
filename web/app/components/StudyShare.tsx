"use client";

import { useRef, useState } from "react";
import { studyUrl, type StudyView } from "../lib/studyView";

export function StudyShare({ view, onClose, onSave }: { view: StudyView; onSave?: () => void; onClose: (message: string) => void }) {
  const link = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState("");
  const url = studyUrl(view, window.location.origin);
  const share = async (system: boolean) => {
    try {
      if (system) await navigator.share({ title: view.code + " · TrendSight", url });
      else await navigator.clipboard.writeText(url);
      onClose(system ? "已通过系统分享。" : "研究链接已复制。");
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return onClose("已取消分享。");
      setMessage("无法自动分享，链接已选中，请手动复制。");
      link.current?.focus();
      link.current?.select();
    }
  };
  return <dialog className="study-dialog" aria-labelledby="study-preview" ref={(dialog) => {
    if (dialog && !dialog.open) dialog.showModal();
  }} onCancel={() => onClose("已取消分享。")}>
    <h3 id="study-preview">分享前核对公开参数</h3>
    <p>{view.market} · {view.code} · {view.timeframe} · {view.firstKey} 至 {view.lastKey}</p>
    <p>计算基准 {view.benchmark} · 叠图 {view.overlay || "跟随计算"} · 规则 {view.rule} · 摩擦 {view.fee}%</p>
    <p>{view.mode} · {view.tab} {view.finance} · {view.lowerIndicator} · {view.overlays.join("、") || "无叠加指标"}</p>
    <p>不含持仓、账户、视图名称或私人复盘。接收人依可用行情重新计算。</p>
    <input ref={link} aria-label="公开研究链接" value={url} readOnly onFocus={(event) => event.currentTarget.select()} />
    <p role="status">{message}</p>
    <div className="study-actions">
      <button type="button" className="primary" onClick={() => void share(false)}>复制链接</button>
      {typeof navigator.share === "function" && <button type="button" onClick={() => void share(true)}>系统分享</button>}
      {onSave && <button type="button" onClick={onSave}>另存当前视图</button>}
      <button type="button" onClick={() => onClose(message || "已取消分享。")}>关闭</button>
    </div>
  </dialog>;
}
