CREATE TABLE "agimon_ai_po_session_2163e67c_calls" (
	"sequence" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agimon_ai_po_session_2163e67c_calls_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"status" text NOT NULL,
	"record" text NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_session_2163e67c_calls_id" ON "agimon_ai_po_session_2163e67c_calls" USING btree ("id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_session_2163e67c_calls_session" ON "agimon_ai_po_session_2163e67c_calls" USING btree ("workspace_id","session_id","sequence");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_session_2163e67c_calls_running" ON "agimon_ai_po_session_2163e67c_calls" USING btree ("id") WHERE status='running';
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_session_2163e67c_calls_session_id" ON "agimon_ai_po_session_2163e67c_calls" USING btree ("session_id");
