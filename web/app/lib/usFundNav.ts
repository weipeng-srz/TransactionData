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

// Some layouts put the ticker far from the price. If a page contains multiple
// product identities and no scoped NAV label, keep the dated snapshot instead.
function identifiesOnly(text: string, pattern: RegExp, code: string) {
  const symbols = new Set(Array.from(text.matchAll(pattern), (match) => match[1]));
  return symbols.size === 1 && symbols.has(code);
}

function latestDatedNav(text: string, pattern: RegExp, now: Date, valueFirst = false) {
  let latest: FundNav | null = null;
  let conflict = false;
  for (const match of text.matchAll(pattern)) {
    const nav = valueFirst ? verifiedNav(match[2], match[1], now) : verifiedNav(match[1], match[2], now);
    if (!nav) continue;
    if (!latest || nav.date > latest.date) {
      latest = nav;
      conflict = false;
    } else if (nav.date === latest.date && nav.usd !== latest.usd) {
      conflict = true;
    }
  }
  return conflict ? null : latest;
}

// Only dated NAV labels in the matching product section. An issuer page may list both
// long and inverse funds and separate market prices, spreads and NAV changes.
export function parseIssuerNav(code: string, html: string, now = new Date()): FundNav | null {
  const profile = fundObjectives.get(code);
  if (!profile) return null;
  const text = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>|&nbsp;|&#160;/gi, " ").replace(/\s+/g, " ").trim();
  switch (profile.issuer) {
    case "Corgi Asset Management":
      if (!identifiesOnly(text, /\bTicker ([A-Z]{1,6})\b/g, code)) return null;
      return latestDatedNav(text, /\bNAV as of ([A-Z][a-z]{2} \d{1,2}, \d{4})\s*\$\s*([\d.]+)(?: |$)/g, now);
    case "Direxion":
      return latestDatedNav(text, new RegExp("\\b" + code + " NAV \\(Net Asset Value\\)\\s*\\$\\s*([\\d.]+) As of ([A-Z][a-z]{2} \\d{1,2}, \\d{4})(?: |$)", "g"), now, true);
    case "ProShares":
      if (!identifiesOnly(text, /\bTicker ([A-Z]{1,6}) Intraday Ticker\b/g, code)) return null;
      return latestDatedNav(text, /\bPrice as of (\d{1,2}\/\d{1,2}\/\d{4}) NAV \$\s*([\d.]+)(?: |$)/g, now);
    case "Defiance ETFs":
      if (!identifiesOnly(text, /\bTicker ([A-Z]{1,6})\b/g, code)) return null;
      return latestDatedNav(text, new RegExp("Fund Details Data as of (\\d{1,2}/\\d{1,2}/\\d{4}) .{0,170}? NAV \\$\\s*([\\d.]+) .{0,180}?Ticker " + code + "\\b", "g"), now);
    case "AdvisorShares":
      if (!identifiesOnly(text, /\b([A-Z]{1,6})\.NAV\b/g, code)) return null;
      return latestDatedNav(text, /\bNAV as of (\d{1,2}\/\d{1,2}\/\d{4}) \$\s*([\d.]+)(?: |$)/g, now);
    case "State Street SPDR":
      if (!identifiesOnly(text, /\bUSD ([A-Z]{1,6}) [A-Z\d]{3,}\b/g, code)) return null;
      // SPDR inserts a definition tooltip into the NAV cell. A following
      // market price or NAV change belongs to another field.
      return latestDatedNav(text, /Fund Net Asset Value as of ([A-Z][a-z]{2} \d{1,2} \d{4}) NAV (?:NAV (?:per share|The market value [^$]{0,140}shares outstanding\.) )?\$\s*([\d.]+)(?: |$)/gi, now);
    default:
      return null;
  }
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
