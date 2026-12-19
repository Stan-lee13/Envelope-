/**
 * Provider-neutral conversion domain (Phase 2).
 *
 * A conversion turns one registered asset into another through a provider. This module defines the
 * vocabulary only: states, provider contracts, receipts and errors. It does not move money itself and
 * never names a real provider. `mock-provider.ts` is the deterministic simulator; `service.ts` owns the
 * state machine, authorization, reservation, journal posting and recovery.
 */
import { UserFacingError } from "../errors";

export const CONVERSION_STATES = [
  "QUOTED", "AUTHORIZED", "RESERVED", "SUBMITTED", "PENDING", "CONFIRMING",
  "SETTLED", "EXPIRED", "REJECTED", "FAILED", "IN_DOUBT", "REVERSED", "REVIEW_REQUIRED",
] as const;
export type ConversionState = (typeof CONVERSION_STATES)[number];

/** States automatic provider updates must never overwrite or downgrade. */
export const LOCKED_CONVERSION_STATES: ReadonlySet<ConversionState> = new Set([
  "SETTLED", "EXPIRED", "REJECTED", "FAILED", "REVERSED", "REVIEW_REQUIRED",
]);

export const PROVIDER_MODES = ["mock", "simulated", "sandbox", "live"] as const;
export type ProviderMode = (typeof PROVIDER_MODES)[number];

/** A conversion error with a stable machine code, safe to show to the caller. */
export class ConversionError extends UserFacingError {
  constructor(public readonly code: string, message: string, status = 422) {
    super(message, status);
    this.name = "ConversionError";
  }
}

export type ConversionAssetPair = { fromAssetId: string; toAssetId: string };

export type ProviderQuoteRequest = {
  orgId: string;
  fromAssetId: string;
  toAssetId: string;
  /** Atomic units of the source asset, as a plain integer string. */
  fromAmountAtomic: string;
};

export type ProviderQuote = {
  provider: string;
  providerQuoteId: string;
  mode: ProviderMode;
  fromAssetId: string;
  toAssetId: string;
  fromAmountAtomic: string;
  feeAtomic: string;
  /** Always the source asset: the provider deducts its fee from what the owner pays. */
  feeAssetId: string;
  toAmountAtomic: string;
  /** Exact rate as a ratio of integer atomic units: toAtomic = floor((from - fee) * numerator / denominator). */
  rateNumerator: string;
  rateDenominator: string;
  /** Floor the provider promises if the market moves within the quoted slippage tolerance. */
  minToAtomic: string;
  slippageBps: number;
  expiresAt: string;
  raw?: Record<string, unknown>;
};

export type ProviderExecuteRequest = {
  /** Domain idempotency reference. Repeating it must not execute twice. */
  reference: string;
  conversionId: string;
  quote: ProviderQuote;
};

export type ProviderExecutionResult =
  | {
      kind: "accepted";
      providerRef: string;
      status: "submitted" | "pending" | "confirming" | "settled";
      /** Settled amount of the destination asset. A settled result without it parks for review. */
      receivedAtomic?: string | null;
      /** Actual fee in the source asset. A settled result without it parks for review (never guessed). */
      feeAtomic?: string | null;
      providerStatus?: string;
      raw?: Record<string, unknown>;
    }
  | { kind: "rejected"; code: string; message: string; providerStatus?: string }
  | { kind: "failed"; code?: string; message: string; providerStatus?: string }
  | { kind: "timeout" }
  | { kind: "lost_response"; providerRef?: string };

export type ProviderReadRequest = {
  reference: string;
  conversionId: string;
  providerRef: string | null;
  providerQuoteId: string;
};

export type ProviderReadResult =
  | { kind: "pending"; providerRef?: string; providerStatus?: string }
  | { kind: "confirming"; providerRef?: string; providerStatus?: string }
  | {
      kind: "settled";
      providerRef: string;
      receivedAtomic: string | null;
      feeAtomic?: string | null;
      providerStatus?: string;
      raw?: Record<string, unknown>;
    }
  | { kind: "rejected"; code: string; message: string; providerStatus?: string }
  | { kind: "failed"; code?: string; message: string; providerStatus?: string }
  | { kind: "incomplete"; providerRef?: string; detail: string; providerStatus?: string }
  | { kind: "reversed"; reason?: string; providerStatus?: string }
  | { kind: "not_found" }
  /** The provider could not be read (timeout, transport, auth, configuration): the outcome is unknown. */
  | { kind: "unavailable"; code?: string; detail: string }
  | { kind: "timeout" };

export type ConversionProviderCapabilities = {
  /** Exact asset pairs this provider claims to support. A pair not listed here is refused before any call. */
  pairs: readonly ConversionAssetPair[];
  quote: boolean;
  execute: boolean;
  readBack: boolean;
  reversal: boolean;
  /** Plain words about what the provider covers; shown in refusals and reports. */
  note: string;
};

export interface ConversionProvider {
  readonly id: string;
  readonly label: string;
  readonly mode: ProviderMode;
  /** True only for a live provider with production credentials and approved onboarding. Never set for mock. */
  readonly live: boolean;
  readonly capabilities: ConversionProviderCapabilities;
  getQuote(req: ProviderQuoteRequest): Promise<ProviderQuote>;
  execute(req: ProviderExecuteRequest): Promise<ProviderExecutionResult>;
  readBack(req: ProviderReadRequest): Promise<ProviderReadResult>;
}

export const CONVERSION_RECEIPT_VERSION = "envelope-conversion-receipt/1" as const;

export type ConversionReceipt = {
  v: typeof CONVERSION_RECEIPT_VERSION;
  conversionId: string;
  orgId: string;
  quoteId: string;
  quoteFingerprint: string;
  provider: { id: string; label: string; mode: ProviderMode; live: boolean };
  owner: { kind: "organization" | "agent"; id: string };
  from: { assetId: string; amountAtomic: string; amount: string };
  to: { assetId: string; amountAtomic: string; amount: string };
  fee: { assetId: string; amountAtomic: string; amount: string };
  rate: { numerator: string; denominator: string };
  minToAtomic: string;
  slippageBps: number;
  receivedAtomic: string;
  providerRef: string | null;
  providerStatus: string | null;
  settlementEntryId: number;
  issuedAt: string;
  gateway: string;
  verification: { offline: string[]; external: string[]; note: string };
  sig: string;
};

export type ConversionReceiptBody = Omit<ConversionReceipt, "sig">;
