"use client";

import { useEffect, useState, type ReactNode } from "react";
import { WorkspaceTabIcon } from "./WorkspaceTabIcon";
import { useWorkspaceTabIndicator } from "./useWorkspaceTabIndicator";
import styles from "./WorkspaceTabs.module.css";

export type WorkspaceTab<T extends string> = { id: T; label: string; count?: number; panel?: string };

export function WorkspaceTabs<T extends string>({ label, id, tabs, value, onChange, sticky = true }: {
  label: string; id: string; sticky?: boolean; tabs: readonly WorkspaceTab<T>[]; value: T; onChange: (value: T) => void;
}) {
  const { scrollRef, trackRef, indicatorRef } = useWorkspaceTabIndicator(value);
  const [overflow, setOverflow] = useState(false);
  const selectTab = (next: T) => {
    // Only a deliberate tab switch should reveal the start of a scrolled workspace.
    // History, links with anchors, nested tabs and portfolio returns own their scroll.
    const nav = scrollRef.current?.parentElement;
    let offset = 0;
    if (sticky && nav && next !== value && window.matchMedia("(min-width: 821px)").matches) {
      const current = tabs.find((tab) => tab.id === value);
      const panel = document.getElementById(`${id}-panel-${current?.panel ?? value}`);
      if (panel && !panel.hidden) {
        offset = panel.getBoundingClientRect().top - nav.getBoundingClientRect().bottom;
      }
    }
    onChange(next);
    if (offset < 0) window.scrollBy({ top: offset, behavior: "instant" });
  };
  useEffect(() => {
    const track = trackRef.current;
    const scroller = scrollRef.current;
    if (!track || !scroller) return;
    const measure = () => {
      if (!scroller.clientWidth) return;
      const total = scroller.parentElement?.clientWidth ?? scroller.clientWidth;
      setOverflow(track.scrollWidth > total + 1);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    observer.observe(scroller);
    measure();
    return () => observer.disconnect();
  }, [scrollRef, trackRef]);
  return <nav className={`${styles.navigation} ${sticky ? "" : styles.inline}`} aria-label={label}>
    <div className={styles.tabs} ref={scrollRef}>
    <div className={styles.track} ref={trackRef} role="tablist" aria-label={label}>
      <div className={styles.indicator} ref={indicatorRef} aria-hidden="true" />
      {tabs.map((tab, index) => <button type="button" role="tab" key={tab.id} id={`${id}-tab-${tab.id}`} aria-selected={value === tab.id} aria-controls={`${id}-panel-${tab.panel ?? tab.id}`} tabIndex={value === tab.id ? 0 : -1} onClick={() => selectTab(tab.id)} onKeyDown={(event) => {
        const target = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
        if (target < 0) return;
        event.preventDefault();
        selectTab(tabs[target].id);
        document.getElementById(`${id}-tab-${tabs[target].id}`)?.focus({
          preventScroll: sticky && window.matchMedia("(min-width: 821px)").matches,
        });
      }}><WorkspaceTabIcon name={tab.id} className={styles.icon} /><span className={styles.label}>{tab.label}</span>{tab.count !== undefined ? <span className={styles.count}>{tab.count}</span> : null}</button>)}
    </div>
    </div>
    {overflow && <label className={styles.more}>更多 ▾
      <select aria-label={label + " · 更多页签"} value={value} onChange={(event) => selectTab(event.target.value as T)}>
        {tabs.map((tab) => <option key={tab.id} value={tab.id}>{tab.label}{tab.count == null ? "" : " (" + tab.count + ")"}{tab.id === value ? " · 当前" : ""}</option>)}
      </select>
    </label>}
  </nav>;
}

/** Keep descendants mounted: UI navigation must not reset collectors, charts or drafts. */
export function WorkspacePanel({ id, view, active, children, panel, className = "" }: {
  id: string; view: string; active: string; children: ReactNode; panel?: string; className?: string;
}) {
  return <div id={`${id}-panel-${panel ?? view}`} role="tabpanel" aria-labelledby={`${id}-tab-${view}`} hidden={active !== view} className={`${styles.panel} ${className}`} tabIndex={0}>{children}</div>;
}
