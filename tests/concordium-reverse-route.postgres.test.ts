import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

const database = useTestEnv();
const enabled = Boolean(database && process.env.REAL_DATABASE_URL);
const d = enabled ? describe : describe.skip;

d("concordium reverse route (real Postgres)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { eq, sql } = await import("drizzle-orm");
  const S = await import("../lib/concordium/store");
  const { handlers } = await import("../lib/api/handlers");

  beforeAll(async () => {
    const db = getDb();
    const versions = (await db.execute(sql`select version() as v`)) as unknown as Array<{ v: string }>;
    if (/pglite/i.test(String(versions[0]?.v ?? ""))) throw new Error("Needs real Postgres.");
  });

  beforeEach(async () => {
    const db = getDb();
    await db.execute(sql`truncate table concordium_payments, journal_postings, journal_entries, asset_balances, ledger_accounts, organizations restart identity cascade`);
  });

  async function seed(orgId: string) {
    const db = getDb();
    await db.insert(schema.organizations).values({ id: orgId, name: "Org " + orgId });
    const id = "ccp_" + Math.random().toString(36).slice(2, 10);
    await db.insert(schema.concordiumPayments).values({
      id, direction: "buyer", orgId, network: "concordium-testnet",
      assetId: "ccd", assetSymbol: "CCD", decimals: 6, amountAtomic: "250000", amountMinor: 25,
      recipient: "4recipient", resource: "/r", requirements: { scheme: "exact" },
      requirementsHash: "rh", intentHash: "ih_" + id, status: "RESERVED",
      problems: [], agentKey: null,
    });
    await S.settleAuthority(id, [], 25, { transactionHash: "0xtx", payer: "4payer", finality: "FINAL", receipt: {} });
    return id;
  }

  it("reverses a finalized payment and posts a reversal entry", async () => {
    const orgId = "org_rr_" + Math.random().toString(36).slice(2, 6);
    const id = await seed(orgId);
    const scope = { orgId, userId: "usr_test", role: "owner" } as any;
    const res = await handlers["POST /api/concordium/payments/:id/reverse"]!({ params: { id }, body: { reason: "refund" }, scope });
    expect(res.status ?? 200).toBe(200);
    expect((res.body as { status: string }).status).toBe("FAILED");
    const db = getDb();
    const entries = await db.select().from(schema.journalEntries).where(eq(schema.journalEntries.orgId, orgId));
    expect(entries.some((e) => e.kind === "reversal")).toBe(true);
  });

  it("returns 409 for a non-finalized payment", async () => {
    const orgId = "org_rr2_" + Math.random().toString(36).slice(2, 6);
    const db = getDb();
    await db.insert(schema.organizations).values({ id: orgId, name: "Org2" });
    const id = "ccp_" + Math.random().toString(36).slice(2, 10);
    await db.insert(schema.concordiumPayments).values({
      id, direction: "buyer", orgId, network: "concordium-testnet",
      assetId: "ccd", assetSymbol: "CCD", decimals: 6, amountAtomic: "250000", amountMinor: 25,
      recipient: "4recipient", resource: "/r", requirements: { scheme: "exact" },
      requirementsHash: "rh", intentHash: "ih_" + id, status: "RESERVED",
      problems: [], agentKey: null,
    });
    const scope = { orgId, userId: "usr_test", role: "owner" } as any;
    const res = await handlers["POST /api/concordium/payments/:id/reverse"]!({ params: { id }, body: {}, scope });
    expect(res.status).toBe(409);
  });

  it("returns 404 for another organization's payment", async () => {
    const orgId = "org_rr3_" + Math.random().toString(36).slice(2, 6);
    const id = await seed(orgId);
    const scope = { orgId: "org_other", userId: "usr_test", role: "owner" } as any;
    const res = await handlers["POST /api/concordium/payments/:id/reverse"]!({ params: { id }, body: {}, scope });
    expect(res.status).toBe(404);
  });

  it("returns 404 for an unknown payment", async () => {
    const scope = { orgId: "org_x", userId: "usr_test", role: "owner" } as any;
    const res = await handlers["POST /api/concordium/payments/:id/reverse"]!({ params: { id: "nope" }, body: {}, scope });
    expect(res.status).toBe(404);
  });
});
