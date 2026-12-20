/**
 * Regression tests for the December 2026 financial-integrity audit fixes.
 *
 * The pure checks (startup policy, sandbox-instrument policy, model credential handling) run without a database.
 * The money-path checks run against real PostgreSQL via TEST_DATABASE_URL, like the rest of the gateway suites.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";
import { productionSecurityProblems } from "../lib/security/startup";
import { modelConfig } from "../lib/ai/model";
import * as E from "../lib/envelope/core";

describe("audit fixes (pure policy)", () => {
  const secure = (): NodeJS.ProcessEnv => ({
    NODE_ENV: "production",
    ENVELOPE_DEPLOYMENT_MODE: "server",
    DATABASE_URL: "postgres://user:pass@db.example/envelope",
    AUTH_SECRET: "x".repeat(40),
    AUTH_OIDC_ISSUER: "https://idp.example",
    AUTH_OIDC_CLIENT_ID: "id",
    AUTH_OIDC_CLIENT_SECRET: "secret",
    AUTH_URL: "https://app.example",
    ENVELOPE_KEY_SECRET: "y".repeat(30),
    PAYPAL_MODE: "live",
    PAYPAL_CLIENT_ID: "client",
    PAYPAL_CLIENT_SECRET: "secret",
    ENVELOPE_TREASURY_MODE: "pooled",
    ENVELOPE_RAIL_PROVIDER: "paypal",
  });

  it("production refuses a simulated PayPal mode, an unset mode and an unset treasury mode", () => {
    const base = productionSecurityProblems(secure()).map((p) => p.code);
    expect(base).not.toContain("PAYPAL_SIMULATED_IN_PRODUCTION");
    expect(base).not.toContain("PAYPAL_MODE_NOT_SET");
    expect(base).not.toContain("TREASURY_MODE_NOT_SET");

    expect(productionSecurityProblems({ ...secure(), PAYPAL_MODE: "simulated" }).map((p) => p.code)).toContain("PAYPAL_SIMULATED_IN_PRODUCTION");
    const noMode = secure(); delete noMode.PAYPAL_MODE;
    expect(productionSecurityProblems(noMode).map((p) => p.code)).toContain("PAYPAL_MODE_NOT_SET");
    const sandboxNoCreds = secure(); sandboxNoCreds.PAYPAL_MODE = "sandbox"; delete sandboxNoCreds.PAYPAL_CLIENT_ID; delete sandboxNoCreds.PAYPAL_CLIENT_SECRET;
    expect(productionSecurityProblems(sandboxNoCreds).map((p) => p.code)).toContain("PAYPAL_CREDENTIALS_MISSING");
    const noTreasury = secure(); delete noTreasury.ENVELOPE_TREASURY_MODE;
    expect(productionSecurityProblems(noTreasury).map((p) => p.code)).toContain("TREASURY_MODE_NOT_SET");
    expect(productionSecurityProblems({ ...secure(), ENVELOPE_TREASURY_MODE: "bogus" }).map((p) => p.code)).toContain("TREASURY_MODE_NOT_SET");
  });

  it("the deployment test instrument is never a public funding source", async () => {
    const { sandboxInstrumentAllowed } = await import("../lib/gateway/service");
    expect(sandboxInstrumentAllowed("simulated", { NODE_ENV: "production" })).toBe(false);
    expect(sandboxInstrumentAllowed("sandbox", { NODE_ENV: "production", ENVELOPE_ALLOW_SANDBOX_INSTRUMENT: "1" })).toBe(false);
    expect(sandboxInstrumentAllowed("live", { NODE_ENV: "development" })).toBe(false);
    expect(sandboxInstrumentAllowed("sandbox", { NODE_ENV: "development" })).toBe(false);
    expect(sandboxInstrumentAllowed("sandbox", { NODE_ENV: "development", ENVELOPE_ALLOW_SANDBOX_INSTRUMENT: "1" })).toBe(true);
    expect(sandboxInstrumentAllowed("simulated", { NODE_ENV: "development" })).toBe(true);
    expect(sandboxInstrumentAllowed("mock", { NODE_ENV: "test" })).toBe(true);
  });

  it("the unfinished Concordium payment path is restricted in production unless explicitly enabled", async () => {
    const { concordiumPaymentRestriction, capabilities, readConfig } = await import("../lib/concordium/config");
    expect(concordiumPaymentRestriction({ NODE_ENV: "development" })).toBeNull();
    expect(concordiumPaymentRestriction({ NODE_ENV: "production" })).toMatch(/disabled in production/);
    expect(concordiumPaymentRestriction({ NODE_ENV: "production", ENVELOPE_CONCORDIUM_PAYMENTS_ENABLED: "1" })).toBeNull();
    const prod = capabilities(readConfig({ NODE_ENV: "production", ENVELOPE_CONCORDIUM_FACILITATOR: "https://f.example", ENVELOPE_CONCORDIUM_SIGNER: "mock" }));
    expect(prod.x402Support).toBe(false);
    expect(prod.note).toMatch(/disabled in production/);
  });

  it("builds one deterministic transaction identity across authority, provider, journal and receipt", async () => {
    const { paymentTransactionIdentity, conversionTransactionIdentity, publicTransactionIdentity, TRANSACTION_ID_VERSION } = await import("../lib/accounting/transaction");
    const root = { id: "rt_1", orgId: "org_1" } as never;
    const spend = {
      id: "sp_1", orgId: "org_1", leafId: "bl_1", chainIds: ["bl_root", "bl_1"], railProvider: "paypal",
      captureId: "CAP1", payoutBatchId: "B1", payoutItemId: "I1", payoutTransactionId: "T1", refundId: null,
      receipt: { v: "envelope-receipt/2", gateway: "GKEY", sig: "sig" },
    } as never;
    const p = paymentTransactionIdentity({ root, spend });
    expect(p.v).toBe(TRANSACTION_ID_VERSION);
    expect(p.id).toBe("payment:sp_1");
    expect(paymentTransactionIdentity({ root, spend })).toEqual(p);
    expect(p.authority).toMatchObject({ rootId: "rt_1", spendId: "sp_1", chainIds: ["bl_root", "bl_1"] });
    expect(p.provider.externalRefs).toEqual([
      { kind: "capture", id: "CAP1" }, { kind: "payout", id: "B1" }, { kind: "payout_item", id: "I1" }, { kind: "payout_transaction", id: "T1" },
    ]);
    expect(p.accounting.journalEntryIds).toEqual([]);
    expect(p.receipt).toEqual({ version: "envelope-receipt/2", gateway: "GKEY", signed: true });
    expect(p.proofPath).toBe("/api/proof/rt_1/sp_1");

    const pub = publicTransactionIdentity(p);
    expect(pub.id).toBe(p.id);
    expect(pub.orgId).toBeNull();
    expect(pub.provider.externalRefs).toEqual([]);
    expect(pub.accounting.journalEntryIds).toEqual([]);
    expect(pub.authority.chainIds).toEqual(["bl_root", "bl_1"]);

    const c = conversionTransactionIdentity({
      id: "conv_1", orgId: "org_1", provider: "mock", providerRef: "PQ1", authorizedBy: "user_1", ownerKind: "organization", ownerId: "org_1",
      reserveEntryId: 10, releaseEntryId: null, settlementEntryId: 11, reversalEntryId: null,
      receipt: { v: "envelope-conversion-receipt/1", gateway: "GKEY", sig: "s" },
    } as never);
    expect(c.id).toBe("conversion:conv_1");
    expect(c.authority).toMatchObject({ rootId: null, spendId: null, authorizedBy: "user_1" });
    expect(c.owner).toEqual({ kind: "organization", id: "org_1" });
    expect(c.provider.externalRefs).toEqual([{ kind: "conversion", id: "PQ1" }]);
    expect(c.accounting.journalEntryIds).toEqual([10, 11]);
    expect(c.receipt).toEqual({ version: "envelope-conversion-receipt/1", gateway: "GKEY", signed: true });
  });

  it("every conversion route is a session route with an explicit permission and no agent bypass", async () => {
    const { ROUTE_POLICY } = await import("../lib/api/route-policy");
    const keys = [
      "GET /api/conversions", "GET /api/conversions/assets", "GET /api/conversions/providers",
      "POST /api/conversions/quotes", "GET /api/conversions/quotes/:id",
      "POST /api/conversions/:id/authorize", "POST /api/conversions/:id/reserve", "POST /api/conversions/:id/execute",
      "POST /api/conversions/:id/readback", "GET /api/conversions/:id",
      "GET /api/conversions/reviews", "POST /api/conversions/:id/reviews", "POST /api/conversions/reviews/:id/decide",
    ];
    for (const key of keys) {
      expect(ROUTE_POLICY[key], key).toMatchObject({ category: "session", enforcement: "enforced", session: "required" });
      expect(ROUTE_POLICY[key]!.permission, key).toMatch(/^conversion\./);
    }
    expect(ROUTE_POLICY["POST /api/conversions/:id/reviews"]!.permission).toBe("conversion.review.propose");
    expect(ROUTE_POLICY["POST /api/conversions/reviews/:id/decide"]!.permission).toBe("conversion.review.approve");
    expect(keys.filter((k) => k.includes("signed-agent") || k.startsWith("POST ") && k.includes("/api/conversions") && ROUTE_POLICY[k]!.session !== "required")).toEqual([]);
  });

  it("production refuses a mock conversion provider before any quote or database write", async () => {
    const CV = await import("../lib/conversion");
    const env = process.env as Record<string, string | undefined>;
    const previous = env.NODE_ENV;
    env.NODE_ENV = "production";
    try {
      await expect(CV.requestQuote({ orgId: "org_test", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000" }))
        .rejects.toMatchObject({ code: "LIVE_PROVIDER_REQUIRED", status: 503 });
    } finally {
      if (previous === undefined) delete env.NODE_ENV; else env.NODE_ENV = previous;
    }
  });

  it("the model configuration never accepts a caller-supplied credential header", () => {
    const saved = { base: process.env.AI_BASE_URL, key: process.env.AI_API_KEY, gw: process.env.AI_GATEWAY_API_KEY, oidc: process.env.VERCEL_OIDC_TOKEN };
    delete process.env.AI_BASE_URL; delete process.env.AI_API_KEY; delete process.env.AI_GATEWAY_API_KEY; delete process.env.VERCEL_OIDC_TOKEN;
    try {
      const req = new Request("http://localhost/api/ai/turn", { method: "POST", headers: { "x-vercel-oidc-token": "attacker-supplied" } });
      expect(modelConfig(req)).toBeNull();
    } finally {
      if (saved.base !== undefined) process.env.AI_BASE_URL = saved.base;
      if (saved.key !== undefined) process.env.AI_API_KEY = saved.key;
      if (saved.gw !== undefined) process.env.AI_GATEWAY_API_KEY = saved.gw;
      if (saved.oidc !== undefined) process.env.VERCEL_OIDC_TOKEN = saved.oidc;
    }
  });
});

const enabled = useTestEnv();
const d = enabled ? describe : describe.skip;

d("audit fixes (real PostgreSQL)", async () => {
  const { getDb } = await import("../lib/db");
  const { sql } = await import("drizzle-orm");
  const A = await import("../lib/accounting");
  const G = await import("../lib/gateway/service");
  const B = await import("../lib/gateway/bank");
  const C = await import("../lib/conversion");
  const P = await import("../lib/gateway/proof");
  const { mockRail } = await import("../lib/rails/mock-rail");
  const { setRailForTesting } = await import("../lib/rails/registry");
  const { newId } = await import("../lib/ids");
  const schema = await import("../lib/db/schema");

  beforeEach(async () => {
    setRailForTesting(mockRail());
    G.forgetGatewayKey();
    await getDb().execute(sql`truncate table conversion_reviews, conversion_events, conversions, conversion_quotes, journal_postings, journal_entries, asset_balances, ledger_accounts, position_attributions, position_entries, rail_accounts, reconciliation_runs, audit_log, spends, blocks, roots, demo_keys, gateway_keys, emulator_state, rate_limits, accounts, ledger, transfers, cards, organizations restart identity cascade`);
  });

  it("pending capture settling credits available once and returns pending to zero (including duplicate settlement)", async () => {
    const owner = "owner-pending";
    await A.postCapture({ owner, rail: "mock", currency: "USD", amountMinor: 1500, ref: "sp_pending_1", memo: "capture", pending: true });
    let pos = await A.positionOf(owner, "mock", "USD");
    expect(pos).toMatchObject({ availableMinor: 0, pendingMinor: 1500, netAtProviderMinor: 1500 });

    await A.postCaptureSettled({ owner, rail: "mock", currency: "USD", amountMinor: 1500, ref: "sp_pending_1", memo: "completed" });
    pos = await A.positionOf(owner, "mock", "USD");
    expect(pos).toMatchObject({ availableMinor: 1500, pendingMinor: 0, feesMinor: 0, netAtProviderMinor: 1500 });

    // Duplicate settlement (delayed retry) must change nothing.
    await A.postCaptureSettled({ owner, rail: "mock", currency: "USD", amountMinor: 1500, ref: "sp_pending_1", memo: "completed" });
    pos = await A.positionOf(owner, "mock", "USD");
    expect(pos).toMatchObject({ availableMinor: 1500, pendingMinor: 0, netAtProviderMinor: 1500 });
  });

  it("a payee refund is attributed to the owner whose capture funded the provider position, not the payee's owner", async () => {
    const [ada, ops, beaKey, tr] = await Promise.all([1, 2, 3, 4].map(() => E.generateKeyPair()));
    const EXP = new Date(Date.now() + 3600_000).toISOString();
    await G.openAccount(await E.signAccount(tr!, beaKey!, { label: "translator-agent", ownerName: "Bea", settleTo: "bea@example.com", mode: "hold" }));
    const payee = E.accountPayee(tr!.publicKey);
    const chain = await E.seal(ada!, { publicKey: ops!.publicKey, label: "ops-agent" }, { currency: "USD", limit: 20000, perPayment: 20000, payees: [payee], purposes: ["translation"], notAfter: EXP, splits: 0 });
    await G.registerRoot({ chain, principalName: "Ada", title: "Launch budget" });
    const paid = await G.spend(await E.signSpend(chain, ops!, { amount: 1500, payee, purpose: "translation" }));
    expect(paid.status).toBe("PAID");
    expect((await A.positionOf(ada!.publicKey, "mock", "USD")).availableMinor).toBe(1500);
    expect((await A.positionOf(beaKey!.publicKey, "mock", "USD")).availableMinor).toBe(0);

    const refund = await B.refund(await E.signRefund(tr!, paid.spend!.id, "Brief was withdrawn"));
    expect(refund.status).toBe("REFUNDED");

    // The refund left the provider position of the payer (Ada's capture), and Bea's position was never touched.
    expect((await A.positionOf(ada!.publicKey, "mock", "USD")).availableMinor).toBe(0);
    expect((await A.positionOf(beaKey!.publicKey, "mock", "USD")).availableMinor).toBe(0);
    expect((await A.positionOf(null, "mock", "USD")).availableMinor).toBe(0);

    // The public profile never exposes balances, ledger rows, limits or refused requests.
    const pub = await G.publicAgentProfile(tr!.publicKey);
    expect(pub).not.toBeNull();
    expect(pub).not.toHaveProperty("balance");
    expect(pub).not.toHaveProperty("record");
    expect(pub).not.toHaveProperty("cards");
    expect(pub).not.toHaveProperty("accounts");
    expect(JSON.stringify(pub)).not.toContain("ledger");
  });

  it("an approval threshold is enforced across the delegated tree and under concurrent requests", async () => {
    const [ada, ops, subKey] = await Promise.all([1, 2, 3].map(() => E.generateKeyPair()));
    const EXP = new Date(Date.now() + 3600_000).toISOString();
    const caps: E.Caps = { currency: "USD", limit: 20000, perPayment: 8000, payees: null, purposes: null, notAfter: EXP, splits: 2, approveOver: 5000 };
    const chain = await E.seal(ada!, { publicKey: ops!.publicKey, label: "ops-agent" }, caps);
    await G.registerRoot({ chain, principalName: "Ada", title: "Approval budget", orgId: null });
    const child = await E.split(chain, ops!, { publicKey: subKey!.publicKey, label: "sub-agent" }, { ...caps, limit: 6000, perPayment: 6000, splits: 0 });

    // Two payments that are each under the $50 threshold must not add up past it, across parent and child.
    const first = await G.spend(await E.signSpend(chain, ops!, { amount: 3000, payee: "designer@example.com", purpose: "design" }));
    expect(first.status).toBe("PAID");
    const second = await G.spend(await E.signSpend(chain, ops!, { amount: 2500, payee: "designer@example.com", purpose: "design" }));
    expect(second.status).toBe("DENIED");
    expect(second.reasons.map((x) => x.code)).toContain("NEEDS_OWNER_APPROVAL");
    const fromChild = await G.spend(await E.signSpend(child, subKey!, { amount: 2500, payee: "designer@example.com", purpose: "design" }));
    expect(fromChild.status).toBe("DENIED");
    expect(fromChild.reasons.map((x) => x.code)).toContain("NEEDS_OWNER_APPROVAL");

    // A promise naming the owner as releaseBy is the owner-approval path and is still allowed.
    const promised = await G.promise(await E.signPromise(chain, ops!, { amount: 4000, payee: "designer@example.com", purpose: "design", releaseBy: ada!.publicKey }));
    expect(promised.status).toBe("PROMISED");

    // Concurrent requests under one fresh authority cannot both pass the threshold.
    const [ada2, ops2] = await Promise.all([1, 2].map(() => E.generateKeyPair()));
    const chain2 = await E.seal(ada2!, { publicKey: ops2!.publicKey, label: "ops-agent-2" }, { ...caps, limit: 10000, perPayment: 8000 });
    await G.registerRoot({ chain: chain2, principalName: "Ada2", title: "Concurrent approval", orgId: null });
    const [a, b] = await Promise.all([
      E.signSpend(chain2, ops2!, { amount: 3000, payee: "a@example.com", purpose: "design" }),
      E.signSpend(chain2, ops2!, { amount: 3000, payee: "b@example.com", purpose: "design" }),
    ]);
    const results = await Promise.all([G.spend(a), G.spend(b)]);
    expect(results.map((r) => r.status).sort()).toEqual(["DENIED", "PAID"]);
  });

  it("the unauthenticated proof projection hides refusals, memos and live provider references", async () => {
    const [ada, ops] = await Promise.all([1, 2].map(() => E.generateKeyPair()));
    const EXP = new Date(Date.now() + 3600_000).toISOString();
    const chain = await E.seal(ada!, { publicKey: ops!.publicKey, label: "ops-agent" }, { currency: "USD", limit: 10000, perPayment: 5000, payees: null, purposes: null, notAfter: EXP, splits: 0 });
    const root = await G.registerRoot({ chain, principalName: "Ada", title: "Private launch", orgId: null });
    const ok = await G.spend(await E.signSpend(chain, ops!, { amount: 1000, payee: "designer@example.com", purpose: "design", memo: "internal note" }));
    expect(ok.status).toBe("PAID");
    const denied = await G.spend(await E.signSpend(chain, ops!, { amount: 9000, payee: "secret@example.com", purpose: "design" }));
    expect(denied.status).toBe("DENIED");

    const pub = await P.proof(root.id, undefined, {});
    expect(pub?.publicView).toBe(true);
    expect(pub?.root.authorizationId).toBeNull();
    expect(pub?.nodes.some((n) => n.kind === "refused")).toBe(false);
    const text = JSON.stringify(pub);
    expect(text).not.toContain("secret@example.com");
    expect(text).not.toContain("internal note");
    // Signed verification evidence stays available.
    expect(pub?.nodes.some((n) => n.kind === "request" && n.checks.some((c) => c.kind === "request"))).toBe(true);
  });

  it("a thrown conversion read-back error keeps the reservation in doubt instead of releasing it", async () => {
    let now = new Date("2026-12-18T12:00:00.000Z");
    const clock = () => now;
    const orgId = newId("org");
    await getDb().insert(schema.organizations).values({ id: orgId, name: "Read-back test org" });
    const provider = new C.MockConversionProvider({ now: clock, ttlMs: 60_000 });
    await A.fundAssetAccount({ orgId, ownerKind: "agent", ownerId: "agent-a", assetId: "fiat:NGN", amount: "150000", ref: "fund-rb" });
    const q = await C.requestQuote({ orgId, providerId: "mock", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000" }, { provider, now: clock });
    const conv = await C.authorizeConversion({ orgId, quoteId: q.quote.id, ref: "rb-1", owner: { ownerKind: "agent", ownerId: "agent-a" }, expectedQuoteFingerprint: q.quote.fingerprint }, { now: clock });
    await C.reserveConversion({ orgId, conversionId: conv.id }, { now: clock });
    provider.setScenario("lost_response");
    const doubtful = await C.executeConversion({ orgId, conversionId: conv.id }, { provider, now: clock });
    expect(doubtful.state).toBe("IN_DOUBT");
    // Every read-back failure mode throws; none of them prove the provider did not execute.
    provider.readBack = async () => { throw new C.ConversionError("PROVIDER_AUTH_FAILED", "read-back authentication failed"); };
    const after = await C.readConversion({ orgId, conversionId: conv.id }, { provider, now: clock });
    expect(after.state).toBe("IN_DOUBT");
    const bal = await A.assetBalanceOf({ orgId, ownerKind: "agent", ownerId: "agent-a", assetId: "fiat:NGN" });
    expect(String(bal?.reservedAtomic ?? "0")).toBe("150000");
    expect(after.releaseEntryId).toBeNull();
  });
});
