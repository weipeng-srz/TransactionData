CREATE TABLE IF NOT EXISTS `holding_signal_books` (
	`user_key` text NOT NULL,
	`stock_key` text NOT NULL,
	`trade_date` text NOT NULL,
	`slot` integer NOT NULL,
	`revision` integer NOT NULL,
	`payload` text NOT NULL,
	PRIMARY KEY(`user_key`, `stock_key`, `trade_date`, `slot`),
	FOREIGN KEY (`user_key`) REFERENCES `holding_signal_timelines`(`user_key`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `market_minute_sessions` (
	`stock_key` text NOT NULL,
	`trade_date` text NOT NULL,
	`source` text NOT NULL,
	`captured_at` text NOT NULL,
	`payload` text NOT NULL,
	PRIMARY KEY(`stock_key`, `trade_date`, `source`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `scan_snapshots` (
	`key` text PRIMARY KEY NOT NULL,
	`expires` integer NOT NULL,
	`payload` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `scan_snapshots_expiry` ON `scan_snapshots` (`expires`);