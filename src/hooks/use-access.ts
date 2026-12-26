import { trpc } from "@/providers/trpc";

/** What the person at the screen may do, by the rules of the server: with
 *  sign-in switched off (AUTH_REQUIRED=false) everybody may do everything. */
export function useAccess() {
  const me = trpc.auth.me.useQuery();
  const open = me.data?.authRequired === false;
  const role = me.data?.user?.role;
  return {
    isAdmin: open || role === "admin",
    canWrite: open || role === "admin" || role === "operator",
  };
}
