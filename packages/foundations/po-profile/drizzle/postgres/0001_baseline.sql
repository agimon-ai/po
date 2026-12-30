CREATE TABLE "agimon_ai_po_profile_740286d5_people" (
	"bucket" text PRIMARY KEY NOT NULL,
	"id" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"avatar" text,
	"role" text DEFAULT '' NOT NULL,
	"objective" text DEFAULT '' NOT NULL,
	"about_me" text DEFAULT '' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "agimon_ai_po_profile_740286d5_people_id" UNIQUE("id")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_profile_740286d5_memory_meta" (
	"version" integer PRIMARY KEY NOT NULL,
	CONSTRAINT "agimon_ai_po_profile_740286d5_memory_version" CHECK ("agimon_ai_po_profile_740286d5_memory_meta"."version" BETWEEN 1 AND 3)
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_profile_740286d5_memory_epochs" (
	"profile" text PRIMARY KEY NOT NULL,
	"epoch" integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_profile_740286d5_memory_sources" (
	"profile" text NOT NULL,
	"source_key" text NOT NULL,
	"cursor" text NOT NULL,
	"last_run_at" bigint NOT NULL,
	"suppressed" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "agimon_ai_po_profile_740286d5_memory_sources_profile_s_38705e11" PRIMARY KEY("profile","source_key")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_profile_740286d5_memory_entries" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" text NOT NULL,
	"scope" text NOT NULL,
	"profile" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"revision" integer NOT NULL,
	"origin" text NOT NULL,
	"source_key" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_profile_740286d5_memory_id" UNIQUE("id"),
	CONSTRAINT "agimon_ai_po_profile_740286d5_memory_scope" CHECK ("agimon_ai_po_profile_740286d5_memory_entries"."scope" IN ('profile','user')),
	CONSTRAINT "agimon_ai_po_profile_740286d5_memory_origin" CHECK ("agimon_ai_po_profile_740286d5_memory_entries"."origin" IN ('manual','extracted'))
);

--> statement-breakpoint
CREATE INDEX "agimon_ai_po_profile_740286d5_memory_entries_recent" ON "agimon_ai_po_profile_740286d5_memory_entries" USING btree ("scope","profile","updated_at" DESC NULLS LAST,"seq" DESC NULLS LAST);
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_profile_740286d5_memory_entries_source" ON "agimon_ai_po_profile_740286d5_memory_entries" USING btree ("scope","profile","source_key") WHERE "agimon_ai_po_profile_740286d5_memory_entries"."origin" = 'extracted';
--> statement-breakpoint
ALTER TABLE agimon_ai_po_profile_740286d5_memory_entries ADD COLUMN search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', title || ' ' || body)) STORED
--> statement-breakpoint
CREATE INDEX agimon_ai_po_profile_740286d5_memory_search ON agimon_ai_po_profile_740286d5_memory_entries USING GIN (search_vector)
