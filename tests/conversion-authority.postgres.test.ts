/**
 * Stage 3 signed conversion authority against real PostgreSQL: aggregate budget across a delegation tree,
 * per-block limits, root-principal isolation, expiry of unused authorizations, reservation-failure budget
 * release, concurrency under the authority lock, and the bridge → agent conversion vertical loop.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type * as CT from "../lib/conversion";
import type { ConversionRow } from "../lib/db/schema";
import { useTestEnv } from "./helpers";

const enabled = useTestEnv();
const d = enabled ? describe : describe.skip;

d("signed conversion authority (real PostgreSQL)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { eq, sql } = await import("drizzle-orm");
  const A = await import("../lib/accounting");
  const C = await import("../lib/conversion");
  const E = await import("../lib/envelope/core");
  const { newId } = await import("../lib/ids");

  const orgs: string[] = [];
  let now = new Date("2026-12-19T12:00:00.000Z");
  const clock = () => now;
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  const mockProvider = (ttlMs = 600_000) => new C.MockConversionProvider({ now: clock, ttlMs, feeBps: 50 });

  const FROM = "fiat:USD";
  const TO = "stablecoin:USDC:base";

  function caps(over: Partial<CT.ConversionAuthorityCaps> = {}): CT.ConversionAuthorityCaps {
    return {
      fromAssetId: FROM, toAssets: [TO], providers: ["mock"],
      perConversionMaxAtomic: "500000", totalBudgetAtomic: "500000", maxFeeAtomic: "10000",
      maxSlippageBps: 100, notAfter: new Date(now.getTime() + 3_600_000).toISOString(), ...over,
    };
  }

  async function root(owner: CryptoKeyPairLike, holder: CryptoKeyPairLike, over: { id?: string; caps?: Partial<CT.ConversionAuthorityCaps> } = {}) {
    const id = over.id ?? newId("auth");
    return C.signConversionAuthorityBlock(owner.privateKey, {
      v: C.CONVERSION_AUTHORITY_VERSION, authorityId: id, id, parentId: null,
      issuer: owner.publicKey, holder: holder.publicKey, holderLabel: "Agent", issuedAt: now.toISOString(),
      caps: caps(over.caps),
    });
  }

  async function child(parent: CT.ConversionAuthorityBlock, issuer: CryptoKeyPairLike, holder: CryptoKeyPairLike, over: { id: string; caps?: Partial<CT.ConversionAuthorityCaps> }) {
    return C.signConversionAuthorityBlock(issuer.privateKey, {
      v: C.CONVERSION_AUTHORITY_VERSION, authorityId: parent.authorityId, id: over.id, parentId: parent.id,
      issuer: issuer.publicKey, holder: holder.publicKey, holderLabel: "Sub-agent", issuedAt: now.toISOString(),
      caps: { ...parent.caps, perConversionMaxAtomic: "300000", totalBudgetAtomic: "300000", ...(over.caps ?? {}) },
    });
  }

  async function intent(leaf: CT.ConversionAuthorityBlock, holder: CryptoKeyPairLike, over: Partial<CT.ConversionIntentBody> = {}) {
    return C.signConversionIntent(holder.privateKey, {
      v: C.CONVERSION_INTENT_VERSION, authorityId: leaf.authorityId, blockId: leaf.id, provider: "mock",
      fromAssetId: FROM, toAssetId: TO, fromAmountAtomic: "200000", maxFeeAtomic: "5000", minToAtomic: "0",
      maxSlippageBps: 100, reference: newId("ref"), at: now.toISOString(),
      expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString(), ...over,
    });
  }

  async function newOrg(): Promise<string> {
    const id = newId("org");
    await getDb().insert(schema.organizations).values({ id, name: "Authority test org" });
    orgs.push(id);
    return id;
  }

  async function mapPrincipal(orgId: string, publicKey: string): Promise<void> {
    await getDb().insert(schema.principals).values({ id: newId("prn"), orgId, publicKey, label: "Owner", status: "ACTIVE" });
  }

  async function agentAccount(orgId: string, agent: string, owner: string, balanceMinor = 0): Promise<void> {
    await getDb().insert(schema.accounts).values({
      agent, orgId, account: `ACCT-${newId("a").slice(-20)}`, label: "Authority agent", owner, ownerName: "Ada",
      settleTo: "ada@example.com", signed: { request: {} } as never, mode: "hold", balanceMinor,
    });
  }

  async function quote(p: ReturnType<typeof mockProvider>, orgId: string, amount = "200000") {
    return C.requestQuote({ orgId, providerId: "mock", fromAssetId: FROM, toAssetId: TO, fromAmountAtomic: amount }, { provider: p, now: clock });
  }

  beforeEach(async () => {
    now = new Date("2026-12-19T12:00:00.000Z");
    await getDb().execute(sql`truncate table legacy_usd_bridge, conversion_reviews, conversion_events, conversions, conversion_quotes, journal_postings, journal_entries, asset_balances, ledger_accounts, position_attributions, position_entries, reconciliation_runs, ledger, accounts, principals, roots, organizations restart identity cascade`);
  });

  afterAll(async () => {
    await getDb().execute(sql`truncate table legacy_usd_bridge, conversion_reviews, conversion_events, conversions, conversion_quotes, journal_postings, journal_entries, asset_balances, ledger_accounts, position_attributions, position_entries, reconciliation_runs, ledger, accounts, principals, roots, organizations restart identity cascade`);
  });

  it("enforces per-block and shared root budgets across sibling delegations, and isolates authorities by root issuer key", async () => {
    const o = await newOrg();
    const owner = await E.generateKeyPair();
    const agentA = await E.generateKeyPair();
    const agentB = await E.generateKeyPair();
    const agentC = await E.generateKeyPair();
    const r = await root(owner, owner, { id: "auth_tree", caps: { perConversionMaxAtomic: "500000", totalBudgetAtomic: "500000", maxSlippageBps: 100 } });
    const childA = await child(r, owner, agentA, { id: "child_a" });
    const childB = await child(r, owner, agentB, { id: "child_b" });
    const childC = await child(r, owner, agentC, { id: "child_c" });
    const p = mockProvider();

    // 200k under child A: root used 200k, child A used 200k.
    const qA = await quote(p, o, "200000");
    const iA = await intent(childA, agentA, { fromAmountAtomic: "200000" });
    await C.authorizeConversion({
      orgId: o, quoteId: qA.quote.id, ref: iA.request.reference, owner: { ownerKind: "agent", ownerId: agentA.publicKey },
      authority: { chain: [r, childA], intent: iA },
    }, { provider: p, now: clock });

    // 300k under child B: root used 500k (at its cap), child B used 300k (at its cap).
    const qB = await quote(p, o, "300000");
    const iB = await intent(childB, agentB, { fromAmountAtomic: "300000", maxFeeAtomic: "10000" });
    await C.authorizeConversion({
      orgId: o, quoteId: qB.quote.id, ref: iB.request.reference, owner: { ownerKind: "agent", ownerId: agentB.publicKey },
      authority: { chain: [r, childB], intent: iB },
    }, { provider: p, now: clock });

    // 1 unit more under a fresh child C still exceeds the shared root budget, although child C's own cap allows it.
    const qC = await quote(p, o, "100000");
    const iC = await intent(childC, agentC, { fromAmountAtomic: "100000", maxFeeAtomic: "5000" });
    await expect(C.authorizeConversion({
      orgId: o, quoteId: qC.quote.id, ref: iC.request.reference, owner: { ownerKind: "agent", ownerId: agentC.publicKey },
      authority: { chain: [r, childC], intent: iC },
    }, { provider: p, now: clock })).rejects.toMatchObject({ code: "AUTHORITY_BUDGET_EXCEEDED" });

    // A second principal in the same organization that reuses the string id "auth_tree" has its own tree:
    // the stored chain's root issuer is part of the budget scope.
    const owner2 = await E.generateKeyPair();
    const r2 = await root(owner2, owner2, { id: "auth_tree", caps: { perConversionMaxAtomic: "300000", totalBudgetAtomic: "300000", maxSlippageBps: 100 } });
    const q2 = await quote(p, o, "250000");
    const i2 = await intent(r2, owner2, { authorityId: "auth_tree", blockId: "auth_tree", fromAmountAtomic: "250000", maxFeeAtomic: "5000" });
    const ok2 = await C.authorizeConversion({
      orgId: o, quoteId: q2.quote.id, ref: i2.request.reference, owner: { ownerKind: "agent", ownerId: owner2.publicKey },
      authority: { chain: [r2], intent: i2 },
    }, { provider: p, now: clock });
    expect(ok2.state).toBe("AUTHORIZED");
    expect(ok2.authorityRootId).toBe("auth_tree");
    expect(ok2.authorityLeafKey).toBe(owner2.publicKey);
    expect(ok2.authorityBlockIds).toEqual(["auth_tree"]);
  });

  it("does not let an expired, unreserved AUTHORIZED conversion consume budget forever", async () => {
    const o = await newOrg();
    const owner = await E.generateKeyPair();
    const r = await root(owner, owner, { id: "auth_expiry", caps: { perConversionMaxAtomic: "100000", totalBudgetAtomic: "100000" } });
    const p = new C.MockConversionProvider({ now: clock, ttlMs: 60_000, feeBps: 50 });

    const q1 = await quote(p, o, "80000");
    const i1 = await intent(r, owner, { authorityId: "auth_expiry", blockId: "auth_expiry", fromAmountAtomic: "80000", maxFeeAtomic: "5000" });
    const first = await C.authorizeConversion({
      orgId: o, quoteId: q1.quote.id, ref: i1.request.reference, owner: { ownerKind: "agent", ownerId: owner.publicKey },
      authority: { chain: [r], intent: i1 },
    }, { provider: p, now: clock });
    expect(first.state).toBe("AUTHORIZED");

    // While live, the authorization consumes 80k of the 100k budget.
    const q2 = await quote(p, o, "50000");
    const i2 = await intent(r, owner, { authorityId: "auth_expiry", blockId: "auth_expiry", fromAmountAtomic: "50000", maxFeeAtomic: "5000" });
    await expect(C.authorizeConversion({
      orgId: o, quoteId: q2.quote.id, ref: i2.request.reference, owner: { ownerKind: "agent", ownerId: owner.publicKey },
      authority: { chain: [r], intent: i2 },
    }, { provider: p, now: clock })).rejects.toMatchObject({ code: "AUTHORITY_BUDGET_EXCEEDED" });

    // Past the quote expiry, the unused authorization can never reserve, so it stops consuming budget.
    advance(120_000);
    const q3 = await quote(p, o, "80000");
    const i3 = await intent(r, owner, {
      authorityId: "auth_expiry", blockId: "auth_expiry", fromAmountAtomic: "80000", maxFeeAtomic: "5000",
      expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString(), at: now.toISOString(),
    });
    const third = await C.authorizeConversion({
      orgId: o, quoteId: q3.quote.id, ref: i3.request.reference, owner: { ownerKind: "agent", ownerId: owner.publicKey },
      authority: { chain: [r], intent: i3 },
    }, { provider: p, now: clock });
    expect(third.state).toBe("AUTHORIZED");
  });

  it("releases the budget when reservation fails, and then allows a funded conversion under the same authority", async () => {
    const o = await newOrg();
    const owner = await E.generateKeyPair();
    const agent = await E.generateKeyPair();
    await mapPrincipal(o, owner.publicKey);
    await agentAccount(o, agent.publicKey, owner.publicKey);
    await A.provisionAssetAccount({ orgId: o, ownerKind: "agent", ownerId: agent.publicKey, assetId: FROM });
    const r = await root(owner, agent, { id: "auth_reserve_fail", caps: { perConversionMaxAtomic: "200000", totalBudgetAtomic: "200000" } });
    const i1 = await intent(r, agent, { fromAmountAtomic: "150000" });
    await expect(C.executeAgentConversion({ authority: { chain: [r], intent: i1 } }, { provider: mockProvider(), now: clock }))
      .rejects.toThrow(/insufficient available/i);

    const failed = await C.conversionByRef(o, i1.request.reference);
    expect(failed?.state).toBe("FAILED");
    expect(failed?.failureCode).toBe("RESERVATION_FAILED");
    expect(failed?.reserveEntryId).toBeNull();
    expect(failed?.releaseEntryId).toBeNull();

    // Fund the agent and run a new intent under the same authority: budget was released, so this settles.
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: agent.publicKey, assetId: FROM, amount: "2000", ref: "fund-after-fail" });
    advance(1000);
    const i2 = await intent(r, agent, { fromAmountAtomic: "150000" });
    const settled = await C.executeAgentConversion({ authority: { chain: [r], intent: i2 } }, { provider: mockProvider(), now: clock });
    expect(settled.state).toBe("SETTLED");
    expect(settled.authorityRootId).toBe("auth_reserve_fail");
    expect(settled.authorityLeafKey).toBe(agent.publicKey);
  });

  it("serializes concurrent agent conversions under one authority so the aggregate budget cannot be overspent", async () => {
    const o = await newOrg();
    const owner = await E.generateKeyPair();
    const agent = await E.generateKeyPair();
    await mapPrincipal(o, owner.publicKey);
    await agentAccount(o, agent.publicKey, owner.publicKey);
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: agent.publicKey, assetId: FROM, amount: "10000", ref: "fund-concurrent" });
    const r = await root(owner, agent, { id: "auth_concurrent", caps: { perConversionMaxAtomic: "300000", totalBudgetAtomic: "500000" } });
    const p = mockProvider();
    const [i1, i2] = await Promise.all([
      intent(r, agent, { fromAmountAtomic: "300000" }),
      intent(r, agent, { fromAmountAtomic: "300000" }),
    ]);
    const results = await Promise.allSettled([
      C.executeAgentConversion({ authority: { chain: [r], intent: i1 } }, { provider: p, now: clock }),
      C.executeAgentConversion({ authority: { chain: [r], intent: i2 } }, { provider: p, now: clock }),
    ]);
    const ok = results.filter((x): x is PromiseFulfilledResult<ConversionRow> => x.status === "fulfilled");
    const bad = results.filter((x): x is PromiseRejectedResult => x.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect((bad[0]!.reason as { code?: string }).code).toBe("AUTHORITY_BUDGET_EXCEEDED");
    expect(ok[0]!.value.state).toBe("SETTLED");
    const rows = await getDb().select().from(schema.conversions).where(eq(schema.conversions.authorityRootId, "auth_concurrent"));
    const settled = rows.filter((x) => x.state === "SETTLED");
    expect(settled).toHaveLength(1);
    expect(String(settled[0]!.fromAmountAtomic)).toBe("300000");
    // Available balance: 1,000,000 minus the one settled 300,000 source amount (3 decimals? fiat:USD is 2).
    const bal = await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: agent.publicKey, assetId: FROM });
    expect(bal?.availableAtomic).toBe("700000");
  });

  it("runs the bridge → signed-agent conversion vertical loop without double counting and keeps a post-bridge asset change valid", async () => {
    const o = await newOrg();
    const owner = await E.generateKeyPair();
    const agent = await E.generateKeyPair();
    await mapPrincipal(o, owner.publicKey);
    await agentAccount(o, agent.publicKey, owner.publicKey, 500000);
    // Legacy ledger and provider position back the internal balance.
    await getDb().insert(schema.ledger).values({
      agent: agent.publicKey, orgId: o, kind: "income", ref: "sp_legacy_capture", deltaMinor: 500000, balanceAfterMinor: 500000, rail: "paypal", currency: "USD",
    });
    await A.postCapture({ owner: owner.publicKey, rail: "mock", currency: "USD", amountMinor: 500000, ref: "sp_legacy_capture", externalAccountId: "EXT_AUTH_LOOP" });

    const bridged = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" });
    expect(bridged.posted).toHaveLength(1);
    const r = await root(owner, agent, { id: "auth_loop", caps: { perConversionMaxAtomic: "150000", totalBudgetAtomic: "300000" } });
    const i1 = await intent(r, agent, { fromAmountAtomic: "150000" });
    const settled = await C.executeAgentConversion({ authority: { chain: [r], intent: i1 } }, { provider: mockProvider(), now: clock });
    expect(settled.state).toBe("SETTLED");
    expect(settled.authorityRootId).toBe("auth_loop");

    // The source asset balance dropped due to the conversion. The bridge must stay valid (asset changes are
    // normal after bridging) and reconciliation must count the bridged owner from the journal only.
    const preview = await A.previewLegacyUsdBridge(o);
    expect(preview.rows[0]).toMatchObject({ status: "bridged", bridged: true, legacyAtomic: "500000", assetAtomic: "350000" });
    const rec = await A.unifiedReconciliation(o);
    expect(rec.findings.map((f) => f.code)).toEqual([]);
    expect(rec.ok).toBe(true);
    expect(rec.doubleCount).toMatchObject({
      bridgedAgents: [agent.publicKey], legacyCountedAgents: [], legacyCountedMinor: "0",
      bridgedCountedAtomic: "350000", authoritativeUsdAtomic: "350000", naiveBothBooksAtomic: "850000", doubleCounted: false,
    });

    // Replaying the same signed intent cannot spend twice: a second conversion cannot reuse the reference.
    // Move the clock so the simulator issues a distinct quote id; the duplicate reference is what must stop it.
    advance(1000);
    await expect(C.executeAgentConversion({ authority: { chain: [r], intent: i1 } }, { provider: mockProvider(), now: clock }))
      .rejects.toMatchObject({ code: "REF_ALREADY_USED" });
    const usd = await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: agent.publicKey, assetId: FROM });
    expect(usd?.availableAtomic).toBe("350000");
    const settledRows = await getDb().select().from(schema.conversions).where(eq(schema.conversions.authorityRootId, "auth_loop"));
    expect(settledRows.filter((x) => x.state === "SETTLED")).toHaveLength(1);
  });

  it("refuses a frozen agent account and an unmapped root issuer", async () => {
    const o = await newOrg();
    const owner = await E.generateKeyPair();
    const agent = await E.generateKeyPair();
    await mapPrincipal(o, owner.publicKey);
    await agentAccount(o, agent.publicKey, owner.publicKey);
    await getDb().update(schema.accounts).set({ frozenAt: now }).where(eq(schema.accounts.agent, agent.publicKey));
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: agent.publicKey, assetId: FROM, amount: "2000", ref: "fund-frozen" });
    const r = await root(owner, agent, { id: "auth_frozen" });
    const i = await intent(r, agent);
    await expect(C.executeAgentConversion({ authority: { chain: [r], intent: i } }, { provider: mockProvider(), now: clock }))
      .rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });

    const stranger = await E.generateKeyPair();
    const r2 = await root(stranger, stranger, { id: "auth_stranger" });
    const i2 = await intent(r2, stranger, { authorityId: "auth_stranger", blockId: "auth_stranger" });
    await expect(C.executeAgentConversion({ authority: { chain: [r2], intent: i2 } }, { provider: mockProvider(), now: clock }))
      .rejects.toMatchObject({ code: "ORG_NOT_ATTRIBUTED" });
  });
});

type CryptoKeyPairLike = { publicKey: string; privateKey: CryptoKey };
