// A snapshot spans all signal evidence, including records without a change revision.
// Only these server-defined columns leave D1. Never include account ids or transport keys.
const tables = [
  ["holding_signal_records", "timeline_key", "stock_key,period,trade_date,bar_time,payload,changes,updated_at,revision,first_confirmed_at,last_reviewed_at"],
  ["holding_signal_daily_coverage", "stock_key,period,trade_date", "observed_at,evaluated,verified_through"],
  ["holding_signal_series", "stock_key,period", "observed_at"],
  ["holding_signal_books", "stock_key,trade_date,slot", "revision,payload"],
  ["signal_notices", "event_id", "notified_at"],
] as const;
const pageSize = 100;
const encoder = new TextEncoder();
const metadata = `SELECT started_at,revision,read_through,
  ${tables.map(([table]) => `(SELECT count(*) FROM ${table} WHERE user_key=?1) AS ${table}`).join(",")}
  FROM (SELECT ?1 AS user_key) LEFT JOIN holding_signal_timelines USING(user_key)`;

async function digest(value: unknown) {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, "0")).join("");
}

export async function signalArchive(db: D1Database, user: string, cursor: string | null, download = false) {
  const headers = { "Cache-Control": "private, no-store", Vary: "Cookie, Authorization" };
  const failure = (status: number) => Response.json({ error: status === 409 ? "快照版本已变化，请从头读取" : "快照游标无效" }, { headers, status });
  if (cursor !== null && !/^[a-f0-9]{64}:[1-9]\d{0,8}$/.test(cursor)) return failure(400);
  const state = () => db.prepare(metadata).bind(user);
  const initial = await state().first<Record<string, number | string | null>>();
  if (!initial) throw new Error("无法读取时间线");
  const version = await digest([user, initial]);
  if (cursor && !cursor.startsWith(version + ":")) return failure(409);
  const ranges = tables.map(([table]) => Math.ceil(Number(initial[table]) / pageSize));
  const pages = ranges.reduce((sum, count) => sum + count, 0);
  const manifest = { format: "trendsight-signals-v1", version, pageSize, pages, ...initial };
  async function page(index: number) {
    let offset = index;
    const group = ranges.findIndex(count => {
      if (offset < count) return true;
      offset -= count;
      return false;
    });
    const [table, order, columns] = tables[group];
    // Signal writes advance the timeline revision in the same transaction.
    // Read-through and insert-only notification counts can change independently.
    const [check, data] = await db.batch([
      state(), db.prepare(`SELECT ${order},${columns} FROM ${table} WHERE user_key=?
        ORDER BY ${order} LIMIT ? OFFSET ?`).bind(user, pageSize, offset * pageSize),
    ]);
    if (JSON.stringify(check.results?.[0]) !== JSON.stringify(initial)
      || data.results?.length !== Math.min(pageSize, Number(initial![table]) - offset * pageSize)) return null;
    const body = { version, index, table, rows: data.results };
    return { ...body, sha256: await digest(body) };
  }
  if (!download) {
    const index = cursor ? Number(cursor.split(":")[1]) : 0;
    if (cursor && index >= pages) return failure(400);
    const data = pages ? await page(index) : null;
    if (pages && !data) return failure(409);
    return Response.json({ manifest, page: data, next: index + 1 < pages ? version + ":" + (index + 1) : null }, { headers });
  }
  let index = 0;
  const hashes: string[] = [];
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < pages) {
        const data = await page(index++);
        if (!data) {
          controller.enqueue(encoder.encode(JSON.stringify({ error: "快照版本变化，导出无效，请重试" }) + "\n"));
          controller.close();
          return;
        }
        hashes.push(data.sha256);
        controller.enqueue(encoder.encode(JSON.stringify(data) + "\n"));
        return;
      }
      const checklist = { manifest, hashes };
      controller.enqueue(encoder.encode(JSON.stringify({ ...checklist, sha256: await digest(checklist) }) + "\n"));
      controller.close();
    },
  });
  return new Response(stream, { headers: { ...headers, "Content-Type": "application/x-ndjson; charset=utf-8",
    "Content-Disposition": 'attachment; filename="trendsight-signals-' + version.slice(0,12) + '.ndjson"' } });
}
