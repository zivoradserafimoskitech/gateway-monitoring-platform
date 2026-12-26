import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { isDuplicateKey } from "./errors";

describe("isDuplicateKey", () => {
  const duplicate = Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY", errno: 1062 });
  it("finds the database's answer inside the error drizzle throws", () => {
    // Drizzle wraps it. The check used to look at the outside only and never
    // matched, so an alarm that was open already ended the offline sweep.
    expect(isDuplicateKey(new DrizzleQueryError("insert into …", [], duplicate))).toBe(true);
    expect(isDuplicateKey(duplicate)).toBe(true);
  });
  it("is not fooled by other errors", () => {
    const lost = Object.assign(new Error("gone"), { code: "PROTOCOL_CONNECTION_LOST" });
    expect(isDuplicateKey(new DrizzleQueryError("insert into …", [], lost))).toBe(false);
    for (const e of [null, undefined, "ER_DUP_ENTRY", new Error("x")]) expect(isDuplicateKey(e)).toBe(false);
  });
});
