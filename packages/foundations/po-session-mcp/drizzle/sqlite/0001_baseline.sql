CREATE TABLE `agimon_ai_po_session_2163e67c_calls` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`status` text NOT NULL,
	`record` text NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_session_2163e67c_calls_id` ON `agimon_ai_po_session_2163e67c_calls` (`id`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_session_2163e67c_calls_session` ON `agimon_ai_po_session_2163e67c_calls` (`workspace_id`,`session_id`,`sequence`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_session_2163e67c_calls_running` ON `agimon_ai_po_session_2163e67c_calls` (`id`) WHERE status='running';
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_session_2163e67c_calls_session_id` ON `agimon_ai_po_session_2163e67c_calls` (`session_id`);
