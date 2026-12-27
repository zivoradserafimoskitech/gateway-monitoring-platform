import { expect, type Page } from "@playwright/test";

// The accounts of scripts/seed-e2e-users.ts.
export const ADMIN = { email: "admin@enertrek.local", password: "admin1234" };
export const VIEWER = { email: "viewer@enertrek.local", password: "viewer123" };

export async function signIn(page: Page, who: { email: string; password: string }) {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "VoltTrade Cloud" })).toBeVisible();
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
}
