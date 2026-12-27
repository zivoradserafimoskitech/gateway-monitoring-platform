// Who somebody is in a session: which organisation they act in, and as what.
//
// Switching to another organisation is a property of the SESSION. It used to
// rewrite users.org_id and users.role, so a switch in one window moved every
// other one, and while a platform administrator was looking at an
// organisation they were an ordinary member of it: its administrator could
// reset their password and sign in as them.
import type { Role } from "@contracts/roles";
import type { Session, User } from "@db/schema";

/** The account, with the organisation and the role it acts under in this
 *  session. `isSuperadmin` is true only while a platform administrator looks at
 *  the whole platform: inside one organisation they see that organisation. */
export interface SessionUser extends Omit<User, "role"> {
  role: Role;
  /** A platform administrator, whichever organisation they are looking at. */
  platformAdmin: boolean;
  /** The session is good for its organisation only (sessions.limited_to_org_id). */
  limited: boolean;
  /** What has to be done before anything else: replace a password somebody
   *  else chose, set up the second factor the organisation asks for. */
  pending: "password" | "mfa" | null;
}

export interface Membership {
  orgId: number;
  role: Role;
  requireMfa: boolean;
}

export function isPlatformAdmin(account: { isSuperadmin: unknown }): boolean {
  // Truthy: a raw driver hands a boolean back as 1.
  return Boolean(account.isSuperadmin);
}

/** Null when the session is no longer good for anything. */
export function actingAs(
  account: User,
  session: Pick<Session, "actingOrgId" | "limitedToOrgId" | "viaSso">,
  memberships: Membership[],
  opts: { mfaForAll?: boolean; mfaAvailable?: boolean } = {},
): SessionUser | null {
  // Not in a session that some organisation's identity provider vouched for.
  const platformAdmin = isPlatformAdmin(account) && session.limitedToOrgId === null;
  const member = (orgId: number | null) => memberships.find((m) => m.orgId === orgId);

  const seat = (): { orgId: number | null; role: Role; isSuperadmin: boolean } | null => {
    if (session.limitedToOrgId !== null) {
      const role = member(session.limitedToOrgId)?.role;
      return role ? { orgId: session.limitedToOrgId, role, isSuperadmin: false } : null;
    }
    if (platformAdmin) {
      return session.actingOrgId !== null
        ? { orgId: session.actingOrgId, role: "admin", isSuperadmin: false }
        : { orgId: account.orgId, role: "admin", isSuperadmin: true };
    }
    // Somebody removed from the organisation they were acting in goes on in
    // their own, or in any other they still belong to.
    const m = member(session.actingOrgId) ?? member(account.orgId) ?? memberships[0];
    return m ? { orgId: m.orgId, role: m.role, isSuperadmin: false } : { orgId: null, role: "viewer", isSuperadmin: false };
  };

  const at = seat();
  if (!at) return null;
  const needsMfa =
    !session.viaSso &&
    account.totpEnabled !== 1 &&
    opts.mfaAvailable !== false &&
    (opts.mfaForAll === true || member(at.orgId)?.requireMfa === true);
  return {
    ...account,
    ...at,
    platformAdmin,
    limited: session.limitedToOrgId !== null,
    pending: account.mustChangePassword && !session.viaSso ? "password" : needsMfa ? "mfa" : null,
  };
}
