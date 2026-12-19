/**
 * Provider-neutral conversion service (Phase 2).
 *
 * State machine:
 *   QUOTED → AUTHORIZED → RESERVED → SUBMITTED → PENDING / CONFIRMING → SETTLED
 *   with EXPIRED, REJECTED, FAILED, IN_DOUBT, REVERSED, REVIEW_REQUIRED for the other outcomes.
 *
 * Rules enforced here:
 *   • a quote is validated with exact integer arithmetic and is bound by its fingerprint;
 *   • authorization checks owner/asset scope, maximum source amount, maximum fee, minimum output and
 *     maximum slippage, and refuses an expired or changed quote;
 *   • source funds are reserved in the asset journal before any provider call;
 *   • the provider is called outside any database transaction; the result is applied under a conversion
 *     lock, and only a settled result with a valid received amount at or above the protected minimum credits
 *     the destination owner;
 *   • settlement posts a balanced double-entry conversion entry (source reserved out, fee income, clearing
 *     accounts, destination available in) exactly once;
 *   • rejected/failed conversions return the reserved funds; timeout/lost responses park in IN_DOUBT and
 *     keep the reservation until read-back or an operator resolves the outcome;
 *   • a signed conversion receipt says only that the gateway recorded the conversion; it never claims the
 *     provider moved money.
 *
 * See docs/CONVERSION_ARCHITECTURE.md and docs/CONVERSION_STATE_MACHINE.md.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { getDb } from "../db";
import {
  accounts, assetBalances, conversionEvents, conversionQuotes, conversionReviews, conversions,
  type BalanceOwnerKind, type ConversionQuoteRow, type ConversionReviewRow, type ConversionRow,
} from "../db/schema";
import { orgForPrincipal } from "../identity/tenant";
import {
  verifyConversionAuthorityChain, verifyConversionIntent,
  type ConversionAuthorityBlock, type ConversionAuthorityCaps, type SignedConversionIntent,
} from "./authority";
import { UserFacingError } from "../errors";
import { newId } from "../ids";
import { formatAmount, parseAtomic, requireAssetById } from "../assets";
import {
  ensureLedgerAccount, postJournalEntry, provisionAssetAccount, releaseAssetReserve, reserveAsset, reverseJournalEntry,
  type PostedEntry,
} from "../accounting/journal";
import * as E from "../envelope/core";
import { gatewayKey } from "../gateway/service";
import {
  CONVERSION_RECEIPT_VERSION, ConversionError, LOCKED_CONVERSION_STATES,
  type ConversionProvider, type ConversionReceipt, type ConversionReceiptBody, type ConversionState,
  type ProviderExecutionResult, type ProviderMode, type ProviderQuote, type ProviderQuoteRequest, type ProviderReadResult,
} from "./types";
import { MAX_CONVERSION_ATOMIC, conversionSha256, expectedToAtomic, quoteFingerprint, validateProviderQuote } from "./validation";
import { getConversionProvider } from "./registry";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
type Q = Pick<ReturnType<typeof getDb>, "select" | "query" | "insert" | "update" | "execute">;
type Deps = { now?: () => Date; provider?: ConversionProvider };

const ACTIVE_PROVIDER_STATES: ReadonlySet<ConversionState> = new Set(["SUBMITTED", "PENDING", "CONFIRMING", "IN_DOUBT"]);
const RELEASABLE_STATES: ReadonlySet<ConversionState> = new Set(["RESERVED", "SUBMITTED", "PENDING", "CONFIRMING", "IN_DOUBT"]);

function assertOrg(orgId: string): void {
  if (!orgId || !orgId.trim()) throw new ConversionError("ORG_REQUIRED", "A conversion needs an organization.", 422);
}
function assertOwner(kind: unknown, id: unknown): asserts kind is BalanceOwnerKind {
  if (kind !== "organization" && kind !== "agent") throw new ConversionError("INVALID_OWNER", `Unknown conversion owner kind: ${String(kind)}.`, 422);
  if (typeof id !== "string" || !id.trim() || id.length > 200) throw new ConversionError("INVALID_OWNER", "A conversion owner needs an id.", 422);
}
const nowOf = (deps?: Deps) => (deps?.now ?? (() => new Date()))();
const lockConversion = (tx: Tx, orgId: string, id: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`conversion|${orgId}|${id}`}, 0))`);
/** Serializes aggregate-budget checks for one signed conversion authority tree (org + principal + root id). */
const lockConversionAuthority = (tx: Tx, orgId: string, principal: string, rootId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`conversion-authority|${orgId}|${principal}|${rootId}`}, 0))`);
/** States whose conversion consumes authority budget. Terminal/released states do not. */
const AUTHORITY_BUDGET_STATES: ReadonlySet<ConversionState> = new Set([
  "AUTHORIZED", "RESERVED", "SUBMITTED", "PENDING", "CONFIRMING", "IN_DOUBT", "REVIEW_REQUIRED", "SETTLED",
]);

function unsigned(value: string | bigint, what: string): bigint {
  try {
    const n = typeof value === "bigint" ? value : parseAtomic(value);
    if (n < 0n) throw new Error("negative");
    if (n > MAX_CONVERSION_ATOMIC) throw new ConversionError("AMOUNT_TOO_LARGE", `${what} does not fit in numeric(78,0).`);
    return n;
  } catch (e) {
    if (e instanceof ConversionError) throw e;
    throw new ConversionError("INVALID_AMOUNT", `${what} must be a plain non-negative integer string in atomic units.`);
  }
}

function providerQuoteFromRow(row: ConversionQuoteRow): ProviderQuote {
  return {
    provider: row.provider, providerQuoteId: row.providerQuoteId, mode: row.providerMode as ProviderMode,
    fromAssetId: row.fromAssetId, toAssetId: row.toAssetId, fromAmountAtomic: String(row.fromAmountAtomic),
    feeAtomic: String(row.feeAtomic), feeAssetId: row.feeAssetId, toAmountAtomic: String(row.toAmountAtomic),
    rateNumerator: String(row.rateNumerator), rateDenominator: String(row.rateDenominator),
    minToAtomic: String(row.minToAtomic), slippageBps: row.slippageBps, expiresAt: row.expiresAt.toISOString(),
    raw: row.raw,
  };
}

async function appendEvent(q: Q, a: {
  orgId: string; conversionId: string; eventKey: string; kind: string; payload?: Record<string, unknown>; note?: string;
}): Promise<boolean> {
  const [row] = await q.insert(conversionEvents).values({
    orgId: a.orgId, conversionId: a.conversionId, eventKey: a.eventKey.slice(0, 200), kind: a.kind,
    payload: a.payload ?? {}, note: (a.note ?? "").slice(0, 500),
  }).onConflictDoNothing().returning({ id: conversionEvents.id });
  return Boolean(row);
}

async function readConversionRow(q: Q, orgId: string, conversionId: string): Promise<ConversionRow> {
  // Scoped in the query itself: another organization's row is indistinguishable from a missing one.
  const row = await q.query.conversions.findFirst({ where: and(eq(conversions.id, conversionId), eq(conversions.orgId, orgId)) });
  if (!row) throw new ConversionError("CONVERSION_NOT_FOUND", `No conversion ${conversionId}.`, 404);
  return row;
}

function resolveProvider(id: string, override?: ConversionProvider): ConversionProvider {
  const provider = override ?? getConversionProvider(id);
  if (provider.id !== id) throw new ConversionError("PROVIDER_MISMATCH", `The injected provider ${provider.id} does not match ${id}.`, 422);
  return provider;
}

/** Production may only use a provider that is live (approved credentials and onboarding). Mock stays local/test only. */
function assertProviderAllowedInProduction(provider: ConversionProvider): void {
  if (process.env.NODE_ENV === "production" && !provider.live) {
    throw new ConversionError("LIVE_PROVIDER_REQUIRED", `${provider.label} is a ${provider.mode} provider. Production conversions need an approved live provider, and none is configured.`, 503);
  }
}

/** Authorize and reserve move or commit funds to a provider, so production refuses a non-live one there too. */
function assertRowProviderAllowedInProduction(providerId: string, override?: ConversionProvider): void {
  if (process.env.NODE_ENV !== "production") return;
  assertProviderAllowedInProduction(resolveProvider(providerId, override));
}

// ---------------------------------------------------------------------------
// Quote
// ---------------------------------------------------------------------------

export type RequestQuoteInput = {
  orgId: string;
  providerId?: string;
  fromAssetId: string;
  toAssetId: string;
  /** Source amount in atomic units (plain integer string). */
  fromAmountAtomic: string;
};

export type ConversionQuoteResult = {
  quote: ConversionQuoteRow;
  conversion: ConversionRow;
  provider: { id: string; label: string; mode: ProviderMode; live: boolean };
};

export async function requestQuote(input: RequestQuoteInput, deps?: Deps): Promise<ConversionQuoteResult> {
  assertOrg(input.orgId);
  const provider = resolveProvider(input.providerId ?? "mock", deps?.provider);
  assertProviderAllowedInProduction(provider);
  let from, to;
  try {
    from = requireAssetById(input.fromAssetId);
    to = requireAssetById(input.toAssetId);
  } catch (e) {
    throw new ConversionError("UNSUPPORTED_ASSET", e instanceof Error ? e.message : String(e));
  }
  if (from.status === "unsupported" || to.status === "unsupported") throw new ConversionError("UNSUPPORTED_ASSET", "One of the conversion assets is not supported.");
  if (from.id === to.id) throw new ConversionError("UNSUPPORTED_PAIR", "A conversion needs two different assets.");
  if (!provider.capabilities.quote) throw new ConversionError("UNSUPPORTED_CAPABILITY", `${provider.label} does not offer conversion quotes.`);
  if (!provider.capabilities.pairs.some((p) => p.fromAssetId === from.id && p.toAssetId === to.id)) {
    throw new ConversionError("UNSUPPORTED_PAIR", `${provider.label} does not declare support for ${from.id} → ${to.id}.`);
  }
  const amount = unsigned(input.fromAmountAtomic, "Source amount");
  if (amount <= 0n) throw new ConversionError("INVALID_AMOUNT", "The source amount must be greater than zero.");
  const request: ProviderQuoteRequest = { orgId: input.orgId, fromAssetId: from.id, toAssetId: to.id, fromAmountAtomic: amount.toString() };
  const now = nowOf(deps);
  let providerQuote: ProviderQuote;
  try {
    providerQuote = await provider.getQuote(request);
  } catch (e) {
    if (e instanceof ConversionError) throw e;
    throw new ConversionError("PROVIDER_UNAVAILABLE", `${provider.label} could not produce a quote: ${e instanceof Error ? e.message : String(e)}`, 502);
  }
  const validated = validateProviderQuote({ provider, request, quote: providerQuote, now });
  const quoteId = newId("cquote");
  const conversionId = newId("conv");
  const expiresAt = validated.expiresAt;
  const result = await getDb().transaction(async (tx) => {
    const [quote] = await tx.insert(conversionQuotes).values({
      id: quoteId, orgId: input.orgId, provider: provider.id, providerMode: provider.mode, providerQuoteId: providerQuote.providerQuoteId,
      fromAssetId: validated.quote.fromAssetId, toAssetId: validated.quote.toAssetId,
      fromAmountAtomic: validated.fromAtomic.toString(), feeAssetId: validated.quote.feeAssetId, feeAtomic: validated.feeAtomic.toString(),
      toAmountAtomic: validated.toAtomic.toString(), rateNumerator: validated.rateNumerator.toString(), rateDenominator: validated.rateDenominator.toString(),
      minToAtomic: validated.minToAtomic.toString(), slippageBps: validated.quote.slippageBps, expiresAt,
      fingerprint: validated.fingerprint, raw: validated.quote.raw ?? {},
    }).returning();
    if (!quote) throw new Error("Quote insert returned no row.");
    const [conversion] = await tx.insert(conversions).values({
      id: conversionId, orgId: input.orgId, quoteId, provider: provider.id, providerMode: provider.mode,
      providerQuoteId: validated.quote.providerQuoteId, state: "QUOTED",
      fromAssetId: validated.quote.fromAssetId, toAssetId: validated.quote.toAssetId,
      fromAmountAtomic: validated.fromAtomic.toString(), feeAssetId: validated.quote.feeAssetId, feeAtomic: validated.feeAtomic.toString(),
      toAmountAtomic: validated.toAtomic.toString(), minToAtomic: validated.minToAtomic.toString(),
      rateNumerator: validated.rateNumerator.toString(), rateDenominator: validated.rateDenominator.toString(),
      slippageBps: validated.quote.slippageBps, quoteFingerprint: validated.fingerprint, expiresAt,
    }).returning();
    if (!conversion) throw new Error("Conversion insert returned no row.");
    await appendEvent(tx, { orgId: input.orgId, conversionId, eventKey: "quoted", kind: "state", payload: { state: "QUOTED", quoteId, provider: provider.id }, note: "Quote stored." });
    return { quote, conversion };
  });
  return { ...result, provider: { id: provider.id, label: provider.label, mode: provider.mode, live: provider.live } };
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

export type AuthorizeConversionInput = {
  orgId: string;
  quoteId: string;
  ref: string;
  owner: { ownerKind: BalanceOwnerKind; ownerId: string };
  authorizedBy?: string;
  expectedQuoteFingerprint?: string;
  bounds?: { maxFromAtomic?: string; maxFeeAtomic?: string; minToAtomic?: string; maxSlippageBps?: number };
  scope?: { allowedFromAssets?: string[]; allowedToAssets?: string[] };
  /** Signed asset-aware conversion authority. When present, the owner is forced to the agent leaf holder. */
  authority?: { chain: ConversionAuthorityBlock[]; intent: SignedConversionIntent };
};

type VerifiedGrant = {
  chain: ConversionAuthorityBlock[];
  rootId: string;
  principal: string;
  leafKey: string;
  caps: ConversionAuthorityCaps;
  intent: SignedConversionIntent;
};

export async function authorizeConversion(input: AuthorizeConversionInput, deps?: Deps): Promise<ConversionRow> {
  assertOrg(input.orgId);
  assertOwner(input.owner.ownerKind, input.owner.ownerId);
  if (typeof input.ref !== "string" || !input.ref.trim() || input.ref.length > 200) throw new ConversionError("REF_REQUIRED", "A conversion authorization needs a reference of at most 200 characters.", 422);
  const count = await getDb().query.conversions.findFirst({ where: and(eq(conversions.quoteId, input.quoteId), eq(conversions.orgId, input.orgId)) });
  if (!count) throw new ConversionError("QUOTE_NOT_FOUND", `No conversion exists for quote ${input.quoteId}.`, 404);
  const now = nowOf(deps);

  // Re-verify the signed authority here, whatever the caller did before. The verified chain is the only source
  // of the owner, caps and budget blocks; caller-supplied copies are never trusted.
  let grant: VerifiedGrant | null = null;
  if (input.authority) {
    const chainCheck = await verifyConversionAuthorityChain(input.authority.chain, now);
    const intentCheck = await verifyConversionIntent(chainCheck, input.authority.intent, now);
    if (!chainCheck.ok || !intentCheck.ok || !intentCheck.request || !chainCheck.caps) {
      const v = intentCheck.violations[0] ?? chainCheck.violations[0];
      throw new ConversionError(v?.code ?? "AUTHORITY_INVALID", v?.detail ?? "The conversion authority is not valid.", 403);
    }
    if (input.owner.ownerKind !== "agent" || input.owner.ownerId !== chainCheck.leafHolder) {
      throw new ConversionError("AUTHORITY_HOLDER_MISMATCH", "The conversion owner must be the agent that holds the leaf authority block.", 403);
    }
    if (input.ref !== intentCheck.request.reference) {
      throw new ConversionError("REF_MISMATCH", "The conversion reference must equal the reference signed in the conversion intent.", 422);
    }
    grant = { chain: input.authority.chain, rootId: chainCheck.rootId, principal: chainCheck.principal, leafKey: chainCheck.leafHolder, caps: chainCheck.caps, intent: input.authority.intent };
  }

  const outcome = await getDb().transaction(async (tx): Promise<{ expired: true } | { expired: false; row: ConversionRow }> => {
    await lockConversion(tx, input.orgId, count.id);
    if (grant) await lockConversionAuthority(tx, input.orgId, grant.principal, grant.rootId);
    const row = await readConversionRow(tx, input.orgId, count.id);
    assertRowProviderAllowedInProduction(row.provider, deps?.provider);
    if (row.state !== "QUOTED") {
      if (row.state === "AUTHORIZED" && row.ref === input.ref) {
        if (grant && (row.authorityRootId !== grant.rootId || row.authorityLeafKey !== grant.leafKey)) {
          throw new ConversionError("AUTHORITY_MISMATCH", "This conversion was authorized under a different conversion authority.", 409);
        }
        return { expired: false, row }; // idempotent re-authorization
      }
      throw new ConversionError("INVALID_STATE", `Conversion ${row.id} is ${row.state}; only a QUOTED conversion can be authorized.`, 409);
    }
    if (now.getTime() >= row.expiresAt.getTime()) {
      await tx.update(conversions).set({ state: "EXPIRED", failureCode: "QUOTE_EXPIRED", failureMessage: "The quote expired before authorization.", updatedAt: now }).where(eq(conversions.id, row.id));
      await appendEvent(tx, { orgId: input.orgId, conversionId: row.id, eventKey: "expired-before-auth", kind: "state", payload: { state: "EXPIRED" }, note: "Quote expired before authorization." });
      return { expired: true };
    }
    const quoteRow = await tx.query.conversionQuotes.findFirst({ where: and(eq(conversionQuotes.id, row.quoteId), eq(conversionQuotes.orgId, input.orgId)) });
    if (!quoteRow) throw new ConversionError("QUOTE_NOT_FOUND", "The stored quote is missing.", 404);
    if (input.expectedQuoteFingerprint && input.expectedQuoteFingerprint !== quoteRow.fingerprint) {
      throw new ConversionError("CHANGED_QUOTE", "The quote changed: the fingerprint does not match the one the caller expected.", 409);
    }
    if (row.quoteFingerprint !== quoteRow.fingerprint) throw new ConversionError("CHANGED_QUOTE", "The conversion quote no longer matches its stored quote.", 409);
    // Re-check the stored quote's financial consistency (defence in depth; quotes are immutable by trigger).
    const pq = providerQuoteFromRow(quoteRow);
    const expected = expectedToAtomic(BigInt(String(quoteRow.fromAmountAtomic)), BigInt(String(quoteRow.feeAtomic)), BigInt(String(quoteRow.rateNumerator)), BigInt(String(quoteRow.rateDenominator)));
    if (expected !== BigInt(String(quoteRow.toAmountAtomic)) || quoteFingerprint(pq) !== quoteRow.fingerprint) {
      throw new ConversionError("CHANGED_QUOTE", "The stored quote is not internally consistent with its fingerprint.", 409);
    }

    const fromAmount = BigInt(String(row.fromAmountAtomic));
    const fee = BigInt(String(row.feeAtomic));
    const toAmount = BigInt(String(row.toAmountAtomic));
    const quoteMinTo = BigInt(String(row.minToAtomic));

    if (grant) {
      const req = grant.intent.request;
      if (row.provider !== req.provider || row.fromAssetId !== req.fromAssetId || row.toAssetId !== req.toAssetId) {
        throw new ConversionError("AUTHORITY_MISMATCH", "The quote pair or provider differs from the signed conversion intent.", 403);
      }
      if (!grant.caps.providers.includes(row.provider)) throw new ConversionError("PROVIDER_NOT_ALLOWED", `Provider ${row.provider} is not allowed by the conversion authority.`, 403);
      if (row.fromAssetId !== grant.caps.fromAssetId || !grant.caps.toAssets.includes(row.toAssetId)) {
        throw new ConversionError("ASSET_NOT_ALLOWED", "The conversion pair is not allowed by the conversion authority.", 403);
      }
      if (fromAmount.toString() !== req.fromAmountAtomic) throw new ConversionError("AUTHORITY_MISMATCH", "The quoted source amount differs from the signed conversion intent.", 403);
      if (fromAmount > BigInt(grant.caps.perConversionMaxAtomic)) throw new ConversionError("EXCEEDS_MAX_AMOUNT", `Source amount ${fromAmount} is above the authority's per-conversion ceiling ${grant.caps.perConversionMaxAtomic}.`, 422);
      if (fee > BigInt(req.maxFeeAtomic)) throw new ConversionError("EXCEEDS_MAX_FEE", `Quoted fee ${fee} is above the maximum fee ${req.maxFeeAtomic} signed in the conversion intent.`, 422);
      if (row.slippageBps > req.maxSlippageBps) throw new ConversionError("EXCEEDS_SLIPPAGE_TOLERANCE", `Quoted slippage ${row.slippageBps} bps is above the maximum ${req.maxSlippageBps} bps signed in the conversion intent.`, 422);

      // Aggregate budget: spending counts against every ancestor block that carried authority for this conversion.
      // Only conversions under the SAME root issuer key and root id share a budget; another principal in the
      // same organization that happens to pick the same root id is a different authority tree.
      const committed = await tx.select({
        fromAssetId: conversions.fromAssetId, fromAmountAtomic: conversions.fromAmountAtomic, state: conversions.state,
        releaseEntryId: conversions.releaseEntryId, authorityBlockIds: conversions.authorityBlockIds,
        authorityChain: conversions.authorityChain, expiresAt: conversions.expiresAt,
      }).from(conversions).where(and(eq(conversions.orgId, input.orgId), eq(conversions.authorityRootId, grant.rootId)));
      for (const block of grant.chain) {
        let used = 0n;
        for (const c of committed) {
          // Budget is consumed by live or settled conversions only. Released, rejected, expired, failed without
          // a reservation and reversed conversions do not consume it. An AUTHORIZED conversion whose quote has
          // expired can never reserve, so it stops consuming budget at expiry (reserve would mark it EXPIRED).
          if (!AUTHORITY_BUDGET_STATES.has(c.state) || c.releaseEntryId !== null) continue;
          if (c.state === "AUTHORIZED" && c.expiresAt.getTime() <= now.getTime()) continue;
          const storedRoot = Array.isArray(c.authorityChain) && c.authorityChain[0] && typeof c.authorityChain[0] === "object"
            ? (c.authorityChain[0] as { issuer?: unknown }).issuer : null;
          if (storedRoot !== grant.principal) continue;
          if (c.fromAssetId !== grant.caps.fromAssetId) continue;
          if (!Array.isArray(c.authorityBlockIds) || !c.authorityBlockIds.includes(block.id)) continue;
          used += BigInt(String(c.fromAmountAtomic));
        }
        if (used + fromAmount > BigInt(block.caps.totalBudgetAtomic)) {
          throw new ConversionError("AUTHORITY_BUDGET_EXCEEDED", `The conversion would exceed the aggregate budget of authority block ${block.id}.`, 409);
        }
      }
    }

    const b = input.bounds ?? {};
    let maxFrom: bigint | null = null, maxFee: bigint | null = null, authMinTo: bigint | null = null, maxSlippage: number | null = null;
    if (b.maxFromAtomic !== undefined) {
      maxFrom = unsigned(b.maxFromAtomic, "Maximum source amount");
      if (fromAmount > maxFrom) throw new ConversionError("EXCEEDS_MAX_AMOUNT", `Source amount ${fromAmount} is above the authorized maximum ${maxFrom}.`, 422);
    }
    if (b.maxFeeAtomic !== undefined) {
      maxFee = unsigned(b.maxFeeAtomic, "Maximum fee");
      if (fee > maxFee) throw new ConversionError("EXCEEDS_MAX_FEE", `Quoted fee ${fee} is above the authorized maximum ${maxFee}.`, 422);
    }
    if (b.minToAtomic !== undefined) {
      const requested = unsigned(b.minToAtomic, "Minimum destination amount");
      if (requested > toAmount) throw new ConversionError("MIN_TO_ABOVE_QUOTE", `Requested minimum ${requested} is above the quoted destination amount ${toAmount}.`, 422);
      authMinTo = requested > quoteMinTo ? requested : quoteMinTo;
    } else {
      authMinTo = quoteMinTo;
    }
    if (b.maxSlippageBps !== undefined) {
      if (!Number.isInteger(b.maxSlippageBps) || b.maxSlippageBps < 0 || b.maxSlippageBps > 10_000) throw new ConversionError("INVALID_SLIPPAGE", "Maximum slippage must be an integer from 0 to 10000 basis points.", 422);
      maxSlippage = b.maxSlippageBps;
      if (quoteRow.slippageBps > maxSlippage) throw new ConversionError("EXCEEDS_SLIPPAGE_TOLERANCE", `Quoted slippage ${quoteRow.slippageBps} bps is above the authorized maximum ${maxSlippage} bps.`, 422);
    }

    const normAsset = (id: string, what: string) => {
      try { return requireAssetById(id).id; } catch (e) { throw new ConversionError("UNSUPPORTED_ASSET", `${what}: ${e instanceof Error ? e.message : String(e)}`); }
    };
    if (input.scope?.allowedFromAssets) {
      const allowed = new Set(input.scope.allowedFromAssets.map((a) => normAsset(a, "Allowed source asset")));
      if (!allowed.has(row.fromAssetId)) throw new ConversionError("ASSET_NOT_ALLOWED", `Source asset ${row.fromAssetId} is not in the authorized scope.`, 403);
    }
    if (input.scope?.allowedToAssets) {
      const allowed = new Set(input.scope.allowedToAssets.map((a) => normAsset(a, "Allowed destination asset")));
      if (!allowed.has(row.toAssetId)) throw new ConversionError("ASSET_NOT_ALLOWED", `Destination asset ${row.toAssetId} is not in the authorized scope.`, 403);
    }

    const refTaken = await tx.query.conversions.findFirst({ where: and(eq(conversions.orgId, input.orgId), eq(conversions.ref, input.ref)) });
    if (refTaken && refTaken.id !== row.id) throw new ConversionError("REF_ALREADY_USED", `Conversion reference ${JSON.stringify(input.ref)} is already used.`, 409);
    const authorizedBy = (grant ? `agent:${grant.leafKey}` : (input.authorizedBy ?? input.owner.ownerId)).trim();
    if (!authorizedBy) throw new ConversionError("AUTHORIZER_REQUIRED", "Name who authorized the conversion.", 422);

    const [updated] = await tx.update(conversions).set({
      state: "AUTHORIZED", ownerKind: input.owner.ownerKind, ownerId: input.owner.ownerId, ref: input.ref,
      authorizedBy: authorizedBy.slice(0, 200), authorizedAt: now,
      authMaxFromAtomic: maxFrom === null ? null : maxFrom.toString(),
      authMaxFeeAtomic: maxFee === null ? null : maxFee.toString(),
      authMinToAtomic: authMinTo.toString(),
      authMaxSlippageBps: maxSlippage,
      ...(grant ? {
        authorityRootId: grant.rootId,
        authorityBlockIds: grant.chain.map((block) => block.id),
        authorityLeafKey: grant.leafKey,
        authorityChain: grant.chain as unknown as Record<string, unknown>[],
      } : {}),
      updatedAt: now,
    }).where(eq(conversions.id, row.id)).returning();
    if (!updated) throw new Error("Conversion authorization update returned no row.");
    await appendEvent(tx, {
      orgId: input.orgId, conversionId: row.id, eventKey: `authorized:${input.ref}`, kind: "state",
      payload: {
        state: "AUTHORIZED", ownerKind: input.owner.ownerKind, ownerId: input.owner.ownerId, authorizedBy, authMinToAtomic: authMinTo.toString(),
        ...(grant ? { authorityRootId: grant.rootId, authorityLeafKey: grant.leafKey, authorityLeafBlockId: grant.chain[grant.chain.length - 1]?.id } : {}),
      },
      note: "Conversion authorized.",
    });
    return { expired: false, row: updated };
  });
  if (outcome.expired) throw new ConversionError("QUOTE_EXPIRED", "The quote expired before authorization.", 409);
  return outcome.row;
}

// ---------------------------------------------------------------------------
// Autonomous agent conversion under a signed asset-aware authority
// ---------------------------------------------------------------------------

export type AgentConversionInput = {
  authority: { chain: ConversionAuthorityBlock[]; intent: SignedConversionIntent };
};

/**
 * One signed agent request: verify the authority chain and intent, resolve the organization from the root
 * issuer's principal mapping and the agent account from the leaf holder, request a fresh quote from an allowed
 * provider, then authorize, reserve and execute. The organization is never taken from the request body.
 * The aggregate budget, exact amount, fee ceiling, slippage ceiling, provider and asset scope are enforced in
 * `authorizeConversion` under the authority lock. Production still refuses non-live providers in `requestQuote`.
 */
export async function executeAgentConversion(input: AgentConversionInput, deps?: Deps): Promise<ConversionRow> {
  const now = nowOf(deps);
  const chainCheck = await verifyConversionAuthorityChain(input?.authority?.chain, now);
  const intentCheck = await verifyConversionIntent(chainCheck, input?.authority?.intent, now);
  if (!chainCheck.ok || !intentCheck.ok || !intentCheck.request || !chainCheck.caps) {
    const v = intentCheck.violations[0] ?? chainCheck.violations[0];
    throw new ConversionError(v?.code ?? "AUTHORITY_INVALID", v?.detail ?? "The conversion authority is not valid.", 403);
  }
  const req = intentCheck.request;
  const orgId = await orgForPrincipal(chainCheck.principal);
  if (!orgId) throw new ConversionError("ORG_NOT_ATTRIBUTED", "The authority's root issuer is not mapped to an active organization.", 403);
  const agent = await getDb().query.accounts.findFirst({ where: and(eq(accounts.agent, chainCheck.leafHolder), eq(accounts.orgId, orgId)) });
  if (!agent) throw new ConversionError("AGENT_ACCOUNT_NOT_FOUND", "The leaf holder has no agent account in the authority's organization.", 403);
  if (agent.frozenAt) throw new ConversionError("ACCOUNT_FROZEN", "The agent account is frozen.", 403);

  const quoted = await requestQuote({
    orgId, providerId: req.provider, fromAssetId: req.fromAssetId, toAssetId: req.toAssetId, fromAmountAtomic: req.fromAmountAtomic,
  }, deps);
  const authorized = await authorizeConversion({
    orgId, quoteId: quoted.quote.id, ref: req.reference,
    owner: { ownerKind: "agent", ownerId: chainCheck.leafHolder }, authorizedBy: `agent:${chainCheck.leafHolder}`,
    expectedQuoteFingerprint: quoted.quote.fingerprint,
    bounds: {
      maxFromAtomic: req.fromAmountAtomic, maxFeeAtomic: req.maxFeeAtomic,
      ...(req.minToAtomic !== "0" ? { minToAtomic: req.minToAtomic } : {}),
      maxSlippageBps: req.maxSlippageBps,
    },
    scope: { allowedFromAssets: [chainCheck.caps.fromAssetId], allowedToAssets: [...chainCheck.caps.toAssets] },
    authority: input.authority,
  }, deps);
  try {
    await reserveConversion({ orgId, conversionId: authorized.id }, deps);
  } catch (e) {
    // Reservation was refused before any funds moved (for example, insufficient available balance or no
    // provisioned account). Release the authorization immediately so it does not consume the authority budget
    // until its quote expires. Only an AUTHORIZED row with no reserve entry is changed; a reservation that
    // committed is never touched here.
    const message = e instanceof Error ? e.message : String(e);
    const now = nowOf(deps);
    try {
      await getDb().transaction(async (tx) => {
        await lockConversion(tx, orgId, authorized.id);
        const live = await readConversionRow(tx, orgId, authorized.id);
        if (live.state !== "AUTHORIZED" || live.reserveEntryId !== null) return;
        const [updated] = await tx.update(conversions).set({
          state: "FAILED", failureCode: "RESERVATION_FAILED", failureMessage: `Reservation refused: ${message}`.slice(0, 500), updatedAt: now,
        }).where(and(eq(conversions.id, live.id), eq(conversions.state, "AUTHORIZED"))).returning();
        if (updated) {
          await appendEvent(tx, { orgId, conversionId: live.id, eventKey: "reservation-failed", kind: "state", payload: { state: "FAILED", code: "RESERVATION_FAILED" }, note: "Reservation refused before execution; authorization released." });
        }
      });
    } catch {
      // The original reservation failure is the error the caller needs; expiry still releases budget later.
    }
    throw e;
  }
  return executeConversion({ orgId, conversionId: authorized.id }, deps);
}

// ---------------------------------------------------------------------------
// Reservation
// ---------------------------------------------------------------------------

export type ReserveConversionResult = { conversion: ConversionRow; entry: PostedEntry | null; duplicate: boolean };

export async function reserveConversion(input: { orgId: string; conversionId: string }, deps?: Deps): Promise<ReserveConversionResult> {
  assertOrg(input.orgId);
  const now = nowOf(deps);
  const outcome = await getDb().transaction(async (tx): Promise<{ expired: true } | { expired: false; result: ReserveConversionResult }> => {
    await lockConversion(tx, input.orgId, input.conversionId);
    const row = await readConversionRow(tx, input.orgId, input.conversionId);
    assertRowProviderAllowedInProduction(row.provider, deps?.provider);
    if (row.state === "RESERVED") return { expired: false, result: { conversion: row, entry: null, duplicate: true } };
    if (row.state !== "AUTHORIZED") throw new ConversionError("INVALID_STATE", `Conversion ${row.id} is ${row.state}; only an AUTHORIZED conversion can reserve funds.`, 409);
    const ownerKind = row.ownerKind as BalanceOwnerKind;
    const ownerId = row.ownerId ?? "";
    assertOwner(ownerKind, ownerId);
    if (now.getTime() >= row.expiresAt.getTime()) {
      await tx.update(conversions).set({ state: "EXPIRED", failureCode: "QUOTE_EXPIRED", failureMessage: "The quote expired before reservation.", updatedAt: now }).where(eq(conversions.id, row.id));
      await appendEvent(tx, { orgId: input.orgId, conversionId: row.id, eventKey: "expired-before-reserve", kind: "state", payload: { state: "EXPIRED" }, note: "Quote expired before reservation." });
      return { expired: true };
    }
    const entry = await reserveAsset({
      orgId: input.orgId, ownerKind, ownerId, assetId: row.fromAssetId,
      amount: BigInt(String(row.fromAmountAtomic)), ref: `conversion:${row.id}:reserve`, memo: `Reserve source for conversion ${row.id}`,
    }, tx);
    const [updated] = await tx.update(conversions).set({ state: "RESERVED", reserveEntryId: entry.entry.id, updatedAt: now }).where(eq(conversions.id, row.id)).returning();
    await appendEvent(tx, { orgId: input.orgId, conversionId: row.id, eventKey: "reserved", kind: "state", payload: { state: "RESERVED", entryId: entry.entry.id }, note: "Source funds reserved in the asset journal." });
    return { expired: false, result: { conversion: updated ?? row, entry, duplicate: false } };
  });
  if (outcome.expired) throw new ConversionError("QUOTE_EXPIRED", "The quote expired before reservation.", 409);
  return outcome.result;
}

// ---------------------------------------------------------------------------
// Settlement and failure helpers (all called inside a conversion-locked transaction)
// ---------------------------------------------------------------------------

async function releaseReservationInTx(tx: Tx, row: ConversionRow, refSuffix: string, now: Date): Promise<number | null> {
  if (!row.ownerKind || !row.ownerId || row.releaseEntryId !== null) return row.releaseEntryId;
  const released = await releaseAssetReserve({
    orgId: row.orgId, ownerKind: row.ownerKind, ownerId: row.ownerId, assetId: row.fromAssetId,
    amount: BigInt(String(row.fromAmountAtomic)), ref: `conversion:${row.id}:${refSuffix}`,
    memo: `Return reserved funds for conversion ${row.id}`,
  }, tx);
  return released.entry.id;
}

async function parkInTx(tx: Tx, row: ConversionRow, state: ConversionState, a: { code: string; message: string; providerStatus?: string | null; providerRef?: string | null; now: Date; eventKey: string; receivedAtomic?: string | null }): Promise<ConversionRow> {
  const [updated] = await tx.update(conversions).set({
    state, failureCode: a.code, failureMessage: a.message.slice(0, 500),
    providerStatus: a.providerStatus ?? row.providerStatus,
    providerRef: a.providerRef ?? row.providerRef,
    ...(a.receivedAtomic !== undefined ? { receivedAtomic: a.receivedAtomic } : {}),
    updatedAt: a.now,
  }).where(eq(conversions.id, row.id)).returning();
  await appendEvent(tx, {
    orgId: row.orgId, conversionId: row.id, eventKey: a.eventKey, kind: "state",
    payload: { state, code: a.code, providerStatus: a.providerStatus ?? null }, note: a.message.slice(0, 500),
  });
  return updated ?? row;
}

async function failInTx(tx: Tx, row: ConversionRow, target: "REJECTED" | "FAILED" | "REVERSED", a: { code: string; message: string; providerStatus?: string | null; now: Date; eventKey: string; releaseSuffix?: string }): Promise<ConversionRow> {
  let releaseEntryId = row.releaseEntryId;
  if (RELEASABLE_STATES.has(row.state) && releaseEntryId === null) {
    releaseEntryId = await releaseReservationInTx(tx, row, a.releaseSuffix ?? "release", a.now);
  }
  const [updated] = await tx.update(conversions).set({
    state: target, releaseEntryId, failureCode: a.code, failureMessage: a.message.slice(0, 500),
    providerStatus: a.providerStatus ?? row.providerStatus, updatedAt: a.now,
  }).where(eq(conversions.id, row.id)).returning();
  await appendEvent(tx, {
    orgId: row.orgId, conversionId: row.id, eventKey: a.eventKey, kind: "state",
    payload: { state: target, code: a.code, releaseEntryId, providerStatus: a.providerStatus ?? null }, note: a.message.slice(0, 500),
  });
  return updated ?? row;
}

function receiptBody(a: {
  row: ConversionRow; provider: ConversionProvider; received: bigint; fee: bigint; providerRef: string | null;
  providerStatus: string | null; settlementEntryId: number; gatewayPublicKey: string; issuedAt: string;
}): ConversionReceiptBody {
  const { row } = a;
  const external = a.providerRef
    ? [`Ask ${a.provider.label} about conversion reference ${a.providerRef}: compare the delivered amount and state.`]
    : [`Ask ${a.provider.label} about conversion ${row.id}: no provider reference was returned yet.`];
  return {
    v: CONVERSION_RECEIPT_VERSION,
    conversionId: row.id, orgId: row.orgId, quoteId: row.quoteId, quoteFingerprint: row.quoteFingerprint,
    provider: { id: a.provider.id, label: a.provider.label, mode: a.provider.mode, live: a.provider.live },
    owner: { kind: row.ownerKind as BalanceOwnerKind, id: row.ownerId ?? "" },
    from: { assetId: row.fromAssetId, amountAtomic: String(row.fromAmountAtomic), amount: formatAmount(BigInt(String(row.fromAmountAtomic)), row.fromAssetId) },
    to: { assetId: row.toAssetId, amountAtomic: a.received.toString(), amount: formatAmount(a.received, row.toAssetId) },
    fee: { assetId: row.feeAssetId, amountAtomic: a.fee.toString(), amount: formatAmount(a.fee, row.feeAssetId) },
    rate: { numerator: String(row.rateNumerator), denominator: String(row.rateDenominator) },
    minToAtomic: String(row.minToAtomic), slippageBps: row.slippageBps,
    receivedAtomic: a.received.toString(), providerRef: a.providerRef, providerStatus: a.providerStatus,
    settlementEntryId: a.settlementEntryId, issuedAt: a.issuedAt, gateway: a.gatewayPublicKey,
    verification: {
      offline: [
        "The gateway's Ed25519 signature over this conversion receipt body.",
        "The conversion quote fingerprint binds the assets, amounts, fee, rate, minimum output and expiry.",
      ],
      external,
      note: "A valid signature proves the gateway recorded this conversion and its quote. It does not prove the provider moved money: only the provider can confirm that by the reference named in `external`.",
    },
  };
}

async function settleInTx(tx: Tx, row: ConversionRow, a: {
  provider: ConversionProvider; providerRef: string | null; receivedAtomic?: string | null; feeAtomic?: string | null;
  providerStatus?: string | null; now: Date; eventKey: string;
}): Promise<ConversionRow> {
  if (row.state === "SETTLED") return row; // duplicate result: destination credited once
  if (LOCKED_CONVERSION_STATES.has(row.state)) return row; // stale result after a terminal state
  if (!ACTIVE_PROVIDER_STATES.has(row.state) || !row.ownerKind || !row.ownerId) {
    throw new ConversionError("INVALID_STATE", `Conversion ${row.id} is ${row.state}; it cannot settle.`, 409);
  }
  const providerRef = a.providerRef ?? row.providerRef;
  const providerStatus = a.providerStatus ?? row.providerStatus;
  // A provider reference may not change mid-conversion: a mismatched reference is a red flag, not a settlement.
  if (row.providerRef && a.providerRef && a.providerRef !== row.providerRef) {
    return parkInTx(tx, row, "REVIEW_REQUIRED", {
      code: "PROVIDER_REF_MISMATCH", message: `The provider reported reference ${a.providerRef}, but this conversion is bound to ${row.providerRef}. Nothing was credited.`, providerStatus, providerRef: row.providerRef, now: a.now, eventKey: a.eventKey,
    });
  }
  // Incomplete receipt data is never guessed: park for review and keep the reservation.
  if (a.receivedAtomic === null || a.receivedAtomic === undefined) {
    return parkInTx(tx, row, "REVIEW_REQUIRED", {
      code: "INCOMPLETE_PROVIDER_RESULT", message: "The provider reported settlement without a received amount. Nothing was credited.", providerStatus, providerRef, now: a.now, eventKey: a.eventKey,
    });
  }
  if (!providerRef || !providerRef.trim()) {
    return parkInTx(tx, row, "REVIEW_REQUIRED", {
      code: "INCOMPLETE_PROVIDER_RESULT", message: "The provider reported settlement without a provider reference. Nothing was credited.", providerStatus, providerRef: row.providerRef, now: a.now, eventKey: a.eventKey,
    });
  }
  if (a.feeAtomic === null || a.feeAtomic === undefined) {
    return parkInTx(tx, row, "REVIEW_REQUIRED", {
      code: "INCOMPLETE_PROVIDER_RESULT", message: "The provider reported settlement without the actual fee. Nothing was credited.", providerStatus, providerRef, now: a.now, eventKey: a.eventKey,
    });
  }
  let received: bigint, actualFeeRaw: bigint;
  try {
    received = unsigned(a.receivedAtomic, "Received amount");
    actualFeeRaw = unsigned(a.feeAtomic, "Actual fee");
  } catch (e) {
    return parkInTx(tx, row, "REVIEW_REQUIRED", {
      code: "INVALID_PROVIDER_RESULT", message: e instanceof Error ? e.message : "The provider reported an invalid settled amount. Nothing was credited.", providerStatus, providerRef, now: a.now, eventKey: a.eventKey,
    });
  }
  const quoteFee = BigInt(String(row.feeAtomic));
  const maxFee = row.authMaxFeeAtomic !== null ? BigInt(String(row.authMaxFeeAtomic)) : null;
  if (received <= 0n) {
    return parkInTx(tx, row, "REVIEW_REQUIRED", {
      code: "INVALID_PROVIDER_RESULT", message: "The provider reported a non-positive received amount. Nothing was credited.", providerStatus, providerRef, now: a.now, eventKey: a.eventKey,
    });
  }
  if (actualFeeRaw > quoteFee || (maxFee !== null && actualFeeRaw > maxFee) || actualFeeRaw >= BigInt(String(row.fromAmountAtomic))) {
    return parkInTx(tx, row, "REVIEW_REQUIRED", {
      code: "FEE_EXCEEDS_AUTHORIZATION", message: `The provider charged fee ${actualFeeRaw}, above the authorized fee ${maxFee !== null && maxFee < quoteFee ? maxFee : quoteFee}. Nothing was credited.`, providerStatus, providerRef, now: a.now, eventKey: a.eventKey,
    });
  }
  const quoteMin = BigInt(String(row.minToAtomic));
  const authMin = row.authMinToAtomic !== null ? BigInt(String(row.authMinToAtomic)) : quoteMin;
  const requiredMin = authMin > quoteMin ? authMin : quoteMin;
  if (received < requiredMin) {
    return parkInTx(tx, row, "REVIEW_REQUIRED", {
      code: "SLIPPAGE_OUTSIDE_TOLERANCE", message: `The provider settled ${received}, below the protected minimum ${requiredMin}. Nothing was credited.`, providerStatus, providerRef, now: a.now, eventKey: a.eventKey,
    });
  }

  // Destination owner accounts and clearing/fee accounts. Provisioning is idempotent and runs in this tx.
  const fromAmount = BigInt(String(row.fromAmountAtomic));
  const fromOwner = await provisionAssetAccount({ orgId: row.orgId, ownerKind: row.ownerKind, ownerId: row.ownerId, assetId: row.fromAssetId }, tx);
  const toOwner = await provisionAssetAccount({ orgId: row.orgId, ownerKind: row.ownerKind, ownerId: row.ownerId, assetId: row.toAssetId }, tx);
  const clearingFrom = await ensureLedgerAccount({ orgId: row.orgId, code: `clearing:conversion:${row.fromAssetId}`, name: `Conversion clearing ${row.fromAssetId}`, type: "clearing", assetId: row.fromAssetId }, tx);
  const clearingTo = await ensureLedgerAccount({ orgId: row.orgId, code: `clearing:conversion:${row.toAssetId}`, name: `Conversion clearing ${row.toAssetId}`, type: "clearing", assetId: row.toAssetId }, tx);
  const postings = [
    { accountId: fromOwner.accounts.reserved, assetId: row.fromAssetId, atomic: fromAmount, memo: "source reserved out" },
    { accountId: clearingFrom.id, assetId: row.fromAssetId, atomic: -(fromAmount - actualFeeRaw), memo: "source net to conversion clearing" },
    ...(actualFeeRaw > 0n ? [{
      accountId: (await ensureLedgerAccount({ orgId: row.orgId, code: `income:conversion:fees:${row.fromAssetId}`, name: `Conversion fees ${row.fromAssetId}`, type: "income", assetId: row.fromAssetId }, tx)).id,
      assetId: row.fromAssetId, atomic: -actualFeeRaw, memo: "conversion fee",
    }] : []),
    { accountId: clearingTo.id, assetId: row.toAssetId, atomic: received, memo: "destination from conversion clearing" },
    { accountId: toOwner.accounts.available, assetId: row.toAssetId, atomic: -received, memo: "destination owner available" },
  ];
  const posted = await postJournalEntry({
    orgId: row.orgId, kind: "conversion", ref: `conversion:${row.id}:settle`,
    description: `Conversion ${row.id} settled: ${row.fromAssetId} → ${row.toAssetId}`,
    postings,
    metadata: {
      conversionId: row.id, provider: row.provider, providerMode: row.providerMode, providerRef, quoteFingerprint: row.quoteFingerprint,
      rateNumerator: String(row.rateNumerator), rateDenominator: String(row.rateDenominator), receivedAtomic: received.toString(),
      feeAtomic: actualFeeRaw.toString(), minToAtomic: row.minToAtomic.toString(), slippageBps: row.slippageBps,
    },
  }, tx);
  // Receipt signing uses the gateway key. This is a record signature, not provider evidence.
  const key = await gatewayKey();
  const issuedAt = a.now.toISOString();
  const body = receiptBody({
    row, provider: a.provider, received, fee: actualFeeRaw, providerRef, providerStatus,
    settlementEntryId: posted.entry.id, gatewayPublicKey: key.publicKey, issuedAt,
  });
  const sig = await E.signDetached(key.privateKey, CONVERSION_RECEIPT_VERSION, body);
  const receipt: ConversionReceipt = { ...body, sig };
  const [updated] = await tx.update(conversions).set({
    state: "SETTLED", providerRef, providerStatus, receivedAtomic: received.toString(), actualFeeAtomic: actualFeeRaw.toString(),
    settlementEntryId: posted.entry.id, settledAt: a.now, updatedAt: a.now, failureCode: null, failureMessage: null, receipt,
  }).where(eq(conversions.id, row.id)).returning();
  await appendEvent(tx, {
    orgId: row.orgId, conversionId: row.id, eventKey: a.eventKey, kind: "settled",
    payload: { state: "SETTLED", settlementEntryId: posted.entry.id, receivedAtomic: received.toString(), feeAtomic: actualFeeRaw.toString(), providerRef },
    note: "Destination credited once and a signed conversion receipt issued.",
  });
  return updated ?? row;
}

async function reverseSettledInTx(tx: Tx, row: ConversionRow, a: { provider: ConversionProvider; reason: string; providerStatus?: string | null; now: Date; eventKey: string }): Promise<ConversionRow> {
  if (row.state !== "SETTLED" || row.settlementEntryId === null) {
    return failInTx(tx, row, "REVERSED", { code: "PROVIDER_REVERSED", message: a.reason, providerStatus: a.providerStatus, now: a.now, eventKey: a.eventKey, releaseSuffix: "release-reversed" });
  }
  // Serialise with any concurrent spend of the destination balance, then check it covers the debit.
  // If it does not, do not force it: park for a person.
  const lockKey = `asset-balance|${row.orgId}|${row.ownerKind}|${row.ownerId}|${row.toAssetId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  const dest = await tx.query.assetBalances.findFirst({ where: and(
    eq(assetBalances.orgId, row.orgId), eq(assetBalances.ownerKind, row.ownerKind!), eq(assetBalances.ownerId, row.ownerId!), eq(assetBalances.assetId, row.toAssetId),
  ) });
  const received = BigInt(String(row.receivedAtomic ?? "0"));
  if (!dest || BigInt(String(dest.availableAtomic)) < received) {
    return parkInTx(tx, row, "REVIEW_REQUIRED", {
      code: "REVERSAL_INSUFFICIENT_DESTINATION", message: "The provider reversed the conversion, but the destination balance no longer covers it. Review manually.", providerStatus: a.providerStatus, now: a.now, eventKey: a.eventKey,
    });
  }
  const reversed = await reverseJournalEntry({ orgId: row.orgId, entryId: row.settlementEntryId, ref: `conversion:${row.id}:reverse-settle`, reason: `Reversal of conversion ${row.id}: ${a.reason}` }, tx);
  const releaseEntryId = await releaseReservationInTx(tx, { ...row, state: "SETTLED" }, "release-reversed", a.now);
  await appendEvent(tx, {
    orgId: row.orgId, conversionId: row.id, eventKey: `${a.eventKey}:reverse`, kind: "reversed",
    payload: { reversalEntryId: reversed.entry.id, releaseEntryId }, note: a.reason.slice(0, 500),
  });
  const [updated] = await tx.update(conversions).set({
    state: "REVERSED", reversalEntryId: reversed.entry.id, releaseEntryId,
    providerStatus: a.providerStatus ?? row.providerStatus, failureCode: "PROVIDER_REVERSED", failureMessage: a.reason.slice(0, 500), updatedAt: a.now,
  }).where(eq(conversions.id, row.id)).returning();
  return updated ?? row;
}

async function applyExecutionOrReadResult(a: {
  orgId: string; conversionId: string; provider: ConversionProvider; source: "execute" | "readback";
  result: ProviderExecutionResult | ProviderReadResult; now: Date;
}): Promise<ConversionRow> {
  const { orgId, conversionId, provider, source, result, now } = a;
  const eventBase = `${source}:${result.kind}:${conversionSha256(JSON.stringify(result)).slice(0, 24)}`;
  return getDb().transaction(async (tx) => {
    await lockConversion(tx, orgId, conversionId);
    const row = await readConversionRow(tx, orgId, conversionId);
    if (row.provider !== provider.id) throw new ConversionError("PROVIDER_MISMATCH", `Conversion ${row.id} uses provider ${row.provider}, not ${provider.id}.`, 422);

    // A provider reference may not change mid-conversion, for any result kind. A different reference is a red
    // flag: park for review instead of overwriting the bound reference.
    const incomingRef = "providerRef" in result && typeof result.providerRef === "string" && result.providerRef.trim() ? result.providerRef : null;
    if (incomingRef && row.providerRef && incomingRef !== row.providerRef) {
      if (LOCKED_CONVERSION_STATES.has(row.state)) return row;
      return parkInTx(tx, row, "REVIEW_REQUIRED", {
        code: "PROVIDER_REF_MISMATCH", message: `The provider reported reference ${incomingRef}, but this conversion is bound to ${row.providerRef}. Nothing was credited.`,
        providerRef: row.providerRef, now, eventKey: eventBase,
      });
    }

    if (result.kind === "timeout") {
      if (LOCKED_CONVERSION_STATES.has(row.state)) return row;
      if (!ACTIVE_PROVIDER_STATES.has(row.state) && row.state !== "RESERVED") return row;
      return parkInTx(tx, row, "IN_DOUBT", { code: "PROVIDER_TIMEOUT", message: "The provider call timed out; the outcome is unknown and the reservation is kept.", providerStatus: row.providerStatus, now, eventKey: eventBase });
    }
    if (result.kind === "lost_response") {
      if (LOCKED_CONVERSION_STATES.has(row.state)) return row;
      if (!ACTIVE_PROVIDER_STATES.has(row.state) && row.state !== "RESERVED") return row;
      return parkInTx(tx, row, "IN_DOUBT", { code: "PROVIDER_RESPONSE_LOST", message: "The provider may have accepted the conversion but the response was lost; the reservation is kept until read-back.", providerRef: result.providerRef ?? row.providerRef, now, eventKey: eventBase });
    }
    if (result.kind === "accepted") {
      if (result.status === "settled") {
        return settleInTx(tx, row, { provider, providerRef: result.providerRef, receivedAtomic: result.receivedAtomic, feeAtomic: result.feeAtomic, providerStatus: result.providerStatus, now, eventKey: eventBase });
      }
      if (LOCKED_CONVERSION_STATES.has(row.state)) return row; // never downgrade a terminal outcome
      if (!ACTIVE_PROVIDER_STATES.has(row.state)) return row;
      const nextState: ConversionState = result.status === "confirming" ? "CONFIRMING" : result.status === "pending" ? "PENDING" : "SUBMITTED";
      const [updated] = await tx.update(conversions).set({
        state: nextState, providerRef: result.providerRef, providerStatus: result.providerStatus ?? nextState, updatedAt: now,
      }).where(eq(conversions.id, row.id)).returning();
      await appendEvent(tx, { orgId, conversionId, eventKey: eventBase, kind: "provider", payload: { state: nextState, providerRef: result.providerRef, providerStatus: result.providerStatus ?? null }, note: `Provider reported ${result.status}. No destination credit yet.` });
      return updated ?? row;
    }
    if (result.kind === "pending" || result.kind === "confirming") {
      if (LOCKED_CONVERSION_STATES.has(row.state)) return row; // out-of-order stale event: never downgrade
      if (!ACTIVE_PROVIDER_STATES.has(row.state)) return row;
      const nextState: ConversionState = result.kind === "confirming" ? "CONFIRMING" : "PENDING";
      const [updated] = await tx.update(conversions).set({
        state: nextState, providerRef: result.providerRef ?? row.providerRef, providerStatus: result.providerStatus ?? nextState, updatedAt: now,
      }).where(eq(conversions.id, row.id)).returning();
      await appendEvent(tx, { orgId, conversionId, eventKey: eventBase, kind: "provider", payload: { state: nextState, providerRef: result.providerRef ?? null, providerStatus: result.providerStatus ?? null }, note: `Provider still reports ${result.kind}. No destination credit yet.` });
      return updated ?? row;
    }
    if (result.kind === "settled") {
      return settleInTx(tx, row, { provider, providerRef: result.providerRef, receivedAtomic: result.receivedAtomic, feeAtomic: result.feeAtomic, providerStatus: result.providerStatus, now, eventKey: eventBase });
    }
    if (result.kind === "incomplete") {
      if (LOCKED_CONVERSION_STATES.has(row.state)) return row;
      if (!ACTIVE_PROVIDER_STATES.has(row.state)) return row;
      return parkInTx(tx, row, "REVIEW_REQUIRED", { code: "INCOMPLETE_PROVIDER_RESULT", message: result.detail, providerRef: result.providerRef ?? row.providerRef, providerStatus: result.providerStatus, now, eventKey: eventBase });
    }
    if (result.kind === "rejected" || result.kind === "failed") {
      if (LOCKED_CONVERSION_STATES.has(row.state)) return row; // stale refusal after a settled/reversed outcome
      if (!ACTIVE_PROVIDER_STATES.has(row.state)) return row;
      const target: "REJECTED" | "FAILED" = result.kind === "rejected" ? "REJECTED" : "FAILED";
      const code = result.kind === "rejected" ? result.code : (result.code ?? "PROVIDER_FAILED");
      return failInTx(tx, row, target, { code, message: result.message, providerStatus: result.providerStatus, now, eventKey: eventBase });
    }
    // A read-back that could not be completed proves nothing about execution: keep the reservation and park IN_DOUBT.
    if (result.kind === "unavailable") {
      if (LOCKED_CONVERSION_STATES.has(row.state)) return row;
      if (!ACTIVE_PROVIDER_STATES.has(row.state)) return row;
      return parkInTx(tx, row, "IN_DOUBT", { code: result.code ?? "PROVIDER_READ_UNAVAILABLE", message: result.detail, providerStatus: row.providerStatus, now, eventKey: eventBase });
    }
    if (result.kind === "reversed") {
      if (row.state === "REVERSED" || row.state === "FAILED" || row.state === "REJECTED") return row;
      const reason = result.reason ?? "The provider reversed the conversion.";
      if (row.state === "SETTLED") return reverseSettledInTx(tx, row, { provider, reason, providerStatus: result.providerStatus, now, eventKey: eventBase });
      if (RELEASABLE_STATES.has(row.state)) {
        return failInTx(tx, row, "REVERSED", { code: "PROVIDER_REVERSED", message: reason, providerStatus: result.providerStatus, now, eventKey: eventBase, releaseSuffix: "release-reversed" });
      }
      return row;
    }
    // not_found / timeout from read-back: keep the reservation and park for investigation, never release blindly.
    if (result.kind === "not_found") {
      if (LOCKED_CONVERSION_STATES.has(row.state)) return row;
      if (!ACTIVE_PROVIDER_STATES.has(row.state)) return row;
      return parkInTx(tx, row, "IN_DOUBT", { code: "PROVIDER_NOT_FOUND", message: "The provider has no record of this conversion yet; the reservation is kept.", now, eventKey: eventBase });
    }
    return row;
  });
}

// ---------------------------------------------------------------------------
// Execution and read-back
// ---------------------------------------------------------------------------

export async function executeConversion(input: { orgId: string; conversionId: string }, deps?: Deps): Promise<ConversionRow> {
  assertOrg(input.orgId);
  const now = nowOf(deps);
  const outcome = await getDb().transaction(async (tx): Promise<
    | { kind: "existing"; row: ConversionRow }
    | { kind: "expired"; row: ConversionRow }
    | { kind: "ready"; row: ConversionRow; quote: ConversionQuoteRow; provider: ConversionProvider }
  > => {
    await lockConversion(tx, input.orgId, input.conversionId);
    const row = await readConversionRow(tx, input.orgId, input.conversionId);
    if (row.state === "RESERVED") {
      // Resolve the provider and check its capability BEFORE changing state: an unconfigured provider or a
      // missing capability must leave the conversion RESERVED with its funds reserved, never stuck in SUBMITTED.
      const provider = resolveProvider(row.provider, deps?.provider);
      assertProviderAllowedInProduction(provider);
      if (!provider.capabilities.execute) throw new ConversionError("UNSUPPORTED_CAPABILITY", `${provider.label} cannot execute conversions.`);
      if (now.getTime() >= row.expiresAt.getTime()) {
        const releaseEntryId = await releaseReservationInTx(tx, row, "release-expired", now);
        const [expired] = await tx.update(conversions).set({
          state: "EXPIRED", releaseEntryId, failureCode: "QUOTE_EXPIRED", failureMessage: "The quote expired before execution; reserved funds returned.", updatedAt: now,
        }).where(eq(conversions.id, row.id)).returning();
        await appendEvent(tx, { orgId: input.orgId, conversionId: row.id, eventKey: "expired-before-execute", kind: "state", payload: { state: "EXPIRED", releaseEntryId }, note: "Quote expired before execution; reservation released." });
        return { kind: "expired", row: expired ?? row };
      }
      const [submitted] = await tx.update(conversions).set({ state: "SUBMITTED", submittedAt: now, updatedAt: now }).where(eq(conversions.id, row.id)).returning();
      await appendEvent(tx, { orgId: input.orgId, conversionId: row.id, eventKey: "submitted", kind: "state", payload: { state: "SUBMITTED" }, note: "Conversion submitted to provider." });
      const quote = await tx.query.conversionQuotes.findFirst({ where: and(eq(conversionQuotes.id, row.quoteId), eq(conversionQuotes.orgId, input.orgId)) });
      if (!quote) throw new ConversionError("QUOTE_NOT_FOUND", "The stored quote is missing.", 404);
      return { kind: "ready", row: submitted ?? row, quote, provider };
    }
    if (ACTIVE_PROVIDER_STATES.has(row.state) || LOCKED_CONVERSION_STATES.has(row.state)) {
      // Duplicate execution: never call the provider a second time. readConversion() confirms the outcome.
      return { kind: "existing", row };
    }
    throw new ConversionError("INVALID_STATE", `Conversion ${row.id} is ${row.state}; only a RESERVED conversion can be executed.`, 409);
  });
  if (outcome.kind === "expired") throw new ConversionError("QUOTE_EXPIRED", "The quote expired before execution; reserved funds were returned.", 409);
  if (outcome.kind === "existing") return outcome.row;

  const { row, quote, provider } = outcome;
  const req: ProviderQuote = providerQuoteFromRow(quote);
  // Only errors that clearly happened before the provider could accept the request release the reservation.
  // Any other exception is treated as an unknown outcome: park IN_DOUBT and keep the reservation.
  const preflightCodes = new Set(["UNSUPPORTED_CAPABILITY", "PROVIDER_NOT_CONFIGURED", "INVALID_PROVIDER", "UNKNOWN_PROVIDER", "PROVIDER_MISMATCH"]);
  let result: ProviderExecutionResult;
  try {
    result = await provider.execute({ reference: row.ref ?? row.id, conversionId: row.id, quote: req });
  } catch (e) {
    if (e instanceof ConversionError && preflightCodes.has(e.code)) result = { kind: "rejected", code: e.code, message: e.message };
    else result = { kind: "timeout" };
  }
  return applyExecutionOrReadResult({ orgId: input.orgId, conversionId: row.id, provider, source: "execute", result, now: nowOf(deps) });
}

export async function readConversion(input: { orgId: string; conversionId: string }, deps?: Deps): Promise<ConversionRow> {
  assertOrg(input.orgId);
  const row = await readConversionRow(getDb(), input.orgId, input.conversionId);
  if (row.state !== "SETTLED" && !ACTIVE_PROVIDER_STATES.has(row.state)) return row;
  if (!row.providerRef && !row.ref && row.state !== "SUBMITTED" && row.state !== "IN_DOUBT") return row;
  const provider = resolveProvider(row.provider, deps?.provider);
  if (!provider.capabilities.readBack) throw new ConversionError("UNSUPPORTED_CAPABILITY", `${provider.label} cannot read back conversions.`);
  let result: ProviderReadResult;
  try {
    result = await provider.readBack({ reference: row.ref ?? row.id, conversionId: row.id, providerRef: row.providerRef, providerQuoteId: row.providerQuoteId });
  } catch (e) {
    // A thrown read-back error is NEVER proof of failure. Timeout, transport, auth, configuration and missing
    // provider records all leave the operation uncertain; only an explicit, confirmed provider rejection releases funds.
    result = e instanceof ConversionError
      ? { kind: "unavailable", code: e.code, detail: e.message.slice(0, 500) }
      : { kind: "unavailable", code: "PROVIDER_READ_UNAVAILABLE", detail: (e instanceof Error ? e.message : "The provider read-back failed.").slice(0, 500) };
  }
  return applyExecutionOrReadResult({ orgId: input.orgId, conversionId: row.id, provider, source: "readback", result, now: nowOf(deps) });
}

// ---------------------------------------------------------------------------
// Reads and receipt verification
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Exception review: two-person release of a stuck reservation
// ---------------------------------------------------------------------------

export type ReviewDecision = "APPROVE" | "REJECT";
export type ProposeReviewInput = { orgId: string; conversionId: string; action: "RELEASE"; reason: string; evidence: string; proposedBy: string };
export type DecideReviewInput = { orgId: string; reviewId: string; decision: ReviewDecision; note?: string; decidedBy: string };

function reviewText(value: unknown, what: string, min: number, max: number): string {
  if (typeof value !== "string") throw new ConversionError("REVIEW_FIELD_REQUIRED", `${what} is required.`, 422);
  const s = value.trim();
  if (s.length < min || s.length > max) throw new ConversionError("REVIEW_FIELD_INVALID", `${what} must be ${min} to ${max} characters.`, 422);
  return s;
}

/** A conversion is stuck with its source funds still reserved when it has a reserve entry, no settlement and no release. */
function hasStuckReservation(row: ConversionRow): boolean {
  return (row.state === "IN_DOUBT" || row.state === "REVIEW_REQUIRED") && row.reserveEntryId !== null && row.settlementEntryId === null && row.releaseEntryId === null;
}

/**
 * Propose returning the reserved source funds of a stuck conversion. This records no money movement yet: a second
 * person with `conversion.review.approve` must approve it. A settled conversion can never use this path.
 */
export async function proposeConversionReview(input: ProposeReviewInput, deps?: Deps): Promise<ConversionReviewRow> {
  assertOrg(input.orgId);
  if (input.action !== "RELEASE") throw new ConversionError("UNSUPPORTED_REVIEW_ACTION", "Only a RELEASE review can be proposed.", 422);
  const reason = reviewText(input.reason, "Reason", 10, 500);
  const evidence = reviewText(input.evidence, "Evidence", 10, 500);
  const proposedBy = reviewText(input.proposedBy, "Proposer", 1, 200);
  const now = nowOf(deps);
  return getDb().transaction(async (tx) => {
    await lockConversion(tx, input.orgId, input.conversionId);
    const row = await readConversionRow(tx, input.orgId, input.conversionId);
    if (!hasStuckReservation(row)) {
      if (row.state === "SETTLED" || row.settlementEntryId !== null) {
        throw new ConversionError("NOT_RELEASABLE", `Conversion ${row.id} is settled or was settled before; its source funds cannot be released by review.`, 409);
      }
      throw new ConversionError("NOT_RELEASABLE", `Conversion ${row.id} is ${row.state}; only a conversion with a stuck reservation (IN_DOUBT or REVIEW_REQUIRED) can be reviewed.`, 409);
    }
    const open = await tx.query.conversionReviews.findFirst({ where: and(eq(conversionReviews.orgId, input.orgId), eq(conversionReviews.conversionId, row.id), eq(conversionReviews.status, "PROPOSED")) });
    if (open) throw new ConversionError("REVIEW_ALREADY_OPEN", `Review ${open.id} is already open for conversion ${row.id}.`, 409);
    const id = newId("crev");
    const [review] = await tx.insert(conversionReviews).values({
      id, orgId: input.orgId, conversionId: row.id, action: "RELEASE", status: "PROPOSED",
      reason, evidence, proposedBy, proposedAt: now, updatedAt: now,
    }).returning();
    if (!review) throw new Error("Review insert returned no row.");
    await appendEvent(tx, {
      orgId: input.orgId, conversionId: row.id, eventKey: `review-proposed:${id}`, kind: "review",
      payload: { reviewId: id, action: "RELEASE", proposedBy, reason, evidence },
      note: `Release of reserved funds proposed: ${reason}`.slice(0, 500),
    });
    return review;
  });
}

/**
 * Approve or reject an open review. The approver must be a different person from the proposer, whatever their role.
 * Approval releases only the reserved source funds and marks the conversion FAILED with the two-person decision recorded.
 */
export async function decideConversionReview(input: DecideReviewInput, deps?: Deps): Promise<{ review: ConversionReviewRow; conversion: ConversionRow }> {
  assertOrg(input.orgId);
  if (input.decision !== "APPROVE" && input.decision !== "REJECT") throw new ConversionError("INVALID_REVIEW_DECISION", "Decision must be APPROVE or REJECT.", 422);
  const decidedBy = reviewText(input.decidedBy, "Decider", 1, 200);
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 500) : "";
  const now = nowOf(deps);
  return getDb().transaction(async (tx) => {
    const review = await tx.query.conversionReviews.findFirst({ where: and(eq(conversionReviews.id, input.reviewId), eq(conversionReviews.orgId, input.orgId)) });
    if (!review) throw new ConversionError("REVIEW_NOT_FOUND", `No review ${input.reviewId}.`, 404);
    await lockConversion(tx, input.orgId, review.conversionId);
    const row = await readConversionRow(tx, input.orgId, review.conversionId);
    // Re-read under the conversion lock so two concurrent decisions cannot both act on one proposal.
    const current = await tx.query.conversionReviews.findFirst({ where: and(eq(conversionReviews.id, input.reviewId), eq(conversionReviews.orgId, input.orgId)) });
    if (!current || current.status !== "PROPOSED") throw new ConversionError("REVIEW_NOT_OPEN", `Review ${input.reviewId} is ${current?.status ?? "missing"}; it is no longer open.`, 409);
    if (current.proposedBy === decidedBy) {
      throw new ConversionError("SELF_APPROVAL", "A conversion review needs a second person: the proposer cannot decide their own proposal.", 403);
    }
    if (input.decision === "REJECT") {
      const [updated] = await tx.update(conversionReviews).set({ status: "REJECTED", decidedBy, decidedAt: now, decisionNote: note || null, updatedAt: now }).where(eq(conversionReviews.id, current.id)).returning();
      await appendEvent(tx, {
        orgId: input.orgId, conversionId: row.id, eventKey: `review-rejected:${current.id}`, kind: "review",
        payload: { reviewId: current.id, decision: "REJECT", decidedBy, note }, note: "Release proposal rejected. Reserved funds stay reserved.",
      });
      return { review: updated ?? current, conversion: row };
    }
    if (!hasStuckReservation(row)) {
      throw new ConversionError("REVIEW_STALE", `Conversion ${row.id} is now ${row.state}; the proposal no longer applies. Reject it or propose a new review if needed.`, 409);
    }
    const releaseEntryId = await releaseReservationInTx(tx, row, `review-release:${current.id}`, now);
    const message = `Reserved source funds released by two-person review (proposed by ${current.proposedBy}, approved by ${decidedBy}). Evidence: ${current.evidence}`.slice(0, 500);
    const [updatedConv] = await tx.update(conversions).set({
      state: "FAILED", releaseEntryId, failureCode: "RELEASED_BY_REVIEW", failureMessage: message, updatedAt: now,
    }).where(eq(conversions.id, row.id)).returning();
    const [updatedReview] = await tx.update(conversionReviews).set({ status: "EXECUTED", decidedBy, decidedAt: now, decisionNote: note || null, updatedAt: now }).where(eq(conversionReviews.id, current.id)).returning();
    await appendEvent(tx, {
      orgId: input.orgId, conversionId: row.id, eventKey: `review-released:${current.id}`, kind: "state",
      payload: { state: "FAILED", reviewId: current.id, releaseEntryId, proposedBy: current.proposedBy, decidedBy, evidence: current.evidence },
      note: "Manual release approved by two people; reserved source funds returned to available.",
    });
    return { review: updatedReview ?? current, conversion: updatedConv ?? row };
  });
}

export async function conversionReviewById(orgId: string, reviewId: string): Promise<ConversionReviewRow | null> {
  assertOrg(orgId);
  return (await getDb().query.conversionReviews.findFirst({ where: and(eq(conversionReviews.id, reviewId), eq(conversionReviews.orgId, orgId)) })) ?? null;
}

export async function conversionReviewsFor(orgId: string, filter: { conversionId?: string; status?: "PROPOSED" | "REJECTED" | "EXECUTED" } = {}): Promise<ConversionReviewRow[]> {
  assertOrg(orgId);
  return getDb().select().from(conversionReviews)
    .where(and(
      eq(conversionReviews.orgId, orgId),
      ...(filter.conversionId ? [eq(conversionReviews.conversionId, filter.conversionId)] : []),
      ...(filter.status ? [eq(conversionReviews.status, filter.status)] : []),
    ))
    .orderBy(asc(conversionReviews.proposedAt)).limit(500);
}

export async function conversionById(orgId: string, conversionId: string): Promise<ConversionRow | null> {
  assertOrg(orgId);
  const row = await getDb().query.conversions.findFirst({ where: and(eq(conversions.id, conversionId), eq(conversions.orgId, orgId)) });
  return row ?? null;
}

/** Public, signed-only read of one conversion by id, without organization scoping. Returns the same row; callers must project it before exposing tenant data. */
export async function conversionByIdPublic(conversionId: string): Promise<ConversionRow | null> {
  const row = await getDb().query.conversions.findFirst({ where: eq(conversions.id, conversionId) });
  return row ?? null;
}

/** One immutable quote, scoped to the caller's organization. */
export async function quoteById(orgId: string, quoteId: string): Promise<ConversionQuoteRow | null> {
  assertOrg(orgId);
  const row = await getDb().query.conversionQuotes.findFirst({ where: and(eq(conversionQuotes.id, quoteId), eq(conversionQuotes.orgId, orgId)) });
  return row ?? null;
}

export async function conversionByRef(orgId: string, ref: string): Promise<ConversionRow | null> {
  assertOrg(orgId);
  const row = await getDb().query.conversions.findFirst({ where: and(eq(conversions.orgId, orgId), eq(conversions.ref, ref)) });
  return row ?? null;
}

export async function conversionsFor(orgId: string, filter: { state?: ConversionState; limit?: number } = {}): Promise<ConversionRow[]> {
  assertOrg(orgId);
  return getDb().select().from(conversions)
    .where(and(eq(conversions.orgId, orgId), ...(filter.state ? [eq(conversions.state, filter.state)] : [])))
    .orderBy(asc(conversions.createdAt)).limit(Math.min(500, Math.max(1, filter.limit ?? 200)));
}

export async function conversionEventsFor(orgId: string, conversionId: string): Promise<Array<{ id: number; eventKey: string; kind: string; note: string; createdAt: Date }>> {
  assertOrg(orgId);
  await readConversionRow(getDb(), orgId, conversionId);
  return getDb().select({ id: conversionEvents.id, eventKey: conversionEvents.eventKey, kind: conversionEvents.kind, note: conversionEvents.note, createdAt: conversionEvents.createdAt })
    .from(conversionEvents).where(and(eq(conversionEvents.orgId, orgId), eq(conversionEvents.conversionId, conversionId))).orderBy(asc(conversionEvents.id));
}

/** Verify a conversion receipt's own signature. It proves record-keeping, never provider settlement. */
export async function verifyConversionReceipt(receipt: ConversionReceipt): Promise<boolean> {
  if (!receipt || receipt.v !== CONVERSION_RECEIPT_VERSION || typeof receipt.sig !== "string" || typeof receipt.gateway !== "string") return false;
  const { sig, ...body } = receipt;
  return E.verifyDetached(receipt.gateway, receipt.v, body, sig).catch(() => false);
}
