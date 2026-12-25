// Reviewed issuer disclosures, independent of market prices and SEC Company Facts.
// NAV snapshots retain the dates shown by each issuer. They are never close evidence.
export const fundReviewDate = "2026-12-25";
export type FundNav = { date: string; usd: number };
export type USFundProfile = {
  issuer: string;
  url: string;
  underlying: string;
  dailyMultiple?: number;
  expensePct: number;
  feeBasis: "净费率" | "总费率" | "费用率";
  feeSource?: string;
  snapshot?: FundNav;
};

const nvidia = "https://www.direxion.com/product/daily-nvda-bull-and-bear-leveraged-single-stock-etfs";
const tesla = "https://www.direxion.com/product/daily-tsla-bull-and-bear-leveraged-single-stock-etfs";
const chips = "https://www.direxion.com/product/daily-semiconductor-bull-bear-3x-etfs";
const direxion = { issuer: "Direxion", feeBasis: "净费率" } as const;
const proShares = { issuer: "ProShares", feeBasis: "净费率" } as const;
const spdr = { issuer: "State Street SPDR", feeBasis: "总费率" } as const;

export const fundObjectives: ReadonlyMap<string, USFundProfile> = new Map<string, USFundProfile>([
  ["AXTC", { issuer: "Corgi Asset Management", underlying: "AXTI · AXT, Inc.", dailyMultiple: 2, expensePct: 0.45,
    feeBasis: "费用率", url: "https://corgiam.com/axtc", snapshot: { date: "2026-12-24", usd: 2.42 } }],
  ["MSOX", { issuer: "AdvisorShares", underlying: "MSOS · 美国大麻行业 ETF", dailyMultiple: 2, expensePct: 0.97,
    feeBasis: "净费率", url: "https://advisorshares.com/etfs/MSOX/", snapshot: { date: "2026-12-22", usd: 0.48 } }],
  ["LNOK", { issuer: "Defiance ETFs", underlying: "NOK · Nokia ADR", dailyMultiple: 2, expensePct: 1.30,
    feeBasis: "总费率", url: "https://www.defianceetfs.com/lnok/", snapshot: { date: "2026-12-23", usd: 5.31 } }],
  ["MRNX", { issuer: "Defiance ETFs", underlying: "MRNA · Moderna", dailyMultiple: 2, expensePct: 1.34,
    feeBasis: "总费率", url: "https://www.defianceetfs.com/mrnx/", snapshot: { date: "2026-12-23", usd: 186.88 } }],
  ["NBIL", { issuer: "GraniteShares", underlying: "NBIS · Nebius Group", dailyMultiple: 2, expensePct: 1.45,
    feeBasis: "总费率", url: "https://graniteshares.com/etfs/nbil/",
    feeSource: "https://www.sec.gov/Archives/edgar/data/1689873/000149315226049055/form497k.htm" }],
  ["INTW", { issuer: "GraniteShares", underlying: "INTC · Intel", dailyMultiple: 2, expensePct: 1.56,
    feeBasis: "总费率", url: "https://graniteshares.com/etfs/intw/",
    feeSource: "https://www.sec.gov/Archives/edgar/data/1689873/000149315226049014/form497k.htm" }],
  ["MUU", { ...direxion, underlying: "MU · Micron", dailyMultiple: 2, expensePct: 1.01,
    url: "https://www.direxion.com/product/daily-mu-bull-and-bear-leveraged-single-stock-etfs",
    snapshot: { date: "2026-12-23", usd: 13.91 } }],
  ["NVDU", { ...direxion, underlying: "NVDA", dailyMultiple: 2, expensePct: 0.92, url: nvidia, snapshot: { date: "2026-12-23", usd: 45.98 } }],
  ["NVDD", { ...direxion, underlying: "NVDA", dailyMultiple: -1, expensePct: 1.01, url: nvidia, snapshot: { date: "2026-12-23", usd: 38.94 } }],
  ["TSLL", { ...direxion, underlying: "TSLA", dailyMultiple: 2, expensePct: 0.83, url: tesla, snapshot: { date: "2026-12-23", usd: 9.99 } }],
  ["TSLS", { ...direxion, underlying: "TSLA", dailyMultiple: -1, expensePct: 0.95, url: tesla, snapshot: { date: "2026-12-23", usd: 48.68 } }],
  ["SOXL", { ...direxion, underlying: "NYSE 半导体指数", dailyMultiple: 3, expensePct: 0.75, url: chips, snapshot: { date: "2026-12-23", usd: 40.12 } }],
  ["SOXS", { ...direxion, underlying: "NYSE 半导体指数", dailyMultiple: -3, expensePct: 1, url: chips, snapshot: { date: "2026-12-23", usd: 35.86 } }],
  ["TQQQ", { ...proShares, underlying: "纳斯达克 100 指数", dailyMultiple: 3, expensePct: 0.78,
    url: "https://www.proshares.com/our-etfs/leveraged-and-inverse/tqqq", snapshot: { date: "2026-12-24", usd: 54.50 } }],
  ["SKHU", { ...proShares, underlying: "SKHY · SK hynix ADR", dailyMultiple: 2, expensePct: 0.95,
    url: "https://www.proshares.com/our-etfs/leveraged-and-inverse/skhu", snapshot: { date: "2026-12-24", usd: 7.61 } }],
  ["SPCF", { ...proShares, underlying: "SPCX · SpaceX", dailyMultiple: 2, expensePct: 0.95,
    url: "https://www.proshares.com/our-etfs/leveraged-and-inverse/spcf", snapshot: { date: "2026-12-24", usd: 15.37 } }],
  ["SPY", { ...spdr, underlying: "标普 500 指数", expensePct: 0.0945,
    url: "https://www.ssga.com/us/en/individual/etfs/state-street-spdr-sp-500-etf-trust-spy", snapshot: { date: "2026-12-23", usd: 734.59 } }],
  ["DIA", { ...spdr, underlying: "道琼斯工业平均指数", expensePct: 0.16,
    url: "https://www.ssga.com/us/en/individual/etfs/state-street-spdr-dow-jones-industrial-average-etf-trust-dia", snapshot: { date: "2026-12-23", usd: 500.34 } }],
  ["QQQ", { issuer: "Invesco", underlying: "纳斯达克 100 指数", expensePct: 0.18, feeBasis: "总费率",
    url: "https://www.invesco.com/us/en/financial-products/etfs/invesco-qqq-trust-series-1.html" }],
]);

// Only a positive identification can suppress company data. A missing SEC record alone is insufficient.
export function isUSFund(code: string, name: string) {
  return fundObjectives.has(code) || (name !== code && /\bETF\b|\bexchange[- ]traded fund\b/i.test(name));
}

export function fundTarget(fund: USFundProfile) {
  return fund.dailyMultiple == null ? "跟踪指数" : `单日目标 ${fund.dailyMultiple}×`;
}
