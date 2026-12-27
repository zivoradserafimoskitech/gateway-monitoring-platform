// D7.2/D7.4: Playwright E2E config — runs against the dev server on :3000.
// Start the app first (`npm run dev`) or set E2E_BASE_URL to a deployed URL.
// E2E_CHROMIUM names a browser that is already on the machine, where
// `playwright install` cannot fetch its own. The accounts the tests sign in
// with: scripts/seed-e2e-users.ts. In CI: .github/workflows/ci.yml, docs/ci.md.
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1, // specs share the seeded users; keep execution deterministic
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: { executablePath: process.env.E2E_CHROMIUM || undefined },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
