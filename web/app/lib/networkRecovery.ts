/** Browser transport errors are shared across sources. Keep HTTP, validation
 * and timeout failures separate so a retry cannot hide a data problem. */
export function isNetworkFailure(message?: string | null) {
  return !!message && /failed to fetch|networkerror|network request failed|load failed|offline|internet connection appears to be offline|网络连接中断/i.test(message);
}

export function sourceFailure(message: string) {
  const network = isNetworkFailure(message);
  return { phase: "error" as const, network, detail: network ? "待手动重试" : message };
}

type Reading = { phase: string; network?: boolean; cachedAt?: string };

export function stockRecoveryPlan(market: Reading, financial: Reading, news: Reading, offline: boolean) {
  const names = ["日 K", "基本面", "新闻"];
  const readings = [market, financial, news];
  const failed = readings.some(item => item.phase === "error");
  const disconnected = readings.some(item => item.network);
  // On a normal source-specific retry preserve already readable branches.
  // Following a network outage, refresh the read-only fallbacks as well.
  const recover = disconnected || (!failed && readings.some(item => item.cachedAt));
  const pending = readings.flatMap((item, i) =>
    item.phase === "error" || (recover && item.cachedAt) ? [names[i]] : []);
  const reason = offline ? "当前处于离线状态。" : disconnected ? "上次网络请求未完成。" : "";
  return {
    mode: recover ? "recover" as const : "retry" as const,
    message: recover && pending.length ? `${reason}${pending.join("、")}需手动重试，实时行情自动重试。` : "",
  };
}
