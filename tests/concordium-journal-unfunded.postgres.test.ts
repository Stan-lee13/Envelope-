import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

const database = useTestEnv();
const enabled = Boolean(database && process.env.REAL_DATABASE_URL);
const d = enabled ? describe : describe.skip;

d("concordium unfunded settlement (real Postgres)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { eq, sql } = await import("drizzle-orm");
  const S = await import("../lib/concordium/store");

  beforeAll(async () => {
    const db = getDb();
    if (Number(process.env.DB_POOL_MAX ?? 5) < 1) throw new Error("DB_POOL_MAX < 1.");
  });

  beforeEach(async () => {
    const db = getDb();
    await db.execute(sql`truncate table concordium_payments, journal_postings, journal_entries, asset_balances, ledger_accounts, organizations restart identity cascade`);
  });

  it("settles without prior funding", async () => {
    const db = getDb();
    const orgId = "org_uf_" + Math.random().toString(36).slice(2, 8);
    await db.insert(schema.organizations).values({ id: orgId, name: "UF org" });
    const id = "ccp_uf_" + Math.random().toString(36).slice(2, 10);
    await db.insert(schema.concordiumPayments).values({
      id, direction: "buyer", orgId, network: "concordium-testnet",
      assetId: "ccd", assetSymbol: "CCD", decimals: 6, amountAtomic: "250000", amountMinor: 25,
      recipient: "4recipient", resource: "/r", requirements: { scheme: "exact" },
      requirementsHash: "rh", intentHash: "ih_" + id, status: "RESERVED",
      problems: [], agentKey: null,
    });
    const changed = await S.settleAuthority(id, [], 25, {
      transactionHash: "0xtx", payer: "4payer", finality: "FINAL", receipt: {},
    });
    expect(changed).not.toBeNull();
    expect(changed!.status).toBe("FINALIZED");
  });
});
