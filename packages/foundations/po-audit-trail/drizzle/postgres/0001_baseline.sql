CREATE TABLE "agimon_ai_po_audit_t_b4e38514_resources" (
	"resource_id" text PRIMARY KEY NOT NULL,
	"partition" text NOT NULL,
	"kind" text NOT NULL,
	"scope" text NOT NULL,
	"resource_key" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_audit_t_b4e38514_resources_uq0" UNIQUE("partition","kind","scope","resource_key"),
	CONSTRAINT "agimon_ai_po_audit_t_b4e38514_resources_uq1" UNIQUE("partition","resource_id")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_audit_t_b4e38514_actors" (
	"actor_id" text PRIMARY KEY NOT NULL,
	"partition" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_hash" text NOT NULL,
	"session_id" text,
	"parent_session_id" text,
	"run_id" text,
	"agent_ref" text,
	"profile_ref" text,
	"trusted" integer,
	"human_profile_id" text,
	"system_service" text,
	"anonymized" integer DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_audit_t_b4e38514_actors_uq3" UNIQUE("partition","actor_hash"),
	CONSTRAINT "agimon_ai_po_audit_t_b4e38514_actors_uq4" UNIQUE("partition","actor_id"),
	CONSTRAINT "agimon_ai_po_audit_t_b4e38514_actors_check0" CHECK (("agimon_ai_po_audit_t_b4e38514_actors"."actor_kind" IN ('assistant', 'human', 'system', 'unknown'))),
	CONSTRAINT "agimon_ai_po_audit_t_b4e38514_actors_check1" CHECK (("agimon_ai_po_audit_t_b4e38514_actors"."trusted" IS NULL OR "agimon_ai_po_audit_t_b4e38514_actors"."trusted" IN (0, 1))),
	CONSTRAINT "agimon_ai_po_audit_t_b4e38514_actors_check2" CHECK (("agimon_ai_po_audit_t_b4e38514_actors"."anonymized" IN (0, 1)))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_audit_t_b4e38514_entries" (
	"entry_id" text PRIMARY KEY NOT NULL,
	"partition" text NOT NULL,
	"mutation_key" text NOT NULL,
	"resource_id" text NOT NULL,
	"previous_resource_id" text,
	"actor_id" text NOT NULL,
	"action" text NOT NULL,
	"producer" text NOT NULL,
	"occurred_at" bigint NOT NULL,
	"revision_ref" text,
	"turn_ref" text,
	CONSTRAINT "agimon_ai_po_audit_t_b4e38514_entries_uq1" UNIQUE("partition","mutation_key","resource_id","action"),
	CONSTRAINT "agimon_ai_po_audit_t_b4e38514_entries_check0" CHECK (("agimon_ai_po_audit_t_b4e38514_entries"."action" IN ('create', 'update', 'delete', 'move', 'copy', 'trash', 'restore', 'cancel')))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_audit_t_b4e38514_purged_sessions" (
	"session_id" text PRIMARY KEY NOT NULL,
	"purged_at" bigint NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_audit_t_b4e38514_pending" (
	"sequence_id" bigserial PRIMARY KEY NOT NULL,
	"entry_id" text NOT NULL,
	"mutation_ref" text NOT NULL,
	CONSTRAINT "agimon_ai_po_audit_t_b4e38514_pending_entry_id_unique" UNIQUE("entry_id")
);

--> statement-breakpoint
ALTER TABLE "agimon_ai_po_audit_t_b4e38514_entries" ADD CONSTRAINT "agimon_ai_po_audit_t_b4e38514_entries_fk2" FOREIGN KEY ("partition","resource_id") REFERENCES "agimon_ai_po_audit_t_b4e38514_resources"("partition","resource_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agimon_ai_po_audit_t_b4e38514_entries" ADD CONSTRAINT "agimon_ai_po_audit_t_b4e38514_entries_fk3" FOREIGN KEY ("partition","previous_resource_id") REFERENCES "agimon_ai_po_audit_t_b4e38514_resources"("partition","resource_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agimon_ai_po_audit_t_b4e38514_entries" ADD CONSTRAINT "agimon_ai_po_audit_t_b4e38514_entries_fk4" FOREIGN KEY ("partition","actor_id") REFERENCES "agimon_ai_po_audit_t_b4e38514_actors"("partition","actor_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_audit_t_b4e38514_actors_session" ON "agimon_ai_po_audit_t_b4e38514_actors" USING btree ("partition","session_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_audit_t_b4e38514_actors_parent_session" ON "agimon_ai_po_audit_t_b4e38514_actors" USING btree ("partition","parent_session_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_audit_t_b4e38514_entries_resource_time" ON "agimon_ai_po_audit_t_b4e38514_entries" USING btree ("partition","resource_id","occurred_at" DESC NULLS LAST,"entry_id" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_audit_t_b4e38514_entries_prev_resource_time" ON "agimon_ai_po_audit_t_b4e38514_entries" USING btree ("partition","previous_resource_id","occurred_at" DESC NULLS LAST,"entry_id" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_audit_t_b4e38514_entries_occurred_at" ON "agimon_ai_po_audit_t_b4e38514_entries" USING btree ("occurred_at","entry_id");
