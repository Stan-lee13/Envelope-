/**
 * Flutterwave conversion adapter boundary (Phase 3).
 *
 * Provider evaluation selected Flutterwave as the first candidate (see docs/PROVIDER_EVALUATION.md):
 * documented NGN support, stablecoin networks including Solana and Base, and separate conversion and
 * external-transfer flows. No live credentials, approved sandbox account or written onboarding approval
 * exist in this repository, so this file ships a strict adapter boundary and contract tests, NOT a claim
 * of a live or sandbox-tested integration.
 *
 * What is implemented:
 *   • config is read only from explicit environment variables; missing credentials refuse before any call;
 *   • live mode is refused unless legal/partner approval is recorded (`ENVELOPE_ALLOW_LIVE_CONVERSIONS=1`);
 *   • pair support is an explicit allow-list of exact asset ids (NGN ↔ USDC on Solana);
 *   • provider responses are mapped fail-closed: an unknown status never becomes settled;
 *   • the wire-level transport is injected (`FlutterwaveTransport`); no guessed endpoint or auth flow is
 *     baked in. A real HTTP transport needs an approved sandbox account and verified API documentation.
 *
 * Contract tests use a fake transport with normalised fixture payloads. They prove the mapping and safety
 * gates, not that Flutterwave's live sandbox accepted a request.
 */
import { parseAtomic, requireAssetById } from "../assets";
import {
  ConversionError, type ConversionAssetPair, type ConversionProvider, type ConversionProviderCapabilities,
  type ProviderExecuteRequest, type ProviderExecutionResult, type ProviderMode, type ProviderQuote,
  type ProviderQuoteRequest, type ProviderReadRequest, type ProviderReadResult,
} from "./types";

export type FlutterwaveEnv = "sandbox" | "live";

export type FlutterwaveConfig = {
  clientId: string;
  clientSecret: string;
  env: FlutterwaveEnv;
  baseUrl: string;
  /** Only true when live mode was explicitly approved by configuration. */
  liveApproved: boolean;
};

type EnvMap = Record<string, string | undefined>;

export function flutterwaveConfigFromEnv(env: EnvMap = process.env): FlutterwaveConfig {
  const clientId = (env.FLUTTERWAVE_CLIENT_ID ?? "").trim();
  const clientSecret = (env.FLUTTERWAVE_CLIENT_SECRET ?? "").trim();
  const baseUrl = (env.FLUTTERWAVE_BASE_URL ?? "").trim();
  if (!clientId || !clientSecret || !baseUrl) {
    throw new ConversionError("PROVIDER_NOT_CONFIGURED", "Flutterwave is not configured. Set FLUTTERWAVE_CLIENT_ID, FLUTTERWAVE_CLIENT_SECRET and FLUTTERWAVE_BASE_URL from an approved sandbox account.", 503);
  }
  const requestedEnv = (env.FLUTTERWAVE_ENV ?? "sandbox").trim().toLowerCase();
  if (requestedEnv !== "sandbox" && requestedEnv !== "live") {
    throw new ConversionError("INVALID_PROVIDER_CONFIG", "FLUTTERWAVE_ENV must be 'sandbox' or 'live'.", 503);
  }
  const requestedLive = requestedEnv === "live";
  const liveApproved = env.ENVELOPE_ALLOW_LIVE_CONVERSIONS === "1";
  if (requestedLive && !liveApproved) {
    throw new ConversionError("LIVE_NOT_ENABLED", "Live Flutterwave conversions are disabled. Legal/partner approval and ENVELOPE_ALLOW_LIVE_CONVERSIONS=1 are required.", 503);
  }
  return { clientId, clientSecret, env: requestedLive ? "live" : "sandbox", baseUrl, liveApproved };
}

export function flutterwaveConfigured(env: EnvMap = process.env): boolean {
  try { flutterwaveConfigFromEnv(env); return true; } catch { return false; }
}

export type FlutterwaveTransportErrorCode = "TIMEOUT" | "LOST_RESPONSE" | "REJECTED" | "NOT_FOUND" | "UNAVAILABLE";
export class FlutterwaveTransportError extends Error {
  constructor(public readonly code: FlutterwaveTransportErrorCode, message: string) {
    super(message);
    this.name = "FlutterwaveTransportError";
  }
}

/** Normalised quote payload the transport must return after translating Flutterwave's own response. */
export type FlutterwaveRawQuote = {
  id: string;
  from_asset: string;
  to_asset: string;
  from_amount_atomic: string;
  fee_atomic: string;
  fee_asset?: string;
  to_amount_atomic: string;
  rate_numerator: string;
  rate_denominator: string;
  min_to_atomic: string;
  slippage_bps: number;
  expires_at: string;
  provider_status?: string;
};

export type FlutterwaveExecutionStatus = "SUBMITTED" | "PENDING" | "CONFIRMING" | "PROCESSING" | "SETTLED" | "COMPLETED" | "REJECTED" | "DECLINED" | "FAILED" | string;

export type FlutterwaveRawExecution = {
  id: string;
  reference?: string;
  status: FlutterwaveExecutionStatus;
  received_atomic?: string | null;
  fee_atomic?: string | null;
  provider_status?: string;
  error_code?: string;
  error_message?: string;
};

export type FlutterwaveRawRead = {
  id?: string;
  status: FlutterwaveExecutionStatus | "REVERSED" | "REFUNDED" | "NOT_FOUND" | "INCOMPLETE" | string;
  received_atomic?: string | null;
  fee_atomic?: string | null;
  provider_status?: string;
  error_code?: string;
  error_message?: string;
  detail?: string;
};

/**
 * Wire boundary. A real implementation translates neutral requests to the approved Flutterwave sandbox
 * API and back. Tests inject a fake; no unverified endpoint or auth assumption is shipped here.
 */
export interface FlutterwaveTransport {
  getQuote(input: { config: FlutterwaveConfig; request: ProviderQuoteRequest }): Promise<FlutterwaveRawQuote>;
  execute(input: { config: FlutterwaveConfig; reference: string; conversionId: string; quote: ProviderQuote }): Promise<FlutterwaveRawExecution>;
  readBack(input: { config: FlutterwaveConfig; reference: string; providerRef: string | null; providerQuoteId: string }): Promise<FlutterwaveRawRead>;
}

/** Candidate pairs from public documentation only; confirm each in the approved sandbox before live use. */
export const FLUTTERWAVE_CANDIDATE_PAIRS: readonly ConversionAssetPair[] = [
  { fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana" },
  { fromAssetId: "stablecoin:USDC:solana", toAssetId: "fiat:NGN" },
];

export class FlutterwaveConversionProvider implements ConversionProvider {
  readonly id = "flutterwave";
  readonly label: string;
  readonly mode: ProviderMode;
  readonly live: boolean;
  readonly capabilities: ConversionProviderCapabilities;

  constructor(private readonly config: FlutterwaveConfig, private readonly transport: FlutterwaveTransport) {
    if (config.env === "live" && !config.liveApproved) {
      throw new ConversionError("LIVE_NOT_ENABLED", "Live Flutterwave mode is disabled without explicit approval.", 503);
    }
    this.mode = config.env === "live" ? "live" : "sandbox";
    this.live = this.mode === "live";
    this.label = `Flutterwave (${this.mode}; adapter boundary only — no live sandbox verification in this build)`;
    this.capabilities = {
      pairs: FLUTTERWAVE_CANDIDATE_PAIRS.map((p) => ({ ...p })),
      quote: true, execute: true, readBack: true, reversal: true,
      note: "Adapter boundary for an approved Flutterwave sandbox account. Candidate pairs NGN ↔ USDC on Solana; response mapping is contract-tested with fixtures, not verified against a live sandbox.",
    };
  }

  private assertPair(from: string, to: string): void {
    try {
      const a = requireAssetById(from);
      const b = requireAssetById(to);
      if (!this.capabilities.pairs.some((p) => p.fromAssetId === a.id && p.toAssetId === b.id)) {
        throw new ConversionError("UNSUPPORTED_PAIR", `Flutterwave does not declare ${from} → ${to}.`);
      }
    } catch (e) {
      if (e instanceof ConversionError) throw e;
      throw new ConversionError("UNSUPPORTED_ASSET", e instanceof Error ? e.message : String(e));
    }
  }

  async getQuote(req: ProviderQuoteRequest): Promise<ProviderQuote> {
    this.assertPair(req.fromAssetId, req.toAssetId);
    let raw: FlutterwaveRawQuote;
    try {
      raw = await this.transport.getQuote({ config: this.config, request: req });
    } catch (e) {
      if (e instanceof ConversionError) throw e;
      if (e instanceof FlutterwaveTransportError) throw new ConversionError(`PROVIDER_${e.code}`, `Flutterwave quote failed: ${e.message}`, 502);
      throw new ConversionError("PROVIDER_UNAVAILABLE", `Flutterwave quote failed: ${e instanceof Error ? e.message : String(e)}`, 502);
    }
    if (!raw || typeof raw.id !== "string" || !raw.id.trim()) throw new ConversionError("INVALID_PROVIDER_RESPONSE", "Flutterwave returned a quote without an id.", 502);
    return {
      provider: this.id, providerQuoteId: raw.id, mode: this.mode,
      fromAssetId: raw.from_asset, toAssetId: raw.to_asset, fromAmountAtomic: raw.from_amount_atomic,
      feeAtomic: raw.fee_atomic, feeAssetId: raw.fee_asset ?? req.fromAssetId, toAmountAtomic: raw.to_amount_atomic,
      rateNumerator: raw.rate_numerator, rateDenominator: raw.rate_denominator, minToAtomic: raw.min_to_atomic,
      slippageBps: raw.slippage_bps, expiresAt: raw.expires_at,
      raw: { ...raw, transport: "injected", sandboxVerified: false } as unknown as Record<string, unknown>,
    };
  }

  async execute(req: ProviderExecuteRequest): Promise<ProviderExecutionResult> {
    this.assertPair(req.quote.fromAssetId, req.quote.toAssetId);
    let raw: FlutterwaveRawExecution;
    try {
      raw = await this.transport.execute({ config: this.config, reference: req.reference, conversionId: req.conversionId, quote: req.quote });
    } catch (e) {
      if (e instanceof FlutterwaveTransportError) {
        if (e.code === "TIMEOUT") return { kind: "timeout" };
        if (e.code === "LOST_RESPONSE") return { kind: "lost_response" };
        if (e.code === "REJECTED") return { kind: "rejected", code: "PROVIDER_DECLINED", message: e.message };
        return { kind: "timeout" };
      }
      return { kind: "timeout" }; // unknown transport error: outcome unknown, never blindly failed/released
    }
    if (!raw || typeof raw.id !== "string" || !raw.id.trim()) {
      return { kind: "lost_response" }; // no provider reference: unknown outcome, park IN_DOUBT
    }
    const status = String(raw.status ?? "").trim().toUpperCase();
    const providerStatus = raw.provider_status ?? status;
    if (status === "SETTLED" || status === "COMPLETED") {
      return {
        kind: "accepted", providerRef: raw.id, status: "settled",
        receivedAtomic: raw.received_atomic ?? null, feeAtomic: raw.fee_atomic ?? null, providerStatus,
        raw: { ...raw, transport: "injected", sandboxVerified: false } as unknown as Record<string, unknown>,
      };
    }
    if (status === "PENDING" || status === "SUBMITTED" || status === "CONFIRMING" || status === "PROCESSING") {
      const mapped = status === "CONFIRMING" || status === "PROCESSING" ? "confirming" : status === "PENDING" ? "pending" : "submitted";
      return { kind: "accepted", providerRef: raw.id, status: mapped, providerStatus };
    }
    if (status === "REJECTED" || status === "DECLINED") {
      return { kind: "rejected", code: raw.error_code ?? "PROVIDER_DECLINED", message: raw.error_message ?? "Flutterwave declined the conversion.", providerStatus };
    }
    if (status === "FAILED") {
      return { kind: "failed", code: raw.error_code ?? "PROVIDER_FAILED", message: raw.error_message ?? "Flutterwave reported failure.", providerStatus };
    }
    // Unknown status: never interpret it as settlement.
    return { kind: "lost_response", providerRef: raw.id };
  }

  async readBack(req: ProviderReadRequest): Promise<ProviderReadResult> {
    let raw: FlutterwaveRawRead;
    try {
      raw = await this.transport.readBack({ config: this.config, reference: req.reference, providerRef: req.providerRef, providerQuoteId: req.providerQuoteId });
    } catch (e) {
      if (e instanceof FlutterwaveTransportError) {
        if (e.code === "TIMEOUT") return { kind: "timeout" };
        if (e.code === "NOT_FOUND") return { kind: "not_found" };
        return { kind: "incomplete", detail: `Flutterwave read-back failed: ${e.message}` };
      }
      return { kind: "timeout" };
    }
    if (!raw || typeof raw.status !== "string") return { kind: "incomplete", detail: "Flutterwave read-back returned no status." };
    const status = raw.status.trim().toUpperCase();
    const providerRef = raw.id ?? req.providerRef ?? undefined;
    const providerStatus = raw.provider_status ?? status;
    switch (status) {
      case "PENDING": return { kind: "pending", providerRef, providerStatus };
      case "CONFIRMING": case "PROCESSING": return { kind: "confirming", providerRef, providerStatus };
      case "SETTLED": case "COMPLETED":
        return { kind: "settled", providerRef: raw.id ?? req.providerRef ?? "", receivedAtomic: raw.received_atomic ?? null, feeAtomic: raw.fee_atomic ?? null, providerStatus };
      case "REJECTED": case "DECLINED":
        return { kind: "rejected", code: raw.error_code ?? "PROVIDER_DECLINED", message: raw.error_message ?? "Flutterwave declined the conversion.", providerStatus };
      case "FAILED":
        return { kind: "failed", code: raw.error_code ?? "PROVIDER_FAILED", message: raw.error_message ?? "Flutterwave reported failure.", providerStatus };
      case "REVERSED": case "REFUNDED":
        return { kind: "reversed", reason: raw.error_message ?? "Flutterwave reversed the conversion.", providerStatus };
      case "NOT_FOUND": return { kind: "not_found" };
      case "INCOMPLETE": return { kind: "incomplete", providerRef, detail: raw.detail ?? "Flutterwave returned an incomplete result.", providerStatus };
      default:
        // Unknown provider status fails closed: never settled, never released blindly.
        return { kind: "incomplete", providerRef, detail: `Unrecognised Flutterwave status ${JSON.stringify(raw.status)}.`, providerStatus };
    }
  }
}

/** Small helper for config + pair sanity in tests and callers. Accepts atomic strings only. */
export function flutterwavePairAmountOk(fromAssetId: string, amountAtomic: string): boolean {
  try {
    requireAssetById(fromAssetId);
    return parseAtomic(amountAtomic) > 0n;
  } catch {
    return false;
  }
}
