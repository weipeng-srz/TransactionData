"use client";

import { useEffect } from "react";
import { workspaceNavigationEvent } from "../lib/workspaceNavigation";

type BrowserNavigation = EventTarget & {
  currentEntry: NavigationHistoryEntry | null;
  traverseTo(key: string): { committed: Promise<unknown>; finished: Promise<unknown> };
};

/** Protect edits on route changes, without interfering with tabs on the same page. */
export function useUnsavedChanges(dirty: boolean, message: string) {
  useEffect(() => {
    if (!dirty) return;
    const { pathname, origin } = window.location;
    const navigation = (window as Window & { navigation?: BrowserNavigation }).navigation;
    const current = () => ({ key: navigation?.currentEntry?.key, href: location.href, state: history.state });
    let source = current();
    let leaving = false;
    let reset: number | undefined;
    let editing: HTMLElement | undefined;
    const rememberEditor = () => {
      const field = document.activeElement;
      editing = field instanceof HTMLElement && field.matches("input, textarea, select, [contenteditable=true]") ? field : undefined;
    };

    const remember = () => {
      if (location.pathname === pathname) source = current();
    };
    const confirmLeave = () => {
      if (leaving) return true;
      if (!window.confirm(message)) return false;
      // A same-origin link may also trigger native beforeunload in this turn.
      leaving = true;
      reset = window.setTimeout(() => { leaving = false; }, 0);
      return true;
    };
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
      if (link.origin === origin && link.pathname !== pathname && !confirmLeave()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.detail > 0 && editing?.isConnected) editing.focus({ preventScroll: true });
      }
    };
    const unload = (event: BeforeUnloadEvent) => {
      if (leaving) return;
      event.preventDefault();
      event.returnValue = true;
    };
    // A client router can handle a traversal before the editor sees popstate.
    // If supported, cancel at the navigation boundary while the form still exists.
    const beforeTraverse = (event: Event) => {
      const { navigationType, destination } = event as Event & {
        navigationType: string;
        destination: { sameDocument: boolean; url: string };
      };
      if (!event.cancelable || event.defaultPrevented || navigationType !== "traverse" || !destination.sameDocument) return;
      if (new URL(destination.url).pathname !== pathname && !confirmLeave()) event.preventDefault();
    };
    const traverse = (event: PopStateEvent) => {
      if (location.pathname === pathname) return remember();
      if (confirmLeave()) return;
      // popstate fires after the URL changed. Keep the editor mounted, and
      // return to the original entry without assuming the jump was one step.
      event.stopImmediatePropagation();
      const previous = source;
      const restore = () => {
        if (location.pathname !== pathname) history.pushState(previous.state, "", previous.href);
      };
      if (!navigation || !previous.key) return restore();
      const result = navigation.traverseTo(previous.key);
      void result.committed.catch(restore);
      void result.finished.catch(() => {});
    };
    document.addEventListener("pointerdown", rememberEditor, true);
    document.addEventListener("click", click, true);
    window.addEventListener("beforeunload", unload);
    window.addEventListener("popstate", traverse, true);
    window.addEventListener(workspaceNavigationEvent, remember);
    window.addEventListener("hashchange", remember);
    navigation?.addEventListener("navigate", beforeTraverse);
    navigation?.addEventListener("currententrychange", remember);
    return () => {
      window.clearTimeout(reset);
      document.removeEventListener("pointerdown", rememberEditor, true);
      document.removeEventListener("click", click, true);
      window.removeEventListener("beforeunload", unload);
      window.removeEventListener("popstate", traverse, true);
      window.removeEventListener(workspaceNavigationEvent, remember);
      window.removeEventListener("hashchange", remember);
      navigation?.removeEventListener("navigate", beforeTraverse);
      navigation?.removeEventListener("currententrychange", remember);
    };
  }, [dirty, message]);
}
