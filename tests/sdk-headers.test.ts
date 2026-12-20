/**
 * SDK request construction: typed Headers (the Vercel build failure), defaults, caller overrides, retries,
 * abort/timeout representation. Pure: a fake fetch captures exactly what the SDK sends.
 */
import { describe, expect, it } from "vitest";
import { Gateway } from "../sdk/src/gateway";
import { EnvelopeError } from "../sdk/src/errors";

type Seen = { url: string; method: string; headers: Record<string, string>; body: string | undefined; redirect?: RequestRedirect };

function recorder(responses: Array<() => Response | Promise<Response>>) {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    seen.push({
      url: input,
      method: String(init?.method),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? init.body : undefined,
      redirect: init?.redirect,
    });
    const next = responses[Math.min(seen.length - 1, responses.length - 1)]!;
    return next();
  }) as never;
  return { seen, fetchImpl };
}

const ok = (body: unknown = { ok: true }) => () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe("Gateway headers and retries", () => {
  it("sends Accept: application/json on GET and no Content-Type without a body", async () => {
    const { seen, fetchImpl } = recorder([ok()]);
    const g = new Gateway("http://gateway.test", { fetch: fetchImpl, retries: 0 });
    await g.request("GET", "/api/gateway/key");
    expect(seen[0]!.method).toBe("GET");
    expect(seen[0]!.headers).toEqual({ accept: "application/json" });
    expect(seen[0]!.headers["content-type"]).toBeUndefined();
    expect(seen[0]!.body).toBeUndefined();
  });

  it("sends JSON Content-Type on POST and preserves caller headers", async () => {
    const { seen, fetchImpl } = recorder([ok()]);
    const g = new Gateway("http://gateway.test", { fetch: fetchImpl, retries: 0 });
    await g.request("POST", "/api/bank/statement", { a: 1 }, { Authorization: "Bearer x" });
    expect(seen[0]!.headers).toMatchObject({ accept: "application/json", "content-type": "application/json", authorization: "Bearer x" });
    expect(seen[0]!.body).toBe('{"a":1}');
  });

  it("lets a caller override a default header predictably", async () => {
    const { seen, fetchImpl } = recorder([ok()]);
    const g = new Gateway("http://gateway.test", { fetch: fetchImpl, retries: 0 });
    await g.request("POST", "/api/x", { a: 1 }, { Accept: "application/vnd.custom+json", "Content-Type": "text/plain" });
    expect(seen[0]!.headers.accept).toBe("application/vnd.custom+json");
    expect(seen[0]!.headers["content-type"]).toBe("text/plain");
  });

  it("reuses the same serialized body and headers on a retry after 503", async () => {
    const { seen, fetchImpl } = recorder([
      () => new Response(JSON.stringify({ error: "busy" }), { status: 503 }),
      ok({ done: true }),
    ]);
    const g = new Gateway("http://gateway.test", { fetch: fetchImpl, retries: 1, timeoutMs: 1000 });
    const r = await g.request("POST", "/api/gateway/spend", { b: 2, a: 1 });
    expect(r.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.body).toBe(seen[0]!.body);
    expect(seen[1]!.headers).toEqual(seen[0]!.headers);
  });

  it("represents a timeout/abort as a network EnvelopeError", async () => {
    const fetchImpl = ((_input: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })) as never;
    const g = new Gateway("http://gateway.test", { fetch: fetchImpl, retries: 0, timeoutMs: 10 });
    let caught: unknown;
    try { await g.request("GET", "/api/gateway/key"); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(EnvelopeError);
    expect((caught as EnvelopeError).kind).toBe("network");
  });
});
