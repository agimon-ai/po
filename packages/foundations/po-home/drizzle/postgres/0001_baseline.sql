CREATE TABLE "agimon_ai_po_home_73e157a5_tabs" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"requested_by" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" bigint NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_home_73e157a5_widgets" (
	"tab_id" text NOT NULL,
	"id" text NOT NULL,
	"title" text NOT NULL,
	"column_name" text NOT NULL,
	"position" integer NOT NULL,
	"content" text NOT NULL,
	"session_id" text NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_home_73e157a5_widgets_pk" PRIMARY KEY("tab_id","id")
);

