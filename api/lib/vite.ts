import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import fs from "fs";
import path from "path";

type App = Hono<{ Bindings: HttpBindings }>;

export function serveStaticFiles(app: App) {
  const distPath = path.resolve(import.meta.dirname, "../dist/public");

  // File names under /assets carry a content hash, so they never change; the
  // page that refers to them does, with every deploy. Without these headers a
  // browser may keep an old index.html and ask for files that no longer exist.
  app.use("*", async (c, next) => {
    await next();
    if (c.req.path.startsWith("/api/") || c.res.headers.has("cache-control")) return;
    const hashed = c.req.path.startsWith("/assets/") && c.res.status === 200;
    c.res.headers.set("cache-control", hashed ? "public, max-age=31536000, immutable" : "no-cache");
  });
  app.use("*", serveStatic({ root: "./dist/public" }));

  app.notFound((c) => {
    const accept = c.req.header("accept") ?? "";
    if (!accept.includes("text/html")) {
      return c.json({ error: "Not Found" }, 404);
    }
    const indexPath = path.resolve(distPath, "index.html");
    const content = fs.readFileSync(indexPath, "utf-8");
    return c.html(content);
  });
}
