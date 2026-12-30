CREATE TABLE "agimon_ai_po_wake_11ff0cda_opportunities" (
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"item_id" text NOT NULL,
	"owner_principal" text NOT NULL,
	"partition_key" text NOT NULL,
	"opportunity_key" text NOT NULL,
	"evidence_revision" text NOT NULL,
	"status" text NOT NULL,
	"idempotency_key" text,
	"reservation_token" text,
	"reservation_expires_at" bigint,
	"eligible_at" bigint NOT NULL,
	"expires_at" bigint,
	"reserved_at" bigint,
	"submitted_at" bigint,
	"acknowledged_at" bigint,
	"expired_at" bigint,
	"updated_at" bigint NOT NULL,
	"owner_requested" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_opportunities_pk" PRIMARY KEY("workspace_id","session_id","item_id"),
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_opportunities_status_check" CHECK ((status IN ('eligible', 'reserved', 'submitted', 'acknowledged', 'expired'))),
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_opportunities_owner_requested_check" CHECK ((owner_requested IN (0, 1)))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_wake_11ff0cda_dispositions" (
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"request_id" text NOT NULL,
	"item_id" text NOT NULL,
	"expected_revision" text NOT NULL,
	"action" text NOT NULL,
	"owner_principal" text NOT NULL,
	"until_at" bigint,
	"created_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_dispositions_pk" PRIMARY KEY("workspace_id","session_id","request_id"),
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_dispositions_action_check" CHECK ((action IN ('dismiss', 'snooze'))),
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_dispositions_check_check" CHECK (((action = 'snooze' AND until_at IS NOT NULL) OR (action = 'dismiss' AND until_at IS NULL)))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_wake_11ff0cda_retries" (
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"item_id" text NOT NULL,
	"evidence_revision" text NOT NULL,
	"attempt_count" integer NOT NULL,
	"next_attempt_at" bigint,
	"failure_class" text NOT NULL,
	"reservation_expires_at" bigint,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_retries_pk" PRIMARY KEY("workspace_id","session_id","item_id","evidence_revision"),
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_retries_attempt_count_check" CHECK ((attempt_count >= 0)),
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_retries_failure_class_check" CHECK ((failure_class IN ('transient', 'revoked', 'invalid_authority', 'schema_violation', 'expired')))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_wake_11ff0cda_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_wake_11ff0cda_deadlines" (
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"slot" text NOT NULL,
	"at" bigint NOT NULL,
	"request_id" text NOT NULL,
	"prompt" text,
	"origin" text,
	"profile" text,
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_deadlines_pk" PRIMARY KEY("workspace_id","session_id","slot"),
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_deadlines_slot_check" CHECK ((slot IN ('reminder', 'routine', 'self', 'recovery'))),
	CONSTRAINT "agimon_ai_po_wake_11ff0cda_deadlines_origin_check" CHECK ((origin IN ('agent', 'model')))
);

--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_wake_11ff0cda_opportunities_1_unique" ON "agimon_ai_po_wake_11ff0cda_opportunities" USING btree ("workspace_id","session_id","opportunity_key","evidence_revision");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_wake_11ff0cda_opportunities_2_unique" ON "agimon_ai_po_wake_11ff0cda_opportunities" USING btree ("workspace_id","session_id","idempotency_key");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_wake_11ff0cda_opportunities_session" ON "agimon_ai_po_wake_11ff0cda_opportunities" USING btree ("session_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_wake_11ff0cda_opportunities_status" ON "agimon_ai_po_wake_11ff0cda_opportunities" USING btree ("workspace_id","session_id","status","reservation_expires_at");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_wake_11ff0cda_opportunities_delivered" ON "agimon_ai_po_wake_11ff0cda_opportunities" USING btree ("workspace_id","session_id","owner_principal","submitted_at");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_wake_11ff0cda_opportunities_key" ON "agimon_ai_po_wake_11ff0cda_opportunities" USING btree ("workspace_id","session_id","opportunity_key");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_wake_11ff0cda_dispositions_session" ON "agimon_ai_po_wake_11ff0cda_dispositions" USING btree ("session_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_wake_11ff0cda_dispositions_item" ON "agimon_ai_po_wake_11ff0cda_dispositions" USING btree ("workspace_id","session_id","item_id","expected_revision");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_wake_11ff0cda_retries_session" ON "agimon_ai_po_wake_11ff0cda_retries" USING btree ("session_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_wake_11ff0cda_retries_due" ON "agimon_ai_po_wake_11ff0cda_retries" USING btree ("next_attempt_at");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_wake_11ff0cda_deadlines_due" ON "agimon_ai_po_wake_11ff0cda_deadlines" USING btree ("at","slot");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_wake_11ff0cda_deadlines_session" ON "agimon_ai_po_wake_11ff0cda_deadlines" USING btree ("session_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_wake_11ff0cda_deadlines_at" ON "agimon_ai_po_wake_11ff0cda_deadlines" USING btree ("at");
