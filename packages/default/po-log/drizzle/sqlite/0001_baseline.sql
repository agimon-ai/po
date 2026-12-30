CREATE TABLE `agimon_ai_po_log_808d2981_usage` (
	`hour_start` integer NOT NULL,
	`session` text NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`records` integer NOT NULL,
	`turns` integer NOT NULL,
	`usage_events` integer NOT NULL,
	`input_tokens` integer NOT NULL,
	`output_tokens` integer NOT NULL,
	`total_tokens` integer NOT NULL,
	`cached_tokens` integer NOT NULL,
	`reasoning_tokens` integer NOT NULL,
	`issues` integer NOT NULL,
	`first_at` integer NOT NULL,
	`last_at` integer NOT NULL,
	PRIMARY KEY(`hour_start`, `session`, `provider`, `model`)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_log_808d2981_tool_tokens` (
	`hour_start` integer NOT NULL,
	`session` text NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`tool` text NOT NULL,
	`bucket` integer NOT NULL,
	`samples` integer NOT NULL,
	PRIMARY KEY(`hour_start`, `session`, `provider`, `model`, `tool`, `bucket`)
);

