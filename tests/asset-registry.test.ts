/** Canonical asset identity and exact amount arithmetic (pure: no database). */
import { describe, expect, it } from "vitest";
import {
  ASSETS, AmountError, AssetError, assetByCanonical, assetsOfCategory, assertProviderSupports, atomicToDecimal, atomicToMinor,
  decimalToAtomic, formatAmount, getAsset, legacyCurrencyAsset, listAssets, minorToAtomic, parseAmount, parseAtomic, parseSignedAtomic,
  requireAsset, sameAsset, validateAssetRegistry,
} from "../lib/assets";

describe("canonical asset registry", () => {
  it("validates its own table and exposes every asset by id and canonical identifier", () => {
    expect(() => validateAssetRegistry()).not.toThrow();
    expect(listAssets().length).toBe(ASSETS.length);
    for (const a of ASSETS) {
      expect(getAsset(a.id)).toEqual(a);
      expect(getAsset(a.canonical)).toEqual(a);
      expect(assetByCanonical(a.canonical)?.id).toBe(a.id);
    }
    // A ticker alone is never an asset identity.
    expect(getAsset("USDC")).toBeNull();
    expect(getAsset("USD")).toBeNull();
    expect(getAsset("SOL")).toBeNull();
  });

  it("keeps the same ticker or symbol on different networks or standards apart", () => {
    const sol = requireAsset("stablecoin:USDC:solana");
    const base = requireAsset("stablecoin:USDC:base");
    const eth = requireAsset("stablecoin:USDC:ethereum");
    expect(new Set([sol.id, base.id, eth.id]).size).toBe(3);
    expect(new Set([sol.canonical, base.canonical, eth.canonical]).size).toBe(3);
    expect(sol.chainId).toBe("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    expect(base.chainId).toBe("eip155:8453");
    expect(eth.chainId).toBe("eip155:1");
    expect(sol.mint).not.toBe(eth.mint);
    // Native SOL is not an SPL token, and its canonical id is the CAIP-2 chain id.
    const solCoin = requireAsset("native:SOL:solana");
    expect(solCoin.category).toBe("native");
    expect(solCoin.mint).toBeNull();
    expect(solCoin.canonical).toBe(solCoin.chainId);
    expect(solCoin.decimals).toBe(9);
    expect(sameAsset(sol.id, base.id)).toBe(false);
    expect(sameAsset("fiat:USD", "USD")).toBe(false);
    expect(sameAsset("stablecoin:USDC:solana", "stablecoin:USDC:solana")).toBe(true);
  });

  it("refuses unknown assets and malformed registry entries", () => {
    expect(() => requireAsset("stablecoin:USDC:unknownnet")).toThrow(AssetError);
    expect(() => requireAsset("fiat:XXX")).toThrow(/Unknown asset/);
    expect(() => requireAsset("")).toThrow(AssetError);
    const good = ASSETS[0]!;
    expect(() => validateAssetRegistry([good, { ...good }])).toThrow(/unique/);
    expect(() => validateAssetRegistry([{ ...good, id: "fiat:USDC" }])).toThrow();
    expect(() => validateAssetRegistry([{ ...good, decimals: 2.5 }])).toThrow(/decimals/);
    const st = requireAsset("stablecoin:USDC:solana");
    expect(() => validateAssetRegistry([{ ...st, mint: null }])).toThrow(/mint/);
    expect(() => validateAssetRegistry([{ ...st, canonical: "solana:mainnet/token:wrong" }])).toThrow(/canonical/);
  });

  it("records honest provider support: only USD has a shipped rail, and stablecoins are not claimed as convertible", () => {
    expect(requireAsset("fiat:USD").providers).toEqual(["paypal"]);
    expect(requireAsset("fiat:USD").withdrawals).toBe(true);
    for (const a of ASSETS.filter((x) => x.id !== "fiat:USD")) {
      expect(a.providers).toEqual([]);
      expect(a.convertible).toBe(false);
      expect(a.deposits).toBe(false);
      expect(a.withdrawals).toBe(false);
    }
    expect(() => assertProviderSupports("fiat:USD", "paypal")).not.toThrow();
    expect(() => assertProviderSupports("stablecoin:USDC:solana", "paypal")).toThrow(/not registered/);
    expect(assetsOfCategory("fiat").map((a) => a.symbol)).toEqual(["USD", "EUR", "GBP", "CAD", "AUD", "NGN", "JPY"]);
  });

  it("maps a legacy currency to a fiat asset without inventing one", () => {
    expect(legacyCurrencyAsset("usd")).toBe("fiat:USD");
    expect(legacyCurrencyAsset("NGN")).toBe("fiat:NGN");
    expect(() => legacyCurrencyAsset("ZZZ")).toThrow(AssetError);
    expect(() => legacyCurrencyAsset("ETH")).toThrow(AssetError);
  });
});

describe("exact asset-aware arithmetic", () => {
  it("uses integer atomic units with asset-specific decimals and never floats", () => {
    expect(decimalToAtomic("50000", 2)).toBe(5000000n);
    expect(decimalToAtomic("0.000001", 6)).toBe(1n);
    expect(decimalToAtomic("350", 6)).toBe(350000000n);
    expect(decimalToAtomic("1", 9)).toBe(1000000000n);
    expect(decimalToAtomic("500", 0)).toBe(500n);
    expect(parseAmount("12.50", "fiat:USD")).toBe(1250n);
    // The same atomic integer is a different value in a different asset.
    expect(formatAmount(350000000n, "stablecoin:USDC:solana")).toBe("350.000000");
    expect(formatAmount(350000000n, "fiat:USD")).toBe("3500000.00");
    expect(parseAmount("500000", "fiat:NGN")).not.toBe(parseAmount("500000", "stablecoin:USDC:solana"));
  });

  it("rejects floats, exponents, signs, commas, extra precision and malformed atomic strings", () => {
    expect(() => decimalToAtomic(0.1 as unknown as string, 2)).toThrow(AmountError);
    expect(() => decimalToAtomic(1e3 as unknown as string, 2)).toThrow(AmountError);
    expect(() => decimalToAtomic("1e3", 2)).toThrow(AmountError);
    expect(() => decimalToAtomic("-1", 2)).toThrow(AmountError);
    expect(() => decimalToAtomic("+1", 2)).toThrow(AmountError);
    expect(() => decimalToAtomic("1,000", 2)).toThrow(AmountError);
    expect(() => decimalToAtomic(" 1", 2)).toThrow(AmountError);
    expect(() => decimalToAtomic("1.234", 2)).toThrow(/Too many decimal places/);
    expect(() => decimalToAtomic("0.5", 0)).toThrow(/Too many decimal places/);
    expect(() => parseAtomic(5 as unknown as string)).toThrow(AmountError);
    expect(() => parseAtomic("05")).toThrow(AmountError);
    expect(() => parseAtomic("-5")).toThrow(AmountError);
    expect(() => parseAtomic("1.0")).toThrow(AmountError);
    expect(parseSignedAtomic("-1250")).toBe(-1250n);
    expect(() => parseSignedAtomic("1.5")).toThrow(AmountError);
    expect(() => formatAmount(1n, "fiat:XXX")).toThrow(AssetError);
  });

  it("keeps exact values beyond Number.MAX_SAFE_INTEGER and converts only when exact", () => {
    const huge = decimalToAtomic("12345678901234567890.123456", 6);
    expect(huge).toBe(12345678901234567890123456n);
    expect(atomicToDecimal(huge, 6)).toBe("12345678901234567890.123456");
    expect(atomicToDecimal(0n, 2)).toBe("0.00");
    expect(atomicToDecimal(-1250n, 2)).toBe("-12.50");
    expect(atomicToDecimal(7n, 0)).toBe("7");
    expect(minorToAtomic(1234, "fiat:USD")).toBe(1234n);
    expect(atomicToMinor(1234n, "fiat:USD")).toBe(1234);
    // Minor units are hundredths: 35.00 USDC is 35,000,000 atomic units (6 decimals).
    expect(minorToAtomic(3500, "stablecoin:USDC:solana")).toBe(35000000n);
    expect(atomicToMinor(35000000n, "stablecoin:USDC:solana")).toBe(3500);
    expect(() => atomicToMinor(35000001n, "stablecoin:USDC:solana")).toThrow(/not a whole number/);
    expect(() => minorToAtomic(1, "fiat:JPY")).toThrow(/decimals/);
  });

  it("has an exhaustive answer for every registered asset: a decimal round-trips exactly", () => {
    for (const a of ASSETS) {
      const unitText = a.decimals === 0 ? "1" : `0.${"0".repeat(a.decimals - 1)}1`;
      const unit = decimalToAtomic(unitText, a.decimals);
      expect(unit).toBe(1n);
      expect(atomicToDecimal(unit, a.decimals)).toBe(unitText);
      expect(parseAmount(formatAmount(unit * 123456789n, a.id), a.id)).toBe(unit * 123456789n);
    }
  });
});
