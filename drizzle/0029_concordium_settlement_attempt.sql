-- Stage 2 (financial correctness): settlement attempt tracking for Concordium payments.
--
-- One payment has at most one active settlement attempt. The attempt is bound to the canonical payload hash
-- (settle_payload_hash, 0027) and tracks a phase:
--   claimed    — the attempt owns the payment; verification has not completed
--   verified   — the facilitator verified the payload; external settlement has not started
--   submitting — the external settle call may have started; outcome unknown until a transaction hash is stored
--
-- A crashed attempt may be resumed by the same payload only before `submitting`. After `submitting`, an unknown
-- outcome is never resubmitted automatically; it is parked for recovery. Additive only; nullable.

ALTER TABLE "concordium_payments" ADD COLUMN "settle_attempt_id" text;--> statement-breakpoint
ALTER TABLE "concordium_payments" ADD COLUMN "settle_phase" text;--> statement-breakpoint
ALTER TABLE "concordium_payments" ADD COLUMN "settle_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "concordium_payments" ADD CONSTRAINT "concordium_payments_settle_phase_check" CHECK ("settle_phase" IS NULL OR "settle_phase" IN ('claimed','verified','submitting'));
