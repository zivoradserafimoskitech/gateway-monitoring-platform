// Leader leases. The property that matters: exactly one replica may act, a
// dead holder hands over rather than blocking control forever, and a database
// failure means standing down rather than acting blind.
import { test, expect, vi, beforeEach, afterEach } from "vitest";

const execute = vi.fn();
vi.mock("../api/queries/connection", () => ({
  getDb: () => ({ execute }),
}));

const { acquireLease, hasLease, leaseHeld, withLease, HOLDER_ID, DEFAULT_TTL_MS } = await import(
  "../api/lib/leader"
);

// The first execute() of the process creates the table; every later call is a
// lease statement. ok() shapes a mysql2 result header.
const ok = (affectedRows: number) => [{ affectedRows }, []];

beforeEach(() => {
  execute.mockReset();
  delete process.env.LEADER_LEASES;
});
afterEach(() => {
  delete process.env.LEADER_LEASES;
});

test("the holder id identifies this process", () => {
  expect(HOLDER_ID).toContain(String(process.pid));
  expect(DEFAULT_TTL_MS).toBeGreaterThan(0);
});

test("winning the insert makes this replica the leader", async () => {
  execute.mockResolvedValueOnce(ok(0)); // CREATE TABLE
  execute.mockResolvedValueOnce(ok(1)); // INSERT IGNORE won
  expect(await acquireLease("ems-controller")).toBe("here");
});

test("losing the insert but renewing an owned lease still leads", async () => {
  execute.mockResolvedValueOnce(ok(0)); // INSERT IGNORE lost (row exists)
  execute.mockResolvedValueOnce(ok(1)); // UPDATE matched: ours, or expired
  expect(await acquireLease("ems-controller")).toBe("here");
});

test("a lease held by a live peer is not stolen", async () => {
  execute.mockResolvedValueOnce(ok(0)); // INSERT IGNORE lost
  execute.mockResolvedValueOnce(ok(0)); // UPDATE matched nothing
  expect(await acquireLease("ems-controller")).toBe("elsewhere");
});

test("a database failure stands down rather than acting blind", async () => {
  // Every leased loop reads its instructions from that same database, so it
  // has nothing useful to do while the database is unreachable. Acting would
  // mean commanding plant on stale in-memory state.
  execute.mockRejectedValue(new Error("connection refused"));
  expect(await hasLease("ems-controller")).toBe(false);
  // What only reads may want to know that it is not because of another one.
  expect(await leaseHeld("modbus-poller")).toBe("unknown");
});

test("withLease skips the work when the lease is held elsewhere", async () => {
  execute.mockResolvedValueOnce(ok(0));
  execute.mockResolvedValueOnce(ok(0));
  const work = vi.fn().mockResolvedValue("ran");
  expect(await withLease("ems-controller", work)).toBeUndefined();
  expect(work).not.toHaveBeenCalled();
});

test("withLease runs the work when the lease is held here", async () => {
  execute.mockResolvedValueOnce(ok(1));
  const work = vi.fn().mockResolvedValue("ran");
  expect(await withLease("ems-controller", work)).toBe("ran");
  expect(work).toHaveBeenCalledOnce();
});

test("LEADER_LEASES=off lets a single instance skip the round trip", async () => {
  process.env.LEADER_LEASES = "off";
  const work = vi.fn().mockResolvedValue("ran");
  expect(await hasLease("ems-controller")).toBe(true);
  expect(await withLease("ems-controller", work)).toBe("ran");
  expect(execute).not.toHaveBeenCalled();
});

test("a run that takes longer than its interval is not joined by a second one", async () => {
  execute.mockResolvedValue(ok(1));
  let finish!: () => void;
  const first = withLease("data-export", () => new Promise<void>((resolve) => void (finish = resolve)));
  await vi.waitFor(() => expect(finish).toBeDefined());
  const second = vi.fn();
  // This process holds the lease, so the lease alone would let it in.
  expect(await withLease("data-export", second)).toBeUndefined();
  expect(second).not.toHaveBeenCalled();
  finish();
  await first;
  await withLease("data-export", second);
  expect(second).toHaveBeenCalledOnce();
});

test("a run that fails does not keep the next one out", async () => {
  execute.mockResolvedValue(ok(1));
  await expect(withLease("org-deletion", () => Promise.reject(new Error("x")))).rejects.toThrow("x");
  expect(await withLease("org-deletion", async () => "ran")).toBe("ran");
});

test("long work keeps its lease, control does not", async () => {
  vi.useFakeTimers();
  try {
    execute.mockResolvedValue(ok(1));
    const hour = () => new Promise<void>((resolve) => void setTimeout(resolve, 3_600_000));
    const long = withLease("data-export", hour, { ttlMs: 90_000, holdForMs: 1_800_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    execute.mockClear();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(execute).toHaveBeenCalledTimes(3); // every third of its length
    await vi.advanceTimersByTimeAsync(1_800_000);
    execute.mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(execute).not.toHaveBeenCalled(); // half an hour was the limit
    await vi.advanceTimersByTimeAsync(3_600_000);
    await long;

    const control = withLease("ems-controller", hour);
    await vi.advanceTimersByTimeAsync(1_000);
    execute.mockClear();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(execute).not.toHaveBeenCalled();
    await control;
  } finally {
    vi.useRealTimers();
  }
});
