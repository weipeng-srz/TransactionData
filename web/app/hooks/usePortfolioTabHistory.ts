"use client";

import { useEffect, useRef } from "react";

type Position = { tab: string; scroll: number; anchor?: { key: string; top: number } };

// The browser key survives traversal. Older engines get an opaque key only,
// never a stock, filter or scroll position in history.state.
function entryKey(fresh = false): string {
  const navigation = (window as Window & { navigation?: { currentEntry?: { key: string } } }).navigation;
  if (navigation?.currentEntry?.key) return navigation.currentEntry.key;
  if (!fresh && history.state?.portfolioEntry) return history.state.portfolioEntry;
  const portfolioEntry = crypto.randomUUID?.() ?? String(performance.now());
  history.replaceState({ ...history.state, portfolioEntry }, "");
  return portfolioEntry;
}

function rows() {
  return Array.from(document.querySelectorAll<HTMLElement>("#portfolio-panel-positions:not([hidden]) article[data-portfolio-key]"));
}

function readPosition(tab: string): Position {
  const position: Position = { tab, scroll: window.scrollY };
  const center = window.innerHeight / 2;
  let distance = Infinity;
  for (const row of rows()) {
    const { top, bottom } = row.getBoundingClientRect();
    const delta = Math.abs((top + bottom) / 2 - center);
    if (bottom > 0 && top < window.innerHeight && delta < distance && row.dataset.portfolioKey) {
      position.anchor = { key: row.dataset.portfolioKey, top };
      distance = delta;
    }
  }
  return position;
}

/** Scoped to one mounted account. Stock returns and named anchors have their own scroll logic. */
export function usePortfolioTabHistory<T extends string>(active: boolean, view: T, select: (next: T) => void) {
  const positions = useRef(new Map<string, Position>());
  const current = useRef("");
  useEffect(() => {
    if (!active) return;
    current.current = entryKey();
    const saved = positions.current;
    let frame = 0;
    const traverse = () => {
      cancelAnimationFrame(frame);
      const url = new URL(window.location.href);
      if (url.pathname !== "/" || url.searchParams.has("stock") || url.hash) return;
      const previous = current.current;
      const key = entryKey();
      current.current = key;
      const destination = saved.get(key);
      if (previous === key || !destination) return;
      const source = saved.get(previous);
      if (source) saved.set(previous, readPosition(source.tab));
      // Wait for browser scroll restoration and the newly visible React panel.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          const tab = document.getElementById("portfolio-tab-" + destination.tab);
          if (current.current !== key || tab?.getAttribute("aria-selected") !== "true" || tab.closest("[hidden]")) return;
          if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
          const anchor = destination.anchor;
          const row = anchor && rows().find(item => item.dataset.portfolioKey === anchor.key);
          const top = row && anchor ? window.scrollY + row.getBoundingClientRect().top - anchor.top : destination.scroll;
          tab.focus({ preventScroll: true });
          window.scrollTo({ top, behavior: "instant" });
        });
      });
    };
    window.addEventListener("popstate", traverse);
    return () => {
      window.removeEventListener("popstate", traverse);
      cancelAnimationFrame(frame);
    };
  }, [active]);

  return (next: T) => {
    if (!active || next === view) return select(next);
    const saved = positions.current;
    saved.set(entryKey(), readPosition(view));
    select(next);
    current.current = entryKey(true);
    saved.set(current.current, { tab: next, scroll: 0 });
    while (saved.size > 64) saved.delete(saved.keys().next().value!);
  };
}
