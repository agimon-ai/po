ALTER TABLE "agimon_ai_po_workflo_032657d5_runs" ADD COLUMN "launcher_session_id" text;
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_workflo_032657d5_runs_owner" ON "agimon_ai_po_workflo_032657d5_runs" USING btree ("authority_id","owner_session_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_workflo_032657d5_runs_launcher" ON "agimon_ai_po_workflo_032657d5_runs" USING btree ("authority_id","launcher_session_id");
