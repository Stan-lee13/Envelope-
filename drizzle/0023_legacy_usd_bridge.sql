-- Controlled legacy USD bridge. One row per legacy agent account that was moved into the multi-asset journal.
-- The row records the exact legacy amount, the deterministic opening reference and the journal entry that
-- carries it. Unique constraints make a second opening entry or a second bridge row for the same account
-- impossible, so the same legacy balance cannot be counted twice.

CREATE TABLE "legacy_usd_bridge" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "organizations"("id"),
  "agent" text NOT NULL,
  "asset_id" text NOT NULL REFERENCES "assets"("id"),
  "legacy_atomic" numeric(78,0) NOT NULL,
  "opening_entry_id" bigint NOT NULL,
  "opening_ref" text NOT NULL,
  "bridged_by" text NOT NULL,
  "bridged_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "legacy_usd_bridge_positive" CHECK ("legacy_atomic" > 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX "legacy_usd_bridge_org_agent" ON "legacy_usd_bridge" ("org_id","agent");--> statement-breakpoint
CREATE UNIQUE INDEX "legacy_usd_bridge_org_ref" ON "legacy_usd_bridge" ("org_id","opening_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "legacy_usd_bridge_opening_entry" ON "legacy_usd_bridge" ("opening_entry_id");--> statement-breakpoint
-- The opening entry must belong to the same organization as the bridge row.
ALTER TABLE "legacy_usd_bridge" ADD CONSTRAINT "legacy_usd_bridge_entry_org_fk" FOREIGN KEY ("opening_entry_id","org_id") REFERENCES "public"."journal_entries"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

ALTER TABLE "legacy_usd_bridge" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "legacy_usd_bridge_tenant_read" ON "legacy_usd_bridge" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
