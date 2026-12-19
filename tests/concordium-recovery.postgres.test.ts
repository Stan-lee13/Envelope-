import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

const database = useTestEnv();
const enabled = Boolean(database && process.env.REAL_DATABASE_URL);
const d = enabled ? describe : describe.skip;

d("concordium recovery (real Postgres)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { eq, sql } = await import("drizzle-orm");
  const S = await import("../lib/concordium/store");
  const CC = await import("../lib/concordium/api");
  const { scriptedFacilitator } = await import("../lib/concordium/facilitator");

  beforeAll(async () => {
    const db = getDb();
    const versions = (await db.execute(sql`select version() as v`)) as unknown as Array<{ v: string }>;
    if (/pglite/i.test(String(versions[0]?.v ?? ""))) throw new Error("Needs real Postgres.");
  });

  beforeEach(async () => {
    const db = getDb();
    await db.execute(sql`truncate table concordium_payments, journal_postings, journal_entries, asset_balances, ledger_accounts, organizations restart identity cascade`);
  });

  it("finalizes a submitted payment when the chain reports finalized", async () => {
    const orgId = "org_rec_ " + Math.random().toString(36).slice(2, 6);
    const db = getDb();
    await db.insert(schema.organizations).values({ id: orgId, name: "Org" });
    const id = "ccp_" + Math.random().toString(36).slice(2, 10);
    await db.insert(schema.concordiumPayments).values({
      id, direction: "buyer", orgId, network: "concordium-testnet",
      assetId: "ccd", assetSymbol: "CCD", decimals: 6, amountAtomic: "250000", amountMinor: 25,
      recipient: "4recipient", resource: "/r", requirements: { scheme: "exact" },
      requirementsHash: "rh", intentHash: "ih_" + id, status: "SUBMITTED",
      transactionHash: "0xtx", problems: [], agentKey: null,
    });
    const f = scriptedFacilitator({ status: { status: "finalized", transaction: "0xtx", payer: "4payer" } });
    const res = await CC.recoverPayment({ params: { id }, body: {}, scope: { orgId, userId: "u", role: "owner" } } as never, f);
    expect(res.status ?? 200).toBe(200);
    expect((res.body as { status: string }).status).toBe("FINALIZED");
    const entries = await db.select().from(schema.journalEntries).where(eq(schema.journalEntries.orgId, orgId));
    expect(entries.some((e) => e.kind === "transfer")).toBe(true);
  });

  it("releases a payment when the chain reports failed", async () => {
    const orgId = "org_rec2_" + Math.random().toString(36).slice(2, 6);
    const db = getDb();
    await db.insert(schema.organizations).values({ id: orgId, name: "Org2" });
    const id = "ccp_" + Math.random().toString(36).slice(2, 10);
    await db.insert(schema.concordiumPayments).values({
      id, direction: "buyer", orgId, network: "concordium-testnet",
      assetId: "ccd", assetSymbol: "CCD", decimals: 6, amountAtomic: "250000", amountMinor: 25,
      recipient: "4recipient", resource: "/r", requirements: { scheme: "exact" },
      requirementsHash: "rh", intentHash: "ih_" + id, status: "IN_DOUBT",
      transactionHash: "0xtx", problems: [], agentKey: null,
    });
    const f = scriptedFacilitator({ status: { status: "failed", transaction: "0xtx", reason: "rejected" } });
    const res = await CC.recoverPayment({ params: { id }, body: {}, scope: { orgId, userId: "u", role: "owner" } } as never, f);
    expect(res.status).toBe(402);
    expect((res.body as { status: string }).status).toBe("FAILED");
  });
});
