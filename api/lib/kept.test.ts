import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Kept } from "./kept";

/** Somebody to ask, who answers when told to. */
class Source {
  asked = 0;
  private answers: Array<{ resolve: (v: string) => void; reject: (e: Error) => void }> = [];
  read = (): Promise<string> => {
    this.asked++;
    return new Promise((resolve, reject) => this.answers.push({ resolve, reject }));
  };
  /** The oldest question that is open. */
  answer(value: string): void {
    this.answers.shift()!.resolve(value);
  }
  refuse(why = "connection refused"): void {
    this.answers.shift()!.reject(new Error(why));
  }
}

describe("something that is read and used again", () => {
  let source: Source;
  let kept: Kept<string>;
  let said: string[];
  const passes = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    said = [];
    vi.spyOn(console, "warn").mockImplementation((m: string) => void said.push(m));
    vi.spyOn(console, "log").mockImplementation((m: string) => void said.push(m));
    source = new Source();
    kept = new Kept("the list", 30_000, source.read);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const first = async (value = "a") => {
    const got = kept.get();
    source.answer(value);
    expect(await got).toBe(value);
  };

  it("is asked for once, however many want it, and again after its time", async () => {
    const all = Promise.all([kept.get(), kept.get(), kept.get()]);
    source.answer("a");
    expect(await all).toEqual(["a", "a", "a"]);
    await passes(29_000);
    expect(kept.get()).toBe("a"); // without waiting for anything
    expect(source.asked).toBe(1);
    await passes(1_000);
    const later = kept.get();
    source.answer("b");
    expect(await later).toBe("b");
    expect(kept.last).toBe("b");
    expect(source.asked).toBe(2);
  });

  it("throws only while it has never been known", async () => {
    expect(kept.last).toBeNull();
    const got = Promise.resolve(kept.get());
    const refused = expect(got).rejects.toThrow("connection refused");
    source.refuse();
    await refused;
    await first(); // at once, not after a while
  });

  it("goes on being used while it cannot be read, which is said once", async () => {
    await first();
    await passes(30_000);
    for (let i = 0; i < 4; i++) {
      const got = kept.get();
      source.refuse();
      expect(await got).toBe("a");
      expect(kept.get()).toBe("a");
      await passes(5_000);
    }
    expect(source.asked).toBe(5);
    const back = kept.get();
    source.answer("b");
    expect(await back).toBe("b");
    expect(said).toEqual(["[db] the list cannot be read, what is known goes on being used: connection refused", "[db] the list can be read again"]);
  });

  it("is waited for two seconds when there is no answer, and then only now and again", async () => {
    await first();
    await passes(30_000);
    let got: string | null = null;
    void Promise.resolve(kept.get()).then((v) => (got = v));
    await passes(1_900);
    expect(got).toBeNull();
    await passes(200);
    expect(got).toBe("a");
    expect(kept.get()).toBe("a");
    source.answer("b"); // late, but it has come
    await passes(0);
    expect(kept.get()).toBe("b");
    expect(source.asked).toBe(2);
  });

  it("is not what was being read when it was changed", async () => {
    await first();
    await passes(30_000);
    const before = kept.get(); // read before the change …
    kept.forget();
    const after = kept.get();
    source.answer("old");
    expect(await before).toBe("old");
    source.answer("new");
    expect(await after).toBe("new");
    expect(kept.get()).toBe("new");
  });

  it("is not what comes late from before the change", async () => {
    await first();
    await passes(30_000);
    void kept.get();
    kept.forget();
    const after = kept.get();
    expect(source.asked).toBe(3);
    source.answer("old"); // the first one answers last, or first: it does not count
    await passes(0);
    expect(kept.last).toBe("a");
    source.answer("new");
    expect(await after).toBe("new");
  });
});
