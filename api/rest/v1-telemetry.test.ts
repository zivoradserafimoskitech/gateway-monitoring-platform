// What the REST API makes of a device's measurements, and who may read them: the
// parameters that are refused, the shape of the answers, the scopes. Where the
// numbers come from is replaced here; tests/rest-measurements.test.ts has the
// real thing.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Energies } from "@contracts/energy-report";
import type { Point } from "../telemetry/measured";
import type { Newest, Reading } from "../telemetry/types";

// ─── Shared mock state (hoisted so vi.mock factories can reach it) ──────────
const state = vi.hoisted(() => ({
  apiKey: null as {
    id: number;
    name: string;
    role: string;
    orgId: number | null;
    scopes: string[] | null;
    expiresAt: Date | null;
  } | null,
  db: null as unknown,
  points: [] as Point[],
  energies: [] as Energies[],
  newest: {} as Record<string, Reading>,
  rejected: {} as Newest["rejected"],
  calls: [] as Array<{ meterId: number; keys: string[]; from: number; to: number; bucketSec: number }>,
}));

vi.mock("../queries/connection", () => ({ getDb: () => state.db }));

vi.mock("../lib/api-keys", () => ({ lookupApiKey: async () => state.apiKey }));

// §9.13: these tests are about scopes and payload shapes, not quotas. The real
// limiter reads a bucket row through getDb(), which here is a stub shaped for
// one device lookup — stubbing the limiter keeps the failure it would produce
// out of tests that are asking a different question. Rate limiting has its own
// tests in tests/rate-limit.test.ts and api/rest/v1-rate-limit.test.ts.
vi.mock("./rate-limit-store", () => ({
  consume: async () => ({
    allowed: true,
    next: { tokens: 119, updatedAt: new Date() },
    remaining: 119,
    retryAfterSec: 0,
    limit: 120,
  }),
}));

vi.mock("../telemetry/measured", () => ({
  seriesOf: async (meterId: number, keys: string[], from: number, to: number, bucketSec: number) => {
    state.calls.push({ meterId, keys, from, to, bucketSec });
    return state.points;
  },
  energyOf: async (devices: Array<{ id: number }>) => new Map(devices.map((d) => [d.id, state.energies])),
  newestOf: async (ids: number[]) => new Map(ids.map((id) => [id, { readings: state.newest, rejected: state.rejected }])),
}));

// Imported AFTER the mocks are registered.
import { restV1, endpointScope, requiredScope } from "./v1";
import { METRIC_KEY_RE } from "../telemetry/types";

function deviceDb(found: boolean): unknown {
  // The only metadata query these routes run is the org-scoped device lookup,
  // for a plan with the device's profile next to it.
  const where = () => ({ limit: async () => (found ? [{ id: 1, deviceType: "meter", controllable: null }] : []) });
  return { select: () => ({ from: () => ({ where, leftJoin: () => ({ where }) }) }) };
}

function keyWith(scopes: string[] | null, role = "viewer"): void {
  state.apiKey = { id: 7, name: "test", role, orgId: 1, scopes, expiresAt: null };
}

async function get(path: string): Promise<Response> {
  return restV1.request(path, { headers: { authorization: "Bearer etk_test" } });
}

async function put(path: string, body?: unknown): Promise<Response> {
  return restV1.request(path, {
    method: "PUT",
    headers: { authorization: "Bearer etk_test", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

interface TelemetryResponse {
  deviceId: number;
  from: string;
  to: string;
  bucketMin: number;
  keys: string[];
  buckets: Array<{ ts: string; values: Record<string, number | null>; samples: number; estimated?: boolean }>;
  error?: string;
}

const FROM = "2026-08-14T10:00:00.000Z";
const TO = "2026-08-14T10:30:00.000Z";
const T0 = Date.parse(FROM);
const Q = `from=${FROM}&to=${TO}&keys=activePowerKw,socPercent&bucketMin=15`;

beforeEach(() => {
  state.apiKey = null;
  state.db = deviceDb(true);
  state.points = [];
  state.energies = [];
  state.newest = {};
  state.rejected = {};
  state.calls = [];
});

describe("GET /devices/:id/telemetry — parameter validation", () => {
  beforeEach(() => keyWith(["read", "telemetry:read"]));

  it("200 with the full consecutive UTC-aligned grid", async () => {
    const res = await get(`/devices/1/telemetry?${Q}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as TelemetryResponse;
    expect(body.deviceId).toBe(1);
    expect(body.bucketMin).toBe(15);
    expect(body.keys).toEqual(["activePowerKw", "socPercent"]);
    expect(body.buckets).toHaveLength(2);
    expect(body.buckets[0].ts).toBe(FROM);
    expect(body.buckets[1].ts).toBe("2026-08-14T10:15:00.000Z");
    // No store rows → both buckets present with nulls + samples:0.
    for (const b of body.buckets) {
      expect(b.values).toEqual({ activePowerKw: null, socPercent: null });
      expect(b.samples).toBe(0);
    }
    expect(state.calls).toEqual([{ meterId: 1, keys: ["activePowerKw", "socPercent"], from: T0, to: T0 + 30 * 60_000, bucketSec: 900 }]);
  });

  it("grid materialization: data bucket keeps measured values, gap is null+samples:0, measured ZERO is not null", async () => {
    state.points = [{ start: T0, values: { activePowerKw: [0, -2, 2], socPercent: [42.5, null, null] }, samples: 3, estimated: false }];
    const res = await get(`/devices/1/telemetry?${Q}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as TelemetryResponse;
    expect(body.buckets[0]).toEqual({
      ts: FROM,
      values: { activePowerKw: 0, socPercent: 42.5 }, // measured zero stays 0
      samples: 3,
    });
    expect(body.buckets[1]).toEqual({
      ts: "2026-08-14T10:15:00.000Z",
      values: { activePowerKw: null, socPercent: null },
      samples: 0,
    });
  });

  it("says so where a value stands for a longer time than asked for", async () => {
    state.points = [{ start: T0, values: { activePowerKw: [5, 1, 9] }, samples: 1, estimated: true }];
    const body = (await (await get(`/devices/1/telemetry?from=${FROM}&to=2026-08-14T10:02:00.000Z&keys=activePowerKw&bucketMin=1`)).json()) as TelemetryResponse;
    expect(body.buckets).toEqual([
      { ts: FROM, values: { activePowerKw: 5 }, samples: 1, estimated: true },
      { ts: "2026-08-14T10:01:00.000Z", values: { activePowerKw: null }, samples: 0 },
    ]);
  });

  it("grid is floored/ceiled to UTC bucket boundaries for unaligned from/to", async () => {
    const res = await get(
      `/devices/1/telemetry?from=2026-08-14T10:07:00.000Z&to=2026-08-14T10:16:00.000Z&keys=activePowerKw&bucketMin=15`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as TelemetryResponse;
    // Same grid convention as /energy: floor(from) … ceil(to) — the bucket
    // CONTAINING `to` (10:15–10:30) is the last one.
    expect(body.buckets.map((b) => b.ts)).toEqual([
      "2026-08-14T10:00:00.000Z",
      "2026-08-14T10:15:00.000Z",
    ]);
  });

  it("takes a quarter of an hour when no bucket is asked for, and a key only once", async () => {
    const res = await get(`/devices/1/telemetry?from=${FROM}&to=${TO}&keys=activePowerKw,%20activePowerKw`);
    expect(res.status).toBe(200);
    expect(state.calls[0]).toMatchObject({ bucketSec: 900, keys: ["activePowerKw"] });
  });

  it("400 on whitelist violations: injection, semicolon, empty, 65 chars", async () => {
    const bad = ['"; DROP TABLE telemetry;--', "a;b", "", "x".repeat(65), "1startsWithDigit", "with space"];
    for (const k of bad) {
      const res = await get(`/devices/1/telemetry?from=${FROM}&to=${TO}&keys=${encodeURIComponent(k)}&bucketMin=15`);
      expect(res.status, `key ${JSON.stringify(k)}`).toBe(400);
      const body = (await res.json()) as TelemetryResponse;
      expect(body.error).toMatch(/invalid metric key|keys must contain/);
    }
    expect(state.calls).toHaveLength(0); // nothing was read
  });

  it("400 on >16 keys, missing keys, bad bucketMin, range >31d, from>=to, unparsable dates", async () => {
    const manyKeys = Array.from({ length: 17 }, (_, i) => `k${i}`).join(",");
    const cases = [
      `/devices/1/telemetry?from=${FROM}&to=${TO}&keys=${manyKeys}`,
      `/devices/1/telemetry?from=${FROM}&to=${TO}`,
      `/devices/1/telemetry?from=${FROM}&to=${TO}&keys=activePowerKw&bucketMin=0`,
      `/devices/1/telemetry?from=${FROM}&to=${TO}&keys=activePowerKw&bucketMin=1441`,
      `/devices/1/telemetry?from=${FROM}&to=${TO}&keys=activePowerKw&bucketMin=2.5`,
      `/devices/1/telemetry?from=2026-07-01T00:00:00.000Z&to=${TO}&keys=activePowerKw`,
      `/devices/1/telemetry?from=${TO}&to=${FROM}&keys=activePowerKw`,
      `/devices/1/telemetry?from=not-a-date&to=${TO}&keys=activePowerKw`,
    ];
    for (const p of cases) {
      const res = await get(p);
      expect(res.status, p).toBe(400);
    }
    expect(state.calls).toHaveLength(0);
  });

  it("boundary values pass: 16 keys, bucketMin 1 and 1440", async () => {
    const keys16 = Array.from({ length: 16 }, (_, i) => `k${i}`).join(",");
    expect((await get(`/devices/1/telemetry?from=${FROM}&to=${TO}&keys=${keys16}&bucketMin=1`)).status).toBe(200);
    expect((await get(`/devices/1/telemetry?from=${FROM}&to=${TO}&keys=activePowerKw&bucketMin=1440`)).status).toBe(200);
  });

  it("404 for a device outside the key's org", async () => {
    state.db = deviceDb(false);
    const res = await get(`/devices/1/telemetry?${Q}`);
    expect(res.status).toBe(404);
    expect(state.calls).toHaveLength(0);
  });
});

describe("scope enforcement (NULL = read-only flip, constraint #3)", () => {
  it("NULL-scopes legacy key: GET read routes still pass the coarse check…", async () => {
    keyWith(null);
    // /latest is a plain read route — NULL key must keep working there.
    const res = await get(`/devices/1/latest`);
    expect(res.status).toBe(200);
  });

  it("NULL-scopes legacy key → 403 on /telemetry (telemetry:read)", async () => {
    keyWith(null);
    const res = await get(`/devices/1/telemetry?${Q}`);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("telemetry:read");
    expect(state.calls).toHaveLength(0);
  });

  it("NULL-scopes legacy key → 403 on PUT ems-plan (control)", async () => {
    keyWith(null);
    const res = await put(`/devices/1/ems-plan`, { validFrom: FROM, validTo: TO, setpoints: [{ ts: FROM, kw: 0 }] });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("control");
  });

  it("read-only key [read] → 403 on PUT ems-plan and on /telemetry", async () => {
    keyWith(["read"]);
    expect((await put(`/devices/1/ems-plan`, { validFrom: FROM, validTo: TO, setpoints: [{ ts: FROM, kw: 0 }] })).status).toBe(403);
    expect((await get(`/devices/1/telemetry?${Q}`)).status).toBe(403);
  });

  it("role does not imply scope: admin-role key with [read, control] but no ems:write → 403 on PUT ems-plan", async () => {
    keyWith(["read", "control"], "admin");
    const res = await put(`/devices/1/ems-plan`, { validFrom: FROM, validTo: TO, setpoints: [{ ts: FROM, kw: 0 }] });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("ems:write");
  });

  it("key with [read, control, ems:write] passes the scope check on PUT ems-plan (fails later on a missing body, not 403)", async () => {
    keyWith(["read", "control", "ems:write"], "operator");
    const res = await put(`/devices/1/ems-plan`); // no JSON body → 400 from the handler
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toMatch(/JSON body/);
  });

  it("key with [read, telemetry:read] can GET /telemetry but not PUT ems-plan", async () => {
    keyWith(["read", "telemetry:read"]);
    expect((await get(`/devices/1/telemetry?${Q}`)).status).toBe(200);
    expect((await put(`/devices/1/ems-plan`, {})).status).toBe(403);
  });

  it("unauthenticated request → 401", async () => {
    state.apiKey = null;
    expect((await get(`/devices/1/telemetry?${Q}`)).status).toBe(401);
  });
});

describe("scope resolution helpers", () => {
  it("requiredScope: GET → read, everything else → control", () => {
    expect(requiredScope("GET")).toBe("read");
    expect(requiredScope("put")).toBe("control");
    expect(requiredScope("DELETE")).toBe("control");
  });

  it("endpointScope layers ems:write / telemetry:read on the right routes only", () => {
    expect(endpointScope("PUT", "/api/v1/devices/42/ems-plan")).toBe("ems:write");
    expect(endpointScope("GET", "/api/v1/devices/42/ems-plan")).toBeNull();
    expect(endpointScope("GET", "/api/v1/devices/42/telemetry")).toBe("telemetry:read");
    expect(endpointScope("GET", "/devices/42/telemetry")).toBe("telemetry:read");
    expect(endpointScope("GET", "/api/v1/devices/42/energy")).toBeNull();
    expect(endpointScope("POST", "/api/v1/devices/42/telemetry")).toBeNull();
  });
});

it("names of metrics are names, and nothing else gets into a query", () => {
  for (const ok of ["activePowerKw", "socPercent", "a", "K_1", "x".repeat(64)]) expect(METRIC_KEY_RE.test(ok), ok).toBe(true);
  for (const bad of ['"; DROP TABLE telemetry;--', "a;b", "", "x".repeat(65), "1x", "with space", "with.dot"]) expect(METRIC_KEY_RE.test(bad), bad).toBe(false);
});

describe("GET /devices/:id/latest", () => {
  beforeEach(() => keyWith(["read"]));
  const latest = async () => (await get("/devices/1/latest")).json();

  it("has the newest value of every metric, and from when it is", async () => {
    state.newest = { activePowerKw: { at: T0 + 60_000, value: 12.5 }, energyImportKwh: { at: T0, value: 1000 } };
    const ts = "2026-08-14T10:01:00.000Z";
    const values = { activePowerKw: 12.5, energyImportKwh: 1000 };
    expect(await latest()).toEqual({ deviceId: 1, ts, values, times: { activePowerKw: ts, energyImportKwh: FROM }, rejected: {}, latest: { ts, values } });
  });

  it("is empty for a device that has said nothing yet", async () => {
    expect(await latest()).toEqual({ deviceId: 1, ts: null, values: {}, times: {}, rejected: {}, latest: null });
  });

  it("says what the device could not give, and why", async () => {
    state.rejected = { socPercent: { at: T0, reason: "range", value: 3200 }, faultCode: { at: T0, reason: "none", value: null } };
    expect(await latest()).toMatchObject({ values: {}, rejected: { socPercent: { at: FROM, reason: "range", value: 3200 }, faultCode: { at: FROM, reason: "none", value: null } } });
  });
});

describe("GET /devices/:id/energy", () => {
  beforeEach(() => keyWith(["read"]));
  const energy = async (query = `from=${FROM}&to=2026-08-14T12:00:00.000Z`) => get(`/devices/1/energy?${query}`);

  it("has every flow, the average power, and how well they are known", async () => {
    const measured = (kwh: number) => ({ kwh, quality: "measured", restart: false }) as const;
    state.energies = [{ importKwh: measured(1.23456), exportKwh: { kwh: 0, quality: "estimated", restart: false } }, { importKwh: { kwh: null, quality: "missing", restart: false } }];
    state.points = [{ start: T0, values: { activePowerKw: [-4.56789, null, null] }, samples: 60, estimated: false }];
    const body = (await (await energy()).json()) as { bucketMin: number; buckets: unknown[] };
    const none = { importKwh: null, exportKwh: null, producedKwh: null, chargedKwh: null, dischargedKwh: null };
    expect(body).toMatchObject({ deviceId: 1, from: FROM, bucketMin: 60 });
    expect(body.buckets).toEqual([
      { ts: FROM, ...none, importKwh: 1.235, exportKwh: 0, avgPowerKw: -4.568, quality: "estimated" },
      { ts: "2026-08-14T11:00:00.000Z", ...none, avgPowerKw: null, quality: "missing" },
    ]);
  });

  it("is not given for less than a quarter of an hour", async () => {
    expect((await energy(`from=${FROM}&to=${TO}&bucketMin=14`)).status).toBe(400);
    expect((await energy(`from=${FROM}&to=${TO}&bucketMin=15`)).status).toBe(200);
  });

  it("nor for a device of somebody else", async () => {
    state.db = deviceDb(false);
    expect((await energy()).status).toBe(404);
  });
});
