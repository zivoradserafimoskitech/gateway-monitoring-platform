// Bundles the server (dist/boot.js) and the database setup step
// (dist/db-setup.js). Both run from dist/ and db/*.sql alone: the production
// image carries no node_modules and no build tools.
import { build } from "esbuild";

await build({
  entryPoints: ["api/boot.ts", "scripts/db-setup.ts"],
  entryNames: "[name]",
  outdir: "dist",
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  // Some bundled packages are CommonJS and call require() for Node built-ins.
  banner: { js: "import { createRequire } from 'module';const require = createRequire(import.meta.url);" },
  // Asked for by unzipper only when reading an archive out of S3, which
  // nothing here does.
  external: ["@aws-sdk/client-s3"],
  logLevel: "warning",
});
