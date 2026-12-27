// Keys for the public REST interface (/api/v1/*): `etk_<48 hex>`. Only the
// sha256 of a key is stored, as with sessions.
import crypto from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { parseJson } from "../queries/json";
import { apiKeys, type ApiKey } from "@db/schema";

export function hashApiKey(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export function generateApiKey(): { raw: string; hash: string; prefix: string } {
  const raw = `etk_${crypto.randomBytes(24).toString("hex")}`;
  return { raw, hash: hashApiKey(raw), prefix: raw.slice(0, 12) };
}

const NOTE_USE_MS = 60_000;

/** The key, unless it has been revoked. Asked of the database every time: a
 *  revoked key is refused at once, whichever replica the request comes to. */
export async function lookupApiKey(raw: string): Promise<ApiKey | null> {
  if (!raw.startsWith("etk_")) return null;
  const db = getDb();
  const [key] = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.keyHash, hashApiKey(raw)), isNull(apiKeys.revokedAt)))
    .limit(1);
  if (!key) return null;
  if (Date.now() - (key.lastUsedAt?.getTime() ?? 0) > NOTE_USE_MS) {
    // For the list of keys only: no reason to refuse or to delay the request.
    db.update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.id, key.id))
      .catch(() => undefined);
  }
  return { ...key, scopes: parseJson<string[]>(key.scopes) };
}
