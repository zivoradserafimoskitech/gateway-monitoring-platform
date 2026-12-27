// Working off a queue of things to send, kept in the database.
//
// What goes to one receiver goes one after the other, and different receivers
// are served side by side: one that does not answer holds up only itself. Every
// replica may work on the same queue. Each thing is claimed in the database
// before it is sent, by a conditional update that only one of them can win; a
// claim that nobody finishes runs out, and the thing is sent again.
import { captureError } from "./error-reporting";

export interface Queue<Thing> {
  /** Those something is due for, `busy` ones excepted. */
  receivers: (busy: number[]) => Promise<number[]>;
  /** What goes to this receiver next, in one go: claimed for us. */
  claim: (receiver: number) => Promise<Thing[]>;
  /** Send it and record how that went. false = leave this receiver alone for now. */
  send: (receiver: number, things: Thing[]) => Promise<boolean>;
}

export interface Outbox {
  /** Send what is due; settles when what this call has started is done. */
  run: () => Promise<void>;
  /** The same, in a moment. For whoever has just put something in: what comes
   *  in together then also goes out together. */
  soon: () => void;
}

/** Long enough for what belongs together, too short for anybody to notice. */
const SOON_MS = 1_000;

export function outbox<Thing>(name: string, queue: Queue<Thing>, parallel = 20): Outbox {
  const busy = new Set<number>();
  let timer: NodeJS.Timeout | null = null;

  const serve = async (receiver: number): Promise<void> => {
    if (busy.has(receiver)) return;
    busy.add(receiver);
    try {
      for (;;) {
        const things = await queue.claim(receiver);
        if (things.length === 0 || !(await queue.send(receiver, things))) return;
      }
    } catch (err) {
      captureError(err, { task: name }); // the claim runs out, and it is tried again
    } finally {
      busy.delete(receiver);
    }
  };

  const run = async (): Promise<void> => {
    const free = parallel - busy.size;
    if (free <= 0) return;
    await Promise.all((await queue.receivers([...busy])).slice(0, free).map(serve));
  };

  const soon = (): void => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      run().catch((err) => captureError(err, { task: name }));
    }, SOON_MS);
    timer.unref();
  };

  return { run, soon };
}
