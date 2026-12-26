// Starting the background loops, one at a time and on their own.
//
// They used to share one try block: an exception while starting the poller
// skipped retention, the EMS controller, reports, OTA, webhooks and everything
// after it, with a single "[poller] failed to start" line as the only trace.
import { captureError } from "./error-reporting";

export interface LoopState {
  name: string;
  started: boolean;
  error: string | null;
}

const loops = new Map<string, LoopState>();
const RETRY_MS = 30_000;

/** Start one loop. A failure is recorded, reported and retried; never thrown. */
export async function startLoop(name: string, start: () => unknown, retryMs = RETRY_MS): Promise<void> {
  try {
    await start();
    loops.set(name, { name, started: true, error: null });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error(`[boot] ${name} did not start: ${error} — trying again in ${Math.round(retryMs / 1000)} s`);
    loops.set(name, { name, started: false, error });
    captureError(e, { task: `start ${name}` });
    setTimeout(() => void startLoop(name, start, retryMs), retryMs).unref();
  }
}

export function loopStates(): LoopState[] {
  return [...loops.values()];
}
