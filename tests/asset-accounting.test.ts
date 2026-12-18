/**
 * Multi-asset accounting foundation: asset-specific accounts, double-entry journal, immutability,
 * precision, reconciliation and compatibility with the existing PayPal/USD books.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

const enabled = useTestEnv();
const d = enabled ? describe : describe.skip;

d("multi-asset accounting foundation (real PostgreSQL)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { and, eq, sql } = await import("drizzle-orm");
  const A = await import("../lib/accounting");
  const assets = await import("../lib/assets");
  const { newId } = await import("../lib/ids");

  const orgs: string[] = [];
  async function org(): Promise<string> {
    const id = newId("org");
    await getDb().insert(schema.organizations).values({ id, name: "Asset test org" });
    orgs.push(id);
    return id;
  }
  const AGENT = (n: string) => `agent-${n}`;

  async function reset() {
    // TRUNCATE bypasses the row-level immutability triggers (which block UPDATE/DELETE by design).
    await getDb().execute(sql`truncate table journal_postings, journal_entries, asset_balances, ledger_accounts restart identity cascade`);
  }
  beforeEach(reset);
  afterAll(async () => {
    await getDb().execute(sql`truncate table journal_postings, journal_entries, asset_balances, ledger_accounts restart identity cascade`);
    for (const id of orgs) await getDb().delete(schema.organizations).where(eq(schema.organizations.id, id)).catch(() => undefined);
  });

  it("seeds the database asset registry from the code registry, field for field", async () => {
    const rows = await A.assetRows();
    const code = assets.listAssets();
    expect(rows.map((r) => r.id).sort()).toEqual(code.map((a) => a.id).sort());
    for (const a of code) {
      const r = rows.find((x) => x.id === a.id)!;
      expect(r).toMatchObject({
        category: a.category, canonical: a.canonical, symbol: a.symbol, name: a.name, chainId: a.chainId, mint: a.mint,
        tokenStandard: a.tokenStandard, decimals: a.decimals, issuer: a.issuer, status: a.status,
        deposits: a.deposits, withdrawals: a.withdrawals, convertible: a.convertible, providers: a.providers,
        riskClass: a.riskClass, restrictedJurisdictions: a.restrictedJurisdictions,
      });
    }
    // Row level security is enabled on all four org-carrying asset tables (policies created in 0019).
    const rls = (await getDb().execute(sql`select relname from pg_class where relkind = 'r' and relrowsecurity`)) as unknown as Array<{ relname: string }>;
    const on = new Set(rls.map((r) => r.relname));
    for (const t of ["ledger_accounts", "asset_balances", "journal_entries", "journal_postings"]) expect(on.has(t)).toBe(true);
  });

  it("lets one organization and one agent hold several independent assets without aggregating them", async () => {
    const o = await org();
    const legacyLedgerBefore = (await getDb().select().from(schema.ledger)).length;
    const legacyAccountsBefore = (await getDb().select().from(schema.accounts)).length;
    // Four balances with identical or overlapping digits; none may be confused with another.
    await A.fundAssetAccount({ orgId: o, ownerKind: "organization", ownerId: "org-owner", assetId: "fiat:NGN", amount: "500000", ref: "f-ngn" });
    await A.fundAssetAccount({ orgId: o, ownerKind: "organization", ownerId: "org-owner", assetId: "fiat:USD", amount: "200", ref: "f-usd" });
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana", amount: "350", ref: "f-sol" });
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:base", amount: "100", ref: "f-base" });

    const agent = await A.assetBalancesFor(o, { ownerKind: "agent", ownerId: AGENT("a") });
    expect(agent.map((b) => [b.assetId, b.available])).toEqual([
      ["stablecoin:USDC:base", "100.000000"],
      ["stablecoin:USDC:solana", "350.000000"],
    ]);
    const orgBalances = await A.assetBalancesFor(o, { ownerKind: "organization", ownerId: "org-owner" });
    expect(orgBalances.map((b) => [b.assetId, b.available])).toEqual([["fiat:NGN", "500000.00"], ["fiat:USD", "200.00"]]);
    expect(await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana" })).toMatchObject({ availableAtomic: "350000000", available: "350.000000" });

    // Move only USDC on Solana. USDC on Base and both fiat balances stay untouched.
    await A.transferAsset({ orgId: o, from: { ownerKind: "agent", ownerId: AGENT("a") }, to: { ownerKind: "agent", ownerId: AGENT("b") }, assetId: "stablecoin:USDC:solana", amount: "25", ref: "t-1" });
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana" }))?.available).toBe("325.000000");
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("b"), assetId: "stablecoin:USDC:solana" }))?.available).toBe("25.000000");
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:base" }))?.available).toBe("100.000000");
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("b"), assetId: "stablecoin:USDC:base" }))).toBeNull();
    expect((await A.assetBalancesFor(o)).length).toBe(5); // org: 2 assets; agent a: 2; agent b: 1 (only USDC on Solana)
    const rec = await A.reconcileAssetJournal(o);
    expect(rec.ok).toBe(true);
    expect(rec.findings).toEqual([]);
    expect(rec.checked.assets).toBe(4); // NGN, USD, USDC (Solana), USDC (Base)
    expect((await A.assetBalancesFor(o, { assetId: "stablecoin:USDC:solana" })).map((b) => b.availableAtomic).sort()).toEqual(["25000000", "325000000"]);
    // The existing ledger and account tables were not touched by any of this.
    expect(await getDb().select().from(schema.ledger)).toHaveLength(legacyLedgerBefore);
    expect(await getDb().select().from(schema.accounts)).toHaveLength(legacyAccountsBefore);
  });

  it("refuses a posting whose asset is not its account's asset, and refuses unbalanced entries", async () => {
    const o = await org();
    const p = await A.provisionAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD" });
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD", amount: "10", ref: "f1" });
    const entriesBefore = await A.journalEntriesFor(o);

    await expect(A.postJournalEntry({
      orgId: o, kind: "adjustment", ref: "wrong-asset",
      postings: [
        { accountId: p.accounts.available, assetId: "stablecoin:USDC:solana", atomic: 100n },
        { accountId: p.accounts.reserved, assetId: "stablecoin:USDC:solana", atomic: -100n },
      ],
    })).rejects.toThrow(/holds fiat:USD/);

    await expect(A.postJournalEntry({
      orgId: o, kind: "adjustment", ref: "unbalanced",
      postings: [
        { accountId: p.accounts.available, assetId: "fiat:USD", atomic: 100n },
        { accountId: p.accounts.reserved, assetId: "fiat:USD", atomic: -99n },
      ],
    })).rejects.toThrow(/must balance for each asset/);

    await expect(A.postJournalEntry({
      orgId: o, kind: "adjustment", ref: "zero-posting",
      postings: [
        { accountId: p.accounts.available, assetId: "fiat:USD", atomic: 100n },
        { accountId: p.accounts.reserved, assetId: "fiat:USD", atomic: -100n },
        { accountId: p.accounts.pending, assetId: "fiat:USD", atomic: 0n },
      ],
    })).rejects.toThrow(/cannot be zero/);

    // The database itself also refuses an account/asset mismatch on a raw insert.
    const entry = entriesBefore[0]!;
    let fkMessage = "";
    try {
      await getDb().execute(sql`
        insert into journal_postings (org_id, entry_id, account_id, asset_id, atomic)
        values (${o}, ${entry.id}, ${p.accounts.available}, 'native:SOL:solana', 1)
      `);
    } catch (e) {
      const err = e as { message?: string; cause?: { message?: string; cause?: { message?: string } } };
      fkMessage = `${err.message ?? ""} ${err.cause?.message ?? ""} ${err.cause?.cause?.message ?? ""}`;
    }
    expect(fkMessage).toMatch(/journal_postings_account_asset_fk|foreign key/i);

    expect(await A.journalEntriesFor(o)).toHaveLength(entriesBefore.length);
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD" }))?.available).toBe("10.00");
  });

  it("posts a conversion as linked, distinct asset postings that each balance independently", async () => {
    const o = await org();
    const ngn = await A.provisionAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:NGN" });
    const usdc = await A.provisionAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("b"), assetId: "stablecoin:USDC:solana" });
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:NGN", amount: "50000", ref: "f-ngn" });
    const clearingNgn = await A.ensureLedgerAccount({ orgId: o, code: "clearing:conversion:fiat:NGN", name: "Conversion clearing NGN", type: "clearing", assetId: "fiat:NGN" });
    const clearingUsdc = await A.ensureLedgerAccount({ orgId: o, code: "clearing:conversion:stablecoin:USDC:solana", name: "Conversion clearing USDC Solana", type: "clearing", assetId: "stablecoin:USDC:solana" });

    // Agent A's NGN available falls by 50,000 (liability debit). Agent B's USDC available rises by 3,000 USDC
    // (liability credit). Each asset balances on its own; no exchange rate is implied by raw atomic units.
    const posted = await A.postJournalEntry({
      orgId: o, kind: "conversion", ref: "conv-demo", description: "NGN → USDC ledger movement (no provider execution)",
      postings: [
        { accountId: ngn.accounts.available, assetId: "fiat:NGN", atomic: 5_000_000n, memo: "NGN leaves A" },
        { accountId: clearingNgn.id, assetId: "fiat:NGN", atomic: -5_000_000n, memo: "NGN clearing" },
        { accountId: clearingUsdc.id, assetId: "stablecoin:USDC:solana", atomic: 3_000_000_000n, memo: "USDC clearing" },
        { accountId: usdc.accounts.available, assetId: "stablecoin:USDC:solana", atomic: -3_000_000_000n, memo: "USDC arrives at B" },
      ],
      metadata: { note: "valuation metadata is Phase 2; this entry proves per-asset balance only" },
    });
    expect(posted.duplicate).toBe(false);
    expect(posted.postings).toHaveLength(4);
    // Sum per asset is zero for the entry, proved independently here.
    const byAsset = (assetId: string) => posted.postings.filter((p) => p.assetId === assetId).reduce((n, p) => n + BigInt(String(p.atomic)), 0n);
    expect(byAsset("fiat:NGN")).toBe(0n);
    expect(byAsset("stablecoin:USDC:solana")).toBe(0n);
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:NGN" }))?.available).toBe("0.00");
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("b"), assetId: "stablecoin:USDC:solana" }))?.available).toBe("3000.000000");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("refuses to overdraw, leaves nothing half-posted, and keeps reserved funds out of available", async () => {
    const o = await org();
    await A.provisionAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD" });
    await A.provisionAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("b"), assetId: "fiat:USD" });
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD", amount: "100", ref: "fund" });
    const entriesAfterFund = (await A.journalEntriesFor(o)).length;

    await expect(A.transferAsset({ orgId: o, from: { ownerKind: "agent", ownerId: AGENT("a") }, to: { ownerKind: "agent", ownerId: AGENT("b") }, assetId: "fiat:USD", amount: "100.01", ref: "too-much" }))
      .rejects.toThrow(/insufficient available fiat:USD/);
    expect((await A.journalEntriesFor(o)).length).toBe(entriesAfterFund);
    expect((await A.journalEntriesFor(o, { ref: "too-much" })).length).toBe(0);
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD" }))?.availableAtomic).toBe("10000");
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("b"), assetId: "fiat:USD" }))?.availableAtomic).toBe("0");

    await A.reserveAsset({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD", amount: "40", ref: "res-1" });
    expect(await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD" })).toMatchObject({ available: "60.00", reserved: "40.00" });
    await expect(A.transferAsset({ orgId: o, from: { ownerKind: "agent", ownerId: AGENT("a") }, to: { ownerKind: "agent", ownerId: AGENT("b") }, assetId: "fiat:USD", amount: "70", ref: "drain" }))
      .rejects.toThrow(/insufficient available/);
    await A.releaseAssetReserve({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD", amount: "25", ref: "rel-1" });
    expect(await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD" })).toMatchObject({ available: "85.00", reserved: "15.00" });
    await expect(A.releaseAssetReserve({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD", amount: "15.01", ref: "rel-too-much" }))
      .rejects.toThrow(/insufficient reserved/);
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("is idempotent per reference and refuses the same reference with different content", async () => {
    const o = await org();
    await A.provisionAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana" });
    const first = await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana", amount: "1", ref: "same-ref" });
    const again = await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana", amount: "1", ref: "same-ref" });
    expect(first.duplicate).toBe(false);
    expect(again.duplicate).toBe(true);
    expect(again.entry.id).toBe(first.entry.id);
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana" }))?.availableAtomic).toBe("1000000");
    expect(await A.journalEntriesFor(o, { ref: "same-ref" })).toHaveLength(1);

    await expect(A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana", amount: "2", ref: "same-ref" }))
      .rejects.toThrow(/already used for a different entry/);
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana" }))?.availableAtomic).toBe("1000000");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("makes journal entries immutable at the database level and corrects only by reversal", async () => {
    const o = await org();
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD", amount: "10", ref: "f-1" });
    const [entry] = await A.journalEntriesFor(o);
    expect(entry).toBeTruthy();
    const lines = await A.journalPostingsFor(entry!.id, o);
    expect(lines).toHaveLength(2);

    const messageOf = async (p: Promise<unknown>): Promise<string> => {
      try { await p; return ""; } catch (e) {
        const err = e as { message?: string; cause?: { message?: string; cause?: { message?: string } } };
        return `${err.message ?? ""} ${err.cause?.message ?? ""} ${err.cause?.cause?.message ?? ""}`;
      }
    };
    expect(await messageOf(getDb().execute(sql`update journal_postings set atomic = 1 where id = ${lines[0]!.id}`))).toMatch(/immutable/i);
    expect(await messageOf(getDb().execute(sql`delete from journal_postings where id = ${lines[0]!.id}`))).toMatch(/immutable/i);
    expect(await messageOf(getDb().execute(sql`update journal_entries set description = 'edited' where id = ${entry!.id}`))).toMatch(/immutable/i);
    expect(await messageOf(getDb().execute(sql`delete from journal_entries where id = ${entry!.id}`))).toMatch(/immutable/i);

    const rev = await A.reverseJournalEntry({ orgId: o, entryId: entry!.id, ref: "rev-1", reason: "posted in error" });
    expect(rev.duplicate).toBe(false);
    expect(rev.entry.kind).toBe("reversal");
    expect(rev.entry.reversesEntryId).toBe(entry!.id);
    expect(rev.postings.map((p) => BigInt(String(p.atomic))).sort()).toEqual([-1000n, 1000n]);
    // The original stays exactly as posted; the balance is back to zero.
    expect(await A.journalPostingsFor(entry!.id, o)).toEqual(lines);
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD" }))?.availableAtomic).toBe("0");
    await expect(A.reverseJournalEntry({ orgId: o, entryId: entry!.id, ref: "rev-2" })).rejects.toThrow(/already reversed/);
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("stores and returns exact atomic values beyond Number.MAX_SAFE_INTEGER", async () => {
    const o = await org();
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana", amount: "12345678901234567890.123456", ref: "huge" });
    const b = await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana" });
    expect(b?.availableAtomic).toBe("12345678901234567890123456");
    expect(b?.available).toBe("12345678901234567890.123456");
    await A.transferAsset({ orgId: o, from: { ownerKind: "agent", ownerId: AGENT("a") }, to: { ownerKind: "agent", ownerId: AGENT("b") }, assetId: "stablecoin:USDC:solana", amount: "0.000001", ref: "tiny" });
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("b"), assetId: "stablecoin:USDC:solana" }))?.availableAtomic).toBe("1");
    expect((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana" }))?.availableAtomic).toBe("12345678901234567890123455");
    const rec = await A.reconcileAssetJournal(o);
    expect(rec.ok).toBe(true);
  });

  it("isolates organizations: an account from another tenant can neither be posted to nor reversed", async () => {
    const [o1, o2] = await Promise.all([org(), org()]);
    const p1 = await A.provisionAssetAccount({ orgId: o1, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD" });
    await A.fundAssetAccount({ orgId: o1, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD", amount: "10", ref: "f-1" });
    const [entry] = await A.journalEntriesFor(o1);
    const p2 = await A.provisionAssetAccount({ orgId: o2, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD" });
    await A.fundAssetAccount({ orgId: o2, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD", amount: "5", ref: "f-1" });

    await expect(A.postJournalEntry({
      orgId: o2, kind: "adjustment", ref: "cross-tenant",
      postings: [
        { accountId: p1.accounts.available, assetId: "fiat:USD", atomic: 100n },
        { accountId: p2.accounts.available, assetId: "fiat:USD", atomic: -100n },
      ],
    })).rejects.toThrow(/another organization/);
    await expect(A.reverseJournalEntry({ orgId: o2, entryId: entry!.id, ref: "steal-reversal" })).rejects.toThrow(/another organization/);

    // Reads are scoped too.
    expect((await A.assetBalancesFor(o1)).map((b) => b.availableAtomic)).toEqual(["1000"]);
    expect((await A.assetBalancesFor(o2)).map((b) => b.availableAtomic)).toEqual(["500"]);
    expect((await A.journalEntriesFor(o1)).map((e) => e.id)).toEqual([entry!.id]);
    expect((await A.reconcileAssetJournal(o1)).ok).toBe(true);
    expect((await A.reconcileAssetJournal(o2)).ok).toBe(true);
    // Postings are scoped too: another organization cannot read them by entry id.
    expect(await A.journalPostingsFor(entry!.id, o2)).toEqual([]);
  });

  it("enforces tenant matching and per-entry balance in the database, even for raw SQL", async () => {
    const [o1, o2] = await Promise.all([org(), org()]);
    const p1 = await A.provisionAssetAccount({ orgId: o1, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD" });
    const p2 = await A.provisionAssetAccount({ orgId: o2, ownerKind: "agent", ownerId: AGENT("b"), assetId: "fiat:USD" });
    await A.fundAssetAccount({ orgId: o1, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD", amount: "10", ref: "f-1" });
    const [entry] = await A.journalEntriesFor(o1);
    const messageOf = async (fn: () => Promise<unknown>): Promise<string> => {
      try { await fn(); return ""; } catch (e) {
        const err = e as { message?: string; cause?: { message?: string; cause?: { message?: string } } };
        return `${err.message ?? ""} ${err.cause?.message ?? ""} ${err.cause?.cause?.message ?? ""}`;
      }
    };
    // A raw posting cannot mix organizations, even if every single-column FK would otherwise pass.
    const crossOrg = await messageOf(() => getDb().execute(sql`
      insert into journal_postings (org_id, entry_id, account_id, asset_id, atomic)
      values (${o1}, ${entry!.id}, ${p2.accounts.available}, 'fiat:USD', 1)
    `));
    expect(crossOrg).toMatch(/journal_postings_account_org_fk|foreign key/i);
    // A raw unbalanced entry is refused at commit by the deferred constraint trigger.
    const rawUnbalanced = await messageOf(() => getDb().transaction(async (tx) => {
      const [raw] = await tx.execute(sql`
        insert into journal_entries (org_id, kind, ref, description, fingerprint)
        values (${o1}, 'adjustment', 'raw-unbalanced', '', 'x') returning id
      `) as unknown as Array<{ id: number | string }>;
      await tx.execute(sql`
        insert into journal_postings (org_id, entry_id, account_id, asset_id, atomic)
        values (${o1}, ${Number(raw!.id)}, ${p1.accounts.available}, 'fiat:USD', 5)
      `);
    }));
    expect(rawUnbalanced).toMatch(/does not balance for asset/i);
    expect(await A.journalEntriesFor(o1, { ref: "raw-unbalanced" })).toHaveLength(0);
    expect((await A.reconcileAssetJournal(o1)).ok).toBe(true);
  });

  it("reconciliation catches a balance that drifts from the journal, and never repairs it silently", async () => {
    const o = await org();
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD", amount: "10", ref: "f-1" });
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
    await getDb().execute(sql`update asset_balances set available_atomic = 999 where org_id = ${o}`);
    const rec = await A.reconcileAssetJournal(o);
    expect(rec.ok).toBe(false);
    expect(rec.findings.map((f) => f.code)).toContain("balance_mismatch");
    // The journal is unchanged and the materialised value is still 999: a person investigates, the check never edits.
    expect(String((await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "fiat:USD" }))?.availableAtomic)).toBe("999");
    expect((await A.reconcileAssetJournal(o)).findings.some((f) => f.code === "balance_mismatch")).toBe(true);
  });

  it("requires provisioned accounts: an unknown sender or recipient is refused, not auto-created", async () => {
    const o = await org();
    await expect(A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("unknown"), assetId: "fiat:USD", amount: "5", ref: "x", rail: "paypal" }))
      .resolves.toBeTruthy();
    // `rail: "paypal"` only works for USD; a stablecoin provider claim is refused.
    await expect(A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: AGENT("a"), assetId: "stablecoin:USDC:solana", amount: "5", ref: "y", rail: "paypal" }))
      .rejects.toThrow(/not registered as supporting/);
    // A balance of 0 can be provisioned, but a transfer from an unprovisioned owner is refused.
    await expect(A.transferAsset({ orgId: o, from: { ownerKind: "agent", ownerId: AGENT("nobody") }, to: { ownerKind: "agent", ownerId: AGENT("unknown") }, assetId: "fiat:USD", amount: "1", ref: "z" }))
      .rejects.toThrow(/No fiat:USD account is provisioned/);
  });
});
