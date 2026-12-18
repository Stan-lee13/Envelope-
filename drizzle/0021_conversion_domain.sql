-- 0021 — Provider-neutral conversion domain (Phase 2).
--
-- Additive only. No existing table, column, row, signed object or receipt is changed.
-- Adds conversion_quotes (immutable), conversions (state machine) and conversion_events (append-only),
-- with tenant RLS policies and database checks on exact atomic amounts.

CREATE TABLE "conversion_quotes" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "organizations"("id"),
  "provider" text NOT NULL,
  "provider_mode" text NOT NULL,
  "provider_quote_id" text NOT NULL,
  "from_asset_id" text NOT NULL REFERENCES "assets"("id"),
  "to_asset_id" text NOT NULL REFERENCES "assets"("id"),
  "from_amount_atomic" numeric(78,0) NOT NULL,
  "fee_asset_id" text NOT NULL REFERENCES "assets"("id"),
  "fee_atomic" numeric(78,0) NOT NULL,
  "to_amount_atomic" numeric(78,0) NOT NULL,
  "rate_numerator" numeric(78,0) NOT NULL,
  "rate_denominator" numeric(78,0) NOT NULL,
  "min_to_atomic" numeric(78,0) NOT NULL,
  "slippage_bps" integer NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "fingerprint" text NOT NULL,
  "raw" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "conversion_quotes_mode_check" CHECK ("provider_mode" IN ('mock','simulated','sandbox','live')),
  CONSTRAINT "conversion_quotes_pair_check" CHECK ("from_asset_id" <> "to_asset_id"),
  CONSTRAINT "conversion_quotes_amounts_check" CHECK (
    "from_amount_atomic" > 0 AND "fee_atomic" >= 0 AND "fee_atomic" < "from_amount_atomic"
    AND "to_amount_atomic" > 0 AND "min_to_atomic" > 0 AND "min_to_atomic" <= "to_amount_atomic"
    AND "rate_numerator" > 0 AND "rate_denominator" > 0
  ),
  CONSTRAINT "conversion_quotes_slippage_check" CHECK ("slippage_bps" >= 0 AND "slippage_bps" <= 10000)
);--> statement-breakpoint
CREATE UNIQUE INDEX "conversion_quotes_provider_quote" ON "conversion_quotes" ("org_id","provider","provider_quote_id");--> statement-breakpoint
CREATE INDEX "conversion_quotes_org" ON "conversion_quotes" ("org_id","created_at");--> statement-breakpoint

CREATE TABLE "conversions" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "organizations"("id"),
  "quote_id" text NOT NULL REFERENCES "conversion_quotes"("id"),
  "provider" text NOT NULL,
  "provider_mode" text NOT NULL,
  "provider_quote_id" text NOT NULL,
  "state" text NOT NULL,
  "owner_kind" text,
  "owner_id" text,
  "ref" text,
  "authorized_by" text,
  "authorized_at" timestamp with time zone,
  "auth_max_from_atomic" numeric(78,0),
  "auth_max_fee_atomic" numeric(78,0),
  "auth_min_to_atomic" numeric(78,0),
  "auth_max_slippage_bps" integer,
  "from_asset_id" text NOT NULL REFERENCES "assets"("id"),
  "to_asset_id" text NOT NULL REFERENCES "assets"("id"),
  "from_amount_atomic" numeric(78,0) NOT NULL,
  "fee_asset_id" text NOT NULL REFERENCES "assets"("id"),
  "fee_atomic" numeric(78,0) NOT NULL,
  "to_amount_atomic" numeric(78,0) NOT NULL,
  "min_to_atomic" numeric(78,0) NOT NULL,
  "rate_numerator" numeric(78,0) NOT NULL,
  "rate_denominator" numeric(78,0) NOT NULL,
  "slippage_bps" integer NOT NULL,
  "quote_fingerprint" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "provider_ref" text,
  "provider_status" text,
  "received_atomic" numeric(78,0),
  "actual_fee_atomic" numeric(78,0),
  "reserve_entry_id" bigint,
  "release_entry_id" bigint,
  "settlement_entry_id" bigint,
  "reversal_entry_id" bigint,
  "failure_code" text,
  "failure_message" text,
  "receipt" jsonb,
  "submitted_at" timestamp with time zone,
  "settled_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "conversions_quote_unique" UNIQUE ("quote_id"),
  CONSTRAINT "conversions_state_check" CHECK ("state" IN ('QUOTED','AUTHORIZED','RESERVED','SUBMITTED','PENDING','CONFIRMING','SETTLED','EXPIRED','REJECTED','FAILED','IN_DOUBT','REVERSED','REVIEW_REQUIRED')),
  CONSTRAINT "conversions_mode_check" CHECK ("provider_mode" IN ('mock','simulated','sandbox','live')),
  CONSTRAINT "conversions_owner_check" CHECK (("owner_kind" IS NULL AND "owner_id" IS NULL) OR ("owner_kind" IN ('organization','agent') AND "owner_id" IS NOT NULL)),
  CONSTRAINT "conversions_amounts_check" CHECK (
    "from_amount_atomic" > 0 AND "fee_atomic" >= 0 AND "fee_atomic" < "from_amount_atomic"
    AND "to_amount_atomic" > 0 AND "min_to_atomic" > 0 AND "min_to_atomic" <= "to_amount_atomic"
    AND "rate_numerator" > 0 AND "rate_denominator" > 0
    AND ("auth_max_from_atomic" IS NULL OR "auth_max_from_atomic" > 0)
    AND ("auth_max_fee_atomic" IS NULL OR "auth_max_fee_atomic" >= 0)
    AND ("auth_min_to_atomic" IS NULL OR "auth_min_to_atomic" > 0)
  ),
  CONSTRAINT "conversions_slippage_check" CHECK ("slippage_bps" >= 0 AND "slippage_bps" <= 10000 AND ("auth_max_slippage_bps" IS NULL OR ("auth_max_slippage_bps" >= 0 AND "auth_max_slippage_bps" <= 10000)))
);--> statement-breakpoint
CREATE UNIQUE INDEX "conversions_org_ref" ON "conversions" ("org_id","ref");--> statement-breakpoint
CREATE UNIQUE INDEX "conversions_provider_ref_once" ON "conversions" ("org_id","provider","provider_ref") WHERE "provider_ref" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "conversions_org_state" ON "conversions" ("org_id","state");--> statement-breakpoint

CREATE TABLE "conversion_events" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "organizations"("id"),
  "conversion_id" text NOT NULL REFERENCES "conversions"("id"),
  "event_key" text NOT NULL,
  "kind" text NOT NULL,
  "payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "note" text DEFAULT '' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "conversion_events_once" ON "conversion_events" ("org_id","conversion_id","event_key");--> statement-breakpoint
CREATE INDEX "conversion_events_conversion" ON "conversion_events" ("conversion_id","id");--> statement-breakpoint

-- Quotes and events are append-only records. Conversions change state, so only quotes and events get triggers.
CREATE OR REPLACE FUNCTION envelope_conversion_record_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Conversion records are immutable: % on % is not allowed.', TG_OP, TG_TABLE_NAME;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "conversion_quotes_immutable" BEFORE UPDATE OR DELETE ON "conversion_quotes" FOR EACH ROW EXECUTE FUNCTION envelope_conversion_record_immutable();--> statement-breakpoint
CREATE TRIGGER "conversion_events_immutable" BEFORE UPDATE OR DELETE ON "conversion_events" FOR EACH ROW EXECUTE FUNCTION envelope_conversion_record_immutable();--> statement-breakpoint

ALTER TABLE "conversion_quotes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "conversions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "conversion_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "conversion_quotes_tenant_read" ON "conversion_quotes" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
CREATE POLICY "conversions_tenant_read" ON "conversions" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
CREATE POLICY "conversion_events_tenant_read" ON "conversion_events" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
