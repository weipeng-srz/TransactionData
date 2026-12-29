import { cnStockCodePattern, usStockSymbolPattern } from "./security.ts";

// Parse only the text slots of the server-rendered journal, without executing markup or following links.
const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function text(raw: string | undefined): string {
  if (!raw) throw new Error("Trade Intel 缺少记录字段");
  return raw.replace(/<br\s*\/?>/gi, "\n").replace(/<[^<>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (_, value: string) => {
      const key = value.toLowerCase();
      return entities[key] ?? String.fromCodePoint(key.startsWith("#x") ? parseInt(key.slice(2), 16) : Number(key.slice(1)));
    }).trim();
}

function count(html: string, label: string) {
  const cells = [...html.matchAll(/<div class="dj-count">\s*<b>(\d+)<\/b>\s*([^<>]+)<\/div>/g)];
  const matches = cells.filter(cell => cell[2].trim() === label);
  if (matches.length !== 1) throw new Error("无法核对 Trade Intel 记录数量");
  return Number(matches[0][1]);
}

function parseArticle(id: string, body: string) {
  const header = /<div class="dj-title">\s*<strong>([^<>]+)<\/strong>\s*<span>([^<>]+)<\/span>\s*<span class="dj-status">([^<>]+)<\/span>\s*<\/div>\s*<small>([^<>]+)<\/small>/.exec(body);
  if (!header) throw new Error("Trade Intel 标题或时点不完整");
  const [code, ...name] = text(header[1]).split(/\s+/);
  const market = cnStockCodePattern.test(code) ? "CN" : usStockSymbolPattern.test(code) ? "US" : null;
  const currency = /<b>观测\/成交价格：<\/b>\s*(CNY|USD)\b/.exec(body)?.[1];
  if (!market || (currency && (market === "CN" ? "CNY" : "USD") !== currency)) throw new Error("Trade Intel 市场与代码不一致");
  const action = text(header[2]);
  const category = action.split(" · ")[0];
  const clocks = text(header[4]);
  const decision = /^决策时间 (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) · 当时已知 .+ · 观测时间 .+ · 实际录入 .+（北京时间）/.exec(clocks);
  if (!decision) throw new Error("无法确认 Trade Intel 决策时点");
  const reason = text(/<b>原始判断：<\/b>([^<>]+)<\/p>/.exec(body)?.[1]);
  const trigger = text(/<b>触发条件：<\/b>([^<>]+)<br\s*\/?>/.exec(body)?.[1]);
  const invalidation = text(/<b>失效条件：<\/b>([^<>]+)<\/p>/.exec(body)?.[1]);
  const evidence = text(/<b>当时证据：<\/b>([^<>]+)<\/p>/.exec(body)?.[1]);
  const reviews = [...body.matchAll(/<div class="dj-review">([\s\S]*?)<\/div>/g)].map(([, block]) => {
    const outcome = text(/<strong>([^<>]+)<\/strong>/.exec(block)?.[1]);
    const time = text(/<small>([^<>]+)<\/small>/.exec(block)?.[1]);
    const details = [...block.matchAll(/<p>([^<>]*)<\/p>/g)].map(([, detail]) => text(detail));
    if (!details.length) throw new Error("缺少 Trade Intel 复盘正文");
    return [outcome, time, ...details].join("\n");
  });
  return {
    id: text(id), market, code, name: name.join(" "), action, reason, decisionAt: decision[1] + "T" + decision[2] + "+08:00",
    nextAction: `触发条件 · ${trigger}\n失效条件 · ${invalidation}`,
    journal: { readOnly: !(category.endsWith("建议") || category === "用户要求观察"), status: text(header[3]), clocks, evidence, reviews },
  };
}

export function tradeIntelPageRows(html: string) {
  if (!html.includes('class="decision-journal"') || !/<\/html>\s*$/i.test(html)) throw new Error("请选择完整的 Trade Intel 日志页面");
  const articles = html.split('<article class="dj-entry"').slice(1);
  if (articles.length !== count(html, "判断/成交记录") || articles.length > 2_000) throw new Error("Trade Intel 记录覆盖不完整或超限");
  const rows = articles.map(article => {
    const content = /^\s+id="([^"]+)">([\s\S]*?)<\/article>/.exec(article);
    if (!content) throw new Error("Trade Intel 原始记录不完整");
    return parseArticle(content[1], content[2]);
  });
  if (rows.reduce((sum, row) => sum + row.journal.reviews.length, 0) !== count(html, "追加复盘记录")) {
    throw new Error("Trade Intel 后续复盘覆盖不完整");
  }
  return rows;
}
