CREATE TABLE `media_origins` (
	`conversation_id` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`media_id` text NOT NULL,
	`message_id` text,
	`model` text,
	`origin` text NOT NULL,
	`parameters_json` text,
	`prompt` text,
	`provider` text,
	`run_id` text,
	FOREIGN KEY (`media_id`) REFERENCES `media`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `media_origins_media_idx` ON `media_origins` (`media_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `media_origins_origin_created_idx` ON `media_origins` (`origin`,`created_at`,`media_id`);--> statement-breakpoint
CREATE INDEX `media_origins_conversation_idx` ON `media_origins` (`conversation_id`,`created_at`,`media_id`);--> statement-breakpoint
CREATE INDEX `media_origins_model_idx` ON `media_origins` (`model`);--> statement-breakpoint
CREATE INDEX `media_origins_created_media_idx` ON `media_origins` (`created_at`,`media_id`);--> statement-breakpoint
ALTER TABLE `media` ADD `favorite` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `media_created_id_idx` ON `media` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `media_kind_created_id_idx` ON `media` (`kind`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `media_favorite_created_id_idx` ON `media` (`favorite`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `media_sha256_idx` ON `media` (`sha256`);