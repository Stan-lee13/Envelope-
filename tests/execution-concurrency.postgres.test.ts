/**
 * Execution concurrency acceptance against a REAL Postgres server with several connections.
 *
 * Proves two properties that a single serialized connection cannot show:
 *   1. two agents racing for the same ancestor's remaining budget cannot both be authorized;
 *   2. two callers racing to execute the same single-use permit cannot both execute it.
 *
 * Opt-in like the other real-server suites: requires TEST_DATABASE_URL and REAL_DATABASE_URL,
 * and a pool with more than one connection (DB_POOL_MAX >= 2).
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";
import * as E from "../lib/envelope/core";

const database = useTestEnv();
const optedIn = Boolean(process.env.REAL_DATABASE_URL);
const enabled = Boolean(database && optedIn);
const d = enabled ? describe : describe.skip;

d("execution concurrency (real Postgres, multiple connections)", async () => {
  const { getDb } = await import("../lib/db");
  const { sql } = await import("drizzle-orm");
  const X = await import("../lib/execution/engine");
  const A = await import("../lib/execution/authority");
  const I = await import("../lib/execution/intent");
  const { localExecutionAdapter } = await import("../lib/execution/local-adapter");
  const G = await import("../lib/gateway/service");

  const EXP = new Date(Date.now() + 3600_000).toISOString();
  const RES = { kind: "resource" as const, unit: "api_calls" };
  const caps = (over: Partial<import("../lib/execution/types").ExecutionCaps> = {}) => ({
    resource: RES, limit: "500", perAction: "300", actions: ["execute.api_call"] as string[],
    counterparties: ["api:model.example"] as string[], purposes: ["research"] as string[], notAfter: EXP, splits: 2, ...over,
  });
  const input = (amount: string) => ({
    resource: RES, action: "execute.api_call", counterparty: { type: "api", id: "model.example" },
    maxAmount: amount, purpose: "research", scope: "research", requiredCapability: "execute.api_call",
  });

  beforeAll(async () => {
    const rows = (await getDb().execute(sql`select version() as v`)) as unknown as Array<{ v: string }>;
    if (/pglite/i.test(String(rows[0]?.v ?? ""))) throw new Error("These tests need a real Postgres server, not PGlite.");
    const pids = new Set<number>();
    const got = await Promise.all(Array.from({ length: 4 }, () => getDb().execute(sql`select pg_backend_pid() as pid`).catch(() => [])));
    for (const r of got as unknown as Array<Array<{ pid: number | string }>>) pids.add(Number(r[0]?.pid));
    if (pids.size < 2) throw new Error(`The pool handed every query the same backend (pids: ${[...pids].join(", ")}).`);
    if (Number(process.env.DB_POOL_MAX ?? 5) < 2) throw new Error("DB_POOL_MAX is 1: concurrency is not being exercised.");
  });

  beforeEach(async () => {
    localExecutionAdapter().reset();
    G.forgetGatewayKey();
    await getDb().execute(sql`truncate table execution_attempts, execution_intents, execution_authorities, audit_log, gateway_keys restart identity cascade`);
  });

  it("two agents racing for the last of a shared parent budget: exactly one is authorized", async () => {
    const [ada, ops, a, b] = await Promise.all([1, 2, 3, 4].map(() => E.generateKeyPair()));
    const root = await A.sealAuthority(ada!, { publicKey: ops!.publicKey, label: "ops-agent" }, caps({ limit: "400", perAction: "300", splits: 2 }));
    await X.registerAuthority(root);
    const chainA = await A.splitAuthority(root, ops!, { publicKey: a!.publicKey, label: "agent-a" }, caps({ limit: "300", perAction: "300", splits: 0 }));
    const chainB = await A.splitAuthority(root, ops!, { publicKey: b!.publicKey, label: "agent-b" }, caps({ limit: "300", perAction: "300", splits: 0 }));
    await X.announceAuthority(chainA);
    await X.announceAuthority(chainB);
    const intentA = await I.createSignedIntent(chainA, a!, input("300"));
    const intentB = await I.createSignedIntent(chainB, b!, input("300"));
    const results = await Promise.all([X.submitIntent(intentA), X.submitIntent(intentB)]);
    const issued = results.filter((r) => r.status === "PERMIT_ISSUED");
    const denied = results.filter((r) => r.status === "DENIED");
    expect(issued).toHaveLength(1);
    expect(denied).toHaveLength(1);
    expect(denied[0]!.reasons.map((x) => x.code)).toContain("OVER_ANCESTOR_LIMIT");
    const rows = (await getDb().execute(sql`select reserved_units from execution_authorities where id = ${root[0]!.body.id}`)) as unknown as Array<{ reserved_units: string }>;
    expect(rows[0]!.reserved_units).toBe("300");
  });

  it("two callers racing to execute one permit: exactly one executes, the budget is debited once", async () => {
    const [ada, ops, worker] = await Promise.all([1, 2, 3].map(() => E.generateKeyPair()));
    const root = await A.sealAuthority(ada!, { publicKey: ops!.publicKey, label: "ops-agent" }, caps({ limit: "500", perAction: "300", splits: 1 }));
    await X.registerAuthority(root);
    const chain = await A.splitAuthority(root, ops!, { publicKey: worker!.publicKey, label: "research-agent" }, caps({ limit: "300", perAction: "300", splits: 0 }));
    await X.announceAuthority(chain);
    const res = await X.submitIntent(await I.createSignedIntent(chain, worker!, input("250")));
    expect(res.status).toBe("PERMIT_ISSUED");
    const results = await Promise.all([X.executePermit(res.permit!), X.executePermit(res.permit!)]);
    const executed = results.filter((r) => r.ok && r.status === "EXECUTED");
    expect(executed).toHaveLength(1);
    const refused = results.filter((r) => !r.ok);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.reasons.map((x) => x.code)).toContain("PERMIT_ALREADY_CONSUMED");
    const rows = (await getDb().execute(sql`select reserved_units, spent_units from execution_authorities where id = ${root[0]!.body.id}`)) as unknown as Array<{ reserved_units: string; spent_units: string }>;
    expect(rows[0]).toMatchObject({ reserved_units: "0", spent_units: "250" });
  });
});
