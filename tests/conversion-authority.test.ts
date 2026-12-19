/**
 * Stage 3 / directive 4.3 and 8.2: signed asset-aware conversion authority and intent (pure).
 *
 * Proves: a chain is valid only when every signature, link and attenuation rule holds; a child can never
 * widen assets, providers, amount, budget, fee, slippage or expiry; expiry and domain separation hold; and a
 * conversion intent is accepted only when signed by the leaf holder and inside the leaf caps. Stateful rules
 * (aggregate budget, reservation, execution) live in the conversion service and are tested with PostgreSQL.
 */
import { describe, expect, it } from "vitest";
import * as E from "../lib/envelope/core";
import {
  CONVERSION_AUTHORITY_VERSION, CONVERSION_INTENT_VERSION,
  conversionAttenuationViolations, conversionCapsViolations,
  signConversionAuthorityBlock, signConversionIntent, verifyConversionAuthorityChain, verifyConversionIntent,
  type ConversionAuthorityBlock, type ConversionAuthorityBlockBody, type ConversionAuthorityCaps, type ConversionIntentBody,
} from "../lib/conversion/authority";

const NOW = new Date("2026-12-19T12:00:00.000Z");
const NOT_AFTER = "2026-12-19T13:00:00.000Z";
const FROM = "fiat:USD";
const TO = "stablecoin:USDC:solana";

function caps(over: Partial<ConversionAuthorityCaps> = {}): ConversionAuthorityCaps {
  return {
    fromAssetId: FROM,
    toAssets: [TO],
    providers: ["mock"],
    perConversionMaxAtomic: "1000000",
    totalBudgetAtomic: "5000000",
    maxFeeAtomic: "10000",
    maxSlippageBps: 100,
    notAfter: NOT_AFTER,
    ...over,
  };
}

async function fixture() {
  const owner = await E.generateKeyPair();
  const agent1 = await E.generateKeyPair();
  const agent2 = await E.generateKeyPair();
  const rootBody: ConversionAuthorityBlockBody = {
    v: CONVERSION_AUTHORITY_VERSION, authorityId: "auth_1", id: "auth_1", parentId: null,
    issuer: owner.publicKey, holder: agent1.publicKey, holderLabel: "Agent One",
    issuedAt: NOW.toISOString(), caps: caps(),
  };
  const root = await signConversionAuthorityBlock(owner.privateKey, rootBody);
  return { owner, agent1, agent2, root, rootBody };
}

async function childOf(parent: ConversionAuthorityBlock, issuerKey: CryptoKey, holder: string, over: Partial<ConversionAuthorityBlockBody> = {}, capOver: Partial<ConversionAuthorityCaps> = {}) {
  const body: ConversionAuthorityBlockBody = {
    v: CONVERSION_AUTHORITY_VERSION, authorityId: parent.authorityId, id: "block_2", parentId: parent.id,
    issuer: parent.holder, holder, holderLabel: "Agent Two", issuedAt: NOW.toISOString(),
    caps: caps({ perConversionMaxAtomic: "500000", totalBudgetAtomic: "1000000", maxFeeAtomic: "5000", maxSlippageBps: 50, ...capOver }),
    ...over,
  };
  return signConversionAuthorityBlock(issuerKey, body);
}

function intentBody(over: Partial<ConversionIntentBody> = {}): ConversionIntentBody {
  return {
    v: CONVERSION_INTENT_VERSION, authorityId: "auth_1", blockId: "block_2", provider: "mock",
    fromAssetId: FROM, toAssetId: TO, fromAmountAtomic: "400000", maxFeeAtomic: "1000", minToAtomic: "0",
    maxSlippageBps: 50, reference: "conv-ref-1", at: NOW.toISOString(),
    expiresAt: new Date(NOW.getTime() + 10 * 60_000).toISOString(), ...over,
  };
}

function codes(violations: { code: string }[]): string[] {
  return violations.map((v) => v.code);
}

describe("conversion authority chain (pure)", () => {
  it("accepts a valid owner → agent → sub-agent chain and reports the leaf", async () => {
    const { owner, agent1, agent2, root } = await fixture();
    const child = await childOf(root, agent1.privateKey, agent2.publicKey);
    const check = await verifyConversionAuthorityChain([root, child], NOW);
    expect(check.violations).toEqual([]);
    expect(check.ok).toBe(true);
    expect(check.rootId).toBe("auth_1");
    expect(check.leafId).toBe("block_2");
    expect(check.leafHolder).toBe(agent2.publicKey);
    expect(check.principal).toBe(owner.publicKey);
    expect(check.blockIds).toEqual(["auth_1", "block_2"]);
    expect(check.caps).toEqual(caps({ perConversionMaxAtomic: "500000", totalBudgetAtomic: "1000000", maxFeeAtomic: "5000", maxSlippageBps: 50 }));
  });

  it("rejects a tampered block, a child signed by the wrong key and a legacy-domain signature", async () => {
    const { owner, agent1, agent2, root, rootBody } = await fixture();
    const tampered = { ...root, caps: caps({ totalBudgetAtomic: "9000000" }) };
    expect(codes((await verifyConversionAuthorityChain([tampered], NOW)).violations)).toContain("BAD_SIGNATURE");

    const wrongIssuer = await childOf(root, agent2.privateKey, agent2.publicKey, { issuer: agent2.publicKey });
    const v1 = await verifyConversionAuthorityChain([root, wrongIssuer], NOW);
    expect(codes(v1.violations)).toContain("WRONG_ISSUER");
    // Claiming the parent holder as issuer while signing with another key fails the signature.
    const forgedIssuer = await childOf(root, agent2.privateKey, agent2.publicKey);
    expect(codes((await verifyConversionAuthorityChain([root, forgedIssuer], NOW)).violations)).toContain("BAD_SIGNATURE");

    // A signature over the legacy Envelope domain must not verify as a conversion authority.
    const legacySig = await E.signDetached(owner.privateKey, "envelope/1", rootBody);
    const v2 = await verifyConversionAuthorityChain([{ ...root, sig: legacySig }], NOW);
    expect(codes(v2.violations)).toContain("BAD_SIGNATURE");

    // Sanity: the original root alone is valid and holder can be the agent.
    expect((await verifyConversionAuthorityChain([root], NOW)).ok).toBe(true);
    expect(agent1.publicKey).toBe(root.holder);
  });

  it("rejects every kind of widening from parent to child", async () => {
    const { agent1, agent2, root } = await fixture();
    const cases: [string, Partial<ConversionAuthorityCaps>][] = [
      ["WIDENED_ASSET", { fromAssetId: "fiat:NGN" }],
      ["WIDENED_TO_ASSETS", { toAssets: [TO, "fiat:NGN"].sort() }],
      ["WIDENED_PROVIDERS", { providers: ["flutterwave", "mock"].sort() }],
      ["WIDENED_BUDGET", { totalBudgetAtomic: "6000000", perConversionMaxAtomic: "1000000" }],
      ["WIDENED_PER_CONVERSION", { perConversionMaxAtomic: "1500000", totalBudgetAtomic: "5000000" }],
      ["WIDENED_FEE", { maxFeeAtomic: "20000" }],
      ["WIDENED_SLIPPAGE", { maxSlippageBps: 200 }],
      ["EXTENDED_EXPIRY", { notAfter: "2026-12-19T14:00:00.000Z" }],
    ];
    for (const [code, over] of cases) {
      // Keep the child structurally valid (per <= total, fee <= per) so attenuation is what fails.
      const baseOver: Partial<ConversionAuthorityCaps> = { perConversionMaxAtomic: "500000", totalBudgetAtomic: "1000000", maxFeeAtomic: "5000", maxSlippageBps: 50, ...over };
      if (baseOver.maxFeeAtomic && BigInt(baseOver.maxFeeAtomic) > BigInt(baseOver.perConversionMaxAtomic!)) baseOver.perConversionMaxAtomic = baseOver.maxFeeAtomic;
      if (BigInt(baseOver.perConversionMaxAtomic!) > BigInt(baseOver.totalBudgetAtomic!)) baseOver.totalBudgetAtomic = baseOver.perConversionMaxAtomic;
      const child = await childOf(root, agent1.privateKey, agent2.publicKey, {}, baseOver);
      const check = await verifyConversionAuthorityChain([root, child], NOW);
      expect(check.ok, code).toBe(false);
      expect(codes(check.violations), code).toContain(code);
    }
    // Direct attenuation helper also flags a source-asset change.
    expect(codes(conversionAttenuationViolations(caps(), caps({ fromAssetId: "fiat:NGN" })))).toEqual(["WIDENED_ASSET"]);
  });

  it("rejects broken links, wrong root ids, duplicate ids, expired chains and malformed caps", async () => {
    const { agent1, agent2, root } = await fixture();
    const child = await childOf(root, agent1.privateKey, agent2.publicKey);

    const wrongParent = await childOf(root, agent1.privateKey, agent2.publicKey, { id: "block_2", parentId: "elsewhere" });
    expect(codes((await verifyConversionAuthorityChain([root, wrongParent], NOW)).violations)).toContain("BROKEN_LINK");

    const wrongRoot = await childOf(root, agent1.privateKey, agent2.publicKey, { authorityId: "other_auth" });
    expect(codes((await verifyConversionAuthorityChain([root, wrongRoot], NOW)).violations)).toContain("WRONG_ROOT");

    const dup = await childOf(root, agent1.privateKey, agent2.publicKey, { id: root.id, parentId: root.id });
    expect(codes((await verifyConversionAuthorityChain([root, dup], NOW)).violations)).toContain("DUPLICATE_BLOCK");

    const late = new Date(new Date(NOT_AFTER).getTime() + 1);
    expect(codes((await verifyConversionAuthorityChain([root, child], late)).violations)).toContain("EXPIRED");

    const fresh = await fixture();
    const badRoot = await signConversionAuthorityBlock(fresh.owner.privateKey, {
      ...fresh.rootBody, id: "auth_root", authorityId: "auth_root", caps: caps({ toAssets: [] }),
    });
    expect(codes((await verifyConversionAuthorityChain([badRoot], NOW)).violations)).toContain("MALFORMED");

    expect(codes(conversionCapsViolations(caps({ perConversionMaxAtomic: "0" }), "x"))).toContain("MALFORMED");
    expect(codes(conversionCapsViolations(caps({ maxFeeAtomic: "2000000" }), "x"))).toContain("MALFORMED");
    expect(codes(conversionCapsViolations(caps({ maxSlippageBps: 10001 }), "x"))).toContain("MALFORMED");
    expect(codes(conversionCapsViolations(caps({ toAssets: [FROM] }), "x"))).toContain("MALFORMED");
    expect(codes(conversionCapsViolations(caps({ providers: ["mock", "mock"] }), "x"))).toContain("MALFORMED");

    expect(codes((await verifyConversionAuthorityChain([], NOW)).violations)).toEqual(["MALFORMED"]);
  });

  it("allows an owner to hold authority directly and spend from the root block", async () => {
    const { owner, agent1, root } = await fixture();
    const { sig: _rootSig, ...rootFields } = root;
    const selfBody: ConversionAuthorityBlockBody = {
      ...rootFields, issuer: owner.publicKey, holder: owner.publicKey, holderLabel: "Owner",
      id: "self_1", authorityId: "self_1",
    };
    const selfRoot = await signConversionAuthorityBlock(owner.privateKey, selfBody);
    const check = await verifyConversionAuthorityChain([selfRoot], NOW);
    expect(check.ok).toBe(true);
    const signed = await signConversionIntent(owner.privateKey, intentBody({
      authorityId: "self_1", blockId: "self_1", fromAmountAtomic: "900000", maxFeeAtomic: "1000", maxSlippageBps: 100,
    }));
    expect((await verifyConversionIntent(check, signed, NOW)).ok).toBe(true);
    expect(agent1.publicKey).not.toBe(owner.publicKey);
  });
});

describe("conversion intent (pure)", () => {
  it("accepts an intent signed by the leaf holder and inside the leaf caps", async () => {
    const { agent1, agent2, root } = await fixture();
    const child = await childOf(root, agent1.privateKey, agent2.publicKey);
    const check = await verifyConversionAuthorityChain([root, child], NOW);
    const signed = await signConversionIntent(agent2.privateKey, intentBody());
    const out = await verifyConversionIntent(check, signed, NOW);
    expect(out.violations).toEqual([]);
    expect(out.ok).toBe(true);
    expect(out.request?.reference).toBe("conv-ref-1");
  });

  it("rejects an intent signed by a non-holder or over the wrong signature domain", async () => {
    const { owner, agent1, agent2, root } = await fixture();
    const child = await childOf(root, agent1.privateKey, agent2.publicKey);
    const check = await verifyConversionAuthorityChain([root, child], NOW);
    const wrongSigner = await signConversionIntent(agent1.privateKey, intentBody());
    expect(codes((await verifyConversionIntent(check, wrongSigner, NOW)).violations)).toContain("BAD_SIGNATURE");

    const ownerSigned = await signConversionIntent(owner.privateKey, intentBody());
    expect(codes((await verifyConversionIntent(check, ownerSigned, NOW)).violations)).toContain("BAD_SIGNATURE");

    const body = intentBody();
    const legacyDomain = { request: body, sig: await E.signDetached(agent2.privateKey, "envelope-spend/1", body) };
    expect(codes((await verifyConversionIntent(check, legacyDomain, NOW)).violations)).toContain("BAD_SIGNATURE");
  });

  it("rejects an intent outside the caps: amount, fee, provider, asset, slippage, reference, expiry", async () => {
    const { agent1, agent2, root } = await fixture();
    const child = await childOf(root, agent1.privateKey, agent2.publicKey);
    const check = await verifyConversionAuthorityChain([root, child], NOW);
    const cases: [string, Partial<ConversionIntentBody>][] = [
      ["EXCEEDS_PER_CONVERSION_CAP", { fromAmountAtomic: "500001", maxFeeAtomic: "1000" }],
      ["EXCEEDS_FEE_CAP", { maxFeeAtomic: "5001" }],
      ["PROVIDER_NOT_ALLOWED", { provider: "flutterwave" }],
      ["ASSET_NOT_ALLOWED", { fromAssetId: "fiat:NGN" }],
      ["ASSET_NOT_ALLOWED", { toAssetId: "fiat:NGN" }],
      ["EXCEEDS_SLIPPAGE_CAP", { maxSlippageBps: 51 }],
      ["REF_REQUIRED", { reference: "  " }],
      ["EXPIRED", { expiresAt: new Date(NOW.getTime() - 1).toISOString() }],
      ["EXTENDED_EXPIRY", { expiresAt: new Date(new Date(NOT_AFTER).getTime() + 60_000).toISOString() }],
      ["WRONG_AUTHORITY", { authorityId: "other_auth" }],
      ["WRONG_BLOCK", { blockId: "auth_1" }],
      ["INVALID_AMOUNT", { fromAmountAtomic: "-1" }],
      ["INVALID_FEE", { maxFeeAtomic: "400000" }],
    ];
    for (const [code, over] of cases) {
      let body = intentBody(over);
      if (code === "INVALID_FEE") body = { ...body, maxFeeAtomic: body.fromAmountAtomic };
      const signed = await signConversionIntent(agent2.privateKey, body);
      const out = await verifyConversionIntent(check, signed, NOW);
      expect(out.ok, code).toBe(false);
      expect(codes(out.violations), code).toContain(code);
    }
  });

  it("rejects any intent when the authority chain itself is invalid or expired", async () => {
    const { agent1, agent2, root } = await fixture();
    const child = await childOf(root, agent1.privateKey, agent2.publicKey);
    const signed = await signConversionIntent(agent2.privateKey, intentBody());
    const late = new Date(new Date(NOT_AFTER).getTime() + 1);
    const expired = await verifyConversionAuthorityChain([root, child], late);
    const out = await verifyConversionIntent(expired, signed, late);
    expect(out.ok).toBe(false);
    expect(codes(out.violations)).toContain("EXPIRED");
    expect(out.request).toBeNull();
  });
});
