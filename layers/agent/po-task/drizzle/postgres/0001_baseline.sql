CREATE TABLE "agimon_ai_po_task_1ae45e8d_facts" (
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"binding_id" text NOT NULL,
	"definition_hash" text NOT NULL,
	"evidence_hash" text NOT NULL,
	"link_hash" text NOT NULL,
	"completed_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_task_1ae45e8d_facts_pk0" PRIMARY KEY("workspace_id","session_id","binding_id","definition_hash","evidence_hash")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_task_1ae45e8d_cursor" (
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"revision" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_task_1ae45e8d_cursor_pk0" PRIMARY KEY("workspace_id","session_id")
);

