CREATE TABLE `agent_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`trace_id` text NOT NULL,
	`root_conversation_id` text NOT NULL,
	`owner_session_id` text NOT NULL,
	`owner_durable_conversation_id` text NOT NULL,
	`owner_surface` text NOT NULL,
	`owner_agent_id` text,
	`origin_run_id` text,
	`origin_tool_call_id` text,
	`origin_message_seq` integer DEFAULT 0 NOT NULL,
	`parent_task_id` text,
	`driver` text NOT NULL,
	`tool_name` text NOT NULL,
	`canonical_name` text NOT NULL,
	`server_id` text,
	`external_task_id` text,
	`idempotency_key` text NOT NULL,
	`side_effect` text NOT NULL,
	`args_summary_json` text DEFAULT '{}' NOT NULL,
	`replay_payload_json` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`detached` integer DEFAULT 0 NOT NULL,
	`blocking_mode` text NOT NULL,
	`wakeup_policy` text DEFAULT 'auto_wake' NOT NULL,
	`cancel_on_parent_interrupt` integer DEFAULT 0 NOT NULL,
	`inline_grace_ms` integer NOT NULL,
	`max_duration_ms` integer NOT NULL,
	`deadline_at_ms` integer NOT NULL,
	`heartbeat_at_ms` integer NOT NULL,
	`progress_current` integer,
	`progress_total` integer,
	`progress_message` text,
	`input_request_json` text,
	`result_summary_json` text,
	`result_artifact_path` text,
	`output_media_ids_json` text DEFAULT '[]' NOT NULL,
	`error_code` text,
	`error_message` text,
	`retryable` integer DEFAULT 0 NOT NULL,
	`auth_chain_snapshot_json` text NOT NULL,
	`owner_principal_id` text,
	`created_at_ms` integer NOT NULL,
	`started_at_ms` integer,
	`detached_at_ms` integer,
	`updated_at_ms` integer NOT NULL,
	`completed_at_ms` integer,
	`notified_at_ms` integer,
	FOREIGN KEY (`root_conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_session_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_tasks_session_idempotency_unique` ON `agent_tasks` (`owner_session_id`,`idempotency_key`);--> statement-breakpoint
CREATE INDEX `agent_tasks_owner_status_idx` ON `agent_tasks` (`owner_session_id`,`status`,`updated_at_ms`);--> statement-breakpoint
CREATE INDEX `agent_tasks_durable_status_idx` ON `agent_tasks` (`owner_durable_conversation_id`,`status`,`updated_at_ms`);--> statement-breakpoint
CREATE INDEX `agent_tasks_status_deadline_idx` ON `agent_tasks` (`status`,`deadline_at_ms`);--> statement-breakpoint
CREATE INDEX `agent_tasks_outbox_idx` ON `agent_tasks` (`detached`,`notified_at_ms`,`completed_at_ms`);--> statement-breakpoint
CREATE INDEX `agent_tasks_external_idx` ON `agent_tasks` (`driver`,`server_id`,`external_task_id`);--> statement-breakpoint
CREATE TABLE `agent_task_events` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`seq` integer NOT NULL,
	`kind` text NOT NULL,
	`payload_json` text DEFAULT '{}' NOT NULL,
	`created_at_ms` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `agent_tasks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_task_events_task_seq_unique` ON `agent_task_events` (`task_id`,`seq`);
