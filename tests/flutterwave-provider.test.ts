/** Flutterwave adapter boundary tests: config gates and fail-closed response mapping with a fake transport. */
import { describe, expect, it } from "vitest";
import {
  ConversionError, FlutterwaveConversionProvider, FlutterwaveTransportError, flutterwaveConfigFromEnv,
  flutterwaveConfigured, getConversionProvider, listConversionProviders, validateProviderQuote,
  type FlutterwaveConfig, type FlutterwaveExecutionStatus, type FlutterwaveRawExecution, type FlutterwaveRawQuote,
  type FlutterwaveRawRead, type FlutterwaveTransport, type ProviderQuote,
} from "../lib/conversion";

const NOW = new Date("2026-12-18T12:00:00.000Z");
const SANDBOX: FlutterwaveConfig = {
  clientId: "test-client-id", clientSecret: "test-client-secret", env: "sandbox", baseUrl: "https://sandbox.invalid/flutterwave", liveApproved: false,
};

function quoteFixture(): ProviderQuote {
  return {
    provider: "flutterwave", providerQuoteId: "fwq_1", mode: "sandbox",
    fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000",
    feeAtomic: "750", feeAssetId: "fiat:NGN", toAmountAtomic: "995000",
    rateNumerator: "20", rateDenominator: "3", minToAtomic: "990025", slippageBps: 50,
    expiresAt: "2026-12-18T13:00:00.000Z",
  };
}

function fakeTransport(overrides: Partial<FlutterwaveTransport> = {}) {
  const calls = { quote: 0, execute: 0, read: 0 };
  const transport: FlutterwaveTransport = {
    async getQuote() {
      calls.quote++;
      const raw: FlutterwaveRawQuote = {
        id: "fwq_1", from_asset: "fiat:NGN", to_asset: "stablecoin:USDC:solana",
        from_amount_atomic: "150000", fee_atomic: "750", fee_asset: "fiat:NGN", to_amount_atomic: "995000",
        rate_numerator: "20", rate_denominator: "3", min_to_atomic: "990025", slippage_bps: 50,
        expires_at: "2026-12-18T13:00:00.000Z", provider_status: "QUOTED",
      };
      return raw;
    },
    async execute() {
      calls.execute++;
      const raw: FlutterwaveRawExecution = { id: "fw_ref_1", reference: "ref-1", status: "SETTLED", received_atomic: "995000", fee_atomic: "750", provider_status: "SETTLED" };
      return raw;
    },
    async readBack() {
      calls.read++;
      const raw: FlutterwaveRawRead = { id: "fw_ref_1", status: "SETTLED", received_atomic: "995000", fee_atomic: "750", provider_status: "SETTLED" };
      return raw;
    },
    ...overrides,
  };
  return { transport, calls };
}

describe("Flutterwave configuration and safety gates", () => {
  it("refuses to configure without explicit credentials and refuses live mode without approval", () => {
    expect(() => flutterwaveConfigFromEnv({})).toThrow(ConversionError);
    expect(flutterwaveConfigured({})).toBe(false);
    expect(() => flutterwaveConfigFromEnv({ FLUTTERWAVE_CLIENT_ID: "a", FLUTTERWAVE_CLIENT_SECRET: "b" })).toThrow(/FLUTTERWAVE_BASE_URL/);
    const sandbox = flutterwaveConfigFromEnv({ FLUTTERWAVE_CLIENT_ID: "a", FLUTTERWAVE_CLIENT_SECRET: "b", FLUTTERWAVE_BASE_URL: "https://sandbox.invalid", FLUTTERWAVE_ENV: "sandbox" });
    expect(sandbox).toMatchObject({ env: "sandbox", liveApproved: false });
    expect(() => flutterwaveConfigFromEnv({ FLUTTERWAVE_CLIENT_ID: "a", FLUTTERWAVE_CLIENT_SECRET: "b", FLUTTERWAVE_BASE_URL: "https://sandbox.invalid", FLUTTERWAVE_ENV: "production" })).toThrow(/FLUTTERWAVE_ENV must be/);
    expect(flutterwaveConfigured({ FLUTTERWAVE_CLIENT_ID: "a", FLUTTERWAVE_CLIENT_SECRET: "b", FLUTTERWAVE_BASE_URL: "https://sandbox.invalid" })).toBe(true);
    expect(() => flutterwaveConfigFromEnv({ FLUTTERWAVE_CLIENT_ID: "a", FLUTTERWAVE_CLIENT_SECRET: "b", FLUTTERWAVE_BASE_URL: "https://api.invalid", FLUTTERWAVE_ENV: "live" })).toThrow(/Live Flutterwave conversions are disabled/);
    const approved = flutterwaveConfigFromEnv({ FLUTTERWAVE_CLIENT_ID: "a", FLUTTERWAVE_CLIENT_SECRET: "b", FLUTTERWAVE_BASE_URL: "https://api.invalid", FLUTTERWAVE_ENV: "live", ENVELOPE_ALLOW_LIVE_CONVERSIONS: "1" });
    expect(approved).toMatchObject({ env: "live", liveApproved: true });
    expect(() => new FlutterwaveConversionProvider({ ...SANDBOX, env: "live", liveApproved: false }, fakeTransport().transport)).toThrow(/Live Flutterwave mode is disabled/);
  });

  it("is registered but refuses to run without an approved wire transport and never falls back to mock", () => {
    expect(listConversionProviders()).toEqual(expect.arrayContaining(["flutterwave", "mock"]));
    expect(() => getConversionProvider("flutterwave")).toThrow(/not configured|no verified wire transport/i);
    expect(() => getConversionProvider("unknown-provider")).toThrow(/Unknown conversion provider/);
  });
});

describe("Flutterwave adapter mapping (fixtures, no live calls)", () => {
  it("maps a candidate-pair quote and lets the shared validator verify exact arithmetic", async () => {
    const { transport, calls } = fakeTransport();
    const provider = new FlutterwaveConversionProvider(SANDBOX, transport);
    expect(provider.id).toBe("flutterwave");
    expect(provider.mode).toBe("sandbox");
    expect(provider.live).toBe(false);
    const request = { orgId: "org-1", fromAssetId: "fiat:NGN", toAssetId: "stablecoin:USDC:solana", fromAmountAtomic: "150000" };
    const quote = await provider.getQuote(request);
    expect(calls.quote).toBe(1);
    expect(quote).toMatchObject({ provider: "flutterwave", mode: "sandbox", providerQuoteId: "fwq_1", feeAssetId: "fiat:NGN" });
    expect(quote.raw).toMatchObject({ transport: "injected", sandboxVerified: false });
    const validated = validateProviderQuote({ provider, request, quote, now: NOW });
    expect(validated.toAtomic).toBe(995000n);
    await expect(provider.getQuote({ ...request, toAssetId: "stablecoin:USDC:ethereum" })).rejects.toMatchObject({ code: "UNSUPPORTED_PAIR" });
    expect(calls.quote).toBe(1); // refused before transport
  });

  it("maps execution statuses fail-closed: only an explicit settled status credits", async () => {
    const cases: Array<{ status: FlutterwaveExecutionStatus; kind: string; errorCode?: string }> = [
      { status: "SETTLED", kind: "accepted" },
      { status: "COMPLETED", kind: "accepted" },
      { status: "PENDING", kind: "accepted" },
      { status: "PROCESSING", kind: "accepted" },
      { status: "SUBMITTED", kind: "accepted" },
      { status: "REJECTED", kind: "rejected" },
      { status: "DECLINED", kind: "rejected" },
      { status: "FAILED", kind: "failed" },
      { status: "SOMETHING_NEW", kind: "lost_response" },
    ];
    for (const c of cases) {
      const { transport } = fakeTransport({
        async execute() { return { id: "fw_ref_1", reference: "ref-1", status: c.status, received_atomic: c.kind === "accepted" ? "995000" : undefined, fee_atomic: "750", provider_status: c.status, error_code: c.errorCode }; },
      });
      const provider = new FlutterwaveConversionProvider(SANDBOX, transport);
      const out = await provider.execute({ reference: "ref-1", conversionId: "conv-1", quote: quoteFixture() });
      expect(out.kind).toBe(c.kind);
      if (c.status === "COMPLETED" || c.status === "SETTLED") expect(out).toMatchObject({ kind: "accepted", status: "settled" });
      if (c.status === "SOMETHING_NEW") expect(out).not.toMatchObject({ kind: "accepted", status: "settled" });
    }
    const timeoutProvider = new FlutterwaveConversionProvider(SANDBOX, fakeTransport({ async execute() { throw new FlutterwaveTransportError("TIMEOUT", "request timed out"); } }).transport);
    await expect(timeoutProvider.execute({ reference: "ref-1", conversionId: "conv-1", quote: quoteFixture() })).resolves.toEqual({ kind: "timeout" });
    const lostProvider = new FlutterwaveConversionProvider(SANDBOX, fakeTransport({ async execute() { throw new FlutterwaveTransportError("LOST_RESPONSE", "connection reset"); } }).transport);
    await expect(lostProvider.execute({ reference: "ref-1", conversionId: "conv-1", quote: quoteFixture() })).resolves.toEqual({ kind: "lost_response" });
    const pairCheck = fakeTransport();
    const pairProvider = new FlutterwaveConversionProvider(SANDBOX, pairCheck.transport);
    await expect(pairProvider.execute({ reference: "ref-1", conversionId: "conv-1", quote: { ...quoteFixture(), toAssetId: "stablecoin:USDC:ethereum" } })).rejects.toMatchObject({ code: "UNSUPPORTED_PAIR" });
    expect(pairCheck.calls.execute).toBe(0);
    const noId = new FlutterwaveConversionProvider(SANDBOX, fakeTransport({ async execute() { return { id: "", status: "SETTLED", received_atomic: "995000" }; } }).transport);
    await expect(noId.execute({ reference: "ref-1", conversionId: "conv-1", quote: quoteFixture() })).resolves.toEqual({ kind: "lost_response" });
  });

  it("maps read-back statuses and fails closed on unknown or incomplete provider statuses", async () => {
    const cases: Array<{ status: string; kind: string }> = [
      { status: "PENDING", kind: "pending" },
      { status: "CONFIRMING", kind: "confirming" },
      { status: "SETTLED", kind: "settled" },
      { status: "REJECTED", kind: "rejected" },
      { status: "FAILED", kind: "failed" },
      { status: "REVERSED", kind: "reversed" },
      { status: "REFUNDED", kind: "reversed" },
      { status: "NOT_FOUND", kind: "not_found" },
      { status: "INCOMPLETE", kind: "incomplete" },
      { status: "SOMETHING_NEW", kind: "incomplete" },
    ];
    for (const c of cases) {
      const { transport } = fakeTransport({
        async readBack() { return { id: "fw_ref_1", status: c.status, received_atomic: c.status === "SETTLED" ? "995000" : null, fee_atomic: "750", provider_status: c.status }; },
      });
      const provider = new FlutterwaveConversionProvider(SANDBOX, transport);
      const out = await provider.readBack({ reference: "ref-1", conversionId: "conv-1", providerRef: "fw_ref_1", providerQuoteId: "fwq_1" });
      expect(out.kind).toBe(c.kind);
      if (c.kind === "incomplete") expect(out).not.toMatchObject({ kind: "settled" });
    }
    const missingStatus = new FlutterwaveConversionProvider(SANDBOX, fakeTransport({ async readBack() { return { id: "fw_ref_1", status: "" }; } }).transport);
    await expect(missingStatus.readBack({ reference: "ref-1", conversionId: "conv-1", providerRef: "fw_ref_1", providerQuoteId: "fwq_1" })).resolves.toMatchObject({ kind: "incomplete" });
    const timeout = new FlutterwaveConversionProvider(SANDBOX, fakeTransport({ async readBack() { throw new FlutterwaveTransportError("TIMEOUT", "timed out"); } }).transport);
    await expect(timeout.readBack({ reference: "ref-1", conversionId: "conv-1", providerRef: "fw_ref_1", providerQuoteId: "fwq_1" })).resolves.toEqual({ kind: "timeout" });
  });
});
