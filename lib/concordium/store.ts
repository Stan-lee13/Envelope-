/**
 * The database side of the Concordium integration: identity links, wallet bindings and chain payments.
 *
 * Every write that decides money is inside a transaction, and every reservation is guarded by a condition on the
 * rows it changes. A reservation that races another one updates fewer rows than the chain has blocks, and the
 * transaction is rolled back — the same principle as `lib/gateway/service.ts`, not a copy of its PayPal procedure.
 *
 * Nothing here writes a PayPal column, and nothing here holds a key.
 */
import { and, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { getDb } from "../db";
import { blocks, concordiumIdentities, concordiumPayments, concordiumWalletBindings, journalEntries, journalPostings, roots, type ConcordiumPayment } from "../db/schema";
import { visibleTo, type TenantScope } from "../db/tenant-context";
import * as E from "../envelope/core";
import { newId } from "../ids";
import type { ConcordiumPaymentState } from "../db/schema";
import type { SigningFacts, SigningGate } from "./authorization";
import { readNetworkConfig } from "./config";
import { postJournalEntry, ensureLedgerAccount, provisionAssetAccount, reverseJournalEntry } from "../accounting/journal";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// ---------------------------------------------------------------------------
// Identity links
// ---------------------------------------------------------------------------

export async function identityByAgent(agentKey: string, network: string) {
  return getDb().query.concordiumIdentities.findFirst({ where: and(eq(concordiumIdentities.agentKey, agentKey), eq(concordiumIdentities.network, network)) });
}

export async function identityByToken(network: string, registry: string, tokenId: string) {
  return getDb().query.concordiumIdentities.findFirst({ where: and(eq(concordiumIdentities.network, network), eq(concordiumIdentities.registry, registry), eq(concordiumIdentities.tokenId, tokenId)) });
}

export type IdentityRecord = {
  orgId: string | null; agentKey: string; network: string; registry: string; tokenId: string;
  ownerAccount: string; agentWallet: string | null; agentUri: string; cardHash: string;
  status: "ACTIVE" | "REVOKED" | "UNKNOWN";
};

/**
 * Record a registration that was verified against the registry. Upsert on (agent, network, registry): a second
 * confirmation of the same agent replaces the stored evidence, it does not create a second identity.
 */
export async function saveIdentity(record: IdentityRecord) {
  const [row] = await getDb()
    .insert(concordiumIdentities)
    .values({ id: newId("cid"), ...record, verifiedAt: record.status === "ACTIVE" ? new Date() : null })
    .onConflictDoUpdate({
      target: [concordiumIdentities.agentKey, concordiumIdentities.network, concordiumIdentities.registry],
      set: { tokenId: record.tokenId, ownerAccount: record.ownerAccount, agentWallet: record.agentWallet, agentUri: record.agentUri, cardHash: record.cardHash, status: record.status, verifiedAt: record.status === "ACTIVE" ? new Date() : null },
    })
    .returning();
  return row!;
}

export async function identitiesVisible(scope: TenantScope | null | undefined, limit = 50) {
  const rows = await getDb().select().from(concordiumIdentities).orderBy(desc(concordiumIdentities.createdAt)).limit(limit);
  return rows.filter((r) => visibleTo(scope, r.orgId));
}

// ---------------------------------------------------------------------------
// Wallet bindings
// ---------------------------------------------------------------------------

export async function createChallengeRow(input: { orgId: string | null; challenge: Record<string, unknown>; challengeHash: string; agentKey: string; network: string; account: string; expiresAt: Date }) {
  const [row] = await getDb().insert(concordiumWalletBindings).values({
    id: newId("cbind"), orgId: input.orgId, agentKey: input.agentKey, network: input.network, account: input.account,
    challenge: input.challenge, challengeHash: input.challengeHash, status: "PENDING", expiresAt: input.expiresAt,
  }).returning();
  return row!;
}

export async function bindingByChallengeHash(hash: string) {
  return getDb().query.concordiumWalletBindings.findFirst({ where: eq(concordiumWalletBindings.challengeHash, hash) });
}

/**
 * Mark a pending, unexpired challenge as verified. The condition is in the UPDATE, so two arrivals cannot both
 * consume one challenge: only the first changes a row.
 */
export async function markBindingVerified(id: string, input: { agentSig: string; walletProof: Record<string, unknown>; walletScheme: string }) {
  const [row] = await getDb().update(concordiumWalletBindings).set({
    status: "VERIFIED", agentSig: input.agentSig, walletProof: input.walletProof, walletScheme: input.walletScheme, verifiedAt: new Date(),
  }).where(and(
    eq(concordiumWalletBindings.id, id),
    eq(concordiumWalletBindings.status, "PENDING"),
    sql`${concordiumWalletBindings.expiresAt} > now()`,
  )).returning();
  return row ?? null;
}

export async function bindingFor(agentKey: string, network: string) {
  return getDb().query.concordiumWalletBindings.findFirst({ where: and(eq(concordiumWalletBindings.agentKey, agentKey), eq(concordiumWalletBindings.network, network), eq(concordiumWalletBindings.status, "VERIFIED")) });
}

export async function revokeBinding(scope: TenantScope | null | undefined, id: string) {
  const row = await getDb().query.concordiumWalletBindings.findFirst({ where: eq(concordiumWalletBindings.id, id) });
  if (!row || !visibleTo(scope, row.orgId)) return null;
  const [updated] = await getDb().update(concordiumWalletBindings).set({ status: "REVOKED", revokedAt: new Date() }).where(and(eq(concordiumWalletBindings.id, id), eq(concordiumWalletBindings.status, "VERIFIED"))).returning();
  return updated ?? null;
}

// ---------------------------------------------------------------------------
// Direct-wallet roots and budget reservation
// ---------------------------------------------------------------------------

/**
 * Seal a root whose ceiling is Envelope policy, not a provider hold.
 *
 * `fundingMode: "direct-wallet"` and `authorizationId: null` are what make this distinct: the PayPal admission
 * path refuses such a root (it requires an authorization), so no chain payment can ever be treated as a capture,
 * and no promise can claim secured funds. The signed chain is verified here, exactly as it is everywhere else.
 */
export async function registerDirectWalletRoot(input: { chain: E.Envelope; principalName?: string; title?: string; orgId: string | null }) {
  const verdict = await E.verifyChain(input.chain);
  if (!verdict.ok) return { ok: false as const, problems: verdict.violations };
  const root = input.chain[0]!.body;
  if (input.chain.length !== 1) return { ok: false as const, problems: [{ code: "MALFORMED" as const, at: root.id, detail: "a direct-wallet root is sealed as one block; splits are announced separately" }] };
  if (!Number.isSafeInteger(root.caps.limit) || root.caps.limit <= 0 || root.caps.limit > E.MAX_MINOR) {
    return { ok: false as const, problems: [{ code: "MALFORMED" as const, at: root.id, detail: "the ceiling must be a positive whole number of minor units within the gateway's limit" }] };
  }
  const db = getDb();
  const hash = await E.blockHash(input.chain[0]!);
  // An existing root id may be treated as an idempotent duplicate only when it belongs to the same organization
  // and its stored block hashes to the same canonical signed content. Otherwise it is a safe refusal that
  // discloses nothing about the existing record.
  const existing = await db.query.roots.findFirst({ where: eq(roots.id, root.id) });
  if (existing) return duplicateRootDecision(db, existing, input.orgId, hash);
  let created: RootRow;
  try {
    created = await db.transaction(async (tx) => {
    const [row] = await tx.insert(roots).values({
      id: root.id, principal: root.issuer, orgId: input.orgId, principalName: (input.principalName ?? "Principal").slice(0, 80), title: (input.title ?? "Concordium envelope").slice(0, 120),
      currency: root.caps.currency, limitMinor: root.caps.limit, status: "ACTIVE", railProvider: "concordium", fundingMode: "direct-wallet",
    }).returning();
    await tx.insert(blocks).values({
      id: root.id, rootId: root.id, orgId: input.orgId, parentId: null, depth: 0, hash, holder: root.holder, holderLabel: root.holderLabel,
      caps: root.caps, raw: input.chain[0]!,
    }).onConflictDoNothing();
    // Seal-time asset provisioning for CCD envelopes: provision (and best-effort fund) the agent's available
    // balance on both networks so the owner-liability neg check cannot block a later settlement. Wrapped so a
    // missing/unsupported asset never fails the root registration.
    if (input.orgId && String(root.caps.currency).toUpperCase() === "CCD") {
      for (const network of ["concordium-testnet", "concordium-mainnet"]) {
        const assetId = `native:CCD:${network}`;
        try {
          await provisionAssetAccount({ orgId: input.orgId, ownerKind: "agent", ownerId: root.holder, assetId }, tx);

        } catch { /* asset may not be registered; skip */ }
      }
    }
    return row!;
    });
  } catch (e) {
    // Two concurrent registrations of the same root: the loser re-reads and applies the same ownership/hash rule.
    if (isUniqueViolation(e)) {
      const again = await db.query.roots.findFirst({ where: eq(roots.id, root.id) });
      if (again) return duplicateRootDecision(db, again, input.orgId, hash);
    }
    throw e;
  }
  return { ok: true as const, root: created, duplicate: false };
}

type RootRow = typeof roots.$inferSelect;
export type RootConflict = { ok: false; refusal: "ROOT_CONFLICT"; detail: string };

async function duplicateRootDecision(db: Db, existing: RootRow, orgId: string | null, hash: string): Promise<{ ok: true; root: RootRow; duplicate: true } | RootConflict> {
  const refuse: RootConflict = {
    ok: false, refusal: "ROOT_CONFLICT",
    detail: "A root with this id already exists under different signed content or another organization. Choose a new root id.",
  };
  if ((existing.orgId ?? null) !== (orgId ?? null)) return refuse;
  const block = await db.query.blocks.findFirst({ where: and(eq(blocks.rootId, existing.id), eq(blocks.id, existing.id)) });
  if (!block || block.hash !== hash) return refuse;
  return { ok: true, root: existing, duplicate: true };
}

export type ReservationResult = { ok: true; rootId: string; orgId: string | null } | { ok: false; reason: string; detail: string };

/**
 * The one authority budget lock. It MUST match `lockRoot` in lib/gateway/service.ts exactly: PayPal and
 * Concordium both mutate `blocks.reserved_minor`/`spent_minor` on the same rows, so they must serialise on the
 * same advisory lock key (hashtextextended('envelope-root|' || rootId, 0)) or a concurrent PayPal capture and
 * Concordium reservation can both pass the budget check and overspend one root.
 */
const lockAuthority = (tx: Tx, rootId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`envelope-root|${rootId}`}, 0))`);

type ReservationInput = { rootId: string; chainIds: string[]; amountMinor: number; currency: string };

/** Validate the authority tree and move every ancestor's reserved budget, inside the caller's transaction. */
async function reserveInTx(tx: Tx, input: ReservationInput): Promise<ReservationResult> {
  await lockAuthority(tx, input.rootId);
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    return { ok: false, reason: "MALFORMED", detail: "the amount must be a positive whole number of minor units" };
  }
  if (!Array.isArray(input.chainIds) || input.chainIds.length === 0 || new Set(input.chainIds).size !== input.chainIds.length) {
    return { ok: false, reason: "MALFORMED", detail: "the chain must name each block once" };
  }
  if (input.chainIds[0] !== input.rootId) {
    return { ok: false, reason: "WRONG_ROOT", detail: "the chain must start at the root envelope it spends from" };
  }
  const root = await tx.query.roots.findFirst({ where: eq(roots.id, input.rootId) });
  if (!root) return { ok: false, reason: "UNKNOWN_ROOT", detail: "this root envelope was never sealed with the gateway" };
  if (root.fundingMode !== "direct-wallet") return { ok: false, reason: "WRONG_FUNDING_MODE", detail: "this envelope is backed by a provider hold; pay it through the PayPal path" };
  if (root.status !== "ACTIVE") return { ok: false, reason: "REVOKED", detail: "the root envelope was closed by its owner" };
  // Every block must belong to THIS root. Blocks from another root are never borrowed.
  const rows = await tx.select().from(blocks).where(and(inArray(blocks.id, input.chainIds), eq(blocks.rootId, input.rootId)));
  if (rows.length !== input.chainIds.length) return { ok: false, reason: "CHAIN_NOT_ON_RECORD", detail: "a block in this chain is not recorded under this root envelope" };
  const byId = new Map(rows.map((r) => [r.id, r]));
  const now = Date.now();
  for (let i = 0; i < input.chainIds.length; i++) {
    const id = input.chainIds[i]!;
    const row = byId.get(id)!;
    // The chain must be a real delegation path: root has no parent, every child names the block before it.
    if (i === 0 && row.parentId !== null) return { ok: false, reason: "INVALID_CHAIN", detail: "the root block names a parent" };
    if (i > 0 && row.parentId !== input.chainIds[i - 1]) return { ok: false, reason: "INVALID_CHAIN", detail: "a block in this chain does not descend from the block before it" };
    if (row.revokedAt) return { ok: false, reason: "REVOKED", detail: `${row.holderLabel}'s envelope was revoked` };
    if (row.caps.currency !== input.currency) return { ok: false, reason: "WRONG_CURRENCY", detail: `this envelope is in ${row.caps.currency}, not ${input.currency}` };
    if (Date.parse(row.caps.notAfter) <= now) return { ok: false, reason: "EXPIRED", detail: `${row.holderLabel}'s envelope expired on ${row.caps.notAfter}` };
    const left = row.caps.limit - row.spentMinor - row.reservedMinor;
    if (input.amountMinor > left) return { ok: false, reason: "OVER_ENVELOPE_LIMIT", detail: `${row.holderLabel} has ${left} minor units left of ${row.caps.limit}` };
  }
  const updated = await tx.update(blocks)
    .set({ reservedMinor: sql`${blocks.reservedMinor} + ${input.amountMinor}` })
    .where(and(
      inArray(blocks.id, input.chainIds),
      eq(blocks.rootId, input.rootId),
      isNull(blocks.revokedAt),
      sql`${blocks.spentMinor} + ${blocks.reservedMinor} + ${input.amountMinor} <= (${blocks.caps} ->> 'limit')::bigint`,
    ))
    .returning({ id: blocks.id });
  if (updated.length !== input.chainIds.length) throw new Error("reservation raced another payment; nothing was reserved");
  return { ok: true, rootId: root.id, orgId: root.orgId };
}

/**
 * Reserve the amount at every ancestor before anything is signed.
 *
 * The UPDATE carries the room condition as well as the read, so a concurrent reservation that gets in first makes
 * this one update fewer rows. Fewer rows than blocks means the transaction rolls back: no partial reservation.
 */
export async function reserveAuthority(input: ReservationInput): Promise<ReservationResult> {
  return getDb().transaction(async (tx) => reserveInTx(tx, input));
}

/**
 * Reserve the authority budget and insert the payment record in ONE transaction.
 *
 * The unique intent hash and the budget update commit together or roll back together: two concurrent arrivals
 * of one intent cannot leave a reservation behind without a payment, and the loser gets the existing record.
 */
export async function reserveAndInsertPayment(input: { reservation: ReservationInput; payment: NewPayment & { intentHash: string } }): Promise<
  | { ok: false; reason: string; detail: string }
  | { ok: true; duplicate: true; payment: NonNullable<Awaited<ReturnType<typeof paymentByIntentHash>>> }
  | { ok: true; duplicate: false; payment: NonNullable<Awaited<ReturnType<typeof paymentByIntentHash>>> }
> {
  const db = getDb();
  try {
    const out = await db.transaction(async (tx) => {
      await lockAuthority(tx, input.reservation.rootId);
      const existing = await tx.query.concordiumPayments.findFirst({ where: eq(concordiumPayments.intentHash, input.payment.intentHash) });
      if (existing) return { ok: true as const, duplicate: true as const, payment: existing };
      const reserved = await reserveInTx(tx, input.reservation);
      if (!reserved.ok) return reserved;
      const [row] = await tx.insert(concordiumPayments).values({ id: newId("ccp"), ...input.payment, orgId: reserved.orgId }).returning();
      return { ok: true as const, duplicate: false as const, payment: row! };
    });
    return out;
  } catch (e) {
    // A concurrent transaction inserted the same intent hash first: return that payment, reserving nothing.
    if (isUniqueViolation(e)) {
      const existing = await paymentByIntentHash(input.payment.intentHash);
      if (existing) return { ok: true, duplicate: true, payment: existing };
    }
    throw e;
  }
}

function isUniqueViolation(e: unknown): boolean {
  const code = (e as { code?: string; cause?: { code?: string } } | null)?.code ?? (e as { cause?: { code?: string } } | null)?.cause?.code;
  return code === "23505";
}

type PaymentRow = NonNullable<Awaited<ReturnType<typeof paymentById>>>;

async function lockPaymentRoot(tx: Tx, paymentId: string): Promise<PaymentRow | null> {
  const payment = (await tx.query.concordiumPayments.findFirst({ where: eq(concordiumPayments.id, paymentId) })) ?? null;
  if (payment?.rootId) await lockAuthority(tx, payment.rootId);
  return payment;
}

/**
 * A verified failure releases the reservation exactly once; a duplicate release changes nothing.
 * `allowInDoubt` is false by default: an uncertain operation is never silently released. Only an explicit
 * provider-confirmed failure (or an expiry of a never-submitted reservation) may release one.
 */
export async function releaseAuthority(
  paymentId: string, chainIds: string[], amountMinor: number,
  status: Extract<ConcordiumPaymentState, "FAILED" | "EXPIRED">,
  opts: { allowInDoubt?: boolean } = {},
) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const payment = await lockPaymentRoot(tx, paymentId);
    if (!payment) return null;
    const wasFinalized = payment?.status === "FINALIZED";
  const releasable: ConcordiumPaymentState[] = status === "EXPIRED"
      ? ["RESERVED", "AWAITING_SIGNATURE"]
      : ["RESERVED", "AWAITING_SIGNATURE", "VERIFYING", ...(opts.allowInDoubt ? ["SUBMITTED" as const, "IN_DOUBT" as const] : []), ...(status === "FAILED" && wasFinalized ? ["FINALIZED" as const] : [])];
    const [changed] = await tx.update(concordiumPayments).set({ status }).where(and(
      eq(concordiumPayments.id, paymentId),
      inArray(concordiumPayments.status, releasable),
    )).returning();
    if (!changed) return null;
    if (chainIds.length) {
      if (wasFinalized) {
        await tx.update(blocks).set({ spentMinor: sql`${blocks.spentMinor} - ${amountMinor}` }).where(and(inArray(blocks.id, chainIds), eq(blocks.rootId, changed.rootId!)));
      } else {
        await tx.update(blocks).set({ reservedMinor: sql`${blocks.reservedMinor} - ${amountMinor}` }).where(and(inArray(blocks.id, chainIds), eq(blocks.rootId, changed.rootId!)));
      }
    }
    // Automatic reversal: if the payment had a recorded settlement journal entry (i.e. it was finalized), post
    // a reversal entry so the books do not stay unbalanced when the payment is released/refunded.
    if (wasFinalized && changed.settlementEntryId && changed.orgId) {
      await reverseJournalEntry({ orgId: changed.orgId, entryId: changed.settlementEntryId, ref: `concordium:${changed.id}:release-reversal`, reason: `Reversal of Concordium settlement on ${status}` }, tx);
    }
    return changed;
  });
}

/**
 * Reverse a finalized Concordium settlement: post a reversal journal entry (when one was posted) so the books
 * do not stay unbalanced, and move the payment to FAILED. Returns null when the payment is not finalized or has
 * no recorded settlement entry to reverse.
 */
export async function reverseAuthority(paymentId: string, reason?: string) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const payment = await lockPaymentRoot(tx, paymentId);
    if (!payment || payment.status !== "FINALIZED" || !payment.settlementEntryId || !payment.orgId) return null;
    const [changed] = await tx.update(concordiumPayments).set({ status: "FAILED", problems: [{ code: "REVERSED", detail: reason ?? "Settlement reversed." }] }).where(and(
      eq(concordiumPayments.id, paymentId),
      eq(concordiumPayments.status, "FINALIZED"),
    )).returning();
    if (!changed) return null;
    // Restore the budget block: a finalized payment moved reserved -> spent; reversing moves spent back.
    const chainIds = payment.chainIds ?? [];
    const amountMinor = payment.amountMinor;
    if (chainIds.length) {
      await tx.update(blocks).set({ spentMinor: sql`${blocks.spentMinor} - ${amountMinor}` }).where(and(inArray(blocks.id, chainIds), eq(blocks.rootId, changed.rootId!)));
    }
    await reverseJournalEntry({ orgId: payment.orgId, entryId: payment.settlementEntryId, ref: `concordium:${payment.id}:reverse`, reason: reason ?? "Reversal of Concordium settlement" }, tx);
    return changed;
  });
}

/** Final settlement moves the reservation into spent, once. */
export async function settleAuthority(paymentId: string, chainIds: string[], amountMinor: number, extra: { transactionHash: string; payer: string | null; finality: string; receipt: Record<string, unknown> }) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const payment = await lockPaymentRoot(tx, paymentId);
    if (!payment) return null;
    const [changed] = await tx.update(concordiumPayments).set({
      status: "FINALIZED", transactionHash: extra.transactionHash, payer: extra.payer, finality: extra.finality, receipt: extra.receipt, finalizedAt: new Date(),
    }).where(and(eq(concordiumPayments.id, paymentId), inArray(concordiumPayments.status, ["RESERVED", "AWAITING_SIGNATURE", "SUBMITTED", "VERIFYING", "IN_DOUBT"]))).returning();
    if (!changed) return null;
    if (chainIds.length) {
      await tx.update(blocks).set({ reservedMinor: sql`${blocks.reservedMinor} - ${amountMinor}`, spentMinor: sql`${blocks.spentMinor} + ${amountMinor}` }).where(and(inArray(blocks.id, chainIds), eq(blocks.rootId, changed.rootId!)));
    }
    // Stage 6: post the Concordium payment to the multi-asset journal when the payment is tied to an
    // organization and the asset is a registered one. Only CCD is registered; PLTs and unknown assets are
    // skipped here (the gateway authority books still record the reservation/spend). The posting is idempotent
    // on (org, kind, ref), so a retried settlement returns the existing entry instead of duplicating it.
    if (changed.orgId) {
      const registryAssetId = concordiumRegistryAssetId(changed.network, changed.assetId);
      if (registryAssetId) {
        const amountAtomic = BigInt(changed.amountAtomic);
        // Owner-liability account: what the gateway owes the owner (the agent when one is recorded, otherwise
        // the organization). Spending decreases the owner's available balance.
        const ownerKind = changed.agentKey ? "agent" : "organization";
        const ownerId = changed.agentKey ? changed.agentKey : changed.orgId!;
        const owner = await provisionAssetAccount({ orgId: changed.orgId, ownerKind, ownerId, assetId: registryAssetId }, tx);
        // Direct-wallet funds are held by the owner's wallet, NOT by Envelope. Record the opening evidence against
        // an explicitly labelled external wallet account (never an "operator" account that would imply custody),
        // bound to this payment's on-chain transaction. Idempotent per payment.
        const wallet = await ensureLedgerAccount({
          orgId: changed.orgId, code: `concordium:external-wallet-funding:${changed.network}:${registryAssetId}`,
          name: `External direct-wallet funds for ${changed.assetSymbol} on ${changed.network} (not held by Envelope)`,
          type: "asset", assetId: registryAssetId,
        }, tx);
        await postJournalEntry({
          orgId: changed.orgId,
          kind: "funding",
          ref: `concordium:${changed.id}:fund`,
          description: `External direct-wallet funds evidenced by transaction ${extra.transactionHash}`,
          postings: [
            { accountId: wallet.id, assetId: registryAssetId, atomic: amountAtomic, memo: "external wallet funds (not held by Envelope)" },
            { accountId: owner.accounts.available, assetId: registryAssetId, atomic: -amountAtomic, memo: "owner available" },
          ],
          metadata: { fundingSource: "external-direct-wallet", paymentId: changed.id, transactionHash: extra.transactionHash, network: changed.network, custody: "none" },
        }, tx);
        // External-settlement account: records CCD settled on the external chain (not held by the gateway).
        const external = await ensureLedgerAccount({
          orgId: changed.orgId, code: `concordium:external-settlement:${registryAssetId}`,
          name: `Concordium external settlement ${changed.assetSymbol}`, type: "asset", assetId: registryAssetId,
        }, tx);
        const posted = await postJournalEntry({
          orgId: changed.orgId,
          kind: "transfer",
          ref: `concordium:${changed.id}:settle`,
          description: `Concordium payment ${changed.id} settled on ${changed.network}`,
          postings: [
            { accountId: owner.accounts.available, assetId: registryAssetId, atomic: amountAtomic, memo: "owner available out" },
            { accountId: external.id, assetId: registryAssetId, atomic: -amountAtomic, memo: "external settlement" },
          ],
          metadata: { paymentId: changed.id, transactionHash: changed.transactionHash, network: changed.network, assetId: changed.assetId, recipient: changed.recipient },
        }, tx);
        await tx.update(concordiumPayments).set({ settlementEntryId: posted.entry.id }).where(eq(concordiumPayments.id, changed.id));
      }
    }
    return changed;
  });
}

/** Map a Concordium payment's (network, assetId) to a registered asset id, or null when not registered. */
function concordiumRegistryAssetId(network: string, assetId: string): string | null {
  if (assetId !== "ccd") return null;
  if (network === "concordium-mainnet") return "native:CCD:concordium-mainnet";
  return "native:CCD:concordium-testnet";
}

/**
 * Release reservations that expired before anything was submitted or signed.
 *
 * Only RESERVED and AWAITING_SIGNATURE are swept: a SUBMITTED, VERIFYING or IN_DOUBT payment may already be on
 * the chain, and its reservation is kept until verified evidence says otherwise.
 */
export async function releaseExpiredReservations(now = new Date(), limit = 100): Promise<Array<{ id: string; rootId: string | null; chainIds: string[]; amountMinor: number }>> {
  const rows = await getDb().select().from(concordiumPayments).where(and(
    inArray(concordiumPayments.status, ["RESERVED", "AWAITING_SIGNATURE"]),
    sql`${concordiumPayments.expiresAt} is not null and ${concordiumPayments.expiresAt} <= ${now}`,
  )).limit(limit);
  const released: Array<{ id: string; rootId: string | null; chainIds: string[]; amountMinor: number }> = [];
  for (const p of rows) {
    const done = await releaseAuthority(p.id, p.chainIds ?? [], p.amountMinor, "EXPIRED").catch(() => null);
    if (done) released.push({ id: done.id, rootId: done.rootId, chainIds: done.chainIds ?? [], amountMinor: done.amountMinor });
  }
  return released;
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

export type NewPayment = {
  orgId: string | null; direction: "buyer" | "merchant"; rootId: string | null; leafId: string | null; chainIds: string[];
  agentKey: string | null; account: string | null; network: string; assetId: string; assetSymbol: string; decimals: number;
  amountAtomic: string; amountMinor: number; recipient: string; resource: string;
  requirements: Record<string, unknown>; requirementsHash: string; intentHash: string | null; intent: Record<string, unknown> | null;
  status: ConcordiumPaymentState; problems?: Array<{ code: string; detail: string }>; expiresAt: Date | null;
};

export async function insertPayment(input: NewPayment) {
  const [row] = await getDb().insert(concordiumPayments).values({ id: newId("ccp"), ...input }).returning();
  return row!;
}

/**
 * Insert a merchant payment once per payload.
 *
 * Two requests that carry the same bytes may both finish their facilitator calls. The unique index on
 * `intent_hash` decides which one creates the record: the loser gets `duplicate` and must not release the
 * resource. That is the difference between a retry and a second delivery.
 */
export async function claimMerchantPayment(input: NewPayment & { intentHash: string }) {
  const [row] = await getDb().insert(concordiumPayments).values({
    id: newId("ccp"), ...input,
    settlePayloadHash: input.intentHash, settleAttemptId: newId("catt"), settlePhase: "claimed", settleClaimedAt: new Date(),
  })
    .onConflictDoNothing({ target: concordiumPayments.intentHash })
    .returning();
  if (row) return { row, duplicate: false as const };
  return { row: await paymentByIntentHash(input.intentHash), duplicate: true as const };
}

export async function paymentByIntentHash(hash: string) {
  return getDb().query.concordiumPayments.findFirst({ where: eq(concordiumPayments.intentHash, hash) });
}

export async function paymentById(id: string) {
  return getDb().query.concordiumPayments.findFirst({ where: eq(concordiumPayments.id, id) });
}

/** A settlement claim older than this may be resumed when it never reached the external settle call. */
export const SETTLEMENT_LEASE_MS = 120_000;

/**
 * Atomically claim a payment for one settlement attempt bound to a canonical payload hash.
 *
 * Exactly one request wins: the UPDATE requires an unclaimed payment (`settle_payload_hash IS NULL`) in a
 * settleable state. A matching payload hash on an already-claimed payment does NOT allow a second active claim;
 * see `resumeSettlementClaim` for the only safe recovery path.
 */
export async function claimSettlement(paymentId: string, payloadHash: string, settleable: ConcordiumPaymentState[]): Promise<ConcordiumPayment | null> {
  const db = getDb();
  const [row] = await db.update(concordiumPayments).set({
    status: "VERIFYING",
    settlePayloadHash: payloadHash,
    settleAttemptId: newId("catt"),
    settlePhase: "claimed",
    settleClaimedAt: new Date(),
  }).where(and(
    eq(concordiumPayments.id, paymentId),
    inArray(concordiumPayments.status, settleable),
    isNull(concordiumPayments.settlePayloadHash),
  )).returning();
  return row ?? null;
}

/**
 * Resume an abandoned settlement attempt with the SAME payload hash, only when it is proven that external
 * settlement cannot have started: the phase is `claimed` or `verified` (never `submitting`), no transaction hash
 * is stored, and the lease has expired. A different payload can never take over a claimed payment.
 */
export async function resumeSettlementClaim(
  paymentId: string, payloadHash: string,
  opts: { leaseMs?: number; direction?: "buyer" | "merchant" } = {},
): Promise<ConcordiumPayment | null> {
  const leaseMs = opts.leaseMs ?? SETTLEMENT_LEASE_MS;
  const cutoff = new Date(Date.now() - leaseMs);
  const [row] = await getDb().update(concordiumPayments).set({
    status: "VERIFYING",
    settleAttemptId: newId("catt"),
    settlePhase: "claimed",
    settleClaimedAt: new Date(),
  }).where(and(
    eq(concordiumPayments.id, paymentId),
    eq(concordiumPayments.settlePayloadHash, payloadHash),
    inArray(concordiumPayments.status, ["VERIFYING", "IN_DOUBT"]),
    isNull(concordiumPayments.transactionHash),
    inArray(concordiumPayments.settlePhase, ["claimed", "verified"]),
    ...(opts.direction ? [eq(concordiumPayments.direction, opts.direction)] : []),
    isNotNull(concordiumPayments.settleClaimedAt),
    lte(concordiumPayments.settleClaimedAt, cutoff),
  )).returning();
  return row ?? null;
}

/**
 * Move the active attempt forward: claimed -> verified (after facilitator verification), verified -> submitting
 * (immediately before the external settle call). Conditional on the attempt id and the expected phase, so one
 * attempt alone can drive the external call.
 */
export async function markSettlementPhase(paymentId: string, attemptId: string, to: "verified" | "submitting"): Promise<boolean> {
  const from = to === "verified" ? "claimed" : "verified";
  const [row] = await getDb().update(concordiumPayments).set({
    settlePhase: to,
    ...(to === "submitting" ? { submittedAt: new Date() } : {}),
  }).where(and(
    eq(concordiumPayments.id, paymentId),
    eq(concordiumPayments.settleAttemptId, attemptId),
    eq(concordiumPayments.settlePhase, from),
  )).returning({ id: concordiumPayments.id });
  return Boolean(row);
}

/**
 * Authenticated operational detail for one payment's settlement journal entry: ids and postings. The public proof
 * projection deliberately exposes only a balanced/posting-count result instead.
 */
export async function paymentSettlementJournal(payment: Pick<ConcordiumPayment, "orgId" | "settlementEntryId">) {
  if (payment.orgId == null || typeof payment.settlementEntryId !== "number") return null;
  const db = getDb();
  const entry = await db.query.journalEntries.findFirst({ where: eq(journalEntries.id, payment.settlementEntryId) });
  if (!entry) return null;
  const postings = await db.select().from(journalPostings).where(eq(journalPostings.entryId, entry.id));
  const sums = new Map<string, bigint>();
  for (const p of postings) sums.set(p.assetId, (sums.get(p.assetId) ?? 0n) + BigInt(String(p.atomic)));
  const balanced = postings.length > 0 && [...sums.values()].every((v) => v === 0n);
  return { entryId: entry.id, kind: entry.kind, ref: entry.ref, balanced, postings: postings.map((p) => ({ accountId: p.accountId, assetId: p.assetId, atomic: String(p.atomic) })) };
}

/** Public, signed-only read of one Concordium payment by id, without organization scoping. */
export async function paymentByIdPublic(id: string) {
  return getDb().query.concordiumPayments.findFirst({ where: eq(concordiumPayments.id, id) });
}

export async function paymentByTransaction(hash: string) {
  return getDb().query.concordiumPayments.findFirst({ where: eq(concordiumPayments.transactionHash, hash) });
}

export async function updatePayment(id: string, patch: Partial<typeof concordiumPayments.$inferInsert>) {
  const [row] = await getDb().update(concordiumPayments).set(patch).where(eq(concordiumPayments.id, id)).returning();
  return row ?? null;
}

/**
 * Move a merchant payment to FINALIZED exactly once. A concurrent delivery that lost the race sees null and
 * must read the record instead of granting the resource a second time.
 */
export async function finalizeMerchantPayment(id: string, extra: { transactionHash: string; payer: string | null }) {
  const [row] = await getDb().update(concordiumPayments).set({
    status: "FINALIZED", transactionHash: extra.transactionHash, payer: extra.payer, finality: "finalized", finalizedAt: new Date(),
  }).where(and(
    eq(concordiumPayments.id, id),
    eq(concordiumPayments.direction, "merchant"),
    inArray(concordiumPayments.status, ["VERIFYING", "SUBMITTED", "IN_DOUBT"]),
  )).returning();
  return row ?? null;
}

/**
 * The signing gate over `concordium_payments`.
 *
 * The claim is one conditional UPDATE: `RESERVED` becomes `AWAITING_SIGNATURE` for exactly one arrival. A second
 * arrival updates nothing and is told `already`. `release` puts a failed attempt back to `RESERVED`, so a signing
 * service that was briefly unreachable can be tried again; a claim that produced a signature is never released.
 *
 * The network fact is the chain id the intent bound, which is how the requirement was written. The row stores the
 * network id, so it is mapped through the same configuration the intent was checked against.
 */
export function paymentSigningGate(env: Record<string, string | undefined> = process.env): SigningGate {
  return {
    async load(paymentId) {
      const row = await paymentById(paymentId);
      if (!row) return null;
      const network = readNetworkConfig({ ...env, ENVELOPE_CONCORDIUM_NETWORK: row.network === "concordium-mainnet" ? "mainnet" : "testnet" }).caip2;
      const facts: SigningFacts = {
        paymentId: row.id,
        intentHash: row.intentHash ?? "",
        status: row.status,
        expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : "",
        account: row.account ?? "",
        network,
        asset: row.assetId,
        amountAtomic: row.amountAtomic,
        recipient: row.recipient,
        resource: row.resource,
      };
      return facts;
    },
    async claim(facts) {
      const [claimed] = await getDb().update(concordiumPayments)
        .set({ status: "AWAITING_SIGNATURE" })
        .where(and(
          eq(concordiumPayments.id, facts.paymentId),
          eq(concordiumPayments.status, "RESERVED"),
          eq(concordiumPayments.intentHash, facts.intentHash),
          sql`${concordiumPayments.amountAtomic} = ${facts.amountAtomic}`,
          sql`${concordiumPayments.recipient} = ${facts.recipient}`,
        ))
        .returning({ id: concordiumPayments.id });
      if (claimed) return "claimed";
      const now = await paymentById(facts.paymentId);
      if (!now) return "unavailable";
      return now.status === "RESERVED" ? "unavailable" : "already";
    },
    async release(facts) {
      await getDb().update(concordiumPayments)
        .set({ status: "RESERVED" })
        .where(and(
          eq(concordiumPayments.id, facts.paymentId),
          eq(concordiumPayments.status, "AWAITING_SIGNATURE"),
          eq(concordiumPayments.intentHash, facts.intentHash),
        ));
    },
  };
}

export async function paymentsVisible(scope: TenantScope | null | undefined, limit = 50) {
  const rows = await getDb().select().from(concordiumPayments).orderBy(desc(concordiumPayments.createdAt)).limit(limit);
  return rows.filter((r) => visibleTo(scope, r.orgId));
}

/** Payments that may still resolve on the chain: submitted, verifying, or in doubt. Used by the recovery sweep. */
export async function inDoubtPayments(limit = 100, direction?: "buyer" | "merchant"): Promise<ConcordiumPayment[]> {
  return getDb().select().from(concordiumPayments).where(and(
    inArray(concordiumPayments.status, ["SUBMITTED", "VERIFYING", "IN_DOUBT"]),
    ...(direction ? [eq(concordiumPayments.direction, direction)] : []),
  )).orderBy(desc(concordiumPayments.createdAt)).limit(limit);
}
