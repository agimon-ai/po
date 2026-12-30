CREATE TABLE `agimon_ai_po_blocker_f4f95ed7_items` (
	`blocker_id` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`authority_partition` text NOT NULL,
	`workspace_id` text NOT NULL,
	`origin_session_id` text NOT NULL,
	`position_id` text,
	`tenure_id` text,
	`request_id` text NOT NULL,
	`category` text NOT NULL,
	`action` text NOT NULL,
	`impact` text,
	`decision` text,
	`state` text NOT NULL,
	`policy_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`escalated_at` integer,
	`next_retry_at` integer,
	`next_escalation_at` integer,
	`purged_at` integer,
	CONSTRAINT "agimon_ai_po_blocker_f4f95ed7_items_check1" CHECK((("agimon_ai_po_blocker_f4f95ed7_items"."position_id" IS NULL) = ("agimon_ai_po_blocker_f4f95ed7_items"."tenure_id" IS NULL))),
	CONSTRAINT "agimon_ai_po_blocker_f4f95ed7_items_check2" CHECK(("agimon_ai_po_blocker_f4f95ed7_items"."state" IN ('open','recovering','escalated','resolved','cancelled')))
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_blocker_f4f95ed7_partition` ON `agimon_ai_po_blocker_f4f95ed7_items` (`authority_partition`,`blocker_id`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_blocker_f4f95ed7_retry` ON `agimon_ai_po_blocker_f4f95ed7_items` (`next_retry_at`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_blocker_f4f95ed7_escalation` ON `agimon_ai_po_blocker_f4f95ed7_items` (`next_escalation_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_blocker_f4f95ed7_items_uq0` ON `agimon_ai_po_blocker_f4f95ed7_items` (`origin_session_id`,`request_id`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_blocker_f4f95ed7_links` (
	`blocker_id` text NOT NULL,
	`entity_kind` text NOT NULL,
	`entity_key` text NOT NULL,
	`relation` text NOT NULL,
	`entity_json` text NOT NULL,
	`session_id` text,
	`retired_at` integer,
	PRIMARY KEY(`blocker_id`, `entity_key`, `relation`),
	FOREIGN KEY (`blocker_id`) REFERENCES `agimon_ai_po_blocker_f4f95ed7_items`(`blocker_id`) ON UPDATE no action ON DELETE cascade
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_blocker_f4f95ed7_entity` ON `agimon_ai_po_blocker_f4f95ed7_links` (`entity_key`,`retired_at`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_blocker_f4f95ed7_session` ON `agimon_ai_po_blocker_f4f95ed7_links` (`session_id`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_blocker_f4f95ed7_attempts` (
	`blocker_id` text NOT NULL,
	`attempt_no` integer NOT NULL,
	`claim_generation` integer NOT NULL,
	`request_key` text NOT NULL,
	`lease_token` text NOT NULL,
	`lease_deadline` integer NOT NULL,
	`outcome` text,
	`evidence_refs` text,
	PRIMARY KEY(`blocker_id`, `attempt_no`),
	FOREIGN KEY (`blocker_id`) REFERENCES `agimon_ai_po_blocker_f4f95ed7_items`(`blocker_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agimon_ai_po_blocker_f4f95ed7_attempts_check3" CHECK((length("agimon_ai_po_blocker_f4f95ed7_attempts"."evidence_refs")<=4096))
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_blocker_f4f95ed7_attempts_uq2` ON `agimon_ai_po_blocker_f4f95ed7_attempts` (`request_key`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_blocker_f4f95ed7_events` (
	`event_id` text PRIMARY KEY NOT NULL,
	`blocker_id` text NOT NULL,
	`revision` integer NOT NULL,
	`event_type` text NOT NULL,
	`actor` text NOT NULL,
	`timestamp` integer NOT NULL,
	`payload` text,
	FOREIGN KEY (`blocker_id`) REFERENCES `agimon_ai_po_blocker_f4f95ed7_items`(`blocker_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agimon_ai_po_blocker_f4f95ed7_events_check2" CHECK((length("agimon_ai_po_blocker_f4f95ed7_events"."payload")<=4096))
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_blocker_f4f95ed7_events_uq1` ON `agimon_ai_po_blocker_f4f95ed7_events` (`blocker_id`,`revision`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_blocker_f4f95ed7_resumptions` (
	`delivery_key` text PRIMARY KEY NOT NULL,
	`blocker_id` text NOT NULL,
	`resolution_gen` integer NOT NULL,
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`admission_receipt` text,
	`state` text NOT NULL,
	`retry_count` integer NOT NULL,
	`next_retry_at` integer,
	FOREIGN KEY (`blocker_id`) REFERENCES `agimon_ai_po_blocker_f4f95ed7_items`(`blocker_id`) ON UPDATE no action ON DELETE cascade
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_blocker_f4f95ed7_delivery` ON `agimon_ai_po_blocker_f4f95ed7_resumptions` (`state`,`next_retry_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_blocker_f4f95ed7_resumptions_uq1` ON `agimon_ai_po_blocker_f4f95ed7_resumptions` (`blocker_id`,`resolution_gen`,`workspace_id`,`session_id`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_blocker_f4f95ed7_policies` (
	`policy_id` text PRIMARY KEY NOT NULL,
	`category` text NOT NULL,
	`version` integer NOT NULL,
	`first_retry_ms` integer NOT NULL,
	`escalation_ms` integer NOT NULL,
	`attempt_cap` integer NOT NULL,
	`backoff_factor` integer NOT NULL,
	`max_retry_ms` integer NOT NULL,
	`jitter_percent` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_blocker_f4f95ed7_policies_uq0` ON `agimon_ai_po_blocker_f4f95ed7_policies` (`category`,`version`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_blocker_f4f95ed7_source` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL
);

