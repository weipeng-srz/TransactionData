"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

/** Printing expands presentation only. It never navigates or writes research data. */
export function useResearchPrint(prepare: () => Promise<unknown>) {
  const [printing, setPrinting] = useState(false);
  const expanded = useRef<HTMLDetailsElement[]>([]);
  const restore = useCallback(() => {
    expanded.current.forEach((detail) => { detail.open = false; });
    expanded.current = [];
  }, []);
  useEffect(() => {
    const before = () => {
      flushSync(() => setPrinting(true));
      document.querySelectorAll<HTMLDetailsElement>('.research-page main details:not([open])').forEach((detail) => {
        expanded.current.push(detail);
        detail.open = true;
      });
    };
    const after = () => {
      restore();
      setPrinting(false);
    };
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
      restore();
    };
  }, [restore]);
  const print = useCallback(async () => {
    await prepare();
    flushSync(() => setPrinting(true));
    try {
      // Let dynamically loaded panels and their ResizeObservers finish before capture.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      window.print();
    } catch (error) {
      restore();
      throw error;
    } finally {
      setPrinting(false);
    }
  }, [prepare, restore]);
  return [printing, print] as const;
}
