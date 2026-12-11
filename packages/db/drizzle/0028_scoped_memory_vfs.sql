CREATE TABLE `memory_vfs_nodes` (
	`confidence` real DEFAULT 1 NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`created_by` text NOT NULL,
	`expires_at` text,
	`headings_json` text DEFAULT '[]' NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`importance` real DEFAULT 0.5 NOT NULL,
	`kind` text DEFAULT 'fact' NOT NULL,
	`legacy_memory_id` text,
	`markdown_body` text NOT NULL,
	`owner_id` text NOT NULL,
	`pinned` integer DEFAULT 0 NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`revoked_at` text,
	`scope` text NOT NULL,
	`source_conversation_id` text,
	`status` text DEFAULT 'active' NOT NULL,
	`summary` text NOT NULL,
	`title` text NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`vfs_path` text NOT NULL,
	`visibility` text DEFAULT 'private' NOT NULL,
	FOREIGN KEY (`legacy_memory_id`) REFERENCES `memories`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`source_conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_vfs_mount_path_unique` ON `memory_vfs_nodes` (`scope`,`owner_id`,`vfs_path`);--> statement-breakpoint
CREATE UNIQUE INDEX `memory_vfs_legacy_memory_unique` ON `memory_vfs_nodes` (`legacy_memory_id`) WHERE "memory_vfs_nodes"."legacy_memory_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `memory_vfs_mount_status_idx` ON `memory_vfs_nodes` (`scope`,`owner_id`,`status`,`pinned`,`updated_at`);--> statement-breakpoint
CREATE INDEX `memory_vfs_status_expiry_idx` ON `memory_vfs_nodes` (`status`,`expires_at`);--> statement-breakpoint
CREATE TABLE `memory_vfs_revisions` (
	`actor_id` text,
	`actor_kind` text NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`diff_preview` text NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`operation` text NOT NULL,
	`previous_body` text,
	`revision` integer NOT NULL,
	`source_conversation_id` text,
	`summary` text NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `memory_vfs_nodes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `memory_vfs_revisions_node_idx` ON `memory_vfs_revisions` (`node_id`,`revision`);--> statement-breakpoint
CREATE INDEX `memory_vfs_revisions_time_idx` ON `memory_vfs_revisions` (`created_at`);
--> statement-breakpoint
CREATE VIRTUAL TABLE `memories_fts` USING fts5(
	`summary`,
	`content`,
	content='memories',
	content_rowid='rowid',
	tokenize='trigram'
);
--> statement-breakpoint
INSERT INTO `memories_fts`(`memories_fts`) VALUES ('rebuild');
--> statement-breakpoint
CREATE TRIGGER `memories_fts_ai` AFTER INSERT ON `memories` BEGIN
	INSERT INTO `memories_fts`(`rowid`, `summary`, `content`) VALUES (new.rowid, new.summary, new.content);
END;
--> statement-breakpoint
CREATE TRIGGER `memories_fts_ad` AFTER DELETE ON `memories` BEGIN
	INSERT INTO `memories_fts`(`memories_fts`, `rowid`, `summary`, `content`) VALUES ('delete', old.rowid, old.summary, old.content);
END;
--> statement-breakpoint
CREATE TRIGGER `memories_fts_au` AFTER UPDATE ON `memories` BEGIN
	INSERT INTO `memories_fts`(`memories_fts`, `rowid`, `summary`, `content`) VALUES ('delete', old.rowid, old.summary, old.content);
	INSERT INTO `memories_fts`(`rowid`, `summary`, `content`) VALUES (new.rowid, new.summary, new.content);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `memory_vfs_fts` USING fts5(
	`vfs_path`,
	`title`,
	`summary`,
	`markdown_body`,
	content='memory_vfs_nodes',
	content_rowid='rowid',
	tokenize='trigram'
);
--> statement-breakpoint
CREATE TRIGGER `memory_vfs_fts_ai` AFTER INSERT ON `memory_vfs_nodes` BEGIN
	INSERT INTO `memory_vfs_fts`(`rowid`, `vfs_path`, `title`, `summary`, `markdown_body`)
	VALUES (new.rowid, new.vfs_path, new.title, new.summary, new.markdown_body);
END;
--> statement-breakpoint
CREATE TRIGGER `memory_vfs_fts_ad` AFTER DELETE ON `memory_vfs_nodes` BEGIN
	INSERT INTO `memory_vfs_fts`(`memory_vfs_fts`, `rowid`, `vfs_path`, `title`, `summary`, `markdown_body`)
	VALUES ('delete', old.rowid, old.vfs_path, old.title, old.summary, old.markdown_body);
END;
--> statement-breakpoint
CREATE TRIGGER `memory_vfs_fts_au` AFTER UPDATE ON `memory_vfs_nodes` BEGIN
	INSERT INTO `memory_vfs_fts`(`memory_vfs_fts`, `rowid`, `vfs_path`, `title`, `summary`, `markdown_body`)
	VALUES ('delete', old.rowid, old.vfs_path, old.title, old.summary, old.markdown_body);
	INSERT INTO `memory_vfs_fts`(`rowid`, `vfs_path`, `title`, `summary`, `markdown_body`)
	VALUES (new.rowid, new.vfs_path, new.title, new.summary, new.markdown_body);
END;
--> statement-breakpoint
INSERT OR IGNORE INTO `memory_vfs_nodes` (
	`id`,
	`scope`,
	`owner_id`,
	`vfs_path`,
	`title`,
	`summary`,
	`markdown_body`,
	`headings_json`,
	`kind`,
	`status`,
	`visibility`,
	`pinned`,
	`importance`,
	`confidence`,
	`revision`,
	`legacy_memory_id`,
	`source_conversation_id`,
	`expires_at`,
	`revoked_at`,
	`created_by`,
	`created_at`,
	`updated_at`
)
SELECT
	'vfs_' || m.id,
	CASE WHEN m.scope = 'ephemeral' THEN 'conversation' ELSE m.scope END,
	CASE
		WHEN m.scope IN ('global', 'persona') THEN '_'
		WHEN m.scope = 'user' THEN coalesce(m.subject_user_id, '_')
		WHEN m.scope = 'project' THEN coalesce(m.project_id, '_')
		ELSE coalesce(
			(
				SELECT CASE
					WHEN c.kind = 'workspace' OR c.chat_object_id IS NULL OR c.chat_object_id = ''
						OR EXISTS (
							SELECT 1 FROM `chat_snapshots` s
							WHERE s.conversation_id = c.id AND s.status = 'applied'
						)
					THEN 'session:' || c.id
					ELSE 'chat:' || c.chat_object_id
				END
				FROM `conversations` c
				WHERE c.id = m.conversation_id
			),
			CASE WHEN m.conversation_id IS NOT NULL THEN 'session:' || m.conversation_id ELSE '_' END
		)
	END,
	CASE
		WHEN m.kind = 'summary'
			AND m.dedupe_key LIKE 'warm:%'
			AND m.status = 'active'
			AND m.revoked_at IS NULL
			AND m.id = (
				SELECT m2.id
				FROM `memories` m2
				WHERE m2.dedupe_key = m.dedupe_key
					AND m2.kind = 'summary'
					AND m2.status = 'active'
					AND m2.revoked_at IS NULL
				ORDER BY m2.updated_at DESC, m2.id DESC
				LIMIT 1
			)
		THEN 'state/warm-state.md'
		ELSE lower(coalesce(nullif(m.kind, ''), 'fact')) || '/' || lower(substr(replace(replace(replace(m.id, '/', '-'), ':', '-'), ' ', '-'), 1, 56)) || '.md'
	END,
	substr(m.summary, 1, 120),
	substr(m.summary, 1, 400),
	'# ' || substr(m.summary, 1, 120) || char(10) || char(10) || m.content,
	'[]',
	m.kind,
	m.status,
	m.visibility,
	m.pinned,
	m.importance,
	m.confidence,
	1,
	m.id,
	m.source_conversation_id,
	m.expires_at,
	m.revoked_at,
	m.created_by,
	m.created_at,
	m.updated_at
FROM `memories` m;
--> statement-breakpoint
INSERT INTO `memory_vfs_fts`(`memory_vfs_fts`) VALUES ('rebuild');