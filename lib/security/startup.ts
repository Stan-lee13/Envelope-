/**
 * Production startup checks. Called from `instrumentation.ts` before the app serves a request.
 *
 * These are the failures that must not be discovered by an attacker:
 *
 *   • human authentication not configured, or a development bypass enabled;
 *   • gateway private keys that would be stored without encryption;
 *   • a simulated rail selected in production.
 *
 * Development is untouched: none of these conditions is fatal outside `NODE_ENV=production`.
 */
import { assertAuthConfigured } from "../auth/config";
import { assertKeyProtection } from "../keystore";

export type StartupProblem = { code: string; detail: string };
export type DeploymentMode = "browser-demo" | "server";

/**
 * Explicit deployment mode. Production must choose one; nothing falls back silently.
 *
 *   • `browser-demo` — the gateway runs in the browser (PGlite + simulator). No server database or provider
 *     credential may be configured, and server-side gateway API routes refuse real operations.
 *   • `server` — server-backed financial deployment. Requires PostgreSQL, tenant role/RLS, authentication, key
 *     protection, an explicit rail mode and a treasury mode. Fails closed when any is missing.
 */
export function deploymentMode(env: Record<string, string | undefined> = process.env): DeploymentMode | null {
  const raw = (env.ENVELOPE_DEPLOYMENT_MODE ?? "").trim().toLowerCase();
  return raw === "browser-demo" || raw === "server" ? raw : null;
}

/** Server-side secrets/credentials that must never be present in the browser-only demo mode. */
const DEMO_FORBIDDEN_ENV = [
  "DATABASE_URL", "PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET", "ENVELOPE_OPERATOR_SECRET", "CRON_SECRET", "AUDITOR_SECRET",
  "ENVELOPE_CONCORDIUM_FACILITATOR", "ENVELOPE_CONCORDIUM_FACILITATOR_TESTNET", "ENVELOPE_CONCORDIUM_FACILITATOR_MAINNET",
  "ENVELOPE_CONCORDIUM_SIGNER_URL",
] as const;

/** Every production problem, without throwing. Useful for a health page and for tests. */
export function productionSecurityProblems(env: Record<string, string | undefined> = process.env): StartupProblem[] {
  if (env.NODE_ENV !== "production") return [];

  const mode = deploymentMode(env);
  if (!mode) {
    return [{
      code: "DEPLOYMENT_MODE_NOT_SET",
      detail: "Set ENVELOPE_DEPLOYMENT_MODE explicitly in production: 'server' for a server-backed financial deployment, or 'browser-demo' for the browser-only PGlite simulator. No silent fallback is allowed.",
    }];
  }
  if (mode === "browser-demo") {
    const problems: StartupProblem[] = [];
    const configured = DEMO_FORBIDDEN_ENV.filter((name) => (env[name] ?? "").trim() !== "");
    if (configured.length) {
      problems.push({
        code: "BROWSER_DEMO_HAS_SERVER_CONFIG",
        detail: `ENVELOPE_DEPLOYMENT_MODE=browser-demo must not have server database or provider credentials configured: ${configured.join(", ")}.`,
      });
    }
    return problems;
  }

  const problems: StartupProblem[] = [];

  if (!(env.DATABASE_URL ?? "").trim()) {
    problems.push({ code: "DATABASE_URL_MISSING", detail: "ENVELOPE_DEPLOYMENT_MODE=server needs DATABASE_URL. Use browser-demo mode for the no-database simulator." });
  }

  try {
    assertAuthConfigured(env as NodeJS.ProcessEnv);
  } catch (e) {
    problems.push({ code: "AUTH_NOT_CONFIGURED", detail: (e as Error).message });
  }

  try {
    assertKeyProtection(env as NodeJS.ProcessEnv);
  } catch (e) {
    problems.push({ code: "KEYS_NOT_PROTECTED", detail: (e as Error).message });
  }

  // Belt and braces: the two bypass variables are refused by assertAuthConfigured as well, but a deployment that
  // sets only one of them must still be caught.
  if (env.AUTH_DEV_BYPASS === "1" || env.ENVELOPE_DEV_AUTH === "1") {
    problems.push({ code: "DEV_AUTH_BYPASS", detail: "A development authentication bypass is enabled in production." });
  }

  const railId = (env.ENVELOPE_RAIL_PROVIDER ?? "paypal").trim().toLowerCase() || "paypal";
  if (railId === "mock") {
    problems.push({ code: "MOCK_RAIL_IN_PRODUCTION", detail: "The mock rail is a deterministic test double; it moves no money and must not be selected in production." });
  }

  // A production deployment must say, out loud, which execution mode it is in. An unset or simulated
  // PayPal mode silently using the built-in emulator was the default that let a real deployment appear to move money.
  if (railId === "paypal") {
    const mode = (env.PAYPAL_MODE ?? "").trim().toLowerCase();
    if (mode === "simulated") {
      problems.push({ code: "PAYPAL_SIMULATED_IN_PRODUCTION", detail: "PAYPAL_MODE=simulated uses the built-in emulator; it is not a production rail and must never be selected in production." });
    } else if (mode !== "sandbox" && mode !== "live") {
      problems.push({ code: "PAYPAL_MODE_NOT_SET", detail: "Set PAYPAL_MODE explicitly to sandbox or live in production. An unset mode is not allowed to fall back to the simulator." });
    } else if (!env.PAYPAL_CLIENT_ID || !env.PAYPAL_CLIENT_SECRET) {
      problems.push({ code: "PAYPAL_CREDENTIALS_MISSING", detail: `PAYPAL_MODE=${mode} needs PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET.` });
    }
  }

  // The treasury model decides whose money backs a payout and must be chosen before any money moves.
  const treasury = (env.ENVELOPE_TREASURY_MODE ?? "").trim().toLowerCase();
  if (treasury !== "pooled" && treasury !== "allocated") {
    problems.push({ code: "TREASURY_MODE_NOT_SET", detail: "Set ENVELOPE_TREASURY_MODE to pooled or allocated in production; it is required before money can move." });
  }

  return problems;
}

/** Throw when this deployment must not serve. */
export function assertProductionSecurity(env: NodeJS.ProcessEnv = process.env): void {
  const problems = productionSecurityProblems(env);
  if (problems.length === 0) return;
  throw new Error(
    "Refusing to start: " + problems.map((p) => `${p.code}: ${p.detail}`).join(" "),
  );
}
