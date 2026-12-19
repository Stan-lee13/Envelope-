-- Stage 6: store the journal entry id posted when a Concordium payment settles, for traceability and
-- transaction identity. Additive only; nullable (null when not posted, e.g. PLTs or unregistered assets).

ALTER TABLE "concordium_payments" ADD COLUMN "settlement_entry_id" bigint;--> statement-breakpoint