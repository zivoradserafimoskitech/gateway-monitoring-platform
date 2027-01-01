// What a gateway sends, where the page and the server have to agree about it.

/** Why a message could not be used: it is no JSON; there are no devices or no
 *  values in it; it is damaged, or no Modbus; no device of the gateway has
 *  registers that fit its length, or more than one place has. */
export const PROBLEMS = ["notJson", "empty", "damaged", "noMatch", "ambiguous"] as const;
export type Reason = (typeof PROBLEMS)[number];

/** The last message of a gateway that could not be used. */
export interface Problem {
  /** Epoch ms. */
  at: number;
  reason: Reason;
  bytes: number;
  /** The Modbus address it came from, where that can be told. */
  address?: number;
}
