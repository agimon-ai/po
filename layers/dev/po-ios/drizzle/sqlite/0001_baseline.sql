CREATE TABLE `agimon_ai_po_ios_9b001119_builds_latest` (
	`session_id` text PRIMARY KEY NOT NULL,
	`registration_json` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_ios_9b001119_server` (
	`server_id` text PRIMARY KEY NOT NULL,
	`pid` integer NOT NULL,
	`started_at` text NOT NULL,
	`heartbeat_at` integer NOT NULL,
	`max_booted` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_ios_9b001119_device` (
	`udid` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`device_type` text NOT NULL,
	`runtime` text NOT NULL,
	`state` text NOT NULL,
	`dirty` integer DEFAULT 0 NOT NULL,
	`needs_erase` integer DEFAULT 0 NOT NULL,
	`claimed_by` text,
	`installed_json` text DEFAULT '[]' NOT NULL,
	`last_used_at` integer NOT NULL,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_ios_9b001119_lease` (
	`lease_id` text PRIMARY KEY NOT NULL,
	`udid` text NOT NULL,
	`owner_root` text NOT NULL,
	`server_id` text NOT NULL,
	`label` text,
	`acquired_at` integer NOT NULL,
	`last_used_at` integer NOT NULL,
	`kind` text DEFAULT 'simulator' NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_ios_9b001119_lease_udid` ON `agimon_ai_po_ios_9b001119_lease` (`udid`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_ios_9b001119_lease_owner` ON `agimon_ai_po_ios_9b001119_lease` (`owner_root`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_ios_9b001119_waiter` (
	`ticket` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner_root` text NOT NULL,
	`server_id` text NOT NULL,
	`expires_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_ios_9b001119_lock` (
	`name` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`expires_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_ios_9b001119_sensitive_device` (
	`udid` text PRIMARY KEY NOT NULL
);

