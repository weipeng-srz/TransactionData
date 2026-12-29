CREATE TABLE `monitor_earnings` (
	`user_key` text NOT NULL,
	`market` text NOT NULL,
	`trade_date` text NOT NULL,
	`holdings_revision` integer NOT NULL,
	`calendar_revision` integer NOT NULL,
	`payload` text NOT NULL,
	PRIMARY KEY(`user_key`, `market`, `trade_date`, `holdings_revision`),
	FOREIGN KEY (`user_key`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
