import { equitySessionClose } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { fundObjectives, type FundNav } from "./usFundProfiles.ts";

const maxPageBytes = 2 * 1024 * 1024;

function navDate(value: string) {
  const [month, day, year] = value.replace(",", "").split(/[ /]/);
  const index = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ").indexOf(month);
  return [year, String(index < 0 ? month : index + 1).padStart(2, "0"), day.padStart(2, "0")].join("-");
}

// Only dated NAV labels in the matching product section. An issuer page may list both
// long and inverse funds and separate market prices, spreads and NAV changes.
export function parseIssuerNav(code: string, html: string, now = new Date()): FundNav | null {
  const profile = fundObjectives.get(code);
  if (!profile) return null;
  const text = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>|&nbsp;|&#160;/gi, " ").replace(/\s+/g, " ").trim();
  let fields: RegExpMatchArray | null;
  switch (profile.issuer) {
    case "Corgi Asset Management":
      if (!text.includes("Ticker " + code + " ")) return null;
      fields = text.match(/\bNAV as of ([A-Z][a-z]{2} \d{1,2}, \d{4})\s*\$\s*([\d.]+)(?: |$)/);
      break;
    case "Direxion": {
      const section = text.match(new RegExp("\\b" + code + " NAV \\(Net Asset Value\\)\\s*\\$\\s*([\\d.]+) As of ([A-Z][a-z]{2} \\d{1,2}, \\d{4})(?: |$)"));
      return section ? verifiedNav(section[2], section[1], now) : null;
    }
    case "ProShares":
      if (!text.includes("Ticker " + code + " Intraday Ticker")) return null;
      fields = text.match(/\bPrice as of (\d{1,2}\/\d{1,2}\/\d{4}) NAV \$\s*([\d.]+)(?: |$)/);
      break;
    case "Defiance ETFs":
      fields = text.match(new RegExp("Fund Details Data as of (\\d{1,2}/\\d{1,2}/\\d{4}) .{0,170}? NAV \\$\\s*([\\d.]+) .{0,180}?Ticker " + code + "\\b"));
      break;
    case "AdvisorShares":
      if (!text.includes(code + ".NAV")) return null;
      fields = text.match(/\bNAV as of (\d{1,2}\/\d{1,2}\/\d{4}) \$\s*([\d.]+)(?: |$)/);
      break;
    case "State Street SPDR":
      if (!text.includes("USD " + code + " ")) return null;
      fields = text.match(/Fund Net Asset Value as of ([A-Z][a-z]{2} \d{1,2} \d{4}) NAV [^$]{0,170}\$\s*([\d.]+)(?: |$)/);
      break;
    default:
      return null;
  }
  return fields ? verifiedNav(fields[1], fields[2], now) : null;
}

function verifiedNav(day: string, value: string, now: Date) {
  const date = navDate(day);
  const usd = Number(value);
  const close = equitySessionClose("US", date);
  const clock = exchangeClock("US", now);
  if (!close || date > clock.date || (date === clock.date && clock.time < close)
    || !Number.isFinite(usd) || usd <= 0) return null;
  return { date, usd };
}

export async function fetchIssuerNav(code: string, signal?: AbortSignal) {
  const profile = fundObjectives.get(code);
  if (!profile?.snapshot) return null;
  const deadline = createRequestDeadline(signal, 2_500);
  try {
    return await deadline.run(async () => {
      const response = await fetch(profile.url, { signal: deadline.signal, redirect: "manual", headers: { Accept: "text/html" } });
      if (!response.ok || !response.body || Number(response.headers.get("Content-Length")) > maxPageBytes) {
        await response.body?.cancel();
        return null;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      let size = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxPageBytes) { await reader.cancel(); return null; }
        text += decoder.decode(value, { stream: true });
      }
      const nav = parseIssuerNav(code, text + decoder.decode());
      return nav && nav.date >= profile.snapshot!.date ? nav : null;
    });
  } catch {
    signal?.throwIfAborted();
    return null;
  } finally {
    deadline.dispose();
  }
}
