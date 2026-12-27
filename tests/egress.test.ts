// Outbound-URL guard for webhook notification channels. A user-supplied URL
// that the server fetches is a server-side request forgery path, so the guard
// must reject private space by default and allow it only on explicit opt-in.
import dns from "node:dns";
import { describe, test, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { isPrivateAddress, parseEgressUrl, request, BlockedEgressError } from "../api/lib/egress";
import { Receiver } from "./helpers/receiver";

describe("isPrivateAddress", () => {
  test("blocks IPv4 private, loopback and link-local space", () => {
    for (const ip of [
      "0.0.0.0",
      "10.1.2.3",
      "127.0.0.1",
      "169.254.169.254", // cloud metadata
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "100.64.0.1", // carrier-grade NAT
      "224.0.0.1", // multicast
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  test("allows ordinary public IPv4", () => {
    for (const ip of ["1.1.1.1", "8.8.8.8", "203.0.113.10", "172.32.0.1", "192.167.1.1"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  test("blocks IPv6 loopback, unique-local and link-local", () => {
    for (const ip of ["::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  test("IPv4-mapped IPv6 inherits the IPv4 verdict", () => {
    expect(isPrivateAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isPrivateAddress("::ffff:8.8.8.8")).toBe(false);
  });

  test("anything that is not an address is refused", () => {
    expect(isPrivateAddress("not-an-ip")).toBe(true);
    expect(isPrivateAddress("")).toBe(true);
  });
});

describe("parseEgressUrl", () => {
  beforeEach(() => {
    delete process.env.WEBHOOK_ALLOW_PRIVATE;
  });
  afterEach(() => {
    delete process.env.WEBHOOK_ALLOW_PRIVATE;
  });

  test("accepts a plain https URL", () => {
    expect(parseEgressUrl("https://hooks.example.com/abc").hostname).toBe("hooks.example.com");
  });

  test("rejects http, embedded credentials and literal private addresses", () => {
    expect(() => parseEgressUrl("http://hooks.example.com/abc")).toThrow(BlockedEgressError);
    expect(() => parseEgressUrl("https://user:pass@hooks.example.com/")).toThrow(BlockedEgressError);
    expect(() => parseEgressUrl("https://169.254.169.254/latest/meta-data")).toThrow(BlockedEgressError);
    expect(() => parseEgressUrl("https://127.0.0.1:8080/x")).toThrow(BlockedEgressError);
  });

  test("rejects a non-URL", () => {
    expect(() => parseEgressUrl("not a url")).toThrow(BlockedEgressError);
  });

  test("WEBHOOK_ALLOW_PRIVATE opts an on-premise install back in", () => {
    process.env.WEBHOOK_ALLOW_PRIVATE = "true";
    expect(parseEgressUrl("http://10.0.0.5:9000/collect").hostname).toBe("10.0.0.5");
  });
});

describe("request", () => {
  let receiver: Receiver;
  beforeAll(async () => {
    receiver = await Receiver.listen();
  });
  afterAll(() => receiver.close());
  beforeEach(() => receiver.reset());
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("sends, and hands back what matters of the answer", async () => {
    vi.stubEnv("WEBHOOK_ALLOW_PRIVATE", "true");
    receiver.answer = () => ({ status: 429, headers: { "retry-after": "120" }, body: "x".repeat(100_000) });
    const res = await request(`${receiver.url}/hook`, { headers: { "content-type": "application/json", "x-a": "1" }, body: '{"é":1}' });
    expect(receiver.got).toMatchObject([{ path: "/hook", body: { é: 1 }, headers: { "x-a": "1", "content-length": "8" } }]);
    expect(res.status).toBe(429);
    expect(res.retryAfterMs).toBe(120_000);
    expect(res.body.length).toBe(8 * 1024);
  });

  test("does not follow a redirect", async () => {
    vi.stubEnv("WEBHOOK_ALLOW_PRIVATE", "true");
    receiver.answer = () => ({ status: 307, headers: { location: `${receiver.url}/elsewhere` } });
    expect((await request(`${receiver.url}/hook`, { body: "{}" })).status).toBe(307);
    expect(receiver.got.map((r) => r.path)).toEqual(["/hook"]);
  });

  test("gives up on a receiver that takes the message and does not answer", async () => {
    vi.stubEnv("WEBHOOK_ALLOW_PRIVATE", "true");
    receiver.answer = () => new Promise(() => undefined);
    await expect(request(`${receiver.url}/hook`, { body: "{}", timeoutMs: 200 })).rejects.toThrow("no answer within 0.2 s");
  });

  describe("to a name that leads into a private network", () => {
    const leadsTo = (...addresses: string[]) => {
      const lookup = vi.spyOn(dns, "lookup") as unknown as { mockImplementation: (f: (...args: unknown[]) => void) => void; mock: { calls: unknown[][] } };
      lookup.mockImplementation((...args) => {
        const done = args.at(-1) as (e: null, a: Array<{ address: string; family: number }>) => void;
        done(null, addresses.map((address) => ({ address, family: 4 })));
      });
      return lookup;
    };

    test("is refused, also when only one of its addresses does", async () => {
      leadsTo("10.0.0.7");
      await expect(request("https://hooks.example/x", { body: "{}" })).rejects.toThrow(BlockedEgressError);
      leadsTo("203.0.113.10", "169.254.169.254");
      await expect(request("https://hooks.example/x", { body: "{}" })).rejects.toThrow("private network");
    });

    test("is looked up once: the address that was checked is the one that is called", async () => {
      vi.stubEnv("WEBHOOK_ALLOW_PRIVATE", "true");
      const lookup = leadsTo("127.0.0.1");
      const url = new URL(receiver.url);
      expect((await request(`http://hooks.example:${url.port}/x`, { body: "{}" })).status).toBe(200);
      expect(lookup.mock.calls).toHaveLength(1);
      expect(receiver.got).toHaveLength(1);
    });
  });

  test("says when there is no such host", async () => {
    const lookup = vi.spyOn(dns, "lookup") as unknown as { mockImplementation: (f: (...args: unknown[]) => void) => void };
    lookup.mockImplementation((...args) => (args.at(-1) as (e: Error) => void)(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })));
    await expect(request("https://nowhere.example/x", { body: "{}" })).rejects.toThrow("There is no host nowhere.example");
  });
});
