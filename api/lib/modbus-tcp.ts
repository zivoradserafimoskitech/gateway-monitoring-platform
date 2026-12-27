// Modbus TCP connections: one per device address, shared by everything in this
// process that talks to it — the poller, setpoint writes, the registration
// test, the import preview.
//
// Many inverters and battery controllers accept a single client. The poller
// keeps its connection open, so a setpoint sent over a second one was refused,
// or made the device drop the poller. Requests to one address now wait for
// each other and use the same connection; a setpoint goes ahead of the polls
// that are waiting.
import ModbusRTU from "modbus-serial";
import { isRequestTimeout, isTransportError } from "../poller/backoff";
import { connectAddress } from "./device-host";

/** One request, and one connection attempt, may take this long. */
const REQUEST_TIMEOUT_MS = Math.max(200, parseInt(process.env.MODBUS_TIMEOUT_MS || "8000", 10) || 8_000);
/** How long to wait for other work with the same device. */
const WAIT_MS = 20_000;
/**
 * Requests in a row without any answer before the connection is replaced. One
 * is a unit that is switched off behind a gateway whose other units are fine;
 * a connection that died without saying so answers nobody.
 */
const MAX_SILENT = 2;

export interface ModbusTarget {
  host: string;
  port: number;
  unitId: number;
}

export interface ModbusUnit {
  read(functionCode: 3 | 4, start: number, words: number): Promise<Buffer>;
  /** fc6 for one register, fc16 for several. */
  write(functionCode: 6 | 16, address: number, words: number[]): Promise<void>;
}

export interface ModbusUseOptions {
  /** Ahead of the polls that are waiting for the same device. */
  urgent?: boolean;
  /** Leave the connection open afterwards. The poller decides this; for
   *  everyone else the default is to leave it as they found it. */
  keepOpen?: boolean;
  waitMs?: number;
  /** For a device whose only slot may be taken for a moment by another
   *  replica. Default 1. */
  attempts?: number;
}

interface Waiter {
  urgent: boolean;
  grant: () => void;
}

interface Endpoint {
  host: string;
  port: number;
  client: ModbusRTU | null;
  busy: boolean;
  waiting: Waiter[];
  silent: number;
  keepOpen: boolean;
}

const endpoints = new Map<string, Endpoint>();

function endpointFor(host: string, port: number): Endpoint {
  const key = `${host}:${port}`;
  let ep = endpoints.get(key);
  if (!ep) {
    ep = { host, port, client: null, busy: false, waiting: [], silent: 0, keepOpen: false };
    endpoints.set(key, ep);
  }
  return ep;
}

function disconnect(ep: Endpoint): void {
  const client = ep.client;
  ep.client = null;
  ep.silent = 0;
  try {
    client?.destroy(() => undefined);
  } catch {
    /* already gone */
  }
}

async function connect(ep: Endpoint): Promise<void> {
  const address = await connectAddress(ep.host, ep.port);
  const client = new ModbusRTU();
  // An 'error' event that nobody listens to ends the process.
  client.on("error", () => undefined);
  client.setTimeout(REQUEST_TIMEOUT_MS); // limits the connection attempt too
  try {
    await client.connectTCP(address, { port: ep.port });
  } catch (err) {
    client.destroy(() => undefined);
    throw asError(err);
  }
  ep.client = client;
  ep.silent = 0;
}

function acquire(ep: Endpoint, urgent: boolean, waitMs: number): Promise<void> {
  if (!ep.busy) {
    ep.busy = true;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ep.waiting.splice(ep.waiting.indexOf(waiter), 1);
      reject(new Error(`${ep.host}:${ep.port} has been busy with other requests for ${waitMs / 1000} s`));
    }, waitMs);
    const waiter: Waiter = {
      urgent,
      grant: () => {
        clearTimeout(timer);
        resolve();
      },
    };
    const firstPoll = urgent ? ep.waiting.findIndex((w) => !w.urgent) : -1;
    if (firstPoll === -1) ep.waiting.push(waiter);
    else ep.waiting.splice(firstPoll, 0, waiter);
  });
}

function release(ep: Endpoint): void {
  const next = ep.waiting.shift();
  if (next) {
    next.grant(); // `busy` passes on with the slot
    return;
  }
  ep.busy = false;
  if (!ep.keepOpen || !ep.client) {
    disconnect(ep);
    endpoints.delete(`${ep.host}:${ep.port}`);
  }
}

/** Some of the errors of modbus-serial are not Errors ("Timed out" is one), and
 *  whoever reported them showed "[object Object]". */
const asError = (err: unknown): unknown =>
  err instanceof Error || typeof (err as { message?: unknown } | null)?.message !== "string"
    ? err
    : Object.assign(new Error((err as Error).message), err);

const connectionLost = (): Error => Object.assign(new Error("The device closed the connection"), { code: "ECONNRESET" });

/** modbus-serial leaves a request waiting for its timeout when the connection
 *  goes away under it. */
async function answerOrClosed<T>(client: ModbusRTU, answer: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const closed = new Promise<never>((_, reject) => {
    timer = setInterval(() => {
      if (!client.isOpen) reject(connectionLost());
    }, 200);
  });
  try {
    return await Promise.race([answer, closed]);
  } finally {
    clearInterval(timer);
  }
}

function unitOf(ep: Endpoint, unitId: number): ModbusUnit {
  const client = ep.client!;
  const request = async <T>(send: () => Promise<T>): Promise<T> => {
    if (ep.client !== client) throw connectionLost();
    client.setID(unitId);
    try {
      const res = await answerOrClosed(client, send());
      ep.silent = 0;
      return res;
    } catch (err) {
      if (isRequestTimeout(err)) {
        if (++ep.silent >= MAX_SILENT) disconnect(ep);
      } else if (isTransportError(err)) disconnect(ep);
      else ep.silent = 0; // the device answered, with a refusal
      throw asError(err);
    }
  };
  return {
    read: async (fc, start, words) => {
      const res = await request(() =>
        fc === 3 ? client.readHoldingRegisters(start, words) : client.readInputRegisters(start, words),
      );
      return res.buffer;
    },
    write: async (fc, address, words) => {
      await request<unknown>(() =>
        fc === 6 ? client.writeRegister(address, words[0]) : client.writeRegisters(address, words),
      );
    },
  };
}

/**
 * Talk to one unit while nobody else in this process talks to its address.
 * `fn` runs again from the start when the connection is lost under it, if that
 * had been idle since its last use or there are attempts left.
 */
export async function withModbus<T>(
  target: ModbusTarget,
  fn: (unit: ModbusUnit) => Promise<T>,
  opts: ModbusUseOptions = {},
): Promise<T> {
  const ep = endpointFor(target.host, target.port);
  await acquire(ep, opts.urgent ?? false, opts.waitMs ?? WAIT_MS);
  try {
    if (opts.keepOpen !== undefined) ep.keepOpen = opts.keepOpen;
    for (let attempt = 1; ; attempt++) {
      const startedAt = Date.now();
      const reused = ep.client?.isOpen === true;
      try {
        if (!reused) {
          disconnect(ep);
          await connect(ep);
        }
        return await fn(unitOf(ep, target.unitId));
      } catch (err) {
        if (!isTransportError(err)) throw err;
        disconnect(ep);
        if (reused) {
          attempt--; // closed while it was idle: not an attempt
          continue;
        }
        // Refused or closed at once may mean that the slot is taken; silence
        // means that nobody is there, and asking again only takes longer.
        if (attempt >= (opts.attempts ?? 1) || Date.now() - startedAt > REQUEST_TIMEOUT_MS / 2) throw err;
        await new Promise((r) => setTimeout(r, Math.min(attempt * 1000, REQUEST_TIMEOUT_MS)));
      }
    }
  } finally {
    release(ep);
  }
}

/** Stop keeping connections, except to these addresses ("host:port"), and
 *  close the ones that are idle. */
export function closeModbusConnections(keep: ReadonlySet<string> = new Set()): void {
  for (const [key, ep] of endpoints) {
    if (keep.has(key)) continue;
    ep.keepOpen = false;
    if (ep.busy) continue; // its own release closes it
    disconnect(ep);
    endpoints.delete(key);
  }
}

/** For tests: addresses with an open connection. */
export function openModbusConnections(): string[] {
  return [...endpoints].filter(([, ep]) => ep.client?.isOpen).map(([key]) => key);
}
