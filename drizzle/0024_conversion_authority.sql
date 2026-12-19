-- Asset-aware signed conversion authority (Stage 3). The conversion row keeps the verified authority tree
-- evidence (root id, ancestor block ids used for per-block aggregate budgets, leaf holder key and the signed
-- chain snapshot). Nullable columns: conversions authorized by an organization session keep null here.
-- Additive only.

ALTER TABLE "conversions" ADD COLUMN "authority_root_id" text;--> statement-breakpoint
ALTER TABLE "conversions" ADD COLUMN "authority_block_ids" jsonb;--> statement-breakpoint
ALTER TABLE "conversions" ADD COLUMN "authority_leaf_key" text;--> statement-breakpoint
ALTER TABLE "conversions" ADD COLUMN "authority_chain" jsonb;--> statement-breakpoint
CREATE INDEX "conversions_org_authority" ON "conversions" ("org_id","authority_root_id");--> statement-breakpoint
