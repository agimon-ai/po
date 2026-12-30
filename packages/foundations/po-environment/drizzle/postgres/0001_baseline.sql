CREATE TABLE "agimon_ai_po_environ_a7fc5b51_state" (
	"id" bigint PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL,
	"sequence" bigint NOT NULL,
	"default_generation" bigint NOT NULL,
	"document" text NOT NULL,
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_state_id" CHECK ("agimon_ai_po_environ_a7fc5b51_state"."id" = 1),
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_state_document" CHECK (("agimon_ai_po_environ_a7fc5b51_state"."document"::jsonb -> 'version') IS NOT DISTINCT FROM '2'::jsonb)
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_environ_a7fc5b51_session" (
	"session_id" text PRIMARY KEY NOT NULL,
	"profile_id" text,
	"generation" bigint NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_environ_a7fc5b51_setting" (
	"profile_id" text NOT NULL,
	"caller" text NOT NULL,
	"key" text NOT NULL,
	"payload" text,
	"revision" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_setting_pk" PRIMARY KEY("profile_id","caller","key"),
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_setting_revision" CHECK ("agimon_ai_po_environ_a7fc5b51_setting"."revision" > 0)
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_environ_a7fc5b51_switch" (
	"session_id" text NOT NULL,
	"request_id" text NOT NULL,
	"profile_id" text,
	"expected_generation" bigint NOT NULL,
	"generation" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_switch_pk" PRIMARY KEY("session_id","request_id")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_environ_a7fc5b51_grant" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "agimon_ai_po_environ_a7fc5b51_grant_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"request_id" text PRIMARY KEY NOT NULL,
	"host_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"caller" text NOT NULL,
	"generation" bigint NOT NULL,
	"target_id" text NOT NULL,
	"source_id" text NOT NULL,
	"holder_id" text NOT NULL,
	"namespace" text NOT NULL,
	"key" text NOT NULL,
	"purpose" text NOT NULL,
	"destination" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"revision" bigint NOT NULL,
	"state" text NOT NULL,
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_grant_rowid" UNIQUE("rowid"),
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_grant_state" CHECK ("agimon_ai_po_environ_a7fc5b51_grant"."state" IN ('pending','active','denied','revoked'))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_environ_a7fc5b51_host" (
	"id" integer PRIMARY KEY NOT NULL,
	"identity" text NOT NULL,
	CONSTRAINT "agimon_ai_po_environ_a7fc5b51_host_id" CHECK ("agimon_ai_po_environ_a7fc5b51_host"."id"=1)
);

--> statement-breakpoint
CREATE INDEX "agimon_ai_po_environ_a7fc5b51_grant_lookup" ON "agimon_ai_po_environ_a7fc5b51_grant" USING btree ("session_id","caller","state","expires_at");
--> statement-breakpoint
INSERT INTO agimon_ai_po_environ_a7fc5b51_host VALUES (1,replace(gen_random_uuid()::text,'-',''))
