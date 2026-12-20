/**
 * Hardened outbound fetch for Agent Cards named by a registry record (or any untrusted URI).
 *
 * An on-chain URI is a stranger's input, not a trusted destination. This helper is the single egress policy for
 * Agent Card fetches: HTTPS only in production, no localhost or private/link-local/metadata destinations, DNS
 * results validated against the same rules, redirects followed manually with every hop validated, strict total
 * timeout, response size limit, JSON content-type and JSON object check, and no cookies or credentials forwarded.
 * Any failure is returned as `{ ok: false }`; callers turn that into `unavailable`, never a valid badge.
 */
/**
 * This module is imported by handlers that also run in the browser demo router, so it must not statically import
 * Node built-ins. DNS resolution is loaded lazily, only when a hostname actually needs resolving in Node.
 */
function isIP(value: string): 0 | 4 | 6 {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value) && value.split(".").every((p) => Number(p) <= 255)) return 4;
  if (value.includes(":")) {
    try {
      const parsed = new URL(`http://[${value}]/`);
      if (parsed.hostname.startsWith("[")) return 6;
    } catch { /* not IPv6 */ }
  }
  return 0;
}

export type SafeFetchOptions = {
  fetchImpl?: typeof fetch;
  /** Resolve a hostname to IP addresses. Injectable for tests. */
  lookup?: (hostname: string) => Promise<string[]>;
  /** Defaults to process.env.NODE_ENV === "production". */
  production?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
};

export type SafeFetchResult =
  | { ok: true; text: string; url: string }
  | { ok: false; reason: string };

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;

async function defaultLookup(hostname: string): Promise<string[]> {
  const dns = await import(/* webpackIgnore: true */ "node:dns/promises");
  const rows = await dns.lookup(hostname, { all: true, verbatim: true });
  return rows.map((r) => r.address);
}

function isPublicIpv4(ip: string): boolean {
  const parts = ip.split(".").map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false; // this network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0) return false; // IETF protocol assignments (incl. 192.0.0.0/24)
  if ((a === 198 && (b === 18 || b === 19))) return false; // benchmarking
  if (a === 198 && (b === 51 || b === 100)) return false; // documentation
  if (a === 203 && b === 0 && parts[2] === 113) return false; // documentation
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

function isPublicIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().split("%")[0]!;
  if (lower === "::" || lower === "::1") return false;
  // IPv4-mapped (::ffff:127.0.0.1) and IPv4-compatible forms: validate the embedded IPv4 address.
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPublicIpv4(mapped[1]!);
  const hexMapped = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1]!, 16), lo = parseInt(hexMapped[2]!, 16);
    const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    return isPublicIpv4(v4);
  }
  if (lower.startsWith("64:ff9b:") || lower.startsWith("2001:db8:") || lower.startsWith("2002:")) return false;
  const first = parseInt(lower.split(":")[0] || "0", 16);
  if (Number.isNaN(first)) return false;
  if (first === 0) return false; // unspecified / loopback / IPv4-compatible
  if ((first & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return false; // multicast ff00::/8
  return true;
}

/** True only for a globally routable unicast IP literal. */
export function isPublicIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPublicIpv4(ip);
  if (version === 6) return isPublicIpv6(ip);
  return false;
}

/** Validate one URL against the outbound policy. Returns the parsed URL or a reason string. */
export function validateOutboundUrl(raw: string, production: boolean): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try { url = new URL(raw); } catch { return { ok: false, reason: "not a valid URL" }; }
  if (url.username || url.password) return { ok: false, reason: "URLs with credentials are not allowed" };
  if (url.protocol === "https:") { /* allowed */ }
  else if (url.protocol === "http:" && !production) { /* allowed outside production only */ }
  else return { ok: false, reason: `scheme ${url.protocol} is not allowed` };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { ok: false, reason: "URL has no hostname" };
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) {
    return { ok: false, reason: "local hostnames are not allowed" };
  }
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(bare)) {
    return isPublicIp(bare) ? { ok: true, url } : { ok: false, reason: "destination address is not public" };
  }
  if (!host.includes(".")) return { ok: false, reason: "hostname must be fully qualified" };
  return { ok: true, url };
}

/**
 * Fetch and validate an Agent Card document from an untrusted URI. Returns only the validated JSON text.
 * Never sends cookies, credentials or authorization headers. Every redirect target is re-validated.
 */
export async function fetchAgentCardText(uri: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const production = opts.production ?? process.env.NODE_ENV === "production";
  const fetchImpl = opts.fetchImpl ?? fetch;
  const lookup = opts.lookup ?? defaultLookup;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = uri;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const checked = validateOutboundUrl(current, production);
      if (!checked.ok) return { ok: false, reason: checked.reason };
      const url = checked.url;
      const bareHost = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
      if (isIP(bareHost)) {
        if (!isPublicIp(bareHost)) return { ok: false, reason: "destination address is not public" };
      } else {
        let addresses: string[];
        try { addresses = await lookup(bareHost); } catch { return { ok: false, reason: "hostname could not be resolved" }; }
        if (addresses.length === 0) return { ok: false, reason: "hostname resolved to no address" };
        if (addresses.some((a) => !isPublicIp(a))) return { ok: false, reason: "hostname resolves to a non-public address" };
      }
      let res: Response;
      try {
        res = await fetchImpl(url.toString(), {
          method: "GET",
          redirect: "manual",
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
      } catch (e) {
        return { ok: false, reason: controller.signal.aborted ? "request timed out" : "fetch failed" };
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) return { ok: false, reason: "redirect without a location" };
        if (hop === maxRedirects) return { ok: false, reason: "too many redirects" };
        try { current = new URL(location, url).toString(); } catch { return { ok: false, reason: "invalid redirect target" }; }
        continue;
      }
      if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
      const type = (res.headers.get("content-type") ?? "").toLowerCase();
      if (!type.includes("application/json")) return { ok: false, reason: "response is not JSON" };
      const text = await readBounded(res, maxBytes);
      if (text === null) return { ok: false, reason: "response body is too large or unreadable" };
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return { ok: false, reason: "response is not valid JSON" }; }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "response is not a JSON object" };
      return { ok: true, text, url: url.toString() };
    }
    return { ok: false, reason: "too many redirects" };
  } finally {
    clearTimeout(timer);
  }
}

async function readBounded(res: Response, maxBytes: number): Promise<string | null> {
  try {
    if (!res.body) return "";
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => null); return null; }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { merged.set(c, offset); offset += c.byteLength; }
    return new TextDecoder().decode(merged);
  } catch {
    return null;
  }
}

/** The `fetchCard` callback used by badge verification: text on success, null on any unsafe or failed fetch. */
export function agentCardFetcher(opts: SafeFetchOptions = {}): (uri: string) => Promise<string | null> {
  return async (uri: string) => {
    const result = await fetchAgentCardText(uri, opts);
    return result.ok ? result.text : null;
  };
}
