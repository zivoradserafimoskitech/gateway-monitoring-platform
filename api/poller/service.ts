// Devices that can be reached over the network (Modbus TCP): inverters with a
// LAN dongle, battery controllers and the like, without a gateway. They are
// rows in `meters` with a host.
//
// - Each has a rhythm of its own, counted from one start to the next. One that
//   does not answer is asked less and less often.
// - There is one connection for each host and port, which setpoints use too
//   (api/lib/modbus-tcp.ts).
// - Registers are read in blocks, see buildBlocks.
// - One replica polls. While the database is away nobody can tell which one:
//   the one that did goes on, and what it reads waits in files.
import type { Meter } from "@db/schema";
import { fleet, profileOf } from "../ingest/fleet";
import { judge, keep } from "../ingest/take-in";
import { guarded } from "../lib/error-reporting";
import { leaseHeld, otherReplicasAlive } from "../lib/leader";
import { closeModbusConnections, withModbus } from "../lib/modbus-tcp";
import { buildBlocks, busAddress, decodeRegisters, mapForUnit, nothingToRead } from "../modbus";
import type { Decoded } from "../telemetry/types";
import { isModbusException, nextBackoffMs } from "./backoff";

const REFRESH_MS = 30_000;
const DEFAULT_PORT = 502;

interface DeviceStats {
  polls: number;
  failures: number;
  lastOkAt: Date | null;
  lastError: string | null;
}

interface Task {
  device: Meter; // as it is now, see refreshDevices
  stopped: boolean;
  timer: NodeJS.Timeout | null;
  /** When it is asked, or was for the poll that is going on. */
  due: number;
  backoffMs: number;
  stats: DeviceStats;
}

const tasks = new Map<number, Task>();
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
  const profile = await profileOf(dev.model);
  const blocks = buildBlocks(mapForUnit(profile?.registers ?? [], dev));
  if (blocks.length === 0) throw new Error(nothingToRead(dev.model));

  const { at, decoded, refused } = await withModbus(
    { host: dev.host!, port: dev.port ?? DEFAULT_PORT, unitId: busAddress(dev) },
    async (unit) => {
      const at = Date.now(); // it may have waited for others on the same connection
      const decoded: Decoded = { values: {}, rejected: {} };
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
          for (const d of block.defs) decoded.rejected[d.key] = ["refused", null];
          continue;
        }
        const part = decodeRegisters(block.defs, buffer, block.start);
        Object.assign(decoded.values, part.values);
        Object.assign(decoded.rejected, part.rejected);
      }
      return { at, decoded, refused };
    },
    { keepOpen: keepConnections },
  );
  if (refused.length === blocks.length) throw new Error(refused.join("; "));
  // The next poll does not wait for the rules: they need the database.
  const values = keep(dev, profile, decoded, at);
  if (values) void judge(dev, profile, values, at);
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

function ask(task: Task, at: number): void {
  task.due = at;
  task.timer = setTimeout(() => void guardedRunTask(task), Math.max(0, at - Date.now()));
  task.timer.unref?.();
}

/** In the rhythm of its interval, however long the answers take. What was
 *  missed in the meantime is not made up for. */
export function nextInRhythm(due: number, now: number, intervalMs: number): number {
  return due + intervalMs * Math.max(1, Math.ceil((now - due) / intervalMs));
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
  if (task.stopped) return;
  const now = Date.now();
  ask(task, task.backoffMs > 0 ? now + task.backoffMs : nextInRhythm(task.due, now, Math.max(1, task.device.pollIntervalSec) * 1000));
}

const sameConfig = (a: Meter, b: Meter): boolean =>
  (["host", "port", "modbusAddress", "unitId", "model", "pollIntervalSec"] as const).every((key) => a[key] === b[key]);

function stop(id: number, task: Task): void {
  task.stopped = true;
  if (task.timer) clearTimeout(task.timer);
  tasks.delete(id);
}

/** Who is to be polled, as it is now. Exported for tests. */
export async function refreshDevices(): Promise<void> {
  const held = await leaseHeld("modbus-poller");
  if (held === "elsewhere") {
    if (tasks.size > 0) {
      console.log("[poller] another replica polls the devices now");
      for (const [id, task] of tasks) stop(id, task);
      closeModbusConnections();
    }
    leaderSince = null;
    return;
  }
  if (held === "unknown" && leaderSince === null) return;
  leaderSince ??= Date.now();
  const devices = [...(await fleet()).devices.values()].filter((d) => d.host !== null);
  if (held === "here") keepConnections = !(await otherReplicasAlive().catch(() => !keepConnections));

  const ids = new Set(devices.map((d) => d.id));
  for (const [id, task] of tasks) if (!ids.has(id)) stop(id, task);
  for (const device of devices) {
    const task = tasks.get(device.id);
    if (!task) {
      const added: Task = { device, stopped: false, timer: null, due: 0, backoffMs: 0, stats: { polls: 0, failures: 0, lastOkAt: null, lastError: null } };
      tasks.set(device.id, added);
      ask(added, Date.now() + (device.id % 20) * 250); // not all at the same moment
      continue;
    }
    const before = task.device;
    task.device = device;
    if (sameConfig(before, device)) continue;
    task.backoffMs = 0;
    // One that waits is asked now, and not when its old interval ends.
    if (task.due > Date.now()) {
      if (task.timer) clearTimeout(task.timer);
      ask(task, Date.now());
    }
  }
  closeModbusConnections(new Set(devices.map((d) => `${d.host}:${d.port ?? DEFAULT_PORT}`)));
}

const guardedRefresh = guarded("poller", refreshDevices);

export function startPollerService(): void {
  if (started) return;
  if (process.env.POLLER_ENABLED === "0") {
    console.log("[poller] disabled via POLLER_ENABLED=0");
    return;
  }
  started = true;
  void guardedRefresh();
  setInterval(() => void guardedRefresh(), REFRESH_MS).unref?.();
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
      port: t.device.port ?? DEFAULT_PORT,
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
