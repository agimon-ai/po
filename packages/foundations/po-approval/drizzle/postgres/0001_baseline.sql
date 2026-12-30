CREATE TABLE "agimon_ai_po_approva_e6c1ec47_requests" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "agimon_ai_po_approva_e6c1ec47_requests_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"tool_call_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"requirement" text NOT NULL,
	"description_json" text NOT NULL,
	"input_json" text,
	"argument_format" text,
	"state" text NOT NULL,
	"reason" text,
	"result_json" text,
	"revision" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"decided_at" bigint,
	"finished_at" bigint,
	"delivered_at" bigint,
	"feedback" text,
	"approver_workspace_id" text,
	"approver_incumbent_session_id" text,
	"authority_grant_id" text,
	"authority_grant_revision" bigint,
	"decision_mode" text,
	"decided_by" text,
	"content_digest" text,
	"artifact_pins_json" text,
	"idempotency_key" text,
	"origin_workspace_id" text,
	"coordinator_workspace_id" text,
	"delegation_authority_epoch" bigint,
	"coordination_revision" bigint,
	"quarantined" bigint,
	"conflict_key" text,
	"correlation_id" text,
	"decided_channel" text,
	"review_binding_json" text,
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_requests_rowid" UNIQUE("rowid"),
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_requests_kind" CHECK ("agimon_ai_po_approva_e6c1ec47_requests"."kind" IN ('tool', 'member', 'grant', 'escalation', 'review')),
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_requests_requirement" CHECK ("agimon_ai_po_approva_e6c1ec47_requests"."requirement" IN ('ask', 'human')),
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_requests_argument_format" CHECK ("agimon_ai_po_approva_e6c1ec47_requests"."argument_format" = 'positional'),
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_requests_state" CHECK ("agimon_ai_po_approva_e6c1ec47_requests"."state" IN ('pending', 'approved', 'running', 'succeeded', 'failed', 'denied', 'withdrawn', 'cancelled', 'interrupted'))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_approva_e6c1ec47_hook_grants" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "agimon_ai_po_approva_e6c1ec47_hook_grants_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"approval_id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"owner" text NOT NULL,
	"operation_kind" text NOT NULL,
	"operation_name" text NOT NULL,
	"pin" text NOT NULL,
	"caller" text,
	"expires_at" bigint NOT NULL,
	"state" text NOT NULL,
	"created_at" bigint NOT NULL,
	"spent_at" bigint,
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_hook_grants_rowid" UNIQUE("rowid"),
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_hook_grants_state" CHECK ("agimon_ai_po_approva_e6c1ec47_hook_grants"."state" IN ('minted', 'spent', 'expired'))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_approva_e6c1ec47_review_receipts" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "agimon_ai_po_approva_e6c1ec47_review_receipts_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"approval_id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"owner" text NOT NULL,
	"purpose" text NOT NULL,
	"target_hash" text NOT NULL,
	"content_hash" text NOT NULL,
	"review_digest" text NOT NULL,
	"policy_revision" text NOT NULL,
	"binding_version" integer NOT NULL,
	"decision" text NOT NULL,
	"decided_by" text NOT NULL,
	"decided_channel" text NOT NULL,
	"decided_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"revoked_at" bigint,
	"revoked_by" text,
	"feedback" text,
	"revision" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_review_receipts_rowid" UNIQUE("rowid"),
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_review_receipts_decision" CHECK ("agimon_ai_po_approva_e6c1ec47_review_receipts"."decision" IN ('approved', 'denied'))
);

--> statement-breakpoint
ALTER TABLE "agimon_ai_po_approva_e6c1ec47_review_receipts" ADD CONSTRAINT "agimon_ai_po_approva_e6c1ec47_receipts_request" FOREIGN KEY ("approval_id") REFERENCES "agimon_ai_po_approva_e6c1ec47_requests"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_approva_e6c1ec47_requests_session_state" ON "agimon_ai_po_approva_e6c1ec47_requests" USING btree ("session_id","state");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_approva_e6c1ec47_requests_session_idempotency" ON "agimon_ai_po_approva_e6c1ec47_requests" USING btree ("session_id","idempotency_key") WHERE idempotency_key IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_approva_e6c1ec47_requests_session_pending_conflict" ON "agimon_ai_po_approva_e6c1ec47_requests" USING btree ("session_id","conflict_key") WHERE state = 'pending' AND conflict_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_approva_e6c1ec47_requests_session_correlation" ON "agimon_ai_po_approva_e6c1ec47_requests" USING btree ("session_id","correlation_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_approva_e6c1ec47_hook_grants_lookup" ON "agimon_ai_po_approva_e6c1ec47_hook_grants" USING btree ("session_id","owner","operation_name","pin","state","expires_at");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_approva_e6c1ec47_hook_grants_minted" ON "agimon_ai_po_approva_e6c1ec47_hook_grants" USING btree ("session_id","expires_at") WHERE state='minted';
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_approva_e6c1ec47_review_receipts_lookup" ON "agimon_ai_po_approva_e6c1ec47_review_receipts" USING btree ("session_id","owner","purpose","target_hash","review_digest");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_approva_e6c1ec47_review_receipts_active" ON "agimon_ai_po_approva_e6c1ec47_review_receipts" USING btree ("session_id","owner","purpose","target_hash","review_digest") WHERE revoked_at IS NULL;
