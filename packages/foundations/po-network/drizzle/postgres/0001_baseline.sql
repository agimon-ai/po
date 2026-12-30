CREATE TABLE "agimon_ai_po_network_32181186_outbox" (
	"entry_seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agimon_ai_po_network_32181186_outbox_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"session_key" text NOT NULL,
	"delivery_id" text NOT NULL,
	"recipient_key" text NOT NULL,
	"kind" text NOT NULL,
	"prompt" text NOT NULL,
	"delivery_mode" text NOT NULL,
	"metadata_json" text NOT NULL,
	"state" text NOT NULL,
	"recipient_state" text,
	"held_at_admission" text,
	"created_at" bigint NOT NULL,
	"acknowledged_at" bigint
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_inbox" (
	"entry_seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agimon_ai_po_network_32181186_inbox_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"session_key" text NOT NULL,
	"delivery_id" text NOT NULL,
	"sender_key" text NOT NULL,
	"recipient_key" text NOT NULL,
	"kind" text NOT NULL,
	"prompt" text NOT NULL,
	"delivery_mode" text NOT NULL,
	"metadata_json" text NOT NULL,
	"state" text NOT NULL,
	"held_at_admission" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"consumed_at" bigint
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_reports" (
	"entry_seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agimon_ai_po_network_32181186_reports_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"report_key" text NOT NULL,
	"child_session_id" text,
	"episode" integer,
	"parent_session_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"state" text NOT NULL,
	"steers" integer DEFAULT 0 NOT NULL,
	"outcome" text,
	"text" text,
	"summary" text,
	"context_json" text,
	"revived_parent" integer DEFAULT 0 NOT NULL,
	"admit_failures" integer DEFAULT 0 NOT NULL,
	"delivery_id" text,
	"host_key" text,
	"host_payload" text,
	"reported_at" bigint,
	"updated_at" bigint NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_groups" (
	"group_id" text PRIMARY KEY NOT NULL,
	"owner_authority" text NOT NULL,
	"revision" integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_enrollments" (
	"group_id" text NOT NULL,
	"member_reference" text NOT NULL,
	CONSTRAINT "agimon_ai_po_network_32181186_enrollments_pk" PRIMARY KEY("group_id","member_reference")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_adoptions" (
	"source" text PRIMARY KEY NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_positions" (
	"position_id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"responsibility" text,
	"workspace_id" text NOT NULL,
	"role" text NOT NULL,
	"reports_to" text,
	"line_suspended" integer DEFAULT 0 NOT NULL,
	"holder_session_id" text,
	"tenure" integer DEFAULT 0 NOT NULL,
	"tenure_open" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"retired_at" bigint,
	CONSTRAINT "agimon_ai_po_network_32181186_positions_role" CHECK (role IN ('lead', 'member')),
	CONSTRAINT "agimon_ai_po_network_32181186_positions_line_suspended" CHECK (line_suspended IN (0, 1)),
	CONSTRAINT "agimon_ai_po_network_32181186_positions_tenure_open" CHECK (tenure_open IN (0, 1))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_tenures" (
	"position_id" text NOT NULL,
	"tenure" integer NOT NULL,
	"session_id" text NOT NULL,
	"started_at" bigint NOT NULL,
	"ended_at" bigint,
	"end_reason" text,
	CONSTRAINT "agimon_ai_po_network_32181186_tenures_pk" PRIMARY KEY("position_id","tenure"),
	CONSTRAINT "agimon_ai_po_network_32181186_tenures_end_reason" CHECK (end_reason IN ('replaced', 'untrusted', 'removed', 'retired'))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_chart" (
	"chart_id" integer PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	CONSTRAINT "agimon_ai_po_network_32181186_chart_chart_id" CHECK (chart_id = 1)
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_intents" (
	"scope" text NOT NULL,
	"attempt_id" text NOT NULL,
	"digest" text NOT NULL,
	"network_id" text NOT NULL,
	"host_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"receipt" text NOT NULL,
	"generation" bigint,
	"delegation_id" text,
	"parent_generation" bigint,
	"cancelled" integer DEFAULT 0 NOT NULL,
	"cursor" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_network_32181186_intents_pk" PRIMARY KEY("scope","attempt_id")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_controls" (
	"scope" text NOT NULL,
	"control_id" text NOT NULL,
	"digest" text NOT NULL,
	"applied" integer DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_network_32181186_controls_pk" PRIMARY KEY("scope","control_id")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_replays" (
	"signature" text PRIMARY KEY NOT NULL,
	"expires_at" bigint NOT NULL,
	"host_id" text
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_network_32181186_replay_meta" (
	"id" integer PRIMARY KEY NOT NULL,
	"total" integer
);

--> statement-breakpoint
ALTER TABLE "agimon_ai_po_network_32181186_enrollments" ADD CONSTRAINT "agimon_ai_po_network_32181186_enrollments_group_id_agi_bcb4ffb7" FOREIGN KEY ("group_id") REFERENCES "agimon_ai_po_network_32181186_groups"("group_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agimon_ai_po_network_32181186_positions" ADD CONSTRAINT "agimon_ai_po_network_32181186_positions_reports_to_agi_6c4951b0" FOREIGN KEY ("reports_to") REFERENCES "agimon_ai_po_network_32181186_positions"("position_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agimon_ai_po_network_32181186_tenures" ADD CONSTRAINT "agimon_ai_po_network_32181186_tenures_position_id_agim_6093ae0a" FOREIGN KEY ("position_id") REFERENCES "agimon_ai_po_network_32181186_positions"("position_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_network_32181186_outbox_delivery" ON "agimon_ai_po_network_32181186_outbox" USING btree ("session_key","delivery_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_outbox_kind_created" ON "agimon_ai_po_network_32181186_outbox" USING btree ("session_key","kind","created_at" DESC NULLS LAST,"delivery_id" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_outbox_sequence" ON "agimon_ai_po_network_32181186_outbox" USING btree ("session_key","entry_seq");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_outbox_history" ON "agimon_ai_po_network_32181186_outbox" USING btree ("session_key","created_at","delivery_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_outbox_unsettled" ON "agimon_ai_po_network_32181186_outbox" USING btree ("session_key","entry_seq") WHERE state != 'revoked' AND (recipient_state IS NULL OR recipient_state NOT IN ('admitted','recovery_required','revoked'));
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_network_32181186_inbox_delivery" ON "agimon_ai_po_network_32181186_inbox" USING btree ("session_key","delivery_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_inbox_sequence" ON "agimon_ai_po_network_32181186_inbox" USING btree ("session_key","entry_seq");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_inbox_state" ON "agimon_ai_po_network_32181186_inbox" USING btree ("session_key","state","entry_seq");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_inbox_history" ON "agimon_ai_po_network_32181186_inbox" USING btree ("session_key","created_at","delivery_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_network_32181186_report_key" ON "agimon_ai_po_network_32181186_reports" USING btree ("report_key");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_reports_child" ON "agimon_ai_po_network_32181186_reports" USING btree ("child_session_id","episode");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_reports_parent" ON "agimon_ai_po_network_32181186_reports" USING btree ("parent_session_id","state");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_network_32181186_reports_host" ON "agimon_ai_po_network_32181186_reports" USING btree ("host_key") WHERE host_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_reports_pending" ON "agimon_ai_po_network_32181186_reports" USING btree ("parent_session_id",(delivery_id IS NULL),"delivery_id","reported_at","entry_seq") WHERE state='reported';
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_reports_revived" ON "agimon_ai_po_network_32181186_reports" USING btree ("revived_parent","parent_session_id") WHERE state='reported';
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_network_32181186_one_lead" ON "agimon_ai_po_network_32181186_positions" USING btree ("workspace_id") WHERE role='lead' AND retired_at IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_network_32181186_one_seat" ON "agimon_ai_po_network_32181186_positions" USING btree ("holder_session_id") WHERE holder_session_id IS NOT NULL AND retired_at IS NULL;
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_placement_quota" ON "agimon_ai_po_network_32181186_intents" USING btree ("scope","kind","created_at");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_replay_expiry" ON "agimon_ai_po_network_32181186_replays" USING btree ("expires_at","signature");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_network_32181186_replay_host_expiry" ON "agimon_ai_po_network_32181186_replays" USING btree ("host_id","expires_at");
--> statement-breakpoint
INSERT INTO agimon_ai_po_network_32181186_chart (chart_id,revision) VALUES (1,0)
--> statement-breakpoint
INSERT INTO agimon_ai_po_network_32181186_replay_meta (id,total) VALUES (1,NULL)
