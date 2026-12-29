import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { createAccountDataHandlers } from "../app/api/account-data/route.ts";
import { accountDataMaxBytes } from "../app/lib/accountData.ts";
import { createAccountStorageClient } from "../app/lib/accountStorage.ts";
import { earningsCapacityWarning, readEarningsHistory, serializeEarningsHistory } from "../app/lib/earningsStorage.ts";
import { equitySessionClose } from "../app/lib/equitySessions.ts";
import { parseHoldingsCsv } from "../app/lib/holdings.ts";
import { earningsStorageKey, recordPortfolioEarnings } from "../app/lib/portfolioEarnings.ts";

function accountService(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL("../drizzle/0003_auth.sql", import.meta.url), "utf8"));
  const db = drizzle(async (sql, params) => ({
    rows: sqlite.prepare(sql).all(...params).map(row => Object.values(row)),
  }));
  const handlers = createAccountDataHandlers({ getDatabase: async () => db, identifyUser: async () => "demo" });
  return (path, init = {}) => handlers[init.method ?? "GET"](new Request("https://example.test" + path, {
    ...init, headers: { Origin: "https://example.test", ...init.headers },
  }));
}

test("200 holdings with distinct quote and daily receipts survive two years, migration and an account reload", async t => {
  const fetcher = accountService(t);
  const account = createAccountStorageClient(fetcher);
  await account.hydrate("demo");
  const csv = "股票代码,股票名称,股数,成本\n" + Array.from({ length: 200 }, (_, i) => [600000 + i, "合成", 100, 10].join(",")).join("\n");
  const { holdings } = parseHoldingsCsv(csv, "2024-12-30T02:00:00.000Z");
  const codes = Object.keys(holdings);
  assert.equal(codes.length, 200);
  let history = { version: 1, days: [] };
  let sessions = 0;
  let revision = 1;
  for (const now = new Date("2025-01-01T07:05:00Z"); now.getUTCFullYear() <= 2026; now.setUTCDate(now.getUTCDate() + 1)) {
    const date = now.toISOString().slice(0, 10);
    if (!equitySessionClose("CN", date)) continue;
    if (++sessions % 10 === 0) {
      const item = holdings[codes[revision++]];
      item.shares += 100;
      item.updatedAt = new Date(+now - 86_400_000).toISOString();
    }
    const quotes = Object.fromEntries(codes.map((code, i) => [code, {
      code, price: 11, previousClose: 10, time: "15:00:00", source: "新浪", status: "ready",
      realtimeFetch: "ready", dailyFetch: "ready", date, verifiedCloseDate: date,
      fetchedAt: new Date(+now - (i * 6197 + sessions) % 110_000).toISOString(),
      dailyHistory: { updatedAt: new Date(+now - (i * 5023 + sessions) % 180_000).toISOString() },
    }]));
    history = recordPortfolioEarnings(history, holdings, quotes, now, revision);
    // Save an old single-key account before its first compact-format update.
    if (sessions === 120 || sessions === 192 || sessions % 100 === 0 && sessions >= 200) {
      const saved = sessions === 120 ? JSON.stringify(history) : serializeEarningsHistory(history);
      account.storage.setItem(earningsStorageKey, saved);
      await account.flushKey(earningsStorageKey);
      history = readEarningsHistory(account.getConfirmedEntry(earningsStorageKey).value);
      assert.equal(history.days.length, sessions);
    }
  }
  assert.ok(sessions > 450);
  assert.equal(history.days.length, sessions);
  assert.ok(history.days.every(day => day.closeVerified && day.priced === 200 && day.dailyTimes.length === 200));
  const originalBytes = Buffer.byteLength(JSON.stringify(history));
  const compact = serializeEarningsHistory(history);
  const compactBytes = Buffer.byteLength(compact);
  t.diagnostic(JSON.stringify({ sessions, originalBytes, compactBytes, accountDataMaxBytes }));
  assert.ok(originalBytes > accountDataMaxBytes);
  assert.ok(compactBytes < accountDataMaxBytes);
  assert.equal(JSON.parse(compact).version, 2);
  account.storage.setItem(earningsStorageKey, compact);
  await account.flushKey(earningsStorageKey);
  const reload = createAccountStorageClient(fetcher);
  await reload.hydrate("demo");
  assert.deepEqual(readEarningsHistory(reload.storage.getItem(earningsStorageKey)), history);
  assert.equal(account.getStatus().pending, 0);
});

function fixture() {
  return { version: 1, days: Array.from({ length: 32 }, (_, i) => {
    const observedAt = new Date(Date.UTC(2026, 0, i + 1, 8)).toISOString();
    const at = Date.parse(observedAt);
    return {
      date: observedAt.slice(0, 10), currency: "CNY", status: "incomplete_quotes", signature: "a|b|c",
      positions: 3, priced: 1, profit: null, openingValue: null, observedAt, quoteTime: "15:00:00",
      closeVersion: 2, priceIssue: true, holdingsRevision: 12, closeTimes: [at, at, at],
      dailyTimes: [0, at - 15, at], disputedClocks: ["15:00:00", "", ""], reviewIssues: [1],
      corrections: [{ version: 1, profit: 0.1234567890123, observedAt }],
    };
  }) };
}

test("the compact format preserves unresolved evidence, zero timestamps and corrections, and rejects malformed references", () => {
  const history = fixture();
  const packed = serializeEarningsHistory(history);
  assert.deepEqual(readEarningsHistory(packed), history);
  for (const damage of [
    data => data.signatures[0][0] = -1,
    data => data.days[0].signature = 9,
    data => data.days[0].closeTimes = -1,
    data => data.days[0].dailyTimes = "1.zz!",
    data => data.days[0].dailyTimes = "1...-1",
    data => data.days[0].dailyTimes = "1.0.0",
    data => data.days[0].positions = 2 ** 32,
    data => data.days.push(data.days[0]),
    data => data.version = 3,
  ]) {
    const data = JSON.parse(packed);
    damage(data);
    assert.throws(() => readEarningsHistory(JSON.stringify(data)), /格式异常/);
  }
});

test("oversized unique histories fail explicitly without dropping the oldest observations", () => {
  const history = fixture();
  history.days = Array.from({ length: 100 }, (_, i) => ({
    ...history.days[0], date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
    signature: String(i) + "X".repeat(22_000) + "|b|c",
  }));
  const original = JSON.stringify(history);
  assert.throws(() => serializeEarningsHistory(history), /2 MiB.*原记录已保留/);
  assert.equal(JSON.stringify(history), original);
});

test("the capacity notice uses UTF-8 bytes and starts at 80 percent of the account limit", () => {
  const prefix = "股".repeat(Math.floor(accountDataMaxBytes * 0.8 / 3));
  assert.equal(earningsCapacityWarning(null), undefined);
  assert.equal(earningsCapacityWarning(prefix), undefined);
  assert.match(earningsCapacityWarning(prefix + "股"), /80%/);
});
