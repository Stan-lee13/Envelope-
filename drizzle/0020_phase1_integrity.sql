-- 0020 — Phase 1 integrity hardening (additive fix to the new asset tables only).
--
-- Closes gaps found in the Phase 1 audit without touching any existing PayPal/USD table:
--   • a journal posting must share its organization with both its entry and its account
--     (composite foreign keys, not only service checks);
--   • an owner-mapped ledger account must be a liability account, and a non-liability account must carry no
--     owner fields (tightened check constraint);
--   • every journal entry must balance to zero for each asset it touches, checked at commit by a deferred
--     constraint trigger so even raw SQL cannot commit an unbalanced entry.

CREATE UNIQUE INDEX "journal_entries_id_org" ON "journal_entries" ("id","org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_accounts_id_org" ON "ledger_accounts" ("id","org_id");--> statement-breakpoint
ALTER TABLE "journal_postings" ADD CONSTRAINT "journal_postings_entry_org_fk" FOREIGN KEY ("entry_id","org_id") REFERENCES "journal_entries"("id","org_id");--> statement-breakpoint
ALTER TABLE "journal_postings" ADD CONSTRAINT "journal_postings_account_org_fk" FOREIGN KEY ("account_id","org_id") REFERENCES "ledger_accounts"("id","org_id");--> statement-breakpoint
ALTER TABLE "ledger_accounts" DROP CONSTRAINT "ledger_accounts_owner_complete";--> statement-breakpoint
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_owner_complete" CHECK (
  ("type" = 'liability' AND "owner_kind" IS NOT NULL AND "owner_id" IS NOT NULL AND "bucket" IS NOT NULL)
  OR ("type" <> 'liability' AND "owner_kind" IS NULL AND "owner_id" IS NULL AND "bucket" IS NULL)
);--> statement-breakpoint

CREATE OR REPLACE FUNCTION envelope_journal_entry_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bad record;
BEGIN
  SELECT p.asset_id AS asset_id, sum(p.atomic) AS total INTO bad
  FROM journal_postings p
  WHERE p.entry_id = NEW.entry_id
  GROUP BY p.asset_id
  HAVING sum(p.atomic) <> 0
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Journal entry % does not balance for asset %: % atomic units.', NEW.entry_id, bad.asset_id, bad.total;
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "journal_postings_balanced" AFTER INSERT ON "journal_postings"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION envelope_journal_entry_balanced();--> statement-breakpoint

-- Same tenant shape for the conversion domain (added in 0021) uses the same RLS pattern; no existing rows
-- are altered here.
