// Requests to addresses that people have given: webhooks, and the endpoints of
// an identity provider. Without a guard anybody who may set up a channel could
// point it at the cloud's metadata service or an internal host, and read from
// "delivered" or "failed" what is there.
//
// Private addresses are refused. An installation that legitimately posts to a
// collector of its own sets WEBHOOK_ALLOW_PRIVATE=true.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net, { type LookupFunction } from "node:net";

export class BlockedEgressError extends Error {}

const allowPrivate = () => process.env.WEBHOOK_ALLOW_PRIVATE === "true";

function ipv4IsPrivate(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 0) return true; // "this network"
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0) return true; // IETF protocol assignments
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function ipv6IsPrivate(ip: string): boolean {
  const s = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (s === "::" || s === "::1") return true;
  // IPv4-mapped (::ffff:10.0.0.1) inherits the IPv4 verdict.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) return ipv4IsPrivate(mapped[1]);
  const head = parseInt(s.split(":")[0] || "0", 16);
  if ((head & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if ((head & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((head & 0xff00) === 0xff00) return true; // multicast
  return false;
}

export function isPrivateAddress(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) return ipv4IsPrivate(ip);
  if (v === 6) return ipv6IsPrivate(ip);
  return true; // not an address we can reason about — refuse
}

const PRIVATE = "The address leads into a private network";

/** An IPv6 address stands in brackets in a URL. */
const bare = (hostname: string): string => hostname.replace(/^\[|\]$/g, "");

/**
 * Validate shape only (no DNS). Safe to call from input validation, where a
 * blocking lookup per keystroke is undesirable.
 */
export function parseEgressUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlockedEgressError("Give the full address, starting with https://");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowPrivate())) {
    throw new BlockedEgressError("The address must start with https://");
  }
  if (url.username || url.password) {
    throw new BlockedEgressError("The address must not hold a user name or a password");
  }
  if (!allowPrivate() && net.isIP(bare(url.hostname)) && isPrivateAddress(bare(url.hostname))) {
    throw new BlockedEgressError(PRIVATE);
  }
  return url;
}

/** Every address of a name has to be a public one. */
function checkAddresses(hostname: string, addresses: Array<{ address: string }>): void {
  if (addresses.length === 0) throw new BlockedEgressError(`There is no host ${hostname}`);
  if (!allowPrivate() && addresses.some((a) => isPrivateAddress(a.address))) throw new BlockedEgressError(PRIVATE);
}

/** Looks a name up once, for the check and for the connection: looked up a
 *  second time it could lead elsewhere. */
const checkedLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    try {
      if (err && err.code !== "ENOTFOUND") throw err; // the name service itself failed: worth another try
      checkAddresses(hostname, err ? [] : addresses);
    } catch (e) {
      return callback(e as NodeJS.ErrnoException, "");
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

export interface Outgoing {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** How much of the answer is of interest; the rest is not read. */
  maxBytes?: number;
}

export interface Answer {
  status: number;
  body: string;
  /** "Come back in …", for 429 and 503. */
  retryAfterMs: number | null;
}

function retryAfter(header: string | undefined): number | null {
  if (!header) return null;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * A request to an address a person has given. Redirects are not followed: they
 * lead to an address that nobody has checked.
 */
export async function request(
  raw: string,
  { method = "POST", headers = {}, body, timeoutMs = 10_000, maxBytes = 8 * 1024 }: Outgoing = {},
): Promise<Answer> {
  const url = parseEgressUrl(raw);
  const client = url.protocol === "https:" ? https : http;
  return new Promise<Answer>((resolve, reject) => {
    const req = client.request(url, {
      method,
      headers: body === undefined ? headers : { "content-length": String(Buffer.byteLength(body)), ...headers },
      lookup: checkedLookup,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const failed = (err: Error): void =>
      reject(err.name === "AbortError" || err.name === "TimeoutError" ? new Error(`no answer within ${timeoutMs / 1000} s`) : err);
    req.on("error", failed);
    req.on("response", (res) => {
      const parts: Buffer[] = [];
      let size = 0;
      const done = (): void =>
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(parts).subarray(0, maxBytes).toString("utf8"),
          retryAfterMs: retryAfter(res.headers["retry-after"]),
        });
      res.on("data", (part: Buffer) => {
        parts.push(part);
        size += part.length;
        if (size < maxBytes) return;
        done();
        res.destroy();
      });
      res.on("end", done);
      res.on("error", failed);
    });
    req.end(body);
  });
}
