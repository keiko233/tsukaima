CREATE TABLE `memory_vfs_chunks` (
	`chunk_index` integer NOT NULL,
	`chunk_text` text NOT NULL,
	`content_sha256` text NOT NULL,
	`embedding_blob` blob,
	`embedding_dim` integer,
	`embedding_model` text,
	`heading_path` text DEFAULT '' NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `memory_vfs_nodes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_vfs_chunks_node_idx` ON `memory_vfs_chunks` (`node_id`,`chunk_index`);--> statement-breakpoint
CREATE INDEX `memory_vfs_chunks_sha_idx` ON `memory_vfs_chunks` (`node_id`,`content_sha256`);--> statement-breakpoint
ALTER TABLE `memory_vfs_nodes` ADD `source_episode_ids_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `memory_vfs_nodes` ADD `superseded_by_id` text;--> statement-breakpoint
ALTER TABLE `memory_vfs_nodes` ADD `valid_from` text;--> statement-breakpoint
ALTER TABLE `memory_vfs_nodes` ADD `valid_until` text;--> statement-breakpoint
CREATE INDEX `memory_vfs_temporal_validity_idx` ON `memory_vfs_nodes` (`status`,`valid_until`);