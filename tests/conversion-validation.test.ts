/** Pure conversion quote validation and exact arithmetic (no database). */
import { describe, expect, it } from "vitest";
import { ConversionError, MockConversionProvider, expectedToAtomic, quoteFingerprint, validateProviderQuote } from "../lib/conversion";

const NOW = new Date("2026-12-18T12:00:00.000Z");
const clock = () => NOW;

async function validQuote() {
  const provider = new MockConversionProvider({ now: clock, ttlMs: 60_000 });
  const request = { orgId: "org-1", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000" };
  const quote = await provider.getQuote(request);
  return { provider, request, quote };
}

describe("conversion quote validation", () => {
  it("accepts a deterministic mock quote and checks exact integer arithmetic", async () => {
    const { provider, request, quote } = await validQuote();
    expect(quote.provider).toBe("mock");
    expect(quote.mode).toBe("mock");
    expect(provider.live).toBe(false);
    expect(quote.fromAmountAtomic).toBe("150000");
    expect(quote.feeAtomic).toBe("750"); // 50 bps of 150000
    expect(quote.toAmountAtomic).toBe("995000"); // floor((150000 - 750) * 20 / 3)
    expect(quote.minToAtomic).toBe("990025"); // 50 bps slippage floor
    expect(quote.rateNumerator).toBe("20");
    expect(quote.rateDenominator).toBe("3");
    expect(expectedToAtomic(150000n, 750n, 20n, 3n)).toBe(995000n);
    const validated = validateProviderQuote({ provider, request, quote, now: NOW });
    expect(validated.fromAtomic).toBe(150000n);
    expect(validated.feeAtomic).toBe(750n);
    expect(validated.toAtomic).toBe(995000n);
    expect(validated.fingerprint).toBe(quoteFingerprint(quote));
  });

  it("refuses a mismatched output, wrong fee asset, expired quote and malformed numbers", async () => {
    const { provider, request, quote } = await validQuote();
    const badOutput = { ...quote, toAmountAtomic: "995001" };
    expect(() => validateProviderQuote({ provider, request, quote: badOutput, now: NOW })).toThrow(/does not equal/);
    const badFeeAsset = { ...quote, feeAssetId: "stablecoin:USDC:solana" };
    expect(() => validateProviderQuote({ provider, request, quote: badFeeAsset, now: NOW })).toThrow(/fee must be in the source asset/);
    const later = new Date(NOW.getTime() + 60_001);
    expect(() => validateProviderQuote({ provider, request, quote, now: later })).toThrow(/expired/i);
    const floatAmount = { ...quote, fromAmountAtomic: "150000.5" };
    expect(() => validateProviderQuote({ provider, request, quote: floatAmount, now: NOW })).toThrow(/plain non-negative integer/);
    const feeTooLarge = { ...quote, feeAtomic: "150000" };
    expect(() => validateProviderQuote({ provider, request, quote: feeTooLarge, now: NOW })).toThrow(/smaller than the source/);
    const badSlippage = { ...quote, slippageBps: 10001 };
    expect(() => validateProviderQuote({ provider, request, quote: badSlippage, now: NOW })).toThrow(/Slippage/);
  });

  it("refuses the wrong network, an unknown asset and an unsupported pair before accepting a quote", async () => {
    const provider = new MockConversionProvider({ now: clock });
    await expect(provider.getQuote({ orgId: "o", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:ethereum", fromAmountAtomic: "150000" }))
      .rejects.toBeInstanceOf(ConversionError);
    await expect(provider.getQuote({ orgId: "o", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:ethereum", fromAmountAtomic: "150000" }))
      .rejects.toThrow(/does not support/);
    await expect(provider.getQuote({ orgId: "o", fromAssetId: "NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000" }))
      .rejects.toThrow(/UNKNOWN|Unknown|Unknown asset/i);
    await expect(provider.getQuote({ orgId: "o", fromAssetId: "fiat:NGN", toAssetId: "fiat:USD", fromAmountAtomic: "150000" }))
      .rejects.toThrow(/does not support/);
  });
});
