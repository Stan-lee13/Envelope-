/**
 * Conversion provider registry.
 *
 * Only the deterministic mock provider is registered for Phase 2. Phase 3 registers a partner adapter
 * whose factory refuses to run without explicit credentials; an unknown or unconfigured id is always an
 * error, never a fallback to another provider.
 */
import { MockConversionProvider } from "./mock-provider";
import { flutterwaveConfigFromEnv } from "./flutterwave-provider";
import type { ConversionProvider } from "./types";
import { ConversionError } from "./types";

export type ConversionProviderFactory = () => ConversionProvider;

const factories = new Map<string, ConversionProviderFactory>();
const instances = new Map<string, ConversionProvider>();

factories.set("mock", () => new MockConversionProvider());
// Phase 3 adapter boundary. It can only run with approved credentials AND a verified wire transport; without
// both it refuses rather than guessing endpoints or falling back to the mock provider.
factories.set("flutterwave", () => {
  flutterwaveConfigFromEnv();
  throw new ConversionError("PROVIDER_NOT_CONFIGURED", "Flutterwave has no verified wire transport configured. Register an approved transport after sandbox credentials are issued; the adapter boundary is in lib/conversion/flutterwave-provider.ts.", 503);
});

export function registerConversionProvider(id: string, factory: ConversionProviderFactory): void {
  if (!id || !id.trim() || id !== id.trim().toLowerCase()) throw new ConversionError("INVALID_PROVIDER", "A conversion provider needs a lowercase id with no surrounding spaces.");
  factories.set(id, factory);
  instances.delete(id);
}

export function listConversionProviders(): string[] {
  return [...factories.keys()].sort();
}

export function getConversionProvider(id = "mock"): ConversionProvider {
  if (!id) throw new ConversionError("INVALID_PROVIDER", "A conversion needs a provider id.");
  const cached = instances.get(id);
  if (cached) return cached;
  const factory = factories.get(id);
  if (!factory) throw new ConversionError("UNKNOWN_PROVIDER", `Unknown conversion provider ${JSON.stringify(id)}. Known providers: ${listConversionProviders().join(", ")}.`);
  let p: ConversionProvider;
  try {
    p = factory();
  } catch (e) {
    if (e instanceof ConversionError) throw e;
    throw new ConversionError("PROVIDER_NOT_CONFIGURED", `${id} is not configured: ${e instanceof Error ? e.message : String(e)}`, 503);
  }
  instances.set(id, p);
  return p;
}

/** What this deployment can say about each registered provider, without pretending an unconfigured one is ready. */
export function describeConversionProviders() {
  return listConversionProviders().map((id) => {
    try {
      const p = getConversionProvider(id);
      return {
        id, label: p.label, mode: p.mode, live: p.live, configured: true,
        capabilities: { pairs: [...p.capabilities.pairs], quote: p.capabilities.quote, execute: p.capabilities.execute, readBack: p.capabilities.readBack, reversal: p.capabilities.reversal, note: p.capabilities.note },
        error: null as string | null,
      };
    } catch (e) {
      return { id, label: id, mode: null, live: false, configured: false, capabilities: null, error: e instanceof Error ? e.message : "Not configured." };
    }
  });
}

/** Tests: remove cached provider instances so a fresh environment/config is read. */
export function forgetConversionProviders(): void {
  instances.clear();
}
