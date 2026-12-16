CREATE TABLE `agent_links` (
	`agent_id` text PRIMARY KEY NOT NULL,
	`trace_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`parent_agent_id` text,
	`parent_session_id` text,
	`child_session_id` text NOT NULL,
	`surface` text NOT NULL,
	`workspace_kind` text,
	`run_id` text,
	`status` text DEFAULT 'active' NOT NULL,
	`auth_chain_snapshot_json` text NOT NULL,
	`pending_question_steer_id` text,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	`closed_at_ms` integer,
	FOREIGN KEY (`parent_session_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`child_session_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_links_parent_status_idx` ON `agent_links` (`parent_session_id`,`status`);--> statement-breakpoint
CREATE INDEX `agent_links_trace_idx` ON `agent_links` (`trace_id`);--> statement-breakpoint
CREATE INDEX `agent_links_child_session_idx` ON `agent_links` (`child_session_id`);--> statement-breakpoint
CREATE TABLE `agent_steers` (
	`id` text PRIMARY KEY NOT NULL,
	`trace_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`from_agent_id` text NOT NULL,
	`to_agent_id` text NOT NULL,
	`direction` text NOT NULL,
	`kind` text NOT NULL,
	`sender_principal_id` text,
	`sender_is_admin` integer DEFAULT 0 NOT NULL,
	`payload_json` text NOT NULL,
	`await_reply` integer DEFAULT 0 NOT NULL,
	`reply_to_steer_id` text,
	`delivery_state` text DEFAULT 'queued' NOT NULL,
	`created_at_ms` integer NOT NULL,
	`delivered_at_ms` integer,
	`answered_at_ms` integer
);
--> statement-breakpoint
CREATE INDEX `agent_steers_target_state_idx` ON `agent_steers` (`to_agent_id`,`delivery_state`,`created_at_ms`);--> statement-breakpoint
CREATE INDEX `agent_steers_trace_idx` ON `agent_steers` (`trace_id`,`created_at_ms`);--> statement-breakpoint
CREATE INDEX `agent_steers_reply_idx` ON `agent_steers` (`reply_to_steer_id`);--> statement-breakpoint
ALTER TABLE `goals` ADD `trace_id` text;--> statement-breakpoint
ALTER TABLE `goals` ADD `chain_id` text;--> statement-breakpoint
ALTER TABLE `goals` ADD `agent_id` text;--> statement-breakpoint
ALTER TABLE `goals` ADD `auth_chain_snapshot_json` text;--> statement-breakpoint
ALTER TABLE `workspace_sessions` ADD `mcp_servers_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `workspace_sessions` ADD `trace_id` text;--> statement-breakpoint
ALTER TABLE `workspace_sessions` ADD `chain_id` text;--> statement-breakpoint
ALTER TABLE `workspace_sessions` ADD `agent_id` text;--> statement-breakpoint
ALTER TABLE `workspace_sessions` ADD `auth_chain_snapshot_json` text;