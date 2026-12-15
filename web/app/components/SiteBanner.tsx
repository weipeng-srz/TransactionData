"use client";

import Link from "next/link";
import { useAuth } from "./AuthProvider";
import { accountStorage } from "../lib/accountStorage";
import { useCallback, useEffect, useRef, useState } from "react";
import { maxWatchlistSize, parseWatchlist, upsertWatchlistStock, type WatchlistStock } from "../lib/watchlist";
import { isUSStockSymbol, marketLabel, marketOf, normalizeUSSymbol, stockRouteKey, stockStorageKey, type StockIdentity, type StockMarket } from "../lib/security";
import { publicStockLookupError } from "../lib/stockLookupError";
import { mobileBannerCompact } from "../lib/mobileNavigation";
import styles from "./SiteBanner.module.css";

type Match = StockIdentity & { exchange?: string };
type MarketChoice = StockMarket | "all";
type BannerPage = "portfolio" | "stock" | "global" | "screener" | "review" | "account";
type Appearance = "light" | "dark";
type SearchPhase = "idle" | "opening" | "adding";

const watchlistStorageKey = "ticklens.watchlist.v1";

export default function SiteBanner({
  activePage,
  currentStockCode = "",
  currentStockMarket = "CN",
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
  statusText?: string;
  appearance: Appearance;
  onToggleAppearance: () => void;
  onOpenStock?: (code: string) => void;
  onAddStock?: (stock: WatchlistStock, existed: boolean) => void;
  onOpenPortfolio?: () => void;
}) {
  const { user, syncStatus } = useAuth();
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Match[]>([]);
  const [marketFilter, setMarketFilter] = useState<MarketChoice>("all");
  const [cursor, setCursor] = useState(-1);
  const exactIndex = matches.findIndex((item) => item.code === query.trim() || item.code === normalizeUSSymbol(query));
  const selectedIndex = cursor >= 0 ? cursor : matches.length === 1 ? 0 : exactIndex;
  const suggestion = matches[Math.max(0, selectedIndex)];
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
  const [mobile, setMobile] = useState(false);
  const [compact, setCompact] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchToggleRef = useRef<HTMLButtonElement | null>(null);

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
    setSearchOpen(true);
    // Commit the mobile panel before focusing its formerly hidden input.
    window.requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
  }, []);

  const dismissSuggestions = useCallback(() => {
    suggestionControllerRef.current?.abort();
    setSuggestionsOpen(false);
    setMatches([]); setCursor(-1);
    setIsSearching(false);
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    dismissSuggestions();
    setMessage("");
    searchToggleRef.current?.focus({ preventScroll: true });
  }, [dismissSuggestions]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        const modalOpen = Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"]'))
          .some((dialog) => dialog.getClientRects().length > 0);
        if (event.isComposing || composingRef.current) return;
        event.preventDefault();
        if (modalOpen) return;
        openSearch();
      }
      if (event.key === "Escape" && !event.isComposing && !composingRef.current && formRef.current?.contains(document.activeElement)) {
        event.preventDefault();
        searchRef.current?.focus({ preventScroll: true });
        dismissSuggestions();
        setMessage("");
        if (window.matchMedia("(max-width: 820px)").matches) closeSearch();
      }
    };
    const handleOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !formRef.current?.contains(event.target)) {
        dismissSuggestions();
        setMessage("");
      }
    };
    window.addEventListener("keydown", handleShortcut);
    window.addEventListener("trendsight:open-search", openSearch);
    document.addEventListener("pointerdown", handleOutsidePointer);
    return () => {
      window.removeEventListener("keydown", handleShortcut);
      window.removeEventListener("trendsight:open-search", openSearch);
      document.removeEventListener("pointerdown", handleOutsidePointer);
      operationRef.current?.abort();
    };
  }, [dismissSuggestions, openSearch, closeSearch]);

  useEffect(() => {
    const input = query.trim();
    if ((input.length < 2 && !isUSStockSymbol(input)) || phase !== "idle" || !suggestionsOpen) return;
    const controller = new AbortController();
    suggestionControllerRef.current = controller;
    const timer = window.setTimeout(async () => {
      if (controller.signal.aborted) return;
      setIsSearching(true);
      try {
        const candidates = await lookupStock(input, marketFilter, controller.signal);
        if (controller.signal.aborted) return;
        setMatches(candidates);
        setMessage("");
      } catch (reason) {
        if (controller.signal.aborted) return;
        setMatches([]); setCursor(-1);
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
  }, [phase, query, suggestionsOpen, marketFilter]);

  const resolveStock = async (value = query, signal?: AbortSignal) => {
    const input = value.trim();
    if (!input) throw new Error("请输入股票名称或代码");
    const candidates = matches.length ? matches : await lookupStock(input, marketFilter, signal);
    const exact = candidates.find((item) => stockRouteKey(item) === input || item.code === normalizeUSSymbol(input) || item.code === input);
    const stock = (input === query.trim() && cursor >= 0 ? candidates[cursor] : exact) ?? (candidates.length === 1 ? candidates[0] : null);
    if (!stock) {
      setMatches(candidates);
      setSuggestionsOpen(true);
      throw new Error("匹配多只证券，请先选择代码，或用上下键选定。");
    }
    return { code: stock.code, name: stock.name, market: stock.market, currency: stock.currency, addedAt: new Date().toISOString() };
  };

  const openStock = async (value = query) => {
    if (!value.trim() || operationRef.current) return;
    const controller = new AbortController();
    operationRef.current = controller;
    searchRef.current?.focus({ preventScroll: true });
    dismissSuggestions();
    setPhase("opening");
    setMessage("");
    setMessageIsError(false);
    try {
      const stock = await resolveStock(value, controller.signal);
      if (controller.signal.aborted) return;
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

  const addStock = async (value = query) => {
    if (!user) { window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`); return; }
    if (!value.trim() || operationRef.current) return;
    const controller = new AbortController();
    operationRef.current = controller;
    searchRef.current?.focus({ preventScroll: true });
    dismissSuggestions();
    setPhase("adding");
    setMessage("");
    setMessageIsError(false);
    try {
      const stock = await resolveStock(value, controller.signal);
      if (controller.signal.aborted) return;
      let current: WatchlistStock[] = [];
      try {
        current = parseWatchlist(JSON.parse(accountStorage.getItem(watchlistStorageKey) ?? "[]"));
      } catch {
        accountStorage.removeItem(watchlistStorageKey);
      }
      const existed = current.some((item) => stockStorageKey(item) === stockStorageKey(stock));
      if (!existed && current.length >= maxWatchlistSize) throw new Error("自选已满，请移出一只后再添加。");
      accountStorage.setItem(watchlistStorageKey, JSON.stringify(upsertWatchlistStock(current, stock)));
      window.dispatchEvent(new CustomEvent("ticklens:watchlist-change", { detail: stock }));
      onAddStock?.(stock, existed);
      setQuery("");
      setMessage(existed ? `${stock.name} 已在自选中，并已置顶。` : `${stock.name} 已加入自选。`);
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

  const globalHref = currentStockCode ? `/global-markets?stock=${encodeURIComponent(stockRouteKey({ code: currentStockCode, market: currentStockMarket }))}` : "/global-markets";
  const busy = phase !== "idle";
  const showSuggestion = suggestionsOpen && Boolean(suggestion) && !busy;
  const resultsId = `site-stock-results-${activePage}`;
  const statusId = `site-stock-status-${activePage}`;
  const feedback = phase === "opening" ? "正在查找并打开股票…" : phase === "adding" ? "正在添加自选…" : isSearching ? "正在搜索…" : message;
  const openPortfolioClick = activePage === "stock" && onOpenPortfolio ? (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    onOpenPortfolio();
  } : undefined;

  return (
    <>
    <header className={styles.banner} data-site-banner data-compact={mobile && compact} data-search-open={mobile && searchOpen}>
      <Link className={styles.brand} href="/" aria-label="TrendSight 工作台首页" onClick={openPortfolioClick}>
        <span className={styles.brandMark} aria-hidden="true" />
        <span><strong>TrendSight</strong><small>市场研究工作台</small></span>
      </Link>

      <nav className={styles.navigation} aria-label="全站页面导航">
        <Link
          className={activePage === "portfolio" ? styles.activeNav : ""}
          href="/"
          aria-current={activePage === "portfolio" ? "page" : undefined}
          onClick={openPortfolioClick}
        >{user ? "工作台" : "股票查询"}</Link>
        {user && <>
        <Link className={activePage === "screener" ? styles.activeNav : ""} href="/screener" aria-current={activePage === "screener" ? "page" : undefined}>选股</Link>
        <Link className={activePage === "global" ? styles.activeNav : ""} href={globalHref} aria-current={activePage === "global" ? "page" : undefined}>全球</Link>
        <Link className={activePage === "review" ? styles.activeNav : ""} href="/review" aria-current={activePage === "review" ? "page" : undefined}>复盘</Link>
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
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            dismissSuggestions();
            setMessage("");
          }
        }}
      >
        <div className={styles.mobileSearchHeading}><strong>搜索股票</strong><button type="button" onClick={closeSearch} aria-label="关闭股票搜索">关闭</button></div>
        <div className={styles.searchField}>
          <select className={styles.marketChoice} aria-label="搜索市场" value={marketFilter} onChange={(event) => {
            dismissSuggestions();
            setMarketFilter(event.target.value as MarketChoice);
            setSuggestionsOpen(true);
            setMessage("");
            searchRef.current?.focus();
          }}>
            <option value="all">全部</option><option value="CN">A 股</option><option value="US">美股</option>
          </select>
          <label className={styles.srOnly} htmlFor={`site-stock-search-${activePage}`}>输入股票名称或代码</label>
          <input
            ref={searchRef}
            id={`site-stock-search-${activePage}`}
            type="search"
            role="combobox"
            aria-autocomplete="list"
            aria-haspopup="dialog"
            aria-expanded={showSuggestion}
            aria-controls={showSuggestion ? resultsId : undefined}
            aria-describedby={feedback ? statusId : undefined}
            value={query}
            onFocus={() => setSuggestionsOpen(true)}
            onChange={(event) => {
              suggestionControllerRef.current?.abort();
              setQuery(event.target.value);
              setSuggestionsOpen(true);
              setMatches([]); setCursor(-1);
              setIsSearching(false);
              setMessage("");
              setMessageIsError(false);
            }}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
                event.preventDefault();
              }
              if ((event.key === "ArrowDown" || event.key === "ArrowUp") && showSuggestion && !event.nativeEvent.isComposing) {
                event.preventDefault();
                const next = event.key === "ArrowDown" ? (cursor + 1) % matches.length : (cursor <= 0 ? matches.length : cursor) - 1;
                setCursor(next);
                document.getElementById(resultsId + "-" + next)?.scrollIntoView({ block: "nearest" });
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
          {showSuggestion && suggestion ? (
            <div id={resultsId} className={styles.suggestion} role="dialog" aria-label="股票搜索结果与操作">
              <div className={styles.candidates} aria-label="候选证券">
                {matches.map((item, index) => <button key={stockStorageKey(item)} id={resultsId + "-" + index}
                  type="button" aria-pressed={index === selectedIndex}
                  onClick={() => { setCursor(index); setMessage(""); }}>
                  <strong>{item.code} · {item.name}</strong>
                  <small>{marketLabel(marketOf(item))} · {item.market === "CN"
                    ? (item.code.startsWith("6") ? "上交所 · 股票" : "深交所 · 股票")
                    : `${item.exchange || "交易所未提供"} · ${/ETF/i.test(item.name) ? "ETF" : "证券类型待核验"}`} · {item.currency}</small>
                </button>)}
              </div>
              <span role="status">{selectedIndex < 0 ? "请选择证券 · 可用上下键" : "已选 " + suggestion.code}</span>
              <div className={styles.suggestionActions}>
                <button type="button" disabled={busy || selectedIndex < 0} onClick={() => void openStock(stockRouteKey(suggestion))}>查看个股</button>
                {user && <button type="button" disabled={busy || selectedIndex < 0} onClick={() => void addStock(stockRouteKey(suggestion))}>＋ 添加自选</button>}
              </div>
            </div>
          ) : null}
          <kbd aria-hidden="true">⌘ K</kbd>
          {user && <button className={styles.addButton} type="button" disabled={busy || !query.trim()} onClick={() => void addStock()} aria-label="添加自选股">{phase === "adding" ? "添加中…" : "添加自选"}</button>}
          <button type="submit" disabled={busy || !query.trim()}>
            <span className={styles.desktopButtonLabel}>{phase === "opening" ? "打开中…" : "切换个股"}</span>
            <span className={styles.mobileButtonLabel}>{phase === "opening" ? "加载" : "查看"}</span>
          </button>
        </div>
        <p
          id={statusId}
          className={feedback ? `${styles.searchMessage} ${messageIsError && !busy && !isSearching ? styles.searchError : ""}` : styles.srOnly}
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >{feedback}</p>
      </form>

      <div className={styles.bannerActions}>
        <span className={styles.dataState} title={statusText} aria-live="polite"><i />{user ? syncStatus === "saving" ? "保存中…" : syncStatus === "error" ? "保存失败，请重试" : "账户数据已同步" : statusText}</span>
        <Link className={styles.accountLink} href={user ? "/account" : "/login"} aria-label={user ? "个人中心" : "登录"}><span className={styles.accountAvatar} aria-hidden="true">{user ? (user.displayName || user.email).slice(0, 1).toLocaleUpperCase() : "访"}</span><span className={styles.accountLabel}>{user ? "个人中心" : "登录"}</span></Link>
        {!user && <Link className={styles.registerLink} href="/register">注册</Link>}
        <button className={styles.iconButton} type="button" onClick={onToggleAppearance} aria-label={`切换到${appearance === "light" ? "深色" : "浅色"}外观`} title={`切换到${appearance === "light" ? "深色" : "浅色"}外观`}>
          <span aria-hidden="true">{appearance === "light" ? "◐" : "☀"}</span>
        </button>
      </div>
    </header>
    <div className={styles.mobileSpacer} aria-hidden="true" />
    </>
  );
}

async function lookupStock(query: string, filter: MarketChoice, signal?: AbortSignal): Promise<Match[]> {
  const normalized = query.trim();
  const queryLooksUS = /^US:/i.test(normalized) || /^[A-Za-z][A-Za-z0-9.-]{0,9}$/.test(normalized);
  const request = async (endpoint: string): Promise<Match[]> => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: normalized.replace(/^US:/i, ""), multiple: true }),
      signal,
    });
    const body = await response.json();
    if (!response.ok) throw new Error(String(body.error || "股票查询失败"));
    const market = endpoint.includes("us-stock") ? "US" : "CN";
    return (Array.isArray(body) ? body : [body]).flatMap((item): Match[] => {
      const code = market === "US" ? normalizeUSSymbol(item.code) : String(item.code ?? "");
      const name = String(item.name ?? "");
      if (!(market === "US" ? isUSStockSymbol(code) : /^\d{6}$/.test(code)) || !name) return [];
      return [{ code, name, market, currency: market === "US" ? "USD" : "CNY", exchange: item.exchange }];
    });
  };
  const cn = "/api/local-stock-lookup";
  const us = "/api/us-stock-lookup";
  const endpoints = filter === "US" ? [us] : filter === "CN" ? [cn] :
    queryLooksUS ? [us] : /^\d{6}$/.test(normalized) ? [cn] : [cn, us];
  const errors: unknown[] = [];
  const results = await Promise.all(endpoints.map((url) => request(url).catch((error) => { errors.push(error); return []; })));
  if (signal?.aborted) throw signal.reason;
  const candidates = results.flat();
  if (!candidates.length) throw publicStockLookupError(errors);
  return candidates;
}
