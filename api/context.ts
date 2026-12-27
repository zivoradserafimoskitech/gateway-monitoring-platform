import type { FetchCreateContextFnOptions } from "@trpc/server/adapters/fetch";
import type { SessionUser } from "./auth/acting";
import { SESSION_COOKIE, userForToken } from "./lib/auth";
import { clientAddress, sentByOwnPage } from "./lib/request";

export type TrpcContext = {
  req: Request;
  resHeaders: Headers;
  user: SessionUser | null;
  sessionToken: string | null;
  /** The caller's address, as far as it can be known (lib/request.ts). */
  ip: string | null;
};

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k !== name) continue;
    try {
      return decodeURIComponent(rest.join("="));
    } catch {
      return null; // not one of ours
    }
  }
  return null;
}

export const cookieOf = (req: Request, name: string) => readCookie(req.headers.get("cookie"), name);

/** The session a request carries: a cookie, or a header where a page inside
 *  somebody else's page gets no cookies (auth.login, `embedded`). */
export function sessionTokenOf(req: Request): string | null {
  const header = req.headers.get("x-session-token");
  if (header && /^[a-f0-9]{64}$/i.test(header)) return header;
  const cookie = cookieOf(req, SESSION_COOKIE);
  if (cookie && req.method !== "GET" && !sentByOwnPage(req)) {
    console.warn(`[auth] ${req.headers.get("origin")} is not a page of this app: its request is treated as not signed in`);
    return null;
  }
  return cookie;
}

export async function createContext(
  opts: Pick<FetchCreateContextFnOptions, "req" | "resHeaders">,
  socketAddress?: string | null,
): Promise<TrpcContext> {
  const base = { req: opts.req, resHeaders: opts.resHeaders, ip: clientAddress(opts.req, socketAddress) };
  // v7/C1: AUTH_REQUIRED=false keeps the open demo mode (dev only).
  if (process.env.AUTH_REQUIRED === "false") return { ...base, user: null, sessionToken: null };
  const token = sessionTokenOf(opts.req);
  let user: SessionUser | null = null;
  try {
    user = await userForToken(token);
  } catch (e) {
    // auth backend hiccup must not take the API down; treat as anonymous
    console.warn("[auth] session lookup failed:", e instanceof Error ? e.message : e);
  }
  return { ...base, user, sessionToken: token };
}
