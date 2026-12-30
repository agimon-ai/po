CREATE TABLE "agimon_ai_po_vault_9233afdd_meta" (
	"name" text PRIMARY KEY NOT NULL,
	"value" "bytea" NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_vault_9233afdd_entries" (
	"namespace" text NOT NULL,
	"key" text NOT NULL,
	"revision" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"iv" "bytea" NOT NULL,
	"tag" "bytea" NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"redeeming" integer DEFAULT 0 NOT NULL,
	"removal_id" text,
	"undo_until" bigint,
	CONSTRAINT "agimon_ai_po_vault_9233afdd_entries_namespace_key_pk" PRIMARY KEY("namespace","key"),
	CONSTRAINT "agimon_ai_po_vault_9233afdd_entries_revision" CHECK ("agimon_ai_po_vault_9233afdd_entries"."revision" >= 1),
	CONSTRAINT "agimon_ai_po_vault_9233afdd_entries_iv" CHECK (length("agimon_ai_po_vault_9233afdd_entries"."iv") = 12),
	CONSTRAINT "agimon_ai_po_vault_9233afdd_entries_tag" CHECK (length("agimon_ai_po_vault_9233afdd_entries"."tag") = 16)
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_vault_9233afdd_lease" (
	"name" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"expires_at" bigint NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_vault_9233afdd_deleted" (
	"namespace" text NOT NULL,
	"key" text NOT NULL,
	"revision" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_vault_9233afdd_deleted_namespace_key_pk" PRIMARY KEY("namespace","key")
);

