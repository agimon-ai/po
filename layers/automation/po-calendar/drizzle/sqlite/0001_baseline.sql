CREATE TABLE `agimon_ai_po_calenda_003c7c56_index_state` (
	`name` text PRIMARY KEY NOT NULL,
	`cursor` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_actionable_deadlines` (
	`occurrence_id` text PRIMARY KEY NOT NULL,
	`phase` text NOT NULL,
	`deadline_ms` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_event_lanes` (
	`event_id` text PRIMARY KEY NOT NULL,
	`setup` text NOT NULL,
	`host` text NOT NULL,
	`session_id` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_pending_jobs` (
	`occurrence_id` text PRIMARY KEY NOT NULL,
	`event_id` text NOT NULL,
	`lane` text NOT NULL,
	`sequence` integer NOT NULL,
	`workspace` text NOT NULL,
	`principal` text NOT NULL,
	`external_eligible` integer NOT NULL,
	`local_wake_eligible` integer NOT NULL,
	`local_pinned_session_id` text NOT NULL,
	`local_unclaimable` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_pending_wakes` (
	`occurrence_id` text PRIMARY KEY NOT NULL,
	`wake_due_at` integer NOT NULL,
	`retry_attempts` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_lane_worker_scopes` (
	`session_id` text NOT NULL,
	`setup` text NOT NULL,
	`host` text NOT NULL,
	`security_scope` text NOT NULL,
	`workspace` text NOT NULL,
	`principal` text NOT NULL,
	`next_retry_at_ms` integer NOT NULL,
	PRIMARY KEY(`setup`, `host`, `security_scope`, `session_id`)
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_queue_sequence` (
	`id` integer PRIMARY KEY NOT NULL,
	`value` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_queue_reservations` (
	`occurrence_id` text PRIMARY KEY NOT NULL,
	`data` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_queue_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`data` text NOT NULL,
	`expires_at` integer
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_calenda_003c7c56_queue_requests_expiry` ON `agimon_ai_po_calenda_003c7c56_queue_requests` (`expires_at`) WHERE "agimon_ai_po_calenda_003c7c56_queue_requests"."expires_at" is not null;
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_outbox` (
	`occurrence_id` text PRIMARY KEY NOT NULL,
	`data` text NOT NULL,
	`eligible_retry_at` integer
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_events` (
	`id` text PRIMARY KEY NOT NULL,
	`data` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_profile_grants` (
	`event_id` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`snapshot_digest` text NOT NULL,
	`data` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_occurrences` (
	`id` text PRIMARY KEY NOT NULL,
	`event_id` text NOT NULL,
	`revision` integer NOT NULL,
	`due_at` integer NOT NULL,
	`data` text NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_calenda_003c7c56_occurrences_unique` ON `agimon_ai_po_calenda_003c7c56_occurrences` (`event_id`,`revision`,`due_at`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_calenda_003c7c56_occurrences_event` ON `agimon_ai_po_calenda_003c7c56_occurrences` (`event_id`,`due_at`,`id`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_notices` (
	`occurrence_id` text PRIMARY KEY NOT NULL,
	`data` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_worker_inbox` (
	`id` text PRIMARY KEY NOT NULL,
	`phase` text NOT NULL,
	`data` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `agimon_ai_po_calenda_003c7c56_worker_receives` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL
);

--> statement-breakpoint
INSERT INTO agimon_ai_po_calenda_003c7c56_queue_sequence (id,value) VALUES (1,0)
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_outbox_retry ON agimon_ai_po_calenda_003c7c56_outbox(eligible_retry_at,occurrence_id) WHERE eligible_retry_at IS NOT NULL
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_outbox_event ON agimon_ai_po_calenda_003c7c56_outbox(json_extract(data,'$.request.record.recordId'))
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_active_due ON agimon_ai_po_calenda_003c7c56_events(CAST(json_extract(data,'$.nextDueAt') AS BIGINT),id) WHERE json_extract(data,'$.status')='active'
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_owner ON agimon_ai_po_calenda_003c7c56_events(json_extract(data,'$.owner.sessionId'))
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_source ON agimon_ai_po_calenda_003c7c56_events(json_extract(data,'$.source.packageName'),json_extract(data,'$.source.externalId'))
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_global ON agimon_ai_po_calenda_003c7c56_events(id) WHERE json_extract(data,'$.owner.level')='global' AND json_extract(data,'$.owner.principal') IS NULL
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_occ_local ON agimon_ai_po_calenda_003c7c56_occurrences(json_extract(data,'$.state'),event_id) WHERE json_extract(data,'$.centralJob') IS NULL
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_occ_live ON agimon_ai_po_calenda_003c7c56_occurrences(event_id,json_extract(data,'$.state')) WHERE json_extract(data,'$.state') IN ('queued','running')
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_occ_central_lane_seq ON agimon_ai_po_calenda_003c7c56_occurrences(json_extract(data,'$.centralJob.lane.setupDigest'),json_extract(data,'$.centralJob.lane.securityScope'),json_extract(data,'$.centralJob.lane.targetHostId'),json_extract(data,'$.centralJob.sequence')) WHERE json_extract(data,'$.centralJob.phase')='pending'
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_deadline ON agimon_ai_po_calenda_003c7c56_actionable_deadlines(deadline_ms,occurrence_id)
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_event_lane_lookup ON agimon_ai_po_calenda_003c7c56_event_lanes(setup,host,session_id,event_id)
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_pending_event ON agimon_ai_po_calenda_003c7c56_pending_jobs(event_id,sequence)
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_pending_internal_shared ON agimon_ai_po_calenda_003c7c56_pending_jobs(lane,workspace,local_pinned_session_id,sequence) WHERE local_unclaimable=0 AND local_wake_eligible=1 AND principal=''
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_pending_internal_private ON agimon_ai_po_calenda_003c7c56_pending_jobs(lane,workspace,principal,local_pinned_session_id,sequence) WHERE local_unclaimable=0 AND local_wake_eligible=1 AND principal<>''
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_pending_external_shared ON agimon_ai_po_calenda_003c7c56_pending_jobs(lane,workspace,sequence) WHERE external_eligible=1 AND principal=''
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_pending_external_private ON agimon_ai_po_calenda_003c7c56_pending_jobs(lane,workspace,principal,sequence) WHERE external_eligible=1 AND principal<>''
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_wake_due ON agimon_ai_po_calenda_003c7c56_pending_wakes(wake_due_at,occurrence_id)
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_worker_session ON agimon_ai_po_calenda_003c7c56_lane_worker_scopes(session_id)
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_worker_scope_0 ON agimon_ai_po_calenda_003c7c56_lane_worker_scopes(setup,host,security_scope,next_retry_at_ms,session_id)
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_worker_scope_1 ON agimon_ai_po_calenda_003c7c56_lane_worker_scopes(setup,host,security_scope,workspace,next_retry_at_ms,session_id)
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_worker_scope_2 ON agimon_ai_po_calenda_003c7c56_lane_worker_scopes(setup,host,security_scope,principal,next_retry_at_ms,session_id)
--> statement-breakpoint
CREATE INDEX agimon_ai_po_calenda_003c7c56_worker_scope_3 ON agimon_ai_po_calenda_003c7c56_lane_worker_scopes(setup,host,security_scope,workspace,principal,next_retry_at_ms,session_id)
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS agimon_ai_po_calenda_003c7c56_worker_inbox_actionable ON agimon_ai_po_calenda_003c7c56_worker_inbox(phase,id) WHERE phase NOT IN ('acked','rejected')
