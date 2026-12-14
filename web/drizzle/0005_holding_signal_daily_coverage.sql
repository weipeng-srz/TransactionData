CREATE TABLE `holding_signal_daily_coverage` (
	`user_key` text NOT NULL,
	`stock_key` text NOT NULL,
	`period` text NOT NULL,
	`trade_date` text NOT NULL,
	`observed_at` text NOT NULL,
	`evaluated` text NOT NULL,
	`verified_through` text NOT NULL,
	PRIMARY KEY(`user_key`, `stock_key`, `period`, `trade_date`),
	FOREIGN KEY (`user_key`) REFERENCES `holding_signal_timelines`(`user_key`) ON UPDATE no action ON DELETE cascade
);
