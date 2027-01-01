/**
 * Public Concordium proof projection vs the authenticated organization view.
 *
 * Populates an organization, owner/agent authority chain and a settled payment with a journal entry, then calls
 * the public proof route unauthenticated: no journal entry id, ledger account id, private ref, raw postings or
 * live spent/reserved counters may appear, while the public authority evidence and a balanced result remain.
 * The authenticated organization route still returns the operational accounting detail.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

const database = useTestEnv();
const enabled = Boolean(database && process.env.REAL_DATABASE_URL);
const d = enabled ? describe : describe.skip;

d("concordium public proof projection (real Postgres)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { sql } = await import("drizzle-orm");
  const S = await import("../lib/concordium/store");
  const { handlers } = await import("../lib/api/handlers");

  beforeAll(async () => {
    const db = getDb();
    const versions = (await db.execute(sql`select version() as v`)) as unknown as Array<{ v: string }>;
    if (/pglite/i.test(String(versions[0]?.v ?? ""))) throw new Error("Needs real Postgres.");
  });

  beforeEach(async () => {
    await getDb().execute(sql`truncate table concordium_payments, journal_postings, journal_entries, asset_balances, ledger_accounts, organizations, roots, blocks restart identity cascade`);
  });

  async function seed() {
    const db = getDb();
    const orgId = "org_pf_" + Math.random().toString(36).slice(2, 8);
    await db.insert(schema.organizations).values({ id: orgId, name: "Proof org" });
    const rootId = "root_pf_" + Math.random().toString(36).slice(2, 8);
    await db.insert(schema.roots).values({ id: rootId, orgId, principal: "pk_owner_proof", principalName: "Owner", title: "Budget", currency: "CCD", limitMinor: 1000 });
    const blockId = "blk_pf_" + Math.random().toString(36).slice(2, 8);
    await db.insert(schema.blocks).values({
      id: blockId, rootId, orgId, parentId: null, depth: 0, hash: "h", holder: "pk_agent_proof", holderLabel: "agent-proof",
      caps: { limit: 1000, currency: "CCD", perPayment: 1000, payees: null, purposes: null, notAfter: new Date(Date.now() + 3600_000).toISOString(), splits: 0 } as never,
      raw: {} as never, spentMinor: 0, reservedMinor: 0,
    });
    const id = "ccp_pf_" + Math.random().toString(36).slice(2, 10);
    await db.insert(schema.concordiumPayments).values({
      id, direction: "buyer", orgId, rootId, leafId: blockId, chainIds: [blockId], agentKey: null, account: null,
      network: "concordium-testnet", assetId: "ccd", assetSymbol: "CCD", decimals: 6,
      amountAtomic: "250000", amountMinor: 25, recipient: "4recipient", resource: "/r",
      requirements: { scheme: "exact" }, requirementsHash: "rh", intentHash: "ih_" + id, status: "RESERVED", problems: [],
    });
    const settled = await S.settleAuthority(id, [blockId], 25, { transactionHash: "0xproof", payer: "4payer", finality: "finalized", receipt: { v: "envelope-concordium-receipt/1" } });
    expect(settled?.status).toBe("FINALIZED");
    const stored = await S.paymentById(id);
    expect(stored!.settlementEntryId).toBeTruthy();
    const journal = await S.paymentSettlementJournal(stored!);
    expect(journal).not.toBeNull();
    return { orgId, id, rootId, blockId, journal: journal! };
  }

  it("public proof exposes no internal accounting identifiers or live counters, and keeps authority evidence", async () => {
    const { orgId, id, rootId, blockId, journal } = await seed();
    const res = await handlers["GET /api/proof/concordium/:id"]!({ params: { id }, body: undefined });
    expect(res.status ?? 200).toBe(200);
    const body = res.body as Record<string, unknown>;
    const text = JSON.stringify(body);
    expect(text).not.toContain(orgId);
    for (const posting of journal.postings) expect(text).not.toContain(posting.accountId);
    expect(text).not.toContain(journal.ref);
    expect(text).not.toContain("\"settlementEntryId\"");
    expect(text).not.toContain("\"postings\"");
    expect(text).not.toContain("\"accountId\"");
    expect(text).not.toContain("\"entryId\"");
    expect(text).not.toContain('"journalEntryIds":["');
    expect(text).not.toContain("\"spent\"");
    expect(text).not.toContain("\"reserved\"");
    // Public authority evidence remains.
    expect((body.payment as { id: string }).id).toBe(id);
    expect((body.payment as { transaction: string }).transaction).toBe("0xproof");
    expect((body.authority as { rootId: string }).rootId).toBe(rootId);
    const blocksOut = (body.authority as { blocks: Array<Record<string, unknown>> }).blocks;
    expect(blocksOut).toHaveLength(1);
    expect(blocksOut[0]).toMatchObject({ id: blockId, holder: "agent-proof", limit: 1000 });
    // Designed public verification result: balanced, with a count, and nothing internal.
    expect(body.journal).toEqual({ balanced: true, postingCount: 2 });
    // Public transaction identity still strips accounting ids.
    expect((body.transaction as { accounting: { journalEntryIds: unknown[] } }).accounting.journalEntryIds).toEqual([]);
  });

  it("the authenticated organization view keeps the operational accounting detail", async () => {
    const { orgId, id, journal } = await seed();
    const scope = { orgId, userId: "usr_test", role: "owner" } as never;
    const res = await handlers["GET /api/concordium/payments/:id"]!({ params: { id }, body: undefined, scope });
    expect(res.status ?? 200).toBe(200);
    const accounting = (res.body as { accounting: { settlementEntryId: number; journal: { entryId: number; ref: string; balanced: boolean; postings: Array<{ accountId: string }> } } | null }).accounting;
    expect(accounting).not.toBeNull();
    expect(accounting!.settlementEntryId).toBe(journal.entryId);
    expect(accounting!.journal.ref).toBe(journal.ref);
    expect(accounting!.journal.postings.map((p) => p.accountId)).toEqual(journal.postings.map((p) => p.accountId));
    // Another organization cannot read it.
    const other = await handlers["GET /api/concordium/payments/:id"]!({ params: { id }, body: undefined, scope: { orgId: "org_other", userId: "u", role: "owner" } as never });
    expect(other.status).toBe(404);
  });
});
