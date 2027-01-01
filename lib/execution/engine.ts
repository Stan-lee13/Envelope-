/**
 * The execution engine: the provider-neutral boundary between signed authority and an external
 * action.
 *
 *   submitIntent: verify the signed intent, check revoked ancestors and every ancestor's remaining
 *                 budget under a per-root advisory lock, reserve the maximum, issue a short-lived
 *                 single-use permit. A repeated request returns the first result and reserves nothing.
 *   executePermit: verify the permit, claim it exactly once, call one named adapter, record its
 *                 evidence, and reconcile the reserved maximum against the actual cost. A timeout or
 *                 an invalid result leaves the reservation held as IN_DOUBT, never released.
 *   reconcile:    ask the adapter again about an in-doubt attempt. Confirmed execution settles the
 *                 actual cost; confirmed non-execution releases the reservation; no answer leaves it held.
 *
 * Amounts are exact decimal integers (numeric(38,0) in PostgreSQL, bigint here). No provider is
 * named: an adapter is chosen by its declared capability. The local adapter is a simulation.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb, type DB } from "../db";
import {
  executionAttempts, executionAuthorities, executionIntents,
  type ExecutionAttemptRow, type ExecutionAuthorityRow, type ExecutionIntentRow, type ExecutionIntentState,
} from "../db/schema";
import * as E from "../envelope/core";
import { gatewayKey } from "../gateway/service";
import { orgForPrincipal } from "../identity/tenant";
import { UserFacingError } from "../errors";
import { audit } from "../services/audit";
import { adapterForCapability, resolveExecutionAdapter } from "./adapters";
import { verifyAuthorityChain } from "./authority";
import { verifyIntent } from "./intent";
import {
  EXECUTION_RECEIPT_VERSION, PERMIT_TTL_MS, PERMIT_VERSION, authorityHash, parseUnits, permitHashOf,
  policyVersionOf, resourceLabel, sameResource, signPermit, units, verifyExecutionReceipt,
  verifyPermitSignature, type AuthorityChain, type ExecutionEvidence, type ExecutionReceipt,
  type ExecutionState, type ExecutionViolation, type SignedIntent, type SignedPermit,
} from "./types";
import type { ExecutionAdapter } from "./adapter";

type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
const db = () => getDb();
const lockRoot = (tx: Tx, rootId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`execution-root|${rootId}`}, 0))`);

async function trail(root: { id: string; principal: string }, actor: "principal" | "agent" | "gateway" | "user", action: string, outcome: "OK" | "REJECTED" | "FAILED" | "PENDING" | "INFO", ref: string | null, detail: Record<string, unknown> = {}, orgId?: string | null) {
  try {
    await audit(db(), { scopeId: root.principal, subjectId: root.id, actor, action, ref, outcome, detail, orgId });
  } catch (e) {
    // An audit chain failure must never turn a financial decision into a crash; it is logged for the operator.
    console.error("[envelope] execution audit failed", e);
  }
}

// ---------------------------------------------------------------------------
// Authorities
// ---------------------------------------------------------------------------

/** Register a root execution authority signed by its human principal. Idempotent for the same signed root. */
export async function registerAuthority(chain: AuthorityChain, opts: { orgId?: string | null; now?: Date } = {}): Promise<ExecutionAuthorityRow> {
  const now = opts.now ?? new Date();
  const v = await verifyAuthorityChain(chain, now);
  if (!v.ok) throw new UserFacingError(`This authority does not verify: ${v.violations.map((x) => x.detail).join("; ")}`, 422);
  if (!Array.isArray(chain) || chain.length !== 1) throw new UserFacingError("Register the root block only.", 422);
  const b = chain[0]!.body;
  const hash = await authorityHash(chain[0]!);
  const mapped = await orgForPrincipal(b.issuer);
  if (mapped && opts.orgId && mapped !== opts.orgId) throw new UserFacingError("This authority's key belongs to a different organization.", 403);
  const orgId = mapped ?? opts.orgId ?? null;
  const existing = await db().query.executionAuthorities.findFirst({ where: eq(executionAuthorities.id, b.id) });
  if (existing) {
    if (existing.hash !== hash) throw new UserFacingError("A different authority with that id is already registered.", 409);
    return existing;
  }
  const [row] = await db().insert(executionAuthorities).values({
    id: b.id, rootId: b.id, orgId, parentId: null, depth: 0, hash,
    holder: b.holder, holderLabel: b.holderLabel, caps: b.caps, raw: chain[0]!,
  }).returning();
  await trail({ id: b.id, principal: b.issuer }, "principal", "execution.authority.sealed", "OK", b.id, {
    holder: b.holderLabel, resource: resourceLabel(b.caps.resource), limit: b.caps.limit, perAction: b.caps.perAction,
    actions: b.caps.actions, notAfter: b.caps.notAfter, splits: b.caps.splits,
  }, orgId);
  return row!;
}

/** Register or refresh every block of a chain for a root that is already registered. */
export async function announceAuthority(chain: AuthorityChain, now = new Date()): Promise<{ ids: string[] }> {
  const v = await verifyAuthorityChain(chain, now);
  if (!v.ok) throw new UserFacingError(`This authority does not verify: ${v.violations.map((x) => x.detail).join("; ")}`, 422);
  const rootId = chain[0]!.body.id;
  const rootRow = await db().query.executionAuthorities.findFirst({ where: eq(executionAuthorities.id, rootId) });
  if (!rootRow) throw new UserFacingError("This authority's root was never registered.", 404);
  const rootHash = await authorityHash(chain[0]!);
  if (rootRow.hash !== rootHash) throw new UserFacingError("The presented root does not match the registered authority.", 409);
  await db().transaction(async (tx) => { await ensureBlocks(tx, chain, rootRow); });
  return { ids: v.ids };
}

async function ensureBlocks(tx: Tx, chain: AuthorityChain, rootRow: ExecutionAuthorityRow): Promise<void> {
  const rows = await tx.select().from(executionAuthorities).where(inArray(executionAuthorities.id, chain.map((b) => b.body.id)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (let i = 0; i < chain.length; i++) {
    const block = chain[i]!;
    const hash = await authorityHash(block);
    const seen = byId.get(block.body.id);
    if (seen) {
      if (seen.hash !== hash) throw new UserFacingError(`A different block with id ${block.body.id} is already registered.`, 409);
      continue;
    }
    if (i === 0) throw new UserFacingError("The root authority is not registered.", 409);
    await tx.insert(executionAuthorities).values({
      id: block.body.id, rootId: rootRow.id, orgId: rootRow.orgId, parentId: chain[i - 1]!.body.id,
      depth: i, hash, holder: block.body.holder, holderLabel: block.body.holderLabel, caps: block.body.caps, raw: block,
    });
  }
}

/** Revoke a block and every block below it. Signed by the principal, the block's holder, or the holder that granted it. */
export async function revokeAuthority(signed: E.SignedRevoke, now = new Date()): Promise<{ blockId: string; revoked: number }> {
  if (!(await E.verifyRevokeSignature(signed, now))) throw new UserFacingError("Sign the revocation with the key that holds or granted this authority.", 401);
  const blockId = signed.request.block;
  const by = signed.by;
  const row = await db().query.executionAuthorities.findFirst({ where: eq(executionAuthorities.id, blockId) });
  if (!row) throw new UserFacingError("No such authority block.", 404);
  const rootRow = await db().query.executionAuthorities.findFirst({ where: eq(executionAuthorities.id, row.rootId) });
  const allowed = new Set([row.holder, row.raw.body.issuer, rootRow?.raw.body.issuer].filter(Boolean) as string[]);
  if (!allowed.has(by)) throw new UserFacingError("Only the principal, the holder, or the holder that granted this block can revoke it.", 403);
  const count = await db().transaction(async (tx) => {
    const res = await tx.execute(sql`
      with recursive sub as (
        select id from execution_authorities where id = ${blockId}
        union all
        select c.id from execution_authorities c join sub s on c.parent_id = s.id
      )
      update execution_authorities set revoked_at = ${now.toISOString()}::timestamptz, revoked_by = ${by}
      where id in (select id from sub) and revoked_at is null
      returning id
    `);
    return (res as unknown as Array<{ id: string }>).length;
  });
  if (rootRow) await trail({ id: rootRow.id, principal: rootRow.raw.body.issuer }, "principal", "execution.authority.revoked", "OK", blockId, { by, revoked: count }, rootRow.orgId);
  return { blockId, revoked: count };
}

// ---------------------------------------------------------------------------
// Intents and permits
// ---------------------------------------------------------------------------

export type SubmitResult = {
  status: ExecutionIntentState;
  intent: ExecutionIntentRow;
  attempt: ExecutionAttemptRow | null;
  permit: SignedPermit | null;
  reasons: ExecutionViolation[];
  duplicate: boolean;
};

/** Submit a signed execution intent. Reserves the maximum at every ancestor and issues a single-use permit. */
export async function submitIntent(
  signed: SignedIntent,
  opts: { orgId?: string | null; now?: Date; adapterId?: string } = {},
): Promise<SubmitResult> {
  const now = opts.now ?? new Date();
  const verdict = await verifyIntent(signed, now);
  const chain = Array.isArray(signed?.chain) ? signed.chain : [];
  const rootBlock = chain[0]?.body;
  const leaf = chain[chain.length - 1]?.body;
  const deny = async (reasons: ExecutionViolation[]): Promise<SubmitResult> => ({
    status: "DENIED",
    intent: {
      id: signed?.intent?.intentId ?? "unknown", rootId: rootBlock?.id ?? "unknown", orgId: null, leafId: leaf?.id ?? "unknown",
      chainIds: [], requestHash: verdict.requestHash ?? "", signed, action: String(signed?.intent?.action ?? ""),
      resource: signed?.intent?.resource ?? { kind: "resource", unit: "unknown" }, maxUnits: "0",
      counterparty: signed?.intent?.counterparty ?? { type: "unknown", id: "unknown" }, purpose: String(signed?.intent?.purpose ?? ""),
      scope: null, status: "DENIED", reasons, permitHash: null, adapter: null, createdAt: now,
    } as ExecutionIntentRow,
    attempt: null, permit: null, reasons, duplicate: false,
  });
  if (!rootBlock || !leaf || !verdict.requestHash || !signed?.intent?.intentId) return deny(verdict.violations.length ? verdict.violations : [{ code: "MALFORMED", at: null, detail: "malformed intent" }]);

  const rootRow = await db().query.executionAuthorities.findFirst({ where: eq(executionAuthorities.id, rootBlock.id) });
  if (!rootRow) return deny([{ code: "UNKNOWN_AUTHORITY", at: rootBlock.id, detail: "this authority's root was never registered" }]);
  if (rootRow.raw.body.issuer !== rootBlock.issuer || rootRow.holder !== rootBlock.holder || rootRow.hash !== (await authorityHash(chain[0]!))) {
    return deny([{ code: "WRONG_AUTHORITY", at: rootBlock.id, detail: "the presented root does not match the registered authority" }]);
  }
  const mapped = await orgForPrincipal(rootBlock.issuer);
  if (mapped && opts.orgId && mapped !== opts.orgId) throw new UserFacingError("This authority's key belongs to a different organization.", 403);
  const orgId = mapped ?? opts.orgId ?? rootRow.orgId ?? null;
  const intent = signed.intent;
  const maxUnits = parseUnits(intent.maxCost.amount)!;
  const requestHash = verdict.requestHash;

  const outcome = await db().transaction(async (tx): Promise<{ row: ExecutionIntentRow; attempt: ExecutionAttemptRow | null; fresh: boolean }> => {
    await lockRoot(tx, rootRow.id);
    const seen = await tx.query.executionIntents.findFirst({ where: eq(executionIntents.requestHash, requestHash) });
    if (seen) {
      const attempt = await tx.query.executionAttempts.findFirst({ where: eq(executionAttempts.intentId, seen.id) });
      return { row: seen, attempt: attempt ?? null, fresh: false };
    }
    await ensureBlocks(tx, chain, rootRow);
    const reasons: ExecutionViolation[] = [...verdict.violations];

    const rows = await tx.select().from(executionAuthorities).where(inArray(executionAuthorities.id, chain.map((b) => b.body.id)));
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (let i = 0; i < chain.length; i++) {
      const row = byId.get(chain[i]!.body.id);
      if (!row) continue;
      if (row.revokedAt) {
        reasons.push({
          code: "REVOKED", at: row.id,
          detail: i === chain.length - 1 ? `${row.holderLabel}'s authority was revoked` : `${row.holderLabel}'s authority, above this one, was revoked`,
        });
      } else {
        const left = parseUnits(row.caps.limit)! - parseUnits(row.reservedUnits)! - parseUnits(row.spentUnits)!;
        if (maxUnits > left) {
          reasons.push({
            code: i === chain.length - 1 ? "OVER_AUTHORITY_LIMIT" : "OVER_ANCESTOR_LIMIT", at: row.id,
            detail: `${row.holderLabel} has ${units(left)} ${resourceLabel(row.caps.resource)} left of ${row.caps.limit}`,
          });
        }
      }
    }
    // Approval threshold across the hierarchy: lowered, never raised or removed.
    if (!reasons.some((r) => r.code === "NEEDS_OWNER_APPROVAL")) {
      for (let i = 0; i < chain.length; i++) {
        const caps = chain[i]!.body.caps;
        if (caps.approveOver !== undefined && maxUnits > parseUnits(caps.approveOver)!) {
          reasons.push({ code: "NEEDS_OWNER_APPROVAL", at: chain[i]!.body.id, detail: `${chain[i]!.body.holderLabel}'s authority needs its owner's approval above ${caps.approveOver} ${resourceLabel(caps.resource)}` });
          break;
        }
      }
    }
    // Only an approval pause is a non-denial outcome; anything else is refused.
    const approvalOnly = reasons.length > 0 && reasons.every((r) => r.code === "NEEDS_OWNER_APPROVAL");
    let adapter: ExecutionAdapter | null = null;
    if (reasons.length === 0) {
      adapter = adapterForCapability(intent.requiredCapability, opts.adapterId);
      if (!adapter) reasons.push({ code: "UNSUPPORTED_CAPABILITY", at: leaf.id, detail: `no configured execution adapter supports "${intent.requiredCapability}"` });
      else if (adapter.id !== intent.requiredCapability && !adapter.capabilities.has(intent.requiredCapability)) reasons.push({ code: "UNSUPPORTED_CAPABILITY", at: leaf.id, detail: `adapter ${adapter.id} does not declare "${intent.requiredCapability}"` });
    }
    if (reasons.length > 0) {
      const status: ExecutionIntentState = approvalOnly && reasons.every((r) => r.code === "NEEDS_OWNER_APPROVAL") ? "AWAITING_APPROVAL" : "DENIED";
      const [row] = await tx.insert(executionIntents).values({
        id: intent.intentId, rootId: rootRow.id, orgId, leafId: leaf.id, chainIds: verdict.chain.ids, requestHash,
        signed, action: intent.action, resource: intent.resource, maxUnits: units(maxUnits), counterparty: intent.counterparty,
        purpose: intent.purpose, scope: intent.scope ?? null, status, reasons,
      }).returning();
      return { row: row!, attempt: null, fresh: true };
    }

    // Reserved at every ancestor atomically, under the per-root lock.
    const ids = chain.map((b) => b.body.id);
    await tx.update(executionAuthorities)
      .set({ reservedUnits: sql`${executionAuthorities.reservedUnits} + ${units(maxUnits)}::numeric` })
      .where(inArray(executionAuthorities.id, ids));

    const engineKey = await gatewayKey();
    const rootBody = chain[0]!.body;
    const permitId = E.randomId("pmt");
    const executionRef = E.randomId("exr");
    const expiresAtMs = Math.min(now.getTime() + PERMIT_TTL_MS, Date.parse(intent.expiry), Date.parse(leaf.caps.notAfter));
    const permitBody = {
      v: PERMIT_VERSION, permitId, intentId: intent.intentId, requestHash,
      action: intent.action, maxAmount: units(maxUnits), resource: intent.resource, counterparty: intent.counterparty,
      adapter: adapter!.id, capability: intent.requiredCapability,
      authorityVersion: await authorityHash(chain[0]!), policyVersion: await policyVersionOf(chain),
      nonce: intent.nonce, issuedAt: now.toISOString(), expiresAt: new Date(expiresAtMs).toISOString(),
      executionRef, issuer: engineKey.publicKey,
    };
    const signedPermit: SignedPermit = { permit: permitBody, sig: await signPermit(engineKey, permitBody) };
    const permitHash = await permitHashOf(signedPermit);

    const [intentRow] = await tx.insert(executionIntents).values({
      id: intent.intentId, rootId: rootBody.id, orgId, leafId: leaf.id, chainIds: verdict.chain.ids, requestHash,
      signed, action: intent.action, resource: intent.resource, maxUnits: units(maxUnits), counterparty: intent.counterparty,
      purpose: intent.purpose, scope: intent.scope ?? null, status: "PERMIT_ISSUED", reasons: [],
      permitHash, adapter: adapter!.id,
    }).returning();
    const [attempt] = await tx.insert(executionAttempts).values({
      id: E.randomId("att"), intentId: intent.intentId, rootId: rootBody.id, orgId, executionRef, permitId,
      permit: signedPermit, permitHash, adapter: adapter!.id, status: "PERMIT_ISSUED", reservedUnits: units(maxUnits),
    }).returning();
    return { row: intentRow!, attempt: attempt!, fresh: true };
  });

  if (outcome.fresh) {
    if (outcome.row.status === "PERMIT_ISSUED") {
      await trail({ id: rootRow.id, principal: rootRow.raw.body.issuer }, "gateway", "execution.permit.issued", "OK", outcome.row.id, {
        agent: leaf.holderLabel, action: intent.action, resource: resourceLabel(intent.resource), max: units(maxUnits),
        counterparty: `${intent.counterparty.type}:${intent.counterparty.id}`, adapter: outcome.attempt?.adapter,
        executionRef: outcome.attempt?.executionRef, chain: outcome.row.chainIds,
      }, orgId);
    } else {
      await trail({ id: rootRow.id, principal: rootRow.raw.body.issuer }, "gateway", outcome.row.status === "AWAITING_APPROVAL" ? "execution.intent.needs_approval" : "execution.intent.denied", outcome.row.status === "AWAITING_APPROVAL" ? "PENDING" : "REJECTED", outcome.row.id, {
        agent: leaf.holderLabel, action: intent.action, resource: resourceLabel(intent.resource), max: units(maxUnits),
        reasons: outcome.row.reasons.map((x) => x.code),
      }, orgId);
    }
  }
  return {
    status: outcome.row.status, intent: outcome.row, attempt: outcome.attempt,
    permit: outcome.attempt?.permit ?? null, reasons: outcome.row.reasons, duplicate: !outcome.fresh,
  };
}

export type ExecuteResult = {
  ok: boolean;
  status: string;
  reasons: ExecutionViolation[];
  attempt: ExecutionAttemptRow | null;
  receipt: ExecutionReceipt | null;
};

const fail = (code: string, detail: string, attempt: ExecutionAttemptRow | null = null): ExecuteResult => ({
  ok: false, status: attempt?.status ?? "DENIED", reasons: [{ code, at: null, detail }], attempt, receipt: attempt?.receipt ?? null,
});

/** Perform an authorized action with the named adapter. A permit can be claimed exactly once. */
export async function executePermit(
  signed: SignedPermit,
  opts: { adapterId?: string; adapter?: ExecutionAdapter; metadata?: Record<string, unknown>; credentials?: Record<string, string>; now?: Date } = {},
): Promise<ExecuteResult> {
  const now = opts.now ?? new Date();
  const p = signed?.permit;
  if (!p || p.v !== PERMIT_VERSION || typeof signed.sig !== "string") return fail("INVALID_PERMIT", "malformed execution permit");
  if (!(await verifyPermitSignature(p, signed.sig))) return fail("INVALID_PERMIT", "the permit's signature does not verify");
  if (Date.parse(p.expiresAt) <= now.getTime()) return fail("PERMIT_EXPIRED", `the permit expired at ${p.expiresAt}`);
  if (parseUnits(p.maxAmount) === null) return fail("INVALID_PERMIT", "the permit has no valid maximum amount");
  const existing = await db().query.executionAttempts.findFirst({ where: eq(executionAttempts.permitId, p.permitId) });
  if (!existing) return fail("UNKNOWN_PERMIT", "no attempt exists for this permit");
  if (existing.permitHash !== (await permitHashOf(signed))) return fail("INVALID_PERMIT", "this permit is not the one that was issued for the attempt");

  const adapterId = opts.adapterId ?? p.adapter;
  if (adapterId !== p.adapter) return fail("WRONG_EXECUTOR", `this permit names adapter "${p.adapter}", not "${adapterId}"`, existing);

  // Claim the permit: one conditional update, so two callers can never both execute it.
  const claimed = await db().transaction(async (tx) => {
    await lockRoot(tx, existing.rootId);
    const [row] = await tx.update(executionAttempts).set({ status: "EXECUTING", updatedAt: now })
      .where(and(eq(executionAttempts.permitId, p.permitId), eq(executionAttempts.status, "PERMIT_ISSUED"))).returning();
    if (!row) return null;
    await tx.update(executionIntents).set({ status: "EXECUTING" }).where(and(eq(executionIntents.id, existing.intentId), eq(executionIntents.status, "PERMIT_ISSUED")));
    return row;
  });
  if (!claimed) {
    const current = await db().query.executionAttempts.findFirst({ where: eq(executionAttempts.permitId, p.permitId) });
    return fail("PERMIT_ALREADY_CONSUMED", current?.status === "EXECUTING" ? "this permit is being executed right now" : `this permit was already used (attempt status ${current?.status})`, current ?? existing);
  }
  const attempt = claimed;

  let adapter: ExecutionAdapter;
  try {
    adapter = opts.adapter ?? resolveExecutionAdapter(adapterId);
  } catch {
    return finalize(attempt, { status: "failed", providerRef: null, actualCost: null, providerStatus: "NO_ADAPTER", detail: `unknown execution adapter ${adapterId}`, executedAt: now.toISOString() }, now, "simulated");
  }
  if (!adapter.capabilities.has(p.capability)) {
    return finalize(attempt, { status: "failed", providerRef: null, actualCost: null, providerStatus: "UNSUPPORTED_CAPABILITY", detail: `adapter ${adapter.id} does not declare ${p.capability}`, executedAt: now.toISOString() }, now, adapter.mode);
  }

  const intentRow = await db().query.executionIntents.findFirst({ where: eq(executionIntents.id, attempt.intentId) });
  let evidence: ExecutionEvidence;
  try {
    evidence = await adapter.execute(p, { intent: intentRow?.signed.intent, ...(opts.metadata ? { metadata: opts.metadata } : {}), ...(opts.credentials ? { credentials: opts.credentials } : {}) });
  } catch (e) {
    evidence = {
      status: "in_doubt", providerRef: null, actualCost: null, providerStatus: "ADAPTER_ERROR",
      detail: `the adapter threw while executing: ${e instanceof Error ? e.message : String(e)}`, executedAt: now.toISOString(),
    };
  }
  return finalize(attempt, evidence, now, adapter.mode);
}

/** Validate evidence against the permit and settle, release or hold the reservation. */
async function finalize(attempt: ExecutionAttemptRow, evidence: ExecutionEvidence, now: Date, adapterMode: string): Promise<ExecuteResult> {
  const intentRow = await db().query.executionIntents.findFirst({ where: eq(executionIntents.id, attempt.intentId) });
  const max = parseUnits(attempt.reservedUnits)!;
  const permit = attempt.permit.permit;
  let outcome: "executed" | "failed" | "in_doubt" = evidence?.status === "executed" ? "executed" : evidence?.status === "failed" ? "failed" : "in_doubt";
  let actual = 0n;
  let held = evidence;
  if (outcome === "executed") {
    const amount = parseUnits(evidence.actualCost?.amount);
    const valid = Boolean(evidence.actualCost && sameResource(evidence.actualCost.resource, permit.resource) && amount !== null && amount > 0n && amount <= max);
    if (!valid) {
      // Claimed success without valid, bounded cost evidence is not proof of cost. Hold the reservation.
      held = {
        ...evidence, status: "in_doubt", providerStatus: evidence.providerStatus || "MISSING_EVIDENCE",
        detail: "the adapter reported executed without a valid actual cost within the authorized maximum; treated as in doubt",
      };
      outcome = "in_doubt";
    } else {
      actual = amount!;
    }
  }
  const nextStatus: ExecutionIntentState = outcome === "executed" ? "EXECUTED" : outcome === "failed" ? "FAILED" : "IN_DOUBT";
  const engineKey = await gatewayKey();
  const chain = intentRow?.signed.chain ?? [];
  const receiptBody = await buildReceipt({
    intentRow: intentRow!, attempt, permit, chain, evidence: held,
    state: outcome === "executed" ? "executed" : outcome === "failed" ? "failed" : "in_doubt",
    reconciliation: null, issuedAt: now, gatewayKey: engineKey, adapterMode,
  });
  const receipt: ExecutionReceipt = { ...receiptBody, sig: await signReceipt(engineKey, receiptBody) };

  const updated = await db().transaction(async (tx) => {
    await lockRoot(tx, attempt.rootId);
    if (outcome === "executed") {
      await tx.update(executionAuthorities)
        .set({
          reservedUnits: sql`${executionAuthorities.reservedUnits} - ${units(max)}::numeric`,
          spentUnits: sql`${executionAuthorities.spentUnits} + ${units(actual)}::numeric`,
        }).where(inArray(executionAuthorities.id, intentRow?.chainIds ?? []));
    } else if (outcome === "failed") {
      await tx.update(executionAuthorities)
        .set({ reservedUnits: sql`${executionAuthorities.reservedUnits} - ${units(max)}::numeric` })
        .where(inArray(executionAuthorities.id, intentRow?.chainIds ?? []));
    }
    const [row] = await tx.update(executionAttempts).set({
      status: nextStatus,
      actualUnits: outcome === "executed" ? units(actual) : outcome === "failed" ? "0" : null,
      evidence: held, receipt, updatedAt: now,
    }).where(eq(executionAttempts.id, attempt.id)).returning();
    await tx.update(executionIntents).set({ status: nextStatus }).where(eq(executionIntents.id, attempt.intentId));
    return row!;
  });

  const rootRow = await db().query.executionAuthorities.findFirst({ where: eq(executionAuthorities.id, attempt.rootId) });
  if (rootRow) {
    await trail({ id: rootRow.id, principal: rootRow.raw.body.issuer }, "gateway", `execution.${nextStatus.toLowerCase()}`, nextStatus === "FAILED" ? "FAILED" : nextStatus === "IN_DOUBT" ? "INFO" : "OK", attempt.intentId, {
      adapter: attempt.adapter, executionRef: attempt.executionRef, reserved: units(max),
      actual: outcome === "executed" ? units(actual) : outcome === "failed" ? "0" : null, providerStatus: held.providerStatus,
    }, rootRow.orgId);
  }
  return {
    ok: outcome === "executed", status: nextStatus,
    reasons: outcome === "executed" ? [] : [{ code: outcome === "failed" ? "EXECUTION_FAILED" : "EXECUTION_IN_DOUBT", at: null, detail: held.detail ?? held.providerStatus }],
    attempt: updated, receipt,
  };
}

/** Reconcile an IN_DOUBT (or interrupted EXECUTING) attempt by asking the adapter what happened. */
export async function reconcileAttempt(idOrIntentId: string, opts: { now?: Date; adapter?: ExecutionAdapter } = {}): Promise<ExecuteResult> {
  const now = opts.now ?? new Date();
  const attempt = (await db().query.executionAttempts.findFirst({ where: eq(executionAttempts.id, idOrIntentId) }))
    ?? (await db().query.executionAttempts.findFirst({ where: eq(executionAttempts.intentId, idOrIntentId) }));
  if (!attempt) return { ok: false, status: "DENIED", reasons: [{ code: "UNKNOWN_ATTEMPT", at: null, detail: "no execution attempt with that id" }], attempt: null, receipt: null };
  if (!["IN_DOUBT", "EXECUTING"].includes(attempt.status)) {
    return { ok: attempt.status === "EXECUTED" || attempt.status === "RECONCILED", status: attempt.status, reasons: [], attempt, receipt: attempt.receipt ?? null };
  }
  const intentRow = await db().query.executionIntents.findFirst({ where: eq(executionIntents.id, attempt.intentId) });
  let adapter: ExecutionAdapter | null = opts.adapter ?? null;
  if (!adapter) { try { adapter = resolveExecutionAdapter(attempt.adapter); } catch { adapter = null; } }
  let found: ExecutionEvidence | null = null;
  if (adapter) { try { found = await adapter.lookup(attempt.executionRef); } catch { found = null; } }
  const engineKey = await gatewayKey();
  const chain = intentRow?.signed.chain ?? [];

  if (!found || found.status === "in_doubt") {
    // No answer: the reservation stays held. Record the failed lookup without inventing an outcome.
    const reconciliation = { outcome: "unknown" as const, at: now.toISOString(), note: "the adapter could not confirm whether the action ran; the reservation stays held" };
    const [row] = await db().update(executionAttempts).set({ status: "IN_DOUBT", reconciliation, updatedAt: now }).where(eq(executionAttempts.id, attempt.id)).returning();
    await db().update(executionIntents).set({ status: "IN_DOUBT" }).where(eq(executionIntents.id, attempt.intentId));
    return { ok: false, status: "IN_DOUBT", reasons: [{ code: "STILL_IN_DOUBT", at: null, detail: reconciliation.note }], attempt: row!, receipt: attempt.receipt ?? null };
  }

  const max = parseUnits(attempt.reservedUnits)!;
  const permit = attempt.permit.permit;
  let outcome: "executed" | "failed" = "failed";
  let actual = 0n;
  if (found.status === "executed") {
    const amount = parseUnits(found.actualCost?.amount);
    const valid = Boolean(found.actualCost && sameResource(found.actualCost.resource, permit.resource) && amount !== null && amount > 0n && amount <= max);
    if (!valid) {
      const reconciliation = { outcome: "unknown" as const, at: now.toISOString(), note: "the adapter reported executed without a valid bounded cost; the reservation stays held", evidence: found };
      const [row] = await db().update(executionAttempts).set({ reconciliation, updatedAt: now }).where(eq(executionAttempts.id, attempt.id)).returning();
      return { ok: false, status: "IN_DOUBT", reasons: [{ code: "INVALID_EVIDENCE", at: null, detail: reconciliation.note }], attempt: row!, receipt: attempt.receipt ?? null };
    }
    outcome = "executed"; actual = amount!;
  }
  const reconciliation = {
    outcome,
    at: now.toISOString(),
    note: outcome === "executed" ? "the adapter confirmed the action ran; the actual cost was settled and the excess released" : "the adapter confirmed nothing ran; the reservation was released",
    evidence: found,
  };
  const receiptBody = await buildReceipt({
    intentRow: intentRow!, attempt, permit, chain, evidence: found, state: "reconciled", reconciliation, issuedAt: now, gatewayKey: engineKey, adapterMode: adapter?.mode ?? "simulated",
  });
  const receipt: ExecutionReceipt = { ...receiptBody, sig: await signReceipt(engineKey, receiptBody) };
  const updated = await db().transaction(async (tx) => {
    await lockRoot(tx, attempt.rootId);
    if (outcome === "executed") {
      await tx.update(executionAuthorities).set({
        reservedUnits: sql`${executionAuthorities.reservedUnits} - ${units(max)}::numeric`,
        spentUnits: sql`${executionAuthorities.spentUnits} + ${units(actual)}::numeric`,
      }).where(inArray(executionAuthorities.id, intentRow?.chainIds ?? []));
    } else {
      await tx.update(executionAuthorities).set({
        reservedUnits: sql`${executionAuthorities.reservedUnits} - ${units(max)}::numeric`,
      }).where(inArray(executionAuthorities.id, intentRow?.chainIds ?? []));
    }
    const [row] = await tx.update(executionAttempts).set({
      status: "RECONCILED", actualUnits: outcome === "executed" ? units(actual) : "0", evidence: found,
      reconciliation, receipt, updatedAt: now,
    }).where(eq(executionAttempts.id, attempt.id)).returning();
    await tx.update(executionIntents).set({ status: "RECONCILED" }).where(eq(executionIntents.id, attempt.intentId));
    return row!;
  });
  const rootRow = await db().query.executionAuthorities.findFirst({ where: eq(executionAuthorities.id, attempt.rootId) });
  if (rootRow) await trail({ id: rootRow.id, principal: rootRow.raw.body.issuer }, "gateway", "execution.reconciled", "OK", attempt.intentId, { outcome, actual: outcome === "executed" ? units(actual) : "0", reserved: units(max) }, rootRow.orgId);
  return { ok: outcome === "executed", status: "RECONCILED", reasons: [], attempt: updated, receipt };
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

function stateMeaning(state: ExecutionState, adapterLabel: string, mode: string): string {
  const sim = mode === "simulated" || mode === "mock" ? " This adapter is a simulation: no external effect occurred." : "";
  switch (state) {
    case "authorized": return `The authority engine authorized this action and reserved its maximum; nothing has been submitted.${sim}`;
    case "submitted": return `The action was submitted to ${adapterLabel}; no outcome has been recorded yet.${sim}`;
    case "executed": return `${adapterLabel} reported the action executed at the recorded actual cost; the difference from the reserved maximum was released.${sim}`;
    case "in_doubt": return `The outcome is unknown: the reservation stays held and will not be released on a timeout.${sim}`;
    case "failed": return `${adapterLabel} reported the action did not happen; the reservation was released.${sim}`;
    case "reconciled": return `The adapter was asked again and confirmed the outcome; the reservation was settled or released accordingly.${sim}`;
  }
}

async function buildReceipt(a: {
  intentRow: ExecutionIntentRow; attempt: ExecutionAttemptRow; permit: SignedPermit["permit"]; chain: AuthorityChain;
  evidence: ExecutionEvidence | null; state: ExecutionState; reconciliation: ExecutionReceipt["reconciliation"];
  issuedAt: Date; gatewayKey: E.KeyPair; adapterMode: string;
}): Promise<Omit<ExecutionReceipt, "sig">> {
  const intent = a.intentRow.signed.intent;
  const leaf = a.chain[a.chain.length - 1]?.body;
  const adapterLabel = a.attempt.adapter;
  const chain = await Promise.all(a.chain.map(async (b) => ({ id: b.body.id, hash: await authorityHash(b), holder: b.body.holder, holderLabel: b.body.holderLabel })));
  return {
    v: EXECUTION_RECEIPT_VERSION,
    operation: { kind: "execution", ref: a.intentRow.id, executionRef: a.attempt.executionRef },
    organization: { principal: intent.principal, org: a.intentRow.orgId ?? null },
    agent: { key: leaf?.holder ?? intent.agent, label: leaf?.holderLabel ?? "agent" },
    authority: { root: a.chain[0]?.body.id ?? a.intentRow.rootId, request: intent, requestSig: a.intentRow.signed.sig, chain },
    permit: {
      permitId: a.permit.permitId, requestHash: a.permit.requestHash, adapter: a.permit.adapter, capability: a.permit.capability,
      policyVersion: a.permit.policyVersion, authorityVersion: a.permit.authorityVersion, issuedAt: a.permit.issuedAt,
      expiresAt: a.permit.expiresAt, signature: a.attempt.permit.sig,
    },
    action: intent.action, resource: intent.resource, counterparty: intent.counterparty, maxAmount: a.permit.maxAmount,
    outcome: { state: a.state, asOf: a.issuedAt.toISOString(), meaning: stateMeaning(a.state, adapterLabel, a.adapterMode) },
    evidence: a.evidence, reconciliation: a.reconciliation,
    issuedAt: a.issuedAt.toISOString(), gateway: a.gatewayKey.publicKey,
    verification: {
      offline: [
        "The engine's Ed25519 signature over this body (the version string is the signing domain).",
        "Every authority block, each signed by the holder above it, only ever narrowing.",
        "The agent's own signature over the execution intent.",
        "The engine's signature over the single-use permit bound to the request hash.",
      ],
      external: a.evidence?.providerRef ? [`Ask adapter ${a.attempt.adapter} about reference ${a.attempt.executionRef} (provider ref ${a.evidence.providerRef}).`] : ["No adapter reference confirms this outcome; the offline signature proves authority and record-keeping only."],
      note: "A valid signature proves who authorized this action, that the engine issued the permit, and what the adapter reported. It does not prove an external effect except as confirmed by the named adapter.",
    },
  };
}

async function signReceipt(key: E.KeyPair, body: Omit<ExecutionReceipt, "sig">): Promise<string> {
  return E.signDetached(key.privateKey, EXECUTION_RECEIPT_VERSION, body);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export type AuthorityStatus = {
  root: ExecutionAuthorityRow;
  blocks: Array<ExecutionAuthorityRow & { availableUnits: string }>;
  intents: ExecutionIntentRow[];
  attempts: ExecutionAttemptRow[];
};

/** Budget standing, decisions and attempts under one authority root. Callers authorize the read. */
export async function authorityStatus(rootId: string): Promise<AuthorityStatus | null> {
  const root = await db().query.executionAuthorities.findFirst({ where: eq(executionAuthorities.id, rootId) });
  if (!root) return null;
  const blocks = await db().select().from(executionAuthorities).where(eq(executionAuthorities.rootId, rootId)).orderBy(asc(executionAuthorities.depth));
  const intents = await db().select().from(executionIntents).where(eq(executionIntents.rootId, rootId)).orderBy(desc(executionIntents.createdAt)).limit(50);
  const attempts = await db().select().from(executionAttempts).where(eq(executionAttempts.rootId, rootId)).orderBy(desc(executionAttempts.createdAt)).limit(50);
  return {
    root,
    blocks: blocks.map((b) => ({
      ...b,
      availableUnits: units(parseUnits(b.caps.limit)! - parseUnits(b.reservedUnits)! - parseUnits(b.spentUnits)!),
    })),
    intents, attempts,
  };
}

export async function getAttempt(idOrIntentId: string): Promise<ExecutionAttemptRow | null> {
  return (await db().query.executionAttempts.findFirst({ where: eq(executionAttempts.id, idOrIntentId) }))
    ?? (await db().query.executionAttempts.findFirst({ where: eq(executionAttempts.intentId, idOrIntentId) }))
    ?? null;
}

export { verifyExecutionReceipt };
