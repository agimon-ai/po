CREATE TABLE `agimon_ai_po_help_934852c1_operations` (
	`session_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`state` text NOT NULL,
	`seq` integer NOT NULL,
	`record` text NOT NULL,
	PRIMARY KEY(`session_id`, `operation_id`)
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_help_934852c1_operations_order` ON `agimon_ai_po_help_934852c1_operations` (`session_id`,`seq`,`operation_id`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_help_934852c1_improvements` (
	`proposal_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`record` text NOT NULL,
	`snapshot` text
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_help_934852c1_improvements_created` ON `agimon_ai_po_help_934852c1_improvements` (`created_at`);
