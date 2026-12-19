/**
 * Migrations 0026 (concordium settlement entry) and 0027 (concordium settle claim) against real PostgreSQL.
 *
 * Proves the additive columns exist after the full migration run and are nullable for existing rows.
 */
import { describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

const enabled = useTestEnv();
const d = enabled ? describe : describe.skip;

d("migrations 0026 and 0027 (real PostgreSQL)", async () => {
  const { getDb } = await import("../lib/db");
  const { sql } = await import("drizzle-orm");

  it("0026 added settlement_entry_id to concordium_payments as nullable bigint", async () => {
    const cols = (await getDb().execute(sql`
      select column_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'concordium_payments' and column_name = 'settlement_entry_id'
    `)) as unknown as Array<{ column_name: string; data_type: string; is_nullable: string }>;
    expect(cols).toHaveLength(1);
    expect(cols[0]!.data_type).toBe("bigint");
    expect(cols[0]!.is_nullable).toBe("YES");
  });

  it("0027 added settle_payload_hash to concordium_payments as nullable text", async () => {
    const cols = (await getDb().execute(sql`
      select column_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'concordium_payments' and column_name = 'settle_payload_hash'
    `)) as unknown as Array<{ column_name: string; data_type: string; is_nullable: string }>;
    expect(cols).toHaveLength(1);
    expect(cols[0]!.data_type).toBe("text");
    expect(cols[0]!.is_nullable).toBe("YES");
  });

  it("0028 binds settlement_entry_id to journal_entries via FK", async () => {
    const fks = (await getDb().execute(sql`
      select constraint_name from information_schema.table_constraints
      where table_schema = 'public' and table_name = 'concordium_payments' and constraint_type = 'FOREIGN KEY'
        and constraint_name = 'concordium_payments_settlement_entry_id_fk'
    `)) as unknown as Array<{ constraint_name: string }>;
    expect(fks).toHaveLength(1);
  });
});
