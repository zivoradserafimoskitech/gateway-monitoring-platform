// From the devices into the store, many samples at a time.
//
// Whoever receives a sample does not wait for the database. The samples of a
// second are written together, and until they are, they are also in a file: what
// had arrived is not lost when the process ends, nor when the database is away
// for longer than there is memory for. Then the oldest stay in their files only,
// and are written when it is back.
//
// A sample may be stored twice, if the process ends between the write and the
// deletion of its file. That changes neither energies nor averages much.
import fs from "node:fs";
import path from "node:path";
import type { StateChange, TelemetryRow, TelemetryStore } from "./types";

const settings = {
  /** Samples of this time are written together. */
  flushMs: 1_000,
  /** As many as one statement gets. */
  batch: 1_000,
  /** In memory; above that, only in files. */
  inMemory: 50_000,
  /** In files; above that, the oldest are given up. */
  onDiskMb: 1_024,
  /** How long the process may take to write what it has when it is stopped. */
  drainMs: 10_000,
};
export type WriterSettings = typeof settings;

export const settingsFromEnv = (): Partial<WriterSettings> =>
  Object.fromEntries(
    Object.entries({
      flushMs: process.env.TELEMETRY_FLUSH_MS,
      batch: process.env.TELEMETRY_BATCH_MAX,
      inMemory: process.env.TELEMETRY_QUEUE_MAX,
      onDiskMb: process.env.TELEMETRY_WAL_MAX_MB,
      drainMs: process.env.TELEMETRY_DRAIN_MS,
    }).flatMap(([key, v]) => (Number(v) > 0 ? [[key, Number(v)]] : [])),
  );

/** While the store does not answer: 1 s, 2 s, 4 s … */
const LONGEST_WAIT_MS = 15_000;
/** A write that takes longer is stuck, although it has not failed: a database
 *  that hangs, or the network to it, does not say so. */
const HANGS_MS = 30_000;
/** Of the samples that a database refuses, as many are kept to look at. */
const REFUSED_BYTES = 10_000_000;
const PENDING = "pending.jsonl";
const REFUSED = "refused.jsonl";
const SEGMENT = /^f-\d+-\d+\.jsonl$/;

export interface WriterStats {
  rowsWritten: number;
  flushes: number;
  retries: number;
  /** Given up, because there was no room for them any more. */
  dropped: number;
  /** Not accepted by the database, whatever was tried. */
  refused: number;
  /** In memory, waiting to be written. */
  queueLength: number;
  /** In files, of this and of an earlier process. */
  segments: number;
  onDiskBytes: number;
  lastFlushMs: number | null;
  lastError: string | null;
  /** Since when nothing can be written. */
  stuckSince: number | null;
}

/** Samples that go in and out together. */
interface Segment {
  file: string | null;
  bytes: number;
  /** What is still to be written; null while it is only in the file. */
  parts: TelemetryRow[][] | null;
}

const inParts = (rows: TelemetryRow[], size: number): TelemetryRow[][] =>
  Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class BatchWriter {
  readonly stats: WriterStats = {
    rowsWritten: 0,
    flushes: 0,
    retries: 0,
    dropped: 0,
    refused: 0,
    queueLength: 0,
    segments: 0,
    onDiskBytes: 0,
    lastFlushMs: null,
    lastError: null,
    stuckSince: null,
  };

  private readonly store: TelemetryStore;
  private readonly changed: (changes: StateChange[]) => void;
  private readonly dir: string;
  private readonly max: WriterSettings;
  private pending: TelemetryRow[] = [];
  /** Open for the samples in `pending`. */
  private log: number | null = null;
  private logBytes = 0;
  private logFailed = false;
  private seq = 0;
  private segments: Segment[] = [];
  private current: Segment | null = null;
  private running: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private readonly timer: NodeJS.Timeout;

  /** `changed` is told of the states that are others after a write. */
  constructor(
    store: TelemetryStore,
    { walDir = "", ...own }: { walDir?: string } & Partial<WriterSettings> = {},
    changed: (changes: StateChange[]) => void = () => undefined,
  ) {
    this.store = store;
    this.changed = changed;
    this.dir = walDir;
    this.max = { ...settings, ...own };
    if (this.dir) this.takeOver();
    // While nothing can be written, the files are filled: fewer to write later.
    this.timer = setInterval(() => {
      if (this.stats.stuckSince === null) this.cut();
    }, this.max.flushMs);
    this.timer.unref();
    this.start();
  }

  /** What an earlier process left behind. */
  private takeOver(): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const pending = path.join(this.dir, PENDING);
    if (fs.existsSync(pending)) fs.renameSync(pending, this.nextFile());
    for (const name of fs.readdirSync(this.dir).filter((f) => SEGMENT.test(f)).sort()) {
      const file = path.join(this.dir, name);
      this.segments.push({ file, bytes: fs.statSync(file).size, parts: null });
    }
    if (this.segments.length > 0) console.log(`[telemetry] ${this.segments.length} file(s) of samples were not written yet`);
  }

  /** Never the name of a file that an earlier process left. */
  private nextFile(): string {
    for (;;) {
      const file = path.join(this.dir, `f-${Date.now()}-${String(this.seq++).padStart(6, "0")}.jsonl`);
      if (!fs.existsSync(file)) return file;
    }
  }

  push(row: TelemetryRow): void {
    // Neither has a place in a database, and one of them in a batch would keep
    // out all the others.
    if (Number.isNaN(row.ts.getTime())) return;
    if (Object.values(row.values).some((v) => !Number.isFinite(v))) {
      row = { ...row, values: Object.fromEntries(Object.entries(row.values).filter(([, v]) => Number.isFinite(v))) };
    }
    if (this.dir) this.append(row);
    this.pending.push(row);
    this.stats.queueLength++;
    if (this.pending.length >= this.max.batch) this.cut();
  }

  private append(row: TelemetryRow): void {
    if (this.logFailed) return;
    try {
      if (this.log === null) {
        fs.mkdirSync(this.dir, { recursive: true });
        this.log = fs.openSync(path.join(this.dir, PENDING), "a");
      }
      this.logBytes += fs.writeSync(this.log, `${JSON.stringify(row)}\n`);
    } catch (e) {
      // The samples are still in memory. The next file may work again.
      this.logFailed = true;
      console.error("[telemetry] the samples could not be written to a file:", message(e));
    }
  }

  /** What has arrived until now becomes a segment. */
  private cut(): void {
    if (this.pending.length === 0) return;
    const segment: Segment = { file: null, bytes: this.logBytes, parts: [this.pending] };
    if (this.log !== null) {
      const pending = path.join(this.dir, PENDING);
      try {
        fs.closeSync(this.log);
        if (this.logFailed) fs.rmSync(pending, { force: true });
        else fs.renameSync(pending, (segment.file = this.nextFile()));
      } catch (e) {
        segment.file = null;
        console.error("[telemetry] the file of samples is gone:", message(e));
      }
    }
    this.pending = [];
    this.log = null;
    this.logBytes = 0;
    this.logFailed = false;
    this.segments.push(segment);
    this.makeRoom();
    this.start();
  }

  private rowsOf(s: Segment): number {
    return s.parts?.reduce((n, p) => n + p.length, 0) ?? 0;
  }

  private makeRoom(): void {
    const waiting = this.segments.filter((s) => s !== this.current);
    let rows = this.segments.reduce((n, s) => n + this.rowsOf(s), 0);
    for (const s of waiting) {
      if (rows <= this.max.inMemory) break;
      const its = this.rowsOf(s);
      rows -= its;
      if (s.file) s.parts = null;
      else this.giveUp(s, its);
    }
    let bytes = this.segments.reduce((n, s) => n + (s.file ? s.bytes : 0), 0);
    for (const s of waiting) {
      if (bytes <= this.max.onDiskMb * 1_000_000) break;
      if (!s.file) continue;
      bytes -= s.bytes;
      this.giveUp(s, s.parts ? this.rowsOf(s) : this.read(s.file).length);
    }
    this.count();
  }

  private giveUp(s: Segment, rows: number): void {
    this.stats.dropped += rows;
    this.done(s);
    console.error(`[telemetry] no room for more samples: ${rows} of the oldest are given up`);
  }

  private done(s: Segment): void {
    this.segments = this.segments.filter((x) => x !== s);
    if (s.file) fs.rmSync(s.file, { force: true });
  }

  private count(): void {
    const onDisk = this.segments.filter((s) => s.file);
    this.stats.queueLength = this.pending.length + this.segments.reduce((n, s) => n + this.rowsOf(s), 0);
    this.stats.segments = onDisk.length;
    this.stats.onDiskBytes = onDisk.reduce((n, s) => n + s.bytes, 0);
  }

  private read(file: string): TelemetryRow[] {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      console.error(`[telemetry] ${file} cannot be read:`, message(e));
      return [];
    }
    return text.split("\n").flatMap((line) => {
      if (!line) return [];
      try {
        const row = JSON.parse(line) as Omit<TelemetryRow, "ts"> & { ts: string };
        return [{ ...row, ts: new Date(row.ts) }];
      } catch {
        return []; // cut off in the middle, when the process ended
      }
    });
  }

  private start(): void {
    this.running ??= this.work().finally(() => {
      this.running = null;
      // One that came while the last one was being finished.
      if (this.segments.length > 0) this.start();
    });
  }

  private async work(): Promise<void> {
    let failures = 0;
    // The new ones first: they are what is looked at and decided by now.
    for (let s: Segment | undefined; (s = this.segments.find((x) => x.parts) ?? this.segments[0]); ) {
      this.current = s;
      try {
        await this.write(s);
        this.done(s);
        if (failures > 0) console.log("[telemetry] samples can be stored again");
        failures = 0;
        this.stats.stuckSince = null;
      } catch (e) {
        this.stats.retries++;
        this.stats.lastError = message(e);
        this.stats.stuckSince ??= Date.now();
        if (failures === 0) console.error(`[telemetry] samples cannot be stored, they are kept: ${message(e)}`);
        failures++;
      } finally {
        this.current = null;
        this.count();
      }
      if (failures > 0) await this.pause(Math.min(LONGEST_WAIT_MS, 500 * 2 ** failures));
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /** Write what is left of a segment. Throws when the store takes nothing. */
  private async write(s: Segment): Promise<void> {
    s.parts ??= inParts(this.read(s.file!), this.max.batch);
    for (let again: TelemetryRow | null = null; s.parts.length > 0; ) {
      const rows = s.parts[0];
      const started = Date.now();
      const hangs = setTimeout(() => {
        this.stats.stuckSince ??= started;
        this.stats.lastError = "no answer";
        console.error("[telemetry] the store does not answer, the samples are kept");
      }, HANGS_MS);
      try {
        const changes = await this.store.writeBatch(rows);
        this.stats.stuckSince = null;
        if (changes.length > 0) this.changed(changes);
      } catch (e) {
        // Is it the store, or something in these samples? If anything can be
        // written at all, they are halved until the one in question is found.
        await this.store.probe();
        if (rows.length > 1) {
          s.parts.splice(0, 1, ...inParts(rows, Math.ceil(rows.length / 2)));
        } else if (again === rows[0]) {
          s.parts.shift();
          this.refuse(rows[0], e);
        } else {
          again = rows[0];
        }
        continue;
      } finally {
        clearTimeout(hangs);
      }
      s.parts.shift();
      this.stats.rowsWritten += rows.length;
      this.stats.flushes++;
      this.stats.lastFlushMs = Date.now() - started;
      this.count();
    }
  }

  private refuse(row: TelemetryRow, e: unknown): void {
    this.stats.refused++;
    this.stats.lastError = message(e);
    console.error(`[telemetry] a sample of device ${row.meterId} was refused: ${message(e)}`);
    if (!this.dir) return;
    try {
      const file = path.join(this.dir, REFUSED);
      if (!fs.existsSync(file) || fs.statSync(file).size < REFUSED_BYTES) fs.appendFileSync(file, `${JSON.stringify({ ...row, error: message(e) })}\n`);
    } catch {
      // Counted, and in the log.
    }
  }

  /** Write what there is now. Resolves when that is done, or has failed once. */
  async flush(): Promise<void> {
    const { retries } = this.stats;
    this.cut();
    this.wake?.();
    while (this.running && this.stats.retries === retries) await Promise.race([this.running, new Promise((r) => setTimeout(r, 10))]);
  }

  /** Before the process ends. What is left then is in the files. */
  async drain(forMs = this.max.drainMs): Promise<void> {
    clearInterval(this.timer);
    this.cut();
    const until = Date.now() + forMs;
    while (this.running && Date.now() < until) {
      this.wake?.();
      await Promise.race([this.running, new Promise((r) => setTimeout(r, 250))]);
    }
  }
}
