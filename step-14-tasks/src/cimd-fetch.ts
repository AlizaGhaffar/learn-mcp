/**
 * Fetch transport for Client ID Metadata Documents (CIMD) on Cloudflare Workers.
 *
 * With CIMD a client's id IS a URL (e.g. https://claude.ai/oauth/mcp-client.json),
 * so our server fetches a URL chosen by someone else. That is a classic SSRF
 * risk: a malicious client_id could point at an internal service.
 *
 * Better Auth ships a Node-only transport that resolves DNS once and pins the
 * address. Workers can't do that, but the threat is different here: a Worker's
 * fetch() leaves from Cloudflare's network, which has no route to our private
 * networks or a cloud metadata endpoint. So on top of that, this transport:
 * - allows only https on the default port, with no credentials in the URL;
 * - refuses IP-literal hosts and local / internal / single-label names;
 * - never follows redirects (they are returned to the caller, as CIMD requires);
 * - times out after 5 s and refuses bodies larger than 5 KB.
 */
const MAX_BYTES = 5 * 1024;
const TIMEOUT_MS = 5_000;
const BLOCKED_SUFFIXES = [".local", ".localhost", ".internal", ".lan", ".home", ".corp", ".intranet", ".test", ".invalid", ".example"];

export function isAllowedMetadataUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (!host.includes(".")) return false; // single-label names like "localhost" or "intranet"
  if (/^[\d.]+$/.test(host) || host.startsWith("[") || host.includes(":")) return false; // IPv4 / IPv6 literals
  if (BLOCKED_SUFFIXES.some((s) => host === s.slice(1) || host.endsWith(s))) return false;
  return true;
}

export async function safeFetchClientMetadata(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? input.url : input.toString();
  if (!isAllowedMetadataUrl(url)) {
    return new Response("client metadata URL not allowed", { status: 400 });
  }
  const res = await fetch(url, {
    ...init,
    method: "GET",
    redirect: "manual",
    signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) return res; // never follow redirects

  // Read at most MAX_BYTES, then stop.
  const reader = res.body?.getReader();
  if (!reader) return res;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      return new Response("client metadata document too large", { status: 413 });
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    body.set(c, offset);
    offset += c.byteLength;
  }
  return new Response(body, { status: res.status, headers: res.headers });
}
