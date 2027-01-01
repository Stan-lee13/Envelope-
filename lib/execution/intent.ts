/**
 * Execution intent: what an agent asks to do, signed by the agent that holds the leaf authority.
 * Verification here is stateless: chain, signature, bindings, caps and expiry. Budgets, replay,
 * revocation and permit issuance are the engine's job (lib/execution/engine.ts).
 */
import * as E from "../envelope/core";
import { verifyAuthorityChain, type AuthorityVerdict } from "./authority";
import {
  INTENT_VERSION, amountLabel, counterpartyKey, counterpartyProblem, parseUnits, policyVersionOf,
  requestHashOf, resourceProblem, sameResource,
  type AuthorityChain, type Counterparty, type ExecutionCaps, type ExecutionIntentBody,
  type ExecutionResource, type ExecutionViolation, type SignedIntent,
} from "./types";

const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const NAME_RE = /^[a-z][a-z0-9_.-]*$/;

export type IntentInput = {
  organization?: string | null;
  client?: string;
  project?: string;
  resource: ExecutionResource;
  action: string;
  counterparty: Counterparty;
  maxAmount: string;
  purpose: string;
  scope?: string;
  requiredCapability: string;
  idempotencyKey?: string;
  expiry?: Date | string;
  nonce?: string;
};

/** Sign an intent as the holder of the leaf authority. The chain is attached for verification. */
export async function createSignedIntent(
  chain: AuthorityChain,
  agentKey: E.KeyPair,
  input: IntentInput,
  now = new Date(),
): Promise<SignedIntent> {
  const root = chain[0]!.body;
  const leaf = chain[chain.length - 1]!.body;
  if (leaf.holder !== agentKey.publicKey) throw new Error("Only the holder of the authority can sign an intent for it.");
  const expiry = input.expiry ? new Date(input.expiry) : new Date(Math.min(now.getTime() + 10 * 60_000, Date.parse(leaf.caps.notAfter)));
  const intent: ExecutionIntentBody = {
    v: INTENT_VERSION,
    intentId: E.randomId("int"),
    principal: root.issuer,
    agent: leaf.holder,
    authorityRef: root.id,
    delegationRef: leaf.id,
    organization: input.organization ?? null,
    ...(input.client ? { client: input.client } : {}),
    ...(input.project ? { project: input.project } : {}),
    resource: input.resource,
    action: input.action.trim().toLowerCase(),
    counterparty: input.counterparty,
    maxCost: { amount: input.maxAmount, resource: input.resource },
    purpose: input.purpose.trim().toLowerCase(),
    ...(input.scope ? { scope: input.scope.trim().toLowerCase() } : {}),
    policyVersion: await policyVersionOf(chain),
    idempotencyKey: input.idempotencyKey ?? E.randomId("idem"),
    expiry: expiry.toISOString(),
    nonce: input.nonce ?? E.randomId("n"),
    requiredCapability: input.requiredCapability.trim().toLowerCase(),
  };
  return { intent, sig: await E.signDetached(agentKey.privateKey, INTENT_VERSION, intent), chain };
}

export type IntentVerdict = {
  ok: boolean;
  violations: ExecutionViolation[];
  chain: AuthorityVerdict;
  requestHash: string | null;
};

/**
 * Everything about an intent that can be decided without state: shape, authority chain, the
 * agent's own signature, every binding to the chain, caps and expiry.
 */
export async function verifyIntent(signed: SignedIntent, now = new Date()): Promise<IntentVerdict> {
  const rawChain = Array.isArray(signed?.chain) ? signed.chain : [];
  const chain = await verifyAuthorityChain(rawChain, now);
  const violations: ExecutionViolation[] = [...chain.violations];
  const r = signed?.intent;
  const add = (code: string, detail: string) => violations.push({ code, at: r?.delegationRef ?? null, detail });
  const malformed = (detail: string): IntentVerdict => {
    add("MALFORMED", detail);
    return { ok: false, violations, chain, requestHash: null };
  };
  if (!r || typeof r !== "object" || r.v !== INTENT_VERSION) return malformed("malformed execution intent");
  if (typeof signed.sig !== "string") return malformed("intent signature missing");
  if (typeof r.intentId !== "string" || !r.intentId || typeof r.agent !== "string" || typeof r.principal !== "string") return malformed("intent identity missing");
  if (typeof r.authorityRef !== "string" || typeof r.delegationRef !== "string" || typeof r.action !== "string" || !NAME_RE.test(r.action.trim().toLowerCase())) return malformed("intent action or authority reference is malformed");
  if (typeof r.purpose !== "string" || !r.purpose.trim()) return malformed("intent purpose is required");
  if (typeof r.policyVersion !== "string" || typeof r.idempotencyKey !== "string" || !r.idempotencyKey || typeof r.nonce !== "string" || !r.nonce) return malformed("intent needs a policy version, idempotency key and nonce");
  if (typeof r.requiredCapability !== "string" || !NAME_RE.test(r.requiredCapability)) return malformed("intent needs a required execution capability");
  if (typeof r.expiry !== "string" || Number.isNaN(Date.parse(r.expiry))) return malformed("intent expiry is not a time");
  if (r.organization !== null && typeof r.organization !== "string") return malformed("intent organization must be a string or null");
  const resourceErr = resourceProblem(r.resource);
  if (resourceErr) return malformed(`intent resource: ${resourceErr}`);
  const cpErr = counterpartyProblem(r.counterparty);
  if (cpErr) return malformed(`intent counterparty: ${cpErr}`);
  if (!r.maxCost || typeof r.maxCost !== "object" || resourceProblem(r.maxCost.resource)) return malformed("intent maxCost is malformed");
  const amount = parseUnits(r.maxCost.amount);
  if (amount === null || amount <= 0n) return malformed("intent maxCost.amount must be a positive whole number of units");
  if (!sameResource(r.maxCost.resource, r.resource)) add("RESOURCE_MISMATCH", "maxCost.resource does not match the requested resource");

  const root = rawChain[0]?.body;
  const leaf = rawChain[rawChain.length - 1]?.body;
  if (!root || !leaf) return { ok: false, violations, chain, requestHash: null };

  if (r.principal !== root.issuer) add("WRONG_PRINCIPAL", "the intent names a principal that did not seal this authority");
  if (r.agent !== leaf.holder) add("WRONG_AGENT", "the intent names an agent that does not hold the leaf authority");
  if (!KEY_RE.test(r.agent) || !(await E.verifyDetached(r.agent, INTENT_VERSION, r, signed.sig))) {
    add("NOT_THE_HOLDER", "the intent is not signed by the agent key it names");
  }
  if (r.authorityRef !== root.id) add("WRONG_AUTHORITY", "the intent names a different root authority than the chain presented");
  if (r.delegationRef !== leaf.id) add("WRONG_DELEGATION", "the intent names a different delegation block than the chain presented");
  if (r.policyVersion !== (await policyVersionOf(rawChain))) add("POLICY_VERSION_MISMATCH", "the intent was made for a different authority or policy version");
  if (Date.parse(r.expiry) <= now.getTime()) add("INTENT_EXPIRED", `the intent expired at ${r.expiry}`);
  if (!sameResource(r.resource, leaf.caps.resource)) add("RESOURCE_NOT_ALLOWED", `this authority covers ${JSON.stringify(leaf.caps.resource)}, not ${JSON.stringify(r.resource)}`);

  const caps: ExecutionCaps = leaf.caps;
  const perAction = parseUnits(caps.perAction);
  if (perAction !== null && amount > perAction) add("OVER_PER_ACTION", `max cost ${amountLabel(r.maxCost.amount, r.resource)} is over the per-action cap of ${amountLabel(caps.perAction, caps.resource)}`);
  if (caps.actions !== null && !caps.actions.includes(r.action.trim().toLowerCase())) add("ACTION_NOT_ALLOWED", `action "${r.action}" is not allowed by this authority`);
  const cpKey = counterpartyKey(r.counterparty);
  if (caps.counterparties !== null && !caps.counterparties.includes(cpKey)) add("COUNTERPARTY_NOT_ALLOWED", `counterparty ${cpKey} is not allowed by this authority`);
  for (const value of [r.purpose, r.scope].filter((x): x is string => typeof x === "string" && x.length > 0)) {
    if (caps.purposes !== null && !caps.purposes.includes(value.trim().toLowerCase())) add("PURPOSE_NOT_ALLOWED", `"${value}" is not a scope this authority allows`);
  }
  if (caps.approveOver !== undefined && amount > parseUnits(caps.approveOver)!) {
    add("NEEDS_OWNER_APPROVAL", `actions over ${amountLabel(caps.approveOver, caps.resource)} need the owner's approval`);
  }
  if (Date.parse(r.expiry) > Date.parse(caps.notAfter)) add("EXTENDED_EXPIRY", "the intent outlives the authority");

  let requestHash: string | null = null;
  try { requestHash = await requestHashOf(r); } catch { /* malformed canonical input already reported */ }
  return { ok: violations.length === 0, violations, chain, requestHash };
}
