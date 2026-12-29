import {
  createReviewEntry, emptyJournal, mergeJournal, validateReviewEntry, type JournalState, type ReviewEntry,
} from "./tradingJournal.ts";
import { tradeIntelPageRows } from "./tradeIntelPage.ts";

export const tradeIntelFileBytes = 2 * 1024 * 1024;
const maxObservations = 2_000;
const beijingDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });
const idPrefix = "trade-intel:";
type Row = Record<string, unknown>;
type TradeIntelItem = ReviewEntry & { journal?: ReturnType<typeof tradeIntelPageRows>[number]["journal"] };

function record(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function field(row: Row, ...keys: string[]) {
  const values = keys.map(key => row[key]).filter(value => value != null);
  if (values.some(value => typeof value !== "string")) throw new Error(`${keys[0]} 需要文本`);
  const unique = new Set((values as string[]).map(value => value.trim()).filter(Boolean));
  if (unique.size > 1) throw new Error(`${keys[0]} 有多份不同的值`);
  return [...unique][0] ?? "";
}

function observation(value: unknown): TradeIntelItem {
  if (!record(value)) throw new Error("需要一条观察记录");
  const kind = field(value, "kind", "type").toLowerCase();
  if (kind && !["observation", "observe", "watch", "观察"].includes(kind)) throw new Error("仅支持观察日志");
  const id = Number.isSafeInteger(value.id) ? String(value.id) : field(value, "id");
  if (id.length > 180 || /[\p{Cc}]/u.test(id)) throw new Error("来源 ID 无效");
  const code = field(value, "code", "symbol", "ticker").toUpperCase();
  const market = field(value, "market").toUpperCase();
  if (!code || (market !== "CN" && market !== "US")) throw new Error("需要 CN 或 US 市场及证券代码");
  const name = field(value, "name");
  if (name.length > 200) throw new Error("证券名称过长");
  const thesis = field(value, "reason", "thesis", "rationale");
  if (!thesis) throw new Error("缺少观察理由");
  const at = field(value, "decisionAt", "observedAt", "observed_at");
  let date = field(value, "date");
  if (at) {
    const instant = new Date(at);
    const day = new Date(at.slice(0, 10) + "T00:00:00Z");
    if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(at)
      || !Number.isFinite(+instant) || !Number.isFinite(+day) || day.toISOString().slice(0, 10) !== at.slice(0, 10)) {
      throw new Error("观察时刻须为含时区的有效 ISO 时间");
    }
    const observedDay = beijingDate.format(instant);
    if (date && date !== observedDay) throw new Error("观察日期与北京时间不符");
    date = observedDay;
  }

  // Construct a fresh observation. Never copy a source record, fill, quote, or verdict into the journal.
  const entry: TradeIntelItem = createReviewEntry(date, { market, code, name });
  const action = field(value, "action", "decision");
  if (action.length > 100) throw new Error("决策描述过长");
  if (id) entry.id = idPrefix + id;
  entry.kind = "observation";
  entry.operation = "observe";
  entry.title = field(value, "title") || `${name || code} · ${action || "观察"}`;
  entry.setup = ["Trade Intel", action, at].filter(Boolean).join(" · ");
  entry.thesis = thesis;
  entry.nextAction = field(value, "nextAction", "next_action");
  entry.reviewDate = field(value, "reviewDate", "review_date");
  entry.tags = ["Trade Intel"];
  if (value.journal !== undefined) {
    const journal = value.journal;
    if (!record(journal) || typeof journal.readOnly !== "boolean" || !Array.isArray(journal.reviews)
      || journal.reviews.some(result => typeof result !== "string")) throw new Error("观察日志的复盘格式无效");
    entry.journal = {
      readOnly: journal.readOnly, status: field(journal, "status"), clocks: field(journal, "clocks"),
      evidence: field(journal, "evidence"), reviews: journal.reviews,
    };
  }
  const errors = validateReviewEntry(entry);
  if (errors.length) throw new Error(errors.join("，"));
  return entry;
}

function readRows(content: string): unknown[] {
  if (content.startsWith("<")) return tradeIntelPageRows(content);
  let data: unknown;
  try { data = JSON.parse(content); }
  catch {
    const lines = content.split(/\r?\n/).filter(line => line.trim());
    if (lines.length > maxObservations) throw new Error("单次最多读取 2,000 条观察");
    return lines.map((line, index) => {
      try { return JSON.parse(line); }
      catch { throw new Error(`无法解析 JSON 或第 ${index + 1} 条 JSONL 记录`); }
    });
  }
  if (Array.isArray(data)) return data;
  if (record(data) && "observations" in data) {
    if (data.version !== undefined && data.version !== 1) throw new Error("不支持此观察文件版本");
    if (!Array.isArray(data.observations)) throw new Error("observations 应为数组");
    return data.observations;
  }
  return [data];
}

export function parseTradeIntel(content: string) {
  if (new TextEncoder().encode(content).byteLength > tradeIntelFileBytes) throw new Error("文件不能超过 2 MiB");
  const rows = readRows(content.trim());
  if (!rows.length || rows.length > maxObservations) throw new Error("请选择包含 1 至 2,000 条观察的文件");
  return rows.map((row, index) => {
    try { return observation(row); }
    catch (reason) { throw new Error(`第 ${index + 1} 条 · ${reason instanceof Error ? reason.message : "观察格式无效"}`); }
  });
}

function contentKey(entry: ReviewEntry) {
  // Ignore generated times, completion, later notes and follow-ups. Preserve distinct intraday observations.
  return JSON.stringify([entry.kind, entry.market, entry.code, entry.name, entry.date, entry.title, entry.setup,
    entry.thesis, entry.nextAction, entry.reviewDate]);
}

export function previewTradeIntel(observations: TradeIntelItem[], base: JournalState, userId: string) {
  const stored = new Map(base.entries.map(entry => [entry.id, entry]));
  const seen = new Set(base.entries.filter(entry => entry.kind === "observation").map(contentKey));
  const keys = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const entry of observations) {
    const key = contentKey(entry);
    const existing = stored.get(entry.id);
    if ((existing && contentKey(existing) !== key) || (keys.has(entry.id) && keys.get(entry.id) !== key)) {
      conflicts.add(entry.id);
    }
    keys.set(entry.id, key);
  }
  const rows = observations.map((entry, index) => {
    const key = contentKey(entry);
    const status = entry.journal?.readOnly ? "readOnly" : conflicts.has(entry.id) ? "conflict" : seen.has(key) ? "duplicate" : "new";
    if (status === "new") seen.add(key);
    return { entry, index, status } as const;
  });
  return { rows, base, userId };
}

export type TradeIntelPreview = ReturnType<typeof previewTradeIntel>;

export function appendTradeIntel(
  preview: TradeIntelPreview, selected: ReadonlySet<number>, latest: JournalState, userId: string | null,
) {
  if (!userId || userId !== preview.userId) throw new Error("账户已变化，请重新选择观察日志。");
  const additions = preview.rows.filter(row => row.status === "new" && !row.entry.journal?.readOnly && selected.has(row.index))
    .map(row => {
      const draft = { ...row.entry };
      delete draft.journal;
      return draft;
    });
  if (!additions.length || additions.length !== selected.size || additions.some(entry =>
    entry.kind !== "observation" || entry.operation !== "observe" || entry.status !== "draft"
    || entry.entryPrice != null || entry.exitPrice != null || entry.quantity != null || entry.fees != null)) {
    throw new Error("仅能新增预览中可选的观察草稿。");
  }
  const merged = mergeJournal(preview.base, { ...emptyJournal(), entries: additions });
  if (merged.overLimit) throw new Error("合并后超过复盘 2 MiB 保存上限，请减少勾选数量。");
  if (merged.addedEntries !== additions.length) throw new Error("观察日志有重复，请重新核对。");
  const current = JSON.stringify(latest);
  // A lost acknowledgement is safe to retry only when the entire pending value matches.
  if (current === JSON.stringify(merged.state)) return latest;
  if (current !== JSON.stringify(preview.base)) throw new Error("复盘已更新，请重新核对预览后再确认。");
  return merged.state;
}
