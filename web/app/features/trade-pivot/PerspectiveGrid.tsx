"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAppearance } from "../../components/AppearanceProvider";
import type { createGrid, GridRow, GridSchema } from "./perspectiveRuntime";
import styles from "./PerspectiveGrid.module.css";

type Props = {
  rows: readonly GridRow[];
  groupBy: readonly string[];
  splitBy?: readonly string[];
  columns: readonly string[];
  sample: boolean;
  comparison: boolean;
};

type Session = NonNullable<Awaited<ReturnType<typeof createGrid>>>;

const narrow = "(max-width: 720px)";
const directions = [
  ["主动买入", "主动买入(元)"], ["主动卖出", "主动卖出(元)"], ["方向未知", "未知方向(元)"],
] as const;

function watchWidth(notify: () => void) {
  const query = window.matchMedia(narrow);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

export default function PerspectiveGrid({ rows, groupBy, splitBy = [], columns, sample, comparison }: Props) {
  const [revision, setRevision] = useState(0);
  const compact = useSyncExternalStore(watchWidth, () => window.matchMedia(narrow).matches, () => false);
  const singleAmount = comparison && compact;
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
  const layout = JSON.stringify({ group_by: groupBy, split_by: singleAmount ? [] : splitBy,
    columns: singleAmount ? [directions[0][1]] : columns, aggregates });
  return <Grid key={revision + shape} shape={shape} layout={layout} rows={rows}
    comparison={singleAmount} sample={sample} reset={() => setRevision((n) => n + 1)} />;
}

function Grid({ shape, layout, rows, reset, comparison, sample }: Pick<Props, "rows" | "sample" | "comparison"> & {
  shape: string; layout: string; reset: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const { appearance } = useAppearance();
  const [session, setSession] = useState<Session>();
  const [displayed, setDisplayed] = useState<{ rows: Props["rows"]; layout: string }>();
  const [failed, setFailed] = useState(false);
  const [settings, setSettings] = useState(false);
  const [filterCount, setFilterCount] = useState(0);
  const [direction, setDirection] = useState<string>(directions[0][0]);

  useEffect(() => {
    if (import.meta.env.SSR || !root.current) return;
    const host = document.createElement("div");
    root.current.append(host);
    const pending = import("./perspectiveRuntime")
      .then(({ createGrid }) => createGrid(host, JSON.parse(shape)))
      .then((grid) => {
        if (grid && host.isConnected) {
          let scroll: ScrollToOptions | undefined;
          grid.element.addEventListener("perspective-toggle-settings", (event) => {
            setSettings(event.detail);
            const table = grid.element.querySelector("perspective-viewer-datagrid")?.shadowRoot?.querySelector("regular-table");
            if (!table || !window.matchMedia(narrow).matches) return;
            if (event.detail) scroll = { left: table.scrollLeft, top: table.scrollTop };
            else if (scroll) requestAnimationFrame(() => table.scrollTo(scroll));
          });
          grid.element.addEventListener("perspective-config-update", (event) => {
            const config = event.detail.getConfig();
            setFilterCount(config.filter?.length ?? 0);
            if (config.columns) {
              const active = directions.find(([, column]) => config.columns?.length === 1 && config.columns[0] === column);
              setDirection(active?.[0] ?? "自定义列");
            }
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
  const toggleSettings = () => void session?.element.toggleConfig().catch(() => setFailed(true));
  return (
    <section className={styles.grid} aria-label="成交透视表" aria-busy={!ready && !failed}
      onKeyDown={event => { if (settings && event.key === "Escape" && !event.defaultPrevented) toggleSettings(); }}>
      <div className={styles.actions}>
        <span aria-live="polite">
          {filterCount > 0 && <strong>表内筛选 {filterCount} 项 · </strong>}
          {settings ? "拖动字段可更改行列、排序或添加筛选。" : "点击行首的加减号展开或收起分组。"}
        </span>
        <button type="button" disabled={!ready} aria-expanded={settings} onClick={toggleSettings}>
          {settings ? "收起配置" : "分组与筛选"}
        </button>
        <button type="button" disabled={!ready && !failed} onClick={reset}>{failed ? "重新加载" : "恢复默认"}</button>
      </div>
      {comparison && <div className={styles.directions}>
        <strong aria-live="polite">{sample ? "模拟" : "L1"} · 元 · {direction}</strong>
        <div role="group" aria-label="切换对照金额">
          {directions.map(([label, column]) => <button key={column} type="button"
            disabled={!ready || settings} aria-pressed={direction === label}
            onClick={() => void session?.element.restore({ columns: [column] }).catch(() => setFailed(true))}>
            {label}
          </button>)}
        </div>
      </div>}
      <div className={styles.frame}>
        <div ref={root} className={styles.host} data-comparison={comparison} aria-hidden={!ready} />
        {!ready && <p className={styles.status} role={failed ? "alert" : "status"}>
          {failed ? "透视表加载失败，请检查网络及浏览器的 WebAssembly 支持后重试。" : "正在加载成交透视表…"}
        </p>}
      </div>
    </section>
  );
}
