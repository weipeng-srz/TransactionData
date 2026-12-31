"use client";

import { Children, Fragment, isValidElement, useId, useLayoutEffect, useMemo, useRef, useState,
  type AriaAttributes, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import styles from "./AppSelect.module.css";

type Choice = { value: string; label: string; disabled: boolean };
type OptionProps = { children: ReactNode; value?: string | number; disabled?: boolean };
type Props = AriaAttributes & {
  value: string | number;
  onChange: (event: { target: { value: string } }) => void;
  children: ReactNode;
  disabled?: boolean;
  className?: string;
  id?: string;
  name?: string;
  title?: string;
  triggerText?: string;
};

// Declarative choices only. The trigger and its popup are the only controls.
export function SelectOption({ children }: OptionProps) { return children; }

function choices(children: ReactNode, result: Choice[] = []) {
  Children.forEach(children, child => {
    if (!isValidElement<OptionProps>(child)) return;
    if (child.type === Fragment) { choices(child.props.children, result); return; }
    const { children: text, value, disabled } = child.props;
    const label = Children.toArray(text).join("");
    result.push({ label, value: String(value ?? label), disabled: !!disabled });
  });
  return result;
}

// Keep focus on the trigger. The list is portalled out of scroll containers,
// but remains inside a modal dialog's interactive subtree.
export function AppSelect({ children, value, onChange, disabled, name, className, triggerText, ...props }: Props) {
  const uid = useId();
  const listId = uid + "-list";
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ text: "", at: 0 });
  const [menu, setMenu] = useState<{ host: Element; target: string } | null>(null);
  const items = useMemo(() => choices(children), [children]);
  const selected = items.find(item => item.value === String(value));
  const enabled = items.filter(item => !item.disabled);
  const focused = enabled.find(item => item.value === menu?.target) ?? enabled[0];
  const open = !!menu && !disabled && !!focused;
  const active = items.indexOf(focused);
  // A temporarily disabled or empty field must not restore a stale popup.
  if (menu && !open) setMenu(null);

  function show(target = selected && !selected.disabled ? selected : enabled[0]) {
    const button = trigger.current;
    if (!button || disabled || !target) return;
    button.focus({ preventScroll: true });
    setMenu({ host: button.closest('dialog[open], [role="dialog"][aria-modal="true"]') ?? document.body, target: target.value });
  }

  function choose(item: Choice) {
    if (item.disabled) return;
    setMenu(null);
    trigger.current?.focus({ preventScroll: true });
    if (item.value !== String(value)) onChange({ target: { value: item.value } });
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || !enabled.length) return;
    const key = event.key;
    if (key === "Tab") { setMenu(null); return; }
    if (key === "Escape" && open) setMenu(null);
    else if (key === "Enter" || key === " ") {
      if (open) choose(focused); else show();
    } else if (key === "Home" || key === "End") show(key === "Home" ? enabled[0] : enabled.at(-1));
    else if (open && (key === "PageDown" || key === "PageUp")) {
      const panel = list.current;
      const rowHeight = panel?.children[active]?.clientHeight;
      const rows = panel && rowHeight ? Math.max(1, Math.floor(panel.clientHeight / rowHeight)) : 1;
      const next = enabled.indexOf(focused) + (key === "PageDown" ? rows : -rows);
      show(enabled[Math.max(0, Math.min(enabled.length - 1, next))]);
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      const step = key === "ArrowDown" ? 1 : -1;
      if (!open) show();
      else show(enabled[(enabled.indexOf(focused) + step + enabled.length) % enabled.length]);
    } else if (key.length === 1 && !event.altKey) {
      const last = typeahead.current;
      const text = (event.timeStamp - last.at < 650 ? last.text : "") + key.toLocaleLowerCase();
      typeahead.current = { text, at: event.timeStamp };
      const match = enabled.find(item => item.label.toLocaleLowerCase().startsWith(text));
      if (match) show(match);
    } else return;
    event.stopPropagation();
    event.preventDefault();
  }

  useLayoutEffect(() => {
    const button = trigger.current;
    const panel = list.current;
    if (!open || !button || !panel) return;
    const dismiss = () => setMenu(null);
    const outside = (event: Event) => {
      if (event.target instanceof Node && !button.contains(event.target) && !panel.contains(event.target)) dismiss();
    };
    function place() {
      const rect = button!.getBoundingClientRect();
      const width = document.documentElement.clientWidth, height = window.innerHeight;
      if (!rect.width || rect.bottom < 0 || rect.top > height) { dismiss(); return; }
      const el = panel!;
      el.style.minWidth = Math.min(width - 16, Math.max(136, rect.width)) + "px";
      const below = height - rect.bottom - 12, above = rect.top - 12;
      const up = below < Math.min(el.scrollHeight, 300) && above > below;
      el.style.maxHeight = Math.max(48, Math.min(340, up ? above : below)) + "px";
      el.style.left = Math.max(8, Math.min(rect.left, width - el.offsetWidth - 8)) + "px";
      el.style.top = (up ? rect.top - 4 - el.offsetHeight : rect.bottom + 4) + "px";
    }
    // The top layer also handles transformed ancestors of native dialogs.
    if (panel.showPopover && !panel.matches(":popover-open")) panel.showPopover();
    place();
    const observer = new ResizeObserver(place);
    observer.observe(button);
    observer.observe(panel);
    const onScroll = (event: Event) => {
      if (event.target !== panel) place();
    };
    window.addEventListener("resize", place);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", dismiss);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", dismiss);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open) list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  return <>
    <button {...props} id={props.id ?? uid} ref={trigger} type="button" data-select="" role="combobox"
      className={[styles.trigger, className].filter(Boolean).join(" ")}
      aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
      aria-activedescendant={open ? uid + "-" + active : undefined}
      disabled={disabled || !enabled.length} onKeyDown={navigate} onBlur={() => setMenu(null)}
      onClick={() => open ? setMenu(null) : show()}>
      <span className={styles.value}>{triggerText ?? selected?.label ?? items[0]?.label ?? "暂无选项"}</span>
    </button>
    {name && <input type="hidden" name={name} disabled={disabled} value={value} />}
    {open && menu && createPortal(<div id={listId} ref={list} role="listbox" popover="manual"
      aria-label={props["aria-label"]} aria-labelledby={props["aria-labelledby"] ?? (!props["aria-label"] ? props.id ?? uid : undefined)}
      className={styles.popup} onMouseDown={event => event.preventDefault()} onClick={event => event.stopPropagation()}>
      {items.map((item, index) => <div key={item.value + "-" + index} id={uid + "-" + index} role="option"
        className={styles.option} aria-disabled={item.disabled} aria-selected={item === selected} data-active={index === active}
        onClick={() => choose(item)}>{item.label}</div>)}
    </div>, menu.host)}
  </>;
}
