CREATE TABLE `tool_compression_overrides` (
	`compressed_at_ms` integer,
	`compressed_by` text,
	`compressed_description` text,
	`compressed_source_hash` text,
	`enabled` integer DEFAULT true NOT NULL,
	`last_seen_description` text NOT NULL,
	`last_seen_hash` text NOT NULL,
	`last_seen_at_ms` integer NOT NULL,
	`source_id` text NOT NULL,
	`source_kind` text NOT NULL,
	`tool_name` text PRIMARY KEY NOT NULL,
	`updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tool_compression_source_idx` ON `tool_compression_overrides` (`source_kind`,`source_id`);