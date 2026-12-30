CREATE TABLE `agimon_ai_po_profile_740286d5_people` (
	`bucket` text PRIMARY KEY NOT NULL,
	`id` text NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`avatar` text,
	`role` text DEFAULT '' NOT NULL,
	`objective` text DEFAULT '' NOT NULL,
	`about_me` text DEFAULT '' NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_profile_740286d5_people_id` ON `agimon_ai_po_profile_740286d5_people` (`id`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_profile_740286d5_memory_meta` (
	`version` integer PRIMARY KEY NOT NULL,
	CONSTRAINT "agimon_ai_po_profile_740286d5_memory_version" CHECK("agimon_ai_po_profile_740286d5_memory_meta"."version" BETWEEN 1 AND 3)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_profile_740286d5_memory_epochs` (
	`profile` text PRIMARY KEY NOT NULL,
	`epoch` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_profile_740286d5_memory_sources` (
	`profile` text NOT NULL,
	`source_key` text NOT NULL,
	`cursor` text NOT NULL,
	`last_run_at` integer NOT NULL,
	`suppressed` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`profile`, `source_key`)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_profile_740286d5_memory_entries` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`scope` text NOT NULL,
	`profile` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`revision` integer NOT NULL,
	`origin` text NOT NULL,
	`source_key` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "agimon_ai_po_profile_740286d5_memory_scope" CHECK("agimon_ai_po_profile_740286d5_memory_entries"."scope" IN ('profile','user')),
	CONSTRAINT "agimon_ai_po_profile_740286d5_memory_origin" CHECK("agimon_ai_po_profile_740286d5_memory_entries"."origin" IN ('manual','extracted'))
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_profile_740286d5_memory_id` ON `agimon_ai_po_profile_740286d5_memory_entries` (`id`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_profile_740286d5_memory_entries_recent` ON `agimon_ai_po_profile_740286d5_memory_entries` (`scope`,`profile`,"updated_at" DESC,"seq" DESC);
--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_profile_740286d5_memory_entries_source` ON `agimon_ai_po_profile_740286d5_memory_entries` (`scope`,`profile`,`source_key`) WHERE "agimon_ai_po_profile_740286d5_memory_entries"."origin" = 'extracted';
--> statement-breakpoint
CREATE VIRTUAL TABLE agimon_ai_po_profile_740286d5_memory_fts USING fts5(
    title, body, content='agimon_ai_po_profile_740286d5_memory_entries', content_rowid='seq'
  )
--> statement-breakpoint
CREATE TRIGGER agimon_ai_po_profile_740286d5_memory_ai AFTER INSERT ON agimon_ai_po_profile_740286d5_memory_entries BEGIN
    INSERT INTO agimon_ai_po_profile_740286d5_memory_fts(rowid, title, body) VALUES (new.seq, new.title, new.body);
  END
--> statement-breakpoint
CREATE TRIGGER agimon_ai_po_profile_740286d5_memory_ad AFTER DELETE ON agimon_ai_po_profile_740286d5_memory_entries BEGIN
    INSERT INTO agimon_ai_po_profile_740286d5_memory_fts(agimon_ai_po_profile_740286d5_memory_fts, rowid, title, body)
      VALUES ('delete', old.seq, old.title, old.body);
  END
--> statement-breakpoint
CREATE TRIGGER agimon_ai_po_profile_740286d5_memory_au AFTER UPDATE ON agimon_ai_po_profile_740286d5_memory_entries BEGIN
    INSERT INTO agimon_ai_po_profile_740286d5_memory_fts(agimon_ai_po_profile_740286d5_memory_fts, rowid, title, body)
      VALUES ('delete', old.seq, old.title, old.body);
    INSERT INTO agimon_ai_po_profile_740286d5_memory_fts(rowid, title, body) VALUES (new.seq, new.title, new.body);
  END
