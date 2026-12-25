import { equitySessionClose } from "./equitySessions.ts";
import type { GlobalIndexDefinition } from "./globalIndexes.ts";

// Dates and exceptions are local to the cash venue. Regular hours come from
// GLOBAL_INDEXES. Settlement-only days and closing auctions are not sessions.
type Calendar = {
  holidays: Record<string, string[]>;
  exceptions?: Record<string, { open?: string; close?: string }>;
};

const calendars: Record<string, Calendar> = {
  // https://www.tsx.com/en/trading/calendars-and-trading-hours/calendar
  tsx: {
    holidays: {
      "2026": ["01-01", "02-16", "04-03", "05-18", "07-01", "08-03", "09-07", "10-12", "12-25", "12-28"],
      "2027": ["01-01", "02-15", "03-26", "05-24", "07-01", "08-02", "09-06", "10-11", "12-27", "12-28"],
    },
    exceptions: { "2026-12-24": { close: "13:00" }, "2027-12-24": { close: "13:00" } },
  },
  // B3, listed equities. 2027 calendar OC 057/2026-VNC.
  // https://www.b3.com.br/pt_br/noticias/calendario-de-negociacao-da-b3-confira-o-funcionamento-da-bolsa-em-2026.htm
  bovespa: {
    holidays: {
      "2026": ["01-01", "02-16", "02-17", "04-03", "04-21", "05-01", "06-04", "09-07", "10-12", "11-02", "11-20", "12-24", "12-25", "12-31"],
      "2027": ["01-01", "02-08", "02-09", "03-26", "04-21", "05-27", "09-07", "10-12", "11-02", "11-15", "12-24", "12-31"],
    },
    exceptions: { "2026-02-18": { open: "13:00" }, "2027-02-10": { open: "13:00" } },
  },
  // https://www.londonstockexchange.com/en/resources/markets-products/business-days
  ftse: {
    holidays: {
      "2026": ["01-01", "04-03", "04-06", "05-04", "05-25", "08-31", "12-25", "12-28"],
      "2027": ["01-01", "03-26", "03-29", "05-03", "05-31", "08-30", "12-27", "12-28"],
    },
    exceptions: {
      "2026-12-24": { close: "12:30" }, "2026-12-31": { close: "12:30" },
      "2027-12-24": { close: "12:30" }, "2027-12-31": { close: "12:30" },
    },
  },
  // https://cashmarket.deutsche-boerse.com/cash-en/trading/trading-calendar-and-trading-hours
  dax: {
    holidays: {
      "2026": ["01-01", "04-03", "04-06", "05-01", "12-24", "12-25", "12-31"],
      "2027": ["01-01", "03-26", "03-29", "12-24", "12-31"],
    },
    exceptions: { "2026-12-30": { close: "14:00" } },
  },
  // https://www.euronext.com/en/trading/trading-hours-holidays
  cac: {
    holidays: {
      "2026": ["01-01", "04-03", "04-06", "05-01", "12-25"],
      "2027": ["01-01", "03-26", "03-29"],
    },
    exceptions: {
      "2026-12-24": { close: "13:55" }, "2026-12-31": { close: "13:55" },
      // Published half-days. Recheck the cutoffs with the year-end appendix.
      "2027-12-24": { close: "13:55" }, "2027-12-31": { close: "13:55" },
    },
  },
  // Indian cash-market calendar, including the Maharashtra election closure.
  // https://archives.nseindia.com/content/circulars/CMTR71775.pdf
  // https://nsearchives.nseindia.in/content/circulars/CMTR78111.pdf
  sensex: {
    holidays: {
      "2026": ["01-15", "01-26", "03-03", "03-26", "03-31", "04-03", "04-14", "05-01", "05-28", "06-26", "09-14", "10-02", "10-20", "11-10", "11-24", "12-25"],
      "2027": ["01-26", "03-10", "03-22", "03-26", "04-14", "04-15", "04-19", "05-17", "06-16", "10-29"],
    },
    // Special Sunday sessions. NSE/CMTR/72349 and NSE/CMTR/76941.
    exceptions: { "2026-02-01": { open: "09:15" }, "2026-11-08": { open: "14:20" } },
  },
  // SEHK/CT/075/2025 and SEHK/CT/077/2026. Half-days have no lunch break.
  hsi: {
    holidays: {
      "2026": ["01-01", "02-17", "02-18", "02-19", "04-03", "04-06", "04-07", "05-01", "05-25", "06-19", "07-01", "10-01", "10-19", "12-25"],
      "2027": ["01-01", "02-08", "02-09", "03-26", "03-29", "04-05", "05-13", "06-09", "07-01", "09-16", "10-01", "10-08", "12-27"],
    },
    exceptions: {
      "2026-02-16": { close: "12:00" }, "2026-12-24": { close: "12:00" }, "2026-12-31": { close: "12:00" },
      "2027-02-05": { close: "12:00" }, "2027-12-24": { close: "12:00" }, "2027-12-31": { close: "12:00" },
    },
  },
  // https://www.jpx.co.jp/english/corporate/about-jpx/calendar/index.html
  nikkei: {
    holidays: {
      "2026": ["01-01", "01-02", "01-12", "02-11", "02-23", "03-20", "04-29", "05-04", "05-05", "05-06", "07-20", "08-11", "09-21", "09-22", "09-23", "10-12", "11-03", "11-23", "12-31"],
      "2027": ["01-01", "01-11", "02-11", "02-23", "03-22", "04-29", "05-03", "05-04", "05-05", "07-19", "08-11", "09-20", "09-23", "10-11", "11-03", "11-23", "12-31"],
    },
  },
  // https://global.krx.co.kr/contents/GLB/06/0602/0602010201/GLB0602010201T1.jsp
  kospi: {
    holidays: {
      "2026": ["01-01", "02-16", "02-17", "02-18", "03-02", "05-01", "05-05", "05-25", "06-03", "07-17", "08-17", "09-24", "09-25", "10-05", "10-09", "12-25", "12-31"],
      "2027": ["01-01", "02-08", "02-09", "03-01", "05-03", "05-05", "05-13", "07-19", "08-16", "09-14", "09-15", "09-16", "10-04", "10-11", "12-27", "12-31"],
    },
    exceptions: {
      "2026-01-02": { open: "10:00" }, "2026-11-19": { open: "10:00", close: "16:30" },
      "2027-01-04": { open: "10:00" },
    },
  },
  // https://www.sgx.com/securities/trading
  // https://www.mom.gov.sg/employment-practices/public-holidays
  sti: {
    holidays: {
      "2026": ["01-01", "02-17", "02-18", "04-03", "05-01", "05-27", "06-01", "08-10", "11-09", "12-25"],
      "2027": ["01-01", "02-08", "03-10", "03-26", "05-17", "05-20", "08-09", "10-28"],
    },
    exceptions: {
      "2026-02-16": { close: "12:00" }, "2026-12-24": { close: "12:00" }, "2026-12-31": { close: "12:00" },
      "2027-02-05": { close: "12:00" }, "2027-12-24": { close: "12:00" }, "2027-12-31": { close: "12:00" },
    },
  },
  // https://www.asx.com.au/markets/market-resources/trading-hours-calendar/cash-market-trading-hours/trading-calendar
  asx: {
    holidays: {
      "2026": ["01-01", "01-26", "04-03", "04-06", "06-08", "12-25", "12-28"],
      "2027": ["01-01", "01-26", "03-26", "03-29", "06-14", "12-27", "12-28"],
    },
    exceptions: {
      "2026-12-24": { close: "14:10" }, "2026-12-31": { close: "14:10" },
      "2027-12-24": { close: "14:10" }, "2027-12-31": { close: "14:10" },
    },
  },
};

export function indexSession(definition: GlobalIndexDefinition, date: string) {
  const weekday = new Date(date + "T00:00:00Z").getUTCDay();
  const calendar = calendars[definition.id];
  const exception = calendar?.exceptions?.[date];
  if ((weekday === 0 || weekday === 6) && !exception) return "周末休市";
  if (definition.region === "A股") {
    const close = equitySessionClose("CN", date);
    if (close === undefined) return "日历待核验";
    return close ? { ...definition.session, close: close.slice(0, 5) } : "节假日休市";
  }
  const holidays = calendar?.holidays[date.slice(0, 4)];
  if (!holidays) return "日历待核验";
  if (holidays.includes(date.slice(5))) return "节假日休市";
  // B3's continuous cash session shortens during US daylight saving time by circular.
  if (definition.id === "bovespa" && date >= "2026-03-09" && date < "2026-11-03") {
    return { ...definition.session, close: "16:55" };
  }
  return exception ? { ...definition.session, ...exception } : definition.session;
}
