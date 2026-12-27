// The record of who did what: every sign-in, every change and every command,
// the refused and the failed ones too.
import { getDb } from "../queries/connection";
import { auditLog } from "@db/schema";

export interface AuditEntry {
  userId: number | null;
  email: string | null;
  /** Whose record it is: the administrators of that organisation read it.
   *  NULL = the platform's own. */
  orgId: number | null;
  procedure: string;
  summary: string;
}

/** Never throws: what was done is done, whether or not it could be recorded. */
export async function recordAudit(from: { req: Request; ip: string | null }, entry: AuditEntry): Promise<void> {
  try {
    await getDb()
      .insert(auditLog)
      .values({
        ...entry,
        email: entry.email?.slice(0, 255) ?? null,
        summary: entry.summary.slice(0, 500),
        ip: from.ip,
        userAgent: from.req.headers.get("user-agent")?.slice(0, 255) ?? null,
      });
  } catch (e) {
    console.warn(`[audit] ${entry.procedure} by ${entry.email ?? "nobody"} was not recorded:`, e instanceof Error ? e.message : e);
  }
}

// By the name of the input. `target` is where a notification goes, which for
// Telegram contains the bot's token.
const SECRET = /password|passphrase|secret|token|apikey|credential|^code$|^target$/i;

/** What was asked for, without anything that must not be read by somebody
 *  else: the record is shown to administrators and leaves with every export. */
export function digest(input: unknown): string {
  try {
    return (
      JSON.stringify(input, (name, value: unknown) => {
        if (SECRET.test(name)) return typeof value === "string" && isAddress(value) ? value : "***";
        // The path of a webhook is often all that protects it.
        if (/url$/i.test(name) && typeof value === "string") return withoutPath(value);
        return value;
      }) ?? ""
    );
  } catch {
    return "";
  }
}

const isAddress = (value: string) => /^[^\s@:/]+@[^\s@:/]+$/.test(value);

function withoutPath(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname.length > 1 || u.search ? `${u.protocol}//${u.host}/…` : `${u.protocol}//${u.host}`;
  } catch {
    return "***";
  }
}
