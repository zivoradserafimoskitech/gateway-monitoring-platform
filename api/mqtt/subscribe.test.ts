// Connected is not receiving: what happens when the broker refuses a filter.
import { describe, expect, it } from "vitest";
import type { MqttClient } from "mqtt";
import { brokerUrls, configuredTopics, sharedFilter, subscribeUplinks, uplinkFilters } from "./subscribe";

/** A broker that refuses some filters, the two ways the client library reports it. */
function broker(allowed: (filter: string) => boolean, how: "error" | "granted" = "error") {
  const asked: string[] = [];
  const subscribe = (filter: string, _opts: unknown, cb: (e: Error | null, g?: { topic: string; qos: number }[]) => void) => {
    asked.push(filter);
    if (allowed(filter)) cb(null, [{ topic: filter, qos: 1 }]);
    else if (how === "error") cb(new Error("Subscribe error: Not authorized"));
    else cb(null, [{ topic: filter, qos: 128 }]);
  };
  return { asked, client: { subscribe } as unknown as Pick<MqttClient, "subscribe"> };
}

describe("subscribing to uplinks", () => {
  it("takes everything when the broker allows it", async () => {
    const b = broker(() => true);
    const s = await subscribeUplinks(b.client, { shared: true, prefixes: async () => ["x"] });
    expect(s).toEqual({ filters: ["$share/enertrek/#"], error: null, byPrefix: false });
    expect(b.asked).toHaveLength(1);
  });

  it.each(["error", "granted"] as const)("falls back to the known prefixes when `#` is refused (%s)", async (how) => {
    const b = broker((f) => !f.endsWith("/#") || f.split("/").length > 3, how);
    const s = await subscribeUplinks(b.client, { shared: true, prefixes: async () => ["-", "d2g", "plant/north"] });
    expect(s.filters).toEqual([
      "$share/enertrek/d2g/#",
      "$share/enertrek/matis/gateway/pVariable/#",
      "$share/enertrek/plant/north/#",
    ]);
    expect(s.error).toBeNull();
    // Remembered, so that a gateway added with a new prefix is picked up.
    expect(s.byPrefix).toBe(true);
  });

  it("says so when nothing at all is allowed", async () => {
    const s = await subscribeUplinks(broker(() => false).client, { shared: false, prefixes: async () => [] });
    expect(s.filters).toEqual([]);
    expect(s.error).toMatch(/refused.*d2g\/#.*Not authorized/);
  });

  it("still covers the factory prefixes while the database is down", async () => {
    const s = await subscribeUplinks(broker((f) => f !== "#").client, {
      shared: false,
      prefixes: () => Promise.reject(new Error("db down")),
    });
    expect(s.filters).toEqual(["d2g/#", "matis/gateway/pVariable/#"]);
  });

  it("subscribes to exactly what MQTT_TOPICS lists", async () => {
    const b = broker(() => true);
    const s = await subscribeUplinks(b.client, { shared: true, topics: configuredTopics(" a/#, b/+/x ,"), prefixes: async () => ["c"] });
    expect(s.filters).toEqual(["$share/enertrek/a/#", "$share/enertrek/b/+/x"]);
    expect(s.byPrefix).toBe(false);
  });
});

describe("filter helpers", () => {
  it("ignores prefixes that are not one", () => {
    expect(uplinkFilters(["", "-", "bad/#", "ok/"])).toEqual(["d2g/#", "matis/gateway/pVariable/#", "ok/#"]);
  });
  it("reads several brokers from MQTT_URL", () => {
    expect(brokerUrls("mqtt://emqx1:1883, mqtt://emqx2:1883,")).toEqual(["mqtt://emqx1:1883", "mqtt://emqx2:1883"]);
    expect(configuredTopics("")).toBeNull();
    expect(sharedFilter("#", false)).toBe("#");
  });
});
