/**
 * Concordium settlement claim under real concurrency.
 *
 * One payment has at most one active external settlement attempt. A matching payload hash never grants a second
 * active claim; a different payload is refused; only a proven pre-settlement crash (phase claimed/verified, lease
 * expired, no transaction hash) may resume with the same payload. After `submitting`, an unknown outcome is not
 * resubmitted. The external facilitator settle call is counted to prove it happens once.
 *
 * Gated on REAL_DATABASE_URL like the other concurrency suites.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

const database = useTestEnv();
const enabled = Boolean(database && process.env.REAL_DATABASE_URL);
const d = enabled ? describe : describe.skip;

d("concordium settlement claim concurrency (real Postgres)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { sql } = await import("drizzle-orm");
  const S = await import("../lib/concordium/store");
  const CC = await import("../lib/concordium/api");
  const { scriptedFacilitator } = await import("../lib/concordium/facilitator");
  const { requirementsHash } = await import("../lib/concordium/x402");
  const { CONCORDIUM_CAIP2 } = await import("../lib/concordium/config");

  beforeAll(async () => {
    const db = getDb();
    const versions = (await db.execute(sql`select version() as v`)) as unknown as Array<{ v: string }>;
    if (/pglite/i.test(String(versions[0]?.v ?? ""))) throw new Error("Needs real Postgres, not PGlite.");
    const pids = new Set<number>();
    const rows = await Promise.all(Array.from({ length: 4 }, () => db.execute(sql`select pg_backend_pid() as pid`).catch(() => [])));
    for (const r of rows as unknown as Array<Array<{ pid: number | string }>>) pids.add(Number(r[0]?.pid));
    if (pids.size < 2) throw new Error("Single backend: cannot test locking.");
    if (Number(process.env.DB_POOL_MAX ?? 5) < 2) throw new Error("DB_POOL_MAX < 2.");
  });

  beforeEach(async () => {
    const db = getDb();
    await db.execute(sql`truncate table concordium_payments, journal_postings, journal_entries, asset_balances, ledger_accounts, organizations restart identity cascade`);
  });

  async function insertPayment(status: string, txHash: string | null = null, hash: string | null = null) {
    const db = getDb();
    const id = "ccp_test_" + Math.random().toString(36).slice(2, 10);
    await db.insert(schema.concordiumPayments).values({
      id,
      direction: "buyer",
      rootId: null,
      leafId: null,
      chainIds: [],
      agentKey: null,
      account: null,
      network: "concordium-testnet",
      assetId: "native:CCD:concordium-testnet",
      assetSymbol: "CCD",
      decimals: 6,
      amountAtomic: "250000",
      amountMinor: 25,
      recipient: "4recipienttestnet00000000000000000000",
      resource: "/api/x402/market-data",
      requirements: { scheme: "exact" },
      requirementsHash: "rh",
      intentHash: "ih_" + id,
      status: status as (typeof schema.concordiumPayments.$inferInsert)["status"],
      transactionHash: txHash,
      settlePayloadHash: hash,
      problems: [],
    });
    return id;
  }

  it("only one of two concurrent claims with different payloads succeeds", async () => {
    const id = await insertPayment("RESERVED");
    const [a, b] = await Promise.all([
      S.claimSettlement(id, "hash-a", ["RESERVED", "AWAITING_SIGNATURE"]),
      S.claimSettlement(id, "hash-b", ["RESERVED", "AWAITING_SIGNATURE"]),
    ]);
    const winners = [a, b].filter(Boolean);
    expect(winners.length).toBe(1);
    const claimed = winners[0]!;
    expect(["hash-a", "hash-b"]).toContain(claimed.settlePayloadHash);
    expect(claimed.settlePhase).toBe("claimed");
    expect(claimed.settleAttemptId).toBeTruthy();
  });

  it("only one of two concurrent claims with the same payload hash succeeds", async () => {
    const id = await insertPayment("RESERVED");
    const [a, b] = await Promise.all([
      S.claimSettlement(id, "hash-same", ["RESERVED", "AWAITING_SIGNATURE"]),
      S.claimSettlement(id, "hash-same", ["RESERVED", "AWAITING_SIGNATURE"]),
    ]);
    expect([a, b].filter(Boolean).length).toBe(1);
  });

  it("a second claim with the same payload hash does not win another active claim", async () => {
    const id = await insertPayment("RESERVED");
    const first = await S.claimSettlement(id, "hash-x", ["RESERVED", "AWAITING_SIGNATURE"]);
    expect(first).not.toBeNull();
    const second = await S.claimSettlement(id, "hash-x", ["RESERVED", "AWAITING_SIGNATURE", "VERIFYING", "IN_DOUBT"]);
    expect(second).toBeNull();
  });

  it("resumes an expired pre-settlement attempt with the same payload, but never a submitting one or a different payload", async () => {
    const id = await insertPayment("RESERVED");
    const claimed = await S.claimSettlement(id, "hash-y", ["RESERVED", "AWAITING_SIGNATURE"]);
    expect(claimed).not.toBeNull();
    // Fresh lease: not resumable yet.
    expect(await S.resumeSettlementClaim(id, "hash-y", { direction: "buyer" })).toBeNull();
    // Expired lease, phase claimed: resumable with the same payload only.
    await getDb().execute(sql`update concordium_payments set settle_claimed_at = now() - interval '10 minutes' where id = ${id}`);
    expect(await S.resumeSettlementClaim(id, "hash-other", { direction: "buyer" })).toBeNull();
    const resumed = await S.resumeSettlementClaim(id, "hash-y", { direction: "buyer" });
    expect(resumed).not.toBeNull();
    expect(resumed!.settleAttemptId).not.toBe(claimed!.settleAttemptId);
    expect(resumed!.settlePhase).toBe("claimed");
    // After the external settle phase may have started, the attempt is not resumable even if the lease expired.
    const attempt = resumed!.settleAttemptId!;
    expect(await S.markSettlementPhase(id, attempt, "verified")).toBe(true);
    expect(await S.markSettlementPhase(id, attempt, "submitting")).toBe(true);
    await getDb().execute(sql`update concordium_payments set settle_claimed_at = now() - interval '10 minutes' where id = ${id}`);
    expect(await S.resumeSettlementClaim(id, "hash-y", { direction: "buyer" })).toBeNull();
  });

  it("blocks settlement of an in-doubt payment with no recorded transaction hash", async () => {
    const id = await insertPayment("IN_DOUBT", null);
    const res = await CC.settlePayment({ params: { id }, body: { payload: { x: 1 } }, scope: undefined } as never);
    expect(res.status).toBe(409);
    expect(String((res.body as { error?: string })?.error ?? "")).toContain("in doubt");
  });

  it("two concurrent same-payload settlements call the external settle operation exactly once", async () => {
    const requirement = {
      scheme: "exact" as const, network: CONCORDIUM_CAIP2.testnet, asset: "ccd",
      payTo: "4recipienttestnet00000000000000000000", maxAmountRequired: "250000",
      resource: "/api/x402/market-data", description: "test", mimeType: "application/json", maxTimeoutSeconds: 120,
    };
    const id = "ccp_settle_" + Math.random().toString(36).slice(2, 10);
    await getDb().insert(schema.concordiumPayments).values({
      id, direction: "buyer", rootId: null, leafId: null, chainIds: [], agentKey: null, account: null,
      network: "concordium-testnet", assetId: "ccd", assetSymbol: "CCD", decimals: 6,
      amountAtomic: "250000", amountMinor: 25, recipient: requirement.payTo, resource: requirement.resource,
      requirements: requirement as unknown as Record<string, unknown>, requirementsHash: await requirementsHash(requirement),
      intentHash: "ih_" + id, status: "AWAITING_SIGNATURE", problems: [],
    });
    const f = scriptedFacilitator({
      verify: { status: "verified", payer: null, transaction: null },
      settle: { status: "settled", transaction: "0xtx-once", finality: "pending", payer: null },
      status: { status: "finalized", transaction: "0xtx-once", payer: null },
    });
    const payload = { signature: "abc", payload: "def" };
    const call = () => CC.settlePayment({ params: { id }, body: { payload }, scope: undefined } as never, f);
    const [a, b] = await Promise.all([call(), call()]);
    expect(f.calls.filter((c) => c === "settle")).toHaveLength(1);
    const statuses = [a.status ?? 200, b.status ?? 200];
    expect(statuses).toContain(200);
    // The loser is refused without a second settlement, or reads the canonical finalized state; it never settles.
    expect(statuses.every((s) => s === 200 || s === 409)).toBe(true);
    const stored = await S.paymentById(id);
    expect(stored!.status).toBe("FINALIZED");
    expect(stored!.transactionHash).toBe("0xtx-once");
  });

  it("refuses a different payload after the claim", async () => {
    const requirement = {
      scheme: "exact" as const, network: CONCORDIUM_CAIP2.testnet, asset: "ccd",
      payTo: "4recipienttestnet00000000000000000000", maxAmountRequired: "250000",
      resource: "/api/x402/market-data",
    };
    const id = "ccp_diff_" + Math.random().toString(36).slice(2, 10);
    await getDb().insert(schema.concordiumPayments).values({
      id, direction: "buyer", rootId: null, leafId: null, chainIds: [], agentKey: null, account: null,
      network: "concordium-testnet", assetId: "ccd", assetSymbol: "CCD", decimals: 6,
      amountAtomic: "250000", amountMinor: 25, recipient: requirement.payTo, resource: requirement.resource,
      requirements: requirement as unknown as Record<string, unknown>, requirementsHash: await requirementsHash(requirement),
      intentHash: "ih_" + id, status: "VERIFYING", settlePayloadHash: "bound-hash", settlePhase: "submitting",
      settleAttemptId: "catt_bound", problems: [],
    });
    const f = scriptedFacilitator({});
    const res = await CC.settlePayment({ params: { id }, body: { payload: { other: true } }, scope: undefined } as never, f);
    expect(res.status).toBe(409);
    expect(f.calls).toHaveLength(0);
    expect(String((res.body as { error?: string })?.error ?? "")).toMatch(/different payload/);
  });
});
