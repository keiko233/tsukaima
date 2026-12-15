CREATE TABLE `goal_events` (
	`actor_id` text,
	`actor_kind` text DEFAULT 'system' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`event_type` text NOT NULL,
	`goal_id` text NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`idempotency_key` text,
	`payload_json` text DEFAULT '{}' NOT NULL,
	`seq` integer NOT NULL,
	FOREIGN KEY (`goal_id`) REFERENCES `goals`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `goal_events_goal_seq_unique` ON `goal_events` (`goal_id`,`seq`);--> statement-breakpoint
CREATE UNIQUE INDEX `goal_events_goal_idempotency_unique` ON `goal_events` (`goal_id`,`idempotency_key`);--> statement-breakpoint
CREATE INDEX `goal_events_goal_time_idx` ON `goal_events` (`goal_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `goals` (
	`active_execution_id` text,
	`active_job_id` text,
	`adapter_kind` text DEFAULT 'device' NOT NULL,
	`allowed_capabilities_json` text DEFAULT '[]' NOT NULL,
	`budget_json` text NOT NULL,
	`checklist_json` text DEFAULT '[]' NOT NULL,
	`checkpoint_json` text DEFAULT '{}' NOT NULL,
	`constraints_json` text DEFAULT '[]' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`durable_conversation_id` text NOT NULL,
	`failure_reason` text,
	`id` text PRIMARY KEY NOT NULL,
	`idempotency_key` text,
	`last_heartbeat_at` text,
	`next_run_at` text,
	`notification_state_json` text DEFAULT '{}' NOT NULL,
	`objective` text NOT NULL,
	`origin_chat_kind` text,
	`owner_display_name` text,
	`owner_is_admin` integer DEFAULT 0 NOT NULL,
	`owner_platform_id` text,
	`owner_user_id` text,
	`parent_chat_object_id` text,
	`parent_session_id` text,
	`session_id` text NOT NULL,
	`stage` text DEFAULT 'init' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`stop_policy_json` text DEFAULT '{}' NOT NULL,
	`summary` text,
	`target_id` text,
	`title` text NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`usage_json` text DEFAULT '{}' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`parent_chat_object_id`) REFERENCES `chat_objects`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`parent_session_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`session_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `goals_status_next_run_idx` ON `goals` (`status`,`next_run_at`);--> statement-breakpoint
CREATE INDEX `goals_parent_session_idx` ON `goals` (`parent_session_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `goals_target_status_idx` ON `goals` (`target_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `goals_session_unique` ON `goals` (`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `goals_parent_idempotency_unique` ON `goals` (`parent_session_id`,`idempotency_key`);