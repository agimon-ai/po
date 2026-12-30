CREATE TABLE `agimon_ai_po_approva_e6c1ec47_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`tool_call_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`requirement` text NOT NULL,
	`description_json` text NOT NULL,
	`input_json` text,
	`argument_format` text,
	`state` text NOT NULL,
	`reason` text,
	`result_json` text,
	`revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	`decided_at` integer,
	`finished_at` integer,
	`delivered_at` integer,
	`feedback` text,
	`approver_workspace_id` text,
	`approver_incumbent_session_id` text,
	`authority_grant_id` text,
	`authority_grant_revision` integer,
	`decision_mode` text,
	`decided_by` text,
	`content_digest` text,
	`artifact_pins_json` text,
	`idempotency_key` text,
	`origin_workspace_id` text,
	`coordinator_workspace_id` text,
	`delegation_authority_epoch` integer,
	`coordination_revision` integer,
	`quarantined` integer,
	`conflict_key` text,
	`correlation_id` text,
	`decided_channel` text,
	`review_binding_json` text,
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_requests_kind" CHECK("agimon_ai_po_approva_e6c1ec47_requests"."kind" IN ('tool', 'member', 'grant', 'escalation', 'review')),
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_requests_requirement" CHECK("agimon_ai_po_approva_e6c1ec47_requests"."requirement" IN ('ask', 'human')),
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_requests_argument_format" CHECK("agimon_ai_po_approva_e6c1ec47_requests"."argument_format" = 'positional'),
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_requests_state" CHECK("agimon_ai_po_approva_e6c1ec47_requests"."state" IN ('pending', 'approved', 'running', 'succeeded', 'failed', 'denied', 'withdrawn', 'cancelled', 'interrupted'))
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_approva_e6c1ec47_requests_session_state` ON `agimon_ai_po_approva_e6c1ec47_requests` (`session_id`,`state`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_approva_e6c1ec47_requests_session_idempotency` ON `agimon_ai_po_approva_e6c1ec47_requests` (`session_id`,`idempotency_key`) WHERE idempotency_key IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_approva_e6c1ec47_requests_session_pending_conflict` ON `agimon_ai_po_approva_e6c1ec47_requests` (`session_id`,`conflict_key`) WHERE state = 'pending' AND conflict_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_approva_e6c1ec47_requests_session_correlation` ON `agimon_ai_po_approva_e6c1ec47_requests` (`session_id`,`correlation_id`);
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_approva_e6c1ec47_hook_grants` (
	`approval_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`owner` text NOT NULL,
	`operation_kind` text NOT NULL,
	`operation_name` text NOT NULL,
	`pin` text NOT NULL,
	`caller` text,
	`expires_at` integer NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`spent_at` integer,
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_hook_grants_state" CHECK("agimon_ai_po_approva_e6c1ec47_hook_grants"."state" IN ('minted', 'spent', 'expired'))
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_approva_e6c1ec47_hook_grants_lookup` ON `agimon_ai_po_approva_e6c1ec47_hook_grants` (`session_id`,`owner`,`operation_name`,`pin`,`state`,`expires_at`);
--> statement-breakpoint
CREATE INDEX `agimon_ai_po_approva_e6c1ec47_hook_grants_minted` ON `agimon_ai_po_approva_e6c1ec47_hook_grants` (`session_id`,`expires_at`) WHERE state='minted';
--> statement-breakpoint
CREATE TABLE `agimon_ai_po_approva_e6c1ec47_review_receipts` (
	`approval_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`owner` text NOT NULL,
	`purpose` text NOT NULL,
	`target_hash` text NOT NULL,
	`content_hash` text NOT NULL,
	`review_digest` text NOT NULL,
	`policy_revision` text NOT NULL,
	`binding_version` integer NOT NULL,
	`decision` text NOT NULL,
	`decided_by` text NOT NULL,
	`decided_channel` text NOT NULL,
	`decided_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	`revoked_by` text,
	`feedback` text,
	`revision` integer NOT NULL,
	FOREIGN KEY (`approval_id`) REFERENCES `agimon_ai_po_approva_e6c1ec47_requests`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "agimon_ai_po_approva_e6c1ec47_review_receipts_decision" CHECK("agimon_ai_po_approva_e6c1ec47_review_receipts"."decision" IN ('approved', 'denied'))
);

--> statement-breakpoint
CREATE INDEX `agimon_ai_po_approva_e6c1ec47_review_receipts_lookup` ON `agimon_ai_po_approva_e6c1ec47_review_receipts` (`session_id`,`owner`,`purpose`,`target_hash`,`review_digest`);
--> statement-breakpoint
CREATE UNIQUE INDEX `agimon_ai_po_approva_e6c1ec47_review_receipts_active` ON `agimon_ai_po_approva_e6c1ec47_review_receipts` (`session_id`,`owner`,`purpose`,`target_hash`,`review_digest`) WHERE revoked_at IS NULL;
