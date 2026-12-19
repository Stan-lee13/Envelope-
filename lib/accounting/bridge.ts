/**
 * Read-only compatibility layer between the legacy PayPal/USD books and the multi-asset journal (Stage 2).
 *
 * Three books now answer different questions and none of them replaces the others:
 *
 *   • legacy internal (`accounts.balance_minor`, `ledger`) — what the gateway owes an agent today;
 *   • provider positions (`position_entries`) — what actually arrived at or left a provider account;
 *   • asset journal (`ledger_accounts`, `journal_entries`, `asset_balances`) — asset-specific double entry.
 *
 * This module compares them side by side and never merges them. The preview is read-only. The controlled
 * bridge (`postLegacyUsdBridge`) is an explicit operator action: it posts one opening entry per legacy agent
 * account under the deterministic reference `legacy-usd-opening:<agent>`, records it in `legacy_usd_bridge` and
 * refuses to post a second time. Unique database indexes and the service lock make the bridge idempotent.
 *
 * Canonical mapping used for the legacy USD bridge:
 *   legacy account `agent` (USD minor units) → asset owner { ownerKind: "agent", ownerId: agent }, asset `fiat:USD`.
 * USD has 2 decimals, so one minor unit is one atomic unit. No conversion or rounding is applied.
 *
 * No double counting: once an account is bridged, reconciliation counts it from the asset journal only and
 * excludes it from the legacy total (`doubleCount` in `unifiedReconciliation`). The legacy balance is never
 * changed by the bridge; the bridge record proves which book is authoritative for that owner.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../db";
import { accounts, assetBalances, concordiumPayments, journalEntries, legacyUsdBridge, roots, type LegacyUsdBridgeRow } from "../db/schema";
import { UserFacingError } from "../errors";
import { assetBalancesFor, fundAssetAccount, reconcileAssetJournal, type AssetBalanceView, type JournalReconciliation } from "./journal";
import { LEGACY_MIRROR_METADATA } from "./legacy-mirror";
import { liquidityBufferMinor } from "./liquidity";
import { positionsFor, type Position } from "./positions";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

export const LEGACY_USD_ASSET_ID = "fiat:USD" as const;

export type LegacyBridgeAccount = { agent: string; orgId?: string | null; balanceMinor: number };
export type BridgeAssetBalance = Pick<AssetBalanceView, "ownerKind" | "ownerId" | "assetId" | "availableAtomic" | "reservedAtomic" | "pendingAtomic" | "frozenAtomic">;

export type LegacyBridgeRecord = {
  agent: string; legacyAtomic: string; openingEntryId: number; openingRef: string;
  /** Sum of legacy USD ledger movements mirrored into the asset journal after the bridge (internal preview input). */
  mirroredDeltaAtomic?: string;
};

export type LegacyBridgeRow = {
  agent: string;
  legacyMinor: number;
  /** The legacy amount expressed in atomic units of fiat:USD (1 minor unit = 1 atomic unit). */
  legacyAtomic: string;
  mappedAssetId: typeof LEGACY_USD_ASSET_ID;
  owner: { ownerKind: "agent"; ownerId: string };
  /** Deterministic opening reference for this account. */
  openingRef: string;
  assetAtomic: string;
  deltaAtomic: string;
  needsOpening: boolean;
  /** True when a `legacy_usd_bridge` row exists for this account: counted from the asset journal only. */
  bridged: boolean;
  /** The journal entry that carries the bridge, when bridged. */
  openingEntryId: number | null;
  status: "matched" | "opening_needed" | "bridged" | "bridged_changed" | "investigate";
  note: string;
};

export type LegacyBridgePlan = {
  assetId: typeof LEGACY_USD_ASSET_ID;
  rows: LegacyBridgeRow[];
  totals: { legacyMinor: number; assetAtomic: string; deltaAtomic: string };
  /** True when at least one unbridged row has a non-zero difference. */
  needsOpening: boolean;
  /** The preview never writes; use `postLegacyUsdBridge` for the controlled operator action. */
  write: "none";
  note: string;
};

export function bridgeRecordOf(r: LegacyUsdBridgeRow): LegacyBridgeRecord {
  return { agent: r.agent, legacyAtomic: String(r.legacyAtomic), openingEntryId: r.openingEntryId, openingRef: r.openingRef };
}

function assetTotalOf(balances: BridgeAssetBalance[], ownerKind: string, ownerId: string, assetId: string): bigint {
  let total = 0n;
  for (const b of balances) {
    if (b.ownerKind !== ownerKind || b.ownerId !== ownerId || b.assetId !== assetId) continue;
    total += BigInt(b.availableAtomic) + BigInt(b.reservedAtomic) + BigInt(b.pendingAtomic) + BigInt(b.frozenAtomic);
  }
  return total;
}

/**
 * Pure bridge preview. Shows, per legacy agent account, what the asset journal holds for the mapped owner
 * and the exact difference. A difference is never silently treated as zero, and the plan never writes.
 */
export function planLegacyUsdBridge(a: {
  accounts: LegacyBridgeAccount[]; assetBalances: BridgeAssetBalance[]; assetId?: string; bridges?: LegacyBridgeRecord[];
}): LegacyBridgePlan {
  const assetId = (a.assetId ?? LEGACY_USD_ASSET_ID) as typeof LEGACY_USD_ASSET_ID;
  const bridgeByAgent = new Map((a.bridges ?? []).map((b) => [b.agent, b]));
  const rows: LegacyBridgeRow[] = [];
  let totalLegacy = 0n;
  let totalAsset = 0n;
  for (const acct of [...a.accounts].sort((x, y) => x.agent.localeCompare(y.agent))) {
    const valid = Number.isSafeInteger(acct.balanceMinor) && acct.balanceMinor >= 0;
    const legacyAtomic = valid ? BigInt(acct.balanceMinor) : 0n;
    const asset = assetTotalOf(a.assetBalances, "agent", acct.agent, assetId);
    const delta = legacyAtomic - asset;
    const bridge = bridgeByAgent.get(acct.agent);
    const bridged = Boolean(bridge);
    let status: LegacyBridgeRow["status"];
    let note: string;
    if (!valid) {
      status = "investigate";
      note = "The legacy balance is negative or not an integer; it cannot be bridged and must be investigated.";
    } else if (bridge) {
      // The bridge records the opening balance and binds the legacy book for this account to the asset journal.
      // A legacy USD movement is valid only when it was mirrored into the asset journal in the same transaction
      // (its delta is in `mirroredDeltaAtomic`). Asset-journal-only activity (conversion, transfer, spending) is
      // allowed and changes the asset balance without changing the legacy balance. A missing, altered or
      // reversed opening entry is reported by `bridgeEntryFindings` and refused by the bridge itself.
      const mirrored = BigInt(bridge.mirroredDeltaAtomic ?? "0");
      const expectedLegacy = BigInt(bridge.legacyAtomic) + mirrored;
      const legacyChanged = legacyAtomic !== expectedLegacy;
      status = legacyChanged ? "bridged_changed" : "bridged";
      note = legacyChanged
        ? `This account was bridged at ${bridge.legacyAtomic} atomic units (entry ${bridge.openingEntryId}). Mirrored post-bridge movements account for ${mirrored}, so the expected legacy balance is ${expectedLegacy}, but the legacy books hold ${legacyAtomic}. A second opening is refused; review the difference.`
        : `Bridged by opening entry ${bridge.openingEntryId} (${bridge.openingRef}). Mirrored post-bridge movements total ${mirrored}. The asset journal currently holds ${asset}; post-bridge asset activity is allowed. Counted from the asset journal, not from legacy balances.`;
    } else if (delta === 0n) {
      status = "matched";
      note = "The asset journal already matches this legacy account for the mapped owner.";
    } else if (delta > 0n) {
      status = "opening_needed";
      note = asset === 0n
        ? "No asset-journal balance exists for the mapped owner yet; the controlled bridge would post this amount from the operator funding account."
        : "The asset journal holds less than the legacy account; the controlled bridge would post the difference.";
    } else {
      status = "opening_needed";
      note = "The asset journal holds more than the legacy account; the bridge refuses to post and this must be investigated.";
    }
    rows.push({
      agent: acct.agent, legacyMinor: acct.balanceMinor, legacyAtomic: legacyAtomic.toString(), mappedAssetId: assetId,
      owner: { ownerKind: "agent", ownerId: acct.agent }, openingRef: `legacy-usd-opening:${acct.agent}`,
      assetAtomic: asset.toString(), deltaAtomic: delta.toString(), needsOpening: !bridged && valid && delta !== 0n,
      bridged, openingEntryId: bridge?.openingEntryId ?? null, status, note,
    });
    totalLegacy += legacyAtomic;
    totalAsset += asset;
  }
  const deltaTotal = totalLegacy - totalAsset;
  return {
    assetId, rows,
    totals: { legacyMinor: Number(totalLegacy), assetAtomic: totalAsset.toString(), deltaAtomic: deltaTotal.toString() },
    needsOpening: rows.some((r) => r.needsOpening), write: "none",
    note: "Preview only. The controlled bridge is an explicit operator action and posts one deterministic opening entry per unbridged legacy account. This preview writes nothing.",
  };
}

/** Sum mirrored legacy ledger movements per agent for this organization, from journal metadata. */
async function mirroredLegacyDeltas(orgId: string, db: Pick<ReturnType<typeof getDb>, "select">): Promise<Map<string, bigint>> {
  const rows = await db.select({ metadata: journalEntries.metadata }).from(journalEntries)
    .where(and(eq(journalEntries.orgId, orgId), sql`${journalEntries.metadata}->>'mirror' = ${LEGACY_MIRROR_METADATA}`));
  const out = new Map<string, bigint>();
  for (const row of rows) {
    const meta = (row.metadata ?? {}) as { agent?: unknown; deltaMinor?: unknown };
    if (typeof meta.agent !== "string" || !meta.agent) continue;
    const delta = typeof meta.deltaMinor === "number" ? meta.deltaMinor : Number(meta.deltaMinor);
    if (!Number.isSafeInteger(delta)) continue;
    out.set(meta.agent, (out.get(meta.agent) ?? 0n) + BigInt(delta));
  }
  return out;
}

/** Read the organization's legacy USD accounts, bridge records and asset-journal balances, then return the preview. */
export async function previewLegacyUsdBridge(orgId: string): Promise<LegacyBridgePlan> {
  if (!orgId || !orgId.trim()) throw new Error("A bridge preview needs an organization.");
  const db = getDb();
  const [accts, balances, bridges, deltas] = await Promise.all([
    db.select({ agent: accounts.agent, orgId: accounts.orgId, balanceMinor: accounts.balanceMinor })
      .from(accounts).where(eq(accounts.orgId, orgId)).orderBy(asc(accounts.agent)),
    assetBalancesFor(orgId, { assetId: LEGACY_USD_ASSET_ID }),
    db.select().from(legacyUsdBridge).where(eq(legacyUsdBridge.orgId, orgId)).orderBy(asc(legacyUsdBridge.agent)),
    mirroredLegacyDeltas(orgId, db),
  ]);
  const records = bridges.map((r) => ({ ...bridgeRecordOf(r), mirroredDeltaAtomic: (deltas.get(r.agent) ?? 0n).toString() }));
  return planLegacyUsdBridge({ accounts: accts, assetBalances: balances, bridges: records });
}

// ---------------------------------------------------------------------------
// Controlled legacy USD bridge (operator action, idempotent)
// ---------------------------------------------------------------------------

export type PostLegacyBridgeInput = { orgId: string; actor: string };

export type LegacyBridgeResult = {
  orgId: string;
  actor: string;
  assetId: typeof LEGACY_USD_ASSET_ID;
  readOnly: false;
  /** The plan after the operation. Every row should be bridged or matched. */
  plan: LegacyBridgePlan;
  posted: Array<{ agent: string; legacyAtomic: string; openingRef: string; entryId: number; duplicate: boolean }>;
  alreadyBridged: LegacyBridgeRecord[];
  duplicate: boolean;
  totals: { bridgedCount: number; bridgedAtomic: string };
  note: string;
};

async function readBridgePlanInTx(tx: Tx, orgId: string) {
  const [accts, balanceRows, bridgeRows, deltas] = await Promise.all([
    tx.select({ agent: accounts.agent, orgId: accounts.orgId, balanceMinor: accounts.balanceMinor })
      .from(accounts).where(eq(accounts.orgId, orgId)).orderBy(asc(accounts.agent)),
    tx.select().from(assetBalances).where(and(eq(assetBalances.orgId, orgId), eq(assetBalances.assetId, LEGACY_USD_ASSET_ID))),
    tx.select().from(legacyUsdBridge).where(eq(legacyUsdBridge.orgId, orgId)).orderBy(asc(legacyUsdBridge.agent)),
    mirroredLegacyDeltas(orgId, tx),
  ]);
  const records = bridgeRows.map(bridgeRecordOf);
  const planRecords = records.map((r) => ({ ...r, mirroredDeltaAtomic: (deltas.get(r.agent) ?? 0n).toString() }));
  const assetRows: BridgeAssetBalance[] = balanceRows.map((b) => ({
    ownerKind: b.ownerKind, ownerId: b.ownerId, assetId: b.assetId,
    availableAtomic: String(b.availableAtomic), reservedAtomic: String(b.reservedAtomic),
    pendingAtomic: String(b.pendingAtomic), frozenAtomic: String(b.frozenAtomic),
  }));
  return { accts, records, plan: planLegacyUsdBridge({ accounts: accts, assetBalances: assetRows, assetId: LEGACY_USD_ASSET_ID, bridges: planRecords }) };
}

export type BridgeEntryFinding = {
  code: "bridge_entry_missing" | "bridge_entry_mismatch" | "bridge_entry_reversed";
  agent: string;
  detail: string;
};

/** Verify every bridge record against its opening journal entry inside one organization. Read-only. */
export async function bridgeEntryFindings(
  orgId: string, records: LegacyBridgeRecord[], db: Pick<ReturnType<typeof getDb>, "select"> = getDb(),
): Promise<BridgeEntryFinding[]> {
  if (records.length === 0) return [];
  const ids = records.map((b) => b.openingEntryId);
  const [entryRows, reversalRows] = await Promise.all([
    db.select().from(journalEntries).where(and(eq(journalEntries.orgId, orgId), inArray(journalEntries.id, ids))),
    db.select().from(journalEntries).where(and(eq(journalEntries.orgId, orgId), eq(journalEntries.kind, "reversal"), inArray(journalEntries.reversesEntryId, ids))),
  ]);
  const entryById = new Map(entryRows.map((e) => [e.id, e]));
  const reversedIds = new Set(reversalRows.map((r) => r.reversesEntryId));
  const out: BridgeEntryFinding[] = [];
  for (const b of records) {
    const e = entryById.get(b.openingEntryId);
    if (!e) {
      out.push({ code: "bridge_entry_missing", agent: b.agent, detail: `Bridge record for agent ${b.agent} names journal entry ${b.openingEntryId}, which does not exist for this organization.` });
      continue;
    }
    const meta = (e.metadata ?? {}) as { bridge?: unknown; legacyAtomic?: unknown; agent?: unknown };
    if (meta.bridge !== "legacy-usd-v1" || meta.legacyAtomic !== String(b.legacyAtomic) || meta.agent !== b.agent || e.ref !== b.openingRef) {
      out.push({ code: "bridge_entry_mismatch", agent: b.agent, detail: `Bridge record for agent ${b.agent} does not match journal entry ${b.openingEntryId} (reference, agent, amount or bridge metadata differs).` });
    }
    if (reversedIds.has(b.openingEntryId)) {
      out.push({ code: "bridge_entry_reversed", agent: b.agent, detail: `The opening entry ${b.openingEntryId} for bridged agent ${b.agent} was reversed; the bridge record no longer has its journal backing.` });
    }
  }
  return out;
}

/**
 * Post the controlled legacy USD bridge for one organization. One transaction, under one organization lock.
 *
 *  • Each legacy account is mapped to asset owner { agent, agent } on fiat:USD with opening reference
 *    `legacy-usd-opening:<agent>`.
 *  • Only unbridged accounts with a positive difference get an opening entry. A negative difference, a
 *    changed post-bridge balance or an invalid legacy balance refuses the whole operation.
 *  • The opening entry is balanced funding (debit operator USD source, credit agent available) and carries
 *    bridge metadata so reconciliation can verify it.
 *  • Repeating the call posts nothing and returns `duplicate: true`; concurrency is serialised by the lock and
 *    protected again by the unique indexes on `legacy_usd_bridge` and `journal_entries`.
 */
export async function postLegacyUsdBridge(input: PostLegacyBridgeInput, outer?: Tx): Promise<LegacyBridgeResult> {
  const orgId = input.orgId?.trim();
  if (!orgId) throw new UserFacingError("A legacy USD bridge needs an organization.", 422);
  const actor = (input.actor ?? "").trim();
  if (!actor || actor.length > 200) throw new UserFacingError("Name the operator who runs the bridge (1-200 characters).", 422);

  const run = async (tx: Tx): Promise<LegacyBridgeResult> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`legacy-usd-bridge|${orgId}`}, 0))`);
    const before = await readBridgePlanInTx(tx, orgId);

    // A bridge row without a valid opening entry (missing, altered or reversed) is never a usable bridge.
    // Refuse before posting anything so a second opening can never cover a broken one.
    const broken = await bridgeEntryFindings(orgId, before.records, tx);
    if (broken.length) {
      throw new UserFacingError(`The legacy USD bridge is refused: ${broken.map((f) => f.agent).join(", ")} has a missing, altered or reversed opening entry. A second opening is never posted; review the bridge record. Nothing was posted.`, 409);
    }

    const invalid = before.plan.rows.filter((r) => r.status === "investigate");
    if (invalid.length) {
      throw new UserFacingError(`The legacy USD bridge is refused: ${invalid.map((r) => r.agent).join(", ")} has a negative or non-integer legacy balance. Nothing was posted.`, 409);
    }
    const changed = before.plan.rows.filter((r) => r.status === "bridged_changed");
    if (changed.length) {
      throw new UserFacingError(`The legacy USD bridge is refused: ${changed.map((r) => r.agent).join(", ")} was bridged before and its legacy or journal balance has changed since. A second opening is never posted; review the difference.`, 409);
    }
    const diverged = before.plan.rows.filter((r) => !r.bridged && r.status === "opening_needed" && BigInt(r.deltaAtomic) < 0n);
    if (diverged.length) {
      throw new UserFacingError(`The legacy USD bridge is refused: ${diverged.map((r) => r.agent).join(", ")} already has more in the asset journal than in the legacy books. Nothing was posted.`, 409);
    }

    const posted: LegacyBridgeResult["posted"] = [];
    for (const row of before.plan.rows) {
      if (row.bridged || row.status !== "opening_needed") continue;
      const delta = BigInt(row.deltaAtomic);
      if (delta <= 0n) continue;
      const entry = await fundAssetAccount({
        orgId, ownerKind: "agent", ownerId: row.agent, assetId: LEGACY_USD_ASSET_ID, amount: delta,
        ref: row.openingRef, memo: `Legacy USD opening balance for agent ${row.agent}`,
        metadata: { bridge: "legacy-usd-v1", agent: row.agent, legacyAtomic: row.legacyAtomic },
      }, tx);
      const inserted = await tx.insert(legacyUsdBridge).values({
        orgId, agent: row.agent, assetId: LEGACY_USD_ASSET_ID, legacyAtomic: row.legacyAtomic,
        openingEntryId: entry.entry.id, openingRef: row.openingRef, bridgedBy: actor,
      }).onConflictDoNothing().returning({ id: legacyUsdBridge.id });
      if (!inserted[0]) {
        const existing = await tx.query.legacyUsdBridge.findFirst({ where: and(eq(legacyUsdBridge.orgId, orgId), eq(legacyUsdBridge.agent, row.agent)) });
        if (!existing || existing.openingEntryId !== entry.entry.id) {
          throw new UserFacingError(`The legacy USD bridge hit a conflicting bridge record for ${row.agent}. Nothing was committed.`, 409);
        }
      }
      posted.push({ agent: row.agent, legacyAtomic: row.legacyAtomic, openingRef: row.openingRef, entryId: entry.entry.id, duplicate: entry.duplicate });
    }

    // Verify the final state inside the same transaction. An unfinished row rolls the whole bridge back.
    const after = await readBridgePlanInTx(tx, orgId);
    const unfinished = after.plan.rows.filter((r) => r.status === "opening_needed" || r.status === "bridged_changed" || r.status === "investigate");
    if (unfinished.length) {
      throw new UserFacingError(`The legacy USD bridge could not complete for ${unfinished.map((r) => r.agent).join(", ")}. Nothing was committed.`, 409);
    }
    return {
      orgId, actor, assetId: LEGACY_USD_ASSET_ID, readOnly: false, plan: after.plan, posted,
      alreadyBridged: after.records, duplicate: posted.length === 0,
      totals: {
        bridgedCount: after.records.length,
        bridgedAtomic: after.records.reduce((n, r) => n + BigInt(r.legacyAtomic), 0n).toString(),
      },
      note: posted.length === 0
        ? "Every legacy USD account in this organization is already bridged or has no balance to bridge. No entry was posted."
        : `Posted ${posted.length} deterministic opening entry or entries. Each bridged account is now counted from the asset journal only.`,
    };
  };

  return outer ? run(outer) : getDb().transaction(run);
}

// ---------------------------------------------------------------------------
// Unified, read-only reconciliation
// ---------------------------------------------------------------------------

export type UnifiedFinding = { code: string; severity: "error" | "warning" | "info"; detail: string; ref?: string | null };

export type LegacyInternalView = {
  accounts: number;
  balancesMinor: number;
  ledgerSumMinor: number;
  byCurrency: Array<{ currency: string; minor: number; entries: number }>;
  note: string;
};

export type AssetJournalView = {
  balances: AssetBalanceView[];
  reconciliation: JournalReconciliation;
  note: string;
};

/** Proof that a bridged legacy account is counted from one book only. */
export type DoubleCountProof = {
  rule: string;
  /** Accounts in `legacy_usd_bridge`: counted from the asset journal only. */
  bridgedAgents: string[];
  /** Legacy agents counted from the legacy balance (unbridged only). */
  legacyCountedAgents: string[];
  /** Legacy minor units counted from legacy balances (unbridged agents only). */
  legacyCountedMinor: string;
  /** Asset-journal atomic units counted for bridged agents. */
  bridgedCountedAtomic: string;
  /** All asset-journal USD atomic units included in the authoritative total (bridged agents plus non-legacy owners). */
  assetJournalCountedAtomic: string;
  /** One count per owner: unbridged legacy + asset journal counted without unbridged legacy agents. */
  authoritativeUsdAtomic: string;
  /** A naive sum of both books would be this much; it must never be used as the liability. */
  naiveBothBooksAtomic: string;
  /** Legacy accounts with a negative or non-integer balance: excluded from the liability total and reported separately. */
  invalidLegacyAgents: string[];
  /** True when any agent appears in both counted sets. Must be false for a sound reconciliation. */
  doubleCounted: boolean;
};

export type UnifiedReconciliation = {
  scope: "organization";
  readOnly: true;
  generatedAt: string;
  books: {
    legacyInternal: LegacyInternalView;
    providerPositions: Position[];
    assetJournal: AssetJournalView;
  };
  bridge: LegacyBridgePlan;
  bridgeRecords: LegacyBridgeRecord[];
  doubleCount: DoubleCountProof;
  liquidity: {
    bufferMinor: number;
    /** Legacy account balances only; kept for comparison. Coverage uses `authoritativeUsdAtomic`. */
    internalBalanceMinor: number;
    spendableProviderMinor: number;
    /** One count per owner in fiat:USD atomic units (unbridged legacy + asset journal). */
    authoritativeUsdAtomic: string;
    note: string;
  };
  fees: { recordedMinor: number; note: string };
  fundingProvenance: Array<{ agent: string; rail: string; currency: string; minor: number }>;
  findings: UnifiedFinding[];
  ok: boolean;
};

function aggregatePositions(groups: Position[][]): Position[] {
  const map = new Map<string, Position>();
  for (const list of groups) {
    for (const p of list) {
      const k = `${p.rail}|${p.currency}|${p.custody}`;
      const cur = map.get(k);
      if (!cur) {
        map.set(k, { ...p });
      } else {
        cur.availableMinor += p.availableMinor;
        cur.pendingMinor += p.pendingMinor;
        cur.feesMinor += p.feesMinor;
        cur.unverifiedMinor += p.unverifiedMinor;
        cur.netAtProviderMinor += p.netAtProviderMinor;
        cur.entries += p.entries;
      }
    }
  }
  return [...map.values()].sort((x, y) => `${x.rail}|${x.currency}`.localeCompare(`${y.rail}|${y.currency}`));
}

async function principalsOfOrganization(orgId: string): Promise<string[]> {
  const db = getDb();
  const [rootRows, accountRows] = await Promise.all([
    db.select({ principal: roots.principal }).from(roots).where(eq(roots.orgId, orgId)),
    db.select({ owner: accounts.owner }).from(accounts).where(eq(accounts.orgId, orgId)),
  ]);
  return [...new Set([...rootRows.map((r) => r.principal), ...accountRows.map((r) => r.owner)].filter(Boolean))].sort();
}

/**
 * Compare the three books for one organization, without merging them. Every difference is a finding.
 * This is a read-only check: it never repairs, posts or rewrites anything.
 */
export async function unifiedReconciliation(orgId: string): Promise<UnifiedReconciliation> {
  if (!orgId || !orgId.trim()) throw new Error("A reconciliation needs an organization.");
  const now = new Date();
  const db = getDb();

  const [acctRows, principals, journalRec, assetBalances, bridge, bridgeRows] = await Promise.all([
    db.select({ agent: accounts.agent, balanceMinor: accounts.balanceMinor }).from(accounts).where(eq(accounts.orgId, orgId)),
    principalsOfOrganization(orgId),
    reconcileAssetJournal(orgId),
    assetBalancesFor(orgId),
    previewLegacyUsdBridge(orgId),
    db.select().from(legacyUsdBridge).where(eq(legacyUsdBridge.orgId, orgId)).orderBy(asc(legacyUsdBridge.agent)),
  ]);

  // One aggregate query for the organization's ledger, grouped by currency.
  // Funding provenance: which rail funded each agent's internal balance.
  const provenanceRows = (await db.execute(
    sql`select agent, rail, currency, coalesce(sum(delta_minor), 0)::int as minor from ledger where org_id = ${orgId} group by agent, rail, currency order by agent, rail, currency`,
  )) as unknown as Array<{ agent: string; rail: string; currency: string; minor: number | string }>;
  const fundingProvenance = provenanceRows
    .map((r) => ({ agent: String(r.agent), rail: String(r.rail), currency: String(r.currency), minor: Number(r.minor) }))
    .filter((r) => r.minor !== 0);

  const ledgerAgg = (await db.execute(
    sql`select currency, coalesce(sum(delta_minor), 0)::int as minor, count(*)::int as entries from ledger where org_id = ${orgId} group by currency order by currency`,
  )) as unknown as Array<{ currency: string; minor: number | string; entries: number | string }>;
  const byCurrency: Array<{ currency: string; minor: number; entries: number }> =
    ledgerAgg.map((r) => ({ currency: String(r.currency), minor: Number(r.minor), entries: Number(r.entries) }));

  const balancesMinor = acctRows.reduce((n, a) => n + a.balanceMinor, 0);
  const ledgerSumMinor = byCurrency.reduce((n, r) => n + r.minor, 0);
  const usdLedger = byCurrency.find((r) => r.currency === "USD")?.minor ?? 0;

  const groups: Position[][] = [];
  for (const p of principals) groups.push(await positionsFor(p));
  const providerPositions = aggregatePositions(groups);

  const buffer = liquidityBufferMinor("USD");
  const spendableProvider = providerPositions
    .filter((p) => p.currency === "USD")
    .reduce((n, p) => n + p.availableMinor - p.feesMinor - p.unverifiedMinor, 0);
  const feesRecorded = providerPositions.reduce((n, p) => n + p.feesMinor, 0);

  const findings: UnifiedFinding[] = [];
  const add = (code: string, severity: UnifiedFinding["severity"], detail: string, ref: string | null = null) => findings.push({ code, severity, detail, ref });

  // 1. The legacy books against themselves.
  if (balancesMinor !== ledgerSumMinor) {
    add("legacy_ledger_mismatch", "error", `Legacy account balances total ${balancesMinor} minor units, but the ledger rows for this organization total ${ledgerSumMinor}.`, null);
  }
  if (balancesMinor !== usdLedger) {
    add("legacy_usd_ledger_mismatch", "error", `Legacy USD account balances total ${balancesMinor}, but the USD ledger rows total ${usdLedger}.`, null);
  }
  for (const c of byCurrency) {
    if (c.currency !== "USD" && c.minor !== 0) {
      add("legacy_non_usd_ledger", "warning", `The legacy ledger holds ${c.minor} minor units in ${c.currency}; legacy accounts have no currency column, so this is not bridged automatically.`, c.currency);
    }
  }

  // 2. The asset journal against itself.
  for (const f of journalRec.findings) {
    add(`asset_journal_${f.code}`, "error", f.detail, f.ref);
  }

  // 3. The bridge preview: legacy USD against the asset journal.
  for (const row of bridge.rows) {
    if (row.status === "investigate") {
      add("legacy_bridge_investigate", "error", `Agent ${row.agent}: ${row.note}`, row.agent);
    } else if (row.status === "bridged_changed") {
      add("legacy_bridged_balance_changed", "error", `Agent ${row.agent}: ${row.note}`, row.agent);
    } else if (row.status === "opening_needed") {
      const asset = BigInt(row.assetAtomic);
      const legacy = BigInt(row.legacyAtomic);
      if (asset === 0n && legacy > 0n) {
        add("legacy_bridge_not_posted", "warning", `Agent ${row.agent} has a legacy USD balance of ${legacy} that is not in the asset journal yet (opening ref ${row.openingRef}). Nothing was posted.`, row.agent);
      } else if (legacy === 0n && asset > 0n) {
        add("legacy_asset_unbacked", "error", `Agent ${row.agent} has ${asset} in the asset journal with no matching legacy USD balance. Investigate before any bridge.`, row.agent);
      } else {
        add("legacy_asset_mismatch", "error", `Agent ${row.agent}: the legacy USD balance is ${legacy} and the asset journal holds ${asset} for the mapped owner (difference ${row.deltaAtomic}).`, row.agent);
      }
    }
  }

  // 3b. Verify every bridge record against its opening journal entry. A bridge row without a matching,
  // non-reversed entry is not a bridge.
  const recordList = bridgeRows.map(bridgeRecordOf);
  for (const f of await bridgeEntryFindings(orgId, recordList, db)) add(f.code, "error", f.detail, f.agent);

  // A bridge record without a legacy account is still verified above; report it so it is not invisible.
  const legacyAgentsNow = new Set(acctRows.map((a) => a.agent));
  for (const b of bridgeRows) {
    if (!legacyAgentsNow.has(b.agent)) {
      add("legacy_bridge_orphaned", "warning", `Bridge record for agent ${b.agent} has no legacy account in this organization. Its asset-journal balance is still counted once from the journal.`, b.agent);
    }
  }

  // 3c. Concordium payments: finalized payments must have a settlement journal entry; reversed ones a reversal.
  const ccpRows = await db.select().from(concordiumPayments).where(eq(concordiumPayments.orgId, orgId));
  const finalizedWithoutEntry = ccpRows.filter((p) => p.status === "FINALIZED" && !p.settlementEntryId);
  for (const p of finalizedWithoutEntry) add("concordium_finalized_no_journal", "error", `Concordium payment ${p.id} is finalized but has no settlement journal entry.`, p.id);
  const inDoubt = ccpRows.filter((p) => p.status === "IN_DOUBT");
  if (inDoubt.length) add("concordium_in_doubt", "warning", `${inDoubt.length} Concordium payment(s) are in doubt and need recovery.`, null);
  const failed = ccpRows.filter((p) => p.status === "FAILED");
  if (failed.length) add("concordium_failed", "info", `${failed.length} Concordium payment(s) failed or were reversed.`, null);

  // 4. Provider positions: negative, unverified, fees and pending are reported, never hidden.
  for (const p of providerPositions) {
    if (p.availableMinor < 0) add("provider_position_negative", "error", `${p.rail} ${p.currency} available position is ${p.availableMinor}: more left the provider account than arrived.`, p.rail);
    if (p.pendingMinor < 0) add("provider_pending_negative", "error", `${p.rail} ${p.currency} pending position is ${p.pendingMinor}.`, p.rail);
    if (p.unverifiedMinor > 0) add("provider_position_unverified", "warning", `${p.rail} ${p.currency} has ${p.unverifiedMinor} available minor units without the provider account identity; they are not spendable.`, p.rail);
    if (p.feesMinor > 0) add("provider_fees_recorded", "warning", `${p.rail} ${p.currency} has ${p.feesMinor} minor units recorded as provider fees. They are excluded from spendable liquidity.`, p.rail);
    if (p.pendingMinor > 0) add("provider_pending", "info", `${p.rail} ${p.currency} has ${p.pendingMinor} minor units still pending at the provider.`, p.rail);
  }

  // 4b. One count per owner. A bridged legacy account is counted from the asset journal, never from legacy.
  // An unbridged legacy agent that happens to have an asset-journal balance is counted from legacy only until
  // it is bridged (the mismatch is already a finding above). Other asset-journal USD owners are included once.
  const legacyAgents = legacyAgentsNow;
  const bridgedAgents = new Set(bridgeRows.map((b) => b.agent));
  const legacyCountedAgents: string[] = [];
  const invalidLegacyAgents: string[] = [];
  let legacyCountedMinor = 0n;
  for (const a of acctRows) {
    if (bridgedAgents.has(a.agent)) continue;
    legacyCountedAgents.push(a.agent);
    // A negative or non-integer legacy balance is invalid: report it, but never let it reduce the total
    // liability and hide a provider-liquidity shortfall.
    if (!Number.isSafeInteger(a.balanceMinor) || a.balanceMinor < 0) {
      invalidLegacyAgents.push(a.agent);
      continue;
    }
    legacyCountedMinor += BigInt(a.balanceMinor);
  }
  const usdRows = assetBalances.filter((b) => b.assetId === LEGACY_USD_ASSET_ID);
  const totalOf = (b: AssetBalanceView) => BigInt(b.availableAtomic) + BigInt(b.reservedAtomic) + BigInt(b.pendingAtomic) + BigInt(b.frozenAtomic);
  let bridgedCountedAtomic = 0n;
  let assetJournalCountedAtomic = 0n;
  for (const b of usdRows) {
    const total = totalOf(b);
    if (b.ownerKind === "agent" && bridgedAgents.has(b.ownerId)) bridgedCountedAtomic += total;
    if (b.ownerKind === "agent" && legacyAgents.has(b.ownerId) && !bridgedAgents.has(b.ownerId)) continue;
    assetJournalCountedAtomic += total;
  }
  const authoritativeUsdAtomic = legacyCountedMinor + assetJournalCountedAtomic;
  const naiveBothBooksAtomic = BigInt(balancesMinor) + usdRows.reduce((n, b) => n + totalOf(b), 0n);
  const overlap = legacyCountedAgents.filter((a) => bridgedAgents.has(a));
  if (overlap.length) {
    add("bridge_double_count", "error", `Legacy agents counted in both books: ${overlap.join(", ")}.`, null);
  }
  const doubleCount: DoubleCountProof = {
    rule: "Count a bridged legacy account from the asset journal only, and an unbridged legacy account from the legacy balance only. Never add the legacy balance of a bridged account to its asset-journal balance.",
    bridgedAgents: [...bridgedAgents].sort(),
    legacyCountedAgents: [...legacyCountedAgents].sort(),
    legacyCountedMinor: legacyCountedMinor.toString(),
    bridgedCountedAtomic: bridgedCountedAtomic.toString(),
    assetJournalCountedAtomic: assetJournalCountedAtomic.toString(),
    authoritativeUsdAtomic: authoritativeUsdAtomic.toString(),
    naiveBothBooksAtomic: naiveBothBooksAtomic.toString(),
    invalidLegacyAgents: [...invalidLegacyAgents].sort(),
    doubleCounted: overlap.length > 0,
  };

  // 5. Coverage: what the gateway owes in USD (one count per owner) against USD positions attributed to this
  // organization. The configured minimum buffer is reported but is a provider-account rule; it is applied
  // before a payout, not subtracted from an organization's slice here.
  if (authoritativeUsdAtomic > BigInt(spendableProvider)) {
    add("provider_liquidity_shortfall", "error", `Internal USD liabilities are ${authoritativeUsdAtomic} atomic units, but USD provider positions attributed to this organization provide ${spendableProvider} spendable minor units.`, null);
  }

  return {
    scope: "organization", readOnly: true, generatedAt: now.toISOString(),
    books: {
      legacyInternal: {
        accounts: acctRows.length, balancesMinor, ledgerSumMinor, byCurrency,
        note: "Internal liabilities from the legacy PayPal/USD books. These are not provider liquidity.",
      },
      providerPositions,
      assetJournal: {
        balances: assetBalances, reconciliation: journalRec,
        note: "Asset-specific double-entry balances. The journal is authoritative for conversions and asset accounts, not yet for legacy PayPal/USD flows.",
      },
    },
    bridge,
    bridgeRecords: bridgeRows.map(bridgeRecordOf),
    doubleCount,
    liquidity: {
      bufferMinor: buffer, internalBalanceMinor: balancesMinor, spendableProviderMinor: spendableProvider,
      authoritativeUsdAtomic: authoritativeUsdAtomic.toString(),
      note: "The minimum buffer is an explicit operator setting applied to provider-account payouts; no rate is inferred. Coverage above compares the one-count USD liability (doubleCount.authoritativeUsdAtomic) with this organization's attributed provider positions.",
    },
    fees: {
      recordedMinor: feesRecorded,
      note: "Only fees already recorded from provider statements are shown. Unrecorded future fees are unknown and no fee rate is guessed.",
    },
    fundingProvenance,
    findings, ok: findings.every((f) => f.severity !== "error"),
  };
}

/**
 * Deployment-level view for the operator credential. Spans every organization and is therefore never returned
 * to an organization session without the operator bearer secret. It reports legacy totals and deployment-level
 * provider positions; the asset journal is reconciled per organization by `unifiedReconciliation`.
 */
export async function deploymentReconciliation(): Promise<{
  scope: "deployment";
  readOnly: true;
  generatedAt: string;
  legacy: LegacyInternalView;
  providerPositions: Position[];
  liquidity: { bufferMinor: number; internalBalanceMinor: number; spendableProviderMinor: number; shortfallMinor: number };
  fees: { recordedMinor: number };
  findings: UnifiedFinding[];
  ok: boolean;
  note: string;
}> {
  const db = getDb();
  const [acctRows, positions] = await Promise.all([
    db.select({ balanceMinor: accounts.balanceMinor }).from(accounts),
    positionsFor(null),
  ]);
  const balancesMinor = acctRows.reduce((n, a) => n + a.balanceMinor, 0);
  const buffer = liquidityBufferMinor("USD");
  const spendable = positions.filter((p) => p.currency === "USD").reduce((n, p) => n + p.availableMinor - p.feesMinor - p.unverifiedMinor, 0) - buffer;
  const findings: UnifiedFinding[] = [];
  for (const p of positions) {
    if (p.availableMinor < 0) findings.push({ code: "provider_position_negative", severity: "error", detail: `${p.rail} ${p.currency} available position is ${p.availableMinor}.`, ref: p.rail });
    if (p.unverifiedMinor > 0) findings.push({ code: "provider_position_unverified", severity: "warning", detail: `${p.rail} ${p.currency} has ${p.unverifiedMinor} unverified minor units.`, ref: p.rail });
  }
  if (balancesMinor > spendable) {
    findings.push({ code: "deployment_liquidity_shortfall", severity: "error", detail: `Internal balances total ${balancesMinor} USD minor units; deployment USD positions provide ${spendable} spendable after the configured buffer of ${buffer}.`, ref: null });
  }
  return {
    scope: "deployment", readOnly: true, generatedAt: new Date().toISOString(),
    legacy: { accounts: acctRows.length, balancesMinor, ledgerSumMinor: 0, byCurrency: [], note: "Deployment-wide legacy account balances. Ledger totals are checked per organization." },
    providerPositions: positions,
    liquidity: { bufferMinor: buffer, internalBalanceMinor: balancesMinor, spendableProviderMinor: spendable, shortfallMinor: Math.max(0, balancesMinor - spendable) },
    fees: { recordedMinor: positions.reduce((n, p) => n + p.feesMinor, 0) },
    findings, ok: findings.every((f) => f.severity !== "error"),
    note: "Deployment-level report: spans every organization and requires the operator credential. Asset-journal reconciliation is per organization.",
  };
}
