/**
 * Multi-asset balance concurrency acceptance against a REAL Postgres server with several connections.
 * Opt-in like tests/concurrency.postgres.test.ts: needs REAL_DATABASE_URL and DB_POOL_MAX >= 2, and fails
 * (never silently skips) when a real multi-backend server is not present.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

const database = useTestEnv();
const enabled = Boolean(database && process.env.REAL_DATABASE_URL && Number(process.env.DB_POOL_MAX ?? 5) >= 2);
const d = enabled ? describe : describe.skip;

d("asset balance concurrency (real server, multiple connections)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { sql } = await import("drizzle-orm");
  const A = await import("../lib/accounting");
  const { newId } = await import("../lib/ids");
  const orgs: string[] = [];
  const org = async () => {
    const id = newId("org");
    await getDb().insert(schema.organizations).values({ id, name: "Asset concurrency org" });
    orgs.push(id);
    return id;
  };
  const bal = async (orgId: string, ownerId: string, assetId: string) => A.assetBalanceOf({ orgId, ownerKind: "agent", ownerId, assetId });

  beforeAll(async () => {
    const db = getDb();
    const versions = (await db.execute(sql`select version() as v`)) as unknown as Array<{ v: string }>;
    if (/pglite/i.test(String(versions[0]?.v ?? ""))) throw new Error("These tests need a real Postgres server, not PGlite.");
    const pids = new Set<number>();
    const rows = await Promise.all(Array.from({ length: 4 }, () => db.execute(sql`select pg_backend_pid() as pid`)));
    for (const r of rows as unknown as Array<Array<{ pid: number | string }>>) pids.add(Number(r[0]?.pid));
    if (pids.size < 2) throw new Error(`The pool handed every query the same backend (pids: ${[...pids].join(", ")}).`);
    if (Number(process.env.DB_POOL_MAX ?? 5) < 2) throw new Error("DB_POOL_MAX is 1: concurrency is not being exercised.");
  });

  it("concurrent debits of one asset never overdraw it, and the journal agrees with the balance", async () => {
    const o = await org();
    const assetId = "stablecoin:USDC:solana";
    const sender = "agent-sender", receivers = Array.from({ length: 10 }, (_, i) => `agent-receiver-${i}`);
    await A.provisionAssetAccount({ orgId: o, ownerKind: "agent", ownerId: sender, assetId });
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: sender, assetId, amount: "10", ref: "fund" });
    // 10 concurrent transfers of 3 USDC each out of a 10 USDC balance: at most 3 can succeed.
    const results = await Promise.allSettled(receivers.map((r, i) => A.transferAsset({
      orgId: o, from: { ownerKind: "agent", ownerId: sender }, to: { ownerKind: "agent", ownerId: r }, assetId, amount: "3", ref: `t-${i}`,
    })));
    const ok = results.filter((r) => r.status === "fulfilled");
    const failed = results.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(3);
    expect(failed).toHaveLength(7);
    for (const f of failed) expect(String((f as PromiseRejectedResult).reason?.message)).toMatch(/insufficient available/);
    const after = await bal(o, sender, assetId);
    expect(after?.availableAtomic).toBe("1000000"); // 10 - 3*3 = 1 USDC
    expect(after?.reservedAtomic).toBe("0");
    const received = await Promise.all(receivers.map((r) => bal(o, r, assetId)));
    expect(received.filter((b) => b?.availableAtomic === "3000000")).toHaveLength(3);
    expect(received.filter((b) => b?.availableAtomic === "0")).toHaveLength(7);
    const rec = await A.reconcileAssetJournal(o);
    expect(rec.ok).toBe(true);
    expect(rec.findings).toEqual([]);
  });

  it("the same funding reference eight times at once credits once and creates one journal entry", async () => {
    const o = await org();
    const assetId = "fiat:NGN";
    await A.provisionAssetAccount({ orgId: o, ownerKind: "agent", ownerId: "agent-a", assetId });
    const results = await Promise.all(Array.from({ length: 8 }, () => A.fundAssetAccount({
      orgId: o, ownerKind: "agent", ownerId: "agent-a", assetId, amount: "50000", ref: "same-funding",
    })));
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(results.filter((r) => r.duplicate)).toHaveLength(7);
    expect(new Set(results.map((r) => r.entry.id)).size).toBe(1);
    expect(await A.journalEntriesFor(o, { ref: "same-funding" })).toHaveLength(1);
    expect((await bal(o, "agent-a", assetId))?.availableAtomic).toBe("5000000");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("two different references cannot both reverse the same entry, and the loser gets a clean refusal", async () => {
    const o = await org();
    const assetId = "fiat:USD";
    const funded = await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: "agent-a", assetId, amount: "10", ref: "fund-for-reversal" });
    const results = await Promise.allSettled([
      A.reverseJournalEntry({ orgId: o, entryId: funded.entry.id, ref: "rev-a" }),
      A.reverseJournalEntry({ orgId: o, entryId: funded.entry.id, ref: "rev-b" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.reason?.message)).toMatch(/already reversed/);
    expect((await A.journalEntriesFor(o, { kind: "reversal" }))).toHaveLength(1);
    expect((await bal(o, "agent-a", assetId))?.availableAtomic).toBe("0");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("concurrent reservations cannot reserve more than the available balance", async () => {
    const o = await org();
    const assetId = "fiat:USD";
    await A.provisionAssetAccount({ orgId: o, ownerKind: "agent", ownerId: "agent-a", assetId });
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: "agent-a", assetId, amount: "10", ref: "fund" });
    const results = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => A.reserveAsset({
      orgId: o, ownerKind: "agent", ownerId: "agent-a", assetId, amount: "4", ref: `res-${i}`,
    })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((r) => r.status === "rejected" && /insufficient available/.test(String((r as PromiseRejectedResult).reason?.message)))).toHaveLength(2);
    const after = await bal(o, "agent-a", assetId);
    expect(after).toMatchObject({ availableAtomic: "200", reservedAtomic: "800" });
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });
});
