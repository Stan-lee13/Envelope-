/**
 * Asset-aware signed conversion authority (Stage 3 / directive 4.3 and 8.2).
 *
 * The legacy Envelope carries fiat-style caps (`limit`, `perPayment`, payees, purposes). A conversion moves
 * an exact asset from one owner to another, so it needs its own versioned authority that names the asset,
 * the allowed destination assets, the providers, a per-conversion ceiling, an aggregate budget, a fee ceiling,
 * a slippage ceiling and an expiry. This module is pure: no database, no provider call, no money movement.
 *
 * Chain rule: block 0 is signed by the organization principal (`issuer`) and names the first agent (`holder`).
 * Each child block is signed by its parent's holder and may only narrow the parent's caps. A conversion intent
 * is signed by the leaf holder and must fit inside the leaf caps. Stateful rules (aggregate budget across the
 * whole delegation tree, source funds reservation and provider execution) are enforced in the conversion
 * service under a per-authority lock.
 *
 * The signature domains are new (`envelope-conversion-authority/1`, `envelope-conversion-intent/1`), so these
 * objects can never be replayed as legacy Envelope blocks, spends, promises or transfers.
 */
import * as E from "../envelope/core";

export const CONVERSION_AUTHORITY_VERSION = "envelope-conversion-authority/1" as const;
export const CONVERSION_INTENT_VERSION = "envelope-conversion-intent/1" as const;

export type ConversionAuthorityCaps = {
  /** The one source asset this authority may convert. */
  fromAssetId: string;
  /** Destination assets the authority allows. Sorted, unique, never empty. */
  toAssets: string[];
  /** Providers the authority allows. Sorted, unique, never empty. */
  providers: string[];
  /** Largest source amount (atomic units) for one conversion. */
  perConversionMaxAtomic: string;
  /** Largest total source amount (atomic units) across conversions under this block in the tree. */
  totalBudgetAtomic: string;
  /** Largest provider fee (atomic units of the source asset) allowed on one conversion. */
  maxFeeAtomic: string;
  /** Largest slippage tolerance (basis points, 0-10000) allowed on one conversion. */
  maxSlippageBps: number;
  /** ISO time after which this authority block is dead. */
  notAfter: string;
};

export type ConversionAuthorityBlockBody = {
  v: typeof CONVERSION_AUTHORITY_VERSION;
  /** Root block id: the authority identifier shared by the whole tree. */
  authorityId: string;
  /** Unique id of this block. Root: equal to authorityId. */
  id: string;
  /** Parent block id, or null for the root block. */
  parentId: string | null;
  /** Public key that signed this block. Root: the organization principal. Child: the parent's holder. */
  issuer: string;
  /** Public key of the agent that holds this block's authority. */
  holder: string;
  holderLabel: string;
  issuedAt: string;
  caps: ConversionAuthorityCaps;
};
export type ConversionAuthorityBlock = ConversionAuthorityBlockBody & { sig: string };
export type SignedConversionAuthority = { chain: ConversionAuthorityBlock[] };

export type ConversionIntentBody = {
  v: typeof CONVERSION_INTENT_VERSION;
  authorityId: string;
  /** The leaf block the agent is spending under. */
  blockId: string;
  provider: string;
  fromAssetId: string;
  toAssetId: string;
  fromAmountAtomic: string;
  maxFeeAtomic: string;
  /** Minimum destination amount; "0" means no extra floor beyond the quote's own minimum. */
  minToAtomic: string;
  maxSlippageBps: number;
  /** Unique reference for the conversion (idempotency key in the owning organization). */
  reference: string;
  at: string;
  expiresAt: string;
};
export type SignedConversionIntent = { request: ConversionIntentBody; sig: string };

export type AuthorityViolation = { code: string; detail: string };

export type ConversionAuthorityCheck = {
  ok: boolean;
  violations: AuthorityViolation[];
  rootId: string;
  leafId: string;
  leafHolder: string;
  /** Root issuer: the organization principal whose mapping establishes the tenant. */
  principal: string;
  caps: ConversionAuthorityCaps | null;
  blockIds: string[];
  blocks: ConversionAuthorityBlock[];
};

export type ConversionIntentCheck = {
  ok: boolean;
  violations: AuthorityViolation[];
  request: ConversionIntentBody | null;
};

const ATOMIC = /^\d{1,78}$/;
const MAX_ATOMIC = 10n ** 78n - 1n;

function atomicOf(value: unknown): bigint | null {
  if (typeof value !== "string" || !ATOMIC.test(value)) return null;
  const n = BigInt(value);
  return n > MAX_ATOMIC ? null : n;
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  const t = new Date(value).getTime();
  return Number.isFinite(t);
}

function isSortedUnique(list: unknown): list is string[] {
  if (!Array.isArray(list) || list.length === 0) return false;
  if (!list.every((x) => typeof x === "string" && x.length > 0 && x.length <= 120)) return false;
  for (let i = 1; i < list.length; i++) if (list[i - 1]! > list[i]!) return false;
  return new Set(list).size === list.length;
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function subset(small: string[], big: string[]): boolean {
  const set = new Set(big);
  return small.every((x) => set.has(x));
}

/** Structural and value checks for one block's caps. */
export function conversionCapsViolations(caps: unknown, label: string): AuthorityViolation[] {
  const out: AuthorityViolation[] = [];
  const fail = (code: string, detail: string) => out.push({ code, detail: `${label}: ${detail}` });
  if (!caps || typeof caps !== "object") {
    fail("MALFORMED", "caps must be an object.");
    return out;
  }
  const c = caps as Record<string, unknown>;
  if (typeof c.fromAssetId !== "string" || !c.fromAssetId) fail("MALFORMED", "fromAssetId is required.");
  if (!isSortedUnique(c.toAssets)) fail("MALFORMED", "toAssets must be a non-empty sorted list of distinct asset ids.");
  if (!isSortedUnique(c.providers)) fail("MALFORMED", "providers must be a non-empty sorted list of distinct provider ids.");
  const per = atomicOf(c.perConversionMaxAtomic);
  const total = atomicOf(c.totalBudgetAtomic);
  const fee = atomicOf(c.maxFeeAtomic);
  if (per === null || per <= 0n) fail("MALFORMED", "perConversionMaxAtomic must be a positive atomic integer string.");
  if (total === null || total <= 0n) fail("MALFORMED", "totalBudgetAtomic must be a positive atomic integer string.");
  if (fee === null) fail("MALFORMED", "maxFeeAtomic must be a non-negative atomic integer string.");
  if (per !== null && total !== null && per > total) fail("MALFORMED", "perConversionMaxAtomic cannot exceed totalBudgetAtomic.");
  if (fee !== null && per !== null && fee > per) fail("MALFORMED", "maxFeeAtomic cannot exceed perConversionMaxAtomic.");
  if (!Number.isInteger(c.maxSlippageBps) || (c.maxSlippageBps as number) < 0 || (c.maxSlippageBps as number) > 10_000) {
    fail("MALFORMED", "maxSlippageBps must be an integer from 0 to 10000.");
  }
  if (!isIsoDate(c.notAfter)) fail("MALFORMED", "notAfter must be an ISO timestamp.");
  if (typeof c.fromAssetId === "string" && Array.isArray(c.toAssets) && c.toAssets.includes(c.fromAssetId)) {
    fail("MALFORMED", "toAssets cannot contain the source asset.");
  }
  return out;
}

/** Why `child` may not be accepted under `parent`. Empty means the child only narrows the parent. */
export function conversionAttenuationViolations(parent: ConversionAuthorityCaps, child: ConversionAuthorityCaps): AuthorityViolation[] {
  const out: AuthorityViolation[] = [];
  if (child.fromAssetId !== parent.fromAssetId) out.push({ code: "WIDENED_ASSET", detail: `Child changes the source asset from ${parent.fromAssetId} to ${child.fromAssetId}.` });
  if (!subset(child.toAssets, parent.toAssets)) out.push({ code: "WIDENED_TO_ASSETS", detail: "Child allows a destination asset the parent does not allow." });
  if (!subset(child.providers, parent.providers)) out.push({ code: "WIDENED_PROVIDERS", detail: "Child allows a provider the parent does not allow." });
  if (BigInt(child.perConversionMaxAtomic) > BigInt(parent.perConversionMaxAtomic)) out.push({ code: "WIDENED_PER_CONVERSION", detail: "Child raises the per-conversion ceiling above the parent." });
  if (BigInt(child.totalBudgetAtomic) > BigInt(parent.totalBudgetAtomic)) out.push({ code: "WIDENED_BUDGET", detail: "Child raises the total budget above the parent." });
  if (BigInt(child.maxFeeAtomic) > BigInt(parent.maxFeeAtomic)) out.push({ code: "WIDENED_FEE", detail: "Child raises the fee ceiling above the parent." });
  if (child.maxSlippageBps > parent.maxSlippageBps) out.push({ code: "WIDENED_SLIPPAGE", detail: "Child raises the slippage ceiling above the parent." });
  if (new Date(child.notAfter).getTime() > new Date(parent.notAfter).getTime()) out.push({ code: "EXTENDED_EXPIRY", detail: "Child expires after the parent." });
  return out;
}

function bodyOf(block: ConversionAuthorityBlock): ConversionAuthorityBlockBody {
  const { sig: _sig, ...body } = block;
  return body;
}

/**
 * Verify a conversion authority chain: links, signatures, attenuation and expiry at `at`. Pure and async
 * (WebCrypto Ed25519). Never throws on malformed input; returns violations instead.
 */
export async function verifyConversionAuthorityChain(chain: unknown, at: Date = new Date()): Promise<ConversionAuthorityCheck> {
  const violations: AuthorityViolation[] = [];
  const empty: ConversionAuthorityCheck = {
    ok: false, violations, rootId: "", leafId: "", leafHolder: "", principal: "", caps: null, blockIds: [], blocks: [],
  };
  if (!Array.isArray(chain) || chain.length === 0) {
    violations.push({ code: "MALFORMED", detail: "A conversion authority needs a non-empty chain of signed blocks." });
    return empty;
  }
  if (chain.length > 8) {
    violations.push({ code: "MALFORMED", detail: "A conversion authority chain is at most 8 blocks deep." });
    return empty;
  }
  const blocks = chain as ConversionAuthorityBlock[];
  const seenIds = new Set<string>();
  let rootId = "";
  let prev: ConversionAuthorityBlock | null = null;

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i] as Partial<ConversionAuthorityBlock> | undefined;
    const label = `block ${i}`;
    if (!b || typeof b !== "object") { violations.push({ code: "MALFORMED", detail: `${label} is not an object.` }); continue; }
    if (b.v !== CONVERSION_AUTHORITY_VERSION) violations.push({ code: "MALFORMED", detail: `${label} has an unknown version.` });
    if (typeof b.id !== "string" || !b.id.trim() || b.id.length > 200) violations.push({ code: "MALFORMED", detail: `${label} needs an id.` });
    if (typeof b.authorityId !== "string" || !b.authorityId.trim() || b.authorityId.length > 200) violations.push({ code: "MALFORMED", detail: `${label} needs an authorityId.` });
    if (typeof b.issuer !== "string" || !b.issuer) violations.push({ code: "MALFORMED", detail: `${label} needs an issuer key.` });
    if (typeof b.holder !== "string" || !b.holder) violations.push({ code: "MALFORMED", detail: `${label} needs a holder key.` });
    if (typeof b.holderLabel !== "string" || b.holderLabel.length > 128) violations.push({ code: "MALFORMED", detail: `${label} needs a holder label of at most 128 characters.` });
    if (!isIsoDate(b.issuedAt)) violations.push({ code: "MALFORMED", detail: `${label} issuedAt must be an ISO timestamp.` });
    if (typeof b.sig !== "string" || !b.sig) violations.push({ code: "MALFORMED", detail: `${label} is not signed.` });
    if (typeof b.id === "string") {
      if (seenIds.has(b.id)) violations.push({ code: "DUPLICATE_BLOCK", detail: `${label} repeats block id ${b.id}.` });
      seenIds.add(b.id);
    }
    if (b.parentId !== null && typeof b.parentId !== "string") violations.push({ code: "MALFORMED", detail: `${label} parentId must be null or a block id.` });
    if (b.caps) violations.push(...conversionCapsViolations(b.caps, label));

    if (i === 0) {
      if (b.parentId !== null) violations.push({ code: "BROKEN_LINK", detail: "The root block must have parentId null." });
      if (typeof b.id === "string" && typeof b.authorityId === "string" && b.id !== b.authorityId) violations.push({ code: "WRONG_ROOT", detail: "The root block id must equal its authorityId." });
      if (typeof b.issuer === "string" && typeof b.holder === "string" && b.issuer === b.holder) {
        // An owner may hold authority directly; that is allowed.
      }
      rootId = typeof b.id === "string" ? b.id : "";
    } else if (prev) {
      if (b.parentId !== prev.id) violations.push({ code: "BROKEN_LINK", detail: `${label} does not name the previous block as its parent.` });
      if (b.authorityId !== rootId) violations.push({ code: "WRONG_ROOT", detail: `${label} does not belong to authority ${rootId}.` });
      if (b.issuer !== prev.holder) violations.push({ code: "WRONG_ISSUER", detail: `${label} was not issued by the parent block's holder.` });
      if (b.caps && prev.caps) violations.push(...conversionAttenuationViolations(prev.caps, b.caps).map((v) => ({ code: v.code, detail: `${label}: ${v.detail}` })));
    }
    prev = b as ConversionAuthorityBlock;
  }

  const first = blocks[0];
  const leaf = blocks[blocks.length - 1];
  const principal = typeof first?.issuer === "string" ? first.issuer : "";
  const leafHolder = typeof leaf?.holder === "string" ? leaf.holder : "";
  const leafId = typeof leaf?.id === "string" ? leaf.id : "";
  const leafCaps = leaf?.caps && conversionCapsViolations(leaf.caps, "leaf").length === 0 ? leaf.caps : null;

  if (leafCaps && isIsoDate(leafCaps.notAfter) && new Date(leafCaps.notAfter).getTime() <= at.getTime()) {
    violations.push({ code: "EXPIRED", detail: `The conversion authority expired at ${leafCaps.notAfter}.` });
  }
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b || typeof b.sig !== "string" || typeof b.issuer !== "string") continue;
    const valid = await E.verifyDetached(b.issuer, CONVERSION_AUTHORITY_VERSION, bodyOf(b), b.sig).catch(() => false);
    if (!valid) violations.push({ code: "BAD_SIGNATURE", detail: `block ${i} signature does not verify under its issuer.` });
  }

  return {
    ok: violations.length === 0, violations, rootId, leafId, leafHolder, principal,
    caps: leafCaps, blockIds: blocks.map((b) => b?.id).filter((x): x is string => typeof x === "string"), blocks,
  };
}

/**
 * Verify a signed conversion intent against the verified authority chain and time `at`.
 * Pure checks only: the aggregate budget and the source balance are enforced by the conversion service.
 */
export async function verifyConversionIntent(check: ConversionAuthorityCheck, signed: unknown, at: Date = new Date()): Promise<ConversionIntentCheck> {
  const violations: AuthorityViolation[] = [...check.violations];
  if (!check.ok || !check.caps) {
    return { ok: false, violations: violations.length ? violations : [{ code: "AUTHORITY_INVALID", detail: "The conversion authority is not valid." }], request: null };
  }
  const s = signed as Partial<SignedConversionIntent> | undefined;
  const r = s?.request as Partial<ConversionIntentBody> | undefined;
  if (!s || typeof s !== "object" || typeof s.sig !== "string" || !r || typeof r !== "object") {
    return { ok: false, violations: [{ code: "MALFORMED", detail: "A signed conversion intent must have a request and a signature." }], request: null };
  }
  const caps = check.caps;
  if (r.v !== CONVERSION_INTENT_VERSION) violations.push({ code: "MALFORMED", detail: "Unknown conversion intent version." });
  if (r.authorityId !== check.rootId) violations.push({ code: "WRONG_AUTHORITY", detail: "The intent names a different conversion authority." });
  if (r.blockId !== check.leafId) violations.push({ code: "WRONG_BLOCK", detail: "The intent names a block that is not the leaf of the presented chain." });
  if (typeof r.provider !== "string" || !caps.providers.includes(r.provider)) violations.push({ code: "PROVIDER_NOT_ALLOWED", detail: `Provider ${String(r.provider)} is not allowed by the authority.` });
  if (r.fromAssetId !== caps.fromAssetId) violations.push({ code: "ASSET_NOT_ALLOWED", detail: `Source asset ${String(r.fromAssetId)} is not ${caps.fromAssetId}.` });
  if (typeof r.toAssetId !== "string" || !caps.toAssets.includes(r.toAssetId)) violations.push({ code: "ASSET_NOT_ALLOWED", detail: `Destination asset ${String(r.toAssetId)} is not allowed by the authority.` });
  const amount = atomicOf(r.fromAmountAtomic);
  if (amount === null || amount <= 0n) violations.push({ code: "INVALID_AMOUNT", detail: "fromAmountAtomic must be a positive atomic integer string." });
  else if (amount > BigInt(caps.perConversionMaxAtomic)) violations.push({ code: "EXCEEDS_PER_CONVERSION_CAP", detail: `Amount ${amount} is above the authority's per-conversion ceiling ${caps.perConversionMaxAtomic}.` });
  const fee = atomicOf(r.maxFeeAtomic);
  if (fee === null) violations.push({ code: "INVALID_FEE", detail: "maxFeeAtomic must be a non-negative atomic integer string." });
  else if (fee > BigInt(caps.maxFeeAtomic)) violations.push({ code: "EXCEEDS_FEE_CAP", detail: `Fee ceiling ${fee} is above the authority's fee ceiling ${caps.maxFeeAtomic}.` });
  if (amount !== null && fee !== null && fee >= amount) violations.push({ code: "INVALID_FEE", detail: "maxFeeAtomic must be smaller than the source amount." });
  const minTo = atomicOf(r.minToAtomic);
  if (minTo === null) violations.push({ code: "INVALID_AMOUNT", detail: "minToAtomic must be a non-negative atomic integer string." });
  if (!Number.isInteger(r.maxSlippageBps) || (r.maxSlippageBps as number) < 0) violations.push({ code: "INVALID_SLIPPAGE", detail: "maxSlippageBps must be a non-negative integer." });
  else if ((r.maxSlippageBps as number) > caps.maxSlippageBps) violations.push({ code: "EXCEEDS_SLIPPAGE_CAP", detail: `Slippage ceiling ${r.maxSlippageBps} is above the authority's ${caps.maxSlippageBps} bps.` });
  if (typeof r.reference !== "string" || !r.reference.trim() || r.reference.length > 200) violations.push({ code: "REF_REQUIRED", detail: "reference must be 1 to 200 characters." });
  if (!isIsoDate(r.at) || !isIsoDate(r.expiresAt)) {
    violations.push({ code: "MALFORMED", detail: "at and expiresAt must be ISO timestamps." });
  } else {
    if (new Date(r.at).getTime() > at.getTime() + 5 * 60_000) violations.push({ code: "STALE_REQUEST", detail: "The conversion intent is dated in the future." });
    if (new Date(r.expiresAt).getTime() <= at.getTime()) violations.push({ code: "EXPIRED", detail: "The conversion intent has expired." });
    if (new Date(r.expiresAt).getTime() > new Date(caps.notAfter).getTime()) violations.push({ code: "EXTENDED_EXPIRY", detail: "The conversion intent expires after the authority." });
  }
  const valid = await E.verifyDetached(check.leafHolder, CONVERSION_INTENT_VERSION, r, s.sig).catch(() => false);
  if (!valid) violations.push({ code: "BAD_SIGNATURE", detail: "The conversion intent is not signed by the leaf holder." });
  return { ok: violations.length === 0, violations, request: violations.length === 0 ? (r as ConversionIntentBody) : null };
}

/** Sign one conversion authority block with the issuer's private key. */
export async function signConversionAuthorityBlock(privateKey: CryptoKey, body: ConversionAuthorityBlockBody): Promise<ConversionAuthorityBlock> {
  return { ...body, sig: await E.signDetached(privateKey, CONVERSION_AUTHORITY_VERSION, body) };
}

/** Sign a conversion intent with the leaf holder's private key. */
export async function signConversionIntent(privateKey: CryptoKey, body: ConversionIntentBody): Promise<SignedConversionIntent> {
  return { request: body, sig: await E.signDetached(privateKey, CONVERSION_INTENT_VERSION, body) };
}
