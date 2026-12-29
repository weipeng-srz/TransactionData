import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { users } from "./schema.ts";

const owner = () => text("user_key").notNull().references(() => users.id, { onDelete: "cascade" });

export const signalReceipts = sqliteTable("signal_receipts", {
  userKey: owner(),
  deliveryId: text("delivery_id").notNull(),
  digest: text("digest").notNull(),
  receivedAt: text("received_at").notNull(),
}, table => [primaryKey({ columns: [table.userKey, table.deliveryId] })]);

export const transportKeys = sqliteTable("signal_transport_keys", {
  userKey: owner().primaryKey(),
  secret: text("secret").notNull(),
});

// A series cannot replace an unacknowledged observation. A candidate batch has
// a separate key and never enters the signal outbox.
export const monitorSnapshots = sqliteTable("monitor_snapshots", {
  userKey: owner(),
  key: text("key").notNull(),
  revision: integer("revision").notNull(),
  capturedAt: text("captured_at").notNull(),
  payload: text("payload").notNull(),
  pending: text("pending"),
  deliveryId: text("delivery_id"),
}, table => [primaryKey({ columns: [table.userKey, table.key] })]);

export const signalNotices = sqliteTable("signal_notices", {
  userKey: owner(),
  eventId: text("event_id").notNull(),
  notifiedAt: text("notified_at").notNull(),
}, table => [primaryKey({ columns: [table.userKey, table.eventId] })]);

// One close observation per book revision. A later import must never change
// the signature or the amount that was observed for an earlier position book.
export const monitorEarnings = sqliteTable("monitor_earnings", {
  userKey: owner(),
  market: text("market").notNull(),
  tradeDate: text("trade_date").notNull(),
  holdingsRevision: integer("holdings_revision").notNull(),
  calendarRevision: integer("calendar_revision").notNull(),
  payload: text("payload").notNull(),
}, table => [primaryKey({ columns: [table.userKey, table.market, table.tradeDate, table.holdingsRevision] })]);
