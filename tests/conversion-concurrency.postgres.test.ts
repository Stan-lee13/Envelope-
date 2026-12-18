/**
 * Conversion concurrency on a real PostgreSQL server with several connections: concurrent reservations and
 * concurrent executions cannot double-reserve or double-credit, and only one settlement entry is posted.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type * as CT from "../lib/conversion";
import { useTestEnv } from "./helpers";

const database = useTestEnv();
const enabled = Boolean(database && process.env.REAL_DATABASE_URL && Number(process.env.DB_POOL_MAX ?? 5) >= 2);
const d = enabled ? describe : describe.skip;

d("conversion concurrency (real server, multiple connections)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { sql } = await import("drizzle-orm");
  const A = await import("../lib/accounting");
  const C = await import("../lib/conversion");
  const { newId } = await import("../lib/ids");

  beforeAll(async () => {
    const db = getDb();
    const rows = await Promise.all(Array.from({ length: 4 }, () => db.execute(sql`select pg_backend_pid() as pid`)));
    const pids = new Set<number>();
    for (const r of rows as unknown as Array<Array<{ pid: number | string }>>) pids.add(Number(r[0]?.pid));
    if (pids.size < 2) throw new Error(`The pool handed every query the same backend (pids: ${[...pids].join(", ")}).`);
  });

  it("two concurrent reservations of one conversion reserve once and post one reserve entry", async () => {
    const id = newId("org");
    await getDb().insert(schema.organizations).values({ id, name: "Conversion concurrency org" });
    const now = new Date("2026-12-18T13:00:00.000Z");
    const clock = () => now;
    const provider = new C.MockConversionProvider({ now: clock, ttlMs: 60_000 });
    await A.fundAssetAccount({ orgId: id, ownerKind: "agent", ownerId: "agent-a", assetId: "fiat:NGN", amount: "1500", ref: "fund" });
    const q = await C.requestQuote({ orgId: id, providerId: "mock", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000" }, { provider, now: clock });
    const conv = await C.authorizeConversion({ orgId: id, quoteId: q.quote.id, ref: "auth", owner: { ownerKind: "agent", ownerId: "agent-a" } }, { now: clock });
    const results = await Promise.allSettled([
      C.reserveConversion({ orgId: id, conversionId: conv.id }, { now: clock }),
      C.reserveConversion({ orgId: id, conversionId: conv.id }, { now: clock }),
      C.reserveConversion({ orgId: id, conversionId: conv.id }, { now: clock }),
      C.reserveConversion({ orgId: id, conversionId: conv.id }, { now: clock }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4);
    const fulfilled = results.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<CT.ReserveConversionResult>).value);
    expect(fulfilled.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(fulfilled.filter((r) => r.duplicate)).toHaveLength(3);
    expect(await A.journalEntriesFor(id, { kind: "reserve" })).toHaveLength(1);
    const bal = await A.assetBalanceOf({ orgId: id, ownerKind: "agent", ownerId: "agent-a", assetId: "fiat:NGN" });
    expect(bal).toMatchObject({ availableAtomic: "0", reservedAtomic: "150000" });
    expect((await A.reconcileAssetJournal(id)).ok).toBe(true);
  });

  it("concurrent executions of one reserved conversion credit the destination once and post one settlement", async () => {
    const id = newId("org");
    await getDb().insert(schema.organizations).values({ id, name: "Conversion execution concurrency org" });
    const now = new Date("2026-12-18T13:00:00.000Z");
    const clock = () => now;
    const provider = new C.MockConversionProvider({ now: clock, ttlMs: 60_000 });
    await A.fundAssetAccount({ orgId: id, ownerKind: "agent", ownerId: "agent-a", assetId: "fiat:NGN", amount: "1500", ref: "fund" });
    const q = await C.requestQuote({ orgId: id, providerId: "mock", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000" }, { provider, now: clock });
    const conv = await C.authorizeConversion({ orgId: id, quoteId: q.quote.id, ref: "auth", owner: { ownerKind: "agent", ownerId: "agent-a" } }, { now: clock });
    await C.reserveConversion({ orgId: id, conversionId: conv.id }, { now: clock });
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => C.executeConversion({ orgId: id, conversionId: conv.id }, { provider, now: clock })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(6);
    const final = await C.readConversion({ orgId: id, conversionId: conv.id }, { provider, now: clock });
    expect(final.state).toBe("SETTLED");
    const dest = await A.assetBalanceOf({ orgId: id, ownerKind: "agent", ownerId: "agent-a", assetId: "stablecoin:USDC:solana" });
    expect(dest?.availableAtomic).toBe("995000");
    const settlements = await A.journalEntriesFor(id, { kind: "conversion" });
    expect(settlements).toHaveLength(1);
    expect(settlements[0]!.ref).toBe(`conversion:${conv.id}:settle`);
    expect((await A.reconcileAssetJournal(id)).ok).toBe(true);
  });
});
