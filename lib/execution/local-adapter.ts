/**
 * Deterministic local execution adapter — a simulation, not a real external action.
 *
 * It exists so the execution protocol can be tested and demonstrated end to end without a payment
 * provider, credentials, funds or network. It never leaves the process and is always labelled as a
 * simulation. Evidence it returns is simulation evidence and must never be presented as proof that
 * something happened outside this process.
 *
 * Failure modes are injected, not simulated by luck: tests can make the next call fail, be
 * ambiguous (in doubt), or settle at a lower actual cost than the reserved maximum.
 */
import * as E from "../envelope/core";
import type { ExecutionContext, ExecutionAdapter } from "./adapter";
import { parseUnits, type ExecutionEvidence, type ExecutionResource, type PermitBody } from "./types";

export type LocalOutcome =
  /** `missingEvidence: true` is a deliberately invalid result, to prove the engine treats missing evidence as in doubt. */
  | { status: "executed"; actualAmount?: string; missingEvidence?: true }
  | { status: "failed"; detail?: string }
  | { status: "in_doubt"; detail?: string; resolveAs?: "executed" | "failed"; actualAmount?: string };

type Pending = { outcome: "executed" | "failed"; actualAmount?: string; resource: ExecutionResource; maxAmount: string };

export class LocalExecutor implements ExecutionAdapter {
  readonly id = "local";
  readonly label = "Deterministic local executor (simulation: no external effect)";
  readonly mode = "simulated" as const;
  readonly capabilities: ReadonlySet<string> = new Set([
    "execute.api_call", "execute.compute", "execute.payment_simulation", "execute.resource",
  ]);
  readonly idempotency = {
    sameReferenceIsSameOperation: true,
    retryWhileInFlight: true,
    lookupByReference: true,
    note: "The local simulator records each execution reference for the life of the process and returns the same evidence for the same reference.",
  } as const;

  private next: LocalOutcome | null = null;
  private readonly records = new Map<string, ExecutionEvidence | null>();
  private readonly pending = new Map<string, Pending>();

  /** Tests: choose the outcome of the next execute call. */
  setNext(o: LocalOutcome | null): void { this.next = o; }
  /** Tests: make the next call ambiguous. `resolveAs` lets a later lookup confirm or deny it. */
  inDoubtNext(o: { resolveAs?: "executed" | "failed"; actualAmount?: string } = {}): void {
    this.next = { status: "in_doubt", detail: "simulated timeout: the outcome is unknown", ...o };
  }
  /** Tests: what a later lookup finds for an in-doubt execution, or null if still unknown. */
  resolve(executionRef: string, result: "executed" | "failed" | null, actualAmount?: string): void {
    const prev = this.pending.get(executionRef);
    if (!prev) return;
    if (result === null) { this.records.set(executionRef, null); return; }
    this.records.set(executionRef, {
      status: result,
      providerRef: result === "executed" ? `local_${executionRef.slice(-12)}` : null,
      actualCost: result === "executed" ? { amount: actualAmount ?? prev.actualAmount ?? prev.maxAmount, resource: prev.resource } : null,
      providerStatus: result === "executed" ? "LOCAL_SIMULATED_OK" : "LOCAL_SIMULATED_FAILED",
      detail: result === "executed" ? "confirmed by the local simulator on lookup" : "the local simulator confirms nothing ran",
      executedAt: new Date().toISOString(),
    });
    this.pending.delete(executionRef);
  }
  /** Tests: forget every record and injection. */
  reset(): void {
    this.next = null;
    this.records.clear();
    this.pending.clear();
  }

  async execute(permit: PermitBody, _context: ExecutionContext = {}): Promise<ExecutionEvidence> {
    const outcome: LocalOutcome = this.next ?? { status: "executed", actualAmount: permit.maxAmount };
    this.next = null;
    const at = new Date().toISOString();
    const ref = permit.executionRef;
    if (outcome.status === "failed") {
      const evidence: ExecutionEvidence = {
        status: "failed", providerRef: null, actualCost: null, providerStatus: "LOCAL_SIMULATED_FAILED",
        detail: outcome.detail ?? "the local simulator refused the action", executedAt: at,
      };
      this.records.set(ref, evidence);
      return evidence;
    }
    if (outcome.status === "in_doubt") {
      this.pending.set(ref, { outcome: outcome.resolveAs ?? "executed", ...(outcome.actualAmount ? { actualAmount: outcome.actualAmount } : {}), resource: permit.resource, maxAmount: permit.maxAmount });
      this.records.set(ref, null);
      return {
        status: "in_doubt", providerRef: null, actualCost: null, providerStatus: "LOCAL_SIMULATED_IN_DOUBT",
        detail: outcome.detail ?? "simulated timeout: the outcome is unknown", executedAt: at,
      };
    }
    if (outcome.missingEvidence) {
      // Claimed executed, but no cost at all. The engine must not accept this as proof of cost.
      return { status: "executed", providerRef: `local_${ref.slice(-12)}`, actualCost: null, providerStatus: "LOCAL_SIMULATED_NO_EVIDENCE", executedAt: at };
    }
    const actual = outcome.actualAmount ?? permit.maxAmount;
    if (parseUnits(actual) === null) throw new Error("local adapter: invalid actual amount");
    const evidence: ExecutionEvidence = {
      status: "executed",
      providerRef: `local_${(await E.sha256(ref)).slice(0, 16)}`,
      actualCost: { amount: actual, resource: permit.resource },
      providerStatus: "LOCAL_SIMULATED_OK",
      detail: "simulated execution: no external effect occurred",
      executedAt: at,
    };
    this.records.set(ref, evidence);
    return evidence;
  }

  async lookup(executionRef: string): Promise<ExecutionEvidence | null> {
    return this.records.get(executionRef) ?? null;
  }
}

let singleton: LocalExecutor | null = null;
export function localExecutionAdapter(): LocalExecutor {
  if (!singleton) singleton = new LocalExecutor();
  return singleton;
}
export function forgetLocalExecutionAdapter(): void { singleton = null; }
