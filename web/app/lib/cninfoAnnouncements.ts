import { providerOk, readProviderText } from "./boundedText.ts";
import { parseCninfoAnnouncements, type HoldingAnnouncementFeed } from "./holdingAnnouncements.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { parseStockRoute } from "./security.ts";

const cninfo = "https://www.cninfo.com.cn";
const searchPage = `${cninfo}/new/commonUrl/pageOfSearch?url=disclosure/list/search`;

async function cninfoForm(path: string, fields: Record<string, string>, signal: AbortSignal, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(`${cninfo}${path}`, {
    method: "POST",
    redirect: "manual", // Workers supports manual/follow only. !ok below rejects 3xx.
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      Origin: cninfo,
      Referer: searchPage,
      "X-Requested-With": "XMLHttpRequest",
      "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)",
    },
    body: new URLSearchParams(fields),
    signal,
  });
  if (!providerOk(response)) throw new Error(`巨潮资讯网请求失败（HTTP ${response.status}）`);
  const body = await readProviderText(response, 750_000, signal);
  return JSON.parse(body);
}

function surroundingDate(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export async function fetchHoldingAnnouncements(stockKey: string, date: string, signal?: AbortSignal, fetchImpl = fetch, now = new Date()): Promise<HoldingAnnouncementFeed> {
  const stock = parseStockRoute(stockKey);
  const today = exchangeClock("CN", now).date;
  const from = surroundingDate(date, -1);
  const to = today > date ? surroundingDate(date, 1) : date;
  const unavailable: HoldingAnnouncementFeed = { state: "not-covered", from, to, truncated: false, items: [] };
  if (!stock || stock.market !== "CN" || !/^[036]/.test(stock.code)) return unavailable;
  const code = stock.code;
  const deadline = createRequestDeadline(signal, 10_000);
  try {
    return await deadline.run(async () => {
      const matches = await cninfoForm("/new/information/topSearch/query", { keyWord: code, maxNum: "5" }, deadline.signal, fetchImpl);
      if (!Array.isArray(matches)) throw new Error("公告证券查询返回格式异常");
      const match = matches.find((entry) => entry?.code === code && entry.category === "A股");
      if (!match || typeof match.orgId !== "string" || !/^[a-zA-Z0-9]{4,24}$/.test(match.orgId)) return unavailable;
      const feed = await cninfoForm("/new/hisAnnouncement/query", {
        column: code.startsWith("6") ? "sse" : "szse",
        pageNum: "1",
        pageSize: "30",
        tabName: "fulltext",
        stock: `${code},${match.orgId}`,
        seDate: `${from}~${to}`,
        sortName: "time",
        sortType: "desc",
        isHLtitle: "false",
      }, deadline.signal, fetchImpl);
      return parseCninfoAnnouncements(feed, code, from, to, now);
    });
  } finally {
    deadline.dispose();
  }
}
