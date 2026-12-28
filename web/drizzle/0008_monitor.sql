CREATE TABLE `monitor_snapshots` (
	`user_key` text NOT NULL,
	`key` text NOT NULL,
	`revision` integer NOT NULL,
	`captured_at` text NOT NULL,
	`payload` text NOT NULL,
	`pending` text,
	`delivery_id` text,
	PRIMARY KEY(`user_key`, `key`),
	FOREIGN KEY (`user_key`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `signal_notices` (
	`user_key` text NOT NULL,
	`event_id` text NOT NULL,
	`notified_at` text NOT NULL,
	PRIMARY KEY(`user_key`, `event_id`),
	FOREIGN KEY (`user_key`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `signal_receipts` (
	`user_key` text NOT NULL,
	`delivery_id` text NOT NULL,
	`digest` text NOT NULL,
	`received_at` text NOT NULL,
	PRIMARY KEY(`user_key`, `delivery_id`),
	FOREIGN KEY (`user_key`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `signal_transport_keys` (
	`user_key` text PRIMARY KEY NOT NULL,
	`secret` text NOT NULL,
	FOREIGN KEY (`user_key`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
