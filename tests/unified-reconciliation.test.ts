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
    expect(by["agent-a"]).toMatchObject({ legacyAtomic: "1000", assetAtomic: "1000", deltaAtomic: "0", needsOpening: false, status: "matched" });
    expect(by["agent-a"]!.owner).toEqual({ ownerKind: "agent", ownerId: "agent-a" });
    expect(by["agent-a"]!.openingRef).toBe("legacy-usd-opening:agent-a");
    expect(by["agent-b"]).toMatchObject({ legacyAtomic: "250", assetAtomic: "100", deltaAtomic: "150", needsOpening: true, status: "opening_needed" });
    expect(by["agent-c"]).toMatchObject({ legacyAtomic: "500", assetAtomic: "900", deltaAtomic: "-400", needsOpening: true, status: "opening_needed" });
    expect(by["agent-d"]).toMatchObject({ status: "investigate", legacyAtomic: "0" });
    expect(plan.totals).toEqual({ legacyMinor: 1750, assetAtomic: "2000", deltaAtomic: "-250" });
    expect(plan.needsOpening).toBe(true);
  });

  it("classifies the reconciliation route as a session read with statement.read", async () => {
    const { ROUTE_POLICY } = await import("../lib/api/route-policy");
    expect(ROUTE_POLICY["GET /api/accounting/reconciliation"]).toMatchObject({
      category: "session", permission: "statement.read", enforcement: "enforced", session: "required",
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
    await getDb().execute(sql`truncate table journal_postings, journal_entries, asset_balances, ledger_accounts, position_attributions, position_entries, reconciliation_runs, ledger, accounts, roots, organizations restart identity cascade`);
  }
  it("previews the legacy USD bridge, posts nothing, and reconciles the three books side by side", async () => {
    await reset();
    const o = await org();
    const agent = "agent-bridge-1";
    const principal = "principal-bridge-1";
    await getDb().insert(schema.accounts).values({
      agent, orgId: o, account: "ACCT-BRIDGE-1", label: "Bridge agent", owner: principal, ownerName: "Ada",
      settleTo: "ada@example.com", signed: { request: {} } as never, mode: "hold", balanceMinor: 400,
    });
    await getDb().insert(schema.ledger).values({
      agent, orgId: o, kind: "income", ref: "sp_bridge_1", deltaMinor: 400, balanceAfterMinor: 400, rail: "paypal", currency: "USD",
    });

    // 1. Legacy balance exists; the asset journal is empty. The preview shows the opening that a future
    //    controlled bridge would post, and writes nothing.
    const before = await A.previewLegacyUsdBridge(o);
    expect(before.write).toBe("none");
    expect(before.rows).toHaveLength(1);
    expect(before.rows[0]).toMatchObject({ agent, legacyAtomic: "400", assetAtomic: "0", deltaAtomic: "400", status: "opening_needed", openingRef: `legacy-usd-opening:${agent}` });
    expect(await A.assetBalancesFor(o)).toEqual([]);

    // 2. Post the opening funding entry with the deterministic reference, then the provider capture that
    //    backs the internal liability.
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: agent, assetId: "fiat:USD", amount: "4.00", ref: `legacy-usd-opening:${agent}` });
    await A.postCapture({ owner: principal, rail: "mock", currency: "USD", amountMinor: 400, ref: "sp_bridge_1", externalAccountId: "EXT_BRIDGE" });

    const after = await A.previewLegacyUsdBridge(o);
    expect(after.rows[0]).toMatchObject({ status: "matched", legacyAtomic: "400", assetAtomic: "400", deltaAtomic: "0", needsOpening: false });

    // 3. Unified reconciliation reports the three books separately and finds no error.
    const rec = await A.unifiedReconciliation(o);
    expect(rec.scope).toBe("organization");
    expect(rec.readOnly).toBe(true);
    expect(rec.books.legacyInternal).toMatchObject({ accounts: 1, balancesMinor: 400, ledgerSumMinor: 400 });
    expect(rec.books.providerPositions).toEqual([
      expect.objectContaining({ rail: "mock", currency: "USD", availableMinor: 400, pendingMinor: 0, feesMinor: 0, unverifiedMinor: 0 }),
    ]);
    expect(rec.books.assetJournal.reconciliation.ok).toBe(true);
    expect(rec.bridge.rows[0]!.status).toBe("matched");
    expect(rec.findings).toEqual([]);
    expect(rec.ok).toBe(true);
    expect(after.totals.legacyMinor).toBe(400);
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
