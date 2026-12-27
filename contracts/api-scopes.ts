// What a key for the REST interface (/api/v1) may do.
export const API_SCOPES = ["read", "control", "telemetry:read", "ems:write"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** What is offered when a key is made, and the scopes each takes: a request can
 *  need two, one for reading or changing at all and one for what costs or
 *  decides more. */
export const KEY_RIGHTS = {
  read: ["read"],
  history: ["read", "telemetry:read"],
  plans: ["control", "ems:write"],
} as const satisfies Record<string, readonly ApiScope[]>;
export type KeyRight = keyof typeof KEY_RIGHTS;

/** A key without scopes is from before there were any, and may only read. */
export const scopesOf = (key: { scopes: string[] | null }): string[] => key.scopes ?? ["read"];

export const rightsOf = (key: { scopes: string[] | null }): KeyRight[] =>
  (Object.keys(KEY_RIGHTS) as KeyRight[]).filter((right) => KEY_RIGHTS[right].every((s) => scopesOf(key).includes(s)));

export const scopesFor = (rights: KeyRight[]): ApiScope[] => [...new Set(rights.flatMap((right) => KEY_RIGHTS[right]))];
