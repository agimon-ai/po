CREATE TABLE `agimon_ai_po_task_1ae45e8d_facts` (
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`binding_id` text NOT NULL,
	`definition_hash` text NOT NULL,
	`evidence_hash` text NOT NULL,
	`link_hash` text NOT NULL,
	`completed_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `session_id`, `binding_id`, `definition_hash`, `evidence_hash`)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_task_1ae45e8d_cursor` (
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`revision` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `session_id`)
);

