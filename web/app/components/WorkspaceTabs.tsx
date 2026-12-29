"use client";

import { AppSelect, SelectOption } from "./AppSelect";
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
  // Counts may arrive after the first layout, adding badges the observer
  // couldn't see at mount. Ignore unrelated renders of a fresh tabs array.
  const tabContent = JSON.stringify(tabs.map(({ id, label, count }) => [id, label, count]));
  const selectTab = (next: T) => {
    // Only a deliberate tab switch should reveal the start of a scrolled workspace.
    // History, links with anchors, nested tabs and portfolio returns own their scroll.
    const nav = scrollRef.current?.parentElement;
    let offset = 0;
    if (sticky && nav && next !== value) {
      const current = tabs.find((tab) => tab.id === value);
      const panel = document.getElementById(`${id}-panel-${current?.panel ?? value}`);
      if (panel && !panel.hidden) {
        offset = panel.getBoundingClientRect().top - nav.getBoundingClientRect().bottom;
      }
    }
    onChange(next);
    if (offset >= 0 || !nav) return;
    // A lazy first visit can commit after the next frame. Reveal the current
    // panel now, then correct for header height and browser scroll anchoring.
    window.scrollBy({ top: offset, behavior: "instant" });
    window.requestAnimationFrame(() => {
      if (!nav.isConnected) return;
      const target = tabs.find((tab) => tab.id === next);
      const panel = document.getElementById(`${id}-panel-${target?.panel ?? next}`);
      if (!panel || panel.hidden || panel.getAttribute("aria-labelledby") !== `${id}-tab-${next}`) return;
      const remaining = panel.getBoundingClientRect().top - nav.getBoundingClientRect().bottom;
      if (remaining < -0.5) window.scrollBy({ top: remaining, behavior: "instant" });
    });
  };
  useEffect(() => {
    const track = trackRef.current;
    const scroller = scrollRef.current;
    if (!track || !scroller) return;
    const mobile = window.matchMedia("(max-width: 820px)");
    const measure = () => {
      if (!scroller.clientWidth) return;
      const total = scroller.parentElement?.clientWidth ?? scroller.clientWidth;
      // Test the natural widths against the whole rail, before reserving the
      // menu. Otherwise the menu itself can keep an expanded rail overflowing.
      track.style.removeProperty("--tab-column");
      if (!mobile.matches) {
        setOverflow(track.scrollWidth > total + 1);
        return;
      }
      const buttons = Array.from(track.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      const last = buttons.at(-1);
      const inset = buttons[0]?.offsetLeft ?? 0;
      const clipped = !!last && last.offsetLeft + last.offsetWidth + inset > total + 1;
      setOverflow(clipped);
      if (!clipped) return;
      // During overflow show a whole number of tabs, including the badges.
      const gap = parseFloat(getComputedStyle(track).columnGap);
      const widest = Math.max(...buttons.map(button => button.offsetWidth));
      const fit = Math.max(1, Math.floor((scroller.clientWidth - 2 * inset + gap) / (widest + gap)));
      track.style.setProperty("--tab-column", `calc((100% + ${gap}px) / ${fit} - ${gap}px)`);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    observer.observe(scroller);
    track.querySelectorAll('[role="tab"] span').forEach(span => observer.observe(span));
    mobile.addEventListener("change", measure);
    measure();
    return () => {
      observer.disconnect();
      mobile.removeEventListener("change", measure);
    };
  }, [scrollRef, trackRef, tabContent]);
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
          preventScroll: sticky,
        });
      }}><WorkspaceTabIcon name={tab.id} className={styles.icon} /><span className={styles.label}>{tab.label}</span>{tab.count !== undefined ? <span className={styles.count}>{tab.count}</span> : null}</button>)}
    </div>
    </div>
    {overflow && <AppSelect className={styles.more} triggerText="更多" aria-label={label + " · 更多页签"} value={value} onChange={(event) => selectTab(event.target.value as T)}>
        {tabs.map((tab) => <SelectOption key={tab.id} value={tab.id}>{tab.label}{tab.count == null ? "" : " (" + tab.count + ")"}{tab.id === value ? " · 当前" : ""}</SelectOption>)}
      </AppSelect>}
  </nav>;
}

/** Keep descendants mounted: UI navigation must not reset collectors, charts or drafts. */
export function WorkspacePanel({ id, view, active, children, panel, className = "" }: {
  id: string; view: string; active: string; children: ReactNode; panel?: string; className?: string;
}) {
  return <div id={`${id}-panel-${panel ?? view}`} role="tabpanel" aria-labelledby={`${id}-tab-${view}`} hidden={active !== view} className={`${styles.panel} ${className}`} tabIndex={0}>{children}</div>;
}
