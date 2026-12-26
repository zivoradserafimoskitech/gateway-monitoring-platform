// What the platform subscribes to, and what it does when the broker says no.
//
// The service used to ask for `#`, print whatever came back and carry on. A
// broker whose access rules forbid `#` — EMQX's own default rules do — refuses
// the subscription but keeps the connection, so the dashboard showed "MQTT
// connected", /readyz was green, and not one message ever arrived.
import type { MqttClient } from "mqtt";
import { C30_DEFAULT_UPLINK_PREFIX, G30_DEFAULT_TOPIC_PREFIX, uplinkWildcard } from "@contracts/topics";

export const SHARE_GROUP = "enertrek";

export interface SubscriptionState {
  /** Filters the broker accepted. Empty = nothing is being received. */
  filters: string[];
  /** Why something that was asked for is missing; null when nothing is. */
  error: string | null;
  /** Only known prefixes: a gateway configured with a new one needs another round. */
  byPrefix: boolean;
}

export const NOT_SUBSCRIBED: SubscriptionState = { filters: [], error: null, byPrefix: false };

/** `$share/<group>/<filter>` so that each message reaches exactly one replica. */
export function sharedFilter(filter: string, shared: boolean): string {
  return shared ? `$share/${SHARE_GROUP}/${filter}` : filter;
}

/**
 * The filters that cover every known gateway without needing `#`: the two
 * factory prefixes, plus any custom prefix configured on a gateway.
 */
export function uplinkFilters(prefixes: string[]): string[] {
  const out = new Set([uplinkWildcard(G30_DEFAULT_TOPIC_PREFIX), uplinkWildcard(C30_DEFAULT_UPLINK_PREFIX)]);
  for (const p of prefixes) {
    const prefix = p.trim();
    // "-" marks the synthetic gateway of directly polled devices: no topic.
    if (prefix && prefix !== "-" && !/[#+]/.test(prefix)) out.add(uplinkWildcard(prefix));
  }
  return [...out].sort();
}

/** MQTT_TOPICS: an operator's explicit list, comma separated. */
export function configuredTopics(value: string | undefined): string[] | null {
  const list = (value ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  return list.length > 0 ? list : null;
}

/** MQTT_URL may name several brokers of one cluster, comma separated. */
export function brokerUrls(value: string): string[] {
  return value.split(",").map((u) => u.trim()).filter(Boolean);
}

function subscribeOne(client: Pick<MqttClient, "subscribe">, filter: string): Promise<string | null> {
  return new Promise((resolve) => {
    // QoS 1: what a crashing replica had not acknowledged is handed to the
    // other member of the share group instead of being lost with it.
    client.subscribe(filter, { qos: 1 }, (err, granted) => {
      if (err) return resolve(err.message);
      const refused = granted?.some((g) => (g.qos & 0x80) !== 0);
      resolve(refused ? "refused by the broker" : null);
    });
  });
}

/**
 * Subscribe to every uplink: `#` where the broker allows it, otherwise each
 * known prefix. Never throws — the caller reports the state and tries again.
 */
export async function subscribeUplinks(
  client: Pick<MqttClient, "subscribe">,
  opts: { shared: boolean; topics?: string[] | null; prefixes: () => Promise<string[]> },
): Promise<SubscriptionState> {
  let wanted = opts.topics ?? null;
  if (!wanted) {
    const all = sharedFilter("#", opts.shared);
    if ((await subscribeOne(client, all)) === null) return { filters: [all], error: null, byPrefix: false };
    let prefixes: string[] = [];
    try {
      prefixes = await opts.prefixes();
    } catch {
      // Database down: the factory prefixes still cover most of a fleet.
    }
    wanted = uplinkFilters(prefixes);
  }
  const filters: string[] = [];
  const refused: string[] = [];
  for (const w of wanted) {
    const filter = sharedFilter(w, opts.shared);
    const error = await subscribeOne(client, filter);
    if (error === null) filters.push(filter);
    else refused.push(`${filter}: ${error}`);
  }
  return {
    filters,
    error: refused.length > 0 ? `subscription refused — ${refused.join("; ")}` : null,
    byPrefix: !opts.topics,
  };
}
