import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

const database = useTestEnv();
const enabled = Boolean(database && process.env.REAL_DATABASE_URL);
const d = enabled ? describe : describe.skip;

d("concordium journal posting (real Postgres)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { eq, sql } = await import("drizzle-orm");
  const S = await import("../lib/concordium/store");
  const J = await import("../lib/accounting/journal");

  beforeAll(async () => {
    const db = getDb();
    const versions = (await db.execute(sql`select version() as v`)) as unknown as Array<{ v: string }>;
    if (/pglite/i.test(String(versions[0]?.v ?? ""))) throw new Error("Needs real Postgres.");
    if (Number(process.env.DB_POOL_MAX ?? 5) < 1) throw new Error("DB_POOL_MAX < 1.");
  });

  beforeEach(async () => {
    const db = getDb();
    await db.execute(sql`truncate table concordium_payments, journal_postings, journal_entries, asset_balances, ledger_accounts, organizations restart identity cascade`);
  });

  async function setup() {
    const db = getDb();
    const orgId = "org_test_" + Math.random().toString(36).slice(2, 8);
    await db.insert(schema.organizations).values({ id: orgId, name: "Test org" });
    const id = "ccp_" + Math.random().toString(36).slice(2, 10);
    await db.insert(schema.concordiumPayments).values({
      id, direction: "buyer", orgId, network: "concordium-testnet",
      assetId: "ccd", assetSymbol: "CCD", decimals: 6, amountAtomic: "250000", amountMinor: 25,
      recipient: "4recipient", resource: "/r", requirements: { scheme: "exact" },
      requirementsHash: "rh", intentHash: "ih_" + id, status: "RESERVED",
      problems: [], agentKey: null,
    });
    return { orgId, id };
  }

  it("creates owner-liability and external-settlement accounts and a balanced entry", async () => {
    const { orgId, id } = await setup();
    // Fund the owner's available CCD so the spend can post (mirrors how real envelopes are funded).
    await J.fundAssetAccount({ orgId, ownerKind: "organization", ownerId: orgId, assetId: "native:CCD:concordium-testnet", amount: 250000n, ref: "fund:" + id });
    const changed = await S.settleAuthority(id, [], 25, {
      transactionHash: "0xtx", payer: "4payer", finality: "FINAL", receipt: {},
    });
    expect(changed).not.toBeNull();
    const db = getDb();
    const accounts = await db.select().from(schema.ledgerAccounts).where(eq(schema.ledgerAccounts.orgId, orgId));
    const liability = accounts.find((a) => a.type === "liability" && a.code.includes("available"));
    const external = accounts.find((a) => a.type === "asset" && a.code.includes("external-settlement"));
    expect(liability).toBeTruthy();
    expect(external).toBeTruthy();
    const entries = await db.select().from(schema.journalEntries).where(eq(schema.journalEntries.orgId, orgId));
    const entry = entries.find((e) => e.ref.includes("settle")) ?? entries[0]!;
    expect(entry).toBeTruthy();
    const postings = await db.select().from(schema.journalPostings).where(eq(schema.journalPostings.entryId, entry!.id));
    const sum = postings.reduce((s, p) => s + BigInt(String(p.atomic)), 0n);
    expect(sum).toBe(0n);
    // available decreased: liability available balance = -sum postings on that account
    const availPostings = postings.filter((p) => p.accountId === liability!.id);
    const availSum = availPostings.reduce((s, p) => s + BigInt(String(p.atomic)), 0n);
    expect(availSum).toBe(250000n);
  });

  it("is idempotent on retry", async () => {
    const { orgId, id } = await setup();
    await J.fundAssetAccount({ orgId, ownerKind: "organization", ownerId: orgId, assetId: "native:CCD:concordium-testnet", amount: 250000n, ref: "fund:" + id });
    const first = await S.settleAuthority(id, [], 25, { transactionHash: "0xtx", payer: null, finality: "FINAL", receipt: {} });
    expect(first).not.toBeNull();
    // second call: status no longer settleable -> null
    const second = await S.settleAuthority(id, [], 25, { transactionHash: "0xtx2", payer: null, finality: "FINAL", receipt: {} });
    expect(second).toBeNull();
  });

  it("settles without prior funding (on-demand funding)", async () => {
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

  it("posts a reversal entry when a finalized payment is reversed", async () => {
    const db = getDb();
    const orgId = "org_rev_" + Math.random().toString(36).slice(2, 8);
    await db.insert(schema.organizations).values({ id: orgId, name: "Rev org" });
    const id = "ccp_rev_" + Math.random().toString(36).slice(2, 10);
    await db.insert(schema.concordiumPayments).values({
      id, direction: "buyer", orgId, network: "concordium-testnet",
      assetId: "ccd", assetSymbol: "CCD", decimals: 6, amountAtomic: "250000", amountMinor: 25,
      recipient: "4recipient", resource: "/r", requirements: { scheme: "exact" },
      requirementsHash: "rh", intentHash: "ih_" + id, status: "RESERVED",
      problems: [], agentKey: null,
    });
    const finalized = await S.settleAuthority(id, [], 25, {
      transactionHash: "0xtx", payer: "4payer", finality: "FINAL", receipt: {},
    });
    expect(finalized).not.toBeNull();
    const reversed = await S.reverseAuthority(id, "test reversal");
    expect(reversed).not.toBeNull();
    expect(reversed!.status).toBe("FAILED");
    const entries = await db.select().from(schema.journalEntries).where(eq(schema.journalEntries.orgId, orgId));
    expect(entries.length).toBe(3);
    expect(entries.some((e) => e.kind === "reversal")).toBe(true);
  });

  it("restores spent budget on reverse", async () => {
    const db = getDb();
    const orgId = "org_blk_" + Math.random().toString(36).slice(2, 8);
    await db.insert(schema.organizations).values({ id: orgId, name: "Blk org" });
    const rootId = "root_" + Math.random().toString(36).slice(2, 8);
    await db.insert(schema.roots).values({ id: rootId, orgId, principal: "p", principalName: "p", title: "t", currency: "USD", limitMinor: 1000 });
    const blockId = "blk_" + Math.random().toString(36).slice(2, 8);
    await db.insert(schema.blocks).values({ id: blockId, rootId, orgId, parentId: null, depth: 0, hash: "h", holder: "h", holderLabel: "h", caps: { limit: 1000, currency: "USD", perPayment: 1000, payees: null, purposes: null, notAfter: new Date().toISOString(), splits: 1 } as any, raw: {} as any, spentMinor: 0, reservedMinor: 0 });
    const id = "ccp_blk_" + Math.random().toString(36).slice(2, 10);
    await db.insert(schema.concordiumPayments).values({
      id, direction: "buyer", orgId, rootId, network: "concordium-testnet",
      assetId: "ccd", assetSymbol: "CCD", decimals: 6, amountAtomic: "250000", amountMinor: 25,
      recipient: "4recipient", resource: "/r", requirements: { scheme: "exact" },
      requirementsHash: "rh", intentHash: "ih_" + id, status: "RESERVED",
      problems: [], agentKey: null, chainIds: [blockId],
    });
    await S.settleAuthority(id, [blockId], 25, { transactionHash: "0xtx", payer: "4payer", finality: "FINAL", receipt: {} });
    const blockBefore = await db.query.blocks.findFirst({ where: eq(schema.blocks.id, blockId) });
    expect(blockBefore!.spentMinor).toBe(25);
    await S.reverseAuthority(id, "refund");
    const blockAfter = await db.query.blocks.findFirst({ where: eq(schema.blocks.id, blockId) });
    expect(blockAfter!.spentMinor).toBe(0);
  });

  it("releaseAuthority reverses a finalized payment (release flow)", async () => {
    const db = getDb();
    const orgId = "org_rel_" + Math.random().toString(36).slice(2, 8);
    await db.insert(schema.organizations).values({ id: orgId, name: "Rel org" });
    const id = "ccp_rel_" + Math.random().toString(36).slice(2, 10);
    await db.insert(schema.concordiumPayments).values({
      id, direction: "buyer", orgId, network: "concordium-testnet",
      assetId: "ccd", assetSymbol: "CCD", decimals: 6, amountAtomic: "250000", amountMinor: 25,
      recipient: "4recipient", resource: "/r", requirements: { scheme: "exact" },
      requirementsHash: "rh", intentHash: "ih_" + id, status: "RESERVED",
      problems: [], agentKey: null,
    });
    await S.settleAuthority(id, [], 25, { transactionHash: "0xtx", payer: "4payer", finality: "FINAL", receipt: {} });
    const released = await S.releaseAuthority(id, [], 25, "FAILED", { allowInDoubt: true });
    expect(released).not.toBeNull();
    expect(released!.status).toBe("FAILED");
    const entries = await db.select().from(schema.journalEntries).where(eq(schema.journalEntries.orgId, orgId));
    expect(entries.some((e) => e.kind === "reversal")).toBe(true);
  });
});
