// The end of every way in: a session, its cookie, and an entry in the record.
import type { User } from "@db/schema";
import { recordAudit } from "../lib/audit";
import {
  clearLegacyCookieHeader,
  cookieHeader,
  createSession,
  isSecureReq,
  pruneExpiredSessions,
} from "../lib/auth";
import type { TrpcContext } from "../context";
import { deviceCookieHeader } from "./login-limits";
import { isPlatformAdmin } from "./acting";

type From = Pick<TrpcContext, "req" | "ip">;

/** The address may belong to nobody; then the record is the platform's. */
export async function recordSignIn(
  from: From,
  who: { id?: number; email: string; orgId?: number | null; isSuperadmin?: unknown },
  procedure: string,
  outcome: string,
): Promise<void> {
  await recordAudit(from, {
    userId: who.id ?? null,
    email: who.email,
    // Who administers the platform, and from where, is not for the
    // administrators of whichever organisation they happen to be listed in.
    orgId: isPlatformAdmin({ isSuperadmin: who.isSuperadmin }) ? null : (who.orgId ?? null),
    procedure,
    summary: outcome,
  });
}

export interface SignedIn {
  token: string;
  /** Set-Cookie headers, in the order they have to be sent. */
  cookies: string[];
}

export async function signIn(
  from: From,
  user: User,
  how: { procedure: string; note?: string; viaSso?: boolean; limitedToOrgId?: number | null },
): Promise<SignedIn> {
  const { token, expiresAt } = await createSession(user.id, how);
  void pruneExpiredSessions().catch(() => {});
  await recordSignIn(
    from,
    how.limitedToOrgId ? { ...user, orgId: how.limitedToOrgId } : user,
    how.procedure,
    `OK${how.note ? `: ${how.note}` : ""}`,
  );
  const secure = isSecureReq(from.req);
  const device = deviceCookieHeader(user.email, secure);
  return {
    token,
    cookies: [
      ...(secure ? [clearLegacyCookieHeader()] : []),
      cookieHeader(token, expiresAt, secure),
      ...(device ? [device] : []),
    ],
  };
}

