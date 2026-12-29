import type { USDailyRow } from "./usStockMarket.ts";
import type { USAdjustmentEvidence } from "./usDailySupplement.ts";

// Eastmoney push2his.eastmoney.com/api/qt/stock/kline/get, klt=101,
// fqt=0 and fqt=1, decimal=3. Each response ended on 2026-12-28.
// Round availability UP past the last completed acquisition (05:21:49.760Z).
const archivedAt = "2026-12-29T05:21:50.000Z";
type Prices = readonly [open: number, close: number, high: number, low: number, volume: number];
type Observation = readonly [date: string, raw: Prices, adjusted: Prices, amount: number];
const records = new Map<string, readonly Observation[]>([
  ["107.SOXL", [
    ["2026-11-20", [42.400, 30.880, 42.570, 29.820, 543736192], [42.400, 30.880, 42.570, 29.820, 543736192], 19369431296],
    ["2026-11-23", [44.820, 43.210, 44.850, 40.680, 400320880], [44.820, 43.210, 44.850, 40.680, 400320880], 16808655104],
  ]],
  ["105.MUU", [
    ["2026-06-24", [958.700, 902.100, 959.210, 803.000, 4849067], [45.915, 43.204, 45.940, 38.458, 4849067], 4717946368],
    ["2026-06-25", [1210.000, 1182.400, 1252.800, 1051.000, 4896693], [57.951, 56.629, 60.001, 50.336, 4896693], 5694739968],
    ["2026-11-20", [12.380, 9.640, 12.540, 9.285, 72428280], [11.926, 9.287, 12.080, 8.945, 72428280], 768281360],
    ["2026-11-23", [12.755, 13.330, 13.728, 11.970, 71662340], [12.288, 12.842, 13.225, 11.531, 71662340], 911818512],
  ]],
  ["105.NBIL", [
    ["2026-07-29", [17.860, 13.350, 18.380, 12.890, 7859677], [17.860, 13.350, 18.380, 12.890, 7859677], 118163571],
    ["2026-07-30", [17.420, 20.470, 21.977, 17.180, 7904524], [17.420, 20.470, 21.977, 17.180, 7904524], 155992041],
    ["2026-08-11", [19.690, 20.710, 21.200, 19.500, 4380644], [19.690, 20.710, 21.200, 19.500, 4380644], 91980478],
    ["2026-08-12", [27.740, 34.850, 34.855, 25.670, 11337065], [27.740, 34.850, 34.855, 25.670, 11337065], 331387376],
    ["2026-11-11", [8.740, 9.370, 9.909, 8.560, 20804507], [8.740, 9.370, 9.909, 8.560, 20804507], 192326568],
    ["2026-11-12", [5.130, 6.170, 6.680, 5.010, 46478265], [5.130, 6.170, 6.680, 5.010, 46478265], 296463312],
    ["2026-11-20", [3.170, 2.290, 3.180, 2.253, 39138821], [3.170, 2.290, 3.180, 2.253, 39138821], 103733203],
    ["2026-11-23", [3.905, 3.210, 3.910, 3.110, 46245967], [3.905, 3.210, 3.910, 3.110, 46245967], 157353891],
  ]],
  ["107.MRNX", [
    ["2026-08-18", [31.370, 31.330, 32.060, 30.500, 13557], [31.370, 31.330, 32.060, 30.500, 13557], 426214],
    ["2026-08-19", [84.360, 141.640, 143.840, 82.520, 2943453], [84.360, 141.640, 143.840, 82.520, 2943453], 332623072],
    ["2026-12-16", [144.940, 145.799, 146.190, 130.419, 26286], [144.940, 145.799, 146.190, 130.419, 26286], 3677527],
    ["2026-12-17", [199.180, 172.430, 226.700, 170.987, 403087], [199.180, 172.430, 226.700, 170.987, 403087], 82178941],
  ]],
]);

function observedBar(date: string, [open, close, high, low, volume]: Prices, amount: number): USDailyRow {
  return { date, open, close, high, low, volume, amount, rawPriceDigits: "3/3/3/3" };
}

// Only supplies paired evidence to confirmsUSGap. Never splice into a chart,
// create a settlement, or infer a factor. Fresh raw evidence can veto a pair.
export function archivedUSGapEvidence(
  id: string, asOf: Date, currentRaw?: ReadonlyMap<string, USDailyRow>,
): (USAdjustmentEvidence & { archivedAt: string }) | undefined {
  const rows = records.get(id);
  if (!rows || !(asOf.getTime() >= Date.parse(archivedAt))) return;
  const raw = new Map<string, USDailyRow>(), adjusted = new Map<string, USDailyRow>();
  for (const [date, before, after, amount] of rows) {
    const bar = observedBar(date, before, amount);
    const current = currentRaw?.get(date);
    if (currentRaw && (!current || current.date !== date || current.volume !== bar.volume ||
      current.open !== bar.open || current.close !== bar.close || current.high !== bar.high || current.low !== bar.low)) continue;
    raw.set(date, bar);
    adjusted.set(date, observedBar(date, after, amount));
  }
  return raw.size ? { raw, adjusted, archivedAt } : undefined;
}
