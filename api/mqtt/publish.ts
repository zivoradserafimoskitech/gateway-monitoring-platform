// Sending to gateways.
//
// A downlink either reaches the broker now or fails now, and it does not
// outlive its purpose: a gateway that was away must not carry out, when it
// comes back, a setpoint from an hour ago.
import type { MqttClient } from "mqtt";

const PUBLISH_TIMEOUT_MS = 10_000;

let client: MqttClient | null = null;

/** The connection to publish on (api/mqtt/service.ts owns it). */
export function setPublisher(c: MqttClient | null): void {
  client = c;
}

/** Publish, or fail — never "later". */
export async function publishDownlink(topic: string, payload: Buffer | string, what: string, expiresS: number): Promise<void> {
  const c = client;
  if (!c?.connected) throw new Error(`MQTT broker is not connected — cannot send ${what}`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      // An unacknowledged QoS 1 message stays in the client and is sent again
      // on the next connection. For a setpoint that means a write the caller
      // was told had failed, carried out minutes later.
      if (id !== undefined) c.removeOutgoingMessage(id);
      reject(new Error(`Timed out publishing ${what} (${PUBLISH_TIMEOUT_MS / 1000}s)`));
    }, PUBLISH_TIMEOUT_MS);
    // The expiry tells the broker not to keep it for a gateway that is offline.
    // It needs MQTT 5; a broker without it is told nothing.
    const properties = c.options.protocolVersion === 5 ? { messageExpiryInterval: expiresS } : undefined;
    c.publish(topic, payload, { qos: 1, properties }, (err) => {
      clearTimeout(timer);
      if (err) reject(new Error(`Could not publish ${what}: ${err.message}`));
      else resolve();
    });
    const id = c.getLastMessageId();
  });
}
