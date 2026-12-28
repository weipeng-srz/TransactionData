import { providerOk, readProviderText } from "./boundedText.ts";
import { createRequestDeadline } from "./requestDeadline.ts";

export type DisclosureSeat = {
  reason: string;
  name: string;
  buy: number | null;
  sell: number | null;
  net: number | null;
};

export type StockDisclosures = {
  code: string;
  date: string;
  fetchedAt: string;
  // [] means the provider returned an empty report. null means it could not be verified.
  buy: DisclosureSeat[] | null;
  sell: DisclosureSeat[] | null;
  active: { rank: number; amount: number }[] | null;
};

const reports = {
  buy: "RPT_BILLBOARD_DAILYDETAILSBUY",
  sell: "RPT_BILLBOARD_DAILYDETAILSSELL",
  active: "RPT_MUTUAL_TOP10DEAL",
};

type Row = Record<string, unknown>;

function amount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readSeat(row: Row, side: "buy" | "sell"): DisclosureSeat {
  const name = row.OPERATEDEPT_NAME;
  const reason = row.EXPLANATION;
  const buy = amount(row.BUY);
  const sell = amount(row.SELL);
  if (typeof name !== "string" || !name.trim() || typeof reason !== "string" || !reason.trim()
    || (side === "buy" ? buy : sell) == null) throw new Error("龙虎榜席位字段缺失");
  // The provider can echo the sole published side as NET for a one-sided row.
  // Never match anonymous seats across lists or infer that missing amounts are zero.
  const net = buy != null && sell != null ? Math.round((buy - sell) * 100) / 100 : null;
  return { name: name.trim(), reason: reason.trim(), buy, sell, net };
}

async function reportRows(
  kind: keyof typeof reports, code: string, date: string, signal: AbortSignal | undefined, fetchImpl: typeof fetch,
): Promise<Row[]> {
  const channel = code.startsWith("6") ? "001" : "003";
  const url = new URL("https://datacenter-web.eastmoney.com/api/data/v1/get");
  const top = kind === "active";
  url.search = new URLSearchParams({
    reportName: reports[kind],
    columns: "TRADE_DATE,SECURITY_CODE," + (top ? "MUTUAL_TYPE,RANK,DEAL_AMT" : "OPERATEDEPT_NAME,EXPLANATION,BUY,SELL"),
    filter: `(TRADE_DATE='${date}')(SECURITY_CODE="${code}")` + (top ? `(MUTUAL_TYPE="${channel}")` : ""),
    pageNumber: "1", pageSize: "100", source: "WEB", client: "WEB",
    ...(!top ? { sortColumns: kind.toUpperCase(), sortTypes: "-1" } : {}),
  }).toString();
  const deadline = createRequestDeadline(signal, 5_000);
  try {
    return await deadline.run(async () => {
      const response = await fetchImpl(url, {
        signal: deadline.signal, redirect: "manual", // Never follow redirects. Workers rejects redirect: "error".
        headers: { Referer: "https://data.eastmoney.com/", Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" },
      });
      if (!providerOk(response)) throw new Error("披露源请求失败");
      const body = await readProviderText(response, 256 * 1024, deadline.signal);
      const payload = JSON.parse(body);
      if (payload?.code === 9201 && payload.result === null) return [];
      const result = payload?.result;
      if (payload?.success !== true || !Array.isArray(result?.data) || result.pages > 1 || result.count !== result.data.length
        || (top && result.data.length > 1)
        || !result.data.every((row: Row) => row?.SECURITY_CODE === code
          && (row.TRADE_DATE === date || row.TRADE_DATE === date + " 00:00:00")
          && (!top || row.MUTUAL_TYPE === channel))) throw new Error("披露记录与证券、交易日或通道不匹配");
      return result.data;
    });
  } finally {
    deadline.dispose();
  }
}

export async function fetchStockDisclosures(
  code: string, date: string, signal?: AbortSignal, fetchImpl = fetch,
): Promise<StockDisclosures> {
  const seats = (side: "buy" | "sell") => reportRows(side, code, date, signal, fetchImpl)
    .then((rows) => rows.map((row) => readSeat(row, side))).catch(() => null);
  const [buy, sell, active] = await Promise.all([
    seats("buy"),
    seats("sell"),
    reportRows("active", code, date, signal, fetchImpl).then((rows) => rows.map((row) => {
      const rank = row.RANK;
      const value = amount(row.DEAL_AMT);
      if (typeof rank !== "number" || !Number.isInteger(rank) || rank < 1 || rank > 10 || value == null) {
        throw new Error("十大活跃股字段缺失");
      }
      return { rank, amount: value };
    })).catch(() => null),
  ]);
  signal?.throwIfAborted();
  if (!buy && !sell && !active) throw new Error("披露源暂不可用");
  return { code, date, fetchedAt: new Date().toISOString(), buy, sell, active };
}
