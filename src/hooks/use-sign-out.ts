import { setSessionToken, trpc } from "@/providers/trpc";

/** Ends the session and starts the page afresh: what the one before has seen
 *  is not for the next one at this screen. */
export function useSignOut(): () => void {
  const logout = trpc.auth.logout.useMutation({
    // Not when it fails: the session goes on, and only the server can end it.
    // A page that looks signed out would be left open for whoever comes next.
    onSuccess: () => {
      setSessionToken(null);
      window.location.assign("/");
    },
  });
  return () => logout.mutate();
}
