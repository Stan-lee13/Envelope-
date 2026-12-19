-- Conversion exception review: two-person release of funds for an IN_DOUBT or REVIEW_REQUIRED conversion.
-- A proposal needs a reason and recorded evidence; approval requires a different user. Approval returns only the
-- reserved source funds (state FAILED). No manual action can mark a conversion SETTLED.

CREATE TABLE "conversion_reviews" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "organizations"("id"),
  "conversion_id" text NOT NULL REFERENCES "conversions"("id"),
  "action" text NOT NULL,
  "status" text NOT NULL,
  "reason" text NOT NULL,
  "evidence" text NOT NULL,
  "proposed_by" text NOT NULL,
  "proposed_at" timestamp with time zone NOT NULL,
  "decided_by" text,
  "decided_at" timestamp with time zone,
  "decision_note" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "conversion_reviews_action_check" CHECK ("action" IN ('RELEASE')),
  CONSTRAINT "conversion_reviews_status_check" CHECK ("status" IN ('PROPOSED','REJECTED','EXECUTED')),
  CONSTRAINT "conversion_reviews_reason_check" CHECK (char_length("reason") BETWEEN 10 AND 500),
  CONSTRAINT "conversion_reviews_evidence_check" CHECK (char_length("evidence") BETWEEN 10 AND 500)
);--> statement-breakpoint
-- At most one open proposal per conversion.
CREATE UNIQUE INDEX "conversion_reviews_one_open" ON "conversion_reviews" ("org_id","conversion_id") WHERE "status" = 'PROPOSED';--> statement-breakpoint
CREATE INDEX "conversion_reviews_org_status" ON "conversion_reviews" ("org_id","status");--> statement-breakpoint
CREATE INDEX "conversion_reviews_conversion" ON "conversion_reviews" ("org_id","conversion_id");--> statement-breakpoint

ALTER TABLE "conversion_reviews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "conversion_reviews_tenant_read" ON "conversion_reviews" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
