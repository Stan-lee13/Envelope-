/**
 * Hardened Agent Card egress: SSRF, redirect, DNS, timeout, size and content-type checks.
 * Pure: the fetch and DNS resolver are injected, so no real network is touched.
 */
import { describe, expect, it } from "vitest";
import { fetchAgentCardText, isPublicIp, validateOutboundUrl } from "../lib/concordium/safe-fetch";

const PUBLIC_IP = "93.184.216.34";
const publicLookup = async () => [PUBLIC_IP];
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });

describe("outbound URL policy", () => {
  it("rejects localhost, private, link-local, metadata and non-public literals", () => {
    for (const bad of [
      "http://localhost/card.json", "http://localhost./card.json", "http://foo.localhost/card.json",
      "http://127.0.0.1/card.json", "http://2130706433/card.json", "http://0x7f.0.0.1/card.json", "http://0177.0.0.1/card.json",
      "http://[::1]/card.json", "http://[::]/card.json", "http://[::ffff:127.0.0.1]/card.json", "http://[::ffff:7f00:1]/card.json",
      "http://10.0.0.1/card.json", "http://172.16.0.1/card.json", "http://192.168.1.1/card.json",
      "http://169.254.169.254/latest/meta-data/", "http://[fe80::1]/card.json", "http://[fc00::1]/card.json",
      "http://[ff02::1]/card.json", "http://224.0.0.1/card.json", "http://100.64.0.1/card.json",
    ]) {
      const v = validateOutboundUrl(bad, false);
      expect(v.ok, bad).toBe(false);
    }
    expect(isPublicIp(PUBLIC_IP)).toBe(true);
    expect(isPublicIp("8.8.8.8")).toBe(true);
    expect(isPublicIp("2606:4700:4700::1111")).toBe(true);
  });

  it("requires HTTPS in production and forbids unusual schemes and credentials everywhere", () => {
    expect(validateOutboundUrl("http://cards.example/agent.json", true).ok).toBe(false);
    expect(validateOutboundUrl("https://cards.example/agent.json", true).ok).toBe(true);
    for (const bad of ["ftp://cards.example/a.json", "file:///etc/passwd", "ipfs://bafyabc", "javascript:alert(1)", "https://user:pass@cards.example/a.json"]) {
      expect(validateOutboundUrl(bad, false).ok, bad).toBe(false);
    }
  });
});

describe("fetchAgentCardText", () => {
  it("fetches a safe public HTTPS card and sends no cookies or credentials", async () => {
    let seenHeaders: Record<string, string> = {};
    let seenRedirect: string | undefined;
    const res = await fetchAgentCardText("https://cards.example/agent.json", {
      production: true, lookup: publicLookup,
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seenHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        seenRedirect = init?.redirect;
        return json({ name: "agent", capabilities: {} });
      }) as typeof fetch,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.text).toContain("agent");
    expect(seenHeaders).toEqual({ accept: "application/json" });
    expect(seenRedirect).toBe("manual");
  });

  it("rejects a hostname that resolves to a private address before any fetch", async () => {
    let called = 0;
    const res = await fetchAgentCardText("https://cards.example/agent.json", {
      production: true,
      lookup: async () => [PUBLIC_IP, "10.1.2.3"],
      fetchImpl: (async () => { called++; return json({}); }) as typeof fetch,
    });
    expect(res.ok).toBe(false);
    expect(called).toBe(0);
  });

  it("rejects a redirect to a private destination and does not follow it", async () => {
    let called = 0;
    const res = await fetchAgentCardText("https://cards.example/agent.json", {
      production: true, lookup: publicLookup,
      fetchImpl: (async () => {
        called++;
        return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
      }) as typeof fetch,
    });
    expect(res.ok).toBe(false);
    expect(called).toBe(1);
  });

  it("validates every hop in a redirect chain and rejects a forbidden final target", async () => {
    const targets: string[] = [];
    const res = await fetchAgentCardText("https://cards.example/agent.json", {
      production: true, lookup: async (host) => (host === "second.example" ? ["192.168.0.5"] : [PUBLIC_IP]),
      fetchImpl: (async (input: RequestInfo | URL) => {
        targets.push(String(input));
        if (targets.length === 1) return new Response(null, { status: 301, headers: { location: "https://second.example/card.json" } });
        return json({ name: "should not be reached" });
      }) as typeof fetch,
    });
    expect(res.ok).toBe(false);
    expect(targets).toHaveLength(1);
  });

  it("follows a safe public redirect to a public destination", async () => {
    let hops = 0;
    const res = await fetchAgentCardText("https://cards.example/agent.json", {
      production: true, lookup: publicLookup,
      fetchImpl: (async () => {
        hops++;
        if (hops === 1) return new Response(null, { status: 302, headers: { location: "https://cdn.example/card.json" } });
        return json({ name: "agent" });
      }) as typeof fetch,
    });
    expect(res.ok).toBe(true);
    expect(hops).toBe(2);
  });

  it("refuses an oversized body, invalid JSON, a non-JSON content type and a non-object JSON body", async () => {
    const opts = { production: true, lookup: publicLookup, maxBytes: 64 };
    const big = await fetchAgentCardText("https://cards.example/a.json", { ...opts, fetchImpl: (async () => json({ name: "x".repeat(500) })) as typeof fetch });
    expect(big.ok).toBe(false);
    const badJson = await fetchAgentCardText("https://cards.example/a.json", { ...opts, maxBytes: 10_000, fetchImpl: (async () => new Response("{not json", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch });
    expect(badJson.ok).toBe(false);
    const html = await fetchAgentCardText("https://cards.example/a.json", { ...opts, maxBytes: 10_000, fetchImpl: (async () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch });
    expect(html.ok).toBe(false);
    const arr = await fetchAgentCardText("https://cards.example/a.json", { ...opts, maxBytes: 10_000, fetchImpl: (async () => json([1, 2, 3])) as typeof fetch });
    expect(arr.ok).toBe(false);
  });

  it("reports a timeout as a failed fetch", async () => {
    const res = await fetchAgentCardText("https://cards.example/a.json", {
      production: true, lookup: publicLookup, timeoutMs: 20,
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as typeof fetch,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/timed out/);
  });

  it("turns an already-aborted or rejected fetch into a refusal, never a valid card", async () => {
    const res = await fetchAgentCardText("https://cards.example/a.json", {
      production: true, lookup: publicLookup,
      fetchImpl: (async () => { throw new TypeError("connect ECONNREFUSED"); }) as typeof fetch,
    });
    expect(res.ok).toBe(false);
  });
});
