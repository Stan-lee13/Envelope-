/**
 * Read-only compatibility layer between the legacy PayPal/USD books and the multi-asset journal (Stage 2).
 *
 * Three books now answer different questions and none of them replaces the others:
 *
 *   • legacy internal (`accounts.balance_minor`, `ledger`) — what the gateway owes an agent today;
 *   • provider positions (`position_entries`) — what actually arrived at or left a provider account;
 *   • asset journal (`ledger_accounts`, `journal_entries`, `asset_balances`) — asset-specific double entry.
 *
 * This module compares them side by side and never merges, nets or rewrites them. It also computes the
 * canonical mapping and the opening entries that a later, controlled bridge would use. It posts nothing:
 * there is no code here that writes a journal entry or moves money. That is deliberate. A bridge must first
 * be reviewed against real data and prove that no transaction is counted in both systems.
 *
 * Canonical mapping used for the legacy USD bridge:
 *   legacy account `agent` (USD minor units) → asset owner { ownerKind: "agent", ownerId: agent }, asset `fiat:USD`.
 * USD has 2 decimals, so one minor unit is one atomic unit. No conversion or rounding is applied.
 */
import { asc, eq, sql } from "drizzle-orm";
import { getDb } from "../db";
import { accounts, roots } from "../db/schema";
import { assetBalancesFor, reconcileAssetJournal, type AssetBalanceView, type JournalReconciliation } from "./journal";
import { liquidityBufferMinor } from "./liquidity";
import { positionsFor, type Position } from "./positions";

export const LEGACY_USD_ASSET_ID = "fiat:USD" as const;

export type LegacyBridgeAccount = { agent: string; orgId?: string | null; balanceMinor: number };
export type BridgeAssetBalance = Pick<AssetBalanceView, "ownerKind" | "ownerId" | "assetId" | "availableAtomic" | "reservedAtomic" | "pendingAtomic" | "frozenAtomic">;

export type LegacyBridgeRow = {
  agent: string;
  legacyMinor: number;
  /** The legacy amount expressed in atomic units of fiat:USD (1 minor unit = 1 atomic unit). */
  legacyAtomic: string;
  mappedAssetId: typeof LEGACY_USD_ASSET_ID;
  owner: { ownerKind: "agent"; ownerId: string };
  /** Deterministic opening reference a future controlled bridge would use. Not posted here. */
  openingRef: string;
  assetAtomic: string;
  deltaAtomic: string;
  needsOpening: boolean;
  status: "matched" | "opening_needed" | "investigate";
  note: string;
};

export type LegacyBridgePlan = {
  assetId: typeof LEGACY_USD_ASSET_ID;
  rows: LegacyBridgeRow[];
  totals: { legacyMinor: number; assetAtomic: string; deltaAtomic: string };
  /** True when at least one row has a non-zero difference. Nothing is written by this module. */
  needsOpening: boolean;
  write: "none";
  note: string;
};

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
export function planLegacyUsdBridge(a: { accounts: LegacyBridgeAccount[]; assetBalances: BridgeAssetBalance[]; assetId?: string }): LegacyBridgePlan {
  const assetId = (a.assetId ?? LEGACY_USD_ASSET_ID) as typeof LEGACY_USD_ASSET_ID;
  const rows: LegacyBridgeRow[] = [];
  let totalLegacy = 0n;
  let totalAsset = 0n;
  for (const acct of [...a.accounts].sort((x, y) => x.agent.localeCompare(y.agent))) {
    const valid = Number.isSafeInteger(acct.balanceMinor) && acct.balanceMinor >= 0;
    const legacyAtomic = valid ? BigInt(acct.balanceMinor) : 0n;
    const asset = assetTotalOf(a.assetBalances, "agent", acct.agent, assetId);
    const delta = legacyAtomic - asset;
    const status: LegacyBridgeRow["status"] = !valid ? "investigate" : delta === 0n ? "matched" : "opening_needed";
    const note = !valid
      ? "The legacy balance is negative or not an integer; it cannot be bridged and must be investigated."
      : delta === 0n
        ? "The asset journal already matches this legacy account for the mapped owner."
        : asset === 0n
          ? "No asset-journal balance exists for the mapped owner yet; a future opening entry would post this amount from the operator funding account. Nothing was posted."
          : delta > 0n
            ? "The asset journal holds less than the legacy account; a future opening entry would post the difference. Nothing was posted."
            : "The asset journal holds more than the legacy account; investigate before any bridge.";
    rows.push({
      agent: acct.agent, legacyMinor: acct.balanceMinor, legacyAtomic: legacyAtomic.toString(), mappedAssetId: assetId,
      owner: { ownerKind: "agent", ownerId: acct.agent }, openingRef: `legacy-usd-opening:${acct.agent}`,
      assetAtomic: asset.toString(), deltaAtomic: delta.toString(), needsOpening: delta !== 0n, status, note,
    });
    totalLegacy += legacyAtomic;
    totalAsset += asset;
  }
  const deltaTotal = totalLegacy - totalAsset;
  return {
    assetId, rows,
    totals: { legacyMinor: Number(totalLegacy), assetAtomic: totalAsset.toString(), deltaAtomic: deltaTotal.toString() },
    needsOpening: rows.some((r) => r.needsOpening), write: "none",
    note: "Read-only preview. The asset journal is not yet the authoritative book for legacy PayPal/USD balances. No entry is posted and no balance is moved by this function.",
  };
}

/** Read the organization's legacy USD accounts and asset-journal balances and return the read-only plan. */
export async function previewLegacyUsdBridge(orgId: string): Promise<LegacyBridgePlan> {
  if (!orgId || !orgId.trim()) throw new Error("A bridge preview needs an organization.");
  const accts = await getDb().select({ agent: accounts.agent, orgId: accounts.orgId, balanceMinor: accounts.balanceMinor })
    .from(accounts).where(eq(accounts.orgId, orgId)).orderBy(asc(accounts.agent));
  const balances = await assetBalancesFor(orgId, { assetId: LEGACY_USD_ASSET_ID });
  return planLegacyUsdBridge({ accounts: accts, assetBalances: balances });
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
  liquidity: {
    bufferMinor: number;
    internalBalanceMinor: number;
    spendableProviderMinor: number;
    note: string;
  };
  fees: { recordedMinor: number; note: string };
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

  const [acctRows, principals, journalRec, assetBalances, bridge] = await Promise.all([
    db.select({ agent: accounts.agent, balanceMinor: accounts.balanceMinor }).from(accounts).where(eq(accounts.orgId, orgId)),
    principalsOfOrganization(orgId),
    reconcileAssetJournal(orgId),
    assetBalancesFor(orgId),
    previewLegacyUsdBridge(orgId),
  ]);

  // One aggregate query for the organization's ledger, grouped by currency.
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

  // 3. The bridge preview: legacy USD against the asset journal. Expected until the bridge is posted.
  for (const row of bridge.rows) {
    if (row.status === "investigate") {
      add("legacy_bridge_investigate", "error", `Agent ${row.agent}: ${row.note}`, row.agent);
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

  // 4. Provider positions: negative, unverified, fees and pending are reported, never hidden.
  for (const p of providerPositions) {
    if (p.availableMinor < 0) add("provider_position_negative", "error", `${p.rail} ${p.currency} available position is ${p.availableMinor}: more left the provider account than arrived.`, p.rail);
    if (p.pendingMinor < 0) add("provider_pending_negative", "error", `${p.rail} ${p.currency} pending position is ${p.pendingMinor}.`, p.rail);
    if (p.unverifiedMinor > 0) add("provider_position_unverified", "warning", `${p.rail} ${p.currency} has ${p.unverifiedMinor} available minor units without the provider account identity; they are not spendable.`, p.rail);
    if (p.feesMinor > 0) add("provider_fees_recorded", "warning", `${p.rail} ${p.currency} has ${p.feesMinor} minor units recorded as provider fees. They are excluded from spendable liquidity.`, p.rail);
    if (p.pendingMinor > 0) add("provider_pending", "info", `${p.rail} ${p.currency} has ${p.pendingMinor} minor units still pending at the provider.`, p.rail);
  }

  // 5. Coverage: what the gateway owes in USD against USD positions attributed to this organization.
  // The configured minimum buffer is reported but is a provider-account rule; it is applied before a payout,
  // not subtracted from an organization's slice here.
  if (balancesMinor > spendableProvider) {
    add("provider_liquidity_shortfall", "error", `Internal USD balances are ${balancesMinor} minor units, but USD provider positions attributed to this organization provide ${spendableProvider} spendable minor units.`, null);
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
    liquidity: {
      bufferMinor: buffer, internalBalanceMinor: balancesMinor, spendableProviderMinor: spendableProvider,
      note: "The minimum buffer is an explicit operator setting applied to provider-account payouts; no rate is inferred. Coverage above compares internal USD balances with this organization's attributed provider positions.",
    },
    fees: {
      recordedMinor: feesRecorded,
      note: "Only fees already recorded from provider statements are shown. Unrecorded future fees are unknown and no fee rate is guessed.",
    },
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
