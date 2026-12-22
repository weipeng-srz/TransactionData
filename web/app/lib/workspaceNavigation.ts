/** URL-only UI navigation; never serializes portfolio or research data. */
export const workspaceNavigationEvent = "trendsight:workspace-navigation";

export function workspaceAnchor(hash: string): string {
  try { return decodeURIComponent(hash.slice(1)); } catch { return ""; }
}

export function workspaceView<T extends string>(url: URL, values: readonly T[], fallback: T, parameter = "view", anchors: Readonly<Record<string, T>> = {}): T {
  const anchor = workspaceAnchor(url.hash);
  const anchored = anchors[anchor] ?? (anchor.startsWith("finance-") ? anchors["finance-*"] : undefined);
  if (anchored && values.includes(anchored)) return anchored;
  const requested = url.searchParams.get(parameter);
  return values.includes(requested as T) ? requested as T : fallback;
}

export function workspaceViewUrl(url: URL, parameter: string, view: string, context: Readonly<Record<string, string>> = {}): URL {
  const next = new URL(url);
  for (const [key, value] of Object.entries(context)) next.searchParams.set(key, value);
  next.searchParams.set(parameter, view);
  next.hash = "";
  return next;
}

/** Account-scoped component state only. No position or filter data is written into history. */
export type PortfolioReturn = {
  userId: string;
  href: string;
  order: string[];
  scroll: number;
  anchor?: { key: string; top: number };
};

function portfolioRow(root: HTMLElement, key: string) {
  return Array.from(root.querySelectorAll<HTMLElement>("[data-portfolio-key]"))
    .find((row) => row.dataset.portfolioKey === key);
}

export function capturePortfolioReturn(root: HTMLElement, userId: string, code: string, order: string[] = []): PortfolioReturn {
  const state: PortfolioReturn = { userId, href: window.location.href, order, scroll: window.scrollY };
  if (!order.length) return state;
  const focused = document.activeElement?.closest<HTMLElement>("[data-portfolio-key]");
  const row = focused && root.contains(focused) ? focused : portfolioRow(root, code);
  const rect = row?.getBoundingClientRect();
  if (row?.dataset.portfolioKey && rect && rect.bottom > 0 && rect.top < window.innerHeight) {
    state.anchor = { key: row.dataset.portfolioKey, top: rect.top };
  }
  return state;
}

/** Quotes can reorder rows while the user studies a stock. Preserve the row's viewport offset. */
export function portfolioReturnTop(root: HTMLElement, state: PortfolioReturn | null, userId: string | null) {
  if (!state || state.userId !== userId || state.href !== window.location.href) return null;
  if (state.anchor) {
    const rect = portfolioRow(root, state.anchor.key)?.getBoundingClientRect();
    if (rect && rect.height > 0) return Math.max(0, window.scrollY + rect.top - state.anchor.top);
  }
  return state.scroll;
}
