import { randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

async function login(page: Page, username: string, password: string) {
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function openMenu(page: Page) {
  const menu = page.getByRole("button", { name: "Open navigation" });
  if (await menu.isVisible()) await menu.click();
}

test("admin responsive navigation, keyboard modal, legacy key cleanup and logout", async ({ page, context }) => {
  const password = process.env.UI_TEST_PASSWORD;
  test.skip(!password, "Set UI_TEST_PASSWORD for an isolated deployment");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error" && !message.location().url.endsWith("/api/session")) errors.push(message.text()); });
  await page.addInitScript(() => localStorage.setItem("huawei-litellm-ui:test-page-state", '{"apiKey":"legacy-test-value"}'));
  await page.goto("/keys");
  await login(page, "admin", password!);

  const create = page.getByRole("button", { name: "Create key" });
  await expect(create).toBeVisible();
  const keySearch = page.getByRole("searchbox", { name: "Search keys" });
  if (process.env.UI_TEST_CHECK_FIXTURES) {
    await keySearch.fill("owned-fixture");
    await expect(page.getByText("110 keys")).toBeVisible();
    for (let index = 0; index < 4; index++) await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("Page 5 of 5")).toBeVisible();
  }
  await create.click();
  const modal = page.getByRole("dialog", { name: "Create key" });
  await expect(modal).toHaveAttribute("aria-modal", "true");
  await expect(modal.getByPlaceholder("Production app")).toBeFocused();
  await modal.getByRole("button", { name: "Close" }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(modal.getByRole("button", { name: "Create key" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(modal.getByRole("button", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
  await expect(create).toBeFocused();

  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const label of ["Keys", "Teams", "Models", "Policies", "Skills", "Search Tools", "Test", "Stats"]) {
      await openMenu(page);
      await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: label, exact: true }).click();
      await expect(page.getByRole("heading", { name: label, exact: true })).toBeVisible();
      await expect.poll(() => page.evaluate(() => {
        const content = document.querySelector(".content")!;
        return Math.max(document.documentElement.scrollWidth - innerWidth, content.scrollWidth - content.clientWidth);
      }), { message: `${label} at ${width}px` }).toBeLessThanOrEqual(0);
    }
  }
  await expect.poll(() => page.evaluate(() => localStorage.getItem("huawei-litellm-ui:test-page-state"))).toBeNull();
  const cookie = (await context.cookies()).find((item) => item.name === "maas_ui_session")!;
  expect(cookie.httpOnly).toBe(true);
  expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await page.setViewportSize({ width: 390, height: 800 });
  await openMenu(page);
  await expect(page.getByRole("button", { name: "Logout" })).toBeVisible();
  await page.getByRole("button", { name: "Logout" }).click();
  await expect(page.getByRole("heading", { name: "LiteLLM Access" })).toBeVisible();
  expect((await context.cookies()).some((item) => item.name === "maas_ui_session")).toBe(false);
  expect(errors).toEqual([]);
});

test("internal user changes a forced password and sees scoped navigation", async ({ page, request }, testInfo) => {
  const password = `Temporary4!${randomBytes(16).toString("hex")}`;
  const proxy = process.env.PROXY_TEST_URL;
  const master = process.env.TEST_MASTER;
  test.skip(!proxy || !master, "Set the isolated LiteLLM test environment");
  const id = `browser-internal-${testInfo.project.name}-${Date.now()}`;
  const email = `${id}@example.test`;
  const headers = { authorization: `Bearer ${master}` };
  const created = await request.post(`${proxy}/user/new`, {
    headers, data: { user_id: id, user_email: email, user_role: "internal_user", auto_create_key: false }
  });
  expect(created.status()).toBe(200);
  const reset = await request.post(`${proxy}/user/update`, { headers, data: { user_id: id, password } });
  expect(reset.status()).toBe(200);
  try {
    await page.goto("/stats");
    await login(page, email, password!);
    await expect(page.getByRole("heading", { name: "Change password" })).toBeVisible();
    const next = `Changed7!${randomBytes(16).toString("hex")}`;
    await page.getByLabel("Current password").fill(password!);
    await page.getByLabel("New password").fill(next);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByText("Password changed. Sign in with your new password.")).toBeVisible();
    await login(page, email, next);
    await expect(page.getByRole("heading", { name: "Stats" })).toBeVisible();
    await expect(page.getByText("Loading stats")).toBeHidden();
    await openMenu(page);
    await expect(page.getByRole("navigation", { name: "Main navigation" }).getByRole("link")).toHaveCount(3);
    await page.getByRole("link", { name: "Keys", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Keys" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Create key" })).toHaveCount(0);
    await page.goto("/models");
    await expect(page.getByRole("alert")).toContainText("You do not have access to this page.");
    await openMenu(page);
    await page.getByRole("button", { name: "Logout" }).click();
    await expect(page.getByRole("heading", { name: "LiteLLM Access" })).toBeVisible();
  } finally {
    await request.post(`${proxy}/user/delete`, { headers, data: { user_ids: [id] } });
  }
});
