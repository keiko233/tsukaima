PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_personas` (
	`aliases_json` text DEFAULT '[]' NOT NULL,
	`behavior_json` text NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`created_by` text,
	`id` text PRIMARY KEY NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`model_policy_id` text,
	`name` text NOT NULL,
	`prompt_json` text NOT NULL,
	`summary` text NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_personas`("aliases_json", "behavior_json", "created_at", "created_by", "id", "is_active", "model_policy_id", "name", "prompt_json", "summary") SELECT "aliases_json", "behavior_json", "created_at", "created_by", "id", "is_active", "model_policy_id", "name", "prompt_json", "summary" FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY "id" ORDER BY "is_active" DESC, "version" DESC, "created_at" DESC) AS "_rn" FROM `personas`) WHERE "_rn" = 1;--> statement-breakpoint
DROP TABLE `personas`;--> statement-breakpoint
ALTER TABLE `__new_personas` RENAME TO `personas`;--> statement-breakpoint
PRAGMA foreign_keys=ON;