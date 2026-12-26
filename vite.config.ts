import devServer from "@hono/vite-dev-server"
import path from "path"
const __dirname = import.meta.dirname
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { inspectAttr } from 'kimi-plugin-inspect-react'

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  plugins: [
    // v7/C9: /metrics must reach the Hono app in dev too (Prometheus scrape).
    // v8/D6: /healthz + /readyz likewise (unauthenticated k8s-style probes).
    devServer({ entry: "api/boot.ts", exclude: [/^\/(?!api\/|metrics$|healthz$|readyz$).*$/] }),
    // Dev only: it stamps every element with the file and line it came from. In a
    // production bundle that is source layout shipped to every visitor.
    ...(command === "serve" ? [inspectAttr()] : []),
    react(),
  ],
  server: {
    port: 3000,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@contracts": path.resolve(__dirname, "./contracts"),
      "@db": path.resolve(__dirname, "./db"),
      "db": path.resolve(__dirname, "./db"),
    },
  },
  envDir: path.resolve(__dirname),
  build: {
    outDir: path.resolve(__dirname, "dist/public"),
    emptyOutDir: true,
  },
}));
