CREATE TABLE "agimon_ai_po_log_808d2981_usage" (
	"hour_start" bigint NOT NULL,
	"session" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"records" bigint NOT NULL,
	"turns" bigint NOT NULL,
	"usage_events" bigint NOT NULL,
	"input_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"total_tokens" bigint NOT NULL,
	"cached_tokens" bigint NOT NULL,
	"reasoning_tokens" bigint NOT NULL,
	"issues" bigint NOT NULL,
	"first_at" bigint NOT NULL,
	"last_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_log_808d2981_usage_pk" PRIMARY KEY("hour_start","session","provider","model")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_log_808d2981_tool_tokens" (
	"hour_start" bigint NOT NULL,
	"session" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"tool" text NOT NULL,
	"bucket" bigint NOT NULL,
	"samples" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_log_808d2981_tool_tokens_pk" PRIMARY KEY("hour_start","session","provider","model","tool","bucket")
);

