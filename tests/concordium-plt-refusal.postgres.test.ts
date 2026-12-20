/**
 * PLT payments are refused before reservation, signing or settlement (Approach A), and are not advertised as
 * supported. Only native CCD has complete settlement accounting.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useTestEnv } from "./helpers";
import { capabilities, readConfig } from "../lib/concordium/config";
import { merchantConfig } from "../lib/concordium/api";

const FACILITATOR = "https://facilitator.example";

describe("PLT refusal (pure configuration)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("does not advertise configured PLTs as supported payment assets and reports them as a problem", () => {
    const config = readConfig({
      ENVELOPE_CONCORDIUM_PLT_TESTNET: "eur:EURO:2", ENVELOPE_CONCORDIUM_FACILITATOR: FACILITATOR, ENVELOPE_CONCORDIUM_SIGNER: "mock",
    });
    const c = capabilities(config);
    expect(c.assets.map((a) => a.id)).toEqual(["ccd"]);
    expect(c.assetProblems.some((p) => /PLT settlement is not supported/.test(p))).toBe(true);
  });

  it("refuses a PLT merchant configuration", () => {
    const m = merchantConfig({
      ENVELOPE_CONCORDIUM_PLT_TESTNET: "eur:EURO:2", ENVELOPE_CONCORDIUM_FACILITATOR: FACILITATOR,
      ENVELOPE_X402_RESOURCE: "market-data", ENVELOPE_X402_PRICE_ATOMIC: "2500", ENVELOPE_X402_PAY_TO: "4merchant",
      ENVELOPE_X402_ASSET: "eur",
    });
    expect(m.enabled).toBe(false);
    expect(String(m.reason)).toMatch(/PLT/);
  });
});

const database = useTestEnv();
const enabled = Boolean(database && process.env.REAL_DATABASE_URL);
const d = enabled ? describe : describe.skip;

d("PLT refusal before reservation (real Postgres)", async () => {
  const { getDb } = await import("../lib/db");
  const schema = await import("../lib/db/schema");
  const { sql } = await import("drizzle-orm");
  const E = await import("../lib/envelope/core");
  const CC = await import("../lib/concordium/api");
  const { readNetworkConfig } = await import("../lib/concordium/config");
  const { signConcordiumIntent } = await import("../lib/concordium/intent");
  const { requirementsHash } = await import("../lib/concordium/x402");

  const RECIPIENT = "4merchanttestnet000000000000000000000";
  const ACCOUNT = "4buyertestnet000000000000000000000000";
  const RESOURCE = "/api/x402/market-data";

  beforeAll(async () => {
    const versions = (await getDb().execute(sql`select version() as v`)) as unknown as Array<{ v: string }>;
    if (/pglite/i.test(String(versions[0]?.v ?? ""))) throw new Error("Needs real Postgres.");
  });

  beforeEach(async () => {
    await getDb().execute(sql`truncate table concordium_payments, concordium_wallet_bindings, journal_postings, journal_entries, asset_balances, ledger_accounts, organizations, roots, blocks restart identity cascade`);
  });

  afterEach(() => vi.unstubAllEnvs());

  it("rejects a PLT payment before any reservation or payment record is created", async () => {
    vi.stubEnv("ENVELOPE_CONCORDIUM_PLT_TESTNET", "eur:EUR:2");
    vi.stubEnv("ENVELOPE_CONCORDIUM_FACILITATOR", FACILITATOR);
    const network = readNetworkConfig({ ENVELOPE_CONCORDIUM_PLT_TESTNET: "eur:EUR:2" });
    const principal = await E.generateKeyPair();
    const agent = await E.generateKeyPair();
    const notAfter = new Date(Date.now() + 60 * 60_000).toISOString();
    const chain = await E.seal(principal, { publicKey: agent.publicKey, label: "Buyer" }, {
      currency: "EUR", limit: 500_000, perPayment: 200_000, payees: [`ccd:${RECIPIENT}`], purposes: ["data"], notAfter, splits: 1,
    });
    const requirement = {
      scheme: "exact" as const, network: network.caip2, asset: "eur", payTo: RECIPIENT,
      maxAmountRequired: "2500", resource: RESOURCE, maxTimeoutSeconds: 120,
    };
    const signed = await signConcordiumIntent(chain, agent, network, requirement, {
      account: ACCOUNT, network: network.caip2, assetId: "eur", recipient: RECIPIENT, amountAtomic: "2500", resource: RESOURCE, purpose: "data",
    });
    expect(signed.request.requirementsHash).toBe(await requirementsHash(requirement));
    await getDb().insert(schema.concordiumWalletBindings).values({
      id: "cbind_plt_" + Math.random().toString(36).slice(2, 8), agentKey: agent.publicKey, network: network.id, account: ACCOUNT,
      challenge: { v: "envelope-concordium-binding/1" }, challengeHash: "ch_" + Math.random().toString(36).slice(2, 12),
      status: "VERIFIED", expiresAt: new Date(Date.now() + 3600_000), verifiedAt: new Date(),
    });
    const res = await CC.preparePayment({ params: {}, body: { signed, requirement }, scope: null } as never);
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(/only native CCD/);
    const payments = await getDb().select().from(schema.concordiumPayments);
    expect(payments).toHaveLength(0);
  });
});
