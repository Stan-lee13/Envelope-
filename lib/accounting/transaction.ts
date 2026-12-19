/**
 * Common transaction identity: one stable reference per financial operation across the layers that record it.
 *
 * A payment or conversion is represented in several places: the signed authority chain, the provider or network,
 * the accounting journal, the gateway's receipt and the proof graph. This module builds one deterministic identity
 * from those references so a person or an auditor can follow the same operation without guessing which id in one
 * system corresponds to which id in another. It moves no money and writes no rows; the identity is computed from
 * records that already exist.
 *
 * Requirements: an id is deterministic from the operation id (never random), a missing link is null or empty
 * (never invented), and the public projection removes provider references and internal journal ids.
 */
import type { ConcordiumPayment, ConversionRow, Root, Spend } from "../db/schema";

export const TRANSACTION_ID_VERSION = "envelope-transaction/1" as const;

export type TransactionProviderRef = { kind: string; id: string };
export type TransactionIdentity = {
  v: typeof TRANSACTION_ID_VERSION;
  /** Deterministic: `payment:<spendId>` or `conversion:<conversionId>`. */
  id: string;
  kind: "payment" | "conversion" | "concordium";
  orgId: string | null;
  authority: {
    rootId: string | null;
    spendId: string | null;
    chainIds: string[];
    /** Present when a person authorized the operation through a session; null for signed-agent payments. */
    authorizedBy: string | null;
  };
  owner: { kind: "agent" | "organization" | null; id: string | null };
  provider: { rail: string | null; externalRefs: TransactionProviderRef[] };
  accounting: { journalEntryIds: number[] };
  receipt: { version: string | null; gateway: string | null; signed: boolean };
  /** The signed-evidence path for this operation, when one exists. */
  proofPath: string | null;
};

function receiptMeta(r: unknown): { version: string | null; gateway: string | null; signed: boolean } {
  if (!r || typeof r !== "object") return { version: null, gateway: null, signed: false };
  const x = r as { v?: unknown; gateway?: unknown; sig?: unknown };
  return {
    version: typeof x.v === "string" ? x.v : null,
    gateway: typeof x.gateway === "string" ? x.gateway : null,
    signed: typeof x.sig === "string" && x.sig.length > 0,
  };
}

export function paymentTransactionIdentity(a: { root: Pick<Root, "id" | "orgId">; spend: Pick<Spend,
  "id" | "orgId" | "leafId" | "chainIds" | "railProvider" | "captureId" | "payoutBatchId" | "payoutItemId" | "payoutTransactionId" | "refundId" | "receipt"
>; journalEntryIds?: number[] }): TransactionIdentity {
  const { root, spend, journalEntryIds } = a;
  const externalRefs: TransactionProviderRef[] = [];
  if (spend.captureId) externalRefs.push({ kind: "capture", id: spend.captureId });
  if (spend.payoutBatchId) externalRefs.push({ kind: "payout", id: spend.payoutBatchId });
  if (spend.payoutItemId) externalRefs.push({ kind: "payout_item", id: spend.payoutItemId });
  if (spend.payoutTransactionId) externalRefs.push({ kind: "payout_transaction", id: spend.payoutTransactionId });
  if (spend.refundId) externalRefs.push({ kind: "refund", id: spend.refundId });
  return {
    v: TRANSACTION_ID_VERSION,
    id: `payment:${spend.id}`,
    kind: "payment",
    orgId: spend.orgId ?? root.orgId ?? null,
    authority: { rootId: root.id, spendId: spend.id, chainIds: [...spend.chainIds], authorizedBy: null },
    owner: { kind: "agent", id: spend.leafId },
    provider: { rail: spend.railProvider, externalRefs },
    // Mirrored legacy USD rows name their asset-journal entry; an unbridged or non-USD payment has none.
    accounting: { journalEntryIds: journalEntryIds ?? [] },
    receipt: receiptMeta(spend.receipt),
    proofPath: `/api/proof/${encodeURIComponent(root.id)}/${encodeURIComponent(spend.id)}`,
  };
}

export function conversionTransactionIdentity(c: Pick<ConversionRow,
  "id" | "orgId" | "provider" | "providerRef" | "authorizedBy" | "ownerKind" | "ownerId" | "reserveEntryId" | "releaseEntryId" | "settlementEntryId" | "reversalEntryId" | "receipt"
>): TransactionIdentity {
  const journalEntryIds: number[] = [];
  for (const id of [c.reserveEntryId, c.releaseEntryId, c.settlementEntryId, c.reversalEntryId]) {
    if (typeof id === "number" && !journalEntryIds.includes(id)) journalEntryIds.push(id);
  }
  const externalRefs: TransactionProviderRef[] = c.providerRef ? [{ kind: "conversion", id: c.providerRef }] : [];
  return {
    v: TRANSACTION_ID_VERSION,
    id: `conversion:${c.id}`,
    kind: "conversion",
    orgId: c.orgId,
    authority: { rootId: null, spendId: null, chainIds: [], authorizedBy: c.authorizedBy ?? null },
    owner: { kind: (c.ownerKind as "agent" | "organization" | null) ?? null, id: c.ownerId ?? null },
    provider: { rail: c.provider, externalRefs },
    accounting: { journalEntryIds },
    receipt: receiptMeta(c.receipt),
    proofPath: `/api/proof/conversion/${encodeURIComponent(c.id)}`,
  };
}

/** What an unauthenticated or cross-organization caller may see: references and authority ids, no provider or internal accounting ids. */
export function concordiumTransactionIdentity(p: Pick<ConcordiumPayment,
  "id" | "orgId" | "rootId" | "leafId" | "chainIds" | "network" | "assetId" | "transactionHash" | "settlementEntryId" | "receipt" | "recipient" | "direction"
>): TransactionIdentity {
  const externalRefs: TransactionProviderRef[] = [];
  if (p.transactionHash) externalRefs.push({ kind: "transaction", id: p.transactionHash });
  const journalEntryIds: number[] = [];
  if (typeof p.settlementEntryId === "number") journalEntryIds.push(p.settlementEntryId);
  return {
    v: TRANSACTION_ID_VERSION,
    id: `concordium:${p.id}`,
    kind: "concordium",
    orgId: p.orgId ?? null,
    authority: { rootId: p.rootId ?? null, spendId: null, chainIds: [...(p.chainIds ?? [])], authorizedBy: null },
    owner: { kind: p.direction === "buyer" ? "agent" : null, id: p.leafId ?? null },
    provider: { rail: p.network, externalRefs },
    accounting: { journalEntryIds },
    receipt: receiptMeta(p.receipt),
    proofPath: `/api/proof/concordium/${encodeURIComponent(p.id)}`,
  };
}

export function publicTransactionIdentity(tx: TransactionIdentity): TransactionIdentity {
  return {
    v: tx.v,
    id: tx.id,
    kind: tx.kind,
    orgId: null,
    authority: { rootId: tx.authority.rootId, spendId: tx.authority.spendId, chainIds: [...tx.authority.chainIds], authorizedBy: null },
    owner: { kind: tx.owner.kind, id: tx.kind === "payment" ? tx.owner.id : null },
    provider: { rail: tx.provider.rail, externalRefs: [] },
    accounting: { journalEntryIds: [] },
    receipt: { version: tx.receipt.version, gateway: tx.receipt.gateway, signed: tx.receipt.signed },
    proofPath: tx.proofPath,
  };
}
