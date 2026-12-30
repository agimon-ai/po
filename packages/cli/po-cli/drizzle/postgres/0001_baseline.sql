CREATE TABLE "agimon_ai_po_cli_a387c28a_session_removal_entries" (
	"home_scope" text NOT NULL,
	"session_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"first_message" text NOT NULL,
	"created_at" text NOT NULL,
	"removed_at" bigint NOT NULL,
	"purge_after" bigint NOT NULL,
	"claimed_at" bigint,
	"snapshot" text,
	"cleanup" text
);

--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_cli_a387c28a_removal_session" ON "agimon_ai_po_cli_a387c28a_session_removal_entries" USING btree ("home_scope","session_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_cli_a387c28a_removal_workspace" ON "agimon_ai_po_cli_a387c28a_session_removal_entries" USING btree ("home_scope","workspace_id","removed_at");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_cli_a387c28a_removal_due" ON "agimon_ai_po_cli_a387c28a_session_removal_entries" USING btree ("home_scope","purge_after");
