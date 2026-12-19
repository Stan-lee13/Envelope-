/**
 * Migrations 0023 (legacy_usd_bridge) and 0024 (conversion authority evidence) against real PostgreSQL.
 *
 * Proves the schema artifacts exist after the full migration run, that the bridge unique/check/FK constraints
 * cannot be bypassed by direct SQL, that RLS is enabled with a tenant read policy on the new table, and that
 * the 0024 authority columns are nullable for existing/human-authorized conversions and persist when set.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

const enabled = useTestEnv();
const d = enabled ? describe : describe.skip;

d("migrations 0023 and 0024 (real PostgreSQL)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { sql } = await import("drizzle-orm");
  const A = await import("../lib/accounting");
  const C = await import("../lib/conversion");
  const { newId } = await import("../lib/ids");

  async function reset() {
    await getDb().execute(sql`truncate table legacy_usd_bridge, conversion_reviews, conversion_events, conversions, conversion_quotes, journal_postings, journal_entries, asset_balances, ledger_accounts, ledger, accounts, organizations restart identity cascade`);
  }
  async function org(): Promise<string> {
    const id = newId("org");
    await getDb().insert(schema.organizations).values({ id, name: "Migration test org" });
    return id;
  }
  /** Run one raw SQL insert expected to fail; return the PostgreSQL constraint name and code. */
  async function pgFailure(q: Promise<unknown>): Promise<{ code: string | null; constraint: string | null; message: string }> {
    try {
      await q;
      throw new Error("Expected the insert to fail, but it succeeded.");
    } catch (e) {
      const err = e as { message?: string; cause?: { code?: string; constraint_name?: string; message?: string } };
      return { code: err.cause?.code ?? null, constraint: err.cause?.constraint_name ?? null, message: `${err.message ?? ""} ${err.cause?.message ?? ""}` };
    }
  }

  beforeEach(reset);

  it("0023 created legacy_usd_bridge with unique constraints, positive check, composite FK and RLS policy", async () => {
    const cols = (await getDb().execute(sql`
      select column_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'legacy_usd_bridge' order by ordinal_position
    `)) as unknown as Array<{ column_name: string; data_type: string; is_nullable: string }>;
    expect(cols.map((c) => c.column_name)).toEqual([
      "id", "org_id", "agent", "asset_id", "legacy_atomic", "opening_entry_id", "opening_ref", "bridged_by", "bridged_at",
    ]);
    expect(cols.find((c) => c.column_name === "legacy_atomic")?.data_type).toBe("numeric");
    expect(cols.find((c) => c.column_name === "opening_entry_id")?.data_type).toBe("bigint");

    const indexes = (await getDb().execute(sql`
      select indexname, indexdef from pg_indexes where schemaname = 'public' and tablename = 'legacy_usd_bridge'
    `)) as unknown as Array<{ indexname: string; indexdef: string }>;
    const byName = Object.fromEntries(indexes.map((i) => [i.indexname, i.indexdef]));
    expect(byName["legacy_usd_bridge_org_agent"]).toMatch(/UNIQUE INDEX.*\(org_id, agent\)/);
    expect(byName["legacy_usd_bridge_org_ref"]).toMatch(/UNIQUE INDEX.*\(org_id, opening_ref\)/);
    expect(byName["legacy_usd_bridge_opening_entry"]).toMatch(/UNIQUE INDEX.*\(opening_entry_id\)/);

    const checks = (await getDb().execute(sql`
      select conname, pg_get_constraintdef(oid) as def from pg_constraint
      where conrelid = 'public.legacy_usd_bridge'::regclass order by conname
    `)) as unknown as Array<{ conname: string; def: string }>;
    const check = checks.find((c) => c.conname === "legacy_usd_bridge_positive");
    expect(check?.def).toMatch(/CHECK.*legacy_atomic/i);
    const fk = checks.find((c) => c.conname === "legacy_usd_bridge_entry_org_fk");
    expect(fk?.def).toMatch(/FOREIGN KEY \(opening_entry_id, org_id\) REFERENCES journal_entries\(id, org_id\)/);

    const rls = (await getDb().execute(sql`
      select relrowsecurity from pg_class where oid = 'public.legacy_usd_bridge'::regclass
    `)) as unknown as Array<{ relrowsecurity: boolean }>;
    expect(rls[0]?.relrowsecurity).toBe(true);
    const policies = (await getDb().execute(sql`
      select polname, pg_get_expr(polqual, polrelid) as qual from pg_policy where polrelid = 'public.legacy_usd_bridge'::regclass
    `)) as unknown as Array<{ polname: string; qual: string }>;
    expect(policies.map((p) => p.polname)).toContain("legacy_usd_bridge_tenant_read");
    expect(policies.find((p) => p.polname === "legacy_usd_bridge_tenant_read")?.qual).toMatch(/envelope\.org_id/);
  });

  it("0023 constraints refuse a second bridge row, a duplicate opening entry, a negative amount and a foreign organization entry", async () => {
    const o = await org();
    const o2 = await org();
    const agent = "agent-mig-1";
    await getDb().insert(schema.accounts).values({
      agent, orgId: o, account: "ACCT-MIG-1", label: "Migration agent", owner: "principal-mig-1", ownerName: "Ada",
      settleTo: "ada@example.com", signed: { request: {} } as never, mode: "hold", balanceMinor: 250,
    });
    const res = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" });
    const entryId = res.posted[0]!.entryId;

    // Same organization + agent: unique violation.
    const dupAgent = await pgFailure(getDb().execute(sql`
      insert into legacy_usd_bridge (org_id, agent, asset_id, legacy_atomic, opening_entry_id, opening_ref, bridged_by)
      values (${o}, ${agent}, 'fiat:USD', 250, ${entryId}, 'legacy-usd-opening:other', 'operator-2')
    `));
    expect(dupAgent.code).toBe("23505");
    expect(dupAgent.constraint).toBe("legacy_usd_bridge_org_agent");

    // Same opening journal entry: unique violation.
    const dupEntry = await pgFailure(getDb().execute(sql`
      insert into legacy_usd_bridge (org_id, agent, asset_id, legacy_atomic, opening_entry_id, opening_ref, bridged_by)
      values (${o}, 'agent-other', 'fiat:USD', 250, ${entryId}, 'legacy-usd-opening:other', 'operator-2')
    `));
    expect(dupEntry.code).toBe("23505");
    expect(dupEntry.constraint).toBe("legacy_usd_bridge_opening_entry");

    // Same opening reference without the same agent: unique violation on the deterministic reference.
    const openingRef = `legacy-usd-opening:${agent}`;
    const dupRef = await pgFailure(getDb().execute(sql`
      insert into legacy_usd_bridge (org_id, agent, asset_id, legacy_atomic, opening_entry_id, opening_ref, bridged_by)
      values (${o}, 'agent-other-ref', 'fiat:USD', 250, ${entryId + 100}, ${openingRef}, 'operator-2')
    `));
    expect(dupRef.code).toBe("23505");
    expect(dupRef.constraint).toBe("legacy_usd_bridge_org_ref");

    // Negative amount: check violation, even before unique checks if other keys are unique.
    const negative = await pgFailure(getDb().execute(sql`
      insert into legacy_usd_bridge (org_id, agent, asset_id, legacy_atomic, opening_entry_id, opening_ref, bridged_by)
      values (${o}, 'agent-negative', 'fiat:USD', -1, ${entryId + 1}, 'legacy-usd-opening:negative', 'operator-2')
    `));
    expect(negative.code).toBe("23514");
    expect(negative.constraint).toBe("legacy_usd_bridge_positive");

    // Opening entry from another organization: composite FK violation. Make a real journal entry in o2 that
    // is not itself the target of any bridge row, so the foreign key is the constraint that fires.
    const foreignFunding = await A.fundAssetAccount({ orgId: o2, ownerKind: "agent", ownerId: "agent-mig-2", assetId: "fiat:USD", amount: "1", ref: "foreign-funding" });
    const foreignEntryId = foreignFunding.entry.id;
    const crossOrg = await pgFailure(getDb().execute(sql`
      insert into legacy_usd_bridge (org_id, agent, asset_id, legacy_atomic, opening_entry_id, opening_ref, bridged_by)
      values (${o}, 'agent-cross-org', 'fiat:USD', 100, ${foreignEntryId}, 'legacy-usd-opening:cross', 'operator-2')
    `));
    expect(crossOrg.code).toBe("23503");
    expect(crossOrg.constraint).toBe("legacy_usd_bridge_entry_org_fk");

    // Exactly one bridge row and one opening entry exist for the first organization.
    const rows = await getDb().select().from(schema.legacyUsdBridge).where(sql`org_id = ${o}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.openingEntryId).toBe(entryId);
  });

  it("0024 added nullable conversion authority columns and persists the verified chain evidence", async () => {
    const cols = (await getDb().execute(sql`
      select column_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'conversions'
        and column_name in ('authority_root_id','authority_block_ids','authority_leaf_key','authority_chain')
      order by column_name
    `)) as unknown as Array<{ column_name: string; data_type: string; is_nullable: string }>;
    expect(cols).toEqual([
      { column_name: "authority_block_ids", data_type: "jsonb", is_nullable: "YES" },
      { column_name: "authority_chain", data_type: "jsonb", is_nullable: "YES" },
      { column_name: "authority_leaf_key", data_type: "text", is_nullable: "YES" },
      { column_name: "authority_root_id", data_type: "text", is_nullable: "YES" },
    ]);
    const idx = (await getDb().execute(sql`
      select indexdef from pg_indexes where schemaname = 'public' and tablename = 'conversions' and indexname = 'conversions_org_authority'
    `)) as unknown as Array<{ indexdef: string }>;
    expect(idx[0]?.indexdef).toMatch(/\(org_id, authority_root_id\)/);

    // A normal human-authorized conversion keeps the new columns null (existing behavior unchanged).
    const o = await org();
    const p = new C.MockConversionProvider({ now: () => new Date("2026-12-19T12:00:00.000Z"), ttlMs: 600_000 });
    const now = new Date("2026-12-19T12:00:00.000Z");
    const q = await C.requestQuote({ orgId: o, providerId: "mock", fromAssetId: "fiat:USD", toAssetId: "stablecoin:USDC:base", fromAmountAtomic: "100000" }, { provider: p, now: () => now });
    const auth = await C.authorizeConversion({
      orgId: o, quoteId: q.quote.id, ref: "human-ref", owner: { ownerKind: "organization", ownerId: o },
    }, { provider: p, now: () => now });
    expect(auth.authorityRootId).toBeNull();
    expect(auth.authorityBlockIds).toBeNull();
    expect(auth.authorityLeafKey).toBeNull();
    expect(auth.authorityChain).toBeNull();

    // Direct SQL can persist the evidence fields and read them back as JSON.
    const [updated] = await getDb().update(schema.conversions).set({
      authorityRootId: "auth_root", authorityBlockIds: ["auth_root", "child_1"], authorityLeafKey: "leaf_key",
      authorityChain: [{ id: "auth_root", issuer: "principal_key" }, { id: "child_1", issuer: "leaf_key" }],
    }).where(sql`id = ${auth.id}`).returning();
    expect(updated!.authorityRootId).toBe("auth_root");
    expect(updated!.authorityBlockIds).toEqual(["auth_root", "child_1"]);
    expect(updated!.authorityLeafKey).toBe("leaf_key");
    expect(updated!.authorityChain?.[0]).toMatchObject({ id: "auth_root", issuer: "principal_key" });
  });
});
