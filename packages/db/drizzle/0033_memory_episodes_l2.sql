CREATE TABLE `memory_episodes` (
	`archived_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`char_count` integer NOT NULL,
	`content_sha256` text NOT NULL,
	`content_text` text NOT NULL,
	`conversation_id` text NOT NULL,
	`harness_log_id` text,
	`id` text PRIMARY KEY NOT NULL,
	`metadata_json` text DEFAULT '{}' NOT NULL,
	`occurred_at` text NOT NULL,
	`owner_id` text NOT NULL,
	`revoked_at` text,
	`role_summary` text NOT NULL,
	`scope` text NOT NULL,
	`seq_end` integer NOT NULL,
	`seq_start` integer NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`subject_user_id` text,
	`surface` text NOT NULL,
	`tool_name` text,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`subject_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_episodes_log_seq_unique` ON `memory_episodes` (`harness_log_id`,`seq_start`,`seq_end`) WHERE "memory_episodes"."harness_log_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `memory_episodes_scope_status_idx` ON `memory_episodes` (`scope`,`owner_id`,`status`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `memory_episodes_conv_seq_idx` ON `memory_episodes` (`conversation_id`,`seq_start`);
--> statement-breakpoint
CREATE VIRTUAL TABLE `memory_episodes_fts_trigram` USING fts5(
	`role_summary`,
	`tool_name`,
	`content_text`,
	content='memory_episodes',
	content_rowid='rowid',
	tokenize='trigram'
);
--> statement-breakpoint
CREATE VIRTUAL TABLE `memory_episodes_fts_porter` USING fts5(
	`role_summary`,
	`tool_name`,
	`content_text`,
	content='memory_episodes',
	content_rowid='rowid',
	tokenize='porter unicode61'
);
--> statement-breakpoint
CREATE TRIGGER `memory_episodes_fts_ai` AFTER INSERT ON `memory_episodes` WHEN new.status = 'active' BEGIN
	INSERT INTO `memory_episodes_fts_trigram`(`rowid`, `role_summary`, `tool_name`, `content_text`)
	VALUES (new.rowid, new.role_summary, COALESCE(new.tool_name, ''), new.content_text);
	INSERT INTO `memory_episodes_fts_porter`(`rowid`, `role_summary`, `tool_name`, `content_text`)
	VALUES (new.rowid, new.role_summary, COALESCE(new.tool_name, ''), new.content_text);
END;
--> statement-breakpoint
CREATE TRIGGER `memory_episodes_fts_ad` AFTER DELETE ON `memory_episodes` WHEN old.status = 'active' BEGIN
	INSERT INTO `memory_episodes_fts_trigram`(`memory_episodes_fts_trigram`, `rowid`, `role_summary`, `tool_name`, `content_text`)
	VALUES ('delete', old.rowid, old.role_summary, COALESCE(old.tool_name, ''), old.content_text);
	INSERT INTO `memory_episodes_fts_porter`(`memory_episodes_fts_porter`, `rowid`, `role_summary`, `tool_name`, `content_text`)
	VALUES ('delete', old.rowid, old.role_summary, COALESCE(old.tool_name, ''), old.content_text);
END;
--> statement-breakpoint
CREATE TRIGGER `memory_episodes_fts_au_del` AFTER UPDATE ON `memory_episodes` WHEN old.status = 'active' BEGIN
	INSERT INTO `memory_episodes_fts_trigram`(`memory_episodes_fts_trigram`, `rowid`, `role_summary`, `tool_name`, `content_text`)
	VALUES ('delete', old.rowid, old.role_summary, COALESCE(old.tool_name, ''), old.content_text);
	INSERT INTO `memory_episodes_fts_porter`(`memory_episodes_fts_porter`, `rowid`, `role_summary`, `tool_name`, `content_text`)
	VALUES ('delete', old.rowid, old.role_summary, COALESCE(old.tool_name, ''), old.content_text);
END;
--> statement-breakpoint
CREATE TRIGGER `memory_episodes_fts_au_ins` AFTER UPDATE ON `memory_episodes` WHEN new.status = 'active' BEGIN
	INSERT INTO `memory_episodes_fts_trigram`(`rowid`, `role_summary`, `tool_name`, `content_text`)
	VALUES (new.rowid, new.role_summary, COALESCE(new.tool_name, ''), new.content_text);
	INSERT INTO `memory_episodes_fts_porter`(`rowid`, `role_summary`, `tool_name`, `content_text`)
	VALUES (new.rowid, new.role_summary, COALESCE(new.tool_name, ''), new.content_text);
END;
