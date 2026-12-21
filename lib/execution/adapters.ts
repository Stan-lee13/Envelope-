/**
 * Which execution adapter this deployment uses.
 *
 * Like the rail registry: one place decides, everything downstream asks for `executionAdapter()`.
 * The default is the deterministic local simulator; a deployment can choose another with
 * `ENVELOPE_EXECUTION_ADAPTER`, and a partner adapter registers itself with `registerExecutionAdapter`.
 * An unknown id is an error, never a silent fallback.
 */
import type { AdapterFactory, ExecutionAdapter } from "./adapter";
import { localExecutionAdapter } from "./local-adapter";

const factories = new Map<string, AdapterFactory>();
factories.set("local", () => localExecutionAdapter());
const instances = new Map<string, ExecutionAdapter>();
let override: ExecutionAdapter | null = null;

export function registerExecutionAdapter(id: string, factory: AdapterFactory): void {
  if (!id) throw new Error("An execution adapter needs an id.");
  factories.set(id, factory);
  instances.delete(id);
}

export function executionAdapterIds(): string[] { return [...factories.keys()]; }

export function configuredExecutionAdapterId(): string {
  return (process.env.ENVELOPE_EXECUTION_ADAPTER ?? "local").trim().toLowerCase() || "local";
}

export function resolveExecutionAdapter(id: string = configuredExecutionAdapterId()): ExecutionAdapter {
  if (override && override.id === id) return override;
  const cached = instances.get(id);
  if (cached) return cached;
  const factory = factories.get(id);
  if (!factory) throw new Error(`Unknown execution adapter "${id}". Known adapters: ${executionAdapterIds().join(", ")}.`);
  const adapter = factory();
  instances.set(id, adapter);
  return adapter;
}

/** The adapter this deployment uses. */
export const executionAdapter = (id?: string): ExecutionAdapter => resolveExecutionAdapter(id);

/** Find an adapter that declares `capability`, or null when none does. The local adapter is the fallback match. */
export function adapterForCapability(capability: string, preferredId?: string): ExecutionAdapter | null {
  const candidates = preferredId ? [preferredId] : [configuredExecutionAdapterId(), ...executionAdapterIds().filter((x) => x !== configuredExecutionAdapterId())];
  for (const id of candidates) {
    try {
      const a = resolveExecutionAdapter(id);
      if (a.capabilities.has(capability)) return a;
    } catch { /* unknown id: try the next */ }
  }
  return null;
}

/** Tests: inject an adapter, or null to go back to configuration. */
export function setExecutionAdapterForTesting(adapter: ExecutionAdapter | null): void {
  override = adapter;
  instances.clear();
}
export function forgetExecutionAdapters(): void {
  override = null;
  instances.clear();
}
