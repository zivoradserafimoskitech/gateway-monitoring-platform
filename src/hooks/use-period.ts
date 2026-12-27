import { useState } from "react";
import { useNow } from "@/hooks/use-now";
import { fromLocalInput, toLocalInput } from "@/lib/time";

const TWO_HOURS_MS = 2 * 3_600_000;

/** From when until when, as typed. From now for two hours, unless somebody
 *  says otherwise: most often work begins right away. */
export function usePeriod() {
  const [from, setFrom] = useState(() => toLocalInput(new Date()));
  const [until, setUntil] = useState(() => toLocalInput(new Date(Date.now() + TWO_HOURS_MS)));
  const now = useNow();
  const [startsAt, endsAt] = [fromLocalInput(from), fromLocalInput(until)];
  const ok = startsAt !== null && endsAt !== null && endsAt > startsAt && endsAt.getTime() > now;
  return { from, setFrom, until, setUntil, startsAt, endsAt, ok, wrong: startsAt !== null && endsAt !== null && !ok };
}
