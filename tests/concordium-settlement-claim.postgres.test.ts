/**
 * Concordium settlement claim under real concurrency.
 *
 * Verifies the atomic claim introduced in Stage 6: two concurrent settlement attempts for the same payment
 * bound to different payloads must not both submit an external payment. Only one claim succeeds; the other
 * reads back the stored state. An in-doubt payment with no recorded transaction hash is blocked from
 * re-settlement (no silent second attempt).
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
  const { eq, sql } = await import("drizzle-orm");
  const S = await import("../lib/concordium/store");
  const CC = await import("../lib/concordium/api");
  const E = await import("../lib/envelope/core");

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
    await db.execute(sql`truncate table concordium_payments restart identity cascade`);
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
      S.claimSettlement(id, "hash-a", ["RESERVED", "AWAITING_SIGNATURE", "SUBMITTED", "VERIFYING", "IN_DOUBT"]),
      S.claimSettlement(id, "hash-b", ["RESERVED", "AWAITING_SIGNATURE", "SUBMITTED", "VERIFYING", "IN_DOUBT"]),
    ]);
    // Exactly one claim wins.
    const winners = [a, b].filter(Boolean);
    expect(winners.length).toBe(1);
    const claimed = winners[0]!;
    expect(["hash-a", "hash-b"]).toContain(claimed.settlePayloadHash);
  });

  it("a claim with the same payload hash is idempotent", async () => {
    const id = await insertPayment("RESERVED");
    const first = await S.claimSettlement(id, "hash-x", ["RESERVED", "AWAITING_SIGNATURE", "SUBMITTED", "VERIFYING", "IN_DOUBT"]);
    expect(first).not.toBeNull();
    // Reset status to allow re-claim? The status is now VERIFYING; claimSettlement allows VERIFYING in the list.
    const second = await S.claimSettlement(id, "hash-x", ["RESERVED", "AWAITING_SIGNATURE", "SUBMITTED", "VERIFYING", "IN_DOUBT"]);
    expect(second).not.toBeNull();
    expect(second!.settlePayloadHash).toBe("hash-x");
  });

  it("blocks settlement of an in-doubt payment with no recorded transaction hash", async () => {
    const id = await insertPayment("IN_DOUBT", null);
    const res = await CC.settlePayment({ params: { id }, body: { payload: { x: 1 } }, scope: undefined } as never);
    expect(res.status).toBe(409);
    expect(String((res.body as { error?: string })?.error ?? "")).toContain("in doubt");
  });
});
