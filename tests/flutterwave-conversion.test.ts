/**
 * Flutterwave adapter through the conversion service and asset journal, using a fake transport with fixture
 * payloads. This is an offline contract test, NOT a live sandbox run: no credentials or network exist here.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { useTestEnv } from "./helpers";

const enabled = useTestEnv();
const d = enabled ? describe : describe.skip;

d("Flutterwave adapter end-to-end with a fake transport (offline contract)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { eq, sql } = await import("drizzle-orm");
  const A = await import("../lib/accounting");
  const C = await import("../lib/conversion");
  const { newId } = await import("../lib/ids");

  const orgs: string[] = [];
  const org = async () => {
    const id = newId("org");
    await getDb().insert(schema.organizations).values({ id, name: "Flutterwave contract org" });
    orgs.push(id);
    return id;
  };
  beforeEach(async () => {
    await getDb().execute(sql`truncate table conversion_reviews, conversion_events, conversions, conversion_quotes, journal_postings, journal_entries, asset_balances, ledger_accounts restart identity cascade`);
  });
  afterAll(async () => {
    await getDb().execute(sql`truncate table conversion_reviews, conversion_events, conversions, conversion_quotes, journal_postings, journal_entries, asset_balances, ledger_accounts restart identity cascade`);
    for (const id of orgs) await getDb().delete(schema.organizations).where(eq(schema.organizations.id, id)).catch(() => undefined);
  });

  it("runs quote → authorize → reserve → settle through the adapter and records it as sandbox, not live", async () => {
    const o = await org();
    const now = new Date("2026-12-18T12:00:00.000Z");
    const clock = () => now;
    const calls: string[] = [];
    const config = { clientId: "test", clientSecret: "test", env: "sandbox" as const, baseUrl: "https://sandbox.invalid", liveApproved: false };
    const transport = {
      async getQuote() {
        calls.push("quote");
        return {
          id: "fwq_contract_1", from_asset: "fiat:NGN", to_asset: "stablecoin:USDC:solana",
          from_amount_atomic: "150000", fee_atomic: "750", fee_asset: "fiat:NGN", to_amount_atomic: "995000",
          rate_numerator: "20", rate_denominator: "3", min_to_atomic: "990025", slippage_bps: 50,
          expires_at: "2026-12-18T12:05:00.000Z", provider_status: "QUOTED",
        };
      },
      async execute() {
        calls.push("execute");
        return { id: "fw_ref_contract_1", reference: "ref", status: "SETTLED", received_atomic: "995000", fee_atomic: "750", provider_status: "SETTLED" };
      },
      async readBack() {
        calls.push("read");
        return { id: "fw_ref_contract_1", status: "SETTLED", received_atomic: "995000", fee_atomic: "750", provider_status: "SETTLED" };
      },
    };
    const provider = new C.FlutterwaveConversionProvider(config, transport);
    expect(provider.mode).toBe("sandbox");
    expect(provider.live).toBe(false);
    await A.fundAssetAccount({ orgId: o, ownerKind: "agent", ownerId: "agent-a", assetId: "fiat:NGN", amount: "1500", ref: "fund" });
    const q = await C.requestQuote({ orgId: o, providerId: "flutterwave", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000" }, { provider, now: clock });
    expect(q.quote.provider).toBe("flutterwave");
    expect(q.provider).toMatchObject({ id: "flutterwave", mode: "sandbox", live: false });
    const conv = await C.authorizeConversion({ orgId: o, quoteId: q.quote.id, ref: "fw-auth", owner: { ownerKind: "agent", ownerId: "agent-a" }, bounds: { maxFeeAtomic: "750", minToAtomic: "990025" } }, { now: clock });
    await C.reserveConversion({ orgId: o, conversionId: conv.id }, { now: clock });
    const settled = await C.executeConversion({ orgId: o, conversionId: conv.id }, { provider, now: clock });
    expect(settled.state).toBe("SETTLED");
    expect(settled.providerRef).toBe("fw_ref_contract_1");
    expect(settled.receipt?.provider).toMatchObject({ id: "flutterwave", mode: "sandbox", live: false });
    expect(await C.verifyConversionReceipt(settled.receipt!)).toBe(true);
    expect(await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: "agent-a", assetId: "stablecoin:USDC:solana" })).toMatchObject({ availableAtomic: "995000" });
    expect(await A.assetBalanceOf({ orgId: o, ownerKind: "agent", ownerId: "agent-a", assetId: "fiat:NGN" })).toMatchObject({ availableAtomic: "0", reservedAtomic: "0" });
    expect((await A.reconcileAssetJournal(o)).ok).toBe(true);
    expect(calls).toEqual(["quote", "execute"]);
    // The adapter never claims live verification in the receipt or labels.
    expect(settled.receipt?.provider.label).toMatch(/adapter boundary only/i);
  });
});
