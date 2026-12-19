/**
 * Stage 3 vertical loop: live legacy USD account movements for bridged accounts are mirrored into the asset
 * journal in the same transaction, under deterministic references. Unbridged accounts are not mirrored and
 * are lifted once by the bridge. Proves one count per owner, no double count, and idempotent mirror entries.
 */
import { beforeEach, describe, expect, it } from "vitest";
import * as E from "../lib/envelope/core";
import { useTestEnv } from "./helpers";

const enabled = useTestEnv();
const d = enabled ? describe : describe.skip;

d("legacy USD live-flow mirroring (real PostgreSQL, simulated PayPal)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { and, eq, sql } = await import("drizzle-orm");
  const A = await import("../lib/accounting");
  const G = await import("../lib/gateway/service");
  const B = await import("../lib/gateway/bank");
  const K = await import("../lib/gateway/books");
  const { resetSimMemory } = await import("../lib/sim/store");
  const { newId } = await import("../lib/ids");

  const EXP = new Date(Date.now() + 3_600_000).toISOString();

  async function org(): Promise<string> {
    const id = newId("org");
    await getDb().insert(schema.organizations).values({ id, name: "Mirror test org" });
    return id;
  }

  beforeEach(async () => {
    resetSimMemory();
    G.forgetGatewayKey();
    K.forgetBalance();
    await getDb().execute(sql`truncate table legacy_usd_bridge, conversion_reviews, conversion_events, conversions, conversion_quotes, journal_postings, journal_entries, asset_balances, ledger_accounts, position_entries, rail_accounts, reconciliation_runs, audit_log, spends, blocks, roots, demo_keys, gateway_keys, emulator_state, rate_limits, accounts, ledger, transfers, cards, paypal_calls, paypal_events, principals, organizations restart identity cascade`);
  });

  async function seedLegacyIncome(orgId: string, agent: string, principal: string, amountMinor: number) {
    await getDb().insert(schema.ledger).values({
      agent, orgId, kind: "income", ref: `seed-${newId("sp")}`, deltaMinor: amountMinor, balanceAfterMinor: amountMinor,
      rail: "paypal", currency: "USD", memo: "legacy seed",
    });
    await getDb().update(schema.accounts).set({ balanceMinor: amountMinor }).where(eq(schema.accounts.agent, agent));
  }

  it("mirrors a live held-account capture and an internal transfer for a bridged agent, and does not mirror an unbridged receiver", async () => {
    const o = await org();
    const [ada, ops, bea, wr, wr2] = await Promise.all([1, 2, 3, 4, 5].map(() => E.generateKeyPair()));
    await G.openAccount(await E.signAccount(wr!, bea!, { label: "writer-agent", ownerName: "Bea", settleTo: "bea@example.com", mode: "hold" }), o);
    await G.openAccount(await E.signAccount(wr2!, bea!, { label: "writer-agent-2", ownerName: "Bea", settleTo: "bea@example.com", mode: "hold" }), o);
    await seedLegacyIncome(o, wr!.publicKey, bea!.publicKey, 5000);

    const first = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" });
    expect(first.posted).toHaveLength(1);
    expect(first.posted[0]).toMatchObject({ agent: wr!.publicKey, legacyAtomic: "5000" });

    // A live PayPal capture paid to the bridged agent's held account: legacy ledger + balance change, and the
    // same transaction posts the mirrored fiat:USD journal entry.
    const payee = E.accountPayee(wr!.publicKey);
    const chain = await E.seal(ada!, { publicKey: ops!.publicKey, label: "ops-agent" }, { currency: "USD", limit: 20000, perPayment: 10000, payees: [payee], purposes: ["writing"], notAfter: EXP, splits: 0 });
    await G.registerRoot({ chain, principalName: "Ada", title: "Mirror budget" });
    const paid = await G.spend(await E.signSpend(chain, ops!, { amount: 3000, payee, purpose: "writing", memo: "mirror capture" }));
    expect(paid.status).toBe("PAID");
    const paidId = paid.spend!.id;

    const incomeLedger = await getDb().query.ledger.findFirst({ where: and(eq(schema.ledger.agent, wr!.publicKey), eq(schema.ledger.kind, "income"), eq(schema.ledger.ref, paidId)) });
    expect(incomeLedger?.deltaMinor).toBe(3000);
    expect((await getDb().query.accounts.findFirst({ where: eq(schema.accounts.agent, wr!.publicKey) }))?.balanceMinor).toBe(8000);
    const incomeMirror = await getDb().query.journalEntries.findFirst({
      where: and(eq(schema.journalEntries.orgId, o), eq(schema.journalEntries.ref, A.legacyMirrorRef(incomeLedger!.id))),
    });
    expect(incomeMirror).toBeTruthy();
    expect(incomeMirror!.metadata).toMatchObject({ mirror: "legacy-usd-mirror-v1", agent: wr!.publicKey, legacyKind: "income", legacyRef: paidId, deltaMinor: 3000 });
    let bal = await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: wr!.publicKey, assetId: "fiat:USD" });
    expect(bal?.availableAtomic).toBe("8000");

    // Preview: legacy is 8000 (opening 5000 + mirrored 3000) and asset journal is 8000: bridge stays valid.
    let preview = await A.previewLegacyUsdBridge(o);
    expect(preview.rows.find((r) => r.agent === wr!.publicKey)).toMatchObject({ status: "bridged", legacyAtomic: "8000", assetAtomic: "8000", bridged: true, openingEntryId: first.posted[0]!.entryId });

    // A transfer from the bridged agent to an unbridged agent: the sender's ledger row is mirrored (debit 500),
    // the receiver's ledger row is not mirrored because that account is not bridged yet.
    const moved = await B.transfer(await E.signTransfer(wr!, { amount: 500, payee: E.accountPayee(wr2!.publicKey), purpose: "writing", memo: "book transfer" }));
    expect(moved.status).toBe("BOOKED");
    expect(moved.transfer).toMatchObject({ status: "BOOKED", amountMinor: 500 });
    const outLedger = await getDb().query.ledger.findFirst({ where: and(eq(schema.ledger.agent, wr!.publicKey), eq(schema.ledger.kind, "transfer_out"), eq(schema.ledger.ref, moved.transfer!.id)) });
    const inLedger = await getDb().query.ledger.findFirst({ where: and(eq(schema.ledger.agent, wr2!.publicKey), eq(schema.ledger.kind, "transfer_in"), eq(schema.ledger.ref, moved.transfer!.id)) });
    expect(outLedger?.deltaMinor).toBe(-500);
    expect(inLedger?.deltaMinor).toBe(500);
    expect(await getDb().query.journalEntries.findFirst({ where: and(eq(schema.journalEntries.orgId, o), eq(schema.journalEntries.ref, A.legacyMirrorRef(outLedger!.id))) })).toBeTruthy();
    expect(await getDb().query.journalEntries.findFirst({ where: and(eq(schema.journalEntries.orgId, o), eq(schema.journalEntries.ref, A.legacyMirrorRef(inLedger!.id))) })).toBeUndefined();

    bal = await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: wr!.publicKey, assetId: "fiat:USD" });
    expect(bal?.availableAtomic).toBe("7500");
    expect((await getDb().query.accounts.findFirst({ where: eq(schema.accounts.agent, wr!.publicKey) }))?.balanceMinor).toBe(7500);
    expect((await getDb().query.accounts.findFirst({ where: eq(schema.accounts.agent, wr2!.publicKey) }))?.balanceMinor).toBe(500);

    // Unbridged receiver: bridge preview shows it needs the opening, and the bridge posts exactly 500 for it.
    preview = await A.previewLegacyUsdBridge(o);
    expect(preview.rows.find((r) => r.agent === wr!.publicKey)).toMatchObject({ status: "bridged", legacyAtomic: "7500", assetAtomic: "7500" });
    expect(preview.rows.find((r) => r.agent === wr2!.publicKey)).toMatchObject({ status: "opening_needed", legacyAtomic: "500", assetAtomic: "0", deltaAtomic: "500" });
    const second = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-2" });
    expect(second.posted).toEqual([expect.objectContaining({ agent: wr2!.publicKey, legacyAtomic: "500" })]);
    expect(second.alreadyBridged).toHaveLength(2);

    // One count per owner: both are bridged, each counted from the asset journal only, total 8000.
    const rec = await A.unifiedReconciliation(o);
    expect(rec.doubleCount).toMatchObject({
      bridgedAgents: [wr!.publicKey, wr2!.publicKey].sort(), legacyCountedAgents: [], legacyCountedMinor: "0",
      bridgedCountedAtomic: "8000", assetJournalCountedAtomic: "8000", authoritativeUsdAtomic: "8000", naiveBothBooksAtomic: "16000", doubleCounted: false,
    });
    expect(rec.findings.map((f) => f.code)).not.toContain("legacy_bridged_balance_changed");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);

    // Re-running the bridge changes nothing.
    const third = await A.postLegacyUsdBridge({ orgId: o, actor: "operator-3" });
    expect(third.duplicate).toBe(true);
    expect(third.posted).toEqual([]);
    expect(await getDb().query.journalEntries.findFirst({ where: and(eq(schema.journalEntries.orgId, o), eq(schema.journalEntries.ref, A.legacyMirrorRef(incomeLedger!.id))) }))
      .toEqual(incomeMirror);
  });

  it("refuses a legacy change that has no journal mirror and does not post a second opening", async () => {
    const o = await org();
    const [bea, wr] = await Promise.all([E.generateKeyPair(), E.generateKeyPair()]);
    await G.openAccount(await E.signAccount(wr!, bea!, { label: "unmirrored-agent", ownerName: "Bea", settleTo: "bea@example.com", mode: "hold" }), o);
    await seedLegacyIncome(o, wr!.publicKey, bea!.publicKey, 1000);
    await A.postLegacyUsdBridge({ orgId: o, actor: "operator-1" });

    // A direct legacy balance change with no mirrored journal entry is a bridge conflict.
    await getDb().update(schema.accounts).set({ balanceMinor: 1200 }).where(eq(schema.accounts.agent, wr!.publicKey));
    await getDb().insert(schema.ledger).values({
      agent: wr!.publicKey, orgId: o, kind: "income", ref: "unmirrored", deltaMinor: 200, balanceAfterMinor: 1200, rail: "paypal", currency: "USD",
    });
    const preview = await A.previewLegacyUsdBridge(o);
    expect(preview.rows[0]).toMatchObject({ status: "bridged_changed", legacyAtomic: "1200", assetAtomic: "1000" });
    await expect(A.postLegacyUsdBridge({ orgId: o, actor: "operator-2" })).rejects.toThrow(/changed since|second opening/i);
    const entries = await getDb().select().from(schema.journalEntries).where(and(eq(schema.journalEntries.orgId, o), eq(schema.journalEntries.ref, `legacy-usd-opening:${wr!.publicKey}`)));
    expect(entries).toHaveLength(1);
  });
});
