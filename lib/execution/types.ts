/**
 * Provider-independent execution domain: signed authority chains, execution intents and
 * single-use execution permits.
 *
 * This is Phase 3 (`docs/EXECUTION_INTENT_AND_PERMIT.md`) as types. Nothing here names a payment
 * provider: a payment rail is one kind of execution adapter, and a deterministic local executor is
 * another. The authority engine decides; an adapter executes; evidence proves what happened.
 *
 * Amounts are exact decimal integers in atomic units (monetary assets) or resource units
 * (non-monetary resources), carried as strings so they never pass through floating point. A ticker
 * never identifies an asset: `fiat:USD` and `stablecoin:USDC:solana` are different identities.
 *
 * This module is pure and isomorphic (WebCrypto).
 */
import * as E from "../envelope/core";

export const AUTHORITY_VERSION = "envelope-authority/1" as const;
export const INTENT_VERSION = "envelope-intent/1" as const;
export const PERMIT_VERSION = "envelope-permit/1" as const;
export const EXECUTION_RECEIPT_VERSION = "envelope-execution-receipt/1" as const;
/** Longest a permit may live, and the default lifetime. */
export const PERMIT_TTL_MS = 5 * 60_000;

export type ExecutionResource =
  /** A monetary asset with canonical identity, in atomic units. */
  | { kind: "monetary"; assetId: string }
  /** A non-monetary resource (tokens, api_calls, compute_seconds), in whole units. */
  | { kind: "resource"; unit: string };

export type ExecutionCaps = {
  resource: ExecutionResource;
  /** Total this authority may consume, atomic/resource units as a decimal string. */
  limit: string;
  /** Largest single action, same units. */
  perAction: string;
  /** Allowed action names, lower-case. null = any action the parent allows. */
  actions: string[] | null;
  /** Allowed counterparties written "type:id", lower-case. null = any the parent allows. */
  counterparties: string[] | null;
  /** Allowed purposes / scopes, lower-case. null = any the parent allows. */
  purposes: string[] | null;
  /** ISO time after which the authority is dead. */
  notAfter: string;
  /** How many more times this authority may be split. 0 = cannot be passed on. */
  splits: number;
  /** A single action above this amount needs the owner's approval. Down the chain it can be lowered, never raised or removed. */
  approveOver?: string;
};

export type AuthorityBody = {
  v: typeof AUTHORITY_VERSION;
  id: string;
  root: string;
  parent: string | null;
  /** Public key that signed this block: the principal for the root, the parent's holder otherwise. */
  issuer: string;
  /** Public key of the agent this block gives authority to. */
  holder: string;
  holderLabel: string;
  /** Organization / client / project labels the authority belongs to (optional). */
  org?: string;
  client?: string;
  project?: string;
  caps: ExecutionCaps;
  issuedAt: string;
};
export type AuthorityBlock = { body: AuthorityBody; sig: string };
export type AuthorityChain = AuthorityBlock[];

export type Counterparty = { type: string; id: string; rail?: string };
export type CounterpartyKind = "account" | "address" | "agent" | "merchant" | "external" | "api" | "service";

export type ExecutionIntentBody = {
  v: typeof INTENT_VERSION;
  intentId: string;
  /** Human or organization that owns the authority. */
  principal: string;
  /** Agent submitting the intent. */
  agent: string;
  /** Root authority block id. */
  authorityRef: string;
  /** Leaf authority block id the agent acts under. */
  delegationRef: string;
  organization: string | null;
  client?: string;
  project?: string;
  resource: ExecutionResource;
  action: string;
  counterparty: Counterparty;
  maxCost: { amount: string; resource: ExecutionResource; estimate?: boolean };
  purpose: string;
  scope?: string;
  /** The authority/policy version the agent expects. Must match the presented chain. */
  policyVersion: string;
  idempotencyKey: string;
  expiry: string;
  nonce: string;
  requiredCapability: string;
};
export type SignedIntent = { intent: ExecutionIntentBody; sig: string; chain: AuthorityChain };

export type PermitBody = {
  v: typeof PERMIT_VERSION;
  permitId: string;
  intentId: string;
  /** SHA-256 of the canonical intent: binds the permit to the exact request. */
  requestHash: string;
  action: string;
  maxAmount: string;
  resource: ExecutionResource;
  counterparty: Counterparty;
  /** The only execution adapter (audience) that may consume this permit. */
  adapter: string;
  capability: string;
  authorityVersion: string;
  policyVersion: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  /** Unique idempotency reference for the execution request. */
  executionRef: string;
  /** The authority engine's public key that signed the permit. */
  issuer: string;
};
export type SignedPermit = { permit: PermitBody; sig: string };

export type ExecutionEvidenceStatus = "executed" | "failed" | "in_doubt";
export type ExecutionEvidence = {
  status: ExecutionEvidenceStatus;
  /** The adapter's or provider's reference for the action, when one exists. */
  providerRef: string | null;
  /** Actual measured cost. Required for `executed`; may be below the reserved maximum. */
  actualCost: { amount: string; resource: ExecutionResource } | null;
  /** The provider's own status word, unmodified. */
  providerStatus: string;
  detail?: string;
  raw?: unknown;
  executedAt: string;
};

export type ExecutionState =
  | "authorized"
  | "submitted"
  | "executed"
  | "in_doubt"
  | "failed"
  | "reconciled";

export type ExecutionReceipt = {
  v: typeof EXECUTION_RECEIPT_VERSION;
  operation: { kind: "execution"; ref: string; executionRef: string };
  organization: { principal: string; org: string | null };
  agent: { key: string; label: string };
  authority: {
    root: string;
    request: ExecutionIntentBody;
    requestSig: string;
    chain: Array<{ id: string; hash: string; holder: string; holderLabel: string }>;
  };
  permit: {
    permitId: string;
    requestHash: string;
    adapter: string;
    capability: string;
    policyVersion: string;
    authorityVersion: string;
    issuedAt: string;
    expiresAt: string;
    signature: string;
  };
  action: string;
  resource: ExecutionResource;
  counterparty: Counterparty;
  maxAmount: string;
  outcome: { state: ExecutionState; asOf: string; meaning: string };
  evidence: ExecutionEvidence | null;
  reconciliation: ExecutionAttemptReconciliation | null;
  issuedAt: string;
  gateway: string;
  verification: { offline: string[]; external: string[]; note: string };
  sig: string;
};

export type ExecutionAttemptReconciliation = {
  outcome: "executed" | "failed" | "unknown";
  at: string;
  note: string;
  evidence?: ExecutionEvidence | null;
};

export type ExecutionViolation = { code: string; at: string | null; detail: string };

// ---------------------------------------------------------------------------
// Amounts and resources
// ---------------------------------------------------------------------------

const UNIT_RE = /^(0|[1-9]\d*)$/;
const ASSET_RE = /^[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const RESOURCE_UNIT_RE = /^[a-z][a-z0-9_.-]*$/;

/** Parse a non-negative integer amount. Returns null for anything else (floats, negatives, junk). */
export function parseUnits(v: unknown): bigint | null {
  if (typeof v !== "string" || !UNIT_RE.test(v)) return null;
  try { return BigInt(v); } catch { return null; }
}
/** Canonical decimal string for a non-negative integer amount. */
export const units = (n: bigint | number): string => (typeof n === "bigint" ? n : BigInt(n)).toString();

export function sameResource(a: ExecutionResource | null | undefined, b: ExecutionResource | null | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === "monetary" ? b.kind === "monetary" && a.assetId === b.assetId : b.kind === "resource" && a.unit === b.unit;
}

export function resourceProblem(r: unknown): string | null {
  if (!r || typeof r !== "object") return "resource missing";
  const x = r as Record<string, unknown>;
  if (x.kind === "monetary") {
    if (typeof x.assetId !== "string" || !ASSET_RE.test(x.assetId)) return "a monetary resource needs a canonical asset id such as fiat:USD";
    return null;
  }
  if (x.kind === "resource") {
    if (typeof x.unit !== "string" || !RESOURCE_UNIT_RE.test(x.unit)) return "a resource needs a unit such as api_calls";
    return null;
  }
  return "resource kind must be monetary or resource";
}

export const resourceLabel = (r: ExecutionResource): string => (r.kind === "monetary" ? r.assetId : r.unit);
export const counterpartyKey = (c: Counterparty): string => `${c.type.trim().toLowerCase()}:${c.id.trim().toLowerCase()}`;
export function counterpartyProblem(c: unknown): string | null {
  if (!c || typeof c !== "object") return "counterparty missing";
  const x = c as Record<string, unknown>;
  if (typeof x.type !== "string" || !x.type.trim()) return "counterparty type is required";
  if (typeof x.id !== "string" || !x.id.trim() || x.id.length > 200) return "counterparty id is required";
  if (x.rail !== undefined && typeof x.rail !== "string") return "counterparty rail must be a string";
  return null;
}

/** Short, human-readable amount for messages. Never used for arithmetic. */
export function amountLabel(amount: string, resource: ExecutionResource): string {
  return `${amount} ${resourceLabel(resource)}`;
}

// ---------------------------------------------------------------------------
// Signed records (same canonical JSON and Ed25519 as the authority core)
// ---------------------------------------------------------------------------

export const authorityHash = (b: AuthorityBlock): Promise<string> => E.sha256(E.canonical(b));
export const policyVersionOf = (chain: AuthorityChain): Promise<string> => E.sha256(E.canonical(chain.map((b) => b.body)));
export const requestHashOf = (intent: ExecutionIntentBody): Promise<string> => E.sha256(E.canonical(intent));

export async function signAuthorityBlock(key: E.KeyPair, body: AuthorityBody): Promise<AuthorityBlock> {
  return { body, sig: await E.signDetached(key.privateKey, AUTHORITY_VERSION, body) };
}
export const verifyAuthorityBlock = (b: AuthorityBlock, now = new Date()): Promise<boolean> =>
  E.verifyDetached(b.body.issuer, AUTHORITY_VERSION, b.body, b.sig).catch(() => false);

export async function signIntent(agentKey: E.KeyPair, intent: ExecutionIntentBody): Promise<string> {
  return E.signDetached(agentKey.privateKey, INTENT_VERSION, intent);
}
export const verifyIntentSignature = (intent: ExecutionIntentBody, sig: string): Promise<boolean> =>
  E.verifyDetached(intent.agent, INTENT_VERSION, intent, sig).catch(() => false);

export async function signPermit(engineKey: E.KeyPair, permit: PermitBody): Promise<string> {
  return E.signDetached(engineKey.privateKey, PERMIT_VERSION, permit);
}
export const verifyPermitSignature = (permit: PermitBody, sig: string): Promise<boolean> =>
  E.verifyDetached(permit.issuer, PERMIT_VERSION, permit, sig).catch(() => false);
export const permitHashOf = (signed: SignedPermit): Promise<string> => E.sha256(E.canonical(signed));

export async function verifyExecutionReceipt(r: ExecutionReceipt): Promise<boolean> {
  if (!r || r.v !== EXECUTION_RECEIPT_VERSION || typeof r.sig !== "string" || typeof r.gateway !== "string") return false;
  const { sig, ...body } = r;
  return E.verifyDetached(r.gateway, r.v, body, sig).catch(() => false);
}
