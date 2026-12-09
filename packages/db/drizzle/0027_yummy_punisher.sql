CREATE TABLE `harness_hosts` (
	`expires_at` integer NOT NULL,
	`host_id` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE `harness_log_entries` (
	`log_id` text NOT NULL,
	`record_json` text NOT NULL,
	`seq` integer NOT NULL,
	PRIMARY KEY(`log_id`, `seq`),
	FOREIGN KEY (`log_id`) REFERENCES `harness_logs`(`log_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `harness_log_offers` (
	`consumed` integer DEFAULT false NOT NULL,
	`input_id` text NOT NULL,
	`log_id` text NOT NULL,
	`offer_order` integer NOT NULL,
	`offered_at` integer NOT NULL,
	`record_json` text NOT NULL,
	PRIMARY KEY(`log_id`, `input_id`),
	FOREIGN KEY (`log_id`) REFERENCES `harness_logs`(`log_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `harness_log_offers_pending_idx` ON `harness_log_offers` (`log_id`,`consumed`,`offer_order`);--> statement-breakpoint
CREATE INDEX `harness_log_offers_unconsumed_idx` ON `harness_log_offers` (`consumed`,`offered_at`);--> statement-breakpoint
CREATE TABLE `harness_logs` (
	`affinity` text,
	`deleted` integer DEFAULT false NOT NULL,
	`epoch` integer DEFAULT 0 NOT NULL,
	`expires_at` integer,
	`first_seq` integer DEFAULT 1 NOT NULL,
	`harness` text,
	`head_seq` integer DEFAULT 0 NOT NULL,
	`log_id` text PRIMARY KEY NOT NULL,
	`next_offer_order` integer DEFAULT 1 NOT NULL,
	`owner_id` text,
	`released` integer DEFAULT true NOT NULL,
	`snapshot_seq` integer,
	`snapshot_state_json` text,
	`snapshot_version` text,
	`updated_at` integer NOT NULL,
	`wake_at` integer
);
--> statement-breakpoint
CREATE INDEX `harness_logs_owner_expiry_idx` ON `harness_logs` (`released`,`expires_at`);--> statement-breakpoint
CREATE INDEX `harness_logs_wake_idx` ON `harness_logs` (`released`,`wake_at`);--> statement-breakpoint
CREATE INDEX `harness_logs_harness_idx` ON `harness_logs` (`harness`);--> statement-breakpoint
CREATE TABLE `harness_metadata` (
	`key` text NOT NULL,
	`namespace` text NOT NULL,
	`revision` text NOT NULL,
	`updated_at` integer NOT NULL,
	`value_json` text NOT NULL,
	PRIMARY KEY(`namespace`, `key`)
);
--> statement-breakpoint
CREATE TABLE `harness_session_index` (
	`archived` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`harness` text,
	`members_json` text DEFAULT '[]' NOT NULL,
	`metadata_json` text,
	`parent_thread_id` text,
	`parent_tool_call_id` text,
	`pinned` integer DEFAULT false NOT NULL,
	`revision` text NOT NULL,
	`tenant_id` text DEFAULT '' NOT NULL,
	`thread_id` text NOT NULL,
	`title` text,
	`updated_at` integer NOT NULL,
	`usage_json` text,
	PRIMARY KEY(`tenant_id`, `thread_id`)
);
--> statement-breakpoint
CREATE INDEX `harness_session_index_order_idx` ON `harness_session_index` (`tenant_id`,`archived`,`updated_at`,`thread_id`);--> statement-breakpoint
CREATE INDEX `harness_session_index_parent_idx` ON `harness_session_index` (`tenant_id`,`parent_thread_id`);--> statement-breakpoint
CREATE INDEX `harness_session_index_harness_idx` ON `harness_session_index` (`tenant_id`,`harness`);