// Connection options for a DATABASE_URL, shared by the app and the setup step.
//
// MySQL 8's default password scheme needs either TLS or the server's RSA key.
// Fetching that key over an unencrypted connection lets whoever sits on the
// network path hand out their own and read the password, so mysql2 refuses it
// unless told otherwise. On loopback and between containers on one private
// network there is no such path, and there the refusal only means that the
// stock `mysql:8.4` image next to the app cannot be used at all — so those two
// cases are allowed here. Anything reached over a real network has to use TLS
// (`?ssl={"rejectUnauthorized":true}`) or opt in with
// `?allowPublicKeyRetrieval=true`.
import type { ConnectionOptions } from "mysql2/promise";

/** Loopback, or a bare container/service name such as `mysql`. */
export function isPrivateDbHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h)) return true;
  return /^[a-z0-9_-]+$/.test(h);
}

export function mysqlOptions(uri: string): ConnectionOptions {
  // timezone Z: see the note on createUtcPool in api/queries/connection.ts.
  const base: ConnectionOptions = { uri, timezone: "Z" };
  if (!URL.canParse(uri)) return base;
  const url = new URL(uri);
  const decided = url.searchParams.has("ssl") || url.searchParams.has("allowPublicKeyRetrieval");
  return !decided && isPrivateDbHost(url.hostname) ? { ...base, allowPublicKeyRetrieval: true } : base;
}
