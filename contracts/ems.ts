// Words both sides use about who commands a device and how it went.

/** Who decides over a setpoint, strongest first. "release" takes a device back
 *  to rest when nobody needs it any more. */
export const CONTROL_SOURCES = ["stop", "grid", "peak", "plan", "schedule", "release"] as const;
export type ControlSource = (typeof CONTROL_SOURCES)[number];

/** Held at rest by a limit of the state of charge, or because it is unknown. */
export type SocBlock = "low" | "high" | "unknown";

/** "failed": the device was not reached or did not confirm. "rejected": it was
 *  refused before it was sent. "manual": a person has written to it since. */
export type SetpointStatus = "ok" | "failed" | "rejected" | "manual";

/** Of the origin stored with a command ("peak:4", "plan:erp"). */
export function sourceOf(origin: string | null): ControlSource | null {
  const word = origin?.split(":")[0];
  return CONTROL_SOURCES.find((s) => s === word) ?? null;
}
