/**
 * Stage 3 vertical loop: mirror new legacy USD agent balance movements into the asset journal.
 *
 * A bridged legacy account (`legacy_usd_bridge` row exists) is counted from the asset journal only. When a
 * live PayPal/USD flow changes that account's legacy balance, the same database transaction posts one balanced
 * `fiat:USD` journal entry under the deterministic reference `legacy-usd-mirror:<legacy ledger row id>` with
 * metadata `{ mirror: "legacy-usd-mirror-v1", agent, ledgerId, legacyKind, legacyRef, rail, deltaMinor }`.
 * One legacy minor unit of USD is one atomic unit (USD has 2 decimals), so no rounding is applied.
 *
 * Unbridged accounts are not mirrored: their balance will be lifted once by the controlled opening bridge.
 * Other currencies are not mirrored by this USD bridge. Both cases are no-ops, never an error.
 *
 * Idempotency: the legacy ledger row id is unique, and `postJournalEntry` is unique per (org, kind, ref) with
 * a fingerprint check. A retry that does not insert a new legacy ledger row does not call this helper; a retry
 * that does call it for the same row returns the same journal entry.
 */
import { and, eq } from "drizzle-orm";
import { getDb } from "../db";
import { legacyUsdBridge, type JournalKind } from "../db/schema";
import { ensureLedgerAccount, postJournalEntry, provisionAssetAccount } from "./journal";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

export const LEGACY_MIRROR_METADATA = "legacy-usd-mirror-v1" as const;
export const LEGACY_MIRROR_ASSET_ID = "fiat:USD" as const;

export type LegacyLedgerMovement = {
  id: number;
  orgId: string | null;
  agent: string;
  rail: string | null;
  currency: string;
  kind: string;
  ref: string;
  deltaMinor: number;
};

const MIRROR_KIND: Record<string, JournalKind> = {
  income: "funding",
  transfer_in: "transfer",
  transfer_out: "transfer",
  payout: "payout",
  withdrawal: "payout",
  refund: "payout",
  refund_reversal: "funding",
  reversal: "funding",
  fee: "fee",
};

export const legacyMirrorRef = (ledgerId: number): string => `legacy-usd-mirror:${ledgerId}`;

export type LegacyMirrorResult = { mirrored: false; reason: "not_usd" | "invalid_amount" | "not_bridged" | "no_org" } | { mirrored: true; entryId: number; duplicate: boolean };

/** Mirror one legacy USD ledger row for a bridged agent inside the caller's transaction. */
export async function mirrorLegacyUsdLedgerEntry(tx: Tx, row: LegacyLedgerMovement): Promise<LegacyMirrorResult> {
  if (!row.orgId) return { mirrored: false, reason: "no_org" };
  if (row.currency !== "USD") return { mirrored: false, reason: "not_usd" };
  if (!Number.isSafeInteger(row.deltaMinor) || row.deltaMinor === 0) return { mirrored: false, reason: "invalid_amount" };

  const bridge = await tx.query.legacyUsdBridge.findFirst({
    where: and(eq(legacyUsdBridge.orgId, row.orgId), eq(legacyUsdBridge.agent, row.agent)),
  });
  if (!bridge) return { mirrored: false, reason: "not_bridged" };

  const amount = BigInt(row.deltaMinor);
  const abs = amount < 0n ? -amount : amount;
  const assetId = LEGACY_MIRROR_ASSET_ID;
  const owner = await provisionAssetAccount({ orgId: row.orgId, ownerKind: "agent", ownerId: row.agent, assetId }, tx);
  const rail = row.rail && row.rail.trim() ? row.rail.trim().slice(0, 60) : "operator";
  const counterpart = await ensureLedgerAccount({
    orgId: row.orgId, code: `asset:provider:${rail}:${assetId}`, name: `${rail} ${assetId} holdings`, type: "asset", assetId,
  }, tx);

  const postings = amount > 0n
    ? [
        { accountId: counterpart.id, assetId, atomic: abs, memo: `legacy ${row.kind} source` },
        { accountId: owner.accounts.available, assetId, atomic: -abs, memo: `legacy ${row.kind} to agent` },
      ]
    : [
        { accountId: owner.accounts.available, assetId, atomic: abs, memo: `legacy ${row.kind} from agent` },
        { accountId: counterpart.id, assetId, atomic: -abs, memo: `legacy ${row.kind} destination` },
      ];
  const posted = await postJournalEntry({
    orgId: row.orgId,
    kind: MIRROR_KIND[row.kind] ?? "adjustment",
    ref: legacyMirrorRef(row.id),
    description: `Mirror legacy ${row.kind} ${row.ref}`.slice(0, 200),
    postings,
    metadata: {
      mirror: LEGACY_MIRROR_METADATA, agent: row.agent, ledgerId: row.id, legacyKind: row.kind,
      legacyRef: row.ref, rail, deltaMinor: row.deltaMinor, currency: "USD",
    },
  }, tx);
  return { mirrored: true, entryId: posted.entry.id, duplicate: posted.duplicate };
}
