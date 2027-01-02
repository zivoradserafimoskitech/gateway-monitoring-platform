// What has happened: states of devices, alarms and commands in one order
// (api/events/list.ts). Whoever is signed in may read it.
import { z } from "zod";
import { EVENT_KINDS } from "@contracts/events";
import { asCursor, events } from "../events/list";
import { assertOrgRead, meterOrg, siteOrg } from "../lib/org-scope";
import { authed, createRouter } from "../middleware";

export const eventsRouter = createRouter({
  list: authed
    .input(
      z.object({
        kinds: z.array(z.enum(EVENT_KINDS)).min(1).max(EVENT_KINDS.length).default([...EVENT_KINDS]),
        siteId: z.number().int().positive().optional(),
        meterId: z.number().int().positive().optional(),
        /** From here on, and before there. */
        from: z.date().optional(),
        to: z.date().optional(),
        /** `next` of the page before (the name is what makes useInfiniteQuery work). */
        cursor: z.string().refine((text) => asCursor(text) !== null).optional(),
        limit: z.number().int().min(1).max(500).default(100),
      }),
    )
    .query(async ({ ctx, input: { cursor, ...asked } }) => {
      if (asked.meterId !== undefined) assertOrgRead(ctx.user, await meterOrg(asked.meterId), "Device");
      if (asked.siteId !== undefined) assertOrgRead(ctx.user, await siteOrg(asked.siteId), "Site");
      return events(ctx.user, { ...asked, cursor: cursor === undefined ? null : asCursor(cursor) });
    }),
});
