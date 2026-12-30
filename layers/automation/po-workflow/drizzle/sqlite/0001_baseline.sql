CREATE TABLE `agimon_ai_po_workflo_032657d5_runs` (
	`run_id` text PRIMARY KEY NOT NULL,
	`authority_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`run_key` text NOT NULL,
	`lineage_id` text NOT NULL,
	`generation` integer NOT NULL,
	`owner_session_id` text NOT NULL,
	`lifecycle` text NOT NULL,
	`active` integer NOT NULL,
	`revision` integer NOT NULL,
	`configuration` text NOT NULL,
	`context` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`tombstoned_at` integer
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_runs_generation` ON `agimon_ai_po_workflo_032657d5_runs` (`authority_id`,`workspace_id`,`run_key`,"generation" DESC);
--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_workflo_032657d5_runs_lineage` ON `agimon_ai_po_workflo_032657d5_runs` (`lineage_id`,`generation`);
--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_workflo_032657d5_runs_active_key` ON `agimon_ai_po_workflo_032657d5_runs` (`authority_id`,`workspace_id`,`run_key`) WHERE active = 1;
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_runs_scope` ON `agimon_ai_po_workflo_032657d5_runs` (`authority_id`,`workspace_id`,`lifecycle`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_admissions` (
	`admission_id` text PRIMARY KEY NOT NULL,
	`authority_id` text NOT NULL,
	`launcher_session_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`request_hash` text NOT NULL,
	`run_id` text,
	`rejection` text,
	`intent` text,
	`settlement` text,
	`delivered_at` integer,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_workflo_032657d5_admissions_attempt` ON `agimon_ai_po_workflo_032657d5_admissions` (`authority_id`,`launcher_session_id`,`attempt_id`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_admissions_run` ON `agimon_ai_po_workflo_032657d5_admissions` (`run_id`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_admissions_undelivered` ON `agimon_ai_po_workflo_032657d5_admissions` (`authority_id`) WHERE settlement IS NOT NULL AND delivered_at IS NULL;
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_owners` (
	`authority_id` text NOT NULL,
	`owner` text NOT NULL,
	`token` text NOT NULL,
	`fence` integer NOT NULL,
	`activated_at` integer NOT NULL,
	PRIMARY KEY(`authority_id`, `owner`)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_claims` (
	`authority_id` text NOT NULL,
	`resource_key` text NOT NULL,
	`purpose` text NOT NULL,
	`acquisition_id` text NOT NULL,
	`owner` text NOT NULL,
	`fence` integer NOT NULL,
	`state` text NOT NULL,
	`expires_at` integer NOT NULL,
	`run_id` text,
	`expected_revision` integer,
	`detail` text,
	PRIMARY KEY(`authority_id`, `resource_key`)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_attempts` (
	`attempt_id` text PRIMARY KEY NOT NULL,
	`identity_key` text NOT NULL,
	`run_id` text NOT NULL,
	`job` text NOT NULL,
	`matrix_index` integer,
	`step` text NOT NULL,
	`retry` integer NOT NULL,
	`child_invocation_id` text,
	`state` text NOT NULL,
	`session_id` text,
	`outcome` text,
	`allowed_restart_targets` text NOT NULL,
	`execution_ref` text,
	`wait` text,
	`resume_epoch` integer NOT NULL,
	`result` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`nudges` integer DEFAULT 0 NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_workflo_032657d5_attempts_identity` ON `agimon_ai_po_workflo_032657d5_attempts` (`identity_key`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_attempts_run_state` ON `agimon_ai_po_workflo_032657d5_attempts` (`run_id`,`state`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_attempts_session` ON `agimon_ai_po_workflo_032657d5_attempts` (`session_id`) WHERE session_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_events` (
	`run_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`kind` text NOT NULL,
	`payload` text NOT NULL,
	`operation_key` text,
	`actor` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`run_id`, `sequence`)
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_workflo_032657d5_events_operation` ON `agimon_ai_po_workflo_032657d5_events` (`run_id`,`operation_key`) WHERE operation_key IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_leads` (
	`lineage_id` text NOT NULL,
	`lead_key` text NOT NULL,
	`run_id` text NOT NULL,
	`revision` integer NOT NULL,
	`state` text NOT NULL,
	`accepted_attempt_id` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`lineage_id`, `lead_key`)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_invocations` (
	`invocation_id` text PRIMARY KEY NOT NULL,
	`lineage_id` text NOT NULL,
	`lead_key` text NOT NULL,
	`job` text NOT NULL,
	`state` text NOT NULL,
	`record` text NOT NULL,
	`sequence` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_invocations_lead` ON `agimon_ai_po_workflo_032657d5_invocations` (`lineage_id`,`lead_key`,`sequence`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_artifact_versions` (
	`version_id` text PRIMARY KEY NOT NULL,
	`lineage_id` text NOT NULL,
	`run_id` text NOT NULL,
	`path` text NOT NULL,
	`seq` integer NOT NULL,
	`sha` text NOT NULL,
	`size` integer NOT NULL,
	`mtime_ms` real,
	`object_key` text,
	`writer` text NOT NULL,
	`created_at` integer NOT NULL,
	`swept_at` integer
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_workflo_032657d5_artifact_versions_seq` ON `agimon_ai_po_workflo_032657d5_artifact_versions` (`lineage_id`,`path`,`seq`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_versions_object` ON `agimon_ai_po_workflo_032657d5_artifact_versions` (`lineage_id`,`object_key`) WHERE object_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_versions_unswept` ON `agimon_ai_po_workflo_032657d5_artifact_versions` (`lineage_id`,`path`,`seq`) WHERE swept_at IS NULL AND object_key IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_artifacts` (
	`lineage_id` text NOT NULL,
	`path` text NOT NULL,
	`head_version_id` text NOT NULL,
	`head_seq` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`lineage_id`, `path`)
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_artifacts_head` ON `agimon_ai_po_workflo_032657d5_artifacts` (`head_version_id`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_artifact_refs` (
	`version_id` text NOT NULL,
	`kind` text NOT NULL,
	`owner` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`version_id`, `kind`, `owner`)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_assignments` (
	`lineage_id` text NOT NULL,
	`assignment_id` text NOT NULL,
	`invocation_id` text NOT NULL,
	`job` text NOT NULL,
	`descriptor` text NOT NULL,
	`descriptor_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`lineage_id`, `assignment_id`)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_dynamic_runs` (
	`record_id` text PRIMARY KEY NOT NULL,
	`authority_id` text NOT NULL,
	`owner_session_id` text NOT NULL,
	`source` text NOT NULL,
	`source_hash` text NOT NULL,
	`status` text NOT NULL,
	`state` text NOT NULL,
	`revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_dynamic_created` ON `agimon_ai_po_workflo_032657d5_dynamic_runs` (`authority_id`,`created_at`,`record_id`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_dynamic_owner_created` ON `agimon_ai_po_workflo_032657d5_dynamic_runs` (`authority_id`,`owner_session_id`,`created_at`,`record_id`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_workflo_032657d5_dynamic_runs_owner` ON `agimon_ai_po_workflo_032657d5_dynamic_runs` (`authority_id`,`owner_session_id`,`status`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_workflo_032657d5_dynamic_steps` (
	`record_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`path` text NOT NULL,
	`call_kind` text NOT NULL,
	`call_index` integer NOT NULL,
	`prompt_hash` text,
	`result` text,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`record_id`, `ordinal`, `path`, `call_kind`, `call_index`)
);

