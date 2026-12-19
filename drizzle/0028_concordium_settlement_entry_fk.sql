ALTER TABLE "concordium_payments" ADD CONSTRAINT "concordium_payments_settlement_entry_id_fk" FOREIGN KEY ("settlement_entry_id") REFERENCES "journal_entries" ("id") ON DELETE RESTRICT;
