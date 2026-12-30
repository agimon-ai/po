CREATE TABLE "agimon_ai_po_intelli_d161da7b_objectives" (
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"objective_id" text NOT NULL,
	"revision" integer NOT NULL,
	"retired_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_objectives_pk" PRIMARY KEY("owner_type","owner_id","objective_id"),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_objectives_check_0" CHECK (owner_type IN ('organization', 'workspace', 'position'))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_revisions" (
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"objective_id" text NOT NULL,
	"revision" integer NOT NULL,
	"measure" text NOT NULL,
	"unit" text NOT NULL,
	"kind" text NOT NULL,
	"start_value" double precision NOT NULL,
	"target" double precision NOT NULL,
	"done_condition" text NOT NULL,
	"required_evidence" text NOT NULL,
	"period" text,
	"time_zone" text,
	"deadline" text,
	"number_source" text NOT NULL,
	"parent_owner_type" text,
	"parent_owner_id" text,
	"parent_objective_id" text,
	"reason" text NOT NULL,
	"approved_by" text NOT NULL,
	"decision_id" text,
	"created_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_revisions_pk" PRIMARY KEY("owner_type","owner_id","objective_id","revision"),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_revisions_check_0" CHECK (kind IN ('count', 'level')),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_revisions_check_1" CHECK (period IN ('daily', 'weekly', 'monthly')),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_revisions_check_2" CHECK (number_source IN ('own', 'children')),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_revisions_check_6" CHECK (target > start_value),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_revisions_check_7" CHECK ((period IS NULL) <> (deadline IS NULL)),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_revisions_check_8" CHECK ((period IS NULL) = (time_zone IS NULL)),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_revisions_check_9" CHECK ((parent_owner_type IS NULL) = (parent_owner_id IS NULL)),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_revisions_check_10" CHECK ((parent_owner_type IS NULL) = (parent_objective_id IS NULL))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_readings" (
	"reading_id" text PRIMARY KEY NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"objective_id" text NOT NULL,
	"revision" integer NOT NULL,
	"period_start" bigint NOT NULL,
	"period_end" bigint NOT NULL,
	"amount" double precision NOT NULL,
	"proof" text NOT NULL,
	"proof_by" text,
	"proof_at" bigint,
	"evidence_key" text NOT NULL,
	"source_id" text NOT NULL,
	"position_id" text,
	"tenure" integer,
	"session_id" text,
	"import_receipt_id" text,
	"replaced_by" text,
	"recorded_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_readings_check_0" CHECK (proof IN ('claimed', 'entered', 'measured', 'checked', 'confirmed')),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_readings_check_3" CHECK (period_end > period_start),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_readings_check_4" CHECK ((position_id IS NULL) = (tenure IS NULL))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_decisions" (
	"decision_id" text PRIMARY KEY NOT NULL,
	"item_revision" integer NOT NULL,
	"kind" text NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"objective_id" text NOT NULL,
	"change_json" text NOT NULL,
	"basis_json" text NOT NULL,
	"digest" text NOT NULL,
	"reason" text NOT NULL,
	"evidence_json" text NOT NULL,
	"author_position_id" text NOT NULL,
	"author_tenure" integer NOT NULL,
	"asked_position_id" text,
	"asked_tenure" integer,
	"asked_at" bigint NOT NULL,
	"moves_up_at" bigint,
	"state" text NOT NULL,
	"decided_by" text,
	"decided_at" bigint,
	"outcome_reason" text,
	"replaced_by" text,
	"created_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_decisions_check_0" CHECK (kind IN ('create', 'change', 'retire', 'confirm')),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_decisions_check_1" CHECK (state IN ('waiting', 'applied', 'declined', 'cancelled')),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_decisions_check_3" CHECK ((asked_position_id IS NULL) = (asked_tenure IS NULL)),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_decisions_check_4" CHECK (asked_position_id IS NULL OR asked_position_id <> author_position_id),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_decisions_check_5" CHECK ((state = 'waiting') = (decided_at IS NULL))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_rules" (
	"scope_type" text NOT NULL,
	"scope_id" text NOT NULL,
	"revision" integer NOT NULL,
	"rules_json" text NOT NULL,
	"approved_by" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_rules_pk" PRIMARY KEY("scope_type","scope_id","revision"),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_rules_check_0" CHECK (scope_type IN ('organization', 'workspace', 'position'))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_reports" (
	"position_id" text NOT NULL,
	"period_start" bigint NOT NULL,
	"period_end" bigint NOT NULL,
	"version" integer NOT NULL,
	"body_json" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_reports_pk" PRIMARY KEY("position_id","period_start","version")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_lessons" (
	"lesson_id" text PRIMARY KEY NOT NULL,
	"position_id" text NOT NULL,
	"tenure" integer NOT NULL,
	"owner_type" text,
	"owner_id" text,
	"objective_id" text,
	"lesson" text NOT NULL,
	"evidence_json" text NOT NULL,
	"retired_at" bigint,
	"created_at" bigint NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_daily_reviews" (
	"position_id" text NOT NULL,
	"review_day" text NOT NULL,
	"outcome" text NOT NULL,
	"tenure" integer,
	"detail_json" text NOT NULL,
	"recorded_at" bigint NOT NULL,
	"measurement_disposition" text DEFAULT 'unknown' NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_daily_reviews_pk" PRIMARY KEY("position_id","review_day"),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_daily_reviews_check_0" CHECK (outcome IN ('reviewed', 'missed')),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_daily_reviews_check_1" CHECK (measurement_disposition IN ('unknown','measured','measurement_unavailable','blocked','missed','not_applicable'))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_views" (
	"position_id" text NOT NULL,
	"view_id" text NOT NULL,
	"version" integer NOT NULL,
	"tenure" integer NOT NULL,
	"title" text NOT NULL,
	"html" text NOT NULL,
	"objectives_json" text NOT NULL,
	"removed" integer NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_views_pk" PRIMARY KEY("position_id","view_id","version"),
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_views_check_0" CHECK (removed IN (0, 1))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_corrections" (
	"correction_id" text PRIMARY KEY NOT NULL,
	"position_id" text NOT NULL,
	"view_id" text NOT NULL,
	"view_version" integer NOT NULL,
	"view_title" text NOT NULL,
	"text" text NOT NULL,
	"written_at" bigint NOT NULL,
	"answer" text,
	"answered_at" bigint,
	"answered_tenure" integer,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_corrections_check_0" CHECK ((answer IS NULL) = (answered_at IS NULL) AND (answer IS NULL) = (answered_tenure IS NULL))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_graph_generations" (
	"partition_id" text PRIMARY KEY NOT NULL,
	"generation" bigint NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_graph_sources" (
	"partition_id" text NOT NULL,
	"source_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"coverage" text NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_graph_sources_pk" PRIMARY KEY("partition_id","source_id")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_graph_nodes" (
	"partition_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"source_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"payload" text NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_graph_nodes_pk" PRIMARY KEY("partition_id","generation","source_id","ordinal")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_graph_edges" (
	"partition_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"source_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"payload" text NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_graph_edges_pk" PRIMARY KEY("partition_id","generation","source_id","ordinal")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_intelli_d161da7b_graph_findings" (
	"partition_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"source_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"payload" text NOT NULL,
	CONSTRAINT "agimon_ai_po_intelli_d161da7b_graph_findings_pk" PRIMARY KEY("partition_id","generation","source_id","ordinal")
);

--> statement-breakpoint
ALTER TABLE "agimon_ai_po_intelli_d161da7b_revisions" ADD CONSTRAINT "agimon_ai_po_intelli_d161da7b_revisions_fk_4" FOREIGN KEY ("owner_type","owner_id","objective_id") REFERENCES "agimon_ai_po_intelli_d161da7b_objectives"("owner_type","owner_id","objective_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agimon_ai_po_intelli_d161da7b_revisions" ADD CONSTRAINT "agimon_ai_po_intelli_d161da7b_revisions_fk_5" FOREIGN KEY ("parent_owner_type","parent_owner_id","parent_objective_id") REFERENCES "agimon_ai_po_intelli_d161da7b_objectives"("owner_type","owner_id","objective_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agimon_ai_po_intelli_d161da7b_readings" ADD CONSTRAINT "agimon_ai_po_intelli_d161da7b_readings_fk_1" FOREIGN KEY ("replaced_by") REFERENCES "agimon_ai_po_intelli_d161da7b_readings"("reading_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agimon_ai_po_intelli_d161da7b_readings" ADD CONSTRAINT "agimon_ai_po_intelli_d161da7b_readings_fk_2" FOREIGN KEY ("owner_type","owner_id","objective_id","revision") REFERENCES "agimon_ai_po_intelli_d161da7b_revisions"("owner_type","owner_id","objective_id","revision") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agimon_ai_po_intelli_d161da7b_decisions" ADD CONSTRAINT "agimon_ai_po_intelli_d161da7b_decisions_fk_2" FOREIGN KEY ("replaced_by") REFERENCES "agimon_ai_po_intelli_d161da7b_decisions"("decision_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_intelli_d161da7b_children" ON "agimon_ai_po_intelli_d161da7b_revisions" USING btree ("parent_owner_type","parent_owner_id","parent_objective_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_intelli_d161da7b_import_once" ON "agimon_ai_po_intelli_d161da7b_readings" USING btree ("import_receipt_id") WHERE import_receipt_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_intelli_d161da7b_period" ON "agimon_ai_po_intelli_d161da7b_readings" USING btree ("owner_type","owner_id","objective_id","period_start");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_intelli_d161da7b_evidence" ON "agimon_ai_po_intelli_d161da7b_readings" USING btree ("evidence_key");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_intelli_d161da7b_waiting" ON "agimon_ai_po_intelli_d161da7b_decisions" USING btree ("asked_position_id","moves_up_at") WHERE state = 'waiting';
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_intelli_d161da7b_position_lessons" ON "agimon_ai_po_intelli_d161da7b_lessons" USING btree ("position_id","created_at");
