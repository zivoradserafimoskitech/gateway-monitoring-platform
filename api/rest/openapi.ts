// §9.13: the machine-readable API contract.
//
// Hand-written rather than generated, because nothing in this stack generates
// it: the REST surface is Hono handlers, not a schema-first framework, and
// adding a generator would mean adding a dependency that has to be right about
// hand-rolled validation it cannot see.
//
// The risk with a hand-written spec is drift — it describes last quarter's API
// and an integrator generates a client against a route that no longer exists.
// That is why tests/openapi-routes.test.ts walks the routes Hono has actually
// registered and fails when one is missing from here or described here without
// existing. The test is the thing that makes this file trustworthy; without it
// this is documentation, not a contract.
import { WEBHOOK_EVENTS } from "@contracts/webhook-events";

const deviceIdParam = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "integer", format: "int64" },
  description: "Device (meter) id. Must belong to the API key's organization.",
} as const;

const isoRange = [
  {
    name: "from",
    in: "query",
    required: true,
    schema: { type: "string", format: "date-time" },
    description: "Inclusive start, ISO8601.",
  },
  {
    name: "to",
    in: "query",
    required: true,
    schema: { type: "string", format: "date-time" },
    description: "Exclusive end, ISO8601. At most 31 days after `from`.",
  },
] as const;

const pageParams = [
  {
    name: "limit",
    in: "query",
    required: false,
    schema: { type: "integer", minimum: 1, maximum: 500 },
    description:
      "Opt in to keyset pagination. Omitting it returns the full unpaged collection, exactly as before pagination existed.",
  },
  {
    name: "cursor",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "`nextCursor` from the previous page.",
  },
] as const;

/** Sent through the endpoint by a test, so that it stays true. */
export const PLAN_EXAMPLE = {
  validFrom: "2026-08-12T00:00:00Z",
  validTo: "2026-08-13T00:00:00Z",
  source: "optimizer",
  setpoints: [
    { ts: "2026-08-12T00:00:00Z", kw: -30 },
    { ts: "2026-08-12T11:00:00Z", kw: 50 },
    { ts: "2026-08-12T17:00:00Z", kw: 0 },
  ],
  minSoc: 10,
  maxSoc: 95,
};

export const PRICES_EXAMPLE = {
  source: "day-ahead",
  prices: [
    { start: "2026-08-13T00:00:00Z", importPrice: 0.084, exportPrice: 0.061 },
    { start: "2026-08-13T01:00:00Z", importPrice: 0.079, exportPrice: null },
  ],
};

const errorResponse = (description: string) => ({
  description,
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: { error: { type: "string" } },
        required: ["error"],
      },
    },
  },
});

const rateLimited = {
  description:
    "Rate limit exceeded for the scope this route charges against. Carries `Retry-After` in seconds.",
  headers: {
    "Retry-After": { schema: { type: "integer" }, description: "Seconds until a token is available." },
  },
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: { error: { type: "string" }, retryAfter: { type: "integer" } },
        required: ["error", "retryAfter"],
      },
    },
  },
};

const common = {
  401: errorResponse("Missing, malformed, revoked or expired API key."),
  403: errorResponse("The key's scopes do not cover this route."),
  429: rateLimited,
};

const jsonObject = (description: string) => ({
  description,
  content: { "application/json": { schema: { type: "object" } } },
});

export function openApiSpec(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "VoltTrade Cloud REST API",
      version: "1.0.0",
      description:
        "Read access to sites, devices, telemetry and alarms, plus EMS plan push. " +
        "Every request needs `Authorization: Bearer etk_...`. Responses are scoped to " +
        "the key's organization.\n\n" +
        "Rate limits are per key AND per scope: a telemetry range scan and a device " +
        "listing do not cost the same, so they do not share a budget. Every response " +
        "carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Scope`.\n\n" +
        "For push instead of poll, see the signed webhook subscriptions in docs/api-v1.md; " +
        `the events are: ${WEBHOOK_EVENTS.join(", ")}.`,
    },
    servers: [{ url: "/api/v1" }],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "etk_<48 hex>" },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      "/openapi.json": {
        get: {
          summary: "This document",
          description: "The spec itself. Requires a key like every other route.",
          responses: { 200: jsonObject("OpenAPI 3.1 document."), ...common },
        },
      },
      "/sites": {
        get: {
          summary: "List sites",
          description: "Every site belonging to the key's organization.",
          responses: { 200: jsonObject("`{ sites: [...] }`"), ...common },
        },
      },
      "/devices": {
        get: {
          summary: "List devices",
          description: "Meters with their gateway and site context.",
          parameters: [...pageParams],
          responses: { 200: jsonObject("`{ devices: [...], nextCursor }`"), ...common },
        },
      },
      "/devices/{id}/latest": {
        get: {
          summary: "Latest telemetry for one device",
          parameters: [deviceIdParam],
          description:
            "The newest value of everything it measures. `times` says when each one was measured: not every value comes every time. " +
            "`rejected` says what it could not give the last time, and why: `none` (it has no value), `range` (the value is " +
            "outside the limits of its profile) or `refused` (it does not know the register).",
          responses: {
            200: jsonObject("`{ deviceId, ts, values, times, rejected }`"),
            404: errorResponse("Unknown device, or one outside the key's organization."),
            ...common,
          },
        },
      },
      "/devices/{id}/energy": {
        get: {
          summary: "Energy by intervals",
          description:
            "For settlement. Every interval from midnight UTC is there, the empty ones with nulls. " +
            "`importKwh` and `exportKwh` of a meter, `producedKwh` of an inverter, `chargedKwh` and " +
            "`dischargedKwh` of a battery. `quality` is `measured`, `estimated` (spread over a time " +
            "without data, or made from the power) or `missing`.",
          parameters: [
            deviceIdParam,
            ...isoRange,
            {
              name: "bucketMin",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 15, maximum: 1440, default: 60 },
              description: "Interval length in minutes.",
            },
          ],
          responses: {
            200: jsonObject("`{ deviceId, from, to, bucketMin, buckets[] }`"),
            400: errorResponse("Missing or unparsable range, range over 31 days, or bad bucketMin."),
            404: errorResponse("Unknown device."),
            ...common,
          },
        },
      },
      "/devices/{id}/telemetry": {
        get: {
          summary: "Multi-metric bucketed series",
          description:
            "Requires the `telemetry:read` scope IN ADDITION to `read`, and is rate limited " +
            "against that scope — a range scan costs more than a row lookup. Empty buckets " +
            "are present with all keys null and `samples: 0`. `estimated: true` marks one that is " +
            "shorter than a quarter of an hour and older than the samples that are kept.",
          parameters: [
            deviceIdParam,
            ...isoRange,
            {
              name: "keys",
              in: "query",
              required: true,
              schema: { type: "string" },
              description: "1–16 comma-separated metric keys, e.g. `activePowerKw,socPercent`.",
            },
            {
              name: "bucketMin",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 1440, default: 15 },
            },
          ],
          responses: {
            200: jsonObject("`{ deviceId, from, to, bucketMin, keys, buckets[] }`"),
            400: errorResponse("Bad range, bad bucketMin, or an invalid/oversized key list."),
            404: errorResponse("Unknown device."),
            ...common,
          },
        },
      },
      "/devices/{id}/ems-plan": {
        get: {
          summary: "Active or next EMS plan",
          parameters: [deviceIdParam],
          responses: {
            200: jsonObject("`{ plan }` — null when the device has none."),
            404: errorResponse("Unknown device."),
            ...common,
          },
        },
        put: {
          summary: "Push an EMS plan",
          description:
            "Requires the `ems:write` scope IN ADDITION to `control`, and is rate limited " +
            "against it. Upsert: a new plan supersedes overlapping ones for the same device. " +
            "Span at most 48 hours. Positive kW discharges, negative charges; a setpoint holds " +
            "until the next one.",
          parameters: [deviceIdParam],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["validFrom", "validTo", "setpoints"],
                  properties: {
                    validFrom: { type: "string", format: "date-time" },
                    validTo: { type: "string", format: "date-time" },
                    source: { type: "string", maxLength: 64 },
                    setpoints: {
                      type: "array",
                      minItems: 1,
                      maxItems: 192,
                      description: "In order of time, within the plan's validity.",
                      items: {
                        type: "object",
                        required: ["ts", "kw"],
                        properties: {
                          ts: { type: "string", format: "date-time" },
                          kw: { type: "number" },
                        },
                      },
                    },
                    minSoc: { type: ["number", "null"], minimum: 0, maximum: 100 },
                    maxSoc: { type: ["number", "null"], minimum: 0, maximum: 100 },
                  },
                },
                example: PLAN_EXAMPLE,
              },
            },
          },
          responses: {
            200: jsonObject("`{ planId, status, superseded, minSoc, maxSoc, warnings }`"),
            400: errorResponse("Missing body, bad timestamps, span over 48h, or bad setpoints."),
            404: errorResponse("Unknown device."),
            ...common,
          },
        },
      },
      "/tariffs": {
        get: {
          summary: "List tariffs",
          responses: {
            200: jsonObject("`{ tariffs: [{ id, name, siteId, currency, timezone, enabled }] }`"),
            ...common,
          },
        },
      },
      "/tariffs/{id}/prices": {
        put: {
          summary: "Import prices",
          description:
            "Prices per kWh for hours, or quarters of an hour, that start at the given times; " +
            "they replace what was known about those hours. The built-in optimizer uses them " +
            "within a quarter of an hour. Requires the `ems:write` scope IN ADDITION to `control`.",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "integer", format: "int64" }, description: "Tariff id. Must belong to the API key's organization." },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["prices"],
                  properties: {
                    source: { type: "string", maxLength: 64 },
                    prices: {
                      type: "array",
                      minItems: 1,
                      maxItems: 10_000,
                      items: {
                        type: "object",
                        required: ["start", "importPrice"],
                        properties: {
                          start: { type: "string", format: "date-time" },
                          importPrice: { type: "number", description: "Per kWh; may be negative." },
                          exportPrice: { type: ["number", "null"], description: "null = export is not paid." },
                        },
                      },
                    },
                  },
                },
                example: PRICES_EXAMPLE,
              },
            },
          },
          responses: {
            200: jsonObject("`{ imported }`"),
            400: errorResponse("Missing body, bad times or bad prices."),
            404: errorResponse("Unknown tariff."),
            ...common,
          },
        },
      },
      "/alarms": {
        get: {
          summary: "List alarms",
          parameters: [
            {
              name: "status",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["active", "acknowledged", "resolved", "all"], default: "active" },
            },
            ...pageParams,
          ],
          responses: {
            200: jsonObject("`{ alarms: [...], nextCursor }`"),
            400: errorResponse("Unknown status value."),
            ...common,
          },
        },
      },
      "/events": {
        get: {
          summary: "What has happened: states of devices, alarms and commands in one order, the newest first",
          parameters: [
            {
              name: "kinds",
              in: "query",
              required: false,
              description: "Some of state, alarm, command (somebody gave it) and automatic (the platform gave it by itself), with commas. All of them by default.",
              schema: { type: "string", example: "state,alarm" },
            },
            { name: "device", in: "query", required: false, description: "Only about this device.", schema: { type: "integer" } },
            { name: "site", in: "query", required: false, description: "Only about this site.", schema: { type: "integer" } },
            { name: "from", in: "query", required: false, description: "From this time on.", schema: { type: "string", format: "date-time" } },
            { name: "to", in: "query", required: false, description: "Before this time.", schema: { type: "string", format: "date-time" } },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 500, default: 100 } },
            { name: "cursor", in: "query", required: false, description: "`nextCursor` of the page before.", schema: { type: "string" } },
          ],
          responses: {
            200: jsonObject("`{ events: [{ id, at, kind, device, gateway, site, what, by, text }], nextCursor }`"),
            400: errorResponse("Unknown kind, bad times, bad limit or bad cursor."),
            404: errorResponse("Unknown device or site."),
            ...common,
          },
        },
      },
    },
  };
}
