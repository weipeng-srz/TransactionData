"use client";

import { useEffect, useRef, useState } from "react";
import { useAppearance } from "../../components/AppearanceProvider";
import type { createGrid, GridRow, GridSchema } from "./perspectiveRuntime";
import styles from "./PerspectiveGrid.module.css";

type Props = {
  rows: readonly GridRow[];
  groupBy: readonly string[];
  splitBy?: readonly string[];
  columns: readonly string[];
};

type Session = NonNullable<Awaited<ReturnType<typeof createGrid>>>;

export default function PerspectiveGrid({ rows, groupBy, splitBy = [], columns }: Props) {
  const [revision, setRevision] = useState(0);
  if (!rows.length) return <p className={styles.empty}>当前条件下没有成交切片。</p>;
  // Fix the schema before loading data. Perspective's integer inference can
  // truncate large share counts and whole-yuan amounts to signed 32-bit values.
  const schema: GridSchema = {};
  const aggregates: Record<string, string> = {};
  for (const key of Object.keys(rows[0])) {
    const value = rows.find((row) => row[key] != null)?.[key];
    schema[key] = typeof value === "number" ? "float" : "string";
    if (schema[key] === "float") aggregates[key] = key === "价格(元)" ? "avg" : "sum";
  }
  const shape = JSON.stringify(schema);
  const layout = JSON.stringify({ group_by: groupBy, split_by: splitBy, columns, aggregates });
  return <Grid key={revision + shape} shape={shape} layout={layout} rows={rows} reset={() => setRevision((n) => n + 1)} />;
}

function Grid({ shape, layout, rows, reset }: { shape: string; layout: string; rows: Props["rows"]; reset: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  const { appearance } = useAppearance();
  const [session, setSession] = useState<Session>();
  const [displayed, setDisplayed] = useState<{ rows: Props["rows"]; layout: string }>();
  const [failed, setFailed] = useState(false);
  const [settings, setSettings] = useState(false);
  const [filterCount, setFilterCount] = useState(0);

  useEffect(() => {
    if (import.meta.env.SSR || !root.current) return;
    const host = document.createElement("div");
    root.current.append(host);
    const pending = import("./perspectiveRuntime")
      .then(({ createGrid }) => createGrid(host, JSON.parse(shape)))
      .then((grid) => {
        if (grid && host.isConnected) {
          grid.element.addEventListener("perspective-toggle-settings", (event) => setSettings(event.detail));
          grid.element.addEventListener("perspective-config-update", (event) => {
            setFilterCount(event.detail.getConfig().filter?.length ?? 0);
          });
          setSession(grid);
        }
        return grid;
      })
      .catch(() => { if (host.isConnected) setFailed(true); });
    return () => {
      host.remove();
      void pending.then((grid) => grid?.dispose()).catch(() => {});
    };
  }, [shape]);

  useEffect(() => {
    if (!session) return;
    let current = true;
    void session.update(rows, layout, appearance)
      .then(() => { if (current) setDisplayed({ rows, layout }); })
      .catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [session, rows, layout, appearance]);

  const ready = displayed?.rows === rows && displayed.layout === layout && !failed;
  return (
    <section className={styles.grid} aria-label="成交透视表" aria-busy={!ready && !failed}>
      <div className={styles.actions}>
        <span aria-live="polite">
          {filterCount > 0 && <strong>表内筛选 {filterCount} 项 · </strong>}
          {settings ? "拖动字段可更改行列、排序或添加筛选。" : "点击行首的加减号展开或收起分组。"}
        </span>
        <button type="button" disabled={!ready} aria-expanded={settings}
          onClick={() => void session?.element.toggleConfig().catch(() => setFailed(true))}>
          {settings ? "收起配置" : "分组与筛选"}
        </button>
        <button type="button" disabled={!ready && !failed} onClick={reset}>{failed ? "重新加载" : "恢复默认"}</button>
      </div>
      <div className={styles.frame}>
        <div ref={root} className={styles.host} aria-hidden={!ready} />
        {!ready && <p className={styles.status} role={failed ? "alert" : "status"}>
          {failed ? "透视表加载失败，请检查网络及浏览器的 WebAssembly 支持后重试。" : "正在加载成交透视表…"}
        </p>}
      </div>
    </section>
  );
}
