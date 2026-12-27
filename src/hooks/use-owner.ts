import { useState } from "react";
import { useAccess } from "@/hooks/use-access";

/**
 * Whose something new is. Only who looks at the whole platform chooses; what
 * the others make is their organisation's.
 *
 * `everybody`: it may also hold for every organisation, as a rule, a channel
 * or planned work can. A person or a key always belongs to one.
 */
export function useOwner({ everybody }: { everybody: boolean }) {
  const { user, wholePlatform } = useAccess();
  /** undefined = not chosen yet; null = everybody. */
  const [owner, setOwner] = useState<number | null | undefined>(undefined);
  const asked = wholePlatform && (user !== null || !everybody);
  return { asked, everybody, owner, setOwner, known: !asked || owner !== undefined };
}
