/**
 * Provider-neutral conversion domain against real PostgreSQL: quote validation, authorization bounds,
 * reservation, execution, settlement, receipts, failure recovery, reversal, expiries and tenant scoping.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type * as CT from "../lib/conversion";
import { useTestEnv } from "./helpers";

const enabled = useTestEnv();
const d = enabled ? describe : describe.skip;

d("provider-neutral conversion domain (real PostgreSQL)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { eq, sql } = await import("drizzle-orm");
  const A = await import("../lib/accounting");
  const C = await import("../lib/conversion");
  const { newId } = await import("../lib/ids");

  const orgs: string[] = [];
  let now = new Date("2026-12-18T12:00:00.000Z");
  const clock = () => now;
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };

  async function org(): Promise<string> {
    const id = newId("org");
    await getDb().insert(schema.organizations).values({ id, name: "Conversion test org" });
    orgs.push(id);
    return id;
  }

  beforeEach(async () => {
    now = new Date("2026-12-18T12:00:00.000Z");
    await getDb().execute(sql`truncate table conversion_reviews, conversion_events, conversions, conversion_quotes, journal_postings, journal_entries, asset_balances, ledger_accounts restart identity cascade`);
  });
  afterAll(async () => {
    await getDb().execute(sql`truncate table conversion_reviews, conversion_events, conversions, conversion_quotes, journal_postings, journal_entries, asset_balances, ledger_accounts restart identity cascade`);
    for (const id of orgs) await getDb().delete(schema.organizations).where(eq(schema.organizations.id, id)).catch(() => undefined);
  });

  function mock() {
    return new C.MockConversionProvider({ now: clock, ttlMs: 60_000 });
  }
  async function funded(orgId: string, ownerId = "agent-a", assetId = "fiat:NGN", amount = "1500") {
    await A.fundAssetAccount({ orgId, ownerKind: "agent", ownerId, assetId, amount, ref: `fund-${ownerId}-${assetId}` });
  }
  async function quoted(provider: CT.MockConversionProvider, orgId: string, ownerId = "agent-a") {
    return C.requestQuote({ orgId, providerId: "mock", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000" }, { provider, now: clock });
  }
  async function authorized(provider: CT.MockConversionProvider, orgId: string, ownerId = "agent-a", bounds?: CT.AuthorizeConversionInput["bounds"]) {
    const q = await quoted(provider, orgId, ownerId);
    const conv = await C.authorizeConversion({
      orgId, quoteId: q.quote.id, ref: `conv-ref-${q.conversion.id}`, owner: { ownerKind: "agent", ownerId }, expectedQuoteFingerprint: q.quote.fingerprint, bounds,
    }, { now: clock });
    return { q, conv };
  }
  async function reserved(provider: CT.MockConversionProvider, orgId: string, ownerId = "agent-a") {
    const { q, conv } = await authorized(provider, orgId, ownerId);
    const r = await C.reserveConversion({ orgId, conversionId: conv.id }, { now: clock });
    return { q, conv: r.conversion };
  }
  const available = async (orgId: string, ownerId: string, assetId: string) => (await A.assetBalanceOf({ orgId, ownerKind: "agent", ownerId, assetId }))?.availableAtomic ?? "0";
  const reservedBal = async (orgId: string, ownerId: string, assetId: string) => (await A.assetBalanceOf({ orgId, ownerKind: "agent", ownerId, assetId }))?.reservedAtomic ?? "0";

  it("quotes, authorizes, reserves before execution, settles once, posts balanced entries and signs a receipt", async () => {
    const o = await org();
    const provider = mock();
    await funded(o);
    const q = await quoted(provider, o);
    expect(q.conversion.state).toBe("QUOTED");
    expect(q.provider).toMatchObject({ id: "mock", mode: "mock", live: false });
    expect(String(q.quote.fromAmountAtomic)).toBe("150000");
    expect(String(q.quote.feeAtomic)).toBe("750");
    expect(String(q.quote.toAmountAtomic)).toBe("995000");
    expect(String(q.quote.minToAtomic)).toBe("990025");

    const auth = await C.authorizeConversion({
      orgId: o, quoteId: q.quote.id, ref: "auth-1", owner: { ownerKind: "agent", ownerId: "agent-a" },
      expectedQuoteFingerprint: q.quote.fingerprint,
      bounds: { maxFromAtomic: "200000", maxFeeAtomic: "1000", minToAtomic: "990000", maxSlippageBps: 100 },
    }, { now: clock });
    expect(auth.state).toBe("AUTHORIZED");
    expect(auth.ownerKind).toBe("agent");
    expect(auth.authMinToAtomic).toBe("990025");
    // Authorizing alone moves no funds.
    expect(await available(o, "agent-a", "fiat:NGN")).toBe("150000");

    const res = await C.reserveConversion({ orgId: o, conversionId: auth.id }, { now: clock });
    expect(res.duplicate).toBe(false);
    expect(res.conversion.state).toBe("RESERVED");
    expect(await available(o, "agent-a", "fiat:NGN")).toBe("0");
    expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("150000");
    const againReserve = await C.reserveConversion({ orgId: o, conversionId: auth.id }, { now: clock });
    expect(againReserve.duplicate).toBe(true);
    expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("150000");

    const settled = await C.executeConversion({ orgId: o, conversionId: auth.id }, { provider, now: clock });
    expect(settled.state).toBe("SETTLED");
    expect(String(settled.receivedAtomic)).toBe("995000");
    expect(await available(o, "agent-a", "fiat:NGN")).toBe("0");
    expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("0");
    expect(await available(o, "agent-a", "stablecoin:USDC:solana")).toBe("995000");

    // Destination credited once: repeating execute, read-back and duplicate settlement cannot credit again.
    const duplicateExecute = await C.executeConversion({ orgId: o, conversionId: auth.id }, { provider, now: clock });
    expect(duplicateExecute.state).toBe("SETTLED");
    const read = await C.readConversion({ orgId: o, conversionId: auth.id }, { provider, now: clock });
    expect(read.state).toBe("SETTLED");
    expect(await available(o, "agent-a", "stablecoin:USDC:solana")).toBe("995000");

    // One settlement entry with a fee account and clearing accounts; every asset balances.
    const conversionEntries = await A.journalEntriesFor(o, { kind: "conversion" });
    expect(conversionEntries).toHaveLength(1);
    expect(conversionEntries[0]!.ref).toBe(`conversion:${auth.id}:settle`);
    const lines = await A.journalPostingsFor(conversionEntries[0]!.id, o);
    for (const assetId of ["fiat:NGN", "stablecoin:USDC:solana"]) {
      const total = lines.filter((l) => l.assetId === assetId).reduce((n, l) => n + BigInt(String(l.atomic)), 0n);
      expect(total).toBe(0n);
    }
    expect(lines.some((l) => l.assetId === "stablecoin:USDC:solana" && BigInt(String(l.atomic)) === 995000n)).toBe(true);
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);

    // Receipt signature verifies; a tampered receipt does not. It does not claim external settlement.
    const receipt = settled.receipt!;
    expect(receipt.provider).toMatchObject({ id: "mock", mode: "mock", live: false });
    expect(receipt.receivedAtomic).toBe("995000");
    expect(receipt.to.amount).toBe("0.995000");
    expect(await C.verifyConversionReceipt(receipt)).toBe(true);
    expect(await C.verifyConversionReceipt({ ...receipt, receivedAtomic: "1" })).toBe(false);
    expect(receipt.verification.note).toMatch(/does not prove the provider moved money/i);
    expect((await C.conversionEventsFor(o, auth.id)).map((e) => e.eventKey)).toEqual(expect.arrayContaining(["quoted", "authorized:auth-1", "reserved", "submitted"]));
  });

  it("refuses authorization outside bounds, outside scope, with the wrong quote fingerprint or after expiry", async () => {
    const o = await org();
    const provider = mock();
    await funded(o);
    const q = await quoted(provider, o);
    const base: CT.AuthorizeConversionInput = { orgId: o, quoteId: q.quote.id, ref: "auth-bounds", owner: { ownerKind: "agent", ownerId: "agent-a" }, expectedQuoteFingerprint: q.quote.fingerprint };
    await expect(C.authorizeConversion({ ...base, bounds: { maxFromAtomic: "149999" } }, { now: clock })).rejects.toMatchObject({ code: "EXCEEDS_MAX_AMOUNT" });
    await expect(C.authorizeConversion({ ...base, bounds: { maxFeeAtomic: "749" } }, { now: clock })).rejects.toMatchObject({ code: "EXCEEDS_MAX_FEE" });
    await expect(C.authorizeConversion({ ...base, bounds: { maxSlippageBps: 49 } }, { now: clock })).rejects.toMatchObject({ code: "EXCEEDS_SLIPPAGE_TOLERANCE" });
    await expect(C.authorizeConversion({ ...base, bounds: { minToAtomic: "995001" } }, { now: clock })).rejects.toMatchObject({ code: "MIN_TO_ABOVE_QUOTE" });
    await expect(C.authorizeConversion({ ...base, scope: { allowedFromAssets: ["fiat:USD"] } }, { now: clock })).rejects.toMatchObject({ code: "ASSET_NOT_ALLOWED" });
    await expect(C.authorizeConversion({ ...base, scope: { allowedToAssets: ["stablecoin:USDC:base"] } }, { now: clock })).rejects.toMatchObject({ code: "ASSET_NOT_ALLOWED" });
    await expect(C.authorizeConversion({ ...base, expectedQuoteFingerprint: "not-the-fingerprint" }, { now: clock })).rejects.toMatchObject({ code: "CHANGED_QUOTE" });
    expect((await C.conversionById(o, q.conversion.id))?.state).toBe("QUOTED");

    advance(60_001);
    await expect(C.authorizeConversion(base, { now: clock })).rejects.toMatchObject({ code: "QUOTE_EXPIRED" });
    expect((await C.conversionById(o, q.conversion.id))?.state).toBe("EXPIRED");
    expect(await available(o, "agent-a", "fiat:NGN")).toBe("150000");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("refuses a changed quote at execution and returns the reserved funds", async () => {
    const o = await org();
    const provider = mock();
    await funded(o);
    const { q, conv } = await reserved(provider, o);
    expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("150000");
    // The provider's stored quote changes after authorization/reservation.
    provider.reviseQuote(q.quote.providerQuoteId, { toAmountAtomic: "980000", minToAtomic: "975000" });
    const result = await C.executeConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
    expect(result.state).toBe("REJECTED");
    expect(result.failureCode).toBe("QUOTE_CHANGED");
    expect(await available(o, "agent-a", "fiat:NGN")).toBe("150000");
    expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("0");
    expect(await available(o, "agent-a", "stablecoin:USDC:solana")).toBe("0");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("handles provider refusal, timeout, lost response and read-back recovery without double credit", async () => {
    const o = await org();
    const provider = mock();

    // 1. Refusal: reserved funds go back to available; nothing is credited.
    await funded(o, "agent-refuse");
    const refused = await reserved(provider, o, "agent-refuse");
    provider.setScenario("reject");
    const rejected = await C.executeConversion({ orgId: o, conversionId: refused.conv.id }, { provider, now: clock });
    expect(rejected.state).toBe("REJECTED");
    expect(rejected.failureCode).toBe("PROVIDER_DECLINED");
    expect(await available(o, "agent-refuse", "fiat:NGN")).toBe("150000");
    expect(await reservedBal(o, "agent-refuse", "fiat:NGN")).toBe("0");
    expect(await available(o, "agent-refuse", "stablecoin:USDC:solana")).toBe("0");

    // 2. Timeout: IN_DOUBT, reservation kept, no destination credit until read-back settles.
    await funded(o, "agent-timeout");
    const timed = await reserved(provider, o, "agent-timeout");
    provider.setScenario("timeout");
    const inDoubt = await C.executeConversion({ orgId: o, conversionId: timed.conv.id }, { provider, now: clock });
    expect(inDoubt.state).toBe("IN_DOUBT");
    expect(inDoubt.failureCode).toBe("PROVIDER_TIMEOUT");
    expect(await available(o, "agent-timeout", "fiat:NGN")).toBe("0");
    expect(await reservedBal(o, "agent-timeout", "fiat:NGN")).toBe("150000");
    expect(await available(o, "agent-timeout", "stablecoin:USDC:solana")).toBe("0");
    provider.complete(inDoubt.ref ?? inDoubt.id, { kind: "settled", providerRef: "mock_late", receivedAtomic: timed.q.quote.toAmountAtomic, feeAtomic: timed.q.quote.feeAtomic, providerStatus: "SETTLED" });
    const resolved = await C.readConversion({ orgId: o, conversionId: timed.conv.id }, { provider, now: clock });
    expect(resolved.state).toBe("SETTLED");
    expect(await available(o, "agent-timeout", "stablecoin:USDC:solana")).toBe("995000");
    expect(await available(o, "agent-timeout", "fiat:NGN")).toBe("0");
    expect(await reservedBal(o, "agent-timeout", "fiat:NGN")).toBe("0");

    // 3. Lost response: IN_DOUBT with provider ref; read-back finds settled; execute again cannot double-credit.
    await funded(o, "agent-lost");
    const lost = await reserved(provider, o, "agent-lost");
    provider.setScenario("lost_response");
    const doubtful = await C.executeConversion({ orgId: o, conversionId: lost.conv.id }, { provider, now: clock });
    expect(doubtful.state).toBe("IN_DOUBT");
    expect(doubtful.failureCode).toBe("PROVIDER_RESPONSE_LOST");
    expect(doubtful.providerRef).toBeTruthy();
    expect(await reservedBal(o, "agent-lost", "fiat:NGN")).toBe("150000");
    const recovered = await C.readConversion({ orgId: o, conversionId: lost.conv.id }, { provider, now: clock });
    expect(recovered.state).toBe("SETTLED");
    const repeat = await C.executeConversion({ orgId: o, conversionId: lost.conv.id }, { provider, now: clock });
    expect(repeat.state).toBe("SETTLED");
    expect(await available(o, "agent-lost", "stablecoin:USDC:solana")).toBe("995000");
    const settlements = await A.journalEntriesFor(o, { kind: "conversion" });
    expect(settlements.filter((e) => e.ref === `conversion:${lost.conv.id}:settle`)).toHaveLength(1);
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("keeps pending results uncredited, confirms on read-back, and ignores stale out-of-order events", async () => {
    const o = await org();
    const provider = mock();
    await funded(o);
    const { q, conv } = await reserved(provider, o);
    provider.setScenario("pending");
    const pending = await C.executeConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
    expect(pending.state).toBe("PENDING");
    expect(await available(o, "agent-a", "stablecoin:USDC:solana")).toBe("0");
    expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("150000");
    const reference = pending.ref ?? pending.id;
    const providerRef = pending.providerRef!;
    expect(providerRef).toBeTruthy();
    provider.setReadQueue(reference, [
      { kind: "confirming", providerRef, providerStatus: "CONFIRMING" },
      { kind: "settled", providerRef, receivedAtomic: q.quote.toAmountAtomic, feeAtomic: q.quote.feeAtomic, providerStatus: "SETTLED" },
      { kind: "pending", providerRef, providerStatus: "PENDING" }, // stale after settlement
    ]);
    const confirming = await C.readConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
    expect(confirming.state).toBe("CONFIRMING");
    expect(await available(o, "agent-a", "stablecoin:USDC:solana")).toBe("0");
    const settled = await C.readConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
    expect(settled.state).toBe("SETTLED");
    const stale = await C.readConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
    expect(stale.state).toBe("SETTLED");
    expect(await available(o, "agent-a", "stablecoin:USDC:solana")).toBe("995000");
    expect(await A.journalEntriesFor(o, { kind: "conversion" })).toHaveLength(1);
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("parks a settlement whose provider reference changed mid-conversion for review", async () => {
    const o = await org();
    const provider = mock();
    await funded(o);
    const { q, conv } = await reserved(provider, o);
    provider.setScenario("pending");
    const pending = await C.executeConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
    expect(pending.state).toBe("PENDING");
    provider.setReadQueue(pending.ref ?? pending.id, [
      { kind: "settled", providerRef: "a-different-provider-ref", receivedAtomic: q.quote.toAmountAtomic, feeAtomic: q.quote.feeAtomic, providerStatus: "SETTLED" },
    ]);
    const out = await C.readConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
    expect(out.state).toBe("REVIEW_REQUIRED");
    expect(out.failureCode).toBe("PROVIDER_REF_MISMATCH");
    expect(await available(o, "agent-a", "stablecoin:USDC:solana")).toBe("0");
    expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("150000");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);

    // A changed reference on a non-settled result (while still pending) is also refused, not overwritten.
    await funded(o, "agent-refchange");
    const second = await reserved(provider, o, "agent-refchange");
    provider.setScenario("pending");
    const pending2 = await C.executeConversion({ orgId: o, conversionId: second.conv.id }, { provider, now: clock });
    expect(pending2.state).toBe("PENDING");
    provider.setReadQueue(pending2.ref ?? pending2.id, [{ kind: "confirming", providerRef: "overwrite-attempt", providerStatus: "CONFIRMING" }]);
    const changed = await C.readConversion({ orgId: o, conversionId: second.conv.id }, { provider, now: clock });
    expect(changed.state).toBe("REVIEW_REQUIRED");
    expect(changed.failureCode).toBe("PROVIDER_REF_MISMATCH");
    expect(changed.providerRef).toBe(pending2.providerRef);
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("does not guess missing fee or provider reference on a settled result", async () => {
    const o = await org();
    const provider = mock();
    await funded(o, "agent-nofee");
    const { q, conv } = await reserved(provider, o, "agent-nofee");
    provider.setScenario("pending");
    const pending = await C.executeConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
    expect(pending.state).toBe("PENDING");
    provider.setReadQueue(pending.ref ?? pending.id, [
      { kind: "settled", providerRef: pending.providerRef!, receivedAtomic: q.quote.toAmountAtomic, feeAtomic: null, providerStatus: "SETTLED" },
    ]);
    const noFee = await C.readConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
    expect(noFee.state).toBe("REVIEW_REQUIRED");
    expect(noFee.failureCode).toBe("INCOMPLETE_PROVIDER_RESULT");
    expect(await available(o, "agent-nofee", "stablecoin:USDC:solana")).toBe("0");
    expect(await reservedBal(o, "agent-nofee", "fiat:NGN")).toBe("150000");

    await funded(o, "agent-noref");
    const second = await reserved(provider, o, "agent-noref");
    provider.setScenario("pending");
    const pending2 = await C.executeConversion({ orgId: o, conversionId: second.conv.id }, { provider, now: clock });
    provider.setReadQueue(pending2.ref ?? pending2.id, [
      { kind: "settled", providerRef: "", receivedAtomic: second.q.quote.toAmountAtomic, feeAtomic: second.q.quote.feeAtomic, providerStatus: "SETTLED" },
    ]);
    const noRef = await C.readConversion({ orgId: o, conversionId: second.conv.id }, { provider, now: clock });
    expect(noRef.state).toBe("REVIEW_REQUIRED");
    expect(noRef.failureCode).toBe("INCOMPLETE_PROVIDER_RESULT");
    expect(await available(o, "agent-noref", "stablecoin:USDC:solana")).toBe("0");
    expect(await reservedBal(o, "agent-noref", "fiat:NGN")).toBe("150000");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("leaves funds RESERVED when the provider lacks execute capability, and treats provider exceptions as unknown", async () => {
    const o = await org();
    const base = mock();
    let executeCalls = 0;
    let throwInExecute = false;
    const custom: CT.ConversionProvider = {
      id: "mock", label: "Test boundary provider", mode: "mock", live: false,
      capabilities: { ...base.capabilities, execute: true },
      getQuote: (r) => base.getQuote(r),
      readBack: (r) => base.readBack(r),
      execute: async (r) => {
        executeCalls++;
        if (throwInExecute) throw new C.ConversionError("PROVIDER_TIMEOUT", "The provider connection dropped after sending.");
        return base.execute(r);
      },
    };
    await funded(o, "agent-noexec");
    const q = await C.requestQuote({ orgId: o, providerId: "mock", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000" }, { provider: custom, now: clock });
    const auth = await C.authorizeConversion({ orgId: o, quoteId: q.quote.id, ref: "auth-noexec", owner: { ownerKind: "agent", ownerId: "agent-noexec" } }, { now: clock });
    await C.reserveConversion({ orgId: o, conversionId: auth.id }, { now: clock });
    const noExec: CT.ConversionProvider = { ...custom, capabilities: { ...base.capabilities, execute: false } };
    await expect(C.executeConversion({ orgId: o, conversionId: auth.id }, { provider: noExec, now: clock })).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(executeCalls).toBe(0);
    expect((await C.conversionById(o, auth.id))?.state).toBe("RESERVED");
    expect(await reservedBal(o, "agent-noexec", "fiat:NGN")).toBe("150000");

    // A thrown error that is not a clear preflight refusal is an unknown outcome: IN_DOUBT, reservation kept.
    throwInExecute = true;
    const doubtful = await C.executeConversion({ orgId: o, conversionId: auth.id }, { provider: custom, now: clock });
    expect(executeCalls).toBe(1);
    expect(doubtful.state).toBe("IN_DOUBT");
    expect(await available(o, "agent-noexec", "stablecoin:USDC:solana")).toBe("0");
    expect(await reservedBal(o, "agent-noexec", "fiat:NGN")).toBe("150000");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("parks incomplete, fee-above-authorized and slippage-outside results for review without crediting destination", async () => {
    const o = await org();
    const provider = mock();
    for (const [scenario, code] of [
      ["partial_result", "INCOMPLETE_PROVIDER_RESULT"],
      ["fee_too_high", "FEE_EXCEEDS_AUTHORIZATION"],
      ["slippage_outside", "SLIPPAGE_OUTSIDE_TOLERANCE"],
    ] as const) {
      const owner = `agent-${scenario}`;
      await funded(o, owner);
      const { conv } = await reserved(provider, o, owner);
      provider.setScenario(scenario);
      const out = await C.executeConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
      expect(out.state).toBe("REVIEW_REQUIRED");
      expect(out.failureCode).toBe(code);
      expect(await available(o, owner, "stablecoin:USDC:solana")).toBe("0");
      expect(await reservedBal(o, owner, "fiat:NGN")).toBe("150000");
      expect(await available(o, owner, "fiat:NGN")).toBe("0");
    }
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("reverses a settled conversion through reversal entries, and parks reversal if destination funds are gone", async () => {
    const o = await org();
    const provider = mock();

    // Successful reversal: provider reverses after settlement; destination debit and source release both post.
    await funded(o, "agent-rev");
    const rev = await reserved(provider, o, "agent-rev");
    provider.setScenario("instant_settle");
    const settled = await C.executeConversion({ orgId: o, conversionId: rev.conv.id }, { provider, now: clock });
    expect(settled.state).toBe("SETTLED");
    provider.complete(settled.ref ?? settled.id, { kind: "reversed", reason: "Provider reversed the conversion.", providerStatus: "REVERSED" });
    const reversed = await C.readConversion({ orgId: o, conversionId: rev.conv.id }, { provider, now: clock });
    expect(reversed.state).toBe("REVERSED");
    expect(reversed.reversalEntryId).toBeTruthy();
    expect(await available(o, "agent-rev", "fiat:NGN")).toBe("150000");
    expect(await reservedBal(o, "agent-rev", "fiat:NGN")).toBe("0");
    expect(await available(o, "agent-rev", "stablecoin:USDC:solana")).toBe("0");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
    const again = await C.readConversion({ orgId: o, conversionId: rev.conv.id }, { provider, now: clock });
    expect(again.state).toBe("REVERSED");

    // Destination already spent: reversal is not forced; it parks for review and leaves the settled journal intact.
    await funded(o, "agent-spent");
    const spent = await reserved(provider, o, "agent-spent");
    const done = await C.executeConversion({ orgId: o, conversionId: spent.conv.id }, { provider, now: clock });
    expect(done.state).toBe("SETTLED");
    await A.transferAsset({
      orgId: o, from: { ownerKind: "agent", ownerId: "agent-spent" }, to: { ownerKind: "agent", ownerId: "agent-other" },
      assetId: "stablecoin:USDC:solana", amount: 995000n, ref: "spend-destination",
    });
    provider.complete(done.ref ?? done.id, { kind: "reversed", reason: "Provider reversed.", providerStatus: "REVERSED" });
    const blocked = await C.readConversion({ orgId: o, conversionId: spent.conv.id }, { provider, now: clock });
    expect(blocked.state).toBe("REVIEW_REQUIRED");
    expect(blocked.failureCode).toBe("REVERSAL_INSUFFICIENT_DESTINATION");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("expires before reservation and before execution, releasing reserved funds on the second case", async () => {
    const o = await org();
    const provider = mock();
    await funded(o, "agent-exp1");
    const a1 = await authorized(provider, o, "agent-exp1");
    advance(60_001);
    await expect(C.reserveConversion({ orgId: o, conversionId: a1.conv.id }, { now: clock })).rejects.toMatchObject({ code: "QUOTE_EXPIRED" });
    expect((await C.conversionById(o, a1.conv.id))?.state).toBe("EXPIRED");
    expect(await available(o, "agent-exp1", "fiat:NGN")).toBe("150000");

    now = new Date("2026-12-18T12:10:00.000Z"); // fresh quote window for the second agent
    await funded(o, "agent-exp2");
    const r2 = await reserved(provider, o, "agent-exp2");
    expect(await reservedBal(o, "agent-exp2", "fiat:NGN")).toBe("150000");
    advance(60_001);
    await expect(C.executeConversion({ orgId: o, conversionId: r2.conv.id }, { provider, now: clock })).rejects.toMatchObject({ code: "QUOTE_EXPIRED" });
    const expired = await C.conversionById(o, r2.conv.id);
    expect(expired?.state).toBe("EXPIRED");
    expect(expired?.releaseEntryId).toBeTruthy();
    expect(await available(o, "agent-exp2", "fiat:NGN")).toBe("150000");
    expect(await reservedBal(o, "agent-exp2", "fiat:NGN")).toBe("0");
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
  });

  it("production refuses a non-live provider at authorize and reserve, before any state or funds change", async () => {
    const o = await org();
    const provider = mock();
    await funded(o);
    const q = await quoted(provider, o);
    const env = process.env as Record<string, string | undefined>;
    const previous = env.NODE_ENV;
    env.NODE_ENV = "production";
    try {
      await expect(C.authorizeConversion({
        orgId: o, quoteId: q.quote.id, ref: "prod-blocked-auth", owner: { ownerKind: "agent", ownerId: "agent-a" },
        expectedQuoteFingerprint: q.quote.fingerprint,
      }, { provider, now: clock })).rejects.toMatchObject({ code: "LIVE_PROVIDER_REQUIRED", status: 503 });
      expect((await C.conversionById(o, q.conversion.id))?.state).toBe("QUOTED");
    } finally { env.NODE_ENV = previous; }
    const auth = await C.authorizeConversion({
      orgId: o, quoteId: q.quote.id, ref: "prod-blocked-auth", owner: { ownerKind: "agent", ownerId: "agent-a" },
      expectedQuoteFingerprint: q.quote.fingerprint,
    }, { provider, now: clock });
    env.NODE_ENV = "production";
    try {
      await expect(C.reserveConversion({ orgId: o, conversionId: auth.id }, { provider, now: clock })).rejects.toMatchObject({ code: "LIVE_PROVIDER_REQUIRED", status: 503 });
      expect((await C.conversionById(o, auth.id))?.state).toBe("AUTHORIZED");
      expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("0");
    } finally { env.NODE_ENV = previous; }
  });

  it("reviews a stuck reservation with two different people and releases only the reserve", async () => {
    const o = await org();
    const provider = mock();
    await funded(o);
    const { conv } = await reserved(provider, o);
    provider.setScenario("timeout");
    const stuck = await C.executeConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
    expect(stuck.state).toBe("IN_DOUBT");
    expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("150000");

    const proposed = await C.proposeConversionReview({
      orgId: o, conversionId: conv.id, action: "RELEASE", proposedBy: "user-a",
      reason: "Provider confirmed no transfer was created.", evidence: "Provider ticket CASE-1234 shows the conversion was never accepted.",
    }, { now: clock });
    expect(proposed.status).toBe("PROPOSED");
    await expect(C.proposeConversionReview({
      orgId: o, conversionId: conv.id, action: "RELEASE", proposedBy: "user-b",
      reason: "Second proposal should not be allowed.", evidence: "Another recorded evidence statement for this conversion.",
    }, { now: clock })).rejects.toMatchObject({ code: "REVIEW_ALREADY_OPEN" });

    // The proposer cannot approve their own proposal, whatever their role.
    await expect(C.decideConversionReview({ orgId: o, reviewId: proposed.id, decision: "APPROVE", decidedBy: "user-a" }, { now: clock }))
      .rejects.toMatchObject({ code: "SELF_APPROVAL", status: 403 });
    expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("150000");

    const rejected = await C.decideConversionReview({ orgId: o, reviewId: proposed.id, decision: "REJECT", decidedBy: "user-b", note: "Need the provider case closed first." }, { now: clock });
    expect(rejected.review.status).toBe("REJECTED");
    expect(rejected.conversion.state).toBe("IN_DOUBT");
    expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("150000");

    const second = await C.proposeConversionReview({
      orgId: o, conversionId: conv.id, action: "RELEASE", proposedBy: "user-a",
      reason: "Provider case is now closed with no transfer.", evidence: "Provider ticket CASE-1234 closed: conversion rejected, no funds moved.",
    }, { now: clock });
    const approved = await C.decideConversionReview({ orgId: o, reviewId: second.id, decision: "APPROVE", decidedBy: "user-b" }, { now: clock });
    expect(approved.review.status).toBe("EXECUTED");
    expect(approved.conversion.state).toBe("FAILED");
    expect(approved.conversion.failureCode).toBe("RELEASED_BY_REVIEW");
    expect(approved.conversion.releaseEntryId).toBeTruthy();
    expect(await available(o, "agent-a", "fiat:NGN")).toBe("150000");
    expect(await reservedBal(o, "agent-a", "fiat:NGN")).toBe("0");
    await expect(C.decideConversionReview({ orgId: o, reviewId: second.id, decision: "APPROVE", decidedBy: "user-c" }, { now: clock }))
      .rejects.toMatchObject({ code: "REVIEW_NOT_OPEN" });
    const events = await C.conversionEventsFor(o, conv.id);
    expect(events.map((e) => e.eventKey)).toEqual(expect.arrayContaining([`review-proposed:${proposed.id}`, `review-rejected:${proposed.id}`, `review-released:${second.id}`]));
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);

    // A settled conversion can never use the review release path.
    await funded(o, "agent-settled");
    provider.setScenario("instant_settle");
    const { conv: conv2 } = await reserved(provider, o, "agent-settled");
    const settled = await C.executeConversion({ orgId: o, conversionId: conv2.id }, { provider, now: clock });
    expect(settled.state).toBe("SETTLED");
    await expect(C.proposeConversionReview({
      orgId: o, conversionId: conv2.id, action: "RELEASE", proposedBy: "user-a",
      reason: "Attempt to release a settled conversion.", evidence: "This evidence should not be enough to release a settled conversion.",
    }, { now: clock })).rejects.toMatchObject({ code: "NOT_RELEASABLE", status: 409 });
  });

  it("scopes reads and writes to the organization and refuses duplicate references or cross-tenant execution", async () => {
    const [o1, o2] = await Promise.all([org(), org()]);
    const provider = mock();
    await funded(o1, "agent-a");
    const q = await quoted(provider, o1);
    // Cross-tenant access is reported as not found, so a caller cannot probe another organization's ids.
    await expect(C.authorizeConversion({
      orgId: o2, quoteId: q.quote.id, ref: "steal", owner: { ownerKind: "agent", ownerId: "agent-a" },
    }, { now: clock })).rejects.toMatchObject({ code: "QUOTE_NOT_FOUND", status: 404 });
    const conv = await C.authorizeConversion({
      orgId: o1, quoteId: q.quote.id, ref: "shared-ref", owner: { ownerKind: "agent", ownerId: "agent-a" },
    }, { now: clock });
    expect(await C.conversionById(o2, conv.id)).toBeNull();
    expect((await C.conversionsFor(o2))).toHaveLength(0);
    await expect(C.reserveConversion({ orgId: o2, conversionId: conv.id }, { now: clock })).rejects.toMatchObject({ code: "CONVERSION_NOT_FOUND", status: 404 });
    await expect(C.readConversion({ orgId: o2, conversionId: conv.id }, { provider, now: clock })).rejects.toMatchObject({ code: "CONVERSION_NOT_FOUND", status: 404 });
    await C.reserveConversion({ orgId: o1, conversionId: conv.id }, { now: clock });
    provider.setScenario("reject");
    await expect(C.executeConversion({ orgId: o2, conversionId: conv.id }, { provider, now: clock })).rejects.toMatchObject({ code: "CONVERSION_NOT_FOUND", status: 404 });

    // A second conversion cannot reuse the same organization reference.
    await funded(o1, "agent-b");
    const q2 = await C.requestQuote({ orgId: o1, providerId: "mock", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000" }, { provider, now: clock });
    await expect(C.authorizeConversion({
      orgId: o1, quoteId: q2.quote.id, ref: "shared-ref", owner: { ownerKind: "agent", ownerId: "agent-b" },
    }, { now: clock })).rejects.toMatchObject({ code: "REF_ALREADY_USED" });
    expect((await A.reconcileAssetJournal(o1)).ok).toBe(true);
  });
});
