CREATE TABLE "agimon_ai_po_registr_195dae0f_open_sessions" (
	"home_scope" text NOT NULL,
	"session_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"revision" bigint NOT NULL,
	"workspace_id" text NOT NULL,
	"parent_session_id" text,
	"coordinator_session_id" text,
	"cwd" text NOT NULL,
	"grouping_root" text,
	"repo_root" text,
	"groups" text NOT NULL,
	"assistant_id" text,
	"assistant_revision" bigint,
	"applied_profile" text,
	"recovery" text NOT NULL,
	"summary" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_registr_195dae0f_ports" (
	"authority_scope" text NOT NULL,
	"lease_id" text NOT NULL,
	"owner_kind" text NOT NULL,
	"owner_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"metadata" text,
	"port" bigint NOT NULL,
	"service_key" text NOT NULL,
	"claim_token_hash" text NOT NULL,
	"state" text NOT NULL,
	"expires_at" bigint,
	"process_lease_id" text
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_registr_195dae0f_processes" (
	"authority_scope" text NOT NULL,
	"lease_id" text NOT NULL,
	"owner_kind" text NOT NULL,
	"owner_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"metadata" text,
	"resource_key" text,
	"lease_token_hash" text NOT NULL,
	"pid" bigint NOT NULL,
	"process_start_id" text NOT NULL,
	"pgid" bigint,
	"is_group_leader" bigint NOT NULL,
	"state" text NOT NULL,
	"command_summary" text NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_registr_195dae0f_runtime_locks" (
	"authority_scope" text NOT NULL,
	"lock_key" text NOT NULL,
	"owner_id" text NOT NULL,
	"fencing_token" bigint NOT NULL,
	"lock_token_hash" text NOT NULL,
	"state" text NOT NULL,
	"expires_at" bigint,
	"process_lease_id" text
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_registr_195dae0f_fences" (
	"authority_scope" text NOT NULL,
	"lock_key" text NOT NULL,
	"fencing_token" bigint NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_registr_195dae0f_transfers" (
	"transfer_id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"source_home" text NOT NULL,
	"dest_home" text NOT NULL,
	"source_generation" bigint NOT NULL,
	"state" text NOT NULL,
	"manifest" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_registr_195dae0f_open_sessions_session_id" ON "agimon_ai_po_registr_195dae0f_open_sessions" USING btree ("home_scope","session_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_registr_195dae0f_open_sessions_workspace_id" ON "agimon_ai_po_registr_195dae0f_open_sessions" USING btree ("home_scope","workspace_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_registr_195dae0f_open_sessions_parent_session_id" ON "agimon_ai_po_registr_195dae0f_open_sessions" USING btree ("home_scope","parent_session_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_registr_195dae0f_open_sessions_coordinato_76217a30" ON "agimon_ai_po_registr_195dae0f_open_sessions" USING btree ("home_scope","coordinator_session_id");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_registr_195dae0f_open_sessions_updated_at" ON "agimon_ai_po_registr_195dae0f_open_sessions" USING btree ("home_scope","updated_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_registr_195dae0f_ports_port" ON "agimon_ai_po_registr_195dae0f_ports" USING btree ("authority_scope","port");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_registr_195dae0f_ports_lease_id" ON "agimon_ai_po_registr_195dae0f_ports" USING btree ("authority_scope","lease_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_registr_195dae0f_ports_service_key" ON "agimon_ai_po_registr_195dae0f_ports" USING btree ("authority_scope","service_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_registr_195dae0f_processes_lease_id" ON "agimon_ai_po_registr_195dae0f_processes" USING btree ("authority_scope","lease_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_registr_195dae0f_processes_resource_key" ON "agimon_ai_po_registr_195dae0f_processes" USING btree ("authority_scope","resource_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_registr_195dae0f_runtime_locks_lock_key" ON "agimon_ai_po_registr_195dae0f_runtime_locks" USING btree ("authority_scope","lock_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "agimon_ai_po_registr_195dae0f_fences_lock_key" ON "agimon_ai_po_registr_195dae0f_fences" USING btree ("authority_scope","lock_key");
