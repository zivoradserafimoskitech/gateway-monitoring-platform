// Reading the record of who did what (written by api/middleware.ts and
// api/auth/sign-in.ts). Nothing here changes it: no procedure does.
import { z } from "zod";
import { and, desc, eq, gte, like, lt, or, type SQL } from "drizzle-orm";
import { admin, createRouter } from "../middleware";
import { getDb } from "../queries/connection";
import { auditLog, orgs } from "@db/schema";
import { orgWhere } from "../lib/org-scope";

/** `%` and `_` mean themselves in what somebody typed. */
const contains = (column: Parameters<typeof like>[0], text: string): SQL => like(column, `%${text.replace(/[\\%_]/g, "\\$&")}%`);

export const auditRouter = createRouter({
  list: admin
    .input(
      z.object({
        from: z.date().optional(),
        to: z.date().optional(),
        /** In who, what or the details. */
        search: z.string().trim().max(200).optional(),
        /** Only what was refused or went wrong. */
        failedOnly: z.boolean().default(false),
        /** The last id of the page before (the name is what makes
         *  useInfiniteQuery work). */
        cursor: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(2000).default(100),
      }),
    )
    .query(async ({ ctx, input }) => {
      const q = input.search;
      const rows = await getDb()
        .select({ entry: auditLog, orgName: orgs.name })
        .from(auditLog)
        .leftJoin(orgs, eq(auditLog.orgId, orgs.id))
        .where(
          and(
            // The administrators of an organisation read its own record.
            orgWhere(ctx.user, auditLog.orgId),
            input.from && gte(auditLog.createdAt, input.from),
            input.to && lt(auditLog.createdAt, input.to),
            input.cursor ? lt(auditLog.id, input.cursor) : undefined,
            q ? or(contains(auditLog.email, q), contains(auditLog.procedure, q), contains(auditLog.summary, q), contains(auditLog.ip, q)) : undefined,
            input.failedOnly ? or(like(auditLog.summary, "FAILED%"), like(auditLog.summary, "DENIED%")) : undefined,
          ),
        )
        // By id: it grows with time, and two entries of one second keep their order.
        .orderBy(desc(auditLog.id))
        .limit(input.limit);
      return rows.map((r) => ({ ...r.entry, orgName: r.orgName }));
    }),
});
