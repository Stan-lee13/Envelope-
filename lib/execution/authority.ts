/**
 * Signed execution authority: a root budget sealed by a human principal, split only ever narrower
 * for other agents. Pure and isomorphic, like lib/envelope/core.ts, but expressed in provider-neutral
 * resources and atomic units rather than PayPal-shaped USD cents.
 *
 * Every child block is signed by the holder of its parent and must narrow the parent's caps:
 * no larger limit, no larger per-action cap, no new actions, no new counterparties, no new purposes,
 * no later expiry, no more splits, and no raised or dropped approval threshold.
 */
import * as E from "../envelope/core";
import {
  AUTHORITY_VERSION, authorityHash, parseUnits, resourceProblem, signAuthorityBlock,
  units, verifyAuthorityBlock, type AuthorityBlock, type AuthorityBody, type AuthorityChain,
  type ExecutionCaps, type ExecutionViolation,
} from "./types";

export type AuthorityVerdict = {
  ok: boolean;
  violations: ExecutionViolation[];
  caps: ExecutionCaps | null;
  principal: string | null;
  ids: string[];
};

const list = (x: string[] | null): string[] | null =>
  x === null ? null : [...new Set(x.map((s) => s.trim().toLowerCase()).filter(Boolean))].sort();

/** Canonical form: amounts without leading zeros, resource fields trimmed, lists lower-cased, unique and sorted. */
export function normalizeCaps(c: ExecutionCaps): ExecutionCaps {
  const resource = c.resource.kind === "monetary"
    ? { kind: "monetary" as const, assetId: c.resource.assetId.trim() }
    : { kind: "resource" as const, unit: c.resource.unit.trim() };
  const canonicalAmount = (v: string) => { const n = parseUnits(v); return n === null ? v : units(n); };
  const out: ExecutionCaps = {
    resource,
    limit: canonicalAmount(c.limit),
    perAction: canonicalAmount(c.perAction),
    actions: list(c.actions),
    counterparties: list(c.counterparties),
    purposes: list(c.purposes),
    notAfter: new Date(c.notAfter).toISOString(),
    splits: c.splits,
    ...(c.approveOver !== undefined && c.approveOver !== null ? { approveOver: canonicalAmount(c.approveOver) } : {}),
  };
  return out;
}

export function capsProblems(c: ExecutionCaps): string | null {
  if (!c || typeof c !== "object") return "caps missing";
  const rp = resourceProblem(c.resource);
  if (rp) return rp;
  const limit = parseUnits(c.limit);
  const perAction = parseUnits(c.perAction);
  if (limit === null || limit <= 0n) return "limit must be a positive whole number of units";
  if (perAction === null || perAction <= 0n) return "perAction must be a positive whole number of units";
  if (perAction > limit) return "perAction cannot exceed limit";
  if (!Number.isSafeInteger(c.splits) || c.splits < 0) return "splits must be a non-negative integer";
  if (typeof c.notAfter !== "string" || Number.isNaN(Date.parse(c.notAfter))) return "notAfter must be an ISO time";
  if (c.approveOver !== undefined) {
    const over = parseUnits(c.approveOver);
    if (over === null) return "approveOver must be a whole number of units";
  }
  for (const key of ["actions", "counterparties", "purposes"] as const) {
    const v = c[key];
    if (v !== null && (!Array.isArray(v) || v.some((s) => typeof s !== "string" || !s))) return `${key} must be null or a list of non-empty strings`;
  }
  return null;
}

/** Ways `child` is wider than `parent`. Empty = a valid narrowing. */
export function narrowingViolations(parent: ExecutionCaps, child: ExecutionCaps, at: string | null = null): ExecutionViolation[] {
  const v: ExecutionViolation[] = [];
  const add = (code: string, detail: string) => v.push({ code, at, detail });
  if (JSON.stringify(parent.resource) !== JSON.stringify(child.resource)) add("RESOURCE_CHANGED", `resource ${JSON.stringify(parent.resource)} → ${JSON.stringify(child.resource)}`);
  const pLimit = parseUnits(parent.limit)!;
  const cLimit = parseUnits(child.limit)!;
  if (cLimit > pLimit) add("WIDENED_LIMIT", `limit ${child.limit} is more than the parent's ${parent.limit}`);
  const pPer = parseUnits(parent.perAction)!;
  const cPer = parseUnits(child.perAction)!;
  if (cPer > pPer) add("WIDENED_PER_ACTION", `per-action cap ${child.perAction} is more than the parent's ${parent.perAction}`);
  for (const key of ["actions", "counterparties", "purposes"] as const) {
    const p = parent[key];
    const c = child[key];
    if (p !== null && (c === null || c.some((x) => !p.includes(x)))) {
      add(key === "actions" ? "WIDENED_ACTIONS" : key === "counterparties" ? "WIDENED_COUNTERPARTIES" : "WIDENED_PURPOSES", `adds ${key} the parent does not allow`);
    }
  }
  if (Date.parse(child.notAfter) > Date.parse(parent.notAfter)) add("EXTENDED_EXPIRY", "expires later than the parent");
  if (parent.approveOver !== undefined) {
    if (child.approveOver === undefined || parseUnits(child.approveOver)! > parseUnits(parent.approveOver)!) {
      add("WIDENED_APPROVAL", "a sub-authority can lower the owner's approval threshold, not raise or drop it");
    }
  }
  if (parent.splits < 1) add("SPLIT_NOT_ALLOWED", "the parent may not be split");
  else if (child.splits > parent.splits - 1) add("SPLIT_NOT_ALLOWED", `may be split ${child.splits} more times; the parent allows at most ${parent.splits - 1}`);
  return v;
}

export type AuthorityMeta = { org?: string; client?: string; project?: string };

function metaOf(m: AuthorityMeta = {}) {
  return {
    ...(m.org ? { org: m.org.trim().slice(0, 120) } : {}),
    ...(m.client ? { client: m.client.trim().slice(0, 120) } : {}),
    ...(m.project ? { project: m.project.trim().slice(0, 120) } : {}),
  };
}

/** A principal seals a root execution authority for an agent. */
export async function sealAuthority(
  principal: E.KeyPair,
  holder: { publicKey: string; label: string },
  caps: ExecutionCaps,
  meta: AuthorityMeta = {},
  now = new Date(),
): Promise<AuthorityChain> {
  const id = E.randomId("auth");
  const normalized = normalizeCaps(caps);
  const problem = capsProblems(normalized);
  if (problem) throw new Error(`Invalid caps: ${problem}`);
  if (normalized.splits < 0) throw new Error("Invalid caps: splits");
  const body: AuthorityBody = {
    v: AUTHORITY_VERSION, id, root: id, parent: null, issuer: principal.publicKey,
    holder: holder.publicKey, holderLabel: holder.label.trim().slice(0, 80) || "agent",
    ...metaOf(meta), caps: normalized, issuedAt: now.toISOString(),
  };
  return [await signAuthorityBlock(principal, body)];
}

/** The holder of `chain` splits off a narrower sub-authority for another agent. No server involved. */
export async function splitAuthority(
  chain: AuthorityChain,
  holderKey: E.KeyPair,
  to: { publicKey: string; label: string },
  caps: ExecutionCaps,
  now = new Date(),
): Promise<AuthorityChain> {
  const last = chain[chain.length - 1]!;
  if (last.body.holder !== holderKey.publicKey) throw new Error("Only the holder of an authority can split it.");
  const normalized = normalizeCaps({ ...caps, ...(caps.approveOver === undefined && last.body.caps.approveOver !== undefined ? { approveOver: last.body.caps.approveOver } : {}) });
  const problem = capsProblems(normalized);
  if (problem) throw new Error(`Invalid caps: ${problem}`);
  const bad = narrowingViolations(last.body.caps, normalized);
  if (bad.length) throw new Error(`A sub-authority can only narrow its parent: ${bad.map((b) => b.detail).join("; ")}`);
  const body: AuthorityBody = {
    v: AUTHORITY_VERSION, id: E.randomId("auth"), root: last.body.root, parent: await authorityHash(last),
    issuer: holderKey.publicKey, holder: to.publicKey, holderLabel: to.label.trim().slice(0, 80) || "agent",
    ...(last.body.org ? { org: last.body.org } : {}), ...(last.body.client ? { client: last.body.client } : {}), ...(last.body.project ? { project: last.body.project } : {}),
    caps: normalized, issuedAt: now.toISOString(),
  };
  return [...chain, await signAuthorityBlock(holderKey, body)];
}

/** Verify signatures, links and narrowing along the whole chain. Does not know about budgets or revocation. */
export async function verifyAuthorityChain(chain: unknown, now = new Date()): Promise<AuthorityVerdict> {
  const out: AuthorityVerdict = { ok: false, violations: [], caps: null, principal: null, ids: [] };
  const fail = (code: string, at: string | null, detail: string) => { out.violations.push({ code, at, detail }); };
  if (!Array.isArray(chain) || chain.length === 0 || chain.length > 8) {
    fail("MALFORMED", null, "an authority is a chain of 1 to 8 blocks"); return out;
  }
  const blocks = chain as AuthorityBlock[];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    const body = b?.body;
    if (!body || typeof b.sig !== "string" || body.v !== AUTHORITY_VERSION || typeof body.id !== "string" || typeof body.holder !== "string" || typeof body.issuer !== "string" || capsProblems(body.caps)) {
      fail("MALFORMED", body?.id ?? null, `block ${i} is malformed`); return out;
    }
    out.ids.push(body.id);
    if (E.canonical(normalizeCaps(body.caps)) !== E.canonical(body.caps)) fail("MALFORMED", body.id, "caps are not in normal form");
    if (!(await verifyAuthorityBlock(b))) fail("BAD_SIGNATURE", body.id, `block ${i} is not signed by its issuer`);
    if (i === 0) {
      if (body.parent !== null || body.root !== body.id) fail("BROKEN_LINK", body.id, "the first block must be a root");
      out.principal = body.issuer;
    } else {
      const prev = blocks[i - 1]!;
      if (body.parent !== (await authorityHash(prev))) fail("BROKEN_LINK", body.id, `block ${i} does not point at block ${i - 1}`);
      if (body.root !== blocks[0]!.body.id) fail("WRONG_ROOT", body.id, "block names a different root");
      if (body.issuer !== prev.body.holder) fail("WRONG_ISSUER", body.id, "a sub-authority must be signed by the holder of its parent");
      out.violations.push(...narrowingViolations(prev.body.caps, body.caps, body.id));
    }
    if (Date.parse(body.caps.notAfter) <= now.getTime()) fail("EXPIRED", body.id, `expired ${body.caps.notAfter}`);
  }
  out.caps = blocks[blocks.length - 1]!.body.caps;
  out.ok = out.violations.length === 0;
  return out;
}

/** What the leaf of `chain` still has available, given reserved and spent units at that block. */
export function available(caps: Pick<ExecutionCaps, "limit">, reserved: string, spent: string): bigint {
  return parseUnits(caps.limit)! - parseUnits(reserved)! - parseUnits(spent)!;
}
