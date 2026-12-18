/**
 * Network guards for the local API.
 *
 * These checks decide whether a request may even reach the handlers. They are
 * deliberately independent of authentication: CORS and Origin/Host checks are
 * NOT authentication, they only stop browsers and DNS-rebinding from reaching
 * the API at all. The token requirement is enforced separately.
 */

/** Strictly loopback: these names never reach a network interface. */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Wildcard bind addresses. They are NOT loopback (binding them exposes the
 * server to the network), but a local request may legitimately be addressed to
 * them, so the Host-header check tolerates them.
 */
const WILDCARD_BIND_HOSTNAMES = new Set(['0.0.0.0', '::', '[::]']);

/** Strip brackets and the port from a `Host` header value. */
export function splitHostHeader(hostHeader: string | undefined | null): string | null {
  if (!hostHeader) return null;
  const value = hostHeader.trim().toLowerCase();
  if (!value) return null;

  // IPv6 literal: [::1]:3000
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end === -1) return null;
    return value.slice(1, end);
  }

  const colon = value.lastIndexOf(':');
  return colon === -1 ? value : value.slice(0, colon);
}

export function isLoopbackHostname(hostname: string | undefined | null): boolean {
  if (!hostname) return false;
  const value = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (LOOPBACK_HOSTNAMES.has(value)) return true;
  // The whole 127.0.0.0/8 block is loopback on every supported platform.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
}

/** True for `0.0.0.0` / `::`, i.e. "listen on every interface". */
export function isWildcardBindHostname(hostname: string | undefined | null): boolean {
  if (!hostname) return false;
  return WILDCARD_BIND_HOSTNAMES.has(hostname.trim().toLowerCase());
}

/**
 * True when the `Host` header addresses this machine.
 *
 * An absent header is treated as allowed: real HTTP/1.1 clients always send it,
 * and synthetic requests (tests, embedded callers) do not. A browser cannot
 * omit `Host`, so DNS-rebinding is still blocked.
 */
export function isAllowedHostHeader(hostHeader: string | undefined | null): boolean {
  if (!hostHeader) return true;
  const host = splitHostHeader(hostHeader);
  if (!host) return false;
  return isLoopbackHostname(host) || isWildcardBindHostname(host);
}

/**
 * True when a browser `Origin` may talk to the API.
 *
 * - no Origin (CLI, IDE, curl): allowed — authentication still applies;
 * - `null` (file:// pages, sandboxed iframes, data: URLs): rejected;
 * - any loopback http(s) origin (dashboard UI server, Vite dev server): allowed;
 * - explicit allow-list entries are always allowed;
 * - everything else: rejected.
 */
export function isAllowedOrigin(
  origin: string | undefined | null,
  extraOrigins: string[] = []
): boolean {
  if (origin === undefined || origin === null) return true;

  const value = origin.trim();
  if (!value) return false;
  if (value.toLowerCase() === 'null') return false;
  if (extraOrigins.includes(value)) return true;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return isLoopbackHostname(parsed.hostname);
}

/**
 * `Sec-Fetch-Site: cross-site` means a browser initiated the request from a
 * different site. Non-browser clients do not send this header at all.
 */
export function isCrossSiteBrowserRequest(secFetchSite: string | undefined | null): boolean {
  if (!secFetchSite) return false;
  return secFetchSite.trim().toLowerCase() === 'cross-site';
}

/** Route-level policy: only liveness and CORS preflight stay unauthenticated. */
export function isPublicRoute(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  if (verb === 'OPTIONS') return true;
  return verb === 'GET' && path === '/health';
}
