CREATE TABLE `auth_machine_tokens` (
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`created_by_plugin_id` text,
	`expires_at` integer,
	`id` text PRIMARY KEY NOT NULL,
	`last_used_at` integer,
	`last_used_ip` text,
	`name` text NOT NULL,
	`revoked_at` integer,
	`scopes_json` text DEFAULT '[]' NOT NULL,
	`token_hash` text NOT NULL,
	`token_prefix` text NOT NULL,
	`user_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `auth_user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `auth_machine_tokens_token_hash_unique` ON `auth_machine_tokens` (`token_hash`);--> statement-breakpoint
CREATE INDEX `auth_machine_tokens_user_id_idx` ON `auth_machine_tokens` (`user_id`,`revoked_at`);
