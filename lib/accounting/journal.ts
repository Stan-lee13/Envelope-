/**
 * Asset-specific accounts and the double-entry asset journal (Multi-Asset Financial Foundation, Phase 1).
 *
 * This is additive to the existing PayPal/USD ledger. It does not move money, call a provider, or change any
 * existing payment path. It gives the gateway a place to represent independent fiat and stablecoin balances
 * with exact arithmetic and enforceable accounting invariants:
 *
 *   • one asset per ledger account; a posting's asset must equal its account's asset (also a DB foreign key);
 *   • every journal entry balances to zero for EACH asset it touches (debits = credits; signed atomic units);
 *   • entries and postings are immutable at the database level; corrections are reversal entries;
 *   • balances are materialised per owner/asset bucket and can be proved against the journal;
 *   • a repeat of the same (organization, kind, ref) is idempotent; the same reference with different content
 *     is refused;
 *   • balances cannot go negative, including under concurrent debits (advisory locks + transactional updates);
 *   • every row is scoped to an organization, so one tenant's accounts and journal cannot post to another's.
 *
 * Sign convention: debit positive, credit negative. Asset accounts are debit-normal; liability accounts
 * (which record what the gateway owes an owner) are credit-normal, so an owner's balance for a bucket is the
 * negative of the sum of postings on that bucket's liability account.
 *
 * See docs/MULTI_ASSET_ARCHITECTURE.md and docs/ACCOUNTING_INVARIANTS.md.
 */
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { getDb, type DB } from "../db";
import {
  assetBalances, assets as assetsTable, journalEntries, journalPostings, ledgerAccounts,
  type BalanceBucket, type BalanceOwnerKind, type JournalEntry, type JournalKind, type JournalPosting, type LedgerAccount, type LedgerAccountType,
} from "../db/schema";
import { UserFacingError } from "../errors";
import { AmountError, parseAtomic, parseSignedAtomic, parseAmount, formatAmount, atomicToDecimal, requireAsset, requireAssetById, type Asset } from "../assets";

type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
type Q = Pick<DB, "insert" | "query" | "update" | "select" | "execute">;

export const MAX_ATOMIC_DIGITS = 78;
const MAX_ATOMIC = 10n ** 78n - 1n;

/** A validated atomic amount must fit the storage type exactly. */
function bounded(v: bigint, what: string): string {
  if (typeof v !== "bigint") throw new AmountError(`${what} must be a bigint.`);
  const abs = v < 0n ? -v : v;
  if (abs > MAX_ATOMIC) throw new AmountError(`${what} does not fit in numeric(78,0): ${v}`);
  return v.toString();
}

/** Deterministic ledger-account id, so provisioning is idempotent without a read first. */
function accountId(orgId: string, code: string): string {
  return `la_${createHash("sha256").update(`${orgId}|${code}`).digest("hex").slice(0, 24)}`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function assertOrg(orgId: string): void {
  if (!orgId || !orgId.trim()) throw new UserFacingError("An asset account needs an organization.", 422);
}

function assertOwner(kind: BalanceOwnerKind, id: string): void {
  if (kind !== "organization" && kind !== "agent") throw new UserFacingError(`Unknown balance owner kind: ${String(kind)}`, 422);
  if (!id || !id.trim()) throw new UserFacingError("A balance owner needs an id.", 422);
}

/** Refuse an asset the registry marks unsupported for accounting. */
function accountingAsset(assetId: string): Asset {
  const a = requireAssetById(assetId);
  if (a.status === "unsupported") throw new UserFacingError(`Asset ${a.id} is not supported for accounting.`, 422);
  return a;
}

// ---------------------------------------------------------------------------
// Chart of accounts and balances
// ---------------------------------------------------------------------------

export type LedgerAccountSpec = {
  orgId: string;
  code: string;
  name: string;
  type: LedgerAccountType;
  assetId: string;
  ownerKind?: BalanceOwnerKind | null;
  ownerId?: string | null;
  bucket?: BalanceBucket | null;
};

/**
 * Create a ledger account once and return it. Owner-mapped accounts are always type `liability` with
 * ownerKind, ownerId and bucket all set; other accounts carry no owner. An existing code must describe the
 * same account, or it is refused rather than silently reused.
 */
export async function ensureLedgerAccount(spec: LedgerAccountSpec, q: Q = getDb()): Promise<LedgerAccount> {
  assertOrg(spec.orgId);
  accountingAsset(spec.assetId);
  if (!spec.code.trim() || !spec.name.trim()) throw new UserFacingError("A ledger account needs a code and a name.", 422);
  const owned = Boolean(spec.ownerKind || spec.ownerId || spec.bucket);
  if (owned) {
    if (!spec.ownerKind || !spec.ownerId || !spec.bucket) throw new UserFacingError("An owner account needs an owner kind, owner id and bucket.", 422);
    assertOwner(spec.ownerKind, spec.ownerId);
    if (spec.type !== "liability") throw new UserFacingError("Owner-mapped accounts must be liability accounts.", 422);
  } else if (spec.type === "liability") {
    throw new UserFacingError("A liability account must be mapped to an owner and bucket.", 422);
  }
  const id = accountId(spec.orgId, spec.code);
  const values = {
    id, orgId: spec.orgId, code: spec.code, name: spec.name, type: spec.type, assetId: spec.assetId,
    ownerKind: spec.ownerKind ?? null, ownerId: spec.ownerId ?? null, bucket: spec.bucket ?? null,
  };
  await q.insert(ledgerAccounts).values(values).onConflictDoNothing();
  const row = await q.query.ledgerAccounts.findFirst({ where: eq(ledgerAccounts.id, id) });
  if (!row) throw new Error(`Ledger account ${spec.code} could not be created.`);
  const same = row.orgId === values.orgId && row.code === values.code && row.type === values.type && row.assetId === values.assetId
    && row.ownerKind === values.ownerKind && row.ownerId === values.ownerId && row.bucket === values.bucket;
  if (!same) throw new UserFacingError(`Ledger account code ${JSON.stringify(spec.code)} already exists for this organization with different terms.`, 409);
  return row;
}

export type ProvisionedAccount = {
  orgId: string;
  ownerKind: BalanceOwnerKind;
  ownerId: string;
  assetId: string;
  accounts: Record<BalanceBucket, string>;
};

const BUCKETS: readonly BalanceBucket[] = ["available", "reserved", "pending", "frozen"];

/**
 * Open (once) the four bucket accounts and balance row for one organization/owner/asset. Idempotent.
 * One agent or organization can hold many independent assets: each asset has its own accounts and row.
 */
export async function provisionAssetAccount(a: { orgId: string; ownerKind: BalanceOwnerKind; ownerId: string; assetId: string }, outer?: Tx): Promise<ProvisionedAccount> {
  assertOrg(a.orgId);
  assertOwner(a.ownerKind, a.ownerId);
  const asset = accountingAsset(a.assetId);
  const run = async (tx: Tx) => {
    const accounts = {} as Record<BalanceBucket, string>;
    for (const bucket of BUCKETS) {
      const row = await ensureLedgerAccount({
        orgId: a.orgId,
        code: `liability:${a.ownerKind}:${a.ownerId}:${bucket}:${asset.id}`,
        name: `${a.ownerKind === "agent" ? "Agent" : "Organization"} ${a.ownerId.slice(0, 12)} — ${bucket} ${asset.symbol} (${asset.id})`,
        type: "liability", assetId: asset.id, ownerKind: a.ownerKind, ownerId: a.ownerId, bucket,
      }, tx);
      accounts[bucket] = row.id;
    }
    await tx.insert(assetBalances).values({ orgId: a.orgId, ownerKind: a.ownerKind, ownerId: a.ownerId, assetId: asset.id }).onConflictDoNothing();
    return { orgId: a.orgId, ownerKind: a.ownerKind, ownerId: a.ownerId, assetId: asset.id, accounts };
  };
  return outer ? run(outer) : getDb().transaction(run);
}

// ---------------------------------------------------------------------------
// Posting engine
// ---------------------------------------------------------------------------

export type PostingRequest = {
  accountId: string;
  assetId: string;
  /** Signed atomic units: positive debit, negative credit. A bigint or an integer string. */
  atomic: bigint | string;
  memo?: string;
};

export type JournalInput = {
  orgId: string;
  kind: JournalKind;
  /** Domain reference. Unique per organization and kind. */
  ref: string;
  description?: string;
  postings: PostingRequest[];
  metadata?: Record<string, unknown>;
  reversesEntryId?: number | null;
};

export type PostedEntry = {
  entry: JournalEntry;
  postings: JournalPosting[];
  /** True when this exact entry was already posted earlier. */
  duplicate: boolean;
};

type NormalizedPosting = { accountId: string; assetId: string; atomic: bigint; memo: string };

function fingerprintOf(n: { reversesEntryId: number | null; postings: NormalizedPosting[] }): string {
  const lines = n.postings.map((p) => `${p.accountId}|${p.assetId}|${p.atomic.toString()}`).sort();
  return sha256(JSON.stringify({ reverses: n.reversesEntryId, postings: lines }));
}

function normalizePostings(list: PostingRequest[]): NormalizedPosting[] {
  if (!Array.isArray(list) || list.length < 2) throw new UserFacingError("A journal entry needs at least two postings.", 422);
  const out: NormalizedPosting[] = [];
  for (const p of list) {
    if (!p || typeof p.accountId !== "string" || !p.accountId) throw new UserFacingError("A posting needs a ledger account id.", 422);
    assertAssetId(p.assetId);
    const atomic = typeof p.atomic === "bigint" ? p.atomic : parseSignedAtomic(p.atomic);
    bounded(atomic, "Posting amount");
    if (atomic === 0n) throw new UserFacingError("A posting cannot be zero.", 422);
    out.push({ accountId: p.accountId, assetId: p.assetId, atomic, memo: (p.memo ?? "").slice(0, 200) });
  }
  return out;
}

function assertAssetId(assetId: string): void {
  if (typeof assetId !== "string" || !assetId) throw new UserFacingError("A posting needs an asset id.", 422);
  accountingAsset(assetId);
}

/** Every asset touched by an entry must balance independently: sum(postings for that asset) === 0. */
export function unbalancedAssets(postings: Array<{ assetId: string; atomic: bigint }>): Array<{ assetId: string; sum: bigint }> {
  const sums = new Map<string, bigint>();
  for (const p of postings) sums.set(p.assetId, (sums.get(p.assetId) ?? 0n) + p.atomic);
  return [...sums.entries()].filter(([, sum]) => sum !== 0n).map(([assetId, sum]) => ({ assetId, sum }));
}

const lockKey = (tx: Tx, key: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);

/**
 * Post one balanced journal entry atomically.
 *
 * All checks run before any balance changes; the entry, its postings and the materialised balance updates
 * are committed together, or nothing is. Repeating the same (orgId, kind, ref) with identical postings
 * returns the original entry; with different postings it is refused.
 */
export async function postJournalEntry(input: JournalInput, outer?: Tx): Promise<PostedEntry> {
  assertOrg(input.orgId);
  if (!input.ref || !input.ref.trim()) throw new UserFacingError("A journal entry needs a reference.", 422);
  if (input.ref.length > 200) throw new UserFacingError("A journal reference is at most 200 characters.", 422);
  const kind = input.kind;
  if (!["funding", "payout", "transfer", "conversion", "fee", "adjustment", "reversal", "reserve", "release"].includes(kind)) {
    throw new UserFacingError(`Unknown journal kind: ${String(kind)}`, 422);
  }
  const postings = normalizePostings(input.postings);
  const unbalanced = unbalancedAssets(postings);
  if (unbalanced.length) {
    throw new UserFacingError(
      `A journal entry must balance for each asset; ${unbalanced.map((u) => `${u.assetId} is off by ${u.sum}`).join(", ")}.`,
      422,
    );
  }
  const reversesEntryId = input.reversesEntryId ?? null;
  if (kind === "reversal" && reversesEntryId === null) throw new UserFacingError("A reversal entry must name the entry it reverses.", 422);
  if (kind !== "reversal" && reversesEntryId !== null) throw new UserFacingError("Only a reversal entry can reverse another entry.", 422);
  const fingerprint = fingerprintOf({ reversesEntryId, postings });

  const accounts = await (outer ?? getDb()).select().from(ledgerAccounts).where(inArray(ledgerAccounts.id, [...new Set(postings.map((p) => p.accountId))]));
  const byId = new Map(accounts.map((a) => [a.id, a]));
  for (const p of postings) {
    const acct = byId.get(p.accountId);
    if (!acct) throw new UserFacingError(`Ledger account ${p.accountId} does not exist.`, 422);
    if (acct.orgId !== input.orgId) throw new UserFacingError(`Ledger account ${acct.id} belongs to another organization.`, 403);
    if (acct.assetId !== p.assetId) {
      throw new UserFacingError(`Account ${acct.code} holds ${acct.assetId}, but the posting names ${p.assetId}. An account holds one asset.`, 422);
    }
  }

  // Materialised balance effects: an owner-mapped liability account's balance moves by MINUS the posting.
  const effects = new Map<string, { ownerKind: BalanceOwnerKind; ownerId: string; assetId: string; bucket: BalanceBucket; delta: bigint }>();
  for (const p of postings) {
    const acct = byId.get(p.accountId)!;
    if (!acct.ownerKind || !acct.ownerId || !acct.bucket) continue;
    // Keyed by bucket: moving available -> reserved touches two buckets of the SAME balance row, and they
    // must move in opposite directions rather than cancel each other out.
    const key = `${input.orgId}|${acct.ownerKind}|${acct.ownerId}|${acct.assetId}|${acct.bucket}`;
    const cur = effects.get(key);
    const delta = -p.atomic;
    if (cur) cur.delta += delta;
    else effects.set(key, { ownerKind: acct.ownerKind, ownerId: acct.ownerId, assetId: acct.assetId, bucket: acct.bucket, delta });
  }

  const run = async (tx: Tx): Promise<PostedEntry> => {
    // Lock in a fixed order: the idempotency key, the reversal target key (so two different references
    // cannot both reverse the same entry), plus each affected owner/asset balance row.
    const balanceLocks = [...new Set([...effects.values()].map((e) => `asset-balance|${input.orgId}|${e.ownerKind}|${e.ownerId}|${e.assetId}`))];
    const reversalLocks = reversesEntryId !== null ? [`asset-journal-reversal|${input.orgId}|${reversesEntryId}`] : [];
    const keys = [`asset-journal|${input.orgId}|${kind}|${input.ref}`, ...reversalLocks, ...balanceLocks].sort();
    for (const key of keys) await lockKey(tx, key);

    const existing = await tx.query.journalEntries.findFirst({
      where: and(eq(journalEntries.orgId, input.orgId), eq(journalEntries.kind, kind), eq(journalEntries.ref, input.ref)),
    });
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new UserFacingError(`Journal reference ${JSON.stringify(input.ref)} (${kind}) was already used for a different entry.`, 409);
      }
      const lines = await tx.select().from(journalPostings).where(eq(journalPostings.entryId, existing.id)).orderBy(asc(journalPostings.id));
      return { entry: existing, postings: lines, duplicate: true };
    }

    if (reversesEntryId !== null) {
      const original = await tx.query.journalEntries.findFirst({ where: eq(journalEntries.id, reversesEntryId) });
      if (!original) throw new UserFacingError(`Journal entry ${reversesEntryId} does not exist.`, 404);
      if (original.orgId !== input.orgId) throw new UserFacingError("A journal entry cannot be reversed by another organization.", 403);
      if (original.kind === "reversal") throw new UserFacingError("A reversal entry cannot itself be reversed; post a new adjustment entry.", 422);
      const already = await tx.query.journalEntries.findFirst({ where: eq(journalEntries.reversesEntryId, reversesEntryId) });
      if (already) throw new UserFacingError(`Journal entry ${reversesEntryId} was already reversed by entry ${already.id}.`, 409);
    }

    // Every owner-mapped account must have its balance row provisioned; refuse rather than create an
    // untracked balance where it could drift from the journal.
    for (const [key, e] of effects) {
      const row = await tx.query.assetBalances.findFirst({
        where: and(eq(assetBalances.orgId, input.orgId), eq(assetBalances.ownerKind, e.ownerKind), eq(assetBalances.ownerId, e.ownerId), eq(assetBalances.assetId, e.assetId)),
      });
      if (!row) {
        throw new UserFacingError(`No asset balance exists for ${e.ownerKind} ${e.ownerId} in ${e.assetId} (${key}). Provision the account first.`, 422);
      }
    }

    const [entry] = await tx.insert(journalEntries).values({
      orgId: input.orgId, kind, ref: input.ref, description: (input.description ?? "").slice(0, 500),
      fingerprint, reversesEntryId, metadata: input.metadata ?? {},
    }).returning();
    if (!entry) throw new Error("Journal entry insert returned no row.");

    const inserted = await tx.insert(journalPostings).values(postings.map((p) => ({
      orgId: input.orgId, entryId: entry.id, accountId: p.accountId, assetId: p.assetId, atomic: bounded(p.atomic, "Posting amount"), memo: p.memo,
    }))).returning();

    // Apply materialised balance deltas under the balance lock. Compute the exact new value first so an
    // overdraw becomes a clear refusal (and the whole entry rolls back), not a raw check-constraint error.
    for (const e of effects.values()) {
      if (e.delta === 0n) continue;
      const where = and(
        eq(assetBalances.orgId, input.orgId), eq(assetBalances.ownerKind, e.ownerKind), eq(assetBalances.ownerId, e.ownerId), eq(assetBalances.assetId, e.assetId),
      );
      const current = await tx.query.assetBalances.findFirst({ where });
      if (!current) throw new Error("Asset balance disappeared during posting.");
      const col = `${e.bucket}Atomic` as "availableAtomic" | "reservedAtomic" | "pendingAtomic" | "frozenAtomic";
      const before = BigInt(String(current[col]));
      const after = before + e.delta;
      if (after < 0n) {
        throw new UserFacingError(
          `${e.ownerKind} ${e.ownerId} has insufficient ${e.bucket} ${e.assetId}: the entry needs ${(-e.delta).toString()} atomic units more than available (${before.toString()} present). Nothing was posted.`,
          409,
        );
      }
      const patch = col === "availableAtomic" ? { availableAtomic: after.toString() }
        : col === "reservedAtomic" ? { reservedAtomic: after.toString() }
        : col === "pendingAtomic" ? { pendingAtomic: after.toString() }
        : { frozenAtomic: after.toString() };
      const [row] = await tx.update(assetBalances).set({ ...patch, updatedAt: new Date() }).where(where).returning();
      if (!row) throw new Error("Asset balance disappeared during posting.");
    }
    return { entry, postings: inserted, duplicate: false };
  };

  return outer ? run(outer) : getDb().transaction(run);
}

// ---------------------------------------------------------------------------
// Higher-level operations (all are thin wrappers over postJournalEntry)
// ---------------------------------------------------------------------------

function atomicInput(amount: string | bigint, assetId: string): bigint {
  return typeof amount === "bigint" ? amount : parseAmount(amount, assetId);
}

/**
 * Fund an owner's available balance from an operator asset account.
 *
 * This is an opening/internal funding entry and says so: it is NOT a provider arrival. When `rail` is given,
 * the asset must declare that provider and the account is the provider's asset account; otherwise the
 * operator account is used. No provider is called, and no claim is made that money moved externally.
 */
export async function fundAssetAccount(a: {
  orgId: string; ownerKind: BalanceOwnerKind; ownerId: string; assetId: string; amount: string | bigint;
  ref: string; rail?: string; memo?: string; metadata?: Record<string, unknown>;
}, outer?: Tx): Promise<PostedEntry> {
  const asset = accountingAsset(a.assetId);
  const amount = atomicInput(a.amount, asset.id);
  if (amount <= 0n) throw new UserFacingError("Funding must be a positive amount.", 422);
  if (a.rail && !asset.providers.includes(a.rail)) {
    throw new UserFacingError(`${a.rail} is not registered as supporting ${asset.id}; refusing to record a provider arrival for it.`, 422);
  }
  const owner = await provisionAssetAccount({ orgId: a.orgId, ownerKind: a.ownerKind, ownerId: a.ownerId, assetId: asset.id }, outer);
  const sourceCode = a.rail ? `asset:provider:${a.rail}:${asset.id}` : `asset:operator:${asset.id}`;
  const source = await ensureLedgerAccount({
    orgId: a.orgId, code: sourceCode, name: a.rail ? `${a.rail} ${asset.id} holdings` : `Operator ${asset.id} funding`,
    type: "asset", assetId: asset.id,
  }, outer ?? getDb());
  return postJournalEntry({
    orgId: a.orgId, kind: "funding", ref: a.ref, description: a.memo ?? `Funding ${asset.id}`,
    postings: [
      { accountId: source.id, assetId: asset.id, atomic: amount, memo: "asset side" },
      { accountId: owner.accounts.available, assetId: asset.id, atomic: -amount, memo: "owner available" },
    ],
    metadata: { fundingSource: a.rail ?? "operator", ...(a.metadata ?? {}) },
  }, outer);
}

/** Move value of ONE asset between two provisioned owners in the same organization (internal book transfer). */
export async function transferAsset(a: {
  orgId: string; from: { ownerKind: BalanceOwnerKind; ownerId: string }; to: { ownerKind: BalanceOwnerKind; ownerId: string };
  assetId: string; amount: string | bigint; ref: string; memo?: string;
}, outer?: Tx): Promise<PostedEntry> {
  const asset = accountingAsset(a.assetId);
  const amount = atomicInput(a.amount, asset.id);
  if (amount <= 0n) throw new UserFacingError("A transfer must be a positive amount.", 422);
  if (a.from.ownerKind === a.to.ownerKind && a.from.ownerId === a.to.ownerId) throw new UserFacingError("A transfer needs two different owners.", 422);
  const from = await provisional(a.orgId, a.from, asset.id, outer ?? getDb());
  const to = await provisionAssetAccount({ orgId: a.orgId, ownerKind: a.to.ownerKind, ownerId: a.to.ownerId, assetId: asset.id }, outer);
  return postJournalEntry({
    orgId: a.orgId, kind: "transfer", ref: a.ref, description: a.memo ?? `Transfer ${asset.id}`,
    postings: [
      { accountId: from.accounts.available, assetId: asset.id, atomic: amount, memo: "from available" },
      { accountId: to.accounts.available, assetId: asset.id, atomic: -amount, memo: "to available" },
    ],
  }, outer);
}

/** Require the sender's accounts to exist; never auto-open a sender, so an unknown owner cannot send. */
async function provisional(orgId: string, o: { ownerKind: BalanceOwnerKind; ownerId: string }, assetId: string, db: Q = getDb()): Promise<ProvisionedAccount> {
  const accounts = {} as Record<BalanceBucket, string>;
  for (const bucket of BUCKETS) {
    const row = await db.query.ledgerAccounts.findFirst({ where: and(eq(ledgerAccounts.orgId, orgId), eq(ledgerAccounts.code, `liability:${o.ownerKind}:${o.ownerId}:${bucket}:${assetId}`)) });
    if (!row) throw new UserFacingError(`No ${assetId} account is provisioned for ${o.ownerKind} ${o.ownerId}.`, 422);
    accounts[bucket] = row.id;
  }
  const bal = await db.query.assetBalances.findFirst({ where: and(eq(assetBalances.orgId, orgId), eq(assetBalances.ownerKind, o.ownerKind), eq(assetBalances.ownerId, o.ownerId), eq(assetBalances.assetId, assetId)) });
  if (!bal) throw new UserFacingError(`No ${assetId} balance exists for ${o.ownerKind} ${o.ownerId}.`, 422);
  return { orgId, ownerKind: o.ownerKind, ownerId: o.ownerId, assetId, accounts };
}

/** Reserve part of an owner's available balance for one asset. Reserved funds cannot be spent as available. */
export async function reserveAsset(a: {
  orgId: string; ownerKind: BalanceOwnerKind; ownerId: string; assetId: string; amount: string | bigint; ref: string; memo?: string;
}, outer?: Tx): Promise<PostedEntry> {
  const asset = accountingAsset(a.assetId);
  const amount = atomicInput(a.amount, asset.id);
  if (amount <= 0n) throw new UserFacingError("A reservation must be a positive amount.", 422);
  const owner = await provisional(a.orgId, a, asset.id, outer ?? getDb());
  return postJournalEntry({
    orgId: a.orgId, kind: "reserve", ref: a.ref, description: a.memo ?? `Reserve ${asset.id}`,
    postings: [
      { accountId: owner.accounts.available, assetId: asset.id, atomic: amount, memo: "from available" },
      { accountId: owner.accounts.reserved, assetId: asset.id, atomic: -amount, memo: "to reserved" },
    ],
  }, outer);
}

/** Release a reservation back to the owner's available balance. */
export async function releaseAssetReserve(a: {
  orgId: string; ownerKind: BalanceOwnerKind; ownerId: string; assetId: string; amount: string | bigint; ref: string; memo?: string;
}, outer?: Tx): Promise<PostedEntry> {
  const asset = accountingAsset(a.assetId);
  const amount = atomicInput(a.amount, asset.id);
  if (amount <= 0n) throw new UserFacingError("A release must be a positive amount.", 422);
  const owner = await provisional(a.orgId, a, asset.id, outer ?? getDb());
  return postJournalEntry({
    orgId: a.orgId, kind: "release", ref: a.ref, description: a.memo ?? `Release ${asset.id}`,
    postings: [
      { accountId: owner.accounts.reserved, assetId: asset.id, atomic: amount, memo: "from reserved" },
      { accountId: owner.accounts.available, assetId: asset.id, atomic: -amount, memo: "to available" },
    ],
  }, outer);
}

/**
 * Reverse one entry by posting its exact opposite under a new entry. The original stays untouched; an entry
 * can be reversed at most once. Every asset in the reversal balances because the original did.
 */
export async function reverseJournalEntry(a: { orgId: string; entryId: number; ref: string; reason?: string }, outer?: Tx): Promise<PostedEntry> {
  assertOrg(a.orgId);
  const db = outer ?? getDb();
  const original = await db.query.journalEntries.findFirst({ where: eq(journalEntries.id, a.entryId) });
  if (!original) throw new UserFacingError(`Journal entry ${a.entryId} does not exist.`, 404);
  if (original.orgId !== a.orgId) throw new UserFacingError("A journal entry cannot be reversed by another organization.", 403);
  if (original.kind === "reversal") throw new UserFacingError("A reversal entry cannot itself be reversed; post a new adjustment entry.", 422);
  const lines = await db.select().from(journalPostings).where(and(eq(journalPostings.entryId, original.id), eq(journalPostings.orgId, a.orgId))).orderBy(asc(journalPostings.id));
  if (lines.length === 0) throw new UserFacingError(`Journal entry ${a.entryId} has no postings to reverse.`, 422);
  return postJournalEntry({
    orgId: a.orgId, kind: "reversal", ref: a.ref, reversesEntryId: original.id,
    description: a.reason ?? `Reversal of journal entry ${original.id}`,
    postings: lines.map((l) => ({ accountId: l.accountId, assetId: l.assetId, atomic: -parseSignedAtomic(String(l.atomic)), memo: `reversal: ${l.memo}`.slice(0, 200) })),
    metadata: { reversesEntryId: original.id },
  }, outer);
}

// ---------------------------------------------------------------------------
// Reads and reconciliation
// ---------------------------------------------------------------------------

export type AssetBalanceView = {
  orgId: string; ownerKind: BalanceOwnerKind; ownerId: string; assetId: string; symbol: string; decimals: number;
  availableAtomic: string; reservedAtomic: string; pendingAtomic: string; frozenAtomic: string;
  available: string; reserved: string; pending: string; frozen: string;
};

function balanceView(row: typeof assetBalances.$inferSelect): AssetBalanceView {
  const asset = requireAssetById(row.assetId);
  const dec = (v: unknown) => atomicToDecimal(parseAtomic(String(v)), asset.decimals);
  return {
    orgId: row.orgId, ownerKind: row.ownerKind, ownerId: row.ownerId, assetId: row.assetId, symbol: asset.symbol, decimals: asset.decimals,
    availableAtomic: String(row.availableAtomic), reservedAtomic: String(row.reservedAtomic), pendingAtomic: String(row.pendingAtomic), frozenAtomic: String(row.frozenAtomic),
    available: dec(row.availableAtomic), reserved: dec(row.reservedAtomic), pending: dec(row.pendingAtomic), frozen: dec(row.frozenAtomic),
  };
}

/** All asset balances for an organization, optionally one owner or one asset. */
export async function assetBalancesFor(orgId: string, filter: { ownerKind?: BalanceOwnerKind; ownerId?: string; assetId?: string } = {}): Promise<AssetBalanceView[]> {
  assertOrg(orgId);
  if (filter.ownerKind) assertOwner(filter.ownerKind, filter.ownerId ?? "any");
  if (filter.assetId) accountingAsset(filter.assetId);
  const rows = await getDb().select().from(assetBalances).where(and(
    eq(assetBalances.orgId, orgId),
    ...(filter.ownerKind ? [eq(assetBalances.ownerKind, filter.ownerKind)] : []),
    ...(filter.ownerId ? [eq(assetBalances.ownerId, filter.ownerId)] : []),
    ...(filter.assetId ? [eq(assetBalances.assetId, filter.assetId)] : []),
  )).orderBy(asc(assetBalances.ownerId), asc(assetBalances.assetId));
  return rows.map(balanceView);
}

/** One balance, or null when that owner has never been provisioned for the asset. */
export async function assetBalanceOf(a: { orgId: string; ownerKind: BalanceOwnerKind; ownerId: string; assetId: string }): Promise<AssetBalanceView | null> {
  assertOrg(a.orgId);
  assertOwner(a.ownerKind, a.ownerId);
  accountingAsset(a.assetId);
  const row = await getDb().query.assetBalances.findFirst({ where: and(
    eq(assetBalances.orgId, a.orgId), eq(assetBalances.ownerKind, a.ownerKind), eq(assetBalances.ownerId, a.ownerId), eq(assetBalances.assetId, a.assetId),
  ) });
  return row ? balanceView(row) : null;
}

/** Entries for one organization, optionally filtered by kind or reference. Newest last. */
export async function journalEntriesFor(orgId: string, filter: { kind?: JournalKind; ref?: string; assetId?: string; limit?: number } = {}) {
  assertOrg(orgId);
  const db = getDb();
  if (filter.assetId) {
    accountingAsset(filter.assetId);
    const ids = db.select({ id: journalPostings.entryId }).from(journalPostings)
      .where(and(eq(journalPostings.orgId, orgId), eq(journalPostings.assetId, filter.assetId)));
    return db.select().from(journalEntries)
      .where(and(eq(journalEntries.orgId, orgId), inArray(journalEntries.id, ids), ...(filter.kind ? [eq(journalEntries.kind, filter.kind)] : []), ...(filter.ref ? [eq(journalEntries.ref, filter.ref)] : [])))
      .orderBy(asc(journalEntries.id)).limit(Math.min(500, Math.max(1, filter.limit ?? 200)));
  }
  return db.select().from(journalEntries).where(and(
    eq(journalEntries.orgId, orgId), ...(filter.kind ? [eq(journalEntries.kind, filter.kind)] : []), ...(filter.ref ? [eq(journalEntries.ref, filter.ref)] : []),
  )).orderBy(asc(journalEntries.id)).limit(Math.min(500, Math.max(1, filter.limit ?? 200)));
}

export async function journalPostingsFor(entryId: number, orgId: string): Promise<JournalPosting[]> {
  assertOrg(orgId);
  return getDb().select().from(journalPostings)
    .where(and(eq(journalPostings.entryId, entryId), eq(journalPostings.orgId, orgId)))
    .orderBy(asc(journalPostings.id));
}

export type JournalFinding = { code: "entry_unbalanced" | "asset_unbalanced" | "balance_mismatch" | "negative_balance" | "orphan_balance"; detail: string; ref: string };

export type JournalReconciliation = {
  ok: boolean;
  findings: JournalFinding[];
  checked: { entries: number; postings: number; balances: number; assets: number };
};

/**
 * Prove the asset books against themselves:
 *   1. every journal entry balances to zero for each asset it touches;
 *   2. every asset's postings across the whole organization sum to zero (debits = credits);
 *   3. every materialised balance bucket equals the negative sum of postings on its owner liability account,
 *      and no balance row is negative.
 * A read-only check: it never repairs anything. A finding is a failure to investigate, not something to hide.
 */
export async function reconcileAssetJournal(orgId: string): Promise<JournalReconciliation> {
  assertOrg(orgId);
  // One repeatable-read snapshot: a concurrent posting must not make the four reads disagree and produce
  // a false finding. The check is read-only and never repairs anything.
  return getDb().transaction(async (tx) => {
  const findings: JournalFinding[] = [];
  const [entries, posts, balances, accts] = await Promise.all([
    tx.select().from(journalEntries).where(eq(journalEntries.orgId, orgId)),
    tx.select().from(journalPostings).where(eq(journalPostings.orgId, orgId)),
    tx.select().from(assetBalances).where(eq(assetBalances.orgId, orgId)),
    tx.select().from(ledgerAccounts).where(eq(ledgerAccounts.orgId, orgId)),
  ]);

  // 1. Per-entry, per-asset balance.
  const perEntryAsset = new Map<string, bigint>();
  for (const p of posts) {
    const k = `${p.entryId}|${p.assetId}`;
    perEntryAsset.set(k, (perEntryAsset.get(k) ?? 0n) + BigInt(String(p.atomic)));
  }
  for (const [k, sum] of perEntryAsset) {
    if (sum !== 0n) {
      const [entryId, assetId] = k.split("|");
      findings.push({ code: "entry_unbalanced", ref: `entry:${entryId}`, detail: `Entry ${entryId} does not balance for ${assetId}: ${sum} atomic units.` });
    }
  }

  // 2. Whole-organization, per-asset balance.
  const perAsset = new Map<string, bigint>();
  for (const p of posts) perAsset.set(p.assetId, (perAsset.get(p.assetId) ?? 0n) + BigInt(String(p.atomic)));
  for (const [assetId, sum] of perAsset) {
    if (sum !== 0n) findings.push({ code: "asset_unbalanced", ref: assetId, detail: `Postings for ${assetId} sum to ${sum} atomic units, not zero.` });
  }

  // 3. Materialised balances equal the journal-derived balance of their owner accounts.
  const acctById = new Map(accts.map((a) => [a.id, a]));
  const derived = new Map<string, bigint>();
  for (const p of posts) {
    const acct = acctById.get(p.accountId);
    if (!acct || !acct.ownerKind || !acct.ownerId || !acct.bucket) continue;
    const k = `${acct.ownerKind}|${acct.ownerId}|${acct.assetId}|${acct.bucket}`;
    // Liability account: credit-normal, so balance = -sum(postings).
    derived.set(k, (derived.get(k) ?? 0n) - BigInt(String(p.atomic)));
  }
  const balanceKeys = new Set<string>();
  for (const b of balances) {
    balanceKeys.add(`${b.ownerKind}|${b.ownerId}|${b.assetId}`);
    for (const bucket of BUCKETS) {
      const stored = BigInt(String((b as unknown as Record<string, string>)[`${bucket}Atomic`]));
      const fromJournal = derived.get(`${b.ownerKind}|${b.ownerId}|${b.assetId}|${bucket}`) ?? 0n;
      if (stored !== fromJournal) {
        findings.push({
          code: "balance_mismatch", ref: `${b.ownerKind}:${b.ownerId}:${b.assetId}:${bucket}`,
          detail: `Materialised ${bucket} balance is ${stored} atomic units, but the journal says ${fromJournal}.`,
        });
      }
      if (stored < 0n) findings.push({ code: "negative_balance", ref: `${b.ownerKind}:${b.ownerId}:${b.assetId}:${bucket}`, detail: `Balance is negative: ${stored}.` });
    }
  }
  for (const [k, v] of derived) {
    if (v === 0n) continue;
    const parts = k.split("|");
    const bucket = parts.pop();
    const assetId = parts.pop();
    const ownerKind = parts.shift() ?? "";
    const ownerId = parts.join("|");
    if (!balanceKeys.has(`${ownerKind}|${ownerId}|${assetId}`)) {
      findings.push({ code: "orphan_balance", ref: k, detail: `The journal has a non-zero ${bucket} balance for ${ownerKind} ${ownerId} in ${assetId}, but there is no balance row.` });
    }
  }

  return {
    ok: findings.length === 0, findings,
    checked: { entries: entries.length, postings: posts.length, balances: balances.length, assets: perAsset.size },
  };
  }, { isolationLevel: "repeatable read" });
}

/** Read the asset row from the database (used to verify the seeded registry agrees with code). */
export async function assetRows() {
  return getDb().select().from(assetsTable).orderBy(asc(assetsTable.id));
}

/** Format an amount for display in an error or log, exact and asset-aware. */
export function describeAtomic(assetId: string, atomic: bigint): string {
  return `${formatAmount(atomic, assetId)} ${requireAsset(assetId).symbol}`;
}

export type { LedgerAccount };
