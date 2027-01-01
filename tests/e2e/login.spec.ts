// D7.2/D7.4: login flow E2E — login page, admin login, logout, viewer RBAC
// (forbidden mutation returns tRPC -32003 FORBIDDEN), wrong-password error.
// Requires seeded users: admin@enertrek.local/admin1234, viewer@enertrek.local/viewer123.
import { test, expect } from "@playwright/test";
import { ADMIN, signIn, VIEWER } from "./sign-in";

test("login page is shown at / when unauthenticated", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "VoltTrade Cloud" })).toBeVisible();
  await expect(page.getByLabel("Email")).toBeVisible();
  await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
});

test("admin logs in, sees the dashboard, and signs out", async ({ page }) => {
  await signIn(page, ADMIN);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "VoltTrade Cloud" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
});

test("viewer reaches the dashboard but mutations are forbidden (RBAC)", async ({ page }) => {
  await signIn(page, VIEWER);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

  // Attempt a privileged mutation from the page context. The httpOnly session
  // cookie rides along automatically (same-origin fetch).
  const result = await page.evaluate(async () => {
    const res = await fetch("/api/trpc/sites.create?batch=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ "0": { json: { name: "pw-e2e" } } }),
    });
    return (await res.json()) as Array<{ error?: { json: { code: number; data: { code: string; httpStatus: number } } } }>;
  });

  const error = result?.[0]?.error?.json;
  expect(error, `expected tRPC error, got: ${JSON.stringify(result)}`).toBeTruthy();
  expect(error?.code).toBe(-32003); // FORBIDDEN
  expect(error?.data.code).toBe("FORBIDDEN");
  expect(error?.data.httpStatus).toBe(403);
});

test("wrong password shows an error and stays on the login page", async ({ page }) => {
  await signIn(page, { ...ADMIN, password: "definitely-wrong-password" });
  await expect(page.getByText("Invalid email or password").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
});
