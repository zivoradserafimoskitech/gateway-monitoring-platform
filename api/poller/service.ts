// Modbus TCP poller — for devices reachable directly over Ethernet/WiFi
// (inverters with LAN dongles, BESS controllers, GX devices, ...), no VoltTrade
// gateway needed. Devices are regular rows in `meters` with host/port set.
//
// Design notes:
// - One TCP client per host:port, unit-ID addressing per device (Modbus TCP
//   gateways commonly route multiple unit IDs over one socket); the same
//   connection carries setpoint writes (api/lib/modbus-tcp.ts).
// - Per-device independent poll loop at meters.pollIntervalSec with backoff.
// - Registers are grouped into read blocks (same function code, gap ≤ 8,
//   ≤ 120 words) so sparse vendor maps cost 1–3 round trips, not one per key.
// - Decoded values go through the SAME hot path as gateway traffic
//   (persistTelemetry → batch writer + liveness + alarm rules).
import { hasLease, otherReplicasAlive } from "../lib/leader";
import { closeModbusConnections, withModbus } from "../lib/modbus-tcp";
import { isNotNull } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { meters } from "@db/schema";
import type { Meter } from "@db/schema";
import { getRegisterMaps, persistTelemetry } from "../mqtt/handlers";
import { decodeRegisters, buildBlocks, busAddress, mapForUnit } from "../modbus";
import { isModbusException, nextBackoffMs } from "./backoff";
import { guarded } from "../lib/error-reporting";
import { telemetryValueRejected } from "../lib/observability";

const REFRESH_MS = 30_000;

// buildBlocks/Block/MAX_BLOCK_WORDS/MAX_GAP_WORDS moved to api/modbus.ts
// (Wave 4 / C30 T2) so the C30 transparent path shares the same block planning.
// Re-exported for existing importers (api/poller/test-connection.ts).
export { buildBlocks } from "../modbus";

interface DeviceStats {
  polls: number;
  failures: number;
  lastOkAt: Date | null;
  lastError: string | null;
}

interface Task {
  device: Meter; // refreshed on each supervisor pass
  stopped: boolean;
  timer: NodeJS.Timeout | null;
  backoffMs: number;
  stats: DeviceStats;
}

const tasks = new Map<number, Task>();
let refreshTimer: NodeJS.Timeout | null = null;
let started = false;
let leaderSince: number | null = null;

/** Since when this replica polls the devices; null = another one does. */
export const pollingSince = (): number | null => leaderSince;

/**
 * Between polls the connection stays open, unless another replica is running:
 * a device that accepts one client must then be free for the replica that has
 * a setpoint to write.
 */
let keepConnections = true;

async function pollDevice(task: Task): Promise<void> {
  const dev = task.device;
  const host = dev.host!;
  const port = dev.port ?? 502;

  const maps = await getRegisterMaps();
  const map = maps.get(dev.model);
  if (!map || map.length === 0) throw new Error(`no register map for model '${dev.model}'`);
  const unitId = busAddress(dev);
  const blocks = buildBlocks(mapForUnit(map, dev));

  const { values, refused } = await withModbus(
    { host, port, unitId },
    async (unit) => {
      const values: Record<string, number> = {};
      const refused: string[] = [];
      for (const block of blocks) {
        let buffer: Buffer;
        try {
          buffer = await unit.read(block.functionCode, block.start, block.words);
        } catch (err) {
          // One range this firmware does not have must not silence the rest of
          // the device. No answer at all is different: stop asking.
          if (!isModbusException(err)) throw err;
          refused.push(`registers ${block.start}–${block.start + block.words - 1}: ${(err as Error).message}`);
          continue;
        }
        const decoded = decodeRegisters(block.defs, buffer, block.start);
        Object.assign(values, decoded.values);
        for (const r of decoded.rejected) telemetryValueRejected(r.key);
      }
      return { values, refused };
    },
    { keepOpen: keepConnections },
  );
  if (blocks.length > 0 && refused.length === blocks.length) throw new Error(refused.join("; "));
  if (Object.keys(values).length > 0) {
    await persistTelemetry(dev, values, { poller: "tcp", host, port });
  }
  task.stats.polls++;
  task.stats.lastOkAt = new Date();
  task.stats.lastError = refused.length > 0 ? refused.join("; ") : null;
  task.backoffMs = 0;
}

// Audit wave 4: runTask already catches device-level poll failures (backoff
// stats); this wrap is for anything OUTSIDE that catch (e.g. a bug in the
// loop driver itself) — report it instead of an invisible unhandledRejection.
// Never rethrows, so the per-device loop keeps its next-cycle behavior.
const guardedRunTask = guarded("poller-task", runTask);

function scheduleNext(task: Task): void {
  if (task.stopped) return;
  const interval = Math.max(5, task.device.pollIntervalSec || 60) * 1000;
  const delay = task.backoffMs > 0 ? task.backoffMs : interval;
  task.timer = setTimeout(() => void guardedRunTask(task), delay);
  task.timer.unref?.();
}

async function runTask(task: Task): Promise<void> {
  if (task.stopped) return;
  try {
    await pollDevice(task);
  } catch (err) {
    task.stats.failures++;
    task.stats.lastError = err instanceof Error ? err.message : String(err);
    task.backoffMs = nextBackoffMs(task.backoffMs); // capped at 5 min
  }
  scheduleNext(task);
}

function sameConfig(a: Meter, b: Meter): boolean {
  return (
    a.host === b.host &&
    a.port === b.port &&
    a.modbusAddress === b.modbusAddress &&
    a.unitId === b.unitId &&
    a.model === b.model &&
    a.pollIntervalSec === b.pollIntervalSec
  );
}

/** Tear down every per-device timer (standing down, or shutting down). */
function stopAllTasks(): void {
  for (const [id, task] of tasks) {
    task.stopped = true;
    if (task.timer) clearTimeout(task.timer);
    tasks.delete(id);
  }
  closeModbusConnections();
}

async function refreshDevices(): Promise<void> {
  // Only one replica may poll. Two replicas polling the same direct-TCP device
  // write duplicate telemetry rows for the same instant. docs/ha.md used to
  // call this an honest limit that had to be managed by hand with
  // POLLER_ENABLED=0 on the second replica; the lease does it automatically,
  // and hands polling over if the holder dies.
  if (!(await hasLease("modbus-poller"))) {
    if (tasks.size) {
      console.log("[poller] another replica holds the poll lease — standing down");
      stopAllTasks();
    }
    leaderSince = null;
    return;
  }
  leaderSince ??= Date.now();
  const db = getDb();
  let rows: Meter[] = [];
  try {
    rows = await db.select().from(meters).where(isNotNull(meters.host));
    keepConnections = !(await otherReplicasAlive());
  } catch (err) {
    console.error("[poller] device refresh failed:", err instanceof Error ? err.message : err);
    return;
  }
  const seen = new Set<number>();
  for (const dev of rows) {
    seen.add(dev.id);
    const existing = tasks.get(dev.id);
    if (existing) {
      if (!sameConfig(existing.device, dev)) existing.backoffMs = 0;
      existing.device = dev; // the next poll uses the row as it is now
    } else {
      const task: Task = {
        device: dev,
        stopped: false,
        timer: null,
        backoffMs: 0,
        stats: { polls: 0, failures: 0, lastOkAt: null, lastError: null },
      };
      tasks.set(dev.id, task);
      // Stagger first polls to avoid a thundering herd on startup
      task.timer = setTimeout(() => void guardedRunTask(task), (dev.id % 20) * 250);
      task.timer.unref?.();
    }
  }
  for (const [id, task] of tasks) {
    if (!seen.has(id)) {
      task.stopped = true;
      if (task.timer) clearTimeout(task.timer);
      tasks.delete(id);
    }
  }
  closeModbusConnections(new Set(rows.map((d) => `${d.host}:${d.port ?? 502}`)));
}

export function startPollerService(): void {
  if (started) return;
  if (process.env.POLLER_ENABLED === "0") {
    console.log("[poller] disabled via POLLER_ENABLED=0");
    return;
  }
  started = true;
  void refreshDevices();
  refreshTimer = setInterval(() => void refreshDevices(), REFRESH_MS);
  refreshTimer.unref?.();
  console.log("[poller] Modbus TCP poller started");
}

export function getPollerStatus() {
  return {
    running: started,
    devices: [...tasks.values()].map((t) => ({
      id: t.device.id,
      orgId: t.device.orgId,
      name: t.device.name,
      host: t.device.host,
      port: t.device.port ?? 502,
      unitId: busAddress(t.device),
      model: t.device.model,
      intervalSec: t.device.pollIntervalSec,
      polls: t.stats.polls,
      failures: t.stats.failures,
      lastOkAt: t.stats.lastOkAt,
      lastError: t.stats.lastError,
      backoffMs: t.backoffMs,
    })),
  };
}
