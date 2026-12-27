import { atLeast, type Role } from "@contracts/roles";
import { trpc } from "@/providers/trpc";

/** What the person at the screen may do, by the rules of the server: with
 *  sign-in switched off (AUTH_REQUIRED=false) everybody may do everything. */
export function useAccess() {
  const me = trpc.auth.me.useQuery();
  const open = me.data?.authRequired === false;
  const user = me.data?.user ?? null;
  const may = (needed: Role) => open || (user !== null && atLeast(user.role, needed));
  return {
    user,
    /** Runs the plant: alarms, commands, maintenance windows. */
    canOperate: may("operator"),
    /** Sets it up: sites, devices, limits, schedules, rules. */
    canConfigure: may("engineer"),
    /** Looks after the organisation: its people, keys and records. */
    isAdmin: may("admin"),
    /** Looks at all organisations at once, as a platform administrator can. */
    wholePlatform: open || user?.isSuperadmin === true,
  };
}
