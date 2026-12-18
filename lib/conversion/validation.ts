/**
 * Quote validation and exact conversion arithmetic.
 *
 * Every number is an integer atomic-unit string parsed to `bigint`. A quote is valid only when every
 * financial field agrees with the exact formula:
 *
 *   fee     = quoted fee in the source asset (0 <= fee < from)
 *   net     = from - fee
 *   to      = floor(net * rateNumerator / rateDenominator)
 *   minTo   = quoted minimum destination amount (0 < minTo <= to)
 *
 * A provider cannot smuggle a float, an unknown asset, a wrong network, a different pair, an expired
 * timestamp or a mismatched output past this check.
 */
import { createHash } from "node:crypto";
import { AssetError, formatAmount, parseAtomic, requireAssetById } from "../assets";
import { ConversionError, type ConversionProvider, type ProviderQuote, type ProviderQuoteRequest } from "./types";

export const MAX_CONVERSION_ATOMIC = 10n ** 78n - 1n;

export function conversionSha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function boundedAtomic(value: unknown, what: string): bigint {
  let n: bigint;
  try {
    if (typeof value !== "string" && typeof value !== "bigint") throw new Error("not a string or bigint");
    n = parseAtomic(value as string | bigint);
  } catch {
    throw new ConversionError("INVALID_AMOUNT", `${what} must be a plain non-negative integer string in atomic units.`);
  }
  if (n > MAX_CONVERSION_ATOMIC) throw new ConversionError("AMOUNT_TOO_LARGE", `${what} does not fit in numeric(78,0).`);
  return n;
}

function positiveAtomic(value: unknown, what: string, code = "INVALID_QUOTE"): bigint {
  const n = boundedAtomic(value, what);
  if (n <= 0n) throw new ConversionError(code, `${what} must be greater than zero.`);
  return n;
}

function registeredAsset(id: unknown, what: string) {
  if (typeof id !== "string" || !id) throw new ConversionError("UNSUPPORTED_ASSET", `${what} needs an asset id.`);
  try {
    const a = requireAssetById(id);
    if (a.status === "unsupported") throw new ConversionError("UNSUPPORTED_ASSET", `Asset ${a.id} is not supported for conversion.`);
    return a;
  } catch (e) {
    if (e instanceof ConversionError) throw e;
    if (e instanceof AssetError) throw new ConversionError("UNSUPPORTED_ASSET", `${what}: ${e.message}`);
    throw e;
  }
}

/** Exact destination amount for a quote, with no floating point anywhere. */
export function expectedToAtomic(fromAtomic: bigint, feeAtomic: bigint, rateNumerator: bigint, rateDenominator: bigint): bigint {
  if (rateNumerator <= 0n || rateDenominator <= 0n) throw new ConversionError("INVALID_QUOTE", "The conversion rate must be a positive ratio.");
  if (fromAtomic <= 0n || feeAtomic < 0n || feeAtomic >= fromAtomic) throw new ConversionError("INVALID_QUOTE", "The quote source amount and fee are not valid.");
  return ((fromAtomic - feeAtomic) * rateNumerator) / rateDenominator;
}

/** A deterministic fingerprint of every financial field of a quote. */
export function quoteFingerprint(q: Pick<ProviderQuote, "provider" | "providerQuoteId" | "mode" | "fromAssetId" | "toAssetId" | "fromAmountAtomic" | "feeAtomic" | "feeAssetId" | "toAmountAtomic" | "rateNumerator" | "rateDenominator" | "minToAtomic" | "slippageBps" | "expiresAt">): string {
  return conversionSha256(JSON.stringify([
    "envelope-conversion-quote/1",
    q.provider, q.providerQuoteId, q.mode,
    q.fromAssetId, q.toAssetId, q.fromAmountAtomic,
    q.feeAssetId, q.feeAtomic, q.toAmountAtomic,
    q.rateNumerator, q.rateDenominator, q.minToAtomic, q.slippageBps, q.expiresAt,
  ]));
}

export type ValidatedQuote = {
  provider: ConversionProvider;
  quote: ProviderQuote;
  fingerprint: string;
  fromAtomic: bigint;
  feeAtomic: bigint;
  toAtomic: bigint;
  minToAtomic: bigint;
  rateNumerator: bigint;
  rateDenominator: bigint;
  expiresAt: Date;
};

/**
 * Validate a provider's quote before it is stored or used.
 * `now` is injectable so expiry behaviour is deterministic in tests.
 */
export function validateProviderQuote(input: {
  provider: ConversionProvider;
  request: Pick<ProviderQuoteRequest, "fromAssetId" | "toAssetId" | "fromAmountAtomic">;
  quote: ProviderQuote;
  now: Date;
}): ValidatedQuote {
  const { provider, request, quote, now } = input;
  if (!quote || typeof quote !== "object") throw new ConversionError("INVALID_QUOTE", "The provider returned no quote.");
  if (quote.provider !== provider.id) throw new ConversionError("INVALID_QUOTE", `The quote names provider ${JSON.stringify(quote.provider)}, not ${provider.id}.`);
  if (quote.mode !== provider.mode) throw new ConversionError("INVALID_QUOTE", `The quote mode ${quote.mode} does not match provider ${provider.id} (${provider.mode}).`);
  if (typeof quote.providerQuoteId !== "string" || !quote.providerQuoteId.trim() || quote.providerQuoteId.length > 200) {
    throw new ConversionError("INVALID_QUOTE", "The provider quote needs an id.");
  }

  // Exact asset identities: wrong network/mint/contract is a different asset id and is refused.
  const fromAsset = registeredAsset(quote.fromAssetId, "Quote source");
  const toAsset = registeredAsset(quote.toAssetId, "Quote destination");
  if (quote.fromAssetId !== request.fromAssetId) throw new ConversionError("INVALID_QUOTE", `The quote converts from ${quote.fromAssetId}, not the requested ${request.fromAssetId}.`);
  if (quote.toAssetId !== request.toAssetId) throw new ConversionError("WRONG_NETWORK", `The quote delivers ${quote.toAssetId}, not the requested ${request.toAssetId}.`);
  if (fromAsset.id === toAsset.id) throw new ConversionError("UNSUPPORTED_PAIR", "A conversion needs two different assets.");
  if (!provider.capabilities.quote) throw new ConversionError("UNSUPPORTED_CAPABILITY", `${provider.label} does not offer conversion quotes.`);
  if (!provider.capabilities.pairs.some((p) => p.fromAssetId === fromAsset.id && p.toAssetId === toAsset.id)) {
    throw new ConversionError("UNSUPPORTED_PAIR", `${provider.label} does not declare support for ${fromAsset.id} → ${toAsset.id}.`);
  }

  const fromAtomic = positiveAtomic(quote.fromAmountAtomic, "Quote source amount", "INVALID_AMOUNT");
  if (quote.fromAmountAtomic !== request.fromAmountAtomic) throw new ConversionError("CHANGED_QUOTE", "The quote source amount differs from the request.");
  const feeAtomic = boundedAtomic(quote.feeAtomic, "Quote fee");
  if (feeAtomic >= fromAtomic) throw new ConversionError("INVALID_QUOTE", "The quoted fee must be smaller than the source amount.");
  if (quote.feeAssetId !== fromAsset.id) throw new ConversionError("INVALID_QUOTE", `The quote fee must be in the source asset ${fromAsset.id}.`);

  const rateNumerator = positiveAtomic(quote.rateNumerator, "Rate numerator");
  const rateDenominator = positiveAtomic(quote.rateDenominator, "Rate denominator");
  const toAtomic = positiveAtomic(quote.toAmountAtomic, "Quote destination amount");
  const expected = expectedToAtomic(fromAtomic, feeAtomic, rateNumerator, rateDenominator);
  if (toAtomic !== expected) {
    throw new ConversionError("INVALID_QUOTE", `The quoted destination amount ${toAtomic} does not equal floor((from - fee) * rate): ${expected}.`);
  }
  const minToAtomic = positiveAtomic(quote.minToAtomic, "Quote minimum destination amount");
  if (minToAtomic > toAtomic) throw new ConversionError("INVALID_QUOTE", "The quoted minimum destination amount cannot exceed the quoted destination amount.");
  if (!Number.isInteger(quote.slippageBps) || quote.slippageBps < 0 || quote.slippageBps > 10_000) {
    throw new ConversionError("INVALID_QUOTE", "Slippage tolerance must be an integer from 0 to 10000 basis points.");
  }
  const expiresAt = new Date(quote.expiresAt);
  if (!Number.isFinite(expiresAt.getTime())) throw new ConversionError("INVALID_QUOTE", "The quote expiry is not a valid timestamp.");
  if (expiresAt.getTime() <= now.getTime()) throw new ConversionError("QUOTE_EXPIRED", "The provider quote has already expired.", 409);

  return {
    provider, quote, fingerprint: quoteFingerprint(quote), fromAtomic, feeAtomic, toAtomic, minToAtomic, rateNumerator, rateDenominator, expiresAt,
  };
}

/** Format atomic strings for a receipt, refusing an unknown asset. */
export function atomicDecimal(assetId: string, atomic: string): string {
  return formatAmount(BigInt(atomic), assetId);
}
