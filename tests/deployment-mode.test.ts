/** Explicit deployment modes: browser-only demo and server-backed financial deployment. */
import { describe, expect, it } from "vitest";
import { deploymentMode, productionSecurityProblems } from "../lib/security/startup";

const secureServer = (): NodeJS.ProcessEnv => ({
  NODE_ENV: "production",
  ENVELOPE_DEPLOYMENT_MODE: "server",
  DATABASE_URL: "postgres://user:pass@db.example/envelope",
  AUTH_OIDC_ISSUER: "https://idp.example",
  AUTH_OIDC_CLIENT_ID: "client",
  AUTH_OIDC_CLIENT_SECRET: "secret",
  AUTH_SECRET: "a".repeat(40),
  AUTH_URL: "https://app.example",
  ENVELOPE_KEY_SECRET: "k".repeat(30),
  PAYPAL_MODE: "sandbox",
  PAYPAL_CLIENT_ID: "paypal-client",
  PAYPAL_CLIENT_SECRET: "paypal-secret",
  ENVELOPE_TREASURY_MODE: "pooled",
});

describe("deployment modes", () => {
  it("accepts only the two explicit modes, and none by default in production", () => {
    expect(deploymentMode({ ENVELOPE_DEPLOYMENT_MODE: "server" })).toBe("server");
    expect(deploymentMode({ ENVELOPE_DEPLOYMENT_MODE: "browser-demo" })).toBe("browser-demo");
    expect(deploymentMode({ ENVELOPE_DEPLOYMENT_MODE: "other" })).toBeNull();
    expect(deploymentMode({})).toBeNull();
    expect(productionSecurityProblems({ NODE_ENV: "production" }).map((p) => p.code)).toContain("DEPLOYMENT_MODE_NOT_SET");
  });

  it("lets the browser-only demo start with no server database, credentials or provider secrets", () => {
    expect(productionSecurityProblems({ NODE_ENV: "production", ENVELOPE_DEPLOYMENT_MODE: "browser-demo" })).toEqual([]);
  });

  it("refuses a browser-demo deployment that carries server database or provider credentials", () => {
    const problems = productionSecurityProblems({
      NODE_ENV: "production", ENVELOPE_DEPLOYMENT_MODE: "browser-demo",
      DATABASE_URL: "postgres://user:pass@db.example/envelope", PAYPAL_CLIENT_ID: "x",
    });
    expect(problems.map((p) => p.code)).toContain("BROWSER_DEMO_HAS_SERVER_CONFIG");
    const detail = problems.map((p) => p.detail).join(" ");
    expect(detail).toContain("DATABASE_URL");
    expect(detail).toContain("PAYPAL_CLIENT_ID");
    // Secret values are never echoed in the problem text.
    expect(detail).not.toContain("db.example");
  });

  it("still fails closed for a server-backed deployment with missing configuration", () => {
    expect(productionSecurityProblems(secureServer())).toEqual([]);
    expect(productionSecurityProblems({ ...secureServer(), DATABASE_URL: "" }).map((p) => p.code)).toContain("DATABASE_URL_MISSING");
    expect(productionSecurityProblems({ ...secureServer(), AUTH_SECRET: "" }).map((p) => p.code)).toContain("AUTH_NOT_CONFIGURED");
    expect(productionSecurityProblems({ ...secureServer(), PAYPAL_MODE: "simulated" }).map((p) => p.code)).toContain("PAYPAL_SIMULATED_IN_PRODUCTION");
    expect(productionSecurityProblems({ ...secureServer(), ENVELOPE_TREASURY_MODE: "" }).map((p) => p.code)).toContain("TREASURY_MODE_NOT_SET");
  });

  it("leaves development untouched", () => {
    expect(productionSecurityProblems({ NODE_ENV: "development" })).toEqual([]);
  });
});
