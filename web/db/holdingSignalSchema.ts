import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./schema.ts";

export const holdingSignalTimelines = sqliteTable("holding_signal_timelines", {
  userKey: text("user_key").primaryKey().notNull().references(() => users.id, { onDelete: "cascade" }),
  startedAt: text("started_at").notNull(),
  revision: integer("revision").notNull().default(0),
  readThrough: integer("read_through").notNull().default(0),
});

export const holdingSignalSeries = sqliteTable("holding_signal_series", {
  userKey: text("user_key").notNull().references(() => holdingSignalTimelines.userKey, { onDelete: "cascade" }),
  stockKey: text("stock_key").notNull(),
  period: text("period").notNull(),
  observedAt: text("observed_at").notNull(),
}, (table) => [primaryKey({ columns: [table.userKey, table.stockKey, table.period] })]);

export const holdingSignalRecords = sqliteTable("holding_signal_records", {
  userKey: text("user_key").notNull().references(() => holdingSignalTimelines.userKey, { onDelete: "cascade" }),
  stockKey: text("stock_key").notNull(),
  period: text("period").notNull(),
  tradeDate: text("trade_date").notNull(),
  barTime: text("bar_time").notNull(),
  timelineKey: text("timeline_key").notNull(),
  payload: text("payload").notNull(),
  changes: text("changes").notNull(),
  updatedAt: text("updated_at").notNull(),
  firstConfirmedAt: text("first_confirmed_at"),
  lastReviewedAt: text("last_reviewed_at"),
  revision: integer("revision").notNull(),
}, (table) => [
  primaryKey({ columns: [table.userKey, table.stockKey, table.period, table.tradeDate, table.barTime] }),
  uniqueIndex("holding_signal_order_idx").on(table.userKey, table.timelineKey),
  index("holding_signal_change_idx").on(table.userKey, table.revision),
  index("holding_signal_confirmation_idx").on(table.userKey, table.period, table.firstConfirmedAt),
]);

export const holdingSignalDailyCoverage = sqliteTable("holding_signal_daily_coverage", {
  userKey: text("user_key").notNull().references(() => holdingSignalTimelines.userKey, { onDelete: "cascade" }),
  stockKey: text("stock_key").notNull(),
  period: text("period").notNull(),
  tradeDate: text("trade_date").notNull(),
  observedAt: text("observed_at").notNull(),
  evaluated: text("evaluated").notNull(),
  verifiedThrough: text("verified_through").notNull(),
}, (table) => [primaryKey({ columns: [table.userKey, table.stockKey, table.period, table.tradeDate] })]);
