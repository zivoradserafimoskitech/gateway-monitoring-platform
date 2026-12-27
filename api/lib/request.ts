// Where a request came from.

/** Proxies of ours in front of the app: one, nginx in docker-compose.prod.yml. */
function proxyHops(): number {
  const n = Number.parseInt(process.env.TRUSTED_PROXY_HOPS ?? "1", 10);
  return Number.isFinite(n) && n >= 0 ? n : 1;
}

/**
 * The caller's address, for the audit log and the sign-in limits.
 *
 * Every proxy appends the address it was called from to X-Forwarded-For. Only
 * the last entries, one for each proxy of ours, are true; what stands before
 * them was written by the caller, who may write anything.
 */
export function clientAddress(req: Request, socketAddress?: string | null): string | null {
  const forwarded = (req.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  const hops = proxyHops();
  const chain = hops === 0 ? [socketAddress ?? ""] : [...forwarded, socketAddress ?? ""];
  const address = chain[chain.length - 1 - hops] ?? chain[0];
  // An IPv4 caller on a socket that also speaks IPv6.
  return address.replace(/^::ffff:(?=\d+\.)/i, "").slice(0, 45) || null;
}

/** The other end of the connection, where the server hands it over (Hono on
 *  Node does; the development server and the tests do not). */
export function socketAddress(c: { env: unknown }): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? null;
}

/**
 * Was this sent by a page of this app? A page of another site can make the
 * browser send a request here, with this site's cookie on it; what it cannot do
 * is hide which page it was. Host names are compared, not ports: the proxy
 * passes Host on without one.
 */
export function sentByOwnPage(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) return true; // not a browser, or a link
  let page: string;
  try {
    page = new URL(origin).hostname;
  } catch {
    return false; // "null": a page that hides where it is from
  }
  const own = [new URL(`http://${req.headers.get("host") ?? new URL(req.url).host}`).hostname];
  const configured = process.env.PUBLIC_URL?.trim();
  if (configured) own.push(new URL(configured).hostname);
  return own.includes(page);
}
