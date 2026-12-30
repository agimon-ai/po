CREATE TABLE "agimon_ai_po_calenda_003c7c56_queue_sequence" (
	"id" bigint PRIMARY KEY NOT NULL,
	"value" bigint NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_calenda_003c7c56_queue_reservations" (
	"occurrence_id" text PRIMARY KEY NOT NULL,
	"data" text NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_calenda_003c7c56_queue_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"data" text NOT NULL,
	"expires_at" bigint
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_calenda_003c7c56_outbox" (
	"occurrence_id" text PRIMARY KEY NOT NULL,
	"data" text NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_calenda_003c7c56_events" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "agimon_ai_po_calenda_003c7c56_events_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"data" text NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_calenda_003c7c56_profile_grants" (
	"event_id" text PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL,
	"snapshot_digest" text NOT NULL,
	"data" text NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_calenda_003c7c56_occurrences" (
	"id" text PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"due_at" bigint NOT NULL,
	"data" text NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_calenda_003c7c56_notices" (
	"occurrence_id" text PRIMARY KEY NOT NULL,
	"data" text NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_calenda_003c7c56_worker_inbox" (
	"id" text PRIMARY KEY NOT NULL,
	"phase" text NOT NULL,
	"data" text NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_calenda_003c7c56_worker_receives" (
	"id" text PRIMARY KEY NOT NULL,
	"request_id" text NOT NULL
);

--> statement-breakpoint
CREATE INDEX "agimon_ai_po_calenda_003c7c56_queue_requests_expiry" ON "agimon_ai_po_calenda_003c7c56_queue_requests" USING btree ("expires_at") WHERE "agimon_ai_po_calenda_003c7c56_queue_requests"."expires_at" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_calenda_003c7c56_occurrences_unique" ON "agimon_ai_po_calenda_003c7c56_occurrences" USING btree ("event_id","revision","due_at");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_calenda_003c7c56_occurrences_event" ON "agimon_ai_po_calenda_003c7c56_occurrences" USING btree ("event_id","due_at","id");
--> statement-breakpoint
INSERT INTO agimon_ai_po_calenda_003c7c56_queue_sequence (id,value) VALUES (1,0)
