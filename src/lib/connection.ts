// Whether the server answers. A screen that is no longer refreshed looks
// exactly like one that is, so the page has to know, and say it.
import { useSyncExternalStore } from "react";

let lastAnswerAt = new Date();
let lostSince: Date | null = null;
const listeners = new Set<() => void>();

function set(next: Date | null): void {
  if (next === lostSince) return;
  lostSince = next;
  for (const tell of listeners) tell();
}

/** Any answer will do, a refusal too. Says whether it is the first in a while. */
export function answered(): boolean {
  const wasLost = lostSince !== null;
  lastAnswerAt = new Date();
  set(null);
  return wasLost;
}

export function notAnswered(): void {
  set(lostSince ?? lastAnswerAt);
}

const subscribe = (tell: () => void) => {
  listeners.add(tell);
  return () => void listeners.delete(tell);
};

/** When the server answered last, while it does not; else null. */
export const useLostSince = (): Date | null => useSyncExternalStore(subscribe, () => lostSince);
