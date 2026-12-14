CREATE TABLE `holding_signal_records` (
	`user_key` text NOT NULL,
	`stock_key` text NOT NULL,
	`period` text NOT NULL,
	`trade_date` text NOT NULL,
	`bar_time` text NOT NULL,
	`timeline_key` text NOT NULL,
	`payload` text NOT NULL,
	`changes` text NOT NULL,
	`updated_at` text NOT NULL,
	`revision` integer NOT NULL,
	PRIMARY KEY(`user_key`, `stock_key`, `period`, `trade_date`, `bar_time`),
	FOREIGN KEY (`user_key`) REFERENCES `holding_signal_timelines`(`user_key`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `holding_signal_order_idx` ON `holding_signal_records` (`user_key`,`timeline_key`);--> statement-breakpoint
CREATE INDEX `holding_signal_change_idx` ON `holding_signal_records` (`user_key`,`revision`);--> statement-breakpoint
CREATE TABLE `holding_signal_series` (
	`user_key` text NOT NULL,
	`stock_key` text NOT NULL,
	`period` text NOT NULL,
	`observed_at` text NOT NULL,
	PRIMARY KEY(`user_key`, `stock_key`, `period`),
	FOREIGN KEY (`user_key`) REFERENCES `holding_signal_timelines`(`user_key`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `holding_signal_timelines` (
	`user_key` text PRIMARY KEY NOT NULL,
	`started_at` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`read_through` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`user_key`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
