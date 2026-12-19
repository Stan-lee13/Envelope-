/**
 * Stage 2: unified read-only reconciliation, the legacy USD bridge preview and the liquidity buffer.
 *
 * The pure tests prove the arithmetic, the canonical owner mapping and the fail-closed configuration rules.
 * The database tests prove the read-only preview and reconciliation against real rows and that the buffer
 * changes what a payout guard considers spendable.
 */
import { describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

describe("liquidity guard and bridge preview (pure)", () => {
  it("parses the configured minimum buffer and fails closed on a malformed value", async () => {
    const { parseLiquidityBuffer, liquidityBufferMinor } = await import("../lib/accounting/liquidity");
    expect(parseLiquidityBuffer(undefined)).toBe(0);
    expect(parseLiquidityBuffer("")).toBe(0);
    expect(parseLiquidityBuffer("0")).toBe(0);
    expect(parseLiquidityBuffer("2500")).toBe(2500);
    expect(() => parseLiquidityBuffer("-1")).toThrow(/non-negative whole number/);
    expect(() => parseLiquidityBuffer("10.5")).toThrow(/non-negative whole number/);
    expect(() => parseLiquidityBuffer("1e3")).toThrow(/non-negative whole number/);
    expect(() => parseLiquidityBuffer("99999999999999999999")).toThrow(/too large/);

    const env = { ENVELOPE_LIQUIDITY_BUFFER_USD_MINOR: "100", ENVELOPE_LIQUIDITY_BUFFER_MINOR: "50" } as unknown as NodeJS.ProcessEnv;
    expect(liquidityBufferMinor("USD", env)).toBe(100);
    expect(liquidityBufferMinor("EUR", env)).toBe(50);
    expect(liquidityBufferMinor("GBP", {} as NodeJS.ProcessEnv)).toBe(0);
    expect(() => liquidityBufferMinor("usd1", env)).toThrow(/ISO-4217/);
    expect(() => liquidityBufferMinor("USD", { ENVELOPE_LIQUIDITY_BUFFER_USD_MINOR: "oops" } as unknown as NodeJS.ProcessEnv)).toThrow(/Nothing was sent/);
  });

  it("subtracts fees, unverified movements and the buffer from spendable liquidity", async () => {
    const { spendableAtProvider, assessLiquidity } = await import("../lib/accounting/liquidity");
    expect(spendableAtProvider({ availableMinor: 1000, feesMinor: 150, unverifiedMinor: 100 })).toBe(750);
    expect(spendableAtProvider({ availableMinor: 1000, feesMinor: 150, unverifiedMinor: 100, bufferMinor: 250 })).toBe(500);

    const blocked = assessLiquidity({
      rail: "paypal", currency: "USD", availableMinor: 1000, pendingMinor: 200, feesMinor: 150, unverifiedMinor: 100,
      bufferMinor: 250, amountMinor: 501,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.spendableMinor).toBe(500);
    expect(blocked.shortfallMinor).toBe(1);
    expect(blocked.detail).toMatch(/minimum liquidity buffer/);
    expect(blocked.detail).toMatch(/taken in fees/);

    const allowed = assessLiquidity({
      rail: "paypal", currency: "USD", availableMinor: 1000, pendingMinor: 200, feesMinor: 150, unverifiedMinor: 100,
      bufferMinor: 250, amountMinor: 500,
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.shortfallMinor).toBe(0);
  });

  it("maps legacy USD agent accounts to asset-journal agent owners and never writes", async () => {
    const { planLegacyUsdBridge, LEGACY_USD_ASSET_ID } = await import("../lib/accounting/bridge");
    const plan = planLegacyUsdBridge({
      accounts: [
        { agent: "agent-b", balanceMinor: 250 },
        { agent: "agent-a", balanceMinor: 1000 },
        { agent: "agent-c", balanceMinor: 500 },
        { agent: "agent-d", balanceMinor: -5 },
      ],
      assetBalances: [
        // agent-a already has the full journal balance split across buckets.
        { ownerKind: "agent", ownerId: "agent-a", assetId: "fiat:USD", availableAtomic: "600", reservedAtomic: "400", pendingAtomic: "0", frozenAtomic: "0" },
        // agent-b has a partial balance (difference must be visible).
        { ownerKind: "agent", ownerId: "agent-b", assetId: "fiat:USD", availableAtomic: "100", reservedAtomic: "0", pendingAtomic: "0", frozenAtomic: "0" },
        // agent-c has more than its legacy balance: must be flagged for investigation.
        { ownerKind: "agent", ownerId: "agent-c", assetId: "fiat:USD", availableAtomic: "900", reservedAtomic: "0", pendingAtomic: "0", frozenAtomic: "0" },
        // Another asset or another owner must not be counted for the USD mapping.
        { ownerKind: "agent", ownerId: "agent-b", assetId: "stablecoin:USDC:solana", availableAtomic: "999999", reservedAtomic: "0", pendingAtomic: "0", frozenAtomic: "0" },
        { ownerKind: "organization", ownerId: "agent-b", assetId: "fiat:USD", availableAtomic: "999999", reservedAtomic: "0", pendingAtomic: "0", frozenAtomic: "0" },
      ],
    });
    expect(plan.assetId).toBe(LEGACY_USD_ASSET_ID);
    expect(plan.write).toBe("none");
    expect(plan.rows.map((r) => r.agent)).toEqual(["agent-a", "agent-b", "agent-c", "agent-d"]);
    const by = Object.fromEntries(plan.rows.map((r) => [r.agent, r]));
    expect(by["agent-a"]).toMatchObject({ legacyAtomic: "1000", assetAtomic: "1000", deltaAtomic: "0", needsOpening: false, status: "matched", bridged: false, openingEntryId: null });
    expect(by["agent-a"]!.owner).toEqual({ ownerKind: "agent", ownerId: "agent-a" });
    expect(by["agent-a"]!.openingRef).toBe("legacy-usd-opening:agent-a");
    expect(by["agent-b"]).toMatchObject({ legacyAtomic: "250", assetAtomic: "100", deltaAtomic: "150", needsOpening: true, status: "opening_needed" });
    expect(by["agent-c"]).toMatchObject({ legacyAtomic: "500", assetAtomic: "900", deltaAtomic: "-400", needsOpening: true, status: "opening_needed" });
    expect(by["agent-d"]).toMatchObject({ status: "investigate", legacyAtomic: "0" });
    expect(plan.totals).toEqual({ legacyMinor: 1750, assetAtomic: "2000", deltaAtomic: "-250" });
    expect(plan.needsOpening).toBe(true);
  });

  it("keeps a bridged account bridged and flags a post-bridge change instead of opening a second time", async () => {
    const { planLegacyUsdBridge } = await import("../lib/accounting/bridge");
    const bridges = [
      { agent: "agent-a", legacyAtomic: "1000", openingEntryId: 7, openingRef: "legacy-usd-opening:agent-a" },
      { agent: "agent-b", legacyAtomic: "250", openingEntryId: 8, openingRef: "legacy-usd-opening:agent-b" },
    ];
    const matched = planLegacyUsdBridge({
      accounts: [{ agent: "agent-a", balanceMinor: 1000 }, { agent: "agent-b", balanceMinor: 250 }],
      assetBalances: [
        { ownerKind: "agent", ownerId: "agent-a", assetId: "fiat:USD", availableAtomic: "1000", reservedAtomic: "0", pendingAtomic: "0", frozenAtomic: "0" },
        { ownerKind: "agent", ownerId: "agent-b", assetId: "fiat:USD", availableAtomic: "250", reservedAtomic: "0", pendingAtomic: "0", frozenAtomic: "0" },
      ],
      bridges,
    });
    expect(matched.rows.map((r) => [r.agent, r.status, r.bridged, r.openingEntryId, r.needsOpening])).toEqual([
      ["agent-a", "bridged", true, 7, false],
      ["agent-b", "bridged", true, 8, false],
    ]);
    expect(matched.needsOpening).toBe(false);

    // The legacy balance changed after the bridge, and an unbridged account needs an opening: the bridged
    // account must stay flagged and must never get a second opening entry.
    const changed = planLegacyUsdBridge({
      accounts: [
        { agent: "agent-a", balanceMinor: 1100 },
        { agent: "agent-b", balanceMinor: 250 },
        { agent: "agent-c", balanceMinor: 50 },
      ],
      assetBalances: [
        { ownerKind: "agent", ownerId: "agent-a", assetId: "fiat:USD", availableAtomic: "1000", reservedAtomic: "0", pendingAtomic: "0", frozenAtomic: "0" },
        { ownerKind: "agent", ownerId: "agent-b", assetId: "fiat:USD", availableAtomic: "250", reservedAtomic: "0", pendingAtomic: "0", frozenAtomic: "0" },
      ],
      bridges,
    });
    expect(changed.rows.find((r) => r.agent === "agent-a")).toMatchObject({ status: "bridged_changed", bridged: true, openingEntryId: 7, needsOpening: false });
    expect(changed.rows.find((r) => r.agent === "agent-c")).toMatchObject({ status: "opening_needed", bridged: false, needsOpening: true });

    // The asset-journal balance moves after the bridge (conversion, transfer, spending) while the legacy book
    // stays frozen: the account stays bridged, and the current asset balance is reported.
    const assetMoved = planLegacyUsdBridge({
      accounts: [{ agent: "agent-a", balanceMinor: 1000 }, { agent: "agent-b", balanceMinor: 250 }],
      assetBalances: [
        { ownerKind: "agent", ownerId: "agent-a", assetId: "fiat:USD", availableAtomic: "650", reservedAtomic: "150", pendingAtomic: "0", frozenAtomic: "0" },
        { ownerKind: "agent", ownerId: "agent-b", assetId: "fiat:USD", availableAtomic: "250", reservedAtomic: "0", pendingAtomic: "0", frozenAtomic: "0" },
      ],
      bridges,
    });
    expect(assetMoved.rows.find((r) => r.agent === "agent-a")).toMatchObject({ status: "bridged", bridged: true, openingEntryId: 7, legacyAtomic: "1000", assetAtomic: "800", deltaAtomic: "200", needsOpening: false });
    expect(assetMoved.needsOpening).toBe(false);
  });

  it("classifies the reconciliation and bridge routes correctly", async () => {
    const { ROUTE_POLICY } = await import("../lib/api/route-policy");
    expect(ROUTE_POLICY["GET /api/accounting/reconciliation"]).toMatchObject({
      category: "session", permission: "statement.read", enforcement: "enforced", session: "required",
    });
    expect(ROUTE_POLICY["POST /api/accounting/bridge/legacy-usd"]).toMatchObject({
      category: "operator-key", permission: null, enforcement: "enforced",
    });
  });
});

const enabled = useTestEnv();
const d = enabled ? describe : describe.skip;

d("unified reconciliation and liquidity buffer (real PostgreSQL)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { eq, sql } = await import("drizzle-orm");
  const A = await import("../lib/accounting");
  const { newId } = await import("../lib/ids");

  const orgs: string[] = [];
  async function org(): Promise<string> {
    const id = newId("org");
    await getDb().insert(schema.organizations).values({ id, name: "Reconciliation test org" });
    orgs.push(id);
    return id;
  }

  async function reset() {
    await getDb().execute(sql`truncate table legacy_usd_bridge, journal_postings, journal_entries, asset_balances, ledger_accounts, position_attributions, position_entries, reconciliation_runs, ledger, accounts, roots, organizations restart identity cascade`);
  }
  async function seedAccount(o: string, agent: string, principal: string, balanceMinor: number, ref: string, n = 1) {
    await getDb().insert(schema.accounts).values({
      agent, orgId: o, account: `ACCT-${agent}-${n}`.slice(0, 60), label: `Bridge ${agent}`, owner: principal, ownerName: "Ada",
      settleTo: "ada@example.com", signed: { request: {} } as never, mode: "hold", balanceMinor,
    });
    await getDb().insert(schema.ledger).values({
      agent, orgId: o, kind: "income", ref, deltaMinor: balanceMinor, balanceAfterMinor: balanceMinor, rail: "paypal", currency: "USD",
    });
  }

  it("previews the legacy USD bridge, posts one deterministic opening, is idempotent, and reconciles the three books", async () => {
    await reset();
    const o = await org();
    const agent = "agent-bridge-1";
    const principal = "principal-bridge-1";
    await seedAccount(o, agent, principal, 400, "sp_bridge_1");

    // 1. Legacy balance exists; the asset journal is empty. The preview shows the opening and writes nothing.
    const before = await A.previewLegacyUsdBridge(o);
    expect(before.write).toBe("none");
    expect(before.rows).toHaveLength(1);
    expect(before.rows[0]).toMatchObject({ agent, legacyAtomic: "400", assetAtomic: "0", deltaAtomic: "400", status: "opening_needed", openingRef: `legacy-usd-opening:${agent}`, bridged: false });
    expect(await A.assetBalancesFor(o)).toEqual([]);

    // 2. The controlled bridge posts exactly one balanced opening entry and records the bridge row.
    const res = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" });
    expect(res.readOnly).toBe(false);
    expect(res.duplicate).toBe(false);
    expect(res.posted).toHaveLength(1);
    expect(res.posted[0]).toMatchObject({ agent, legacyAtomic: "400", openingRef: `legacy-usd-opening:${agent}`, duplicate: false });
    const entryId = res.posted[0]!.entryId;
    expect(entryId).toBeGreaterThan(0);
    expect(res.totals).toEqual({ bridgedCount: 1, bridgedAtomic: "400" });
    const balances = await A.assetBalancesFor(o, { ownerKind: "agent", ownerId: agent, assetId: "fiat:USD" });
    expect(balances).toEqual([expect.objectContaining({ availableAtomic: "400", reservedAtomic: "0", pendingAtomic: "0", frozenAtomic: "0" })]);
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);

    // The provider capture that backs the internal liability.
    await A.postCapture({ owner: principal, rail: "mock", currency: "USD", amountMinor: 400, ref: "sp_bridge_1", externalAccountId: "EXT_BRIDGE" });

    const after = await A.previewLegacyUsdBridge(o);
    expect(after.rows[0]).toMatchObject({ status: "bridged", bridged: true, openingEntryId: entryId, legacyAtomic: "400", assetAtomic: "400", deltaAtomic: "0", needsOpening: false });
    expect(after.needsOpening).toBe(false);

    // 3. Repeating the bridge posts nothing: one journal entry, one bridge row.
    const again = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" });
    expect(again.duplicate).toBe(true);
    expect(again.posted).toEqual([]);
    expect(again.alreadyBridged).toEqual([{ agent, legacyAtomic: "400", openingEntryId: entryId, openingRef: `legacy-usd-opening:${agent}` }]);
    const openingEntries = await getDb().select().from(schema.journalEntries).where(eq(schema.journalEntries.ref, `legacy-usd-opening:${agent}`));
    expect(openingEntries).toHaveLength(1);
    expect(openingEntries[0]!.id).toBe(entryId);
    expect((await getDb().select().from(schema.legacyUsdBridge)).length).toBe(1);

    // 4. Unified reconciliation reports the three books separately, counts the bridged owner from the journal
    //    only, and finds no error.
    const rec = await A.unifiedReconciliation(o);
    expect(rec.scope).toBe("organization");
    expect(rec.readOnly).toBe(true);
    expect(rec.books.legacyInternal).toMatchObject({ accounts: 1, balancesMinor: 400, ledgerSumMinor: 400 });
    expect(rec.books.providerPositions).toEqual([
      expect.objectContaining({ rail: "mock", currency: "USD", availableMinor: 400, pendingMinor: 0, feesMinor: 0, unverifiedMinor: 0 }),
    ]);
    expect(rec.books.assetJournal.reconciliation.ok).toBe(true);
    expect(rec.bridge.rows[0]!.status).toBe("bridged");
    expect(rec.bridgeRecords).toEqual([{ agent, legacyAtomic: "400", openingEntryId: entryId, openingRef: `legacy-usd-opening:${agent}` }]);
    expect(rec.doubleCount).toMatchObject({
      bridgedAgents: [agent], legacyCountedAgents: [], legacyCountedMinor: "0", bridgedCountedAtomic: "400",
      assetJournalCountedAtomic: "400", authoritativeUsdAtomic: "400", naiveBothBooksAtomic: "800", doubleCounted: false,
    });
    expect(rec.liquidity.authoritativeUsdAtomic).toBe("400");
    expect(rec.findings).toEqual([]);
    expect(rec.ok).toBe(true);

    // 5. Add a second, unbridged legacy account. The one-count liability is bridged journal (400) + unbridged
    //    legacy (250) = 650, never legacy total (650) + journal (400) = 1050.
    const agent2 = "agent-bridge-1b";
    await seedAccount(o, agent2, principal, 250, "sp_bridge_1b");
    await A.postCapture({ owner: principal, rail: "mock", currency: "USD", amountMinor: 250, ref: "sp_bridge_1b", externalAccountId: "EXT_BRIDGE" });
    const mixed = await A.unifiedReconciliation(o);
    expect(mixed.doubleCount).toMatchObject({
      bridgedAgents: [agent], legacyCountedAgents: [agent2], legacyCountedMinor: "250", bridgedCountedAtomic: "400",
      authoritativeUsdAtomic: "650", naiveBothBooksAtomic: "1050", doubleCounted: false,
    });
    expect(mixed.findings.map((f) => f.code)).toEqual(["legacy_bridge_not_posted"]);
    expect(mixed.ok).toBe(true);

    // Bridging the second account posts only that one opening and leaves the first untouched.
    const second = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-2" });
    expect(second.posted.map((p) => p.agent)).toEqual([agent2]);
    expect(second.totals).toEqual({ bridgedCount: 2, bridgedAtomic: "650" });
    const final = await A.unifiedReconciliation(o);
    expect(final.doubleCount).toMatchObject({
      bridgedAgents: [agent, agent2], legacyCountedAgents: [], legacyCountedMinor: "0", bridgedCountedAtomic: "650",
      authoritativeUsdAtomic: "650", naiveBothBooksAtomic: "1300", doubleCounted: false,
    });
    expect(final.ok).toBe(true);
  });

  it("serialises concurrent bridge calls: one posts, the other reports duplicate, and one entry exists", async () => {
    await reset();
    const o = await org();
    const agent = "agent-bridge-concurrent";
    await seedAccount(o, agent, "principal-bridge-concurrent", 900, "sp_bridge_c");
    const results = await Promise.all([
      A.postLegacyUsdBridge({ orgId: o, actor: "operator-a" }),
      A.postLegacyUsdBridge({ orgId: o, actor: "operator-b" }),
    ]);
    expect(results.filter((r) => !r.duplicate).length).toBe(1);
    expect(results.filter((r) => r.duplicate).length).toBe(1);
    expect(results.flatMap((r) => r.posted).map((p) => p.entryId)).toHaveLength(1);
    const entries = await getDb().select().from(schema.journalEntries).where(eq(schema.journalEntries.ref, `legacy-usd-opening:${agent}`));
    expect(entries).toHaveLength(1);
    const rows = await getDb().select().from(schema.legacyUsdBridge).where(eq(schema.legacyUsdBridge.orgId, o));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.legacyAtomic).toBe("900");
  });

  it("refuses a second opening when a bridged balance changes, and refuses a diverged asset balance", async () => {
    await reset();
    const o = await org();
    const agent = "agent-bridge-changed";
    const principal = "principal-bridge-changed";
    await seedAccount(o, agent, principal, 400, "sp_bridge_changed");
    await A.postCapture({ owner: principal, rail: "mock", currency: "USD", amountMinor: 600, ref: "sp_bridge_changed", externalAccountId: "EXT_CHANGED" });
    const first = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" });
    expect(first.posted).toHaveLength(1);

    // The legacy balance changes after the bridge (new income). No second opening may be posted.
    await getDb().update(schema.accounts).set({ balanceMinor: 450 }).where(eq(schema.accounts.agent, agent));
    await getDb().insert(schema.ledger).values({
      agent, orgId: o, kind: "income", ref: "sp_bridge_changed_2", deltaMinor: 50, balanceAfterMinor: 450, rail: "paypal", currency: "USD",
    });
    const preview = await A.previewLegacyUsdBridge(o);
    expect(preview.rows[0]).toMatchObject({ status: "bridged_changed", bridged: true, openingEntryId: first.posted[0]!.entryId, needsOpening: false });
    await expect(A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" })).rejects.toThrow(/changed since|second opening/i);
    const rec = await A.unifiedReconciliation(o);
    expect(rec.findings.map((f) => f.code)).toContain("legacy_bridged_balance_changed");
    expect(rec.ok).toBe(false);
    expect((await getDb().select().from(schema.journalEntries).where(eq(schema.journalEntries.ref, `legacy-usd-opening:${agent}`)))).toHaveLength(1);

    // A different organization whose asset journal is already above the legacy balance is refused too.
    const o2 = await org();
    const agent2 = "agent-bridge-diverged";
    await seedAccount(o2, agent2, "principal-bridge-diverged", 100, "sp_bridge_diverged");
    await A.fundAssetAccount({ orgId: o2, ownerKind: "agent", ownerId: agent2, assetId: "fiat:USD", amount: BigInt(500), ref: "manual-extra" });
    await expect(A.postLegacyUsdBridge({ orgId: o2, actor: "operator-1" })).rejects.toThrow(/more in the asset journal/i);
    expect((await getDb().select().from(schema.legacyUsdBridge).where(eq(schema.legacyUsdBridge.orgId, o2)))).toHaveLength(0);
    const rec2 = await A.unifiedReconciliation(o2);
    expect(rec2.findings.map((f) => f.code)).toContain("legacy_asset_mismatch");
  });

  it("reports a reversed or missing bridge opening entry as an error, never as a valid bridge", async () => {
    await reset();
    const o = await org();
    const agent = "agent-bridge-reversed";
    await seedAccount(o, agent, "principal-bridge-reversed", 300, "sp_bridge_reversed");
    const res = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" });
    const entryId = res.posted[0]!.entryId;
    await A.reverseJournalEntry({ orgId: o, entryId, ref: "reverse-bridge-opening", reason: "test" });
    const rec = await A.unifiedReconciliation(o);
    expect(rec.findings.map((f) => f.code)).toContain("bridge_entry_reversed");
    expect(rec.ok).toBe(false);
    // The bridge row is still present, but it is no longer a valid bridge: a second opening is refused.
    await expect(A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" })).rejects.toThrow(/changed since|second opening/i);
  });

  it("keeps a bridge valid after post-bridge asset activity and still fills a new unbridged account once", async () => {
    await reset();
    const o = await org();
    const agent = "agent-bridge-asset-activity";
    const principal = "principal-bridge-asset-activity";
    await seedAccount(o, agent, principal, 1000, "sp_bridge_act");
    await A.postCapture({ owner: principal, rail: "mock", currency: "USD", amountMinor: 1000, ref: "sp_bridge_act", externalAccountId: "EXT_ACT" });
    const first = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" });
    expect(first.posted).toHaveLength(1);

    // Move 300 USD out of the bridged owner's asset balance (asset-only activity: no legacy change).
    await A.transferAsset({ orgId: o, from: { ownerKind: "agent", ownerId: agent }, to: { ownerKind: "agent", ownerId: "agent-bridge-other" }, assetId: "fiat:USD", amount: "3", ref: "asset-activity-1" });
    const preview = await A.previewLegacyUsdBridge(o);
    expect(preview.rows[0]).toMatchObject({ status: "bridged", bridged: true, legacyAtomic: "1000", assetAtomic: "700", deltaAtomic: "300" });
    const rec = await A.unifiedReconciliation(o);
    expect(rec.findings.map((f) => f.code)).toEqual([]);
    expect(rec.ok).toBe(true);
    // The non-legacy owner that received the 300 is another asset-journal USD owner and is counted once too:
    // bridged 700 + other journal owner 300 = 1000. The bridged legacy balance (1000) is not added again.
    expect(rec.doubleCount).toMatchObject({
      bridgedAgents: [agent], legacyCountedAgents: [], bridgedCountedAtomic: "700", authoritativeUsdAtomic: "1000", doubleCounted: false,
    });

    // A second unbridged account can still be bridged; the account with asset activity is not touched.
    const agent2 = "agent-bridge-asset-activity-2";
    await seedAccount(o, agent2, principal, 200, "sp_bridge_act_2");
    await A.postCapture({ owner: principal, rail: "mock", currency: "USD", amountMinor: 200, ref: "sp_bridge_act_2", externalAccountId: "EXT_ACT" });
    const second = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-2" });
    expect(second.posted.map((p) => p.agent)).toEqual([agent2]);
    expect((await getDb().select().from(schema.journalEntries).where(eq(schema.journalEntries.ref, `legacy-usd-opening:${agent}`)))).toHaveLength(1);
    const final = await A.unifiedReconciliation(o);
    expect(final.ok).toBe(true);
    expect(final.doubleCount).toMatchObject({ bridgedAgents: [agent, agent2], bridgedCountedAtomic: "900", authoritativeUsdAtomic: "1200", doubleCounted: false });
  });

  it("never lets a negative or invalid legacy balance reduce the authoritative USD liability", async () => {
    await reset();
    const o = await org();
    await seedAccount(o, "agent-valid", "principal-invalid", 400, "sp_invalid_1");
    await seedAccount(o, "agent-negative", "principal-invalid", -150, "sp_invalid_2");
    const rec = await A.unifiedReconciliation(o);
    expect(rec.doubleCount.invalidLegacyAgents).toEqual(["agent-negative"]);
    expect(rec.doubleCount.legacyCountedMinor).toBe("400");
    expect(rec.doubleCount.authoritativeUsdAtomic).toBe("400");
    expect(rec.findings.map((f) => f.code)).toContain("legacy_bridge_investigate");
    expect(rec.ok).toBe(false);
    await expect(A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" })).rejects.toThrow(/negative|not an integer/i);
  });

  it("reports a shortfall, an unverified position and a missing opening as findings, never as a pass", async () => {
    await reset();
    const o = await org();
    const agent = "agent-bridge-2";
    const principal = "principal-bridge-2";
    await getDb().insert(schema.accounts).values({
      agent, orgId: o, account: "ACCT-BRIDGE-2", label: "Bridge agent 2", owner: principal, ownerName: "Ada",
      settleTo: "ada@example.com", signed: { request: {} } as never, mode: "hold", balanceMinor: 700,
    });
    await getDb().insert(schema.ledger).values({
      agent, orgId: o, kind: "income", ref: "sp_bridge_2", deltaMinor: 700, balanceAfterMinor: 700, rail: "paypal", currency: "USD",
    });
    // A provider capture with no account identity is tracked but not spendable.
    await A.postCapture({ owner: principal, rail: "mock", currency: "USD", amountMinor: 500, ref: "sp_bridge_2" });

    const rec = await A.unifiedReconciliation(o);
    const codes = rec.findings.map((f) => f.code);
    expect(codes).toContain("legacy_bridge_not_posted");
    expect(codes).toContain("provider_position_unverified");
    expect(codes).toContain("provider_liquidity_shortfall");
    expect(rec.ok).toBe(false);
    expect(rec.liquidity.spendableProviderMinor).toBe(0);
    expect(rec.books.legacyInternal.balancesMinor).toBe(700);
  });

  it("applies the explicit minimum liquidity buffer to the payout guard and fails closed on a bad setting", async () => {
    await reset();
    await A.postCapture({ owner: "principal-buffer", rail: "mock", currency: "USD", amountMinor: 1000, ref: "sp_buffer_1", externalAccountId: "EXT_BUFFER" });
    const env = process.env as Record<string, string | undefined>;
    const saved = { usd: env.ENVELOPE_LIQUIDITY_BUFFER_USD_MINOR, any: env.ENVELOPE_LIQUIDITY_BUFFER_MINOR };
    try {
      delete env.ENVELOPE_LIQUIDITY_BUFFER_USD_MINOR;
      delete env.ENVELOPE_LIQUIDITY_BUFFER_MINOR;
      expect(await A.liquidityAt({ rail: "mock", currency: "USD", amountMinor: 1000 })).toMatchObject({ ok: true, availableMinor: 1000 });

      env.ENVELOPE_LIQUIDITY_BUFFER_USD_MINOR = "250";
      expect(await A.liquidityAt({ rail: "mock", currency: "USD", amountMinor: 750 })).toMatchObject({ ok: true, availableMinor: 750 });
      expect(await A.liquidityAt({ rail: "mock", currency: "USD", amountMinor: 751 })).toMatchObject({ ok: false, availableMinor: 750 });

      env.ENVELOPE_LIQUIDITY_BUFFER_USD_MINOR = "not-a-number";
      await expect(A.liquidityAt({ rail: "mock", currency: "USD", amountMinor: 1 })).rejects.toMatchObject({ status: 503 });
    } finally {
      if (saved.usd === undefined) delete env.ENVELOPE_LIQUIDITY_BUFFER_USD_MINOR; else env.ENVELOPE_LIQUIDITY_BUFFER_USD_MINOR = saved.usd;
      if (saved.any === undefined) delete env.ENVELOPE_LIQUIDITY_BUFFER_MINOR; else env.ENVELOPE_LIQUIDITY_BUFFER_MINOR = saved.any;
    }
  });
});
