// The shared Modbus TCP connection, against a simulated device on a socket.
import net from "node:net";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serveTcp, SimDevice, type SimServer } from "../../tests/helpers/sim-device";

process.env.MODBUS_TIMEOUT_MS = "600";
let withModbus: typeof import("./modbus-tcp").withModbus;
let closeModbusConnections: typeof import("./modbus-tcp").closeModbusConnections;
let openModbusConnections: typeof import("./modbus-tcp").openModbusConnections;
beforeAll(async () => {
  ({ withModbus, closeModbusConnections, openModbusConnections } = await import("./modbus-tcp"));
});

let server: SimServer;
let device: SimDevice;
const start = async (opts?: Parameters<typeof serveTcp>[1]): Promise<void> => {
  device = new SimDevice();
  server = await serveTcp({ 1: device }, opts);
};
afterEach(async () => {
  closeModbusConnections();
  await server.close();
});
const target = () => ({ host: "127.0.0.1", port: server.port, unitId: 1 });
const word = (buf: Buffer) => buf.readUInt16BE(0);

describe("one connection per device", () => {
  it("lets a setpoint through to a device that accepts one client", async () => {
    await start({ maxClients: 1 });
    device.registers.set(5, 7);
    // The poller has its connection open…
    expect(word(await withModbus(target(), (u) => u.read(3, 5, 1), { keepOpen: true }))).toBe(7);
    expect(openModbusConnections()).toHaveLength(1);
    // …and a setpoint uses the same one.
    await withModbus(target(), (u) => u.write(6, 5, [42]), { urgent: true });
    expect(device.writes).toEqual([{ address: 5, value: 42 }]);
    expect(server.accepted()).toBe(1);
  });

  it("makes everybody wait their turn, setpoints first", async () => {
    await start();
    const order: string[] = [];
    let finish!: () => void;
    const first = withModbus(target(), () => new Promise<void>((r) => (finish = r)));
    const poll = withModbus(target(), async () => void order.push("poll"));
    const setpoint = withModbus(target(), async () => void order.push("setpoint"), { urgent: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual([]);
    finish();
    await Promise.all([first, poll, setpoint]);
    expect(order).toEqual(["setpoint", "poll"]);
    await vi.waitFor(() => expect(server.open()).toBe(0)); // nobody asked for it to stay open
  });

  it("gives up waiting for a device that is busy with something else", async () => {
    await start();
    let finish!: () => void;
    const first = withModbus(target(), () => new Promise<void>((r) => (finish = r)));
    await expect(withModbus(target(), async () => 1, { waitMs: 50 })).rejects.toThrow(/busy/);
    finish();
    await first;
    expect(await withModbus(target(), async () => 2)).toBe(2);
  });

  it("closes the connections of devices that were removed", async () => {
    await start();
    await withModbus(target(), (u) => u.read(3, 0, 1), { keepOpen: true });
    closeModbusConnections(new Set([`127.0.0.1:${server.port}`]));
    expect(openModbusConnections()).toHaveLength(1);
    closeModbusConnections(new Set(["elsewhere:502"]));
    expect(openModbusConnections()).toHaveLength(0);
  });
});

describe("connections that fail", () => {
  it("connects again when the device had closed the idle connection", async () => {
    await start();
    await withModbus(target(), (u) => u.read(3, 0, 1), { keepOpen: true });
    server.hangUp();
    device.registers.set(0, 9);
    expect(word(await withModbus(target(), (u) => u.read(3, 0, 1), { keepOpen: true }))).toBe(9);
    expect(server.accepted()).toBe(2);
  });

  it("notices at once when the device hangs up during a request", async () => {
    await start();
    device.silent = true;
    const before = Date.now();
    const request = withModbus(target(), async (u) => {
      setTimeout(() => server.hangUp(), 20);
      return u.read(3, 0, 1);
    });
    await expect(request).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(Date.now() - before).toBeLessThan(550);
  });

  it("keeps the connection for one silent unit, and replaces it when nobody answers", async () => {
    await start();
    await withModbus(target(), (u) => u.read(3, 0, 1), { keepOpen: true });
    const off = { ...target(), unitId: 9 };
    await expect(withModbus(off, (u) => u.read(3, 0, 1), { keepOpen: true })).rejects.toThrow(/[Tt]imed out/);
    expect(openModbusConnections()).toHaveLength(1);
    await expect(withModbus(off, (u) => u.read(3, 0, 1), { keepOpen: true })).rejects.toThrow(/[Tt]imed out/);
    expect(openModbusConnections()).toHaveLength(0);
  });

  it("passes on what the device refuses, with its code", async () => {
    await start();
    device.refuse = () => 2;
    await expect(withModbus(target(), (u) => u.read(3, 0, 1), { keepOpen: true })).rejects.toMatchObject({ modbusCode: 2 });
    expect(openModbusConnections()).toHaveLength(1); // that was an answer
  });

  it("tries again when the only place is taken for a moment", async () => {
    await start({ maxClients: 1 });
    const other = net.connect(server.port, "127.0.0.1");
    await new Promise((r) => other.once("connect", r));
    setTimeout(() => other.destroy(), 500);
    device.registers.set(0, 3);
    expect(word(await withModbus(target(), (u) => u.read(3, 0, 1), { attempts: 3 }))).toBe(3);
  });

  it("tells the poller at once, which has its own schedule for trying again", async () => {
    await start({ maxClients: 0 });
    await expect(withModbus(target(), (u) => u.read(3, 0, 1))).rejects.toMatchObject({ code: "ECONNRESET" });
  });
});
