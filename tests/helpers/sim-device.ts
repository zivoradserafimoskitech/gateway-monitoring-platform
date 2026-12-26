// A Modbus device in memory, reachable over TCP or as raw RTU frames, that can
// be told to misbehave the way real ones do.
import net from "node:net";
import type { AddressInfo } from "node:net";
import { crc16 } from "../../api/modbus";

export class SimDevice {
  /** Holding and input registers, by address. */
  readonly registers = new Map<number, number>();
  /** Every register write it accepted, in order. */
  readonly writes: Array<{ address: number; value: number }> = [];
  /** Requests it has seen, as "fc:start". */
  readonly requests: string[] = [];
  /** Does everything, says nothing. */
  silent: boolean | ((fc: number) => boolean) = false;
  /** Modbus exception for a request, or null. */
  refuse: (fc: number, start: number, count: number) => number | null = () => null;
  /** What it does with a written value; default: store it. */
  onWrite: (address: number, value: number) => void = (address, value) => void this.registers.set(address, value);

  /** Request PDU in, answer PDU out; null when it does not answer. */
  answer(pdu: Buffer): Buffer | null {
    const fc = pdu[0];
    const start = pdu.readUInt16BE(1);
    const count = fc === 6 ? 1 : pdu.readUInt16BE(3);
    this.requests.push(`${fc}:${start}`);
    const exception = this.refuse(fc, start, count);
    let out: Buffer;
    if (exception !== null) {
      out = Buffer.from([fc | 0x80, exception]);
    } else if (fc === 3 || fc === 4) {
      out = Buffer.alloc(2 + count * 2);
      out[0] = fc;
      out[1] = count * 2;
      for (let i = 0; i < count; i++) out.writeUInt16BE((this.registers.get(start + i) ?? 0) & 0xffff, 2 + i * 2);
    } else {
      for (let i = 0; i < count; i++) {
        const value = pdu.readUInt16BE((fc === 6 ? 3 : 6) + i * 2);
        this.writes.push({ address: start + i, value });
        this.onWrite(start + i, value);
      }
      out = Buffer.from(pdu.subarray(0, 5));
    }
    const mute = typeof this.silent === "function" ? this.silent(fc) : this.silent;
    return mute ? null : out;
  }
}

export interface SimServer {
  port: number;
  /** Connections open now, and ever. */
  open(): number;
  accepted(): number;
  /** Close every connection, as a device does after its idle time. */
  hangUp(): void;
  close(): Promise<void>;
}

/** Serve devices by unit id over Modbus TCP on a free port of 127.0.0.1. */
export async function serveTcp(units: Record<number, SimDevice>, opts: { maxClients?: number; port?: number } = {}): Promise<SimServer> {
  const sockets = new Set<net.Socket>();
  let accepted = 0;
  const server = net.createServer((socket) => {
    if (opts.maxClients !== undefined && sockets.size >= opts.maxClients) return void socket.destroy();
    accepted++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 7) {
        const length = buffered.readUInt16BE(4);
        if (buffered.length < 6 + length) return;
        const frame = buffered.subarray(0, 6 + length);
        buffered = buffered.subarray(6 + length);
        const pdu = units[frame[6]]?.answer(frame.subarray(7));
        if (!pdu) continue; // no such unit, or a silent one
        const head = Buffer.alloc(7);
        frame.copy(head, 0, 0, 4);
        head.writeUInt16BE(pdu.length + 1, 4);
        head[6] = frame[6];
        socket.write(Buffer.concat([head, pdu]));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    open: () => sockets.size,
    accepted: () => accepted,
    hangUp: () => sockets.forEach((s) => s.destroy()),
    close: () =>
      new Promise((resolve) => {
        sockets.forEach((s) => s.destroy());
        server.close(() => resolve());
      }),
  };
}

/** Answer an RTU frame (as a transparent gateway passes it on); null = silence. */
export function answerRtu(units: Record<number, SimDevice>, frame: Buffer): Buffer | null {
  const body = frame.subarray(0, -2);
  if (crc16(body) !== frame.readUInt16LE(frame.length - 2)) return null;
  const pdu = units[frame[0]]?.answer(body.subarray(1));
  if (!pdu) return null;
  const out = Buffer.concat([Buffer.from([frame[0]]), pdu, Buffer.alloc(2)]);
  out.writeUInt16LE(crc16(out.subarray(0, -2)), out.length - 2);
  return out;
}
