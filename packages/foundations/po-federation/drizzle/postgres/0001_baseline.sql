CREATE TABLE "agimon_ai_po_federat_aa09b3d2_replay" (
	"scope" text NOT NULL,
	"nonce" text NOT NULL,
	"expires_at" bigint NOT NULL,
	CONSTRAINT "agimon_ai_po_federat_aa09b3d2_replay_pk" PRIMARY KEY("scope","nonce")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_federat_aa09b3d2_shares" (
	"workspace" text NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"permissions" text NOT NULL,
	CONSTRAINT "agimon_ai_po_federat_aa09b3d2_shares_pk" PRIMARY KEY("workspace","issuer","subject")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_federat_aa09b3d2_consent" (
	"workspace" text NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"calling_host" text NOT NULL,
	"operations" text NOT NULL,
	CONSTRAINT "agimon_ai_po_federat_aa09b3d2_consent_pk" PRIMARY KEY("workspace","issuer","subject","calling_host")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_federat_aa09b3d2_feed" (
	"issuer" text PRIMARY KEY NOT NULL,
	"state_json" text NOT NULL
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_federat_aa09b3d2_work" (
	"work_id" text PRIMARY KEY NOT NULL,
	"grant_json" text NOT NULL,
	"paused" integer DEFAULT 0 NOT NULL,
	"delegated_token" text,
	"token_expires_at" bigint
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_federat_aa09b3d2_admissions" (
	"occurrence_id" text NOT NULL,
	"destination" text NOT NULL,
	"action_digest" text NOT NULL,
	"receipt_json" text NOT NULL,
	CONSTRAINT "agimon_ai_po_federat_aa09b3d2_admissions_pk" PRIMARY KEY("occurrence_id","destination","action_digest")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_federat_aa09b3d2_provider_consents" (
	"workspace" text NOT NULL,
	"host" text NOT NULL,
	"package" text NOT NULL,
	"record_json" text NOT NULL,
	CONSTRAINT "agimon_ai_po_federat_aa09b3d2_provider_consents_pk" PRIMARY KEY("workspace","host","package")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_federat_aa09b3d2_host_pair_grants" (
	"calling" text NOT NULL,
	"target" text NOT NULL,
	"grant_json" text NOT NULL,
	CONSTRAINT "agimon_ai_po_federat_aa09b3d2_host_pair_grants_pk" PRIMARY KEY("calling","target")
);

--> statement-breakpoint
CREATE TABLE "agimon_ai_po_federat_aa09b3d2_authority" (
	"singleton" integer PRIMARY KEY NOT NULL,
	"generation" text NOT NULL,
	CONSTRAINT "agimon_ai_po_federat_aa09b3d2_authority_check_0" CHECK (singleton=1)
);

--> statement-breakpoint
CREATE INDEX "agimon_ai_po_federat_aa09b3d2_replay_expiry" ON "agimon_ai_po_federat_aa09b3d2_replay" USING btree ("expires_at");
