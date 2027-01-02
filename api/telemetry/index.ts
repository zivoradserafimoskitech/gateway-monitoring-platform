// Measurements: the store they are kept in, and the writer that puts them there.
import path from "node:path";
import { noteChanges } from "../events/states";
import { getTelemetryStore, storeKind, type StoreKind } from "./store";
import { BatchWriter, settingsFromEnv, type WriterStats } from "./writer";

export { getTelemetryStore };

let writer: BatchWriter | null = null;

export function getTelemetryWriter(): BatchWriter {
  if (writer) return writer;
  const walDir = process.env.TELEMETRY_WAL_DIR || path.join(process.cwd(), "data", "wal");
  writer = new BatchWriter(getTelemetryStore(), { walDir: walDir === "off" ? "" : walDir, ...settingsFromEnv() }, (changes) => void noteChanges(changes));
  writeBeforeExit(writer);
  return writer;
}

/** The orchestrator stops the process: it ends once the samples are written. */
function writeBeforeExit(w: BatchWriter): void {
  const onSignal = (signal: string) => {
    console.log(`[telemetry] ${signal}: ${w.stats.queueLength} samples are still to be written`);
    void w.drain().then(() => process.exit(0));
  };
  process.once("SIGTERM", () => onSignal("SIGTERM"));
  process.once("SIGINT", () => onSignal("SIGINT"));
}

export function getTelemetryStats(): WriterStats & { store: StoreKind } {
  return { ...getTelemetryWriter().stats, store: storeKind() };
}
