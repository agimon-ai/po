CREATE TABLE `agimon_ai_po_environ_a7fc5b51_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`sequence` integer NOT NULL,
	`default_generation` integer NOT NULL,
	`document` text NOT NULL,
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_state_id" CHECK("agimon_ai_po_environ_a7fc5b51_state"."id" = 1)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_environ_a7fc5b51_session` (
	`session_id` text PRIMARY KEY NOT NULL,
	`profile_id` text,
	`generation` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_environ_a7fc5b51_setting` (
	`profile_id` text NOT NULL,
	`caller` text NOT NULL,
	`key` text NOT NULL,
	`payload` text,
	`revision` integer NOT NULL,
	PRIMARY KEY(`profile_id`, `caller`, `key`),
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_setting_revision" CHECK("agimon_ai_po_environ_a7fc5b51_setting"."revision" > 0)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_environ_a7fc5b51_switch` (
	`session_id` text NOT NULL,
	`request_id` text NOT NULL,
	`profile_id` text,
	`expected_generation` integer NOT NULL,
	`generation` integer NOT NULL,
	PRIMARY KEY(`session_id`, `request_id`)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_environ_a7fc5b51_grant` (
	`request_id` text PRIMARY KEY NOT NULL,
	`host_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`caller` text NOT NULL,
	`generation` integer NOT NULL,
	`target_id` text NOT NULL,
	`source_id` text NOT NULL,
	`holder_id` text NOT NULL,
	`namespace` text NOT NULL,
	`key` text NOT NULL,
	`purpose` text NOT NULL,
	`destination` text NOT NULL,
	`expires_at` integer NOT NULL,
	`revision` integer NOT NULL,
	`state` text NOT NULL,
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_grant_state" CHECK("agimon_ai_po_environ_a7fc5b51_grant"."state" IN ('pending','active','denied','revoked'))
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_environ_a7fc5b51_grant_lookup` ON `agimon_ai_po_environ_a7fc5b51_grant` (`session_id`,`caller`,`state`,`expires_at`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_environ_a7fc5b51_host` (
	`id` integer PRIMARY KEY NOT NULL,
	`identity` text NOT NULL,
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_host_id" CHECK("agimon_ai_po_environ_a7fc5b51_host"."id"=1)
);

--> statement-breakpoint
CREATE TRIGGER agimon_ai_po_environ_a7fc5b51_format_0 BEFORE INSERT ON agimon_ai_po_environ_a7fc5b51_state WHEN json_extract(NEW.document, '$.version') IS NOT 2 BEGIN SELECT RAISE(ABORT, 'Unsupported environment format'); END
--> statement-breakpoint
CREATE TRIGGER agimon_ai_po_environ_a7fc5b51_format_1 BEFORE UPDATE OF document ON agimon_ai_po_environ_a7fc5b51_state WHEN json_extract(NEW.document, '$.version') IS NOT 2 BEGIN SELECT RAISE(ABORT, 'Unsupported environment format'); END
--> statement-breakpoint
INSERT INTO agimon_ai_po_environ_a7fc5b51_host VALUES (1,lower(hex(randomblob(16))))
