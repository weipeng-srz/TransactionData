"use client";

import { AppSelect, SelectOption } from "./AppSelect";
import Link from "next/link";
import { useAuth } from "./AuthProvider";
import { saveWatchlistStock, useWatchlistPosition, useWatchlistReceipt } from "../hooks/useWatchlistPosition";
import { useCallback, useEffect, useRef, useState } from "react";
import type { WatchlistStock } from "../lib/watchlist";
import { isUSStockSymbol, marketLabel, marketOf, normalizeUSSymbol, stockRouteKey, stockStorageKey, type StockIdentity, type StockMarket } from "../lib/security";
import { publicStockLookupError } from "../lib/stockLookupError";
import { createRequestDeadline } from "../lib/requestDeadline";
import { cnStockVenue, parseCnStockCode } from "../lib/cnMarketValidation";
import { isUSFund } from "../lib/usFundProfiles";
import { mobileBannerCompact } from "../lib/mobileNavigation";
import { workspaceNavigationEvent } from "../lib/workspaceNavigation";
import styles from "./SiteBanner.module.css";

type Match = StockIdentity & { exchange?: string };
type SearchResults = { matches: Match[]; preferred: number; unavailable?: StockMarket };
type MarketChoice = StockMarket | "all";
type BannerPage = "portfolio" | "stock" | "global" | "screener" | "review" | "account";
type Appearance = "light" | "dark";
type SearchPhase = "idle" | "opening" | "adding";

function securityType(stock: Match) {
  if (stock.market === "CN") return "股票";
  return isUSFund(stock.code, stock.name) ? "ETF" : "证券类型待核验";
}

// Some browsers blur the input without focusing the clicked button. Keep the
// candidates mounted until the button's own click has selected or opened one.
function keepSearchFocus(event: React.MouseEvent<HTMLButtonElement>) {
  if (event.button === 0) event.preventDefault();
}

export default function SiteBanner({
  activePage,
  currentStockCode = "",
  currentStockMarket = "CN",
  currentStockTab,
  authReturnPath,
  statusText = "统一入口 · 快速研究",
  appearance,
  onToggleAppearance,
  onOpenStock,
  onAddStock,
  onOpenPortfolio,
}: {
  activePage: BannerPage;
  currentStockCode?: string;
  currentStockMarket?: StockMarket;
  currentStockTab?: string;
  authReturnPath?: string;
  statusText?: string;
  appearance: Appearance;
  onToggleAppearance: () => void;
  onOpenStock?: (code: string) => void;
  onAddStock?: (stock: WatchlistStock, existed: boolean) => void;
  onOpenPortfolio?: () => void;
}) {
  const { user } = useAuth();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResults | null>(null);
  const [marketFilter, setMarketFilter] = useState<MarketChoice>("all");
  const [cursor, setCursor] = useState(-1);
  const matches = results?.matches ?? [];
  const selectedIndex = cursor >= 0 ? cursor : (results?.preferred ?? -1);
  const suggestion = matches[selectedIndex];
  const actionTarget = suggestion ? ` ${suggestion.code} · ${securityType(suggestion)}` : "";
  const watchlistPosition = useWatchlistPosition(user ? suggestion : undefined);
  const receiptFor = useWatchlistReceipt();
  const [recentAdd, setRecentAdd] = useState<WatchlistStock | null>(null);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [phase, setPhase] = useState<SearchPhase>("idle");
  const [message, setMessage] = useState("");
  const [messageIsError, setMessageIsError] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const suggestionControllerRef = useRef<AbortController | null>(null);
  const operationRef = useRef<AbortController | null>(null);
  const composingRef = useRef(false);
  const [composing, setComposing] = useState(false);
  const [mobile, setMobile] = useState(false);
  const [compact, setCompact] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [watchlistSearch, setWatchlistSearch] = useState(false);
  const searchToggleRef = useRef<HTMLButtonElement | null>(null);
  const focusFrame = useRef(0);

  useEffect(() => {
    const media = window.matchMedia("(max-width: 820px)");
    let frame = 0;
    const update = () => {
      frame = 0;
      setMobile(media.matches);
      setCompact((previous) => media.matches && mobileBannerCompact(window.scrollY, previous));
      if (!media.matches) setSearchOpen(false);
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(update); };
    schedule();
    window.addEventListener("scroll", schedule, { passive: true });
    media.addEventListener("change", schedule);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      media.removeEventListener("change", schedule);
    };
  }, []);

  const openSearch = useCallback(() => {
    // The portfolio stays mounted behind an open stock. Only its visible peer handles shortcuts.
    if (formRef.current?.closest("[hidden]")) return;
    setSearchOpen(true);
    setSuggestionsOpen(true);
    // Commit the mobile panel before focusing its formerly hidden input.
    window.cancelAnimationFrame(focusFrame.current);
    focusFrame.current = window.requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
  }, []);

  const dismissSuggestions = useCallback(() => {
    suggestionControllerRef.current?.abort();
    setSuggestionsOpen(false);
    setResults(null);
    setCursor(-1);
    setIsSearching(false);
  }, []);

  const cancelSearch = useCallback(() => {
    window.cancelAnimationFrame(focusFrame.current);
    if (composingRef.current) {
      composingRef.current = false;
      setComposing(false);
      setQuery("");
    }
    operationRef.current?.abort();
    operationRef.current = null;
    setPhase("idle");
    setSearchOpen(false);
    setWatchlistSearch(false);
    dismissSuggestions();
    setMessage("");
  }, [dismissSuggestions]);

  const closeSearch = useCallback(() => {
    const mobile = window.matchMedia("(max-width: 820px)").matches;
    (mobile ? searchToggleRef : searchRef).current?.focus({ preventScroll: true });
    cancelSearch();
  }, [cancelSearch]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || composingRef.current) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        const modalOpen = Array.from(document.querySelectorAll<HTMLElement>('dialog[open], [aria-modal="true"]'))
          .some((dialog) => dialog.getClientRects().length > 0);
        event.preventDefault();
        if (modalOpen) return;
        openSearch();
      }
      if (event.key === "Escape" && formRef.current?.contains(document.activeElement)) {
        event.preventDefault();
        closeSearch();
      }
    };
    const handleOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !formRef.current?.contains(event.target)) {
        dismissSuggestions();
        setWatchlistSearch(false);
        setMessage("");
      }
    };
    const handleSearchRequest = (event: Event) => {
      if (formRef.current?.closest("[hidden]")) return;
      const { market, watchlist } = (event as CustomEvent<{ market?: StockMarket; watchlist?: boolean }>).detail ?? {};
      setWatchlistSearch(watchlist === true);
      if ((market === "CN" || market === "US") && !operationRef.current) {
        dismissSuggestions();
        setMarketFilter(market);
        setMessage("");
        setMessageIsError(false);
      }
      openSearch();
    };
    window.addEventListener("keydown", handleShortcut);
    window.addEventListener("trendsight:open-search", handleSearchRequest);
    // The retained portfolio does not unmount on a stock route change.
    window.addEventListener(workspaceNavigationEvent, cancelSearch);
    window.addEventListener("popstate", cancelSearch);
    document.addEventListener("pointerdown", handleOutsidePointer);
    return () => {
      window.removeEventListener("keydown", handleShortcut);
      window.removeEventListener("trendsight:open-search", handleSearchRequest);
      window.removeEventListener(workspaceNavigationEvent, cancelSearch);
      window.removeEventListener("popstate", cancelSearch);
      document.removeEventListener("pointerdown", handleOutsidePointer);
      window.cancelAnimationFrame(focusFrame.current);
      operationRef.current?.abort();
    };
  }, [dismissSuggestions, openSearch, closeSearch, cancelSearch]);

  useEffect(() => {
    const input = query.trim();
    if (composing || (input.length < 2 && !isUSStockSymbol(input)) || phase !== "idle" || !suggestionsOpen || results) return;
    const controller = new AbortController();
    suggestionControllerRef.current = controller;
    const timer = window.setTimeout(async () => {
      if (controller.signal.aborted) return;
      setIsSearching(true);
      try {
        const candidates = await lookupStock(input, marketFilter, controller.signal);
        if (controller.signal.aborted) return;
        // A quick Tab can land on an inline action during the debounce.
        // Move focus before the results hide it and blur dismisses the list.
        if (formRef.current?.contains(document.activeElement) && document.activeElement?.closest("[data-inline-search-action]")) {
          searchRef.current?.focus({ preventScroll: true });
        }
        setResults(candidates);
        setMessage("");
      } catch (reason) {
        if (controller.signal.aborted) return;
        setResults(null); setCursor(-1);
        setMessage(reason instanceof Error ? reason.message : "没有找到匹配的 A 股或美股");
        setMessageIsError(true);
      } finally {
        if (!controller.signal.aborted) setIsSearching(false);
      }
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [phase, query, suggestionsOpen, marketFilter, results, composing]);

  const resolveStock = async (signal: AbortSignal, choice = cursor) => {
    const candidates = results ?? await lookupStock(query, marketFilter, signal);
    signal.throwIfAborted();
    const stock = candidates.matches[choice >= 0 ? choice : candidates.preferred];
    if (!stock) {
      setResults(candidates);
      setSuggestionsOpen(true);
      return null;
    }
    return { code: stock.code, name: stock.name, market: stock.market, currency: stock.currency, addedAt: new Date().toISOString() };
  };

  const openStock = async () => {
    if (!query.trim() || operationRef.current) return;
    const controller = new AbortController();
    operationRef.current = controller;
    searchRef.current?.focus({ preventScroll: true });
    dismissSuggestions();
    setPhase("opening");
    setMessage("");
    setMessageIsError(false);
    try {
      const stock = await resolveStock(controller.signal);
      if (!stock || controller.signal.aborted) return;
      setQuery("");
      setSearchOpen(false);
      const routeKey = stockRouteKey(stock);
      if (onOpenStock) onOpenStock(routeKey);
      else window.location.assign(`/?stock=${encodeURIComponent(routeKey)}`);
      setMessage(`已打开 ${stock.name}。`);
    } catch (reason) {
      if (controller.signal.aborted) return;
      setMessage(reason instanceof Error ? reason.message : "没有找到匹配的 A 股或美股");
      setMessageIsError(true);
    } finally {
      if (!controller.signal.aborted) {
        operationRef.current = null;
        setPhase("idle");
      }
    }
  };

  const addStock = async (action: "add" | "pin" = "add", choice = cursor) => {
    if (!user) { window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`); return; }
    if (!query.trim() || operationRef.current) return;
    const controller = new AbortController();
    operationRef.current = controller;
    searchRef.current?.focus({ preventScroll: true });
    dismissSuggestions();
    setPhase("adding");
    setRecentAdd(null);
    setMessage("");
    setMessageIsError(false);
    try {
      const stock = await resolveStock(controller.signal, choice);
      if (!stock || controller.signal.aborted) return;
      const saved = saveWatchlistStock(stock, action);
      if (saved !== "unchanged") onAddStock?.(stock, saved === "pin");
      setQuery("");
      const label = stock.name === stock.code ? stock.code : `${stock.name} · ${stock.code}`;
      setRecentAdd(stock);
      setMessage(saved === "pin" ? `${label} 已置顶`
        : saved === "unchanged" ? `${label} 已在自选中` : `${label} 已加入自选`);
    } catch (reason) {
      if (controller.signal.aborted) return;
      setMessage(reason instanceof Error ? reason.message : "没有找到匹配的 A 股或美股");
      setMessageIsError(true);
    } finally {
      if (!controller.signal.aborted) {
        operationRef.current = null;
        setPhase("idle");
      }
    }
  };

  const sourceTab = currentStockTab ? "&stockTab=" + encodeURIComponent(currentStockTab) : "";
  const globalHref = currentStockCode ? `/global-markets?stock=${encodeURIComponent(stockRouteKey({ code: currentStockCode, market: currentStockMarket }))}${sourceTab}` : "/global-markets";
  const authQuery = authReturnPath ? `?next=${encodeURIComponent(authReturnPath)}` : "";
  const busy = phase !== "idle";
  const showSuggestion = suggestionsOpen && Boolean(results) && !busy;
  const blocked = composing || busy || !query.trim() || (showSuggestion && !suggestion);
  const resultsId = `site-stock-results-${activePage}`;
  const statusId = `site-stock-status-${activePage}`;
  const hint = marketFilter === "US" ? "输入美股代码或名称，例如 AAPL。" : marketFilter === "CN"
    ? "输入 A 股代码或名称，例如 600519。" : "输入股票名称或代码，例如贵州茅台、600519 或 AAPL。";
  const receipt = user && recentAdd && !messageIsError && !query && message ? receiptFor(recentAdd) : "";
  const feedback = phase === "opening" ? "正在查找并打开股票…" : phase === "adding" ? "正在添加自选…" : isSearching
    ? "正在搜索…" : receipt ? `${message} · ${receipt}` : message || (suggestionsOpen && !query.trim() ? hint : "");
  const openPortfolioClick = activePage === "stock" && onOpenPortfolio ? (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    onOpenPortfolio();
  } : undefined;

  return (
    <>
    <header className={styles.banner} data-site-banner data-compact={mobile && compact} data-search-open={mobile && searchOpen} data-guest={!user}
      data-guest-home={!user && activePage === "portfolio" ? "true" : undefined}>
      <Link className={styles.brand} href="/" aria-label="TrendSight 工作台首页" onClick={openPortfolioClick}>
        <span className={styles.brandMark} aria-hidden="true" />
        <strong>TrendSight</strong>
      </Link>

      <nav className={styles.navigation} aria-label="全站页面导航">
        <Link
          className={activePage === "portfolio" ? styles.activeNav : ""}
          href="/"
          aria-current={activePage === "portfolio" ? "page" : undefined}
          onClick={openPortfolioClick}
        ><NavIcon name={user ? "home" : "stock"} />{user ? "工作台" : "股票查询"}</Link>
        {user && <>
        <Link className={activePage === "screener" ? styles.activeNav : ""} href="/screener" aria-current={activePage === "screener" ? "page" : undefined}><NavIcon name="screener" />选股</Link>
        <Link className={activePage === "global" ? styles.activeNav : ""} href={globalHref} aria-current={activePage === "global" ? "page" : undefined}><NavIcon name="global" />全球</Link>
        <Link className={activePage === "review" ? styles.activeNav : ""} href="/review" aria-current={activePage === "review" ? "page" : undefined}><NavIcon name="journal" />复盘</Link>
        </>}
      </nav>

      <button ref={searchToggleRef} className={styles.searchToggle} type="button" onClick={openSearch} aria-label="搜索股票" aria-expanded={mobile && searchOpen} aria-controls={`site-stock-form-${activePage}`}>
        <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
      </button>

      {mobile && searchOpen && <button className={styles.searchBackdrop} type="button" tabIndex={-1} onClick={closeSearch} aria-label="收起股票搜索" />}

      <form
        ref={formRef}
        id={`site-stock-form-${activePage}`}
        className={styles.search}
        aria-label="快速搜索股票"
        aria-busy={busy}
        onSubmit={(event) => { event.preventDefault(); if (!composingRef.current) void openStock(); }}
        onKeyDown={(event) => {
          if (!mobile || !searchOpen || event.key !== "Tab" || event.defaultPrevented
            || event.altKey || event.ctrlKey || event.metaKey || composingRef.current
            || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          // The backdrop covers the rest of the page. Keep Tab inside the
          // panel even as results replace the inline action or disable it.
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled"))
            .filter((control) => control.getClientRects().length);
          const first = controls[0], last = controls.at(-1);
          if (first && last && event.target === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
          }
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            dismissSuggestions();
            setWatchlistSearch(false);
            setMessage("");
          }
        }}
      >
        <div className={styles.mobileSearchHeading}><strong>搜索股票</strong><button type="button" onClick={closeSearch} aria-label="关闭股票搜索">关闭</button></div>
        <div className={styles.searchField} data-empty={!query.trim() && !busy}>
          <AppSelect className={styles.marketChoice} aria-label="搜索市场" value={marketFilter} disabled={busy} onChange={(event) => {
            dismissSuggestions();
            setMarketFilter(event.target.value as MarketChoice);
            setSuggestionsOpen(true);
            setMessage("");
            setMessageIsError(false);
            searchRef.current?.focus();
          }}>
            <SelectOption value="all">全部</SelectOption><SelectOption value="CN">A 股</SelectOption><SelectOption value="US">美股</SelectOption>
          </AppSelect>
          <svg className={styles.searchIcon} viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
          <label className={styles.srOnly} htmlFor={`site-stock-search-${activePage}`}>输入股票名称或代码</label>
          <input
            ref={searchRef}
            id={`site-stock-search-${activePage}`}
            type="search"
            role="combobox"
            aria-keyshortcuts={user && watchlistSearch ? "Meta+K Control+K Shift+Enter" : "Meta+K Control+K"}
            aria-autocomplete="list"
            aria-haspopup="dialog"
            aria-expanded={showSuggestion}
            aria-controls={showSuggestion ? resultsId : undefined}
            aria-describedby={showSuggestion ? resultsId + "-selection" : feedback ? statusId : undefined}
            value={query}
            onFocus={() => setSuggestionsOpen(true)}
            onChange={(event) => {
              dismissSuggestions();
              setQuery(event.target.value);
              setSuggestionsOpen(true);
              setMessage("");
              setMessageIsError(false);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
              setComposing(true);
              suggestionControllerRef.current?.abort();
              setIsSearching(false);
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              setComposing(false);
            }}
            onKeyDown={(event) => {
              if (composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
                if (event.key === "Enter") event.preventDefault();
                return;
              }
              if ((event.key === "ArrowDown" || event.key === "ArrowUp") && showSuggestion) {
                event.preventDefault();
                const next = event.key === "ArrowDown" ? (selectedIndex + 1) % matches.length : (selectedIndex <= 0 ? matches.length : selectedIndex) - 1;
                setCursor(next);
                document.getElementById(resultsId + "-" + next)?.scrollIntoView({ block: "nearest" });
              }
              if (event.key === "Enter" && event.shiftKey && user && watchlistSearch) {
                event.preventDefault();
                if (!event.repeat && showSuggestion && !blocked) void addStock();
              }
            }}
            placeholder="搜索名称 / 代码"
            autoComplete="off"
            enterKeyHint="search"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={40}
            readOnly={busy}
          />
          {showSuggestion && results ? (
            <div id={resultsId} className={styles.suggestion} role="dialog" aria-label="股票搜索结果与操作">
              <div className={styles.selection} id={resultsId + "-selection"} role="status" aria-atomic="true">
                {results.unavailable && <span className={styles.partial}>{marketLabel(results.unavailable)}检索暂不可用，请核对候选。</span>}
                <span>{matches.length} 只 · {suggestion ? "已选 " + suggestion.code : matches.length === 1 && !results.unavailable ? "请核对代码后选择" : "请选择证券"}{watchlistPosition >= 0 && " · 已自选"}</span>
                <span className={styles.keys}>↑↓ 选择 · 回车查看{user && watchlistSearch && " · Shift + 回车加入自选"}</span>
              </div>
              <div className={styles.candidates} role="group" aria-label="候选证券">
                {matches.map((item, index) => <div key={stockStorageKey(item)} className={styles.candidateRow}>
                  <button id={resultsId + "-" + index}
                  type="button" aria-pressed={index === selectedIndex} onMouseDown={keepSearchFocus}
                  onClick={() => { setCursor(index); setMessage(""); }}>
                  <strong>{item.name}</strong>
                  <span className={styles.symbol}>{item.code}</span>
                  <small>{marketLabel(marketOf(item))} · {item.market === "CN"
                    ? (cnStockVenue(item.code) === "sh" ? "上交所" : "深交所")
                    : item.exchange || "交易所未提供"} · {securityType(item)} · {item.currency}</small>
                  </button>
                  {user && watchlistSearch && <button type="button" className={styles.rowAdd} disabled={composing || busy}
                    onMouseDown={keepSearchFocus} onClick={() => void addStock("add", index)}
                    aria-label={`将 ${item.code} · ${securityType(item)} 加入自选`}>＋ 自选</button>}
                </div>)}
              </div>
              <div className={styles.suggestionActions}>
                <button type="button" disabled={blocked} onMouseDown={keepSearchFocus} onClick={() => void openStock()}>查看个股{actionTarget && <span>{actionTarget}</span>}</button>
                {user && (watchlistPosition < 0 ?
                  <button type="button" disabled={blocked} onMouseDown={keepSearchFocus} onClick={() => void addStock()}>＋ 添加自选{actionTarget && <span>{actionTarget}</span>}</button> :
                  <button type="button" disabled={blocked || watchlistPosition === 0} onMouseDown={keepSearchFocus} onClick={() => void addStock("pin")}>
                    {watchlistPosition === 0 ? "已在自选首位" : "置顶"}<span>{actionTarget}</span>
                  </button>)}
              </div>
            </div>
          ) : null}
          <kbd aria-hidden="true">⌘ / Ctrl K</kbd>
          {user && <button data-inline-search-action="" className={styles.addButton} type="button" disabled={blocked} onMouseDown={keepSearchFocus} onClick={() => void addStock()} aria-label="添加自选股">{phase === "adding" ? "添加中…" : "添加自选"}</button>}
          <button data-inline-search-action="" type="submit" disabled={blocked} onMouseDown={keepSearchFocus}>
            <span className={styles.desktopButtonLabel}>{phase === "opening" ? "打开中…" : activePage === "stock" ? "切换个股" : "查看个股"}</span>
            <span className={styles.mobileButtonLabel}>{phase === "opening" ? "加载" : "查看"}</span>
          </button>
        </div>
        <p
          id={statusId}
          className={feedback ? `${styles.searchMessage} ${message && messageIsError && !busy && !isSearching ? styles.searchError : ""}` : styles.srOnly}
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >{feedback}</p>
      </form>

      <div className={styles.bannerActions}>
        {!user && <span className={styles.srOnly} aria-live="polite">{statusText}</span>}
        <Link className={styles.accountLink} href={user ? "/account" : `/login${authQuery}`} aria-current={activePage === "account" ? "page" : undefined} aria-label={user ? "个人中心" : "登录"} title={user ? "个人中心" : "登录"}><span className={styles.accountAvatar} aria-hidden="true">{user ? Array.from(user.displayName || user.email)[0]?.toLocaleUpperCase() : "访"}</span><span className={styles.accountLabel}>{user ? "个人中心" : "登录"}</span></Link>
        {!user && <Link className={styles.registerLink} href={`/register${authQuery}`}>注册</Link>}
        <button className={styles.iconButton} type="button" onClick={onToggleAppearance} aria-label={`切换到${appearance === "light" ? "深色" : "浅色"}外观`} title={`切换到${appearance === "light" ? "深色" : "浅色"}外观`}>
          <svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden="true">
            {appearance === "light" ? <path d="M20.7 14A9 9 0 0 1 10 3.3 9 9 0 1 0 20.7 14Z" /> : <>
              <circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
            </>}
          </svg>
        </button>
      </div>
    </header>
    <div className={styles.mobileSpacer} aria-hidden="true" />
    </>
  );
}

const navPaths = {
  home: "M3 4h7v7H3zM14 4h7v4h-7zM3 15h7v5H3zM14 12h7v8h-7z",
  stock: "M3 4v16h18M6 15l5-6 4 4 6-8",
  screener: "M3 5h18M3 12h18M3 19h18M8 3v4m8 3v4m-6 3v4",
  global: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM3 12h18M12 3c-5.6 4.5-5.6 13.5 0 18 5.6-4.5 5.6-13.5 0-18Z",
  journal: "M5 3h13a2 2 0 0 1 2 2v16H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM7 3v18M11 8h5m-5 4h4",
};

function NavIcon({ name }: { name: keyof typeof navPaths }) {
  return <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d={navPaths[name]} />
  </svg>;
}

export async function lookupStock(query: string, filter: MarketChoice, signal?: AbortSignal): Promise<SearchResults> {
  const input = query.trim();
  const cnCode = parseCnStockCode(input);
  if (!cnCode && /^(?:sh|sz|bj)?\d{6}(?:\.(?:sh|sz|bj))?$/i.test(input)) {
    throw new Error("请核对沪深股票代码、证券类型和交易所。");
  }
  const explicitUS = /^US:/i.test(input);
  if ((cnCode && filter === "US") || (explicitUS && filter === "CN")) {
    throw new Error("代码与搜索市场不符，请切换市场。");
  }
  if (explicitUS && !isUSStockSymbol(input)) throw new Error("请输入有效的美股代码，例如 US:AAPL。");
  const normalized = cnCode || input.replace(/^US:/i, "");
  const usCode = explicitUS || (filter !== "CN" && !cnCode && isUSStockSymbol(input));
  const markets: StockMarket[] = filter !== "all" ? [filter] : cnCode ? ["CN"] : usCode ? ["US"] : ["CN", "US"];
  const request = async (market: StockMarket): Promise<Match[]> => {
    const deadline = createRequestDeadline(signal, 15_000);
    try {
      return await deadline.run(async () => {
        const response = await fetch(market === "US" ? "/api/us-stock-lookup" : "/api/local-stock-lookup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: normalized, multiple: true }),
          signal: deadline.signal,
        });
        const body = await response.json();
        if (response.status === 404 && typeof body?.error === "string" && body.error.includes("没有找到")) return [];
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const currency = market === "US" ? "USD" : "CNY";
        return (Array.isArray(body) ? body : [body]).map((item): Match => {
          const code = typeof item?.code !== "string" ? "" : market === "US" ? normalizeUSSymbol(item.code) : item.code.trim();
          const name = typeof item?.name === "string" ? item.name.trim() : "";
          const valid = market === "US" ? isUSStockSymbol(code) : /^[036]\d{5}$/.test(code) && parseCnStockCode(code) === code;
          if (!valid || !name
            || (item.market != null && item.market !== market) || (item.currency != null && item.currency !== currency)) {
            throw new Error("无效证券");
          }
          return { code, name, market, currency, exchange: typeof item.exchange === "string" ? item.exchange : undefined };
        });
      });
    } catch {
      throw new Error("股票检索服务暂不可用");
    } finally {
      deadline.dispose();
    }
  };
  const errors: unknown[] = [];
  let unavailable: StockMarket | undefined;
  const results = await Promise.all(markets.map((market) => request(market).catch((error) => {
    errors.push(error);
    unavailable = market;
    return [];
  })));
  if (signal?.aborted) throw signal.reason;
  const candidates = results.flat();
  if (!candidates.length) throw publicStockLookupError(errors);
  // A lone fuzzy ticker or an incomplete cross-market search is not proof of identity.
  const exact = candidates.findIndex((item) => item.code === normalizeUSSymbol(normalized));
  const singleName = !unavailable && !cnCode && !explicitUS && candidates.length === 1
    && candidates[0].name.toLowerCase() === normalized.toLowerCase();
  return { matches: candidates, preferred: singleName ? 0 : exact, unavailable };
}
