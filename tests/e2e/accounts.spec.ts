// People from end to end: an invitation, the account behind it, what it may
// see, a password that is not one's own — and what the page does without a
// connection.
import { test, expect } from "@playwright/test";
import { ADMIN, signIn, VIEWER } from "./sign-in";

test("an invited engineer makes an account and sees only that organization", async ({ page, browser }) => {
  const run = Date.now().toString(36);
  const org = `Plant ${run}`;
  await signIn(page, ADMIN);
  await expect(page.getByRole("button", { name: "Organization: All organizations" })).toBeVisible();

  await page.goto("/admin?tab=orgs");
  await page.getByPlaceholder("New organization name").fill(org);
  await page.getByRole("button", { name: "Add" }).first().click();
  await expect(page.getByRole("cell", { name: org }).first()).toBeVisible();

  await page.goto("/admin?tab=people");
  await page.getByRole("button", { name: "Invite" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Email").fill(`engineer-${run}@test.invalid`);
  await dialog.getByLabel("Organization").click();
  await page.getByRole("option", { name: org }).click();
  await dialog.getByLabel("Role").click();
  await page.getByRole("option", { name: /^Engineer/ }).click();
  await dialog.getByRole("button", { name: "Invite" }).click();
  const link = new URL((await dialog.locator("code").textContent()) ?? "");

  const theirs = await (await browser.newContext()).newPage();
  await theirs.goto(link.pathname + link.hash);
  await theirs.getByLabel("Full name").fill("Invited Engineer");
  await theirs.getByLabel("New password", { exact: true }).fill("First-Password-1");
  await theirs.getByLabel("Confirm new password").fill("First-Password-1");
  await theirs.getByRole("button", { name: "Create my account" }).click();
  await expect(theirs.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(theirs.getByText("Engineer", { exact: true })).toBeVisible();
  await expect(theirs.getByRole("link", { name: "Administration" })).toHaveCount(0);

  // Once is enough.
  const late = await (await browser.newContext()).newPage();
  await late.goto(link.pathname + link.hash);
  await expect(late.getByText("Accepted")).toBeVisible();
});

test("a password given by an administrator is replaced before anything else", async ({ page, browser }) => {
  const email = `given-${Date.now().toString(36)}@test.invalid`;
  await signIn(page, ADMIN);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await page.goto("/admin?tab=people");
  await page.getByRole("button", { name: "New account" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Email").fill(email);
  await dialog.getByLabel("Full name").fill("Given Password");
  await dialog.getByLabel("Organization").click();
  await page.getByRole("option").first().click();
  const password = await dialog.getByLabel("Temporary password").inputValue();
  await dialog.getByRole("button", { name: "Add" }).click();
  await expect(dialog).toBeHidden();

  const theirs = await (await browser.newContext()).newPage();
  await signIn(theirs, { email, password });
  await expect(theirs.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
  await theirs.goto("/meters");
  await expect(theirs.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
  await theirs.getByLabel("Current password").fill(password);
  await theirs.getByLabel("New password", { exact: true }).fill("My-Own-Password-1");
  await theirs.getByLabel("Confirm new password").fill("My-Own-Password-1");
  await theirs.getByRole("button", { name: "Change password" }).click();
  await expect(theirs.getByRole("heading", { name: "Devices" })).toBeVisible();
});

test("without a connection the page says so, and does nothing later", async ({ page, context }) => {
  await signIn(page, VIEWER);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  const sent: string[] = [];
  page.on("request", (r) => r.method() === "POST" && sent.push(r.url()));
  await context.setOffline(true);
  await expect(page.getByRole("alert")).toContainText("No connection to the server", { timeout: 20_000 });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("The server did not answer")).toBeVisible();
  const triedOffline = sent.length;
  await context.setOffline(false);
  await expect(page.getByRole("alert")).toBeHidden({ timeout: 20_000 });
  // What was asked for in the meantime failed; it is not sent now.
  expect(sent.length).toBe(triedOffline);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
});
