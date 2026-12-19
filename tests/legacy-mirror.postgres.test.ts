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
  const P = await import("../lib/gateway/proof");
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

  /** A held account for a writer agent in an organization, funded through live simulated PayPal captures. */
  async function world() {
    const o = await org();
    const [ada, ops, bea, wr, lo, lx] = await Promise.all([1, 2, 3, 4, 5, 6].map(() => E.generateKeyPair()));
    await G.openAccount(await E.signAccount(wr!, bea!, { label: "writer-agent", ownerName: "Bea", settleTo: "bea@example.com", mode: "hold" }), o);
    const payee = E.accountPayee(wr!.publicKey);
    const chain = await E.seal(ada!, { publicKey: ops!.publicKey, label: "ops-agent" }, { currency: "USD", limit: 50000, perPayment: 25000, payees: [payee], purposes: ["writing"], notAfter: EXP, splits: 0 });
    const root = await G.registerRoot({ chain, principalName: "Ada", title: "Mirror budget", orgId: o });
    const earn = async (amountMinor: number) => {
      const r = await G.spend(await E.signSpend(chain, ops!, { amount: amountMinor, payee, purpose: "writing", memo: "mirror test" }));
      expect(r.status).toBe("PAID");
      return r.spend!.id;
    };
    return { o, rootId: root.id, ada: ada!, ops: ops!, bea: bea!, wr: wr!, lo: lo!, lx: lx!, payee, chain, earn };
  }

  const mirrorEntry = (orgId: string, ledgerId: number) => getDb().query.journalEntries.findFirst({
    where: and(eq(schema.journalEntries.orgId, orgId), eq(schema.journalEntries.ref, A.legacyMirrorRef(ledgerId))),
  });

  const ledgerRow = (agent: string, kind: string, ref: string) => getDb().query.ledger.findFirst({
    where: and(eq(schema.ledger.agent, agent), sql`${schema.ledger.kind} = ${kind}`, eq(schema.ledger.ref, ref)),
  });

  async function expectBalanced(entryId: number | undefined) {
    expect(entryId).toBeTruthy();
    const lines = await getDb().select().from(schema.journalPostings).where(eq(schema.journalPostings.entryId, entryId!));
    expect(lines.length).toBeGreaterThanOrEqual(1);
    const sums = new Map<string, bigint>();
    for (const l of lines) sums.set(l.assetId, (sums.get(l.assetId) ?? 0n) + BigInt(String(l.atomic)));
    for (const [assetId, sum] of sums) expect(sum, assetId).toBe(0n);
  }

  const assetAvailable = async (orgId: string, agent: string) =>
    (await A.assetBalanceOf({ orgId, ownerKind: "agent", ownerId: agent, assetId: "fiat:USD" }))?.availableAtomic ?? "0";
  const legacyBalance = async (agent: string) =>
    (await getDb().query.accounts.findFirst({ where: eq(schema.accounts.agent, agent) }))?.balanceMinor ?? 0;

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

  it("mirrors a payout and a refused-payout reversal once, keeps each entry balanced and the bridge valid", async () => {
    const w = await world();
    await w.earn(5000);
    const bridged = await A.postLegacyUsdBridge({ orgId: w.o, actor: "operator-1" });
    expect(bridged.posted).toEqual([expect.objectContaining({ agent: w.wr.publicKey, legacyAtomic: "5000" })]);
    const proofSpend = await w.earn(500);

    // Payout (withdrawal) out of the bridged balance: one legacy debit and one balanced mirrored journal entry.
    const payoutSigned = await E.signTransfer(w.wr, { kind: "withdraw", amount: 1000 });
    const payout = await B.transfer(payoutSigned);
    expect(payout).toMatchObject({ status: "PAID", balanceMinor: 4500 });
    const payoutLedger = await ledgerRow(w.wr.publicKey, "withdrawal", payout.transfer!.id);
    expect(payoutLedger?.deltaMinor).toBe(-1000);
    const payoutMirror = await mirrorEntry(w.o, payoutLedger!.id);
    expect(payoutMirror).toMatchObject({ kind: "payout", metadata: expect.objectContaining({ mirror: "legacy-usd-mirror-v1", agent: w.wr.publicKey, legacyKind: "withdrawal", deltaMinor: -1000 }) });
    await expectBalanced(payoutMirror!.id);
    expect(await legacyBalance(w.wr.publicKey)).toBe(4500);
    expect(await assetAvailable(w.o, w.wr.publicKey)).toBe("4500");

    // Repeating the same signed payout changes nothing: one ledger row, one mirror entry.
    const payoutAgain = await B.transfer(payoutSigned);
    expect(payoutAgain).toMatchObject({ status: "PAID", duplicate: true, balanceMinor: 4500 });
    expect((await getDb().select().from(schema.ledger).where(and(eq(schema.ledger.agent, w.wr.publicKey), eq(schema.ledger.kind, "withdrawal"), eq(schema.ledger.ref, payout.transfer!.id))))).toHaveLength(1);
    expect((await getDb().select().from(schema.journalEntries).where(and(eq(schema.journalEntries.orgId, w.o), eq(schema.journalEntries.ref, A.legacyMirrorRef(payoutLedger!.id)))))).toHaveLength(1);
    expect(await assetAvailable(w.o, w.wr.publicKey)).toBe("4500");

    // A payout the rail refuses is debited and then reversed: both rows are mirrored, the balance is restored.
    const refusedSigned = await E.signTransfer(w.wr, { amount: 700, payee: "refused@example.com", purpose: "writing" });
    const refused = await B.transfer(refusedSigned);
    expect(refused.status).toBe("FAILED");
    expect(refused.reasons.map((r) => r.code)).toEqual(["PAYPAL_PAYOUT_FAILED"]);
    expect(refused.balanceMinor).toBe(4500);
    const outLedger = await ledgerRow(w.wr.publicKey, "payout", refused.transfer!.id);
    const revLedger = await ledgerRow(w.wr.publicKey, "reversal", refused.transfer!.id);
    expect(outLedger?.deltaMinor).toBe(-700);
    expect(revLedger?.deltaMinor).toBe(700);
    const outMirror = await mirrorEntry(w.o, outLedger!.id);
    const revMirror = await mirrorEntry(w.o, revLedger!.id);
    expect(outMirror).toMatchObject({ kind: "payout", metadata: expect.objectContaining({ legacyKind: "payout", deltaMinor: -700 }) });
    expect(revMirror).toMatchObject({ kind: "funding", metadata: expect.objectContaining({ legacyKind: "reversal", deltaMinor: 700 }) });
    await expectBalanced(outMirror!.id);
    await expectBalanced(revMirror!.id);
    expect(await legacyBalance(w.wr.publicKey)).toBe(4500);
    expect(await assetAvailable(w.o, w.wr.publicKey)).toBe("4500");

    // Repeating the refused request creates no new ledger row and no new mirror entry.
    const refusedAgain = await B.transfer(refusedSigned);
    expect(refusedAgain.status).toBe("FAILED");
    expect(refusedAgain.balanceMinor).toBe(4500);
    expect(await getDb().select().from(schema.ledger).where(and(eq(schema.ledger.agent, w.wr.publicKey), eq(schema.ledger.kind, "reversal"), eq(schema.ledger.ref, refused.transfer!.id)))).toHaveLength(1);
    expect(await getDb().select().from(schema.journalEntries).where(and(eq(schema.journalEntries.orgId, w.o), eq(schema.journalEntries.ref, A.legacyMirrorRef(revLedger!.id))))).toHaveLength(1);

    const preview = await A.previewLegacyUsdBridge(w.o);
    expect(preview.rows[0]).toMatchObject({ status: "bridged", legacyAtomic: "4500", assetAtomic: "4500" });
    const rec = await A.unifiedReconciliation(w.o);
    expect(rec.doubleCount).toMatchObject({ bridgedAgents: [w.wr.publicKey], bridgedCountedAtomic: "4500", authoritativeUsdAtomic: "4500", doubleCounted: false });
    expect(rec.findings.map((f) => f.code)).not.toContain("legacy_bridged_balance_changed");
    expect((await A.reconcileAssetJournal(w.o)).ok).toBe(true);

    // The proof graph shows the mirrored journal entry and its balance check to the owning organization, and
    // names the entry in the payment's transaction identity. The public projection hides both.
    const scope = { orgId: w.o, userId: "user-1", role: "owner" as const };
    const proofLedger = await ledgerRow(w.wr.publicKey, "income", proofSpend);
    const proofMirror = await mirrorEntry(w.o, proofLedger!.id);
    await expectBalanced(proofMirror!.id);
    const focused = await P.proof(w.rootId, proofSpend, { scope });
    const journalNode = focused?.nodes.find((n) => n.kind === "journal");
    expect(journalNode).toMatchObject({ state: "BALANCED" });
    expect(journalNode?.checks.length).toBeGreaterThan(0);
    expect(focused?.transaction?.accounting.journalEntryIds).toContain(proofMirror!.id);
    const publicProof = await P.proof(w.rootId, proofSpend, {});
    expect(publicProof?.publicView).toBe(true);
    expect(publicProof?.nodes.some((n) => n.kind === "journal")).toBe(false);
    expect(publicProof?.transaction?.accounting.journalEntryIds).toEqual([]);
  });

  it("mirrors a card charge once, keeps the entry balanced and does not double-charge or double-mirror", async () => {
    const w = await world();
    await w.earn(5000);
    await A.postLegacyUsdBridge({ orgId: w.o, actor: "operator-1" });
    await G.openAccount(await E.signAccount(w.lx, w.lo, { label: "Lexica Pro", ownerName: "Lexica Ltd", settleTo: "billing@lexica.example" }), w.o);
    const merchant = E.accountPayee(w.lx.publicKey);
    const card = await B.issueCard(await E.signCard(w.wr, { merchant, label: "Lexica Pro", perCharge: 900, maxCharges: 2, life: 3600 }));
    const chargeSigned = await E.signCharge(w.lx, { card: card.id, amount: 900, memo: "November" });
    const charged = await B.charge(chargeSigned);
    expect(charged.status).toBe("PAID");
    expect(charged.balanceMinor).toBe(4100);
    const chargeLedger = await ledgerRow(w.wr.publicKey, "payout", charged.transfer!.id);
    expect(chargeLedger?.deltaMinor).toBe(-900);
    const chargeMirror = await mirrorEntry(w.o, chargeLedger!.id);
    expect(chargeMirror).toMatchObject({ metadata: expect.objectContaining({ mirror: "legacy-usd-mirror-v1", agent: w.wr.publicKey, legacyKind: "payout", deltaMinor: -900 }) });
    await expectBalanced(chargeMirror!.id);
    expect(await legacyBalance(w.wr.publicKey)).toBe(4100);
    expect(await assetAvailable(w.o, w.wr.publicKey)).toBe("4100");

    // Same signed charge again: no second debit, no second ledger row, no second mirror entry.
    const again = await B.charge(chargeSigned);
    expect(again).toMatchObject({ duplicate: true, balanceMinor: 4100 });
    expect(await getDb().select().from(schema.ledger).where(and(eq(schema.ledger.agent, w.wr.publicKey), eq(schema.ledger.ref, charged.transfer!.id)))).toHaveLength(1);
    expect(await getDb().select().from(schema.journalEntries).where(and(eq(schema.journalEntries.orgId, w.o), eq(schema.journalEntries.ref, A.legacyMirrorRef(chargeLedger!.id))))).toHaveLength(1);
    expect(await legacyBalance(w.wr.publicKey)).toBe(4100);
    expect(await assetAvailable(w.o, w.wr.publicKey)).toBe("4100");
    expect((await A.previewLegacyUsdBridge(w.o)).rows.find((r) => r.agent === w.wr.publicKey)).toMatchObject({ status: "bridged", legacyAtomic: "4100", assetAtomic: "4100" });
    expect((await A.reconcileAssetJournal(w.o)).ok).toBe(true);
  });

  it("mirrors a refund and a refused-refund reversal once, restores the balance and keeps every entry balanced", async () => {
    const w = await world();
    const firstSpend = await w.earn(5000);
    const secondSpend = await w.earn(1500);
    await A.postLegacyUsdBridge({ orgId: w.o, actor: "operator-1" });
    expect(await legacyBalance(w.wr.publicKey)).toBe(6500);
    expect(await assetAvailable(w.o, w.wr.publicKey)).toBe("6500");

    // Successful refund: legacy debit and mirrored journal debit, once.
    const refundSigned = await E.signRefund(w.wr, firstSpend, "refund one");
    const refunded = await B.refund(refundSigned);
    expect(refunded).toMatchObject({ status: "REFUNDED", balanceMinor: 1500 });
    const refundLedger = await ledgerRow(w.wr.publicKey, "refund", firstSpend);
    expect(refundLedger?.deltaMinor).toBe(-5000);
    const refundMirror = await mirrorEntry(w.o, refundLedger!.id);
    expect(refundMirror).toMatchObject({ kind: "payout", metadata: expect.objectContaining({ mirror: "legacy-usd-mirror-v1", agent: w.wr.publicKey, legacyKind: "refund", legacyRef: firstSpend, deltaMinor: -5000 }) });
    await expectBalanced(refundMirror!.id);
    expect(await legacyBalance(w.wr.publicKey)).toBe(1500);
    expect(await assetAvailable(w.o, w.wr.publicKey)).toBe("1500");

    // Repeating the same refund changes nothing: one refund ledger row, one mirror entry.
    const refundAgain = await B.refund(refundSigned);
    expect(refundAgain).toMatchObject({ status: "REFUNDED", balanceMinor: 1500 });
    expect(await getDb().select().from(schema.ledger).where(and(eq(schema.ledger.agent, w.wr.publicKey), eq(schema.ledger.kind, "refund"), eq(schema.ledger.ref, firstSpend)))).toHaveLength(1);
    expect(await getDb().select().from(schema.journalEntries).where(and(eq(schema.journalEntries.orgId, w.o), eq(schema.journalEntries.ref, A.legacyMirrorRef(refundLedger!.id))))).toHaveLength(1);
    expect(await assetAvailable(w.o, w.wr.publicKey)).toBe("1500");

    // PayPal refuses the second refund: the debit is mirrored and then the reversal credit is mirrored, so the
    // balance is restored to 1500 and the journal still agrees with the legacy balance.
    const sim = await import("../lib/paypal/emulator");
    await sim.simRefuseRefunds(true);
    try {
      const refusedSigned = await E.signRefund(w.wr, secondSpend, "refund two");
      const refused = await B.refund(refusedSigned);
      expect(refused).toMatchObject({ status: "FAILED", balanceMinor: 1500 });
      expect(refused.reasons[0]!.code).toBe("PAYPAL_REFUND_FAILED");
      const debitLedger = await ledgerRow(w.wr.publicKey, "refund", secondSpend);
      const revLedger = await ledgerRow(w.wr.publicKey, "refund_reversal", secondSpend);
      expect(debitLedger?.deltaMinor).toBe(-1500);
      expect(revLedger?.deltaMinor).toBe(1500);
      const debitMirror = await mirrorEntry(w.o, debitLedger!.id);
      const revMirror = await mirrorEntry(w.o, revLedger!.id);
      expect(debitMirror).toMatchObject({ kind: "payout", metadata: expect.objectContaining({ legacyKind: "refund", legacyRef: secondSpend, deltaMinor: -1500 }) });
      expect(revMirror).toMatchObject({ kind: "funding", metadata: expect.objectContaining({ legacyKind: "refund_reversal", legacyRef: secondSpend, deltaMinor: 1500 }) });
      await expectBalanced(debitMirror!.id);
      await expectBalanced(revMirror!.id);
      expect(await legacyBalance(w.wr.publicKey)).toBe(1500);
      expect(await assetAvailable(w.o, w.wr.publicKey)).toBe("1500");

      // Asking again while the refund is still refused does not debit, credit or mirror a second time.
      const retried = await B.refund(refusedSigned);
      expect(retried.balanceMinor).toBe(1500);
      expect(await getDb().select().from(schema.ledger).where(and(eq(schema.ledger.agent, w.wr.publicKey), eq(schema.ledger.kind, "refund"), eq(schema.ledger.ref, secondSpend)))).toHaveLength(1);
      expect(await getDb().select().from(schema.ledger).where(and(eq(schema.ledger.agent, w.wr.publicKey), eq(schema.ledger.kind, "refund_reversal"), eq(schema.ledger.ref, secondSpend)))).toHaveLength(1);
      expect(await getDb().select().from(schema.journalEntries).where(and(eq(schema.journalEntries.orgId, w.o), eq(schema.journalEntries.ref, A.legacyMirrorRef(revLedger!.id))))).toHaveLength(1);
      expect(await assetAvailable(w.o, w.wr.publicKey)).toBe("1500");
    } finally {
      await sim.simRefuseRefunds(false);
    }

    const preview = await A.previewLegacyUsdBridge(w.o);
    expect(preview.rows.find((r) => r.agent === w.wr.publicKey)).toMatchObject({ status: "bridged", legacyAtomic: "1500", assetAtomic: "1500" });
    const rec = await A.unifiedReconciliation(w.o);
    expect(rec.doubleCount).toMatchObject({ bridgedAgents: [w.wr.publicKey], bridgedCountedAtomic: "1500", authoritativeUsdAtomic: "1500", doubleCounted: false });
    expect(rec.findings.map((f) => f.code)).not.toContain("legacy_bridged_balance_changed");
    expect((await A.reconcileAssetJournal(w.o)).ok).toBe(true);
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
