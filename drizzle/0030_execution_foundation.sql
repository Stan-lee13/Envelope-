-- Provider-independent execution foundation.
--
-- Additive only: signed authority chains (narrow only), signed execution intents, single-use
-- execution permits and execution attempts with evidence and reconciliation. Nothing here names
-- PayPal or any other provider, and no existing table or row is changed. Amounts are exact decimal
-- integers in atomic or resource units (numeric(38,0)), never floating point.

CREATE TABLE "execution_authorities" (
  "id" text PRIMARY KEY,
  "root_id" text NOT NULL,
  "org_id" text REFERENCES "organizations"("id"),
  "parent_id" text,
  "depth" integer NOT NULL,
  "hash" text NOT NULL,
  "holder" text NOT NULL,
  "holder_label" text NOT NULL,
  "caps" jsonb NOT NULL,
  "raw" jsonb NOT NULL,
  "reserved_units" numeric(38, 0) NOT NULL DEFAULT '0',
  "spent_units" numeric(38, 0) NOT NULL DEFAULT '0',
  "revoked_at" timestamp with time zone,
  "revoked_by" text,
  "first_seen_at" timestamp with time zone NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX "execution_authorities_root" ON "execution_authorities" ("root_id", "depth");--> statement-breakpoint
ALTER TABLE "execution_authorities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "execution_authorities_tenant_read" ON "execution_authorities" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
CREATE TABLE "execution_intents" (
  "id" text PRIMARY KEY,
  "root_id" text NOT NULL REFERENCES "execution_authorities"("id"),
  "org_id" text REFERENCES "organizations"("id"),
  "leaf_id" text NOT NULL,
  "chain_ids" jsonb NOT NULL,
  "request_hash" text NOT NULL UNIQUE,
  "signed" jsonb NOT NULL,
  "action" text NOT NULL,
  "resource" jsonb NOT NULL,
  "max_units" numeric(38, 0) NOT NULL,
  "counterparty" jsonb NOT NULL,
  "purpose" text NOT NULL,
  "scope" text,
  "status" text NOT NULL CHECK ("status" IN ('DENIED','AWAITING_APPROVAL','PERMIT_ISSUED','EXECUTING','EXECUTED','FAILED','IN_DOUBT','RECONCILED')),
  "reasons" jsonb NOT NULL DEFAULT '[]',
  "permit_hash" text UNIQUE,
  "adapter" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX "execution_intents_root" ON "execution_intents" ("root_id", "created_at");--> statement-breakpoint
CREATE INDEX "execution_intents_org" ON "execution_intents" ("org_id", "created_at");--> statement-breakpoint
ALTER TABLE "execution_intents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "execution_intents_tenant_read" ON "execution_intents" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
CREATE TABLE "execution_attempts" (
  "id" text PRIMARY KEY,
  "intent_id" text NOT NULL REFERENCES "execution_intents"("id"),
  "root_id" text NOT NULL,
  "org_id" text REFERENCES "organizations"("id"),
  "execution_ref" text NOT NULL UNIQUE,
  "permit_id" text NOT NULL UNIQUE,
  "permit" jsonb NOT NULL,
  "permit_hash" text NOT NULL,
  "adapter" text NOT NULL,
  "status" text NOT NULL CHECK ("status" IN ('PERMIT_ISSUED','EXECUTING','EXECUTED','FAILED','IN_DOUBT','RECONCILED')),
  "reserved_units" numeric(38, 0) NOT NULL,
  "actual_units" numeric(38, 0),
  "evidence" jsonb,
  "reconciliation" jsonb,
  "receipt" jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX "execution_attempts_root" ON "execution_attempts" ("root_id", "created_at");--> statement-breakpoint
CREATE INDEX "execution_attempts_intent" ON "execution_attempts" ("intent_id");--> statement-breakpoint
ALTER TABLE "execution_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "execution_attempts_tenant_read" ON "execution_attempts" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));