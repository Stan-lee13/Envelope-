/**
 * Execution adapter contract: the bridge between the authority engine and the outside world.
 *
 * A payment rail is one kind of execution adapter. A deterministic local executor is another. An
 * adapter declares the capabilities it supports and must refuse a permit for a capability it does
 * not have. It returns evidence of what happened, never a promise based on its own belief.
 *
 * The engine never gives an adapter a credential; the adapter (or the customer's own runtime)
 * holds whatever credentials the external action needs. An agent holds only a signed permit.
 */
import type { ExecutionEvidence, ExecutionIntentBody, PermitBody, SignedPermit } from "./types";

export type ExecutionContext = {
  intent?: ExecutionIntentBody;
  metadata?: Record<string, unknown>;
  /** Customer-controlled credentials or a signer reference. Never stored by the engine. */
  credentials?: Record<string, string>;
};

export type ExecutionIdempotency = {
  sameReferenceIsSameOperation: boolean;
  retryWhileInFlight: boolean;
  lookupByReference: boolean;
  note: string;
};

export interface ExecutionAdapter {
  readonly id: string;
  readonly label: string;
  /** `simulated` and `mock` never leave the process. */
  readonly mode: "live" | "sandbox" | "simulated" | "mock";
  readonly capabilities: ReadonlySet<string>;
  readonly idempotency: ExecutionIdempotency;
  /** Perform the action authorized by `permit`. Must not widen amount, resource or counterparty. */
  execute(permit: PermitBody, context: ExecutionContext): Promise<ExecutionEvidence>;
  /** Re-read what happened for a reference, or null when the adapter cannot confirm either way. */
  lookup(executionRef: string): Promise<ExecutionEvidence | null>;
}

export type AdapterFactory = () => ExecutionAdapter;
