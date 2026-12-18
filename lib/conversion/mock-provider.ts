/**
 * Deterministic mock conversion provider (Phase 2).
 *
 * This simulator is not a real provider and never claims to be: `mode: "mock"`, `live: false`, and every
 * quote/result says so. It knows a small fixed table of asset pairs with exact integer rates, charges a
 * fixed basis-point fee and returns deterministic quotes. Tests can inject its clock and choose a
 * scenario to exercise failure and recovery paths.
 *
 * Supported pairs (all declared by exact asset id; a different network is a different asset and is
 * refused):
 *   fiat:NGN            → stablecoin:USDC:solana   rate 20/3    (1,500 NGN = 1 USDC)
 *   fiat:NGN            → stablecoin:USDT:solana   rate 20/3
 *   stablecoin:USDC:solana → fiat:NGN              rate 29/200  (1 USDC = 1,450 NGN)
 *   fiat:USD            → stablecoin:USDC:base      rate 10000/1 (1 USD = 1 USDC)
 *   stablecoin:USDC:base → fiat:USD                rate 1/10000
 *   stablecoin:USDC:solana → stablecoin:USDT:solana rate 1/1
 */
import { parseAtomic, requireAssetById } from "../assets";
import {
  ConversionError, type ConversionAssetPair, type ConversionProvider, type ConversionProviderCapabilities,
  type ProviderExecuteRequest, type ProviderExecutionResult, type ProviderQuote, type ProviderQuoteRequest, type ProviderReadRequest, type ProviderReadResult,
} from "./types";
import { quoteFingerprint } from "./validation";

export type MockConversionScenario =
  | "instant_settle"
  | "pending"
  | "confirming"
  | "reject"
  | "timeout"
  | "lost_response"
  | "fee_too_high"
  | "slippage_outside"
  | "partial_result"
  | "reversed_on_read"
  | "changed_quote";

type PairDef = { fromAssetId: string; toAssetId: string; rateNumerator: bigint; rateDenominator: bigint };

const PAIRS: readonly PairDef[] = [
  { fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", rateNumerator: 20n, rateDenominator: 3n },
  { fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDT:solana", rateNumerator: 20n, rateDenominator: 3n },
  { fromAssetId: "stablecoin:USDC:solana", toAssetId: "fiat:NGN", rateNumerator: 29n, rateDenominator: 200n },
  { fromAssetId: "fiat:USD", toAssetId: "stablecoin:USDC:base", rateNumerator: 10_000n, rateDenominator: 1n },
  { fromAssetId: "stablecoin:USDC:base", toAssetId: "fiat:USD", rateNumerator: 1n, rateDenominator: 10_000n },
  { fromAssetId: "stablecoin:USDC:solana", toAssetId: "stablecoin:USDT:solana", rateNumerator: 1n, rateDenominator: 1n },
];

export const MOCK_PROVIDER_ID = "mock";

export type MockConversionProviderOptions = {
  now?: () => Date;
  feeBps?: number;
  slippageBps?: number;
  ttlMs?: number;
  scenario?: MockConversionScenario;
};

export class MockConversionProvider implements ConversionProvider {
  readonly id = MOCK_PROVIDER_ID;
  readonly label = "Deterministic mock conversion provider (simulation only)";
  readonly mode = "mock" as const;
  readonly live = false;
  readonly capabilities: ConversionProviderCapabilities = {
    pairs: PAIRS.map((p): ConversionAssetPair => ({ fromAssetId: p.fromAssetId, toAssetId: p.toAssetId })),
    quote: true,
    execute: true,
    readBack: true,
    reversal: true,
    note: "Local deterministic simulator. No funds or provider calls exist outside this process; never a live integration.",
  };

  private readonly now: () => Date;
  private readonly feeBps: number;
  private readonly defaultSlippageBps: number;
  private readonly ttlMs: number;
  private scenario: MockConversionScenario;
  private counter = 0;
  private readonly quotes = new Map<string, ProviderQuote>();
  private readonly executions = new Map<string, ProviderExecutionResult>();
  private readonly outcomes = new Map<string, ProviderReadResult>();
  private readonly readQueues = new Map<string, ProviderReadResult[]>();

  constructor(options: MockConversionProviderOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.feeBps = options.feeBps ?? 50;
    this.defaultSlippageBps = options.slippageBps ?? 50;
    this.ttlMs = options.ttlMs ?? 60_000;
    this.scenario = options.scenario ?? "instant_settle";
    if (!Number.isInteger(this.feeBps) || this.feeBps < 0 || this.feeBps > 10_000) throw new ConversionError("INVALID_PROVIDER_CONFIG", "Mock feeBps must be an integer from 0 to 10000.");
    if (!Number.isInteger(this.defaultSlippageBps) || this.defaultSlippageBps < 0 || this.defaultSlippageBps > 10_000) throw new ConversionError("INVALID_PROVIDER_CONFIG", "Mock slippageBps must be an integer from 0 to 10000.");
  }

  /** Tests: choose the execution scenario for subsequent calls. */
  setScenario(scenario: MockConversionScenario): void {
    this.scenario = scenario;
  }

  /** Tests: change a stored quote so a later execution sees a changed quote. */
  reviseQuote(providerQuoteId: string, changes: Partial<Pick<ProviderQuote, "toAmountAtomic" | "minToAtomic" | "feeAtomic" | "expiresAt">>): void {
    const q = this.quotes.get(providerQuoteId);
    if (!q) throw new ConversionError("UNKNOWN_QUOTE", `No mock quote ${providerQuoteId}.`, 404);
    this.quotes.set(providerQuoteId, { ...q, ...changes });
  }

  /** Tests: complete a pending/confirming conversion with a read-back result. */
  complete(reference: string, result: ProviderReadResult): void {
    this.outcomes.set(reference, result);
    if (result.kind === "settled") {
      this.executions.set(reference, {
        kind: "accepted", providerRef: result.providerRef, status: "settled",
        receivedAtomic: result.receivedAtomic, feeAtomic: result.feeAtomic, providerStatus: result.providerStatus,
      });
    } else if (result.kind === "rejected") {
      this.executions.set(reference, { kind: "rejected", code: result.code, message: result.message, providerStatus: result.providerStatus });
    } else if (result.kind === "failed") {
      this.executions.set(reference, { kind: "rejected", code: result.code ?? "PROVIDER_FAILED", message: result.message, providerStatus: result.providerStatus });
    }
  }

  /** Tests: queue read-back results to simulate delayed or out-of-order provider events. */
  setReadQueue(reference: string, results: ProviderReadResult[]): void {
    this.readQueues.set(reference, [...results]);
  }

  async getQuote(req: ProviderQuoteRequest): Promise<ProviderQuote> {
    const from = safeAsset(req.fromAssetId, "Source");
    const to = safeAsset(req.toAssetId, "Destination");
    if (from.id === to.id) throw new ConversionError("UNSUPPORTED_PAIR", "A conversion needs two different assets.");
    const pair = PAIRS.find((p) => p.fromAssetId === from.id && p.toAssetId === to.id);
    if (!pair) throw new ConversionError("UNSUPPORTED_PAIR", `The mock provider does not support ${from.id} → ${to.id}.`);
    let fromAtomic: bigint;
    try {
      fromAtomic = parseAtomic(req.fromAmountAtomic);
    } catch {
      throw new ConversionError("INVALID_AMOUNT", "The source amount must be a plain positive integer string in atomic units.");
    }
    if (fromAtomic <= 0n) throw new ConversionError("INVALID_AMOUNT", "The source amount must be greater than zero.");
    const feeAtomic = (fromAtomic * BigInt(this.feeBps)) / 10_000n;
    const net = fromAtomic - feeAtomic;
    const toAtomic = (net * pair.rateNumerator) / pair.rateDenominator;
    if (toAtomic <= 0n) throw new ConversionError("QUOTE_TOO_SMALL", "The amount is too small to convert.");
    const minToAtomic = toAtomic - (toAtomic * BigInt(this.defaultSlippageBps)) / 10_000n;
    const now = this.now();
    const expiresAt = new Date(now.getTime() + this.ttlMs);
    const quoteId = `mockq_${quoteFingerprint({
      provider: this.id, providerQuoteId: `${now.getTime()}-${this.counter++}`, mode: this.mode,
      fromAssetId: from.id, toAssetId: to.id, fromAmountAtomic: fromAtomic.toString(),
      feeAtomic: feeAtomic.toString(), feeAssetId: from.id, toAmountAtomic: toAtomic.toString(),
      rateNumerator: pair.rateNumerator.toString(), rateDenominator: pair.rateDenominator.toString(),
      minToAtomic: minToAtomic.toString(), slippageBps: this.defaultSlippageBps, expiresAt: expiresAt.toISOString(),
    }).slice(0, 20)}`;
    const quote: ProviderQuote = {
      provider: this.id, providerQuoteId: quoteId, mode: this.mode,
      fromAssetId: from.id, toAssetId: to.id, fromAmountAtomic: fromAtomic.toString(),
      feeAtomic: feeAtomic.toString(), feeAssetId: from.id, toAmountAtomic: toAtomic.toString(),
      rateNumerator: pair.rateNumerator.toString(), rateDenominator: pair.rateDenominator.toString(),
      minToAtomic: minToAtomic.toString(), slippageBps: this.defaultSlippageBps,
      expiresAt: expiresAt.toISOString(),
      raw: { simulator: true, pair: `${from.id}->${to.id}`, feeBps: this.feeBps },
    };
    this.quotes.set(quoteId, quote);
    return quote;
  }

  private providerRef(reference: string): string {
    return `mock_${quoteFingerprint({
      provider: this.id, providerQuoteId: reference, mode: this.mode, fromAssetId: "-", toAssetId: "-", fromAmountAtomic: "0",
      feeAtomic: "0", feeAssetId: "-", toAmountAtomic: "0", rateNumerator: "1", rateDenominator: "1", minToAtomic: "0", slippageBps: 0, expiresAt: "0",
    }).slice(0, 16)}`;
  }

  async execute(req: ProviderExecuteRequest): Promise<ProviderExecutionResult> {
    const stored = this.quotes.get(req.quote.providerQuoteId);
    if (!stored) return { kind: "rejected", code: "UNKNOWN_QUOTE", message: "The mock provider has no record of that quote.", providerStatus: "REJECTED" };
    if (quoteFingerprint(stored) !== quoteFingerprint(req.quote) || this.scenario === "changed_quote") {
      return { kind: "rejected", code: "QUOTE_CHANGED", message: "The provider quote changed before execution.", providerStatus: "REJECTED" };
    }
    const prior = this.executions.get(req.reference);
    if (prior) return prior; // idempotent: the same reference is the same operation

    const ref = this.providerRef(req.reference);
    const feeAtomic = stored.feeAtomic;
    const toAtomic = stored.toAmountAtomic;
    const settled = (receivedAtomic: string | null, fee: string | null, providerStatus = "SETTLED"): ProviderExecutionResult => ({
      kind: "accepted", providerRef: ref, status: "settled", receivedAtomic, feeAtomic: fee, providerStatus, raw: { simulator: true },
    });
    let result: ProviderExecutionResult;
    let actual: ProviderExecutionResult;
    switch (this.scenario) {
      case "reject":
        actual = { kind: "rejected", code: "PROVIDER_DECLINED", message: "The simulated provider declined the conversion.", providerStatus: "REJECTED" };
        result = actual;
        break;
      case "timeout":
        result = { kind: "timeout" };
        actual = result;
        break;
      case "lost_response":
        actual = settled(toAtomic, feeAtomic);
        result = { kind: "lost_response", providerRef: ref };
        break;
      case "pending":
        actual = { kind: "accepted", providerRef: ref, status: "pending", providerStatus: "PENDING" };
        result = actual;
        break;
      case "confirming":
        actual = { kind: "accepted", providerRef: ref, status: "confirming", providerStatus: "CONFIRMING" };
        result = actual;
        break;
      case "fee_too_high":
        actual = settled(toAtomic, (BigInt(feeAtomic) + (BigInt(feeAtomic) > 0n ? 1n : 100n)).toString(), "SETTLED_FEE_CHANGED");
        result = actual;
        break;
      case "slippage_outside": {
        const below = BigInt(stored.minToAtomic) > 0n ? BigInt(stored.minToAtomic) - 1n : 0n;
        actual = settled(below.toString(), feeAtomic, "SETTLED_SLIPPAGE");
        result = actual;
        break;
      }
      case "partial_result":
        actual = settled(null, null, "SETTLED_INCOMPLETE");
        result = actual;
        break;
      case "reversed_on_read":
        actual = settled(toAtomic, feeAtomic);
        result = actual;
        this.outcomes.set(req.reference, { kind: "reversed", reason: "Simulated provider reversal after settlement.", providerStatus: "REVERSED" });
        break;
      case "instant_settle":
      default:
        actual = settled(toAtomic, feeAtomic);
        result = actual;
        break;
    }
    this.executions.set(req.reference, actual);
    if (result.kind === "rejected" || result.kind === "timeout") {
      this.outcomes.set(req.reference, result.kind === "rejected"
        ? { kind: "rejected", code: result.code, message: result.message, providerStatus: result.providerStatus }
        : { kind: "timeout" });
    } else if (actual.kind === "accepted") {
      if (actual.status === "settled") {
        this.outcomes.set(req.reference, {
          kind: "settled", providerRef: actual.providerRef, receivedAtomic: actual.receivedAtomic ?? null,
          feeAtomic: actual.feeAtomic ?? null, providerStatus: actual.providerStatus, raw: actual.raw,
        });
      } else {
        this.outcomes.set(req.reference, {
          kind: actual.status === "confirming" ? "confirming" : "pending",
          providerRef: actual.providerRef, providerStatus: actual.providerStatus,
        });
      }
    }
    return result;
  }

  async readBack(req: ProviderReadRequest): Promise<ProviderReadResult> {
    const queue = this.readQueues.get(req.reference);
    if (queue && queue.length > 0) return queue.shift()!;
    const outcome = this.outcomes.get(req.reference);
    if (outcome) return outcome;
    return { kind: "not_found" };
  }
}

function safeAsset(id: string, what: string) {
  try {
    return requireAssetById(id);
  } catch (e) {
    throw new ConversionError("UNSUPPORTED_ASSET", `${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
