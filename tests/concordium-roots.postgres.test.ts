/**
 * Direct-wallet root registration: feature flag, session/org resolution, chain verification, duplicate and
 * cross-organization handling under real PostgreSQL.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useTestEnv } from "./helpers";

const database = useTestEnv();
const enabled = Boolean(database && process.env.REAL_DATABASE_URL);
const d = enabled ? describe : describe.skip;

d("concordium direct-wallet roots (real Postgres)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { sql, eq } = await import("drizzle-orm");
  const E = await import("../lib/envelope/core");
  const { handlers } = await import("../lib/api/handlers");

  const RECIPIENT = "4recipienttestnet00000000000000000000";

  beforeAll(async () => {
    const db = getDb();
    const versions = (await db.execute(sql`select version() as v`)) as unknown as Array<{ v: string }>;
    if (/pglite/i.test(String(versions[0]?.v ?? ""))) throw new Error("Needs real Postgres.");
  });

  beforeEach(async () => {
    await getDb().execute(sql`truncate table concordium_payments, journal_postings, journal_entries, asset_balances, ledger_accounts, organizations, roots, blocks restart identity cascade`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function chain() {
    const principal = await E.generateKeyPair();
    const agent = await E.generateKeyPair();
    const sealed = await E.seal(principal, { publicKey: agent.publicKey, label: "Buyer" }, {
      currency: "CCD", limit: 1_000_000, perPayment: 500_000, payees: [`ccd:${RECIPIENT}`], purposes: ["data"],
      notAfter: new Date(Date.now() + 3600_000).toISOString(), splits: 0,
    });
    return sealed;
  }

  async function org(id: string) {
    await getDb().insert(schema.organizations).values({ id, name: "Org " + id }).onConflictDoNothing();
    return { orgId: id, userId: "usr_test", role: "owner" } as never;
  }

  const call = (body: unknown, scope: unknown) => handlers["POST /api/concordium/roots"]!({ params: {}, body, scope: scope as never });

  it("refuses registration when the feature flag is disabled", async () => {
    vi.stubEnv("ENVELOPE_CONCORDIUM_DIRECT_WALLET_ROOTS", "");
    const c = await chain();
    const scope = await org("org_root_off");
    const res = await call({ chain: c }, scope);
    expect(res.status).toBe(403);
    const rows = await getDb().select().from(schema.roots);
    expect(rows).toHaveLength(0);
  });

  it("registers a verified root for the session's organization when enabled, ignoring any body org", async () => {
    vi.stubEnv("ENVELOPE_CONCORDIUM_DIRECT_WALLET_ROOTS", "1");
    const c = await chain();
    const scope = await org("org_root_on");
    const res = await call({ chain: c, orgId: "org_attacker" }, scope);
    expect(res.status).toBe(201);
    const body = res.body as { root: { id: string; orgId: string; fundingMode: string; principal: string }; duplicate: boolean };
    expect(body.duplicate).toBe(false);
    expect(body.root.orgId).toBe("org_root_on");
    expect(body.root.fundingMode).toBe("direct-wallet");
    expect(body.root.id).toBe(c[0]!.body.id);
  });

  it("requires a session and refuses an invalid signed chain", async () => {
    vi.stubEnv("ENVELOPE_CONCORDIUM_DIRECT_WALLET_ROOTS", "1");
    const c = await chain();
    const noSession = await call({ chain: c }, null);
    expect(noSession.status).toBe(401);
    const tampered = JSON.parse(JSON.stringify(c));
    tampered[0].body.caps.limit = 999_999_999;
    const scope = await org("org_root_bad");
    const res = await call({ chain: tampered }, scope);
    expect(res.status).toBe(403);
    const rows = await getDb().select().from(schema.roots);
    expect(rows).toHaveLength(0);
  });

  it("treats the same org and identical signed content as an idempotent duplicate", async () => {
    vi.stubEnv("ENVELOPE_CONCORDIUM_DIRECT_WALLET_ROOTS", "1");
    const c = await chain();
    const scope = await org("org_root_dup");
    const first = await call({ chain: c }, scope);
    expect(first.status).toBe(201);
    const second = await call({ chain: c }, scope);
    expect(second.status).toBe(200);
    expect((second.body as { duplicate: boolean }).duplicate).toBe(true);
    expect((second.body as { root: { id: string } }).root.id).toBe(c[0]!.body.id);
    const rows = await getDb().select().from(schema.roots);
    expect(rows).toHaveLength(1);
  });

  it("refuses a cross-organization duplicate without disclosing the existing record", async () => {
    vi.stubEnv("ENVELOPE_CONCORDIUM_DIRECT_WALLET_ROOTS", "1");
    const c = await chain();
    const scopeA = await org("org_root_a");
    const scopeB = await org("org_root_b");
    expect((await call({ chain: c }, scopeA)).status).toBe(201);
    const res = await call({ chain: c }, scopeB);
    expect(res.status).toBe(409);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(c[0]!.body.issuer);
    expect(text).not.toContain("org_root_a");
    expect(text).not.toContain(c[0]!.body.holder);
    const rows = await getDb().select().from(schema.roots);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.orgId).toBe("org_root_a");
  });

  it("refuses the same root id when the stored signed content differs", async () => {
    vi.stubEnv("ENVELOPE_CONCORDIUM_DIRECT_WALLET_ROOTS", "1");
    const c = await chain();
    const scope = await org("org_root_mismatch");
    expect((await call({ chain: c }, scope)).status).toBe(201);
    const rootId = c[0]!.body.id;
    await getDb().update(schema.blocks).set({ hash: "a-different-canonical-hash" }).where(eq(schema.blocks.id, rootId));
    const res = await call({ chain: c }, scope);
    expect(res.status).toBe(409);
    expect((res.body as { code: string }).code).toBe("ROOT_CONFLICT");
  });

  it("handles concurrent duplicate registration without a second root or a server error", async () => {
    vi.stubEnv("ENVELOPE_CONCORDIUM_DIRECT_WALLET_ROOTS", "1");
    const c = await chain();
    const scope = await org("org_root_race");
    const [a, b] = await Promise.all([call({ chain: c }, scope), call({ chain: c }, scope)]);
    const statuses = [a.status, b.status].sort((x, y) => Number(x) - Number(y));
    expect(statuses).toEqual([200, 201]);
    const rows = await getDb().select().from(schema.roots);
    expect(rows).toHaveLength(1);
  });
});
