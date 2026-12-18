/**
 * Exact asset-aware arithmetic.
 *
 * Every amount is an integer count of the asset's smallest unit (`bigint`), converted to and from a
 * decimal string only at the edges. JavaScript numbers (floats) are rejected, never accepted as money:
 * an asset can have 0, 2, 6, 9 or more decimals, and 0.1 + 0.2 must stay an accounting error, not a
 * rounding surprise.
 *
 * Serialised form: decimal strings (`"12.50"`) for humans and APIs; atomic integer strings (`"1250"`)
 * for storage and transport. No JSON number carries a money amount.
 */
import { AssetError, requireAsset } from "./registry";

export class AmountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AmountError";
  }
}

const UNSIGNED_ATOMIC = /^(0|[1-9]\d*)$/;
const SIGNED_ATOMIC = /^-?(0|[1-9]\d*)$/;
const DECIMAL = /^\d+(?:\.\d+)?$/;

/** Parse an atomic-unit value from storage or transport. Numbers are refused. */
export function parseAtomic(value: string | bigint): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) throw new AmountError("Atomic amount cannot be negative.");
    return value;
  }
  if (typeof value !== "string" || !UNSIGNED_ATOMIC.test(value)) {
    throw new AmountError(`Atomic amount must be a plain non-negative integer string, got ${JSON.stringify(value)}.`);
  }
  return BigInt(value);
}

/** Same, for signed ledger postings (debit positive, credit negative). */
export function parseSignedAtomic(value: string | bigint): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value !== "string" || !SIGNED_ATOMIC.test(value)) {
    throw new AmountError(`Signed posting must be an integer string, got ${JSON.stringify(value)}.`);
  }
  return BigInt(value);
}

function decimalsOf(decimals: number): number {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new AmountError(`Decimals must be an integer from 0 to 36, got ${decimals}.`);
  }
  return decimals;
}

/**
 * Convert a decimal string such as "50000", "12.50" or "0.000001" to atomic units.
 * Rejects floats, exponents, signs, commas, spaces and more fractional digits than the asset has.
 */
export function decimalToAtomic(value: string, decimals: number): bigint {
  const d = decimalsOf(decimals);
  if (typeof value !== "string" || !DECIMAL.test(value)) {
    throw new AmountError(`Amount must be a plain non-negative decimal string, got ${JSON.stringify(value)}.`);
  }
  const [whole, frac = ""] = value.split(".");
  if (frac.length > d) {
    throw new AmountError(`Too many decimal places: ${JSON.stringify(value)} has ${frac.length}, the asset allows ${d}.`);
  }
  const padded = (frac + "0".repeat(d)).slice(0, d);
  return BigInt(whole!) * 10n ** BigInt(d) + BigInt(padded || "0");
}

/** Convert atomic units back to an exact decimal string, with no float conversion. */
export function atomicToDecimal(atomic: bigint, decimals: number): string {
  const d = decimalsOf(decimals);
  if (typeof atomic !== "bigint") throw new AmountError("Atomic amount must be a bigint.");
  const neg = atomic < 0n;
  const abs = neg ? -atomic : atomic;
  if (d === 0) return `${neg ? "-" : ""}${abs}`;
  const s = abs.toString().padStart(d + 1, "0");
  return `${neg ? "-" : ""}${s.slice(0, -d)}.${s.slice(-d)}`;
}

/** Parse a human amount for one registered asset ("12.50" USDC is 12500000 atomic). */
export function parseAmount(value: string, assetId: string): bigint {
  const a = requireAsset(assetId);
  return decimalToAtomic(value, a.decimals);
}

/** Format atomic units for one registered asset, exactly. */
export function formatAmount(atomic: bigint, assetId: string): string {
  const a = requireAsset(assetId);
  return atomicToDecimal(atomic, a.decimals);
}

/** Storage/transport string for an atomic value (never a JSON number). */
export function atomicString(atomic: bigint): string {
  if (typeof atomic !== "bigint") throw new AmountError("Atomic amount must be a bigint.");
  return atomic.toString();
}

/** Convert an existing 2-decimal minor-unit integer to atomic units. Only valid for assets with >= 2 decimals. */
export function minorToAtomic(minor: number, assetId: string): bigint {
  const a = requireAsset(assetId);
  if (!Number.isSafeInteger(minor) || minor < 0) throw new AmountError(`Minor units must be a non-negative safe integer, got ${minor}.`);
  if (a.decimals < 2) throw new AmountError(`Asset ${a.id} has ${a.decimals} decimals; minor units of 2 decimals do not apply.`);
  return BigInt(minor) * 10n ** BigInt(a.decimals - 2);
}

/** Convert atomic units to existing 2-decimal minor units. Refuses when the value is not exactly representable. */
export function atomicToMinor(atomic: bigint, assetId: string): number {
  const a = requireAsset(assetId);
  if (typeof atomic !== "bigint" || atomic < 0n) throw new AmountError("Atomic amount must be a non-negative bigint.");
  if (a.decimals < 2) throw new AmountError(`Asset ${a.id} has ${a.decimals} decimals; minor units of 2 decimals do not apply.`);
  const unit = 10n ** BigInt(a.decimals - 2);
  if (atomic % unit !== 0n) throw new AmountError(`${atomic} atomic units of ${a.id} is not a whole number of 2-decimal minor units.`);
  const minor = atomic / unit;
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new AmountError("Amount is too large for a safe integer.");
  return Number(minor);
}

/** Sum exact atomic amounts. */
export function sumAtomic(values: readonly bigint[]): bigint {
  return values.reduce((n, v) => n + v, 0n);
}

/** Assert an asset id is valid and registered; re-exported here for callers that only import amounts. */
export function assertAsset(assetId: string): void {
  if (!requireAsset(assetId)) throw new AssetError(`Unknown asset: ${assetId}`);
}
