"use client";

import { useEffect, useId, useRef } from "react";
import styles from "./HelpLayer.module.css";

// One shared, non-interactive description for empty button[data-help] triggers.
// It stays outside scrolling tables, clipped cards, and the normal page flow.
export default function HelpLayer() {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const tip = ref.current!;
    let owner: HTMLButtonElement | null = null;
    let pinned = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const trigger = (target: EventTarget | null) =>
      target instanceof HTMLButtonElement && target.dataset.help ? target : null;

    function close() {
      clearTimeout(timer);
      if (!owner) return;
      owner.removeAttribute("aria-describedby");
      owner.setAttribute("aria-expanded", "false");
      tip.hidden = true;
      owner = null;
      pinned = false;
    }
    function reveal(button: HTMLButtonElement) {
      clearTimeout(timer);
      if (owner === button) return;
      close();
      owner = button;
      button.setAttribute("aria-describedby", id);
      button.setAttribute("aria-expanded", "true");
      tip.textContent = button.dataset.help ?? "";
      tip.hidden = false;
      const { left, top, bottom, width } = button.getBoundingClientRect();
      const x = Math.min(left + width / 2 - tip.offsetWidth / 2, window.innerWidth - tip.offsetWidth - 12);
      const y = bottom + 6 + tip.offsetHeight <= window.innerHeight - 12 ? bottom + 6 : top - tip.offsetHeight - 6;
      tip.style.left = Math.max(12, x) + "px";
      tip.style.top = Math.max(12, y) + "px";
    }
    function enter(event: PointerEvent) {
      if (event.target === tip) clearTimeout(timer);
      const button = trigger(event.target);
      if (button && event.pointerType === "mouse") reveal(button);
    }
    function leave(event: PointerEvent) {
      if (!pinned && (event.target === owner || event.target === tip) && event.pointerType === "mouse") {
        timer = setTimeout(close, 160);
      }
    }
    function focus(event: FocusEvent) {
      const button = trigger(event.target);
      if (button && button.matches(":focus-visible")) reveal(button);
      else if (event.target !== owner) close();
    }
    function click(event: MouseEvent) {
      const button = trigger(event.target);
      if (!button) {
        if (event.target !== tip) close();
      } else if (button === owner && pinned) close();
      else { reveal(button); pinned = true; }
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && owner) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }
    function scroll(event: Event) {
      if (owner && event.target !== tip) close();
    }
    function blur(event: FocusEvent) {
      if (event.target === owner) close();
    }
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    document.addEventListener("pointerover", enter, options);
    document.addEventListener("pointerout", leave, options);
    document.addEventListener("focusin", focus, options);
    document.addEventListener("focusout", blur, options);
    document.addEventListener("click", click, options);
    document.addEventListener("keydown", escape, options);
    document.addEventListener("scroll", scroll, options);
    window.addEventListener("resize", close, options);
    window.addEventListener("blur", close, options);
    window.addEventListener("popstate", close, options);
    return () => { listeners.abort(); close(); };
  }, [id]);
  return <div hidden ref={ref} id={id} className={styles.tip} role="tooltip" />;
}
