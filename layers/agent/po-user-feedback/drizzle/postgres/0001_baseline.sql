CREATE TABLE "agimon_ai_po_user_fe_be967e40_records" (
	"position" bigserial PRIMARY KEY NOT NULL,
	"id" text NOT NULL,
	"session_id" text NOT NULL,
	"tool_call_id" text NOT NULL,
	"questions_json" text NOT NULL,
	"state" text NOT NULL,
	"revision" integer NOT NULL,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"finished_at" bigint,
	"result_json" text,
	"delivered_at" bigint,
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_records_id_unique" UNIQUE("id"),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_records_check0" CHECK (("agimon_ai_po_user_fe_be967e40_records"."state" IN ('pending','answered','declined','withdrawn','expired')))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_user_fe_be967e40_blockers" (
	"blocker_id" text PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"session_id" text NOT NULL,
	"request_id" text NOT NULL,
	"author_position_id" text,
	"author_tenure" integer,
	"action" text NOT NULL,
	"impact" text,
	"tried_json" text NOT NULL,
	"evidence" text,
	"decision_needed" text NOT NULL,
	"questions_json" text NOT NULL,
	"objective_owner_type" text,
	"objective_owner_id" text,
	"objective_id" text,
	"objective_revision" integer,
	"state" text NOT NULL,
	"outcome_by" text,
	"outcome_json" text,
	"finished_at" bigint,
	"delivered_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blockers_uq2" UNIQUE("session_id","request_id"),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blockers_check0" CHECK (("agimon_ai_po_user_fe_be967e40_blockers"."objective_owner_type" IN ('organization', 'workspace', 'position'))),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blockers_check1" CHECK (("agimon_ai_po_user_fe_be967e40_blockers"."state" IN ('open', 'answered', 'declined', 'withdrawn', 'closed'))),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blockers_check3" CHECK ((("agimon_ai_po_user_fe_be967e40_blockers"."author_position_id" IS NULL) = ("agimon_ai_po_user_fe_be967e40_blockers"."author_tenure" IS NULL))),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blockers_check4" CHECK ((("agimon_ai_po_user_fe_be967e40_blockers"."state" = 'open') = ("agimon_ai_po_user_fe_be967e40_blockers"."finished_at" IS NULL))),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blockers_check5" CHECK ((("agimon_ai_po_user_fe_be967e40_blockers"."state" = 'open') = ("agimon_ai_po_user_fe_be967e40_blockers"."outcome_by" IS NULL))),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blockers_check6" CHECK (("agimon_ai_po_user_fe_be967e40_blockers"."delivered_at" IS NULL OR "agimon_ai_po_user_fe_be967e40_blockers"."finished_at" IS NOT NULL)),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blockers_check7" CHECK ((("agimon_ai_po_user_fe_be967e40_blockers"."objective_id" IS NULL) = ("agimon_ai_po_user_fe_be967e40_blockers"."objective_owner_type" IS NULL))),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blockers_check8" CHECK ((("agimon_ai_po_user_fe_be967e40_blockers"."objective_id" IS NULL) = ("agimon_ai_po_user_fe_be967e40_blockers"."objective_owner_id" IS NULL))),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blockers_check9" CHECK ((("agimon_ai_po_user_fe_be967e40_blockers"."objective_id" IS NULL) = ("agimon_ai_po_user_fe_be967e40_blockers"."objective_revision" IS NULL)))
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_user_fe_be967e40_blocker_sends" (
	"blocker_id" text NOT NULL,
	"send_number" integer NOT NULL,
	"blocker_revision" integer NOT NULL,
	"asked_position_id" text,
	"asked_tenure" integer,
	"asked_at" bigint NOT NULL,
	"moves_up_at" bigint,
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blocker_sends_pk1" PRIMARY KEY("blocker_id","send_number"),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blocker_sends_check2" CHECK ((("agimon_ai_po_user_fe_be967e40_blocker_sends"."asked_position_id" IS NULL) = ("agimon_ai_po_user_fe_be967e40_blocker_sends"."asked_tenure" IS NULL))),
	CONSTRAINT "agimon_ai_po_user_fe_be967e40_blocker_sends_check3" CHECK (("agimon_ai_po_user_fe_be967e40_blocker_sends"."asked_position_id" IS NOT NULL OR "agimon_ai_po_user_fe_be967e40_blocker_sends"."moves_up_at" IS NULL))
);

--> statement-breakpoint
ALTER TABLE "agimon_ai_po_user_fe_be967e40_blocker_sends" ADD CONSTRAINT "agimon_ai_po_user_fe_be967e40_blocker_sends_fk0" FOREIGN KEY ("blocker_id") REFERENCES "agimon_ai_po_user_fe_be967e40_blockers"("blocker_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_user_fe_be967e40_deadline" ON "agimon_ai_po_user_fe_be967e40_records" USING btree ("state","expires_at");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_user_fe_be967e40_session" ON "agimon_ai_po_user_fe_be967e40_records" USING btree ("session_id","state");
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_user_fe_be967e40_blockers_open" ON "agimon_ai_po_user_fe_be967e40_blockers" USING btree ("author_position_id") WHERE "agimon_ai_po_user_fe_be967e40_blockers"."state" = 'open';
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_user_fe_be967e40_blockers_undelivered" ON "agimon_ai_po_user_fe_be967e40_blockers" USING btree ("session_id") WHERE "agimon_ai_po_user_fe_be967e40_blockers"."finished_at" IS NOT NULL AND "agimon_ai_po_user_fe_be967e40_blockers"."delivered_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "agimon_ai_po_user_fe_be967e40_blocker_asked" ON "agimon_ai_po_user_fe_be967e40_blocker_sends" USING btree ("asked_position_id");
