-- 0019 — Multi-asset financial foundation (Phase 1).
--
-- Additive only. No existing table, column, row, signature or receipt is changed. The PayPal/USD path
-- (roots, blocks, spends, ledger, position_entries, receipts) keeps working exactly as before.
--
-- Adds:
--   • assets                 — the canonical asset registry, seeded from lib/assets/registry.ts (code is truth)
--   • ledger_accounts        — a per-organization chart of accounts, each account holding one asset
--   • asset_balances         — materialised per-owner, per-asset balances (available/reserved/pending/frozen)
--   • journal_entries        — immutable balanced entries, unique per (org, kind, ref)
--   • journal_postings       — immutable signed atomic-unit lines, asset-matched to their account
--
-- Invariants enforced here:
--   • every posting's asset equals its account's asset (composite foreign key);
--   • a journal entry and its postings cannot be updated or deleted (trigger): corrections are reversals;
--   • an entry can be reversed at most once (unique partial index);
--   • balances cannot go negative (check constraint), amounts are exact integer numeric(78,0), never floats.
--
-- RLS is enabled on the four org-carrying tables with the same policy shape as 0016/0018. Grants for the
-- request role are an operator step, recorded in docs/MULTI_ASSET_ARCHITECTURE.md.

CREATE TABLE "assets" (
  "id" text PRIMARY KEY NOT NULL,
  "category" text NOT NULL,
  "canonical" text NOT NULL,
  "symbol" text NOT NULL,
  "name" text NOT NULL,
  "chain_id" text,
  "mint" text,
  "token_standard" text,
  "decimals" integer NOT NULL,
  "issuer" text,
  "status" text DEFAULT 'supported' NOT NULL,
  "deposits" boolean DEFAULT false NOT NULL,
  "withdrawals" boolean DEFAULT false NOT NULL,
  "convertible" boolean DEFAULT false NOT NULL,
  "providers" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "risk_class" text NOT NULL,
  "restricted_jurisdictions" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "assets_category_check" CHECK ("category" IN ('fiat','stablecoin','native')),
  CONSTRAINT "assets_status_check" CHECK ("status" IN ('supported','restricted','unsupported')),
  CONSTRAINT "assets_decimals_range" CHECK ("decimals" >= 0 AND "decimals" <= 36)
);--> statement-breakpoint
CREATE UNIQUE INDEX "assets_canonical_unique" ON "assets" ("canonical");--> statement-breakpoint
CREATE INDEX "assets_category" ON "assets" ("category","status");--> statement-breakpoint

CREATE TABLE "ledger_accounts" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "organizations"("id"),
  "code" text NOT NULL,
  "name" text NOT NULL,
  "type" text NOT NULL,
  "asset_id" text NOT NULL REFERENCES "assets"("id"),
  "owner_kind" text,
  "owner_id" text,
  "bucket" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "ledger_accounts_type_check" CHECK ("type" IN ('asset','liability','equity','income','expense','clearing')),
  CONSTRAINT "ledger_accounts_owner_kind_check" CHECK ("owner_kind" IS NULL OR "owner_kind" IN ('organization','agent')),
  CONSTRAINT "ledger_accounts_bucket_check" CHECK ("bucket" IS NULL OR "bucket" IN ('available','reserved','pending','frozen')),
  CONSTRAINT "ledger_accounts_owner_complete" CHECK (
    ("owner_kind" IS NULL AND "owner_id" IS NULL AND "bucket" IS NULL)
    OR ("owner_kind" IS NOT NULL AND "owner_id" IS NOT NULL AND "bucket" IS NOT NULL AND "type" = 'liability')
  )
);--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_accounts_org_code" ON "ledger_accounts" ("org_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_accounts_id_asset" ON "ledger_accounts" ("id","asset_id");--> statement-breakpoint
CREATE INDEX "ledger_accounts_org_asset" ON "ledger_accounts" ("org_id","asset_id");--> statement-breakpoint
CREATE INDEX "ledger_accounts_owner" ON "ledger_accounts" ("org_id","owner_kind","owner_id","asset_id");--> statement-breakpoint

CREATE TABLE "asset_balances" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "organizations"("id"),
  "owner_kind" text NOT NULL,
  "owner_id" text NOT NULL,
  "asset_id" text NOT NULL REFERENCES "assets"("id"),
  "available_atomic" numeric(78,0) DEFAULT '0' NOT NULL,
  "reserved_atomic" numeric(78,0) DEFAULT '0' NOT NULL,
  "pending_atomic" numeric(78,0) DEFAULT '0' NOT NULL,
  "frozen_atomic" numeric(78,0) DEFAULT '0' NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "asset_balances_owner_kind_check" CHECK ("owner_kind" IN ('organization','agent')),
  CONSTRAINT "asset_balances_non_negative" CHECK ("available_atomic" >= 0 AND "reserved_atomic" >= 0 AND "pending_atomic" >= 0 AND "frozen_atomic" >= 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX "asset_balances_owner_asset" ON "asset_balances" ("org_id","owner_kind","owner_id","asset_id");--> statement-breakpoint
CREATE INDEX "asset_balances_org_asset" ON "asset_balances" ("org_id","asset_id");--> statement-breakpoint

CREATE TABLE "journal_entries" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "organizations"("id"),
  "kind" text NOT NULL,
  "ref" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "fingerprint" text NOT NULL,
  "reverses_entry_id" bigint REFERENCES "journal_entries"("id"),
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "journal_entries_kind_check" CHECK ("kind" IN ('funding','payout','transfer','conversion','fee','adjustment','reversal','reserve','release'))
);--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entries_ref_once" ON "journal_entries" ("org_id","kind","ref");--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entries_one_reversal" ON "journal_entries" ("reverses_entry_id") WHERE "reverses_entry_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "journal_entries_org" ON "journal_entries" ("org_id","created_at");--> statement-breakpoint

CREATE TABLE "journal_postings" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "organizations"("id"),
  "entry_id" bigint NOT NULL REFERENCES "journal_entries"("id"),
  "account_id" text NOT NULL REFERENCES "ledger_accounts"("id"),
  "asset_id" text NOT NULL REFERENCES "assets"("id"),
  "atomic" numeric(78,0) NOT NULL,
  "memo" text DEFAULT '' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "journal_postings_non_zero" CHECK ("atomic" <> 0),
  CONSTRAINT "journal_postings_account_asset_fk" FOREIGN KEY ("account_id","asset_id") REFERENCES "ledger_accounts"("id","asset_id")
);--> statement-breakpoint
CREATE INDEX "journal_postings_entry" ON "journal_postings" ("entry_id");--> statement-breakpoint
CREATE INDEX "journal_postings_account" ON "journal_postings" ("account_id");--> statement-breakpoint
CREATE INDEX "journal_postings_org_asset" ON "journal_postings" ("org_id","asset_id");--> statement-breakpoint

-- Accounting records are append-only. Corrections are reversal entries, never edits or deletes.
CREATE OR REPLACE FUNCTION envelope_journal_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Accounting records are immutable: % on % is not allowed. Post a reversal or adjustment entry instead.', TG_OP, TG_TABLE_NAME;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "journal_entries_immutable" BEFORE UPDATE OR DELETE ON "journal_entries" FOR EACH ROW EXECUTE FUNCTION envelope_journal_immutable();--> statement-breakpoint
CREATE TRIGGER "journal_postings_immutable" BEFORE UPDATE OR DELETE ON "journal_postings" FOR EACH ROW EXECUTE FUNCTION envelope_journal_immutable();--> statement-breakpoint

-- Seed the canonical registry. Must match lib/assets/registry.ts exactly (tests/asset-registry.test.ts checks it).
INSERT INTO "assets" ("id","category","canonical","symbol","name","chain_id","mint","token_standard","decimals","issuer","status","deposits","withdrawals","convertible","providers","risk_class","restricted_jurisdictions") VALUES
  ('fiat:USD','fiat','iso4217:USD','USD','United States dollar',NULL,NULL,NULL,2,NULL,'supported',true,true,false,'["paypal"]'::jsonb,'sovereign-fiat',NULL),
  ('fiat:EUR','fiat','iso4217:EUR','EUR','Euro',NULL,NULL,NULL,2,NULL,'supported',false,false,false,'[]'::jsonb,'sovereign-fiat',NULL),
  ('fiat:GBP','fiat','iso4217:GBP','GBP','Pound sterling',NULL,NULL,NULL,2,NULL,'supported',false,false,false,'[]'::jsonb,'sovereign-fiat',NULL),
  ('fiat:CAD','fiat','iso4217:CAD','CAD','Canadian dollar',NULL,NULL,NULL,2,NULL,'supported',false,false,false,'[]'::jsonb,'sovereign-fiat',NULL),
  ('fiat:AUD','fiat','iso4217:AUD','AUD','Australian dollar',NULL,NULL,NULL,2,NULL,'supported',false,false,false,'[]'::jsonb,'sovereign-fiat',NULL),
  ('fiat:NGN','fiat','iso4217:NGN','NGN','Nigerian naira',NULL,NULL,NULL,2,NULL,'supported',false,false,false,'[]'::jsonb,'sovereign-fiat',NULL),
  ('fiat:JPY','fiat','iso4217:JPY','JPY','Japanese yen',NULL,NULL,NULL,0,NULL,'supported',false,false,false,'[]'::jsonb,'sovereign-fiat',NULL),
  ('stablecoin:USDC:solana','stablecoin','solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v','USDC','USD Coin on Solana','solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp','EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v','SPL',6,'Circle','supported',false,false,false,'[]'::jsonb,'stablecoin-credit',NULL),
  ('stablecoin:USDC:base','stablecoin','eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913','USDC','USD Coin on Base','eip155:8453','0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913','ERC-20',6,'Circle','supported',false,false,false,'[]'::jsonb,'stablecoin-credit',NULL),
  ('stablecoin:USDC:ethereum','stablecoin','eip155:1/erc20:0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48','USDC','USD Coin on Ethereum','eip155:1','0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48','ERC-20',6,'Circle','supported',false,false,false,'[]'::jsonb,'stablecoin-credit',NULL),
  ('stablecoin:USDT:solana','stablecoin','solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB','USDT','Tether USD on Solana','solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp','Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB','SPL',6,'Tether','supported',false,false,false,'[]'::jsonb,'stablecoin-credit',NULL),
  ('native:SOL:solana','native','solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp','SOL','Solana','solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',NULL,NULL,9,NULL,'supported',false,false,false,'[]'::jsonb,'native-volatile',NULL);--> statement-breakpoint

-- Tenant isolation: request-scoped reads see only their organization; unset context reads nothing.
ALTER TABLE "ledger_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_balances" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "journal_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "journal_postings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "ledger_accounts_tenant_read" ON "ledger_accounts" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
CREATE POLICY "asset_balances_tenant_read" ON "asset_balances" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
CREATE POLICY "journal_entries_tenant_read" ON "journal_entries" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
CREATE POLICY "journal_postings_tenant_read" ON "journal_postings" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));
