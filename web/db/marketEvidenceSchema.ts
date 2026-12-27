import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { holdingSignalTimelines } from "./holdingSignalSchema.ts";

export const marketMinuteSessions = sqliteTable("market_minute_sessions", {
  stockKey: text("stock_key").notNull(),
  tradeDate: text("trade_date").notNull(),
  source: text("source").notNull(),
  capturedAt: text("captured_at").notNull(),
  payload: text("payload").notNull(),
}, table => [primaryKey({ columns: [table.stockKey, table.tradeDate, table.source] })]);

export const holdingSignalBooks = sqliteTable("holding_signal_books", {
  userKey: text("user_key").notNull().references(() => holdingSignalTimelines.userKey, { onDelete: "cascade" }),
  stockKey: text("stock_key").notNull(),
  tradeDate: text("trade_date").notNull(),
  slot: integer("slot").notNull(),
  revision: integer("revision").notNull(),
  payload: text("payload").notNull(),
}, table => [primaryKey({ columns: [table.userKey, table.stockKey, table.tradeDate, table.slot] })]);

export const scanSnapshots = sqliteTable("scan_snapshots", {
  key: text("key").primaryKey().notNull(),
  expires: integer("expires").notNull(),
  payload: text("payload").notNull(),
}, table => [index("scan_snapshots_expiry").on(table.expires)]);
