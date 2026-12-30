CREATE TABLE `agimon_ai_po_vault_9233afdd_meta` (
	`name` text PRIMARY KEY NOT NULL,
	`value` blob NOT NULL
) STRICT, WITHOUT ROWID;

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_vault_9233afdd_entries` (
	`namespace` text NOT NULL,
	`key` text NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`iv` blob NOT NULL,
	`tag` blob NOT NULL,
	`ciphertext` blob NOT NULL,
	`redeeming` integer DEFAULT 0 NOT NULL,
	`removal_id` text,
	`undo_until` integer,
	PRIMARY KEY(`namespace`, `key`),
	CONSTRAINT "agimon_ai_po_vault_9233afdd_entries_revision" CHECK("agimon_ai_po_vault_9233afdd_entries"."revision" >= 1),
	CONSTRAINT "agimon_ai_po_vault_9233afdd_entries_iv" CHECK(length("agimon_ai_po_vault_9233afdd_entries"."iv") = 12),
	CONSTRAINT "agimon_ai_po_vault_9233afdd_entries_tag" CHECK(length("agimon_ai_po_vault_9233afdd_entries"."tag") = 16)
) STRICT, WITHOUT ROWID;

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_vault_9233afdd_lease` (
	`name` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`expires_at` integer NOT NULL
) STRICT, WITHOUT ROWID;

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_vault_9233afdd_deleted` (
	`namespace` text NOT NULL,
	`key` text NOT NULL,
	`revision` integer NOT NULL,
	PRIMARY KEY(`namespace`, `key`)
) STRICT, WITHOUT ROWID;

