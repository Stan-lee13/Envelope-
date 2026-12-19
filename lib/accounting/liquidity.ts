/**
 * Liquidity guard and operator-configured buffer (Stage 2).
 *
 * Fees are already held apart from available liquidity: `spendable = available - fees - unverified`.
 * A deployment may also need to keep a minimum buffer at a provider account so that a provider fee,
 * a return or a pending correction cannot consume money that is owed to agents.
 *
 * No fee rate or reserve percentage is inferred here. The buffer is an explicit operator setting in
 * minor units of the provider account's currency:
 *
 *     ENVELOPE_LIQUIDITY_BUFFER_<CURRENCY>_MINOR   (for example ENVELOPE_LIQUIDITY_BUFFER_USD_MINOR)
 *     ENVELOPE_LIQUIDITY_BUFFER_MINOR              (fallback for any currency)
 *
 * Unset means zero. A malformed value fails closed (503) rather than being read as zero.
 */
import { UserFacingError } from "../errors";

export function parseLiquidityBuffer(raw: string | undefined, envName = "ENVELOPE_LIQUIDITY_BUFFER_MINOR"): number {
  const value = (raw ?? "").trim();
  if (!value) return 0;
  if (!/^\d+$/.test(value)) {
    throw new UserFacingError(`${envName} must be a non-negative whole number of minor units; got ${JSON.stringify(raw)}. Nothing was sent.`, 503);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new UserFacingError(`${envName} is too large to be a safe integer number of minor units. Nothing was sent.`, 503);
  }
  return n;
}

/** The configured minimum buffer for one currency, in that currency's minor units. */
export function liquidityBufferMinor(currency: string, env: NodeJS.ProcessEnv = process.env): number {
  const code = currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    throw new UserFacingError(`A liquidity buffer needs an ISO-4217 currency, got ${JSON.stringify(currency)}.`, 422);
  }
  const specific = `ENVELOPE_LIQUIDITY_BUFFER_${code}_MINOR`;
  if (env[specific] !== undefined) return parseLiquidityBuffer(env[specific], specific);
  return parseLiquidityBuffer(env.ENVELOPE_LIQUIDITY_BUFFER_MINOR, "ENVELOPE_LIQUIDITY_BUFFER_MINOR");
}

/**
 * The single arithmetic definition of what a provider account can pay out.
 * Pure: no database or environment access, so it can be tested directly.
 */
export function spendableAtProvider(a: {
  availableMinor: number;
  feesMinor: number;
  unverifiedMinor: number;
  bufferMinor?: number;
}): number {
  return a.availableMinor - a.feesMinor - a.unverifiedMinor - (a.bufferMinor ?? 0);
}

export type LiquidityAssessment = {
  ok: boolean;
  spendableMinor: number;
  bufferMinor: number;
  shortfallMinor: number;
  detail: string;
};

/**
 * Decide whether `amountMinor` can leave a provider account. `availableMinor` is gross of fees.
 * A negative spendable figure is reported as zero spendable with the full shortfall; it is never rounded up.
 */
export function assessLiquidity(a: {
  rail: string;
  currency: string;
  availableMinor: number;
  pendingMinor: number;
  feesMinor: number;
  unverifiedMinor: number;
  bufferMinor: number;
  amountMinor: number;
}): LiquidityAssessment {
  const spendable = spendableAtProvider(a);
  const ok = spendable >= a.amountMinor;
  const shortfall = ok ? 0 : a.amountMinor - Math.max(0, spendable);
  const detail = ok
    ? `${spendable} minor units settled at ${a.rail} in ${a.currency}` +
      (a.bufferMinor ? ` after a ${a.bufferMinor} minor-unit minimum buffer` : "")
    : `${a.rail} holds ${a.availableMinor} minor units available in ${a.currency}` +
      (a.pendingMinor ? `, ${a.pendingMinor} still pending` : "") +
      (a.feesMinor ? `, ${a.feesMinor} taken in fees` : "") +
      (a.unverifiedMinor ? `, ${a.unverifiedMinor} recorded without the provider's account identity (unverified, so not spendable)` : "") +
      (a.bufferMinor ? `, ${a.bufferMinor} kept as the configured minimum liquidity buffer` : "") +
      `, leaving ${spendable}; ${a.amountMinor} was asked for`;
  return { ok, spendableMinor: spendable, bufferMinor: a.bufferMinor, shortfallMinor: shortfall, detail };
}
