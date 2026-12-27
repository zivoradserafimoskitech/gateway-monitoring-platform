import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { ZodError } from "zod";
import { atLeast, type Role } from "@contracts/roles";
import type { SessionUser } from "./auth/acting";
import type { TrpcContext } from "./context";
import { digest, recordAudit } from "./lib/audit";

const isDev = process.env.NODE_ENV !== "production";

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
  // Security (v4 F-06): never leak stack traces / absolute paths to clients in
  // production. In dev the stack is kept for debuggability.
  errorFormatter({ shape, error }) {
    // An input that does not hold up: what is wrong with it, not a list of
    // objects in JSON.
    const message =
      error.cause instanceof ZodError
        ? error.cause.issues.map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ")
        : shape.message;
    if (isDev) return { ...shape, message };
    const { stack: _stack, ...rest } = shape.data ?? {};
    // Something nobody foresaw. Its text is for the log (boot.ts writes it
    // there): a failed query says which tables there are and what was in them.
    // What a person can do something about is thrown as a TRPCError.
    const unforeseen = error.code === "INTERNAL_SERVER_ERROR" && error.cause !== undefined;
    return { ...shape, message: unforeseen ? "Something went wrong on the server" : message, data: rest };
  },
});

export const createRouter = t.router;
export const publicQuery = t.procedure;

// ─── Who may call what ───────────────────────────────────────────────────────
//   publicQuery  anybody
//   account      whoever is signed in, about their own account — also while
//                they still have to choose a password or set up a second factor
//   authed       viewer and up
//   operator     runs the plant
//   engineer     sets it up
//   admin        looks after the organisation
//   superadmin   looks after the platform
//
// AUTH_REQUIRED=false is the open demo mode: ctx.user is null, everything but
// `account` is allowed, and nothing is recorded because there is nobody to name.

/** What the record of a change should say beyond its input. */
export interface AuditNote {
  /** The name of what was deleted, the value there was before. */
  note?: string;
  /** Whose device, site or account it was, when a platform administrator acts
   *  on the whole platform: that organisation reads it in its own record. */
  orgId?: number | null;
}

type Needs = Role | "account" | "platform";

function refusal(user: SessionUser | null, needs: Needs): TRPCError | null {
  if (!user) return new TRPCError({ code: "UNAUTHORIZED", message: "Sign in first" });
  if (needs === "account") return null;
  if (user.pending === "password") {
    return new TRPCError({ code: "FORBIDDEN", message: "Choose a new password first" });
  }
  if (user.pending === "mfa") {
    return new TRPCError({ code: "FORBIDDEN", message: "Set up two-factor sign-in first" });
  }
  if (needs === "platform") {
    return user.platformAdmin ? null : new TRPCError({ code: "FORBIDDEN", message: "Only a platform administrator can do this" });
  }
  return atLeast(user.role, needs) ? null : new TRPCError({ code: "FORBIDDEN", message: `This needs the role ${needs}` });
}

function requires(needs: Needs) {
  return t.middleware(async ({ ctx, next, path, type, getRawInput }) => {
    const open = process.env.AUTH_REQUIRED === "false";
    const audit: AuditNote = {};
    // The refused ones count too: a viewer who tried to command a battery has
    // to leave a trail.
    const record = async (outcome: string) => {
      if (type !== "mutation" || !ctx.user) return;
      const what = digest(await getRawInput().catch(() => undefined));
      await recordAudit(ctx, {
        userId: ctx.user.id,
        email: ctx.user.email,
        orgId: ctx.user.isSuperadmin ? (audit.orgId ?? null) : ctx.user.orgId,
        procedure: path,
        summary: `${outcome}${audit.note ? `${audit.note} — ` : ""}${what}`,
      });
    };
    const refused = open && needs !== "account" ? null : refusal(ctx.user, needs);
    if (refused) {
      await record(`DENIED(${refused.code}): `);
      throw refused;
    }
    const result = await next({ ctx: { audit } });
    await record(result.ok ? "" : `FAILED(${result.error.code}): `);
    return result;
  });
}

export const authed = t.procedure.use(requires("viewer"));
export const operator = t.procedure.use(requires("operator"));
export const engineer = t.procedure.use(requires("engineer"));
export const admin = t.procedure.use(requires("admin"));
export const superadmin = t.procedure.use(requires("platform"));
export const account = t.procedure
  .use(requires("account"))
  .use(({ ctx, next }) => next({ ctx: { user: ctx.user as SessionUser } }));
