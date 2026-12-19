-- Stage 6: bind a Concordium settlement attempt to one canonical wallet payload hash, so a retry cannot
-- introduce a different payload for the same claimed payment.

ALTER TABLE "concordium_payments" ADD COLUMN "settle_payload_hash" text;--> statement-breakpoint